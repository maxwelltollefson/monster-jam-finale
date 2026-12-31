/**
 * career.ts — the CAREER MODE ENGINE (pure logic + save; NO DOM, no imports outside careerData).
 *
 * One career = one driver's climb through the real Monster Jam ladder:
 *   Arena Series (small arenas, 8-truck fields)  →  Stadium Series (12-truck fields)
 *   →  the WORLD FINALS (16 trucks, the best of the best).
 * A season is a fixed calendar of events drawn once; each event is THREE DAYS at the same venue
 * and each day is THREE competitions in the real running order — 2-Wheel Skills, Racing,
 * Freestyle — so an event is NINE competitions. Points follow the real Monster Jam scale
 * (careerData.POINTS). At the end of the season the top N (or the points threshold) are invited
 * to the World Finals; win it and you are invited back, miss it and you try again next year.
 *
 * THE API (all module-level functions; every one is safe to call from the UI and every one is
 * exercised headlessly by the probe in the task notes — see the bottom of this file):
 *
 *   LIFECYCLE   newCareer({teamName, bodyId, seed?}) · load() · save() · reset() · serialize()
 *               · hasCareer() · wipeAll() (the ERASE CAREER DATA setting: save + memory + the
 *               per-tab resume note)
 *   VIEWS       state() · progress() · playerView() · seasonTable() · standings() · calendar()
 *               · eventView() · dayStandings() · eventBoard() · titles() · qualificationLine()
 *               · availability() · available(kind) · trackFor(kind)
 *   EVENT FLOW  startEvent() → beginCompetition(kind?) → beforeYou() → submitScore(score|null)
 *               → revealsAfterYourRun() (stepwise) → finishCompetition()
 *               · submitRaceRound(won, timeMs?) · bracket() · forfeitCompetition(reason?)
 *               · pendingReveals() (the same step WITHOUT consuming it) → endEvent()
 *   DAMAGE      reportDamage(failedSubsystems[]) · available(kind) · availability()
 *               (careerDamageForced === true: damage is ALWAYS on in a career, there is no toggle)
 *   SEASON      qualificationLine() · startWorldFinals() · endSeason() · offers()
 *               · acceptOffer(id) · startNextSeason()
 *
 * FLOW RULES THE UI MUST HOLD TO
 *   1. An event is 3 days × (skills, racing, freestyle). `beginCompetition()` only ever starts the
 *      next scheduled competition; passing a `kind` that is not the scheduled one throws.
 *   2. No restarts. There is no "retry competition" call and none will be added: a competition is
 *      either finished through `finishCompetition()` or the player is out (forfeitCompetition()).
 *   3. No preview: nothing in this file hands out the AI's scores for a competition before it
 *      starts. `beginCompetition()` is what draws the running order and rolls the field's scores.
 *   4. The player's own score comes from the run, on the game's own 0..30 card scale
 *      (`src/judging.ts` `Judgement.total`); `null` = did not start / did not finish / broke =
 *      last place, no better than the last rung of the ladder.
 *   5. The running order is DRAWN per competition (`drawRunningOrder`): the field is laid out
 *      reverse-standings (the lowest in the points first) and the player's slot is drawn at
 *      random, so some trucks run before him (their scores are known — `beforeYou()`) and some
 *      after (`revealsAfterYourRun()`, one at a time). The first competition of a season has no
 *      standings to order by, so the whole order is a plain shuffle.
 *   6. Racing is a seeded single-elimination bracket (8 trucks → QF/SF/F, 12 → R16 with 4 byes,
 *      16 → straight R16). AI heats are simulated; the player races his own heats and reports
 *      `won` per round. `bracket()` is the live view, `submitRaceRound()` steps it.
 *
 * SAVE: `localStorage['mj-career-v1']` — the whole career as JSON (season, tier, calendar, tables,
 * event in progress, offers, titles and the RNG state, so a career reloads mid-event exactly where
 * it was and re-simulates identically). LOCAL to the device: nothing is shared or uploaded.
 * `localStorage` is referenced through a guard, so this module also runs headlessly (node) with
 * an in-memory state.
 */

import {
  ARENA_FALLBACK_TRACK,
  COMPS_PER_EVENT,
  DAY_COMPS,
  DRIVERS,
  DRIVER_ROSTER,
  EVENT_DAYS,
  PLAYER_ID,
  POINTS,
  RACE_PACE,
  SCORE_MODEL,
  START_BODIES,
  TIERS,
  TITLE_BY_ID,
  VENUES,
  WORLDFINALS_ORDER,
  WORLDFINALS_VENUES,
  driversOfTour,
  isTruckId,
  maxEventPoints,
  pointsFor,
  qualifyThreshold,
  trackForKind,
  venuesOfTier,
  worldFinalsVenue,
  type CareerDriver,
  type CareerTier,
  type CareerVenue,
  type CompetitionKind,
  type SeriesTier,
  type StartBody,
  type TitleId,
} from './careerData';

export * from './careerData';

/** localStorage key for the whole career. */
export const SAVE_KEY = 'mj-career-v1';
/** A career is ALWAYS damage-on — kept as a flag so the UI can assert it and never offer a toggle. */
export const careerDamageForced = true;

/** The player's driver id inside a field / the standings. */
export const PLAYER = PLAYER_ID;

// =====================================================================================
// Types
// =====================================================================================

/** One truck in an event field (an AI driver, or the player). */
export interface CareerSlot {
  id: string;
  /** The name on the scoreboard (the player's is his own TEAM NAME). */
  driver: string;
  /** The real truck name; '' when the player is still in a blank body. */
  truckName: string;
  truckId: string;
  /** The team that fields the truck; '' for the player's own independent team. */
  team: string;
  /** 0..1 (the player's is the rating of the seat he drives — 0.5 in a blank body; his real results come from his runs). */
  rating: number;
  isPlayer: boolean;
}

/** One row of the season points table. */
export interface SeasonRow {
  id: string;
  driver: string;
  truckName: string;
  truckId: string;
  team: string;
  isPlayer: boolean;
  rating: number;
  points: number;
  skills: number;
  racing: number;
  freestyle: number;
  /** Events won outright (most points over the three days). */
  eventWins: number;
  events: number;
  /** Competition wins inside those events. */
  compWins: number;
  /** Best event finish (1 = won an event); 0 = never competed. */
  bestEvent: number;
}

/** A standings row plus its place. */
export interface StandingRow extends SeasonRow {
  rank: number;
  /** Points behind the leader (0 for the leader). */
  gap: number;
}

/** One event on the season calendar (fixed when the season is drawn). */
export interface CalendarEvent {
  index: number;
  venueId: string;
  name: string;
  city: string;
  tier: CareerTier;
  fsTrackId: string | null;
  raceTrackId: string | null;
  skillsTrackId: string | null;
  onDisk: boolean;
}

/** One competitor's score, as revealed to the UI. */
export interface Reveal {
  id: string;
  driver: string;
  truckName: string;
  truckId: string;
  team: string;
  rating: number;
  isPlayer: boolean;
  /** null = no score (DNS/DNF) — that truck finishes behind every scored truck. */
  score: number | null;
  /** Position in the drawn running order, 0-based. */
  orderIndex: number;
  ranBeforeYou: boolean;
}

/** A racing heat. `a` / `b` are driver ids; null = an empty slot (a bye). */
export interface RaceHeat {
  a: string | null;
  b: string | null;
  winner: string | null;
  timeA: number | null;
  timeB: number | null;
  done: boolean;
  bye: boolean;
  /** True when the player is in this heat. */
  player: boolean;
}

export interface RaceBracketRound {
  index: number;
  name: string;
  heats: RaceHeat[];
  done: boolean;
}

export interface RaceBracket {
  /** 8 or 16. */
  size: number;
  /** Driver ids in seed order (1 seed first). */
  seeds: string[];
  /** The round-0 bracket slot order (null = an empty slot / bye side). */
  slots: (string | null)[];
  rounds: RaceBracketRound[];
  playerSlot: number;
  playerAlive: boolean;
  /** Round index the player was knocked out in (-1 = still alive). */
  eliminatedRound: number;
  /** The round the player must run next (-1 = nothing pending). */
  pendingRound: number;
  complete: boolean;
  champion: string | null;
}

/** The live bracket view (`bracket()`). */
export interface BracketView {
  size: number;
  roundName: string;
  round: number;
  opponent: CareerSlot | null;
  bye: boolean;
  alive: boolean;
  eliminatedIn: string;
  complete: boolean;
  champion: string;
  rounds: Array<{ name: string; done: boolean }>;
  seeds: CareerSlot[];
}

/** One row of a finished competition. */
export interface CompetitionRow {
  id: string;
  driver: string;
  truckName: string;
  truckId: string;
  team: string;
  isPlayer: boolean;
  /** The /30 score; null for racing and for a truck that posted no score. */
  score: number | null;
  position: number;
  points: number;
  /** True when the truck posted no score (DNS / DNF / eliminated). */
  dns: boolean;
  /** 'winner' · 'runner-up' · 'semifinal' · 'quarterfinal' · 'round of 16' · 'no score' … */
  note: string;
  /**
   * The same outcome as a SHORT code for a narrow column: 'WIN' (won it) · 'RU' (runner-up) ·
   * 'F' / 'SF' / 'QF' / 'R16' (the round a racing truck went out in) · 'P3'… (a judged finish) ·
   * 'DNS' (posted no score) · 'OUT' (out, round unknown).
   */
  short: string;
  /** Racing pace (s, lower is faster) — the tie-break inside a position band. */
  time: number | null;
}

/** A finished competition. */
export interface CompetitionResult {
  kind: CompetitionKind;
  day: number;
  /** 0..2 inside the day. */
  compIndex: number;
  /** 0..8 inside the event. */
  comp: number;
  tier: CareerTier;
  rows: CompetitionRow[];
  player: CompetitionRow;
  order: string[];
  /** Why the player did not run, when he did not ('' otherwise). */
  reason: string;
}

export interface DamageEntry {
  day: number;
  comp: number;
  kind: CompetitionKind | '';
  failed: string[];
  effect: 'none' | 'next-day' | 'rest-of-event';
  note: string;
}

export interface ActiveCompetition {
  kind: CompetitionKind;
  day: number;
  order: string[];
  playerSlot: number;
  scores: Record<string, number | null>;
  revealed: number;
  playerSubmitted: boolean;
  playerScore: number | null;
  playerDns: string;
  bracket: RaceBracket | null;
  finished: boolean;
}

export interface ActiveEvent {
  /** Calendar index; -1 for the World Finals. */
  index: number;
  tier: CareerTier;
  name: string;
  venueId: string;
  fsTrackId: string | null;
  raceTrackId: string | null;
  skillsTrackId: string | null;
  isWorldFinals: boolean;
  field: CareerSlot[];
  /** 1..3. */
  day: number;
  /** 0..2 inside the day. */
  compIndex: number;
  complete: boolean;
  points: Record<string, number>;
  dayPoints: Record<string, number>;
  dayTotals: Array<{ day: number; points: Record<string, number> }>;
  results: CompetitionResult[];
  comp: ActiveCompetition | null;
  outForEvent: boolean;
  /** Days (1-based) the player sits out. */
  outDays: number[];
  damage: DamageEntry[];
  championId: string;
  playerRank: number;
}

export interface WfState {
  /** The player holds a berth for THIS season's World Finals. */
  invited: boolean;
  source: '' | 'series' | 'defending';
  /** True once the last series event has been run and the berth is settled. */
  decided: boolean;
  rank: number;
  points: number;
  threshold: number;
  competed: boolean;
  won: boolean;
  position: number;
  eventPoints: number;
}

export interface Offer {
  id: string;
  /** The seat: the roster driver whose truck you would take. */
  driverId: string;
  driver: string;
  truckName: string;
  truckId: string;
  team: string;
  rating: number;
  tier: SeriesTier;
  season: number;
  reason: string;
  label: string;
}

export interface TitleRecord {
  id: TitleId;
  label: string;
  blurb: string;
  count: number;
  firstSeason: number;
  lastSeason: number;
  detail: string;
}

export interface PlayerState {
  /** The name the player typed. */
  teamName: string;
  /** The blank body he picked (a catalogue truck id). */
  bodyId: string;
  truckId: string;
  truckName: string;
  teamOrg: string;
  /** True once he has signed with a named team. */
  named: boolean;
  /** The roster seat he took, when he has one. */
  seatDriverId: string;
  /**
   * The rating of the SEAT he drives: a nominal 0.5 in a blank body, the offered driver's own
   * rating once he accepts a team seat (`acceptOffer`), back to 0.5 when a team lets him go.
   */
  rating: number;
}

export interface SeasonRecord {
  season: number;
  tier: SeriesTier;
  events: number;
  rank: number;
  points: number;
  wfInvited: boolean;
  wfWon: boolean;
  wfPosition: number;
  champion: string;
  truckName: string;
  team: string;
  released: boolean;
}

export interface CareerState {
  v: 1;
  seed: number;
  rng: number;
  createdAt: number;
  updatedAt: number;
  player: PlayerState;
  season: number;
  tier: SeriesTier;
  /** The season tier for the NEXT season (set at season end). */
  nextTier: SeriesTier;
  phase: 'series' | 'worldfinals' | 'offseason' | 'offers';
  calendar: CalendarEvent[];
  eventIndex: number;
  pool: string[];
  deck: string[];
  table: Record<string, SeasonRow>;
  event: ActiveEvent | null;
  wf: WfState;
  /**
   * How many World Finals events this career has REACHED (each one is bumped in
   * `startWorldFinals()`), so the Finals venue alternates by FINALS YEAR: appearance 1 runs on
   * `world-finals-25`, 2 on `glendale-wf`, 3 on `world-finals-25` again
   * (`careerData.worldFinalsVenue()`). It lives in the save, so a reload resumes the same venue,
   * and it only moves when a new Finals STARTS — never between the nine competitions of one.
   */
  wfAppearances: number;
  /** Held for next season because the player WON the World Finals last season. */
  defending: boolean;
  offers: Offer[];
  titles: TitleRecord[];
  streakOutsideTop5: number;
  /** Competitions the player did not take the green in this season (forfeits / sitting out). */
  forfeits: number;
  /** Times a team has released the player. */
  released: number;
  releasedThisSeason: boolean;
  history: SeasonRecord[];
}

export class CareerError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'CareerError';
  }
}

// =====================================================================================
// Module state + RNG
// =====================================================================================

let S: CareerState | null = null;

function need(): CareerState {
  if (!S) throw new CareerError('no career in progress — call newCareer() or load() first');
  return S;
}

