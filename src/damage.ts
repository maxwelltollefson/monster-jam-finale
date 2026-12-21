/**
 * damage.ts — mechanical wear and failure model.
 *
 * Six subsystems, each carrying a wear value 0..1 (0 = fresh, 1 = failed). Wear is NEVER random:
 * it is counted from physical events the truck actually did (a reverse slam, a limiter hit, a
 * corner stuffed into a ramp, a nose-down landing), each event adding a fixed, deterministic
 * amount scaled by the measured magnitude of that event. The same input sequence always produces
 * the same wear — that is what makes the probes reproducible.
 *
 *   ring    ring & pinion (rear axle / drivetrain)   repeated forward<->reverse slams, spin shock
 *   trans   transmission + clutch                    clutch-slipping launches, 1st-gear shock
 *   engine  engine                                   limiter hits, sustained over-rev / heat
 *   wheel   wheel / hub / unit bearing (per wheel)   stuffing one corner, landing hard on it
 *   tie     tie rod (front, per side)                 nose-down landings, obstacle hits at lock
 *   rear    rear axle (housing / bearings)            tail-down landings, reversing into things
 *
 * WHAT A FAILURE DOES (all of it through the physics levers src/truck.ts already has, so the
 * headless `__MJ.stepSim` path feels exactly like live play):
 *
 *   ring    rear axle free-wheels: the engine's torque ratio to the rear diff goes to 0, so the
 *           truck is front-wheel-drive only. It still drives, but thrust is limited by what the
 *           front tyres can put down, it cannot climb, and every gear whines.
 *   trans   the clutch slips: mClutchStrength drops to ~20 %, so the engine flares without the
 *           wheels following, and every shift takes ~4x as long (dead time in the middle of the
 *           run). At the far end of the range there is no drive at all.
 *   engine  it misfires: firing events are skipped (deterministic LCG, ~45 % of them at failure),
 *           torque falls ~30 %, the idle lurches, it backfires on lift-off and while running,
 *           and it will stall — the starter cranks it back after ~1.4 s.
 *   wheel   that hub collapses: the wheel's radius drops to ~0.24 (the corner of the truck drops
 *           onto the dirt), its grip and drive go to ~0, the visual wheel is thrown outboard and
 *           laid over, and the truck drags and pulls hard to that side.
 *   tie     the two front wheels FLOAT: each gets an independent wandering steer offset (±0.25 rad,
 *           slow random walk with occasional flops) and the driver's steering authority drops to
 *           35 %. The truck darts left and right with the wheels.
 *   rear    the rear axle hops: the rear diff's left/right torque split oscillates (3.5 Hz) and the
 *           rear tyres lose 35 % of their grip, so the truck wobbles and steps out.
 *
 * Cost: one `step()` per fixed physics step, O(1), no allocation (all state is fixed fields, the
 * snapshot is a reused struct owned by the caller).
 */

import { TRUCK } from './truck';

/** localStorage key for the ON/OFF switch (a SETTING, not tuning — see src/tuningUi.ts). */
export const DAMAGE_KEY = 'mj-damage-v1';

/**
 * ONE place for every constant in the model. Measured with `tools/` probes / the headless suite
 * described in the block comments: an abuser fails a part in ~6-12 hard events, and a clean lap
 * of Allegiant with a few jumps leaves every subsystem healthy (< 0.30).
 */
