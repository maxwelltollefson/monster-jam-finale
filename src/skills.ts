/**
 * Monster Jam 2-WHEEL SKILLS — the "Skills Challenge" measured from physics.
 *
 * What the real event is (Monster Jam / USHRA Skills Challenge, run inside a career event day):
 *   - each driver gets ONE timed run and attempts the two technical maneuvers on two wheels —
 *     a WHEELIE (balanced on the rear axle, riding on the rear tyres) and a DONUT / spin (the
 *     two-wheel donut being the hard one),
 *   - an expert judge and the fans score it equally on CREATIVITY, SKILL and EXECUTION,
 *   - the run is timed: the sport's allotment is ~30 s to qualify and 60 s for a full run, and
 *     failing to fill the time costs a point.
 *
 * This module is the MEASUREMENT half of that (src/judging.ts `scoreSkills` is the judging half:
 * the same 3 judges × 1-10 = /30 scorecard freestyle uses). It consumes the SAME per-step
 * telemetry the freestyle move recogniser reads (`JudgeSnapshot` in src/judging.ts) and measures,
 * every step:
 *
 *   WHEELIE  pitch up past SK.WHEELIE_DEG with the FRONT tyres off the dirt, the REAR tyres
 *            loaded and the truck rolling — the freestyle `wheelie` family's condition, tightened
 *            to the angles a skills judge actually looks at. Two more bands sit above it:
 *            SK.BALANCE_DEG (25 deg — the "balanced" band the judges reward) and SK.SKY_DEG
 *            (55 deg — the two-wheel balance, a sky wheelie). Quality is angle × STABILITY: the
 *            pitch rate has to be calm (SK.WHEELIE_RATE), so a held nose scores, a lucky pop
 *            off a lip does not.
 *   SPIN     yaw rate above SK.SPIN_YAW while the truck is still slow (SK.SPIN_SPEED) —
 *            integrated into ROTATIONS, so one donut = one full 360, and a cyclone (fast, wide)
 *            is the same rotation at a higher rate. Quality is rate × tightness.
 *   VARIETY  the maneuver sequence: wheelie → donut → wheelie. Distinct kinds, TRANSITIONS
 *            between them, and whether both maneuvers were clean.
 *   TIME     the 60 s allotment: seconds filled, minus dead time parked with nothing on.
 *   STUMBLES drops (a hold whose nose slammed down), falls (past SK.FALL_UP_Y), big hits.
 *
 * Thresholds were calibrated against what THIS truck and THIS arena actually produce (measured
 * with `__MJ.stepSim`, Allegiant, 120 Hz — see the notes on SK and SKILL_BARS). Pure logic: no
 * DOM, no randomness, the same run always measures the same numbers.
 */

// ------------------------------------------------------------------ timing ---

/** The skills allotment: one 60 s run (the sport's full-run time). */
export const SKILL_TIME = 60;
/** Seconds on the clock before a run is judged at all (the sport's ~30 s minimum). */
export const SKILL_QUALIFY = 30;

// -------------------------------------------------------------- thresholds ---

/**
 * Every threshold the measurement uses, in one place (`__MJ.skills.rule().thresholds`).
 *
 * Measured reach (Allegiant 2026, 120 Hz fixed steps, headless `__MJ.stepSim`):
 *   - full throttle from a standstill on the flat, traced step by step (`__MJ.reset()`, settle, WOT
 *     2 s): the front tyres leave the dirt for 0.74-0.83 s and the nose peaks at 14.5-15.3 deg,
 *     sitting 12 deg+ for ~0.55 s. That is the launch wheelie / slap wheelie and it is the ONLY
 *     nose-up this truck gives on the flat — there is no torque reaction on the ground,
 *   - driving up a dirt ramp at 30-35 mph: 23-24.5 deg with the fronts OFF for ~0.4 s (measured at
 *     (-11.4, 20.4)); above 25 deg the fronts are back DOWN (a 34 deg slope with all four tyres on
 *     it is terrain, not a wheelie, and is correctly NOT counted),
 *   - a 4WS donut (full throttle + full lock in 4WS): 2.4-2.9 rad/s of yaw held at 11-15 mph,
 *     ~1.7 rad/s on average, so one full 360 takes about 3.6 s,
 *   - a handbrake slide: 2.7 rad/s but at 25-30 mph (a slide, not a donut — above SK.SPIN_SPEED).
 * So 12 deg is the ENTRY (every launch from rest reaches it), 14.9 deg the BALANCED band (the top
 * of a flat launch, and the floor of a ramp one), and 55 deg the sky wheelie. The 0.35 s minimum
 * is what a launch HOLDS 12 deg+ for; a ramp holds its 23 deg for longer, which is why the ramp
 * wheelie scores so much better.
 */
