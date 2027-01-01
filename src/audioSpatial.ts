/**
 * POSITIONAL AUDIO (src/audioSpatial.ts) — a real 3D mix for the VR cockpit, and a better flat one.
 *
 * WHAT WAS WRONG
 * Every voice in the mix was summed to mono-ish buses and hard-panned at most by a StereoPanner:
 * there was no PannerNode anywhere in src/audio*.ts, so nothing had a direction. In a headset the
 * engine, the tyres, the crowd and every crushed car all arrived inside the player's head.
 *
 * WHAT THIS LAYER IS
 *   · ONE AudioListener driven by the GAME CAMERA, read once per frame from `__MJ.camera`'s world
 *     pose. In VR the camera IS the head (three's WebXRManager writes the headset pose into it),
 *     so the listener is head-tracked for free — no xr.ts hook, no main.ts hook.
 *   · HRTF PannerNodes for everything with a place in the truck's own frame — the engine block
 *     (front-engine: ahead of the eye and LOW), the exhaust note (behind the cab), and the four
 *     TYRE CONTACT PATCHES (so a wheel spinning on the left of the screen sounds left).
 *   · A 2-slot positional pool for CRUSH-CAR one-shots: the crunch is placed at the wreck the
 *     tyres are actually flattening, not at the camera.
 *   · A WIDE crowd: the two looping beds and every crowd reaction are spread over four far
 *     equal-power panners on a 26 m ring around the listener with four different delays (5/11/17
 *     ms) so the four copies are decorrelated — a bowl around you, not a speaker in front of you.
 *   · A VR CABIN STAGE on everything OUTSIDE the fibreglass body (crowd, PA, tyres, exhaust, crush
 *     wrecks): -4.1 dB and a -6 dB high shelf above 2.5 kHz while a session is presenting, 0 dB
 *     (mathematically transparent) flat. Combined with the interior engine chain the cab reads as
 *     an enclosed body — see VR_MIX below.
 *
 * BUDGET
 * The whole graph is built ONCE, inside the unlock gesture, at the same time as the rest of the
 * audio graph: 30 nodes — 6 HRTF panners (engine, exhaust, 4 tyres), 6 equal-power panners (4 crowd
 * ring + 2 crush slots), 4 wheel gains, 4 crowd delays, 4 biquads on the engine path (per-mix
 * correction), 1 shared wheel shelf, 2 outside-stage nodes, 3 gains. The exhaust tap in audio.ts
 * adds 2 more. Measured: the live graph goes 50 -> 82 nodes and the whole 3 s render costs
 * +3.3 % of one core. Nothing is created, disconnected or allocated per frame: `update()` writes
 * the listener's AudioParams (17 us) and, at 15 Hz, the source positions — see
 * `__AUDIO__.debug().spatial` and public/audio/NOTES.md §"Positional audio".
 *
 * MEASURED (Chromium, this host — the tables are in public/audio/NOTES.md)
 *   HRTF panner cost        1.5 ms per audio-second each (0.15 % of a core); 8 of them 11.9 ms
 *   equal-power panner      0.5 ms per audio-second each
 *   first HRTF use          one-off ~0.27 s on the audio render thread, at graph build (the mix is
 *                           silent there — the gesture has just unlocked the context)
 *   HRTF vs dry             -5.0 dB on white noise overall, but NOT FLAT: +2.3 dB at 125-180 Hz,
 *                           -4 / -8 dB above 2 kHz, -7.9 dB below 40 Hz. Every HRTF path therefore
 *                           carries a per-camera-mix correction (SPATIAL_CAL.eq) that puts the
 *                           engine back on the level AND the octave-band balance of the flat mix
 *   HRTF azimuth            a source 45 deg left is 10.2 dB louder in the left channel; 90 deg
 *                           left 13.3 dB; straight ahead 0.0 dB
 *   HRTF front/back         180 deg is 5.4 dB down on 0 deg at the same distance (the front/back
 *                           cue the flat mix never had)
 *   mix balance             full mix +0.17 dB (chase) / +0.19 dB (onboard), every octave band
 *                           within 1.2 dB of the flat graph
 *
 * NO ALLOCATION IN THE HOT PATH: every per-frame value lives in a scalar field or a reused typed
 * array on this object; `update()` creates no objects, no closures and no nodes.
 */

import { TRUCK } from './truck';
// type-only: the replay's shot names (src/replayCam.ts owns them) — no runtime import, so this
// file stays the pure audio module it was.
import type { ReplayCamMode } from './replayCam';

// ------------------------------------------------------------------ placement ---

/** Truck frame: +Z forward, +Y up, +X LEFT (right = forward x up = -X for a +Z-forward rig). */
export interface LocalPos { x: number; y: number; z: number; }

/**
 * Where the sources sit in the TRUCK's own frame, in metres.
 *
 * The driver's eye is the cabin camera's eye (main.ts CAM_EYE: local y 1.63, z 0.80), so:
 *   engine   1.22 m AHEAD of the eye, 1.01 m BELOW it — a front-engine truck's block is in front
 *            of the driver and under the floor; azimuth 0 deg, elevation -40 deg from the eye.
 *   exhaust  2.22 m BEHIND the eye, 0.61 m below, 0.18 m to the RIGHT (the twin stacks sit behind
 *            the cab) — azimuth 180 deg: the behind-the-head cue.
 * Both are in the truck frame, so they follow the truck's roll and pitch in the air as well.
 */
export const SPATIAL_POS = {
  engine: { x: 0, y: 0.62, z: 2.02 } as LocalPos,
  exhaust: { x: -0.18, y: 1.02, z: -1.42 } as LocalPos,
  /** The tyre source hangs this far below the Jolt hub (the contact patch), x the wheel radius. */
  wheelDrop: 0.62,
  /** Crowd ring: 4 far panners, this far out and this high, on the world axes (the stands are in
   *  four directions). World-anchored, so turning the head moves the crowd — and the listener's
   *  position is the ring's centre, so the bowl is always around the player. */
  crowdR: 26,
  crowdY: 4.5,
  /** Delay per crowd copy, seconds: decorrelates the four copies into a diffuse field. */
  crowdDelays: [0, 0.005, 0.011, 0.017],
} as const;

// ------------------------------------------------------------------ distance ---

export interface DistanceSpec { ref: number; roll: number; max: number; }

/**
 * Distance models. `inverse`: gain = ref / (ref + roll * (d - ref)), clamped to 1 inside ref.
 *
 * NEAR is the camera's OWN TRUCK — the engine, the exhaust, the four tyres, and the wreck the
 * tyres are crushing. Its refDistance is the chase camera's distance from the truck (12.4 m back
 * and 4.9 m up = 13.1 m), which is what keeps the flat mix balance exactly as it was measured
 * while still attenuating anything genuinely further away. Measured curve (HRTF, dry-relative):
 *   d = 2 m 0.00 dB | 10 m 0.00 dB | 30 m -5.9 dB | 60 m -11.6 dB
 * Behind the cab (in VR) every near source is inside 3 m, so the parked balance cannot bite.
 *
 * CROWD is 26 m out at its reference, so the crowd bed keeps the level the last pass measured and
 * only falls away if the truck ever gets much further from the stands than the ring itself.
 */
export const SPATIAL_NEAR: DistanceSpec = { ref: 14, roll: 0.85, max: 200 };
export const SPATIAL_CROWD: DistanceSpec = { ref: 26, roll: 0.65, max: 320 };

/**
 * The OTHER truck's panner (net race). DIRECTION ONLY — no distance gain.
 *
 * The peer's distance attenuation is main.ts's own measured curve
 * (`att = 1 / (1 + (d / 18)^1.5)`), which is the level the peer/local tone match was calibrated
 * at; a panner that attenuated a second time would change that balance by the panner's own
 * inverse curve. The inverse model is exactly 1.0 inside refDistance, so refDistance =
 * maxDistance = 200 leaves the level alone and keeps the two cues the flat mix never had: the
 * azimuth/elevation (ILD, front/back shadow) and the HRTF's inter-aural time difference.
 */
export const SPATIAL_PEER: DistanceSpec = { ref: 200, roll: 0.85, max: 200 };

