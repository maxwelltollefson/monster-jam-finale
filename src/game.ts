/** Freestyle event flow, physics-driven judging and the local leaderboard. Pure logic, no DOM. */

export type Phase = 'menu' | 'countdown' | 'running' | 'ended';
export type EndReason = 'clock' | 'rollover';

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
// in the old `upY < 0.30` band and ended a run the player was still driving out of. The rule now
// only fires when the truck is genuinely finished — resting on the roof (past 120 deg) with NO
// tyre on the ground and no speed, held for ROLLOVER_HOLD — or hung up off its wheels and dead
// still for HANG_UP_HOLD. Everything short of that is a save, not an ending.
//
//   wheelie at 80 deg  -> upY 0.17, rear tyres down         -> never counts
//   two-wheel save     -> upY 0.17..0.5, 2 tyres down       -> never counts
//   brief roof touch   -> upY ~ -1 but moving / rocking     -> never counts (speed or wheels)
//   rested on the lid  -> upY < -0.5, 0 tyres, still 1.4 s  -> run ends: 'resting on its roof'
//   on its side, dead  -> upY < 0.35, <=1 tyre, still 3 s   -> run ends: 'hung up on its side'
/** Past this up-vector y the truck is past the point of no return for a wheelie or a save. */
export const ROLLOVER_UP_Y = -0.5;
/** Speed (mph) under which a truck on its lid counts as "stopped". */
export const ROLLOVER_SPEED = 2.5;
/** Angular speed (rad/s) under which it counts as "not rocking". */
export const ROLLOVER_SPIN = 0.8;
/** Seconds it must stay inverted + wheel-less + stopped before the run is called. */
export const ROLLOVER_HOLD = 1.4;
/** A truck off its wheels (on its side / leaning) at most this upright is "hung up". */
export const HANG_UP_UP_Y = 0.35;
export const HANG_UP_SPEED = 1.0;
export const HANG_UP_SPIN = 0.6;
/** Seconds a hung-up truck has to stay dead still before the run is called. */
export const HANG_UP_HOLD = 3.0;
/** A rollover scare this long that comes back upright earns a save. */
const SCARE_MIN = 0.2;
/** How long the truck has to finish coming back upright for the scare to still count as a save. */
const SAVE_WINDOW = 1.5;
/** upY under which the truck counts as "upside down" for `stats.flipTime`. */
const FLIP_UP_Y = 0.30;

export interface RunStats {
  clockUsed: number;
  airTime: number;        // current airtime
  airTotal: number;
  maxAir: number;
  airCount: number;
  wheelieTime: number;
  donuts: number;         // full 360s
  maxYawRate: number;
  bigHits: number;
  obstacleHits: number;
  saves: number;
  topSpeed: number;
  distance: number;
  varietyMask: number;    // bitfield of tricks performed
  flipTime: number;       // how long it has been upside-down
}

export interface Judgement {
  judges: number[];             // 3 x 0-10 in half points
  categories: { technical: number; donut: number; wow: number }; // 0-1 each
  breakdown: { label: string; detail: string; pts: number }[];
  fan: number;
  total: number;                // /30
  qualified: boolean;
}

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
  if (r.reason !== 'rollover') return 'TIME UP — 2:00 freestyle complete';
  const why = r.detail || 'truck on its roof';
  return r.stats.clockUsed >= QUALIFY_TIME
    ? `RUN ENDED — ${why} (held ${r.stats.clockUsed.toFixed(0)} s of 2:00)`
    : `RUN ENDED — ${why}, before the 30-second minimum`;
}

export interface LeaderEntry {
  name: string;
  total: number;
  fan: number;
  when: number;
}

const LB_KEY = 'mj-real-finale-leaderboard-v1';
const EVENT_TIME = 120;      // 2:00 stadium freestyle
const QUALIFY_TIME = 30;     // must complete 30 s to score (2020+ rule)

function rng(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return () => {
    h ^= h << 13; h >>>= 0;
    h ^= h >> 17;
    h ^= h << 5; h >>>= 0;
    return (h >>> 0) / 4294967296;
  };
}

const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const half = (v: number) => Math.round(v * 2) / 2;

// trick bits
export const TRICK_WHEELIE = 1 << 0;
export const TRICK_DONUT = 1 << 1;
export const TRICK_BIG_AIR = 1 << 2;
export const TRICK_JUMP = 1 << 3;
export const TRICK_SAVE = 1 << 4;
export const TRICK_SPEED = 1 << 5;
export const TRICK_CRUSH = 1 << 6;
const TRICK_COUNT = 7;

export function freshStats(): RunStats {
  return {
    clockUsed: 0, airTime: 0, airTotal: 0, maxAir: 0, airCount: 0, wheelieTime: 0,
    donuts: 0, maxYawRate: 0, bigHits: 0, obstacleHits: 0, saves: 0, topSpeed: 0,
    distance: 0, varietyMask: 0, flipTime: 0,
  };
}