export const DAMAGE = {
  /** Stage boundaries. Below `worn` = healthy (no effect at all); `critical` = obviously hurt. */
  worn: 0.30,
  critical: 0.62,
  /** At or above this a subsystem has FAILED (the bit shows up in `failed()`). */
  failed: 1.0,

  // ---------------------------------------------------------------- ring & pinion ----
  // A "slam" is the drive torque reversing against the rolling direction: reverse selected while
  // the truck is still rolling forward (the R/S throw), or forward drive picked up while it is
  // still rolling backwards. Wear scales with how fast it was rolling and how hard the pedal was
  // down, so a 27 mph throw is far worse than a 9 mph one.
  ring: {
    slamSpeed: 3.6,       // m/s (8 mph) — below this a direction change is not a shock
    slamThrottle: 0.30,   // |forward| the slam needs behind it
    slamSpeedRef: 8.0,    // m/s — wear doubles by here (2x cap)
    slamWear: 0.155,      // per slam at the reference speed (8 m/s), full throttle => ~12 slams at 18 mph,
                          // 5 at 27 mph (measured: 0.069 / 0.20 per slam)
    spinArm: 1.4,         // slip ratio that arms a spin-shock (a hard launch spinning the tyres up)
    spinDrop: 0.30,       // ...and the slip ratio it must hook back down to
    spinWindow: 0.35,     // s the arming survives
    spinMinThr: 0.80,     // pedal the shock needs behind it (measured: half-throttle cornering on
                          // loose dirt already spins a tyre up, so a 0.5 gate wore the ring in clean laps)
    spinWear: 0.045,      // per spin shock at the peak slip
    fxLo: 0.34,           // wear where the rear axle starts to go light
    powerCut: 0.22,       // fraction of crank torque a broken ring gear stops transmitting
  },

  // ---------------------------------------------------------------- transmission ----
  // Clutch heat: the pedal is down, the engine is at speed and the wheel speed says the clutch is
  // still slipping. A hard launch from rest (pedal stabbed while stationary in 1st) counts as an
  // event in its own right.
  trans: {
    launchThr: 0.85,      // pedal that counts as a launch stab
    launchFromThr: 0.25,  // ...from below this
    launchSpeed: 3.0,     // m/s — from at or below this road speed
    launchWear: 0.10,     // per full-throttle launch  => ~9 launches + slip heat fails it
    slipRpm: 2000,        // engine rpm above what the road speed allows = the plates are slipping
    slipRate: 0.030,      // wear per second of that slip (a launch spends ~0.3 s there)
    fxLo: 0.34,
    clutchFloor: 0.20,    // mClutchStrength multiplier at failure (55 -> 11 N·m per rad/s)
    shiftMax: 4.0,        // gear-switch / clutch-release dead time multiplier at failure
  },

  // ---------------------------------------------------------------- engine ----
  // Over-rev: every limiter hit (the fuel cut that bounces the rpm off 7000) adds wear, and
  // sitting above 6300 rpm at full throttle adds heat as well.
  engine: {
    hitWear: 0.0027,      // per limiter hit  => ~50 s of pinned-throttle air (measured 6 hits/s in
                          // the air, which is 138 hits and 22 s over 6300 rpm in 23 s of full throttle)
    revRpm: 6300,         // sustained over-rev starts here (just under the 7000 redline)
    loadThr: 0.85,        // ...at this pedal
    overrevRate: 0.0043,  // wear per second of sustained over-rev
    fxLo: 0.34,           // wear where the misfire starts
    powerCut: 0.22,       // fraction of mMaxTorque lost at failure (0.78 left)
    skipMax: 0.30,        // fraction of firing events skipped at failure (72 % of those fire weakly,
                          // so average power = 0.78 x (0.70 + 0.30 x 0.06) = 55 % of stock)
    idleDip: 320,         // rpm a skipped event takes off the crank (rougher idle)
    stallRate: 0.30,      // per second of idle at failure
    stallMin: 1.35,       // s the starter cranks before the engine catches
    backfireFrom: 0.70,   // engine ramp at which a lift-off backfires (loud pop cluster)
    bangFrom: 0.45,       // engine ramp at which it bangs on its own while running
    bangRate: 0.55,       // chance per second of that random bang at failure
  },

  // ---------------------------------------------------------------- wheel / hub ----
  // One corner taking the load on its own: the shaft speed at the bottom of the travel is the
  // impulse that corner actually saw. Landing hard on a corner and stuffing it into a ramp face
  // are the same physical event (a vertical spike on one wheel) — the classification only decides
  // which counter it lands in.
  wheel: {
    compSpeed: 2.2,       // m/s of shock shaft speed that starts counting (compression)
    refSpeed: 4.0,        // m/s of shaft speed = one "full" hit (it SATURATES: see dropRef)
    shockDead: 0.75,      // shockMag under this is ordinary rut/bank driving, not a hit: measured
                          // 77 corner "hits" in 30 s of moderate driving at 0.45, 45 at 0.62, 19 at 0.75
    shockGain: 0.8,       // how much of the (de- deadbanded) shaft spike counts
    minMag: 0.12,         // below this a touchdown counts for nothing at all
    // Jolt's damper velocity clamps at 6 m/s, so once a corner bottoms out a 2 m drop and a 4 m
    // drop both read 5.9 m/s (measured). The DROP SPEED is what tells a kerb from a car-crushing
    // hit: it is the most negative body vy in the last `vyWindow` s before the corner loads.
    dropFloor: 2.5,       // m/s — ~0.3 m drop; below this a touchdown is just suspension travel
    dropRef: 6.5,         // m/s — ~2.2 m drop = one "full" hit (3 m reads 0.8, 4 m 0.98)
    vyWindow: 0.22,       // s the touchdown speed stays armed
    wearPerHit: 0.10,     // per full-magnitude hit  => fails at ~8-9 hard hits on one corner
    maxMag: 2.0,          // cap on one hit's magnitude
    bottomZone: 0.10,     // m above suspMin that counts as bottomed
    bottomBonus: 1.35,    // a fully bottomed hit is this much worse than a half-travel one
    loadFloor: 0.55,      // contact blend the corner must carry to count
    deepLen: 0.45,        // m of suspension travel under which a corner counts as "carrying" the truck
    cooldown: 0.22,       // s between counted hits on one corner
    shareSolo: 1.30,      // share of the hit when ONE corner carries the truck (the ramp-face stuff)
    share2: 0.34,         // share of the hit when two corners carry it (measured: a 3 m drop at
                          // 30 deg roll puts 0.13 on each loaded corner, 0.045 on the other two)
    share4: 0.20,         // share of the hit when the whole truck lands flat on all four (measured:
                          // 4 easy 1.5 m jumps on flat dirt = 0.09 per wheel, not 0.31)
    latSlipRate: 0.02,    // wear per second of a loaded corner being dragged sideways
    latSlipMin: 0.55,     // slip ratio
    latSpeed: 3.0,        // m/s of body lateral speed for the drag above (25 mph cornering is not a drag)
    fxLo: 0.34,
    collapseRadius: 0.15, // radius multiplier of a fallen wheel (0.838 -> 0.13 m)
    collapseTravel: 0.40, // suspension travel multiplier of the collapsed corner (0.62 -> 0.25 m):
                          // with the hub this short the chassis corner sits ~0.7 m lower than the
                          // other three and the truck visibly leans onto the dirt there
    lostGrip: 0.12,       // grip multiplier of a fallen wheel
    dragK: 1800,          // N per m/s of corner slip (bare hub dragging in the dirt)
    dragCap: 9000,        // N cap on that drag force
  },

  // ---------------------------------------------------------------- tie rod ----
  // Nose-down landings: a front corner bottoming while the body is pitched nose-down.
  // Obstacle hits at lock: a sudden lateral acceleration while the wheel is at full lock.
  // 4WS slams: a steer-mode change or a bang-bang steering reversal at speed.
  tie: {
    noseDrop: 0.06,       // -sin(pitch) that counts as nose-down (3.4 deg)
    noseWear: 0.17,       // per nose-down front hit at full magnitude  => ~8 landings
    lockAngle: 0.30,      // rad of steer angle that counts as "at lock"
    latAccel: 9.0,        // m/s² lateral acceleration step that counts as an obstacle hit
    latAccelRef: 18.0,    // the value that counts as a full hit
    lockWear: 0.085,      // per obstacle hit at lock
    modeSwapSpeed: 5.0,   // m/s at which a steer-mode change is a slam
    modeSwapWear: 0.055,  // per mode change at speed
    throwSpeed: 7.0,      // m/s at which a bang-bang steering reversal is a slam
    throwWear: 0.035,     // per reversal at speed
    fxLo: 0.34,
    authorityMin: 0.35,   // steering authority left at failure
    wanderMax: 0.25,      // rad of wander amplitude at failure (±14 deg)
    wanderRate: 1.9,      // rad/s the slow random walk can move a wheel
    flopEvery: 0.55,      // s between the chance of a flop (a fast swing to the other side)
  },

  // ---------------------------------------------------------------- rear axle ----
  // Tail-down landings (rear corners bottoming) and reversing into something solid.
  rear: {
    tailUp: 0.05,         // +sin(pitch) that counts as tail-down (2.9 deg)
    tailWear: 0.17,       // per tail-down rear hit at full magnitude  => ~7 landings
    revDecel: 14.0,       // m/s² of deceleration while reversing that counts as a shock
    revDecelRef: 28.0,    // the value that counts as a full hit
    revWear: 0.10,        // per reverse shock
    fxLo: 0.34,
    hopHz: 3.5,           // Hz the broken rear diff's torque split oscillates at
    hopSplit: 0.30,       // ± left/right split at failure (0.5 -> 0.20..0.80)
    gripLoss: 0.35,       // fraction of rear grip lost at failure
  },

  /** Bit per subsystem in `failed()`. */
  bits: { ring: 1, trans: 2, engine: 4, rear: 8, tieFL: 16, tieFR: 32, wheel: [64, 128, 256, 512] },
} as const;

