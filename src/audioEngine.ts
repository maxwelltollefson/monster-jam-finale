/**
 * Engine synthesis: firing-order driven, synthesised at runtime.
 *
 * The synth described here is the PITCH REFERENCE and always runs. It is layered with a bank of
 * real CC0 big-block / monster-truck recordings mapped across the rpm range
 * (`src/audioSamples.ts`, `public/audio/samples/`) which carries the exhaust body/texture; the
 * worklet's `bodyGain` param trims this synth's body while that bank is live. See
 * `public/audio/CREDITS.md` for the recordings' provenance and licences.
 *
 * Two backends behind one interface, both driven by the same engine spec:
 *
 *  - `NativeEngine` — additive/firing-order wavetable engine built only from stock nodes
 *    (two `OscillatorNode`s carrying `PeriodicWave`s whose partials are the Fourier series of
 *    that bank's real combustion pulse train, through a waveshaper, a tracking low-pass, a
 *    chest low shelf and a peaking EQ). 11 nodes total, no per-frame allocation, works in every browser including
 *    iOS Safari over plain http:// (where AudioWorklet does not exist — it is secure-context
 *    only: `BaseAudioContext.audioWorklet` is exposed only in secure contexts, and the iPhone
 *    gets this dev server at http://<lan-ip>:8777). This is the path that always runs.
 *
 *  - `WorkletEngine` — an AudioWorklet firing-order pulse synth (`public/audio/engine-worklet.js`):
 *    every combustion event is a synthesized pressure pulse fired on the audio clock at its
 *    real crank angle, per bank, with per-cylinder charge strength / header delay / blowdown
 *    length / crank angle variance (the race-cam chop), an unstable idle (9.6 + 13.1 Hz lope,
 *    misfire dropouts), three exhaust formant peaks that track the firing line, an asymmetric
 *    overdrive (even + odd orders), a per-firing sub thump, intake growl gated by throttle,
 *    inter-pulse turbulence, exhaust flutter at high rpm, a belt-driven supercharger whine and
 *    a soft, bouncing fuel-cut rev limiter. On top of that sits an EVENT-DRIVEN exhaust pop /
 *    crackle layer (throttle stab, lift-off overrun clusters, rev-limiter cut, idle misfires,
 *    high-rpm throttle changes), each pop a 5-15 ms resonant burst at 150-900 Hz through a
 *    short bowl slap. Used whenever `ctx.audioWorklet` exists (desktop, https, installed PWA);
 *    the native engine is muted under it so the two never double-voice.
 *
 * The firing-order model follows the approach of the MIT-licensed
 * https://github.com/rawcommit-dev/engine-sound-synth (see public/audio/CREDITS.md); the code
 * here is an independent implementation of that model.
 */

import { TRUCK } from './truck';

export interface EngineSpec {
  /** Cylinder numbers in firing order. */
  order: number[];
  /** Cylinders fed by bank A (the rest are bank B). */
  bankA: number[];
  /** Crank degrees in one full cycle: 720 for a four-stroke. */
  cycleDeg: number;
}

/** Blown big-block V8, cross-plane crank — the monster truck's engine. */
export const V8_CROSS: EngineSpec = {
  order: [1, 8, 4, 3, 6, 5, 7, 2],
  bankA: [1, 3, 5, 7],
  cycleDeg: 720,
};

/** Samples in one synthesised cycle of the wavetable. */
const TABLE_N = 1024;
/** Partials kept in the PeriodicWave. Must stay well below TABLE_N / 2. */
const HARMONICS = 160;
/** RPM the pulse shape is baked at; the osc frequency scales the whole table. */
const NOMINAL_RPM = 1900;

