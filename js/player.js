// In-page playback of the channel's incoming audio, mirroring the relay web client's
// listener side (audio.js): the speaker sends a WebRTC offer over 'webrtc:signal', we answer,
// and play the remote track through a real <audio> element.
// Hard mute: while this page is transmitting (latch or PTT) playback is fully muted and paused.
// Fallback: if WebRTC receive fails, saved clips are played instead while not transmitting.
import { RELAY, ICE_SERVERS } from './config.js';
import { log } from './log.js';

const CONNECT_TIMEOUT_MS = 8000;
const CLIP_POLL_MS = 5000;

export class Player {
  constructor({ socket, roomId, token, selfUserId, onChange }) {
    this.socket = socket;
    this.roomId = roomId;
    this.token = token;
    this.selfUserId = selfUserId || '';
    this.onChange = onChange || (() => {});
    this.iceServers = ICE_SERVERS;
    this.enabled = true;        // speaker toggle
    this.hardMuted = false;     // transmitting
    this.inbound = new Map();   // fromUserId -> { pc, ice, closed, audio, stream }
    this.earlyIce = new Map();
    this.unlocked = false;
    this.webrtcOk = false;      // at least one inbound connection worked
    this.fallback = false;      // clip playback fallback active
    this.fallbackReason = '';
    this.seenClips = new Set();
    this.clipQueue = [];
    this.clipAudio = null;
    this.clipPlaying = false;
    this.pollTimer = null;
    this.startedAt = Date.now();
    this.bindSocket();
  }

  setIceServers(servers) { if (Array.isArray(servers) && servers.length) this.iceServers = servers; }

  snapshot() {
    const inbound = {};
    for (const [id, e] of this.inbound) inbound[id.slice(0, 8)] = e.pc ? e.pc.connectionState : 'none';
    const audible = [...this.inbound.values()].some((e) => e.audio && !e.audio.muted && !e.audio.paused);
    return {
      enabled: this.enabled, hardMuted: this.hardMuted, inbound, audible,
      webrtcOk: this.webrtcOk, fallback: this.fallback, fallbackReason: this.fallbackReason,
      clipPlaying: this.clipPlaying, clipMuted: this.clipAudio ? this.clipAudio.muted : null,
      elements: [...this.inbound.values()].map((e) => e.audio ? { muted: e.audio.muted, paused: e.audio.paused } : null),
    };
  }
  emit() { this.onChange(this.snapshot()); }

  bindSocket() {
    const s = this.socket;
    s.on('webrtc:signal', ({ fromUserId, kind, data }) => {
      this.handle(fromUserId, kind, data).catch((e) => log('playback signal error', e.message));
    });
    s.on('webrtc:stop', ({ fromUserId }) => { this.closeInbound(fromUserId); });
    s.on('clip:saved', () => { if (this.fallback) this.pollClips(); });
    s.on('speaker:changed', (p) => { if (!(p && p.speaker)) { /* speaker finished */ } });
  }

  sendSignal(to, kind, data) {
    this.socket.emit('webrtc:signal', { roomId: this.roomId, to, kind, data });
  }

  // Called from a user gesture so later autoplay is allowed.
  unlock() {
    this.unlocked = true;
    if (this.shouldPlay()) {
      for (const e of this.inbound.values()) if (e.audio) e.audio.play().catch(() => {});
    }
  }

  shouldPlay() { return this.enabled && !this.hardMuted; }

  // Local mic stream, registered by the page. It must never be played by any element here.
  setLocalStream(stream) { this.localStream = stream || null; }
  isLocal(stream) {
    if (!stream || !this.localStream) return false;
    if (stream === this.localStream) return true;
    const ids = new Set(this.localStream.getTracks().map((t) => t.id));
    return stream.getTracks().some((t) => ids.has(t.id));
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    log('speaker', this.enabled ? 'on' : 'off');
    this.applyMute();
  }

