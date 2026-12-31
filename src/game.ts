/** Freestyle event flow, physics-driven judging and the local leaderboard. Pure logic, no DOM. */

import {
  EVENT_TIME, QUALIFY_TIME, RunTracker,
  freshStats, emptyJudgement, scoreRun,
  SKILL_TIME, scoreSkills, skillsRule,
} from './judging';
import type { JudgeSnapshot, Judgement, RunStats } from './judging';
import { SKILL_ATTEMPTS, SkillTracker, maneuverName } from './skills';
import type { SkillAttempt } from './skills';

export type Phase = 'menu' | 'countdown' | 'running' | 'ended';
export type EndReason = 'clock' | 'rollover';

// The detailed judging model lives in src/judging.ts (move recognition, the six criteria, the
// judge cards). Everything it exports is re-exported here so the rest of the game and `__MJ`
// have one import site: `./game`.
export {
  EVENT_TIME, QUALIFY_TIME, FINISH_WINDOW, TH, RunTracker, scoreRun, judgingRule,
  MOVES, OBSTACLES, OBSTACLE_ORDER, JUDGES, CRITERIA, freshStats, emptyJudgement,
  scoreCriteria, obstacleAt,
  TRICK_WHEELIE, TRICK_DONUT, TRICK_BIG_AIR, TRICK_JUMP, TRICK_SAVE, TRICK_SPEED,
  TRICK_CRUSH, TRICK_FLIP, TRICK_COMBO,
  // ---- 2-WHEEL SKILLS judges (the measurement itself is re-exported from ./skills below) ----
  SKILL_JUDGES, SKILL_CRITERIA, scoreSkills, skillsRule,
} from './judging';
// The 2-WHEEL SKILLS measurement (src/skills.ts): the tracker, its thresholds and its HUD.
export {
  SK, SKILL_TIME, SKILL_ATTEMPTS, SKILL_SETTLE, SKILL_COMPLETE, SKILL_GRACE, SKILL_BARS, SKILL_MANEUVERS, SkillTracker, skillHudView,
  mountSkillHud, showSkillHud, setSkillHud, maneuverName,
} from './skills';
export type {
  RunStats, Judgement, JudgeCard, CardCriterion, CriterionKey, MoveRecord, MoveFamily,
  JudgeProfile, ObstacleKind, ObstacleSpot, JudgeSnapshot, SkillJudgeProfile,
} from './judging';
export type {
  SkillSnapshot, SkillKey, SkillAttempt, SkillManeuverKind, SkillHudView,
} from './skills';

export interface TruckSnapshot {
  x: number; y: number; z: number;
  upY: number;          // world up dot truck up (-1..1); 1 = upright
  pitch: number;        // rad, + = nose up
  yawRate: number;      // rad/s
  speedMph: number;
  yVel: number;         // m/s vertical velocity
  contact: boolean[];   // FL FR BL BR
  wheelTravelIn: number[];
  grounded: boolean;
  /** |angular velocity| of the body in rad/s. Optional: absent means "assume still". */
  angSpeed?: number;
}