export const SK = {
  // ---- wheelie ----
  /** Nose-up angle that starts a wheelie (rad; 0.21 = 12.0 deg). */
  WHEELIE_PITCH: 0.21,
  /**
   * The BALANCED band the judges reward most (rad; 0.245 = 14.0 deg) — the top of a launch from
   * rest and the floor of a ramp wheelie (23-24.5 deg measured). Quality saturates at 20 deg
   * (SKILL_BARS / `angleQ`), so a ramp wheelie earns every bit of it and a flat pop earns ~a third.
   */
  BALANCE_PITCH: 0.245,
  /** Two-wheel balance: a sky wheelie (rad; 0.96 = 55 deg). */
  SKY_PITCH: 0.96,
  /**
   * The angle at which the WHEELIE QUALITY curve reaches its full value (rad; 0.384 = 22 deg) — a
   * dirt-ramp wheelie measures 23-24.5 deg with the fronts off, so that is the mark.
   */
  FULL_PITCH: 0.384,
  /** Minimum rolling speed (mph) — a parked truck on a bank is not a wheelie. */
  WHEELIE_SPEED: 2,
  /** A hold shorter than this is a hop, not a maneuver (s) — a launch from rest holds ~0.3-0.55 s. */
  WHEELIE_MIN: 0.22,
  /** Pitch rate (rad/s) at which the stability term reaches zero: below it the nose is held. */
  WHEELIE_RATE: 3.0,
  /** Gap (s) the front tyres may flicker back down without ending the hold. */
  WHEELIE_GAP: 0.12,
  // ---- spin / donut ----
  /** Yaw rate that starts a spin (rad/s) — the freestyle donut gate. */
  SPIN_YAW: 1.0,
  /** Yaw rate that earns full marks on the rate term (rad/s). */
  SPIN_YAW_GOOD: 2.4,
  /** Above this forward speed a yaw is a corner or a slide, not a donut (mph). */
  SPIN_SPEED: 16,
  /** Rotations needed before a spin counts as a maneuver (0.4 = ~150 deg). */
  SPIN_MIN_ROT: 0.4,
  /** Gap (s) a spin may drop under the yaw gate without ending. */
  SPIN_GAP: 0.5,
  // ---- stumbles ----
  /** Nose-down pitch rate at the end of a hold that reads as the front slamming down (rad/s). */
  SLAM_RATE: 2.5,
  /** Past this up-vector y the truck is more than ~72 deg over: a fall. */
  FALL_UP_Y: 0.30,
  /** Seconds before another fall can be counted. */
  FALL_COOLDOWN: 1.0,
  /** Vertical speed at touchdown below which the landing is a big hit (m/s). */
  BIG_HIT_YV: -5.5,
  // ---- time ----
  /** Speed (mph) under which a truck with nothing on is parked. */
  DEAD_SPEED: 2,
} as const;

// ------------------------------------------------------------------ types ---

export interface SkillSnapshotLike {
  x: number; y: number; z: number;
  upY: number;
  pitch: number;
  yawRate: number;
  speedMph: number;
  yVel: number;
  contact: boolean[];
  grounded: boolean;
  angSpeed?: number;
}

export type SkillManeuverKind = 'wheelie' | 'spin';

export interface SkillManeuver {
  kind: SkillManeuverKind;
  /** Event clock (s) when the maneuver ENDED. */
  t: number;
  /** Seconds it lasted. */
  dur: number;
  /** Wheelie: peak nose-up angle (deg). Spin: rotations completed. */
  peak: number;
  /** Quality-seconds: the angle/rate quality integrated over the hold. */
  q: number;
  /** True when it ended cleanly (a wheelie whose nose did not slam, a spin with no fall). */
  clean: boolean;
  /** Points the move log shows for it. */
  pts: number;
  /** Human-readable physics behind it. */
  detail: string;
}

export interface SkillSnapshot {
  // ---- the clock ----
  clockUsed: number;
  timeLeft: number;
  timeFrac: number;
  // ---- wheelie ----
  wheelieTime: number;
  balanceTime: number;
  skyTime: number;
  wheelieQ: number;
  bestWheelie: number;
  maxPitchDeg: number;
  wheelieCount: number;
  cleanWheelies: number;
  wheelieNow: boolean;
  // ---- spin ----
  spinTime: number;
  spinRot: number;
  spinQ: number;
  donutCount: number;
  spinCount: number;
  bestSpinRot: number;
  maxYawRate: number;
  spinNow: boolean;
  // ---- variety / execution / time ----
  maneuvers: SkillManeuver[];
  kinds: number;
  transitions: number;
  bothClean: boolean;
  deadTime: number;
  activeFrac: number;
  drops: number;
  falls: number;
  bigHits: number;
  stumbles: number;
  upright: boolean;
}

export type SkillKey = 'wheelie' | 'spin' | 'variety' | 'execution' | 'time';

