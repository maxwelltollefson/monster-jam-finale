/** Procedural WebAudio: blown big-block engine, blower whine, crowd, impact thumps, tire scrub, bottom-out clank. No sample files. */

/** Flavour for impact(): loose dirt thud (default) or a metallic chassis clang. */
export type ImpactKind = 'dirt' | 'metal';

export class EngineAudio {
  ctx: AudioContext | null = null;
  private master!: GainNode;
  private engGain!: GainNode;
  private oscs: OscillatorNode[] = [];
  private oscGains: GainNode[] = [];
  private lp!: BiquadFilterNode;
  private whineGain!: GainNode;
  private crowdGain!: GainNode;
  private crowdFilter!: BiquadFilterNode;
  private noiseBuf!: AudioBuffer;
  private started = false;

  /** Must be called from a user gesture (iOS/Chrome autoplay policy). */
  start() {
    if (this.started) return;
    try {
      const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
      this.ctx = new Ctx();
    } catch { return; }
    const ctx = this.ctx!;
    this.started = true;

    this.master = ctx.createGain();
    this.master.gain.value = 0.85;
    this.master.connect(ctx.destination);

    // ---- noise buffer (used for blower whine + crowd + impacts + scrub) ----
    const len = ctx.sampleRate * 2;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    // ---- engine: fired big-block V8 = 3 layered oscillators through a soft clipper ----
    this.engGain = ctx.createGain();
    this.engGain.gain.value = 0.0;
    this.lp = ctx.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.frequency.value = 900;
    this.lp.Q.value = 1.1;
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) {
      const x = (i / 1023) * 2 - 1;
      curve[i] = Math.tanh(x * 2.2); // gentle growl
    }
    shaper.curve = curve;
    this.engGain.connect(shaper);
    shaper.connect(this.lp);
    this.lp.connect(this.master);

    const ratios = [1, 0.5, 2.02, 3.01];
    const gains = [0.55, 0.5, 0.22, 0.12];
    const types: OscillatorType[] = ['sawtooth', 'square', 'sawtooth', 'square'];
    for (let i = 0; i < ratios.length; i++) {
      const o = ctx.createOscillator();
      o.type = types[i];
      o.frequency.value = 60 * ratios[i];
      const g = ctx.createGain();
      g.gain.value = gains[i];
      o.connect(g); g.connect(this.engGain);
      o.start();
      this.oscs.push(o);
      this.oscGains.push(g);
    }

    // ---- supercharger whine: bandpassed noise that tracks RPM ----
    const whine = ctx.createBufferSource();
    whine.buffer = this.noiseBuf;
    whine.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2600;
    bp.Q.value = 6;
    this.whineGain = ctx.createGain();
    this.whineGain.gain.value = 0.0;
    whine.connect(bp); bp.connect(this.whineGain); this.whineGain.connect(this.master);
    whine.start();

