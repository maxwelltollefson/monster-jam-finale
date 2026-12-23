/**
 * src/aiDriver.ts — the computer driver for the second truck in RACE mode.
 *
 * It is a DRIVER, not a cheat: the only thing it produces is the same 4 values a human pedal
 * box produces (`forward`, `right`, `brake`, `handbrake`), handed to `truck.drive()`. The truck
 * it drives is a full physical `createTruck()` instance — same engine, same gas-shock
 * suspension, same grip and same colliders as the player's. Nothing here adds grip, torque or
 * downforce; the AI wins or loses by how well it takes a corner. Everything the truck gets that
 * is NOT a pedal — `src/racing.ts`'s AI air/attitude assist (its version of the player's
 * `applyAirPitch`) and `src/rolloverAssist.ts`'s rollover carry — is the same carry the HUMAN
 * truck gets from `src/main.ts`; neither adds one newton the player does not have.
 *
 * The algorithm is three standard pieces plus two pieces this game needs:
 *
 *   1. PURE PURSUIT steering — look at a point `L` metres along the lane polyline (L grows with
 *      speed: ~6 m parked to ~10 m at race pace, the 6-10 m band a racing line wants), and ask
 *      for the steering angle that puts the front axle on the arc through that point:
 *      delta = atan(2 * wheelbase * sin(alpha) / L). `alpha` is the angle between the heading
 *      and the lookahead vector. The request is divided by the truck's own full-lock angle
 *      (TRUCK.frontSteer) so the output is in the same -1..1 units the human's `right` is in,
 *      and it is rate-limited and speed-trimmed so it can never snap the wheel at 30 mph.
 *   2. CURVATURE THROTTLE/BRAKE — the lane is sampled 3-30 m ahead for curvature k, each sample
 *      gives the fastest speed that corner can take at the AI's lateral-g budget
 *      (v = sqrt(a_lat / k)) and the distance to it pays for braking at `brakeG`
 *      (v_allowed = sqrt(v_corner^2 + 2 * brakeG * d)). The minimum is the target speed: above
 *      it the truck brakes, below it the throttle comes in proportionally.
 *   3. STUCK RECOVERY — if the truck has throttle applied and covers no ground (nose in a car,
 *      high-centred in a rut, hung on a ramp), it backs up for a leg with the steering reversed
 *      and then re-aims at the lane. Three legs, then it sits out `stuckCooldown` and gets the
 *      legs back, so it cannot oscillate and cannot park for the rest of the heat either.
 *
 * The two game-specific pieces:
 *   - RUBBER BAND: `speedScale` multiplies the top speed for this step. The race module sets it
 *     from the gap to the player (a few percent, capped), so a heat stays close and the player
 *     can still break away.
 *   - NO FLIGHT RISK: the steering cap fades with speed and the lateral-g budget is kept below
 *     the tyres' measured grip (~0.78 g long / 0.61 g lat), so the AI does not roll itself.
 *
 * Path helpers live here too (`buildPath`, `pointAt`, `curvatureAt`, `projectOnPath`) because
 * racing.ts needs exactly the same polyline maths for lane progress.
 */

/** A lane polyline with cumulative arc length. The full race distance (laps unrolled). */
export interface Path2 {
  pts: Array<{ x: number; z: number }>;
  /** Arc length at each point (m). `cum[0] === 0`, `cum[n-1] === length`. */
  cum: number[];
  length: number;
  /** True when the last point closes back onto the first. */
  closed: boolean;
}

/** What the driver needs to know about its truck this step. */
export interface AiPose {
  x: number;
  z: number;
  /** Heading in the game's yaw convention (rad): 0 = +Z, positive turns towards +X. */
  yaw: number;
  /** Road speed along the heading, m/s (signed: negative = reversing). */
  speed: number;
  /** Body up-axis y (1 upright, 0 on the flank, -1 on the roof). */
  upY: number;
  /** True when at least one tyre is in contact. */
  grounded: boolean;
}

/** The pedals the driver is pressing, in `truck.drive()` units. */
export interface AiOutput {
  forward: number;
  right: number;
  brake: number;
  handbrake: number;
}