  // Hard mute while transmitting; resume only after release/unlatch.
  setHardMute(on) {
    on = Boolean(on);
    if (this.hardMuted === on) return;
    this.hardMuted = on;
    log('playback', on ? 'HARD MUTED (transmitting)' : 'resumed (not transmitting)');
    if (on) {
      this.clipQueue = [];
      if (this.clipAudio) { try { this.clipAudio.pause(); } catch (e) {} this.clipPlaying = false; }
    }
    this.applyMute();
    if (!on && this.fallback) this.pollClips();
  }

  applyMute() {
    const play = this.shouldPlay();
    for (const e of this.inbound.values()) {
      if (!e.audio) continue;
      e.audio.muted = !play;
      e.audio.volume = play ? 1 : 0;
      if (!play) { try { e.audio.pause(); } catch (err) {} }
      else e.audio.play().catch(() => {});
      if (e.stream) e.stream.getAudioTracks().forEach((t) => { t.enabled = play; });
    }
    if (this.clipAudio) {
      this.clipAudio.muted = !play;
      if (!play) { try { this.clipAudio.pause(); } catch (err) {} this.clipPlaying = false; }
    }
    this.emit();
  }

  async handle(fromUserId, kind, data) {
    if (kind === 'offer') {
      this.closeInbound(fromUserId);
      const queued = this.earlyIce.get(fromUserId) || [];
      this.earlyIce.delete(fromUserId);
      const entry = { pc: null, ice: queued, closed: false, audio: null, stream: null, timer: null };
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      entry.pc = pc;
      this.inbound.set(fromUserId, entry);
      pc.onicecandidate = (event) => {
        if (event.candidate && !entry.closed) this.sendSignal(fromUserId, 'ice', event.candidate.toJSON ? event.candidate.toJSON() : event.candidate);
      };
      pc.ontrack = (event) => {
        if (entry.closed) return;
        const stream = event.streams && event.streams[0] && event.streams[0].getAudioTracks().length ? event.streams[0] : new MediaStream([event.track]);
        this.attach(entry, stream);
      };
      pc.onconnectionstatechange = () => {
        log('playback peer', fromUserId.slice(0, 8), pc.connectionState);
        if (pc.connectionState === 'connected') { this.webrtcOk = true; clearTimeout(entry.timer); this.emit(); }
        if (pc.connectionState === 'failed') this.markFallback('WebRTC connection failed');
        this.emit();
      };
      const desc = typeof data === 'string' ? { type: 'offer', sdp: data } : data;
      await pc.setRemoteDescription(new RTCSessionDescription(desc));
      if (entry.closed) return;
      await this.flush(entry);
      const answer = await pc.createAnswer();
      if (entry.closed) return;
      await pc.setLocalDescription(answer);
      this.sendSignal(fromUserId, 'answer', { type: pc.localDescription.type, sdp: pc.localDescription.sdp });
      log('playback: answered offer from', fromUserId.slice(0, 8), this.hardMuted ? '(muted, transmitting)' : '');
      entry.timer = setTimeout(() => {
        if (!entry.closed && pc.connectionState !== 'connected') this.markFallback('WebRTC receive did not connect');
      }, CONNECT_TIMEOUT_MS);
      this.emit();
      return;
    }
    if (kind === 'answer') return; // answers to our outbound offers are handled by Sender
    if (kind === 'ice') {
      const entry = this.inbound.get(fromUserId);
      if (!entry || !entry.pc) {
        // could be ICE for an outbound connection; Sender handles those separately
        const list = this.earlyIce.get(fromUserId) || [];
        if (list.length < 32) list.push(data);
        this.earlyIce.set(fromUserId, list);
        return;
      }
      if (!entry.pc.remoteDescription) { entry.ice.push(data); return; }
      try { await entry.pc.addIceCandidate(new RTCIceCandidate(data)); } catch (e) {}
    }
  }

  // Route check used by Sender: is this ICE for an inbound (playback) connection?
  isInbound(fromUserId) { return this.inbound.has(fromUserId); }

  async flush(entry) {
    while (entry.ice.length && !entry.closed) {
      const c = entry.ice.shift();
      try { await entry.pc.addIceCandidate(new RTCIceCandidate(c)); } catch (e) {}
    }
  }