/**
 * THE CALIBRATION BLOCK — every mix number the positional layer owns, in one place, so the offline
 * harness can sweep them (the graph reads them at build and on a camera change; never per frame).
 * public/audio/NOTES.md §"Positional audio" has the full tables behind every number here.
 */
export const SPATIAL_CAL = {
  /**
   * THE ENGINE CORRECTION, ONE SET PER CAMERA MIX.
   *
   * The HRTF kernel's response depends on WHERE the source is relative to the head, and the two
   * mixes put the engine in different places: trackside it is 13-15 m away and near the horizon
   * (az 0, el -16), in the cab it is 1.6 m away and 40 deg DOWN (az 0, el -40). So each mix is
   * calibrated against its own flat A/B (same 3 s render, engine alone, spatial on vs off):
   *
   *            lo  mid  hi  trim      residual vs flat, per octave band (30-160 / 160-500 /
   *                                   500-2k / 2k-8k)   + level
   *   exterior  3   4   4  0.813     -0.33 / +0.46 / -1.02 / +0.52 dB   +0.15 dB
   *   interior  6   0   8  0.855     +0.39 / -0.25 / +0.41 / +0.67 dB   +0.03 dB
   *
   * `trim` multiplies the mix's own engine branch gain (CAM_MIX[kind].engine) in applyCamera;
   * `lo`/`mid`/`hi` are the low shelf, mid peak and high shelf that undo the kernel's shape.
   */
  eq: {
    exterior: { lo: 3.0, mid: 4.0, hi: 4.0, trim: 0.813 },
    interior: { lo: 6.0, mid: 0.0, hi: 8.0, trim: 0.855 },
  },
  engineLowHz: 70,
  engineMidHz: 1100,
  engineShelfHz: 900,
  /** The behind-the-cab exhaust tap (the engine mix copy, low-passed at 420 Hz). */
  exhaustGain: 0.14,
  /** The tyre scrub is a band-passed noise around 1-2.7 kHz, where the kernel loses ~5 dB. */
  wheelShelfDb: 5.0,
  wheelTrim: 1.0,
  /** The four-panner crowd spread is four decorrelated copies: they sum to MORE than the mono bed
   *  they replace (measured +8.7 dB at 2.0), so the spread is trimmed back to the measured level. */
  crowdTrim: 0.70,
};

/**
 * The VR cabin stage: everything OUTSIDE the fibreglass body. Flat it is unity and a 0 dB shelf
 * (exactly transparent — a highshelf at 0 dB is the identity, verified in the probe); while a
 * session is presenting it drops 4.1 dB and shelves the top end off, which is what the body does
 * to the crowd, the PA and anything you are driving over.
 */
export const VR_MIX = {
  outsideGain: 0.62,          // -4.1 dB
  outsideShelfHz: 2500,
  outsideShelfDb: -6.0,       // the fibreglass body's high-frequency loss
  flatGain: 1.0,
  flatShelfDb: 0.0,
} as const;

/** Which panners get the HRTF kernel: 'hrtf' (default) | 'cab' (engine + exhaust only) | 'off'. */
export type SpatialModel = 'hrtf' | 'cab' | 'off';

// ------------------------------------------------------------------ the replay's per-shot mix ---

/**
 * ONE REPLAY SHOT'S SOUND — the mix applied when the DIRECTOR (or the player) CUTS to it.
 *
 * The owner's ask: "each camera angle should have unique audio based on where they are located".
 * A shot is a PLACE, so its sound is three things, all of them reached through material this
 * layer already owns:
 *   1. the LISTENER is at the lens (main.ts pushes the shot's own pose every replayed frame), so
 *      the engine / exhaust / tyres land at their real azimuth, elevation and distance from that
 *      spot — the distance gain alone moves 0 dB (chase, 13 m) to -13 dB (wide, 60 m);
 *   2. a LEVEL balance — engine branch, tyre scrub (wheel trim), crowd (crowd trim) and the
 *      outside stage everything but the engine passes through;
 *   3. a TONE + TIME shape — the engine path's three biquads (lowshelf 70 Hz / peak 1100 Hz /
 *      highshelf 900 Hz), the tyre shelf, the outside air-absorption shelf, the exhaust tap
 *      (behind the cab), the four crowd delays, and (in audio.ts) the stadium send + the engine's
 *      arrival slap.
 *
 * Every number is a DELTA on what the live mix already does (SPATIAL_CAL.eq is the HRTF kernel's
 * own correction, and the camera chains keep their measured balance), so `orbit` — the reference
 * shot — sits within 1.5 dB of the live exterior mix and the other seven are the characters.
 * Applied ON A CUT (a shot change), never per frame: 20 AudioParam ramps and no allocation.
 */
export interface ReplayShotMix {
  /** Short label (the report reads it back). */
  label: string;
  /** Listener placement, metres, relative to the shot's LENS: up (+) / along the lens's forward
   *  axis (+). 0 = the lens itself. The deliberate deviations are documented per shot. */
  listenUp: number;
  listenFwd: number;
  /** dB added to the engine path: lowshelf 70 Hz / peak 1100 Hz / highshelf 900 Hz. */
  eqLo: number; eqMid: number; eqHi: number;
  /** Multiplier on the engine branch gain (the truck's own level at this mic). */
  engineGain: number;
  /** Multiplier on the behind-the-cab exhaust tap (the 420 Hz body). */
  exhaust: number;
  /** Tyre scrub: multiplier on the wheel trim, and dB on the shared wheel shelf. */
  wheel: number; wheelDb: number;
  /** Crowd: multiplier on the crowd trim, and ms added to the four crowd delays. */
  crowd: number; crowdDelayMs: number;
  /** The outside stage (crowd, PA, tyres, exhaust, wrecks): gain multiplier + shelf dB (the air
   *  between the mic and the truck — a high shelf, which is what distance does to a source). */
  outside: number; outsideDb: number;
  /** The room, applied in audio.ts: multiplier on the stadium send, the engine's arrival slap
   *  (ms, 0 = the mix's own) and a multiplier on that slap's gain. */
  verb: number; reflMs: number; reflMul: number;
  /** Which camera insert chain the shot hears: true = the in-cab interior chain. */
  cabin: boolean;
}

/**
 * THE EIGHT SHOTS. Read across a row: level (engineGain / wheel / crowd) → tone (eq / shelves) →
 * time (crowdDelayMs / reflMs / verb). The measured table of the shipped graph is in the report
 * and in public/audio/NOTES.md §"The replay's per-shot mix".
 */