// --------------------------------------------------------------------------- types ----

/**
 * The levers the truck reads every step. `src/damage.ts` writes them, `src/truck.ts` applies
 * them — that is the whole interface between the model and the physics.
 */
export interface TruckDamageHooks {
  /** 0..1 multiplier on the engine's max torque (1 = stock). */
  power: number;
  /** 0..1 per-step fuel gate: 0 = this firing event is skipped. */
  misfireGate: number;
  /** rpm to take off the crank on a skipped event (rough idle). */
  rpmDip: number;
  /** Engine stalled: no fuel and the crank is held down until `stallMin` elapses. */
  stalled: boolean;
  /** rad added to each wheel's steer angle (0 = stock). Tie-rod wander. */
  steerOffset: number[];
  /** 0..1 multiplier on the driver's steering command. */
  steerAuthority: number;
  /** 0..1 multiplier on the clutch's torque capacity. */
  clutchScale: number;
  /** Multiplier on the gear-switch / clutch-release dead time (1 = stock). */
  shiftScale: number;
  /** How much of the engine torque goes to the REAR axle (0.5 = stock 50/50). */
  rearTorqueRatio: number;
  /** Rear diff left/right split (0.5 = stock). */
  rearSplit: number;
  /** Per-wheel radius multiplier (1 = stock). A fallen wheel is a tiny radius. */
  radiusScale: number[];
  /** Per-wheel friction multiplier (1 = stock). */
  gripScale: number[];
  /** Per-wheel suspension travel multiplier (1 = stock): a collapsed corner cannot reach down. */
  travelScale: number[];
  /** Per-wheel drag in the dirt (0 = a rolling tyre, 1 = a bare hub ploughing): 0..1. */
  drag: number[];
  /** True once a wheel's visual must be thrown outboard and stopped spinning. */
  wheelLost: boolean[];
  // ---- audio / HUD only (never read by the physics) ----
  /** 0..1 gear whine / grind level (ring & pinion, transmission). */
  grind: number;
  /** 0..1 misfire level for the audio. */
  sputter: number;
  /** Backfire pops to fire on the audio this step (consumed once by the caller). */
  backfire: number;
}

/** The per-step snapshot the model reads. One instance, reused — never allocated per step. */
export interface DamageInput {
  dt: number;
  throttle: number;
  right: number;
  rpm: number;
  gear: number;
  fwdMps: number;
  latMps: number;
  speedMps: number;
  vy: number;
  /** sin(pitch): + = nose up, - = nose down. */
  fwdY: number;
  /** up-axis y: 1 upright, -1 on the roof. */
  upY: number;
  limiterCut: boolean;
  /** 0 = FWD, 1 = 4WS, 2 = CRAB. */
  steerMode: number;
  /** Raw suspension travel per wheel, m. */
  suspLen: number[];
  /** Filtered shock shaft speed per wheel, m/s (+ = compressing). */
  shaftVel: number[];
  /** Contact blend per wheel, 0..1. */
  loaded: number[];
  /** Tyre slip ratio per wheel: (omega*R - v) / max(3, |v|). */
  slip: number[];
  /** Actual steer angle per wheel, rad. */
  steer: number[];
  /** Clutch engagement, 0..1 (Jolt's GetClutchFriction; 0 = released for a shift). */
  clutch: number;
}

export function newDamageInput(): DamageInput {
  return {
    dt: 1 / 120, throttle: 0, right: 0, rpm: 0, gear: 1,
    fwdMps: 0, latMps: 0, speedMps: 0, vy: 0, fwdY: 0, upY: 1,
    limiterCut: false, steerMode: 0,
    suspLen: [0, 0, 0, 0], shaftVel: [0, 0, 0, 0], loaded: [0, 0, 0, 0],
    slip: [0, 0, 0, 0], steer: [0, 0, 0, 0], clutch: 1,
  };
}

export interface DamageState {
  enabled: boolean;
  /** 1 = failed (see DAMAGE.bits). */
  failed: number;
  wear: { ring: number; trans: number; engine: number; rear: number; wheel: number[]; tie: number[] };
  stage: { ring: string; trans: string; engine: string; rear: string; wheel: string[]; tie: string[] };
  worst: number;
  events: Record<string, number>;
  effects: {
    power: number; steerAuthority: number; clutchScale: number; shiftScale: number;
    rearTorqueRatio: number; rearSplit: number; radiusScale: number[]; gripScale: number[];
    travelScale: number[]; drag: number[]; grind: number; sputter: number;
  };
}

// --------------------------------------------------------------------------- helpers ----

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** Smooth 0..1 ramp between `lo` and `hi` (0 at or below lo, 1 at or above hi). */
function ramp(x: number, lo: number, hi: number): number {
  if (!(hi > lo)) return x >= hi ? 1 : 0;
  const t = clamp01((x - lo) / (hi - lo));
  return t * t * (3 - 2 * t);
}

/** Stage name from a wear value. */
export function stageOf(w: number): 'healthy' | 'worn' | 'critical' | 'failed' {
  if (w >= DAMAGE.failed) return 'failed';
  if (w >= DAMAGE.critical) return 'critical';
  if (w >= DAMAGE.worn) return 'worn';
  return 'healthy';
}

// --------------------------------------------------------------------------- model ----

export class DamageModel {
  /** The ON/OFF switch (SETTINGS → `mj-damage-v1`, default ON). */
  enabled = true;