  attach(entry, stream) {
    if (this.isLocal(stream)) { log('refused to play the local microphone stream'); return; }
    entry.stream = stream;
    if (!entry.audio) {
      entry.audio = new Audio();
      entry.audio.autoplay = true;
      entry.audio.playsInline = true;
      entry.audio.setAttribute('playsinline', '');
    }
    const play = this.shouldPlay();
    entry.audio.muted = !play;
    entry.audio.volume = play ? 1 : 0;
    stream.getAudioTracks().forEach((t) => { t.enabled = play; });
    entry.audio.srcObject = stream;
    if (play) entry.audio.play().catch(() => log('playback blocked until you tap the page'));
    log('playback: receiving audio', play ? '(playing)' : '(muted)');
    this.emit();
  }

  closeInbound(userId) {
    const entry = this.inbound.get(userId);
    if (!entry) return;
    entry.closed = true;
    clearTimeout(entry.timer);
    try { entry.pc && entry.pc.close(); } catch (e) {}
    if (entry.audio) { try { entry.audio.pause(); } catch (e) {} entry.audio.srcObject = null; }
    this.inbound.delete(userId);
    this.emit();
  }

  // ---------- clip fallback ----------
  markFallback(reason) {
    if (this.fallback) return;
    this.fallback = true;
    this.fallbackReason = reason;
    log('playback fallback to saved clips:', reason);
    this.initClips().then(() => { this.pollTimer = setInterval(() => this.pollClips(), CLIP_POLL_MS); });
    this.emit();
  }

  async fetchClips() {
    const res = await fetch(RELAY + '/api/rooms/' + encodeURIComponent(this.roomId) + '/clips', { headers: { Authorization: 'Bearer ' + this.token } });
    if (!res.ok) throw new Error('clips HTTP ' + res.status);
    const data = await res.json();
    return data.clips || [];
  }

  async initClips() {
    try {
      const clips = await this.fetchClips();
      clips.forEach((c) => this.seenClips.add(c.clipId));
    } catch (e) { log('clip list failed', e.message); }
  }

  async pollClips() {
    if (!this.fallback) return;
    try {
      const clips = await this.fetchClips();
      const fresh = clips.filter((c) => !this.seenClips.has(c.clipId)).reverse();
      for (const c of fresh) {
        this.seenClips.add(c.clipId);
        if (c.userId && this.selfUserId && c.userId === this.selfUserId) continue; // never replay our own
        if (!this.shouldPlay()) continue; // transmitting: skip
        this.clipQueue.push(c);
      }
      this.playNextClip();
    } catch (e) { log('clip poll failed', e.message); }
  }

  async playNextClip() {
    if (this.clipPlaying || !this.clipQueue.length || !this.shouldPlay()) return;
    const clip = this.clipQueue.shift();
    this.clipPlaying = true;
    try {
      const res = await fetch(RELAY + '/api/rooms/' + encodeURIComponent(this.roomId) + '/clips/' + encodeURIComponent(clip.clipId) + '/audio',
        { headers: { Authorization: 'Bearer ' + this.token } });
      if (!res.ok) throw new Error('clip audio HTTP ' + res.status);
      const blob = await res.blob();
      if (!this.shouldPlay()) { this.clipPlaying = false; return; }
      if (!this.clipAudio) { this.clipAudio = new Audio(); this.clipAudio.playsInline = true; }
      this.clipAudio.muted = false;
      this.clipAudio.src = URL.createObjectURL(blob);
      this.clipAudio.onended = () => { this.clipPlaying = false; this.emit(); this.playNextClip(); };
      await this.clipAudio.play();
      log('playing saved clip from', clip.username || 'someone');
    } catch (e) {
      log('clip playback failed', e.message);
      this.clipPlaying = false;
    }
    this.emit();
  }

  stopAll() {
    for (const id of [...this.inbound.keys()]) this.closeInbound(id);
    clearInterval(this.pollTimer);
    if (this.clipAudio) { try { this.clipAudio.pause(); } catch (e) {} }
  }
}
