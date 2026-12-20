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
}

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
  stats: RunStats;
  judgement: Judgement;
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
    this.onChange?.();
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

    // ---- rollover rule: on the roof / immobile ends the run ----
    const flipped = snap.upY < 0.30;
    if (flipped) {
      this.flipTimer = (this.flipTimer ?? 0) + dt;
      if (snap.speedMph < 3 && this.flipTimer > 1.1) {
        this.endRun('rollover');
        return;
      }
    } else {
      if (this.flipTimer && this.flipTimer > 0.25 && snap.upY > 0.85) {
        s.saves++;
        s.varietyMask |= TRICK_SAVE;
      }
      this.flipTimer = 0;
    }

    if (this.timer <= 0) this.endRun('clock');
  }

  private airLatch = false;
  private prevAirSpeed = 0;
  private flipTimer = 0;

  /** Called when crushable obstacles get flattened further. */
  noteObstacles(n: number) {
    if (this.phase !== 'running' || n <= 0) return;
    this.stats.obstacleHits += n;
    this.stats.varietyMask |= TRICK_CRUSH;
  }

  endRun(reason: EndReason) {
    if (this.phase !== 'running') return;
    this.phase = 'ended';
    const judgement = this.practice
      ? { judges: [0, 0, 0], categories: { technical: 0, donut: 0, wow: 0 }, breakdown: [], fan: 0, total: 0, qualified: true }
      : judgeRun(this.driverName, this.stats, this.timer);
    const result: RunResult = { driver: this.driverName, reason, stats: { ...this.stats }, judgement };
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