// ------------------------------------------------------- rollover rule ----
// The real-life rule ends a run the moment a truck lands on its lid. That is far too eager for a
// game: a 70 deg wheelie (upY = cos 70 = 0.34), a two-wheel save, and a brief roof touch all sit
// in the old `upY < 0.30` band and ended a run the player was still driving out of. The rule only
// fires when the truck is genuinely finished, and it fires for two different shapes of finished:
//
//   (1) ON THE LID  — pointed down (upY < -0.5), no tyre on anything, stopped and not rocking,
//                     held for ROLLOVER_HOLD. The 1.4 s version of the rule.
//   (2) DOWN AND STUCK — NOT UPRIGHT and NOT MOVING, whatever the tyres report, held for
//                     HANG_UP_HOLD. This one is deliberately GEOMETRY-based rather than
//                     tyre-count-based: the flank skid boxes make ~90 deg a real resting
//                     attitude, and a truck lying on its flank reports 1-2 tyre contacts (the
//                     skid rails / the buried wheel rays), so a "<= 1 wheel down" test cannot see
//                     it and the player had no way out — the run never ended and the rollover
//                     assist stood down while they were on the pedals. Attitude (upY) + body
//                     motion (|v|, |omega|) are the things that actually say "this truck is
//                     parked on its side", so those are what the rule reads.
//
// Everything short of that is a save, not an ending (the tracker credits the save itself):
//
//   wheelie at 80 deg  -> upY 0.17, still driving     -> never counts (speed / rocking)
//   two-wheel save     -> upY 0.17..0.5, moving       -> never counts
//   brief roof touch   -> upY ~ -1 but moving/rocking -> never counts
//   rocking back over  -> upright on all four tyres clears the clocks; that is the save
//   rested on the lid  -> upY < -0.5, 0 tyres, still  -> ends at 0.8 s: 'truck resting on its roof'
//   on its flank, dead -> upY < 0.35, at rest         -> ends at 1.8 s: 'truck tipped on its side'
//
// THE CLOCKS ARE CLEARED ONLY BY ALL FOUR TYRES. The two dwell clocks used to be zeroed by any
// step that was not "at rest": a truck rocking on its flank (upY ~ 0.0, one or two tyres
// flickering in contact, |v| crossing the rest threshold now and then) reset hangT every couple
// of seconds and the run NEVER ended — measured on a truck placed on its flank at roll 110 deg:
// 4 s on its side, hangT peaking at 1.8 s and back to 0 every time it moved, no end. So the
// clocks now HOLD while the truck is anything else and are cleared only by UPRIGHT_RESET_HOLD of
// continuous "upY >= UPRIGHT_RESET_UP_Y AND all four tyres in contact": a partial contact (2-3
// wheels), a truck leaning on a skid rail and a transient upY bounce cannot restart the
// countdown, while getting it back on all fours still does. Accumulation itself is unchanged
// (the truck must still be at rest to add time), so a truck that is still tumbling through the
// air never runs its clock down mid-flight.
/** Past this up-vector y the truck is past the point of no return for a wheelie or a save. */
export const ROLLOVER_UP_Y = -0.5;
/** Speed (mph) under which a truck on its lid counts as "stopped". */
export const ROLLOVER_SPEED = 2.5;
/** Angular speed (rad/s) under which it counts as "not rocking". */
export const ROLLOVER_SPIN = 0.8;
/**
 * Seconds it must stay inverted + wheel-less + stopped before the run is called. Was 1.4 s: the
 * user wants the flip-to-run-end over sooner ("less time until the run ends when you flip over"),
 * and src/rolloverAssist.ts no longer rolls a truck off its lid, so a truck that lands on its roof
 * now actually stays there and ends here instead of being righted. Measured, truck placed flat on
 * its lid: run ends 0.833 s later (was 1.4 s and, with the old assist rolling it back over, often
 * never inside a 6 s window). 0.8 s is still long enough for a truck that only touches its roof on
 * the way through to bounce off it.
 */
export const ROLLOVER_HOLD = 0.8;
/** A truck at most this upright (more than ~69.5 deg of tilt) counts as "not upright". */
export const HANG_UP_UP_Y = 0.35;
/**
 * Body speed (mph, the full |v| the snapshot carries) under which a tipped truck counts as at
 * rest: 2.2 mph = 0.98 m/s. A flank-rested truck measures 0.1-0.55 m/s, so this is rest, not
 * "slowing down".
 */
export const HANG_UP_SPEED = 2.2;
/** |angular velocity| (rad/s) under which a tipped truck counts as not rocking. */
export const HANG_UP_SPIN = 0.6;
/**
 * Seconds a tipped truck has to stay dead still (upY + |v| + |omega|, NO tyre-count term) before
 * the run is called. Longer than the rollover assist's flank settle (ROLLOVER_ASSIST.flankT), so
 * a truck that is still being rocked / settled is never ended early. Was 3.0 s — the same
 * "less time until the run ends when you flip over" trim as ROLLOVER_HOLD, and now safe to
 * shorten because the clock is no longer restarted by the wobble itself (see the reset gate in
 * `update()`).
 */
export const HANG_UP_HOLD = 1.8;
/** upY under which the truck counts as "upside down" for `stats.flipTime`. */
const FLIP_UP_Y = 0.30;
/** upY above which the truck is upright enough for a clean finish at the flag. */
const UPRIGHT_AT_FLAG = 0.7;
/**
 * THE RESET GATE: upY at or above which a truck counts as "back up on all four tyres" — the ONLY
 * thing that clears the two flip clocks (with all four tyres in contact as well, and held for
 * UPRIGHT_RESET_HOLD). 0.75 is ~41 deg of tilt: past anything a truck can be leaning at and
 * still be described as upright on its wheels, and far above the 0.35 hang-up gate, so the
 * accumulation gates and the reset gate can never both be open on the same step.
 */
export const UPRIGHT_RESET_UP_Y = 0.75;
/**
 * Seconds the truck must stay up on all four tyres before the flip clocks are cleared. 0.2 s of
 * debounce so a single-frame 4-contact flicker in the middle of a wobble cannot clear them; a
 * real save (landed on its wheels, driving away) clears them in a fifth of a second.
 */