/**
 * Supercharger, not turbo. The engine is blown: a belt-driven twin-screw sits on top of the
 * big-block, and a belt has no inertia state, so its whine is a pure multiple of crankshaft rpm
 * and starts on the same sample the throttle does — no spool, no lag, no turbine whistle.
 *
 * 4-lobe rotors x 2 rotors = 8 meshing events per rotor revolution, overdriven 3.0x off the
 * crank (7.5" crank pulley : 2.5" blower pulley):
 *
 *   whineHz = rpm / 60 * lobes * pulleyRatio = rpm / 60 * 8 * 3 = rpm / 60 * BLOWER_ORDER
 *
 * = 0.4 x rpm: 480 Hz at idle, 1.6 kHz at 4000, 2.8 kHz at 7000 rpm.
 */
export const BLOWER_ORDER = 24;
/** Blower gear-mesh frequency for an engine rpm (Hz). */
export function blowerHz(rpm: number): number {
  return (rpm / 60) * BLOWER_ORDER;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BankTable {
  /** cos coefficients, index 0 = DC (always 0) */
  real: Float32Array;
  /** sin coefficients */
  imag: Float32Array;
  /** magnitudes of the kept partials, for tests / debug */
  mag: Float32Array;
}

/**
 * One combustion event of a blown V8, as a function of time since ignition (seconds).
 * A damped pressure pulse with a fast downward pitch sweep, a second exhaust mode and the
 * ignition click. Everything is in "cycle time" of NOMINAL_RPM so the whole table scales.
 * `tauScale` is the cylinder's own blowdown length (a cammed engine does not empty every
 * cylinder the same way), `clickAmt` its ignition crack.
 */
function pulse(d: number, f0: number, amp: number, tauScale = 1, clickAmt = 0.5): number {
  if (d <= 0) return 0;
  const tau = 0.0105 * tauScale;          // exhaust pressure decay
  const sweep = 0.55;                     // pitch drop after the pop
  const ts = 0.012;
  // closed-form integral of f0*(1 + sweep*exp(-d/ts))
  const ph = f0 * (d + sweep * ts * (1 - Math.exp(-d / ts)));
  const a = Math.sin(ph * 6.283185307179586) * Math.exp(-d / tau);
  const b = 0.42 * Math.sin(ph * 6.283185307179586 * 2.05) * Math.exp(-d / (tau * 0.45));
  const click = clickAmt * Math.exp(-d / 0.00035);
  return amp * (a + b + click);
}

/**
 * Fourier series of one bank's pulse train: the partials of the *real* firing pattern, so the
 * uneven bank intervals (bank A of a cross-plane V8 fires 270°-180°-90°-180°) put the burble and
 * the half-order components straight into the table.
 */
export function buildBankTable(spec: EngineSpec, bank: 0 | 1, seed = 0x9e37): BankTable {
  const n = spec.order.length;
  const bankSet = new Set(bank === 0 ? spec.bankA : []);
  const cycleT = (60 / NOMINAL_RPM) * (spec.cycleDeg / 360);
  const fireHz = NOMINAL_RPM / 60 * (n / (spec.cycleDeg / 360)); // firing frequency
  const f0 = fireHz * 1.02;

  const rnd = mulberry32(seed ^ (bank ? 0x5bd1 : 0x1f3a));
  // deterministic per-cylinder variance: header length, charge strength, blowdown length.
  // This is the cam chop on the stock-node path — a big-cam engine does not fill every hole
  // the same way, and nothing fires at exactly 90° after the last one.
  const delay = new Float64Array(n);
  const level = new Float64Array(n);
  const pitch = new Float64Array(n);
  const tauScale = new Float64Array(n);
  const crankJit = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    delay[i] = (bank ? 0.0022 : 0) + rnd() * 0.0016;   // bank B sits a header-length further back
    level[i] = 0.76 + rnd() * 0.46;                    // 0.76 .. 1.22 (was a tame 0.92 .. 1.08)
    pitch[i] = 0.975 + rnd() * 0.05;
    tauScale[i] = 0.88 + rnd() * 0.24;
    // keep the jitter small in crank degrees: a partial-k coefficient cancels as k*delta grows,
    // so +-0.012 cycle (+-4.3 deg) already gives the burble without gutting the firing line
    crankJit[i] = (rnd() - 0.5) * 0.024;
  }

  const x = new Float64Array(TABLE_N);
  let peak = 1e-9;
  for (let i = 0; i < n; i++) {
    const inBank = bank === 0 ? bankSet.has(spec.order[i]) : !bankSet.has(spec.order[i]);
    if (!inBank) continue;
    const phase = i / n + crankJit[i];                // crank phase of this event, in cycles
    for (let s = 0; s < TABLE_N; s++) {
      const t = s / TABLE_N;
      // modular time since this cylinder fired, in cycles
      let dt = t - phase - delay[i] / cycleT;
      dt -= Math.floor(dt);
      const v = pulse(dt * cycleT, f0 * pitch[i], level[i], tauScale[i]);
      x[s] += v;
    }
  }
  for (let s = 0; s < TABLE_N; s++) { const a = Math.abs(x[s]); if (a > peak) peak = a; }
  for (let s = 0; s < TABLE_N; s++) x[s] /= peak;

  // Combustion overdrive: the nonlinearity that makes the tone read as "cylinder" not "sine".
  // It is biased, so the positive and negative half-cycles are not mirror images — that
  // asymmetry is what puts the even orders of the firing line (2x, 4x, ...) into a blown
  // big-block. A symmetric waveshaper only ever makes odd ones.
  const BIAS = 0.16;
  const BIAS_OUT = Math.tanh(1.35 * BIAS);
  for (let s = 0; s < TABLE_N; s++) x[s] = Math.tanh(1.35 * (x[s] + BIAS)) - BIAS_OUT;

  // Crank-order chest. The table is one 720° cycle = two crank revolutions, so partial 2 of the
  // table is the crank order and partial 1 the half order. A supercharged big-block carries a
  // lot of energy down there; without it the note reads thin at idle.
  for (let s = 0; s < TABLE_N; s++) {
    const t = s / TABLE_N;
    x[s] += 0.26 * Math.sin(4 * Math.PI * t) + 0.11 * Math.sin(2 * Math.PI * t + 0.9);
  }

  // renormalise, then DC removal (Safari dislikes a non-zero DC term in a PeriodicWave)
  peak = 1e-9;
  for (let s = 0; s < TABLE_N; s++) { const a = Math.abs(x[s]); if (a > peak) peak = a; }
  let mean = 0;
  for (let s = 0; s < TABLE_N; s++) { x[s] /= peak; mean += x[s]; }
  mean /= TABLE_N;
  for (let s = 0; s < TABLE_N; s++) x[s] -= mean;

  const real = new Float32Array(HARMONICS + 1);
  const imag = new Float32Array(HARMONICS + 1);
  const mag = new Float32Array(HARMONICS + 1);
  const k2 = (2 / TABLE_N);
  for (let k = 1; k <= HARMONICS; k++) {
    let re = 0, im = 0;
    const w = (2 * Math.PI * k) / TABLE_N;
    for (let s = 0; s < TABLE_N; s++) {
      const a = w * s;
      re += x[s] * Math.cos(a);
      im += x[s] * Math.sin(a);
    }
    // even-harmonic emphasis: +22 % on every even partial of the cycle
    const even = (k & 1) === 0 ? 1.22 : 1;
    real[k] = re * k2 * even;
    imag[k] = im * k2 * even;
    mag[k] = Math.hypot(real[k], imag[k]);
  }
  return { real, imag, mag };
}

