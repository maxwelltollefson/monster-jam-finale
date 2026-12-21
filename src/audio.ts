/**
 * Procedural game audio: blown big-block V8, blower whine, transmission, tyre/dirt rumble,
 * overrun crackle, air-time wind, crowd, landing/crush impacts, chassis clank, stadium reverb.
 * Everything is synthesised at runtime (the engine wavetables are built at unlock; the reverb
 * impulse is generated in code) EXCEPT the engine texture layer: the five CC0 band WAVs in
 * `public/audio/samples/` (see `audioSamples.ts` and `public/audio/CREDITS.md`) are crossfaded
 * under the synth by rpm, as body/texture. The synth stays the pitch reference.
 *
 * iOS: the AudioContext is NOT created here — `audioIOS.ts` creates it lazily inside the first
 * real gesture (touchend/click), plays a buffer of silence to open the hardware path and
 * resumes; this module only builds the graph once that context exists. See audioIOS.ts.
 *
 * Engine: `audioEngine.ts` — a firing-order wavetable engine built from stock nodes (always
 * available) with an AudioWorklet combustion-pulse synth layered on top when `audioWorklet`
 * exists (it does not over plain http:// on an iPhone — that is a secure-context API).
 *
 * Exhaust pops / crackle: on the worklet path the pops are generated INSIDE the worklet
 * (event-driven: throttle stab, lift-off overrun clusters, rev-limiter cut, idle misfires,
 * high-rpm throttle changes; each one a 5-15 ms resonant burst + click through a short bowl
 * slap) and land on the same engine bus, so they get this file's stadium convolver for free.
 * The one-shot crackle voices below are the native-path equivalent and stay off under the
 * worklet so the two never double-voice.
 *
 * Public API is unchanged: start(), resume(), update(rpm, throttle, speedMph, running),
 * impact(strength, kind), scrub(amount), bottomOut(), cheer(amount, dur).
 */

import { AudioUnlock, UnlockDebug } from './audioIOS';
import {
  NativeEngine, WorkletEngine, loadEngineWorklet, V8_CROSS, blowerHz,
  EngineVoice, EngineSpec,
} from './audioEngine';
import { SampleBank, loadSampleBank } from './audioSamples';

/** Flavour for impact(): loose dirt thud (default) or a metallic chassis clang. */
export type ImpactKind = 'dirt' | 'metal';

/** Optional live state from the truck telemetry (all fields optional — the old 4-arg call works). */
export interface EngineExtra {
  /** Current gear (Jolt: 1..3, 0 neutral, <0 reverse). Drives the transmission whine. */
  gear?: number;
  /** Wheel contact flags — any false means the truck is in the air. */
  contact?: boolean[];
  /** Per-wheel slip magnitude, used for the dirt rumble grain. */
  wheelSlip?: number[];
  airTime?: number;
}

export interface AudioDebug extends UnlockDebug {
  /** AudioNode objects created on the context since boot (graph + one-shots). */
  nodes: number;
  /** Nodes live in the persistent graph. */
  graphNodes: number;
  /** Which engine backend is driving: 'native' | 'worklet' | 'none'. */
  engine: string;
  worklet: string;
  oneShots: number;
  /** Overrun crackle pops fired since boot (native path one-shots). */
  crackle: number;
  /** Pop/misfire counters posted by the worklet thread (-1 = native path, no worklet). */
  workletPops: number;
  /** Outcome of the real-recording texture bank load ('ok' | 'not attempted' | 'loading' | reason). */
  samples: string;
  /** Bands live in the bank (0 = the pure synthesiser is the whole engine note). */
  sampleBands: number;
  /** Nodes the bank added to the persistent graph. */
  sampleNodes: number;
  /** Nodes created since boot, and the ones still live in the graph (creations minus the
   *  retired native engine that the worklet replaces). */
  liveNodes: number;
  /** Per-band crossfade weight at the last update (constant power, sums to 1). */
  sampleWeight: number[];
  /** Per-band playbackRate at the last update. */
  sampleRates: number[];
  /** Trim applied to the synthesiser's exhaust body while the bank is live (1 = none). */
  bodyTrim: number;
  built: boolean;
}

const REDLINE_RPM = 7000;
/** Rev-limiter bounce rate on the native path (the worklet has its own, LIM_HZ in its LIM_*). */
const LIMITER_HZ = 5;
const MAX_ONESHOTS_PER_WINDOW = 8;
const ONESHOT_WINDOW_MS = 200;
/**
 * How much of the synthesiser's exhaust BODY is left when the real-recording bank is live.
 * 0.70 keeps the firing line and the big-block low end from the synth (it is the pitch
 * reference) while the recordings supply the texture on top — the two are different sounds of
 * the same engine, so the sum is thicker than either alone. The blower whine, the pops and the
 * limiter bounce are NOT behind this trim.
 */