/**
 * The BARS — the value of each physical measure that earns a criterion its full 1.0.
 *
 * Same idea as the freestyle BARS (src/judging.ts): these are the 1.0 marks, NOT the bar for a
 * good score — half a bar still earns half the criterion. Every number was set from what a 60 s
 * run on THIS truck and THIS arena actually produced, measured headless (`__MJ.stepSim`, 120 Hz,
 * Allegiant) with the scripted runs in scratch/mj/skills-mode:
 *   wheelie-only run (21 launch beats):  wheelieTime 4.3 s, wheelieQ 0.8, balance 0.2 s, sky 0
 *   4WS donut from rest (8.5-9 s):       ~1.2-2.0 rotations, spinQ ~1.3-2.5, 1 donut
 *   ramp wheelie at 30 mph:              0.4 s with the fronts off at 23-24.5 deg, angleQ 1.0
 * so the bars sit at what a GOOD run reaches, not at a fantasy: 3.5 s of wheelie time (a dozen
 * launch beats, or half a dozen ramp hits), 2 quality-seconds, 1.5 s in the balanced band, 4
 * rotations of donut and 3 full 360s. Before they were set to reality (9 s / 5.5 q / 8 rotations)
 * a good run could only reach ~40 % of the wheelie and ~25 % of the spin criterion.
 */
export const SKILL_BARS = {
  // WHEELIE BALANCE
  wheelieTime: 3.5,    // seconds on the rear tyres at 12 deg+
  wheelieQ: 2.0,       // quality-seconds (angle x stability)
  balanceTime: 1.5,    // seconds inside the 14 deg+ balanced band
  skyTime: 0.8,        // seconds at 55 deg+ (the two-wheel balance)
  // SPIN / DONUT
  spinRot: 8.0,        // total rotations (8 x 360 deg — five 8.5 s 4WS donuts measure ~10)
  spinQ: 8.0,          // quality-seconds (rate x tightness)
  donutCount: 6,       // completed full 360s
  spinTime: 28,        // seconds spinning
  // CREATIVITY / VARIETY
  kinds: 2,            // distinct maneuvers (wheelie + spin is the full set)
  transitions: 4,      // wheelie -> spin -> wheelie changes in the sequence
  // EXECUTION
  stumbles: 3,         // drops + falls + big hits that take the whole criterion
  deadFrac: 0.35,      // parked share of the clock that takes the whole criterion
  // TIME
  timeUsed: 1,         // share of the 60 s filled
} as const;