export interface BankWaves {
  waveA: PeriodicWave;
  waveB: PeriodicWave;
  tableA: BankTable;
  tableB: BankTable;
}

/** Build both bank wavetables for a context (defaults to every AudioContext). */
export function makeBankWaves(ctx: BaseAudioContext, spec: EngineSpec = V8_CROSS): BankWaves {
  const tableA = buildBankTable(spec, 0);
  const tableB = buildBankTable(spec, 1);
  const waveA = ctx.createPeriodicWave(tableA.real, tableA.imag, { disableNormalization: false });
  const waveB = ctx.createPeriodicWave(tableB.real, tableB.imag, { disableNormalization: false });
  return { waveA, waveB, tableA, tableB };
}

// --------------------------------------------------------------------------- voice ---

export interface EngineVoice {
  readonly kind: 'native' | 'worklet';
  /** Per-frame drive. rpm in rev/min, throttle 0..1, load 0..1 (throttle or idle vacuum). */
  update(rpm: number, throttle: number, load: number): void;
  /** Silence this voice (e.g. the worklet took over). Keep the graph connected. */
  mute(on: boolean): void;
  dispose(): void;
}

/**
 * Stock-node firing-order engine: 11 nodes, zero allocations after construction.
 * Frequency = cycle rate (rpm / 120 for a 4-stroke V8), because the wavetable holds one full
 * 720° cycle; the oscillator's own band-limiting keeps the 160 partials from aliasing.
 */
