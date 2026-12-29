// UI wiring: login -> join VIRTUAL -> big hold-to-talk PTT + small Latch Mic button.
import { io } from '../vendor/socket.mjs';
import { RELAY, DEFAULT_CHANNEL, DEFAULT_MAX_MINUTES, TOKEN_KEY, USER_KEY } from './config.js';
import { login, me, findRoom, joinRoomRest, resolveChannel, roomDetail } from './api.js';
const FALLBACK_ROOM_ID = 'RM-HLQW';
import { Latch } from './latch.js';
import { attachLog, log, getLog } from './log.js';

const $ = (id) => document.getElementById(id);
const ui = {
  loginView: $('loginView'), mainView: $('mainView'), loginForm: $('loginForm'), loginId: $('loginId'), loginPw: $('loginPw'),
  loginErr: $('loginErr'), loginBtn: $('loginBtn'), logoutBtn: $('logoutBtn'), whoami: $('whoami'), connDot: $('connDot'),
  channelName: $('channelName'), channelId: $('channelId'), channelState: $('channelState'), speakerInfo: $('speakerInfo'),
  pttBtn: $('pttBtn'), pttLabel: $('pttLabel'), pttSub: $('pttSub'),
  latchBtn: $('latchBtn'), latchLabel: $('latchLabel'), latchIcon: $('latchIcon'), meterFill: $('meterFill'),
  elapsed: $('elapsed'), segment: $('segment'), clipsSaved: $('clipsSaved'), statusMsg: $('statusMsg'),
  maxMinutes: $('maxMinutes'), hearSpeaker: $('hearSpeaker'), log: $('log'),
};
attachLog(ui.log);

const app = { token: '', user: null, socket: null, room: null, latch: null, joined: false, speaker: null, wakeLock: null, ticker: null, pttHeld: false };
window.latchMic = app; // for debugging / automated tests
app.getLog = getLog;

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function showLogin() { ui.loginView.classList.remove('hidden'); ui.mainView.classList.add('hidden'); }
function showMain() { ui.loginView.classList.add('hidden'); ui.mainView.classList.remove('hidden'); ui.whoami.textContent = (app.user && (app.user.username || app.user.email)) || ''; }
function setStatus(text, kind) { ui.statusMsg.textContent = text || ''; ui.statusMsg.className = 'status' + (kind ? ' ' + kind : ''); }

function renderLatch(s) {
  const ptt = ui.pttBtn, lb = ui.latchBtn;
  const latchOn = s.latched && s.mode === 'latch';
  const pttOn = s.latched && s.mode === 'ptt';
  lb.classList.toggle('on', latchOn && s.state === 'listening');
  lb.classList.toggle('waiting', latchOn && s.state !== 'listening');
  lb.setAttribute('aria-pressed', latchOn ? 'true' : 'false');
  ui.latchIcon.textContent = latchOn ? '🔒' : '🔓';
  ui.latchLabel.innerHTML = latchOn ? (s.state === 'listening' ? 'Listening' : (s.state === 'busy' ? 'Busy…' : 'Latched')) : 'Latch<br/>Mic';

  ptt.classList.toggle('talking', pttOn && s.state === 'listening');
  ptt.classList.toggle('waiting', pttOn && s.state !== 'listening');
  ptt.classList.toggle('locked', latchOn);
  if (latchOn) {
    ui.pttLabel.textContent = 'LATCHED';
    ui.pttSub.textContent = 'Tap Latch Mic to stop';
  } else if (pttOn && s.state === 'listening') {
    ui.pttLabel.textContent = 'TALKING';
    ui.pttSub.textContent = 'Release to stop';
  } else if (pttOn && s.state === 'busy') {
    ui.pttLabel.textContent = 'BUSY';
    ui.pttSub.textContent = 'Channel busy, retrying…';
  } else if (pttOn) {
    ui.pttLabel.textContent = '…';
    ui.pttSub.textContent = s.state === 'releasing' ? 'Stopping…' : 'Requesting…';
  } else {
    ui.pttLabel.textContent = 'PUSH TO TALK';
    ui.pttSub.textContent = 'Hold to talk';
  }
  ui.clipsSaved.textContent = String(s.clipsSaved);
  if (s.message) setStatus(s.message, s.state === 'busy' ? 'busy' : '');
  updateSpeakerInfo();
}

function updateSpeakerInfo() {
  const sp = app.speaker;
  if (sp && (!app.user || sp.userId !== app.user.userId)) ui.speakerInfo.textContent = 'Now speaking: ' + (sp.username || 'someone');
  else if (sp) ui.speakerInfo.textContent = 'Now speaking: you';
  else ui.speakerInfo.textContent = 'Channel free';
}