export const UPRIGHT_RESET_HOLD = 0.2;

export interface RunResult {
  driver: string;
  reason: EndReason;
  /** Human-readable why (shown on the scorecard under the driver's name). */
  detail?: string;
  stats: RunStats;
  judgement: Judgement;
  /** Which competition this run was. Absent = the 2:00 freestyle run. */
  mode?: 'freestyle' | 'skills';
  /**
   * 2-WHEEL SKILLS only: what the section was — the two attempts (each the move the tracker SAW),
   * and WHY it ended (`hits` = both attempts landed, `attempts` = two attempts used without both
   * landing, `cap` = the safety cap ran out). The career reads the judgement, the scorecard and the
   * probes read this.
   */
  skills?: SkillRunMeta;
}

/** What the 2-WHEEL SKILLS section produced, in one object (see `RunResult.skills`). */
export interface SkillRunMeta {
  /** The attempts that counted, in order — each one the move the tracker SAW it as. */
  attempts: SkillAttempt[];
  /** Hits banked (attempts that landed). 0..2 */
  hits: number;
  /** Attempts burned. 0..2 */
  attemptsUsed: number;
  /** Why the section ended. */
  endCause: 'hits' | 'attempts' | 'cap' | 'rollover';
}

/** The one-line reason shown on the scorecard for a finished run. */
export function endReasonText(r: RunResult, practice = false): string {
  if (practice) return 'PRACTICE RUN — no judges, no score';
  // ---- 2-WHEEL SKILLS: two attempts (any two-wheel move each), the section ends on the second ----
  if (r.mode === 'skills') {
    const atts = r.skills ? r.skills.attempts : [];
    const label = atts.length
      ? atts.map((a) => maneuverName(a.kind).toLowerCase()).join(' then ')
      : 'two-wheel';
    const hits = r.skills ? r.skills.hits : 0;
    const cause = r.skills ? r.skills.endCause : 'cap';
    const used = r.skills ? r.skills.attemptsUsed : 0;
    if (cause === 'hits') return `SECTION OVER — both attempts landed (${label}), the judges score`;
    if (cause === 'rollover') return `RUN ENDED — ${r.detail || 'truck on its roof'} (scored on what the section had)`;
    if (hits >= 1) return `SECTION OVER — ${used} of ${SKILL_ATTEMPTS} attempts used, ${hits} landed (${label})`;
    if (used >= 1) return `SECTION OVER — ${used} of ${SKILL_ATTEMPTS} attempts used, none landed (NO SCORE)`;
    return `SAFETY CAP — ${r.stats.clockUsed.toFixed(0)} s, no two-wheel attempt landed (NO SCORE)`;
  }
  if (r.reason !== 'rollover') {
    return r.stats.clockUsed >= QUALIFY_TIME
      ? 'TIME UP — 2:00 freestyle complete'
      : `TIME UP — ${r.stats.clockUsed.toFixed(0)} s only, under the 30-second minimum (NO SCORE)`;
  }
  const why = r.detail || 'truck on its roof';
  return r.stats.clockUsed >= QUALIFY_TIME
    ? `RUN ENDED — ${why} (held ${r.stats.clockUsed.toFixed(0)} s of 2:00)`
    : `RUN ENDED — ${why} at ${r.stats.clockUsed.toFixed(0)} s — under the 30-second minimum (NO SCORE)`;
}

export interface LeaderEntry {
  name: string;
  total: number;
  fan: number;
  when: number;
}

const LB_KEY = 'mj-real-finale-leaderboard-v1';

/**
 * Turn a completed run into the judges' cards. Kept with its original signature (driver, stats,
 * clock remaining): the detailed model needs nothing else, because every accumulator and the
 * whole move log ride on `stats` (src/judging.ts).
 */
export function judgeRun(
  driver: string,
  stats: RunStats,
  _clockRemaining = 0,
  reason: EndReason = 'clock',
): Judgement {
  return scoreRun(driver, stats, { eventTime: EVENT_TIME, reason });
}

// ------------------------------------------------------------------ game ----