// ---------------------------------------------------------------- helpers ---

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const fin = (v: number, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const RAD2DEG = 57.2958;
const TAU = Math.PI * 2;

interface Hold {
  t: number;          // seconds held
  q: number;          // quality-seconds
  peak: number;       // wheelie: peak deg / spin: rotations
  rot: number;        // spin: rotations this hold
  clean: boolean;
  /** True once the hold has qualified as a maneuver (wheelie >= WHEELIE_MIN, spin >= SPIN_MIN_ROT). */
  counted: boolean;
  /** Spin: full 360s of this hold already banked into `donutCount`. */
  rots: number;
}

/**
 * The 2-Wheel Skills recogniser. Feed it the same per-step telemetry the freestyle `RunTracker`
 * gets (`step`), then read `snapshot()` for the live meters or `score()` for the criteria.
 */
export class SkillTracker {
  /** Seconds of the run on the clock. */
  clockUsed = 0;
  /** The allotment this run is measured against (s). */
  eventTime = SKILL_TIME;

  // accumulators
  wheelieTime = 0; balanceTime = 0; skyTime = 0; wheelieQ = 0;
  bestWheelie = 0; maxPitchDeg = 0; wheelieCount = 0; cleanWheelies = 0;
  spinTime = 0; spinRot = 0; spinQ = 0; donutCount = 0; spinCount = 0; bestSpinRot = 0; maxYawRate = 0;
  deadTime = 0;
  drops = 0; falls = 0; bigHits = 0;
  maneuvers: SkillManeuver[] = [];
  endUpright = true;
  /** Kinds seen LIVE (a hold counts the moment it qualifies) — drives the variety criterion. */
  private seenWheelie = false;
  private seenSpin = false;

  // per-step scratch
  private hold: Hold | null = null;          // the wheelie hold in progress
  private holdKind: SkillManeuverKind | null = null;   // which kind the hold is
  private gapT = 0;
  private prevPitchDeg = 0;
  private havePrev = false;
  private pitchRate = 0;                     // rad/s, + = nose coming up
  private wasGrounded = true;
  private fallOn = false;
  private lastFallAt = -99;
  private prevX = 0; private prevZ = 0;
  private wheelieNow = false;
  private spinNow = false;

  reset(eventTime = SKILL_TIME) {
    this.clockUsed = 0;
    this.eventTime = eventTime;
    this.wheelieTime = this.balanceTime = this.skyTime = this.wheelieQ = 0;
    this.bestWheelie = this.maxPitchDeg = 0;
    this.wheelieCount = this.cleanWheelies = 0;
    this.spinTime = this.spinRot = this.spinQ = 0;
    this.donutCount = this.spinCount = 0; this.bestSpinRot = 0; this.maxYawRate = 0;
    this.deadTime = 0;
    this.drops = this.falls = this.bigHits = 0;
    this.maneuvers = [];
    this.endUpright = true;
    this.seenWheelie = this.seenSpin = false;
    this.hold = null; this.holdKind = null; this.gapT = 0;
    this.prevPitchDeg = 0; this.havePrev = false; this.pitchRate = 0;
    this.wasGrounded = true; this.fallOn = false; this.lastFallAt = -99;
    this.prevX = this.prevZ = 0;
    this.wheelieNow = this.spinNow = false;
  }

  get timeLeft(): number {
    return Math.max(0, this.eventTime - this.clockUsed);
  }

  /** A wheelie hold or a spin is being measured on this step (the HUD's LIVE light). */
  get wheelieActive(): boolean { return this.wheelieNow; }
  get spinActive(): boolean { return this.spinNow; }

  // ----------------------------------------------------------------- step ---

  step(dt: number, snap: SkillSnapshotLike) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    this.clockUsed += dt;
    const t = this.clockUsed;

    const x = fin(snap.x), z = fin(snap.z);
    const upY = Math.max(-1, Math.min(1, fin(snap.upY, 1)));
    const pitch = fin(snap.pitch);
    const yawRate = fin(snap.yawRate);
    const speedMph = Math.abs(fin(snap.speedMph));
    const yVel = fin(snap.yVel);
    const contact = snap.contact || [];
    const c0 = !!contact[0], c1 = !!contact[1], c2 = !!contact[2], c3 = !!contact[3];
    const grounded = !!snap.grounded || c0 || c1 || c2 || c3;

    // a teleport (reset, __MJ.place, the under-terrain snap) is not a maneuver: drop the holds
    const teleport = this.havePrev && Math.hypot(x - this.prevX, z - this.prevZ) > 25;
    this.prevX = x; this.prevZ = z; this.havePrev = true;
    if (teleport) {
      this.hold = null; this.holdKind = null; this.gapT = 0;
      this.wheelieNow = this.spinNow = false;
      this.prevPitchDeg = pitch * RAD2DEG;
      this.pitchRate = 0;
      this.wasGrounded = grounded;
      return;
    }

    const deg = pitch * RAD2DEG;
    const rate = (deg - this.prevPitchDeg) * (Math.PI / 180) / dt;   // rad/s
    this.prevPitchDeg = deg;
    this.pitchRate = rate;
    this.maxPitchDeg = Math.max(this.maxPitchDeg, deg);
    this.maxYawRate = Math.max(this.maxYawRate, Math.abs(yawRate));

    // ---- a big hit: a hard landing takes the judges' eye off the maneuver ----
    if (grounded && !this.wasGrounded && yVel < SK.BIG_HIT_YV) this.bigHits++;
    this.wasGrounded = grounded;

    // ---- a fall: past ~72 deg of tilt, once per scare ----
    if (upY < SK.FALL_UP_Y) {
      if (!this.fallOn && t - this.lastFallAt >= SK.FALL_COOLDOWN) {
        this.fallOn = true;
        this.lastFallAt = t;
        this.falls++;
      }
    } else if (upY > 0.6) {
      this.fallOn = false;
    }

    // ---- WHEELIE: nose up, front tyres off the dirt, rear tyres loaded, rolling ----
    const frontAir = !c0 && !c1;
    const rearDown = c2 || c3;
    const rolling = speedMph > SK.WHEELIE_SPEED;
    const isWheelie = grounded && frontAir && rearDown && rolling && pitch >= SK.WHEELIE_PITCH;

    if (isWheelie) {
      this.wheelieTime += dt;
      const balanced = deg >= SK.BALANCE_PITCH * RAD2DEG;
      const sky = deg >= SK.SKY_PITCH * RAD2DEG;
      if (balanced) this.balanceTime += dt;
      if (sky) this.skyTime += dt;

      // quality: how much angle, held how steadily. Two pieces: the climb from the entry to the
      // balanced band is worth 40 %, and the walk from the balanced band to FULL (22 deg: a ramp
      // wheelie) the other 60 % — so a 14 deg launch pop earns ~0.4 of the angle and a 24 deg
      // ramp wheelie earns all of it, before the stability term has its say.
      const entryDeg = SK.WHEELIE_PITCH * RAD2DEG;
      const balDeg = SK.BALANCE_PITCH * RAD2DEG;
      const fullDeg = SK.FULL_PITCH * RAD2DEG;
      const core = clamp01((deg - entryDeg) / (balDeg - entryDeg));
      const above = clamp01((deg - balDeg) / (fullDeg - balDeg));
      const angleQ = clamp01(0.4 * core + 0.6 * above);
      const stab = clamp01(1 - Math.abs(rate) / SK.WHEELIE_RATE);
      const q = angleQ * (0.4 + 0.6 * stab);
      this.wheelieQ += dt * q;

      if (!this.hold || this.holdKind !== 'wheelie') {
        // the previous hold (a spin, or nothing) is over
        if (this.hold) this.closeHold(t);
        this.hold = { t: 0, q: 0, peak: deg, rot: 0, clean: true, counted: false, rots: 0 };
        this.holdKind = 'wheelie';
      }
      const h = this.hold;
      h.t += dt; h.q += dt * q;
      h.peak = Math.max(h.peak, deg);
      this.gapT = 0;
      // A hold becomes a MANEUVER the moment it has lasted SK.WHEELIE_MIN — counted here rather
      // than at the end of the hold, so a wheelie still in progress when the clock runs out (or
      // when the truck is teleported) is already in the judges' numbers.
      if (!h.counted && h.t >= SK.WHEELIE_MIN) {
        h.counted = true;
        this.wheelieCount++;
        this.bestWheelie = Math.max(this.bestWheelie, h.t);
        this.seenWheelie = true;
      }
      this.wheelieNow = true;
    } else if (this.hold && this.holdKind === 'wheelie') {
      this.gapT += dt;
      if (this.gapT > SK.WHEELIE_GAP) this.closeHold(t);
    }
    this.wheelieNow = isWheelie;

    // ---- SPIN / DONUT: yaw rate at low forward speed, integrated into rotations ----
    const spinning = Math.abs(yawRate) > SK.SPIN_YAW && speedMph < SK.SPIN_SPEED;
    if (spinning) {
      const rateQ = clamp01((Math.abs(yawRate) - SK.SPIN_YAW) / (SK.SPIN_YAW_GOOD - SK.SPIN_YAW));
      // a tight pivot scores over a wide slide: the slower the truck, the tighter the circle
      const tight = 0.5 + 0.5 * clamp01((SK.SPIN_SPEED - speedMph) / SK.SPIN_SPEED);
      const q = rateQ * tight;
      const dRot = (Math.abs(yawRate) * dt) / TAU;
      this.spinTime += dt;
      this.spinRot += dRot;
      this.spinQ += dt * q;

      if (!this.hold || this.holdKind !== 'spin') {
        if (this.hold) this.closeHold(t);
        this.hold = { t: 0, q: 0, peak: 0, rot: 0, clean: true, counted: false, rots: 0 };
        this.holdKind = 'spin';
      }
      const h = this.hold;
      h.t += dt; h.q += dt * q; h.rot += dRot;
      h.peak = Math.max(h.peak, h.rot);
      this.bestSpinRot = Math.max(this.bestSpinRot, h.rot);
      // a spin counts as a maneuver once it has turned SK.SPIN_MIN_ROT, and every full 360 the
      // run completes is banked the moment it lands (live — the flag must not have to wait for
      // the donut to stop)
      if (!h.counted && h.rot >= SK.SPIN_MIN_ROT) {
        h.counted = true;
        this.spinCount++;
        this.seenSpin = true;
      }
      while (h.rots < Math.floor(h.rot + 0.05)) { h.rots++; this.donutCount++; }
      this.gapT = 0;
    } else if (this.hold && this.holdKind === 'spin') {
      this.gapT += dt;
      if (this.gapT > SK.SPIN_GAP) this.closeHold(t);
    }
    this.spinNow = spinning;

    // ---- dead time: parked with nothing on (a fall counts as dead air too) ----
    if (grounded && speedMph < SK.DEAD_SPEED && !spinning && !isWheelie) this.deadTime += dt;

    if (upY < 0.3) this.endUpright = false;
  }

  /**
   * The flag: close whatever is still being held, so the judges' log has the maneuver the run
   * ended on (a donut that was still turning at 0:00 is a donut). Called by `game.endRun`.
   */
  finish(upright = true) {
    if (this.hold) this.closeHold(this.clockUsed);
    if (!upright) this.endUpright = false;
  }

  /**
   * Close the hold in progress: a hold that lasted long enough is a NAMED maneuver in the log
   * (which is what the judges' move log shows), a short one is a hop and is discarded.
   */
  private closeHold(t: number) {
    const h = this.hold;
    const kind = this.holdKind;
    this.hold = null;
    this.holdKind = null;
    this.gapT = 0;
    if (!h || !kind) return;
    if (kind === 'wheelie') {
      if (!h.counted) return;
      // the nose slammed down: the hold ended on a drop, not a ride-off
      const slam = this.pitchRate < -SK.SLAM_RATE;
      if (slam) this.drops++;
      else this.cleanWheelies++;
      h.clean = !slam;
      const pts = Math.max(1, Math.round(h.q * 6));
      this.maneuvers.push({
        kind: 'wheelie', t, dur: h.t, peak: h.peak, q: h.q, clean: h.clean, pts,
        detail: `${h.t.toFixed(1)} s on the rear tyres, ${h.peak.toFixed(0)} deg${slam ? ' — nose slapped down' : ''}`,
      });
    } else {
      if (!h.counted) return;
      const full = h.rots;
      const pts = Math.max(1, Math.round(h.q * 5 + full * 3));
      this.maneuvers.push({
        kind: 'spin', t, dur: h.t, peak: h.peak, q: h.q, clean: h.clean, pts,
        detail: `${h.rot.toFixed(1)} rotations in ${h.t.toFixed(1)} s${full ? ` — ${full} full 360${full > 1 ? 's' : ''}` : ''}`,
      });
    }
  }

  /** Seconds parked with nothing on the clock. */
  private get activeFrac(): number {
    const clock = Math.max(this.clockUsed, 1e-6);
    return clamp01(1 - this.deadTime / clock);
  }

  /** Distinct maneuver kinds the run has performed (counted live — an open hold counts). */
  private kinds(): number {
    return (this.seenWheelie ? 1 : 0) + (this.seenSpin ? 1 : 0);
  }

  /**
   * Wheelie <-> spin changes in the sequence. The closed log gives the history; a hold still in
   * progress adds the change it has already made (so a donut that follows a wheelie is a
   * transition the moment it is under way, not when it stops).
   */
  private transitions(): number {
    let n = 0;
    for (let i = 1; i < this.maneuvers.length; i++) {
      if (this.maneuvers[i].kind !== this.maneuvers[i - 1].kind) n++;
    }
    const openKind = this.hold && this.hold.counted ? this.holdKind : null;
    if (openKind) {
      const last = this.maneuvers.length ? this.maneuvers[this.maneuvers.length - 1].kind : null;
      if (last && last !== openKind) n++;
    }
    return n;
  }

  get stumbles(): number { return this.drops + this.falls + this.bigHits; }

  /** Everything the judges and the HUD read, in one object. */
  snapshot(): SkillSnapshot {
    const kinds = this.kinds();
    return {
      clockUsed: this.clockUsed,
      timeLeft: this.timeLeft,
      timeFrac: clamp01(this.clockUsed / Math.max(1, this.eventTime)),
      wheelieTime: this.wheelieTime,
      balanceTime: this.balanceTime,
      skyTime: this.skyTime,
      wheelieQ: this.wheelieQ,
      bestWheelie: this.bestWheelie,
      maxPitchDeg: this.maxPitchDeg,
      wheelieCount: this.wheelieCount,
      cleanWheelies: this.cleanWheelies,
      wheelieNow: this.wheelieNow,
      spinTime: this.spinTime,
      spinRot: this.spinRot,
      spinQ: this.spinQ,
      donutCount: this.donutCount,
      spinCount: this.spinCount,
      bestSpinRot: this.bestSpinRot,
      maxYawRate: this.maxYawRate,
      spinNow: this.spinNow,
      maneuvers: this.maneuvers.slice(),
      kinds,
      transitions: this.transitions(),
      bothClean: this.cleanWheelies > 0 && this.spinCount > 0 && this.falls === 0,
      deadTime: this.deadTime,
      activeFrac: this.activeFrac,
      drops: this.drops,
      falls: this.falls,
      bigHits: this.bigHits,
      stumbles: this.stumbles,
      upright: this.endUpright && this.falls === 0,
    };
  }

  // --------------------------------------------------------------- criteria ---

  /**
   * The physics -> criteria step: five sub-scores in 0..1, plus the cleanliness factor the judge
   * cards apply and the readable detail behind each number. `scoreSkills()` in src/judging.ts
   * turns this into the three judge cards, so the weighting lives there and the measurement here.
   */
  score(snap?: SkillSnapshot): {
    raw: Record<SkillKey, number>;
    clean: number;
    detail: Record<SkillKey, string>;
  } {
    const s = snap ?? this.snapshot();
    const B = SKILL_BARS;
    const pct = (v: number) => `${Math.round(v * 100)}%`;

    // ---- WHEELIE BALANCE: time on the rear tyres, how good the angle was, the balanced band,
    //      and the two-wheel (sky) balance on top ----
    // TIME ON THE REAR TYRES carries the criterion (half of it) because that is what the sport
    // counts; the angle quality, the balanced band and the sky balance are the differentiators
    // that separate a flat launch pop (~0.5) from a run of ramp wheelies (~1.0).
    const wheelie = clamp01(
      0.50 * clamp01(s.wheelieTime / B.wheelieTime) +
      0.22 * clamp01(s.wheelieQ / B.wheelieQ) +
      0.18 * clamp01(s.balanceTime / B.balanceTime) +
      0.10 * clamp01(s.skyTime / B.skyTime),
    );

    // ---- SPIN / DONUT: rotations made, how fast the truck was spinning, full 360s, time on ----
    const spin = clamp01(
      0.34 * clamp01(s.spinRot / B.spinRot) +
      0.26 * clamp01(s.spinQ / B.spinQ) +
      0.24 * clamp01(s.donutCount / B.donutCount) +
      0.16 * clamp01(s.spinTime / B.spinTime),
    );

    // ---- CREATIVITY / VARIETY: both maneuvers, how often it changed between them, clean ----
    const variety = clamp01(
      0.40 * clamp01(s.kinds / B.kinds) +
      0.36 * clamp01(s.transitions / B.transitions) +
      0.24 * (s.bothClean ? 1 : 0),
    );

    // ---- EXECUTION: stumbles and dead air are what the judges dock ----
    const deadFrac = clamp01(s.deadTime / Math.max(1, s.clockUsed));
    const stumbles = clamp01(1 - s.stumbles / B.stumbles);
    const clean = clamp01(1 - 0.5 * (s.stumbles / Math.max(1, B.stumbles)) - 0.22 * (deadFrac / B.deadFrac));
    const execution = clamp01(0.6 * stumbles + 0.4 * clamp01(1 - deadFrac / B.deadFrac));

    // ---- TIME FILLED: the 60 s allotment, with the parked share taken off ----
    const fill = clamp01(s.clockUsed / (this.eventTime * B.timeUsed));
    const time = clamp01(fill - 0.5 * deadFrac);

    const detail: Record<SkillKey, string> = {
      wheelie: `${s.wheelieTime.toFixed(1)} s on the rear tyres · best ${s.bestWheelie.toFixed(1)} s at ${s.maxPitchDeg.toFixed(0)} deg · ${s.balanceTime.toFixed(1)} s in the ${(SK.BALANCE_PITCH * RAD2DEG).toFixed(0)} deg balance${s.skyTime > 0 ? ` · ${s.skyTime.toFixed(1)} s of two-wheel balance` : ''} · quality ${s.wheelieQ.toFixed(1)} → ${pct(wheelie)}`,
      spin: `${s.spinRot.toFixed(1)} rotations · ${s.donutCount} full 360${s.donutCount === 1 ? '' : 's'} · ${s.spinTime.toFixed(1)} s spinning · best yaw ${s.maxYawRate.toFixed(1)} rad/s → ${pct(spin)}`,
      variety: `${s.kinds}/2 maneuvers · ${s.maneuvers.length} in the log · ${s.transitions} transition${s.transitions === 1 ? '' : 's'} · ${s.bothClean ? 'both clean' : 'not both clean'} → ${pct(variety)}`,
      execution: `${s.stumbles} stumble${s.stumbles === 1 ? '' : 's'} (${s.drops} drop${s.drops === 1 ? '' : 's'}, ${s.falls} fall${s.falls === 1 ? '' : 's'}, ${s.bigHits} big hit${s.bigHits === 1 ? '' : 's'}) · ${s.deadTime.toFixed(1)} s parked → ${pct(execution)}`,
      time: `${s.clockUsed.toFixed(0)} s of ${this.eventTime} filled · ${s.deadTime.toFixed(1)} s parked → ${pct(time)}`,
    };

    return { raw: { wheelie, spin, variety, execution, time }, clean, detail };
  }
}