function tick() {
  const l = app.latch;
  if (!l) return;
  const s = l.snapshot();
  ui.elapsed.textContent = s.latched && s.latchedAt ? fmt(Date.now() - s.latchedAt) : '00:00';
  ui.segment.textContent = s.segmentStartedAt ? fmt(Date.now() - s.segmentStartedAt) : '—';
  if (s.latched && s.mode === 'latch' && s.latchedAt) {
    const maxMs = (Number(ui.maxMinutes.value) || DEFAULT_MAX_MINUTES) * 60000;
    if (Date.now() - s.latchedAt >= maxMs) {
      log('auto-release after', ui.maxMinutes.value, 'min');
      l.stop('auto').then(releaseWakeLock);
    }
  }
}

async function acquireWakeLock() {
  try { if ('wakeLock' in navigator) app.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { log('wake lock unavailable', e.message); }
}
function releaseWakeLock() { try { app.wakeLock && app.wakeLock.release(); } catch (e) {} app.wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && app.latch && app.latch.latched) acquireWakeLock();
});

// ---------- login ----------
ui.loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  ui.loginErr.textContent = '';
  ui.loginBtn.disabled = true;
  try {
    const data = await login(ui.loginId.value.trim(), ui.loginPw.value);
    app.token = data.token;
    app.user = data.user;
    sessionStorage.setItem(TOKEN_KEY, data.token);
    sessionStorage.setItem(USER_KEY, JSON.stringify(data.user || {}));
    ui.loginPw.value = '';
    log('login ok as', app.user && app.user.username);
    showMain();
    await connectChannel();
  } catch (err) {
    ui.loginErr.textContent = err.message || 'Sign in failed.';
  } finally {
    ui.loginBtn.disabled = false;
  }
});

ui.logoutBtn.addEventListener('click', async () => {
  if (app.latch && app.latch.latched) await app.latch.stop('logout');
  disconnect();
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
  app.token = ''; app.user = null;
  showLogin();
});

function disconnect() {
  clearInterval(app.ticker);
  if (app.socket) { try { app.socket.disconnect(); } catch (e) {} }
  app.socket = null; app.latch = null; app.joined = false;
}

// ---------- channel (VIRTUAL only) ----------
async function connectChannel() {
  ui.pttBtn.disabled = true; ui.latchBtn.disabled = true;
  ui.channelState.textContent = 'Joining…';
  ui.channelState.className = 'pill';
  try {
    let room = await findRoom(app.token, DEFAULT_CHANNEL);
    if (!room) {
      const r = await resolveChannel(app.token, DEFAULT_CHANNEL) || await resolveChannel(app.token, FALLBACK_ROOM_ID);
      if (r && r.roomId) room = (await roomDetail(app.token, r.roomId)) || r;
    }
    if (!room) room = await roomDetail(app.token, FALLBACK_ROOM_ID);
    if (!room) throw new Error('Channel ' + DEFAULT_CHANNEL + ' was not found for this account.');
    app.room = room;
    ui.channelName.textContent = room.roomName || DEFAULT_CHANNEL;
    ui.channelId.textContent = room.roomId;
    const detail = await roomDetail(app.token, room.roomId);
    if (detail) app.room = { ...room, ...detail };
    const isMember = Boolean(app.room.memberRole || app.room.isMember);
    if (!isMember) {
      // Any relay account: join the public VIRTUAL channel automatically.
      log('not a member of', app.room.roomId, '- joining');
      try {
        await joinRoomRest(app.token, app.room.roomId);
        log('REST joined', app.room.roomId);
      } catch (e) {
        let why = e.message || 'join refused';
        if (app.room.accessType === 'invitation') why = 'This channel is invitation-only for this account.';
        else if (app.room.hasPassword) why = 'This channel needs a password, which this page does not ask for.';
        throw new Error('Could not join ' + DEFAULT_CHANNEL + ': ' + why);
      }
    }
  } catch (err) {
    ui.channelState.textContent = 'Error';
    ui.channelState.className = 'pill bad';
    setStatus(err.message, 'err');
    if (err.status === 401) { sessionStorage.removeItem(TOKEN_KEY); showLogin(); }
    return;
  }
  openSocket();
}

