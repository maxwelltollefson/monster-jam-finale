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
 * POSITIONAL AUDIO (src/audioSpatial.ts, see public/audio/NOTES.md §"Positional audio")
 * ------------------------------------------------------------------
 * The mix used to be flat — no PannerNode anywhere, so in a headset the engine, the tyres, the
 * crowd and every crushed car arrive inside the player's head. `SpatialMix` (30 nodes, built once
 * inside the unlock gesture with the rest of the graph) puts a WebAudio AudioListener on the GAME
 * CAMERA — which in VR IS the head, so the listener is head-tracked with no xr.ts or main.ts
 * change — and hangs HRTF PannerNodes off the truck's own frame: the engine block ahead of the
 * eye and low, the exhaust note behind the cab (a low-passed tap off engMix), the four tyre
 * contact patches, a two-slot pool for crush-car impacts placed at the wreck being flattened, and
 * a four-panner 26 m crowd ring. Everything outside the fibreglass body (crowd, PA, the peer
 * truck, tyres, exhaust, crush) passes through the cabin stage: unity flat, -4.1 dB and -6 dB
 * above 2.5 kHz while `renderer.xr.isPresenting`, which also forces the interior engine mix.
 * `update()` owns it: the listener every frame (9 AudioParam writes, 17 us), the source positions
 * at 15 Hz. Nothing is created per frame. `__AUDIO__.spatial()` reads and drives it,
 * `prepareOffline(ctx, { spatial: false })` builds the old flat graph for an A/B.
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
 * THE WORLD LAYER (see public/audio/NOTES.md §"The world layer")
 * ------------------------------------------------------------------
 * The engine is only one side of the mix. The rest of the world is built from BAKED buffers
 * (`src/audioWorld.ts`) — tyre scrub keyed by the surface under each wheel, a suspension clunk /
 * rattle / knock / creak set, a murmur bed with reactions (gasp / roar / ohhh) and the stadium PA
 * (air horn, horn, chime, bell, mic squelch). Because each sound carries its own envelope inside
 * its buffer, a reaction is one BufferSource + one Gain: the persistent graph grows by 5 nodes and
 * two overlapping reactions can never fight over one AudioParam.
 *   - `update()` owns the continuous half (surface, scrub, spray, bottom-out, crowd beds) from the
 *     per-frame telemetry: `surfaceMask`, `slipMax` and `suspIn` are read straight off
 *     TruckTelemetry (src/truck.ts), so there is no new physics query and no allocation.
 *   - `setRun(phase, stats, timer, rolloverReason)` — called once a frame by main.ts — owns the
 *     event half: the judges' move log keys the crowd and the PA, and both are gated on
 *     `phase === 'running'`, so the menu and the countdown are silent.
 *   - `crush(n)` comes from main.ts's crush events; `impact()` adds the creak on heavy landings.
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
 *
 * PAGE LIFECYCLE (closed tab / minimised iPhone app)
 * ------------------------------------------------------------------
 * rAF stopping is what pauses the SIM, but an AudioContext is NOT part of the document's
 * rendering: the engine drone and the crowd keep playing out of a hidden tab and out of a
 * backgrounded PWA. main.ts wires the signals (`visibilitychange` hidden, `pagehide`,
 * `beforeunload`, `freeze` — and the same events' return) to two calls in here:
 *   `suspendForHide()` ramps the master to 0 over 60 ms and then `ctx.suspend()`s at the end of
 *     that ramp, so the audio thread stops on a silent sample. Nothing is torn down: the graph,
 *     the worklet module, the sample bank and the peer voice all stay, so the way back is one
 *     resume — no rebuild, no re-fetch, no click.
 *   `resumeForShow()` resumes the context and fades the master back to its old level. If the
 *     browser refuses to resume without a gesture (iOS after backgrounding) the context simply
 *     stays suspended and the next touch is armed to restart it, so the first tap after
 *     returning restores sound instead of leaving it dead.
 * The mute flag is never touched by any of it — a muted page comes back muted. `debug()` reports
 * `state` (the raw context state: 'running' / 'suspended'), `pageHidden`, `masterParked`,
 * `pageSuspends`, `pageResumes`, `pageLastEvent`, `awaitGesture` and the live `masterGain`.
 */

import { AudioUnlock, UnlockDebug } from './audioIOS';
import {
  NativeEngine, WorkletEngine, loadEngineWorklet, makeEngineWorkletNode, V8_CROSS, blowerHz,
  EngineVoice, EngineSpec,
} from './audioEngine';
import { SampleBank, loadSampleBank, loadCrowdBank, CrowdBankLoad } from './audioSamples';
import { WORLD_RECIPES, crowdRate, WorldBank } from './audioWorld';
import { SpatialMix, SpatialDebug, SpatialModel, SPATIAL_CAL, replayShotMix } from './audioSpatial';
import { TRUCK } from './truck';
// type-only: the replay's shot names, owned by src/replayCam.ts
import type { ReplayCamMode } from './replayCam';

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
  /** Per-wheel suspension length in INCHES (TruckTelemetry.suspIn). Drives bottom-out/knock. */
  suspIn?: number[];
  /**
   * What each wheel is rolling on, 2 bits per wheel (0 = the dirt height field, 1 = a hard
   * collider — concrete/prop/ramp sheet, 2 = a crush wreck's sheet metal). Packed into one number
   * so the per-frame telemetry stays allocation-free. See src/truck.ts telemetry().
   */
  surfaceMask?: number;
  /**
   * Largest tyre slip ratio this frame (TruckTelemetry.slipMax). This is the signal the tyre layer
   * really keys off: `wheelSlip` above is Jolt's own mLongitudinalSlip, which this binding leaves
   * at 0 — measured 0.00 through a full-throttle launch — so a slip layer built on it would never
   * have made a sound in the game. `wheelSlip` is still read as a fallback.
   */
  slipMax?: number;
  /**
   * THE POWER-BRAKE (docs/CONVERTER-PRELOAD.md §5.5): the 0..1 converter-preload signal
   * (TruckTelemetry.preload) — the build toward the 3400 rpm stall, surviving a release for 0.6 s.
   * It only shapes the noise/rasp layer: the pedal is already at 1, so the engine is loaded.
   */
  preload?: number;
}

/**
 * The run telemetry the crowd and the PA react to — the SAME numbers that drive judging, handed
 * over by reference once a frame (main.ts: `audio.setRun(game.phase, game.stats, ...)`). Nothing
 * here is copied: the move log is read by length and the counters are scalars.
 */
export interface RunTelemetry {
  moves: Array<{ id: string; family: string; pts?: number; tier?: number; name?: string }>;
  airTime?: number;
  airTotal?: number;
  saves?: number;
  bigSaves?: number;
  backflips?: number;
  frontFlips?: number;
  barrelRolls?: number;
  obstacleHits?: number;
}

export interface AudioDebug extends UnlockDebug {
  /** AudioNode objects created on the context since boot (graph + one-shots). */
  nodes: number;
  /** Nodes live in the persistent graph. */
  graphNodes: number;
  /** Which engine backend is driving: 'native' | 'worklet' | 'none'. */
  engine: string;
  /** The rpm the engine was last DRIVEN at — the number update() was handed (multiplayer: the
   *  peer's streamed rpm while watching its run). */
  engineRpm: number;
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
  // ---- world layer (crowd / PA / tyre surface / suspension) ----
  /** Wheel sites on each material at the last update: [dirt, hard, metal] fractions (sum 1). */
  surface: number[];
  /** The scrub-hiss bus gain and band centre the last update asked for. */
  hissGain: number;
  hissHz: number;
  /** The loose-dirt spray loop gain and rate. */
  sprayGain: number;
  sprayRate: number;
  /** Crowd bed gains (murmur, voices), the smoothed interest and the boost from big moments. */
  murmurGain: number;
  swellGain: number;
  crowdInterest: number;
  crowdBoost: number;
  /** The bed cross-fade state: total amplitude, murmur->swell angle (rad) and the run gate. */
  bedAmp: number;
  bedAngle: number;
  bedRun: number;
  /** Seconds airborne right now, at the last update. */
  airTime: number;
  /** Suspension: the biggest compression velocity (in/s) and the closest approach to the stop (in). */
  compInPerS: number;
  nearStopIn: number;
  /** World voices fired (crowd reactions + PA + clunks + crunches), by kind. */
  worldVoices: number;
  crowdEvents: number;
  paCalls: number;
  lastPa: string;
  /** Engine duck under a crowd reaction (0..1 multiplier on engMix; 1 = not ducked). */
  crowdDuck: number;
  crushes: number;
  crushesChained: number;
  /** True while a run is live: the crowd and the PA only ever sound then. */
  runLive: boolean;
  /** Milliseconds spent baking world buffers so far (lazy, off the boot path). */
  worldBakeMs: number;
  /** Persistent nodes in the live graph: the built graph plus the lazily added beds/spray. */
  persistentNodes: number;
  /** Peer engine voice (netplay, PROTO_VER 3): backend ('none' | 'worklet' | 'native'). */
  peerEngine: string;
  /** The peer voice's position-attenuated gain (0..1) and the rpm it is being driven at. */
  peerGainLevel: number;
  peerRpm: number;
  /** Persistent nodes the peer voice is holding (0 when no net race is on). */
  peerNodes: number;
  /** Recording bands in the peer's own bank copy (0 = synth only, e.g. the bank failed to load). */
  peerBankBands: number;
  /** True once the peer's voice is routed through the pooled HRTF panner (net race + spatial on). */
  peerPanned: boolean;
  /** Nodes the pooled peer panner holds (0 until a peer has been positioned; constant after). */
  peerPanNodes: number;
  /** The peer's world position the panner was last given, or null when it has never had one. */
  peerPose: number[] | null;
  /** World buffers baked so far, and their names. */
  worldBuffers: number;
  worldBufferNames: string[];
  // ---- the real crowd recordings (public/audio/crowd/) ----
  /** Outcome of the crowd-recording load ('ok' | 'partial: n/m (...)' | 'loading' | 'not attempted'). */
  crowdSamples: string;
  /** Crowd roles served by a real recording (0 = every role fell back to the synth bake). */
  crowdRoles: number;
  /** Bytes of crowd audio fetched (the download cost of the crowd). */
  crowdBytes: number;
  /** World voices / beds served by a real recording instead of a synth bake since boot. */
  crowdHits: number;
  // ---- page lifecycle (the tab hidden / the iPhone app minimised) ----
  /** True while the context is parked because the page went away (suspendForHide). */
  pageHidden: boolean;
  /** True while the MASTER is held at 0 by the lifecycle (never by the mute button). */
  masterParked: boolean;
  /** Times the lifecycle actually faded+suspended / restored the context. */
  pageSuspends: number;
  pageResumes: number;
  /** The last lifecycle signal seen: the event name, or 'await-gesture: <why>'. */
  pageLastEvent: string;
  /** True when a resume did not take (iOS) and the next gesture is armed to retry it. */
  awaitGesture: boolean;
  /** The live master gain value: 0 while muted or parked, 0.425 when the mix is at level. */
  masterGain: number;
  built: boolean;
  // ---- positional audio (src/audioSpatial.ts) ----
  /** 'ok:hrtf' | 'off' | 'failed: ...' — whether the positional layer is live. */
  spatial: string;
  /** Nodes the positional layer built (constant: it never creates another). */
  spatialNodes: number;
  /** True while the VR cabin stage is engaged (an XR session presenting, or the probe override). */
  vr: boolean;
  /** The listener pose and every source's azimuth / elevation / distance relative to it. */
  spatialState: SpatialDebug | null;
  /** Exhaust tap trim the positional engine path is running (1 when the layer is off). */
  exhaustTap: number;
  /** The REPLAY shot profile now on the graph ('' = the live mix), and how many cuts landed. */
  replayShot: string;
  replayShotChanges: number;
  /** True while the listener follows the REPLAY camera instead of `__MJ.camera`. */
  replayListenerLocked: boolean;
}

const REDLINE_RPM = TRUCK.maxRPM;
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

/**
 * Page-lifecycle park (main.ts wires the events, this file owns the policy).
 *
 * rAF stops in a hidden tab, which is why the SIM stops — but an AudioContext does NOT: the
 * engine drone, the crowd beds and the PA keep sounding out of a background desktop tab and out
 * of a minimised iPhone PWA, because the audio thread is not part of the document's rendering.
 * `ctx.suspend()` is the fix (it halts the audio thread and every node at once, and is exactly
 * reversible — the graph, the worklet module and the peer voice are all kept, so nothing has to
 * be rebuilt on the way back).
 *
 * The cut is faded rather than stepped: the master gain ramps to 0 over HIDE_FADE_S and the
 * suspend is scheduled for the END of that ramp, so the audio thread is stopped on a silent
 * sample. 60 ms is short enough that a tab switch does not read as a pause and long enough that
 * neither side of the cut can click. The same ramp length is used to fade back in on resume.
 */
const HIDE_FADE_S = 0.06;

/**
 * Gesture signals that can wake a parked context back up. This is AudioUnlock's unlock set
 * (touchend / pointerup / click / keydown) PLUS the down events: on iOS the *creation* of a
 * context needs a full activation, but restarting one that already exists is allowed from a
 * plain pointerdown/touchstart — so the first touch after un-minimising can bring the sound
 * back before the finger even lifts.
 */
const GESTURE_WAKE_EVENTS = ['pointerdown', 'touchstart', 'touchend', 'pointerup', 'click', 'keydown'];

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

// ------------------------------------------------------------------ world layer ---

/** The bump stop, in inches: TRUCK.suspMin (0.20 m) — what `TruckTelemetry.suspIn` counts up from. */
const SUSP_STOP_IN = 7.874;
/**
 * Suspension compression velocity (in/s, read off TruckTelemetry.suspIn frame to frame) that counts
 * as a bottom-out, and as a harsh compression that stops short of the stop.
 *
 * Measured live (`__MJ.truck.telemetry().suspIn`, per frame): driving over a crush car peaks at
 * 113 in/s; a 12 m free drop onto the pad peaks at 1074 in/s with the wheels 2.0 in PAST the stop
 * (suspIn 5.86 against the 7.874 stop) and spends 20+ frames above 95 in/s; at rest it reads
 * 1.7 in/s. So 45 in/s AT the stop is a real bottom-out, and 150 in/s mid-travel is a genuinely
 * harsh compression rather than just a busy landing.
 */
const BOTTOM_IN_S = 45;
const KNOCK_IN_S = 150;
/** Seconds between two PA calls of the same weight — the PA never becomes a stream of horns. */
const PA_MIN_GAP = 1.35;
/** Crushes inside this many seconds count as one chain (the PA calls a crush chain). */
const CRUSH_CHAIN_S = 1.6;

// ------------------------------------------------------------------ positional audio ---
// (src/audioSpatial.ts owns the listener, the panners and the VR cabin stage; these are the
// engine-side numbers that belong with the rest of the mix constants.)

/** How long a crush voice owns a positional slot (the crunch buffer's own length, ×1). */
const CRUSH_SLOT_S = 1.4;

/**
 * The exhaust tap behind the cab (positional layer only): a low-passed copy of the engine mix.
 * 420 Hz is the note an open exhaust carries through the body; the gain lives in
 * SPATIAL_CAL.exhaustGain (src/audioSpatial.ts) and is calibrated in the offline A/B so (engine
 * behind the HRTF panner) + (exhaust tap) lands on the flat engine level — public/audio/NOTES.md
 * §"Positional audio".
 */
const EXHAUST_TAP_HZ = 420;

/** How much churn a wheel's SURFACE adds to its positional weight: dirt / hard / sheet metal. */
const WHEEL_SURFACE_TONE = [1, 1.15, 1.35];

/** Crowd roles that must be heard as a CROWD from the stands, not from the truck's chassis. */
const CROWD_VOICE_KINDS = ['gasp', 'ohhh', 'roar', 'roarBig'];
/** Stadium PA stingers: they come from the stands too (the layer's outside bus). */
const PA_VOICE_KINDS = ['airhorn', 'airhornLong', 'horn', 'chime', 'bell', 'squelch'];

/**
 * How loud the crowd goes for a credited move, by the judges' difficulty tier.
 *
 * `gain` is the reaction buffer's gain at the engine bus (1.0 = the buffer's own peak of 1.0). A
 * baked roar is peak-normalised with a crest of ~4 after `fatten` (audioWorld.ts), so a gain of
 * 0.95 lands its RMS around -14 dBFS against an engine bed of -15 dBFS — the reaction is then the
 * loudest thing in the mix. `duck` pulls the ENGINE under it (0.58 = 4.7 dB down, for the length
 * of the roar) so the two never fight for the master's headroom, and `bump` is how far the room
 * comes up afterwards (the murmur + swell beds follow the interest value for a few seconds).
 */
const CROWD_TIERS: Array<{ tier: number; buf: 'roar' | 'roarBig'; gain: number; bump: number; duck: number }> = [
  { tier: 1.75, buf: 'roarBig', gain: 0.82, bump: 1.00, duck: 0.56 },   // back- / front flip, barrel roll
  { tier: 1.50, buf: 'roarBig', gain: 0.80, bump: 0.94, duck: 0.66 },   // monster air, two-wheel save
  { tier: 1.20, buf: 'roar',    gain: 0.66, bump: 0.76, duck: 0.82 },   // huge air, bus crush, big save
  { tier: 0.90, buf: 'roar',    gain: 0.42, bump: 0.52, duck: 1.00 },   // sky wheelie, ramp hit
  { tier: 0.00, buf: 'roar',    gain: 0.32, bump: 0.34, duck: 1.00 },   // donut / wheelie / crush car
];

/** How fast the engine comes back after a crowd duck (s) — the roar decays over ~1 s. */
const CROWD_DUCK_TAU = 1.1;

/**
 * THE SHAPE OF A CROWD REACTION — a per-voice gain envelope, on the recording itself.
 *
 * A file is not a reaction. A real crowd SURGES (a gasp is quick, a roar swells over a couple of
 * hundred ms), holds, and then FALLS AWAY as the noise dies into the bowl. The six recordings are
 * windows of CONTINUOUS crowd, so they have no rise and no fall of their own: played flat, `roar`
 * and `roarBig` were at full level on their first sample (measured t50 = 10 ms) and simply stopped
 * at the end of the window (roarBig held its peak level to +2.5 s and was gone 0.6 s later) —
 * which is exactly what "it sounds like a clip being triggered" is.
 *
 * So the shape is the graph's, applied to the voice's own GainNode (2 nodes per voice, no new
 * node, no per-frame work: the whole envelope is three AudioParam events scheduled at voice start):
 *
 *   t+0                        -> 0                    (starts from digital silence: no first-sample step)
 *   t+0.34*atk                 -> 0.62 * peak          (the surge: most of the way up, fast)
 *   t+atk                      -> peak                 (eases into the top instead of hitting it)
 *   ... hold ...
 *   t+dur-rel                  -> peak                 (anchored: the fall starts from the peak)
 *   t+dur                      -> peak * 0.004         (exponential release, -48 dB: 6 dB per 0.40 s)
 *   t+dur+0.02                 -> 0                    (exact zero before the source stops)
 *
 * `atk` and `rel` are sized per role from what the RECORDING's own onset does (measured in 5 ms
 * RMS frames — see NOTES.md):
 *
 *   role      own onset (t50/t90)   atk     rel     what the envelope adds
 *   gasp      370 / 450 ms          0.045   0.55    the gasp already rises; just kills the edge
 *   ohhh      200 / 290 ms          0.080   0.75    ditto — the sigh decays on its own
 *   roar       10 /  60 ms          0.220   1.90    supplies the whole rise + a 1.9 s fall-away
 *   roarBig     0 / 250 ms          0.320   1.90    ditto, slower, for the big one
 *
 * The release is the reason the two roar clips were RE-CUT longer (roar 2.45 -> 4.90 s, roarBig
 * 3.45 -> 5.35 s, CREDITS.md): an envelope takes energy out of a clip, and the reaction has to keep
 * the RMS the tier table was tuned against — the sustain pays for the attack and the tail.
 *
 * The SYNTH buffers in audioWorld.ts get none of this: they are baked with their own attack and
 * decay (bakeRoar rises over 280 ms), so the fallback path is left exactly as it was measured.
 */