// ------------------------------------------------------------- HUD (DOM) ---
// The live skills meters live here with the measurement, and inject their own <style> + DOM the
// way src/raceHud.ts and the scorecard CSS do, so index.html needs no markup for them.

const HUD_CSS_ID = 'mjSkillCss';
const HUD_ID = 'mjSkillHud';

/**
 * Placement (hit-tested at 390x844 and 844x390): the panel is `pointer-events: none` — it is a
 * readout, not a control — and it sits where nothing else does:
 *   - portrait: under the CHASSIS panel (which ends ~y 232) and above the steering pad (starts
 *     y 564 at 390x844), left-aligned with both;
 *   - short landscape: directly under the clock, which is the one free band in the middle
 *     (the CAM button and the chassis panel own the left, the pedals the right).
 */
const HUD_CSS = `
#${HUD_ID} { position: fixed; z-index: 23; pointer-events: none; display: none;
  left: calc(14px + var(--safe-l)); top: calc(246px + var(--safe-t));
  width: 154px; padding: 8px 10px; border-radius: 12px;
  background: rgba(8,10,14,.66); border: 1px solid rgba(255,255,255,.14);
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px);
  font-variant-numeric: tabular-nums; font-size: 10px; line-height: 1.3; }
#${HUD_ID}.on { display: block; }
#${HUD_ID} .skHead { display: flex; align-items: baseline; justify-content: space-between;
  font-size: 9px; letter-spacing: 2px; opacity: .6; text-transform: uppercase; margin-bottom: 5px; }
#${HUD_ID} .skLive { font-size: 8.5px; font-weight: 900; letter-spacing: 1px; padding: 1px 5px;
  border-radius: 4px; background: rgba(255,255,255,.1); opacity: .35; }
#${HUD_ID} .skLive.on { opacity: 1; background: #ffd400; color: #14110a; }
#${HUD_ID} .skRow { margin: 0 0 5px; }
#${HUD_ID} .skRow:last-child { margin-bottom: 0; }
#${HUD_ID} .skTop { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
#${HUD_ID} .skK { font-size: 9px; letter-spacing: 1.4px; opacity: .62; text-transform: uppercase; }
#${HUD_ID} .skV { font-size: 11px; font-weight: 800; }
#${HUD_ID} .skBar { height: 5px; border-radius: 3px; background: rgba(255,255,255,.13);
  overflow: hidden; margin-top: 3px; }
#${HUD_ID} .skBar > i { display: block; height: 100%; width: 0%; background: #39d353; }
#${HUD_ID} .skRow.w .skBar > i { background: linear-gradient(90deg,#39d353,#ffd400); }
#${HUD_ID} .skRow.s .skBar > i { background: linear-gradient(90deg,#49b8ff,#9a55ff); }
#${HUD_ID} .skRow.t .skBar > i { background: linear-gradient(90deg,#ffd400,#ff8a00); }
#${HUD_ID} .skRow.act .skV { color: #ffd400; }
#${HUD_ID} .skSub { font-size: 9px; opacity: .5; margin-top: 4px; letter-spacing: .3px; }
@media (orientation: landscape) and (max-height: 560px) {
  /* the clock panel ends at y 84 at 844x390 (measured), so the meter starts 8 px under it */
  #${HUD_ID} { left: 50%; top: calc(92px + var(--safe-t)); transform: translateX(-50%);
    width: 150px; padding: 6px 9px; }
  #${HUD_ID} .skSub { display: none; }
}
`;