/** mulberry32 — the whole career is reproducible from `seed` (and `rng` is the live cursor). */
function rnd(): number {
  const s = need();
  let t = (s.rng = (s.rng + 0x6d2b79f5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function rndInt(n: number): number {
  return Math.floor(rnd() * Math.max(1, n));
}

/** Box-Muller — the AI score noise. */
function gauss(): number {
  const u = Math.max(1e-9, rnd());
  const v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rndInt(i + 1);
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

// =====================================================================================
// Slots, rows, helpers
// =====================================================================================

function driverSlot(id: string): CareerSlot {
  const d = DRIVERS[id];
  if (!d) return { id, driver: id, truckName: '', truckId: '', team: '', rating: 0.5, isPlayer: false };
  return {
    id: d.id, driver: d.driver, truckName: d.truckName, truckId: d.truckId,
    team: d.team, rating: d.rating, isPlayer: false,
  };
}

function playerSlot(): CareerSlot {
  const s = need();
  return {
    id: PLAYER_ID,
    driver: s.player.teamName,
    truckName: s.player.truckName,
    truckId: s.player.truckId,
    team: s.player.teamOrg,
    rating: s.player.rating,
    isPlayer: true,
  };
}

function slotFor(id: string): CareerSlot {
  return id === PLAYER_ID ? playerSlot() : driverSlot(id);
}

function emptyRow(slot: CareerSlot): SeasonRow {
  return {
    id: slot.id, driver: slot.driver, truckName: slot.truckName, truckId: slot.truckId,
    team: slot.team, isPlayer: slot.isPlayer, rating: slot.rating,
    points: 0, skills: 0, racing: 0, freestyle: 0, eventWins: 0, events: 0, compWins: 0, bestEvent: 0,
  };
}

/** Make sure a table row exists for a driver who turns up mid-season (a World Finals guest). */
function ensureRow(s: CareerState, id: string): SeasonRow {
  if (!s.table[id]) s.table[id] = emptyRow(slotFor(id));
  const row = s.table[id];
  // keep the display fields current (the player can change truck mid-career)
  const slot = slotFor(id);
  row.driver = slot.driver;
  row.truckName = slot.truckName;
  row.truckId = slot.truckId;
  row.team = slot.team;
  row.rating = slot.rating;
  return row;
}

function pointsOf(s: CareerState, id: string): number {
  return s.table[id]?.points ?? 0;
}

/** Season standings, sorted: points → most freestyle → most racing → most event wins → id. */
function standingsRows(s: CareerState): StandingRow[] {
  const rows = Object.keys(s.table).map((id) => s.table[id]);
  rows.sort((a, b) =>
    b.points - a.points
    || b.freestyle - a.freestyle
    || b.racing - a.racing
    || b.eventWins - a.eventWins
    || (a.isPlayer ? -1 : b.isPlayer ? 1 : a.id.localeCompare(b.id)));
  const top = rows.length ? rows[0].points : 0;
  return rows.map((r, i) => ({ ...r, rank: i + 1, gap: top - r.points }));
}

function ordinal(n: number): string {
  const t = n % 100;
  if (t >= 11 && t <= 13) return `${n}th`;
  return `${n}${n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th'}`;
}

/** A short code for a bracket round name ('QUARTERFINALS' → 'QF', 'ROUND OF 16' → 'R16'). */
function roundCode(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('16')) return 'R16';
  if (n.includes('quarter')) return 'QF';
  if (n.includes('semi')) return 'SF';
  if (n.includes('final')) return 'F';
  return '';
}

// =====================================================================================
// Career creation, save, load
// =====================================================================================

export interface NewCareerOpts {
  /** What the player calls his own team (he types it — he has no truck name). */
  teamName: string;
  /** One of careerData.START_BODIES ids (the blank body he starts in). */
  bodyId: string;
  /** Fixed seed → a fully reproducible career. Omit for a random one. */
  seed?: number;
}

function blankState(seed: number, teamName: string, bodyId: string): CareerState {
  const now = Date.now();
  return {
    v: 1,
    seed: seed >>> 0,
    rng: seed >>> 0,
    createdAt: now,
    updatedAt: now,
    player: {
      teamName,
      bodyId,
      truckId: bodyId,
      truckName: '',
      teamOrg: '',
      named: false,
      seatDriverId: '',
      rating: 0.5,
    },
    season: 1,
    tier: 'arena',
    nextTier: 'arena',
    phase: 'series',
    calendar: [],
    eventIndex: 0,
    pool: [],
    deck: [],
    table: {},
    event: null,
    wf: {
      invited: false, source: '', decided: false, rank: 0, points: 0, threshold: 0,
      competed: false, won: false, position: 0, eventPoints: 0,
    },
    wfAppearances: 0,
    defending: false,
    offers: [],
    titles: [],
    streakOutsideTop5: 0,
    forfeits: 0,
    released: 0,
    releasedThisSeason: false,
    history: [],
  };
}

/** Start a brand new career: season 1, Arena Series, a blank body and the player's own team name. */
export function newCareer(opts: NewCareerOpts): CareerState {
  const raw = String(opts?.bodyId ?? '');
  const body: StartBody = START_BODIES.find((b) => b.id === raw) ?? START_BODIES[0];
  const teamName = String(opts?.teamName ?? '').trim() || 'Independent Racing';
  const seed = opts?.seed != null ? opts.seed >>> 0 : ((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0);
  S = blankState(seed, teamName, body.id);
  beginSeason('arena');
  attachDebug();
  save();
  return S;
}

/** Wipe the save and drop the in-memory career. */
export function reset(): void {
  S = null;
  try {
    ls()?.removeItem(SAVE_KEY);
  } catch { /* private mode */ }
}

function ls(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

// =====================================================================================
// ERASE ALL CAREER DATA (the play-test reset)
// =====================================================================================
//
// A career is the ONE thing in this game that cannot be undone from inside it — the calendar is
// drawn once and there are no restarts — so resetting it is a SETTING, not a menu button, and it
// has to be complete: the save, the copy in memory, AND the per-tab reload-resume note
// (sessionStorage `mj-career-resume`, written by main.ts when a career event forces a level
// switch — leave it behind and the next tap on CAREER re-opens a career that no longer exists).
//
// `wipeAll()` is the one place that does all three. The Tuning panel's ERASE CAREER DATA row and
// the career hub's own control both call it, and both read the wording below so the two can never
// drift apart.

/** sessionStorage (per tab): this reload was a career track switch, so the overlay re-opens. */
export const RESUME_KEY = 'mj-career-resume';

/** The wording both erase controls use: Tuning → Settings, and the career hub. */
export const ERASE_LABEL = 'Erase career data';
export const ERASE_EMPTY_LABEL = 'No career to erase';
export const ERASE_ARM_LABEL = 'Erase everything';
export const ERASE_CANCEL_LABEL = 'Cancel';
export const ERASE_TOAST = 'Career erased — every season, title, offer and save is gone.';
export const ERASE_HINT = 'Deletes the whole career on this device: every season, points and standings, '
  + 'titles, team offers, the drawn calendar and the saved truck and team name. It cannot be undone.';
export const ERASE_ARMED_HINT = 'This wipes the career and the save on this device — all seasons, points, '
  + 'standings, titles, offers, the calendar and the truck and team name. There is no way back.';
export const ERASE_EMPTY_HINT = 'There is no career on this device to erase.';

function ss(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

/** The save on this device, parsed, WITHOUT loading it into memory (null when there is none). */
function savedState(): CareerState | null {
  try {
    const raw = ls()?.getItem(SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CareerState;
    if (!parsed || (parsed as unknown as { v: number }).v !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Is there a career to erase? True for a career in memory OR a save on this device — `peek()` alone
 * only knows about memory, and a save that was never loaded (a fresh page load with the Tuning
 * panel open, before the career overlay has been created) still has to be erasable.
 */
export function hasCareer(): boolean {
  return !!S || !!savedState();
}

/** What a wipe took away, in the terms the player understands (also what the toast/log reports). */
export interface WipeReport {
  /** True when there was a career (in memory or in the save) before the wipe. */
  had: boolean;
  season: number;
  tier: string;
  /** The player's own points in the current season table. */
  points: number;
  /** Titles held (sum of every title's count). */
  titles: number;
  /** Team offers on the table. */
  offers: number;
  /** Calendar events already run this season. */
  events: number;
  /** Finished seasons in the history. */
  seasonsDone: number;
  /** True when `localStorage['mj-career-v1']` is gone. */
  saveGone: boolean;
  /** True when `sessionStorage['mj-career-resume']` is gone. */
  resumeGone: boolean;
}

/**
 * ERASE ALL CAREER DATA: the save (`localStorage['mj-career-v1']`), the career held in memory, and
 * the per-tab reload-resume note (`sessionStorage['mj-career-resume']`).
 *
 * Nothing else is touched: `mj-track-id` / `mj-venue-id` (the venue picker) and the tuning,
 * graphics and damage settings are not career data and survive a wipe.
 *
 * Fires `mj-career-wipe` on `window` (detail = the report + `reason`) so whoever owns screen state
 * can drop it — main.ts holds the resume note in memory, src/careerUi.ts holds the open screen.
 * This module stays DOM-free: it dispatches and moves on. The career engine is immediately usable
 * again (`newCareer()` re-draws the seed, the calendar and the field).
 */
export function wipeAll(reason = 'wipe'): WipeReport {
  const st = S || savedState();
  const report: WipeReport = {
    had: !!st,
    season: st?.season ?? 0,
    tier: st?.tier ?? '',
    points: st ? (st.table?.[PLAYER_ID]?.points ?? 0) : 0,
    titles: st ? (st.titles || []).reduce((a, t) => a + (t.count || 0), 0) : 0,
    offers: st ? (st.offers || []).length : 0,
    events: st ? st.eventIndex : 0,
    seasonsDone: st ? (st.history || []).length : 0,
    saveGone: false,
    resumeGone: false,
  };
  reset();                       // S = null + the save is removed
  try {
    ss()?.removeItem(RESUME_KEY);
  } catch { /* private mode */ }
  report.saveGone = !savedState() && !(ls()?.getItem(SAVE_KEY) ?? null);
  report.resumeGone = !(ss()?.getItem(RESUME_KEY) ?? null);
  try {
    if (typeof window !== 'undefined' && typeof (window as unknown as EventTarget).dispatchEvent === 'function'
      && typeof CustomEvent === 'function') {
      (window as unknown as EventTarget).dispatchEvent(
        new CustomEvent('mj-career-wipe', { detail: { ...report, reason } }),
      );
    }
  } catch { /* a locked-down window is not a reason to leave the memory copy behind */ }
  return report;
}

/** JSON of the whole career (what `save()` writes). */
export function serialize(): string {
  return JSON.stringify(need());
}

/** Persist to `localStorage['mj-career-v1']` (no-op headlessly). */
export function save(): void {
  const s = S;
  if (!s) return;
  s.updatedAt = Date.now();
  try {
    ls()?.setItem(SAVE_KEY, JSON.stringify(s));
  } catch { /* private mode / quota */ }
}

/** Load the saved career (null when there is none). */
export function load(): CareerState | null {
  try {
    const raw = ls()?.getItem(SAVE_KEY);
    if (!raw) {
      S = null;
      return null;
    }
    const parsed = JSON.parse(raw) as CareerState;
    if (!parsed || (parsed as unknown as { v: number }).v !== 1) {
      S = null;
      return null;
    }
    S = revive(parsed);
    attachDebug();
    return S;
  } catch {
    S = null;
    return null;
  }
}

/** Fill in anything a save from an older build may be missing, and re-bind venues that landed. */
function revive(st: CareerState): CareerState {
  const base = blankState(st.seed >>> 0, 'Independent Racing', START_BODIES[0].id);
  const out: CareerState = { ...base, ...st };
  out.player = { ...base.player, ...(st.player || {}) };
  out.wf = { ...base.wf, ...(st.wf || {}) };
  if (!Array.isArray(out.calendar)) out.calendar = [];
  if (!Array.isArray(out.offers)) out.offers = [];
  if (!Array.isArray(out.titles)) out.titles = [];
  if (!Array.isArray(out.history)) out.history = [];
  if (!Array.isArray(out.pool)) out.pool = [];
  if (!Array.isArray(out.deck)) out.deck = [];
  if (!out.table || typeof out.table !== 'object') out.table = {};
  if (!isTruckId(out.player.truckId)) out.player.truckId = out.player.bodyId;
  // The World Finals venue alternates by FINALS YEAR, counted in `wfAppearances`. A save written
  // before that rule has no count, so count the Finals it has already run off its own history —
  // a season record only carries `wfPosition` for a Finals that was really competed. (`wf.competed`
  // covers a Finals that finished but whose season has not been closed yet; a running Finals event
  // is one more appearance in play.) Read the RAW save: `out` has already been merged over
  // `blankState()`, so its 0 would look like a real count.
  if (typeof st.wfAppearances !== 'number' || !Number.isFinite(st.wfAppearances)) {
    const done = out.history.filter((h) => (h && (h.wfPosition ?? 0) > 0));
    const seasons = new Set(done.map((h) => h.season));
    const inPlay = !seasons.has(out.season) && (out.wf.competed || !!(out.event && out.event.isWorldFinals));
    out.wfAppearances = seasons.size + (inPlay ? 1 : 0);
  }
  out.wfAppearances = Math.max(0, Math.trunc(out.wfAppearances));
  // An event restored from a save: make sure its books exist, and drop a competition record that
  // was ALREADY SCORED. A finished competition is never "running" — a save written mid-close (or by
  // a build that did not persist the finish) must not wedge the resume behind beginCompetition()'s
  // 'a competition is already running' guard.
  if (out.event) {
    if (!Array.isArray(out.event.results)) out.event.results = [];
    if (!Array.isArray(out.event.dayTotals)) out.event.dayTotals = [];
    if (!Array.isArray(out.event.damage)) out.event.damage = [];
    if (!Array.isArray(out.event.outDays)) out.event.outDays = [];
    if (!Array.isArray(out.event.field)) out.event.field = [];
    if (out.event.comp && out.event.comp.finished) out.event.comp = null;
  }
  // A venue whose level had not landed when the calendar was drawn re-binds to the live table.
  for (const ev of out.calendar) {
    if (ev.fsTrackId) continue;
    const v = VENUES.find((x) => x.id === ev.venueId);
    if (v && v.fsTrackId) {
      ev.fsTrackId = v.fsTrackId;
      ev.raceTrackId = v.raceTrackId ?? null;
      ev.skillsTrackId = v.skillsTrackId ?? null;
      ev.onDisk = v.onDisk;
    }
  }
  return out;
}

// =====================================================================================
// Season setup: tour group + fixed calendar
// =====================================================================================

function calendarEntry(index: number, v: CareerVenue): CalendarEvent {
  return {
    index,
    venueId: v.id,
    name: v.name,
    city: v.city,
    tier: v.tier,
    fsTrackId: v.fsTrackId,
    raceTrackId: v.raceTrackId,
    skillsTrackId: v.skillsTrackId ?? null,
    onDisk: v.onDisk,
  };
}

/**
 * Draw the season calendar ONCE. The venues come from the tier's pool, shuffled, without a repeat
 * inside one pass — and never the same venue twice in a row. When the pool is smaller than the
 * season (the stadium pool is 5 venues on disk against an 8-event season) the pass simply starts
 * again, so three stadiums get visited twice.
 */
function drawCalendar(tier: CareerTier, count: number): CalendarEvent[] {
  // Once enough of a tier's venues name levels that exist on disk (4+), the calendar is drawn from
  // THOSE only, so every event runs on a real level. Below that the whole tier table is used and
  // an arena venue with no level falls back to ARENA_FALLBACK_TRACK.
  const all = venuesOfTier(tier).slice();
  const bound = all.filter((v) => !!v.fsTrackId);
  const venues = bound.length >= 4 ? bound : all;
  const out: CalendarEvent[] = [];
  if (venues.length === 0) return out;
  let bag: CareerVenue[] = shuffle(venues.slice());
  let guard = 0;
  while (out.length < count && guard++ < count * 30 + 20) {
    if (bag.length === 0) bag = shuffle(venues.slice());
    const last = out.length ? out[out.length - 1].venueId : '';
    if (venues.length > 1 && bag[0].id === last) {
      bag.push(bag.shift() as CareerVenue);
      continue;
    }
    out.push(calendarEntry(out.length, bag.shift() as CareerVenue));
  }
  while (out.length < count) out.push(calendarEntry(out.length, venues[out.length % venues.length]));
  return out;
}

/** The season's tour group: the cast of trucks that travels the whole series. */
function drawPool(s: CareerState, tier: SeriesTier): string[] {
  const pool = driversOfTour(tier)
    .filter((d) => !(s.player.named && s.player.truckName && d.truckName.toLowerCase() === s.player.truckName.toLowerCase()))
    .map((d) => d.id);
  const picked = shuffle(pool.slice()).slice(0, Math.min(TIERS[tier].poolSize, pool.length));
  return picked;
}

/** Reset everything a new season resets and draw the tour group + the calendar. */
function beginSeason(tier: SeriesTier): void {
  const s = need();
  s.tier = tier;
  s.phase = 'series';
  s.eventIndex = 0;
  s.event = null;
  s.table = {};
  s.offers = [];
  s.streakOutsideTop5 = 0;
  s.forfeits = 0;
  s.releasedThisSeason = false;
  s.pool = drawPool(s, tier);
  s.deck = shuffle(s.pool.slice());
  s.calendar = drawCalendar(tier, TIERS[tier].events);
  for (const id of s.pool) ensureRow(s, id);
  ensureRow(s, PLAYER_ID);
  // A defending World Finals champion holds a berth until the season says otherwise.
  s.wf = {
    invited: s.defending,
    source: s.defending ? 'defending' : '',
    decided: false,
    rank: 0,
    points: 0,
    threshold: qualifyThreshold(tier),
    competed: false,
    won: false,
    position: 0,
    eventPoints: 0,
  };
}

// =====================================================================================
// Event setup
// =====================================================================================

/**
 * Draw the event field: the player + (size-1) trucks out of the season's tour group.
 * The rotation is balanced on APPEARANCES (a driver who has not run yet goes first, ties broken
 * by a draw), so across a season everyone in the tour group runs about the same number of events
 * and the standings mean something. Two trucks of the same NAME are kept out of one field while
 * there is a choice — the arena tour runs four El Toro Locos, but only one of them at a time.
 */
function drawField(s: CareerState, size: number): CareerSlot[] {
  const out: CareerSlot[] = [playerSlot()];
  const usedNames = new Set<string>();
  if (s.player.truckName) usedNames.add(s.player.truckName.toLowerCase());
  const picked: string[] = [];
  const order = s.pool.slice().sort((a, b) => {
    const ea = s.table[a]?.events ?? 0;
    const eb = s.table[b]?.events ?? 0;
    return ea - eb || rnd() - 0.5;
  });
  s.deck = order.slice();
  for (const id of order) {
    if (picked.length >= size - 1) break;
    const d = DRIVERS[id];
    if (!d) continue;
    const key = d.truckName.toLowerCase();
    if (usedNames.has(key)) continue;   // one truck per NAME while there is a choice
    usedNames.add(key);
    picked.push(id);
  }
  // safety: if the tour group ran dry, top up from the whole tour
  if (picked.length < size - 1) {
    for (const d of driversOfTour(s.tier)) {
      if (picked.length >= size - 1) break;
      if (picked.includes(d.id)) continue;
      picked.push(d.id);
    }
  }
  picked.sort((a, b) => (DRIVERS[b]?.rating ?? 0) - (DRIVERS[a]?.rating ?? 0));
  for (const id of picked) out.push(driverSlot(id));
  return out;
}

/** The World Finals field: the series qualifiers + the best of the best, 16 trucks. */
function buildWfField(s: CareerState): CareerSlot[] {
  const size = TIERS.worldfinals.field;
  const out: CareerSlot[] = [playerSlot()];
  const usedNames = new Set<string>();
  if (s.player.truckName) usedNames.add(s.player.truckName.toLowerCase());
  const add = (id: string, force = false): boolean => {
    if (out.length >= size) return false;
    if (out.some((x) => x.id === id)) return false;
    const d = DRIVERS[id];
    if (!d) return false;
    const key = d.truckName.toLowerCase();
    if (!force && usedNames.has(key)) return false;
    usedNames.add(key);
    out.push(driverSlot(id));
    return true;
  };
  // 1. the series qualifiers
  for (const r of standingsRows(s).filter((r) => !r.isPlayer).slice(0, TIERS[s.tier].qualifyTopN)) add(r.id);
  // 2. the stadium headline cast, best first
  for (const d of driversOfTour('stadium')) {
    if (out.length >= size) break;
    add(d.id);
  }
  // 3. whoever is left, best first
  for (const d of DRIVER_ROSTER.slice().sort((a, b) => b.rating - a.rating)) {
    if (out.length >= size) break;
    add(d.id, true);
  }
  return out;
}

function newEvent(entry: CalendarEvent, field: CareerSlot[], isWorldFinals: boolean): ActiveEvent {
  return {
    index: entry.index,
    tier: entry.tier,
    name: entry.name,
    venueId: entry.venueId,
    fsTrackId: entry.fsTrackId,
    raceTrackId: entry.raceTrackId,
    skillsTrackId: entry.skillsTrackId,
    isWorldFinals,
    field,
    day: 1,
    compIndex: 0,
    complete: false,
    points: {},
    dayPoints: {},
    dayTotals: [],
    results: [],
    comp: null,
    outForEvent: false,
    outDays: [],
    damage: [],
    championId: '',
    playerRank: 0,
  };
}

/** Start the next event of the series calendar. */
export function startEvent(): EventView {
  const s = need();
  if (s.phase === 'worldfinals') throw new CareerError('the series is over — call startWorldFinals() for the World Finals');
  if (s.phase !== 'series') throw new CareerError(`the season is over (phase "${s.phase}") — endSeason() / startNextSeason()`);
  if (s.event) throw new CareerError('an event is already running — finish it with endEvent()');
  if (s.eventIndex >= s.calendar.length) throw new CareerError('the series calendar is finished');
  const entry = s.calendar[s.eventIndex];
  const field = drawField(s, TIERS[entry.tier].field);
  s.event = newEvent(entry, field, false);
  save();
  return eventView();
}

/**
 * The World Finals venue for the NEXT Finals this career reaches: the three ids each competition
 * runs on, and which Finals year it is (1 = the first the career ever reached). `event` is the
 * running Finals when there is one — a running Finals always keeps the venue it started on.
 */
function wfVenueInfo(): { id: string; name: string; city: string; appearance: number; tracks: { skills: string | null; racing: string | null; freestyle: string | null } } {
  const s = need();
  const ev = s.event && s.event.isWorldFinals ? s.event : null;
  const appearance = ev ? Math.max(1, s.wfAppearances) : s.wfAppearances + 1;
  const v = worldFinalsVenue(appearance);
  const id = ev ? ev.venueId : v.id;
  const name = ev ? ev.name : v.name;
  return {
    id,
    name,
    city: v.city,
    appearance,
    tracks: ev
      ? {
        skills: resolvedTrack(ev, 'skills'),
        racing: resolvedTrack(ev, 'racing'),
        freestyle: resolvedTrack(ev, 'freestyle'),
      }
      : {
        skills: trackForKind(v, 'skills'),
        racing: trackForKind(v, 'racing'),
        freestyle: trackForKind(v, 'freestyle'),
      },
  };
}

/**
 * Start the World Finals (only when the season earned an invitation).
 *
 * The venue alternates by FINALS YEAR: the first World Finals this career reaches runs on
 * `world-finals-25`, the second on `glendale-wf`, the third on `world-finals-25` again
 * (`careerData.worldFinalsVenue()`). The count is in the save, and the event itself carries a copy
 * of the chosen venue's three ids, so a reload resumes the same place and the venue can never
 * flip between the nine competitions of one Finals — `trackFor(kind)` answers from that copy.
 */
export function startWorldFinals(): EventView {
  const s = need();
  if (s.phase !== 'worldfinals') throw new CareerError('the World Finals are not open — finish the series first');
  if (s.event) throw new CareerError('an event is already running — finish it with endEvent()');
  const appearance = Math.max(1, s.wfAppearances + 1);
  const venue = worldFinalsVenue(appearance);
  s.event = newEvent(calendarEntry(-1, venue), buildWfField(s), true);
  s.wfAppearances = appearance;
  save();
  return eventView();
}

// =====================================================================================
// Running order + AI score simulation
// =====================================================================================

/**
 * The drawn running order for one competition.
 *   - No points on the board yet (competition 1 of a season) → the whole order is a plain shuffle.
 *   - Otherwise → reverse standings (lowest points run first) with a light neighbour jitter,
 *     and the PLAYER'S SLOT IS DRAWN at random, so some trucks run before him and some after.
 */
function drawRunningOrder(ev: ActiveEvent, s: CareerState): string[] {
  const ids = ev.field.map((f) => f.id).filter((id) => id !== PLAYER_ID);
  const anyPoints = Object.values(s.table).some((r) => r.points > 0);
  let base: string[];
  if (!anyPoints) {
    base = shuffle(ids.slice());
  } else {
    base = ids.slice().sort((a, b) => pointsOf(s, a) - pointsOf(s, b));
    for (let i = 0; i + 1 < base.length; i++) {
      if (rnd() < 0.32) {
        const t = base[i];
        base[i] = base[i + 1];
        base[i + 1] = t;
      }
    }
  }
  const slot = rndInt(base.length + 1);
  base.splice(slot, 0, PLAYER_ID);
  return base;
}

/** Simulate one AI truck's 0..30 score for a skills / freestyle run (null = it broke). */
function simulateScore(id: string, kind: 'skills' | 'freestyle'): number | null {
  const slot = slotFor(id);
  const cfg = SCORE_MODEL[kind];
  if (rnd() < cfg.dnfChance) return null;
  const mu = cfg.base + cfg.slope * slot.rating;
  const sigma = Math.max(cfg.minSigma, cfg.sigma + cfg.sigmaSlope * slot.rating);
  const v = mu + gauss() * sigma;
  return Math.round(Math.min(cfg.max, Math.max(cfg.min, v)) * 10) / 10;
}

/** Simulate one AI truck's race pace for a heat (s, lower is faster). */
function simulatePace(id: string): number {
  const slot = slotFor(id);
  const t = RACE_PACE.base + RACE_PACE.slope * slot.rating + gauss() * RACE_PACE.sigma + (rnd() - 0.5) * RACE_PACE.heatJitter;
  return Math.round(t * 1000) / 1000;
}

// =====================================================================================
// Racing bracket
// =====================================================================================

/** Bracket slot order for a power-of-two size: 8 → 1,8,4,5,2,7,3,6. */
function seedOrder(size: number): number[] {
  let arr = [1, 2];
  while (arr.length < size) {
    const m = arr.length * 2 + 1;
    const next: number[] = [];
    for (const s of arr) next.push(s, m - s);
    arr = next;
  }
  return arr;
}

function newRaceBracket(ev: ActiveEvent, s: CareerState): RaceBracket {
  const n = ev.field.length;
  const size = n <= 8 ? 8 : 16;
  const seeded = ev.field.slice().sort((a, b) =>
    pointsOf(s, b.id) - pointsOf(s, a.id) || b.rating - a.rating || a.id.localeCompare(b.id));
  const slots: (string | null)[] = seedOrder(size).map((sd) => (sd <= n ? seeded[sd - 1].id : null));
  const names = size === 8
    ? ['QUARTERFINALS', 'SEMIFINALS', 'FINAL']
    : ['ROUND OF 16', 'QUARTERFINALS', 'SEMIFINALS', 'FINAL'];
  const rounds: RaceBracketRound[] = names.map((name, r) => {
    const count = size / 2 ** (r + 1);
    const heats: RaceHeat[] = [];
    for (let k = 0; k < count; k++) {
      heats.push({
        a: null, b: null, winner: null, timeA: null, timeB: null, done: false, bye: false, player: false,
      });
    }
    return { index: r, name, heats, done: false };
  });
  for (let k = 0; k < size / 2; k++) {
    rounds[0].heats[k].a = slots[2 * k];
    rounds[0].heats[k].b = slots[2 * k + 1];
  }
  markPlayerHeats(rounds);
  return {
    size,
    seeds: seeded.map((x) => x.id),
    slots,
    rounds,
    playerSlot: slots.indexOf(PLAYER_ID),
    playerAlive: true,
    eliminatedRound: -1,
    pendingRound: -1,
    complete: false,
    champion: null,
  };
}

function markPlayerHeats(rounds: RaceBracketRound[]): void {
  for (const r of rounds) {
    for (const h of r.heats) h.player = h.a === PLAYER_ID || h.b === PLAYER_ID;
  }
}

function isRealHeat(h: RaceHeat): boolean {
  return !!h.a && !!h.b;
}

function fillNextRound(b: RaceBracket, r: number): void {
  const next = b.rounds[r + 1];
  if (!next) return;
  const cur = b.rounds[r];
  for (let k = 0; k < next.heats.length; k++) {
    next.heats[k].a = cur.heats[2 * k]?.winner ?? null;
    next.heats[k].b = cur.heats[2 * k + 1]?.winner ?? null;
  }
  markPlayerHeats(b.rounds);
}

/**
 * Resolve the bracket as far as it can go. A round containing the player's own heat needs a
 * result for him; every other heat is simulated. Rounds where the player has a bye (or is already
 * out) resolve on their own.
 */
function runBracket(b: RaceBracket, results: Array<{ won: boolean; timeMs?: number }>): void {
  let idx = 0;
  for (let r = 0; r < b.rounds.length; r++) {
    const round = b.rounds[r];
    if (round.done) continue;
    let playerHeat: RaceHeat | null = null;
    for (const h of round.heats) if (h.player && isRealHeat(h)) playerHeat = h;
    let res: { won: boolean; timeMs?: number } | undefined;
    if (playerHeat) {
      res = results[idx];
      if (!res) {
        b.pendingRound = r;
        return;
      }
      idx++;
    }
    for (const h of round.heats) {
      if (h.done) continue;
      if (!h.a && !h.b) {
        h.done = true;
        continue;
      }
      if (!h.a || !h.b) {
        const only = (h.a || h.b) as string;
        h.winner = only;
        h.bye = true;
        h.done = true;
        const t = simulatePace(only);
        if (h.a) h.timeA = t; else h.timeB = t;
        continue;
      }
      const a = h.a;
      const bb = h.b;
      let ta = simulatePace(a);
      let tb = simulatePace(bb);
      if (a === PLAYER_ID || bb === PLAYER_ID) {
        const opponentTime = a === PLAYER_ID ? tb : ta;
        if (res!.timeMs != null && isFinite(res!.timeMs)) {
          const pt = res!.timeMs / 1000;
          if (a === PLAYER_ID) ta = pt; else tb = pt;
          // keep the reported outcome and the times consistent
          const pWon = res!.won;
          if (a === PLAYER_ID) {
            h.winner = pWon ? a : bb;
            if (pWon && ta > opponentTime) { ta = opponentTime - 0.05; } else if (!pWon && ta < opponentTime) { tb = ta - 0.05; }
          } else {
            h.winner = pWon ? bb : a;
            if (pWon && tb > opponentTime) { tb = opponentTime - 0.05; } else if (!pWon && tb < opponentTime) { ta = tb - 0.05; }
          }
        } else {
          const pWon = res!.won;
          const fast = Math.min(ta, tb) - 0.05;
          const slow = Math.max(ta, tb) + 0.15;
          if (a === PLAYER_ID) {
            h.winner = pWon ? a : bb;
            ta = pWon ? fast : slow;
            tb = pWon ? slow : fast;
          } else {
            h.winner = pWon ? bb : a;
            tb = pWon ? fast : slow;
            ta = pWon ? slow : fast;
          }
        }
      } else {
        h.winner = ta <= tb ? a : bb;
      }
      h.timeA = Math.round(ta * 1000) / 1000;
      h.timeB = Math.round(tb * 1000) / 1000;
      h.done = true;
      if (h.player && h.winner !== PLAYER_ID && b.playerAlive) {
        b.playerAlive = false;
        b.eliminatedRound = r;
      }
    }
    round.done = true;
    b.pendingRound = -1;
    fillNextRound(b, r);
    if (r === b.rounds.length - 1) {
      b.complete = true;
      b.champion = round.heats.find((h) => h.winner)?.winner ?? null;
      b.pendingRound = -1;
    }
  }
  if (b.complete) b.pendingRound = -1;
}

function nextPlayerRound(b: RaceBracket): number {
  for (let r = 0; r < b.rounds.length; r++) {
    const round = b.rounds[r];
    if (round.done) continue;
    if (round.heats.some((h) => h.player && isRealHeat(h))) return r;
  }
  return -1;
}

/** Every truck's last recorded race time (the tie-break inside a position band). */
function raceTimes(b: RaceBracket): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of b.rounds) {
    for (const h of r.heats) {
      if (h.a && h.timeA != null) out[h.a] = h.timeA;
      if (h.b && h.timeB != null) out[h.b] = h.timeB;
    }
  }
  return out;
}

/** The finishing ORDER of a resolved bracket (1st → last), by elimination round then time. */
function raceOrder(b: RaceBracket): string[] {
  const times = raceTimes(b);
  const finalRound = b.rounds.length - 1;
  const order: string[] = [];
  if (b.champion) order.push(b.champion);
  const byRound = new Map<number, string[]>();
  for (const r of b.rounds) {
    for (const h of r.heats) {
      for (const id of [h.a, h.b]) {
        if (!id || id === b.champion) continue;
        const lost = h.winner !== null && h.winner !== id;
        if (!lost) continue;
        const arr = byRound.get(r.index) || [];
        if (!arr.includes(id)) arr.push(id);
        byRound.set(r.index, arr);
      }
    }
  }
  for (let r = finalRound; r >= 0; r--) {
    const band = byRound.get(r);
    if (!band || band.length === 0) continue;
    band.sort((a, c) => (times[a] ?? 99) - (times[c] ?? 99));
    for (const id of band) if (!order.includes(id)) order.push(id);
  }
  // anything somehow missing (should not happen) goes to the back
  for (const id of b.seeds) if (!order.includes(id)) order.push(id);
  return order;
}

function bracketView(b: RaceBracket | null): BracketView | null {
  if (!b) return null;
  const r = b.pendingRound >= 0 ? b.pendingRound : Math.max(0, b.rounds.findIndex((x) => !x.done));
  const round = b.rounds[Math.min(r, b.rounds.length - 1)];
  const heat = round?.heats.find((h) => h.player) ?? null;
  const opponentId = heat ? (heat.a === PLAYER_ID ? heat.b : heat.a) : null;
  return {
    size: b.size,
    round: Math.min(r, b.rounds.length - 1),
    roundName: round?.name ?? '',
    opponent: opponentId ? slotFor(opponentId) : null,
    bye: !!heat && !isRealHeat(heat),
    alive: b.playerAlive,
    eliminatedIn: b.eliminatedRound >= 0 ? (b.rounds[b.eliminatedRound]?.name ?? '') : '',
    complete: b.complete,
    champion: b.champion ?? '',
    rounds: b.rounds.map((x) => ({ name: x.name, done: x.done })),
    seeds: b.seeds.map((id) => slotFor(id)),
  };
}

// =====================================================================================
// Competition start
// =====================================================================================

function scheduledKind(ev: ActiveEvent): CompetitionKind {
  return DAY_COMPS[Math.max(0, Math.min(DAY_COMPS.length - 1, ev.compIndex))];
}

function blockReason(ev: ActiveEvent, _kind: CompetitionKind): string {
  if (ev.outForEvent) return 'out for the rest of the event — engine / transmission failure';
  if (ev.outDays.includes(ev.day)) return `sitting out day ${ev.day} — the truck took too much damage`;
  return '';
}

/** Build (but do not start) the competition record for the scheduled slot. */
function makeCompetition(ev: ActiveEvent, s: CareerState, kind: CompetitionKind): ActiveCompetition {
  const comp: ActiveCompetition = {
    kind,
    day: ev.day,
    order: [],
    playerSlot: -1,
    scores: {},
    revealed: 0,
    playerSubmitted: false,
    playerScore: null,
    playerDns: '',
    bracket: null,
    finished: false,
  };
  if (kind === 'racing') {
    const b = newRaceBracket(ev, s);
    runBracket(b, []);       // resolve any leading byes so the player's first real heat is pending
    comp.bracket = b;
    comp.order = b.seeds.slice();
  } else {
    comp.order = drawRunningOrder(ev, s);
    comp.playerSlot = comp.order.indexOf(PLAYER_ID);
    for (const id of comp.order) {
      comp.scores[id] = id === PLAYER_ID ? null : simulateScore(id, kind);
    }
  }
  return comp;
}

/** The track id to load for one competition kind of the running event (arena fallback included). */
function resolvedTrack(ev: ActiveEvent, kind: CompetitionKind): string | null {
  const v: CareerVenue = {
    id: ev.venueId, name: ev.name, city: '', tier: ev.tier,
    fsTrackId: ev.fsTrackId, raceTrackId: ev.raceTrackId, skillsTrackId: ev.skillsTrackId, onDisk: true,
  };
  const id = trackForKind(v, kind);
  if (id) return id;
  // An arena venue whose level is not in the tracks index: the documented bridge track.
  return ev.tier === 'arena' ? ARENA_FALLBACK_TRACK : null;
}

/** The public view of one competition (what the UI renders). */
export interface CompetitionView {
  kind: CompetitionKind;
  day: number;
  compIndex: number;
  comp: number;
  tier: CareerTier;
  order: string[];
  runners: CareerSlot[];
  playerSlot: number;
  before: Reveal[];
  afterCount: number;
  bracket: BracketView | null;
  track: string | null;
  blocked: boolean;
  reason: string;
  /** True once the player's own result is in (he ran it, or he forfeited / did not start). */
  playerSubmitted: boolean;
  /** The player's /30 score; null for racing, and for a no-score / DNS / forfeit. */
  playerScore: number | null;
  /** Why the player posted no score ('' when he did) — the forfeit reason or 'no score'. */
  playerDns: string;
  /** How many of the trucks AFTER the player have already been revealed (for a mid-reveal resume). */
  revealed: number;
  /** The driver the night is about — closest in the standings, or the one who already posted the number to beat. */
  rival: string;
  /** One line on what tonight's freestyle is asking for. Same competitions, same points. */
  theme: string;
}

function competitionView(ev: ActiveEvent, comp: ActiveCompetition, blocked = false, reason = ''): CompetitionView {
  const before: Reveal[] = comp.kind === 'racing' || comp.playerSlot < 0
    ? []
    : comp.order.slice(0, comp.playerSlot).map((id, i) => revealFor(comp, id, i, true));
  return {
    kind: comp.kind,
    day: ev.day,
    compIndex: ev.compIndex,
    comp: (ev.day - 1) * DAY_COMPS.length + ev.compIndex,
    tier: ev.tier,
    order: comp.order.slice(),
    runners: comp.order.map((id) => slotFor(id)),
    playerSlot: comp.playerSlot,
    before,
    afterCount: comp.kind === 'racing' || comp.playerSlot < 0 ? 0 : Math.max(0, comp.order.length - comp.playerSlot - 1),
    bracket: comp.kind === 'racing' ? bracketView(comp.bracket) : null,
    track: resolvedTrack(ev, comp.kind),
    blocked,
    reason,
    playerSubmitted: comp.playerSubmitted,
    playerScore: comp.playerScore,
    playerDns: comp.playerDns,
    revealed: comp.revealed,
    rival: rivalLine(ev, comp),
    theme: nightTheme(ev),
  };
}

function revealFor(comp: ActiveCompetition, id: string, orderIndex: number, ranBeforeYou: boolean): Reveal {
  const slot = slotFor(id);
  return {
    id,
    driver: slot.driver,
    truckName: slot.truckName,
    truckId: slot.truckId,
    team: slot.team,
    rating: slot.rating,
    isPlayer: slot.isPlayer,
    score: id === PLAYER_ID ? comp.playerScore : (comp.scores[id] ?? null),
    orderIndex,
    ranBeforeYou,
  };
}

/**
 * Start the next competition of the running event. Returns the drawn running order and who runs
 * before the player. When the player is not allowed to enter (he is out for the event, or sitting
 * out this day) it returns `blocked: true` with a reason and starts nothing — the caller shows
 * the message and calls `forfeitCompetition()`.
 */
export function beginCompetition(kind?: CompetitionKind): CompetitionView {
  const s = need();
  const ev = s.event;
  if (!ev) throw new CareerError('no event in progress — call startEvent() first');
  if (ev.complete) throw new CareerError('the event is over — call endEvent()');
  if (ev.comp) {
    // A competition that is already SCORED is not running: a save can carry one (a write that
    // landed mid-close, or a save from a build that did not persist the finish), and re-entering
    // the game must not be refused because of it — drop the stale record and start the next slot.
    if (ev.comp.finished) ev.comp = null;
    else throw new CareerError('a competition is already running — finishCompetition() or forfeitCompetition()');
  }
  const scheduled = scheduledKind(ev);
  if (kind && kind !== scheduled) throw new CareerError(`this slot runs ${scheduled}, not ${kind}`);
  const blocked = blockReason(ev, scheduled);
  if (blocked) {
    return {
      kind: scheduled, day: ev.day, compIndex: ev.compIndex,
      comp: (ev.day - 1) * DAY_COMPS.length + ev.compIndex, tier: ev.tier,
      order: [], runners: [], playerSlot: -1, before: [], afterCount: 0, bracket: null,
      track: null, blocked: true, reason: blocked,
      playerSubmitted: false, playerScore: null, playerDns: '', revealed: 0,
      rival: '', theme: '',
    };
  }
  const comp = makeCompetition(ev, s, scheduled);
  ev.comp = comp;
  save();
  return competitionView(ev, comp);
}

const NIGHT_THEMES = [
  'Tonight the judges want air.',
  'Crush cars count for the crowd tonight.',
  'Keep a beat — a hit, a breath, a hit, all the way to the flag.',
  'Save it when it goes wrong. That is what they came to see.',
  'Use the whole floor. A lap that stays in one corner is a short night.',
];

/** One line for the day, drawn from the event so it cannot change between competitions. */
function nightTheme(ev: ActiveEvent): string {
  const n = ((ev.day - 1) * 3 + (ev.index || 0)) % NIGHT_THEMES.length;
  return NIGHT_THEMES[n];
}

/**
 * The driver the night is about. Closest in the standings when anyone has points; otherwise
 * the highest score already on the board. Empty on event 1 before anyone has run.
 */
function rivalLine(ev: ActiveEvent, comp: ActiveCompetition): string {
  const s = S;
  if (!s) return '';
  const rows = standingsRows(s);
  const me = rows.find((r) => r.isPlayer);
  let rival = rows.find((r) => !r.isPlayer && r.points > 0);
  if (me && me.points > 0) {
    let best: StandingRow | null = null;
    let gap = 1e9;
    for (const r of rows) {
      if (r.isPlayer) continue;
      const d = Math.abs(r.points - me.points);
      if (d < gap) { gap = d; best = r; }
    }
    rival = best;
  }
  if (rival && me) {
    const d = rival.points - me.points;
    const pts = d === 0 ? 'level with you' : d > 0 ? `${d} up` : `${-d} back`;
    return `${rival.driver} is ${pts}.`;
  }
  if (comp.kind !== 'racing' && comp.playerSlot > 0) {
    let best: { name: string; score: number } | null = null;
    for (let i = 0; i < comp.playerSlot; i++) {
      const id = comp.order[i];
      const sc = comp.scores[id];
      if (sc == null) continue;
      if (!best || sc > best.score) best = { name: slotFor(id).driver, score: sc };
    }
    if (best) return `${best.name} already ran a ${best.score.toFixed(1)}.`;
  }
  return '';
}

/** Who runs BEFORE the player in the running competition (their scores are already known). */
export function beforeYou(): Reveal[] {
  const s = S;
  const c = s?.event?.comp;
  if (!s || !c || c.kind === 'racing' || c.playerSlot < 0) return [];
  return c.order.slice(0, c.playerSlot).map((id, i) => revealFor(c, id, i, true));
}

/** The live bracket for a racing competition. */
export function bracket(): BracketView | null {
  const s = S;
  const c = s?.event?.comp;
  if (!c || c.kind !== 'racing') return null;
  return bracketView(c.bracket);
}

/** What the player's own run has to do next (null when he is not in a running competition). */
export function currentCompetition(): CompetitionView | null {
  const s = S;
  const ev = s?.event;
  const c = ev?.comp;
  if (!s || !ev || !c) return null;
  return competitionView(ev, c);
}

/** The player's result input for a racing competition. */
export interface RaceRunResult {
  rounds: Array<{ won: boolean; timeMs?: number }>;
}

/**
 * Hand the player's own result to the engine: the /30 score for skills or freestyle, `null` when
 * he did not start / did not finish / broke (last place), or a `RaceRunResult` for racing.
 * Does NOT reveal the finishing position — that is `finishCompetition()`.
 */
export function submitScore(score: number | RaceRunResult | null): { ok: boolean; kind: CompetitionKind; playerScore: number | null; bracket: BracketView | null } {
  const s = need();
  const ev = s.event;
  const c = ev?.comp;
  if (!ev || !c) throw new CareerError('no competition running — call beginCompetition() first');
  if (c.finished) throw new CareerError('this competition is already finished');
  if (c.kind === 'racing') {
    if (score == null) {
      forfeitCompetition('did not start');
      return { ok: true, kind: 'racing', playerScore: null, bracket: bracketView(c.bracket) };
    }
    const rounds = (score as RaceRunResult).rounds;
    if (!Array.isArray(rounds)) throw new CareerError('racing needs { rounds: [{ won, timeMs? }] } (or null for a DNS)');
    for (const r of rounds) submitRaceRound(!!r.won, r.timeMs);
    return { ok: true, kind: 'racing', playerScore: null, bracket: bracketView(c.bracket) };
  }
  if (c.playerSubmitted) throw new CareerError('your score for this competition is already in');
  if (score == null) {
    c.playerScore = null;
    c.playerDns = 'no score';
  } else {
    const n = Number(score);
    if (!isFinite(n)) throw new CareerError('score must be a number (0..30) or null');
    c.playerScore = Math.round(Math.min(30, Math.max(0, n)) * 10) / 10;
    c.playerDns = '';
  }
  c.playerSubmitted = true;
  save();
  return { ok: true, kind: c.kind, playerScore: c.playerScore, bracket: null };
}

/**
 * Report one round of the player's racing bracket. `won` is what happened in his heat; `timeMs`
 * is his measured lap time in ms when the caller has one (it only orders two trucks knocked out
 * in the same round, e.g. the stadium ladder's 10 and 9 to the two semifinal losers).
 */
export function submitRaceRound(won: boolean, timeMs?: number): BracketView | null {
  const s = need();
  const ev = s.event;
  const c = ev?.comp;
  if (!ev || !c) throw new CareerError('no competition running — call beginCompetition() first');
  if (c.kind !== 'racing' || !c.bracket) throw new CareerError('this competition is not a race');
  const b = c.bracket;
  if (b.complete) throw new CareerError('the bracket is already finished');
  const r = nextPlayerRound(b);
  if (r < 0) throw new CareerError('you have no heat to run');
  runBracket(b, [{ won, timeMs }]);
  if (b.complete || !b.playerAlive) c.playerSubmitted = true;
  save();
  return bracketView(b);
}

/**
 * One step of the stepwise reveal. `remaining` = how many competitors are still to come AFTER this
 * one. `done: true` with `reveal: null` means nobody is left (or there is nobody to reveal).
 */
export interface RevealStep {
  done: boolean;
  remaining: number;
  reveal: Reveal | null;
  index: number;
}

/** The non-consuming peek: a `RevealStep` plus where the reveal loop currently sits. */
export interface RevealPeek extends RevealStep {
  /** True when the reveals are waiting on the player's own score (`submitScore()` first). */
  waiting: boolean;
  /** How many of the trucks after the player have been revealed already. */
  revealed: number;
  /** Trucks drawn AFTER the player — the total number of reveals for this competition. */
  total: number;
}

/** The reveal loop of the running competition (null when there is nothing to reveal). */
function revealCtx(): { c: ActiveCompetition; start: number; total: number } | null {
  const c = S?.event?.comp;
  if (!c) return null;
  if (c.kind === 'racing' || c.playerSlot < 0) return null;
  const start = c.playerSlot + 1;
  return { c, start, total: Math.max(0, c.order.length - start) };
}

function revealStep(consume: boolean): RevealStep {
  const none: RevealStep = { done: true, remaining: 0, reveal: null, index: -1 };
  const ctx = revealCtx();
  if (!ctx) return none;
  const { c, start, total } = ctx;
  if (!c.playerSubmitted) {
    if (consume) throw new CareerError('submit the player\'s score first — the trucks after him only run then');
    return none;
  }
  if (c.revealed >= total) return none;
  const orderIndex = start + c.revealed;
  const remaining = Math.max(0, total - c.revealed - 1);
  if (consume) {
    c.revealed++;
    // the reveal cursor is part of the save: a page closed mid-reveal comes back where it was
    // (the result — every simulated score — was already rolled in `beginCompetition()`).
    save();
  }
  return { done: false, remaining, reveal: revealFor(c, c.order[orderIndex], orderIndex, false), index: orderIndex };
}

/**
 * The competitor AFTER the player in the running order, ONE AT A TIME (call it repeatedly so the
 * UI can drop them onto the board one by one). Returns `{ done: true, reveal: null }` when there
 * is nobody left — then `finishCompetition()`.
 */
export function revealsAfterYourRun(): RevealStep {
  return revealStep(true);
}

/**
 * The SAME next step WITHOUT consuming it — safe to call in a render loop, and how a screen that
 * opened mid-reveal knows where the reveal loop sits (`revealed` of `total`, and who is next).
 * Never throws: before the player's own score is in it returns `waiting: true, reveal: null`.
 */
export function pendingReveals(): RevealPeek {
  const ctx = revealCtx();
  return {
    ...revealStep(false),
    waiting: !!ctx && !ctx.c.playerSubmitted,
    revealed: ctx ? ctx.c.revealed : 0,
    total: ctx ? ctx.total : 0,
  };
}

// =====================================================================================
// Competition finish
// =====================================================================================

function competitionRows(ev: ActiveEvent, c: ActiveCompetition, forcePlayerLast: boolean): CompetitionRow[] {
  const s = need();
  const tier = ev.tier;
  const mk = (slot: CareerSlot, position: number, score: number | null, dns: boolean, note: string, short: string, time: number | null): CompetitionRow => ({
    id: slot.id, driver: slot.driver, truckName: slot.truckName, truckId: slot.truckId, team: slot.team,
    isPlayer: slot.isPlayer, score, position,
    points: pointsFor(tier, c.kind, position), dns, note, short, time,
  });

  if (c.kind === 'racing') {
    const b = c.bracket as RaceBracket;
    if (!b.complete) throw new CareerError('the bracket is not finished — submitRaceRound() for every heat');
    const order = raceOrder(b);
    const times = raceTimes(b);
    const n = order.length;
    const finalRound = b.rounds.length - 1;
    const out: string[] = [];
    for (const id of order) {
      if (id === PLAYER_ID && forcePlayerLast) continue;
      out.push(id);
    }
    if (forcePlayerLast && order.includes(PLAYER_ID)) out.push(PLAYER_ID);
    return out.map((id, i) => {
      const position = i + 1;
      const slot = slotFor(id);
      let note = 'winner';
      let short = 'WIN';
      if (position === 2) { note = 'runner-up'; short = 'RU'; }
      else if (position > 2) {
        const h = b.rounds.map((r) => r.heats).flat().find((x) => (x.a === id || x.b === id) && x.winner !== id && x.winner !== null);
        const roundName = h ? (b.rounds.find((r) => r.heats.includes(h))?.name || 'round') : '';
        note = h ? `${roundName.toLowerCase()} exit` : 'exit';
        short = roundCode(roundName) || 'OUT';
      }
      const dns = position === n && (id === PLAYER_ID ? forcePlayerLast : false);
      if (id === PLAYER_ID && forcePlayerLast) { note = 'did not start'; short = 'DNS'; }
      return mk(slot, position, null, dns, note, short, times[id] ?? null);
    });
  }

  // skills / freestyle: the score board
  const entries = c.order.map((id, i) => ({
    id, i, slot: slotFor(id),
    score: id === PLAYER_ID ? c.playerScore : (c.scores[id] ?? null),
  }));
  entries.sort((a, b) => {
    const an = a.score == null;
    const bn = b.score == null;
    // No score = last. A truck that did not post a score never finishes ahead of one that did, and
    // the PLAYER who posted no score is placed last of all, behind any AI truck that broke too.
    if (an && bn) {
      if (a.id === PLAYER_ID) return 1;
      if (b.id === PLAYER_ID) return -1;
      return a.i - b.i;
    }
    if (an) return 1;
    if (bn) return -1;
    return (b.score as number) - (a.score as number) || a.i - b.i;
  });
  if (forcePlayerLast) {
    const i = entries.findIndex((e) => e.id === PLAYER_ID);
    if (i >= 0) entries.push(...entries.splice(i, 1));
  }
  const n = entries.length;
  return entries.map((e, i) => {
    const position = i + 1;
    const noScore = e.score == null;
    const dns = noScore;
    const isOut = forcePlayerLast && e.id === PLAYER_ID;
    const note = isOut ? 'did not start' : noScore ? 'no score' : position === 1 ? 'winner' : ordinal(position);
    const short = isOut || noScore ? 'DNS' : position === 1 ? 'WIN' : position === 2 ? 'RU' : `P${position}`;
    return mk(e.slot, position, e.score, dns, note, short, null);
  });
}

function recordCompetition(ev: ActiveEvent, c: ActiveCompetition, s: CareerState, forcePlayerLast: boolean): CompetitionResult {
  const rows = competitionRows(ev, c, forcePlayerLast);
  const player = rows.find((r) => r.isPlayer) as CompetitionRow;
  const comp = (ev.day - 1) * DAY_COMPS.length + ev.compIndex;
  // event + season tables
  for (const row of rows) {
    ev.points[row.id] = (ev.points[row.id] ?? 0) + row.points;
    ev.dayPoints[row.id] = (ev.dayPoints[row.id] ?? 0) + row.points;
    if (!ev.isWorldFinals) {
      const tr = ensureRow(s, row.id);
      tr.points += row.points;
      tr[c.kind] += row.points;
      if (row.position === 1) tr.compWins++;
    }
  }
  const result: CompetitionResult = {
    kind: c.kind, day: ev.day, compIndex: ev.compIndex, comp, tier: ev.tier,
    rows, player, order: c.order.slice(), reason: c.playerDns,
  };
  ev.results.push(result);
  c.finished = true;
  ev.comp = null;
  // advance the clock: next competition → next day → event complete
  ev.compIndex++;
  if (ev.compIndex >= DAY_COMPS.length) {
    ev.dayTotals.push({ day: ev.day, points: { ...ev.dayPoints } });
    ev.dayPoints = {};
    ev.compIndex = 0;
    ev.day++;
    if (ev.day > EVENT_DAYS) {
      ev.day = EVENT_DAYS;
      ev.complete = true;
    }
  }
  // PERSIST HERE. A scored competition is closed state: the clock has already moved on to the next
  // slot and the result is in `ev.results`. Writing the save at the end of the close is what makes
  // a reload land on the NEXT competition instead of inside the one that just finished
  // (`beginCompetition()` used to throw 'a competition is already running' after every reload).
  // `finishCompetition()` and `forfeitCompetition()` both end here, so both persist.
  save();
  return result;
}

/**
 * Score the running competition: positions, points, event totals and the season table. Auto-
 * completes any reveal the UI had not stepped through yet, so a caller that ignores the reveal
 * animation still gets the right result. SAVES (via `recordCompetition()`) before it returns, so
 * a reload after this lands on the next competition and never back inside the scored one.
 */
export function finishCompetition(): CompetitionResult {
  const s = need();
  const ev = s.event;
  const c = ev?.comp;
  if (!ev || !c) throw new CareerError('no competition running — call beginCompetition() first');
  if (c.finished) throw new CareerError('this competition is already finished');
  if (c.kind === 'racing') {
    if (!c.bracket || !c.bracket.complete) {
      if (c.bracket && nextPlayerRound(c.bracket) >= 0) {
        throw new CareerError('the bracket is not finished — submitRaceRound(won) for your heat');
      }
      runBracket(c.bracket as RaceBracket, []);
      if (c.bracket && !c.bracket.complete) throw new CareerError('the bracket is not finished');
    }
    return recordCompetition(ev, c, s, false);
  }
  if (!c.playerSubmitted) throw new CareerError('submitScore(score | null) first');
  const start = c.playerSlot + 1;
  c.revealed = Math.max(c.revealed, Math.max(0, c.order.length - start));
  return recordCompetition(ev, c, s, false);
}

/**
 * The player did not run this competition (out for the event, sitting out the day, or he simply
 * did not start): the field still runs it, the player is placed LAST with no score and takes the
 * last rung of the ladder. Also the way out of a blocked `beginCompetition()`.
 * SAVES before it returns: the forfeit (and everything it scored) is closed state in the save, so
 * a reload resumes at the next slot instead of inside the competition the player skipped.
 */
export function forfeitCompetition(reason = 'did not start'): CompetitionResult {
  const s = need();
  const ev = s.event;
  if (!ev) throw new CareerError('no event in progress');
  if (ev.complete) throw new CareerError('the event is over — call endEvent()');
  if (!ev.comp) {
    const comp = makeCompetition(ev, s, scheduledKind(ev));
    ev.comp = comp;
  }
  const c = ev.comp as ActiveCompetition;
  if (c.finished) throw new CareerError('this competition is already finished');
  if (c.kind !== 'racing' && c.playerSubmitted) throw new CareerError('you already submitted a score for this competition');
  s.forfeits++;
  c.playerDns = reason;
  c.playerScore = null;
  c.playerSubmitted = true;
  if (c.kind === 'racing' && c.bracket) {
    // put the player out of the bracket (he never took the green) then score the rest
    if (!c.bracket.complete && c.bracket.playerAlive) {
      let guard = 0;
      while (!c.bracket.complete && c.bracket.playerAlive && guard++ < 8) {
        runBracket(c.bracket, [{ won: false }]);
      }
    }
    if (!c.bracket.complete) runBracket(c.bracket, []);
  }
  return recordCompetition(ev, c, s, true);
}

// =====================================================================================
// Damage / availability
// =====================================================================================

/** Normalise a `src/damage.ts` subsystem name onto the five classes the career cares about. */
export function normaliseSubsystem(raw: string): string {
  const k = String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!k) return '';
  if (k.startsWith('eng')) return 'engine';
  if (k.startsWith('trans') || k === 'gear') return 'trans';
  if (k.startsWith('wheel') || k.startsWith('hub') || k.startsWith('bearing')) return 'wheel';
  if (k.startsWith('tie')) return 'tie';
  if (k.startsWith('link') || k.includes('4link') || k.includes('fourlink')) return 'link';
  if (k.startsWith('ring') || k.startsWith('pinion')) return 'ring';
  if (k.startsWith('rear') || k.startsWith('axle')) return 'rear';
  return k;
}

/** The three classes of mechanical failure the career rules care about. */
export const FATAL_SUBSYSTEMS = ['engine', 'trans'] as const;
export const MINOR_SUBSYSTEMS = ['ring', 'tie', 'link', 'rear'] as const;

export interface DamageReport {
  recorded: boolean;
  failed: string[];
  effect: 'none' | 'next-day' | 'rest-of-event';
  outForEvent: boolean;
  outDays: number[];
  note: string;
}

/**
 * REPORT WHAT BROKE, between competitions or at the end of one (the wiring agent feeds this from
 * `src/damage.ts` `failed()` bits — the normalised names are 'engine', 'trans', 'ring', 'tie',
 * 'link', 'rear', 'wheel').
 *
 * THE RULES (career damage is always on — `careerDamageForced`):
 *   ENGINE or TRANSMISSION → out for the REST OF THE EVENT; the remaining competitions are
 *                            scored last place with no score.
 *   A LOST WHEEL, or TWO OR MORE failed subsystems → the player sits out the NEXT DAY (all three
 *                            competitions of it). A single minor (tie rod, ring & pinion, 4-link,
 *                            rear axle) is repaired before the next competition and costs nothing.
 *   Everything is repaired between EVENTS — a new event always starts with a clean truck.
 */
export function reportDamage(failedSubsystems: string[]): DamageReport {
  const s = S;
  const ev = s?.event;
  const raw = Array.isArray(failedSubsystems) ? failedSubsystems : [];
  const vs = raw.map(normaliseSubsystem).filter(Boolean);
  const set = new Set(vs);
  const fatal = (FATAL_SUBSYSTEMS as readonly string[]).some((x) => set.has(x));
  const wheel = set.has('wheel');
  let effect: DamageReport['effect'] = 'none';
  if (fatal) effect = 'rest-of-event';
  else if (wheel || set.size >= 2) effect = 'next-day';
  const note = effect === 'rest-of-event'
    ? 'engine / transmission failure — out for the rest of the event'
    : effect === 'next-day'
      ? (wheel ? 'lost a wheel — sitting out the next day' : `${set.size} subsystems broken — sitting out the next day`)
      : vs.length ? 'minor damage — repaired before the next competition' : 'nothing broken';
  if (!ev) {
    return { recorded: false, failed: vs, effect, outForEvent: fatal, outDays: [], note: 'no event in progress — nothing recorded' };
  }
  if (effect === 'rest-of-event') ev.outForEvent = true;
  if (effect === 'next-day') {
    const nextDay = ev.day + 1;
    if (nextDay <= EVENT_DAYS && !ev.outDays.includes(nextDay)) ev.outDays.push(nextDay);
  }
  ev.damage.push({
    day: ev.day,
    comp: (ev.day - 1) * DAY_COMPS.length + ev.compIndex,
    kind: ev.comp ? ev.comp.kind : '',
    failed: vs,
    effect,
    note,
  });
  save();
  return { recorded: true, failed: vs, effect, outForEvent: ev.outForEvent, outDays: ev.outDays.slice(), note };
}

/** Can the player enter the next (or the named) competition? */
export function available(kind?: CompetitionKind): boolean {
  const s = S;
  const ev = s?.event;
  if (!ev || ev.complete) return false;
  const k = kind ?? scheduledKind(ev);
  return blockReason(ev, k) === '';
}

/** The full availability picture for the runner. */
export function availability(): {
  eventRunning: boolean;
  eventComplete: boolean;
  day: number;
  outForEvent: boolean;
  outDays: number[];
  kinds: Record<CompetitionKind, boolean>;
  reasons: Record<CompetitionKind, string>;
  next: { kind: CompetitionKind; day: number; ok: boolean; reason: string };
  damageOn: true;
} {
  const ev = S?.event;
  const kinds = { skills: false, racing: false, freestyle: false } as Record<CompetitionKind, boolean>;
  const reasons = { skills: '', racing: '', freestyle: '' } as Record<CompetitionKind, string>;
  if (ev && !ev.complete) {
    for (const k of DAY_COMPS) {
      const why = blockReason(ev, k);
      kinds[k] = why === '';
      reasons[k] = why;
    }
  }
  const nextKind = ev && !ev.complete ? scheduledKind(ev) : ('skills' as CompetitionKind);
  return {
    eventRunning: !!ev,
    eventComplete: !!ev?.complete,
    day: ev?.day ?? 0,
    outForEvent: !!ev?.outForEvent,
    outDays: ev ? ev.outDays.slice() : [],
    kinds,
    reasons,
    next: {
      kind: nextKind,
      day: ev?.day ?? 0,
      ok: ev && !ev.complete ? blockReason(ev, nextKind) === '' : false,
      reason: ev && !ev.complete ? blockReason(ev, nextKind) : 'no event running',
    },
    damageOn: true,
  };
}

// =====================================================================================
// Event end
// =====================================================================================

/** The board of the running (or just-finished) event: totals per truck, ranked. */
export function eventBoard(): { rows: StandingRow[]; champion: string } {
  const s = S;
  const ev = s?.event;
  if (!s || !ev) return { rows: [], champion: '' };
  const mk = (slot: CareerSlot): SeasonRow => {
    const pts = ev.points[slot.id] ?? 0;
    const cat = (kind: CompetitionKind) => ev.results.filter((r) => r.kind === kind)
      .reduce((a, r) => a + (r.rows.find((x) => x.id === slot.id)?.points ?? 0), 0);
    return {
      id: slot.id, driver: slot.driver, truckName: slot.truckName, truckId: slot.truckId, team: slot.team,
      isPlayer: slot.isPlayer, rating: slot.rating,
      points: pts, skills: cat('skills'), racing: cat('racing'), freestyle: cat('freestyle'),
      eventWins: 0, events: 1, compWins: 0, bestEvent: 0,
    };
  };
  const rows = ev.field.map((f) => mk(f));
  rows.sort((a, b) =>
    b.points - a.points || b.freestyle - a.freestyle || b.racing - a.racing || b.skills - a.skills
    || (a.isPlayer ? -1 : b.isPlayer ? 1 : a.id.localeCompare(b.id)));
  const top = rows.length ? rows[0].points : 0;
  return {
    rows: rows.map((r, i) => ({ ...r, rank: i + 1, gap: top - r.points })),
    champion: rows[0]?.id ?? '',
  };
}

/** Standings after each completed day of the event (cumulative). */
export function dayStandings(): Array<{
  day: number;
  rows: Array<{ id: string; driver: string; truckName: string; isPlayer: boolean; dayPoints: number; total: number; rank: number }>;
}> {
  const s = S;
  const ev = s?.event;
  if (!s || !ev) return [];
  const days = Array.from(new Set(ev.results.map((r) => r.day))).sort((a, b) => a - b);
  return days.map((day) => {
    const totals: Record<string, number> = {};
    const dayPts: Record<string, number> = {};
    for (const r of ev.results) {
      if (r.day > day) continue;
      for (const row of r.rows) {
        totals[row.id] = (totals[row.id] ?? 0) + row.points;
        if (r.day === day) dayPts[row.id] = (dayPts[row.id] ?? 0) + row.points;
      }
    }
    const rows = ev.field.map((f) => ({
      id: f.id, driver: f.driver, truckName: f.truckName, isPlayer: f.isPlayer,
      dayPoints: dayPts[f.id] ?? 0, total: totals[f.id] ?? 0, rank: 0,
    }));
    rows.sort((a, b) => b.total - a.total || b.dayPoints - a.dayPoints);
    rows.forEach((r, i) => { r.rank = i + 1; });
    return { day, rows };
  });
}

export interface EventSummary {
  tier: CareerTier;
  name: string;
  isWorldFinals: boolean;
  board: StandingRow[];
  champion: CareerSlot | null;
  player: { rank: number; points: number; won: boolean };
  competitions: CompetitionResult[];
  /** Standings after each completed day of the event (cumulative). */
  days: Array<{ day: number; rows: Array<{ id: string; driver: string; truckName: string; isPlayer: boolean; dayPoints: number; total: number; rank: number }> }>;
  titlesEarned: TitleRecord[];
  released: boolean;
  releaseNote: string;
  streak: { outsideTop5: number; limit: number };
  next: { phase: CareerState['phase']; eventIndex: number; events: number; canStartWorldFinals: boolean; invited: boolean };
}

function awardTitle(s: CareerState, id: TitleId, detail: string): boolean {
  const def = TITLE_BY_ID[id];
  if (!def) return false;
  let rec = s.titles.find((t) => t.id === id);
  if (!rec) {
    rec = {
      id, label: def.label, blurb: def.blurb, count: 0,
      firstSeason: s.season, lastSeason: s.season, detail: '',
    };
    s.titles.push(rec);
  }
  if (!def.repeatable && rec.count > 0) {
    rec.lastSeason = s.season;
    rec.detail = detail;
    return false;
  }
  rec.count++;
  rec.lastSeason = s.season;
  rec.detail = detail;
  return true;
}

function releaseFromTeam(s: CareerState, why: string): void {
  s.player.named = false;
  s.player.seatDriverId = '';
  s.player.truckId = s.player.bodyId;
  s.player.truckName = '';
  s.player.teamOrg = '';
  s.player.rating = 0.5;      // back to the nominal blank-body rating
  s.streakOutsideTop5 = 0;
  ensureRow(s, PLAYER_ID);    // the season table row shows the blank body again
  s.released++;
  s.releasedThisSeason = true;
  s.nextTier = 'arena';       // one level down
  awardTitle(s, 'team-driver', `release: ${why}`);
}

/**
 * Close the running event: settles the overall event champion, awards titles, applies the
 * 3-consecutive-events-outside-the-top-5 release rule and moves the season on (to the next
 * calendar event, or — after the last one — to the World Finals decision).
 */
export function endEvent(): EventSummary {
  const s = need();
  const ev = s.event;
  if (!ev) throw new CareerError('no event in progress');
  // nothing may be left half-run: auto-forfeit whatever the caller did not run
  let guard = 0;
  while (!ev.complete && guard++ < 32) {
    if (ev.comp) {
      if (ev.comp.kind === 'racing') {
        if (ev.comp.bracket && !ev.comp.bracket.complete && ev.comp.bracket.playerAlive && nextPlayerRound(ev.comp.bracket) >= 0) {
          forfeitCompetition('event closed');
        } else {
          finishCompetition();
        }
      } else if (ev.comp.playerSubmitted) {
        finishCompetition();
      } else {
        forfeitCompetition('event closed');
      }
    } else {
      forfeitCompetition('event closed');
    }
  }
  const board = eventBoard();
  const champion = ev.field.find((f) => f.id === board.champion) ?? null;
  ev.championId = board.champion;
  const playerIdx = board.rows.findIndex((r) => r.isPlayer);
  ev.playerRank = playerIdx + 1;
  const playerPoints = playerIdx >= 0 ? board.rows[playerIdx].points : 0;

  const earnedBefore = new Set(s.titles.map((t) => t.id + '|' + t.count));
  const cfg = TIERS[ev.tier];

  // ---- titles from this event -------------------------------------------------------
  if (ev.playerRank === 1) {
    awardTitle(s, 'event-champion', `${ev.name} (season ${s.season})`);
  }
  const playerResults = ev.results.map((r) => r.player);
  for (let d = 1; d <= EVENT_DAYS; d++) {
    const dayResults = ev.results.filter((r) => r.day === d);
    if (dayResults.length === DAY_COMPS.length && dayResults.every((r) => r.player.position === 1)) {
      awardTitle(s, 'perfect-day', `day ${d} at ${ev.name} (season ${s.season})`);
    }
  }
  if (playerResults.length === COMPS_PER_EVENT && playerResults.every((r) => r.position === 1)) {
    awardTitle(s, 'perfect-event', `${ev.name} (season ${s.season})`);
  }
  const giant = ev.field.find((f) => !f.isPlayer && f.rating >= 0.85 && (board.rows.find((r) => r.id === f.id)?.rank ?? 0) > ev.playerRank);
  if (giant) awardTitle(s, 'giant-killer', `beat ${giant.driver} (${giant.truckName}) at ${ev.name}`);

  // ---- season table bookkeeping -----------------------------------------------------
  if (!ev.isWorldFinals) {
    for (const row of board.rows) {
      const tr = ensureRow(s, row.id);
      tr.events++;
      if (row.rank === 1) tr.eventWins++;
      if (!tr.bestEvent || row.rank < tr.bestEvent) tr.bestEvent = row.rank;
    }
  }

  // ---- 3 events outside the top 5 → the team lets you go ----------------------------
  let released = false;
  let releaseNote = '';
  if (!ev.isWorldFinals) {
    if (s.player.named) {
      if (ev.playerRank > cfg.releaseOutsideTop) s.streakOutsideTop5++;
      else s.streakOutsideTop5 = 0;
      if (s.streakOutsideTop5 >= cfg.releaseAfterOutside) {
        releaseNote = `${s.streakOutsideTop5} straight events outside the top ${cfg.releaseOutsideTop} — released`;
        releaseFromTeam(s, `${s.player.truckName || 'team'} after ${releaseNote}`);
        released = true;
      }
    } else {
      s.streakOutsideTop5 = 0;
    }
  }

  // ---- World Finals result ----------------------------------------------------------
  if (ev.isWorldFinals) {
    s.wf.competed = true;
    s.wf.won = ev.playerRank === 1;
    s.wf.position = ev.playerRank;
    s.wf.eventPoints = playerPoints;
    if (ev.playerRank === 1) awardTitle(s, 'world-finals-champion', `World Finals ${s.season}`);
    if (!s.player.named && s.wf.invited) awardTitle(s, 'blank-to-best', `World Finals ${s.season} in a blank body`);
  }

  // ---- the event is over: the truck is repaired, the venue moves on -----------------
  const days = dayStandings();
  ev.outForEvent = false;
  ev.outDays = [];
  const wasWf = ev.isWorldFinals;
  const finishedCalendar = ev.index + 1 >= s.calendar.length && !wasWf;
  s.event = null;
  if (wasWf) {
    s.phase = 'offseason';
  } else {
    s.eventIndex++;
    if (finishedCalendar) {
      decideWf(s);
      s.phase = s.wf.invited ? 'worldfinals' : 'offseason';
    }
  }
  const titlesEarned = s.titles.filter((t) => !earnedBefore.has(t.id + '|' + t.count));
  save();
  return {
    tier: ev.tier,
    name: ev.name,
    isWorldFinals: wasWf,
    board: board.rows,
    champion,
    player: { rank: ev.playerRank, points: playerPoints, won: ev.playerRank === 1 },
    competitions: ev.results.slice(),
    days,
    titlesEarned,
    released,
    releaseNote,
    streak: { outsideTop5: s.streakOutsideTop5, limit: cfg.releaseAfterOutside },
    next: {
      phase: s.phase,
      eventIndex: s.eventIndex,
      events: s.calendar.length,
      canStartWorldFinals: s.phase === 'worldfinals',
      invited: s.wf.invited,
    },
  };
}

// =====================================================================================
// Qualification + season end
// =====================================================================================

/** Decide who is invited to the World Finals from the series standings. */
function decideWf(s: CareerState): void {
  const rows = standingsRows(s);
  const rank = rows.findIndex((r) => r.isPlayer) + 1;
  const points = s.table[PLAYER_ID]?.points ?? 0;
  const threshold = qualifyThreshold(s.tier);
  const topN = TIERS[s.tier].qualifyTopN;
  const byRank = rank > 0 && rank <= topN;
  const byPoints = points >= threshold;
  const qualified = byRank || byPoints;
  const defending = s.defending;
  s.wf.decided = true;
  s.wf.rank = rank;
  s.wf.points = points;
  s.wf.threshold = threshold;
  s.wf.invited = qualified || defending;
  s.wf.source = qualified ? 'series' : defending ? 'defending' : '';
  if (s.wf.invited) awardTitle(s, 'world-finals-invite', `${TIERS[s.tier].label} season ${s.season}`);
}

export interface QualificationLine {
  season: number;
  tier: SeriesTier;
  decided: boolean;
  invited: boolean;
  source: '' | 'series' | 'defending';
  rank: number;
  points: number;
  cutoff: number;
  cutoffPoints: number;
  threshold: number;
  pointsToThreshold: number;
  pointsToCutoff: number;
  eventsLeft: number;
  onPace: boolean;
  line: string;
}

/** "You are 5th with 412 pts — 4th (cutoff) has 436; the points line is 475." */
export function qualificationLine(): QualificationLine {
  const s = need();
  const rows = standingsRows(s);
  const rank = rows.findIndex((r) => r.isPlayer) + 1;
  const me = rows.find((r) => r.isPlayer);
  const points = me?.points ?? 0;
  const topN = TIERS[s.tier].qualifyTopN;
  const threshold = qualifyThreshold(s.tier);
  const cutoffRow = rows[Math.max(0, topN - 1)];
  const cutoffPoints = cutoffRow?.points ?? 0;
  const eventsLeft = Math.max(0, s.calendar.length - s.eventIndex - (s.event ? 1 : 0));
  const onPace = (rank > 0 && rank <= topN) || points >= threshold;
  const cutoff = topN;
  const pointsToThreshold = Math.max(0, threshold - points);
  const pointsToCutoff = rank > topN ? Math.max(0, cutoffPoints - points + 1) : 0;
  let line: string;
  const label = TIERS[s.tier].label;
  if (s.wf.decided && s.wf.invited) {
    line = s.wf.source === 'defending'
      ? `World Finals berth held as defending champion — you finished ${ordinal(rank)} in the ${label} on ${points} pts.`
      : `Qualified for the World Finals — ${ordinal(rank)} in the ${label} with ${points} pts (cutoff ${ordinal(cutoff)} had ${cutoffPoints}).`;
  } else if (s.wf.decided) {
    line = `No World Finals invitation: ${ordinal(rank)} in the ${label} with ${points} pts — the cutoff was ${ordinal(cutoff)} (${cutoffPoints} pts) and the points line was ${threshold}. Try again next season.`;
  } else if (onPace) {
    line = `You are ${ordinal(rank)} with ${points} pts — inside the World Finals cut (top ${cutoff} or ${threshold} pts). ${eventsLeft} event${eventsLeft === 1 ? '' : 's'} left.`;
  } else {
    line = `You are ${ordinal(rank)} with ${points} pts — ${ordinal(cutoff)} (cutoff) has ${cutoffPoints} (${pointsToCutoff} pts to pass) and the points line is ${threshold}. ${eventsLeft} event${eventsLeft === 1 ? '' : 's'} left.`;
  }
  return {
    season: s.season, tier: s.tier, decided: s.wf.decided, invited: s.wf.invited, source: s.wf.source,
    rank, points, cutoff, cutoffPoints, threshold, pointsToThreshold, pointsToCutoff,
    eventsLeft, onPace, line,
  };
}

/** Build the team offers a season earned. Bad seasons earn none. */
function buildOffers(s: CareerState): Offer[] {
  const rows = standingsRows(s);
  const rank = rows.findIndex((r) => r.isPlayer) + 1;
  const n = rows.length;
  const points = s.table[PLAYER_ID]?.points ?? 0;
  const label = TIERS[s.tier].label;
  let count = 0;
  let reason = '';
  if (s.wf.won) {
    count = 3;
    reason = `you won the World Finals (${ordinal(rank)} in the ${label}, ${points} pts)`;
  } else if (s.wf.invited && rank <= 3) {
    count = 3;
    reason = `you finished ${ordinal(rank)} in the ${label} and made the World Finals`;
  } else if (s.wf.invited) {
    count = 2;
    reason = `you made the World Finals (${ordinal(rank)} in the ${label})`;
  } else if (rank > 0 && rank <= Math.ceil(n / 2)) {
    count = rnd() < 0.65 ? 1 : 0;
    reason = count ? `a solid ${ordinal(rank)} in the ${label} (${points} pts)` : '';
  } else {
    count = 0;
  }
  if (s.releasedThisSeason) count = Math.max(0, count - 1);
  if (s.player.named && count > 0) count = Math.min(count, 2);   // already on a team: fewer doors open
  if (count <= 0) return [];

  // Which seats: the tour the player is heading into. The window of seats a season can draw is
  // scaled by how good the season was — a mid-table year draws from the weaker half of the cast,
  // a World Finals win opens the top seats. A truck the player already drives is never offered
  // back to him, and two offers never come from the same truck name.
  const tier = s.nextTier;
  const cast = driversOfTour(tier).filter((d) => d.truckName.toLowerCase() !== (s.player.truckName || '\u0000').toLowerCase());
  const descending = cast.slice().sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));
  const castN = descending.length;
  let lo = Math.floor(castN / 2);
  let hi = castN;
  if (s.wf.won) { lo = 0; hi = Math.min(castN, 5); }
  else if (s.wf.invited && rank <= 3) { lo = 1; hi = Math.min(castN, 9); }
  else if (s.wf.invited) { lo = 2; hi = Math.min(castN, 12); }
  const window = shuffle(descending.slice(lo, Math.max(lo + 1, hi)));
  const chosen: CareerDriver[] = [];
  const usedNames = new Set<string>();
  for (const d of window) {
    if (chosen.length >= count) break;
    const key = d.truckName.toLowerCase();
    if (usedNames.has(key)) continue;
    usedNames.add(key);
    chosen.push(d);
  }
  for (const d of descending) {
    if (chosen.length >= count) break;
    const key = d.truckName.toLowerCase();
    if (usedNames.has(key) || chosen.includes(d)) continue;
    usedNames.add(key);
    chosen.push(d);
  }
  return chosen.map((d, i) => ({
    id: `offer-${s.season}-${i + 1}`,
    driverId: d.id,
    driver: d.driver,
    truckName: d.truckName,
    truckId: d.truckId,
    team: d.team,
    rating: d.rating,
    tier,
    season: s.season,
    reason,
    label: `${d.truckName} — ${d.team}`,
  }));
}

export interface SeasonSummary {
  season: number;
  tier: SeriesTier;
  standings: StandingRow[];
  player: { rank: number; points: number };
  champion: string;
  wf: WfState;
  qualification: QualificationLine;
  offers: Offer[];
  titlesEarned: TitleRecord[];
  released: boolean;
  nextTier: SeriesTier;
  next: { phase: CareerState['phase']; season: number; tier: SeriesTier };
}

/**
 * Close the season: final standings, the series title and the skill awards, the team offers, and
 * where the player races next year (arena → stadium is the promotion; a season without a World
 * Finals berth sends a stadium driver back to the arenas).
 */
export function endSeason(): SeasonSummary {
  const s = need();
  if (s.event) throw new CareerError('an event is still running — endEvent() first');
  if (s.phase === 'offers') throw new CareerError('the season is already closed — startNextSeason()');
  if (s.phase === 'worldfinals') throw new CareerError('the World Finals are still to run — startWorldFinals() then endEvent() (endEvent() forfeits anything unrun)');
  if (s.phase !== 'offseason') throw new CareerError('the season is not over yet');
  const earnedBefore = new Set(s.titles.map((t) => t.id + '|' + t.count));
  const rows = standingsRows(s);
  const rank = rows.findIndex((r) => r.isPlayer) + 1;
  const points = s.table[PLAYER_ID]?.points ?? 0;
  const champion = rows[0]?.driver ?? '';
  const label = TIERS[s.tier].label;

  if (rank === 1) {
    awardTitle(s, s.tier === 'arena' ? 'arena-series-champion' : 'stadium-series-champion', `${label} ${s.season} — ${points} pts`);
  }
  // category awards: the top scorer in each competition type over the series
  const cat = (k: 'skills' | 'racing' | 'freestyle'): StandingRow | null => {
    const sorted = rows.slice().sort((a, b) => b[k] - a[k]);
    return sorted[0] ?? null;
  };
  const skillsTop = cat('skills');
  const racingTop = cat('racing');
  const freeTop = cat('freestyle');
  if (skillsTop?.isPlayer && skillsTop.skills > 0) awardTitle(s, 'skills-ace', `${label} ${s.season} — ${skillsTop.skills} pts`);
  if (racingTop?.isPlayer && racingTop.racing > 0) awardTitle(s, 'racing-ace', `${label} ${s.season} — ${racingTop.racing} pts`);
  if (freeTop?.isPlayer && freeTop.freestyle > 0) awardTitle(s, 'freestyle-king', `${label} ${s.season} — ${freeTop.freestyle} pts`);
  // Ironman: every competition of every series event, no forfeits, no sitting out.
  if (s.forfeits === 0 && (s.table[PLAYER_ID]?.events ?? 0) >= s.calendar.length) {
    awardTitle(s, 'ironman', `${label} ${s.season} — all ${s.calendar.length} events, every competition`);
  }

  // ---- where next year is raced ------------------------------------------------------
  // Win the World Finals → you are invited back. Qualify → you move up (arena → stadium) or stay
  // (stadium). Miss it → the stadium seat is gone and arena racing is what is left.
  s.defending = s.wf.won;
  if (!s.releasedThisSeason) s.nextTier = s.wf.invited ? 'stadium' : 'arena';
  else s.nextTier = 'arena';

  s.history.push({
    season: s.season,
    tier: s.tier,
    events: s.calendar.length,
    rank,
    points,
    wfInvited: s.wf.invited,
    wfWon: s.wf.won,
    wfPosition: s.wf.position,
    champion,
    truckName: s.player.truckName,
    team: s.player.teamOrg,
    released: s.releasedThisSeason,
  });

  s.offers = buildOffers(s);
  s.phase = 'offers';
  const titlesEarned = s.titles.filter((t) => !earnedBefore.has(t.id + '|' + t.count));
  save();
  return {
    season: s.season,
    tier: s.tier,
    standings: rows,
    player: { rank, points },
    champion,
    wf: { ...s.wf },
    qualification: qualificationLine(),
    offers: s.offers.slice(),
    titlesEarned,
    released: s.releasedThisSeason,
    nextTier: s.nextTier,
    next: { phase: s.phase, season: s.season + 1, tier: s.nextTier },
  };
}

/** The offers on the table (empty when the season earned none). */
export function offers(): Offer[] {
  return (S?.offers ?? []).slice();
}

/** Accept a team offer: the player takes that seat (truck, team) for the seasons ahead. */
export function acceptOffer(id: string): PlayerState {
  const s = need();
  const offer = s.offers.find((o) => o.id === id);
  if (!offer) throw new CareerError(`no offer "${id}" on the table`);
  s.player.named = true;
  s.player.truckId = offer.truckId;
  s.player.truckName = offer.truckName;
  s.player.teamOrg = offer.team;
  s.player.seatDriverId = offer.driverId;
  // the seat he just took carries its own rating — `playerView().rating` reflects the truck he
  // drives now (a blank-body privateer is the nominal 0.5, see `releaseFromTeam`)
  s.player.rating = offer.rating;
  s.streakOutsideTop5 = 0;
  s.offers = [];
  ensureRow(s, PLAYER_ID);      // the season table row shows the truck / team / rating he drives now
  awardTitle(s, 'team-driver', `${offer.truckName} — ${offer.team} (season ${s.season})`);
  save();
  return { ...s.player };
}

/** Turn every offer down and stay in what you have. */
export function declineOffers(): PlayerState {
  const s = need();
  s.offers = [];
  save();
  return { ...s.player };
}

/** Start the next season on `nextTier` with a fresh calendar, a fresh tour group and zeroed points. */
export function startNextSeason(): SeasonView {
  const s = need();
  if (s.phase !== 'offers') throw new CareerError(`the season is not closed yet (phase "${s.phase}") — endSeason() first`);
  s.season++;
  s.offers = [];
  s.event = null;
  beginSeason(s.nextTier);
  save();
  return seasonView();
}

// =====================================================================================
// Views
// =====================================================================================

/** The whole career (a copy — safe for the UI to hold). */
export function state(): CareerState {
  return clone(need());
}

/** The career without a load: null when there is none. */
export function peek(): CareerState | null {
  return S ? clone(S) : null;
}

export function playerView(): PlayerState {
  return { ...need().player };
}

/** The season standings, ordered by points. */
export function standings(): StandingRow[] {
  return standingsRows(need());
}

export interface SeasonView {
  season: number;
  tier: SeriesTier;
  label: string;
  phase: CareerState['phase'];
  events: number;
  eventIndex: number;
  eventsLeft: number;
  calendar: CalendarEvent[];
  standings: StandingRow[];
  qualification: QualificationLine;
  player: PlayerState;
  defending: boolean;
  wf: WfState;
  /**
   * The World Finals ahead (or the one running now): which venue, and which Finals YEAR it is —
   * 1 for the first World Finals the career reached. The venue alternates every year
   * (`world-finals-25`, `glendale-wf`, `world-finals-25`, …), so the UI names the place the berth
   * actually leads to instead of assuming one.
   */
  wfVenue: WorldFinalsVenueView;
  offers: Offer[];
  titles: TitleRecord[];
  streak: number;
  released: number;
}

/** The World Finals venue the career is heading for (or running at). */
export interface WorldFinalsVenueView {
  id: string;
  name: string;
  city: string;
  /** 1 = the first World Finals this career reached; 2 = the second; and so on. */
  appearance: number;
  /** The level each competition of that Finals runs on. */
  tracks: { skills: string | null; racing: string | null; freestyle: string | null };
}

export function seasonView(): SeasonView {
  const s = need();
  return {
    season: s.season,
    tier: s.tier,
    label: TIERS[s.tier].label,
    phase: s.phase,
    events: s.calendar.length,
    eventIndex: s.eventIndex,
    eventsLeft: Math.max(0, s.calendar.length - s.eventIndex),
    calendar: clone(s.calendar),
    standings: standingsRows(s),
    qualification: qualificationLine(),
    player: { ...s.player },
    defending: s.defending,
    wf: { ...s.wf },
    wfVenue: wfVenueInfo(),
    offers: s.offers.slice(),
    titles: s.titles.map((t) => ({ ...t })),
    streak: s.streakOutsideTop5,
    released: s.released,
  };
}

/** `seasonTable()` — the same thing the UI's "standings between events" screen needs. */
export function seasonTable(): SeasonView {
  return seasonView();
}

export function calendar(): CalendarEvent[] {
  return clone(need().calendar);
}

/** Where the career is right now. */
export function progress(): {
  phase: CareerState['phase'];
  season: number;
  tier: SeriesTier;
  eventIndex: number;
  events: number;
  eventRunning: boolean;
  eventComplete: boolean;
  day: number;
  compIndex: number;
  comp: number;
  compKind: CompetitionKind | '';
  compRunning: boolean;
  isWorldFinals: boolean;
  streak: number;
} {
  const s = need();
  const ev = s.event;
  const kind = ev ? (ev.comp ? ev.comp.kind : DAY_COMPS[Math.max(0, Math.min(2, ev.compIndex))]) : '';
  return {
    phase: s.phase,
    season: s.season,
    tier: s.tier,
    eventIndex: s.eventIndex,
    events: s.calendar.length,
    eventRunning: !!ev,
    eventComplete: !!ev?.complete,
    day: ev?.day ?? 0,
    compIndex: ev?.compIndex ?? 0,
    comp: ev ? (ev.day - 1) * DAY_COMPS.length + ev.compIndex : 0,
    compKind: kind,
    compRunning: !!ev?.comp,
    isWorldFinals: !!ev?.isWorldFinals,
    streak: s.streakOutsideTop5,
  };
}

export interface EventView {
  index: number;
  tier: CareerTier;
  name: string;
  venueId: string;
  isWorldFinals: boolean;
  field: CareerSlot[];
  day: number;
  compIndex: number;
  comp: number;
  compKind: CompetitionKind;
  complete: boolean;
  dayPoints: Record<string, number>;
  points: Record<string, number>;
  outForEvent: boolean;
  outDays: number[];
  damage: DamageEntry[];
  tracks: { skills: string | null; racing: string | null; freestyle: string | null };
  days: number;
  compsPerEvent: number;
  /**
   * Every competition scored so far in this event, in the order they were run (a copy) — the 3-day
   * board renders straight from this instead of digging into `state().event.results`.
   * Each entry is a full `CompetitionResult`: `kind`, `day`, `compIndex`, `rows` (the whole
   * scoreboard, with `short` codes) and `player` — the player's own row, which carries his score
   * (`player.score`, the /30 or null), `player.points`, `player.position` and `player.dns`.
   */
  results: CompetitionResult[];
}

export function eventView(): EventView {
  const s = need();
  const ev = s.event;
  if (!ev) throw new CareerError('no event in progress — call startEvent()');
  return {
    index: ev.index,
    tier: ev.tier,
    name: ev.name,
    venueId: ev.venueId,
    isWorldFinals: ev.isWorldFinals,
    field: ev.field.map((f) => ({ ...f })),
    day: ev.day,
    compIndex: ev.compIndex,
    comp: (ev.day - 1) * DAY_COMPS.length + ev.compIndex,
    compKind: scheduledKind(ev),
    complete: ev.complete,
    dayPoints: { ...ev.dayPoints },
    points: { ...ev.points },
    outForEvent: ev.outForEvent,
    outDays: ev.outDays.slice(),
    damage: clone(ev.damage),
    tracks: {
      skills: resolvedTrack(ev, 'skills'),
      racing: resolvedTrack(ev, 'racing'),
      freestyle: resolvedTrack(ev, 'freestyle'),
    },
    days: EVENT_DAYS,
    compsPerEvent: COMPS_PER_EVENT,
    results: clone(ev.results),
  };
}

/** The track id to load for a competition kind in the running event. */
export function trackFor(kind: CompetitionKind): string | null {
  const s = need();
  const ev = s.event;
  if (!ev) throw new CareerError('no event in progress');
  return resolvedTrack(ev, kind);
}

/**
 * The World Finals this career is heading for (or running at right now): the venue, which Finals
 * year it is, and the level each competition runs on. `seasonView().wfVenue` carries the same
 * thing; this is the bare read for the wiring and the probes.
 */
export function worldFinalsVenueView(): WorldFinalsVenueView {
  return wfVenueInfo();
}

/** Every cosmetic title the career has earned, with counts. */
export function titles(): TitleRecord[] {
  const s = need();
  return s.titles.map((t) => ({ ...t })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** The full history of finished seasons. */
export function history(): SeasonRecord[] {
  return clone(need().history);
}

/**
 * The ids each venue NAMES in `careerData.ts`, captured once at module load so `setTrackIndex()`
 * is idempotent: a degraded index can never permanently strip a venue's racing level, the next
 * call with the real index restores it.
 */
const DECLARED_IDS = new Map<string, { fs: string | null; race: string | null; skills: string | null }>();
for (const v of VENUES) DECLARED_IDS.set(v.id, { fs: v.fsTrackId, race: v.raceTrackId, skills: v.skillsTrackId ?? null });

/**
 * Bind the calendar's venues to the tracks that are actually on disk. Call it with the rows of
 * `public/assets/tracks/index.json` right after boot (`main.ts` does): every venue names its ids
 * outright now, so this is a VERIFICATION pass — an arena venue whose freestyle level is missing
 * from the index is reported `unbound` (and its `onDisk` goes false, so `resolveTrack()` falls back
 * to ARENA_FALLBACK_TRACK), a racing id only survives when the index row says the level carries a
 * `racing.json`, and a stale row is repaired on the saved calendar. `match` tokens remain as the
 * hook for a venue that has no ids yet.
 */
export function setTrackIndex(rows: Array<{ id: string; name?: string; racing?: boolean }>): { bound: string[]; unbound: string[] } {
  const bound: string[] = [];
  const unbound: string[] = [];
  const list = Array.isArray(rows) ? rows : [];
  const row = (id: string | null | undefined) => (id ? list.find((r) => r.id === id) : undefined);
  for (const v of VENUES) {
    if (v.tier === 'worldfinals') {
      // The Finals venues name their ids too, and the alternation leans on them: freestyle is the
      // anchor, a racing id only survives when its row really carries a race course, and a skills
      // id only when that level is on disk — `world-finals-25` has NO skills level, so its skills
      // competition falls back to its own freestyle level (`trackForKind()`), exactly like a WMT
      // city arena.
      const decl = DECLARED_IDS.get(v.id) ?? { fs: v.fsTrackId, race: v.raceTrackId, skills: v.skillsTrackId ?? null };
      v.fsTrackId = decl.fs;
      const hit = !!row(decl.fs);
      v.onDisk = hit;
      v.raceTrackId = hit ? (decl.race && row(decl.race)?.racing ? decl.race : (row(decl.fs)?.racing ? decl.fs : null)) : decl.race;
      v.skillsTrackId = hit && decl.skills && row(decl.skills) ? decl.skills : null;
      if (hit) bound.push(v.id);
      else if (v.fsTrackId) unbound.push(v.id);
      continue;
    }
    if (v.tier !== 'arena') {
      const hit = !!row(v.fsTrackId);
      if (hit) bound.push(v.id); else if (v.fsTrackId) unbound.push(v.id);
      v.onDisk = hit;
      continue;
    }
    const decl = DECLARED_IDS.get(v.id) ?? { fs: v.fsTrackId, race: v.raceTrackId, skills: v.skillsTrackId ?? null };
    if (decl.fs) {
      // The arena venues name their own levels. Freestyle is the anchor: without it the venue is
      // not playable and the documented bridge track takes over.
      v.fsTrackId = decl.fs;
      if (!row(decl.fs)) {
        v.raceTrackId = decl.race;
        v.skillsTrackId = decl.skills;
        v.onDisk = false;
        unbound.push(v.id);
        continue;
      }
      // A racing id must be a level that really carries a race course, or racing falls back to the
      // freestyle level (never to a level with no racing.json).
      v.raceTrackId = decl.race && row(decl.race)?.racing ? decl.race : (row(decl.fs)?.racing ? decl.fs : null);
      v.skillsTrackId = decl.skills && row(decl.skills) ? decl.skills : null;
      v.onDisk = true;
      bound.push(v.id);
      continue;
    }
    if (v.onDisk) {
      bound.push(v.id);
      continue;
    }
    const tokens = v.match || [];
    const hit = list.find((r) => {
      const hay = `${r.id} ${r.name ?? ''}`.toLowerCase();
      return tokens.some((t) => hay.includes(t));
    });
    if (!hit) {
      unbound.push(v.id);
      continue;
    }
    v.fsTrackId = hit.id;
    v.raceTrackId = hit.racing ? hit.id : null;
    v.skillsTrackId = null;
    v.onDisk = true;
    bound.push(v.id);
  }
  if (S) {
    for (const cal of S.calendar) {
      if (cal.fsTrackId) continue;
      const v = VENUES.find((x) => x.id === cal.venueId);
      if (v && v.fsTrackId) {
        cal.fsTrackId = v.fsTrackId;
        cal.raceTrackId = v.raceTrackId ?? null;
        cal.skillsTrackId = v.skillsTrackId ?? null;
        cal.onDisk = v.onDisk;
      }
    }
    // The RUNNING event carries its own copy of its venue's three ids, and each competition's level
    // is read from that copy (`resolvedTrack()`). A save written when the venue named no skills
    // level would read as "this venue has no skills level" for the rest of the event even after the
    // level existed, so the active event is re-synced from the venue the same way — the level the
    // event runs each competition on always comes from the venue + the index, never from a stale
    // copy in the save.
    const ev = S.event;
    if (ev) {
      const v = VENUES.find((x) => x.id === ev.venueId);
      if (v && v.fsTrackId) {
        ev.fsTrackId = v.fsTrackId;
        ev.raceTrackId = v.raceTrackId ?? null;
        ev.skillsTrackId = v.skillsTrackId ?? null;
      }
    }
  }
  return { bound, unbound };
}

/** The points tables, tiers and roster the UI wants for its legends. */
export function rules(): Record<string, unknown> {
  return {
    points: POINTS,
    tiers: TIERS,
    days: EVENT_DAYS,
    compsPerDay: DAY_COMPS.slice(),
    compsPerEvent: COMPS_PER_EVENT,
    maxEventPoints: { arena: maxEventPoints('arena'), stadium: maxEventPoints('stadium'), worldfinals: maxEventPoints('worldfinals') },
    qualifyThreshold: { arena: qualifyThreshold('arena'), stadium: qualifyThreshold('stadium') },
    qualifyTopN: { arena: TIERS.arena.qualifyTopN, stadium: TIERS.stadium.qualifyTopN },
    scoreModel: SCORE_MODEL,
    racePace: RACE_PACE,
    damage: {
      forced: careerDamageForced,
      fatal: FATAL_SUBSYSTEMS.slice(),
      minor: MINOR_SUBSYSTEMS.slice(),
      lostWheelSitsNextDay: true,
      twoOrMoreSitsNextDay: true,
      repairedBetweenEvents: true,
    },
    roster: DRIVER_ROSTER.length,
    startBodies: START_BODIES.map((b) => b.id),
    worldFinals: {
      order: WORLDFINALS_ORDER.slice(),
      venues: WORLDFINALS_VENUES.map((v) => ({
        id: v.id, name: v.name, city: v.city,
        fsTrackId: v.fsTrackId, raceTrackId: v.raceTrackId, skillsTrackId: v.skillsTrackId ?? null,
      })),
    },
  };
}

// =====================================================================================
// Debug handle
// =====================================================================================

function attachDebug(): void {
  try {
    const w = typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : null;
    if (!w) return;
    w.__CAREER = {
      // lifecycle
      newCareer, load, save, reset, serialize, peek,
      // erase everything (the SETTINGS row + the career hub's own control both call this)
      hasCareer, wipeAll, RESUME_KEY,
      ERASE_LABEL, ERASE_EMPTY_LABEL, ERASE_ARM_LABEL, ERASE_CANCEL_LABEL, ERASE_TOAST,
      ERASE_HINT, ERASE_ARMED_HINT, ERASE_EMPTY_HINT,
      // views
      state, progress, playerView, seasonTable, seasonView, standings, calendar, eventView, eventBoard,
      dayStandings, titles, history, qualificationLine, availability, available, trackFor, rules,
      currentCompetition, bracket, worldFinalsVenueView,
      // flow
      startEvent, startWorldFinals, beginCompetition, beforeYou, submitScore, submitRaceRound,
      revealsAfterYourRun, pendingReveals, finishCompetition, forfeitCompetition, endEvent, reportDamage,
      // season
      endSeason, offers, acceptOffer, declineOffers, startNextSeason, setTrackIndex,
      // constants
      SAVE_KEY, careerDamageForced, DAY_COMPS, EVENT_DAYS, COMPS_PER_EVENT, POINTS, TIERS,
      DRIVER_ROSTER, START_BODIES, ARENA_FALLBACK_TRACK, WORLDFINALS_VENUES, WORLDFINALS_ORDER,
      worldFinalsVenue,
    };
  } catch {
    /* a locked-down window is not a reason to break the engine */
  }
}

if (typeof window !== 'undefined') attachDebug();