export interface AiTuning {
  /** Top speed the driver will ask for (m/s). The rubber band scales this. */
  maxSpeed: number;
  /** Lateral acceleration budget for corners (m/s²). Keep under the tyres' grip. */
  cornerG: number;
  /** Deceleration budget used to plan braking (m/s²). */
  brakeG: number;
  /** m/s the pedal loop lets the truck run over its planned speed before it brakes. */
  over: number;
  /** Lookahead distance at a standstill (m) and per m/s of speed (s), and its ceiling (m). */
  lookMin: number;
  lookGain: number;
  lookMax: number;
  /**
   * CORNER LOOKAHEAD CAP. Pure pursuit aims at a point on the lane `look` metres ahead, and the
   * chord to it cuts INSIDE a bend by about `look^2 / (8 R)`. On the arena ovals that is not a
   * detail: `look` 8 m on a 7 m radius corner aims 4.1 m inside the lane — measured on the WMT
   * arenas, the AI ran 4-6 m off its lane through every corner (Fargo: it came out of the west
   * corner on the OTHER lane's line and drove into the truck parked on the grid; Albuquerque: 4.4
   * m off, straight into a prop the lane itself clears). `cutMax` is the most metres of cut the
   * driver will accept, so on a corner the lookahead becomes `sqrt(8 * cutMax * R)`; `cutLookMin`
   * is the shortest it may go (below about one wheelbase the aim wanders). Set cutMax 0 to
   * disable the cap.
   */
  cutMax: number;
  cutLookMin: number;
  /** How hard the driver follows the steering angle it asked for (1 = exactly). */
  steerGain: number;
  /** Steering units per second the pedal may move (a human cannot snap the wheel either). */
  steerRate: number;
  /** Fraction of the lock that is still available at high speed (1 = no fade). */
  steerFade: number;
  /** Speed above which the fade is fully applied (m/s). */
  steerFadeSpeed: number;
  /** Below this speed with the throttle down counts as "not moving" (m/s). */
  stuckSpeed: number;
  /** How long that has to last before the driver backs up (s). */
  stuckTime: number;
  /** How long one reverse leg lasts (s). */
  reverseTime: number;
  /** Distance the truck must cover per `stuckTime` window to count as moving (m). */
  stuckDist: number;
  /**
   * s of sitting still with every reverse leg already spent before the legs are handed back.
   * The 3-leg cap stops the driver oscillating, but with no way back it also parks a truck that
   * is genuinely wedged (measured: the AI sat at 0 m/s for 120 s against a prop once all three
   * legs were gone). After this cooldown it gets a fresh set and tries again.
   */
  stuckCooldown: number;
}

export const AI_TUNING: AiTuning = {
  maxSpeed: 15.5,
  /**
   * Lateral budget for corners (m/s²). The tyres make ~0.61 g (6.0 m/s²) laterally on flat
   * dirt, and the AI plans `v = sqrt(cornerG / k)` with `k` clamped to a 2.2 m radius, so the
   * margin below the real grip is what decides whether it holds the lane or slides wide: at
   * 5.2 m/s² it arrived at 8.4 m/s into Allegiant's 9 m-radius sweep (7.1 m/s² needed), pushed
   * 12 m off its lane and took 40 m to rejoin. 4.2 m/s² was still too much: the pedal loop
   * settles `over` m/s above the plan (see `over`), so the truck went through the WMT arena
   * 9 m corners at 6.8 m/s — 0.52 g, 86 % of the grip — slid 2.8 m up the road and drove into
   * the truck on the other lane. 3.4 m/s² puts that corner at 5.5 m/s and 0.35 g.
   */
  cornerG: 3.4,
  brakeG: 4.6,
  /** m/s the pedal loop lets the truck run over its planned speed before it brakes. */
  over: 0.3,
  lookMin: 6.0,
  lookGain: 0.26,
  lookMax: 10.5,
  cutMax: 0.5,
  cutLookMin: 4.0,
  steerGain: 1.0,
  steerRate: 3.2,
  steerFade: 0.5,
  steerFadeSpeed: 26,
  stuckSpeed: 0.9,
  stuckTime: 0.9,
  reverseTime: 1.5,
  stuckDist: 0.5,
  stuckCooldown: 2.5,
};