export interface SkillHudView {
  /** Seconds left on the 60 s clock. */
  timeLeft: number;
  /** 0..1 of the allotment used. */
  timeFrac: number;
  wheelieNow: boolean;
  spinNow: boolean;
  /** Live wheelie meters. */
  wheelieTime: number;
  balanceFrac: number;
  /** Live spin meters. */
  spinRot: number;
  donutCount: number;
  /** Variety + execution line. */
  transitions: number;
  kinds: number;
  stumbles: number;
}

/** Build the skills meter (once). Safe to call before the HUD is ever shown. */
export function mountSkillHud(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  let host = document.getElementById(HUD_ID);
  if (!host) {
    if (!document.getElementById(HUD_CSS_ID)) {
      const st = document.createElement('style');
      st.id = HUD_CSS_ID;
      st.textContent = HUD_CSS;
      document.head.appendChild(st);
    }
    host = document.createElement('div');
    host.id = HUD_ID;
    host.setAttribute('aria-hidden', 'true');
    host.innerHTML = `
      <div class="skHead"><span>2-Wheel Skills</span><span class="skLive" id="skLive">LIVE</span></div>
      <div class="skRow w" id="skRowW"><div class="skTop"><span class="skK">Wheelie</span><span class="skV" id="skWT">0.0 s</span></div><div class="skBar"><i id="skWB"></i></div></div>
      <div class="skRow s" id="skRowS"><div class="skTop"><span class="skK">Spin</span><span class="skV" id="skST">0.0 rot</span></div><div class="skBar"><i id="skSB"></i></div></div>
      <div class="skRow t" id="skRowT"><div class="skTop"><span class="skK">Time filled</span><span class="skV" id="skTT">0%</span></div><div class="skBar"><i id="skTB"></i></div></div>
      <div class="skSub" id="skSub">no maneuvers yet</div>`;
    document.body.appendChild(host);
  }
  return host;
}