export const REPLAY_SHOT_MIX: Record<ReplayCamMode, ReplayShotMix> = {
  /** Reference: a 10.5 m mid-distance orbit. Neutral, a shade drier and airier than the live chase. */
  orbit: {
    label: 'balanced mid distance',
    listenUp: 0, listenFwd: 0,
    eqLo: 1, eqMid: 0, eqHi: -1,
    engineGain: 0.97, exhaust: 1.0,
    wheel: 1.10, wheelDb: 0,
    crowd: 1.05, crowdDelayMs: 2,
    outside: 1.0, outsideDb: -1.0,
    verb: 0.90, reflMs: 41, reflMul: 1.05,
    cabin: false,
  },
  /** Ground level beside the truck: tyres, roost and the ground rumble; engine low-passed. */
  low: {
    label: 'ground level, tyre-led',
    // the lens is already floored 0.45 m off the dirt — the ear drops another 0.25 m to the dirt
    listenUp: -0.25, listenFwd: 0,
    eqLo: 6, eqMid: -1, eqHi: -15,
    engineGain: 0.78, exhaust: 0.62,
    wheel: 2.80, wheelDb: 5,
    crowd: 0.55, crowdDelayMs: 12,
    outside: 1.05, outsideDb: -1.5,
    verb: 0.75, reflMs: 52, reflMul: 1.20,
    cabin: false,
  },
  /** The fence microphone: crowd and PA forward, the truck further away and late. */
  trackside: {
    label: 'fence mic',
    listenUp: 0, listenFwd: 0,
    eqLo: 1, eqMid: 1, eqHi: -4,
    engineGain: 0.72, exhaust: 0.80,
    wheel: 0.85, wheelDb: 0,
    crowd: 2.00, crowdDelayMs: 8,
    outside: 1.12, outsideDb: -3.0,
    verb: 1.45, reflMs: 68, reflMul: 1.90,
    cabin: false,
  },
  /** High and far: diffuse, the bowl's tail does the work, little tyre, a thin engine. */
  crane: {
    label: 'high and far, diffuse',
    listenUp: 0, listenFwd: 0,
    eqLo: -3, eqMid: -2, eqHi: -8,
    engineGain: 0.55, exhaust: 0.55,
    wheel: 0.35, wheelDb: -2,
    crowd: 1.70, crowdDelayMs: 14,
    outside: 1.05, outsideDb: -4.5,
    verb: 1.90, reflMs: 96, reflMul: 2.40,
    cabin: false,
  },
  /** Stadium-wide establishing: the crowd leads, the truck is faint and arrives late. */
  wide: {
    label: 'stadium wide, crowd-led',
    listenUp: 0, listenFwd: 0,
    eqLo: -4, eqMid: -3, eqHi: -10,
    engineGain: 0.42, exhaust: 0.40,
    wheel: 0.22, wheelDb: -3,
    crowd: 2.40, crowdDelayMs: 20,
    outside: 1.10, outsideDb: -5.5,
    verb: 2.20, reflMs: 110, reflMul: 2.60,
    cabin: false,
  },
  /** On a wheel: the most tyre-dominated shot there is — the tread is the mix. */
  wheel: {
    label: 'on the wheel, tread-led',
    listenUp: -0.35, listenFwd: 0,
    eqLo: 8, eqMid: -2, eqHi: -20,
    engineGain: 0.62, exhaust: 0.45,
    wheel: 3.60, wheelDb: 7,
    crowd: 0.35, crowdDelayMs: 16,
    outside: 1.05, outsideDb: -2.5,
    verb: 0.60, reflMs: 58, reflMul: 1.30,
    cabin: false,
  },
  /** In-truck close: engine and exhaust forward and loud, almost no crowd, no room. */
  chase: {
    label: 'in-truck close',
    // the chase lens floats 3.6 m above the roof: the ear drops 1.4 m to the truck's own height
    listenUp: -1.40, listenFwd: 0,
    eqLo: 4, eqMid: 2, eqHi: 1,
    engineGain: 1.32, exhaust: 2.10,
    wheel: 1.15, wheelDb: 1,
    crowd: 0.10, crowdDelayMs: 6,
    outside: 0.90, outsideDb: -2.0,
    verb: 0.14, reflMs: 30, reflMul: 0.55,
    cabin: false,
  },
  /** The closer follow: the same in-truck character, a little more truck, a little more room. */
  follow: {
    label: 'close follow',
    listenUp: -0.90, listenFwd: 0,
    eqLo: 3, eqMid: 2, eqHi: 1,
    engineGain: 1.20, exhaust: 1.70,
    wheel: 1.25, wheelDb: 1,
    crowd: 0.22, crowdDelayMs: 5,
    outside: 0.95, outsideDb: -1.5,
    verb: 0.30, reflMs: 35, reflMul: 0.80,
    cabin: false,
  },
};


// ------------------------------------------------------------------ helpers ---

/**
 * The Web Audio spec's azimuth/elevation for a source relative to a listener, in degrees.
 * Exported because the checks report these — they are the same numbers the PannerNode's own
 * azim/elev maths uses (azimuth: + is to the RIGHT of forward).
 */
export function azimuthDeg(
  dx: number, dy: number, dz: number,
  fx: number, fy: number, fz: number,
  ux: number, uy: number, uz: number,
): number {
  // listenerRight = forward x up
  const rx = fy * uz - fz * uy;
  const ry = fz * ux - fx * uz;
  const rz = fx * uy - fy * ux;
  return Math.atan2(dx * rx + dy * ry + dz * rz, dx * fx + dy * fy + dz * fz) * 180 / Math.PI;
}

/** Elevation in degrees (+ is above the listener's horizon). */
export function elevationDeg(
  dx: number, dy: number, dz: number,
  fx: number, fy: number, fz: number,
  ux: number, uy: number, uz: number,
): number {
  const rx = fy * uz - fz * uy;
  const ry = fz * ux - fx * uz;
  const rz = fx * uy - fy * ux;
  const right = dx * rx + dy * ry + dz * rz;
  const fwd = dx * fx + dy * fy + dz * fz;
  const up = dx * ux + dy * uy + dz * uz;
  return Math.atan2(up, Math.sqrt(right * right + fwd * fwd)) * 180 / Math.PI;
}

/** The inverse distance model Web Audio uses, for the check tables. */
export function distanceGain(d: number, spec: DistanceSpec): number {
  const dd = Math.max(d, spec.ref);
  return spec.ref / (spec.ref + spec.roll * (dd - spec.ref));
}

// ------------------------------------------------------------------ debug ---

export interface SpatialDebug {
  built: boolean;
  model: string;
  /** Nodes this layer created (constant: nothing is created after build). */
  nodes: number;
  vr: boolean;
  listener: {
    x: number; y: number; z: number;
    fx: number; fy: number; fz: number;
    ux: number; uy: number; uz: number;
    source: string;
  };
  engine: { x: number; y: number; z: number; azDeg: number; elDeg: number; dist: number; gain: number };
  exhaust: { x: number; y: number; z: number; azDeg: number; elDeg: number; dist: number; gain: number };
  wheels: Array<{ x: number; y: number; z: number; azDeg: number; elDeg: number; dist: number; w: number }>;
  crowd: { azimuths: number[]; gain: number; trim: number };
  pool: { slots: number; fired: number; last: { x: number; y: number; z: number; azDeg: number; elDeg: number; dist: number } };
  /** The OTHER truck's pooled panner (net race) — see setPeerPose / ensurePeerPanner. */
  peer: { built: boolean; x: number; y: number; z: number; azDeg: number; elDeg: number; dist: number; gain: number; nodes: number };
  outside: { gain: number; shelfDb: number; shelfHz: number };
  /** THE REPLAY'S SHOT MIX, read back off the live AudioParams (not the table). */
  replay: {
    shot: string;
    listenerLocked: boolean;
    changes: number;
    /** engine path biquads, dB — the values actually on engineEqLo/Mid/Hi. */
    engineEqDb: number[];
    exhaustEqDb: number;
    wheelShelfDb: number;
    wheelTrim: number;
    crowdTrim: number;
    /** the four crowd delay times, ms. */
    crowdDelayMs: number[];
  };
  ticks: { frames: number; sources: number; listener: number };
}

// ------------------------------------------------------------------ the mix ---

export class SpatialMix {
  readonly ctx: BaseAudioContext;

  /** The engine's positional input: the camera insert chains (exterior + interior) land here. */
  readonly engineIn: PannerNode;
  /** The exhaust tap's positional input (audio.ts puts the low-pass + trim in front of it). */
  readonly exhaustIn: PannerNode;
  /** The tyre scrub noise: split across the four contact patches by the wheel gains. */
  readonly wheelsIn: GainNode;
  /** The crowd beds and every crowd reaction: spread over the four far panners. */
  readonly crowdIn: GainNode;
  /** Everything outside the body (PA stingers, the crowd, tyres, exhaust, crush wrecks). */
  readonly outsideIn: GainNode;

  /** Make-up the engine chain needs for the HRTF panner's own loss (1 = no panner in the path). */
  readonly engineTrim: number;
  /** The live calibration block (same object as the module's SPATIAL_CAL — the harness sweeps it). */
  readonly cal = SPATIAL_CAL;

  private readonly listener: AudioListener;
  private readonly hasListenerParams: boolean;
  private readonly hasPannerParams: boolean;

  private readonly outsideBus: GainNode;
  private readonly outsideShelf: BiquadFilterNode;
  /** Inverse of the HRTF kernel's own colouration (see SPATIAL_CAL.hrtfShelfDb / hrtfLowDb). */
  private readonly engineEqHi: BiquadFilterNode;
  private readonly engineEqMid: BiquadFilterNode;
  private readonly engineEqLo: BiquadFilterNode;
  private readonly exhaustEqLo: BiquadFilterNode;
  private readonly wheelEq: BiquadFilterNode;