export class NativeEngine implements EngineVoice {
  readonly kind = 'native' as const;
  readonly nodes: AudioNode[] = [];

  private oscA: OscillatorNode;
  private oscB: OscillatorNode;
  private gA: GainNode;
  private gB: GainNode;
  private sum: GainNode;
  private drive: GainNode;
  private shaper: WaveShaperNode;
  private tone: BiquadFilterNode;
  private chest: BiquadFilterNode;
  private peak: BiquadFilterNode;
  private out: GainNode;
  private level = 1;
  private disposed = false;

  constructor(ctx: BaseAudioContext, dest: AudioNode, spec: EngineSpec = V8_CROSS) {
    const { waveA, waveB } = makeBankWaves(ctx, spec);

    this.gA = ctx.createGain(); this.gA.gain.value = 0.55;
    this.gB = ctx.createGain(); this.gB.gain.value = 0.45;
    this.oscA = ctx.createOscillator();
    this.oscB = ctx.createOscillator();
    this.oscA.setPeriodicWave(waveA);
    this.oscB.setPeriodicWave(waveB);
    this.oscA.frequency.value = 1200 / 120;
    this.oscB.frequency.value = 1200 / 120;
    this.oscA.connect(this.gA);
    this.oscB.connect(this.gB);

    this.sum = ctx.createGain(); this.sum.gain.value = 1;
    this.gA.connect(this.sum);
    this.gB.connect(this.sum);

    // drive (throttle) into a fixed tanh curve — the curve is never rewritten, so no
    // Float32Array is allocated per frame; drive is the pre-gain.
    this.drive = ctx.createGain(); this.drive.gain.value = 0.35;
    this.shaper = ctx.createWaveShaper();
    const curve = new Float32Array(512);
    for (let i = 0; i < 512; i++) {
      const xx = (i / 511) * 2 - 1;
      curve[i] = Math.tanh(xx * 1.55);
    }
    this.shaper.curve = curve;
    this.shaper.oversample = '2x';
    this.sum.connect(this.drive);
    this.drive.connect(this.shaper);

    this.tone = ctx.createBiquadFilter();
    this.tone.type = 'lowpass';
    this.tone.frequency.value = 900;
    this.tone.Q.value = 0.9;
    this.shaper.connect(this.tone);

    // chest: low shelf under the firing note — the supercharged bottom end
    this.chest = ctx.createBiquadFilter();
    this.chest.type = 'lowshelf';
    this.chest.frequency.value = 70;
    this.chest.gain.value = 5;
    this.tone.connect(this.chest);

    this.peak = ctx.createBiquadFilter();
    this.peak.type = 'peaking';
    this.peak.frequency.value = 1150;
    this.peak.Q.value = 1.1;
    this.peak.gain.value = 6;
    this.chest.connect(this.peak);

    this.out = ctx.createGain();
    this.out.gain.value = 0;
    this.peak.connect(this.out);
    this.out.connect(dest);

    this.oscA.start();
    this.oscB.start();

    this.nodes.push(this.oscA, this.oscB, this.gA, this.gB, this.sum, this.drive, this.shaper,
      this.tone, this.chest, this.peak, this.out);
  }

