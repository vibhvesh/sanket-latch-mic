// Transmit state machine for two modes that share one floor:
//  - 'latch': small Latch Mic button. Tap on -> keeps the floor until tapped again.
//             Plain mic mode (echo cancellation / noise suppression / AGC off) so it hears the phone's own speaker.
//  - 'ptt':   big Push-to-Talk button. Hold to transmit, release to stop. Normal mic processing (all on).
// The relay limits one transmission to the channel's maxPttSeconds, so while still active the
// transmission is ended shortly before that limit (clip saved like the normal client does),
// and the floor is requested again straight away.
import { BUSY_RETRY_MS, SEGMENT_MARGIN_S } from './config.js';
import { saveClip, transcribeClip } from './api.js';
import { startVoiceCapture, blobToBase64, transcriptForClip } from './capture.js';
import { Sender } from './sender.js';
import { Meter } from './meter.js';
import { log } from './log.js';

export class Latch {
  constructor({ socket, token, room, selfId, onChange, onLevel }) {
    this.latchPlainMic = true;
    this.socket = socket;
    this.token = token;
    this.room = room;           // { roomId, roomName, maxPttSeconds }
    this.selfId = selfId;
    this.onChange = onChange || (() => {});
    this.sender = new Sender(socket, room.roomId);
    this.meter = new Meter(onLevel || (() => {}));
    this.latched = false;       // "active": wants the floor (latched OR PTT held)
    this.mode = null;           // 'latch' | 'ptt' | null
    this.state = 'idle';        // idle | requesting | busy | listening | releasing
    this.floorToken = '';
    this.segment = null;        // { transmissionId, capture, startedAt, timer }
    this.latchedAt = 0;
    this.retryTimer = null;
    this.clipsSaved = 0;
    this.clipsFailed = 0;
    this.segments = 0;
    this.message = '';
    this.pendingSaves = [];
    this.requesting = false;
    this.ending = null;
    this.stopping = false;     // true while stop()/unlatch() is running (clip save may take seconds)
    this.stopPromise = null;
    this.opSeq = 0;            // incremented by every start and every stop; a finishing stop never clobbers a newer start
    this.cancelSeq = 0;         // incremented by every hard unlatch; cancels starts queued behind a stop
    this.heldTokens = new Set(); // floor tokens granted to us and not yet released
    this.voiceGate = false;     // latch mode: mute the outgoing track while near-silent
    this.gateTimer = null;
    this.onTransmit = null;
    this.onMicStream = null;   // callback(stream|null) so the player can refuse to play the local mic     // callback(active) so the page can hard-mute playback
    this.bindSocket();
  }

  snapshot() {
    return {
      latched: this.latched, mode: this.mode, state: this.state, message: this.message, latchedAt: this.latchedAt,
      segmentStartedAt: this.segment ? this.segment.startedAt : 0, clipsSaved: this.clipsSaved, stopping: this.stopping,
      clipsFailed: this.clipsFailed, segments: this.segments, peers: this.sender.peerStates(),
    };
  }
  emit() { this.onChange(this.snapshot()); }
  setState(state, message) { this.state = state; if (message !== undefined) this.message = message; this.emit(); }

  bindSocket() {
    const s = this.socket;
    s.on('ptt:add-listener', ({ userId }) => {
      if (this.state === 'listening' && userId) this.sender.offerTo(userId).catch((e) => log('offer error', e.message));
    });
    s.on('ptt:drop-listener', ({ userId }) => { if (userId) this.sender.closeOutbound(userId); });
    s.on('webrtc:signal', ({ fromUserId, kind, data }) => {
      this.sender.handle(fromUserId, kind, data).catch((e) => log('signal error', e.message));
    });
    s.on('ptt:revoked', (p) => {
      log('ptt:revoked', p || {});
      if (this.state !== 'listening') return;
      this.endSegment('revoked').then(() => { if (this.latched) this.requestFloor(); });
    });
    s.on('speaker:changed', (p) => {
      const sp = p && p.speaker;
      if (this.state === 'listening' && sp && sp.userId !== this.selfId) {
        log('floor taken by', sp.username || sp.userId);
        this.endSegment('lost').then(() => { if (this.latched) this.scheduleRetry('Channel busy'); });
      }
      if (this.state === 'listening' && !sp) {
        this.endSegment('ended').then(() => { if (this.latched) this.requestFloor(); });
      }
    });
    s.on('disconnect', () => {
      if (this.segment) this.endSegment('disconnect');
    });
  }