  private readonly exhaustPan: PannerNode;
  private readonly crowdInGain: GainNode;
  private readonly crowdPan: PannerNode[] = [];
  private readonly crowdDelay: DelayNode[] = [];
  private readonly wheelGain: GainNode[] = [];
  private readonly wheelPan: PannerNode[] = [];
  private readonly pool: PannerNode[] = [];
  private readonly poolUntil: number[] = [0, 0];

  // ---- the OTHER truck's pooled panner (net race: see setPeerPose / ensurePeerPanner) ----
  // Built on the FIRST setPeerPose and reused for the life of the graph: a net round builds it
  // once, the peer voice comes and goes around it, and nothing is created per frame or per voice.
  private peerPan: PannerNode | null = null;
  private peerEqLo: BiquadFilterNode | null = null;
  private peerEqMid: BiquadFilterNode | null = null;
  private peerEqHi: BiquadFilterNode | null = null;
  private peerPanNodes = 0;
  private peerX = 0; private peerY = 0; private peerZ = 0;
  private peerSeen = false;
  private readonly counter: { nodes: number } | undefined;

  private readonly crowdPos: number[] = new Array(12).fill(0);
  private readonly wheelW: number[] = [0.25, 0.25, 0.25, 0.25];
  private readonly wheelWLast: number[] = [0.25, 0.25, 0.25, 0.25];
  private readonly wheelPos: number[] = new Array(12).fill(0);

  private model: string;
  private builtNodes = 0;
  private vr = false;
  private hrtfNear = false;
  private eqKind: 'exterior' | 'interior' = 'exterior';

  // ---- the REPLAY's shot mix (see REPLAY_SHOT_MIX) ----
  /** The shot profile now on the graph, or null for the live mix. */
  private shot: ReplayShotMix | null = null;
  /** The shot's name (debug / the report read-back). */
  private shotName = '';
  /** Multipliers the shot owns on top of the measured live trims. */
  private wheelMul = 1;
  private crowdMul = 1;
  private wheelDbAdd = 0;
  /** True while the listener is driven from the REPLAY camera (main.ts pushes the pose) instead
   *  of read off `__MJ.camera` — so the placement is genuinely where the shot stands. */
  private poseLocked = false;
  /** The last shot settle the listener was locked/unlocked at (debug). */
  private shotChanges = 0;

  // ---- listener pose (world) ----
  private lx = 0; private ly = 0; private lz = 0;
  private fx = 0; private fy = 0; private fz = -1;
  private ux = 0; private uy = 1; private uz = 0;
  private poseSource = 'explicit';

  // ---- source world positions ----
  private engX = 0; private engY = 0; private engZ = 0;
  private exhX = 0; private exhY = 0; private exhZ = 0;
  private truckSeen = false;

  private nextSourceAt = 0;
  private frames = 0;
  private sourceTicks = 0;
  private listenerTicks = 0;
  private poolFired = 0;
  private lastPoolX = 0; private lastPoolY = 0; private lastPoolZ = 0;
  private crowdTrim = 1;

  // ---- cached game handles (re-read cheaply; never allocated per frame) ----
  private mj: any = null;
  private cam: any = null;
  private truck: any = null;
  private checkedAt = 0;

  /**
   * @param ctx the AudioContext (or OfflineAudioContext) the rest of the graph is on
   * @param out the node everything outside the body is mixed into (the engine bus)
   * @param model 'hrtf' | 'cab' | 'off' — see SpatialModel
   */
  constructor(ctx: BaseAudioContext, out: AudioNode, model: SpatialModel = 'hrtf', counter?: { nodes: number }) {
    this.ctx = ctx;
    this.model = model;
    this.counter = counter;
    const hrtf = model === 'hrtf';
    const cabHrtf = model !== 'off';
    const before = counter ? counter.nodes : 0;

    this.listener = ctx.listener;
    this.hasListenerParams = typeof (this.listener as any).positionX !== 'undefined';

    // ---- the outside stage: everything but the engine passes through it ----
    this.outsideBus = ctx.createGain();
    this.outsideBus.gain.value = VR_MIX.flatGain;
    this.outsideShelf = ctx.createBiquadFilter();
    this.outsideShelf.type = 'highshelf';
    this.outsideShelf.frequency.value = VR_MIX.outsideShelfHz;
    this.outsideShelf.gain.value = VR_MIX.flatShelfDb;
    this.outsideBus.connect(this.outsideShelf);
    this.outsideShelf.connect(out);
    this.outsideIn = this.outsideBus;

    // ---- engine: the camera chains land on this panner, straight onto the engine bus (the engine
    //      is INSIDE the cab, so the outside stage must not touch it) ----
    this.engineIn = ctx.createPanner();
    this.exhaustPan = ctx.createPanner();
    // modern AudioParams where they exist (Chrome/Firefox/Safari 14.1+), the legacy setters where
    // they do not (older iOS): both are the same numbers on the same node
    this.hasPannerParams = typeof (this.engineIn as any).positionX !== 'undefined';
    configurePanner(this.engineIn, hrtf ? 'HRTF' : 'equalpower', SPATIAL_NEAR);
    configurePanner(this.exhaustPan, cabHrtf ? 'HRTF' : 'equalpower', SPATIAL_NEAR);
    // Every HRTF path carries the inverse of the kernel's own colouration: measured per octave the
    // head response is +1.8 dB at 125-250 Hz and -1.8 / -4.0 / -6.7 dB at 1-2 / 2-4 / 4-8 kHz, and
    // left alone that guts the rasp the synth was tuned for. One shelf per path (not per source).
    this.engineEqLo = ctx.createBiquadFilter();
    this.engineEqLo.type = 'lowshelf';
    this.engineEqLo.frequency.value = SPATIAL_CAL.engineLowHz;
    this.engineEqLo.gain.value = hrtf ? SPATIAL_CAL.eq.exterior.lo : 0;
    this.engineEqHi = ctx.createBiquadFilter();
    this.engineEqHi.type = 'highshelf';
    this.engineEqHi.frequency.value = SPATIAL_CAL.engineShelfHz;
    this.engineEqHi.gain.value = hrtf ? SPATIAL_CAL.eq.exterior.hi : 0;
    this.engineEqMid = ctx.createBiquadFilter();
    this.engineEqMid.type = 'peaking';
    this.engineEqMid.frequency.value = SPATIAL_CAL.engineMidHz;
    this.engineEqMid.Q.value = 1.1;
    this.engineEqMid.gain.value = 0;
    this.engineIn.connect(this.engineEqLo);
    this.engineEqLo.connect(this.engineEqMid);
    this.engineEqMid.connect(this.engineEqHi);
    this.engineEqHi.connect(out);
    // the exhaust tap is low-passed (420 Hz) before it gets here, so only its sub shelf matters
    this.exhaustEqLo = ctx.createBiquadFilter();
    this.exhaustEqLo.type = 'lowshelf';
    this.exhaustEqLo.frequency.value = SPATIAL_CAL.engineLowHz;
    this.exhaustEqLo.gain.value = cabHrtf ? SPATIAL_CAL.eq.exterior.lo : 0;
    this.exhaustPan.connect(this.exhaustEqLo);
    this.exhaustEqLo.connect(this.outsideBus);
    this.exhaustIn = this.exhaustPan;
    this.hrtfNear = hrtf;
    this.engineTrim = model === 'off' ? 1 : SPATIAL_CAL.eq.exterior.trim;

    // ---- four tyre contact patches: the one scrub source, split by per-wheel weight ----
    this.wheelsIn = ctx.createGain();
    this.wheelsIn.gain.value = 1;
    this.wheelEq = ctx.createBiquadFilter();
    this.wheelEq.type = 'highshelf';
    this.wheelEq.frequency.value = SPATIAL_CAL.engineShelfHz;
    this.wheelEq.gain.value = hrtf ? SPATIAL_CAL.wheelShelfDb : 0;
    this.wheelsIn.connect(this.wheelEq);
    for (let i = 0; i < 4; i++) {
      const g = ctx.createGain();
      g.gain.value = 0.25;
      const p = ctx.createPanner();
      configurePanner(p, hrtf ? 'HRTF' : 'equalpower', SPATIAL_NEAR);
      this.wheelEq.connect(g);
      g.connect(p);
      p.connect(this.outsideBus);
      this.wheelGain.push(g);
      this.wheelPan.push(p);
    }

    // ---- crowd: four far panners on a ring, one delay each so the copies do not correlate ----
    this.crowdIn = ctx.createGain();
    this.crowdIn.gain.value = 1;
    this.crowdInGain = ctx.createGain();
    this.crowdInGain.gain.value = SPATIAL_CAL.crowdTrim;
    this.crowdTrim = SPATIAL_CAL.crowdTrim;
    this.crowdIn.connect(this.crowdInGain);
    for (let i = 0; i < 4; i++) {
      const d = ctx.createDelay(0.05);
      d.delayTime.value = SPATIAL_POS.crowdDelays[i];
      const p = ctx.createPanner();
      // equal-power: the crowd is a diffuse far field, the azimuths do the work and the HRTF
      // kernel would only cost 4 x 1.5 ms/audio-second for a direction nobody can localise.
      configurePanner(p, 'equalpower', SPATIAL_CROWD);
      this.crowdInGain.connect(d);
      d.connect(p);
      p.connect(this.outsideBus);
      this.crowdDelay.push(d);
      this.crowdPan.push(p);
    }

    // ---- the crush-car pool: 2 pre-allocated positional slots, round-robin ----
    // EQUAL-POWER, not HRTF: a crush is a broadband crunch whose character IS its top end, and the
    // HRTF kernel would take 4-8 dB off it above 2 kHz; the azimuth (which is the cue that says
    // WHERE the wreck was) is identical either way. 0 extra nodes, no EQ to undo.
    for (let i = 0; i < 2; i++) {
      const p = ctx.createPanner();
      configurePanner(p, 'equalpower', SPATIAL_NEAR);
      p.connect(this.outsideBus);
      this.pool.push(p);
      this.poolUntil.push(0);
    }

    // ---- initial geometry: the truck at the origin, the camera wherever it is ----
    this.initPositions();
    this.builtNodes = counter ? Math.max(0, counter.nodes - before) : 0;
  }