const SAMPLE_BODY_TRIM = 0.70;

// ------------------------------------------------------------------ node counter ---
// Dev-only instrumentation so "how many audio nodes did we create" is measurable from the page
// (`window.__AUDIO__.debug().nodes`) instead of guessed.

const COUNTED_FACTORIES = [
  'createGain', 'createOscillator', 'createBiquadFilter', 'createBufferSource', 'createConvolver',
  'createWaveShaper', 'createDelay', 'createAnalyser', 'createDynamicsCompressor',
  'createStereoPanner', 'createConstantSource', 'createChannelMerger', 'createChannelSplitter',
];

interface Counter { nodes: number }

function installNodeCounter(ctx: any, counter: Counter): void {
  for (const name of COUNTED_FACTORIES) {
    const orig = ctx[name];
    if (typeof orig !== 'function') continue;
    ctx[name] = function patched(this: any, ...args: any[]) {
      counter.nodes++;
      return orig.apply(ctx, args);
    };
  }
}

// ------------------------------------------------------------------ stadium impulse ---

function makeStadiumImpulse(ctx: BaseAudioContext, seconds = 1.25, decay = 4.2): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.max(64, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  const preDelay = Math.floor(sr * 0.022);         // the bowl arrives a beat after the direct sound
  let seed = 0x2545f491;
  const rnd = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 2147483648 - 1;
  };
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = preDelay; i < len; i++) {
      const t = (i - preDelay) / sr;
      const env = Math.exp(-t * decay) * (1 - Math.exp(-t * 90));
      const x = rnd() * env;
      lp += (x - lp) * 0.34;                        // darken the diffuse tail
      d[i] = lp;
    }
    // a few discrete early reflections off the bowl (keeps it from being a noise wash)
    const taps = [0.031, 0.047, 0.071, 0.103];
    for (let k = 0; k < taps.length; k++) {
      const at = Math.floor(sr * (taps[k] + ch * 0.006));
      if (at < len) d[at] += (k % 2 ? -0.3 : 0.34) * Math.pow(0.72, k);
    }
  }
  return buf;
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
function clamp(v: number, lo: number, hi: number): number { return v < lo ? lo : v > hi ? hi : v; }

// ------------------------------------------------------------------ audio engine ---

export class EngineAudio {
  /** Live AudioContext, or null until the first user gesture (see audioIOS.ts). */
  get ctx(): AudioContext | null { return this.unlock.ctx; }
  set ctx(v: AudioContext | null) { this.unlock.ctx = v; }

  /** True once the graph exists. */
  get started(): boolean { return this.built; }

  unlock: AudioUnlock;
  built = false;
  running = false;

  private engineSpec: EngineSpec;
  private counter: Counter = { nodes: 0 };
  private master!: GainNode;
  private engBus!: GainNode;
  private engMix!: GainNode;
  private verbIn!: GainNode;
  private conv!: ConvolverNode;

  private voice: EngineVoice | null = null;
  private workletReason = 'not attempted';
  private workletActive = false;

  /** Real-recording texture bank (src/audioSamples.ts). Null until it loads, and null forever
   *  if the fetch or the decode fails — the synthesiser is the engine note either way. */
  private sampleBank: SampleBank | null = null;
  private sampleReason = 'not attempted';
  private sampleNodes = 0;
  /** Synthesised-exhaust trim while the recording bank is carrying the body. */
  private bodyTrim = 1;
  /** Nodes created and then freed again (the retired native engine). Subtracted from the
   *  cumulative creation count so `liveNodes` is what the graph is actually running. */
  private retiredNodes = 0;
  /** Native path only: the bank replaces the intake/rasp noise stems, so their gain is pinned. */
  private raspSuppressed = false;

  // stems
  private intakeGain!: GainNode;
  private raspGain!: GainNode;
  private intakeBp!: BiquadFilterNode;
  private raspBp!: BiquadFilterNode;
  private blowerOsc!: OscillatorNode;
  private blowerOsc2!: OscillatorNode;
  private blowerG2!: GainNode;
  private blowerGain!: GainNode;
  private transOsc!: OscillatorNode;
  private transGain!: GainNode;
  private rumbleLp!: BiquadFilterNode;
  private rumbleGain!: GainNode;
  private windBp!: BiquadFilterNode;
  private windGain!: GainNode;
  private crowdGain!: GainNode;
  private crowdFilter!: BiquadFilterNode;
  private limitOsc!: OscillatorNode;
  private limitDepth!: GainNode;
  private limitPitchDepth!: GainNode;
  /** ctx.currentTime of the next limiter pop (native path). 0 = armed. */
  private popNextAt = 0;