  /**
   * The two crank-oscillator frequency params. A caller can add a signal to them — the page's
   * rev limiter feeds a ~1 % sag in here so the note dips in pitch while the fuel is cut.
   */
  get pitchParams(): AudioParam[] {
    return [this.oscA.frequency, this.oscB.frequency];
  }

  update(rpm: number, throttle: number, load: number): void {
    if (this.disposed) return;
    const t = (this.oscA.context as BaseAudioContext).currentTime;
    const r = rpm > 1 ? rpm : 1;
    const cyc = r / 120;                                  // 720° cycles per second
    const thr = throttle < 0 ? 0 : throttle > 1 ? 1 : throttle;
    const ld = load < 0 ? 0 : load > 1 ? 1 : load;
    const rn = Math.min(1, r / TRUCK.maxRPM);
    const tc = 0.035;
    this.oscA.frequency.setTargetAtTime(cyc, t, tc);
    this.oscB.frequency.setTargetAtTime(cyc * 1.0015, t, tc); // tiny detune = width
    this.drive.gain.setTargetAtTime(0.22 + 0.62 * thr + 0.16 * rn, t, 0.06);
    this.tone.frequency.setTargetAtTime(380 + 4300 * rn + 800 * thr, t, 0.05);
    // the chest shelf's corner climbs with rpm so it always sits under the firing note
    this.chest.frequency.setTargetAtTime(52 + 46 * rn, t, 0.1);
    this.peak.frequency.setTargetAtTime(560 + 1400 * rn, t, 0.08);
    this.peak.gain.setTargetAtTime(5 + 8 * thr, t, 0.08);
    this.out.gain.setTargetAtTime(this.level * (0.16 + 0.2 * ld), t, 0.07);
  }

  mute(on: boolean): void {
    if (this.disposed) return;
    const t = (this.oscA.context as BaseAudioContext).currentTime;
    this.gA.gain.setTargetAtTime(on ? 0 : 0.55, t, 0.03);
    this.gB.gain.setTargetAtTime(on ? 0 : 0.45, t, 0.03);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const n of this.nodes) { try { (n as any).stop?.(); } catch { /* ignore */ } try { n.disconnect(); } catch { /* ignore */ } }
    this.nodes.length = 0;
  }
}

/**
 * AudioWorklet firing-order engine. Same `EngineVoice` surface, so the caller never has to
 * care which one is live. Params are AudioParams: assignment is k-rate and allocation-free.
 */
export class WorkletEngine implements EngineVoice {
  readonly kind = 'worklet' as const;
  readonly node: AudioWorkletNode;
  private pRpm: AudioParam | null;
  private pThr: AudioParam | null;
  private pLoad: AudioParam | null;
  private pPop: AudioParam | null;
  private pBody: AudioParam | null;
  private out: GainNode;
  private level = 1;
  private popLevel = 1;
  private bodyLevel = 1;
  private disposed = false;
  /**
   * Time constant (s) for the rpm / throttle / load params, 0 = write them directly.
   *
   * The LOCAL truck keeps 0: its rpm comes from Jolt at the frame rate, so a `r` step per frame
   * is what the synth was tuned against (the idle lope, the pop triggers on `dThr`, the limiter
   * bounce are all calibrated on that feed). A NETPLAY PEER does not: its rpm/throttle arrive as
   * a 15 Hz stream that the receiver interpolates and then holds across a late packet — a
   * catch-up can step the value 2000 rpm in one frame, which the worklet reads per 128-sample
   * block: `shapeFilters()` jumps the exhaust comb delay lengths and every filter corner, and
   * the pop scheduler reads the step as a throttle STAB (`dThr > 0.25`) and fires a cluster of
   * broadband pops — the crackle the other player hears. With a time constant the param is a
   * continuous curve instead: a full-scale throttle step reaches 0.13 inside the first block
   * (2.67 ms at 48 kHz) against the 0.25 stab threshold, so no spurious pop can fire and no
   * delay length jumps.
   */
  private smoothTau = 0;
  /** Latest event counters posted by the worklet thread (pops / misfires so far). */
  stats: { pop: number; misfire: number; limitPop: number; stabPop: number; overrunPop: number; misfirePop: number; leanPop: number } | null = null;