  /** The levers src/truck.ts reads every step. Mutated in place, never re-created. */
  readonly effects: TruckDamageHooks = {
    power: 1, misfireGate: 1, rpmDip: 0, stalled: false,
    steerOffset: [0, 0, 0, 0], steerAuthority: 1,
    clutchScale: 1, shiftScale: 1, rearTorqueRatio: 0.5, rearSplit: 0.5,
    radiusScale: [1, 1, 1, 1], gripScale: [1, 1, 1, 1],
    travelScale: [1, 1, 1, 1], drag: [0, 0, 0, 0],
    wheelLost: [false, false, false, false],
    grind: 0, sputter: 0, backfire: 0,
  };

  /** Wear per subsystem, 0..1. */
  private wRing = 0;
  private wTrans = 0;
  private wEngine = 0;
  private wRear = 0;
  private readonly wWheel = [0, 0, 0, 0];
  private readonly wTie = [0, 0];

  /** Event counters (deterministic; what the HUD and the probes read). */
  readonly events = {
    slams: 0, spinShocks: 0,
    launches: 0,
    limiterHits: 0, overrevS: 0, stalls: 0, bangs: 0,
    cornerHits: 0, stuffs: 0, landings: 0,
    noseDowns: 0, tieLockHits: 0, modeSwaps: 0, steerThrows: 0,
    tailDowns: 0, reverseShocks: 0,
  };

  // ---- per-step memory (all fixed, no allocations) ----
  private prevGear = 0;
  /** Sign of the last gear the box was actually IN (it passes through neutral on a reverse throw). */
  private gearDir = 0;
  private prevMode = 0;
  private prevRight = 0;
  private prevLat = 0;
  private prevFwd = 0;
  private prevThr = 0;
  private prevLimiter = false;
  private prevStalled = false;
  private launching = false;
  private spinPeak = 0;
  private spinT = 0;
  /** Most negative body vy in the last `vyWindow` s (the touchdown speed), and its age. */
  private vyMin = 0;
  private vyT = 0;
  private readonly gap = [0, 0, 0, 0];
  private settleT = 0;
  private stallT = 0;
  private crankT = 0;
  private bangT = 0;
  private flopT = 0;
  private hopT = 0;
  private wander = [0, 0, 0, 0];
  private wanderTarget = [0, 0, 0, 0];
  /** Deterministic LCG state (never Math.random — the model must replay identically). */
  private rng = 0x9e3779b9;
  private steps = 0;
  /**
   * Live numbers from the last step that counted a corner hit — for tuning probes only (the
   * physics never reads them). `loaded` is how many corners carried the truck at that moment,
   * `dropMag` the touchdown magnitude and `mag`/`share` what the wear was multiplied by.
   */
  readonly probe = { loaded: 0, dropMag: 0, shockMag: 0, mag: 0, share: 0, wheel: -1 };

  constructor(enabled = true) {
    this.enabled = enabled;
    this.reset();
  }

  /** Zero every wear value, counter and transient. Call on run start / `__MJ.reset()`. */
  reset(): void {
    this.wRing = 0; this.wTrans = 0; this.wEngine = 0; this.wRear = 0;
    for (let i = 0; i < 4; i++) { this.wWheel[i] = 0; this.wander[i] = 0; this.wanderTarget[i] = 0; this.gap[i] = 0; }
    this.wTie[0] = 0; this.wTie[1] = 0;
    const e = this.events;
    e.slams = 0; e.spinShocks = 0; e.launches = 0; e.limiterHits = 0; e.overrevS = 0; e.stalls = 0;
    e.bangs = 0; e.cornerHits = 0; e.stuffs = 0; e.landings = 0; e.noseDowns = 0; e.tieLockHits = 0;
    e.modeSwaps = 0; e.steerThrows = 0; e.tailDowns = 0; e.reverseShocks = 0;
    this.prevGear = 0; this.gearDir = 0; this.prevMode = 0; this.prevRight = 0; this.prevLat = 0;
    this.prevFwd = 0; this.prevThr = 0; this.prevLimiter = false; this.prevStalled = false;
    this.launching = false; this.spinPeak = 0; this.spinT = 0;
    this.vyMin = 0; this.vyT = 0;
    this.settleT = 0; this.stallT = 0; this.crankT = 0; this.bangT = 0; this.flopT = 0; this.hopT = 0;
    this.rng = 0x9e3779b9;
    this.steps = 0;
    this.clearEffects();
  }

  /** Back to a stock, undamaged truck (the toggle was switched OFF). */
  private clearEffects(): void {
    const x = this.effects;
    x.power = 1; x.misfireGate = 1; x.rpmDip = 0; x.stalled = false;
    x.steerOffset[0] = x.steerOffset[1] = x.steerOffset[2] = x.steerOffset[3] = 0;
    x.steerAuthority = 1; x.clutchScale = 1; x.shiftScale = 1;
    x.rearTorqueRatio = 0.5; x.rearSplit = 0.5;
    for (let i = 0; i < 4; i++) {
      x.radiusScale[i] = 1; x.gripScale[i] = 1; x.travelScale[i] = 1; x.drag[i] = 0;
      x.wheelLost[i] = false;
    }
    x.grind = 0; x.sputter = 0; x.backfire = 0;
  }

  /** The SETTINGS toggle. OFF = the truck is new and stays new. */
  setEnabled(on: boolean): void {
    const next = !!on;
    if (next === this.enabled) return;
    this.enabled = next;
    if (!next) this.reset();
    else this.clearEffects();
  }

  /** 1 = failed (DAMAGE.bits). */
  failed(): number {
    if (!this.enabled) return 0;
    const B = DAMAGE.bits;
    const F = DAMAGE.failed;
    let m = 0;
    if (this.wRing >= F) m |= B.ring;
    if (this.wTrans >= F) m |= B.trans;
    if (this.wEngine >= F) m |= B.engine;
    if (this.wRear >= F) m |= B.rear;
    if (this.wTie[0] >= F) m |= B.tieFL;
    if (this.wTie[1] >= F) m |= B.tieFR;
    for (let i = 0; i < 4; i++) if (this.wWheel[i] >= F) m |= B.wheel[i];
    return m;
  }

  /** Deterministic 0..1 from the LCG (never Math.random). */
  private rand01(): number {
    this.rng = (Math.imul(this.rng, 1664525) + 1013904223) >>> 0;
    return this.rng / 4294967296;
  }

  // ------------------------------------------------------------------ the step ----

