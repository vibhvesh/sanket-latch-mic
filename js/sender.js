// Outbound-only WebRTC audio, mirroring the relay web client's AudioEngine (audio.js):
// the speaker creates an offer for each listener and relays SDP/ICE over socket 'webrtc:signal'.
// Incoming audio is never played here.
import { ICE_SERVERS } from './config.js';
import { log } from './log.js';

export class Sender {
  constructor(socket, roomId) {
    this.socket = socket;
    this.roomId = roomId;
    this.stream = null;
    this.outbound = new Map(); // userId -> { pc, ice: [], closed }
    this.earlyIce = new Map();
    this.iceServers = ICE_SERVERS;
    this.generation = 0;
  }

  setIceServers(servers) { if (Array.isArray(servers) && servers.length) this.iceServers = servers; }

  sendSignal(to, kind, data) {
    this.socket.emit('webrtc:signal', { roomId: this.roomId, to, kind, data });
  }

  async openMic(hearSpeaker) {
    this.closeMic();
    const audio = hearSpeaker
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    const track = this.stream.getAudioTracks()[0];
    try { log('mic open, settings:', track.getSettings ? track.getSettings() : {}); } catch (e) {}
    return this.stream;
  }

  closeMic() {
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  async offerTo(userId) {
    if (!this.stream || this.outbound.has(userId)) return;
    const generation = this.generation;
    const entry = { pc: null, ice: this.earlyIce.get(userId) || [], closed: false };
    this.earlyIce.delete(userId);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    entry.pc = pc;
    this.outbound.set(userId, entry);
    this.stream.getTracks().forEach((track) => pc.addTrack(track, this.stream));
    pc.onicecandidate = (event) => {
      log('local ice', userId.slice(0, 8), event.candidate ? event.candidate.candidate.slice(0, 60) : '(end)');
      if (event.candidate && !entry.closed) this.sendSignal(userId, 'ice', event.candidate.toJSON ? event.candidate.toJSON() : event.candidate);
    };
    pc.onconnectionstatechange = () => {
      log('peer', userId.slice(0, 8), 'connection', pc.connectionState);
    };
    const offer = await pc.createOffer();
    if (generation !== this.generation || entry.closed) { this.closeOutbound(userId); return; }
    await pc.setLocalDescription(offer);
    this.sendSignal(userId, 'offer', { type: pc.localDescription.type, sdp: pc.localDescription.sdp });
    log('offer sent to', userId.slice(0, 8));
  }

  async handle(fromUserId, kind, data) {
    if (kind === 'offer') {
      // Someone else is speaking and offers us audio. We do not answer or play it (no echo loop).
      return;
    }
    if (kind === 'answer') {
      const entry = this.outbound.get(fromUserId);
      if (!entry || !entry.pc) return;
      const desc = typeof data === 'string' ? { type: 'answer', sdp: data } : data;
      await entry.pc.setRemoteDescription(new RTCSessionDescription(desc));
      await this.flush(entry);
      log('answer from', fromUserId.slice(0, 8));
      return;
    }
    if (kind === 'ice') {
      const entry = this.outbound.get(fromUserId);
      if (!entry || !entry.pc) {
        const list = this.earlyIce.get(fromUserId) || [];
        if (list.length < 32) list.push(data);
        this.earlyIce.set(fromUserId, list);
        return;
      }
      if (!entry.pc.remoteDescription) { entry.ice.push(data); return; }
      try { await entry.pc.addIceCandidate(new RTCIceCandidate(data)); } catch (e) {}
    }
  }

  async flush(entry) {
    while (entry.ice.length && !entry.closed) {
      const c = entry.ice.shift();
      try { await entry.pc.addIceCandidate(new RTCIceCandidate(c)); } catch (e) {}
    }
  }

  closeOutbound(userId) {
    const entry = this.outbound.get(userId);
    if (!entry) return;
    entry.closed = true;
    try { entry.pc && entry.pc.close(); } catch (e) {}
    this.outbound.delete(userId);
  }

  peerStates() {
    const out = {};
    for (const [id, e] of this.outbound) out[id.slice(0, 8)] = e.pc ? e.pc.connectionState : 'none';
    return out;
  }

  // Stop sending to listeners but keep the mic open (used between segments).
  stopSending() {
    this.generation += 1;
    for (const [uid] of [...this.outbound]) {
      try { this.socket.emit('webrtc:stop', { roomId: this.roomId, to: uid }); } catch (e) {}
      this.closeOutbound(uid);
    }
    this.earlyIce.clear();
  }

  stopAll() { this.stopSending(); this.closeMic(); }
}