export class Game {
  phase: Phase = 'menu';
  practice = false;
  /**
   * RACE mode (src/racing.ts) borrows this machine for its start lights and then owns the round
   * itself: the countdown still runs (3-2-1 → running) so the HUD, the drive-hold while the
   * lights are on and `__MJ.state().phase` all behave exactly as they do in freestyle, but the
   * freestyle run rules — the 2:00 clock, the move tracker, the rollover end, the judges — are
   * off. Nothing else in this class changes; a freestyle event simply leaves this false.
   */
  raceMode = false;
  /**
   * RACE MODE STILL WANTS THE GAME'S OWN COUNTDOWN.
   *
   * A single-player race heat has NO countdown any more: Monster Jam starts on a traffic light
   * (hold -> fire -> staged -> green) and `src/racing.ts` owns that tree, setting `phase =
   * 'running'` itself at the green. NET RACE is different — `startNetHeat()` and `netPostStep()`
   * hold this machine's 3.0 s countdown at 3.0 until the two devices' agreed start instant
   * (`netStartAt`) and use the flip to 'running' as the starting gun. So the countdown machine is
   * stood down only when a race heat owns the start itself, and net race says so here.
   */
  raceCountdown = false;
  /**
   * 2-WHEEL SKILLS mode (src/skills.ts): the Skills Challenge in its real format — the driver gets
   * TWO ATTEMPTS, each of which may be a different two-wheel move (no picker: the tracker names the
   * move it sees); the section is over the moment the second attempt closes and the judges score it
   * immediately.
   *
   * It is the SAME machine as freestyle: the same countdown, the same scorecard, the same hooks
   * (`game.lastResult`, `game.stats`, `onChange`). What changes:
   *   - the run ends on the second attempt, NOT on a clock: `SKILL_TIME` (60 s) is a SAFETY CAP
   *     only, so a run where nothing ever gets up on two wheels still ends;
   *   - a fall during an attempt burns the attempt instead of ending the run (that is the sport:
   *     you respot and take the second attempt), so the rollover end rule stands down here;
   *   - an attempt is JUDGED only when the trick is over (THE COMPLETION HOLD, `SKILL_COMPLETE`
   *     1.5 s): the truck has to be back on all four tyres, FLAT AND QUIET — all four in contact,
   *     upY >= 0.85, not turning (|yawRate| <= 0.35 rad/s), not bouncing (the smoothed vertical and
   *     angular speed under their limits) and out of every two-wheel state — for 1.5 s of
   *     CONTINUOUS settled time, and any step back on two wheels or in the air sends that hold to
   *     zero. So a wheelie that keeps going, a donut that keeps spinning, a truck that pops back up
   *     into the move or is still rolling up on two wheels is NEVER judged early; the whole trick
   *     lands in one attempt;
   *   - between the two attempts the tracker holds a SETTLE WINDOW (`SKILL_SETTLE`, src/skills.ts):
   *     after a judged attempt the next one cannot arm until the truck has been back on all four
   *     tyres, upright and driving clean for 2.0 s — so a bump or a hop coming off the landing is
   *     never read as attempt 2 (the user's rule). The section machine itself is unchanged: it
   *     ends the moment `skills.sectionReady` (both attempts judged AND the roll-out beat played
   *     out — `SKILL_GRACE`, the truck comes to rest first) or on the safety cap;
   *   - `game.skills` (a SkillTracker) measures the two attempts and produces the judgement instead
   *     of the freestyle RunTracker's six criteria.
   * A freestyle event simply leaves this false.
   */
  skillsMode = false;
  /**
   * CAREER mode (src/main.ts): a career competition runs through this SAME machine — the same
   * countdown, rollover rule, tracker and judgement — but its score belongs to the career engine
   * (`src/career.ts`), so it must not be written into the local freestyle leaderboard the menu
   * shows. Nothing else about the run changes; main.ts sets it around a career run and clears it
   * again, so a single-player run is unaffected (false everywhere else).
   */
  careerMode = false;
  drivers: string[] = [];
  currentIdx = -1;
  timer = EVENT_TIME;
  countdown = 0;
  /** Live run stats — the same object the tracker writes (move log included). */
  stats: RunStats = freshStats();
  results: RunResult[] = [];
  lastResult: RunResult | null = null;
  onChange: (() => void) | null = null;
  /**
   * Fired when a run starts (the countdown begins: `beginEvent`, `nextDriver`, a race heat). One
   * hook, used by main.ts to reset the mechanical-damage model — a fresh truck every run.
   */
  onRunStart: (() => void) | null = null;

  /**
   * The move recogniser (src/judging.ts). Owns every detailed accumulator: named moves, rotation
   * integration, track coverage, saves, combos and the finish. Game only feeds it physics steps.
   */
  readonly tracker = new RunTracker();

  /** The 2-WHEEL SKILLS measurement (src/skills.ts) — live meters for the HUD, and the score. */
  readonly skills = new SkillTracker();

  /** Last snapshot the run saw — `noteObstacles` types a crush by where the truck was. */
  private lastX = 0;
  private lastZ = 0;
  private lastSpeed = 0;
  private lastUpY = 1;