  /**
   * Advance the model one fixed physics step from a post-step snapshot. Writes the effects the
   * truck reads on the NEXT step. One call per physics step, O(1), no allocation.
   */
  step(s: DamageInput): void {
    const e = this.effects;
    const dt = s.dt > 0 && s.dt < 0.05 ? s.dt : 1 / 120;
    this.steps++;

    if (!this.enabled) {
      this.clearEffects();
      return;
    }

    const T = DAMAGE;
    const rpm = s.rpm > 0 ? s.rpm : 0;
    const gear = s.gear | 0;
    const fwd = s.fwdMps;
    const spd = s.speedMps;
    const thr = s.throttle;
    const upY = s.upY;
    /** True while the truck is on its wheels — everything below is measured only then. */
    const driving = upY > 0.5;

    // The engine rpm the road speed implies in this gear: what the engine WOULD turn with no
    // clutch slip. `rpm - wheelRpm` is the slip the clutch is eating.
    const ratio = gear > 0 ? TRUCK.gearRatios[Math.min(Math.max(gear, 1), TRUCK.gearRatios.length) - 1]
      : gear < 0 ? TRUCK.reverseRatio : 0;
    const wheelRpm = ratio !== 0
      ? (Math.abs(fwd) / (2 * Math.PI * TRUCK.wheelRadius)) * 60 * TRUCK.diffRatio * Math.abs(ratio)
      : 0;

    /** Settling grace after a reset / teleport so the spawn drop never counts as an event. */
    if (this.settleT < 0.6) { this.settleT += dt; }
    const settled = this.settleT >= 0.6;
    /** How many tyres are actually on the dirt (contact blend >= 0.5) — no load, no clutch heat. */
    let contactN = 0;
    for (let j = 0; j < 4; j++) if (s.loaded[j] >= 0.5) contactN++;

    // ================================================================ 1. RING & PINION ====
    // Direction-flip slam: the drive torque is asked to reverse against the rolling direction.
    // Jolt's auto box passes through NEUTRAL on the way (measured: 1 -> 0 -> -1 on a reverse
    // throw), so the flip is compared against the last gear the box was actually in.
    let ringAdd = 0;
    if (gear !== 0) {
      if (driving && settled && this.gearDir !== 0 && (gear > 0) !== (this.gearDir > 0)) {
        const roll = gear < 0 ? fwd : -fwd;                     // rolling AGAINST the new gear
        if (roll >= T.ring.slamSpeed && Math.abs(thr) >= T.ring.slamThrottle) {
          const speedTerm = Math.min(2, roll / T.ring.slamSpeedRef);
          const thrTerm = 0.55 + 0.45 * Math.abs(thr);
          ringAdd += T.ring.slamWear * speedTerm * thrTerm;
          this.events.slams++;
        }
      }
      this.gearDir = gear > 0 ? 1 : -1;
    }
    // Spin shock: tyres spinning hard, then hooking back up (all that torque lands in the diff).
    let slipNow = 0;
    for (let i = 0; i < 4; i++) { const v = Math.abs(s.slip[i]); if (v > slipNow) slipNow = v; }
    if (slipNow > this.spinPeak) this.spinPeak = slipNow;
    if (slipNow >= T.ring.spinArm) this.spinT = T.ring.spinWindow;
    else if (this.spinT > 0) this.spinT -= dt;
    if (driving && settled && this.spinT > 0 && slipNow <= T.ring.spinDrop && spd > 3
      && this.spinPeak >= T.ring.spinArm && Math.abs(thr) >= T.ring.spinMinThr) {
      ringAdd += T.ring.spinWear * Math.min(1.5, this.spinPeak / 2);
      this.spinT = 0;
      this.spinPeak = 0;
      this.events.spinShocks++;
    }
    if (this.spinT <= 0 && slipNow < T.ring.spinArm * 0.5) this.spinPeak = 0;
    if (ringAdd > 0) this.wRing = Math.min(1.2, this.wRing + ringAdd);

    // ================================================================ 2. TRANSMISSION ====
    let transAdd = 0;
    // Hard launch: the pedal slammed down from nothing while the truck is at or near a standstill
    // in a forward gear. One event per stab (a full-throttle launch), which is the shock a launch
    // puts through the box. (The clutch is still coming in on the first step — measured friction
    // 0 -> 0.14 -> 0.28 -> 0.42 — so the event is taken on the pedal, not on the clutch.)
    if (driving && settled && gear > 0 && contactN >= 2 && Math.abs(fwd) <= T.trans.launchSpeed
      && thr >= T.trans.launchThr && this.prevThr < T.trans.launchFromThr) {
      transAdd += T.trans.launchWear;
      this.events.launches++;
    }
    // Clutch heat: the pedal is down, the gearbox is in gear with the clutch IN, the tyres are on
    // the dirt (an unloaded driveline in mid-air spins up with the engine and burns nothing) and
    // the crank is turning well above what the road speed allows — the plates are slipping.
    const slipRpm = rpm - wheelRpm;
    const slipping = gear > 0 && contactN >= 2 && s.clutch > 0.5 && thr >= T.trans.launchThr
      && slipRpm >= T.trans.slipRpm;
    if (driving && settled && slipping) {
      transAdd += T.trans.slipRate * dt * Math.min(2, slipRpm / T.trans.slipRpm);
      this.launching = true;
    } else if (slipRpm < T.trans.slipRpm * 0.5) {
      this.launching = false;
    }
    if (transAdd > 0) this.wTrans = Math.min(1.2, this.wTrans + transAdd);

    // ================================================================ 3. ENGINE ====
    let engAdd = 0;
    if (driving && settled) {
      if (s.limiterCut && !this.prevLimiter) {
        engAdd += T.engine.hitWear;
        this.events.limiterHits++;
      }
      if (rpm > T.engine.revRpm && thr >= T.engine.loadThr) {
        engAdd += T.engine.overrevRate * dt;
        this.events.overrevS += dt;
      }
    }
    this.prevLimiter = s.limiterCut;
    if (engAdd > 0) this.wEngine = Math.min(1.2, this.wEngine + engAdd);

    // ================================================================ 4/5/6. CORNERS ====
    // The magnitude of a landing is the SPEED IT CAME DOWN AT. Jolt's damper velocity saturates
    // at ~6 m/s once a corner bottoms (measured: a 2 m and a 4 m drop both read 5.9 m/s), so the
    // drop speed — the most negative body vy in the last `vyWindow` s — is what tells a kerb from
    // a car-crushing hit. The shaft spike still catches a corner stuffed sideways into a ramp face
    // at walking pace (lots of suspension speed, no drop speed).
    const Wt = T.wheel;
    if (s.vy < this.vyMin) { this.vyMin = s.vy; this.vyT = 0; }
    else { this.vyT += dt; if (this.vyT > Wt.vyWindow) this.vyMin = 0; }
    const dropMag = Math.max(0, (-this.vyMin - Wt.dropFloor) / Wt.dropRef);
    /**
     * How many corners are CARRYING the truck right now: in contact AND compressed well past ride
     * height. A flat landing has all four buried (contact blends alone are not enough: they ramp
     * through 1-2-3-4 inside one 20 ms touchdown, measured), while a corner stuffed into a ramp
     * face has that one corner at the bump stop with the other three near droop. One corner alone
     * takes the whole hit, a flat landing shares it.
     */
    let loadedCount = 0;
    for (let j = 0; j < 4; j++) {
      if (s.loaded[j] >= Wt.loadFloor && s.suspLen[j] <= Wt.deepLen) loadedCount++;
    }
/** A corner taking the whole hit ALONE is worse than its proportional share (measured: a 3 m
     *  drop at 30 deg roll puts 0.10-0.13 on the corner that lands first). */
    const share = loadedCount <= 1 ? Wt.shareSolo : loadedCount === 2 ? Wt.share2 : Wt.share4;

    const latAbs = Math.abs(s.latMps);
    for (let i = 0; i < 4; i++) {
      if (this.gap[i] > 0) this.gap[i] -= dt;
      const loaded = s.loaded[i] >= Wt.loadFloor;
      const v = s.shaftVel[i];
      // armed by a real drop, or by a shaft spike well past what ordinary driving produces
      const shockMag = v > Wt.compSpeed ? (v - Wt.compSpeed) / Wt.refSpeed : 0;
      const hitRaw = Math.min(Wt.maxMag, Math.max(dropMag, (shockMag - Wt.shockDead) * Wt.shockGain));
      // ---- wheel / hub: the hit this corner just took ----
      if (driving && settled && loaded && this.gap[i] <= 0 && hitRaw > Wt.minMag) {
        const bottomed = s.suspLen[i] <= TRUCK.suspMin + Wt.bottomZone;
        const raw = hitRaw;
        const mag = raw * (bottomed ? Wt.bottomBonus : 0.8);
        this.gap[i] = Wt.cooldown;
        this.wWheel[i] = Math.min(1.2, this.wWheel[i] + Wt.wearPerHit * mag * share);
        this.events.cornerHits++;
        this.probe.loaded = loadedCount;
        this.probe.dropMag = dropMag;
        this.probe.shockMag = shockMag;
        this.probe.mag = mag;
        this.probe.share = share;
        this.probe.wheel = i;
        // A single corner taking the load on its own is a "stuff"; otherwise it is a landing.
        const stuffed = bottomed && (loadedCount <= 2 || latAbs > 1.2);
        if (stuffed) this.events.stuffs++; else this.events.landings++;

        const front = i < 2;
        const side = i % 2;                     // 0 = left (FL/BL), 1 = right (FR/BR)
        if (front && -s.fwdY >= T.tie.noseDrop) {
          // ---- tie rod: nose-down landing on that front corner ----
          this.wTie[side] = Math.min(1.2, this.wTie[side] + T.tie.noseWear * mag);
          this.events.noseDowns++;
        }
        if (!front && s.fwdY >= T.rear.tailUp) {
          // ---- rear axle: tail-down landing ----
          this.wRear = Math.min(1.2, this.wRear + T.rear.tailWear * mag);
          this.events.tailDowns++;
        }
      }
      // ---- wheel / hub: a loaded corner dragged sideways ----
      if (driving && settled && loaded && latAbs > Wt.latSpeed && Math.abs(s.slip[i]) > Wt.latSlipMin) {
        this.wWheel[i] = Math.min(1.2, this.wWheel[i] + Wt.latSlipRate * dt);
      }
    }

    // ---- tie rod: an obstacle hit with a wheel at lock ----
    if (driving && settled) {
      const dLat = (s.latMps - this.prevLat) / dt;
      const accAbs = Math.abs(dLat);
      if (accAbs >= T.tie.latAccel && spd > 2) {
        for (let i = 0; i < 2; i++) {
          if (Math.abs(s.steer[i]) < T.tie.lockAngle) continue;
          const mag = Math.min(2, accAbs / T.tie.latAccelRef);
          this.wTie[i % 2] = Math.min(1.2, this.wTie[i % 2] + T.tie.lockWear * mag);
          this.events.tieLockHits++;
        }
      }
      // ---- tie rod: 4WS slam (a steer-mode change at speed) ----
      if (s.steerMode !== this.prevMode && spd > T.tie.modeSwapSpeed) {
        this.wTie[0] = Math.min(1.2, this.wTie[0] + T.tie.modeSwapWear);
        this.wTie[1] = Math.min(1.2, this.wTie[1] + T.tie.modeSwapWear);
        this.events.modeSwaps++;
      }
      // ---- tie rod: bang-bang steering at speed ----
      if (spd > T.tie.throwSpeed && Math.abs(s.right) > 0.5 && Math.abs(this.prevRight) > 0.5
        && (s.right > 0) !== (this.prevRight > 0)) {
        this.wTie[0] = Math.min(1.2, this.wTie[0] + T.tie.throwWear);
        this.wTie[1] = Math.min(1.2, this.wTie[1] + T.tie.throwWear);
        this.events.steerThrows++;
      }
    }

    // ---- rear axle: reversing into something solid ----
    if (driving && settled && this.prevFwd < -1.0) {
      const decel = (this.prevFwd - fwd) / dt;          // reversing -> sudden stop = +decel
      if (decel >= T.rear.revDecel) {
        const mag = Math.min(2, decel / T.rear.revDecelRef);
        this.wRear = Math.min(1.2, this.wRear + T.rear.revWear * mag);
        this.events.reverseShocks++;
      }
    }

    // ================================================================ EFFECTS ====
    this.updateEffects(dt, s, rpm, thr, spd);

    // ---- remember this step ----
    this.prevGear = gear;
    this.prevMode = s.steerMode;
    this.prevRight = s.right;
    this.prevLat = s.latMps;
    this.prevFwd = fwd;
    this.prevThr = thr;
  }