    // ---- crowd: filtered noise bed ----
    const crowd = ctx.createBufferSource();
    crowd.buffer = this.noiseBuf;
    crowd.loop = true;
    crowd.playbackRate.value = 0.7;
    this.crowdFilter = ctx.createBiquadFilter();
    this.crowdFilter.type = 'bandpass';
    this.crowdFilter.frequency.value = 620;
    this.crowdFilter.Q.value = 0.6;
    this.crowdGain = ctx.createGain();
    this.crowdGain.gain.value = 0.05;
    crowd.connect(this.crowdFilter); this.crowdFilter.connect(this.crowdGain);
    this.crowdGain.connect(this.master);
    crowd.start();
  }

  resume() { this.ctx?.resume?.(); }

  /** Feed live engine state every frame. */
  update(rpm: number, throttle: number, speedMps: number, running: boolean) {
    if (!this.started || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const fire = Math.max(18, (rpm / 60) * 4); // V8 firing frequency (4 events / rev)
    for (let i = 0; i < this.oscs.length; i++) {
      const r = [1, 0.5, 2.02, 3.01][i];
      this.oscs[i].frequency.setTargetAtTime(fire * r, t, 0.04);
    }
    const load = running ? 0.35 + 0.65 * Math.min(1, throttle) : 0.25;
    this.engGain.gain.setTargetAtTime(load * 0.35, t, 0.08);
    this.lp.frequency.setTargetAtTime(500 + Math.min(4200, rpm * 0.75) + throttle * 900, t, 0.06);
    this.whineGain.gain.setTargetAtTime(0.02 + Math.min(0.05, speedMps * 0.004) + throttle * 0.02, t, 0.08);
    this.crowdGain.gain.setTargetAtTime(0.045 + Math.min(0.05, speedMps * 0.002), t, 0.4);
  }

  /**
   * Landing / crash thump.
   * @param strength hit magnitude (clamped to 0.15..1 exactly as before)
   * @param kind 'dirt' (default — identical to the original voice) or 'metal'
   *             (tighter body thud, bright high-Q clang, short ringing panel overtone)
   */
  impact(strength: number, kind: ImpactKind = 'dirt') {
    if (!this.started || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const s = Math.min(1, Math.max(0.15, strength));
    const metal = kind === 'metal';

    // ---- low body thud ----
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime((metal ? 150 : 120) * (0.6 + s * 0.6), t);
    thump.frequency.exponentialRampToValueAtTime(metal ? 46 : 38, t + 0.18);
    const g = ctx.createGain();
    g.gain.setValueAtTime((metal ? 0.24 : 0.28) * s, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (metal ? 0.22 : 0.28));
    thump.connect(g); g.connect(this.master);
    thump.start(t); thump.stop(t + 0.3);
    this.dispose(thump, g);

    // ---- crunch (dirt) / clang (metal): bandpassed noise burst ----
    const crunch = ctx.createBufferSource();
    crunch.buffer = this.noiseBuf;
    crunch.playbackRate.value = metal ? 2.4 : 1.5;
    const cf = ctx.createBiquadFilter();
    cf.type = 'bandpass';
    cf.frequency.value = metal ? 2800 : 1100;
    cf.Q.value = metal ? 9 : 1.2;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime((metal ? 0.11 : 0.14) * s, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + (metal ? 0.22 : 0.16));
    crunch.connect(cf); cf.connect(cg); cg.connect(this.master);
    crunch.start(t, Math.random(), 0.24);
    crunch.stop(t + 0.26);
    this.dispose(crunch, cf, cg);

    // ---- metal only: short ringing panel overtone ----
    if (metal) {
      const ring = ctx.createOscillator();
      ring.type = 'triangle';
      ring.frequency.setValueAtTime(1900 + Math.random() * 400, t);
      ring.frequency.exponentialRampToValueAtTime(1200, t + 0.14);
      const rg = ctx.createGain();
      rg.gain.setValueAtTime(0.05 * s, t);
      rg.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
      ring.connect(rg); rg.connect(this.master);
      ring.start(t); ring.stop(t + 0.18);
      this.dispose(ring, rg);
    }
  }

  /**
   * Tire scrub / skid: bandpassed noise burst in the 600–1200 Hz band with a short
   * envelope. Call on hard lateral slip or wheelspin.
   * @param amount 0..1 — scales level, burst length and pitch (clamped to 0.05..1)
   */
  scrub(amount = 0.5) {
    if (!this.started || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const a = Math.min(1, Math.max(0.05, amount));

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    src.playbackRate.value = 0.9 + a * 0.5; // harder scrub = grittier / brighter

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.8;
    bp.frequency.setValueAtTime(600 + 200 * a, t);                  // 610–800 Hz entry
    bp.frequency.linearRampToValueAtTime(1000 + 200 * a, t + 0.12); // sweeps to 1010–1200 Hz

    const dur = 0.12 + a * 0.16; // 0.13–0.28 s burst
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.16 * a, t + 0.012); // fast 12 ms attack
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);

    src.connect(bp); bp.connect(g); g.connect(this.master);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.02);
    this.dispose(src, bp, g);
  }

  /**
   * Chassis bottom-out clank: short low thud (60–90 Hz sine, ~0.12 s decay)
   * plus a metallic knock (short high-Q bandpass noise ~2.5 kHz).
   */
  bottomOut() {
    if (!this.started || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;

    // ---- low thud ----
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    const f = 74 + Math.random() * 14; // 74–88 Hz
    thud.frequency.setValueAtTime(f, t);
    thud.frequency.exponentialRampToValueAtTime(f * 0.7, t + 0.12);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.0001, t);
    tg.gain.linearRampToValueAtTime(0.22, t + 0.006); // 6 ms attack
    tg.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    thud.connect(tg); tg.connect(this.master);
    thud.start(t); thud.stop(t + 0.14);
    this.dispose(thud, tg);

    // ---- metallic knock ----
    const knock = ctx.createBufferSource();
    knock.buffer = this.noiseBuf;
    knock.playbackRate.value = 2.6;
    const kf = ctx.createBiquadFilter();
    kf.type = 'bandpass';
    kf.frequency.setValueAtTime(2500 + Math.random() * 300, t); // ~2.5 kHz
    kf.Q.value = 14; // high-Q = tight metallic ping
    const kg = ctx.createGain();
    kg.gain.setValueAtTime(0.09, t);
    kg.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    knock.connect(kf); kf.connect(kg); kg.connect(this.master);
    knock.start(t, Math.random() * 1.5, 0.09);
    knock.stop(t + 0.1);
    this.dispose(knock, kf, kg);
  }

  /** Crowd roar swell (time up, big air, score reveal). */
  cheer(amount = 0.07, dur = 1.6) {
    if (!this.started || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0, t);
    g.gain.linearRampToValueAtTime(amount, t + 0.25);
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
    this.crowdFilter.connect(g);
    g.connect(this.master);
    setTimeout(() => { try { this.crowdFilter.disconnect(g); g.disconnect(); } catch { /* ignore */ } }, (dur + 0.4) * 1000);
  }

  /** Disconnect a one-shot voice once its source has finished, so nothing leaks. */
  private dispose(onEnd: AudioScheduledSourceNode, ...nodes: AudioNode[]) {
    onEnd.onended = () => {
      try { onEnd.disconnect(); } catch { /* ignore */ }
      for (const n of nodes) { try { n.disconnect(); } catch { /* ignore */ } }
    };
  }
}

export const audio = new EngineAudio();
