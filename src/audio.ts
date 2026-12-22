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
 * impact(strength, kind), scrub(amount), bottomOut(), cheer(amount, dur). Added: setCameraMode().
 *
 * CAMERA MODES (research + measured numbers in public/audio/NOTES.md)
 * ------------------------------------------------------------------
 * The engine is mixed through one of two insert chains, crossfaded over 120 ms when the camera
 * moves, so the mix matches the shot:
 *   exterior (chase / free / trackside) — the stadium: a high-shelf lift on the crackle, a 37 ms
 *     early-reflection tap off the far stand, and a 0.46 send into the generated bowl convolver.
 *   interior (onboard, in the cab) — dry and loud: the convolver drops to 0.05, the cabin's own
 *     absorptive low-pass (6.6 kHz) plus a +5 dB standing-wave peak at 118 Hz, the engine +4 dB
 *     over the exterior level, the crackle trimmed into a duller thump, and a mechanical layer
 *     that only exists in there (valvetrain clatter, induction growl, driveline mesh, tyre
 *     rumble).
 * The mode is read from `__MJ.state().camMode` and polled at 4 Hz inside update() — main.ts
 * already calls update() every frame, so this file needs no render-loop hook at all.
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
  /** Which camera mix is live ('exterior' | 'interior') and the mode it came from. */
  cameraMix: string;
  cameraMode: string;
  /** Interior mechanical-layer bus gain at the last update (0 = exterior, nothing audible). */
  mechGain: number;
  /** Backfire pops fired by the mechanical-damage model (src/damage.ts). */
  backfires: number;
  /** Gear whine / grind level the damage model last asked for (0..1). */
  grind: number;
  /** Misfire level the damage model last asked for (0..1). */
  sputter: number;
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

/**
 * Engine-mix gain. It was 0.9; the player asked for the engine a little louder. 1.16 is +2.2 dB
 * on the whole engine bus — synth, recordings, blower and crackle all ride this node, so the
 * balance inside the engine does not move, it all just gets louder (measured: idle
 * -29.5 → -27.0 dBFS RMS).
 */
const ENGINE_MIX_BASE = 1.16;
/** Overall output gain (unchanged). Peak headroom is reported by the offline renders. */
const MASTER_GAIN = 0.85;
/**
 * Master soft-knee. The mix now peaks over 1.0 at the limiter in the loudest state (the onboard
 * engine is +4 dB and sits on a +5 dB cabin resonance), and the worklet's own soft knee only
 * bounds the worklet's output — the recording bank, the stems, the reverb and the camera gains
 * are all summed after it. One WaveShaperNode on the master rounds anything above the knee
 * towards `ceiling`; below the knee it is a straight wire, so the balance is untouched.
 * `prescale` is folded into MASTER_GAIN and cancelled in the curve, because a WaveShaperNode
 * clamps its input to +-1 and the mix reaches ~1.6 before the master gain.
 */
const SOFT_KNEE = { prescale: 0.5, knee: 0.62, ceiling: 0.97 };
/** Samples in the soft-knee curve (odd, so 0 lands exactly on a grid point). */
const KNEE_N = 2049;

function makeSoftKneeCurve(knee: number, ceiling: number, n = KNEE_N) {
  const c = new Float32Array(n);
  const span = ceiling - knee;
  for (let i = 0; i < n; i++) {
    // the curve is indexed over the WaveShaper's [-1,1] input; prescale is undone here (x2)
    const z = ((i / (n - 1)) * 2 - 1) * (1 / SOFT_KNEE.prescale);
    const a = Math.abs(z);
    if (a <= knee) { c[i] = z; continue; }
    const y = knee + span * Math.tanh((a - knee) / span);
    c[i] = z < 0 ? -y : y;
  }
  return c;
}
/** Crossfade between the two camera mixes. Long enough to swallow the chain swap, short enough
 *  that the switch still lands with the cut. */
export const CAM_XFADE = 0.12;
/** How often the camera mode is polled out of `__MJ.state()` (state() allocates, so not per frame). */
const CAM_POLL_S = 0.25;

// ------------------------------------------------------------------ camera mixes ---

/** Which physical mix a camera mode is heard through. `free` is a trackside camera. */
export type CameraMixKind = 'exterior' | 'interior';

/** Map a game camera mode ('chase' | 'onboard' | 'free' | anything) onto a mix. */
export function cameraMixOf(mode: string | null | undefined): CameraMixKind {
  return mode === 'onboard' ? 'interior' : 'exterior';
}