  /**
   * Turn the wear values into the lever positions the truck reads. Everything ramps in smoothly
   * from `worn` to `failed`, so a worn part feels tired before it breaks.
   */
  private updateEffects(dt: number, s: DamageInput, rpm: number, thr: number, spd: number): void {
    const e = this.effects;
    const T = DAMAGE;

    // ---- ring & pinion: the rear axle free-wheels ----
    // Measured: with the rear diff's torque ratio at 0 the truck is front-wheel-drive only and the
    // front tyres spin up (15.7 vs 11.7 rad/s front/rear) — but the launch is TYRE-limited, so
    // 0-28 was unchanged (2.08 vs 2.07 s). A shattered ring gear also does not transmit cleanly,
    // so the driveline loses `powerCut` of the crank torque on top: that is what makes the truck
    // struggle up a climb with the rear axle free.
    const ringR = ramp(this.wRing, T.ring.fxLo, T.failed);
    e.rearTorqueRatio = 0.5 * (1 - ringR);
    const ringPower = 1 - T.ring.powerCut * ringR;

    // ---- transmission: the clutch slips and the shifts take forever ----
    const transR = ramp(this.wTrans, T.trans.fxLo, T.failed);
    e.clutchScale = 1 - (1 - T.trans.clutchFloor) * transR;
    e.shiftScale = 1 + (T.trans.shiftMax - 1) * transR;

    // ---- engine: power, misfire, rough idle, backfire, stall ----
    const engR = ramp(this.wEngine, T.engine.fxLo, T.failed);
    e.power = (1 - T.engine.powerCut * engR) * ringPower;
    e.sputter = engR;

    // Misfire: skip firing events from the deterministic LCG. `hardEng` gates the stall too.
    let gate = 1;
    let dip = 0;
    if (engR > 0.02) {
      const skipChance = T.engine.skipMax * engR;
      if (this.rand01() < skipChance) {
        // A skipped firing event is a WEAK one, not a dead one: 6 % of the fuel. cmd = 0 for a
        // step makes Jolt's auto box read "coasting" and drop into neutral (measured: gear 1 ->
        // 0 five times in two seconds, the truck stuck at 6 mph), while 0.06 keeps the box in
        // gear and still sputters — the crank loses speed on every skipped event.
        gate = 0.06;
        dip = T.engine.idleDip * engR;
      }
    }
    // Stall: only near/failed, only slow, only off the pedal. The starter cranks it back.
    if (e.stalled) {
      this.stallT += dt;
      gate = 0;
      if (this.stallT >= T.engine.stallMin) {
        e.stalled = false;
        this.stallT = 0;
        this.crankT = 0.42;                    // the starter spins it back up over ~0.4 s
      }
    } else if (this.crankT > 0) {
      this.crankT -= dt;
      gate = 1;
    } else if (engR >= 0.999 && Math.abs(spd) < 2 && thr < 0.15 && rpm < TRUCK.idleRPM + 400) {
      if (this.rand01() < T.engine.stallRate * dt) {
        e.stalled = true;
        this.stallT = 0;
        gate = 0;
        this.events.stalls++;
      }
    }
    e.misfireGate = gate;
    e.rpmDip = dip;

    // Backfire: a loud pop cluster when the pedal snaps shut (unburnt charge in a hot pipe) and
    // the odd bang while it is running rough. Both counted so the probes can see them.
    e.backfire = 0;
    if (engR >= T.engine.bangFrom) {
      const lifted = this.prevThr > 0.45 && thr < 0.12 && rpm > 1200;
      if (lifted && engR >= T.engine.backfireFrom) {
        e.backfire += 2 + (this.rand01() < 0.5 ? 1 : 0);
        this.events.bangs += e.backfire;
      } else if (Math.abs(spd) > 1 || rpm > TRUCK.idleRPM + 200) {
        this.bangT -= dt;
        if (this.bangT <= 0) {
          this.bangT = (0.35 + 0.8 * this.rand01()) / Math.max(0.2, engR);
          if (this.rand01() < T.engine.bangRate * engR) {
            e.backfire += 1;
            this.events.bangs++;
          }
        }
      }
    }

    // ---- tie rod: the front wheels float ----
    // Both fronts wander off the same (worst) wear: a broken tie rod is one rod, and it drags the
    // pair around. Each wheel gets its own random walk, so they flop independently.
    const tieW = Math.max(this.wTie[0], this.wTie[1]);
    const tieR = ramp(tieW, T.tie.fxLo, T.failed);
    e.steerAuthority = 1 - (1 - T.tie.authorityMin) * tieR;
    const wanderAmp = T.tie.wanderMax * tieR;
    if (wanderAmp > 0.0005) {
      // Slow random walk with occasional flops: three targets are redrawn from the LCG and the
      // offsets rate-limit towards them. One walk is SHARED by both front wheels (a broken tie rod
      // drags the pair: that is what steers the truck) and each wheel has its own on top (that is
      // the toe flopping). Deterministic, so the same run replays identically.
      this.flopT -= dt;
      const flopWindow = this.flopT <= 0;
      for (let i = 0; i < 3; i++) {
        const w = this.wander[i];
        const tgt = this.wanderTarget[i];
        let step2 = T.tie.wanderRate * dt;
        if (flopWindow && this.rand01() < 0.10) step2 *= 7;           // a flop: a fast swing
        const d = tgt - w;
        const mv = Math.min(Math.abs(d), step2) * (d < 0 ? -1 : 1);
        this.wander[i] = w + mv;
        if (Math.abs(tgt - w) < 0.008) this.wanderTarget[i] = (this.rand01() * 2 - 1) * wanderAmp;
      }
      if (flopWindow) this.flopT = T.tie.flopEvery * (0.5 + this.rand01());
      const shared = this.wander[2] * 0.55;
      for (let i = 0; i < 2; i++) {
        // the wheel's offset is CLAMPED to the amplitude, so a flop cannot wind it past it
        const out = shared + this.wander[i] * 0.90;
        e.steerOffset[i] = Math.max(-wanderAmp, Math.min(wanderAmp, out));
      }
      // the rear pair is not on this rod
      e.steerOffset[2] = 0;
      e.steerOffset[3] = 0;
    } else {
      for (let i = 0; i < 4; i++) e.steerOffset[i] = 0;
      for (let i = 0; i < 3; i++) { this.wander[i] = 0; this.wanderTarget[i] = 0; }
    }

    // ---- wheel / hub: a failed wheel collapses and is thrown outboard ----
    for (let i = 0; i < 4; i++) {
      const w = this.wWheel[i];
      const r = ramp(w, T.wheel.fxLo, T.failed);
      // The radius stays a real radius (Jolt needs one) but the corner of the truck drops onto
      // the dirt as it shrinks: 0.838 -> 0.20 m at failure.
      e.radiusScale[i] = 1 - (1 - T.wheel.collapseRadius) * r;
      e.travelScale[i] = 1 - (1 - T.wheel.collapseTravel) * r;
      e.gripScale[i] = 1 - (1 - T.wheel.lostGrip) * r;
      e.drag[i] = r;
      e.wheelLost[i] = w >= T.failed;
    }

    // ---- rear axle: the diff's split hops, and the rear tyres go off ----
    const rearR = ramp(this.wRear, T.rear.fxLo, T.failed);
    if (rearR > 0.001) {
      this.hopT += dt;
      const hop = Math.sin(this.hopT * 2 * Math.PI * T.rear.hopHz) * T.rear.hopSplit * rearR;
      e.rearSplit = 0.5 + hop;
    } else {
      this.hopT = 0;
      e.rearSplit = 0.5;
    }
    if (rearR > 0.001) {
      const g = 1 - T.rear.gripLoss * rearR;
      for (let i = 2; i < 4; i++) e.gripScale[i] *= g;
    }

    // ---- audio: gear whine / grind from both gear-mesh failures ----
    e.grind = clamp01(Math.max(ringR * 0.9, transR * 0.75));
  }

