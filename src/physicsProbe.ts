/**
 * PhysicsProbe — live suspension / chassis telemetry for the handling tuning loop.
 *
 * Pure TypeScript: no three.js and no Jolt imports, only plain numbers in and out,
 * so the whole module can be exercised from node (see the smoke test in the scratch
 * dir) and reasoned about without booting the sim.
 *
 * Conventions that matter when reading the numbers:
 *  - Wheel order is 0..3 = FL, FR, BL, BR, matching TRUCK/truck.ts telemetry.
 *  - `travelIn` / `travelM` are the *suspension length* exactly as the sim reports it
 *    (truck.ts pushes `wheel.GetSuspensionLength() / 0.0254`). For the stock truck that
 *    is ≈11.81 in at full bump (TRUCK.suspMin = 0.30 m) up to ≈33.86 in at full droop
 *    (TRUCK.suspMax = 0.86 m) — a 22.05 in stroke. It is a pass-through, so
 *    `probe.latest.wheels[i].travelIn` equals `tel.suspIn[i]`.
 *    `compressionIn` is the derived "stroke used" reading (0 = hanging at full droop,
 *    22.05 = on the bump stops) and is what a bar graph that goes red at full
 *    compression wants; `bottomedOut` is derived from it.
 *  - `articulationIn` is the spread of the four readings (max − min). A spread is
 *    direction-agnostic, so it reads the same whether you think in lengths or in
 *    compression: 0 = all four corners level, ~22 = one corner stuffed while the
 *    diagonal is hanging.
 *  - `pitchDeg` is + nose-up (snapshot pitch is `asin(forward.y)` in radians).
 *
 * Allocation: `sample()` allocates nothing. Every ProbeSample / WheelProbe is created
 * once in the constructor and recycled through the ring buffer, which means the object
 * handed back by `sample()`, by `latest`, and every entry of `history()` is a live
 * reference to a recycled slot — copy the numbers out if you need to keep them.
 */

/** Wheel names, index 0..3 = FL, FR, BL, BR. */
export const WHEEL_NAMES = ['FL', 'FR', 'BL', 'BR'] as const;

const M_PER_IN = 0.0254;
const MPS_PER_MPH = 0.44704;
const RAD2DEG = 180 / Math.PI;

/** Suspension geometry, mirrored from TRUCK.suspMin / TRUCK.suspMax in src/truck.ts. */
export const SUSP_MIN_IN = 0.20 / M_PER_IN;   // 7.874 in — fully compressed (bump stop)
export const SUSP_MAX_IN = 1.02 / M_PER_IN;   // 40.157 in — fully extended (full droop)
/** Usable stroke between the bump stops, inches (22.047). */
export const SUSP_STROKE_IN = SUSP_MAX_IN - SUSP_MIN_IN;

/** Stuck detection: rolling slower than this (m/s) while the engine is wound up... */
const STUCK_SPEED_MPS = 1.0;
/** ...past this rpm, for longer than STUCK_HOLD_S seconds, means beached. */
const STUCK_RPM = 2200;
const STUCK_HOLD_S = 1.2;

/** How close to full bump a shock has to be to count as bottomed out, inches. */
const BOTTOM_OUT_TOL_IN = 0.75;
/** Body-origin height (m) below which the frame is assumed to be on the dirt. */
const CHASSIS_SCRAPE_Y = 0.5;
/** Longest dt the timers will honour — guards against a paused tab / debugger break. */
const MAX_STEP_S = 0.25;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** NaN/undefined-proof number read (never allocates). */
function num(v: any): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** One wheel's readings for one sample. */
export interface WheelProbe {
  /** Suspension length in metres, exactly as the sim reports it (0.30 compressed … 0.86 drooped). */
  travelM: number;
  /** Same reading in inches (≈11.81 … 33.86 on the stock truck). */
  travelIn: number;
  /** Wheel-on-ground flag (`HasContact()`). */
  contact: boolean;
  /** Longitudinal slip. Falls back to the combined slip scalar — see ProbeTelemetry. */
  slipLong: number;
  /** Lateral slip. Stays 0 unless `wheelSlipLong` / `wheelSlipLat` are supplied. */
  slipLat: number;
  // ---- beyond the brief, derived and safe to ignore ----
  /** Stroke used up from full droop: 0 = hanging, ≈22.05 in = on the bump stop. */
  compressionIn: number;
  /** Same reading in metres (0 … 0.56). */
  compressionM: number;
  /** True when this shock is within `bottomOutTolIn` of full bump. */
  bottomedOut: boolean;
  /** 0..3 (FL FR BL BR). */
  index: number;
  /** 'FL' | 'FR' | 'BL' | 'BR'. */
  name: string;
}

