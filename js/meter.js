// Level meter from the local mic stream (same RMS approach as the relay client).
export class Meter {
  constructor(onLevel) { this.onLevel = onLevel; this.stop = null; this.peak = 0; }
  start(stream) {
    this.stopMeter();
    this.peak = 0;
    this.level = 0;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !stream) return;
    const ctx = new AC();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser); // not connected to destination: nothing is played
    const data = new Uint8Array(analyser.fftSize);
    let raf = 0;
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) { const s = (v - 128) / 128; sum += s * s; }
      const level = Math.min(1, Math.sqrt(sum / data.length) * 4);
      this.level = level;
      if (level > this.peak) this.peak = level;
      this.onLevel(level);
      raf = requestAnimationFrame(tick);
    };
    tick();
    this.stop = () => { cancelAnimationFrame(raf); try { src.disconnect(); } catch (e) {} ctx.close().catch(() => {}); this.onLevel(0); };
  }
  stopMeter() { if (this.stop) this.stop(); this.stop = null; }
}