  // ------------------------------------------------------------------ readback ----

  /** Full snapshot for the HUD / probes. Allocates — never call it per physics step. */
  state(): DamageState {
    const f = this.failed();
    const w = {
      ring: this.wRing, trans: this.wTrans, engine: this.wEngine, rear: this.wRear,
      wheel: [this.wWheel[0], this.wWheel[1], this.wWheel[2], this.wWheel[3]],
      tie: [this.wTie[0], this.wTie[1]],
    };
    const worst = Math.max(w.ring, w.trans, w.engine, w.rear, w.wheel[0], w.wheel[1], w.wheel[2], w.wheel[3], w.tie[0], w.tie[1]);
    const e = this.effects;
    return {
      enabled: this.enabled,
      failed: f,
      wear: w,
      stage: {
        ring: stageOf(w.ring), trans: stageOf(w.trans), engine: stageOf(w.engine), rear: stageOf(w.rear),
        wheel: [stageOf(w.wheel[0]), stageOf(w.wheel[1]), stageOf(w.wheel[2]), stageOf(w.wheel[3])],
        tie: [stageOf(w.tie[0]), stageOf(w.tie[1])],
      },
      worst,
      events: { ...this.events },
      effects: {
        power: e.power, steerAuthority: e.steerAuthority, clutchScale: e.clutchScale,
        shiftScale: e.shiftScale, rearTorqueRatio: e.rearTorqueRatio, rearSplit: e.rearSplit,
        radiusScale: [e.radiusScale[0], e.radiusScale[1], e.radiusScale[2], e.radiusScale[3]],
        gripScale: [e.gripScale[0], e.gripScale[1], e.gripScale[2], e.gripScale[3]],
        travelScale: [e.travelScale[0], e.travelScale[1], e.travelScale[2], e.travelScale[3]],
        drag: [e.drag[0], e.drag[1], e.drag[2], e.drag[3]],
        grind: e.grind, sputter: e.sputter,
      },
    };
  }