  // ------------------------------------------------------------------ public API ---

  /** Nodes this layer created: the build-time constant plus the pooled peer panner once a net
   *  race has positioned the other truck (see ensurePeerPanner). */
  get nodes(): number { return this.builtNodes + this.peerPanNodes; }

  /** Nodes the pooled peer panner is holding (0 until a peer has been positioned). */
  get peerNodes(): number { return this.peerPanNodes; }

  /** Which panning models are live ('HRTF' | 'equalpower' | 'mixed') — for the debug read-out. */
  get panningModel(): string { return String(this.engineIn.panningModel); }

  /**
   * Per-wheel tyre-churn weights (0..1, they are normalised here so the four panners together
   * carry exactly what the single scrub bus carried before). Called every frame by audio.update()
   * with plain numbers; the AudioParams are only written on the 15 Hz source tick.
   */
  setWheelWeights(w0: number, w1: number, w2: number, w3: number): void {
    this.wheelW[0] = w0 > 0 ? w0 : 0;
    this.wheelW[1] = w1 > 0 ? w1 : 0;
    this.wheelW[2] = w2 > 0 ? w2 : 0;
    this.wheelW[3] = w3 > 0 ? w3 : 0;
  }

  /**
   * An explicit listener pose — for the offline harness and any caller with no camera (the live
   * path reads `__MJ.camera` instead). Same coordinate convention as the camera: forward is the
   * direction it looks, up is the head's up.
   */
  setListenerPose(
    px: number, py: number, pz: number,
    fx: number, fy: number, fz: number,
    ux: number, uy: number, uz: number,
  ): void {
    this.lx = px; this.ly = py; this.lz = pz;
    this.fx = fx; this.fy = fy; this.fz = fz;
    this.ux = ux; this.uy = uy; this.uz = uz;
    this.poseSource = 'explicit';
  }

  /**
   * The VR cabin switch: attenuates and dulls everything outside the fibreglass body. Idempotent
   * and cheap (two AudioParam ramps), so the 4 Hz poll in audio.update() can call it every tick.
   */
  setVr(on: boolean, rampSec = 0.12): void {
    const on2 = !!on;
    if (on2 === this.vr) return;
    this.vr = on2;
    this.applyOutside(rampSec);
  }

  /**
   * The outside stage's two params — the VR cabin AND the replay shot both write them, so they
   * are composed here in ONE place (a shot never undoes the cabin, a cabin change never undoes
   * the shot). Flat + no shot is unity and a 0 dB shelf: bit-exact transparent.
   */
  private applyOutside(rampSec: number): void {
    const s = this.shot;
    const g = (this.vr ? VR_MIX.outsideGain : VR_MIX.flatGain) * (s ? s.outside : 1);
    const db = (this.vr ? VR_MIX.outsideShelfDb : VR_MIX.flatShelfDb) + (s ? s.outsideDb : 0);
    const t = this.ctx.currentTime;
    const tc = Math.max(0.005, rampSec / 3);
    try {
      this.outsideBus.gain.cancelScheduledValues(t);
      this.outsideBus.gain.setTargetAtTime(g, t, tc);
      this.outsideShelf.gain.cancelScheduledValues(t);
      this.outsideShelf.gain.setTargetAtTime(db, t, tc);
    } catch {
      this.outsideBus.gain.value = g;
      this.outsideShelf.gain.value = db;
    }
  }

  /**
   * Lock / unlock the listener to the pose `setListenerPose()` was handed.
   *
   * Live the listener IS the game camera (read from `__MJ.camera` every frame — see readCamera).
   * During a REPLAY the lens is not the game camera at all: it is the shot's own lens, so main.ts
   * pushes the shot's pose per frame and locks this. Unlocking puts the listener straight back on
   * the game camera with nothing to unwind (the pose is read again on the very next frame).
   */
  setListenerLock(on: boolean): void {
    this.poseLocked = !!on;
    if (this.poseLocked) this.poseSource = 'replay';
  }

  /** True while the listener is following the replay camera. */
  get listenerLocked(): boolean { return this.poseLocked; }

  /**
   * THE REPLAY SHOT'S MIX — called ON A CUT (a shot change), never per frame.
   *
   * `null` restores the live mix exactly: the shot's multipliers all return to 1, the engine
   * path's biquads go back to the camera mix's own kernel correction, the outside stage goes
   * back to the cabin/VR state, the crowd delays go back to 0/5/11/17 ms and the listener goes
   * back to `__MJ.camera`. Every value is a ramp, so a cut never clicks.
   */
  setReplayShot(shot: ReplayCamMode | null, rampSec = 0.16): void {
    const prof = shot ? REPLAY_SHOT_MIX[shot] : null;
    if (prof === this.shot) return;
    this.shot = prof;
    this.shotName = shot || '';
    this.shotChanges++;
    this.wheelMul = prof ? prof.wheel : 1;
    this.crowdMul = prof ? prof.crowd : 1;
    this.wheelDbAdd = prof ? prof.wheelDb : 0;
    const t = this.ctx.currentTime;
    const tc = Math.max(0.005, rampSec / 3);
    const set = (param: AudioParam, v: number): void => {
      if (!Number.isFinite(v)) return;
      try {
        if (rampSec > 0) param.setTargetAtTime(v, t, tc);
        else param.setValueAtTime(v, t);
      } catch { param.value = v; }
    };
    // the tyre shelf (a shared highshelf on the wheel bus) and the crowd trim
    set(this.wheelEq.gain, (this.hrtfNear ? SPATIAL_CAL.wheelShelfDb : 0) + this.wheelDbAdd);
    this.crowdTrim = SPATIAL_CAL.crowdTrim * this.crowdMul;
    set(this.crowdInGain.gain, this.crowdTrim);
    // the four crowd copies: the shot's extra delay is the distance of the stands from this mic
    const extraMs = prof ? prof.crowdDelayMs : 0;
    for (let i = 0; i < this.crowdDelay.length; i++) {
      set(this.crowdDelay[i].delayTime, SPATIAL_POS.crowdDelays[i] + extraMs / 1000);
    }
    // the engine path's three biquads + the exhaust sub shelf (the camera mix's correction PLUS
    // this shot's deltas), and the outside stage
    this.setEngineEq(this.eqKind, rampSec);
    this.applyOutside(rampSec);
    // the wheel gains are written on the 15 Hz source tick — nudge it so a cut lands immediately
    this.nextSourceAt = 0;
  }