  private noiseBuf!: AudioBuffer;
  private graphNodes = 0;
  private oneShotStamps: number[] = [];
  private oneShotCount = 0;
  private lastRpm = 0;
  /** ctx.currentTime at which the next overrun crackle pop may fire (0 = armed). */
  private crackleNextAt = 0;
  private crackleCount = 0;
  /** Throttle on the previous frame — a lift-off from load arms the overrun crackle. */
  private prevThr = -1;
  /** ctx.currentTime until which the overrun crackle is armed. */
  private overrunUntil = 0;
  /** ctx.currentTime of the next allowed throttle-stab bark (native path). */
  private stabNextAt = 0;

  constructor(spec: EngineSpec = V8_CROSS) {
    this.engineSpec = spec;
    this.unlock = new AudioUnlock({
      build: (ctx) => this.buildGraph(ctx),
      onRunning: () => this.onRunning(),
      onStopped: () => { this.running = false; },
    });
    // Document-level, capture-phase listeners. No AudioContext is created here — the listeners
    // only fire on a real gesture.
    this.unlock.install();
    this.publishDebug();
  }

  // ------------------------------------------------------------------ lifecycle ---

  /**
   * Classic entry point, still called from the START handler. Legal only inside/near a gesture:
   * outside one it is a no-op (an AudioContext born outside a gesture is dead on iOS, and the
   * next touch creates it anyway).
   */
  start(): void {
    const ctx = this.unlock.ensure();
    if (!ctx) return;
    this.unlock.unlock('start', true);
  }

  /** Resume an existing context. Never creates one. */
  resume(): void {
    this.unlock.recheck('resume');
  }

  /** Explicit unlock hook for app code: wire it to a tap/click on the canvas or START. */
  unlockAudio(reason = 'app'): boolean {
    return this.unlock.unlock(reason, true);
  }

  state(): string {
    return this.unlock.ctx ? this.unlock.ctx.state : 'none';
  }

  private onRunning(): void {
    this.running = true;
    if (!this.workletActive && this.workletReason === 'not attempted') this.tryWorklet();
    if (this.sampleReason === 'not attempted') this.trySamples();
  }

  /**
   * Load the real-recording texture bank. Runs on both engine backends (it is a layer, not a
   * replacement), never throws, and on any failure leaves `sampleBank` null so the pure
   * synthesiser keeps the engine note. When it does load, the synthesiser's exhaust body is
   * trimmed so the two do not just add up into mush — the synth keeps the firing line, the
   * blower, the pops and the limiter bounce, the recordings add the body.
   */
  private trySamples(): void {
    const ctx = this.unlock.ctx;
    if (!ctx || !this.engMix) return;
    this.sampleReason = 'loading';
    // Into the engine MIX, not the bus: on the native path (iPhone over plain http) the rev
    // limiter is a fuel-cut bounce on `engMix.gain`, and a recording that sat on the bus would
    // keep burning through the cut and dilute the bounce. Through the mix, the whole engine
    // shuts off for the cut — synth and textures together — exactly as the worklet's own
    // internal fuel cut does on the desktop path.
    void loadSampleBank(ctx, this.engMix).then((res) => {
      this.sampleReason = res.reason;
      if (!res.bank) { this.publishDebug(); return; }
      this.sampleBank = res.bank;
      this.sampleNodes = res.bank.nodes.length;
      this.bodyTrim = SAMPLE_BODY_TRIM;
      // the worklet's synth body ducks under the recordings; its whine / pops / limiter do not
      if (this.voice && this.voice.kind === 'worklet') {
        (this.voice as WorkletEngine).setBodyGain(SAMPLE_BODY_TRIM);
      } else {
        // Native path (iPhone over plain http): there is no bodyGain param, so the two noise
        // stems the bank replaces are retired outright — disconnected, not merely muted. On
        // that path the bank's 10 nodes are paid for by freeing these 6 (2 noise sources,
        // 2 bandpasses, 2 gains), so the mobile graph grows by 4 nodes, not 10.
        const t = ctx.currentTime;
        this.intakeGain.gain.setTargetAtTime(0, t, 0.05);
        this.raspGain.gain.setTargetAtTime(0, t, 0.05);
        this.raspSuppressed = true;
        try { this.intakeGain.disconnect(); } catch { /* ignore */ }
        try { this.raspGain.disconnect(); } catch { /* ignore */ }
        this.retiredNodes += 6;
      }
      this.publishDebug();
    }).catch((e) => {
      this.sampleReason = 'failed: ' + ((e as any)?.message || e);
      this.publishDebug();
    });
  }