/** One frame of everything the probe recorded. */
export interface ProbeSample {
  /** Seconds since the probe was constructed or last reset(). */
  t: number;
  speedMps: number;
  speedMph: number;
  rpm: number;
  gear: number;
  /** No wheel in contact and `grounded` false. */
  airborne: boolean;
  /** Current continuous airtime in seconds (0 while grounded). */
  airTime: number;
  /** 4 entries: FL FR BL BR. */
  wheels: WheelProbe[];
  /** Suspension flex: max travel − min travel across the four wheels, inches. */
  articulationIn: number;
  /** How many wheels are touching (0..4). */
  contacts: number;
  /** Any non-wheel contact on the truck body this sample. */
  chassisContact: boolean;
  /** speed < 1.0 m/s while rpm > 2200 for longer than 1.2 s. */
  stuck: boolean;
  /** How long the stuck condition has held, seconds (0 when it does not hold). */
  stuckTime: number;
  pitchDeg: number;
  rollDeg: number;
  /** Count of wheels at/near full compression this sample (0..4). */
  bottomOut: number;
  // ---- beyond the brief, handy for a CSV trace ----
  x: number;
  y: number;
  z: number;
  /** Vertical velocity, m/s (sign of the landing thump). */
  yVel: number;
  /** Yaw rate in degrees/second. */
  yawRateDps: number;
  /** World-up component of the body's up axis (1 = upright, -1 = on the roof). */
  upY: number;
}

/** The truck pose the probe reads each frame — a subset of game.ts `TruckSnapshot`. */
export interface ProbeSnapshot {
  x: number;
  y: number;
  z: number;
  /** World up dot truck up (-1..1). */
  upY: number;
  /** Radians, + = nose up. */
  pitch: number;
  /** Rad/s. */
  yawRate: number;
  speedMph: number;
  /** Vertical velocity, m/s. */
  yVel: number;
  /** FL FR BL BR. */
  contact: boolean[];
  /** Per-wheel suspension length in inches (same source as `tel.suspIn`). */
  wheelTravelIn: number[];
  grounded: boolean;
  /**
   * Optional exact chassis-scrape flag from a contact listener. When present it is
   * used verbatim; otherwise it is inferred (see `chassisScrapeY`).
   */
  chassisContact?: boolean;
  /**
   * Optional signed roll in degrees. `upY` + `pitch` only give the *magnitude* of the
   * roll (see the note on `rollDeg` in sample()), so pass this if you want the sign.
   */
  rollDeg?: number;
}

/** Per-frame telemetry the probe reads — a subset of truck.ts `TruckTelemetry`. */
export interface ProbeTelemetry {
  rpm: number;
  gear: number;
  /** Combined |longitudinal| + |lateral| slip per wheel (the stock telemetry shape). */
  wheelSlip: number[];
  /** Suspension length per wheel, inches — preferred over `snap.wheelTravelIn`. */
  suspIn: number[];
  contact: boolean[];
  /** Optional real per-wheel slip split; without it `slipLat` stays 0. */
  wheelSlipLong?: number[];
  wheelSlipLat?: number[];
}

/** Rolling-window + lifetime summary from `stats()`. */
export interface ProbeStats {
  /** Mean articulation over the retained window, inches. */
  avgArticulationIn: number;
  maxArticulationIn: number;
  /** Index = contact count (0..4), value = how many window samples had it. */
  contactHistogram: number[];
  /** Stuck episodes that *started* inside the window. */
  stuckEvents: number;
  /** Total bottomed-out corners reported inside the window. */
  bottomOuts: number;
  /** Longest single airtime reached inside the window, seconds. */
  airTimeMax: number;
  // ---- beyond the brief ----
  /** Samples currently held in the ring buffer. */
  samples: number;
  /** Wall time the retained window covers, seconds. */
  windowSeconds: number;
  /** Stuck episodes since construction/reset (whole run, not just the window). */
  totalStuckEvents: number;
  /** Bottomed-out corners since construction/reset. */
  totalBottomOuts: number;
  /** Longest single airtime since construction/reset, seconds. */
  totalAirTimeMax: number;
}