let hudLast: Record<string, string> = {};

/** Show / hide the skills meter (the caller turns it on only while a skills run is on). */
export function showSkillHud(on: boolean): void {
  const host = document.getElementById(HUD_ID);
  if (!host) { if (on) mountSkillHud(); else return; }
  host.classList.toggle('on', !!on);
  if (!on) hudLast = {};
}

/** Write the live meters. Only what changed is written (this runs at the HUD rate). */
export function setSkillHud(v: SkillHudView): void {
  const host = document.getElementById(HUD_ID);
  if (!host || !host.classList.contains('on')) return;
  const put = (id: string, text: string) => {
    if (hudLast[id] === text) return;
    hudLast[id] = text;
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const bar = (id: string, frac: number) => {
    const key = id + ':w';
    const pct = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}`;
    if (hudLast[key] === pct) return;
    hudLast[key] = pct;
    const el = document.getElementById(id);
    if (el) el.style.width = pct + '%';
  };
  const row = (id: string, on: boolean) => {
    const key = id + ':c';
    if (hudLast[key] === String(on)) return;
    hudLast[key] = String(on);
    const el = document.getElementById(id);
    if (el) el.classList.toggle('act', on);
  };

  put('skWT', `${v.wheelieTime.toFixed(1)} s${v.wheelieNow ? ' ▲' : ''}`);
  bar('skWB', v.balanceFrac);
  row('skRowW', v.wheelieNow);
  put('skST', `${v.spinRot.toFixed(1)} rot${v.spinNow ? ' ↻' : ''}`);
  bar('skSB', Math.min(1, v.spinRot / 4));
  row('skRowS', v.spinNow);
  put('skTT', `${Math.round(v.timeFrac * 100)}% · ${Math.ceil(v.timeLeft)}s`);
  bar('skTB', v.timeFrac);
  put('skSub', v.kinds === 0
    ? 'no maneuvers yet'
    : `${v.kinds}/2 maneuvers · ${v.transitions} transitions · ${v.stumbles} stumbles`);
  const live = document.getElementById('skLive');
  if (live) {
    const on = v.wheelieNow || v.spinNow;
    if (hudLast.live !== String(on)) {
      hudLast.live = String(on);
      live.classList.toggle('on', on);
      live.textContent = v.wheelieNow ? 'WHEELIE' : v.spinNow ? 'SPIN' : 'LIVE';
    }
  }
}

/** Everything the HUD needs from a tracker, in one call. */
export function skillHudView(tr: SkillTracker): SkillHudView {
  const s = tr.snapshot();
  return {
    timeLeft: s.timeLeft,
    timeFrac: s.timeFrac,
    wheelieNow: s.wheelieNow,
    spinNow: s.spinNow,
    wheelieTime: s.wheelieTime,
    balanceFrac: Math.min(1, s.wheelieQ / SKILL_BARS.wheelieQ),
    spinRot: s.spinRot,
    donutCount: s.donutCount,
    transitions: s.transitions,
    kinds: s.kinds,
    stumbles: s.stumbles,
  };
}