function openSocket() {
  const socket = io(RELAY, { auth: { token: app.token }, reconnection: true, transports: ['websocket', 'polling'] });
  app.socket = socket;
  socket.on('connect', async () => {
    ui.connDot.className = 'dot warn';
    try {
      const ack = await socket.timeout(5000).emitWithAck('room:join', { roomId: app.room.roomId });
      if (!ack || !ack.ok) throw new Error('Could not join ' + DEFAULT_CHANNEL + ': ' + ((ack && (ack.message || ack.reason)) || 'the channel refused this account.'));
      app.joined = true;
      if (ack.self && ack.self.userId && app.user) app.user.userId = ack.self.userId;
      if (ack.room && ack.room.maxPttSeconds) app.room.maxPttSeconds = ack.room.maxPttSeconds;
      app.speaker = ack.speaker || null;
      ui.connDot.className = 'dot ok';
      ui.channelState.textContent = 'Joined';
      ui.channelState.className = 'pill ok';
      ui.pttBtn.disabled = false; ui.latchBtn.disabled = false;
      log('room joined', app.room.roomId, 'maxPttSeconds', app.room.maxPttSeconds);
      if (!app.latch) {
        app.latch = new Latch({
          socket, token: app.token, room: app.room, selfId: app.user && app.user.userId,
          onChange: renderLatch,
          onLevel: (v) => { ui.meterFill.style.width = Math.round(v * 100) + '%'; },
        });
        renderLatch(app.latch.snapshot());
      } else {
        app.latch.selfId = app.user && app.user.userId;
        if (app.latch.latched && !app.latch.segment) app.latch.requestFloor();
      }
      if (app.latch && ack.iceServers) app.latch.sender.setIceServers(ack.iceServers);
      updateSpeakerInfo();
      if (!(app.latch && app.latch.latched)) setStatus('Ready. Hold PTT to talk, or tap Latch Mic.');
    } catch (err) {
      app.joined = false;
      ui.channelState.textContent = 'Join failed';
      ui.channelState.className = 'pill bad';
      setStatus(err.message, 'err');
      log('room:join failed', err.message);
    }
  });
  socket.on('disconnect', (reason) => {
    app.joined = false;
    ui.connDot.className = 'dot bad';
    ui.channelState.textContent = 'Disconnected';
    ui.channelState.className = 'pill bad';
    log('socket disconnect', reason);
  });
  socket.on('connect_error', (err) => { ui.connDot.className = 'dot bad'; log('connect_error', err.message); });
  socket.on('speaker:changed', (p) => { app.speaker = (p && p.speaker) || null; updateSpeakerInfo(); });
  socket.on('room:participants', (p) => { if (p && p.speaker !== undefined) { app.speaker = p.speaker; updateSpeakerInfo(); } });
  clearInterval(app.ticker);
  app.ticker = setInterval(tick, 250);
}

// ---------- big PTT: press and hold ----------
async function pttDown(e) {
  if (e) e.preventDefault();
  const l = app.latch;
  if (!l || ui.pttBtn.disabled) return;
  if (l.latched && l.mode === 'latch') { setStatus('Latch Mic is on. Tap it to unlatch first.'); return; }
  if (app.pttHeld) return;
  app.pttHeld = true;
  try { if (e && e.pointerId !== undefined) ui.pttBtn.setPointerCapture(e.pointerId); } catch (err) {}
  await l.start('ptt');
  if (!app.pttHeld && l.latched && l.mode === 'ptt') await l.stop('ptt-release'); // released while mic was opening
}
async function pttUp(e) {
  if (e) e.preventDefault();
  if (!app.pttHeld) return;
  app.pttHeld = false;
  const l = app.latch;
  if (l && l.latched && l.mode === 'ptt') await l.stop('ptt-release');
}
ui.pttBtn.addEventListener('pointerdown', pttDown);
ui.pttBtn.addEventListener('pointerup', pttUp);
ui.pttBtn.addEventListener('pointercancel', pttUp);
ui.pttBtn.addEventListener('lostpointercapture', pttUp);
ui.pttBtn.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.repeat) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  e.preventDefault(); pttDown();
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') { e.preventDefault(); pttUp(); } });

// ---------- small Latch Mic: tap to lock on/off ----------
ui.latchBtn.addEventListener('click', async () => {
  const l = app.latch;
  if (!l) return;
  if (l.latched && l.mode === 'latch') {
    await l.stop('unlatched');
    releaseWakeLock();
  } else if (l.latched && l.mode === 'ptt') {
    setStatus('Release PTT before using Latch Mic.');
  } else {
    acquireWakeLock();
    // hearSpeaker setting: plain mic mode unless the user unticked it
    l.latchPlainMic = ui.hearSpeaker.checked;
    await l.start('latch');
  }
});

// Don't leave the floor held if the page is closed.
window.addEventListener('pagehide', () => {
  const l = app.latch;
  if (l && l.segment && l.segment.floorToken && app.socket) {
    try { app.socket.emit('ptt:release', { roomId: app.room.roomId, token: l.segment.floorToken }); } catch (e) {}
  }
});

// ---------- start ----------
(async function start() {
  const saved = sessionStorage.getItem(TOKEN_KEY);
  if (saved) {
    try {
      const data = await me(saved);
      app.token = saved;
      app.user = data.user;
      showMain();
      await connectChannel();
      return;
    } catch (e) { sessionStorage.removeItem(TOKEN_KEY); }
  }
  showLogin();
})();