  beginEvent(drivers: string[], practice: boolean) {
    this.practice = practice;
    this.skillsMode = false;
    this.drivers = drivers.filter((d) => d.trim().length > 0).map((d) => d.trim());
    if (this.drivers.length === 0) this.drivers = ['Driver 1'];
    this.currentIdx = -1;
    this.results = [];
    this.phase = 'menu';
    this.onChange?.();
    this.nextDriver();
  }

  /**
   * Start a 2-WHEEL SKILLS section: one driver, TWO attempts, and the driver just drives — each
   * attempt may be ANY two-wheel move (a wheelie, a sky wheelie, a nose wheelie, a bicycle or the
   * donut) and the two may be different moves (user: "They can be two different maneuvers"). The
   * tracker NAMES the move it sees on each attempt; there is no picker. This is the entry point the
   * career mode calls (and `__MJ.startSkills()` in main.ts); it returns the phase so a scripted
   * caller can assert the countdown began.
   */
  startSkills(driver: string, practice = false) {
    this.practice = !!practice;
    this.skillsMode = true;
    this.raceMode = false;
    this.drivers = [String(driver || 'Driver 1').trim() || 'Driver 1'];
    this.currentIdx = 0;
    this.results = [];
    this.lastResult = null;
    this.startCountdown();
    return this.phase;
  }

  /** Back to a plain freestyle event machine (used when a skills run is abandoned). */
  leaveSkills() {
    if (!this.skillsMode) return;
    this.skillsMode = false;
    this.phase = 'menu';
    this.onChange?.();
  }

  nextDriver() {
    this.currentIdx++;
    if (this.currentIdx >= this.drivers.length) {
      this.phase = 'menu';
      this.onChange?.();
      return false;
    }
    this.startCountdown();
    return true;
  }

  startCountdown() {
    const eventTime = this.skillsMode ? SKILL_TIME : EVENT_TIME;
    this.timer = eventTime;
    this.tracker.reset(eventTime);
    this.stats = this.tracker.stats;
    if (this.skillsMode) this.skills.reset(SKILL_TIME);
    // RACE MODE HAS NO COUNTDOWN. Monster Jam starts on a traffic light (hold -> fire -> staged ->
    // green) and there is no 3-2-1 anywhere in it; `Race` owns that tree and sets `phase =
    // 'running'` itself at the green. The phase still goes to 'countdown' here, because that is
    // the state main.ts holds the player's pedals in until the clock starts, and the value stays 0
    // so `ui.setCountdown()` shows nothing. FREESTYLE AND SKILLS ARE UNTOUCHED: raceMode is false
    // there and they keep the 3.0 s countdown they have always had.
    this.countdown = (this.raceMode && !this.raceCountdown) ? 0 : 3.0;
    this.phase = 'countdown';
    this.resetRollover();
    this.lastUpY = 1;
    // A new run starts on a fresh truck: the mechanical-damage model (src/damage.ts) resets here.
    if (this.onRunStart) { try { this.onRunStart(); } catch { /* never break the run flow */ } }
    this.onChange?.();
  }

  /** Zero the rollover clocks — a new run must never inherit the last one's ending. */
  private resetRollover() {
    this.rollover.invertedT = 0;
    this.rollover.hangT = 0;
    this.rollover.scareT = 0;
    this.rollover.recoverT = 0;
    this.rollover.uprightT = 0;
    this.rollover.reason = '';
    this.rollover.detail = '';
  }

  get driverName(): string {
    return this.drivers[Math.max(0, this.currentIdx)] ?? '—';
  }