  constructor(ctx: BaseAudioContext, dest: AudioNode, node: AudioWorkletNode, opts?: { smoothTau?: number }) {
    this.node = node;
    if (opts && opts.smoothTau && opts.smoothTau > 0) this.smoothTau = opts.smoothTau;
    this.pRpm = node.parameters.get('rpm') ?? null;
    this.pThr = node.parameters.get('throttle') ?? null;
    this.pLoad = node.parameters.get('load') ?? null;
    this.pPop = node.parameters.get('popGain') ?? null;
    this.pBody = node.parameters.get('bodyGain') ?? null;
    this.out = ctx.createGain();
    this.out.gain.value = 1;
    node.connect(this.out);
    this.out.connect(dest);
    // The worklet posts a counter packet every 8 pops (never per sample): the page's debug
    // API can then report live pop/misfire rates without touching the audio thread.
    try {
      node.port.onmessage = (ev: MessageEvent) => {
        const d: any = ev.data;
        if (d && d.type === 'stats') {
          this.stats = {
            pop: d.pop | 0, misfire: d.misfire | 0, limitPop: d.limitPop | 0,
            stabPop: d.stabPop | 0, overrunPop: d.overrunPop | 0,
            misfirePop: d.misfirePop | 0, leanPop: d.leanPop | 0,
          };
        }
      };
    } catch { /* ignore */ }
  }

  /**
   /** Pop/crackle layer trim, 0..1 (1 = on). The pop layer is inside the worklet, so this
    *  is the only handle the page needs: duck the crackle under a menu or a scoring sting
    *  without touching the engine note itself. `t` / `tc` give an optional ramp, so a camera
    *  switch can fade the crackle into a duller cabin thump instead of stepping it.
    */
    setPopGain(v: number, t?: number, tc = 0.04): void {
     if (this.disposed) return;
     this.popLevel = v < 0 ? 0 : v > 1 ? 1 : v;
     if (!this.pPop) return;
     if (t === undefined) this.pPop.value = this.popLevel;
     else this.pPop.setTargetAtTime(this.popLevel, t, tc);
    }

   /**
    * Synthesised-exhaust-body trim, 0..1 (1 = full). The page turns this down while the
    * real-recording texture bank is live, so the recordings carry the body and the synth keeps
    * the firing line, the blower whine, the pops and the rev limiter.
    */
   setBodyGain(v: number): void {
     if (this.disposed) return;
     this.bodyLevel = v < 0 ? 0 : v > 1 ? 1 : v;
     if (this.pBody) this.pBody.value = this.bodyLevel;
   }

  update(rpm: number, throttle: number, load: number): void {
    if (this.disposed) return;
    const r = rpm > 1 ? rpm : 1;
    const thr = throttle < 0 ? 0 : throttle > 1 ? 1 : throttle;
    const ld = load < 0 ? 0 : load > 1 ? 1 : load;
    if (this.smoothTau > 0) {
      // continuous control path (the netplay peer's voice — see `smoothTau`): the params are
      // automation curves on the audio thread, not per-frame steps. Never a discontinuity the
      // worklet's per-block filter/delay/pop logic can read as an event.
      const t = this.node.context.currentTime;
      // (the params can be missing on a stripped node — guard every one)
      try {
        if (this.pRpm) this.pRpm.setTargetAtTime(r, t, this.smoothTau);
        if (this.pThr) this.pThr.setTargetAtTime(thr, t, this.smoothTau);
        if (this.pLoad) this.pLoad.setTargetAtTime(ld, t, this.smoothTau);
      } catch {
        if (this.pRpm) this.pRpm.value = r;
        if (this.pThr) this.pThr.value = thr;
        if (this.pLoad) this.pLoad.value = ld;
      }
      return;
    }
    if (this.pRpm) this.pRpm.value = r;
    if (this.pThr) this.pThr.value = thr;
    if (this.pLoad) this.pLoad.value = ld;
  }