  /** Load the combustion-pulse worklet; keep the native engine if anything goes wrong. */
  private tryWorklet(): void {
    const ctx = this.unlock.ctx;
    if (!ctx) return;
    this.workletReason = 'loading';
    void loadEngineWorklet(ctx).then((res) => {
      this.workletReason = res.reason;
      if (!res.node || !this.engMix) return;
      try {
        this.counter.nodes++;
        const wl = new WorkletEngine(ctx, this.engMix, res.node);
        // The native engine is retired so the two never double-voice. Its nodes are freed, so
        // they stop counting against the live-node budget (they still count as creations).
        if (this.voice) {
          if (this.voice.kind === 'native') this.retiredNodes += (this.voice as NativeEngine).nodes.length;
          this.voice.dispose();
        }
        this.voice = wl;
        this.workletActive = true;
        // The worklet renders its own intake / exhaust rasp / blower stems.
        const t = ctx.currentTime;
        this.intakeGain.gain.setTargetAtTime(0, t, 0.02);
        this.raspGain.gain.setTargetAtTime(0, t, 0.02);
        this.blowerGain.gain.setTargetAtTime(0, t, 0.02);
        // the recording bank may have finished loading before the worklet did (both are async);
        // if so its trim has to be applied to the voice that just took over
        if (this.sampleBank) wl.setBodyGain(this.bodyTrim);
        this.publishDebug();
      } catch (e) {
        this.workletReason = 'node failed: ' + ((e as any)?.message || e);
      }
    });
  }

  // ------------------------------------------------------------------ graph ---

  /** Build the whole persistent graph on the freshly unlocked context. */
  private buildGraph(ctx: AudioContext): void {
    if (this.built) return;
    this.built = true;
    installNodeCounter(ctx as any, this.counter);

    this.master = ctx.createGain();
    this.master.gain.value = 0.85;
    this.master.connect(ctx.destination);

    // ---- stadium: generated impulse, sent from the bus ----
    this.conv = ctx.createConvolver();
    this.conv.buffer = makeStadiumImpulse(ctx);
    this.verbIn = ctx.createGain();
    // 0.34 send: the exhaust crackle (worklet pops) is short and dry on its own, so the bowl
    // tail is what makes it read as inside the stadium rather than on top of the mix
    this.verbIn.gain.value = 0.34;
    this.engBus = ctx.createGain();
    this.engBus.gain.value = 1;
    // dry to the master, plus a reverb send into the generated stadium impulse
    this.engBus.connect(this.master);
    this.engBus.connect(this.verbIn);
    this.verbIn.connect(this.conv);
    this.conv.connect(this.master);

    // ---- engine mix (the load stage everything engine-side lands on) ----
    this.engMix = ctx.createGain();
    this.engMix.gain.value = 0.9;
    this.engMix.connect(this.engBus);

    // ---- noise source buffer (shared by every noise stem and one-shot) ----
    const len = Math.floor(ctx.sampleRate * 2);
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const nd = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) nd[i] = Math.random() * 2 - 1;

    // ---- engine: firing-order wavetable banks (stock nodes, always available) ----
    this.voice = new NativeEngine(ctx, this.engMix, this.engineSpec);

    // ---- rev limiter for the native path: a soft fuel-cut BOUNCE ----
    // A 5 Hz sine on the engine-mix gain (a square here is a bitcrusher: the previous version
    // was a 26 Hz square, which gated the mix at audio rate and read as a buzz) plus a matching
    // ~1 % pitch sag while the fuel is cut. The bright exhaust pop per bounce is a one-shot,
    // see maybeLimiterPop().
    this.limitOsc = ctx.createOscillator();
    this.limitOsc.type = 'sine';
    this.limitOsc.frequency.value = LIMITER_HZ;
    this.limitDepth = ctx.createGain();
    this.limitDepth.gain.value = 0;
    this.limitOsc.connect(this.limitDepth);
    this.limitDepth.connect(this.engMix.gain);
    this.limitPitchDepth = ctx.createGain();
    this.limitPitchDepth.gain.value = 0;
    this.limitOsc.connect(this.limitPitchDepth);
    const native = this.voice as NativeEngine;
    if (native && native.pitchParams) {
      for (const p of native.pitchParams) this.limitPitchDepth.connect(p);
    }
    this.limitOsc.start();

    const noiseSrc = (rate: number, loopOffset: number): AudioBufferSourceNode => {
      const s = ctx.createBufferSource();
      s.buffer = this.noiseBuf;
      s.loop = true;
      s.playbackRate.value = rate;
      s.start(ctx.currentTime, loopOffset);
      return s;
    };

    // ---- intake roar: broad noise band that follows throttle ----
    this.intakeBp = ctx.createBiquadFilter();
    this.intakeBp.type = 'bandpass';
    this.intakeBp.frequency.value = 420;
    this.intakeBp.Q.value = 0.85;
    this.intakeGain = ctx.createGain();
    this.intakeGain.gain.value = 0;
    noiseSrc(1.0, 0.0).connect(this.intakeBp);
    this.intakeBp.connect(this.intakeGain);
    this.intakeGain.connect(this.engMix);

