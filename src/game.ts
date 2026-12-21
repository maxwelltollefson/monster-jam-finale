/** Freestyle event flow, physics-driven judging and the local leaderboard. Pure logic, no DOM. */

import {
  EVENT_TIME, QUALIFY_TIME, RunTracker,
  freshStats, emptyJudgement, scoreRun,
} from './judging';
import type { JudgeSnapshot, Judgement, RunStats } from './judging';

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
} from './judging';
export type {
  RunStats, Judgement, JudgeCard, CardCriterion, CriterionKey, MoveRecord, MoveFamily,
  JudgeProfile, ObstacleKind, ObstacleSpot, JudgeSnapshot,
} from './judging';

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
//   rocking back over  -> the clock resets every time the truck moves; upright again = save
//   rested on the lid  -> upY < -0.5, 0 tyres, still  -> ends at 1.4 s: 'truck resting on its roof'
//   on its flank, dead -> upY < 0.35, at rest         -> ends at 3 s:  'truck tipped on its side'
/** Past this up-vector y the truck is past the point of no return for a wheelie or a save. */
export const ROLLOVER_UP_Y = -0.5;
/** Speed (mph) under which a truck on its lid counts as "stopped". */
export const ROLLOVER_SPEED = 2.5;
/** Angular speed (rad/s) under which it counts as "not rocking". */
export const ROLLOVER_SPIN = 0.8;
/** Seconds it must stay inverted + wheel-less + stopped before the run is called. */
export const ROLLOVER_HOLD = 1.4;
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
 * a truck that is still being rocked / settled is never ended early.
 */
export const HANG_UP_HOLD = 3.0;
/** upY under which the truck counts as "upside down" for `stats.flipTime`. */
const FLIP_UP_Y = 0.30;
/** upY above which the truck is upright enough for a clean finish at the flag. */
const UPRIGHT_AT_FLAG = 0.7;

export interface RunResult {
  driver: string;
  reason: EndReason;
  /** Human-readable why (shown on the scorecard under the driver's name). */
  detail?: string;
  stats: RunStats;
  judgement: Judgement;
}

/** The one-line reason shown on the scorecard for a finished run. */
export function endReasonText(r: RunResult, practice = false): string {
  if (practice) return 'PRACTICE RUN — no judges, no score';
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

  /** Last snapshot the run saw — `noteObstacles` types a crush by where the truck was. */
  private lastX = 0;
  private lastZ = 0;
  private lastSpeed = 0;
  private lastUpY = 1;

  beginEvent(drivers: string[], practice: boolean) {
    this.practice = practice;
    this.drivers = drivers.filter((d) => d.trim().length > 0).map((d) => d.trim());
    if (this.drivers.length === 0) this.drivers = ['Driver 1'];
    this.currentIdx = -1;
    this.results = [];
    this.phase = 'menu';
    this.onChange?.();
    this.nextDriver();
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
    this.timer = EVENT_TIME;
    this.tracker.reset(EVENT_TIME);
    this.stats = this.tracker.stats;
    this.countdown = 3.0;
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
    this.rollover.reason = '';
    this.rollover.detail = '';
  }

  get driverName(): string {
    return this.drivers[Math.max(0, this.currentIdx)] ?? '—';
  }

  /** Feed one physics step. `snap` is the truck state in world space. */
  update(dt: number, snap: TruckSnapshot, _resetTruck?: () => void) {
    if (this.phase === 'countdown') {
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
    const s = this.stats;
    // Practice is untimed: no countdown, no time-up end (user: "practice mode unlimited time").
    this.timer = this.practice ? Number.POSITIVE_INFINITY : Math.max(0, EVENT_TIME - s.clockUsed);

    // ---- rollover rule ----
    // Only a truck that is genuinely finished ends the run, and there are two ways to be finished:
    // (1) on its lid — upY < -0.5 with NO tyre touching and no speed, held for ROLLOVER_HOLD;
    // (2) down and stuck — NOT UPRIGHT (upY < 0.35) and NOT MOVING (|v|, |omega|), held for
    //     HANG_UP_HOLD, whatever the tyres report. (2) is geometry-based on purpose: a truck
    //     resting on its flank reports 1-2 tyre contacts, so a tyre-count test cannot see it.
    // A high wheelie, a two-wheel save, a roof touch the driver can rock out of, and a truck that
    // comes back upright inside the window all keep the clock running: every one of them moves, so
    // the window resets, and the save itself is credited by the tracker (it sees the tilt history).
    const upY = this.lastUpY;
    const speed = this.lastSpeed;
    const spin = Number.isFinite(snap.angSpeed) ? Math.abs(snap.angSpeed as number) : 0;
    let wheelsDown = 0;
    if (snap.contact) for (const c of snap.contact) if (c) wheelsDown++;
    if (upY < FLIP_UP_Y) s.flipTime += dt;

    // (1) resting on the roof: pointed down, no tyre on anything, stationary, not rocking
    const onLid = upY < ROLLOVER_UP_Y && wheelsDown === 0 && speed < ROLLOVER_SPEED && spin < ROLLOVER_SPIN;
    if (onLid) {
      this.rollover.invertedT += dt;
      if (this.rollover.invertedT >= ROLLOVER_HOLD) {
        this.endRun('rollover', 'truck resting on its roof');
        return;
      }
    } else {
      this.rollover.invertedT = 0;
    }

    // (2) down and stuck: NOT upright and NOT moving — attitude and body motion only, deliberately
    //     NO tyre-count term. A truck resting on its flank reports 1-2 tyre contacts (the skid
    //     rails carry it), which is exactly what the old `wheelsDown <= 1` test could not see.
    //     Nothing else changes: if the truck is still rocking (|omega| >= 0.6 rad/s) or sliding
    //     (|v| >= 0.98 m/s) or comes back upright (upY >= 0.35) the window resets to zero and the
    //     run goes on — that is the save.
    const hungUp = upY < HANG_UP_UP_Y && speed < HANG_UP_SPEED && spin < HANG_UP_SPIN;
    if (hungUp) {
      this.rollover.hangT += dt;
      if (this.rollover.hangT >= HANG_UP_HOLD) {
        // Name the attitude that actually ended it: a lid-down truck whose wheel count kept the
        // 1.4 s lid clock from firing (a tyre skimming while it lies there) reads as the roof.
        this.endRun('rollover', upY < ROLLOVER_UP_Y
          ? 'truck resting on its roof'
          : 'truck tipped on its side');
        return;
      }
    } else {
      this.rollover.hangT = 0;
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
   */
  readonly rollover = { invertedT: 0, hangT: 0, scareT: 0, recoverT: 0, reason: '' as EndReason | '', detail: '' };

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
    this.tracker.finish(this.lastUpY > UPRIGHT_AT_FLAG, reason === 'clock');
    const judgement = this.practice
      ? emptyJudgement(EVENT_TIME, s.clockUsed)
      : judgeRun(this.driverName, s, this.timer, reason);
    if (!detail) detail = reason === 'rollover' ? 'truck resting on its roof' : 'time up';
    this.rollover.reason = reason;
    this.rollover.detail = detail;
    const result: RunResult = {
      driver: this.driverName,
      reason,
      detail,
      // the move log must not grow after the flag
      stats: { ...s, moves: s.moves.slice() },
      judgement,
    };
    this.lastResult = result;
    if (!this.practice) {
      this.results.push(result);
      saveLeaderboard({ name: result.driver, total: judgement.total, fan: judgement.fan, when: Date.now() });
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

export const EVENT = { EVENT_TIME, QUALIFY_TIME };