  // Start transmitting. mode 'latch' = plain mic (hear phone speaker), 'ptt' = normal mic processing.
  async start(mode) {
    if (this.latched) return;
    if (this.stopping && this.stopPromise) {
      // A previous stop is still finishing (saving its clip). Wait for it instead of racing it.
      const cancel = this.cancelSeq;
      try { await this.stopPromise; } catch (e) {}
      if (this.latched || cancel !== this.cancelSeq) return;
    }
    this.opSeq += 1;
    const seq = this.opSeq;
    this.latched = true;
    this.mode = mode;
    this.latchedAt = Date.now();
    if (this.onTransmit) this.onTransmit(true);
    this.setState('requesting', 'Opening microphone…');
    let stream;
    try {
      stream = await this.sender.openMic(mode === 'latch' && this.latchPlainMic);
    } catch (e) {
      log('mic error', e.name, e.message);
      if (seq !== this.opSeq) {
        if (this.latched || this.stopping) return;
        // The user already stopped while the microphone was opening; stay idle.
        if (this.state === 'idle') return;
      }
      this.latched = false; this.mode = null;
      if (this.onTransmit) this.onTransmit(false);
      this.setState('idle', e.name === 'NotAllowedError' ? 'Microphone permission denied.' : 'Could not open the microphone.');
      return;
    }
    if (!this.latched || seq !== this.opSeq) {
      // Stopped while the microphone was opening: release the stream that arrived late.
      if (this.sender.stream === stream) {
        this.sender.closeMic(); this.meter.stopMeter();
        if (this.onMicStream) this.onMicStream(null);
      } else {
        stream.getTracks().forEach((t) => t.stop());
      }
      return;
    }
    try {
      this.meter.start(stream);
      if (this.onMicStream) this.onMicStream(stream);
      if (mode === 'latch' && this.voiceGate) this.startGate(stream);
    } catch (e) {
      log('mic error', e.name, e.message);
      await this.stop('mic-error');
      this.setState('idle', 'Could not open the microphone.');
      return;
    }
    await this.requestFloor();
  }
  latchOn() { return this.start('latch'); }

  // Voice gate: while latched, the outgoing mic track is disabled during near-silence and
  // re-enabled as soon as sound is detected (with a short hangover so word ends are kept).
  startGate(stream) {
    this.stopGate();
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    const OPEN = 0.06, HANG_MS = 700;
    let lastLoud = Date.now(); // start open
    track.enabled = true;
    this.gateTimer = setInterval(() => {
      const lvl = this.meter.level || 0;
      const now = Date.now();
      if (lvl >= OPEN) lastLoud = now;
      const open = now - lastLoud < HANG_MS;
      if (track.enabled !== open) { track.enabled = open; log('voice gate', open ? 'open' : 'closed (silence)'); }
    }, 50);
    this.gateTrack = track;
  }
  stopGate() {
    if (this.gateTimer) clearInterval(this.gateTimer);
    this.gateTimer = null;
    if (this.gateTrack) { try { this.gateTrack.enabled = true; } catch (e) {} }
    this.gateTrack = null;
  }