    // ---- exhaust rasp: narrow band around 3.4x the firing frequency ----
    this.raspBp = ctx.createBiquadFilter();
    this.raspBp.type = 'bandpass';
    this.raspBp.frequency.value = 600;
    this.raspBp.Q.value = 1.7;
    this.raspGain = ctx.createGain();
    this.raspGain.gain.value = 0;
    noiseSrc(1.2, 0.7).connect(this.raspBp);
    this.raspBp.connect(this.raspGain);
    this.raspGain.connect(this.engMix);

    // ---- supercharger: belt-driven mesh whine, rpm-locked (no spool, no lag) ----
    // Fundamental = rpm/60 * BLOWER_ORDER (see audioEngine.ts) plus a gear-mesh 2nd partial.
    this.blowerOsc = ctx.createOscillator();
    this.blowerOsc.type = 'sine';
    this.blowerOsc.frequency.value = blowerHz(1200);
    this.blowerGain = ctx.createGain();
    this.blowerGain.gain.value = 0;
    this.blowerOsc.connect(this.blowerGain);
    this.blowerOsc2 = ctx.createOscillator();
    this.blowerOsc2.type = 'sine';
    this.blowerOsc2.frequency.value = blowerHz(1200) * 2;
    this.blowerG2 = ctx.createGain();
    this.blowerG2.gain.value = 0.34;                     // gear-mesh 2nd partial
    this.blowerOsc2.connect(this.blowerG2);
    this.blowerG2.connect(this.blowerGain);
    this.blowerGain.connect(this.engMix);
    this.blowerOsc.start();
    this.blowerOsc2.start();

    // ---- transmission whine: gear-mesh tone, independent of engine load ----
    this.transOsc = ctx.createOscillator();
    this.transOsc.type = 'sawtooth';
    this.transOsc.frequency.value = 700;
    const transLp = ctx.createBiquadFilter();
    transLp.type = 'lowpass';
    transLp.frequency.value = 2600;
    transLp.Q.value = 3.5;
    this.transGain = ctx.createGain();
    this.transGain.gain.value = 0;
    this.transOsc.connect(transLp);
    transLp.connect(this.transGain);
    this.transGain.connect(this.engBus);
    this.transOsc.start();

    // ---- tyres on the deformable dirt ----
    this.rumbleLp = ctx.createBiquadFilter();
    this.rumbleLp.type = 'lowpass';
    this.rumbleLp.frequency.value = 190;
    this.rumbleLp.Q.value = 0.9;
    this.rumbleGain = ctx.createGain();
    this.rumbleGain.gain.value = 0;
    noiseSrc(0.8, 1.1).connect(this.rumbleLp);
    this.rumbleLp.connect(this.rumbleGain);
    this.rumbleGain.connect(this.engBus);

    // ---- wind: air time and speed ----
    this.windBp = ctx.createBiquadFilter();
    this.windBp.type = 'bandpass';
    this.windBp.frequency.value = 640;
    this.windBp.Q.value = 0.5;
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0;
    noiseSrc(1.0, 0.35).connect(this.windBp);
    this.windBp.connect(this.windGain);
    this.windGain.connect(this.engBus);

    // ---- crowd bed ----
    this.crowdFilter = ctx.createBiquadFilter();
    this.crowdFilter.type = 'bandpass';
    this.crowdFilter.frequency.value = 620;
    this.crowdFilter.Q.value = 0.6;
    this.crowdGain = ctx.createGain();
    this.crowdGain.gain.value = 0.05;
    noiseSrc(0.7, 1.6).connect(this.crowdFilter);
    this.crowdFilter.connect(this.crowdGain);
    this.crowdGain.connect(this.engBus);

