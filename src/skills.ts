/**
 * Monster Jam 2-WHEEL SKILLS — the Skills Challenge measured from physics.
 *
 * WHAT THE REAL EVENT IS (Monster Jam / USHRA Skills Challenge, the current stadium TV format):
 *   - the driver gets **TWO CHANCES (two attempts)** at a two-wheel move, and **each attempt may be
 *     a different move**: a WHEELIE (driving on the rear tyres, fronts in the air), a NOSE WHEELIE
 *     (front tyres only), a BICYCLE (driving on the two side tyres), a SKY WHEELIE, or the
 *     donut / cyclone (the alternative some drivers take — and it counts as one of the two),
 *   - attempt 1, then (a respot to the start if needed) attempt 2, which may repeat the move or be
 *     a different one,
 *   - **the section is over the moment the second attempt is done and the judges score it** — there
 *     is no 60-second clock to fill,
 *   - an expert judge and the fans score it equally on CREATIVITY, SKILL and EXECUTION.
 *
 * There is NO picker: the driver just drives, and the tracker NAMES the move it sees from the
 * physics (the same conditions the freestyle move recogniser uses).
 *
 * WHAT THIS TRUCK CAN ACTUALLY HOLD (measured headless, Allegiant 2026, 120 Hz, `__MJ.stepSim`;
 * the numbers below are measurements, not a guess — the probes are in scratch/mj/skills-mode):
 *   - WHEELIE  ✓ rear axle, fronts off: a launch from rest holds 12 deg+ for 0.23-0.55 s (nose
 *              peaks 14.5-15.3 deg), a dirt ramp at 30-35 mph holds 23-24.5 deg with the fronts
 *              off for ~0.4 s, and hard braking from 30 mph puts it on the rear tyres at 22-31 deg
 *              for 0.3-0.5 s before the nose comes back down,
 *   - DONUT    ✓ 4WS full lock from rest: 2.4-3.0 rad/s of yaw at 11-15 mph, 1-4.6 rotations in
 *              an 8.5 s beat (entered rolling it vaults the truck — always start from rest),
 *   - NOSE     ✗ a nose wheelie cannot be HELD: the only nose-down-on-the-fronts state this truck
 *              produces is the ENDO. Braking from 30 mph gives 0.30-0.44 s with the rear axle in
 *              the air at 9-21 deg nose-down (best 0.44 s with a proportional brake) while the
 *              nose keeps rotating at 3-5 rad/s, and it always runs on into a front flip; the
 *              same nose-dive happens by itself as a big wheelie comes down (measured -19 to -35
 *              deg in the 0.3 s after a 38 deg wheelie). It is a landing, not a move, so it is NOT
 *              offered — the tracker reads it as the wheelie coming down (and, if the nose slaps
 *              down at SLAM_RATE, as a slam that costs execution),
 *   - BICYCLE  ✗ two side tyres: 0.08-0.29 s at most (a rolled placement, a hard corner, a wall
 *              glance), never a duration — not a move the tracker can recognise as an attempt,
 *   - SKY      ✗ 55 deg+ nose-up only appears on flip trajectories (70-84 deg measured with the
 *              fronts off, already past the balance point) — the sky wheelie is the top END of the
 *              wheelie (its peak angle feeds both the attempt score and the style term), not a
 *              move of its own.
 *
 * So the section recognises TWO moves from the physics: the WHEELIE and the DONUT / CYCLONE — the
 * two this truck can actually hold for a duration, measured. The driver does not pick: they just
 * drive and the HUD names what the tracker sees.
 *
 * This module is the MEASUREMENT half (src/judging.ts `scoreSkills` is the judging half: the same
 * 3 judges x 1-10 = /30 scorecard freestyle uses). It consumes the SAME per-step telemetry the
 * freestyle move recogniser reads (`JudgeSnapshot` in src/judging.ts) and measures, every step:
 *
 *   THE TWO-WHEEL STATES of all three moves — the same conditions the freestyle recogniser uses.
 *            An ATTEMPT is open while the truck is in ANY of them (through that move's flicker
 *            gap), and the move it turns out to be is the one it spent the most time in,
 *   AN ATTEMPT becomes real (and burns one of the two) the moment it clears a move's gate, but it
 *            is not JUDGED there: a trick is only over when the truck is over it. So it stays open
 *            through the whole move and is closed — judged `landed` — only after THE COMPLETION
 *            HOLD (SKILL_COMPLETE): the truck back on ALL FOUR TYRES, upright, out of every
 *            two-wheel state and not spinning, for a continuous hold. That is the user's rule:
 *            "Let me complete the trick first before judging it." A front-tyre kiss on the way
 *            down, a bounce, a bump or a dip in the spin therefore neither ends the attempt nor
 *            splits it in two — the truck pops back up into the SAME attempt and everything it
 *            did keeps accumulating. A FALL during an attempt (past ~72 deg) ends it as a failed
 *            attempt and still burns one of the two,
 *   THE SECTION ENDS when the second attempt closes — the judges score at that instant. The 60 s
 *            clock is a SAFETY CAP only (SKILL_TIME): a section where nothing ever gets up on two
 *            wheels still ends, and with no attempt at all it is NO SCORE.
 *
 *   THE SETTLE WINDOW (SKILL_SETTLE) is a SEPARATE rule that starts AFTER the close: once an
 *            attempt has been judged — a hit OR a failed one — the tracker is DISARMED and the next
 *            attempt cannot open until the truck has been back on all four tyres, upright and clean
 *            for SKILL_SETTLE seconds. That is the user's rule: "If I do a wheelie over an obstacle
 *            and accidentally hit something else it should not count towards my second trick. There
 *            should be a waiting period before I can start my next trick to be judged." An
 *            accidental bump, hop or ramp nose-kick after the landing therefore counts for NOTHING,
 *            and a truck still tumbling or on its lid never arms the next attempt at all.
 *            Do not merge the two: the completion hold decides WHEN the close happens (the trick
 *            is over), the settle window decides WHEN THE NEXT ATTEMPT MAY OPEN (the driver is
 *            back under control). They use the same `settled` test on purpose — the truck is on
 *            all four tyres, upright, out of every two-wheel state, not spinning — but they are
 *            two clocks in series, so a close is always followed by the full settle window.
 *
 * Pure logic (the HUD panel at the bottom is the one exception: it injects its own <style> + DOM
 * the way src/raceHud.ts does), no randomness, the same run always measures the same numbers.
 */

// ------------------------------------------------------------------ timing ---

/**
 * The SAFETY CAP for the whole section (s). NOT a deadline the player is scored against: the
 * section ends on the second attempt. It exists only so a run where nothing ever happens still
 * ends — at 60 s the judges score what there is (with no attempt at all, that is NO SCORE).
 */
export const SKILL_TIME = 60;
/** The section is TWO attempts. */
export const SKILL_ATTEMPTS = 2;
/** Safety cap per attempt (s): an attempt still on two wheels after this is closed cut off. */
export const SKILL_ATTEMPT_CAP = 20;

/**
 * THE SETTLE WINDOW (s) between two judged attempts — the cooldown.
 *
 * THE RULE (user correction): "If I do a wheelie over an obstacle and accidentally hit something
 * else it should not count towards my second trick. There should be a waiting period before I can
 * start my next trick to be judged."
 *
 * So after EVERY judged attempt — a hit or a failed one — the tracker is DISARMED: no new attempt
 * can open until the truck has been back on all four tyres, upright and driving clean for this
 * long. An accidental second bump (the truck hopping off its own landing, a nose-kick coming off a
 * ramp obstacle, a small second pop) therefore counts for NOTHING instead of becoming attempt 2
 * and ending the section on garbage.
 *
 * The window is a HOLD, not a stopwatch: it only accumulates while the truck is settled (see
 * `SK.SETTLE_UP_Y` / the `clean` test in `step`), and a real bump RESETS it, so a truck still
 * tumbling, sliding or on its lid never arms the next attempt however long it lies there.
 *
 * Why 2.0 s (measured, Allegiant 2026, 120 Hz headless — scratch/mj/skills-mode/cooldown):
 *   - after a wheelie the truck is back on all four tyres ~0.4-0.6 s after the attempt closes (a
 *     brake wheelie rolls out nose-down on two contacts first), so the window really starts then and
 *     the tracker itself arms 2.4-3.8 s after the close (2.4 s braking, 2.7 s coasting, 3.65 s at
 *     full throttle, 3.8 s holding a light throttle),
 *   - every ACCIDENTAL re-pop measured after a landing happened 0.10-1.70 s after the attempt closed
 *     (peaks 13.9-67.9 deg, up to 0.8 s on two wheels), so 2.0 s of clean driving is longer than any
 *     of them,
 *   - a run-up to the next wheelie is 2.0-2.5 s of driving (0-28 mph measured at 2.02 s) and a donut
 *     is entered from rest by choice, so the window expires while the driver sets up — 2.0 s is not
 *     felt as a dead wait,
 *   - and the whole section still finishes well inside the 60 s safety cap (2 attempts x 2.0 s).
 */
export const SKILL_SETTLE = 2.0;