  /**
   * Pin the three params to a starting value with no glide — used when a voice is (re)built mid
   * session: a fresh `mjm-engine` node sits on its descriptors' defaults (rpm 1200), so the first
   * `update()` would otherwise slide the note up from idle and step every filter with it.
   */
  prime(rpm: number, throttle: number, load: number): void {
    if (this.disposed) return;
    const r = rpm > 1 ? rpm : 1;
    const thr = throttle < 0 ? 0 : throttle > 1 ? 1 : throttle;
    const ld = load < 0 ? 0 : load > 1 ? 1 : load;
    const t = this.node.context.currentTime;
    const pin = (p: AudioParam | null, v: number): void => {
      if (!p) return;
      try { p.cancelScheduledValues(t); p.setValueAtTime(v, t); } catch { p.value = v; }
    };
    pin(this.pRpm, r);
    pin(this.pThr, thr);
    pin(this.pLoad, ld);
  }

  mute(on: boolean): void {
    if (this.disposed) return;
    this.out.gain.value = on ? 0 : this.level;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try { this.node.port.onmessage = null; } catch { /* ignore */ }
    try { this.node.disconnect(); } catch { /* ignore */ }
    try { this.out.disconnect(); } catch { /* ignore */ }
  }
}

export interface WorkletLoad {
  available: boolean;
  reason: string;
  node: AudioWorkletNode | null;
}

/**
 * Bump this whenever `public/audio/engine-worklet.js` changes. The module is fetched from
 * `public/`, which a production host may serve with a long max-age (and the browser keeps its own
 * compiled-module cache per URL), so the query string is what makes an updated engine actually
 * reach a returning player. Dev is `no-cache`, production is not.
 */
export const WORKLET_REV = 9;

/**
 * A second voice node built from the engine module the page already loaded (netplay: the peer's
 * truck in a race, see EngineAudio.setPeer). `loadEngineWorklet` is the one that fetches the
 * module; once it has been added, another `mjm-engine` node costs nothing to construct and the
 * module is never re-fetched. Returns null when the worklet backend is unavailable (iOS over plain
 * http — the caller falls back to a second NativeEngine).
 */
export function makeEngineWorkletNode(ctx: BaseAudioContext): AudioWorkletNode | null {
  try {
    if (!(ctx as any).audioWorklet) return null;
    return new AudioWorkletNode(ctx, 'mjm-engine', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
  } catch {
    return null;
  }
}

/**
 * Load the pulse-synth worklet. Never throws and never rejects: any failure (no
 * `audioWorklet` — iOS over plain http — 404, Safari refusing the module, CSP) returns
 * `{ node: null }` and the caller stays on the native engine.
 */
export async function loadEngineWorklet(ctx: BaseAudioContext, url?: string): Promise<WorkletLoad> {
  const aw: any = (ctx as any).audioWorklet;
  if (!aw || typeof aw.addModule !== 'function') {
    return { available: false, reason: 'audioWorklet unavailable (insecure context)', node: null };
  }
  let href = url;
  if (!href) {
    try {
      const u = new URL('audio/engine-worklet.js', document.baseURI);
      u.searchParams.set('v', String(WORKLET_REV));
      href = u.href;
    } catch {
      href = 'audio/engine-worklet.js?v=' + WORKLET_REV;
    }
  }
  try {
    await aw.addModule(href);
    const node = new AudioWorkletNode(ctx, 'mjm-engine', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    return { available: true, reason: 'ok', node };
  } catch (e: any) {
    return { available: false, reason: 'addModule failed: ' + (e?.message || e), node: null };
  }
}
