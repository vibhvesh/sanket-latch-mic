// UI wiring: login -> join VIRTUAL -> big hold-to-talk PTT + small Latch Mic button.
import { io } from '../vendor/socket.mjs';
import { RELAY, DEFAULT_CHANNEL, DEFAULT_MAX_MINUTES, TOKEN_KEY, USER_KEY } from './config.js';
import { login, me, findRoom, joinRoomRest, resolveChannel, roomDetail } from './api.js';
const FALLBACK_ROOM_ID = 'RM-HLQW';
import { Latch } from './latch.js';
import { Player } from './player.js';
import { Transcripts } from './transcripts.js';

// Channel: ?room=NAME or ?channel=NAME (or a room id like RM-HLQW). Default VIRTUAL.
const _params = new URLSearchParams(location.search);
const WANTED_CHANNEL = (_params.get('room') || _params.get('channel') || DEFAULT_CHANNEL).trim() || DEFAULT_CHANNEL;
import { attachLog, log, getLog } from './log.js';

const $ = (id) => document.getElementById(id);
const ui = {
  loginView: $('loginView'), mainView: $('mainView'), loginForm: $('loginForm'), loginId: $('loginId'), loginPw: $('loginPw'),
  loginErr: $('loginErr'), loginBtn: $('loginBtn'), logoutBtn: $('logoutBtn'), whoami: $('whoami'), connDot: $('connDot'),
  channelName: $('channelName'), channelId: $('channelId'), channelState: $('channelState'), speakerInfo: $('speakerInfo'),
  pttBtn: $('pttBtn'), pttLabel: $('pttLabel'), pttSub: $('pttSub'),
  latchBtn: $('latchBtn'), unlatchBtn: $('unlatchBtn'), latchLabel: $('latchLabel'), latchIcon: $('latchIcon'), meterFill: $('meterFill'),
  elapsed: $('elapsed'), segment: $('segment'), clipsSaved: $('clipsSaved'), statusMsg: $('statusMsg'),
  maxMinutes: $('maxMinutes'), hearSpeaker: $('hearSpeaker'), log: $('log'),
  txList: $('txList'), txState: $('txState'), speakerBtn: $('speakerBtn'), playbackState: $('playbackState'), voiceGate: $('voiceGate'),
};
attachLog(ui.log);

const app = { token: '', user: null, socket: null, room: null, latch: null, joined: false, speaker: null, wakeLock: null, ticker: null, pttHeld: false, transcripts: null, player: null, speakerOn: true };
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
  if (ui.unlatchBtn) {
    const showUnlatch = Boolean(s.latched || s.stopping || s.segmentStartedAt || ['requesting', 'busy', 'listening', 'releasing'].includes(s.state));
    ui.unlatchBtn.classList.toggle('hidden', !showUnlatch);
  }
  ui.latchLabel.innerHTML = latchOn ? (s.state === 'listening' ? 'Listening' : (s.state === 'busy' ? 'Busy…' : 'Latched')) : (s.stopping ? 'Stopping…' : 'Latch<br/>Mic');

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
  renderPlayback();
}

function renderPlayback() {
  const p = app.player;
  if (!ui.playbackState) return;
  if (!p) { ui.playbackState.textContent = ''; return; }
  const ps = p.snapshot();
  let text;
  if (!ps.enabled) text = 'Speaker off';
  else if (ps.hardMuted) text = 'Speaker muted while transmitting';
  else if (ps.fallback) text = 'Speaker on (playing saved clips: live audio unavailable)';
  else if (ps.audible) text = 'Speaker on, playing channel audio';
  else text = 'Speaker on';
  ui.playbackState.textContent = text;
  if (ui.speakerBtn) {
    ui.speakerBtn.textContent = ps.enabled ? '🔊' : '🔇';
    ui.speakerBtn.setAttribute('aria-pressed', ps.enabled ? 'true' : 'false');
    ui.speakerBtn.title = ps.enabled ? 'Speaker on' : 'Speaker off';
  }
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
  if (app.player) { try { app.player.stopAll(); } catch (e) {} }
  if (app.transcripts) { app.transcripts.stop(); app.transcripts = null; }
  app.socket = null; app.latch = null; app.player = null; app.joined = false;
}