interface CrowdVoiceEnv {
  /** Seconds to the peak (the surge). */
  atk: number;
  /** Seconds of release, ending at the clip's last sample. */
  rel: number;
}
const CROWD_VOICE_ENV: { [k: string]: CrowdVoiceEnv } = {
  gasp:    { atk: 0.045, rel: 0.55 },
  ohhh:    { atk: 0.080, rel: 0.75 },
  roar:    { atk: 0.220, rel: 1.90 },
  roarBig: { atk: 0.320, rel: 1.90 },
};
/** Attack knee: the share of the peak reached at ENV_ATK_KNEE of the attack time (the surge). */
const ENV_ATK_FRAC = 0.62;
const ENV_ATK_KNEE = 0.34;
/** The release's floor as a share of the peak (-48 dB), then a 20 ms ramp to exactly zero. */
const ENV_REL_FLOOR = 0.004;

/**
 * THE CROWD BEDS: one fader pair, equal power, plus a run gate.
 *
 * The two looping recordings are two views of the same room — `murmur` (the ambient bed under a
 * run) and `swell` (the interested crowd) — so a transition between them is a CROSS-FADE, not two
 * independent faders. The pair is therefore computed as a total amplitude and a cross-fade ANGLE
 * (murmur = A cos θ, swell = A sin θ, so murmur² + swell² = A² at every instant), and both are
 * smoothed with ONE time constant: moving θ travels a constant-power arc. The old shape smoothed
 * the two gains separately with 0.42 s and 0.30 s, which sums to a bump at every transition
 * instead of a cross-fade.
 *
 * The steady states are unchanged: at cruise the swing is 0, so θ = 0 and the murmur plays at the
 * same 0.120 * crowdTarget it always did; with the room up, the swell takes its share of the arc
 * (0.135 * swellTarget) exactly as before. The measured bed levels (crowd beds alone -27.06 dBFS,
 * 10.8 dB under the engine) and the tier table do not move.
 *
 * `bedRun` is the run gate: 0 in the menu, 1 while a run is live, ramped LINEARLY in the gain
 * (BED_IN_S up when the run goes green, BED_OUT_S down when it ends / the menu returns), so the
 * crowd arrives and leaves as a fade and never steps. A page resume re-arms it (restoreAfterShow),
 * so the crowd fades back in after a pause too, not just the master's 60 ms un-park.
 */
/** The gain param's own follower time constant — it tracks the shaped state, it is not the fade. */
const BED_GAIN_TC = 0.08;
/** The crowd arrives over this (s) when the run goes green. */
const BED_IN_S = 1.1;
/** ...and goes away over this (s) when the run ends or the menu returns. */
const BED_OUT_S = 1.8;
/** The bed state's own time constant: the murmur <-> swell cross-fade (settles in 3 x = 1.26 s). */
const BED_MOVE_TC = 0.42;
/** The two beds' gains at the engine bus (the levels the last pass measured). */
const BED_MURMUR_GAIN = 0.120;
const BED_SWELL_GAIN = 0.135;

// ------------------------------------------------------------------ camera mixes ---

/** Which physical mix a camera mode is heard through. `free` is a trackside camera. */
export type CameraMixKind = 'exterior' | 'interior';