  /** Which shot profile is on the graph ('' = live). */
  get replayShotName(): string { return this.shotName; }

  /** True while the VR cabin stage is engaged. */
  get cabin(): boolean { return this.vr; }

  /**
   * The engine branch trim for a camera mix (multiplies CAM_MIX[kind].engine in applyCamera).
   * Keyed on the ENGINE panner's model: 'cab' keeps HRTF for the engine and the exhaust and only
   * drops it for the tyres, so the trim applies there too and only `off` is un-trimmed.
   */
  engineTrimFor(kind: 'exterior' | 'interior'): number {
    return this.model === 'off' ? 1 : SPATIAL_CAL.eq[kind].trim;
  }

  /**
   * Apply the engine path's correction for a camera mix: the low shelf, mid peak and high shelf
   * that undo the HRTF kernel's own colouration at the place that mix puts the engine (see
   * SPATIAL_CAL.eq). Called from applyCamera on a camera change / VR toggle — never per frame:
   * three AudioParam ramps and no allocation.
   */
  setEngineEq(kind: 'exterior' | 'interior', rampSec = 0): void {
    const c = SPATIAL_CAL.eq[kind];
    const on = this.model !== 'off';
    // the replay shot's own tone is a DELTA on the kernel correction (see REPLAY_SHOT_MIX): with
    // no shot on, these are the measured live numbers exactly
    const s = this.shot;
    const dLo = s ? s.eqLo : 0, dMid = s ? s.eqMid : 0, dHi = s ? s.eqHi : 0;
    const t = this.ctx.currentTime;
    const tc = Math.max(0.005, rampSec / 3);
    const set = (param: AudioParam, v: number): void => {
      if (!Number.isFinite(v)) return;
      try {
        if (rampSec > 0) param.setTargetAtTime(v, t, tc);
        else param.setValueAtTime(v, t);
      } catch { param.value = v; }
    };
    set(this.engineEqLo.gain, on ? c.lo + dLo : 0);
    set(this.engineEqMid.gain, on ? c.mid + dMid : 0);
    set(this.engineEqHi.gain, on ? c.hi + dHi : 0);
    set(this.exhaustEqLo.gain, on ? c.lo + dLo : 0);
    this.eqKind = kind;
    // the peer's panner is an HRTF path too, so it carries the SAME per-mix correction block
    this.applyPeerEq(rampSec);
  }

  /** Which mix's engine correction is live ('exterior' | 'interior') — debug only. */
  get engineEqKind(): string { return this.eqKind; }

  /**
   * THE OTHER TRUCK'S POSITION (net race) — the one thing the flat mix could never say.
   *
   * The peer's engine voice used to land on `outsideIn`, a plain GainNode: dead centre, no HRTF,
   * no inter-aural time difference, and none of the per-camera-mix compensation your own engine
   * gets. In headphones (and in VR, where the listener IS the head) that is a centred, slightly
   * brighter double of your own engine instead of a truck somewhere on the dirt where its ghost
   * is drawn. This places ONE POOLED HRTF panner for it; the AudioParams are written on the 15 Hz
   * source tick with the rest of the positional graph, never per frame.
   */
  setPeerPose(x: number, y: number, z: number): void {
    this.peerX = x; this.peerY = y; this.peerZ = z;
    this.peerSeen = true;
  }

  /** The pooled peer panner, or null while no peer has ever been positioned. */
  get peerIn(): PannerNode | null { return this.peerPan; }

  /**
   * Build the peer truck's panner the first time a position arrives, and keep it.
   *
   * 4 nodes: one HRTF PannerNode (SPATIAL_PEER — direction only) and the same three biquads your
   * own engine path passes through (SPATIAL_CAL.eq: low shelf, mid peak, high shelf — the inverse
   * of the kernel's colouration for whichever camera mix is live), into the OUTSIDE stage, which
   * is where the peer voice already went (the other truck is outside your fibreglass body, so the
   * VR cabin stage still attenuates it). Idempotent: the same node for the life of the graph, so
   * a net round, a rematch or ten of them add nothing after the first.
   */
  ensurePeerPanner(): PannerNode | null {
    if (this.peerPan) return this.peerPan;
    try {
      const before = this.counter ? this.counter.nodes : 0;
      const p = this.ctx.createPanner();
      configurePanner(p, this.hrtfNear ? 'HRTF' : 'equalpower', SPATIAL_PEER);
      const lo = this.ctx.createBiquadFilter();
      lo.type = 'lowshelf';
      lo.frequency.value = SPATIAL_CAL.engineLowHz;
      lo.gain.value = 0;
      const mid = this.ctx.createBiquadFilter();
      mid.type = 'peaking';
      mid.frequency.value = SPATIAL_CAL.engineMidHz;
      mid.Q.value = 1.1;
      mid.gain.value = 0;
      const hi = this.ctx.createBiquadFilter();
      hi.type = 'highshelf';
      hi.frequency.value = SPATIAL_CAL.engineShelfHz;
      hi.gain.value = 0;
      p.connect(lo);
      lo.connect(mid);
      mid.connect(hi);
      hi.connect(this.outsideBus);
      this.peerPan = p;
      this.peerEqLo = lo;
      this.peerEqMid = mid;
      this.peerEqHi = hi;
      this.peerPanNodes = this.counter ? Math.max(0, this.counter.nodes - before) : 4;
      setPannerPos(p, this.peerX, this.peerY, this.peerZ, this.hasPannerParams);
      this.applyPeerEq(0);
      return p;
    } catch (e) {
      console.warn('[audio] could not build the peer panner', e);
      return null;
    }
  }

  /** Write the peer path's kernel correction for the live camera mix (see SPATIAL_CAL.eq). */
  private applyPeerEq(rampSec: number): void {
    const c = SPATIAL_CAL.eq[this.eqKind];
    const on = this.model !== 'off';
    const t = this.ctx.currentTime;
    const tc = Math.max(0.005, rampSec / 3);
    const set = (param: AudioParam | undefined, v: number): void => {
      if (!param || !Number.isFinite(v)) return;
      try {
        if (rampSec > 0) param.setTargetAtTime(v, t, tc);
        else param.setValueAtTime(v, t);
      } catch { param.value = v; }
    };
    if (!this.peerEqLo || !this.peerEqMid || !this.peerEqHi) return;
    set(this.peerEqLo.gain, on ? c.lo : 0);
    set(this.peerEqMid.gain, on ? c.mid : 0);
    set(this.peerEqHi.gain, on ? c.hi : 0);
  }

