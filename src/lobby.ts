/**
 * src/lobby.ts — THE N-PLAYER ROOM: a HOST-AUTHORITATIVE roster of up to 4 seats on top of the
 * two-device netplay session (src/netplay.ts).
 *
 * WHY IT IS ITS OWN FILE
 *   The transport is a PUBLIC MQTT topic (`mjnet/v1/<CODE>/m`) — it is already pub/sub, so any
 *   number of devices that dial the same pairing code share one room for free. What the room did
 *   NOT have is a roster: the session was pairwise (one peer, one ghost slot, one pose stream,
 *   pairwise `wins`). Everything here is the pure, DOM-free state that turns that into a lobby:
 *
 *     · MEMBERS   id / name / truckId / ready / seat / joinedAt / lastSeen, HOST-AUTHORITATIVE
 *                 (only the host mutates; every other device replaces its copy from `lobby/roster`).
 *     · CAP       LOBBY_CAP = 4 seats. A device that joins when all 4 seats are taken becomes a
 *                 SPECTATOR (overflow): it is in the roster, it sees everything, it can watch, and
 *                 the host never schedules it. Beyond LOBBY_MAX = 8 the host answers `busy`.
 *     · QUEUE     the freestyle run order: the ready seated members, host first, then seat order.
 *     · BOARD     the host-authoritative /30 leaderboard for the session, ordered.
 *     · BRACKET   racing with N players is a BRACKET of 2-lane heats (the course only has two
 *                 lanes): a seed-reproducible shuffle, paired, winners advance.
 *
 * THE SEEDED SHUFFLE IS DOCUMENTED SO A SEED REPRODUCES THE BRACKET (see shuffleSeeded):
 *   rng  = mulberry32(seed)      — 32-bit integer state, `>>> 0` / Math.imul only, so it is
 *                                  identical on every JS engine (no Math.random, no Date)
 *   pass = Fisher-Yates from the END: for i = n-1 .. 1: j = floor(rng() * (i + 1)); swap(a[i], a[j])
 * The same seed over the same input order therefore always yields the same bracket; a different
 * seed yields a different one (measured over 4 players: 24 possible orders, collisions ~1/24).
 *
 * LANE FAIRNESS (stated, not hidden): the two lanes of a course are NOT always the same length —
 * a mirror / oval layout is within ~1 %, but one freestyle-derived lane measured 1.23x the other.
 * A single heat is therefore still asymmetric: `heatLaneA(i)` gives the first-listed driver lane 0
 * on even heats and lane 1 on odd ones, so across a session the pair swaps sides. Nothing can fix
 * the asymmetry inside ONE heat.
 */

/** Seats in a room (host + 3). Stated in the UI as well. */
export const LOBBY_CAP = 4;
/** Members in a room at all, seats + spectators. Past this the host refuses with `busy`. */
export const LOBBY_MAX = 8;

export interface MemberV {
  /** Device id, the same `f` every netplay message carries. */
  id: string;
  name: string;
  /** The truck this member picked in its own garage (what the ghost is dressed as). */
  truckId: string;
  /** Ready to be scheduled: presses READY in the lobby (the host is always ready). */
  ready: boolean;
  /** 0..LOBBY_CAP-1, or -1 for a spectator (joined when the room was full). */
  seat: number;
  joinedAt: number;
  lastSeen: number;
  overflow: boolean;
}

export interface ScoreRowV {
  id: string;
  name: string;
  truckId: string;
  total: number;
  qualified: boolean;
  reason: string;
  clockUsed: number;
  round: number;
}

export interface HeatV {
  /** Heat index within its bracket round. */
  i: number;
  /** Bracket round (1 = semis, 2 = final, …). */
  round: number;
  /** The two drivers (member ids). `a` is the first-listed one — which lane it gets is laneA. */
  a: string;
  b: string;
  laneA: 0 | 1;
  /** Winner member id, '' while undecided or on a dead heat (a draw is replayed). */
  winner: string;
  ta: number | null;
  tb: number | null;
}

export interface BracketRoundV {
  round: number;
  heats: HeatV[];
  /** Who had no heat this round (an odd field), carried into the next one. */
  byes: string[];
}

// ---------------------------------------------------------------- seeded shuffle ---

/**
 * mulberry32 — a 32-bit PRNG with NO dependency on the platform. Documented so the bracket is
 * reproducible: `a` is the whole state, every step is `>>> 0` / Math.imul.
 */