/** Truck geometry the steering maths needs (defaults match truck.ts TRUCK). */
export const AI_TRUCK_GEOM = {
  wheelbase: 3.048,
  /** Full-lock angle of the front axle (rad) — TRUCK.frontSteer. */
  frontSteer: 0.52,
};

// --------------------------------------------------------------------- paths ---

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Wrap an angle to (-pi, pi]. */
export function wrapPi(a: number): number {
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x <= -Math.PI) x += Math.PI * 2;
  return x;
}

/**
 * Build a polyline from `[x, z]` pairs (or `{x, z}` objects), dropping duplicate points and
 * accumulating arc length. `closed` appends the closing segment when the last point is not
 * already on the first.
 */
export function buildPath(points: Array<[number, number] | { x: number; z: number }>, closed = false): Path2 {
  const pts: Array<{ x: number; z: number }> = [];
  for (const p of points || []) {
    const x = Number(Array.isArray(p) ? p[0] : (p as any)?.x);
    const z = Number(Array.isArray(p) ? p[1] : (p as any)?.z);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(prev.x - x, prev.z - z) < 1e-3) continue;
    pts.push({ x, z });
  }
  if (pts.length >= 2 && closed) {
    const a = pts[0], b = pts[pts.length - 1];
    if (Math.hypot(a.x - b.x, a.z - b.z) > 1e-3) pts.push({ x: a.x, z: a.z });
  }
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  }
  return { pts, cum, length: cum.length ? cum[cum.length - 1] : 0, closed };
}

/** Concatenate a path `times` times (a loop run for several laps). */
export function unrollPath(base: Path2, times: number): Path2 {
  const n = Math.max(1, Math.round(times));
  const pts: Array<{ x: number; z: number }> = base.pts.map((p) => ({ x: p.x, z: p.z }));
  if (n === 1) return { pts, cum: base.cum.slice(), length: base.length, closed: base.closed };
  for (let k = 1; k < n; k++) {
    // skip the duplicated join point (base.pts[0] === base.pts[last] for a closed path)
    const from = base.closed ? 1 : 0;
    for (let i = from; i < base.pts.length; i++) pts.push({ x: base.pts[i].x, z: base.pts[i].z });
  }
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  }
  return { pts, cum, length: cum.length ? cum[cum.length - 1] : 0, closed: false };
}

/** Which segment arc distance `s` falls in, and how far along it (0..1). */
function locate(p: Path2, s: number): { i: number; t: number } {
  const n = p.pts.length;
  if (n < 2) return { i: 0, t: 0 };
  let x = s;
  if (p.closed) {
    if (p.length <= 0) return { i: 0, t: 0 };
    x = ((x % p.length) + p.length) % p.length;
  } else {
    x = clamp(x, 0, p.length);
  }
  // binary search: cum is monotonically increasing
  let lo = 0, hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (p.cum[mid] <= x) lo = mid; else hi = mid;
  }
  const seg = p.cum[hi] - p.cum[lo];
  const t = seg > 1e-9 ? (x - p.cum[lo]) / seg : 0;
  return { i: lo, t };
}

/** Position and unit tangent at arc distance `s` (extrapolates straight past the ends). */
export function pointAt(p: Path2, s: number): { x: number; z: number; tx: number; tz: number } {
  const n = p.pts.length;
  if (n === 0) return { x: 0, z: 0, tx: 0, tz: 1 };
  if (n === 1) return { x: p.pts[0].x, z: p.pts[0].z, tx: 0, tz: 1 };
  // allow asking past the end (keep the last tangent, run off the end of the polyline)
  if (!p.closed && s >= p.length) {
    const a = p.pts[n - 2], b = p.pts[n - 1];
    const L = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const tx = (b.x - a.x) / L, tz = (b.z - a.z) / L;
    const over = s - p.length;
    return { x: b.x + tx * over, z: b.z + tz * over, tx, tz };
  }
  const { i, t } = locate(p, s);
  const a = p.pts[i], b = p.pts[Math.min(n - 1, i + 1)];
  const L = Math.hypot(b.x - a.x, b.z - a.z) || 1;
  return {
    x: a.x + (b.x - a.x) * t,
    z: a.z + (b.z - a.z) * t,
    tx: (b.x - a.x) / L,
    tz: (b.z - a.z) / L,
  };
}