  /**
   * Claim a positional slot for a one-shot at (x, y, z): the caller connects the voice's gain node
   * to the returned panner and disposes it when the voice ends. The panner itself is pre-allocated
   * and never replaced — the position is a param write, which is why a crush can never allocate a
   * node mid-drive. Returns null before the graph exists.
   */
  at(x: number, y: number, z: number, seconds: number): PannerNode | null {
    const t = this.ctx.currentTime;
    let slot = -1;
    let soonest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.pool.length; i++) {
      if (this.poolUntil[i] <= t) { slot = i; break; }
      if (this.poolUntil[i] < soonest) { soonest = this.poolUntil[i]; slot = i; }
    }
    if (slot < 0) return null;
    const p = this.pool[slot];
    setPannerPos(p, x, y, z, this.hasPannerParams);
    this.poolUntil[slot] = t + Math.max(0.05, seconds);
    this.poolFired++;
    this.lastPoolX = x; this.lastPoolY = y; this.lastPoolZ = z;
    // the panner's distance gain is now the only level cue for this voice: report the makeup the
    // caller needs (the HRTF kernel's own loss)
    return p;
  }

  /**
   * The make-up a pool voice needs so a positional one-shot is as loud as the flat one was: an
   * equal-power panner is 3.01 dB down on a direct connection (pi/4 per channel).
   */
  get poolTrim(): number { return 1.413; }

  /**
   * Per-frame: read the camera (the head, in VR) into the listener, and on the 15 Hz source tick
   * move the engine / exhaust / tyres / crowd ring. No allocation, no node creation.
   */
  update(t: number, dt: number): void {
    this.frames++;
    this.readCamera(t);
    this.writeListener();
    if (t >= this.nextSourceAt) {
      this.nextSourceAt = t + SOURCE_PERIOD_S;
      this.updateSources(t, dt);
    }
  }

  /** Everything the checks read. Allocates — never called from the frame path. */
  debug(): SpatialDebug {
    const en = this.geo(this.engX, this.engY, this.engZ);
    const ex = this.geo(this.exhX, this.exhY, this.exhZ);
    const wheels: Array<{ x: number; y: number; z: number; azDeg: number; elDeg: number; dist: number; w: number }> = [];
    for (let i = 0; i < 4; i++) {
      const g = this.geo(this.wheelPos[i * 3], this.wheelPos[i * 3 + 1], this.wheelPos[i * 3 + 2]);
      wheels.push({
        x: +this.wheelPos[i * 3].toFixed(3), y: +this.wheelPos[i * 3 + 1].toFixed(3), z: +this.wheelPos[i * 3 + 2].toFixed(3),
        azDeg: +g.az.toFixed(2), elDeg: +g.el.toFixed(2), dist: +g.d.toFixed(3),
        w: +this.wheelWLast[i].toFixed(3),
      });
    }
    const azs: number[] = [];
    for (let i = 0; i < this.crowdPan.length; i++) {
      const g = this.geo(this.crowdPos[i * 3], this.crowdPos[i * 3 + 1], this.crowdPos[i * 3 + 2]);
      azs.push(+g.az.toFixed(1));
    }
    const lp = this.geo(this.lastPoolX, this.lastPoolY, this.lastPoolZ);
    const pe = this.geo(this.peerX, this.peerY, this.peerZ);
    return {
      built: true,
      model: this.model,
      nodes: this.builtNodes,
      vr: this.vr,
      listener: {
        x: +this.lx.toFixed(3), y: +this.ly.toFixed(3), z: +this.lz.toFixed(3),
        fx: +this.fx.toFixed(3), fy: +this.fy.toFixed(3), fz: +this.fz.toFixed(3),
        ux: +this.ux.toFixed(3), uy: +this.uy.toFixed(3), uz: +this.uz.toFixed(3),
        source: this.poseSource,
      },
      engine: { x: +this.engX.toFixed(3), y: +this.engY.toFixed(3), z: +this.engZ.toFixed(3), azDeg: +en.az.toFixed(2), elDeg: +en.el.toFixed(2), dist: +en.d.toFixed(3), gain: +distanceGain(en.d, SPATIAL_NEAR).toFixed(4) },
      exhaust: { x: +this.exhX.toFixed(3), y: +this.exhY.toFixed(3), z: +this.exhZ.toFixed(3), azDeg: +ex.az.toFixed(2), elDeg: +ex.el.toFixed(2), dist: +ex.d.toFixed(3), gain: +distanceGain(ex.d, SPATIAL_NEAR).toFixed(4) },
      wheels,
      crowd: { azimuths: azs, gain: +distanceGain(SPATIAL_POS.crowdR, SPATIAL_CROWD).toFixed(4), trim: +this.crowdTrim.toFixed(3) },
      peer: {
        built: !!this.peerPan,
        x: +this.peerX.toFixed(3), y: +this.peerY.toFixed(3), z: +this.peerZ.toFixed(3),
        azDeg: +pe.az.toFixed(2), elDeg: +pe.el.toFixed(2), dist: +pe.d.toFixed(3),
        gain: +distanceGain(pe.d, SPATIAL_PEER).toFixed(4),
        nodes: this.peerPanNodes,
      },
      pool: { slots: this.pool.length, fired: this.poolFired, last: { x: +this.lastPoolX.toFixed(2), y: +this.lastPoolY.toFixed(2), z: +this.lastPoolZ.toFixed(2), azDeg: +lp.az.toFixed(2), elDeg: +lp.el.toFixed(2), dist: +lp.d.toFixed(2) } },
      outside: { gain: +this.outsideBus.gain.value.toFixed(4), shelfDb: +this.outsideShelf.gain.value.toFixed(2), shelfHz: this.outsideShelf.frequency.value },
      replay: {
        shot: this.shotName,
        listenerLocked: this.poseLocked,
        changes: this.shotChanges,
        engineEqDb: [
          +this.engineEqLo.gain.value.toFixed(2),
          +this.engineEqMid.gain.value.toFixed(2),
          +this.engineEqHi.gain.value.toFixed(2),
        ],
        exhaustEqDb: +this.exhaustEqLo.gain.value.toFixed(2),
        wheelShelfDb: +this.wheelEq.gain.value.toFixed(2),
        wheelTrim: +(SPATIAL_CAL.wheelTrim * this.wheelMul).toFixed(3),
        crowdTrim: +this.crowdTrim.toFixed(3),
        crowdDelayMs: [
          +(this.crowdDelay[0].delayTime.value * 1000).toFixed(1),
          +(this.crowdDelay[1].delayTime.value * 1000).toFixed(1),
          +(this.crowdDelay[2].delayTime.value * 1000).toFixed(1),
          +(this.crowdDelay[3].delayTime.value * 1000).toFixed(1),
        ],
      },
      ticks: { frames: this.frames, sources: this.sourceTicks, listener: this.listenerTicks },
    };
  }

  // ------------------------------------------------------------------ internals ---

  /** Geometry of a world point relative to the listener, in the listener's frame. */
  private geo(x: number, y: number, z: number): { az: number; el: number; d: number } {
    const dx = x - this.lx, dy = y - this.ly, dz = z - this.lz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return {
      az: azimuthDeg(dx, dy, dz, this.fx, this.fy, this.fz, this.ux, this.uy, this.uz),
      el: elevationDeg(dx, dy, dz, this.fx, this.fy, this.fz, this.ux, this.uy, this.uz),
      d,
    };
  }

  /** The truck at the origin, the engine and exhaust in its frame, the camera at the eye. */
  private initPositions(): void {
    this.engX = SPATIAL_POS.engine.x;
    this.engY = SPATIAL_POS.engine.y;
    this.engZ = SPATIAL_POS.engine.z;
    this.exhX = SPATIAL_POS.exhaust.x;
    this.exhY = SPATIAL_POS.exhaust.y;
    this.exhZ = SPATIAL_POS.exhaust.z;
    setPannerPos(this.engineIn, this.engX, this.engY, this.engZ, this.hasPannerParams);
    setPannerPos(this.exhaustPan, this.exhX, this.exhY, this.exhZ, this.hasPannerParams);
    // the four wheels at the truck's own track/wheelbase until Jolt says otherwise
    const halfTrack = TRUCK.track / 2;
    const halfBase = TRUCK.wheelbase / 2;
    const drop = SPATIAL_POS.wheelDrop * TRUCK.wheelRadius;
    const xs = [halfTrack, -halfTrack, halfTrack, -halfTrack];      // FL, FR, BL, BR (+X is LEFT)
    const zs = [halfBase, halfBase, -halfBase, -halfBase];
    for (let i = 0; i < 4; i++) {
      this.wheelPos[i * 3] = xs[i];
      this.wheelPos[i * 3 + 1] = TRUCK.wheelRadius - drop;
      this.wheelPos[i * 3 + 2] = zs[i];
      setPannerPos(this.wheelPan[i], xs[i], TRUCK.wheelRadius - drop, zs[i], this.hasPannerParams);
    }
    this.placeCrowdRing();
  }

  /**
   * Read the game camera into the listener pose. Flat the camera is parentless, so its position
   * and quaternion ARE the world pose and the axes come straight out of the quaternion (no matrix
   * work at all). In VR it is a child of the rig's yaw group, and three has just written the
   * headset's pose into it — `updateWorldMatrix(true, false)` composes rig x yaw x head, two
   * matrix multiplies, and the listener becomes head-tracked with no xr.ts hook.
   */
  private readCamera(t: number): void {
    if (!this.cam || t >= this.checkedAt) {
      this.checkedAt = t + 1;
      const mj = typeof window === 'undefined' ? null : (window as any).__MJ;
      this.mj = mj || null;
      this.cam = mj && mj.camera ? mj.camera : null;
      this.truck = mj && mj.truck ? mj.truck : null;
    }
    // A REPLAY: the lens is the shot's own camera, not the game camera. main.ts pushes the shot's
    // pose through setListenerPose() and locks it here, so the placement really is where the shot
    // stands — the truck/source handles above are still refreshed (the sources still follow the
    // replayed truck, which is a child of `__MJ.truck`).
    if (this.poseLocked) { this.poseSource = 'replay'; return; }
    const cam = this.cam;
    if (!cam) return;                          // no game (offline harness): keep the explicit pose
    if (cam.parent === null || cam.parent === undefined) {
      const p = cam.position;
      const q = cam.quaternion;
      const x = q.x, y = q.y, z = q.z, w = q.w;
      this.lx = p.x; this.ly = p.y; this.lz = p.z;
      // forward = -(third column of the rotation matrix), up = second column
      this.fx = -(2 * (x * z + w * y));
      this.fy = -(2 * (y * z - w * x));
      this.fz = -(1 - 2 * (x * x + y * y));
      this.ux = 2 * (x * y - w * z);
      this.uy = 1 - 2 * (x * x + z * z);
      this.uz = 2 * (y * z + w * x);
      this.poseSource = 'camera';
      return;
    }
    try {
      cam.updateWorldMatrix(true, false);
    } catch { return; }
    const e = cam.matrixWorld.elements;
    this.lx = e[12]; this.ly = e[13]; this.lz = e[14];
    this.fx = -e[8]; this.fy = -e[9]; this.fz = -e[10];
    this.ux = e[4]; this.uy = e[5]; this.uz = e[6];
    this.poseSource = 'cameraWorld';
  }

  /** Push the listener pose into the Web Audio listener (AudioParams, or the legacy setters). */
  private writeListener(): void {
    const L: any = this.listener;
    if (this.hasListenerParams) {
      L.positionX.value = this.lx; L.positionY.value = this.ly; L.positionZ.value = this.lz;
      L.forwardX.value = this.fx; L.forwardY.value = this.fy; L.forwardZ.value = this.fz;
      L.upX.value = this.ux; L.upY.value = this.uy; L.upZ.value = this.uz;
    } else if (typeof L.setPosition === 'function') {
      L.setPosition(this.lx, this.ly, this.lz);
      L.setOrientation(this.fx, this.fy, this.fz, this.ux, this.uy, this.uz);
    }
    this.listenerTicks++;
  }

  /**
   * The 15 Hz source tick: move the engine and the exhaust with the truck, the four tyres at their
   * Jolt hubs, the crowd ring around the listener, and write the wheel weights.
   */
  private updateSources(t: number, dt: number): void {
    this.sourceTicks++;
    const truck = this.truck;
    const root = truck && truck.root ? truck.root : null;
    let qx = 0, qy = 0, qz = 0, qw = 1;
    let tx = 0, ty = 0, tz = 0;
    if (root && root.quaternion && root.position) {
      const q = root.quaternion, p = root.position;
      qx = q.x; qy = q.y; qz = q.z; qw = q.w;
      tx = p.x; ty = p.y; tz = p.z;
      this.truckSeen = true;
    } else {
      this.truckSeen = false;
    }
    // rotate the truck-frame offsets into the world (scalars only: no vector is constructed)
    this.toWorld(qx, qy, qz, qw, tx, ty, tz, SPATIAL_POS.engine.x, SPATIAL_POS.engine.y, SPATIAL_POS.engine.z);
    this.engX = this._px; this.engY = this._py; this.engZ = this._pz;
    setPannerPos(this.engineIn, this.engX, this.engY, this.engZ, this.hasPannerParams);
    this.toWorld(qx, qy, qz, qw, tx, ty, tz, SPATIAL_POS.exhaust.x, SPATIAL_POS.exhaust.y, SPATIAL_POS.exhaust.z);
    this.exhX = this._px; this.exhY = this._py; this.exhZ = this._pz;
    setPannerPos(this.exhaustPan, this.exhX, this.exhY, this.exhZ, this.hasPannerParams);

    // ---- the four contact patches: the Jolt hub positions, dropped to the dirt ----
    const worlds = truck ? truck.wheelWorlds : null;
    const drop = SPATIAL_POS.wheelDrop * TRUCK.wheelRadius;
    let sum = 0;
    for (let i = 0; i < 4; i++) sum += this.wheelW[i];
    if (!(sum > 0)) sum = 1;
    const tc = 0.05;
    for (let i = 0; i < 4; i++) {
      const w = worlds && worlds[i] ? worlds[i] : null;
      if (w) {
        this.wheelPos[i * 3] = w.x;
        this.wheelPos[i * 3 + 1] = w.y - drop;
        this.wheelPos[i * 3 + 2] = w.z;
      }
      setPannerPos(this.wheelPan[i], this.wheelPos[i * 3], this.wheelPos[i * 3 + 1], this.wheelPos[i * 3 + 2], this.hasPannerParams);
      // the four gains normalise to 1 in total: the same energy the single scrub bus carried
      const wn = this.wheelW[i] / sum;
      this.wheelWLast[i] = wn;
      // ...x the replay shot's tyre trim (1 live)
      const g = Math.max(0, wn) * SPATIAL_CAL.wheelTrim * this.wheelMul;
      this.wheelGain[i].gain.setTargetAtTime(g, t, tc);
    }

    // ---- the other truck (net race): the pooled panner, on the same 15 Hz tick ----
    if (this.peerPan && this.peerSeen) {
      setPannerPos(this.peerPan, this.peerX, this.peerY, this.peerZ, this.hasPannerParams);
    }

    this.placeCrowdRing();
  }

  /** Rotate a truck-frame offset into world space (three's Vector3.applyQuaternion, in scalars). */
  private toWorld(
    qx: number, qy: number, qz: number, qw: number,
    tx: number, ty: number, tz: number,
    lx: number, ly: number, lz: number,
  ): void {
    const ix = qw * lx + qy * lz - qz * ly;
    const iy = qw * ly + qz * lx - qx * lz;
    const iz = qw * lz + qx * ly - qy * lx;
    const iw = -qx * lx - qy * ly - qz * lz;
    this._px = tx + ix * qw + iw * -qx + iy * -qz - iz * -qy;
    this._py = ty + iy * qw + iw * -qy + iz * -qx - ix * -qz;
    this._pz = tz + iz * qw + iw * -qz + ix * -qy - iy * -qx;
  }

  /** The crowd ring: 26 m out on the world axes, centred on the listener, 4.5 m up. */
  private placeCrowdRing(): void {
    const r = SPATIAL_POS.crowdR;
    const y = SPATIAL_POS.crowdY;
    // world directions: +X, +Z, -X, -Z (the stands are on every side of the bowl)
    for (let i = 0; i < 4; i++) {
      const sx = i === 0 ? r : i === 2 ? -r : 0;
      const sz = i === 1 ? r : i === 3 ? -r : 0;
      const x = this.lx + sx, yy = this.ly + y, z = this.lz + sz;
      this.crowdPos[i * 3] = x;
      this.crowdPos[i * 3 + 1] = yy;
      this.crowdPos[i * 3 + 2] = z;
      setPannerPos(this.crowdPan[i], x, yy, z, this.hasPannerParams);
    }
  }

  private _px = 0;
  private _py = 0;
  private _pz = 0;
}

// ------------------------------------------------------------------ constants ---

/** Source-position update period: 15 Hz is plenty for a truck that moves 20 m/s. */
export const SOURCE_PERIOD_S = 1 / 15;


// ------------------------------------------------------------------ small helpers ---

function configurePanner(p: PannerNode, model: PanningModelType, spec: DistanceSpec): void {
  p.panningModel = model;
  p.distanceModel = 'inverse';
  p.refDistance = spec.ref;
  p.rolloffFactor = spec.roll;
  p.maxDistance = spec.max;
  p.coneInnerAngle = 360;
  p.coneOuterAngle = 360;
  p.coneOuterGain = 1;
}

function setPannerPos(p: PannerNode, x: number, y: number, z: number, hasParams: boolean): void {
  if (hasParams) {
    (p as any).positionX.value = x;
    (p as any).positionY.value = y;
    (p as any).positionZ.value = z;
  } else {
    (p as any).setPosition(x, y, z);
  }
}