/** Map a game camera mode ('chase' | 'onboard' | 'free' | anything) onto a mix. */
export function cameraMixOf(mode: string | null | undefined): CameraMixKind {
  return mode === 'onboard' || mode === 'driver' ? 'interior' : 'exterior';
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
  // the positional layer's panners (src/audioSpatial.ts) — counted like every other node, so
  // `debug().nodes` / `liveNodes` / `persistentNodes` include the whole spatial graph
  'createPanner',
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
/** Peer-voice feed limits (netplay only — the local truck's audio is untouched). See `peerRpmSm`. */
const PEER_RPM_MAX = 8500;        // the wire tops out at 8160 (32 rpm a step); the limiter is 7600
const PEER_RPM_SLEW = 18000;      // rpm per second the far truck's note may move (18000/s = 300/frame at 60 Hz)
const PEER_THR_SLEW = 15;         // throttle per second: 0 -> 1 in 66 ms, one packet interval
const PEER_SMOOTH_TAU = 0.03;     // AudioParam time constant inside the peer's worklet voice
/**
 * Second smoothing stage on the peer's FEED, in the page (two poles, critically damped).
 *
 * The 15 Hz pose stream is interpolated between packets by netplay's play-out buffer, so the
 * rpm/throttle the engine is handed is PIECEWISE LINEAR: continuous in value, but its slope has a
 * corner at every packet (15 per second) and every 32-rpm quantisation step. The worklet reads
 * its params once per 128-sample block and the crank phase advances at rpm/120, so those corners
 * come out as pitch (FM) and level modulation at 15 Hz. Measured on the shipped graph
 * (`prepareOffline`, one rev trace 1200 -> 5100 -> 1200, peer isolated, 6 s at 48 kHz, firing
 * line tracked by phase vocoder): the share of the envelope's 0.5-40 Hz modulation energy in
 * 13-17 Hz was `local 0.0207 / watch feed 0.0319 / peer voice 0.0417`, and the pitch-trajectory
 * residual was `local 18.8 Hz / watch 28.7 / peer 34.6` — while at a CONSTANT rpm the same
 * renders read 0.0239 / 0.0085 and 18.4 / 17.3 Hz, i.e. the defect only exists while the rpm is
 * moving and comes from the trajectory's shape, not from the value.
 *
 * One pole is not enough: the AudioParam's own `setTargetAtTime(PEER_SMOOTH_TAU)` is 6 dB/oct and
 * still passes a third of the 15 Hz corner energy (swept 30 -> 60 -> 90 -> 150 ms: the 15 Hz line
 * share went 0.0417 -> 0.0261 -> 0.0242 -> 0.0307, so past ~60 ms the lag only grows and the
 * 15 Hz share stops improving). Two cascaded poles at the same 30 ms give 12 dB/oct — 0.111 of
 * the 15 Hz corner energy against 0.333 for the single pole, for the same ~60 ms group delay as
 * one 60 ms pole. Measured with it: 15 Hz AM share 0.0143 against the local truck's 0.0207.
 *
 * Peer-only by construction: the local truck's feed (Jolt at the frame rate) never enters this
 * function, so single-player, career and the local half of a race are bit-identical.
 */
const PEER_FEED_TAU = 0.03;       // per-pole time constant of the peer feed smoother (2 poles)
/**
 * The local truck's own chain gain that the peer's route SKIPS: `engMix` (ENGINE_MIX_BASE) and
 * the exterior camera branch (`CAM_MIX.exterior.engine`), 1.16 x 0.94 = 1.0904 = +0.75 dB.
 * Folding it into the peer's position gain is what makes "the same voice at the same nominal
 * gain" mean the same level for both trucks — without it the peer sat 0.75 dB under the local one
 * for a reason that is topology, not distance. It is folded into the position gain rather than
 * given a node of its own, and `peerGainLevel` still reports the gain main.ts asked for.
 */
const PEER_CHAIN_TRIM = ENGINE_MIX_BASE * CAM_MIX.exterior.engine;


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
  // ---- page lifecycle (hidden tab / minimised iPhone app): see suspendForHide / resumeForShow ----
  /** We parked the context because the page went away (and therefore owe it a resume). */
  private pageHidden = false;
  /** The master gain is held at 0 by the lifecycle — NOT by the mute button. */
  private masterParked = false;
  private pageSuspends = 0;
  private pageResumes = 0;
  private pageLastEvent = 'none';
  /** A resume did not take: the next gesture is armed to retry it (iOS). */
  private awaitGesture = false;
  private gestureWired = false;
  private suspendTimer: any = null;

  private engineSpec: EngineSpec;
  private counter: Counter = { nodes: 0 };
  private master!: GainNode;

  // ---- positional layer (src/audioSpatial.ts) ------------------------------------------------
  // Built once in buildGraph() to the right of the existing buses: the engine's camera chains
  // land on its HRTF panner, the exhaust tap and the tyre scrub / crowd beds / crush voices go
  // through its outside stage. `spatial` is null when the layer is switched off (`spatial: false`
  // in the offline harness, or `__AUDIO__.spatial({ on: false })`) — in that case the graph is
  // exactly the flat graph the last pass measured.
  private spatial: SpatialMix | null = null;
  private panMode: SpatialModel = 'hrtf';
  private spatialReason = 'not attempted';
  private exhLp!: BiquadFilterNode;
  private exhGain!: GainNode;
  /** True while an XR session is presenting (read from renderer.xr.isPresenting, 4 Hz). */
  private vrPresenting = false;
  /** Probe override for the VR cabin mix (null = follow the renderer). */
  private vrForced: boolean | null = null;
  private vrPollAt = 0;
  private spatialOn = true;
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
  /** THE REPLAY SHOT the mix is wearing right now (null = the live mix). See setReplayShot. */
  private replayShot: ReplayCamMode | null = null;
  private replayShotChanges = 0;
  /** The shot's Doppler factor (c/(c+v) from the mic's radial speed) — 1 with no shot. */
  private shotDoppler = 1;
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

  // ---- peer engine voice: the OTHER device's truck in a net race (netplay PROTO_VER 3) -------
  /** Second engine voice, attenuated by the ghost's distance to the camera. Lazily built. */
  private peerVoice: EngineVoice | null = null;
  private peerGain: GainNode | null = null;
  /** The peer's own copy of the recording bank, and the exterior high shelf it shares with the
   *  local voice's camera branch (see buildPeerVoice / attachPeerBank). */
  private peerBank: SampleBank | null = null;
  private peerShelf: BiquadFilterNode | null = null;
  /** The peer's matching exhaust tap (a 420 Hz low-passed copy, positional layer only). */
  private peerTap: AudioNode[] = [];
  private peerTapN = 0;
  private peerKind: 'none' | 'worklet' | 'native' = 'none';
  /** Persistent nodes the peer is holding (voice + shelf + position gain + its bank), for the
   *  node budget. */
  private peerNodes = 0;
  private peerRpm = 0;
  private peerG = 0;
  /** The OTHER truck's world position, as main.ts's frame hook reports it (net race). */
  private peerPosX = 0;
  private peerPosY = 0;
  private peerPosZ = 0;
  /** True once a position has been handed in (so the panner is moved, not left at the origin). */
  private peerPoseOn = false;
  /** True once the peer voice has been re-routed through the pooled panner (one-way per graph). */
  private peerPanned = false;
  /** ctx.currentTime the peer voice first went silent (0 = it is audible / not built). */
  private peerSilentSince = 0;

  // ---- one-shot counters the net stream carries (main.ts reads them at 15 Hz) ----------------
  private landCount = 0;
  private bottomOutCount = 0;
  private lastImpactS = 0;
  /** Reused by eventCounts() so the 15 Hz pose hook allocates nothing. */
  private ecOut = { impact: 0, bottomOut: 0, crush: 0, backfire: 0, landS: 0, grind: 0, sputter: 0 };

  // ---- world layer: crowd, PA, tyre surface, suspension (buffers from src/audioWorld.ts) ----
  /** Baked AudioBuffers, keyed by recipe name. Baked lazily on FIRST USE, never at boot. */
  private worldBuf: { [k: string]: AudioBuffer } = {};
  /**
   * The REAL crowd recordings (public/audio/crowd/*.mp3), keyed by role, once they have decoded.
   * `worldBuffer()` hands these out in place of the synth bake; any role missing here is still
   * synthesised, so a dead link can never leave the crowd silent.
   */
  private crowdReal: { [k: string]: AudioBuffer } = {};
  /** Per-role level trim shipped with the recordings (only set for roles with a real buffer). */
  private crowdTrim: { [k: string]: number } = {};
  /** One-shot load of the crowd bank; kept so a second caller awaits the same fetch. */
  private crowdLoad: Promise<CrowdBankLoad> | null = null;
  private crowdSampleReason = 'not attempted';
  private crowdSampleRoles = 0;
  private crowdSampleBytes = 0;
  /** How many world voices / bed buffers were served by a real recording instead of a bake. */
  private crowdSampleHits = 0;
  /** Total ms spent baking world buffers so far (reported by debug()). */
  private worldBakeMs = 0;
  /** Transient world voices (crowd reactions, PA stingers, clunks, crunches) fired since boot. */
  private worldVoices = 0;
  /** Crowd bed: two looping buffers (murmur + voices) whose gains are the reaction envelope. */
  private bedBuilt = false;
  private murmurSrc!: AudioBufferSourceNode;
  private murmurGain!: GainNode;
  private swellSrc!: AudioBufferSourceNode;
  private swellGain!: GainNode;
  /**
   * The bed state, shaped as one fader pair (see BED_MOVE_TC): `bedAmp` is the total amplitude of
   * the two beds and `bedAngle` the equal-power cross-fade angle between them (0 = murmur alone,
   * pi/2 = swell alone), so murmur^2 + swell^2 = bedAmp^2 at every instant of a transition.
   */
  private bedAmp = 0;
  private bedAngle = 0;
  /** Run gate on the crowd beds: 0 in the menu, 1 while a run is live, ramped in the gain. */
  private bedRun = 0;
  /** Tyre surface layer: rolling/scrub hiss + the loose-dirt spray loop. */
  private tyreSrc!: AudioBufferSourceNode;
  private hissBp!: BiquadFilterNode;
  private hissGain!: GainNode;
  private spraySrc!: AudioBufferSourceNode;
  private sprayGain!: GainNode;
  /** Suspension memory: last travel per wheel (inches), and per-wheel event arming clocks. */
  private prevSusp: number[] = [-1, -1, -1, -1];
  private prevSuspT = 0;
  private bottomAt: number[] = [0, 0, 0, 0];
  private knockAt: number[] = [0, 0, 0, 0];
  private lastBottomIn = 0;
  private lastCompIn = 0;
  /** Global (not per-wheel) gates: one clunk per 0.11 s, one knock per 0.10 s. */
  private hitGateAt = 0;
  private knockGateAt = 0;
  /** Run gating: the crowd and the PA only ever sound while a run is live. */
  private runLive = false;
  private runPhase = 'menu';
  private runSeenMoves = 0;
  private runTimer = Number.POSITIVE_INFINITY;
  /** Seconds airborne (integrated from the wheel contact flags) and the smoothed crowd interest. */
  private airT = 0;
  private airPeak = 0;
  private groundedPrev = 1;
  private crowdInterest = 0;
  private crowdBoost = 0;
  private crowdTarget = 0;
  private swellTarget = 0;
  /**
   * Engine duck under a crowd reaction: a multiplier on `engMix` (1 = not ducked). A big move
   * sets it to the tier's `duck` (0.58 = 4.7 dB) and it eases back to 1 over CROWD_DUCK_TAU, so
   * the crowd sits over the engine for the length of the roar instead of under it.
   */
  private crowdDuck = 1;
  /** Per-surface wheel weights at the last update (dirt / hard / metal), for debug(). */
  private surfW: [number, number, number] = [1, 0, 0];
  /** PA / crowd accounting. */
  private paAt = 0;
  private paLastPriority = 0;
  private paLastAt = 0;
  private paCalls = 0;
  private crowdEvents = 0;
  private crushes = 0;
  private crushChain = 0;
  private crushChainAt = 0;
  private lastPa = '';
  /** Rate limiter for the world one-shots (separate from the engine crackle budget). */
  private worldStamps: number[] = [];
  private worldShots = 0;
  /** Frame clock for the audio-side dt (the update() signature carries no dt). */
  private lastUpdateT = 0;
  /** TIME'S UP is called once per run. */
  private timerCalled = false;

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
    // The wake-up fallback for a resume that a gesture has to authorise (iOS): installed once,
    // inert unless a resume is actually pending. The VISIBILITY/PAGEHIDE listeners are wired in
    // main.ts — one owner for the page-lifecycle events.
    this.installGestureResume();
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

  // -------------------------------------------------------------- page lifecycle ---

  /**
   * THE PAGE WENT AWAY — the desktop tab was closed or switched away, or the iPhone PWA was
   * minimised: park the audio.
   *
   * `ctx.suspend()` is the fix. rAF stopping is what pauses the SIM, but an AudioContext is not
   * part of the document's rendering: its thread keeps pulling the worklet, the recording bank,
   * the crowd beds and the PA out of a hidden tab / a backgrounded app. Suspending halts the
   * audio thread and every node at once, and it is exactly reversible — the graph, the worklet
   * module, the sample bank and the peer voice are all kept, so the way back is one resume().
   *
   * The cut is faded, not stepped: the master gain ramps to 0 over HIDE_FADE_S and the suspend
   * happens at the END of that ramp, so the thread stops on a silent sample. The fade is
   * AudioParam automation and therefore runs on the audio thread (it completes even in a tab the
   * browser is throttling); the suspend itself waits for a timer, which is why a hidden tab's
   * ~1 Hz timer clamp only delays the (already silent) audio thread.
   *
   * The mute flag is NOT touched: it is the user's, `masterTarget()` reads it back on resume, so
   * a muted page comes back muted and an unmuted one comes back at its old level.
   *
   * @param reason which signal parked it ('visibilitychange' | 'pagehide' | 'beforeunload' | ...)
   * @returns true when a running context was actually faded and suspended
   */
  suspendForHide(reason = 'hidden'): boolean {
    this.pageLastEvent = reason;
    if (this.pageHidden) return false;                  // already parked (pagehide right after beforeunload)
    const ctx = this.unlock.ctx;
    if (!ctx || ctx.state === 'closed') return false;   // never unlocked: nothing is playing
    this.pageHidden = true;
    if (ctx.state !== 'running') return false;          // the browser/iOS stopped it for us already
    // 1) Fade. This is AudioParam automation, so it runs on the AUDIO thread and completes even
    //    while JS is throttled or frozen in a hidden tab: the sound is gone within HIDE_FADE_S
    //    no matter what the page does.
    this.rampMaster(0, HIDE_FADE_S);
    this.masterParked = true;
    // 2) Then suspend, once the fade has finished — NOT before: a live `AudioContext.suspend()`
    //    takes no time argument (only `OfflineAudioContext.suspend(when)` does, and Chrome
    //    ignores the argument here), so it stops the thread on the spot. Measured: suspending
    //    synchronously froze the context at the pre-fade master gain, i.e. it cut a -18.8 dBFS
    //    engine dead mid-note — exactly the click the fade exists to avoid.
    //    A hidden tab throttles timers to ~1 Hz, which is harmless: the audio has been silent
    //    since the fade, and a late suspend only frees an idle audio thread.
    this.clearSuspendTimer();
    this.suspendTimer = setTimeout(() => {
      this.suspendTimer = null;
      if (!this.pageHidden) return;                     // the page came back before this fired
      try { if ((ctx.state as string) === 'running') void ctx.suspend(); } catch { /* ignore */ }
    }, Math.round(HIDE_FADE_S * 1000) + 15);
    this.pageSuspends++;
    return true;
  }

  /**
   * THE PAGE CAME BACK — undo suspendForHide.
   *
   * Nothing happens when no context exists yet (the player has never tapped: there is no sound
   * to restart, and creating a context outside a gesture is the original iOS bug).
   *
   * The resume is attempted without a gesture, which is all a desktop browser needs and all an
   * iOS browser tab needs. On iOS, a PWA that was backgrounded can refuse a resume until the
   * page is touched: that case is not an error — the context simply stays suspended, the armed
   * gesture fallback (see installGestureResume) is set, and the first touch fades the mix back
   * in. `restoreAfterShow` is driven by the CONTEXT going running rather than by this call, so
   * however the context comes back (this resume, AudioUnlock's own gesture handler, a browser
   * that re-ran it by itself) the master is un-parked and the mix returns at its old level.
   */
  resumeForShow(reason = 'visible'): void {
    this.pageLastEvent = reason;
    this.clearSuspendTimer();
    const ctx = this.unlock.ctx;
    if (!ctx || ctx.state === 'closed') { this.pageHidden = false; this.awaitGesture = false; return; }
    // AudioUnlock owns the iOS re-wake recipe (a silent buffer inside the handler + resume).
    // With a context already in hand it never creates one, so this is safe off a gesture.
    try { this.unlock.unlock('lifecycle:' + reason, false); } catch { /* ignore */ }
    const settled = (): void => {
      if (ctx.state === 'running') this.restoreAfterShow(reason);
      else this.armGestureResume('resume did not restart the context');
    };
    let p: any = null;
    try { p = (ctx as any).resume?.(); } catch { p = null; }
    if (p && typeof p.then === 'function') p.then(settled).catch(() => this.armGestureResume('resume rejected'));
    else settled();
  }

  /**
   * The level comes back. Called from every path that can restart the context — the resume
   * promise, the AudioUnlock `onRunning` hook, the armed gesture — so the master can never be
   * left parked at 0 while the graph is running. Idempotent.
   */
  private restoreAfterShow(reason: string): void {
    this.clearSuspendTimer();
    this.awaitGesture = false;
    if (!this.masterParked && !this.pageHidden) return;
    this.pageHidden = false;
    this.masterParked = false;
    this.pageResumes++;
    if (reason) this.pageLastEvent = reason;
    // The pill came up while the page was hidden: drop it now, without a fade (see setHintPill).
    this.setHintPill(false, true);
    // Fade back in over HIDE_FADE_S. Scheduled at ctx.currentTime, which was frozen while
    // suspended, so the ramp starts exactly where the audio clock restarts: no step, no click.
    this.rampMaster(this.masterTarget(), HIDE_FADE_S);
    // ...and the CROWD comes back with a fade of its own instead of just the master's 60 ms
    // un-park: the bed gate is re-armed from 0, so a run that was live when the page went away
    // swells back in over BED_IN_S (a stadium does not restart on a click). The gains are dropped
    // on the audio thread first, over 0.25 s, so the ramp down cannot step either — the next
    // update() frame then follows the bed gate up.
    this.bedRun = 0;
    if (this.bedBuilt && this.graphCtx) {
      const t = this.graphCtx.currentTime;
      try {
        this.murmurGain.gain.setTargetAtTime(0, t, 0.25);
        this.swellGain.gain.setTargetAtTime(0, t, 0.25);
      } catch { /* the beds may not be wired yet */ }
    }
  }

  /** The master gain the mix belongs at: 0 while muted, the folded MASTER_GAIN otherwise. */
  private masterTarget(): number {
    return this.muted ? 0 : MASTER_GAIN * SOFT_KNEE.prescale;
  }

  /**
   * Ramp the master gain to `to` over `sec` seconds from wherever it is now. Anchoring with
   * setValueAtTime(gain.value) first matters: without it a linear ramp starts from the last
   * SCHEDULED value, so a park/mute cut lands as a step — an audible click.
   */
  private rampMaster(to: number, sec: number): void {
    const ctx = this.graphCtx;
    if (!ctx || !this.master) return;
    const t = ctx.currentTime;
    const g = this.master.gain;
    try {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      if (sec > 0) g.linearRampToValueAtTime(to, t + sec);
      else g.setValueAtTime(to, t);
    } catch { try { g.value = to; } catch { /* ignore */ } }
  }

  /**
   * The "TAP TO ENABLE SOUND" pill (src/audioIOS.ts) follows ctx.state, so parking the context
   * brings it up — invisibly, because the page is hidden. Left alone it would then FADE OUT over
   * the first ~160 ms of the page being visible again, on every tab switch, advertising a
   * problem that is already being fixed. So it is cleared here the moment the context is running
   * again; `instant` drops the CSS transition (with a style flush between the two writes, or the
   * browser would batch them into one recalc and animate anyway) so the clear costs a frame
   * instead of a visible fade. A resume that genuinely FAILS never reaches this, and the pill
   * stays up on its own — that case really does want a tap (see armGestureResume).
   */
  private setHintPill(show: boolean, instant = false): void {
    if (typeof document === 'undefined') return;
    try {
      const el = document.getElementById('audioTapHint');
      if (!el) return;
      if (!instant) { el.style.opacity = show ? '1' : '0'; return; }
      el.style.transition = 'none';
      void (el as HTMLElement).offsetWidth;            // flush: opacity change must not animate
      el.style.opacity = show ? '1' : '0';
      void (el as HTMLElement).offsetWidth;
      el.style.transition = 'opacity 160ms linear';    // what audioIOS.ts set inline
    } catch { /* the pill is decorative — never let it break the audio path */ }
  }

  /** A resume did not take: hand the wake-up to the next gesture (iOS after backgrounding). */
  private armGestureResume(why: string): void {
    this.awaitGesture = true;
    this.pageLastEvent = 'await-gesture: ' + why;
    // Sound really is off and the player really does have to tap: show the pill (it was cleared
    // or never raised while parked).
    this.setHintPill(true, true);
  }

  /**
   * The last line of defence: while a resume is waiting on a gesture, the next gesture asks
   * again. Installed once on window in the capture phase (so it runs before any app handler for
   * the same event) and completely inert unless a resume is armed — the normal unlock path is
   * AudioUnlock's own, and this only covers the wake-up case: the context exists, the page was
   * backgrounded, and the browser wants a touch before it will restart it.
   */
  private installGestureResume(): void {
    if (this.gestureWired || typeof window === 'undefined') return;
    this.gestureWired = true;
    const onGesture = (ev: Event): void => {
      if (!this.awaitGesture) return;
      const ctx = this.unlock.ctx;
      if (!ctx) { this.awaitGesture = false; return; }
      if (ctx.state === 'running') { this.restoreAfterShow('gesture:' + ev.type); return; }
      this.pageLastEvent = 'gesture:' + ev.type;
      // Inside a real gesture, so the full iOS recipe is legal (silent buffer + resume).
      try { this.unlock.unlock('lifecycle-gesture', true); } catch { /* ignore */ }
      try {
        const p: any = (ctx as any).resume?.();
        if (p && typeof p.then === 'function') {
          p.then(() => { if (ctx.state === 'running') this.restoreAfterShow('gesture:' + ev.type); })
            .catch(() => { /* stays armed for the next touch */ });
        } else if ((ctx.state as string) === 'running') this.restoreAfterShow('gesture:' + ev.type);
      } catch { /* stays armed for the next touch */ }
    };
    for (const t of GESTURE_WAKE_EVENTS) {
      window.addEventListener(t, onGesture, { capture: true, passive: true } as AddEventListenerOptions);
    }
  }

  private clearSuspendTimer(): void {
    if (this.suspendTimer == null) return;
    try { clearTimeout(this.suspendTimer); } catch { /* ignore */ }
    this.suspendTimer = null;
  }

  private onRunning(): void {
    this.running = true;
    // The context came back — un-park the master before anything else, so a resume that did not
    // come through resumeForShow (AudioUnlock's own gesture handler, a browser that restarted
    // the context by itself, `__AUDIO__.resume()`) still brings the mix back to its old level.
    if (this.masterParked || this.pageHidden) this.restoreAfterShow('running');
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

    // ---- positional layer (src/audioSpatial.ts): the listener + the HRTF panner sources --------
    // Built HERE, once, inside the unlock gesture with the rest of the graph: 24 nodes and no
    // per-frame work beyond writing the listener's position/orientation. Everything it owns is
    // pre-allocated, so a source moving or a crush firing never creates a node mid-drive.
    // `spatialOn` is the switch the offline A/B and `__AUDIO__.spatial({on:false})` use: with it
    // off, the graph below is byte-for-byte the flat graph the last pass measured.
    if (this.spatialOn) {
      try {
        this.spatial = new SpatialMix(ctx, this.engBus, this.panMode, this.counter);
        this.spatialReason = 'ok:' + this.panMode;
      } catch (e) {
        this.spatial = null;
        this.spatialReason = 'failed: ' + (((e as any)?.message) || e);
      }
    } else {
      this.spatialReason = 'off';
    }
    // The engine's dry output node: the camera chains' three branches, the tyre scrub and the
    // crowd beds land here, and where it points IS the positional layer.
    const engOut: AudioNode = this.spatial ? this.spatial.engineIn : this.engBus;
    // The exhaust tap (built only with the positional layer): a low-passed copy of the engine mix
    // placed BEHIND THE CAB. It is the behind-the-head cue — HRTF reads a source at 180 deg 5.4 dB
    // down on one dead ahead, with the same level in both ears and a different spectrum, which is
    // the only way a synth engine can sound like it has a pipe behind you. 420 Hz is what an open
    // exhaust carries through the body; the level is calibrated in the offline A/B so the exhaust
    // adds a DIRECTION without moving the engine bus' measured level (SPATIAL_CAL.exhaustGain).
    if (this.spatial) {
      this.exhLp = ctx.createBiquadFilter();
      this.exhLp.type = 'lowpass';
      this.exhLp.frequency.value = EXHAUST_TAP_HZ;
      this.exhLp.Q.value = 0.7;
      this.exhGain = ctx.createGain();
      this.exhGain.gain.value = SPATIAL_CAL.exhaustGain;
    }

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
    this.camShelf.connect(engOut);
    this.camShelf.connect(this.camRefl);
    this.camRefl.connect(this.camReflGain);
    this.camReflGain.connect(engOut);
    this.camOnbIn.connect(this.camCabinLp);
    this.camCabinLp.connect(this.camCabinRes);
    this.camCabinRes.connect(engOut);
    this.camMech.connect(this.camOnbIn);

    // ---- engine mix (the load stage everything engine-side lands on) ----
    this.engMix = ctx.createGain();
    this.engMix.gain.value = ENGINE_MIX_BASE;
    this.engMix.connect(this.camExtIn);
    this.engMix.connect(this.camOnbIn);
    // ...and the exhaust tap behind the cab (positional layer only: see buildGraph above)
    if (this.spatial) {
      this.engMix.connect(this.exhLp);
      this.exhLp.connect(this.exhGain);
      this.exhGain.connect(this.spatial.exhaustIn);
    }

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
    // One noise source feeds three bands: the low rumble of a 66-inch tyre rolling on dirt, the
    // mid "hiss" of the tread scrubbing (whose centre and Q MORPH with the surface each wheel is
    // actually on — dirt, a hard prop, or a wreck's sheet metal), and the spray loop below.
    this.tyreSrc = noiseSrc(0.8, 1.1);
    this.rumbleLp = ctx.createBiquadFilter();
    this.rumbleLp.type = 'lowpass';
    this.rumbleLp.frequency.value = 190;
    this.rumbleLp.Q.value = 0.9;
    this.rumbleGain = ctx.createGain();
    this.rumbleGain.gain.value = 0;
    this.tyreSrc.connect(this.rumbleLp);
    this.rumbleLp.connect(this.rumbleGain);
    this.rumbleGain.connect(this.engBus);
    // tyres grinding at the dirt through the floor pan: cabin-only tap
    this.rumbleGain.connect(this.camMech);

    // ---- surface scrub hiss (rolling creep -> wheelspin roar, brighter on hard ground) ----
    this.hissBp = ctx.createBiquadFilter();
    this.hissBp.type = 'bandpass';
    this.hissBp.frequency.value = 1150;
    this.hissBp.Q.value = 0.9;
    this.hissGain = ctx.createGain();
    this.hissGain.gain.value = 0;
    this.tyreSrc.connect(this.hissBp);
    this.hissBp.connect(this.hissGain);
    // The scrub goes to the FOUR CONTACT PATCHES through the positional layer's wheel gains
    // (which normalise to 1 in total, so the layer carries what this one bus used to). Flat, or
    // with the layer off, it is the same single bus as before.
    this.hissGain.connect(this.spatial ? this.spatial.wheelsIn : this.engBus);
    this.hissGain.connect(this.camMech);          // tread song through the floor pan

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

    // ---- crowd: the two looping beds (murmur + swell) are built on the first run ----
    // (buildCrowdBed: two AudioBufferSourceNodes + two Gains, from the real crowd recordings in
    //  public/audio/crowd/ — see src/audioWorld.ts for why a reaction is a buffer and not a
    //  filter chain). The recordings start fetching HERE, inside the unlock gesture, so they are
    //  decoded long before the first countdown frame wires the beds; anything that has not landed
    //  by then (or ever) is the synth bake from audioWorld.ts.
    void this.ensureCrowdSamples(ctx);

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
    const kind = this.effectiveMix();
    if (kind === this.camKind && this.camApplied) return;
    this.camKind = kind;
    const ctx = this.graphCtx;
    if (!ctx || !this.built) return;
    this.applyCamera(kind, ctx.currentTime, Math.max(0, rampSec));
  }

  /**
   * The mix the player should be hearing right now. In VR the camera IS the driver's head, so the
   * interior mix is the honest one whatever the flat camera choice was — a headset session never
   * gets the trackside exterior chain. `__AUDIO__.camera()` reports this as `mix`.
   *
   * A REPLAY SHOT overrides the live camera choice: the shot profile says which insert chain it
   * hears (see REPLAY_SHOT_MIX.cabin), because during a replay the lens is not the player's
   * camera at all. VR still wins — in a headset the ear is the head.
   */
  private effectiveMix(): CameraMixKind {
    if (this.vrPresenting) return 'interior';
    const shot = this.replayShot ? replayShotMix(this.replayShot) : null;
    if (shot) return shot.cabin ? 'interior' : 'exterior';
    return cameraMixOf(this.camModeSeen);
  }

  /**
   * THE REPLAY SHOT'S SOUND — "each camera angle should have unique audio based on where they
   * are located". Call it ON A CUT (the DIRECTOR's cut or the CAMERA key), never per frame, and
   * call it with `null` when the replay ends.
   *
   * What it does, in one place:
   *   · LOCKS the listener to the replay camera (spatial.setListenerLock) so main.ts's per-frame
   *     `setReplayListener(...)` pose IS the ear — not the live game camera, which during a
   *     replay is sitting on the frozen chase rig 13 m behind a truck that is not moving;
   *   · switches the camera insert chain if the shot asks for the in-cab one;
   *   · applies the shot's level/tone/time deltas — the engine branch, the exhaust tap, the
   *     stadium send, the arrival slap, and (through SpatialMix.setReplayShot) the engine path's
   *     three biquads, the tyre trim + shelf, the crowd trim + the four crowd delays and the
   *     outside stage.
   *
   * `null` restores the live mix exactly (the caller is endReplay), so nothing is ever stuck:
   * every value is recomputed from CAM_MIX + SPATIAL_CAL by applyCamera.
   */
  setReplayShot(shot: ReplayCamMode | null, rampSec = 0.16): void {
    const next = shot || null;
    if (next === this.replayShot) return;
    this.replayShot = next;
    this.replayShotChanges++;
    this.shotDoppler = 1;          // a cut starts with no Doppler; the next physics tick sets it
    // the positional half of the profile FIRST (engine path biquads, tyre trim + shelf, crowd trim
    // + the four crowd delays, the outside stage) — applyCamera below then applies the rest, and
    // spatial.setEngineEq reads the shot this call just installed
    if (this.spatial) {
      this.spatial.setReplayShot(next, Math.max(0, rampSec));
      this.spatial.setListenerLock(next !== null);
    }
    // the insert chain may change with the shot (cabin), so re-derive it and apply unconditionally
    // — setCameraMode() filters no-ops and would skip the EQ/room half of the profile
    this.camKind = this.effectiveMix();
    const ctx = this.graphCtx;
    if (!ctx || !this.built) return;
    this.applyCamera(this.camKind, ctx.currentTime, Math.max(0, rampSec));
  }

  /**
   * THE REPLAY LISTENER POSE (world space) — written every replayed frame by main.ts from the
   * shot's own camera pose. 9 numbers, no allocation, no node work: `spatial.update()` pushes it
   * into the Web Audio listener on the same frame.
   */
  setReplayListener(
    px: number, py: number, pz: number,
    fx: number, fy: number, fz: number,
    ux: number, uy: number, uz: number,
  ): void {
    if (!this.spatial) return;
    this.spatial.setListenerPose(px, py, pz, fx, fy, fz, ux, uy, uz);
  }

  /** The replay shot + listener state, read back off the live graph (see __AUDIO__.mix()). */
  replayMix(): {
    shot: string;
    changes: number;
    listenerLocked: boolean;
    chain: CameraMixKind;
    engineBranch: number;
    engineTrim: number;
    exhaustTap: number;
    verbSend: number;
    reflMs: number;
    reflGain: number;
    camShelfDb: number;
    cabinLpHz: number;
    mech: number;
    spatial: SpatialDebug | null;
  } {
    return {
      shot: this.replayShot || '',
      changes: this.replayShotChanges,
      listenerLocked: !!(this.spatial && this.spatial.listenerLocked),
      chain: this.camKind,
      // the two engine branches are a crossfade: the live one is the non-zero one
      engineBranch: this.camKind === 'interior'
        ? (this.camOnbIn ? this.camOnbIn.gain.value : 0)
        : (this.camExtIn ? this.camExtIn.gain.value : 0),
      engineTrim: this.spatial ? this.spatial.engineTrimFor(this.camKind) : 1,
      exhaustTap: this.exhGain ? this.exhGain.gain.value : 0,
      verbSend: this.verbIn ? this.verbIn.gain.value : 0,
      reflMs: this.camRefl ? +(this.camRefl.delayTime.value * 1000).toFixed(1) : 0,
      reflGain: this.camReflGain ? +this.camReflGain.gain.value.toFixed(4) : 0,
      camShelfDb: this.camShelf ? +this.camShelf.gain.value.toFixed(2) : 0,
      cabinLpHz: this.camCabinLp ? Math.round(this.camCabinLp.frequency.value) : 0,
      mech: this.camMech ? +this.camMech.gain.value.toFixed(3) : 0,
      spatial: this.spatial ? this.spatial.debug() : null,
    };
  }

  /**
   * Master mute: ramps the master gain to 0 (or back) over ~60 ms so the cut never clicks.
   * Safe to call before the graph exists — the flag is applied in buildGraph().
   */
  setMuted(on: boolean, rampSec = 0.06): void {
    this.muted = !!on;
    const ctx = this.graphCtx;
    if (!ctx || !this.built || !this.master) return;
    // While the page is parked the lifecycle is holding the master at 0: record the flag only —
    // it is what resumeForShow restores to — and leave the gain alone so an un-mute can never
    // make a hidden page audible.
    if (this.masterParked) return;
    const t = ctx.currentTime;
    const target = this.masterTarget();
    const g = this.master.gain;
    try {
      g.cancelScheduledValues(t);
      g.setTargetAtTime(target, t, Math.max(0.005, rampSec / 3));
    } catch { g.value = target; }
  }

  isMuted(): boolean { return this.muted; }

  toggleMute(): boolean { this.setMuted(!this.muted); return this.muted; }

  // ------------------------------------------------------------------ peer engine voice ---

  /**
   * Peer-feed conditioning (netplay). The peer's rpm / throttle arrive as a 15 Hz stream that
   * the receiver interpolates on a de-jittered play-out clock and then HOLDS across a late
   * packet; the catch-up step is what reaches the synth. Measured on a synthetic stream shaped
   * like the wire (32 rpm quantisation, 90-120 ms jittered arrivals, every 7th packet 160 ms
   * late): the value handed to the peer voice stepped **2336 rpm in a single frame**, against
   * **227 rpm** for a local truck driven from Jolt at the same frame rate. The worklet reads its
   * params per 128-sample block, so a step that size jumps every filter corner and the exhaust
   * comb delay lengths, and its pop scheduler reads `dThr > 0.25` as a throttle STAB and fires a
   * cluster of broadband pops — that is the crackle the other player hears.
   *
   * The fix is a slew limiter on the peer's side only (the local truck is not touched: its
   * physics feed is already at the rate the synth was tuned for). 18 000 rpm/s and 15 throttle
   * per second are above anything the interpolated stream can do in a genuine rev, so the far
   * truck is followed exactly; only a network jump is spread into a ramp.
   */
  private peerRpmSm = 0;
  private peerThrSm = 0;
  private peerFeedT = 0;
  private peerRpmTarget = 0;
  /** The two poles of the peer feed smoother (see PEER_FEED_TAU). */
  private peerRpmF1 = 0;
  private peerRpmF2 = 0;
  private peerThrF1 = 0;
  private peerThrF2 = 0;
  /** True while `update()` is being handed the PEER's streamed rpm/throttle (freestyle WATCH). */
  private peerFeed = false;

  /**
   * Tell the engine that `update()` is now being fed the PEER's streamed state rather than the
   * local truck's physics (freestyle WATCH — main.ts calls `audio.update(pa.rpm, pa.throttle,
   * pa.speedMps, true, pa.extra)` because our own truck is parked out of the world). While this
   * is on, the incoming rpm/throttle go through the same slew limiter `setPeer()` uses; the local
   * truck's feed is NOT touched, so single-player and the local half of a race behave exactly as
   * before. Off by default: nothing changes until it is switched on.
   */
  /**
   * One frame of the peer feed smoother: two cascaded one-poles on the slew-limited rpm /
   * throttle, so the trajectory handed to the synth (and to the peer's recording bank) is C1
   * continuous instead of having a slope corner at every 15 Hz packet. See PEER_FEED_TAU.
   */
  private peerFeedSmooth(dt: number): void {
    const a = 1 - Math.exp(-dt / PEER_FEED_TAU);
    let s1 = this.peerRpmF1 + (this.peerRpmSm - this.peerRpmF1) * a;
    let s2 = this.peerRpmF2 + (s1 - this.peerRpmF2) * a;
    this.peerRpmF1 = s1; this.peerRpmF2 = s2;
    let t1 = this.peerThrF1 + (this.peerThrSm - this.peerThrF1) * a;
    let t2 = this.peerThrF2 + (t1 - this.peerThrF2) * a;
    this.peerThrF1 = t1; this.peerThrF2 = t2;
  }

  setPeerFeed(on: boolean): void {
    this.peerFeed = !!on;
    if (!on) { this.peerFeedT = 0; }
  }

  /**
   * WHERE THE OTHER TRUCK IS (net race). main.ts calls this from the same frame hook that feeds
   * `setPeer` (the ghost root's world position — the truck you can SEE), so the peer's engine is
   * spatialised where the other truck actually is instead of arriving dead centre.
   *
   * With the positional layer live the peer's voice is routed through ONE POOLED HRTF panner
   * (`spatial.ensurePeerPanner`: built on the first call, 4 nodes, reused for every net round
   * after it and deliberately NOT freed by `clearPeer`, so a rematch adds nothing), and its gain
   * carries the live camera mix's kernel trim exactly like your own engine's branch does
   * (`peerChainTrim`). Without the positional layer this is a store and nothing else: a flat mix
   * has no direction to give. `spatial.setPeerPose` is written on the 15 Hz source tick with the
   * rest of the positional graph — no per-frame AudioParam writes.
   */
  setPeerPose(x: number, y: number, z: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.peerPosX = x; this.peerPosY = y; this.peerPosZ = z;
    this.peerPoseOn = true;
    const sp = this.spatial;
    if (!sp) return;
    if (!this.peerPanned) {
      if (!sp.ensurePeerPanner()) return;
      this.peerPanned = true;
      // the voice may already exist (the ghost became visible a frame after it went audible):
      // move it onto the panner. One disconnect, once per graph — never in the frame path.
      if (this.peerGain) {
        try { this.peerGain.disconnect(); } catch { /* ignore */ }
        try { this.peerGain.connect(sp.peerIn ?? sp.outsideIn); } catch { /* ignore */ }
      }
    }
    sp.setPeerPose(x, y, z);
  }

  /**
   * The chain gain the peer's route skips, for whichever camera mix is live: `engMix`
   * (ENGINE_MIX_BASE) x the exterior camera branch (CAM_MIX.exterior.engine) x — with the
   * positional layer live — that mix's HRTF kernel trim (SPATIAL_CAL.eq[kind].trim), which your
   * own engine's branch carries too (`applyCamera`). Without the trim the peer would sit 1.8 dB
   * (exterior) under your own truck for a reason that is topology, not distance.
   */
  private peerChainTrim(): number {
    const sp = this.spatial;
    return PEER_CHAIN_TRIM * (sp ? sp.engineTrimFor(this.camKind) : 1);
  }

  /**
   * The PEER's truck as a second engine voice (netplay, PROTO_VER 3).
   *
   * How a multiplayer watcher hears the other device, in two pieces:
   *
   *   - Freestyle WATCH: our own truck is parked out of the world, so `update()` is simply called
   *     with the PEER's streamed rpm/throttle/speed (main.ts) — the peer's engine IS the engine,
   *     through the same voice, the same sample bank, the same rev limiter, the same camera mix.
   *     Nothing is built here and nothing is double-voiced.
   *   - Net RACE: both trucks are running, so the local truck keeps the main engine and the peer
   *     gets THIS voice, sitting beside it at a level set by how close its truck is to the camera.
   *
   * `gain` is that position attenuation (0..1). 0 fades the voice out and, once it has been silent
   * for two seconds, frees it again (a disconnected AudioWorkletNode is not pulled by the audio
   * thread, so a peer that leaves costs nothing). Cost while it IS live: the worklet path is a
   * second `mjm-engine` node + its out gain + the exterior shelf + the position gain = 4, plus 10
   * for the peer's own copy of the recording bank (`attachPeerBank`) = 14; the native path (iOS
   * over plain http) is a second NativeEngine = 11 + shelf + position gain + the same 10 = 23. All
   * of it is counted in `peerNodes` / `persistentNodes` and given back in `clearPeer()`.
   * Routing is peer -> peerShelf -> peerGain -> outsideIn/engBus directly,
   * deliberately NOT through engMix/camExtIn: the local engine's camera mix, rev-limiter bounce
   * and damage levers belong to the local truck alone, while the peer still shares the stadium
   * reverb send, the master mute and the soft-knee ceiling.
   */
  setPeer(rpm: number, throttle: number, gain: number): void {
    const ctx = this.graphCtx ?? this.unlock.ctx;
    if (!this.built || !ctx || !this.engBus) return;
    const t = ctx.currentTime;
    const g = clamp01(gain || 0);
    if (!(g > 0.0005)) {
      if (this.peerGain) {
        try { this.peerGain.gain.setTargetAtTime(0, t, 0.12); } catch { this.peerGain.gain.value = 0; }
      }
      this.peerG = 0;
      this.peerFeedT = 0;                      // the next live frame re-primes
      if (this.peerVoice) {
        if (!this.peerSilentSince) this.peerSilentSince = t;
        else if (t - this.peerSilentSince > 2) this.clearPeer();
      }
      return;
    }
    this.peerSilentSince = 0;
    // Clamp what the wire handed us: a corrupt or out-of-range pose must never reach the synth
    // (32 rpm a step over 0..8160 is the format's own ceiling; the limiter is 7600).
    const rT = clamp(rpm > 1 ? rpm : 1, 1, PEER_RPM_MAX);
    const thrT = clamp01(throttle || 0);
    const fresh = !this.peerVoice || this.peerFeedT <= 0;
    if (!this.peerVoice) this.buildPeerVoice(ctx);
    if (!this.peerVoice || !this.peerGain) return;
    if (fresh) {
      // A voice built mid-session sits on the node's default rpm (1200): start ON the value
      // instead of gliding the note up from idle and stepping every filter on the way.
      this.peerRpmSm = rT;
      this.peerThrSm = thrT;
      this.peerRpmF1 = this.peerRpmF2 = rT;      // no glide from a stale smoother state
      this.peerThrF1 = this.peerThrF2 = thrT;
      this.peerFeedT = t;
      if (this.peerVoice.kind === 'worklet') {
        (this.peerVoice as WorkletEngine).prime(rT, thrT, 0.34 + 0.66 * thrT);
      }
    } else {
      // Frame delta off the audio clock (the same rule update() uses, clamped the same way).
      let dt = t - this.peerFeedT;
      if (!(dt > 0) || dt > 0.1) dt = 1 / 60;
      this.peerFeedT = t;
      const dMax = PEER_RPM_SLEW * dt;
      const thMax = PEER_THR_SLEW * dt;
      let dr = rT - this.peerRpmSm;
      if (dr > dMax) dr = dMax; else if (dr < -dMax) dr = -dMax;
      let dth = thrT - this.peerThrSm;
      if (dth > thMax) dth = thMax; else if (dth < -thMax) dth = -thMax;
      this.peerRpmSm += dr;
      this.peerThrSm += dth;
      // ...then smooth the trajectory itself: the wire is piecewise linear at 15 Hz, so the
      // slew-limited value still has a corner at every packet (see PEER_FEED_TAU)
      this.peerFeedSmooth(dt);
    }
    this.peerVoice.update(this.peerRpmF2, this.peerThrF2, 0.34 + 0.66 * this.peerThrF2);
    // the peer's own copy of the recordings (lazy: the local bank may decode after the peer
    // voice is built) and its per-frame drive — same rpm / throttle / load the synth gets, so the
    // two layers move together exactly as they do on your own truck
    if (!this.peerBank) this.attachPeerBank();
    if (this.peerBank) this.peerBank.update(this.peerRpmF2, this.peerThrF2, 0.34 + 0.66 * this.peerThrF2);
    this.peerRpm = this.peerRpmF2;             // what the voice is actually driven by
    this.peerRpmTarget = rT;                   // what the stream asked for
    this.peerG = g;
    // x the chain gain this route skips, and x the live mix's HRTF kernel trim (see peerChainTrim)
    const cg = g * this.peerChainTrim();
    try { this.peerGain.gain.setTargetAtTime(cg, t, 0.08); } catch { this.peerGain.gain.value = cg; }
  }

  /** Free the peer voice (the match ended, or the peer has been silent for two seconds). */
  clearPeer(): void {
    for (const n of this.peerTap) { try { n.disconnect(); } catch { /* ignore */ } }
    this.peerTap = [];
    this.peerTapN = 0;
    if (this.peerBank) { try { this.peerBank.dispose(); } catch { /* ignore */ } }
    if (this.peerVoice) { try { this.peerVoice.dispose(); } catch { /* ignore */ } }
    if (this.peerShelf) { try { this.peerShelf.disconnect(); } catch { /* ignore */ } }
    if (this.peerGain) { try { this.peerGain.disconnect(); } catch { /* ignore */ } }
    this.peerBank = null;
    this.peerShelf = null;
    this.peerVoice = null;
    this.peerGain = null;
    this.peerKind = 'none';
    this.retiredNodes += this.peerNodes;      // so liveNodes stays honest about what is running
    this.peerNodes = 0;
    this.peerRpm = 0;
    this.peerG = 0;
    this.peerSilentSince = 0;
  }

  /**
   * Build the peer voice on the SAME backend the local engine is using, so the two trucks sound
   * like two of the same thing: a second `mjm-engine` worklet node when the worklet is live (the
   * module is already loaded — no re-fetch), otherwise a second NativeEngine.
   *
   * The chain is the local voice's, node for node, minus the parts that belong to YOUR camera:
   *   peer voice + peer bank -> peerShelf (the exterior branch's own +3.6 dB @2.4 kHz)
   *                          -> peerGain (position attenuation x PEER_CHAIN_TRIM) -> outsideIn/engBus
   * The shelf is what the peer's route was missing on the way out: the local voice and the local
   * bank both pass through `camShelf`, so without a matching one the peer measured 0.83 dB/oct
   * darker than your own truck and put 2.6 % of its energy in 2-8 kHz against your 6.5 %. The
   * peer is an OUTSIDE source, so the exterior balance is the honest one; the VR cabin stage
   * (spatial.outsideIn) still attenuates it separately.
   */
  private buildPeerVoice(ctx: BaseAudioContext): void {
    try {
      const g = ctx.createGain();
      g.gain.value = 0;
      // The OTHER truck is outside your body: with the positional layer live it goes through the
      // outside stage, so the VR cabin mix attenuates it along with the crowd and the PA. Flat
      // that stage is unity and a 0 dB shelf, which is bit-exact transparent (measured: max
      // sample difference 0 against a direct connection).
      // ...and, once main.ts has given us a position, through the POOLED peer panner instead
      // (setPeerPose): the same outside stage, plus the direction the flat mix cannot carry.
      g.connect(this.peerPanned && this.spatial && this.spatial.peerIn
        ? this.spatial.peerIn
        : (this.spatial ? this.spatial.outsideIn : this.engBus));
      this.peerGain = g;
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'highshelf';
      shelf.frequency.value = CAM_MIX.exterior.shelfHz;
      shelf.gain.value = CAM_MIX.exterior.shelfDb;
      shelf.connect(g);
      this.peerShelf = shelf;
      // THE EXHAUST TAP, MATCHED. With the positional layer live your own engine path also carries
      // the behind-the-cab tap (engMix -> 420 Hz low-pass -> 0.14 -> its own HRTF panner, see
      // buildGraph / SPATIAL_CAL.exhaustGain), and that tap measures **+0.44 dB** on the 6 s rev
      // trace (`prepareOffline`, spatial on, `exhGain = 0` against not) — a term the peer's route
      // does not have, so without it the other truck sat 0.44 dB under your own in the spatial
      // graph and level with it flat. The peer has no cab to put a pipe behind and its own
      // orientation never crosses the wire, so its tap is the same filtered copy into the same
      // position gain (0.14 / (exterior branch x trim) = the local tap/main ratio, 0.183): the two
      // trucks keep the same recipe with the positional layer ON as they have flat. 2 nodes, and
      // nothing at all when the layer is off (there is no local tap to match).
      if (this.spatial) {
        try {
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = EXHAUST_TAP_HZ;
          lp.Q.value = 0.7;
          const tg = ctx.createGain();
          tg.gain.value = SPATIAL_CAL.exhaustGain / (CAM_MIX.exterior.engine * SPATIAL_CAL.eq.exterior.trim);
          shelf.connect(lp);
          lp.connect(tg);
          tg.connect(g);
          this.peerTap = [lp, tg];
          this.peerTapN = 2;
        } catch { this.peerTap = []; this.peerTapN = 0; }
      }
      if (this.workletActive) {
        const node = makeEngineWorkletNode(ctx);
        if (node) {
          this.counter.nodes++;               // built by hand: count it like takeOverWithWorklet does
          const wl = new WorkletEngine(ctx, shelf, node, { smoothTau: PEER_SMOOTH_TAU });
          // the same synth-body trim the local voice carries: the recordings carry the body on
          // BOTH trucks now (attachPeerBank), so the synth stays the pitch reference for both
          wl.setBodyGain(this.bodyTrim);
          this.peerVoice = wl;
          this.peerKind = 'worklet';
          this.peerNodes = 4 + this.peerTapN; // the worklet node, its out gain, the shelf, the position gain (+ the tap)
          this.attachPeerBank();
          return;
        }
      }
      const nv = new NativeEngine(ctx, shelf, this.engineSpec);
      this.peerVoice = nv;
      this.peerKind = 'native';
      this.peerNodes = nv.nodes.length + 2 + this.peerTapN;   // + the shelf + the position gain
      this.attachPeerBank();
    } catch (e) {
      console.warn('[audio] could not build the peer engine voice', e);
      this.clearPeer();
    }
  }

  /**
   * Give the peer its own copy of the recording bank, once the local bank has decoded.
   *
   * This is the whole of the "the other player's engine sounds wrong" tone gap: the bank is the
   * engine's recorded body (45-58 % of the mix RMS), and a peer voice with the synth body trim but
   * no bank is a thin ghost of your own truck. The copy is 10 nodes over buffers that are already
   * in memory (`SampleBank.cloneInto`), built lazily here so it costs nothing while the peer is
   * silent, and freed in clearPeer().
   */
  private attachPeerBank(): void {
    if (this.peerBank || !this.sampleBank || !this.peerShelf || !this.peerVoice) return;
    try {
      const b = this.sampleBank.cloneInto(this.peerShelf);
      this.peerBank = b;
      this.peerNodes += b.nodes.length;       // five looping sources + their five gains
      // both voices are the same recipe now: recordings for the body, synth trimmed under them
      if (this.peerVoice.kind === 'worklet') (this.peerVoice as WorkletEngine).setBodyGain(SAMPLE_BODY_TRIM);
    } catch (e) {
      this.peerBank = null;
      console.warn('[audio] could not build the peer recording bank', e);
    }
  }

  /**
   * The one-shot counters + damage levers the net stream carries (netplay PROTO_VER 3).
   *
   * main.ts reads this at 15 Hz inside its pose hook and puts the numbers on the wire; the other
   * device turns the counter DELTAS into its own `impact` / `bottomOut` / `crush` / `backfire`
   * calls. Counted here so there is one place that knows what actually sounded: `impact` is the
   * landing thump, `bottomOut` the chassis stop, `crush` the sheet metal, `backfire` the damage
   * model's bangs. Fills one reused object — nothing is allocated.
   */
  eventCounts(): { impact: number; bottomOut: number; crush: number; backfire: number; landS: number; grind: number; sputter: number } {
    const o = this.ecOut;
    o.impact = this.landCount;
    o.bottomOut = this.bottomOutCount;
    o.crush = this.crushes;
    o.backfire = this.backfireCount;
    o.landS = this.lastImpactS;
    o.grind = this.dmgGrind;
    o.sputter = this.dmgSputter;
    return o;
  }

  /** The peer voice as it stands (diagnostics / `__AUDIO__.debug()`). */
  peer(): { kind: string; gain: number; rpm: number; rpmTarget: number; nodes: number } {
    return {
      kind: this.peerKind, gain: this.peerG,
      rpm: this.peerRpm,              // what the voice is driven by (after the slew limiter)
      rpmTarget: this.peerRpmTarget,  // what the stream asked for — the two differ only on a jump
      nodes: this.peerVoice ? this.peerNodes : 0,
    };
  }

  /** Which mix is live ('exterior' | 'interior'), and the camera mode it came from. */
  camera(): { mix: CameraMixKind; mode: string } {
    return { mix: this.camKind, mode: this.camModeSeen };
  }

  /**
   * The positional layer's switches and read-out (dev console / checks).
   *   { vr: true|false|null }  override the XR detection for the cabin mix (null = follow the
   *                            renderer's `isPresenting`)
   *   { on: false }            switch the layer off for the next graph build (it is built inside
   *                            the unlock gesture, so this only bites on a fresh context)
   *   { model }                'hrtf' | 'cab' | 'off' — which panners get the HRTF kernel
   *   { pose: [x,y,z,fx,fy,fz,ux,uy,uz] }  an explicit listener pose (harness with no camera)
   */
  spatialApi(o?: { vr?: boolean | null; on?: boolean; model?: SpatialModel; pose?: number[] }):
  { on: boolean; model: string; reason: string; vr: boolean; nodes: number; built: boolean; debug: SpatialDebug | null } {
    if (o) {
      if (o.on === true || o.on === false) this.spatialOn = !!o.on;
      if (o.model) this.panMode = o.model;
      if (o.vr === null) { this.vrForced = null; if (this.vrPresenting) { this.vrPresenting = false; if (this.spatial) this.spatial.setVr(false, CAM_XFADE); this.setCameraMode(this.camModeSeen); } }
      else if (o.vr === true || o.vr === false) {
        this.vrForced = o.vr;
        this.vrPresenting = o.vr;
        if (this.spatial) this.spatial.setVr(o.vr, CAM_XFADE);
        this.setCameraMode(this.camModeSeen);
      }
      const p = o.pose;
      if (p && p.length >= 9 && this.spatial) {
        this.spatial.setListenerPose(p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8]);
        // push it straight into the listener + the source geometry so a non-rendering harness
        // can read the numbers without waiting for a frame
        this.spatial.update(this.graphCtx ? this.graphCtx.currentTime : 0, 1 / 60);
      }
    }
    return {
      on: this.spatialOn,
      model: this.panMode,
      reason: this.spatialReason,
      vr: this.vrPresenting,
      nodes: this.spatial ? this.spatial.nodes : 0,
      built: !!this.spatial,
      debug: this.spatial ? this.spatial.debug() : null,
    };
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
    // THE REPLAY SHOT's own deltas on top of the measured camera mix (see REPLAY_SHOT_MIX). With
    // no shot on, every multiplier is 1 and every number here is the live value bit-for-bit.
    const shot = this.replayShot ? replayShotMix(this.replayShot) : null;
    // The engine's branches now end on an HRTF panner, which is not neutral: the kernel's own
    // response depends on where the engine sits relative to the head, so each mix carries the trim
    // and the EQ that put its engine back on the level and the octave-band balance its flat A/B
    // measured (SPATIAL_CAL.eq). With the positional layer off the trim is 1 and this is the old
    // mix exactly.
    const trim = this.spatial ? this.spatial.engineTrimFor(kind) : 1;
    if (this.spatial) this.spatial.setEngineEq(kind, dur);
    this.camApplied = true;
    const engMul = shot ? shot.engineGain : 1;
    // the crossfade itself (linear: the two branches carry the same source, so an equal-power
    // fade would bump +3 dB through the middle)
    this.rampTo(this.camExtIn.gain, ext ? p.engine * trim * engMul : 0, t, dur);
    this.rampTo(this.camOnbIn.gain, ext ? 0 : p.engine * trim * engMul, t, dur);
    this.rampTo(this.camMech.gain, ext ? 0 : p.mech, t, dur);
    this.rampTo(this.camReflGain.gain, ext ? p.reflGain * (shot ? shot.reflMul : 1) : 0, t, dur);
    this.rampTo(this.verbIn.gain, p.verbSend * (shot ? shot.verb : 1), t, dur);
    // the behind-the-cab exhaust tap: the in-truck shots want the pipes, the far ones do not
    if (this.exhGain) this.rampTo(this.exhGain.gain, SPATIAL_CAL.exhaustGain * (shot ? shot.exhaust : 1), t, dur);
    // the per-mode EQ shapes
    const tc = dur > 0 ? Math.max(0.02, dur / 3) : 0;
    const shape = (param: AudioParam, v: number): void => {
      if (!Number.isFinite(v)) return;
      if (tc > 0) param.setTargetAtTime(v, t, tc);
      else param.setValueAtTime(v, t);
    };
    shape(this.camShelf.frequency, p.shelfHz);
    // the shot's air absorption lives on the mix's own high shelf: a far lens hears the truck
    // duller, which is the one thing distance does that a gain change cannot say
    shape(this.camShelf.gain, p.shelfDb + (shot && ext ? shot.outsideDb * 0.5 : 0));
    shape(this.camRefl.delayTime, Math.max(0.001, (shot && shot.reflMs > 0 ? shot.reflMs : p.reflMs) / 1000));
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
    // Frame delta off the audio clock (no dt argument in this API, and the audio clock is the one
    // everything else here is scheduled on). Clamped: a tab that was parked for a second must not
    // read as one enormous suspension velocity.
    let dt = t - this.lastUpdateT;
    if (!(dt > 0) || dt > 0.2) dt = 1 / 60;
    this.lastUpdateT = t;
    let r = rpm > 1 ? rpm : 1;
    let thr = clamp01(throttle || 0);
    if (this.peerFeed) {
      // WATCHING THE PEER (freestyle): main.ts feeds THEIR streamed rpm/throttle into the local
      // voice, so it needs the same slew limiter the separate peer voice gets in setPeer() — the
      // watched truck's numbers come off the same 15 Hz stream, and a late packet's catch-up
      // step reached 2336 rpm in one frame (measured), which the worklet reads per block as a
      // throttle stab plus a jump in every filter corner and comb delay.
      const rT = clamp(r, 1, PEER_RPM_MAX);
      if (this.peerFeedT <= 0) {
        // the watch feed just took over: start ON the value, no glide from whatever the last
        // race frame left in the limiter / smoother
        this.peerRpmSm = rT; this.peerThrSm = thr;
        this.peerRpmF1 = this.peerRpmF2 = rT;
        this.peerThrF1 = this.peerThrF2 = thr;
        this.peerFeedT = t;
      }
      const dMaxR = PEER_RPM_SLEW * dt;
      const dMaxT = PEER_THR_SLEW * dt;
      let dr = rT - this.peerRpmSm;
      if (dr > dMaxR) dr = dMaxR; else if (dr < -dMaxR) dr = -dMaxR;
      let dth = thr - this.peerThrSm;
      if (dth > dMaxT) dth = dMaxT; else if (dth < -dMaxT) dth = -dMaxT;
      this.peerRpmSm += dr;
      this.peerThrSm += dth;
      // the same second smoothing stage the separate peer voice gets in setPeer(): this voice
      // writes its params with `.value` (no AudioParam glide — that is the local truck's tone),
      // so without it the 15 Hz piecewise-linear stream reached the worklet as a 60 Hz staircase
      this.peerFeedSmooth(dt);
      r = this.peerRpmF2;
      thr = this.peerThrF2;
      this.peerRpmTarget = rT;
    }
    const sp = speedMps > 0 ? speedMps : 0;
    const rn = clamp01(r / REDLINE_RPM);
    // THE POWER-BRAKE (docs/CONVERTER-PRELOAD.md §5.5): holding brake + throttle pins the crank on
    // the converter's 3400 rpm stall with the pump taking the engine's whole 1600 N·m, so the fluid
    // is churning. With the pedal at 1 the engine ALREADY reads fully loaded here (load = 0.34 +
    // 0.66 x 1), so no new asset or voice is needed — the churn is carried on the existing rasp
    // layer, which is the one the conversion noise lives on.
    const preload = running ? clamp01(extra?.preload ?? 0) : 0;
    const load = running ? 0.34 + 0.66 * thr : 0.25;
    this.lastRpm = r;

    // ---- camera mode + VR: polled, not pushed ------------------------------------------
    // main.ts already calls update() every frame and already publishes `camMode` on
    // `__MJ.state()`, so the audio needs no render-loop hook: read it four times a second
    // (`state()` allocates, so not every frame) and crossfade the mix if it moved.
    if (t >= this.camPollAt) {
      this.camPollAt = t + CAM_POLL_S;
      try {
        const w = typeof window === 'undefined' ? null : (window as any);
        const mj = w ? w.__MJ : null;
        // VR: while an XR session is presenting the camera IS the player's head inside the cab,
        // so the interior mix is the honest one whatever the flat choice was, and everything
        // outside the fibreglass body goes through the cabin stage (-4.1 dB, -6 dB shelf).
        // `renderer.xr.isPresenting` is a single boolean read — no allocation, no xr.ts hook.
        const presenting = this.vrForced !== null
          ? this.vrForced
          : !!(mj && mj.renderer && mj.renderer.xr && mj.renderer.xr.isPresenting === true);
        if (presenting !== this.vrPresenting) {
          this.vrPresenting = presenting;
          if (this.spatial) this.spatial.setVr(presenting, CAM_XFADE);
          this.setCameraMode(this.camModeSeen);       // re-evaluate the mix (VR forces interior)
        }
        if (mj && typeof mj.state === 'function') {
          const m = mj.state()?.camMode;
          if (typeof m === 'string' && m !== this.camModeSeen) this.setCameraMode(m);
        }
      } catch { /* not booted yet, or a probe is mid-teardown */ }
    }

    // ---- engine ----
    // THE REPLAY SHOT'S DOPPLER. A lens that moves relative to the truck (or, far more often, a
    // lens standing still while the truck drives past it — trackside, low, wide) hears the note
    // shifted by c/(c+v) where v is the radial speed, which the spatial layer measures from the
    // distance's own rate of change. It is folded in HERE, on the two things that set PITCH and
    // nothing else: the synth voice (its firing frequency IS the note) and the recording bank
    // (band choice + playbackRate), so the two layers stay in tune with each other. The load, the
    // limiter, the blower and the pop scheduler still read the true rpm. Held off inside the
    // rev-limiter band: there the recorded engine is bouncing off the fuel cut and a 3 % shift
    // would move it off the cut and kill the bounce that makes it sound like a monster truck.
    let rd = r;
    if (this.shotDoppler !== 1 && r < REDLINE_RPM * 0.96) {
      const rdopp = r * this.shotDoppler;
      if (rdopp > 1) rd = rdopp;
    }
    if (this.voice) this.voice.update(rd, thr, load);

    // ---- real-recording texture bank (rpm-mapped, crossfaded, throttle/load driven) ----
    // It is a LAYER: the synth above is still the pitch reference, this is the body.
    if (this.sampleBank) this.sampleBank.update(rd, thr, load);

    // ---- rev limiter (native path only; the worklet bounces on its own audio clock) ----
    // The crowd duck rides the same gain: a big move pulls the engine under the roar for ~1 s,
    // so the reaction is heard OVER the truck instead of under it (the crowd voices go to
    // engBus, which is downstream of this node, so they are never ducked themselves).
    this.crowdDuck += (1 - this.crowdDuck) * (1 - Math.exp(-dt / CROWD_DUCK_TAU));
    if (this.crowdDuck > 0.999) this.crowdDuck = 1;
    const engDuck = this.crowdDuck;
    if (!this.workletActive) {
      const limiting = r > REDLINE_RPM * 0.965;
      const base = ENGINE_MIX_BASE * engDuck;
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
      this.raspGain.gain.setTargetAtTime(stem * (0.02 + 0.11 * load * rn) * (1 + 0.5 * preload * (1 - 0.35 * rn)), t, 0.07);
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
    // The ratio comes from the truck's own gearbox (a 2-speed Powerglide now), not from a
    // gear-index table in here: the old `gear === 2 ? 1.46 : gear === 3 ? 1.0 : 2.46` was a third
    // gear that no longer exists, and gear 2 would have read 1.46 instead of 1.00.
    const gear = extra?.gear ?? 1;
    const ratio = gear > 0
      ? TRUCK.gearRatios[Math.min(gear, TRUCK.gearRatios.length) - 1] ?? 1.0
      : gear < 0 ? TRUCK.reverseRatio : 1.0;
    // mechanical damage (src/damage.ts): a worn ring & pinion or a slipping transmission is a
    // loud mesh whine with a growl under it — raise the mesh tone and drop its pitch. Both
    // audio backends run this node, so the grind is audible with or without the worklet.
    const grind = clamp01(this.dmgGrind);
    const meshHz = clamp(((r / ratio) / 60 * 34) * (1 - 0.32 * grind), 90, 3200);
    this.transOsc.frequency.setTargetAtTime(meshHz, t, 0.05);
    this.transGain.gain.setTargetAtTime(clamp01(0.004 + 0.022 * rn + sp * 0.0006 + 0.075 * grind), t, 0.1);

    // ---- misfire: a damaged engine's note lurches (the physics already sputters the rpm; this
    // is the level dip that goes with it). On the native path it rides the same engine-mix gain
    // the limiter bounce uses; with the worklet live, this and the crowd duck are the only
    // things that write engMix.gain. ----
    const sputter = clamp01(this.dmgSputter);
    if (sputter > 0.02) {
      const base = ENGINE_MIX_BASE * engDuck;
      const limiting = r > REDLINE_RPM * 0.965;
      this.engMix.gain.setTargetAtTime((limiting ? base * 0.82 : base) * (1 - 0.22 * sputter), t, 0.02);
    } else if (this.workletActive && engDuck < 1) {
      // worklet: the fuel-cut bounce is inside the worklet's own audio clock, so the only thing
      // this node does is the crowd duck
      this.engMix.gain.setTargetAtTime(ENGINE_MIX_BASE * engDuck, t, 0.05);
    }

    // ---- tyres on dirt: contact + speed, grittier with slip ----
    const contact = extra?.contact;
    let grounded = 1;
    if (contact && contact.length) {
      let c = 0;
      for (let i = 0; i < contact.length; i++) if (contact[i]) c++;
      grounded = c / contact.length;
    }
    // slip: the truck's own slip ratio first (TruckTelemetry.slipMax — Jolt's slip getters are
    // dead in this binding), the legacy per-wheel array only as a fallback
    let slip = clamp01(extra?.slipMax || 0);
    if (!(slip > 0)) {
      const slips = extra?.wheelSlip;
      if (slips && slips.length) {
        for (let i = 0; i < slips.length; i++) { const v = slips[i] || 0; if (v > slip) slip = v; }
        slip = clamp01(slip);
      }
    }
    const roll = clamp01(sp / 16);
    this.rumbleGain.gain.setTargetAtTime(grounded * (0.02 + 0.09 * roll + 0.05 * slip * roll), t, 0.1);
    this.rumbleLp.frequency.setTargetAtTime(120 + 150 * roll + 220 * slip, t, 0.1);

    // ---- the world layer: surface scrub, suspension, crowd (see updateWorld) ----
    this.updateWorld(t, dt, sp, grounded, contact, slip, extra);

    // ---- wind: speed plus air time ----
    const air = contact && contact.length ? grounded < 0.25 : false;
    this.windGain.gain.setTargetAtTime(0.004 + 0.05 * clamp01(sp / 30) + (air ? 0.035 : 0), t, 0.25);
    this.windBp.frequency.setTargetAtTime(420 + 320 * clamp01(sp / 30) + (air ? 260 : 0), t, 0.3);

    // ---- crowd: the bed gains are driven inside updateWorld above (the two looping beds) ----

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

    // ---- positional layer: the listener EVERY frame, the sources at 15 Hz --------------------
    // (src/audioSpatial.ts). The camera is the listener (in VR the camera is the head), so this
    // single call per frame is what makes the whole mix head-tracked — main.ts needs no hook and
    // xr.ts is untouched. The per-wheel weights are the only numbers this file feeds it:
    //   · a wheel in contact churns, a wheel in the air barely does (0.12);
    //   · a wreck's sheet metal churns harder than the dirt, a hard prop in between;
    //   · a burnout from a standstill lights the REARS up (the truck is 4WD but the weight
    //     transfers back), a slide at speed scrubs all four.
    if (this.spatial) {
      let w0 = 0.12, w1 = 0.12, w2 = 0.12, w3 = 0.12;
      const mask = ((extra?.surfaceMask ?? 0) | 0);
      const on = contact && contact.length === 4 ? contact : null;
      const spin = slip * (1 - clamp01(sp / 14));
      const s0 = WHEEL_SURFACE_TONE[(mask) & 3], s1 = WHEEL_SURFACE_TONE[(mask >> 2) & 3];
      const s2 = WHEEL_SURFACE_TONE[(mask >> 4) & 3], s3 = WHEEL_SURFACE_TONE[(mask >> 6) & 3];
      if (on) {
        w0 = on[0] ? s0 : 0.12;
        w1 = on[1] ? s1 : 0.12;
        w2 = (on[2] ? s2 : 0.12) * (1 + 0.9 * spin);
        w3 = (on[3] ? s3 : 0.12) * (1 + 0.9 * spin);
      } else {
        w0 = s0; w1 = s1; w2 = s2 * (1 + 0.9 * spin); w3 = s3 * (1 + 0.9 * spin);
      }
      this.spatial.setWheelWeights(w0, w1, w2, w3);
      this.spatial.update(t, dt);
    }
    // ---- the REPLAY shot's distance, written onto the graph (see applyReplayPhysics) ----
    if (this.replayShot) this.applyReplayPhysics(t);
  }

  /**
   * THE REPLAY SHOT'S DISTANCE, ON THE GRAPH — the half of the shot that cannot be decided at the
   * cut because the lens MOVES inside the shot (src/audioSpatial.ts `updateShotPhysics` measures
   * the distances at 15 Hz and holds the four results in `spatial.phys`).
   *
   * What it writes, and why each one is a distance:
   *   · the engine branch gain = the camera mix's own branch x the HRTF trim x `phys.engine`,
   *     where phys.engine is the REST of 1/r (the panner applies P(d) itself) x the stack
   *     directivity — so the engine's level follows 14/d from the lens;
   *   · the exhaust tap the same, at the stacks' own position;
   *   · the arrival slap's delay = d/343 m/s: the sound from 24 m away is 72 ms late;
   *   · `shotDoppler`, which update() folds into the pitch feed (see the engine block).
   * Every value is a setTargetAtTime ramp on a node that already exists: no allocation, no node,
   * nothing created per frame. With no shot on this is not called at all, so the live mix is
   * bit-for-bit what it was.
   */
  private applyReplayPhysics(t: number): void {
    const s = this.replayShot ? replayShotMix(this.replayShot) : null;
    const sp = this.spatial;
    if (!s || !sp) { this.shotDoppler = 1; return; }
    const ph = sp.phys;
    const p = CAM_MIX[this.camKind];
    const trim = sp.engineTrimFor(this.camKind);
    const eng = p.engine * trim * ph.engine;
    const tc = 0.05;
    const onb = this.camKind !== 'exterior';
    try {
      this.camExtIn.gain.setTargetAtTime(onb ? 0 : eng, t, tc);
      this.camOnbIn.gain.setTargetAtTime(onb ? eng : 0, t, tc);
      if (this.exhGain) this.exhGain.gain.setTargetAtTime(SPATIAL_CAL.exhaustGain * ph.exhaust, t, tc);
      this.camRefl.delayTime.setTargetAtTime(Math.max(0.001, ph.delayMs / 1000), t, tc);
    } catch { /* a context that refuses the write keeps the cut's own values */ }
    this.shotDoppler = ph.doppler;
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

  // ------------------------------------------------------------------ world layer ---

  /**
   * The AudioBuffer for a world sound: the REAL recording when one has been loaded for this role,
   * otherwise the synth bake, cached. Lazily, on FIRST USE: the crowd beds are resolved when a run
   * starts, a PA stinger the first time that call fires, so nothing is baked inside the unlock
   * gesture and no single frame pays more than one buffer (measured per-buffer bake times are in
   * `public/audio/NOTES.md`; the whole synth bank is ~120 ms, the worst single sound 31 ms — and a
   * role served by a recording costs 0 ms, the decode already happened).
   *
   * A real buffer is used as-is, no copy, and is cached in the same map so `debug().worldBuffers`
   * still lists what is live.
   */
  private worldBuffer(kind: keyof WorldBank): AudioBuffer | null {
    const ctx = this.graphCtx;
    if (!ctx) return null;
    const cached = this.worldBuf[kind];
    if (cached) return cached;
    const real = this.crowdReal[kind as string];
    if (real) {
      // a real crowd recording: nothing to bake, and the trim was measured at bake time
      this.worldBuf[kind] = real;
      this.crowdSampleHits++;
      return real;
    }
    const rate = crowdRate(ctx.sampleRate);
    const t0 = typeof performance === 'undefined' ? 0 : performance.now();
    const data = WORLD_RECIPES[kind](rate);
    const buf = ctx.createBuffer(1, data.length, rate);
    buf.getChannelData(0).set(data);
    this.worldBuf[kind] = buf;
    if (t0) this.worldBakeMs += performance.now() - t0;
    return buf;
  }

  /**
   * A role's level trim: 1 for a synthesised buffer (baked and peak-normalised here, so the gains
   * in CROWD_TIERS are already in its units), or the trim the crowd bake measured for a real
   * recording so it is as loud in the mix as the synth buffer it replaces.
   */
  private crowdGain(kind: string, gain: number): number {
    const t = this.crowdTrim[kind];
    return t === undefined ? gain : gain * t;
  }

  /**
   * Fetch + decode the real crowd recordings and swap them in (once; safe to call repeatedly).
   *
   * NEVER rejects: `loadCrowdBank` resolves with whatever it could decode, so on a dead link this
   * resolves with nothing and every crowd role keeps playing the synth bake from audioWorld.ts.
   * A role that arrives late replaces a buffer that was already baked for it (the cache entry is
   * dropped), and the two looping beds are rebuilt on the recordings if they were already wired.
   */
  private ensureCrowdSamples(ctx: BaseAudioContext, baseUrl?: string): Promise<CrowdBankLoad> {
    if (this.crowdLoad) return this.crowdLoad;
    this.crowdSampleReason = 'loading';
    this.crowdLoad = loadCrowdBank(ctx, baseUrl).then((res) => {
      this.crowdSampleReason = res.reason;
      this.crowdSampleRoles = res.decoded;
      this.crowdSampleBytes = res.bytes;
      const roles = Object.keys(res.buffers);
      for (const r of roles) {
        this.crowdReal[r] = res.buffers[r];
        this.crowdTrim[r] = res.trim[r] === undefined ? 1 : res.trim[r];
        delete this.worldBuf[r];              // the synth bake for this role is now stale
      }
      if (roles.length && this.bedBuilt) this.rebuildCrowdBed();
      this.publishDebug();
      return res;
    });
    return this.crowdLoad;
  }

  /**
   * Swap the two looping beds onto the real recordings once they land.
   *
   * An AudioBufferSourceNode's buffer cannot be reassigned after `start()`, so the bed is rewired:
   * 4 nodes created, 4 retired — the persistent count does not move, and it happens once, before
   * the first run is live (the beds are wired on the first countdown frame and the fetch starts
   * when the graph is built).
   */
  private rebuildCrowdBed(): void {
    const ctx = this.graphCtx;
    if (!ctx || !this.bedBuilt || !this.engBus) return;
    const murmur = this.worldBuffer('murmur');
    const swell = this.worldBuffer('swell');
    if (!murmur || !swell) return;
    const t = ctx.currentTime;
    try { this.murmurSrc.stop(); } catch { /* already stopped */ }
    try { this.swellSrc.stop(); } catch { /* already stopped */ }
    try { this.murmurGain.disconnect(); } catch { /* ignore */ }
    try { this.swellGain.disconnect(); } catch { /* ignore */ }
    this.retiredNodes += 4;
    this.murmurSrc = ctx.createBufferSource();
    this.murmurSrc.buffer = murmur;
    this.murmurSrc.loop = true;
    this.murmurGain = ctx.createGain();
    this.murmurGain.gain.value = 0;
    this.murmurSrc.connect(this.murmurGain);
    this.murmurGain.connect(this.spatial ? this.spatial.crowdIn : this.engBus);
    this.murmurSrc.start(t, 0);
    this.swellSrc = ctx.createBufferSource();
    this.swellSrc.buffer = swell;
    this.swellSrc.loop = true;
    this.swellGain = ctx.createGain();
    this.swellGain.gain.value = 0;
    this.swellSrc.connect(this.swellGain);
    this.swellGain.connect(this.spatial ? this.spatial.crowdIn : this.engBus);
    this.swellSrc.start(t, murmur.duration % swell.duration);
  }

  /** Build the two looping crowd beds (built once, on the first run, never at boot). */
  private buildCrowdBed(ctx: BaseAudioContext): void {
    if (this.bedBuilt || !this.engBus) return;
    const murmur = this.worldBuffer('murmur');
    const swell = this.worldBuffer('swell');
    if (!murmur || !swell) return;
    this.bedBuilt = true;
    const t = ctx.currentTime;
    this.murmurSrc = ctx.createBufferSource();
    this.murmurSrc.buffer = murmur;
    this.murmurSrc.loop = true;
    this.murmurGain = ctx.createGain();
    this.murmurGain.gain.value = 0;
    this.murmurSrc.connect(this.murmurGain);
    this.murmurGain.connect(this.spatial ? this.spatial.crowdIn : this.engBus);
    this.murmurSrc.start(t, 0);
    this.swellSrc = ctx.createBufferSource();
    this.swellSrc.buffer = swell;
    this.swellSrc.loop = true;
    this.swellGain = ctx.createGain();
    this.swellGain.gain.value = 0;
    this.swellSrc.connect(this.swellGain);
    this.swellGain.connect(this.spatial ? this.spatial.crowdIn : this.engBus);
    this.swellSrc.start(t, murmur.duration % swell.duration);
  }

  /**
   * The loose-dirt spray loop (the rooster tails), built on the first slip — 2 nodes, and only
   * when a tyre actually breaks traction, so a truck that never spins pays nothing for it.
   */
  private ensureSpray(ctx: BaseAudioContext): void {
    if (this.spraySrc || !this.engBus) return;
    const spray = this.worldBuffer('spray');
    if (!spray) return;
    this.spraySrc = ctx.createBufferSource();
    this.spraySrc.buffer = spray;
    this.spraySrc.loop = true;
    this.sprayGain = ctx.createGain();
    this.sprayGain.gain.value = 0;
    this.spraySrc.connect(this.sprayGain);
    this.sprayGain.connect(this.engBus);
    this.spraySrc.start(ctx.currentTime, 0);
  }

  /**
   * Fire one baked world sound: ONE AudioBufferSourceNode + ONE GainNode, disposed when it ends.
   * The envelope, the formant glide and the internal chorus are all inside the buffer, so a
   * reaction costs two transient nodes and zero AudioParam automation — which is also why two
   * overlapping reactions can never fight over a parameter (no pumping).
   *
   * EXCEPT the REAL crowd recordings, which have no shape of their own: `CROWD_VOICE_ENV` puts
   * the rise and the fall-away on the voice's OWN gain node (the same 2 nodes — the envelope is
   * three AudioParam events scheduled once at voice start, so there is still no per-frame work and
   * two overlapping reactions still never touch each other's parameter). The synth buffers keep
   * their baked envelope untouched.
   */
  private worldVoice(kind: keyof WorldBank, gain: number, when = 0, rate = 1, at?: PannerNode | null): boolean {
    const ctx = this.graphCtx;
    if (!ctx || !this.built || !this.engBus) return false;
    if (!(gain > 0.0005)) return false;
    const buf = this.worldBuffer(kind);
    if (!buf) return false;
    const t = ctx.currentTime + when;
    // A positional voice (the crush pool) is 5 dB down on a direct connection like every other
    // HRTF panner, so it gets the make-up back and lands at the level the flat voice had.
    const peak = this.crowdGain(kind as string, gain) * (at ? (this.spatial ? this.spatial.poolTrim : 1) : 1);
    const dur = buf.duration / Math.max(0.25, rate);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    const env = this.crowdReal[kind as string] ? CROWD_VOICE_ENV[kind as string] : undefined;
    if (env && dur > env.atk + 0.12) {
      const gn = g.gain;
      const knee = ENV_ATK_KNEE * env.atk;
      const relFrom = Math.max(env.atk + 0.02, dur - env.rel);
      gn.setValueAtTime(0, t);                                        // from digital silence
      gn.linearRampToValueAtTime(peak * ENV_ATK_FRAC, t + knee);       // the surge
      gn.linearRampToValueAtTime(peak, t + env.atk);                   // eases into the top
      gn.setValueAtTime(peak, t + relFrom);                            // anchored: hold, then fall
      gn.exponentialRampToValueAtTime(peak * ENV_REL_FLOOR, t + dur);  // the release, -48 dB
      gn.linearRampToValueAtTime(0, t + dur + 0.02);                   // ...and an exact zero
    } else {
      g.gain.value = peak;
    }
    src.connect(g);
    g.connect(at || this.voiceBus(kind as string));
    src.start(t);
    src.stop(t + dur + 0.04);
    this.dispose(src, g);
    this.worldVoices++;
    return true;
  }

  /**
   * Where a world one-shot lands in the POSITIONAL graph (src/audioSpatial.ts):
   *   · the crowd roles (gasp / ohhh / roar / roarBig) go to the WIDE CROWD SPREAD — four far
   *     panners around the bowl, which sit behind the VR cabin stage too, so a roar is ducked
   *     outside the cab for free;
   *   · the stadium PA (airhorn / horn / chime / bell / squelch) goes to the OUTSIDE bus: the PA
   *     is in the stands, not in your lap;
   *   · everything else (clunks, rattles, knocks, creaks, the crunch, the dirt spray) is the
   *     truck's own chassis — it stays on the engine bus, exactly as before.
   * With the layer off every voice lands on the engine bus, which is the old graph.
   */
  private voiceBus(kind: string): AudioNode {
    const sp = this.spatial;
    if (!sp) return this.engBus;
    if (CROWD_VOICE_KINDS.indexOf(kind) >= 0) return sp.crowdIn;
    if (PA_VOICE_KINDS.indexOf(kind) >= 0) return sp.outsideIn;
    return this.engBus;
  }

  /**
   * The positional slot for a crush: the wreck the tyres are actually flattening.
   *
   * `crush(count)` arrives with a count and no position (main.ts: `arena.cars.update()` returns
   * the number of wrecks flattened this step), so the position is read from the crush system
   * itself — `__MJ.arena.cars.list`, picking the wreck the truck is currently penetrating
   * (`depth > 0`, the deepest, then the most crushed) and falling back to the nearest wreck inside
   * 6 m. No allocation, and it only runs on a crush event (rate-limited to 6 per 400 ms).
   */
  private crushSlot(seconds: number): PannerNode | null {
    const sp = this.spatial;
    const ctx = this.graphCtx;
    if (!sp || !ctx) return null;
    const w = typeof window === 'undefined' ? null : (window as any);
    const mj = w ? w.__MJ : null;
    const root = mj && mj.truck && mj.truck.root ? mj.truck.root : null;
    if (!root || !root.position) return null;             // no truck: keep the flat voice
    const tp = root.position;
    let px = tp.x, py = tp.y, pz = tp.z;
    const aren = mj && mj.arena ? mj.arena : null;
    const cars = aren && aren.cars && aren.cars.list ? aren.cars.list : null;
    if (cars) {
      let best = -1;
      let bestScore = 0;
      let nearI = -1;
      let nearD = 36;                    // 6 m squared
      for (let i = 0; i < cars.length; i++) {
        const c = cars[i];
        const g = c && c.group ? c.group : null;
        if (!g || !g.position) continue;
        const gp = g.position;
        const dx = gp.x - tp.x, dy = gp.y - tp.y, dz = gp.z - tp.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const depth = c.depth > 0 ? c.depth : 0;
        if (depth > 0) {
          // the wreck the truck is actually penetrating, deepest first, then the most crushed
          const score = depth * 10 + (c.crush || 0) * 0.1;
          if (score > bestScore) { bestScore = score; best = i; }
        }
        if (d2 < nearD) { nearD = d2; nearI = i; }
      }
      const pick = best >= 0 ? best : nearI;
      if (pick >= 0) {
        const gp = cars[pick].group.position;
        px = gp.x; py = gp.y + 0.5; pz = gp.z;      // a wreck's box centre sits a little above its origin
      }
    }
    return sp.at(px, py, pz, seconds);
  }

  /** World one-shot budget: 6 voices per 400 ms, separate from the engine crackle budget. */
  private allowWorldShot(): boolean {
    const now = typeof performance === 'undefined' ? Date.now() : performance.now();
    const stamps = this.worldStamps;
    while (stamps.length && now - stamps[0] > 400) stamps.shift();
    if (stamps.length >= 6) return false;
    stamps.push(now);
    this.worldShots++;
    return true;
  }

  /**
   * Per-frame world layer, fed from the same telemetry as the engine.
   * @param t audio clock, @param dt frame delta, @param sp speed m/s, @param grounded 0..1 contact
   * @param contact per-wheel contact, @param slip 0..1 max slip, @param extra full telemetry
   */
  private updateWorld(
    t: number, dt: number, sp: number, grounded: number,
    contact: boolean[] | undefined, slip: number, extra: EngineExtra | undefined,
  ): void {
    // ---- 1. surface: what each wheel is on, as a weight per material -----------------------
    let wDirt = 0, wHard = 0, wMetal = 0;
    const mask = (extra?.surfaceMask ?? 0) | 0;
    if (contact && contact.length) {
      for (let i = 0; i < contact.length; i++) {
        if (!contact[i]) continue;
        const s = (mask >> (i * 2)) & 3;
        if (s === 2) wMetal++; else if (s === 1) wHard++; else wDirt++;
      }
    } else {
      wDirt = 1;
    }
    const wSum = wDirt + wHard + wMetal;
    if (wSum > 0) {
      this.surfW[0] = wDirt / wSum;
      this.surfW[1] = wHard / wSum;
      this.surfW[2] = wMetal / wSum;
    }

    // ---- 2. tyre scrub hiss + loose-dirt spray -------------------------------------------
    // The hiss is the tread scrubbing the SURFACE, so the surface moves its centre and Q:
    //   dirt   ~1.15 kHz, wide, soft   — a dull scrub
    //   hard   ~2.70 kHz, Q 2.4        — a tighter, drier scrape (concrete / a prop's deck)
    //   metal  ~1.85 kHz, Q 1.7        — a rougher edge (a wreck's sheet metal)
    // The spray loop exists only on loose dirt, and only when the tyre is slipping: it is the
    // rooster tail. Its playbackRate follows the wheels so the grain rate follows the tyre.
    const hissFreq = 1150 * this.surfW[0] + 2700 * this.surfW[1] + 1850 * this.surfW[2];
    const hissQ = 0.9 * this.surfW[0] + 2.4 * this.surfW[1] + 1.7 * this.surfW[2];
    const surfTone = 0.62 * this.surfW[1] + 1.15 * this.surfW[2];      // hard/metal are louder per unit
    const creep = clamp01(sp / 3.5);                                  // low-speed creep is audible
    const rollHiss = clamp01(sp / 18);
    // Levels measured with the engine muted (harness scenarios w_creep / w_roll /
    // w_wheelspin_*): 0.008/0.020/0.115 put the whole layer 18-21 dB under the engine, i.e.
    // inaudible. Scaled x3.2 / x2.2 / x2.8: creep -48.7 -> -38.5 dBFS, rolling -37.2 -> -30.9,
    // wheelspin -33.9 -> -26.6 against an engine that sits at -19.5 (rolling) and -14.0 (spin).
    const hissLevel = grounded * (
      0.090 * creep                                          // creep
      + 0.080 * rollHiss                                     // rolling hiss
      + 0.420 * slip * (0.45 + 0.55 * rollHiss)              // scrub / wheelspin roar
    ) * (1 + surfTone * 0.5);
    if (this.hissGain) {
      this.hissGain.gain.setTargetAtTime(hissLevel, t, 0.06);
      this.hissBp.frequency.setTargetAtTime(clamp(hissFreq + 700 * slip, 300, 6500), t, 0.09);
      this.hissBp.Q.setTargetAtTime(clamp(hissQ + 0.9 * slip, 0.5, 4.5), t, 0.12);
    }
    if (this.sprayGain) {
      const spray = grounded * this.surfW[0] * clamp01(slip * 1.6) * (0.35 + 0.65 * rollHiss);
      this.sprayGain.gain.setTargetAtTime(0.55 * spray, t, 0.07);
      this.spraySrc.playbackRate.setTargetAtTime(clamp(0.55 + sp * 0.06 + slip * 0.9, 0.4, 2.6), t, 0.12);
    } else if (slip > 0.25 && this.graphCtx) {
      this.ensureSpray(this.graphCtx);              // first slip bakes + wires the spray loop
    }

    // ---- 3. suspension: bottom-out clunks, compression knocks -------------------------------
    const susp = extra?.suspIn;
    let compMax = 0;
    let nearStop = 0;
    if (susp && susp.length === 4 && this.prevSuspT > 0) {
      for (let i = 0; i < 4; i++) {
        const len = susp[i];
        const prev = this.prevSusp[i];
        this.prevSusp[i] = len;
        if (!(prev > 0)) continue;
        const vel = (len - prev) / dt;                 // inches per second
        const comp = -vel;                             // + = compressing
        if (comp > compMax) compMax = comp;
        const over = len - SUSP_STOP_IN;               // inches above the bump stop
        if (over < 1.8 && (nearStop === 0 || over < nearStop)) nearStop = over;
        if (comp > 12 && t >= this.bottomAt[i]) {
          if (over < 1.8 && comp > BOTTOM_IN_S) {
            // bottomed out: the axle has reached the stop. A truck landing flat on all four
            // stops fires ONE clunk: the gates below space the rest out by 0.11 s, which reads
            // as a staggered double hit instead of one four-times-louder bang.
            this.bottomAt[i] = t + 0.30;
            if (t >= this.hitGateAt) {
              this.hitGateAt = t + 0.11;
              this.bottomOut(clamp(comp / 260, 0.35, 1));
            }
          } else if (over >= 1.8 && comp > KNOCK_IN_S) {
            // harsh compression that stops short of the stop: a duller knock. Never on top of a
            // bottom-out — that is the same hit, and the clunk already owns it.
            this.knockAt[i] = t + 0.16;
            if (t >= this.knockGateAt && t >= this.hitGateAt + 0.25) {
              this.knockGateAt = t + 0.18;
              this.knock(clamp(comp / 520, 0.25, 0.8));
            }
          }
        }
      }
    } else if (susp && susp.length === 4) {
      for (let i = 0; i < 4; i++) this.prevSusp[i] = susp[i];
    }
    this.prevSuspT = t;
    this.lastCompIn = compMax;
    this.lastBottomIn = nearStop;

    // ---- 4. crowd interest: air time, speed, and recent big moments ------------------------
    // Tracked here (from the wheel contacts) so the swell follows the truck frame by frame, then
    // handed to the bed as a slow target — nothing is stepped at frame rate, so nothing pumps.
    const airborne = contact && contact.length ? grounded < 0.25 : false;
    if (airborne) {
      this.airT += dt;
      if (this.airT > this.airPeak) this.airPeak = this.airT;
      this.crowdBumpNow(dt, 0.35);                    // the crowd starts to rise in the air
    } else if (this.groundedPrev < 0.5 && airborne === false) {
      // landing: the longer they were up, the bigger the reaction
      if (this.airT >= 0.55 && this.runLive) {
        const big = clamp01(this.airT / 1.8);
        this.crowdBump(0.30 + 0.45 * big);
        if (this.airT >= 1.15) this.crowdSay('roar', 0.16 + 0.20 * big);
      }
      this.airT = 0;
      this.airPeak = 0;
    }
    this.groundedPrev = grounded;

    // decay the boost from big moments (about 3 s), then one smoothed interest value
    this.crowdBoost = Math.max(0, this.crowdBoost - dt * 0.32);
    const airNorm = clamp01(this.airT / 1.5);
    const runOn = this.runLive ? 1 : 0;
    this.crowdTarget = runOn * clamp01(
      0.26 + 0.30 * clamp01(sp / 22) + 0.40 * airNorm + 0.75 * this.crowdBoost,
    );
    this.swellTarget = runOn * clamp01(0.55 * airNorm + 0.75 * this.crowdBoost);
    if (this.bedBuilt) {
      // ---- the two beds are ONE fader pair: an equal-power cross-fade under ONE run gate ----
      // The LEVELS are the room's own interest — NOT gated by the run: the run gate (`bedRun`,
      // below) is what takes the crowd away, so the fade keeps its shape instead of inheriting
      // whatever the interest happens to be doing when the clock runs out (the end-of-run bump
      // must not raise the beds while they leave, hence the gated boost). While the run is live
      // these are exactly the two amplitudes the last pass measured — 0.120 * crowdTarget and
      // 0.135 * swellTarget — decomposed into a total amplitude A and a cross-fade ANGLE, so
      // murmur^2 + swell^2 = A^2 at every instant. One time constant moves both.
      const boost = this.runLive ? this.crowdBoost : 0;
      const mA = BED_MURMUR_GAIN * clamp01(
        0.26 + 0.30 * clamp01(sp / 22) + 0.40 * airNorm + 0.75 * boost);
      const sA = BED_SWELL_GAIN * clamp01(0.55 * airNorm + 0.75 * boost);
      const ampT = Math.sqrt(mA * mA + sA * sA);
      const angT = ampT > 1e-6 ? Math.atan2(sA, mA) : 0;
      const k = dt > 0 ? 1 - Math.exp(-dt / BED_MOVE_TC) : 0;
      this.bedAmp += (ampT - this.bedAmp) * k;
      this.bedAngle += (angT - this.bedAngle) * k;
      // the run gate: a LINEAR fade of the gain (no hard on/off at the green light, at the end of
      // the run, or at the menu) — up over BED_IN_S, down over BED_OUT_S
      const runT = this.runLive ? 1 : 0;
      const step = dt / (runT > this.bedRun ? BED_IN_S : BED_OUT_S);
      this.bedRun = runT > this.bedRun
        ? Math.min(runT, this.bedRun + step)
        : Math.max(runT, this.bedRun - step);
      const a = this.bedRun * this.bedAmp;
      this.murmurGain.gain.setTargetAtTime(
        this.crowdGain('murmur', a * Math.cos(this.bedAngle)), t, BED_GAIN_TC);
      this.swellGain.gain.setTargetAtTime(
        this.crowdGain('swell', a * Math.sin(this.bedAngle)), t, BED_GAIN_TC);
      // the murmur bed breathes a little with the truck's speed (a stadium leans in)
      this.murmurSrc.playbackRate.setTargetAtTime(0.94 + 0.10 * clamp01(sp / 25) + 0.12 * this.crowdBoost, t, 0.6);
    }
  }

  /** Raise the crowd's interest; `amount` 0..1, decaying over ~3 s. */
  private crowdBump(amount: number): void {
    this.crowdBoost = clamp01(Math.max(this.crowdBoost, amount));
  }

  /** Same, but for a sustained state (air time): creep up without ever pumping. */
  private crowdBumpNow(dt: number, rate: number): void {
    this.crowdBoost = clamp01(this.crowdBoost + dt * rate * 0.35);
  }

  /** Fire a crowd reaction voice, scaled and rate-limited. `when` delays it (seconds). */
  private crowdSay(kind: 'gasp' | 'roar' | 'roarBig' | 'ohhh', gain: number, when = 0): void {
    if (!this.runLive) return;
    if (!this.allowWorldShot()) return;
    this.crowdEvents++;
    this.worldVoice(kind, gain, when, 0.94 + Math.random() * 0.12);
  }

  /**
   * Fire a PA / stadium stinger. `priority` (0..1) lets a big call cut a smaller one short — a
   * backflip is never talked over by a bell — while calls of the same weight are spaced out so the
   * PA can never turn into a stream of horns.
   */
  private paSay(kind: keyof WorldBank, gain: number, priority = 0.5, when = 0): boolean {
    const ctx = this.graphCtx;
    if (!ctx || !this.runLive) return false;
    const t = ctx.currentTime;
    const sinceCall = t - this.paLastAt;
    if (t < this.paAt) {
      // a bigger moment may interrupt a smaller one that is still ringing out
      if (priority <= this.paLastPriority || sinceCall < 0.55) return false;
    }
    this.paAt = t + PA_MIN_GAP;
    this.paLastAt = t;
    this.paLastPriority = priority;
    this.lastPa = kind;
    this.paCalls++;
    return this.worldVoice(kind, gain, when, 0.97 + Math.random() * 0.06);
  }

  // ------------------------------------------------------------------ run telemetry ---

  /**
   * Run telemetry from the game (src/game.ts) — the SAME numbers the judges score on. main.ts calls
   * this once a frame next to `audio.update()`:
   *
   *   audio.setRun(game.phase, game.stats, game.timer, game.rollover.reason);
   *
   * It reads the move log by LENGTH (the log is the judges' own record of what happened: big airs,
   * backflips, saves, crushes) so every reaction is keyed to a move that was actually credited, and
   * it never copies or allocates.
   */
  setRun(
    phase: string, stats: RunTelemetry | null, timer = 0, rolloverReason = '',
  ): void {
    const ctx = this.graphCtx ?? this.unlock.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    const live = phase === 'running';
    if (phase === 'countdown' && !this.bedBuilt && this.runPhase !== 'countdown') {
      // Bake + wire the crowd beds on the FIRST countdown frame, not on the frame the run goes
      // green: the murmur buffer is the most expensive bake in the bank (31 ms measured) and the
      // countdown is three seconds of the truck standing still.
      this.buildCrowdBed(ctx);
    }
    if (live && !this.runLive) {
      // a run just went green: reset the log cursor and the reaction state
      this.runSeenMoves = 0;
      this.airT = 0;
      this.airPeak = 0;
      this.crowdBoost = 0.35;                      // the truck rolls out to a murmur that is there
      this.crowdDuck = 1;                          // no reaction is carried into a new run
      this.crushChain = 0;
      if (!this.bedBuilt) this.buildCrowdBed(ctx);
    } else if (!live && this.runLive) {
      this.onRunEnd(t, phase, rolloverReason);
    }
    this.runLive = live;
    this.runPhase = phase;
    this.runTimer = timer;
    if (!live || !stats) return;

    // ---- the move log: every credited move gets its reaction --------------------------------
    const moves = stats.moves;
    const n = moves ? moves.length : 0;
    if (n < this.runSeenMoves) this.runSeenMoves = n;
    while (this.runSeenMoves < n) {
      const m = moves[this.runSeenMoves++];
      if (m) this.onMove(t, m);
    }

    // ---- the clock: TIME'S UP is a PA call in its own right --------------------------------
    if (!this.timerCalled && Number.isFinite(timer) && timer <= 0.02) {
      this.timerCalled = true;
      this.paSay('chime', 0.26, 0.9);
      this.paSay('squelch', 0.10, 0.9, 0.02);
      this.crowdBump(0.9);
      this.crowdSay('roarBig', 0.36);
    }
    if (Number.isFinite(timer) && timer > 0.5) this.timerCalled = false;
  }

  /**
   * How loud and how long the crowd goes for a credited move, by the judges' own difficulty tier
   * (src/judging.ts MoveDef.tier: donut 0.7 ... backflip 1.8, double backflip 2.0).
   *
   * Why a tier table and not the old fixed gains. Measured in the shipped mix (engine at 4200 rpm
   * WOT, the reaction isolated as render(move) - render(no move)):
   *
   *   move tier           reaction RMS    reaction peak   engine bed RMS   engine peak
   *   wheelie 0.9         (no reaction at all: crowdEvents 0)
   *   huge_air 1.3        -24.1 dBFS     -7.9 dBFS       -15.1 dBFS       -1.6 dBFS
   *   backflip 1.8        -24.4 dBFS     -6.6 dBFS       -15.1 dBFS       -1.6 dBFS
   *   double_backflip 2.0 -21.3 dBFS     -5.3 dBFS       -15.1 dBFS       -1.6 dBFS
   *
   * i.e. the loudest thing the sport has sat 9 dB UNDER the engine in RMS and moved the whole mix
   * by +0.5 dB — the playtest's "you can't really hear it". Two things were wrong and both are
   * fixed here: the gains did not know what the move was worth, and the reaction buffers were so
   * peaky (crest 7.8) that any gain that kept the peak safe left nothing to hear (see `fatten`
   * in audioWorld.ts). Each tier now picks the buffer, the gain, how far the room comes up, and
   * how far the ENGINE ducks under it (`duck`: 1 = not at all, 0.6 = 4.4 dB down).
   */
  private crowdTier(tier: number): { buf: 'roar' | 'roarBig'; gain: number; bump: number; duck: number } {
    for (const c of CROWD_TIERS) if (tier >= c.tier) return c;
    return CROWD_TIERS[CROWD_TIERS.length - 1];
  }

  /** What the move log says, turned into a crowd reaction and (sometimes) a PA call. */
  private onMove(t: number, m: { id: string; family: string; pts?: number; tier?: number }): void {
    if (!this.runLive) return;
    const id = String(m.id || '');
    const fam = String(m.family || '');
    const tier = Number.isFinite(m.tier) ? (m.tier as number) : 1.0;
    const ct = this.crowdTier(tier);
    // every credited move lifts the room, by how hard it was; the engine gets out of the way
    this.crowdBump(clamp(ct.bump + (m.pts ?? 8) / 220, 0.2, 1));
    if (ct.duck < 1) this.crowdDuck = Math.min(this.crowdDuck, ct.duck);

    if (fam === 'flip') {
      // backflips / front flips / barrel rolls: the loudest thing in the sport, so the PA goes
      // first and the crowd answers — and a DOUBLE gets a second wave on top of the first
      const dbl = id.startsWith('double');
      if (this.paSay(dbl ? 'airhornLong' : 'airhorn', dbl ? 0.46 : 0.38, dbl ? 1 : 0.85)) {
        this.paSay('squelch', 0.11, dbl ? 1 : 0.85, -0.02);
      }
      this.crowdSay(ct.buf, dbl ? Math.min(1.0, ct.gain + 0.06) : ct.gain);
      if (dbl) {
        // the second wave: the gasp lands first, the roar follows 0.18 s later, so a double
        // backflip is unmistakably bigger than a single one (and still leaves headroom: measured,
        // a double at the limiter peaked at 0.90 with zero clipped samples)
        this.crowdSay('gasp', 0.26);
        this.crowdSay('roarBig', 0.52, 0.18);
      }
      return;
    }
    if (fam === 'air') {
      if (tier >= 1.3) {
        // huge / monster air
        this.paSay('horn', 0.27, 0.7);
      } else {
        this.paSay('bell', 0.16, 0.3);
      }
      this.crowdSay(ct.buf, ct.gain);
      return;
    }
    if (fam === 'save') {
      // a save is the crowd's gasp plus, for the big ones, the horn and the roar behind it
      if (id === 'big_save') {
        if (this.paSay('airhorn', 0.32, 0.6)) this.paSay('squelch', 0.10, 0.6, -0.02);
        this.crowdSay('gasp', 0.40);
        this.crowdSay('roarBig', 0.60);
      } else {
        this.crowdSay('gasp', 0.26);
        if (this.paSay('bell', 0.15, 0.25)) this.crowdSay(ct.buf, ct.gain * 0.8);
      }
      return;
    }
    if (fam === 'obstacle') {
      // a crush chain (two or more wrecks inside CRUSH_CHAIN_S) is a PA moment; a single one is
      // just the crunch from crush() plus a lift in the room
      if (this.crushChain >= 2) {
        if (this.paSay('horn', 0.28, 0.65)) this.paSay('squelch', 0.10, 0.65, -0.02);
        this.crowdSay(tier >= 1.3 ? 'roarBig' : 'roar', Math.max(ct.gain, 0.62));
        this.crowdDuck = Math.min(this.crowdDuck, 0.72);
      } else {
        this.crowdSay('roar', ct.gain);
      }
      return;
    }
    if (fam === 'finish') {
      this.paSay('chime', 0.22, 0.8);
      this.crowdSay(ct.buf, Math.max(ct.gain, 0.55));
      return;
    }
    // wheelie / donut / style: the crowd acknowledges, no PA (they are too frequent to announce)
    this.crowdSay(ct.buf, ct.gain);
  }

  /**
   * The run ended: the clock ran out, or the truck is on its lid.
   *
   * `game.rollover.reason` is the EndReason, i.e. literally 'clock' or 'rollover' (game.ts `endRun`),
   * so the test has to be a MATCH, not a truthiness check — `!!reason` is true for 'clock' too and
   * would hand a time-up its deflated "ohhh". Measured live on both ends.
   */
  private onRunEnd(t: number, phase: string, rolloverReason: string): void {
    const rolled = /roll|roof|side|lid|flank|upside/i.test(String(rolloverReason || ''));
    if (phase !== 'ended') return;
    if (rolled) {
      // deflated: the crowd sags, the PA says nothing
      this.crowdSay('ohhh', 0.42);
      this.crowdBump(0.05);
    } else {
      // the clock ran out: the crowd comes up and the PA chimes — unless the TIME'S UP call
      // already chimed on the last running frame
      this.crowdSay('roarBig', 0.40);
      if (!this.timerCalled) this.paSay('chime', 0.24, 0.95);
      this.crowdBump(0.8);
    }
  }

  /**
   * Crush events from the physics (main.ts: `arena.cars.update()` returns the wrecks crushed this
   * step). One crunch voice per event, rate-limited, with a chain counter for the PA's "crush
   * chain" call.
   */
  crush(count = 1): void {
    const ctx = this.graphCtx;
    if (!ctx || !this.built || !(count > 0)) return;
    const t = ctx.currentTime;
    this.crushes += count;
    // chain: crushes inside CRUSH_CHAIN_S belong to the same run of destruction
    this.crushChain = (t - this.crushChainAt < CRUSH_CHAIN_S) ? this.crushChain + count : count;
    this.crushChainAt = t;
    if (!this.allowWorldShot()) return;
    // POSITIONAL: the crunch comes from the wreck the tyres are flattening (a pre-allocated
    // HRTF slot, no node created here). Falls back to the flat voice when there is no wreck to
    // aim at — a crush in the last second of a wreck's slide, or the layer switched off.
    const slot = this.crushSlot(CRUSH_SLOT_S);
    this.worldVoice('crunch', clamp(0.26 + 0.10 * count, 0.26, 0.55), 0, 0.9 + Math.random() * 0.2, slot);
    if (this.runLive) this.crowdBump(clamp(0.30 + 0.12 * count, 0.3, 0.7));
  }

  /**
   * Chassis bottom-out clunk: a hard wooden/metallic knock plus a secondary rattle on the rebound,
   * both scaled by the impact. `strength` 0..1 (the suspension's compression velocity at the stop);
   * the no-argument call is the old API and reads as a full-strength hit.
   *
   * Replaces the old 74-88 Hz sine + 2.5 kHz ping, which was one dull thud with no rebound.
   */
  bottomOut(strength = 1): void {
    const ctx = this.graphCtx;
    if (!ctx || !this.built) return;
    this.bottomOutCount++;              // counted for the net stream, before the local rate gate
    if (!this.allowWorldShot()) return;
    const s = clamp(strength, 0.2, 1);
    const variant = Math.random() < 0.5 ? 'clunk0' : 'clunk1';
    this.worldVoice(variant, 0.20 + 0.20 * s, 0, 0.94 + Math.random() * 0.12);
    // the rebound: the shocks top out 50-130 ms later, quieter and shorter
    this.worldVoice(
      Math.random() < 0.5 ? 'rattle0' : 'rattle1',
      0.05 + 0.10 * s,
      0.05 + Math.random() * 0.07,
      0.95 + Math.random() * 0.15,
    );
  }

  /**
   * THE OFFICIAL'S RII (src/rii.ts): the three sounds of the kill switch, all synthesised on the
   * engine bus so they sit inside the same mix and the same stadium reverb as everything else.
   *
   *  - 'warn'    the radio call: two short 780 Hz bursts, the PA beep that precedes the cut. Once
   *              per warning, not per step, and a beat under the engine so it reads as a radio and
   *              not as a warning buzzer.
   *  - 'kill'    the ignition cut itself: a low 210 -> 55 Hz drop with a click on the front. The
   *              engine's own fall to zero rpm follows from the truck's own stall path.
   *  - 'starter' the starter cranking it back up: a 150 -> 265 Hz grind for the crank window
   *              (`RII.CRANK` 0.42 s), a band of noise for the teeth, and a short catch as the
   *              engine fires.
   */
  riiCue(kind: 'warn' | 'kill' | 'starter'): void {
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
    if (!ctx) return;
    const t = ctx.currentTime + 0.005;
    if (kind === 'warn') {
      for (let i = 0; i < 2; i++) {
        const at = t + i * 0.16;
        const o = ctx.createOscillator();
        o.type = 'square';
        o.frequency.setValueAtTime(784, at);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, at);
        g.gain.linearRampToValueAtTime(0.10, at + 0.012);
        g.gain.setValueAtTime(0.10, at + 0.085);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.115);
        const f = ctx.createBiquadFilter();
        f.type = 'bandpass'; f.frequency.value = 900; f.Q.value = 2.2;
        o.connect(f); f.connect(g); g.connect(this.master);
        o.start(at); o.stop(at + 0.13);
        this.dispose(o, f, g);
      }
      return;
    }
    if (kind === 'kill') {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(210, t);
      o.frequency.exponentialRampToValueAtTime(55, t + 0.26);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.20, t);
      g.gain.exponentialRampToValueAtTime(0.0008, t + 0.32);
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass'; f.frequency.value = 700;
      o.connect(f); f.connect(g); g.connect(this.master);
      o.start(t); o.stop(t + 0.34);
      this.dispose(o, f, g);
      // the relay click on the front of the cut
      this.worldVoice('knock', 0.10, 0, 1.1);
      return;
    }
    // 'starter'
    const dur = 0.42;                 // RII.CRANK (src/rii.ts): the window the starter cranks
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(150, t);
    o.frequency.linearRampToValueAtTime(262, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.13, t + 0.05);
    g.gain.setValueAtTime(0.13, t + dur - 0.06);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass'; f.frequency.value = 620; f.Q.value = 0.9;
    o.connect(f); f.connect(g); g.connect(this.master);
    o.start(t); o.stop(t + dur + 0.02);
    this.dispose(o, f, g);
    // the teeth of the starter, then the catch as the engine lights
    const grind = ctx.createBufferSource();
    grind.buffer = this.noiseBuf;
    grind.playbackRate.value = 1.1;
    const gf = ctx.createBiquadFilter();
    gf.type = 'bandpass'; gf.frequency.value = 1500; gf.Q.value = 1.1;
    const gg = ctx.createGain();
    gg.gain.setValueAtTime(0.0001, t);
    gg.gain.linearRampToValueAtTime(0.055, t + 0.05);
    gg.gain.exponentialRampToValueAtTime(0.0006, t + dur);
    grind.connect(gf); gf.connect(gg); gg.connect(this.master);
    grind.start(t, 0, dur + 0.02);
    grind.stop(t + dur + 0.04);
    this.dispose(grind, gf, gg);
  }

  /** Harsh compression that does not reach the stop: a softer, duller knock. */
  knock(strength = 0.5): void {
    if (!this.allowWorldShot()) return;
    this.worldVoice('knock', 0.03 + 0.09 * clamp(strength, 0, 1), 0, 0.92 + Math.random() * 0.16);
  }

  /** Chassis creak: the frame groaning as a heavy landing unloads. */
  creak(strength = 0.5): void {
    if (!this.allowWorldShot()) return;
    this.worldVoice('creak', 0.05 + 0.11 * clamp(strength, 0, 1), 0, 0.9 + Math.random() * 0.2);
  }

  /**
   * Landing / crash thump.
   * @param strength hit magnitude (clamped to 0.15..1 exactly as before)
   * @param kind 'dirt' (default — identical to the original voice) or 'metal'
   *             (tighter body thud, bright high-Q clang, short ringing panel overtone)
   */
  impact(strength: number, kind: ImpactKind = 'dirt'): void {
    // counted for the net stream (netplay PROTO_VER 3) BEFORE the local one-shot budget: the
    // other device should hear this landing even if our own budget is full this frame
    this.landCount++;
    this.lastImpactS = Math.min(1, Math.max(0.15, Number.isFinite(strength) ? strength : 0.5));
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

    // ---- heavy landing: the chassis groans as the load transfers (0.2-0.35 s after the hit) ----
    // Only the big ones: a tube frame creaks when the truck comes down hard, not when it settles.
    if (s > 0.42) {
      const when = 0.18 + Math.random() * 0.14;
      this.worldVoice('creak', 0.04 + 0.10 * (s - 0.42) / 0.58, when, 0.92 + Math.random() * 0.16);
    }
  }

  /**
   * Tire scrub / skid — the ONE-SHOT version of the tyre layer (the continuous scrub lives in
   * `updateWorld`). Still the 600-1200 Hz sweep the old builds shipped, but the band now follows
   * the surface the wheels are on: a hard deck scrapes higher and tighter, a wreck's sheet metal
   * sits between the two, dirt is the original voice. Call on hard lateral slip or wheelspin.
   * @param amount 0..1 — scales level, burst length and pitch (clamped to 0.05..1)
   */
  scrub(amount = 0.5): void {
    if (!this.allowOneShot()) return;
    const ctx = this.unlock.ctx!;
    const t = ctx.currentTime;
    const a = Math.min(1, Math.max(0.05, amount));
    // surface mix at the moment of the scrub (0 dirt, 1 hard, 2 metal)
    const f0 = 700 * this.surfW[0] + 2100 * this.surfW[1] + 1500 * this.surfW[2];
    const q = 1.8 * this.surfW[0] + 3.6 * this.surfW[1] + 2.6 * this.surfW[2];

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    src.playbackRate.value = 0.9 + a * 0.5; // harder scrub = grittier / brighter

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = q;
    bp.frequency.setValueAtTime(f0 * (0.85 + 0.2 * a), t);
    bp.frequency.linearRampToValueAtTime(f0 * (1.35 + 0.3 * a), t + 0.12);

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
   * Crowd roar swell (time up, big air, score reveal). The old signature is kept and still means
   * "this loud, this long": it now plays the baked roar through the stadium reverb instead of one
   * more band-passed noise swell on the shared crowd filter.
   */
  cheer(amount = 0.07, dur = 1.6): void {
    const ctx = this.unlock.ctx;
    if (!this.built || !ctx) return;
    const g = clamp(amount * 3.4, 0.05, 0.42);
    this.worldVoice(dur >= 2.2 ? 'roarBig' : 'roar', g, 0, 0.96 + Math.random() * 0.1);
  }

  /** Disconnect a one-shot voice once its source has finished, so nothing leaks. */
  private dispose(onEnd: AudioScheduledSourceNode, ...nodes: AudioNode[]): void {
    // F3 (perf pass): these nodes DO go away on ended - count them so debug().liveNodes stays
    // honest (it read 447 against a standing graph of 81).
    this.retiredNodes += nodes.length + 1;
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
    opts: { worklet?: boolean; samples?: boolean; workletUrl?: string; crowdSamples?: boolean; crowdBaseUrl?: string; spatial?: boolean; spatialModel?: SpatialModel; pose?: number[] } = {},
  ): Promise<string> {
    // The positional layer: `spatial: false` builds the FLAT graph (the pre-positional topology,
    // for the A/B that proves what the layer costs and what it moved); a `pose` pins the listener
    // so an offline render can be aimed (an onboard eye, a chase camera 13 m back, VR).
    if (opts.spatial === false) this.spatialOn = false;
    else this.spatialOn = true;
    if (opts.spatialModel) this.panMode = opts.spatialModel;
    // A FRESH graph on a FRESH context: whatever the peer was holding belongs to the old graph
    // (its voice, its bank copy and the pooled panner). prepareOffline is the only caller that can
    // be handed a second context, so this is where that state is dropped.
    this.clearPeer();
    this.peerPanned = false;
    this.peerPoseOn = false;
    this.buildGraph(ctx);
    if (opts.pose && this.spatial && opts.pose.length >= 9) {
      this.spatial.setListenerPose(opts.pose[0], opts.pose[1], opts.pose[2], opts.pose[3], opts.pose[4], opts.pose[5], opts.pose[6], opts.pose[7], opts.pose[8]);
    }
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
    // The crowd recordings: awaited here (not fired and forgotten) so an offline render measures
    // the same buffers the game plays. `crowdSamples: false` renders the synth fallback instead —
    // that is how the fallback path is measured.
    if (opts.crowdSamples !== false) {
      const crow = await this.ensureCrowdSamples(ctx, opts.crowdBaseUrl);
      why += ' crowd:' + crow.reason;
    } else {
      this.crowdSampleReason = 'skipped by harness';
      this.crowdLoad = Promise.resolve({ buffers: {}, trim: {}, reason: 'skipped by harness', decoded: 0, bytes: 0 });
      why += ' crowd:skipped';
    }
    this.applyCamera(this.camKind, ctx.currentTime, 0);
    this.publishDebug();
    return why;
  }

  // ------------------------------------------------------------------ debug ---

  /**
   * Verification only: the RMS level at the master bus in dBFS over `ms` milliseconds.
   *
   * Taps `master` with one AnalyserNode (through a zero-gain sink so the browser actually pulls
   * it) and disconnects it again: nothing is created unless this is called, and no signal is
   * added to or taken from the mix. Used by the headless checks to prove a multiplayer watcher
   * really has a non-zero engine level, and that mute really silences everything.
   */
  measureMaster(ms = 400): Promise<number> {
    const ctx = this.graphCtx;
    if (!ctx || !this.master) return Promise.resolve(Number.NEGATIVE_INFINITY);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    an.smoothingTimeConstant = 0;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    this.master.connect(an);
    an.connect(sink);
    sink.connect(ctx.destination);
    const buf = new Float32Array(an.fftSize);
    const t0 = ctx.currentTime;
    const w0 = performance.now();
    let sum = 0, n = 0;
    return new Promise((resolve) => {
      const step = (): void => {
        an.getFloatTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        n += buf.length;
        // The audio clock AND the wall clock: a suspended context's currentTime does not advance,
        // so a page that goes hidden or backgrounded mid-measure would otherwise spin here for
        // ever and never resolve the promise.
        if (ctx.currentTime - t0 < ms / 1000 && performance.now() - w0 < ms + 400) { setTimeout(step, 25); return; }
        try { this.master.disconnect(an); } catch { /* ignore */ }
        try { an.disconnect(sink); } catch { /* ignore */ }
        try { sink.disconnect(); } catch { /* ignore */ }
        this.counter.nodes -= 2;                // both were transient taps: keep node counts honest
        const rms = n > 0 ? Math.sqrt(sum / n) : 0;
        resolve(rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY);
      };
      step();
    });
  }

  debug(): AudioDebug {
    return {
      ...this.unlock.debug(),
      nodes: this.counter.nodes,
      liveNodes: this.counter.nodes - this.retiredNodes,
      graphNodes: this.graphNodes,
      engine: this.voice ? this.voice.kind : 'none',
      engineRpm: this.lastRpm,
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
      surface: [this.surfW[0], this.surfW[1], this.surfW[2]],
      hissGain: this.hissGain ? this.hissGain.gain.value : 0,
      hissHz: this.hissBp ? this.hissBp.frequency.value : 0,
      sprayGain: this.sprayGain ? this.sprayGain.gain.value : 0,
      sprayRate: this.spraySrc ? this.spraySrc.playbackRate.value : 0,
      murmurGain: this.murmurGain ? this.murmurGain.gain.value : 0,
      swellGain: this.swellGain ? this.swellGain.gain.value : 0,
      crowdInterest: this.crowdTarget,
      crowdBoost: this.crowdBoost,
      bedAmp: this.bedAmp,
      bedAngle: this.bedAngle,
      bedRun: this.bedRun,
      airTime: this.airT,
      compInPerS: this.lastCompIn,
      nearStopIn: this.lastBottomIn,
      worldVoices: this.worldVoices,
      crowdEvents: this.crowdEvents,
      paCalls: this.paCalls,
      crowdDuck: this.crowdDuck,
      lastPa: this.lastPa,
      crushes: this.crushes,
      crushesChained: this.crushChain,
      runLive: this.runLive,
      worldBakeMs: this.worldBakeMs,
      persistentNodes: this.graphNodes + (this.bedBuilt ? 4 : 0) + (this.spraySrc ? 2 : 0)
        + (this.peerVoice ? this.peerNodes : 0)
        + (this.peerPanned && this.spatial ? this.spatial.peerNodes : 0),
      peerEngine: this.peerKind,
      peerGainLevel: this.peerG,
      peerRpm: this.peerRpm,
      peerNodes: this.peerVoice ? this.peerNodes : 0,
      peerBankBands: this.peerBank ? this.peerBank.bands.length : 0,
      peerPanned: this.peerPanned,
      peerPanNodes: this.peerPanned && this.spatial ? this.spatial.peerNodes : 0,
      peerPose: this.peerPoseOn ? [this.peerPosX, this.peerPosY, this.peerPosZ] : null,
      worldBuffers: Object.keys(this.worldBuf).length,
      worldBufferNames: Object.keys(this.worldBuf),
      crowdSamples: this.crowdSampleReason,
      crowdRoles: this.crowdSampleRoles,
      crowdBytes: this.crowdSampleBytes,
      crowdHits: this.crowdSampleHits,
      pageHidden: this.pageHidden,
      masterParked: this.masterParked,
      pageSuspends: this.pageSuspends,
      pageResumes: this.pageResumes,
      pageLastEvent: this.pageLastEvent,
      awaitGesture: this.awaitGesture,
      masterGain: this.master ? this.master.gain.value : 0,
      built: this.built,
      spatial: this.spatialReason,
      spatialNodes: this.spatial ? this.spatial.nodes : 0,
      vr: this.vrPresenting,
      spatialState: this.spatial ? this.spatial.debug() : null,
      exhaustTap: this.exhGain ? this.exhGain.gain.value : 0,
      replayShot: this.replayShot || '',
      replayShotChanges: this.replayShotChanges,
      replayListenerLocked: !!(this.spatial && this.spatial.listenerLocked),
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
      bottomOut: (s?: number) => this.bottomOut(s === undefined ? 1 : s),
      knock: (s?: number) => this.knock(s),
      creak: (s?: number) => this.creak(s),
      crush: (n?: number) => this.crush(n ?? 1),
      cheer: (a?: number, d?: number) => this.cheer(a, d),
      /** Run telemetry (the judges' move log + the clock): what the crowd and the PA react to. */
      setRun: (phase: string, stats: RunTelemetry | null, timer?: number, reason?: string) =>
        this.setRun(phase, stats, timer ?? 0, reason ?? ''),
      /** Verification only: play one baked world sound by name (probe for its spectrum/peak). */
      worldSay: (kind: keyof WorldBank, gain = 0.2, when = 0, rate = 1) => this.worldVoice(kind, gain, when, rate),
      /** Verification only: build the crowd beds now (normally done when a run goes green). */
      buildBeds: () => { if (this.graphCtx) this.buildCrowdBed(this.graphCtx); },
      /**
       * Verification only: fetch + decode the real crowd recordings by hand (the graph does this
       * itself when it is built) and report what landed. Resolves, never rejects.
       */
      loadCrowd: (baseUrl?: string) => {
        const ctx = this.graphCtx ?? this.unlock.ctx;
        if (!ctx) return Promise.resolve({ buffers: {}, trim: {}, reason: 'no context yet', decoded: 0, bytes: 0 });
        return this.ensureCrowdSamples(ctx, baseUrl);
      },
      /** Duck the exhaust crackle (0..1) — only meaningful on the worklet backend. */
      popGain: (v: number) => {
        this.popUserTrim = clamp01(v);
        if (this.voice && this.voice.kind === 'worklet') {
          (this.voice as WorkletEngine).setPopGain(this.popUserTrim * CAM_MIX[this.camKind].popTrim);
        }
      },
      /** Camera mix: which one is live, and the mode it came from. */
      camera: () => this.camera(),
      /** Peer engine voice (netplay): drive it by hand and read what it is doing. */
      setPeer: (rpm: number, thr: number, gain: number) => this.setPeer(rpm, thr, gain),
      /** Where the other truck is (net race): drives the pooled HRTF panner (see setPeerPose). */
      setPeerPose: (x: number, y: number, z: number) => this.setPeerPose(x, y, z),
      clearPeer: () => this.clearPeer(),
      peer: () => this.peer(),
      /** The one-shot counters the net stream carries (PROTO_VER 3). */
      eventCounts: () => this.eventCounts(),
      /** Verification only: RMS level at the master in dBFS over `ms`. */
      measure: (ms?: number) => this.measureMaster(ms === undefined ? 400 : ms),
      /**
       * Positional audio (src/audioSpatial.ts): read the geometry, or drive the switches by hand.
       * `{ vr }` overrides the XR detection (null = follow `renderer.xr.isPresenting`), `{ on }`
       * switches the whole layer (takes effect on the next graph build), `{ pose }` sets an
       * explicit listener pose as [x,y,z, fx,fy,fz, ux,uy,uz] for a harness with no camera.
       */
      spatial: (o?: { vr?: boolean | null; on?: boolean; model?: SpatialModel; pose?: number[] }) => this.spatialApi(o),
      /** Switch the camera mix by hand (the game's own mode is polled from __MJ.state().camMode). */
      setCameraMode: (m: string, ramp?: number) => this.setCameraMode(m, ramp === undefined ? CAM_XFADE : ramp),
      /**
       * THE REPLAY SHOT'S MIX — the shot name ('orbit' | 'low' | … , null to restore the live
       * mix). Called on a CUT by main.ts's replay path; exposed here for probes.
       */
      setReplayShot: (m: ReplayCamMode | null, ramp?: number) => this.setReplayShot(m, ramp === undefined ? 0.16 : ramp),
      /** The replay listener pose [x,y,z, fx,fy,fz, ux,uy,uz] (main.ts pushes it per frame). */
      setReplayListener: (p: number[]) => {
        if (!p || p.length < 9) return false;
        this.setReplayListener(p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8]);
        return true;
      },
      /** Everything the replay mix is doing, read off the live graph (see replayMix()). */
      mix: () => this.replayMix(),
      /** Verification only: build this graph on an OfflineAudioContext (see prepareOffline). */
      offline: (ctx: OfflineAudioContext, o?: { worklet?: boolean; samples?: boolean; workletUrl?: string }) =>
        this.prepareOffline(ctx, o),
      /**
       * Page lifecycle, by hand. The game's own wiring is in main.ts (visibilitychange / pagehide
       * / beforeunload / freeze); these two are the same calls, for the dev console and for the
       * headless checks, which cannot make a real tab hidden.
       */
      hide: (r?: string) => this.suspendForHide(r ?? 'debug'),
      show: (r?: string) => this.resumeForShow(r ?? 'debug'),
    };
  }
}

export const audio = new EngineAudio();