    this.graphNodes = this.counter.nodes;
    this.publishDebug();
  }

  // ------------------------------------------------------------------ per frame ---

  /**
   * Feed live engine state every frame.
   * @param rpm engine rpm (Jolt GetCurrentRPM)
   * @param throttle 0..1
   * @param speedMps vehicle speed in m/s
   * @param running true while the event is live (idle otherwise)
   * @param extra optional telemetry (gear / wheel contact / slip) — the 4-argument call still works
   */
  update(rpm: number, throttle: number, speedMps: number, running: boolean, extra?: EngineExtra): void {
    const ctx = this.unlock.ctx;
    if (!this.built || !ctx) return;
    const t = ctx.currentTime;
    const r = rpm > 1 ? rpm : 1;
    const thr = clamp01(throttle || 0);
    const sp = speedMps > 0 ? speedMps : 0;
    const rn = clamp01(r / REDLINE_RPM);
    const load = running ? 0.34 + 0.66 * thr : 0.25;
    this.lastRpm = r;

    // ---- engine ----
    if (this.voice) this.voice.update(r, thr, load);

    // ---- real-recording texture bank (rpm-mapped, crossfaded, throttle/load driven) ----
    // It is a LAYER: the synth above is still the pitch reference, this is the body.
    if (this.sampleBank) this.sampleBank.update(r, thr, load);

    // ---- rev limiter (native path only; the worklet bounces on its own audio clock) ----
    if (!this.workletActive) {
      const limiting = r > REDLINE_RPM * 0.965;
      const base = 0.9;
      // gain swings ±0.38 around 0.74*base at 5 Hz: a smooth dip-and-recover, no edges
      this.engMix.gain.setTargetAtTime(limiting ? base * 0.82 : base, t, 0.05);
      this.limitDepth.gain.setTargetAtTime(limiting ? base * 0.38 : 0, t, 0.05);
      // the crank sags ~1.2 % while the injectors are off, so the note dips in pitch too
      this.limitPitchDepth.gain.setTargetAtTime(limiting ? (r / 120) * 0.012 : 0, t, 0.05);
      if (limiting) this.maybeLimiterPop(t, r);

      // ---- engine stems the worklet would otherwise render ----
      // (when the recording bank is live on this path it replaces the two noise stems, so they
      // are trimmed to nothing rather than being re-raised every frame)
      const stem = this.raspSuppressed ? 0 : 1;
      this.intakeGain.gain.setTargetAtTime(stem * (0.03 + 0.11 * thr * (0.3 + 0.7 * rn)), t, 0.07);
      this.intakeBp.frequency.setTargetAtTime(240 + 900 * rn, t, 0.08);
      this.raspGain.gain.setTargetAtTime(stem * (0.02 + 0.11 * load * rn), t, 0.07);
      this.raspBp.frequency.setTargetAtTime(clamp((r / 15) * 3.4, 180, 6200), t, 0.06);
      // supercharger: rpm-locked gear-mesh whine (rpm/60*BLOWER_ORDER) + 2nd partial. No spool:
      // a belt-driven blower is a function of rpm, so the pitch moves with the engine with no
      // lag — hence a short time constant, not a slow spool ramp.
      const whineHz = clamp(blowerHz(r), 120, 9000);
      this.blowerOsc.frequency.setTargetAtTime(whineHz, t, 0.02);
      this.blowerOsc2.frequency.setTargetAtTime(clamp(whineHz * 2, 240, 12000), t, 0.02);
      this.blowerGain.gain.setTargetAtTime(0.006 + 0.04 * (0.3 + 0.7 * thr) * rn, t, 0.05);
    }

    // ---- transmission whine: gear-mesh tone, drops a step on every upshift ----
    const gear = extra?.gear ?? 1;
    const ratio = gear === 2 ? 1.46 : gear === 3 ? 1.0 : 2.46;
    const meshHz = clamp((r / ratio) / 60 * 34, 90, 3200);
    this.transOsc.frequency.setTargetAtTime(meshHz, t, 0.05);
    this.transGain.gain.setTargetAtTime(clamp01(0.004 + 0.022 * rn + sp * 0.0006), t, 0.1);

    // ---- tyres on dirt: contact + speed, grittier with slip ----
    const contact = extra?.contact;
    let grounded = 1;
    if (contact && contact.length) {
      let c = 0;
      for (let i = 0; i < contact.length; i++) if (contact[i]) c++;
      grounded = c / contact.length;
    }
    let slip = 0;
    const slips = extra?.wheelSlip;
    if (slips && slips.length) {
      for (let i = 0; i < slips.length; i++) { const v = slips[i] || 0; if (v > slip) slip = v; }
      slip = clamp01(slip);
    }
    const roll = clamp01(sp / 16);
    this.rumbleGain.gain.setTargetAtTime(grounded * (0.02 + 0.09 * roll + 0.05 * slip * roll), t, 0.1);
    this.rumbleLp.frequency.setTargetAtTime(120 + 150 * roll + 220 * slip, t, 0.1);

    // ---- wind: speed plus air time ----
    const air = contact && contact.length ? grounded < 0.25 : false;
    this.windGain.gain.setTargetAtTime(0.004 + 0.05 * clamp01(sp / 30) + (air ? 0.035 : 0), t, 0.25);
    this.windBp.frequency.setTargetAtTime(420 + 320 * clamp01(sp / 30) + (air ? 260 : 0), t, 0.3);

    // ---- crowd ----
    this.crowdGain.gain.setTargetAtTime(0.04 + Math.min(0.05, sp * 0.002), t, 0.4);

    // ---- exhaust pops on the native path: the same EVENT model the worklet's own pop layer
    // uses (it owns this whenever the worklet is live), so the two backends sound alike. ----
    // throttle stab: the accelerator pump squirts and the pipes bark 1-3 times
    if (!this.workletActive && this.prevThr >= 0 && thr - this.prevThr > 0.25 && r > 900
      && t >= this.stabNextAt) {
      this.stabNextAt = t + 0.18;
      this.stabBurst(t, r);
    }
    // overrun crackle: unburnt fuel lighting off in a hot exhaust when the throttle snaps shut
    // at speed. A lift-off from load at rpm arms it for ~1.6 s; pops are gated on the audio
    // clock (never per frame) and share the one-shot budget with impacts.
    if (this.prevThr > 0.25 && thr < 0.12 && r > 2200) this.overrunUntil = t + 1.6;
    if (t < this.overrunUntil && thr < 0.2 && r > 1800) this.maybeCrackle(t, r);
    this.prevThr = thr;
  }

  /**
   * One limiter bounce: the unburnt charge in the pipes lights off, so the fuel cut is heard as
   * a brighter, sharper pop than the exhaust note itself. One per bounce (LIMITER_HZ), shared
   * one-shot budget with the impacts, and it only allocates when a pop actually fires.
   */
  private maybeLimiterPop(t: number, r: number): void {
    if (t < this.popNextAt) return;
    this.popNextAt = t + 1 / LIMITER_HZ;
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
    const rn = clamp01(r / REDLINE_RPM);
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.playbackRate.value = 1.1 + Math.random() * 0.5;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3000 + 1600 * rn;              // brighter than the exhaust note
    bp.Q.value = 1.15;
    const dur = 0.03 + Math.random() * 0.015;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.10, t + 0.002);    // 2 ms attack, ~30 ms decay
    g.gain.exponentialRampToValueAtTime(0.0006, t + dur);
    src.connect(bp); bp.connect(g); g.connect(this.engBus);
    src.start(t, Math.random() * 1.5, dur + 0.01);
    src.stop(t + dur + 0.02);
    this.dispose(src, bp, g);
  }

  /**
   * One exhaust pop voice: a narrow, very short noise burst (the "crack") plus a broadband
   * click, brighter at higher rpm and brighter again with `bright`. Allocates nodes only when a
   * pop actually fires, never on the frames in between. `level` scales the pop, `bright` (0..1)
   * pushes the band up (stabs and the limiter bark higher than an idle misfire).
   */
  private cracklePop(t: number, r: number, level = 1, bright = 0): void {
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
    const rn = clamp01(r / REDLINE_RPM);
    const s = 0.35 + 0.65 * rn;
    const b = 0.6 + Math.random() * 0.8;

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.playbackRate.value = 0.7 + Math.random() * 0.8 + bright * 0.5;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = clamp(900 + 1300 * rn + bright * 1500 + Math.random() * 700, 400, 5200);
    bp.Q.value = 4.5 + Math.random() * 5;                 // narrow: a crack, not a hiss

    const dur = 0.014 + Math.random() * 0.022;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.085 * s * b * level, t + 0.0015);   // 1.5 ms attack
    g.gain.exponentialRampToValueAtTime(0.0006, t + dur);

    src.connect(bp); bp.connect(g); g.connect(this.engBus);
    src.start(t, Math.random() * 1.8, dur + 0.01);
    src.stop(t + dur + 0.02);
    this.dispose(src, bp, g);
    this.crackleCount++;
  }

  /**
   * One overrun pop: irregular gaps (exponential-ish, 30-120 ms) that tighten as the revs climb,
   * so the crackle reads as a hot pipe lighting charge after charge instead of a metronome.
   */
  private maybeCrackle(t: number, r: number): void {
    if (t < this.crackleNextAt) return;
    const rn = clamp01(r / REDLINE_RPM);
    // -ln(u) gives an exponential inter-arrival time: gaps from ~25 ms to ~130 ms
    const u = 0.08 + Math.random() * 0.92;
    const gap = (-Math.log(u)) * (0.028 + 0.055 * (1 - rn));
    this.crackleNextAt = t + gap;
    this.cracklePop(t, r);
  }

  /**
   * Throttle stab: the accelerator pump squirts extra fuel and the pipes bark 1-3 times, spaced
   * irregularly (16-56 ms) — the same event the worklet's pop layer fires on its own clock.
   */
  private stabBurst(t: number, r: number): void {
    const n = r > 4200 ? 3 : 2;
    let at = t + 0.004 + Math.random() * 0.012;
    for (let i = 0; i < n; i++) {
      this.cracklePop(at, r, 1.1 + 0.35 * Math.random(), 0.4);
      at += 0.016 + Math.random() * 0.040;
    }
  }

  // ------------------------------------------------------------------ one-shots ---

  /** Rate limit so a pile-up of debris cannot spawn an unbounded number of voices. */
  private allowOneShot(): boolean {
    const ctx = this.unlock.ctx;
    if (!this.built || !ctx) return false;
    const now = performance.now();
    const stamps = this.oneShotStamps;
    while (stamps.length && now - stamps[0] > ONESHOT_WINDOW_MS) stamps.shift();
    if (stamps.length >= MAX_ONESHOTS_PER_WINDOW) return false;
    stamps.push(now);
    this.oneShotCount++;
    return true;
  }

  /**
   * Landing / crash thump.
   * @param strength hit magnitude (clamped to 0.15..1 exactly as before)
   * @param kind 'dirt' (default — identical to the original voice) or 'metal'
   *             (tighter body thud, bright high-Q clang, short ringing panel overtone)
   */
  impact(strength: number, kind: ImpactKind = 'dirt'): void {
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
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
    thump.connect(g); g.connect(this.engBus);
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
    crunch.connect(cf); cf.connect(cg); cg.connect(this.engBus);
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
      ring.connect(rg); rg.connect(this.engBus);
      ring.start(t); ring.stop(t + 0.18);
      this.dispose(ring, rg);
    }
  }

  /**
   * Tire scrub / skid: bandpassed noise burst in the 600–1200 Hz band with a short
   * envelope. Call on hard lateral slip or wheelspin.
   * @param amount 0..1 — scales level, burst length and pitch (clamped to 0.05..1)
   */
  scrub(amount = 0.5): void {
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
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

    src.connect(bp); bp.connect(g); g.connect(this.engBus);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.02);
    this.dispose(src, bp, g);
  }

  /**
   * Chassis bottom-out clank: short low thud (60–90 Hz sine, ~0.12 s decay)
   * plus a metallic knock (short high-Q bandpass noise ~2.5 kHz).
   */
  bottomOut(): void {
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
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
    thud.connect(tg); tg.connect(this.engBus);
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
    knock.connect(kf); kf.connect(kg); kg.connect(this.engBus);
    knock.start(t, Math.random() * 1.5, 0.09);
    knock.stop(t + 0.1);
    this.dispose(knock, kf, kg);
  }

  /** Crowd roar swell (time up, big air, score reveal). */
  cheer(amount = 0.07, dur = 1.6): void {
    const ctx = this.unlock.ctx;
    if (!this.built || !ctx) return;
    const t = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0, t);
    g.gain.linearRampToValueAtTime(amount, t + 0.25);
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
    this.crowdFilter.connect(g);
    g.connect(this.engBus);
    setTimeout(() => { try { this.crowdFilter.disconnect(g); g.disconnect(); } catch { /* ignore */ } }, (dur + 0.4) * 1000);
  }

  /** Disconnect a one-shot voice once its source has finished, so nothing leaks. */
  private dispose(onEnd: AudioScheduledSourceNode, ...nodes: AudioNode[]): void {
    onEnd.onended = () => {
      try { onEnd.disconnect(); } catch { /* ignore */ }
      for (const n of nodes) { try { n.disconnect(); } catch { /* ignore */ } }
    };
  }

  // ------------------------------------------------------------------ debug ---

  debug(): AudioDebug {
    return {
      ...this.unlock.debug(),
      nodes: this.counter.nodes,
      liveNodes: this.counter.nodes - this.retiredNodes,
      graphNodes: this.graphNodes,
      engine: this.voice ? this.voice.kind : 'none',
      worklet: this.workletReason,
      oneShots: this.oneShotCount,
      crackle: this.crackleCount,
      workletPops: this.voice && this.voice.kind === 'worklet'
        ? ((this.voice as WorkletEngine).stats?.pop ?? 0)
        : -1,
      samples: this.sampleReason,
      sampleBands: this.sampleBank ? this.sampleBank.bands.length : 0,
      sampleNodes: this.sampleNodes,
      sampleWeight: this.sampleBank ? this.sampleBank.debug().weight : [],
      sampleRates: this.sampleBank ? this.sampleBank.debug().rate : [],
      bodyTrim: this.bodyTrim,
      built: this.built,
    };
  }

  /** Expose the audio state for headless verification and for the dev console. */
  private publishDebug(): void {
    if (typeof window === 'undefined') return;
    const w = window as any;
    w.__AUDIO__ = {
      debug: () => this.debug(),
      state: () => this.state(),
      /** The live context (null before the first gesture) — for tests and the dev console. */
      ctx: () => this.unlock.ctx,
      start: () => this.start(),
      resume: () => this.resume(),
      unlockAudio: (r?: string) => this.unlockAudio(r ?? 'debug'),
      update: (rpm: number, thr: number, sp = 0, run = true, extra?: EngineExtra) => this.update(rpm, thr, sp, run, extra),
      impact: (s: number, k?: ImpactKind) => this.impact(s, k),
      scrub: (a?: number) => this.scrub(a),
      bottomOut: () => this.bottomOut(),
      cheer: (a?: number, d?: number) => this.cheer(a, d),
      /** Duck the exhaust crackle (0..1) — only meaningful on the worklet backend. */
      popGain: (v: number) => {
        if (this.voice && this.voice.kind === 'worklet') (this.voice as WorkletEngine).setPopGain(v);
      },
    };
  }
}

export const audio = new EngineAudio();