  /** Compact HUD summary: 10 pips (ring, trans, engine, rear, 4 wheels, 2 tie rods). */
  hud(): { enabled: boolean; worst: number; pips: number[]; failed: number; stages: number[] } {
    // pip order: engine, trans, ring, rear, FL, FR, BL, BR, tieL, tieR
    const pips = [this.wEngine, this.wTrans, this.wRing, this.wRear,
      this.wWheel[0], this.wWheel[1], this.wWheel[2], this.wWheel[3], this.wTie[0], this.wTie[1]];
    let worst = 0;
    let failed = 0;
    const stages: number[] = [];
    for (let i = 0; i < pips.length; i++) {
      const v = pips[i];
      if (v > worst) worst = v;
      stages.push(v >= DAMAGE.failed ? 3 : v >= DAMAGE.critical ? 2 : v >= DAMAGE.worn ? 1 : 0);
    }
    if (this.enabled) failed = this.failed();
    return { enabled: this.enabled, worst, pips, failed, stages };
  }

  /** Direct wear write (probe / test helper: stage a subsystem without staging its events). */
  forceWear(which: 'ring' | 'trans' | 'engine' | 'rear' | 'wheel' | 'tie', value: number, index = 0): void {
    const v = Math.max(0, Math.min(1.2, Number.isFinite(value) ? value : 0));
    if (which === 'ring') this.wRing = v;
    else if (which === 'trans') this.wTrans = v;
    else if (which === 'engine') this.wEngine = v;
    else if (which === 'rear') this.wRear = v;
    else if (which === 'wheel') this.wWheel[Math.max(0, Math.min(3, index | 0))] = v;
    else if (which === 'tie') { this.wTie[0] = v; this.wTie[1] = v; }
  }
}

// --------------------------------------------------------------------------- store ----

/** Read the persisted SETTINGS switch (default ON; never throws). */
export function loadDamageEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return true;
    const raw = localStorage.getItem(DAMAGE_KEY);
    if (raw === '0' || raw === 'off' || raw === 'false') return false;
    return true;
  } catch { return true; }
}

/** Persist the switch. */
export function saveDamageEnabled(on: boolean): void {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return;
    localStorage.setItem(DAMAGE_KEY, on ? '1' : '0');
  } catch { /* private mode */ }
}

/** Anything that needs to follow the SETTINGS switch (main.ts: the live model). */
const damageListeners: Array<(on: boolean) => void> = [];

export function onDamageEnabledChange(cb: (on: boolean) => void): void {
  if (typeof cb === 'function') damageListeners.push(cb);
}

/**
 * Flip the switch from a SETTINGS control (the tuning panel's DAMAGE row): persists it and tells
 * everyone listening. Returns the value that is now in effect.
 */
export function setDamageEnabledPersisted(on: boolean): boolean {
  const next = !!on;
  saveDamageEnabled(next);
  for (const cb of damageListeners) { try { cb(next); } catch { /* never break the UI */ } }
  return next;
}