  // Stop transmitting and release the floor. Safe to call repeatedly.
  // While it runs, `stopping` is true and taps on Latch Mic cannot start a new latch (see app.js),
  // and start() waits for it, so a slow clip save can never leave latched=true with the floor held.
  async stop(reason = 'unlatched') {
    if (this.stopping && this.stopPromise) {
      this.latched = false;
      clearTimeout(this.retryTimer);
      return this.stopPromise;
    }
    if (!this.latched && !this.segment && !this.requesting && this.heldTokens.size === 0) {
      if (this.mode !== null || (this.state !== 'idle')) { this.mode = null; this.setState('idle', this.message); }
      return;
    }
    this.opSeq += 1;
    const seq = this.opSeq;
    this.stopping = true;
    const p = this._stop(reason, seq);
    this.stopPromise = p;
    try { await p; } finally {
      if (this.stopPromise === p) { this.stopPromise = null; this.stopping = false; }
    }
  }

  async _stop(reason, seq) {
    const mode = this.mode;
    this.latched = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.setState('releasing', 'Stopping…');
    try {
      await this.endSegment(reason);
      // Release any token granted by an in-flight request that completed without a segment.
      for (const tok of Array.from(this.heldTokens)) await this.releaseToken(tok);
      this.sender.stopAll();
      if (this.onMicStream) this.onMicStream(null);
      this.meter.stopMeter();
      this.sender.closeMic();
      // Clip saves continue in the background; don't let a slow upload keep the latch "stopping" forever.
      await Promise.race([
        Promise.allSettled(this.pendingSaves),
        new Promise((r) => setTimeout(r, 15000)),
      ]);
    } catch (e) {
      log('stop error', e && e.message);
    }
    if (this.opSeq !== seq) { log('stop finished after a newer start/stop; leaving state alone'); return; }
    this.latched = false;
    this.mode = null;
    this.stopGate();
    if (this.onTransmit) this.onTransmit(false);
    let msg = 'Stopped.';
    if (reason === 'auto') msg = 'Latch auto-released after the time limit.';
    else if (mode === 'ptt') msg = 'Ready. Hold PTT to talk, or tap Latch Mic.';
    this.stopping = false;
    this.setState('idle', msg);
  }

  // Hard stop (UNLATCH button): works in any state, idempotent.
  async unlatch(reason = 'unlatch') {
    this.cancelSeq += 1;
    this.latched = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    log('unlatch', reason);
    const stopping = this.stop(reason);
    const seq = this.opSeq;
    await stopping;
    // A newer session started after this stop finished is not ours to tear down.
    if (this.latched && this.opSeq !== seq) return;
    if (this.stopping) return;
    // Belt and braces: make sure nothing is left held.
    if (this.segment) await this.endSegment(reason);
    if (this.latched) return;
    for (const tok of Array.from(this.heldTokens)) {
      await this.releaseToken(tok);
      if (this.latched) return;
    }
    if (this.stopping) return;
    this.latched = false;
    this.mode = null;
    this.stopGate();
    this.sender.stopAll();
    this.sender.closeMic();
    this.meter.stopMeter();
    if (this.onMicStream) this.onMicStream(null);
    if (this.onTransmit) this.onTransmit(false);
    if (this.state !== 'idle') this.setState('idle', 'Stopped.');
  }

  latchOff(reason) { return this.stop(reason); }

  scheduleRetry(message) {
    if (!this.latched) return;
    clearTimeout(this.retryTimer);
    this.setState('busy', message);
    const [a, b] = BUSY_RETRY_MS;
    this.retryTimer = setTimeout(() => this.requestFloor(), a + Math.random() * (b - a));
  }

  async requestFloor() {
    if (!this.latched || this.segment || this.requesting) return;
    this.requesting = true;
    try { await this._requestFloor(); } finally { this.requesting = false; }
  }