// ---------- channel (default VIRTUAL, or ?room= / ?channel=) ----------
async function connectChannel() {
  ui.pttBtn.disabled = true; ui.latchBtn.disabled = true;
  ui.channelState.textContent = 'Joining…';
  ui.channelState.className = 'pill';
  try {
    let room = await findRoom(app.token, WANTED_CHANNEL);
    if (!room) {
      const r = await resolveChannel(app.token, WANTED_CHANNEL) || (WANTED_CHANNEL.toUpperCase() === DEFAULT_CHANNEL ? await resolveChannel(app.token, FALLBACK_ROOM_ID) : null);
      if (r && r.roomId) room = (await roomDetail(app.token, r.roomId)) || r;
    }
    if (!room && WANTED_CHANNEL.toUpperCase() === DEFAULT_CHANNEL) room = await roomDetail(app.token, FALLBACK_ROOM_ID);
    if (!room) throw new Error('Channel ' + WANTED_CHANNEL + ' was not found for this account.');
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
        throw new Error('Could not join ' + WANTED_CHANNEL + ': ' + why);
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
      if (!ack || !ack.ok) throw new Error('Could not join ' + WANTED_CHANNEL + ': ' + ((ack && (ack.message || ack.reason)) || 'the channel refused this account.'));
      app.joined = true;
      if (ack.self && ack.self.userId && app.user) app.user.userId = ack.self.userId;
      if (ack.room && ack.room.maxPttSeconds) app.room.maxPttSeconds = ack.room.maxPttSeconds;
      app.speaker = ack.speaker || null;
      ui.connDot.className = 'dot ok';
      ui.channelState.textContent = 'Joined';
      ui.channelState.className = 'pill ok';
      ui.pttBtn.disabled = false; ui.latchBtn.disabled = false;
      log('room joined', app.room.roomId, 'maxPttSeconds', app.room.maxPttSeconds);
      if (!app.transcripts) {
        app.transcripts = new Transcripts({ socket, roomId: app.room.roomId, token: app.token, listEl: ui.txList, stateEl: ui.txState });
      }
      app.transcripts.start();
      if (!app.player) {
        app.player = new Player({ socket, roomId: app.room.roomId, token: app.token, selfUserId: app.user && app.user.userId, onChange: renderPlayback });
        app.player.setEnabled(app.speakerOn);
      }
      app.player.selfUserId = (app.user && app.user.userId) || app.player.selfUserId;
      if (ack.iceServers) app.player.setIceServers(ack.iceServers);
      if (!app.latch) {
        app.latch = new Latch({
          socket, token: app.token, room: app.room, selfId: app.user && app.user.userId,
          onChange: renderLatch,
          onLevel: (v) => { ui.meterFill.style.width = Math.round(v * 100) + '%'; },
        });
        // Hard mute playback from the moment latch/PTT engages until it is fully released.
        app.latch.onTransmit = (active) => { if (app.player) app.player.setHardMute(active); };
        app.latch.onMicStream = (stream) => { if (app.player) app.player.setLocalStream(stream); };
        app.latch.voiceGate = Boolean(ui.voiceGate && ui.voiceGate.checked);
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

// Browsers allow audio playback only after a user gesture.
window.addEventListener('pointerdown', () => { if (app.player) app.player.unlock(); }, { capture: true });

if (ui.speakerBtn) ui.speakerBtn.addEventListener('click', () => {
  app.speakerOn = !app.speakerOn;
  if (app.player) app.player.setEnabled(app.speakerOn);
  renderPlayback();
});
if (ui.voiceGate) ui.voiceGate.addEventListener('change', () => { if (app.latch) app.latch.voiceGate = ui.voiceGate.checked; });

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
function notifyNativeStopped() {
  // Tell the Android wrapper (if any) that the user stopped, so it stops its background engine
  // and never re-latches the page after an unlock.
  try { if (window.SanketNative && window.SanketNative.userStopped) window.SanketNative.userStopped(); } catch (e) {}
}

let lastToggleReleaseAt = 0;
let queuedLatchStart = 0;
ui.latchBtn.addEventListener('click', async () => {
  const l = app.latch;
  if (!l) return;
  if (!l.latched && lastToggleReleaseAt && Date.now() - lastToggleReleaseAt < 1200) {
    // A quick second tap after releasing (for example while the channel was busy and stopping was instant)
    // is the rest of a double tap, not a request to start transmitting again.
    log('latch tap ignored right after release');
    return;
  }
  if (l.stopping) {
    // Still finishing the previous stop. Never turn this tap into an immediate new latch (release race),
    // but if the latch is off (e.g. after a PTT release) remember the tap and start once the stop
    // completes, unless UNLATCH is tapped meanwhile.
    if (!l.latched && !(lastToggleReleaseAt && Date.now() - lastToggleReleaseAt < 1200)) {
      queuedLatchStart = (queuedLatchStart || 0) + 1;
      const q = queuedLatchStart;
      log('latch tap queued until stopping finishes');
      setStatus('Stopping… starting Latch Mic right after.');
      const pending = l.stopPromise;
      (async () => {
        try { if (pending) await pending; } catch (e) {}
        for (let i = 0; i < 40 && l.stopping; i++) await new Promise((r) => setTimeout(r, 50));
        if (queuedLatchStart !== q) return;
        queuedLatchStart = 0;
        if (l.latched || l.stopping) return;
        acquireWakeLock();
        l.latchPlainMic = ui.hearSpeaker.checked;
        await l.start('latch');
      })();
    } else {
      log('latch tap ignored while stopping');
    }
    return;
  }
  if (l.latched && l.mode === 'latch') {
    lastToggleReleaseAt = Date.now();
    queuedLatchStart = 0;
    notifyNativeStopped();
    await l.stop('unlatched');
    releaseWakeLock();
  } else if (l.latched && l.mode === 'ptt') {
    setStatus('Release PTT before using Latch Mic.');
  } else if (l.latched) {
    // Inconsistent state (latched but no mode): treat the tap as a stop.
    notifyNativeStopped();
    await l.unlatch('unlatched');
    releaseWakeLock();
  } else {
    acquireWakeLock();
    // hearSpeaker setting: plain mic mode unless the user unticked it
    l.latchPlainMic = ui.hearSpeaker.checked;
    await l.start('latch');
  }
});

// ---------- UNLATCH: hard stop, works in any state, idempotent ----------
if (ui.unlatchBtn) ui.unlatchBtn.addEventListener('click', async () => {
  notifyNativeStopped();
  lastToggleReleaseAt = Date.now();
  queuedLatchStart = 0;
  const l = app.latch;
  if (!l) return;
  app.pttHeld = false;
  await l.unlatch('unlatch-button');
  releaseWakeLock();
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