export interface CameraMixSpec {
  /** Engine-branch crossfade gain (0 = this branch is muted). */
  engine: number;
  /** Exterior: high-shelf lift over the crackle / top end. */
  shelfHz: number;
  shelfDb: number;
  /** Exterior: early-reflection (Haas) tap — the slap off the far stand. */
  reflMs: number;
  reflGain: number;
  /** Send into the stadium convolver (shared by the whole engBus, so this is the room level). */
  verbSend: number;
  /** Interior: cabin absorptive low-pass (the cabin's own high-frequency dissipation). */
  cabinLpHz: number;
  cabinLpQ: number;
  /** Interior: cabin standing-wave resonance (body boom). */
  cabinResHz: number;
  cabinResQ: number;
  cabinResDb: number;
  /** Interior: mechanical-layer bus gain (valvetrain / induction / driveline / tyres). */
  mech: number;
  /** Worklet pop-crackle trim: an open pipe cracks, a caged engine thumps. */
  popTrim: number;
}

/**
 * The two mixes. Levels are relative to the engine mix (ENGINE_MIX_BASE), so the +4 dB interior
 * engine lift is `engine` here: 1.50 / 0.94 = +4.1 dB.
 */
export const CAM_MIX: Record<CameraMixKind, CameraMixSpec> = {
  exterior: {
    engine: 0.94,
    shelfHz: 2400, shelfDb: 3.6,
    reflMs: 37, reflGain: 0.26,
    verbSend: 0.46,
    cabinLpHz: 20000, cabinLpQ: 0.7,
    cabinResHz: 118, cabinResQ: 1.1, cabinResDb: 0,
    mech: 0,
    popTrim: 1,
  },
  interior: {
    engine: 1.50,
    shelfHz: 2400, shelfDb: 0,
    reflMs: 37, reflGain: 0,
    verbSend: 0.05,
    cabinLpHz: 6600, cabinLpQ: 0.8,
    cabinResHz: 118, cabinResQ: 1.1, cabinResDb: 5,
    mech: 1,
    popTrim: 0.55,
  },
};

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