/**
 * THE COMPLETION HOLD (s) — WHEN THE TRICK IS OVER (the close rule).
 *
 * THE RULE (user correction): "The two wheel skills judges too early on a truck. Let me complete
 * the trick first before judging it."
 *
 * An attempt that has cleared a move's gate is a REAL attempt (it has burned one of the two), but
 * it is not judged the moment the front tyres graze the dirt. It stays OPEN — still the driver's
 * trick, still accumulating — until the truck has been **back on all four tyres, upright, out of
 * every two-wheel state and not spinning** (`settled`) for this long without a break. Only then
 * does it close, judged `landed`, and the judges score it.
 *
 * What that buys (measured, Allegiant 2026, 120 Hz headless, scratch/mj/skills-mode/close-timing):
 *   - a front-tyre KISS on the way down (the fronts come back onto the dirt for 0.12-0.4 s while
 *     the nose is still up, then the truck pops back up) is 0.1-0.4 s of settled time, not a
 *     landing: the attempt stays open and the whole trick is credited;
 *   - a DIP in a donut (the yaw rate falls under the spin gate for 0.4-0.6 s and then comes back)
 *     is settled time too — same thing, the spin resumes inside the SAME attempt;
 *   - a wheelie that lands and pops straight back up inside the hold is one attempt, not two;
 *   - and a truck that lands and rolls out (0.4-0.6 s on two or three tyre contacts before all
 *     four are down, plus the landing bounce) is still inside the hold, so the close waits for
 *     all four tyres instead of firing at the first graze.
 *
 * The hold is a HOLD, not a stopwatch (see `SK.COMPLETE_GAP`): it only accumulates while the truck
 * is settled, and a break longer than the gap sends it back to zero — so anything the truck does
 * that is still the trick (up on the rears again, the spin coming back) keeps the attempt open.
 *
 * DO NOT MERGE THIS WITH `SKILL_SETTLE`. This is the CLOSE rule (when the trick is judged);
 * SKILL_SETTLE is the COOLDOWN after the close (when the next attempt may open). They run in
 * series: the hold completes -> the attempt closes -> the settle window starts -> and only when
 * the settle window completes does the tracker arm the next attempt. The accidental-bump
 * protection is untouched by this constant: it is still `SKILL_SETTLE` seconds of clean settling
 * AFTER the close.
 */
export const SKILL_COMPLETE = 0.8;

// -------------------------------------------------------------- thresholds ---

/**
 * Every threshold the measurement uses, in one place (`__MJ.skills.rule().thresholds`).
 *
 * Measured reach (Allegiant 2026, 120 Hz fixed steps, headless `__MJ.stepSim`):
 *   - launch from rest (WOT): the front tyres leave the dirt for 0.74-0.83 s and the nose peaks at
 *     14.5-15.3 deg, sitting 12 deg+ for ~0.55 s,
 *   - dirt ramp at 30-35 mph: 23-24.5 deg with the fronts OFF for ~0.4 s; above 25 deg the fronts
 *     are back DOWN (a 34 deg slope with all four tyres on it is terrain, not a wheelie),
 *   - hard braking from 30 mph: 22-31 deg nose-up with the fronts off (contact 0011) for 0.3-0.5 s,
 *     then the nose keeps rotating down and the truck endos over the front,
 *   - nose-down on the fronts (an endo): 0.30 s flat braking, 0.44 s with a proportional brake,
 *     nose 9-21 deg down with the rear axle in the air; the hold never settles,
 *   - a 4WS donut (full throttle + full lock in 4WS): 2.4-3.0 rad/s of yaw held at 11-15 mph, so
 *     one full 360 takes about 2.2-2.6 s,
 *   - two side tyres: 0.08-0.29 s (not a duration — see the header).
 */