export interface PhysicsProbeOptions {
  /** Ring-buffer length in samples. Default 240 (2 s at 120 Hz). */
  history?: number;
  /** Suspension length at full bump, inches. Default 11.81 (TRUCK.suspMin). */
  suspMinIn?: number;
  /** Suspension length at full droop, inches. Default 33.86 (TRUCK.suspMax). */
  suspMaxIn?: number;
  /** Distance from full bump that still counts as bottomed out, inches. Default 0.75. */
  bottomOutTolIn?: number;
  /** Body-origin height below which the frame is assumed to be scraping, metres. Default 0.5. */
  chassisScrapeY?: number;
  /** Longest dt the timers honour, seconds. Default 0.25. */
  maxStepS?: number;
}

function makeWheel(index: number): WheelProbe {
  return {
    travelM: 0,
    travelIn: 0,
    contact: false,
    slipLong: 0,
    slipLat: 0,
    compressionIn: 0,
    compressionM: 0,
    bottomedOut: false,
    index,
    name: WHEEL_NAMES[index],
  };
}

function makeSample(): ProbeSample {
  return {
    t: 0,
    speedMps: 0,
    speedMph: 0,
    rpm: 0,
    gear: 0,
    airborne: false,
    airTime: 0,
    wheels: [makeWheel(0), makeWheel(1), makeWheel(2), makeWheel(3)],
    articulationIn: 0,
    contacts: 0,
    chassisContact: false,
    stuck: false,
    stuckTime: 0,
    pitchDeg: 0,
    rollDeg: 0,
    bottomOut: 0,
    x: 0,
    y: 0,
    z: 0,
    yVel: 0,
    yawRateDps: 0,
    upY: 1,
  };
}

export class PhysicsProbe {
  private readonly capacity: number;
  private readonly ring: ProbeSample[];
  /** dt of each ring slot, for the window-seconds readout in stats(). */
  private readonly steps: Float64Array;
  /** 1 on the sample where a stuck episode crossed the 1.2 s threshold. */
  private readonly stuckStarted: Uint8Array;
  /** Zeroed sample handed out by `latest` before the first sample(). */
  private readonly blank: ProbeSample;

  private readonly suspMinIn: number;
  private readonly suspMaxIn: number;
  private readonly strokeIn: number;
  private readonly bottomOutTolIn: number;
  private readonly chassisScrapeY: number;
  private readonly maxStepS: number;

  /** Next slot to write (also the oldest slot once the buffer is full). */
  private head = 0;
  /** Slots currently valid in the ring. */
  private count = 0;
  /** Index of the most recent write, -1 before the first sample. */
  private newest = -1;

  private time = 0;
  private airTime = 0;
  private stuckTime = 0;
  private wasStuck = false;

  private totalStuckEvents = 0;
  private totalBottomOuts = 0;
  private totalAirTimeMax = 0;

  constructor(opts?: PhysicsProbeOptions) {
    const o: PhysicsProbeOptions = opts || {};

    const requested = Math.floor(num(o.history ?? 240));
    this.capacity = requested >= 1 ? Math.min(requested, 100000) : 240;

    const minIn = num(o.suspMinIn) > 0 ? num(o.suspMinIn) : SUSP_MIN_IN;
    const maxIn = num(o.suspMaxIn) > minIn ? num(o.suspMaxIn) : SUSP_MAX_IN;
    this.suspMinIn = minIn;
    this.suspMaxIn = maxIn;
    this.strokeIn = maxIn - minIn;

    this.bottomOutTolIn = num(o.bottomOutTolIn) > 0 ? num(o.bottomOutTolIn) : BOTTOM_OUT_TOL_IN;
    this.chassisScrapeY = num(o.chassisScrapeY) > 0 ? num(o.chassisScrapeY) : CHASSIS_SCRAPE_Y;
    this.maxStepS = num(o.maxStepS) > 0 ? num(o.maxStepS) : MAX_STEP_S;

    this.ring = new Array(this.capacity);
    for (let i = 0; i < this.capacity; i++) this.ring[i] = makeSample();
    this.steps = new Float64Array(this.capacity);
    this.stuckStarted = new Uint8Array(this.capacity);
    this.blank = makeSample();
  }