  /** Feed one physics step. `snap` is the truck state in world space. */
  update(dt: number, snap: TruckSnapshot, _resetTruck?: () => void) {
    // RACE mode stands the countdown machine DOWN completely — it is not a 3-2-1 start any more.
    // THIS GUARD IS THE FIX FOR A TRAP: this branch used to run BEFORE the `if (this.raceMode)
    // return;` further down, so raceMode never protected it and the Game's own countdown was
    // flipping `phase = 'running'` for a race. `src/racing.ts` owns the light tree now and sets
    // `phase = 'running'` itself at the green. Freestyle and skills (raceMode false) are exactly
    // as they were.
    if (this.phase === 'countdown' && !(this.raceMode && !this.raceCountdown)) {
      this.countdown -= dt;
      this.lastX = snap.x; this.lastZ = snap.z;
      this.lastSpeed = Number.isFinite(snap.speedMph) ? Math.abs(snap.speedMph) : 0;
      this.lastUpY = Number.isFinite(snap.upY) ? snap.upY : 1;
      if (this.countdown <= 0) {
        this.phase = 'running';
        this.timer = EVENT_TIME;
        this.onChange?.();
      }
      return;
    }
    if (this.phase !== 'running') return;

    // RACE mode (src/racing.ts) owns the clock, the finish and the rollover bookkeeping for its
    // own round: the freestyle rules below must not touch it (a 2:00 time-up or a "truck resting
    // on its roof" would end a heat the race is still timing).
    if (this.raceMode) return;

    this.lastX = snap.x; this.lastZ = snap.z;
    this.lastSpeed = Number.isFinite(snap.speedMph) ? Math.abs(snap.speedMph) : 0;
    this.lastUpY = Number.isFinite(snap.upY) ? snap.upY : 1;

    // ---- the physics-driven run recorder: moves, rotations, coverage, saves, the finish ----
    this.tracker.step(dt, snap as unknown as JudgeSnapshot);
    // ---- 2-WHEEL SKILLS: the same telemetry, measured for the skills judges ----
    if (this.skillsMode) this.skills.step(dt, snap as unknown as JudgeSnapshot);
    const s = this.stats;
    // Practice is untimed: no countdown, no time-up end (user: "practice mode unlimited time").
    // In skills mode the clock is the SKILLS clock (60 s): the skill tracker's own elapsed time.
    const elapsed = this.skillsMode ? this.skills.clockUsed : s.clockUsed;
    const allotment = this.skillsMode ? SKILL_TIME : EVENT_TIME;
    this.timer = this.practice ? Number.POSITIVE_INFINITY : Math.max(0, allotment - elapsed);

    // ---- rollover rule ----
    // 2-WHEEL SKILLS: a truck that goes over DURING an attempt has burned that attempt (the
    // tracker's fall rule) — the driver respots and takes the other one, exactly as the sport
    // does. So the freestyle rollover end rule stands down in a skills section: the section ends
    // on its two attempts (or the safety cap), never on the roof.
    if (this.skillsMode) {
      // THE SECTION IS OVER the moment the second attempt closes — and the judges' card does NOT
      // land on that step. The tracker holds a ROLL-OUT BEAT first (`SKILL_GRACE`): the HUD reads
      // SECTION OVER, the truck is given its last beat to roll out and come to rest, and only
      // then does `sectionReady` go true and the section is handed over (user: "I can't even
      // finish my second move before it's judged me and moved to the title card" — measured
      // before this: the career's card appeared on the SAME physics step the second attempt
      // closed, with the truck still moving at 10.5 mph).
      if (this.skills.sectionReady) {
        this.endRun('clock', this.skills.endCause === 'hits' ? 'both attempts landed' : 'two attempts used');
        return;
      }
      // the safety cap: a section where nothing ever got up on two wheels still has to end
      if (!this.practice && this.timer <= 0) this.endRun('clock', 'safety cap');
      return;
    }
    // Only a truck that is genuinely finished ends the run, and there are two ways to be finished:
    // (1) on its lid — upY < -0.5 with NO tyre touching and no speed, held for ROLLOVER_HOLD;
    // (2) down and stuck — NOT UPRIGHT (upY < 0.35) and NOT MOVING (|v|, |omega|), held for
    //     HANG_UP_HOLD, whatever the tyres report. (2) is geometry-based on purpose: a truck
    //     resting on its flank reports 1-2 tyre contacts, so a tyre-count test cannot see it.
    // A high wheelie, a two-wheel save and a roof touch the driver can rock out of never count:
    // they move, so the clocks do not advance. A save ITSELF is credited by the tracker (it sees
    // the tilt history) and it is what clears the clocks — see the reset gate below.
    const upY = this.lastUpY;
    const speed = this.lastSpeed;
    const spin = Number.isFinite(snap.angSpeed) ? Math.abs(snap.angSpeed as number) : 0;
    let wheelsDown = 0;
    if (snap.contact) for (const c of snap.contact) if (c) wheelsDown++;
    if (upY < FLIP_UP_Y) s.flipTime += dt;

    // (0) THE RESET GATE — the ONLY thing that clears the two flip clocks: back up on ALL FOUR
    //     tyres (every wheel in contact AND a healthy up vector) held for UPRIGHT_RESET_HOLD.
    //     Nothing else clears them. A partial contact (2-3 tyres), a truck propped on a skid
    //     rail, a rocking side-to-side wobble and a transient upY bounce all leave the clocks
    //     exactly where they are, so the countdown carries on from where it stopped the moment
    //     the truck is at rest again instead of restarting from zero — that was the loop that
    //     kept a truck on its side alive for ever (the run never ended).
    const onAllFour = wheelsDown === 4 && upY >= UPRIGHT_RESET_UP_Y;
    this.rollover.uprightT = onAllFour ? this.rollover.uprightT + dt : 0;
    if (this.rollover.uprightT >= UPRIGHT_RESET_HOLD) {
      this.rollover.invertedT = 0;
      this.rollover.hangT = 0;
    }

    // (1) resting on the roof: pointed down, no tyre on anything, stationary, not rocking.
    //     No `else { invertedT = 0 }` any more: only the all-four-tyres gate above clears it.
    const onLid = upY < ROLLOVER_UP_Y && wheelsDown === 0 && speed < ROLLOVER_SPEED && spin < ROLLOVER_SPIN;
    if (onLid) {
      this.rollover.invertedT += dt;
      if (this.rollover.invertedT >= ROLLOVER_HOLD) {
        this.endRun('rollover', 'truck resting on its roof');
        return;
      }
    }

    // (2) down and stuck: NOT upright and NOT moving — attitude and body motion only, deliberately
    //     NO tyre-count term. A truck resting on its flank reports 1-2 tyre contacts (the skid
    //     rails carry it), which is exactly what the old `wheelsDown <= 1` test could not see.
    //     If the truck is still rocking (|omega| >= 0.6 rad/s) or sliding (|v| >= 0.98 m/s) the
    //     clock simply stops advancing and HOLDS — it is not zeroed; getting back up on all four
    //     tyres inside the window zeroes it (the reset gate above), which is the save.
    const hungUp = upY < HANG_UP_UP_Y && speed < HANG_UP_SPEED && spin < HANG_UP_SPIN;
    if (hungUp) {
      this.rollover.hangT += dt;
      if (this.rollover.hangT >= HANG_UP_HOLD) {
        // Name the attitude that actually ended it: a lid-down truck whose wheel count kept the
        // 0.8 s lid clock from firing (a tyre skimming while it lies there) reads as the roof.
        this.endRun('rollover', upY < ROLLOVER_UP_Y
          ? 'truck resting on its roof'
          : 'truck tipped on its side');
        return;
      }
    }

    // (3) scare clock: how long the truck has been past 90 deg on its way over. Kept here for the
    // HUD banner and `__MJ.runRule()`; the save itself (60/90 deg recovery) is the tracker's.
    if (upY < FLIP_UP_Y) {
      this.rollover.scareT += dt;
      this.rollover.recoverT = 0;
    } else if (upY > 0.85) {
      this.rollover.scareT = 0;
      this.rollover.recoverT = 0;
    } else {
      this.rollover.recoverT += dt;
      if (this.rollover.recoverT > 1.5) this.rollover.scareT = 0;
    }

    if (!this.practice && this.timer <= 0) this.endRun('clock', 'time up');
  }