/** Signed curvature (1/m, positive = turning towards +X/left) at arc distance `s`. */
export function curvatureAt(p: Path2, s: number, ds = 2.5): number {
  if (p.pts.length < 3) return 0;
  const a = pointAt(p, s - ds);
  const b = pointAt(p, s);
  const c = pointAt(p, s + ds);
  const abx = b.x - a.x, abz = b.z - a.z;
  const bcx = c.x - b.x, bcz = c.z - b.z;
  const acx = c.x - a.x, acz = c.z - a.z;
  const cross = abx * bcz - abz * bcx;
  const la = Math.hypot(abx, abz), lb = Math.hypot(bcx, bcz), lc = Math.hypot(acx, acz);
  const denom = la * lb * lc;
  if (denom < 1e-6) return 0;
  // Menger curvature: 2 * area / (|ab| |bc| |ca|); positive = left turn in (x, z) with +Z forward
  return (2 * cross) / denom;
}

/**
 * Project a world point onto the polyline, searching only within `window` metres of `hintS`
 * (so a lane that loops back on itself cannot snap progress to the wrong lap). Returns the arc
 * distance of the closest point and the distance from the path.
 */
export function projectOnPath(
  p: Path2, x: number, z: number, hintS: number, window = 45,
): { s: number; dist: number } {
  const n = p.pts.length;
  if (n === 0) return { s: 0, dist: Infinity };
  if (n === 1) return { s: 0, dist: Math.hypot(x - p.pts[0].x, z - p.pts[0].z) };
  const lo = Math.max(0, hintS - window);
  const hi = Math.min(p.length, hintS + window);
  let bestS = clamp(hintS, 0, p.length);
  let bestD = Infinity;
  for (let i = 0; i < n - 1; i++) {
    const s0 = p.cum[i], s1 = p.cum[i + 1];
    if (s1 < lo || s0 > hi) continue;
    const a = p.pts[i], b = p.pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-12) continue;
    let t = ((x - a.x) * dx + (z - a.z) * dz) / len2;
    t = clamp(t, 0, 1);
    const px = a.x + dx * t, pz = a.z + dz * t;
    const d = Math.hypot(x - px, z - pz);
    if (d < bestD) {
      bestD = d;
      bestS = s0 + (s1 - s0) * t;
    }
  }
  if (!isFinite(bestD)) {
    // nothing in the window (truck far off the lane): fall back to a full scan
    for (let i = 0; i < n - 1; i++) {
      const a = p.pts[i], b = p.pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-12) continue;
      let t = ((x - a.x) * dx + (z - a.z) * dz) / len2;
      t = clamp(t, 0, 1);
      const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
      if (d < bestD) { bestD = d; bestS = p.cum[i] + (p.cum[i + 1] - p.cum[i]) * t; }
    }
  }
  return { s: bestS, dist: bestD };
}

// -------------------------------------------------------------------- driver ---

interface AiInfo {
  mode: 'drive' | 'reverse' | 'hold' | 'air';
  targetSpeed: number;
  lookAhead: number;
  targetX: number;
  targetZ: number;
  steer: number;
  forward: number;
  brake: number;
  stuckT: number;
  reverseT: number;
  reverseLegs: number;
  speedScale: number;
  errorYaw: number;
}

export class AiDriver {
  tuning: AiTuning;
  readonly info: AiInfo = {
    mode: 'hold', targetSpeed: 0, lookAhead: 0, targetX: 0, targetZ: 0,
    steer: 0, forward: 0, brake: 0, stuckT: 0, reverseT: 0, reverseLegs: 0, speedScale: 1, errorYaw: 0,
  };
  /** Steering actually commanded last step (rate-limited). */
  private steer = 0;
  /** Seconds with the throttle down and no ground being covered. */
  private stuckT = 0;
  /** Seconds left in the current reverse leg. */
  private reverseT = 0;
  /** Which way round the wheel goes in the current reverse leg. */
  private reverseSteer = 0;
  /** Reverse legs used since the truck last made real progress. */
  private reverseLegs = 0;
  /** Seconds spent sitting still with every reverse leg already spent. */
  private deadT = 0;
  /** Where the truck was at the last progress check. */
  private probeX = 0;
  private probeZ = 0;
  private probeT = 0;
  /** Seconds airborne. */
  private airT = 0;