  /**
   * Record one frame. Allocates nothing: the returned ProbeSample is the ring slot
   * that will be overwritten `history` samples from now.
   *
   * Pitch/roll assumption: the snapshot's `upY` is the world-up component of the body
   * up axis. For a body rotated by pitch θ (about its own lateral axis) and roll φ,
   * upY = cos θ · cos φ, so cos φ = upY / cos θ and the roll magnitude is
   * `acos(clamp(upY / cos θ))`. (The brief sketched this as `asin(upY / cos θ)`; asin of
   * that ratio returns 90° − |φ| — it would read ~90° sitting level on the grid — so it
   * is corrected to acos here.) `upY` + `pitch` cannot recover the *sign* of the roll
   * (that needs the body right-axis y component), so `rollDeg` is a magnitude ≥ 0 unless
   * the caller passes an explicit `snap.rollDeg`, which is used verbatim when present.
   */
  sample(dt: number, snap: ProbeSnapshot, tel: ProbeTelemetry): ProbeSample {
    const step = clamp(num(dt), 0, this.maxStepS);
    this.time += step;

    const i = this.head;
    const s = this.ring[i];
    this.steps[i] = step;

    const spdMph = num(snap.speedMph);
    const spdMps = spdMph * MPS_PER_MPH;
    const rpm = num(tel.rpm);
    const gear = num(tel.gear);

    // Prefer the fresher telemetry arrays, fall back to the snapshot copies.
    const travelSrc: number[] | undefined =
      tel.suspIn && tel.suspIn.length >= 4 ? tel.suspIn : snap.wheelTravelIn;
    const contactSrc: boolean[] | undefined =
      tel.contact && tel.contact.length >= 4 ? tel.contact : snap.contact;
    const slipSrc = tel.wheelSlip;
    const slipLongSrc = tel.wheelSlipLong;
    const slipLatSrc = tel.wheelSlipLat;

    let minT = Infinity;
    let maxT = -Infinity;
    let readings = 0;
    let contacts = 0;
    let bottomOut = 0;

    for (let w = 0; w < 4; w++) {
      const wp = s.wheels[w];

      const rawLen = travelSrc ? travelSrc[w] : 0;
      const lenIn = num(rawLen);
      const valid = typeof rawLen === 'number' && Number.isFinite(rawLen);

      wp.travelIn = valid ? lenIn : 0;
      wp.travelM = valid ? lenIn * M_PER_IN : 0;
      if (valid) {
        readings++;
        if (lenIn < minT) minT = lenIn;
        if (lenIn > maxT) maxT = lenIn;
      }

      const compIn = valid ? clamp(this.suspMaxIn - lenIn, 0, this.strokeIn) : 0;
      const bottomed = valid && compIn >= this.strokeIn - this.bottomOutTolIn;
      wp.compressionIn = compIn;
      wp.compressionM = compIn * M_PER_IN;
      wp.bottomedOut = bottomed;
      if (bottomed) bottomOut++;

      const touching = contactSrc ? contactSrc[w] === true : false;
      wp.contact = touching;
      if (touching) contacts++;

      if (slipLongSrc || slipLatSrc) {
        wp.slipLong = slipLongSrc ? num(slipLongSrc[w]) : 0;
        wp.slipLat = slipLatSrc ? num(slipLatSrc[w]) : 0;
      } else {
        // Stock telemetry ships one combined slip scalar per wheel.
        wp.slipLong = slipSrc ? num(slipSrc[w]) : 0;
        wp.slipLat = 0;
      }
    }

    // ---- attitude ----
    const pitchRad = num(snap.pitch);
    const upY = num(snap.upY);
    const pitchDeg = pitchRad * RAD2DEG;
    let rollDeg: number;
    if (typeof snap.rollDeg === 'number' && Number.isFinite(snap.rollDeg)) {
      rollDeg = snap.rollDeg;
    } else {
      const cosPitch = Math.max(Math.cos(pitchRad), 1e-3);
      rollDeg = Math.acos(clamp(upY / cosPitch, -1, 1)) * RAD2DEG;
    }

    // ---- airtime ----
    const grounded = typeof snap.grounded === 'boolean' ? snap.grounded : contacts > 0;
    const airborne = !grounded;
    if (airborne) {
      this.airTime += step;
      if (this.airTime > this.totalAirTimeMax) this.totalAirTimeMax = this.airTime;
    } else {
      this.airTime = 0;
    }

    // ---- stuck ----
    const stuckCond = spdMps < STUCK_SPEED_MPS && rpm > STUCK_RPM;
    if (stuckCond) this.stuckTime += step;
    else this.stuckTime = 0;
    const stuck = this.stuckTime > STUCK_HOLD_S;
    let started = 0;
    if (stuck && !this.wasStuck) {
      this.totalStuckEvents++;
      started = 1;
    }
    this.wasStuck = stuck;
    this.stuckStarted[i] = started;

    // ---- chassis contact ----
    // Exact when the caller supplies a contact-listener flag; otherwise inferred from
    // "grounded but nothing on the tyres" (beached on the body) or the body origin
    // dropping below the frame-scrape height.
    let chassis: boolean;
    if (typeof snap.chassisContact === 'boolean') {
      chassis = snap.chassisContact;
    } else {
      const byH = num(snap.y);
      chassis = (grounded && contacts === 0) || byH < this.chassisScrapeY;
    }

    // ---- fill the slot ----
    s.t = this.time;
    s.speedMph = spdMph;
    s.speedMps = spdMps;
    s.rpm = rpm;
    s.gear = gear;
    s.airborne = airborne;
    s.airTime = this.airTime;
    s.articulationIn = readings > 1 ? maxT - minT : 0;
    s.contacts = contacts;
    s.chassisContact = chassis;
    s.stuck = stuck;
    s.stuckTime = this.stuckTime;
    s.pitchDeg = pitchDeg;
    s.rollDeg = rollDeg;
    s.bottomOut = bottomOut;
    s.x = num(snap.x);
    s.y = num(snap.y);
    s.z = num(snap.z);
    s.yVel = num(snap.yVel);
    s.yawRateDps = num(snap.yawRate) * RAD2DEG;
    s.upY = upY;

    if (bottomOut > 0) this.totalBottomOuts += bottomOut;

    this.newest = i;
    this.head = i + 1 === this.capacity ? 0 : i + 1;
    if (this.count < this.capacity) this.count++;

    return s;
  }