  /**
   * Live rollover bookkeeping — how long the truck has been resting on its lid / hung up, and how
   * long the current scare has lasted. Read by the HUD banner and the scripted checks
   * (`__MJ.state().rollover`), written only here.
   *
   * `uprightT` is the reset gate's own clock: seconds the truck has been back up on all four
   * tyres (4 contacts + upY >= UPRIGHT_RESET_UP_Y). The two dwell clocks are cleared only when
   * it passes UPRIGHT_RESET_HOLD.
   */
  readonly rollover = {
    invertedT: 0, hangT: 0, scareT: 0, recoverT: 0, uprightT: 0,
    reason: '' as EndReason | '', detail: '',
  };

  /**
   * Called when crushable obstacles get flattened further. The obstacle TYPE is resolved from
   * where the truck is standing (judging.ts OBSTACLES — the real Allegiant layout) because the
   * arena reports only a count. `at` is optional: a caller that knows the impact point can pass
   * it, a caller that does not gets the truck's last position.
   */
  noteObstacles(n: number, at?: { x: number; z: number; speedMph?: number }) {
    if (this.phase !== 'running' || n <= 0) return;
    const x = at && Number.isFinite(at.x) ? at.x : this.lastX;
    const z = at && Number.isFinite(at.z) ? at.z : this.lastZ;
    const sp = at && Number.isFinite(at.speedMph as number) ? (at.speedMph as number) : this.lastSpeed;
    this.tracker.noteCrush(n, x, z, sp);
  }