export const SK = {
  // ---- wheelie (rear axle) ----
  /** Nose-up angle that starts a wheelie (rad; 0.21 = 12.0 deg). */
  WHEELIE_PITCH: 0.21,
  /** The BALANCED band the judges reward (rad; 0.245 = 14.0 deg) — the top of a launch pop. */
  BALANCE_PITCH: 0.245,
  /** Two-wheel balance: a sky wheelie (rad; 0.96 = 55 deg). */
  SKY_PITCH: 0.96,
  /** The angle at which the wheelie quality curve reaches its full value (rad; 0.384 = 22 deg). */
  FULL_PITCH: 0.384,
  /** Minimum rolling speed (mph) — a parked truck on a bank is not a wheelie. */
  WHEELIE_SPEED: 2,
  /**
   * THE COMMIT BAND (rad; 0.31 = 17.8 deg): the nose has to come up PAST it for a wheelie to be
   * an attempt at all. Measured: a full-throttle launch from rest pops the fronts off the dirt
   * and peaks at 14.7-15.3 deg for 0.33-0.37 s — that is the launch pop, and it is NOT a hit (it
   * would otherwise burn an attempt every time the driver starts from a standstill!). A ramp /
   * mound / brake wheelie reaches 22-45 deg (measured 35-45 deg off the mounds, 22-31 deg braking
   * from 30 mph), so the band separates the two cleanly with ~2.5 deg of margin above the pop.
   */
  WHEELIE_COMMIT: 0.31,
  /** A hold shorter than this is a hop, not an attempt (s) — a mound wheelie holds 0.22-0.24 s. */
  WHEELIE_MIN: 0.16,
  /** Pitch rate (rad/s) at which the stability term reaches zero: below it the nose is held. */
  WHEELIE_RATE: 3.0,
  /**
   * THE CANDIDATE GAP (s): how long the fronts may be back on the dirt before an attempt that has
   * NOT cleared the commit band yet is thrown away. This is not the close rule any more — a real
   * (registered) attempt is closed by `COMPLETE_HOLD` below — it only decides how long a HOP is
   * remembered, and it stays short on purpose: a hop burns nothing, so a pop of 0.1 s at 25 deg
   * followed by a 0.5 s roll at 15 deg must NOT merge into one registered "wheelie" (measured: the
   * long hold, if it were used here, would register that pair on the 15 deg roll's duration).
   */
  WHEELIE_GAP: 0.12,
  // ---- donut / cyclone ----
  /** Yaw rate that starts a spin (rad/s) — the freestyle donut gate. */
  SPIN_YAW: 1.0,
  /** Yaw rate that earns full marks on the rate term (rad/s). */
  SPIN_YAW_GOOD: 2.4,
  /** Above this forward speed a yaw is a corner or a slide, not a donut (mph). */
  SPIN_SPEED: 16,
  /** Rotations needed before a spin counts as an attempt (0.4 = ~150 deg). */
  SPIN_MIN_ROT: 0.4,
  /**
   * THE CANDIDATE GAP (s): how long a spin may drop under the yaw gate without throwing away a
   * spin that has NOT cleared its gate yet (see WHEELIE_GAP). The close rule for a registered
   * donut is `COMPLETE_HOLD` below.
   */
  SPIN_GAP: 0.5,
  // ---- stumbles ----
  /** Nose-down pitch rate at the end of a wheelie that reads as the front slamming down (rad/s). */
  SLAM_RATE: 2.5,
  /** Past this up-vector y the truck is more than ~72 deg over: a FALL (a failed attempt). */
  FALL_UP_Y: 0.30,
  /** Seconds before another fall can be counted. */
  FALL_COOLDOWN: 1.0,
  /** Vertical speed at touchdown below which the landing is a big hit (m/s). */
  BIG_HIT_YV: -5.5,
  // ---- the settle window between two judged attempts (the cooldown, see SKILL_SETTLE) ----
  /**
   * Seconds of CONTINUOUS clean settling owed before the next attempt can arm (the cooldown).
   * Duplicated from `SKILL_SETTLE` so `__MJ.skills.rule().thresholds` carries it with the rest.
   */
  SETTLE_TIME: SKILL_SETTLE,
  /**
   * upY at or above which the truck counts as upright for the settle test (0.75 = ~41 deg of
   * tilt — the same gate the run's reset rule uses in src/game.ts, and far above the 0.35
   * hang-up gate, so a truck on its flank or its lid can never satisfy it).
   */
  SETTLE_UP_Y: 0.75,
  /**
   * Gap (s) the settle test may drop out for without RESTARTING the window: a tyre skipping over
   * the dirt at speed is not a bump. A real bump (air, a two-wheel state, a spin) is longer than
   * this and resets the window to zero.
   */
  SETTLE_GAP: 0.25,
  // ---- the completion hold (the CLOSE rule — when the trick is over, see SKILL_COMPLETE) ----
  /**
   * Seconds of CONTINUOUS settled four-wheel time before a registered attempt is judged. Mirrors
   * `SKILL_COMPLETE` so `__MJ.skills.rule().thresholds` carries it with the rest.
   */
  COMPLETE_HOLD: SKILL_COMPLETE,
  /**
   * Gap (s) the settled test may drop out for without RESTARTING the completion hold: a tyre
   * skipping over the dirt at speed. A longer break (the truck up on the rears again, the spin
   * coming back, air under the tyres) is still the trick, and resets the hold to zero — the
   * attempt stays open and keeps accumulating.
   */
  COMPLETE_GAP: 0.2,
  // ---- dead time (a diagnostic only: nothing scores it any more) ----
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

/** The two-wheel moves the tracker can NAME from the physics. */
export type SkillManeuverKind = 'wheelie' | 'donut';

/**
 * The moves the section recognises — the two this truck can hold for a duration, measured (see the
 * header: a nose wheelie, a bicycle and a sky wheelie are not holdable in this physics).
 */
export const SKILL_MANEUVERS: { kind: SkillManeuverKind; name: string; short: string; blurb: string }[] = [
  { kind: 'wheelie', name: 'Wheelie', short: 'WHEELIE', blurb: 'up on the rear axle, fronts in the air' },
  { kind: 'donut', name: 'Donut', short: 'DONUT', blurb: 'the two-wheel spin — the cyclone route' },
];

/** The display name for a move. */
export function maneuverName(kind: SkillManeuverKind): string {
  const m = SKILL_MANEUVERS.find((x) => x.kind === kind);
  return m ? m.name : 'Two-wheeler';
}

/** Where an attempt ended. `landed` = a hit; `short` is a hop that never qualified. */
export type SkillAttemptEnd = 'landed' | 'fell' | 'capped' | 'short';

/** ONE attempt — the unit the judges score. */
export interface SkillAttempt {
  /** 1 = the first attempt, 2 = the second. */
  n: number;
  /** The move the tracker SAW (the state the truck spent most of the attempt in). */
  kind: SkillManeuverKind;
  /** Event clock (s) when the attempt CLOSED. */
  t: number;
  /** Seconds the truck was in that move's two-wheel state. */
  dur: number;
  /** Wheelie: peak angle (deg). Donut: rotations. */
  peak: number;
  /** Quality-seconds (angle x stability, or rate x tightness). */
  q: number;
  /** Donut: rotations made. Wheelie: 0. */
  rot: number;
  /** Donut: full 360s completed. */
  rots: number;
  /** It reached the move's minimum hold, so it IS an attempt (a 0.1 s hop is not). */
  registered: boolean;
  /** It was a hit: registered and the truck came back down on all four tyres. */
  landed: boolean;
  /** The truck went over (upY < FALL_UP_Y) — a failed attempt that still burned one. */
  fell: boolean;
  /** Cut off by the per-attempt safety cap. */
  capped: boolean;
  /** The nose slammed down at the end of a wheelie. */
  slam: boolean;
  /** registered && landed && !slam — the clean hit. */
  clean: boolean;
  /** 0..1 — what the judges read for this attempt. */
  score: number;
  /** Points the maneuver log shows for it. */
  pts: number;
  /** Readable physics behind it. */
  detail: string;
  end: SkillAttemptEnd;
}

export interface SkillSnapshot {
  // ---- the clock (the safety cap only) ----
  clockUsed: number;
  timeLeft: number;
  timeFrac: number;
  // ---- the section ----
  /** Every attempt that counted (banked), in order. */
  attempts: SkillAttempt[];
  /** Hits banked: attempts that registered and landed. 0..2 */
  hits: number;
  /** Attempts burned (a landed hit or a failed attempt). 0..2 */
  attemptsUsed: number;
  attemptsLeft: number;
  /** Both attempts are gone: the section is over. */
  sectionOver: boolean;
  /** Why it ended ('' while it has not): 'hits' = both landed, 'attempts' = used up without. */
  endCause: '' | 'hits' | 'attempts';
  /** The two attempts were DIFFERENT moves (the creativity credit). */
  twoMoves: boolean;
  // ---- the settle window between two judged attempts (the cooldown) ----
  /** A judged attempt just closed: the truck is settling and NO new attempt can arm yet. */
  cooling: boolean;
  /** Seconds of clean settling still owed before the next attempt arms (0 when armed). */
  cooldownRemaining: number;
  /** The tracker will accept a new attempt right now (not cooling, and attempts left). */
  armed: boolean;
  // ---- the attempt in progress ----
  live: boolean;
  /** The open attempt's number (1 or 2; 0 when no attempt is open) — which pip is LIVE. */
  liveAttempt: number;
  /** The move the open attempt is currently reading as, or null. */
  liveKind: SkillManeuverKind | null;
  liveDur: number;
  livePeak: number;
  liveQ: number;
  liveRot: number;
  liveRegistered: boolean;
  // ---- THE COMPLETION HOLD (the close rule: the truck is down and settling toward the judging) ----
  /** A registered attempt is open and the truck is down: the hold toward the close is counting. */
  completing: boolean;
  /** Seconds of settled four-wheel time accumulated toward the close (0 when not completing). */
  holdT: number;
  /** Seconds of settling still owed before the attempt closes (0 when not completing). */
  holdLeft: number;
  /** How far through the completion hold (0-1) — the bar. */
  holdFrac: number;
  // ---- diagnostics (what the truck did all run; the scorecard's log and the probes) ----
  inState: boolean;
  /** Which two-wheel state is on THIS step (null when four wheels). */
  stateNow: SkillManeuverKind | null;
  wheelieTime: number;
  balanceTime: number;
  skyTime: number;
  wheelieQ: number;
  bestWheelie: number;
  maxPitchDeg: number;
  spinTime: number;
  spinRot: number;
  spinQ: number;
  donutCount: number;
  maxYawRate: number;
  deadTime: number;
  activeFrac: number;
  drops: number;
  falls: number;
  bigHits: number;
  stumbles: number;
  upright: boolean;
}

/**
 * The judges' three criteria — the three the sport actually names for the Skills Challenge:
 * CREATIVITY, SKILL and EXECUTION (an expert judge and the fans score them equally).
 */
export type SkillKey = 'creativity' | 'skill' | 'execution';

/**
 * The BARS — the value of each measure that earns a criterion its full 1.0.
 *
 * Set from what THIS truck and THIS arena actually produced per attempt, measured headless
 * (`__MJ.stepSim`, 120 Hz, Allegiant) with the scripted runs in scratch/mj/skills-mode:
 *   launch wheelie   0.23-0.55 s held, nose 12-16 deg, quality-seconds q 0.10-0.22
 *   ramp wheelie     0.4 s with the fronts off at 23-24.5 deg, q ~0.35 (angleQ 1.0)
 *   brake wheelie    0.3-0.5 s at 22-31 deg (fronts off), q 0.2-0.4
 *   4WS donut        1-2.7 rotations in an 8.5 s beat, q 1.5-3.5
 *   nose wheelie     0.30-0.44 s at 9-21 deg nose-down, q 0.05-0.15
 * so a GOOD attempt in each route is the 1.0 mark: 0.55 s and 0.30 q-seconds of wheelie, 2.5
 * rotations and 2 q-seconds of donut, 0.40 s and 0.12 q-seconds of nose wheelie.
 */
export const SKILL_BARS = {
  /** Quality-seconds of ONE attempt that earn the quality term its 1.0. */
  attQ: { wheelie: 0.22, donut: 2.4 },
  /** Seconds in the two-wheel state that earn the hold term its 1.0. */
  attDur: { wheelie: 0.28, donut: 6.0 },
  /** The peak measure that earns the peak term its 1.0 (deg, or rotations for the donut). */
  attPeak: { wheelie: 30, donut: 2.5 },
  /** Where the peak ramp STARTS: the flat launch-pop ceiling, so a pop scores 0 on it. */
  attPeakFloor: { wheelie: 15, donut: 0.4 },
  /** The weaker attempt's share of SKILL (the best carries 1 - this). */
  secondShare: 0.38,
  /** A failed attempt (a fall) scores this share of what it measured. */
  fellShare: 0.45,
  /** An attempt cut off by the per-attempt cap scores this share. */
  cappedShare: 0.6,
  /** CREATIVITY: how hard each move is (the sport's own difficulty ladder). */
  diff: { wheelie: 0.50, donut: 0.85 },
  /** CREATIVITY: the "show" mark past the commit band (a big wheelie / a cyclone). */
  stylePeak: { wheelie: 34, donut: 3.0 },
  /** CREATIVITY: where the style ramp starts. */
  styleFloor: { wheelie: 18, donut: 1.0 },
  /** CREATIVITY: the credit for a GENUINELY DIFFERENT second move (both landed / only one). */
  differentBoth: 1.0,
  differentOne: 0.5,
  /** CREATIVITY: the shares the criterion is made of (sum = 1). */
  creativityShares: { bestMove: 0.30, secondMove: 0.20, style: 0.25, different: 0.15, stepUp: 0.10 },
  /** EXECUTION: falls that take the whole of their term. */
  falls: 2,
  /** EXECUTION: nose slams that take the whole of their term. */
  slams: 2,
} as const;

// ---------------------------------------------------------------- helpers ---

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const fin = (v: number, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const RAD2DEG = 57.2958;
const TAU = Math.PI * 2;

/** One open attempt: what the truck has done in each of the two two-wheel states. */
interface OpenAttempt {
  dur: Record<SkillManeuverKind, number>;
  q: Record<SkillManeuverKind, number>;
  /** Wheelie: peak nose-up deg. Donut: rotations. */
  peak: Record<SkillManeuverKind, number>;
  rot: number;
  rots: number;
  /** Seconds the two-wheel state has been OFF inside this attempt (the candidate gap). */
  gapT: number;
  /**
   * THE COMPLETION HOLD: seconds of settled four-wheel time accumulated toward the close, and
   * seconds of the break taken out of it (the gap tolerance). Only a REGISTERED attempt uses
   * these — a candidate that never cleared its gate is still dropped on `gapT`.
   */
  holdT: number;
  holdGapT: number;
  /** The nose was seen slapping down out of this wheelie (latched while it happens). */
  slamSeen: boolean;
  registered: boolean;
  /**
   * The move whose gate this attempt CLEARED — the move it reads as from the moment it counts.
   * (Not simply the longest state: a wheelie that clears its gate and then rolls into a quarter
   * of a donut is still a WHEELIE attempt.)
   */
  kind: SkillManeuverKind | null;
  /** The attempt number, set when it registers (1 or 2). */
  n: number;
}

const KIND_ORDER: SkillManeuverKind[] = ['wheelie', 'donut'];

/** The move an attempt reads as: the state the truck spent the most time in. */
function kindOfAttempt(a: OpenAttempt): SkillManeuverKind {
  let best: SkillManeuverKind = 'wheelie';
  let bestDur = -1;
  for (const k of KIND_ORDER) {
    if (a.dur[k] > bestDur + 1e-9) { bestDur = a.dur[k]; best = k; }
  }
  return best;
}

/**
 * The 2-Wheel Skills recogniser. Feed it the same per-step telemetry the freestyle `RunTracker`
 * gets (`step`), then read `snapshot()` for the live meters or `score()` for the criteria.
 *
 * TWO attempts, and each may be a different move. An attempt opens when the truck gets into ANY
 * two-wheel state, becomes a real attempt (and burns one of the two) once it holds that move's
 * minimum, and stays OPEN until the trick is over: it closes — a HIT, judged `landed` — only
 * after the truck has been back on all four tyres, upright, out of every two-wheel state and not
 * spinning for `SKILL_COMPLETE` seconds (THE COMPLETION HOLD). A fall closes it as a failed
 * attempt, and it still burns one.
 *
 * After EVERY closed attempt the tracker enters the SETTLE WINDOW (`cooling`): no new attempt can
 * open until the truck has been on all four tyres, upright and clean for SKILL_SETTLE seconds,
 * so an accidental bump after the landing counts for nothing.
 */
export class SkillTracker {
  /** The clock the run has used (the safety cap counts this down). */
  clockUsed = 0;
  /** The safety cap this run is measured against (s). */
  eventTime = SKILL_TIME;

  // ---- the section ----
  /** Every attempt that counted (banked), in order (max 2). */
  attempts: SkillAttempt[] = [];
  /** Attempts burned (a landed hit or a failed attempt). */
  attemptsUsed = 0;
  /** Hits banked (registered and landed). */
  hits = 0;

  // ---- diagnostics ----
  wheelieTime = 0; balanceTime = 0; skyTime = 0; wheelieQ = 0;
  bestWheelie = 0; maxPitchDeg = 0; wheelieCount = 0;
  spinTime = 0; spinRot = 0; spinQ = 0; donutCount = 0; maxYawRate = 0;
  deadTime = 0;
  drops = 0; falls = 0; bigHits = 0;
  endUpright = true;

  // per-step scratch
  private att: OpenAttempt | null = null;
  private stateNow: SkillManeuverKind | null = null;
  private prevPitchDeg = 0;
  private havePrev = false;
  private pitchRate = 0;
  private wasGrounded = true;
  private fallOn = false;
  private lastFallAt = -99;
  private prevX = 0; private prevZ = 0;
  // ---- the settle window between two judged attempts (the cooldown) ----
  /** A judged attempt just closed: the next one may not arm until the truck has settled. */
  private coolOn = false;
  /** Seconds of CONTINUOUS clean settling accumulated since the cooldown began. */
  private coolT = 0;
  /** Seconds the settle test has been failing inside the current cooldown (the gap tolerance). */
  private coolGapT = 0;

  reset(eventTime = SKILL_TIME) {
    this.clockUsed = 0;
    this.eventTime = eventTime;
    this.attempts = [];
    this.attemptsUsed = 0;
    this.hits = 0;
    this.wheelieTime = this.balanceTime = this.skyTime = this.wheelieQ = 0;
    this.bestWheelie = this.maxPitchDeg = this.wheelieCount = 0;
    this.spinTime = this.spinRot = this.spinQ = this.donutCount = 0;
    this.maxYawRate = 0;
    this.deadTime = 0;
    this.drops = this.falls = this.bigHits = 0;
    this.endUpright = true;
    this.att = null;
    this.stateNow = null;
    this.prevPitchDeg = 0; this.havePrev = false; this.pitchRate = 0;
    this.wasGrounded = true; this.fallOn = false; this.lastFallAt = -99;
    this.prevX = this.prevZ = 0;
    // the section starts ARMED: the first attempt may begin the moment the clock runs
    this.coolOn = false; this.coolT = 0; this.coolGapT = 0;
  }

  get timeLeft(): number {
    return Math.max(0, this.eventTime - this.clockUsed);
  }

  /** In one of the two-wheel states on this step (the HUD's LIVE light). */
  get inState(): boolean { return this.stateNow !== null; }
  /** An attempt is open right now (up on two wheels, or inside the completion hold). */
  get attemptOpen(): boolean { return !!this.att; }
  /** The move the open attempt is reading as right now. */
  get liveKind(): SkillManeuverKind | null {
    return this.att ? (this.att.kind ?? kindOfAttempt(this.att)) : null;
  }
  /** The open attempt's number (1 or 2); 0 when no attempt is open. */
  get liveAttempt(): number { return this.att ? this.att.n : 0; }
  /**
   * THE COMPLETION HOLD is counting: a REGISTERED attempt is open and the truck is down and
   * settling toward the close. This is the "the trick is over, wait for the truck to be properly
   * back on all four" state — it is NOT the settle window (that one starts after the close).
   */
  get completing(): boolean { return !!this.att && this.att.registered && this.att.holdT > 0; }
  /** Seconds of settled time banked toward the close. */
  get holdT(): number { return this.att ? this.att.holdT : 0; }
  /** Seconds of settling still owed before the attempt closes. */
  get holdLeft(): number { return this.completing ? Math.max(0, SK.COMPLETE_HOLD - this.att!.holdT) : 0; }
  /** Both attempts are gone: the section is over and the judges score. */
  get sectionOver(): boolean { return this.attemptsUsed >= SKILL_ATTEMPTS && !this.att; }
  /**
   * THE SETTLE WINDOW (the cooldown): a judged attempt has just closed and the truck has not yet
   * been back on all four tyres, upright and clean for `SKILL_SETTLE`. While this is true NO new
   * attempt can open, so an accidental bump / hop / nose-kick after the landing counts for nothing.
   */
  get cooling(): boolean { return this.coolOn; }
  /** Seconds of clean settling still owed before the next attempt can arm (0 when armed). */
  get cooldownRemaining(): number { return this.coolOn ? Math.max(0, SK.SETTLE_TIME - this.coolT) : 0; }
  /** The tracker will accept a new attempt right now (not cooling, attempts left). */
  get armed(): boolean { return !this.coolOn && this.attemptsUsed < SKILL_ATTEMPTS; }
  /** Why the section ended ('' while it has not). */
  get endCause(): '' | 'hits' | 'attempts' {
    if (!this.sectionOver) return '';
    return this.hits >= SKILL_ATTEMPTS ? 'hits' : 'attempts';
  }
  get attemptsLeft(): number { return Math.max(0, SKILL_ATTEMPTS - this.attemptsUsed); }
  /** Both attempts were different moves. */
  get twoMoves(): boolean {
    return this.attempts.length >= 2 && this.attempts[0].kind !== this.attempts[1].kind;
  }

  /** The minimum hold of a move (s, or rotations for the donut). */
  private minOf(kind: SkillManeuverKind): number {
    return kind === 'donut' ? SK.SPIN_MIN_ROT : SK.WHEELIE_MIN;
  }
  /** The gap the move's state may drop out for without ending the attempt (the candidate gap). */
  private gapOf(kind: SkillManeuverKind): number {
    return kind === 'donut' ? SK.SPIN_GAP : SK.WHEELIE_GAP;
  }
  /**
   * Has the attempt done enough to count as that move? A wheelie has to be HELD (SK.WHEELIE_MIN)
   * and has to come up PAST THE COMMIT BAND (SK.WHEELIE_COMMIT) — a flat launch pop clears the
   * first and fails the second; the donut has to turn, the nose wheelie has to be held.
   */
  private reachesMin(a: OpenAttempt, kind: SkillManeuverKind): boolean {
    if (kind === 'donut') return a.rot >= SK.SPIN_MIN_ROT;
    return a.dur.wheelie >= SK.WHEELIE_MIN && a.peak.wheelie >= SK.WHEELIE_COMMIT * RAD2DEG;
  }

  /**
   * Which move has cleared its own gate inside this attempt (null until one has). If both have,
   * the one the truck spent longer in is the attempt.
   */
  private gateKind(a: OpenAttempt): SkillManeuverKind | null {
    const w = this.reachesMin(a, 'wheelie');
    const d = this.reachesMin(a, 'donut');
    if (w && d) return a.dur.donut > a.dur.wheelie ? 'donut' : 'wheelie';
    if (w) return 'wheelie';
    if (d) return 'donut';
    return null;
  }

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

    // a teleport (reset, __MJ.place, the under-terrain snap) is not a maneuver: whatever is open
    // closes there — a real attempt is BANKED (the driver respotted after it, which is what the
    // rules allow between the two attempts), a hop is simply dropped
    const teleport = this.havePrev && Math.hypot(x - this.prevX, z - this.prevZ) > 25;
    this.prevX = x; this.prevZ = z; this.havePrev = true;
    if (teleport) {
      if (this.att && this.att.registered) {
        this.closeAttempt(t, this.stateNow ? 'capped' : 'landed');
      }
      this.att = null;
      this.stateNow = null;
      this.prevPitchDeg = pitch * RAD2DEG;
      this.pitchRate = 0;
      this.wasGrounded = grounded;
      // a respot lands the truck somewhere new: settling accumulated before it proves nothing
      // about the new placement, so the settle window restarts (the cooldown itself continues)
      this.coolT = 0;
      this.coolGapT = 0;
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
    let fallEvent = false;
    if (upY < SK.FALL_UP_Y) {
      if (!this.fallOn && t - this.lastFallAt >= SK.FALL_COOLDOWN) {
        this.fallOn = true;
        this.lastFallAt = t;
        this.falls++;
        fallEvent = true;
      }
    } else if (upY > 0.6) {
      this.fallOn = false;
    }

    // ---- the two moves this truck can hold, the conditions the freestyle recogniser uses ----
    const frontAir = !c0 && !c1;
    const rearDown = c2 || c3;
    const rolling = speedMph > SK.WHEELIE_SPEED;
    const spinOn = grounded && Math.abs(yawRate) > SK.SPIN_YAW && speedMph < SK.SPIN_SPEED;
    // a WHEELIE is not a spin: a 4WS donut lifts the nose as it breaks traction, and that lift is
    // the donut biting, not a wheelie attempt (measured: a full-lock 4WS donut pops the fronts off
    // for ~0.19 s @ 33 deg and would otherwise register the attempt as a WHEELIE)
    const wheelieOn = grounded && frontAir && rearDown && rolling && pitch >= SK.WHEELIE_PITCH && !spinOn;

    // ---- per-step quality of each state (the diagnostics count both) ----
    let qw = 0, qs = 0, dRot = 0;
    if (wheelieOn) {
      this.wheelieTime += dt;
      const balanced = deg >= SK.BALANCE_PITCH * RAD2DEG;
      const sky = deg >= SK.SKY_PITCH * RAD2DEG;
      if (balanced) this.balanceTime += dt;
      if (sky) this.skyTime += dt;
      const entryDeg = SK.WHEELIE_PITCH * RAD2DEG;
      const balDeg = SK.BALANCE_PITCH * RAD2DEG;
      const fullDeg = SK.FULL_PITCH * RAD2DEG;
      const core = clamp01((deg - entryDeg) / (balDeg - entryDeg));
      const above = clamp01((deg - balDeg) / (fullDeg - balDeg));
      const angleQ = clamp01(0.4 * core + 0.6 * above);
      const stab = clamp01(1 - Math.abs(rate) / SK.WHEELIE_RATE);
      qw = angleQ * (0.4 + 0.6 * stab);
      this.wheelieQ += dt * qw;
      this.bestWheelie = Math.max(this.bestWheelie, dt);
    }
    if (spinOn) {
      const rateQ = clamp01((Math.abs(yawRate) - SK.SPIN_YAW) / (SK.SPIN_YAW_GOOD - SK.SPIN_YAW));
      // a tight pivot scores over a wide slide: the slower the truck, the tighter the circle
      const tight = 0.5 + 0.5 * clamp01((SK.SPIN_SPEED - speedMph) / SK.SPIN_SPEED);
      qs = rateQ * tight;
      dRot = (Math.abs(yawRate) * dt) / TAU;
      this.spinTime += dt;
      this.spinRot += dRot;
      this.spinQ += dt * qs;
    }

    // which state is on this step (they exclude each other: a spin is never read as a wheelie)
    const onKind: SkillManeuverKind | null = wheelieOn ? 'wheelie' : spinOn ? 'donut' : null;
    const prevState = this.stateNow;
    this.stateNow = onKind;

    // ---- THE SETTLED TEST — the one condition both clocks read ----
    // The truck is BACK ON ALL FOUR TYRES (every wheel in contact), UPRIGHT (upY >= 0.75, ~41 deg of
    // tilt — the same gate the cooldown uses and far above the 0.35 hang-up gate, so a truck on its
    // flank or its lid can never satisfy it), out of BOTH two-wheel states and not spinning.
    //
    // It is read by TWO different rules on purpose: the completion hold (below) uses it to decide
    // WHEN A TRICK IS OVER and the attempt closes, and the settle window uses it to decide WHEN THE
    // NEXT ATTEMPT MAY OPEN. Same test, two clocks in series — see SKILL_COMPLETE / SKILL_SETTLE.
    const settled = grounded && c0 && c1 && c2 && c3 && upY >= SK.SETTLE_UP_Y && !onKind
      && Math.abs(yawRate) < SK.SPIN_YAW;

    // ---- dead time: parked with nothing on (a diagnostic: nothing scores it any more) ----
    if (grounded && speedMph < SK.DEAD_SPEED && !wheelieOn && !spinOn) this.deadTime += dt;

    // ---- THE SETTLE WINDOW (the cooldown after a judged attempt) ----
    // The truck has to be BACK ON ALL FOUR TYRES, UPRIGHT, not spinning and in no two-wheel state
    // for SK.SETTLE_TIME of CONTINUOUS clean settling before the next attempt can be armed. So an
    // accidental bump / hop / nose-kick after the landing (or after a fall) counts for nothing: the
    // attempt machine below cannot open while this is on. A step that is not clean PAUSES the
    // window for up to SETTLE_GAP (a tyre skipping over the dirt at speed is not a bump) and
    // RESTARTS it past that — a truck still tumbling, sliding or on its lid therefore never arms
    // the next attempt, however long it lies there.
    if (this.coolOn) {
      if (settled) {
        this.coolT += dt;
        this.coolGapT = 0;
        if (this.coolT >= SK.SETTLE_TIME) { this.coolOn = false; this.coolT = 0; }
      } else {
        this.coolGapT += dt;
        if (this.coolGapT > SK.SETTLE_GAP) this.coolT = 0;
      }
    }

    // ---- THE ATTEMPT: opens on ANY two-wheel state, is JUDGED only when the trick is over ----
    // It can never open while the settle window after the last judged attempt is still running.
    if (!this.att && !this.coolOn && onKind && this.attemptsUsed < SKILL_ATTEMPTS) {
      this.att = {
        dur: { wheelie: 0, donut: 0 },
        q: { wheelie: 0, donut: 0 },
        peak: { wheelie: deg, donut: 0 },
        rot: 0, rots: 0, gapT: 0, holdT: 0, holdGapT: 0, slamSeen: false,
        registered: false, kind: null, n: this.attemptsUsed + 1,
      };
    }
    if (this.att) {
      const a = this.att;
      // everything the truck does inside the move keeps accumulating into THIS attempt, however
      // many times the state flickers: a kiss, a bounce or a dip in the spin neither ends it nor
      // starts a new one, and the gap itself is NOT credited (only time actually on two wheels)
      if (wheelieOn) { a.dur.wheelie += dt; a.q.wheelie += dt * qw; a.peak.wheelie = Math.max(a.peak.wheelie, deg); }
      if (spinOn) {
        a.dur.donut += dt; a.q.donut += dt * qs; a.rot += dRot; a.peak.donut = a.rot;
        while (a.rots < Math.floor(a.rot + 0.05)) { a.rots++; this.donutCount++; }
      }
      a.gapT = onKind ? 0 : a.gapT + dt;
      // it becomes a real attempt — and burns one of the two — the moment it clears a move's gate
      if (!a.registered) {
        const gk = this.gateKind(a);
        if (gk) { a.registered = true; a.kind = gk; a.n = ++this.attemptsUsed; a.holdT = 0; a.holdGapT = 0; }
      }
      const dom = a.kind ?? kindOfAttempt(a);
      // THE NOSE SLAP is latched at the moment the wheelie state ENDS — the fronts coming back onto
      // the dirt. It used to be read at the close, which was 0.12 s later (`WHEELIE_GAP`), and the
      // close is now a completion hold later, when the pitch rate is long gone. Measured against the
      // old rule on the same beats (scratch/mj/skills-mode/close-timing/probe_slam.js): the rate at
      // the touchdown step and the rate 0.12 s after it read -3.345 / -3.269 rad/s on a real nose
      // slap and -0.045 / -0.052 on a clean roll-out, so the latch keeps the old verdicts. It is
      // DELIBERATELY not "the fastest down-rotation anywhere while the truck is up": that fired at
      // -3.14 rad/s in the middle of a clean 0.81 s mound wheelie, which the old rule never called
      // a slam.
      if (a.registered && prevState === 'wheelie' && !wheelieOn && rate < -SK.SLAM_RATE) a.slamSeen = true;
      if (a.registered) {
        // ---- THE COMPLETION HOLD: a real attempt is closed only when the trick is OVER ----
        // A registered attempt is the driver's trick until the truck is back on all four tyres and
        // SETTLED for SK.COMPLETE_HOLD. The hold only counts while `settled`; a break pauses it for
        // up to COMPLETE_GAP (a tyre skipping over the dirt is not the trick starting again) and
        // RESETS it past that — so a front-tyre kiss (up to 0.4 s of settled time), a donut dip
        // (up to 0.6 s) or a truck that pops back up into the move keeps THIS attempt open.
        if (settled) {
          a.holdT += dt;
          a.holdGapT = 0;
        } else {
          a.holdGapT += dt;
          if (a.holdGapT > SK.COMPLETE_GAP) a.holdT = 0;
        }
        if (a.holdT >= SK.COMPLETE_HOLD) {
          this.closeAttempt(t, 'landed');
        } else if (a.dur[dom] >= SKILL_ATTEMPT_CAP) {
          this.closeAttempt(t, 'capped');
        } else if (fallEvent) {
          // went over while the attempt was still open: if the truck had already come down and was
          // settling (the move was MADE, and the crash is the aftermath) the trick is a hit; if it
          // went over without ever settling, it is a failed attempt that still burns one
          this.closeAttempt(t, a.holdT > 0 ? 'landed' : 'fell');
        }
      } else if (fallEvent) {
        // went over before it was ever a move: a scare, not an attempt
        this.att = null;
      } else if (!onKind && a.gapT > this.gapOf(dom)) {
        // never reached the minimum: a hop, not an attempt — discarded, nothing is burned. The
        // CANDIDATE gap stays short (0.12 s / 0.5 s): a hop that also merged a long low-angle roll
        // into it would otherwise register on the roll's duration.
        this.att = null;
      }
    }

    if (upY < 0.3) this.endUpright = false;
  }

  /**
   * The flag: close whatever is still being held (a donut still turning, a wheelie still up when
   * the safety cap runs out) so the judges score the attempt the section ended on. Called by
   * `game.endRun`.
   */
  finish(upright = true) {
    // a registered attempt that was already DOWN and settling when the cap ran out has made its
    // move (the truck came back onto all four tyres) — it is a hit, not a cut-off trick; anything
    // still up on two wheels is the cap's
    if (this.att) this.closeAttempt(this.clockUsed, this.att.holdT > 0 ? 'landed' : 'capped');
    if (!upright) this.endUpright = false;
  }

  /** Turn the open attempt into a banked one (a hit, a fall or a capped attempt). */
  private closeAttempt(t: number, end: SkillAttemptEnd) {
    const a = this.att;
    this.att = null;
    if (!a || !a.registered) return;           // a hop: no attempt, nothing burned
    const kind = a.kind ?? kindOfAttempt(a);
    const slam = kind === 'wheelie' && a.slamSeen;
    if (slam) this.drops++;
    if (kind === 'wheelie' && end === 'landed') this.wheelieCount++;
    const att: SkillAttempt = {
      n: a.n,
      kind,
      t,
      dur: a.dur[kind],
      peak: a.peak[kind],
      q: a.q[kind],
      rot: kind === 'donut' ? a.rot : 0,
      rots: kind === 'donut' ? a.rots : 0,
      registered: true,
      landed: end === 'landed',
      fell: end === 'fell',
      capped: end === 'capped',
      slam,
      clean: end === 'landed' && !slam,
      score: 0,
      pts: 0,
      detail: '',
      end,
    };
    att.score = attemptScore(att);
    att.pts = Math.max(1, Math.round(att.score * 10));
    att.detail = attemptDetail(att);
    if (att.landed) this.hits++;
    this.attempts.push(att);
    this.attempts.sort((p, q) => p.n - q.n);
    // THE SETTLE WINDOW: a judged attempt — a hit OR a failed one — is always followed by the
    // cooldown, so the next attempt cannot arm on the bounce, the hop or the nose-kick that comes
    // off this one. Nothing to arm after the second attempt: the section is over there.
    if (this.attemptsUsed < SKILL_ATTEMPTS) {
      this.coolOn = true;
      this.coolT = 0;
      this.coolGapT = 0;
    }
  }

  // ------------------------------------------------------------- snapshot ---

  /** Seconds not parked on the clock (a diagnostic). */
  private get activeFrac(): number {
    const clock = Math.max(this.clockUsed, 1e-6);
    return clamp01(1 - this.deadTime / clock);
  }

  get stumbles(): number { return this.drops + this.falls + this.bigHits; }

  /** Everything the judges and the HUD read, in one object. */
  snapshot(): SkillSnapshot {
    const a = this.att;
    const liveKind = a ? (a.kind ?? kindOfAttempt(a)) : null;
    return {
      clockUsed: this.clockUsed,
      timeLeft: this.timeLeft,
      timeFrac: clamp01(this.clockUsed / Math.max(1, this.eventTime)),
      attempts: this.attempts.slice(),
      hits: this.hits,
      attemptsUsed: this.attemptsUsed,
      attemptsLeft: this.attemptsLeft,
      sectionOver: this.sectionOver,
      endCause: this.endCause,
      twoMoves: this.twoMoves,
      cooling: this.coolOn,
      cooldownRemaining: this.cooldownRemaining,
      armed: this.armed,
      live: !!a,
      liveAttempt: a ? a.n : 0,
      liveKind,
      liveDur: a && liveKind ? a.dur[liveKind] : 0,
      livePeak: a && liveKind ? a.peak[liveKind] : 0,
      liveQ: a && liveKind ? a.q[liveKind] : 0,
      liveRot: a ? a.rot : 0,
      liveRegistered: !!(a && a.registered),
      completing: this.completing,
      holdT: this.holdT,
      holdLeft: this.holdLeft,
      holdFrac: this.completing ? clamp01(this.holdT / Math.max(1e-6, SK.COMPLETE_HOLD)) : 0,
      inState: this.stateNow !== null,
      stateNow: this.stateNow,
      wheelieTime: this.wheelieTime,
      balanceTime: this.balanceTime,
      skyTime: this.skyTime,
      wheelieQ: this.wheelieQ,
      bestWheelie: this.bestWheelie,
      maxPitchDeg: this.maxPitchDeg,
      spinTime: this.spinTime,
      spinRot: this.spinRot,
      spinQ: this.spinQ,
      donutCount: this.donutCount,
      maxYawRate: this.maxYawRate,
      deadTime: this.deadTime,
      activeFrac: this.activeFrac,
      drops: this.drops,
      falls: this.falls,
      bigHits: this.bigHits,
      stumbles: this.stumbles,
      upright: this.endUpright && this.falls === 0,
    } as SkillSnapshot;
  }

  // ------------------------------------------------------------- criteria ---

  /**
   * The physics -> criteria step: CREATIVITY, SKILL and EXECUTION in 0..1, plus the cleanliness
   * factor the judge cards apply and the readable detail behind each number. `scoreSkills()` in
   * src/judging.ts turns this into the three judge cards, so the weighting lives there and the
   * measurement here.
   */
  score(snap?: SkillSnapshot): {
    raw: Record<SkillKey, number>;
    clean: number;
    detail: Record<SkillKey, string>;
  } {
    const s = snap ?? this.snapshot();
    const B = SKILL_BARS;
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    const att = s.attempts;
    const ranked = att.slice().sort((p, q) => q.score - p.score);
    const bestAtt = ranked[0] ?? null;
    const secondAtt = ranked[1] ?? null;
    const best = bestAtt ? bestAtt.score : 0;
    const second = secondAtt ? secondAtt.score : 0;
    const completed = att.filter((x) => x.landed).length;
    const fellN = att.filter((x) => x.fell).length;
    const slamN = att.filter((x) => x.slam).length;
    const cappedN = att.filter((x) => x.capped).length;

    // ---- SKILL: the two-wheel control — the best attempt carries most, but the second has to be
    //      there too (consistency is what judges reward when they only see two tries) ----
    const skill = clamp01((1 - B.secondShare) * best + B.secondShare * second);

    // ---- CREATIVITY: the moves the driver went for (the sport's difficulty ladder — a donut or a
    //      nose wheelie is a bigger ask than a wheelie), the show inside the best attempt (a taller
    //      wheelie, a cyclone that keeps turning), and the credit for a GENUINELY DIFFERENT second
    //      move that was pulled off — a wheelie then a clean donut is worth more than the same good
    //      wheelie twice. That credit sits INSIDE creativity; variety is not a criterion of its own. ----
    const styleOf = (x: SkillAttempt | null): number => {
      if (!x) return 0;
      const floor = B.styleFloor[x.kind];
      const peak = B.stylePeak[x.kind];
      const v = x.kind === 'donut' ? x.rot : Math.abs(x.peak);
      return clamp01((v - floor) / Math.max(1e-6, peak - floor));
    };
    const style = styleOf(bestAtt);
    const diffBest = bestAtt ? B.diff[bestAtt.kind] : 0;
    const diffSecond = secondAtt ? B.diff[secondAtt.kind] : 0;
    const differentMoves = att.length >= 2 && att[0].kind !== att[1].kind;
    const different = !differentMoves ? 0
      : (att[0].landed && att[1].landed ? B.differentBoth : B.differentOne);
    let stepUp: number;
    if (att.length >= 2) {
      const s1 = att[0].score;
      const s2 = att[1].score;
      stepUp = s2 >= s1 ? 1 : clamp01(0.35 + 0.65 * (s1 > 1e-6 ? s2 / s1 : 0));
    } else {
      stepUp = 0.25 * clamp01(completed);      // one attempt only: a quarter of the credit
    }
    const SH = B.creativityShares;
    const creativity = clamp01(
      SH.bestMove * diffBest + SH.secondMove * diffSecond + SH.style * style +
      SH.different * different + SH.stepUp * stepUp,
    );

    // ---- EXECUTION: did the attempts LAND, and how well — the landed attempts carry their own
    //      quality (two dribbles that stayed on their wheels are not "executed" like two big
    //      wheelies), and going over or slamming the nose costs the rest ----
    const landedQuality = clamp01(att.filter((x) => x.landed).reduce((acc, x) => acc + x.score, 0) / SKILL_ATTEMPTS);
    const noFall = clamp01(1 - fellN / B.falls);
    const noSlam = clamp01(1 - slamN / B.slams);
    const execution = clamp01(0.45 * landedQuality + 0.35 * noFall + 0.20 * noSlam);

    // the cleanliness factor the cards apply on top (a fall or a slammed nose costs; a clean pair
    // of hits costs nothing)
    const clean = clamp01(1 - 0.35 * fellN - 0.12 * slamN - 0.10 * cappedN);

    const list = att.length
      ? att.map((x) => `attempt ${x.n}: ${maneuverName(x.kind)} ${x.kind === 'donut' ? `${x.rot.toFixed(1)} rot` : `${x.dur.toFixed(2)} s at ${Math.abs(x.peak).toFixed(0)} deg`}${x.fell ? ' — went over' : x.capped ? ' — cut off' : ''}`).join(' · ')
      : 'no attempt yet';

    const detail: Record<SkillKey, string> = {
      skill: `${list} → attempt scores ${ranked.length ? ranked.map((x) => x.score.toFixed(2)).join(' / ') : '—'} → ${pct(skill)}`,
      creativity: `moves ${pct(SH.bestMove)}/${pct(SH.secondMove)} · show ${pct(style)}${bestAtt ? ` (${maneuverName(bestAtt.kind)}${bestAtt.kind === 'donut' ? `, ${bestAtt.rot.toFixed(1)} rotations` : `, ${Math.abs(bestAtt.peak).toFixed(0)} deg`})` : ''} · two different moves ${different ? pct(different) : 'no'} · attempt 2 vs 1 ${pct(stepUp)} → ${pct(creativity)}`,
      execution: `${completed}/${SKILL_ATTEMPTS} landed · ${fellN} fall${fellN === 1 ? '' : 's'} · ${slamN} nose slam${slamN === 1 ? '' : 's'}${cappedN ? ` · ${cappedN} cut off` : ''} → ${pct(execution)}`,
    };

    return { raw: { creativity, skill, execution }, clean, detail };
  }
}

// -------------------------------------------------------- attempt scoring ---

/** One attempt's 0..1 value: the quality-seconds, the hold and the peak, together. */
export function attemptScore(a: SkillAttempt): number {
  const B = SKILL_BARS;
  if (!a.registered) return 0;
  const k = a.kind;
  const q = clamp01(a.q / B.attQ[k]);
  const hold = clamp01(a.dur / B.attDur[k]);
  const floor = B.attPeakFloor[k];
  const peakRaw = a.kind === 'donut' ? a.rot : Math.abs(a.peak);
  const peak = clamp01((peakRaw - floor) / Math.max(1e-6, B.attPeak[k] - floor));
  let s = 0.45 * q + 0.30 * hold + 0.25 * peak;
  if (a.end === 'fell') s *= B.fellShare;
  else if (a.end === 'capped') s *= B.cappedShare;
  return clamp01(s);
}

/** The one-line physics a scorecard log row shows for an attempt. */
export function attemptDetail(a: SkillAttempt): string {
  const tail = a.fell ? ' — went over' : a.capped ? ' — cut off by the attempt cap' : a.slam ? ' — nose slapped down' : '';
  if (a.kind === 'donut') {
    return `${a.rot.toFixed(1)} rotations in ${a.dur.toFixed(1)} s${a.rots ? ` — ${a.rots} full 360${a.rots > 1 ? 's' : ''}` : ''}${tail}`;
  }
  return `${a.dur.toFixed(2)} s on the rear tyres, ${a.peak.toFixed(0)} deg${tail}`;
}

// ------------------------------------------------------------- HUD (DOM) ---
// The live skills meters live here with the measurement, and inject their own <style> + DOM the
// way src/raceHud.ts and the scorecard CSS do, so index.html needs no markup for them.

const HUD_CSS_ID = 'mjSkillCss';
const HUD_ID = 'mjSkillHud';

/**
 * Placement (hit-tested at 390x844, 844x390, 667x375): the panel is `pointer-events: none` — it is
 * a readout, not a control — and it sits where nothing else does:
 *   - portrait: under the CHASSIS panel (ends y 212) and above the steering pad (starts y 564 at
 *     390x844), left-aligned with both;
 *   - short landscape: directly under the clock, which is the one free band in the middle
 *     (the CAM button and the chassis panel own the left, the pedals the right).
 * It names the move the tracker is seeing, shows the two attempt pips (IN PROGRESS while an attempt
 * is open — the truck up on two wheels OR down and settling through the completion hold — then the
 * move name as a green HIT only when the attempt CLOSES, MISS when it failed, GET SET while the
 * settle window runs), the live balance of the attempt in progress, SECTION OVER on the second
 * landing, and the safety cap in small grey type — never a 60-second deadline the player does not
 * have.
 */
const HUD_CSS = `
#${HUD_ID} { position: fixed; z-index: 23; pointer-events: none; display: none;
  left: calc(14px + var(--safe-l)); top: calc(246px + var(--safe-t));
  width: 176px; padding: 8px 10px; border-radius: 12px;
  background: rgba(8,10,14,.66); border: 1px solid rgba(255,255,255,.14);
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px);
  font-variant-numeric: tabular-nums; font-size: 10px; line-height: 1.3; }
#${HUD_ID}.on { display: block; }
#${HUD_ID} .skHead { display: flex; align-items: baseline; justify-content: space-between;
  font-size: 9px; letter-spacing: 2px; opacity: .6; text-transform: uppercase; margin-bottom: 4px; }
#${HUD_ID} .skMan { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 6px; }
#${HUD_ID} .skKind { font-size: 12px; font-weight: 900; letter-spacing: 1.4px; color: #ffd400;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${HUD_ID} .skKind.idle { color: rgba(255,255,255,.55); }
#${HUD_ID} .skOver { font-size: 9px; font-weight: 900; letter-spacing: 1px; color: #39d353;
  white-space: nowrap; flex: 0 0 auto; }
#${HUD_ID} .skPips { display: flex; gap: 6px; margin-bottom: 6px; }
#${HUD_ID} .skPip { flex: 1 1 0; display: flex; align-items: center; gap: 4px; padding: 3px 5px;
  border-radius: 6px; background: rgba(255,255,255,.09); border: 1px solid rgba(255,255,255,.1);
  font-size: 8px; letter-spacing: 1px; font-weight: 800; opacity: .5; }
#${HUD_ID} .skPip b { font-size: 11px; font-weight: 900; }
#${HUD_ID} .skPip i { font-style: normal; font-size: 8px; opacity: .85; margin-left: auto; white-space: nowrap; }
/* the LIVE pip says IN PROGRESS — it has to fit the chip at 168 px (measured: at 8 px it wrapped to
   two lines and clipped; 6.5 px with no letter-spacing fits at 390x844 / 844x390 / 667x375) */
#${HUD_ID} .skPip.live i { font-size: 6.5px; letter-spacing: .2px; }
#${HUD_ID} .skPip.live { opacity: 1; border-color: rgba(255,212,0,.8); background: rgba(255,212,0,.16); color: #ffd400; }
#${HUD_ID} .skPip.hit { opacity: 1; border-color: rgba(57,211,83,.85); background: rgba(57,211,83,.2); color: #39d353; }
#${HUD_ID} .skPip.miss { opacity: .9; border-color: rgba(255,90,90,.7); background: rgba(255,90,90,.14); color: #ff7a7a; }
#${HUD_ID} .skPip.cool { opacity: .95; border-color: rgba(255,255,255,.3); background: rgba(255,255,255,.08); color: rgba(255,255,255,.86); }
#${HUD_ID} .skPip.cool i { letter-spacing: .6px; }
#${HUD_ID} .skRow { margin: 0 0 2px; }
#${HUD_ID} .skTop { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
#${HUD_ID} .skK { font-size: 9px; letter-spacing: 1.4px; opacity: .62; text-transform: uppercase; }
#${HUD_ID} .skV { font-size: 11px; font-weight: 800; }
#${HUD_ID} .skBar { height: 5px; border-radius: 3px; background: rgba(255,255,255,.13);
  overflow: hidden; margin-top: 3px; }
#${HUD_ID} .skBar > i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg,#39d353,#ffd400); }
#${HUD_ID} .skRow.act .skV { color: #ffd400; }
#${HUD_ID} .skRow.cool .skV { color: rgba(255,255,255,.78); }
#${HUD_ID} .skRow.cool .skBar > i { background: linear-gradient(90deg,rgba(255,255,255,.5),rgba(255,255,255,.9)); }
#${HUD_ID} .skSub { font-size: 9px; opacity: .55; margin-top: 4px; letter-spacing: .3px; }
#${HUD_ID} .skCap { font-size: 8px; opacity: .3; margin-top: 3px; letter-spacing: .6px; text-transform: uppercase; }
@media (orientation: landscape) and (max-height: 560px) {
  /* the clock panel ends at y 84 and the title strip at y 105 at 844x390 / 667x375 (measured),
     so the meter starts 7 px under them and stays clear of both */
  #${HUD_ID} { left: 50%; top: calc(112px + var(--safe-t)); transform: translateX(-50%);
    width: 168px; padding: 6px 9px; }
  #${HUD_ID} .skSub, #${HUD_ID} .skCap { display: none; }
}
`;

export type SkillPipState = 'pending' | 'live' | 'hit' | 'miss' | 'cool';

export interface SkillHudView {
  /** The move the open attempt is reading as (null = nothing on two wheels right now). */
  move: SkillManeuverKind | null;
  /** The move's display name: the move on two wheels now, else the last attempt's, else idle. */
  moveName: string;
  /** Nothing on two wheels and no attempt yet (the label goes grey). */
  idle: boolean;
  /** The two pips, attempt 1 then attempt 2. */
  pips: SkillPipState[];
  /** Each pip's own move label once it is banked (e.g. 'WHEELIE'). */
  pipLabels: string[];
  hits: number;
  attemptsUsed: number;
  attemptsLeft: number;
  /** In a two-wheel state right now. */
  live: boolean;
  /** An attempt is OPEN (on two wheels OR down and settling toward the close) — its pip is LIVE. */
  inProgress: boolean;
  /** The open attempt's number (1 or 2; 0 when none) — which pip carries the LIVE / IN PROGRESS. */
  liveAttempt: number;
  /** The attempt in progress. */
  liveDur: number;
  /** Wheelie: the live peak angle (deg). Donut: rotations. */
  livePeak: number;
  /** The live balance bar 0..1 (the move's own 1.0 mark). */
  liveFrac: number;
  /** The live hold against the minimum that makes it an attempt (0..1). */
  qualFrac: number;
  /** Both attempts are gone: SECTION OVER. */
  sectionOver: boolean;
  /**
   * THE COMPLETION HOLD: the trick is over and the truck is settling toward the judging — the
   * attempt is still OPEN, it has NOT been judged yet (nothing goes green until it closes).
   */
  completing: boolean;
  /** Seconds of settling still owed before the attempt closes (0 when not completing). */
  holdLeft: number;
  /** How far through the completion hold (0 at the landing, 1 = judged). */
  holdFrac: number;
  /** THE SETTLE WINDOW: a judged attempt closed and the truck is settling (GET SET). */
  cooling: boolean;
  /** Seconds of clean settling still owed (0 when armed). */
  coolLeft: number;
  /** How far through the settle window (0 at the close, 1 = armed again) — the bar. */
  coolFrac: number;
  /** Seconds left on the safety cap (small print only). */
  capLeft: number;
  /** Footer line. */
  sub: string;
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
      <div class="skHead"><span>2-Wheel Skills</span><span id="skHeadR"></span></div>
      <div class="skMan"><span class="skKind idle" id="skKind">TWO-WHEELER</span><span class="skOver" id="skOver" style="display:none"></span></div>
      <div class="skPips">
        <span class="skPip" id="skPip1"><b>1</b><i id="skPip1s">—</i></span>
        <span class="skPip" id="skPip2"><b>2</b><i id="skPip2s">—</i></span>
      </div>
      <div class="skRow" id="skRowLive">
        <div class="skTop"><span class="skK" id="skLiveK">Balance</span><span class="skV" id="skLiveV">0° · 0.00 s</span></div>
        <div class="skBar"><i id="skLiveB"></i></div>
      </div>
      <div class="skSub" id="skSub">attempt 1 of 2 — get it up on two wheels</div>
      <div class="skCap" id="skCap">safety cap 1:00</div>`;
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
  const cls = (id: string, name: string, on: boolean) => {
    const key = `${id}:${name}`;
    if (hudLast[key] === String(on)) return;
    hudLast[key] = String(on);
    const el = document.getElementById(id);
    if (el) el.classList.toggle(name, on);
  };

  put('skKind', v.moveName.toUpperCase());
  cls('skKind', 'idle', !!v.idle);
  for (let i = 0; i < 2; i++) {
    const state = v.pips[i] || 'pending';
    const id = `skPip${i + 1}`;
    cls(id, 'live', state === 'live');
    cls(id, 'hit', state === 'hit');
    cls(id, 'miss', state === 'miss');
    cls(id, 'cool', state === 'cool');
    const label = v.pipLabels[i];
    put(`${id}s`, state === 'hit' ? (label || 'HIT') : state === 'miss' ? 'MISS'
      : state === 'live' ? 'IN PROGRESS' : state === 'cool' ? 'GET SET' : '—');
  }
  const isDonut = v.move === 'donut';
  if (v.cooling) {
    // GET SET: the settle window after the last judged attempt — nothing counts until it is done
    put('skLiveK', 'Settle');
    put('skLiveV', `${Math.max(0, v.coolLeft).toFixed(1)} s`);
    bar('skLiveB', v.coolFrac);
    cls('skRowLive', 'act', false);
    cls('skRowLive', 'cool', true);
  } else {
    put('skLiveK', isDonut ? 'Rotation' : 'Balance');
    put('skLiveV', isDonut
      ? `${v.livePeak.toFixed(1)} rot`
      : `${Math.abs(v.livePeak).toFixed(0)}° · ${v.liveDur.toFixed(2)} s`);
    bar('skLiveB', v.liveFrac);
    cls('skRowLive', 'act', v.live);
    cls('skRowLive', 'cool', false);
  }
  const over = document.getElementById('skOver');
  if (over && hudLast.over !== String(v.sectionOver)) {
    hudLast.over = String(v.sectionOver);
    over.style.display = v.sectionOver ? '' : 'none';
    over.textContent = v.sectionOver ? 'SECTION OVER' : '';
  }
  put('skSub', v.sub);
  put('skCap', `safety cap ${Math.floor(Math.max(0, v.capLeft) / 60)}:${String(Math.floor(Math.max(0, v.capLeft) % 60)).padStart(2, '0')}`);
}

/** Everything the HUD needs from a tracker, in one call. */
export function skillHudView(tr: SkillTracker): SkillHudView {
  const s = tr.snapshot();
  const B = SKILL_BARS;
  const pips: SkillPipState[] = ['pending', 'pending'];
  const pipLabels: string[] = ['', ''];
  for (const a of s.attempts) {
    const i = Math.min(1, Math.max(0, a.n - 1));
    pips[i] = a.landed ? 'hit' : 'miss';
    pipLabels[i] = (SKILL_MANEUVERS.find((m) => m.kind === a.kind)?.short || String(a.kind).toUpperCase());
  }
  // WHICH PIP IS LIVE: the OPEN attempt's own number — an attempt that is registered has already
  // burned its number (attemptsUsed), so `attemptsUsed` is the NEXT free pip, not this one. While
  // the attempt is open its pip reads IN PROGRESS; it only turns green HIT when the attempt CLOSES
  // (a banked attempt is the only thing that can colour a pip green), and only the pip of the
  // attempt that closed.
  const cooling = s.cooling && s.attemptsUsed < SKILL_ATTEMPTS;
  const livePip = s.live ? Math.min(1, Math.max(0, (s.liveAttempt || s.attemptsUsed + 1) - 1)) : -1;
  if (livePip >= 0) pips[livePip] = 'live';
  // THE SETTLE WINDOW: the next attempt's pip reads GET SET until the truck has settled — the
  // attempt machine cannot open while it does, so the pip must not read LIVE either.
  if (cooling) pips[Math.min(1, Math.max(0, s.attemptsUsed))] = 'cool';
  // the move being performed RIGHT NOW is the state on this step; between steps it is the move the
  // open attempt has built up (so the label does not flicker on a single frame)
  const move: SkillManeuverKind | null = s.stateNow ?? s.liveKind;
  const kind = move ?? s.liveKind ?? 'wheelie';
  const floor = B.attPeakFloor[kind];
  const peakNow = kind === 'donut' ? s.liveRot : Math.abs(s.livePeak || s.maxPitchDeg);
  const liveFrac = s.live ? clamp01((peakNow - floor) / Math.max(1e-6, B.attPeak[kind] - floor)) : 0;
  const minAt = kind === 'donut' ? SK.SPIN_MIN_ROT : SK.WHEELIE_MIN;
  const held = kind === 'donut' ? s.liveRot : s.liveDur;
  const qualFrac = s.live ? clamp01(held / minAt) : 0;
  // THE COMPLETION HOLD: a real attempt is open and the truck is down, settling toward the close —
  // still not judged (the pip stays IN PROGRESS), so the footer counts the hold down instead.
  const completing = s.completing && !cooling && !s.sectionOver;
  const sub = s.sectionOver
    ? 'SECTION OVER — judges scoring'
    : cooling
      ? 'get set — all four down before the next counts'
      : completing
        ? `down — stay on all four ${Math.max(0, s.holdLeft).toFixed(1)} s to bank it`
        : s.live
          ? (s.liveRegistered ? `hold the ${maneuverName(kind).toLowerCase()} — land it and settle to bank it` : `hold it — ${maneuverName(kind).toLowerCase()} under way`)
          : s.attemptsLeft > 0
            ? `attempt ${s.attemptsUsed + 1} of 2 — ${s.attemptsUsed === 0 ? 'wheelie or donut' : 'go again, any move'}`
            : 'SECTION OVER';
  const lastMove = s.attempts.length ? s.attempts[s.attempts.length - 1].kind : null;
  const nameMove = move ?? lastMove;
  return {
    move,
    moveName: nameMove ? maneuverName(nameMove) : 'Two-wheeler',
    idle: !move && s.attempts.length === 0 && !s.live,
    pips,
    pipLabels,
    hits: s.hits,
    attemptsUsed: s.attemptsUsed,
    attemptsLeft: s.attemptsLeft,
    live: s.live || (s.inState && !cooling),
    inProgress: s.live,
    liveAttempt: s.liveAttempt,
    liveDur: s.liveDur,
    livePeak: s.livePeak,
    liveFrac,
    qualFrac,
    sectionOver: s.sectionOver,
    completing,
    holdLeft: completing ? s.holdLeft : 0,
    holdFrac: completing ? s.holdFrac : 0,
    cooling,
    coolLeft: s.cooldownRemaining,
    coolFrac: cooling ? clamp01(1 - s.cooldownRemaining / SK.SETTLE_TIME) : 0,
    capLeft: s.timeLeft,
    sub,
  };
}