  constructor(public path: Path2, tuning: Partial<AiTuning> = {}) {
    this.tuning = { ...AI_TUNING, ...tuning };
  }

  reset(): void {
    this.steer = 0;
    this.stuckT = 0;
    this.reverseT = 0;
    this.reverseSteer = 0;
    this.reverseLegs = 0;
    this.deadT = 0;
    this.probeT = 0;
    this.airT = 0;
    this.info.mode = 'hold';
  }

  /** Force the next step to start from a known steering value (after a teleport). */
  seedSteer(v = 0): void {
    this.steer = clamp(v, -1, 1);
  }

  /** True while the driver is in a stuck-recovery reverse leg. */
  get reversing(): boolean { return this.reverseT > 0; }

  /**
   * One fixed physics step of driving. `s` is the truck's arc distance along the lane (metres);
   * `speedScale` is the rubber band (1 = the rating's own pace, >1 a little quicker).
   */
  update(dt: number, pose: AiPose, s: number, speedScale = 1): AiOutput {
    const T = this.tuning;
    const info = this.info;
    const scale = clamp(Number.isFinite(speedScale) ? speedScale : 1, 0.5, 1.6);
    info.speedScale = scale;
    const vMax = T.maxSpeed * scale;

    // ---- airborne: keep the wheel where it is, keep a little throttle for the landing ----
    if (!pose.grounded) {
      this.airT += dt;
      if (this.airT > 0.22) {
        info.mode = 'air';
        info.forward = 0.35;
        info.brake = 0;
        info.steer = this.steer;
        info.targetSpeed = vMax;
        return { forward: 0.35, right: this.steer, brake: 0, handbrake: 0 };
      }
    } else {
      this.airT = 0;
    }

    // ---- stuck detection: throttle asked for, no ground covered ----
    const moving = Math.abs(pose.speed) > T.stuckSpeed;
    this.probeT += dt;
    if (this.probeT >= T.stuckTime) {
      const moved = Math.hypot(pose.x - this.probeX, pose.z - this.probeZ);
      if (moved >= T.stuckDist || moving) {
        this.probeX = pose.x;
        this.probeZ = pose.z;
        this.probeT = 0;
        this.stuckT = 0;
        this.deadT = 0;
        if (this.reverseT <= 0) this.reverseLegs = 0;
      } else if (this.reverseT <= 0) {
        this.stuckT += this.probeT;
        this.probeT = 0;
        this.probeX = pose.x;
        this.probeZ = pose.z;
        // every reverse leg is spent and it still has not moved: sit out the cooldown, then
        // hand the legs back so a wedged truck keeps trying instead of parking for the heat
        if (this.reverseLegs >= 3) {
          this.deadT += T.stuckTime;
          if (this.deadT >= T.stuckCooldown) {
            this.deadT = 0;
            this.reverseLegs = 0;
            this.stuckT = 0;
          }
        }
      }
    }

    // ---- reverse leg: back out, wheels turned the other way, then re-aim ----
    if (this.reverseT > 0) {
      this.reverseT = Math.max(0, this.reverseT - dt);
      this.steer = this.reverseSteer;
      info.mode = 'reverse';
      info.steer = this.steer;
      info.forward = -0.8;
      info.brake = 0;
      info.reverseT = this.reverseT;
      info.reverseLegs = this.reverseLegs;
      // once the leg is over the truck re-aims at the lane on the next step (steer 0 first)
      if (this.reverseT === 0) {
        this.steer = 0;
        this.stuckT = 0;
        this.probeT = 0;
        this.probeX = pose.x;
        this.probeZ = pose.z;
      }
      return { forward: -0.8, right: this.steer, brake: 0, handbrake: 0 };
    }
    if (this.stuckT >= T.stuckTime && this.reverseLegs < 3) {
      this.reverseLegs++;
      this.reverseT = T.reverseTime;
      // back up with the wheel turned away from the direction the lane leaves us
      const tgt = pointAt(this.path, s + 8);
      const bearing = Math.atan2(tgt.x - pose.x, tgt.z - pose.z);
      this.reverseSteer = wrapPi(bearing - pose.yaw) > 0 ? 1 : -1;
      this.stuckT = 0;
      this.probeT = 0;
      this.probeX = pose.x;
      this.probeZ = pose.z;
      info.mode = 'reverse';
      info.steer = this.reverseSteer;
      info.forward = -0.8;
      info.brake = 0;
      info.reverseT = this.reverseT;
      info.reverseLegs = this.reverseLegs;
      return { forward: -0.8, right: this.reverseSteer, brake: 0, handbrake: 0 };
    }

    // ---- pure pursuit ----
    let look = clamp(T.lookMin + Math.max(0, pose.speed) * T.lookGain, T.lookMin, T.lookMax);
    // ...but a bend shortens it: pure pursuit's chord cuts inside by look^2 / (8 R), so cap the
    // lookahead at whatever keeps that cut under `cutMax` metres (see AiTuning.cutMax)
    if (T.cutMax > 0) {
      let kNear = 0;
      for (let d = 0; d <= look + 4; d += 2) {
        kNear = Math.max(kNear, Math.abs(curvatureAt(this.path, s + d)));
      }
      if (kNear > 1e-3) {
        const lookCut = Math.sqrt((8 * T.cutMax) / kNear);
        look = Math.max(T.cutLookMin, Math.min(look, lookCut));
      }
    }
    const tgt = pointAt(this.path, s + look);
    const dx = tgt.x - pose.x, dz = tgt.z - pose.z;
    const dist = Math.max(1.0, Math.hypot(dx, dz));
    const bearing = Math.atan2(dx, dz);
    const err = wrapPi(bearing - pose.yaw);
    // delta: the steering angle that puts the front axle on the arc through the target
    const delta = Math.atan2(2 * AI_TRUCK_GEOM.wheelbase * Math.sin(err), dist);
    // the truck's own full-lock angle, in the same units: right = -delta / frontSteer
    // (positive `right` turns right = towards -X = negative yaw in this engine's convention)
    let want = (-delta / AI_TRUCK_GEOM.frontSteer) * T.steerGain;
    // speed-trimmed lock: a monster truck at 30 mph cannot ask for 30 deg either
    const fade = 1 - (1 - T.steerFade) * clamp(Math.abs(pose.speed) / Math.max(1, T.steerFadeSpeed), 0, 1);
    const cap = clamp(fade, 0.2, 1);
    want = clamp(want, -cap, cap);
    // rate limit: the wheel moves at most steerRate units per second
    const maxStep = T.steerRate * dt;
    this.steer += clamp(want - this.steer, -maxStep, maxStep);

    // ---- speed planning from the curvature ahead ----
    let target = vMax;
    const horizon = 8 + Math.max(0, pose.speed) * 2.4;
    for (let d = 2; d <= horizon; d += 3) {
      const k = Math.abs(curvatureAt(this.path, s + d));
      if (k < 1e-3) continue;
      // a hairpin of polyline corners reads as an instantly huge curvature: clamp the radius
      const kk = Math.min(k, 1 / 2.2);
      const vCorner = Math.sqrt(T.cornerG / kk);
      const allowed = Math.sqrt(vCorner * vCorner + 2 * T.brakeG * Math.max(0, d - 2));
      if (allowed < target) target = allowed;
    }
    target = Math.max(2.0, target);

    // ---- pedals ----
    let forward = 0, brake = 0;
    if (pose.speed > target + T.over) {
      brake = clamp((pose.speed - target - T.over) / 1.6, 0, 1);
      forward = 0;
    } else {
      const gain = clamp((target - pose.speed) / 1.4, 0, 1);
      forward = clamp(0.32 + gain * 0.68, 0, 1);
    }

    info.mode = 'drive';
    info.targetSpeed = target;
    info.lookAhead = look;
    info.targetX = tgt.x;
    info.targetZ = tgt.z;
    info.steer = this.steer;
    info.forward = forward;
    info.brake = brake;
    info.stuckT = this.stuckT;
    info.reverseT = this.reverseT;
    info.reverseLegs = this.reverseLegs;
    info.errorYaw = err;
    return { forward, right: this.steer, brake, handbrake: 0 };
  }
}