  endRun(reason: EndReason, detail = '') {
    if (this.phase !== 'running') return;
    // RACE mode has its own finish line (src/racing.ts): a freestyle end must never land on it.
    if (this.raceMode) return;
    this.phase = 'ended';
    const s = this.stats;
    // the finish the judges score: the last ten seconds, the full clock, a truck still upright
    if (!this.skillsMode) this.tracker.finish(this.lastUpY > UPRIGHT_AT_FLAG, reason === 'clock');
    // a skills run closes whatever was still being held at the flag (a donut still turning at
    // 0:00 is a donut) before the judges read it
    else this.skills.finish(this.lastUpY > UPRIGHT_AT_FLAG);
    // ---- the judgement: freestyle's six criteria, or the skills judges on the two attempts ----
    // A skills section with no attempt at all is unqualified (NO SCORE): that is the no-score /
    // DNS path, and the career scores it last. One that attempted is scored at the judges' floor.
    const judgement = this.practice
      ? emptyJudgement(this.skillsMode ? SKILL_TIME : EVENT_TIME, this.skillsMode ? this.skills.clockUsed : s.clockUsed)
      : this.skillsMode
        ? scoreSkills(this.driverName, this.skills, { eventTime: SKILL_TIME, reason })
        : judgeRun(this.driverName, s, this.timer, reason);
    if (!detail) detail = reason === 'rollover' ? 'truck resting on its roof' : 'time up';
    this.rollover.reason = reason;
    this.rollover.detail = detail;
    // 2-WHEEL SKILLS: what the section was (maneuver, the attempts, why it ended) — the scorecard
    // wording and the probes read this, the career reads the judgement.
    const skillsMeta: SkillRunMeta | undefined = this.skillsMode
      ? {
        attempts: this.skills.attempts.map((a) => ({ ...a })),
        hits: this.skills.hits,
        attemptsUsed: this.skills.attemptsUsed,
        endCause: this.skills.sectionOver
          ? (this.skills.hits >= SKILL_ATTEMPTS ? 'hits' : 'attempts')
          : reason === 'rollover' ? 'rollover' : 'cap',
      }
      : undefined;
    const result: RunResult = {
      driver: this.driverName,
      reason,
      detail,
      // the move log must not grow after the flag. In skills mode the SKILLS clock is the run's
      // clock (a scripted `__MJ.skills.end(60)` fast-forwards it), so the result carries it.
      stats: this.skillsMode
        ? { ...s, clockUsed: this.skills.clockUsed, moves: s.moves.slice() }
        : { ...s, moves: s.moves.slice() },
      judgement,
      mode: this.skillsMode ? 'skills' : 'freestyle',
      skills: skillsMeta,
    };
    this.lastResult = result;
    if (!this.practice) {
      this.results.push(result);
      // The local leaderboard is the freestyle one (its rows are labelled as freestyle scores);
      // a career skills score is stored by the career mode, not here. A career freestyle score
      // belongs to the career engine too (`careerMode`) — the menu's leaderboard stays the
      // player's own single-player runs.
      if (!this.skillsMode && !this.careerMode) saveLeaderboard({ name: result.driver, total: judgement.total, fan: judgement.fan, when: Date.now() });
    }
    this.onChange?.();
  }
}

// ----------------------------------------------------------- leaderboard ----

export function loadLeaderboard(): LeaderEntry[] {
  try {
    const raw = localStorage.getItem(LB_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as LeaderEntry[];
    return arr.filter((e) => typeof e.name === 'string' && typeof e.total === 'number')
      .sort((a, b) => b.total - a.total).slice(0, 12);
  } catch { return []; }
}

export function saveLeaderboard(entry: LeaderEntry) {
  try {
    const list = loadLeaderboard();
    list.push(entry);
    list.sort((a, b) => b.total - a.total);
    localStorage.setItem(LB_KEY, JSON.stringify(list.slice(0, 12)));
  } catch { /* private mode */ }
}

const VENUE_BEST_KEY = 'mj-venue-best-v1';

/** Best freestyle this device has posted at a track. Career and free play both write it. */
export function venueBest(trackId: string): number {
  try {
    const raw = localStorage.getItem(VENUE_BEST_KEY);
    if (!raw || !trackId) return 0;
    const n = Number((JSON.parse(raw) as Record<string, number>)[trackId]);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

export function noteVenueBest(trackId: string, total: number): void {
  if (!trackId || !(total > 0)) return;
  try {
    const raw = localStorage.getItem(VENUE_BEST_KEY);
    const map = raw ? JSON.parse(raw) as Record<string, number> : {};
    if (total > (Number(map[trackId]) || 0)) {
      map[trackId] = Math.round(total * 10) / 10;
      localStorage.setItem(VENUE_BEST_KEY, JSON.stringify(map));
    }
  } catch { /* private mode */ }
}

export const EVENT = { EVENT_TIME, QUALIFY_TIME };