/** Turn a completed run into the judges' cards. Everything comes from what the truck actually did. */
export function judgeRun(driver: string, stats: RunStats, clockRemaining: number): Judgement {
  const qualified = stats.clockUsed >= QUALIFY_TIME;

  const wheelie = clamp(stats.wheelieTime / 12);
  const obstacles = clamp(stats.obstacleHits / 6);
  const tricks = [TRICK_WHEELIE, TRICK_DONUT, TRICK_BIG_AIR, TRICK_JUMP, TRICK_SAVE, TRICK_SPEED, TRICK_CRUSH]
    .filter((b) => stats.varietyMask & b).length / TRICK_COUNT;
  const technical = clamp(0.36 * wheelie + 0.34 * obstacles + 0.30 * tricks);

  const donut = clamp(0.72 * clamp(stats.donuts / 9) + 0.28 * clamp(stats.maxYawRate / 4.0));

  const wow = clamp(
    0.36 * clamp(stats.maxAir / 2.4) +
    0.26 * clamp(stats.bigHits / 5) +
    0.16 * clamp(stats.topSpeed / 34) +
    0.12 * clamp(stats.saves / 2) +
    0.10 * clamp(stats.airTotal / 14),
  );

  // weighted performance 0..10
  const perf = 10 * clamp(0.34 * technical + 0.22 * donut + 0.44 * wow);

  // three judges, deterministic per driver: small, fixed bias + rounding to half points
  const rand = rng(driver + '|' + Math.round(stats.clockUsed));
  const biases = [-0.45, 0.0, 0.45].map((b) => b + (rand() - 0.5) * 0.5);
  const judges = biases.map((b) => clamp(half(perf + b), 0, 10));
  const fan = clamp(half(perf + (rand() - 0.5) * 0.8), 0, 10);

  const total = qualified ? judges.reduce((a, b) => a + b, 0) : 0;

  const breakdown = [
    {
      label: 'Technical',
      detail: `${stats.wheelieTime.toFixed(1)}s on 2 wheels · ${stats.obstacleHits} obstacles hit · ${Math.round(tricks * TRICK_COUNT)}/7 trick types`,
      pts: Math.round(technical * 10 * 10) / 10,
    },
    {
      label: 'Donut',
      detail: `${stats.donuts.toFixed(1)} rotations · peak ${stats.maxYawRate.toFixed(1)} rad/s yaw`,
      pts: Math.round(donut * 10 * 10) / 10,
    },
    {
      label: 'WOW factor',
      detail: `best air ${stats.maxAir.toFixed(1)}s · ${stats.bigHits} big landings · ${Math.round(stats.topSpeed)} mph top speed · ${stats.saves} saves`,
      pts: Math.round(wow * 10 * 10) / 10,
    },
  ];

  return {
    judges,
    categories: { technical, donut, wow },
    breakdown,
    fan,
    total,
    qualified,
  };
}

// ------------------------------------------------------------------ game ----

export class Game {
  phase: Phase = 'menu';
  practice = false;
  drivers: string[] = [];
  currentIdx = -1;
  timer = EVENT_TIME;
  countdown = 0;
  stats: RunStats = freshStats();
  results: RunResult[] = [];
  lastResult: RunResult | null = null;
  onChange: (() => void) | null = null;