/** Exported for the offline verification harness (it renders the exact shipped room). */
export function makeStadiumImpulse(ctx: BaseAudioContext, seconds = 1.7, decay = 2.7): AudioBuffer {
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
  /** Master mute (the UI button). Persisted by main.ts in localStorage['mj-mute-v1']. */
  private muted = false;

  private engineSpec: EngineSpec;
  private counter: Counter = { nodes: 0 };
  private master!: GainNode;
  /** Master soft-knee waveshaper (see SOFT_KNEE): the output ceiling, 0.97. */
  private knee!: WaveShaperNode;
  private engBus!: GainNode;
  private engMix!: GainNode;
  private verbIn!: GainNode;
  private conv!: ConvolverNode;

  // ---- camera-mode insert chains (see CAM_MIX) ----
  private camExtIn!: GainNode;
  private camShelf!: BiquadFilterNode;
  private camRefl!: DelayNode;
  private camReflGain!: GainNode;
  private camOnbIn!: GainNode;
  private camCabinLp!: BiquadFilterNode;
  private camCabinRes!: BiquadFilterNode;
  /** Interior-only mechanical layer bus (valvetrain / induction / driveline / tyres). */
  private camMech!: GainNode;
  /** Mix currently applied, and the last camera mode seen by the poll. */
  private camKind: CameraMixKind = 'exterior';
  private camModeSeen = 'chase';
  private camApplied = false;
  private camPollAt = 0;
  /** App-level crackle trim (the debug API's popGain()); the camera mix multiplies into it. */
  private popUserTrim = 1;
  // ---- cabin mechanical voices (worklet path only; see buildCabinStems) ----
  private cabinBuilt = false;
  private stemsRetired = false;
  private valveGain!: GainNode;
  private valveBp!: BiquadFilterNode;
  private valveLfo!: OscillatorNode;
  private valveLfoDepth!: GainNode;
  private indGain!: GainNode;
  private indBp!: BiquadFilterNode;
  private intakeSrc!: AudioBufferSourceNode;
  private raspSrc!: AudioBufferSourceNode;
  /** The context the graph lives on (the live one, or an offline one for verification). */
  private graphCtx: BaseAudioContext | null = null;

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
  /** Mechanical damage (src/damage.ts): gear whine / grind and misfire levels, 0..1. */
  private dmgGrind = 0;
  private dmgSputter = 0;
  /** Backfire pops fired since boot (the damage model's bangs). */
  private backfireCount = 0;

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
    const ctx = this.graphCtx ?? this.unlock.ctx;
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
        // 2 bandpasses, 2 gains), so the mobile graph grows by 4 nodes, not 10. The cabin layer
        // loses its intake / rasp taps on that path as a result (see NOTES.md: the cabin layer
        // there is the driveline + tyre-rumble taps and the cabin EQ).
        const t = ctx.currentTime;
        this.intakeGain.gain.setTargetAtTime(0, t, 0.05);
        this.raspGain.gain.setTargetAtTime(0, t, 0.05);
        this.raspSuppressed = true;
        try { this.intakeGain.disconnect(); } catch { /* ignore */ }
        try { this.raspGain.disconnect(); } catch { /* ignore */ }
        try { this.intakeSrc.stop(); } catch { /* ignore */ }
        try { this.raspSrc.stop(); } catch { /* ignore */ }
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
    const ctx = this.graphCtx ?? this.unlock.ctx;
    if (!ctx) return;
    this.workletReason = 'loading';
    void loadEngineWorklet(ctx).then((res) => {
      this.workletReason = res.reason;
      if (!res.node || !this.engMix) return;
      try {
        this.takeOverWithWorklet(ctx, res.node);
        this.publishDebug();
      } catch (e) {
        this.workletReason = 'node failed: ' + ((e as any)?.message || e);
      }
    });
  }

  /**
   * Hand the engine over to the worklet: retire the native engine's nodes (so the two never
   * double-voice), free the stems the worklet renders itself, build the cabin layer, re-apply the
   * recording-bank body trim and the camera mix to the voice that just took over.
   */
  private takeOverWithWorklet(ctx: BaseAudioContext, node: AudioWorkletNode): void {
    // the worklet node is built by hand (not by a counted ctx factory), so count it here — the
    // offline harness goes through this same line, which keeps its node count honest
    this.counter.nodes++;
    const wl = new WorkletEngine(ctx, this.engMix, node);
    if (this.voice) {
      if (this.voice.kind === 'native') this.retiredNodes += (this.voice as NativeEngine).nodes.length;
      this.voice.dispose();
    }
    this.voice = wl;
    this.workletActive = true;
    this.retireWorkletPathStems(ctx);
    this.buildCabinStems(ctx);
    // the recording bank may have finished loading before the worklet did (both are async);
    // if so its trim has to be applied to the voice that just took over
    if (this.sampleBank) wl.setBodyGain(this.bodyTrim);
    this.applyCamera(this.camKind, ctx.currentTime, 0);
  }

  /**
   * The intake / exhaust-rasp / blower stems are stock-node stand-ins for what the worklet
   * renders itself. Once the worklet is live they are dead weight: their gains are pinned to
   * zero for ever, so stop the sources, drop the connections and take them OFF the live-node
   * count (10 nodes: 2 noise sources, 2 bandpasses, 2 gains, 2 blower oscillators, the blower
   * partial gain and the blower gain). That is what pays for the camera chains + cabin layer.
   */
  private retireWorkletPathStems(ctx: BaseAudioContext): void {
    if (this.stemsRetired) return;
    this.stemsRetired = true;
    const t = ctx.currentTime;
    for (const g of [this.intakeGain, this.raspGain, this.blowerGain]) {
      try { g.gain.setTargetAtTime(0, t, 0.02); } catch { /* ignore */ }
    }
    const dead: AudioNode[] = [this.intakeGain, this.intakeBp, this.raspGain, this.raspBp,
      this.blowerGain, this.blowerG2, this.blowerOsc, this.blowerOsc2];
    for (const n of dead) { try { n.disconnect(); } catch { /* ignore */ } }
    try { this.intakeSrc.stop(); } catch { /* ignore */ }
    try { this.raspSrc.stop(); } catch { /* ignore */ }
    try { this.blowerOsc.stop(); } catch { /* ignore */ }
    try { this.blowerOsc2.stop(); } catch { /* ignore */ }
    this.retiredNodes += 10;
  }

  /**
   * The interior-only mechanical layer, built once on the worklet path.
   *
   * A cab is not just a quieter stadium: you hear the ENGINE's machinery rather than its
   * exhaust note — valvetrain / timing-chain clatter, the induction honk of the airbox, the
   * gearbox and driveline mesh, and the tyres grinding at the dirt through the floor. The
   * first two are new voices here; the driveline and tyre layers are taps on stems the graph
   * already has (transGain, rumbleGain — no extra nodes).
   */
  private buildCabinStems(ctx: BaseAudioContext): void {
    if (this.cabinBuilt) return;
    this.cabinBuilt = true;
    const noise = (rate: number, off: number): AudioBufferSourceNode => {
      const s = ctx.createBufferSource();
      s.buffer = this.noiseBuf;
      s.loop = true;
      s.playbackRate.value = rate;
      try { s.start(ctx.currentTime, off); } catch { /* ignore */ }
      return s;
    };
    // ---- valvetrain / timing-chain clatter: a bright noise band that rides the crank rate and
    // is pulsed AT crank rate by an LFO, so it reads as mechanical ticking rather than hiss ----
    this.valveBp = ctx.createBiquadFilter();
    this.valveBp.type = 'bandpass';
    this.valveBp.frequency.value = 1900;
    this.valveBp.Q.value = 1.1;
    this.valveGain = ctx.createGain();
    this.valveGain.gain.value = 0;
    noise(1.6, 0.42).connect(this.valveBp);
    this.valveBp.connect(this.valveGain);
    this.valveGain.connect(this.camMech);
    this.valveLfo = ctx.createOscillator();
    this.valveLfo.type = 'sine';
    this.valveLfo.frequency.value = 20;
    this.valveLfoDepth = ctx.createGain();
    this.valveLfoDepth.gain.value = 0;
    this.valveLfo.connect(this.valveLfoDepth);
    this.valveLfoDepth.connect(this.valveGain.gain);
    try { this.valveLfo.start(); } catch { /* ignore */ }
    // ---- induction growl: the airbox / throttle-body honk of the engine bay, throttle-gated ----
    this.indBp = ctx.createBiquadFilter();
    this.indBp.type = 'bandpass';
    this.indBp.frequency.value = 170;
    this.indBp.Q.value = 1.15;
    this.indGain = ctx.createGain();
    this.indGain.gain.value = 0;
    noise(0.9, 1.05).connect(this.indBp);
    this.indBp.connect(this.indGain);
    this.indGain.connect(this.camMech);
  }

  // ------------------------------------------------------------------ graph ---

  /** Build the whole persistent graph on the freshly unlocked context. */
  private buildGraph(ctx: BaseAudioContext): void {
    if (this.built) return;
    this.built = true;
    this.graphCtx = ctx;
    installNodeCounter(ctx as any, this.counter);

    this.master = ctx.createGain();
    // MASTER_GAIN with the soft-knee prescale folded in: the shaper below clamps its input to
    // +-1, so the mix has to reach it scaled down by SOFT_KNEE.prescale (the curve undoes it).
    this.master.gain.value = this.muted ? 0 : MASTER_GAIN * SOFT_KNEE.prescale;
    this.knee = ctx.createWaveShaper();
    this.knee.curve = makeSoftKneeCurve(SOFT_KNEE.knee, SOFT_KNEE.ceiling);
    this.knee.oversample = '2x';
    this.master.connect(this.knee);
    this.knee.connect(ctx.destination);

    // ---- stadium: generated impulse, sent from the bus ----
    // 1.7 s at exp(-2.7 t): a covered arena's tail. Measured on the shipped coefficients a 150 ms
    // burst takes 0.6 s to fall 30 dB trackside vs 0.16 s in the cab (was 0.37 s at the older
    // 1.25 s / -4.2 impulse — the bowl read as a small club rather than a stadium).
    this.conv = ctx.createConvolver();
    this.conv.buffer = makeStadiumImpulse(ctx);
    this.verbIn = ctx.createGain();
    // 0.34 send was the old flat level; the camera mix owns it now: 0.46 trackside (the bowl
    // tail is what makes the crackle read as inside the stadium rather than on top of the mix),
    // 0.05 in the cab (you are inside the engine, not inside the room).
    this.verbIn.gain.value = CAM_MIX.exterior.verbSend;
    this.engBus = ctx.createGain();
    this.engBus.gain.value = 1;
    // dry to the master, plus a reverb send into the generated stadium impulse
    this.engBus.connect(this.master);
    this.engBus.connect(this.verbIn);
    this.verbIn.connect(this.conv);
    this.conv.connect(this.master);

    // ---- camera-mode insert chains: two parallel branches off the engine mix ----
    // Built once and never rebuilt: a camera change is a gain ramp on camExtIn / camOnbIn (plus
    // the room send), so there is no click and no allocation mid-drive.
    //   exterior: engMix -> camExtIn -> camShelf(+3.6 dB above 2.4 kHz) -> engBus
    //                                          \-> camRefl(37 ms) -> camReflGain(0.26) -> engBus
    //   interior: engMix -> camOnbIn(+4 dB) -> camCabinLp(6.6 kHz) -> camCabinRes(+5 dB @118 Hz)
    //                                                                      -> engBus
    //             camMech (cabin machinery) -> camOnbIn
    this.camExtIn = ctx.createGain();
    this.camExtIn.gain.value = 0;
    this.camShelf = ctx.createBiquadFilter();
    this.camShelf.type = 'highshelf';
    this.camShelf.frequency.value = CAM_MIX.exterior.shelfHz;
    this.camShelf.gain.value = CAM_MIX.exterior.shelfDb;
    this.camRefl = ctx.createDelay(0.25);
    this.camRefl.delayTime.value = CAM_MIX.exterior.reflMs / 1000;
    this.camReflGain = ctx.createGain();
    this.camReflGain.gain.value = 0;
    this.camOnbIn = ctx.createGain();
    this.camOnbIn.gain.value = 0;
    this.camCabinLp = ctx.createBiquadFilter();
    this.camCabinLp.type = 'lowpass';
    this.camCabinLp.frequency.value = CAM_MIX.interior.cabinLpHz;
    this.camCabinLp.Q.value = CAM_MIX.interior.cabinLpQ;
    this.camCabinRes = ctx.createBiquadFilter();
    this.camCabinRes.type = 'peaking';
    this.camCabinRes.frequency.value = CAM_MIX.interior.cabinResHz;
    this.camCabinRes.Q.value = CAM_MIX.interior.cabinResQ;
    this.camCabinRes.gain.value = CAM_MIX.interior.cabinResDb;
    this.camMech = ctx.createGain();
    this.camMech.gain.value = 0;
    this.camExtIn.connect(this.camShelf);
    this.camShelf.connect(this.engBus);
    this.camShelf.connect(this.camRefl);
    this.camRefl.connect(this.camReflGain);
    this.camReflGain.connect(this.engBus);
    this.camOnbIn.connect(this.camCabinLp);
    this.camCabinLp.connect(this.camCabinRes);
    this.camCabinRes.connect(this.engBus);
    this.camMech.connect(this.camOnbIn);

    // ---- engine mix (the load stage everything engine-side lands on) ----
    this.engMix = ctx.createGain();
    this.engMix.gain.value = ENGINE_MIX_BASE;
    this.engMix.connect(this.camExtIn);
    this.engMix.connect(this.camOnbIn);

    // ---- noise source buffer (shared by every noise stem and one-shot) ----
    // Seeded, not Math.random(): the bed is the same loop in every session, which is what makes
    // an offline A/B render difference the thing under test instead of the noise floor.
    const len = Math.floor(ctx.sampleRate * 2);
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const nd = this.noiseBuf.getChannelData(0);
    let nseed = 0x1f123bb5;
    const nrnd = (): number => {
      nseed ^= nseed << 13; nseed >>>= 0;
      nseed ^= nseed >>> 17;
      nseed ^= nseed << 5; nseed >>>= 0;
      return nseed / 2147483648 - 1;
    };
    for (let i = 0; i < len; i++) nd[i] = nrnd();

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
    this.intakeSrc = noiseSrc(1.0, 0.0);
    this.intakeSrc.connect(this.intakeBp);
    this.intakeBp.connect(this.intakeGain);
    this.intakeGain.connect(this.engMix);
    // ...and the cabin bus: in the cab the induction honk is one of the main engine noises
    this.intakeGain.connect(this.camMech);

    // ---- exhaust rasp: narrow band around 3.4x the firing frequency ----
    this.raspBp = ctx.createBiquadFilter();
    this.raspBp.type = 'bandpass';
    this.raspBp.frequency.value = 600;
    this.raspBp.Q.value = 1.7;
    this.raspGain = ctx.createGain();
    this.raspGain.gain.value = 0;
    this.raspSrc = noiseSrc(1.2, 0.7);
    this.raspSrc.connect(this.raspBp);
    this.raspBp.connect(this.raspGain);
    this.raspGain.connect(this.engMix);
    this.raspGain.connect(this.camMech);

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
    // gear-mesh whine through the floor: a cabin-only tap (no extra nodes)
    this.transGain.connect(this.camMech);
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
    // tyres grinding at the dirt through the floor pan: cabin-only tap
    this.rumbleGain.connect(this.camMech);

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

    // the camera mix the graph starts in (exterior: chase is the default camera)
    this.applyCamera(this.camKind, ctx.currentTime, 0);

    this.graphNodes = this.counter.nodes;
    this.publishDebug();
  }

  // ------------------------------------------------------------------ camera modes ---

  /**
   * Choose the mix for a camera mode ('chase' | 'onboard' | 'free'). Idempotent and cheap, so
   * the 4 Hz poll in update() can call it every time. The switch is a gain ramp (CAM_XFADE), not
   * a rebuild: nothing is allocated and nothing clicks.
   *
   * Callers: `update()` polls `__MJ.state().camMode` (4 Hz) — main.ts needs no hook. A caller
   * that wants it instant (a test, a settings screen) can call this directly.
   */
  setCameraMode(mode: string, rampSec: number = CAM_XFADE): void {
    this.camModeSeen = String(mode || 'chase');
    const kind = cameraMixOf(this.camModeSeen);
    if (kind === this.camKind && this.camApplied) return;
    this.camKind = kind;
    const ctx = this.graphCtx;
    if (!ctx || !this.built) return;
    this.applyCamera(kind, ctx.currentTime, Math.max(0, rampSec));
  }

  /**
   * Master mute: ramps the master gain to 0 (or back) over ~60 ms so the cut never clicks.
   * Safe to call before the graph exists — the flag is applied in buildGraph().
   */
  setMuted(on: boolean, rampSec = 0.06): void {
    this.muted = !!on;
    const ctx = this.graphCtx;
    if (!ctx || !this.built || !this.master) return;
    const t = ctx.currentTime;
    const target = this.muted ? 0 : MASTER_GAIN * SOFT_KNEE.prescale;
    const g = this.master.gain;
    try {
      g.cancelScheduledValues(t);
      g.setTargetAtTime(target, t, Math.max(0.005, rampSec / 3));
    } catch { g.value = target; }
  }

  isMuted(): boolean { return this.muted; }

  toggleMute(): boolean { this.setMuted(!this.muted); return this.muted; }

  /** Which mix is live ('exterior' | 'interior'), and the camera mode it came from. */
  camera(): { mix: CameraMixKind; mode: string } {
    return { mix: this.camKind, mode: this.camModeSeen };
  }

  /**
   * Apply a mix: the crossfade ramps the branch gains and the room send, and moves the per-mode
   * EQ shapes. `ramp` is the crossfade length in seconds (0 = instant, e.g. at graph build).
   * setCameraMode() filters the no-op calls, so this only runs on a real change.
   */
  private applyCamera(kind: CameraMixKind, t: number, ramp: number): void {
    if (!this.built) return;
    const p = CAM_MIX[kind];
    const ext = kind === 'exterior';
    const dur = Math.max(0, ramp);
    this.camApplied = true;
    // the crossfade itself (linear: the two branches carry the same source, so an equal-power
    // fade would bump +3 dB through the middle)
    this.rampTo(this.camExtIn.gain, ext ? p.engine : 0, t, dur);
    this.rampTo(this.camOnbIn.gain, ext ? 0 : p.engine, t, dur);
    this.rampTo(this.camMech.gain, ext ? 0 : p.mech, t, dur);
    this.rampTo(this.camReflGain.gain, ext ? p.reflGain : 0, t, dur);
    this.rampTo(this.verbIn.gain, p.verbSend, t, dur);
    // the per-mode EQ shapes
    const tc = dur > 0 ? Math.max(0.02, dur / 3) : 0;
    const shape = (param: AudioParam, v: number): void => {
      if (!Number.isFinite(v)) return;
      if (tc > 0) param.setTargetAtTime(v, t, tc);
      else param.setValueAtTime(v, t);
    };
    shape(this.camShelf.frequency, p.shelfHz);
    shape(this.camShelf.gain, p.shelfDb);
    shape(this.camRefl.delayTime, Math.max(0.001, p.reflMs / 1000));
    shape(this.camCabinLp.frequency, p.cabinLpHz);
    shape(this.camCabinLp.Q, p.cabinLpQ);
    shape(this.camCabinRes.frequency, p.cabinResHz);
    shape(this.camCabinRes.Q, p.cabinResQ);
    shape(this.camCabinRes.gain, p.cabinResDb);
    // the worklet's own crackle layer: an open pipe cracks, a caged engine thumps
    if (this.voice && this.voice.kind === 'worklet') {
      const trim = p.popTrim * this.popUserTrim;
      (this.voice as WorkletEngine).setPopGain(trim, dur > 0 ? t : undefined, Math.max(0.03, dur / 2));
    }
  }

  /** Linear ramp to `v`, holding whatever the parameter is doing right now. */
  private rampTo(param: AudioParam, v: number, t: number, dur: number): void {
    if (!Number.isFinite(v)) return;
    try { (param as any).cancelAndHoldAtTime?.(t); } catch { /* older engines: ramp from the last event */ }
    if (dur <= 0) param.setValueAtTime(v, t);
    else param.linearRampToValueAtTime(v, t + dur);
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
    const ctx = this.graphCtx ?? this.unlock.ctx;
    if (!this.built || !ctx) return;
    const t = ctx.currentTime;
    const r = rpm > 1 ? rpm : 1;
    const thr = clamp01(throttle || 0);
    const sp = speedMps > 0 ? speedMps : 0;
    const rn = clamp01(r / REDLINE_RPM);
    const load = running ? 0.34 + 0.66 * thr : 0.25;
    this.lastRpm = r;

    // ---- camera mode: polled, not pushed ------------------------------------------------
    // main.ts already calls update() every frame and already publishes `camMode` on
    // `__MJ.state()`, so the audio needs no render-loop hook: read it four times a second
    // (`state()` allocates, so not every frame) and crossfade the mix if it moved.
    if (t >= this.camPollAt) {
      this.camPollAt = t + CAM_POLL_S;
      try {
        const w = typeof window === 'undefined' ? null : (window as any);
        const mj = w ? w.__MJ : null;
        if (mj && typeof mj.state === 'function') {
          const m = mj.state()?.camMode;
          if (typeof m === 'string' && m !== this.camModeSeen) this.setCameraMode(m);
        }
      } catch { /* not booted yet, or a probe is mid-teardown */ }
    }

    // ---- engine ----
    if (this.voice) this.voice.update(r, thr, load);

    // ---- real-recording texture bank (rpm-mapped, crossfaded, throttle/load driven) ----
    // It is a LAYER: the synth above is still the pitch reference, this is the body.
    if (this.sampleBank) this.sampleBank.update(r, thr, load);

    // ---- rev limiter (native path only; the worklet bounces on its own audio clock) ----
    if (!this.workletActive) {
      const limiting = r > REDLINE_RPM * 0.965;
      const base = ENGINE_MIX_BASE;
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
      // lag — hence a short time constant, not a slow spool ramp. Dialled back with the worklet's
      // blower (about -6 dB at 4000 rpm) and load-dependent, so it is a tone you hear when the
      // rotors are pumping, not a permanent whistle over the exhaust.
      const whineHz = clamp(blowerHz(r), 120, 9000);
      this.blowerOsc.frequency.setTargetAtTime(whineHz, t, 0.02);
      this.blowerOsc2.frequency.setTargetAtTime(clamp(whineHz * 2, 240, 12000), t, 0.02);
      this.blowerGain.gain.setTargetAtTime(
        0.002 + 0.022 * (0.16 + 0.84 * thr) * (0.26 + 0.74 * rn) * (0.72 + 0.28 * load), t, 0.05);
    }

    // ---- cabin mechanical layer (interior only: camMech crossfades it in) ----------------
    // Valvetrain clatter that rides the crank rate and is pulsed at crank rate, plus the
    // throttle-gated induction honk. Both are on the cabin bus, so in the exterior mix they are
    // multiplied by camMech = 0 and cost nothing audible.
    if (this.cabinBuilt) {
      const vb = 0.008 + 0.075 * (0.25 + 0.75 * rn) * (0.5 + 0.5 * load);
      this.valveGain.gain.setTargetAtTime(vb, t, 0.09);
      this.valveLfoDepth.gain.setTargetAtTime(vb * 0.45, t, 0.09);
      this.valveLfo.frequency.setTargetAtTime(clamp(r / 60, 8, 130), t, 0.09);
      this.valveBp.frequency.setTargetAtTime(1900 + 1900 * rn, t, 0.09);
      this.indGain.gain.setTargetAtTime(0.02 + 0.13 * thr * (0.3 + 0.7 * rn), t, 0.07);
      this.indBp.frequency.setTargetAtTime(150 + 420 * rn, t, 0.09);
    }

    // ---- transmission whine: gear-mesh tone, drops a step on every upshift ----
    const gear = extra?.gear ?? 1;
    const ratio = gear === 2 ? 1.46 : gear === 3 ? 1.0 : 2.46;
    // mechanical damage (src/damage.ts): a worn ring & pinion or a slipping transmission is a
    // loud mesh whine with a growl under it — raise the mesh tone and drop its pitch. Both
    // audio backends run this node, so the grind is audible with or without the worklet.
    const grind = clamp01(this.dmgGrind);
    const meshHz = clamp(((r / ratio) / 60 * 34) * (1 - 0.32 * grind), 90, 3200);
    this.transOsc.frequency.setTargetAtTime(meshHz, t, 0.05);
    this.transGain.gain.setTargetAtTime(clamp01(0.004 + 0.022 * rn + sp * 0.0006 + 0.075 * grind), t, 0.1);

    // ---- misfire: a damaged engine's note lurches (the physics already sputters the rpm; this
    // is the level dip that goes with it). On the native path it rides the same engine-mix gain
    // the limiter bounce uses; with the worklet live, nothing else writes engMix.gain. ----
    const sputter = clamp01(this.dmgSputter);
    if (sputter > 0.02) {
      const base = ENGINE_MIX_BASE;
      const limiting = r > REDLINE_RPM * 0.965;
      this.engMix.gain.setTargetAtTime((limiting ? base * 0.82 : base) * (1 - 0.22 * sputter), t, 0.02);
    }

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
   * Mechanical damage (src/damage.ts): the levels the engine-audio graph should carry. Stored
   * here and applied in update() — one call per physics step, no nodes created.
   * @param grind 0..1 gear whine / grind (ring & pinion, transmission)
   * @param sputter 0..1 misfire roughness (engine)
   */
  setDamage(grind: number, sputter: number): void {
    this.dmgGrind = clamp01(grind || 0);
    this.dmgSputter = clamp01(sputter || 0);
  }

  /**
   * A backfire (src/damage.ts): unburnt charge lighting off in a hot exhaust. Loud, sharp and
   * unmistakably a BANG rather than the overrun crackle — 1-4 pops spaced 20-65 ms, with a short
   * low thump under them for the body of the note. Allocates two nodes per pop and only when the
   * damage model actually fired one, so a healthy truck pays nothing.
   * @param count pops to fire (clamped to 1..4)
   * @param rpm engine rpm at the bang (scales the crack's brightness)
   */
  backfire(count = 2, rpm = 0): void {
    const ctx = this.graphCtx ?? this.unlock.ctx;
    if (!this.built || !ctx) return;
    const t = ctx.currentTime;
    const n = Math.max(1, Math.min(4, Math.round(count) || 1));
    const r = rpm > 600 ? rpm : 2400;
    let at = t + 0.004;
    for (let i = 0; i < n; i++) {
      this.cracklePop(at, r, 2.4 + Math.random() * 0.7, 0.85);
      at += 0.020 + Math.random() * 0.045;
    }
    // the low end of a real backfire: a 78 -> 46 Hz thump under the crack
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(78, t);
    thump.frequency.exponentialRampToValueAtTime(46, t + 0.10);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.17, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    thump.connect(g); g.connect(this.engBus);
    thump.start(t); thump.stop(t + 0.17);
    this.dispose(thump, g);
    this.backfireCount += n;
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

  // ------------------------------------------------------------------ verification ---

  /**
   * VERIFICATION ONLY — never called by the game. Build the whole persistent graph (camera
   * chains, cabin layer, bowl convolver, worklet, recording bank exactly as the live path wires
   * them) on an `OfflineAudioContext`, so the shipped mix can be rendered and measured
   * headlessly. The harness drives `update()` at suspend points, so the per-frame automation is
   * the real code too. Returns a short status string for the debug overlay.
   *
   * @param ctx an OfflineAudioContext (anything with the BaseAudioContext factory methods works)
   * @param opts `worklet: false` forces the native path (iPhone over plain http); `samples:
   *             false` leaves the recording bank out
   */
  async prepareOffline(
    ctx: OfflineAudioContext,
    opts: { worklet?: boolean; samples?: boolean; workletUrl?: string } = {},
  ): Promise<string> {
    this.buildGraph(ctx);
    let why = '';
    if (opts.worklet !== false) {
      const res = await loadEngineWorklet(ctx, opts.workletUrl);
      this.workletReason = res.reason;
      if (res.node && this.engMix) {
        try { this.takeOverWithWorklet(ctx, res.node); } catch (e) {
          this.workletReason = 'node failed: ' + ((e as any)?.message || e);
        }
      }
      why += 'worklet:' + res.reason;
    } else {
      this.workletReason = 'skipped by harness (native path)';
      why += 'worklet:skipped';
    }
    if (opts.samples !== false) {
      this.sampleReason = 'loading';
      const res = await loadSampleBank(ctx, this.engMix);
      this.sampleReason = res.reason;
      if (res.bank) {
        this.sampleBank = res.bank;
        this.sampleNodes = res.bank.nodes.length;
        this.bodyTrim = SAMPLE_BODY_TRIM;
        if (this.voice && this.voice.kind === 'worklet') {
          (this.voice as WorkletEngine).setBodyGain(SAMPLE_BODY_TRIM);
        } else {
          // native path, same retire as trySamples()
          const t = ctx.currentTime;
          this.intakeGain.gain.setTargetAtTime(0, t, 0.05);
          this.raspGain.gain.setTargetAtTime(0, t, 0.05);
          this.raspSuppressed = true;
          try { this.intakeGain.disconnect(); } catch { /* ignore */ }
          try { this.raspGain.disconnect(); } catch { /* ignore */ }
          try { this.intakeSrc.stop(); } catch { /* ignore */ }
          try { this.raspSrc.stop(); } catch { /* ignore */ }
          this.retiredNodes += 6;
        }
      }
      why += ' samples:' + res.reason;
    } else {
      this.sampleReason = 'skipped by harness';
      why += ' samples:skipped';
    }
    this.applyCamera(this.camKind, ctx.currentTime, 0);
    this.publishDebug();
    return why;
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
      cameraMix: this.camKind,
      cameraMode: this.camModeSeen,
      mechGain: this.camMech ? this.camMech.gain.value : 0,
      backfires: this.backfireCount,
      grind: this.dmgGrind,
      sputter: this.dmgSputter,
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
        this.popUserTrim = clamp01(v);
        if (this.voice && this.voice.kind === 'worklet') {
          (this.voice as WorkletEngine).setPopGain(this.popUserTrim * CAM_MIX[this.camKind].popTrim);
        }
      },
      /** Camera mix: which one is live, and the mode it came from. */
      camera: () => this.camera(),
      /** Switch the camera mix by hand (the game's own mode is polled from __MJ.state().camMode). */
      setCameraMode: (m: string, ramp?: number) => this.setCameraMode(m, ramp === undefined ? CAM_XFADE : ramp),
      /** Verification only: build this graph on an OfflineAudioContext (see prepareOffline). */
      offline: (ctx: OfflineAudioContext, o?: { worklet?: boolean; samples?: boolean; workletUrl?: string }) =>
        this.prepareOffline(ctx, o),
    };
  }
}

export const audio = new EngineAudio();