  async _requestFloor() {
    if (!this.latched || this.segment) return;
    if (!this.socket.connected) { this.scheduleRetry('Reconnecting…'); return; }
    this.setState('requesting', 'Requesting the channel…');
    let result;
    try {
      result = await this.socket.timeout(5000).emitWithAck('ptt:request', { roomId: this.room.roomId });
    } catch (e) {
      log('ptt:request error', e.message);
      this.scheduleRetry('Could not reach the server, retrying…');
      return;
    }
    if (!this.latched) {
      if (result && result.ok && result.token) await this.releaseToken(result.token);
      return;
    }
    if (!result || !result.ok) {
      const reason = (result && result.reason) || 'unknown';
      log('ptt denied', reason, (result && result.message) || '');
      this.scheduleRetry(reason === 'busy' ? 'Channel busy' : ((result && result.message) || 'Not granted (' + reason + '), retrying…'));
      return;
    }
    this.floorToken = result.token || '';
    if (this.floorToken) this.heldTokens.add(this.floorToken);
    const stream = this.sender.stream;
    if (!stream) { await this.releaseToken(this.floorToken); return; }
    const capture = startVoiceCapture(stream);
    const maxS = Number(this.room.maxPttSeconds) || 60;
    const segMs = Math.max(5, maxS - SEGMENT_MARGIN_S) * 1000;
    this.segment = { transmissionId: result.transmissionId || '', capture, startedAt: Date.now(), timer: null, floorToken: this.floorToken };
    this.segments += 1;
    this.setState('listening', this.mode === 'ptt' ? 'Transmitting' : 'Listening');
    log('floor granted (' + this.mode + '), tx', this.segment.transmissionId, 'peers', (result.peers || []).length, 'segment max s', maxS);
    for (const peer of result.peers || []) {
      this.sender.offerTo(peer.userId).catch((e) => log('offer error', e.message));
    }
    const seg = this.segment;
    seg.timer = setTimeout(async () => {
      if (this.segment !== seg) return;
      await this.endSegment('segment-limit');
      if (this.latched) this.requestFloor();
    }, segMs);
  }

  async releaseToken(tok) {
    if (!tok) return;
    this.heldTokens.delete(tok);
    try {
      const r = await this.socket.timeout(4000).emitWithAck('ptt:release', { roomId: this.room.roomId, token: tok });
      log('ptt:release', r || {});
    } catch (e) {
      try { this.socket.emit('ptt:release', { roomId: this.room.roomId, token: tok }); } catch (e2) {}
      log('ptt:release ack timeout, re-sent');
    }
  }

  async endSegment(reason) {
    if (this.ending) return this.ending;
    this.ending = this._endSegment(reason);
    try { await this.ending; } finally { this.ending = null; }
  }

  async _endSegment(reason) {
    const seg = this.segment;
    if (!seg) return;
    this.segment = null;
    clearTimeout(seg.timer);
    const pending = seg.capture.stop();
    this.sender.stopSending();
    if (reason !== 'revoked' && reason !== 'lost' && reason !== 'ended') await this.releaseToken(seg.floorToken);
    else this.heldTokens.delete(seg.floorToken);
    this.floorToken = '';
    log('segment end', reason);
    const durationMs = Date.now() - seg.startedAt;
    const save = this.saveSegment(seg.transmissionId, pending, durationMs);
    this.pendingSaves.push(save);
    save.finally(() => { this.pendingSaves = this.pendingSaves.filter((p) => p !== save); });
  }

  async saveSegment(transmissionId, pending, durationMs) {
    if (!transmissionId) return;
    try {
      const recorded = await pending.blob;
      if (!recorded || !recorded.blob || recorded.blob.size < 1) { log('nothing recorded for', transmissionId); return; }
      const audioBase64 = await blobToBase64(recorded.blob);
      const spoken = await transcriptForClip(this.token, { audioBase64, mimeType: recorded.mimeType }, transcribeClip);
      await saveClip(this.token, this.room.roomId, {
        transmissionId, audioBase64, mimeType: recorded.mimeType,
        transcript: spoken.transcript, transcriptLang: spoken.transcriptLang, targetLang: null, durationMs,
      });
      this.clipsSaved += 1;
      log('clip saved', transmissionId, recorded.blob.size, 'bytes', spoken.transcript ? '“' + spoken.transcript.slice(0, 80) + '”' : '(no transcript)');
    } catch (e) {
      this.clipsFailed += 1;
      log('clip save failed', e.message);
    }
    this.emit();
  }
}