  private lastPos = { x: 0, y: 0, z: 0 };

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
    this.stats = freshStats();
    this.countdown = 3.0;
    this.phase = 'countdown';
    this.resetRollover();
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
  update(dt: number, snap: TruckSnapshot, resetTruck: () => void) {
    if (this.phase === 'countdown') {
      this.countdown -= dt;
      this.lastPos = { x: snap.x, y: snap.y, z: snap.z };
      if (this.countdown <= 0) {
        this.phase = 'running';
        this.timer = EVENT_TIME;
        this.onChange?.();
      }
      return;
    }
    if (this.phase !== 'running') return;

    const s = this.stats;
    s.clockUsed += dt;
    this.timer = Math.max(0, EVENT_TIME - s.clockUsed);

    // ---- travel ----
    const dx = snap.x - this.lastPos.x, dz = snap.z - this.lastPos.z;
    s.distance += Math.hypot(dx, dz);
    this.lastPos = { x: snap.x, y: snap.y, z: snap.z };

    // ---- speed / air ----
    s.topSpeed = Math.max(s.topSpeed, snap.speedMph);
    if (snap.speedMph > 26) s.varietyMask |= TRICK_SPEED;

    const airborne = !snap.grounded;
    if (airborne && snap.speedMph > 2) {
      s.airTime += dt;
      s.airTotal += dt;
      if (s.airTime > 0.35) s.airCount += 0; // count on landing below
      if (!this.airLatch) this.airLatch = true;
    } else {
      if (this.airLatch) {
        if (s.airTime > 0.7) { s.airCount++; s.varietyMask |= TRICK_JUMP; }
        s.maxAir = Math.max(s.maxAir, s.airTime);
        if (s.airTime >= 1.4) s.varietyMask |= TRICK_BIG_AIR;
        if (this.prevAirSpeed < -5.5) { s.bigHits++; s.varietyMask |= TRICK_BIG_AIR; }
      }
      s.airTime = 0;
      this.airLatch = false;
    }
    this.prevAirSpeed = snap.yVel;

    // ---- wheelies: front wheels up, rear still planted ----
    const frontAir = !snap.contact[0] && !snap.contact[1];
    const rearDown = snap.contact[2] || snap.contact[3];
    if (frontAir && rearDown && snap.pitch > 0.12 && snap.speedMph > 2) {
      s.wheelieTime += dt;
      s.varietyMask |= TRICK_WHEELIE;
    }

    // ---- donuts / cyclones: spinning on the spot ----
    s.maxYawRate = Math.max(s.maxYawRate, Math.abs(snap.yawRate));
    if (Math.abs(snap.yawRate) > 1.1 && snap.speedMph < 12) {
      s.donuts += (Math.abs(snap.yawRate) * dt) / (Math.PI * 2);
      if (s.donuts > 0.75) s.varietyMask |= TRICK_DONUT;
    }

    // ---- rollover rule ----
    // Only a truck that is genuinely finished ends the run: on its lid (upY < -0.5, past 120 deg)
    // with NO tyre touching and no speed, held for ROLLOVER_HOLD; or hung up off its wheels
    // (upY < 0.35, at most one tyre down) and dead still for HANG_UP_HOLD. A high wheelie, a
    // two-wheel save, and a roof touch the driver can rock out of all keep the clock running.
    const upY = Number.isFinite(snap.upY) ? snap.upY : 1;
    const speed = Number.isFinite(snap.speedMph) ? Math.abs(snap.speedMph) : 0;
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

    // (2) hung up off its wheels: on its side / leaning on a bank, dead still
    const hungUp = upY < HANG_UP_UP_Y && wheelsDown <= 1 && speed < HANG_UP_SPEED && spin < HANG_UP_SPIN;
    if (hungUp) {
      this.rollover.hangT += dt;
      if (this.rollover.hangT >= HANG_UP_HOLD) {
        this.endRun('rollover', 'truck hung up on its side');
        return;
      }
    } else {
      this.rollover.hangT = 0;
    }

    // (3) scare credit: it went past the point of no return and came back onto its wheels.
    // The clock runs while it is past 90 deg (upY < 0.30), HOLDS while it is on the way back
    // (0.30..0.85 — that is the save in progress) and is only cashed in once it is properly
    // upright again, so a real two-wheel save is rewarded instead of ending the run. A save that
    // is not completed inside SAVE_WINDOW is dropped rather than owed forever.
    if (upY < FLIP_UP_Y) {
      this.rollover.scareT += dt;
      this.rollover.recoverT = 0;
    } else if (upY > 0.85) {
      if (this.rollover.scareT > SCARE_MIN && this.rollover.recoverT <= SAVE_WINDOW) {
        s.saves++;
        s.varietyMask |= TRICK_SAVE;
      }
      this.rollover.scareT = 0;
      this.rollover.recoverT = 0;
    } else {
      this.rollover.recoverT += dt;
      if (this.rollover.recoverT > SAVE_WINDOW) this.rollover.scareT = 0;
    }

    if (this.timer <= 0) this.endRun('clock', 'time up');
  }

  private airLatch = false;
  private prevAirSpeed = 0;
  /**
   * Live rollover bookkeeping — how long the truck has been resting on its lid / hung up, and how
   * long the current scare has lasted. Read by the HUD banner and the scripted checks
   * (`__MJ.state().rollover`), written only here.
   */
  readonly rollover = { invertedT: 0, hangT: 0, scareT: 0, recoverT: 0, reason: '' as EndReason | '', detail: '' };

  /** Called when crushable obstacles get flattened further. */
  noteObstacles(n: number) {
    if (this.phase !== 'running' || n <= 0) return;
    this.stats.obstacleHits += n;
    this.stats.varietyMask |= TRICK_CRUSH;
  }

  endRun(reason: EndReason, detail = '') {
    if (this.phase !== 'running') return;
    this.phase = 'ended';
    const judgement = this.practice
      ? { judges: [0, 0, 0], categories: { technical: 0, donut: 0, wow: 0 }, breakdown: [], fan: 0, total: 0, qualified: true }
      : judgeRun(this.driverName, this.stats, this.timer);
    if (!detail) detail = reason === 'rollover' ? 'truck resting on its roof' : 'time up';
    this.rollover.reason = reason;
    this.rollover.detail = detail;
    const result: RunResult = { driver: this.driverName, reason, detail, stats: { ...this.stats }, judgement };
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