export function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t = (t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates from the END on a copy, driven by mulberry32(seed). See the file header. */
export function shuffleSeeded<T>(items: readonly T[], seed: number): T[] {
  const a = items.slice();
  const rnd = mulberry32(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

/** A fresh 32-bit seed for a new bracket. */
export function randomSeed(): number {
  return (Math.floor(Math.random() * 0x100000000) >>> 0);
}

/** A 32-bit seed from a short text (so "seed 7" or a room code can be typed in). FNV-1a. */
export function seedFromText(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The lane the FIRST-listed driver of heat `i` takes: 0 on even heats, 1 on odd ones. */
export function heatLaneA(i: number): 0 | 1 { return (i & 1) === 0 ? 0 : 1; }

// ---------------------------------------------------------------- the roster ---

export class LobbyModel {
  /** Seated members first, then spectators — the host owns this array. */
  members: MemberV[] = [];
  /** Freestyle run order: the ids still TO RUN. [0] is the runner while a run is on. */
  queue: string[] = [];
  /** Member id of the freestyle runner ('' = nobody is running). */
  runner = '';
  /** The session's /30 leaderboard, best first. */
  scores: ScoreRowV[] = [];
  /** The race seeding: the seed, the shuffled order it produced, and the bracket it pairs. */
  seed = 0;
  order: string[] = [];
  rounds: BracketRoundV[] = [];
  roundI = 0;
  heatI = 0;
  /** True once the bracket has ONE driver left (a heat must not be replayed after that). */
  over = false;
  /** Monotonic heat number for the room: every heat gets its own `rc/finish` round id. */
  heatNo = 0;

  reset(): void {
    this.members = [];
    this.queue = [];
    this.runner = '';
    this.scores = [];
    this.seed = 0; this.order = [];
    this.rounds = []; this.roundI = 0; this.heatI = 0;
    this.over = false; this.heatNo = 0;
  }

  /** Forget the room's play state but keep the people (a match ended, the room goes on). */
  resetPlay(): void {
    this.queue = [];
    this.runner = '';
    this.seed = 0; this.order = [];
    this.rounds = []; this.roundI = 0; this.heatI = 0;
    this.over = false;
  }

  get(id: string): MemberV | null {
    for (const m of this.members) if (m.id === id) return m;
    return null;
  }
  has(id: string): boolean { return !!this.get(id); }

  /** Members with a seat, in seat order (the host is seat 0). */
  seated(): MemberV[] {
    return this.members.filter((m) => !m.overflow && m.seat >= 0).sort((a, b) => a.seat - b.seat);
  }
  seatsUsed(): number { return this.seated().length; }
  isFull(): boolean { return this.seatsUsed() >= LOBBY_CAP; }
  /** True when the room is past the pairwise shape (>2 seated). */
  isLobby(): boolean { return this.seatsUsed() > 2; }
  hostId(): string {
    const h = this.members.find((m) => m.id[0] === 'h' && !m.overflow);
    return h ? h.id : '';
  }

  /**
   * Add a member. Returns null when the room is past LOBBY_MAX (the host then answers `busy`).
   * A member past LOBBY_CAP seats is added as a SPECTATOR (`overflow`, seat -1).
   */
  addMember(id: string, name: string, truckId: string, now: number): MemberV | null {
    const had = this.get(id);
    if (had) return had;
    if (this.members.length >= LOBBY_MAX) return null;
    const used = this.seatsUsed();
    const overflow = used >= LOBBY_CAP;
    const seat = overflow ? -1 : used;
    const m: MemberV = {
      id,
      name: (name || 'DRIVER').slice(0, 14).toUpperCase(),
      truckId: truckId || '',
      ready: id[0] === 'h' || seat === 0,        // the host is always ready
      seat,
      joinedAt: now,
      lastSeen: now,
      overflow,
    };
    this.members.push(m);
    return m;
  }

  /** Any message from a member refreshes it (and takes its latest name / truck id). */
  touch(id: string, now: number, name = '', truckId = ''): MemberV | null {
    const m = this.get(id);
    if (!m) return null;
    m.lastSeen = now;
    if (name) m.name = name.slice(0, 14).toUpperCase();
    if (truckId) m.truckId = truckId;
    return m;
  }

  remove(id: string): boolean {
    const i = this.members.findIndex((m) => m.id === id);
    if (i < 0) return false;
    this.members.splice(i, 1);
    this.queue = this.queue.filter((q) => q !== id);
    if (this.runner === id) this.runner = '';
    this.reseat();
    return true;
  }

  /**
   * A SEAT FREED UP: the earliest spectator takes it (the room fills in join order, so the first
   * device that was turned into a spectator when the room was full is the first one back in).
   * Called from remove(), so a member leaving promotes somebody instead of leaving a hole.
   */
  reseat(): boolean {
    if (this.seatsUsed() >= LOBBY_CAP) return false;
    const specs = this.members.filter((m) => m.overflow).sort((a, b) => a.joinedAt - b.joinedAt);
    if (!specs.length) return false;
    let n = 0;
    for (const m of specs) {
      if (this.seatsUsed() >= LOBBY_CAP) break;
      m.overflow = false;
      m.seat = this.seatsUsed();
      m.ready = false;
      n++;
    }
    return n > 0;
  }

  setReady(id: string, on: boolean): boolean {
    const m = this.get(id);
    if (!m) return false;
    if (m.overflow) return false;                 // a spectator is never scheduled
    const next = id[0] === 'h' ? true : !!on;
    if (m.ready === next) return false;
    m.ready = next;
    return true;
  }

  setTruck(id: string, truckId: string): boolean {
    const m = this.get(id);
    if (!m || !truckId || m.truckId === truckId) return false;
    m.truckId = truckId;
    return true;
  }

  /** Drop members that have been silent longer than `ms` (never the host). Returns their ids. */
  prune(now: number, ms: number): string[] {
    const gone: string[] = [];
    this.members = this.members.filter((m) => {
      if (m.id[0] === 'h' || m.seat === 0) return true;
      if (now - m.lastSeen > ms) { gone.push(m.id); return false; }
      return true;
    });
    if (gone.length) {
      this.queue = this.queue.filter((q) => gone.indexOf(q) < 0);
      if (gone.indexOf(this.runner) >= 0) this.runner = '';
    }
    return gone;
  }

  /** The seats, compactly, for `lobby/roster`: [id, name, truckId, ready, seat, overflow]. */
  wireMembers(): any[] {
    return this.members.map((m) => [m.id, m.name, m.truckId, m.ready ? 1 : 0, m.seat, m.overflow ? 1 : 0]);
  }

  /** Replace this device's roster from a `lobby/roster` (a guest never invents a member). */
  fromWire(list: any[], now: number): void {
    if (!Array.isArray(list)) return;
    const prev: { [k: string]: MemberV } = {};
    for (const m of this.members) prev[m.id] = m;
    const out: MemberV[] = [];
    for (const row of list) {
      if (!Array.isArray(row) || !row[0]) continue;
      const id = String(row[0]);
      const old = prev[id];
      out.push({
        id,
        name: String(row[1] || 'DRIVER').slice(0, 14).toUpperCase(),
        truckId: String(row[2] || ''),
        ready: !!row[3],
        seat: Number(row[4]) | 0,
        joinedAt: old ? old.joinedAt : now,
        lastSeen: now,
        overflow: !!row[5],
      });
    }
    this.members = out;
  }

  // ---------------------------------------------------------------- freestyle queue ---

  /** The run order: ready seated members, the host first, then seat order. */
  buildQueue(): string[] {
    const s = this.seated();
    const host = this.hostId();
    const out: string[] = [];
    if (host && this.get(host)?.ready !== false) out.push(host);
    for (const m of s) {
      if (m.id === host) continue;
      if (!m.ready) continue;
      out.push(m.id);
    }
    return out;
  }

  setRunner(id: string): void { this.runner = id; }
  /** The next id to run, or '' — shifts the finished runner off the front of the queue. */
  shiftRunner(): string {
    if (this.queue.length && this.queue[0] === this.runner) this.queue.shift();
    else if (this.queue.length) {
      const i = this.queue.indexOf(this.runner);
      if (i >= 0) this.queue.splice(i, 1);
    }
    this.runner = this.queue[0] || '';
    return this.runner;
  }

  // ---------------------------------------------------------------- leaderboard ---

  /** Record a /30 score (host-authoritative). One row per member per freestyle round. */
  addScore(row: ScoreRowV): void {
    const i = this.scores.findIndex((r) => r.id === row.id && r.round === row.round);
    if (i >= 0) this.scores[i] = row; else this.scores.push(row);
    this.sortScores();
  }
  private sortScores(): void {
    this.scores.sort((a, b) => (b.qualified ? b.total : -1) - (a.qualified ? a.total : -1) || a.name.localeCompare(b.name));
  }
  scoreOf(id: string): number {
    for (const r of this.scores) if (r.id === id) return r.total;
    return 0;
  }
  wireScores(): any[] {
    return this.scores.map((r) => [r.id, r.name, r.truckId, Math.round(r.total * 10) / 10, r.qualified ? 1 : 0, r.reason, Math.round(r.clockUsed * 10) / 10, r.round]);
  }
  fromWireScores(list: any[]): void {
    if (!Array.isArray(list)) return;
    const out: ScoreRowV[] = [];
    for (const row of list) {
      if (!Array.isArray(row) || !row[0]) continue;
      out.push({
        id: String(row[0]), name: String(row[1] || 'DRIVER').toUpperCase(), truckId: String(row[2] || ''),
        total: Number(row[3]) || 0, qualified: !!row[4], reason: String(row[5] || ''),
        clockUsed: Number(row[6]) || 0, round: Number(row[7]) || 0,
      });
    }
    this.scores = out;
    this.sortScores();
  }

  // ---------------------------------------------------------------- race bracket ---

  /**
   * Seed and pair: shuffle `ids` from `seed` (see shuffleSeeded) and cut it into pairs. An odd
   * field gives the last driver a bye, carried into the next round.
   */
  seedBracket(ids: string[], seed: number): void {
    this.installBracket(shuffleSeeded(ids, seed >>> 0), seed);
  }

  /**
   * Install an ALREADY-shuffled order (a guest rebuilds the host's bracket from `lobby/seed`
   * instead of trusting a bracket off the wire: same seed + same pool → the same bracket).
   */
  installBracket(order: string[], seed: number): void {
    this.seed = seed >>> 0;
    this.order = order.slice();
    this.rounds = [{ round: 1, heats: this.pairRound(this.order, 1), byes: this.byeOf(this.order) }];
    this.roundI = 0;
    this.heatI = 0;
    this.over = false;
    this.heatNo = 0;
  }
  private pairRound(order: string[], round: number): HeatV[] {
    const heats: HeatV[] = [];
    for (let i = 0; i + 1 < order.length; i += 2) {
      const k = i / 2;
      heats.push({
        i: k, round, a: order[i], b: order[i + 1],
        // the lane alternates across the WHOLE bracket (heat number, not the per-round index), so
        // the two unequal lanes are shared out as fairly as a heat-by-heat swap can manage
        laneA: heatLaneA(k + round - 1), winner: '', ta: null, tb: null,
      });
    }
    return heats;
  }
  private byeOf(order: string[]): string[] {
    return order.length % 2 === 1 ? [order[order.length - 1]] : [];
  }

  currentRound(): BracketRoundV | null { return this.rounds[this.roundI] || null; }
  currentHeat(): HeatV | null {
    if (this.over) return null;
    const r = this.currentRound();
    if (!r) return null;
    return r.heats[this.heatI] || null;
  }
  /** The next heat number (unique across the room's bracket) — the `rc/finish` round id. */
  nextHeatNo(): number { return ++this.heatNo; }

  /**
   * Record a heat's result and report what the host does next:
   *   'replay'     a dead heat — the SAME heat runs again, no winner recorded
   *   'next-heat'  another heat in this round
   *   'next-round' the round is decided, the winners (and any bye) go on
   *   'over'       one driver left
   */
  recordHeat(winner: string, ta: number | null, tb: number | null): 'replay' | 'next-heat' | 'next-round' | 'over' {
    const r = this.currentRound();
    const h = this.currentHeat();
    if (!r || !h) return 'over';
    h.ta = ta; h.tb = tb;
    if (!winner) { h.winner = ''; return 'replay'; }
    h.winner = winner;
    if (this.heatI + 1 < r.heats.length) { this.heatI++; return 'next-heat'; }
    // the round is decided: winners in heat order, then the byes
    const pool: string[] = [];
    for (const x of r.heats) if (x.winner) pool.push(x.winner);
    for (const b of r.byes) pool.push(b);
    if (pool.length <= 1) { this.over = true; return 'over'; }   // one driver left: the bracket is over
    const round = r.round + 1;
    const next: BracketRoundV = { round, heats: this.pairRound(pool, round), byes: this.byeOf(pool) };
    this.rounds.push(next);
    this.roundI = this.rounds.length - 1;
    this.heatI = 0;
    return 'next-round';
  }

  /** The single surviving driver, or '' while the bracket is still running. */
  champ(): string {
    const r = this.rounds[this.rounds.length - 1];
    if (!r) return '';
    if (!this.over) return '';
    if (this.roundI !== this.rounds.length - 1) return '';
    if (this.heatI + 1 < r.heats.length) return '';
    const pool: string[] = [];
    for (const x of r.heats) if (x.winner) pool.push(x.winner);
    for (const b of r.byes) pool.push(b);
    return pool.length === 1 ? pool[0] : '';
  }

  /** The whole bracket, for the wire (`lobby/seed`) and for the view. */
  wireBracket(): any {
    return {
      seed: this.seed, order: this.order.slice(),
      rounds: this.rounds.map((r) => ({
        round: r.round, byes: r.byes.slice(),
        heats: r.heats.map((h) => ({ i: h.i, a: h.a, b: h.b, l: h.laneA, w: h.winner, ta: h.ta, tb: h.tb })),
      })),
      roundI: this.roundI, heatI: this.heatI, over: this.over,
    };
  }
}