  /** Most recent sample, or a zeroed sample before the first `sample()` call. */
  get latest(): ProbeSample {
    return this.newest >= 0 ? this.ring[this.newest] : this.blank;
  }

  /** Retained samples oldest → newest. Entries are the live ring slots, not copies. */
  history(): ProbeSample[] {
    const n = this.count;
    const out: ProbeSample[] = [];
    if (n === 0) return out;
    const start = this.oldestIndex();
    for (let k = 0; k < n; k++) {
      const idx = start + k;
      out.push(this.ring[idx >= this.capacity ? idx - this.capacity : idx]);
    }
    return out;
  }

  /**
   * Window summary over the retained ring buffer. `stuckEvents`, `bottomOuts` and
   * `airTimeMax` describe the window; the `total*` fields carry the whole run since
   * construction/reset.
   */
  stats(): ProbeStats {
    const n = this.count;
    const hist = [0, 0, 0, 0, 0];
    if (n === 0) {
      return {
        avgArticulationIn: 0,
        maxArticulationIn: 0,
        contactHistogram: hist,
        stuckEvents: 0,
        bottomOuts: 0,
        airTimeMax: 0,
        samples: 0,
        windowSeconds: 0,
        totalStuckEvents: this.totalStuckEvents,
        totalBottomOuts: this.totalBottomOuts,
        totalAirTimeMax: this.totalAirTimeMax,
      };
    }

    const start = this.oldestIndex();
    let artSum = 0;
    let artMax = 0;
    let airMax = 0;
    let stuckEvents = 0;
    let bottomOuts = 0;
    let seconds = 0;

    for (let k = 0; k < n; k++) {
      let idx = start + k;
      if (idx >= this.capacity) idx -= this.capacity;
      const s = this.ring[idx];
      artSum += s.articulationIn;
      if (s.articulationIn > artMax) artMax = s.articulationIn;
      if (s.airTime > airMax) airMax = s.airTime;
      if (s.contacts >= 0 && s.contacts <= 4) hist[s.contacts]++;
      stuckEvents += this.stuckStarted[idx];
      bottomOuts += s.bottomOut;
      seconds += this.steps[idx];
    }

    return {
      avgArticulationIn: artSum / n,
      maxArticulationIn: artMax,
      contactHistogram: hist,
      stuckEvents,
      bottomOuts,
      airTimeMax: airMax,
      samples: n,
      windowSeconds: seconds,
      totalStuckEvents: this.totalStuckEvents,
      totalBottomOuts: this.totalBottomOuts,
      totalAirTimeMax: this.totalAirTimeMax,
    };
  }

  /** Drop the window and every counter; the buffers stay warm. */
  reset(): void {
    this.head = 0;
    this.count = 0;
    this.newest = -1;
    this.time = 0;
    this.airTime = 0;
    this.stuckTime = 0;
    this.wasStuck = false;
    this.totalStuckEvents = 0;
    this.totalBottomOuts = 0;
    this.totalAirTimeMax = 0;
  }

  /** Index of the oldest retained slot. */
  private oldestIndex(): number {
    const back = this.count % this.capacity;
    const idx = this.head - back;
    return idx < 0 ? idx + this.capacity : idx;
  }
}

export default PhysicsProbe;
