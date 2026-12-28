/**
 * src/tracks.ts - the track registry: which tracks exist, which one is selected, and where each
 * one keeps its files.
 *
 * A track is a folder, `public/assets/tracks/<id>/`, written by `tools/import_track.py`:
 *
 *   meta.json      id, name, source, bounds, floor, cols / rows / cell, spawn
 *   terrain.json   the heightmap grid (cols x rows, metres above the stadium floor)
 *   props.json     TSStatic placements (+ DecalRoad splines)
 *   vehicles.json  spawned wreck placements
 *   decals.json    decal atlas tiles + normalised DecalRoad ribbons
 *   tex/atlas_*.png  props/*.glb
 *
 * `public/assets/tracks/index.json` lists them for the picker (`[{ id, name, date, bounds, source }]`).
 *
 * The grid's SHAPE has to be known before the terrain mesh is allocated, so the arena asks for the
 * track definition first (a ~1 kB meta.json fetch), shapes the grid with `applyTrackShape`, and
 * only then builds the mesh, the ruts and the Jolt height field. `loadTrackTerrain` fills that grid
 * from the track's terrain.json (identity copy, or a resample if the file disagrees with the meta).
 */
import type { TerrainGrid } from './trackTerrain';

/** localStorage key the picker writes and the boot reads. */
export const TRACK_ID_KEY = 'mj-track-id';
/** The track the game has always shipped: the baked Allegiant 2026 Freestyle arena. */
export const DEFAULT_TRACK_ID = 'allegiant2026';
export const TRACKS_INDEX_URL = './assets/tracks/index.json';

export interface TrackBounds { minX: number; maxX: number; minZ: number; maxZ: number; }

export interface TrackIndexRow {
  id: string;
  name: string;
  date?: string;
  bounds?: TrackBounds;
  source?: string;
  /** True when the track ships an AUTHORED racing.json (tools/build_race_lanes.py). RACE is gated on this. */
  racing?: boolean;
  /** OPTIONAL (tools/import_track.py): the shared PLACE this level belongs to, e.g. `allegiant-2026`. */
  venue?: string;
  /** OPTIONAL (tools/import_track.py): which bowl the place is. Derived when absent — see venueTier(). */
  tier?: TrackTier;
  /** OPTIONAL (tools/import_track.py): the discipline this physical level IS. Derived when absent. */
  mode?: TrackMode;
  /** OPTIONAL (tools/import_track.py): a pretty place name (else derived from the row name). */
  venueName?: string;
}

/**
 * `meta.json["stadium"]` — the bowl the arena generates around this track (src/stadium.ts), written
 * by tools/import_track.py from the terrain it just imported. Standing practice: EVERY track gets a
 * stadium, so the importer computes the footprint once (the superellipse that encloses the dirt plus
 * `edge`, the terrain height at the bowl line every 360/E degrees so the seating starts on top of
 * the level's own sculpted stands). The arena can also derive all of this from `bounds`; this block
 * is what makes it exact.
 */
export interface TrackStadium {
  /** Bowl centre (the middle of the dirt footprint). */
  cx: number;
  cz: number;
  /** Superellipse half axes at the bowl line. */
  a: number;
  b: number;
  /** Superellipse order (4 = ellipse-like, 20+ = rounded rectangle). */
  n: number;
  /** Metres between the dirt bounds and the bowl line. */
  margin: number;
  /** Terrain height at the bowl line, every 360 / edge.length degrees. */
  edge: number[];
}

/** Everything the arena needs before it can allocate the terrain. */
export interface TrackDef {
  id: string;
  name: string;
  cols: number;
  rows: number;
  cellX: number;
  cellZ: number;
  originX: number;
  originZ: number;
  /** Where the truck starts (three.js metres; y is the terrain height there). */
  spawn?: { x: number; y: number; z: number };
  floorElevation?: number;
  counts?: { props?: number; vehicles?: number; decals?: number };
  source?: { zip?: string; level?: string };
  /** The generated stadium's fit (importer-written; the arena falls back to `bounds` alone). */
  stadium?: TrackStadium;
  /**
   * THE DIRT FOOTPRINT as the importer wrote it (`meta.json["bounds"]`). Absent only when a
   * track's meta.json carried none at all — the RII (src/rii.ts) then rebuilds the rectangle from
   * the arena's own soft-boundary limit.
   */
  bounds?: TrackBounds;
}

/** The shape the game shipped with; also the fallback when a track's meta.json cannot be read. */
export const DEFAULT_TRACK_SHAPE = {
  cols: 161, rows: 261, cellX: 0.5, cellZ: 0.5, originX: -40, originZ: -64,
};

// ---------------------------------------------------------------- selection

function store(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch { return null; }
}

/** The track id the player picked, or the default. Never invents an id. */
export function selectedTrackId(): string {
  const s = store();
  const raw = s ? s.getItem(TRACK_ID_KEY) : null;
  const id = raw && /^[a-z0-9][a-z0-9._-]*$/i.test(raw) ? raw : null;
  return id || DEFAULT_TRACK_ID;
}

/** Remember a choice without reloading (the picker reloads so the arena is rebuilt from scratch). */
export function setSelectedTrackId(id: string): void {
  const s = store();
  if (s) s.setItem(TRACK_ID_KEY, id);
}

/** Remember the choice and reload: the arena, its colliders and its paint are all built once at
 *  boot, so a page reload is the honest way to switch track. */
export function selectTrack(id: string): void {
  setSelectedTrackId(id);
  if (typeof location !== 'undefined') location.reload();
}

// ---------------------------------------------------------------- boot failure bookkeeping

/**
 * A track that cannot be built must never be a dead end: main.ts remembers the failure, drops
 * back to the shipped track and reloads, and the next boot shows a banner naming what failed.
 * The note is per-tab (sessionStorage) and falls back to memory when storage is unavailable, so a
 * private-mode browser still gets the message.
 */
export const TRACK_FAIL_KEY = 'mj-track-fail';

export interface TrackFailure { id: string; reason: string; at: number; }

let failMemory: TrackFailure | null = null;

function session(): Storage | null {
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { return null; }
}

/** Record that `id` failed to build, with the reason (first line of the error). */
export function rememberTrackFailure(id: string, reason: string): void {
  const note: TrackFailure = {
    id: String(id || ''), reason: String(reason || '').slice(0, 400), at: Date.now(),
  };
  if (!note.id) return;
  failMemory = note;
  const s = session();
  try { if (s) s.setItem(TRACK_FAIL_KEY, JSON.stringify(note)); } catch { /* ignore */ }
}

/** The failure note left by the previous boot, or null. */
export function readTrackFailure(): TrackFailure | null {
  const s = session();
  const raw = (() => { try { return s ? s.getItem(TRACK_FAIL_KEY) : null; } catch { return null; } })();
  if (!raw) return failMemory;
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.id === 'string' && j.id) {
      return { id: j.id, reason: String(j.reason || ''), at: Number(j.at) || 0 };
    }
  } catch { /* malformed note: treat as none */ }
  return null;
}

/** Forget the failure note (the track built, or the player is trying it again). */
export function clearTrackFailure(): void {
  failMemory = null;
  const s = session();
  try { if (s) s.removeItem(TRACK_FAIL_KEY); } catch { /* ignore */ }
}

/** The name to show on screen for a track: its meta.json name, else the id. */
export function trackDisplayName(def: TrackDef | null | undefined, id: string): string {
  const n = def && typeof def.name === 'string' ? def.name.trim() : '';
  return n || id || 'Allegiant 2026 Freestyle';
}

// ---------------------------------------------------------------- venues (places, not levels)

/**
 * VENUES — the picker lists PLACES, the mode picks the level.
 *
 * `index.json` lists physical LEVELS, and one place is often two of them: Allegiant 2026 ships
 * `allegiant2026` (freestyle) + `allegiant-2026-racing` (racing), World Finals 25 / Atlanta 2009 /
 * Detroit 2022 the same way. Listing those as separate rows made the picker a wall of "… Freestyle"
 * / "… Racing" pairs and asked the player the wrong question (which build?) instead of the one
 * they care about (where?). A TrackVenue is one place:
 *
 *   { key, name, tier, freestyle?, racing?, skills?, levels[] }
 *
 * `freestyle` / `racing` / `skills` are the track IDs to LOAD for that mode:
 *   - `racing` is the venue's racing build when it has one, and the freestyle build itself when
 *     that build ships its own authored racing.json (las-vegas-fs-mania) — so "does this place
 *     race, and on what?" is one lookup. Which level the RACE pill actually LOADS is
 *     `venueRaceLevel()`: it only ever names a build with an authored course, and it prefers the
 *     place's own racing build over a legacy racing.json inside the freestyle build;
 *   - `freestyle` is the level a venue loads by default (picking a place never decides the mode).
 *
 * HOW A VENUE KEY IS FOUND (deterministic, in this order):
 *   1. the row's own `venue` field (tools/import_track.py writes it);
 *   2. a legacy id alias (`allegiant2026` is the same place as `allegiant-2026-racing`);
 *   3. the row id with its mode suffix stripped: `-freestyle`, `-racing`, `-skills`, `-race`,
 *      `-fs-mania`, `-fs`, and a trailing `-custom` left behind by `-custom-skills`.
 * HOW THE TIER IS FOUND (deterministic, in this order):
 *   1. the row's own `tier` field (tools/import_track.py writes it — always wins);
 *   2. the place is named "World Finals …" or carries the `wf` token (Glendale WF) → world-finals;
 *   3. the place is one of the LARGE STADIUMS by name (`STADIUM_NAME_RE`: Allegiant, Las Vegas,
 *      Atlanta 2009 / 2025, Detroit, … any "stadium" / "dome" / "speedway") → stadium;
 *   4. the dirt footprint is stadium-sized on its own — longest side ≥ 200 m or area ≥ 15 000 m²
 *      → stadium;
 *   5. otherwise → arena.
 * Rule 3 exists because a footprint CANNOT tell the two apart: Allegiant's dirt is 80 × 130 m and
 * the imported WMT Fargo arena is 130 m across, so a threshold that made Allegiant a stadium put
 * an arena floor beside it. Unknown imports below a full stadium footprint land in SMALL ARENAS,
 * and an explicit `tier` overrides every one of these rules.
 */
export type TrackTier = 'world-finals' | 'stadium' | 'arena';
export type TrackMode = 'freestyle' | 'racing' | 'skills';

/** The picker's group order, top to bottom. */
export const TIER_ORDER: readonly TrackTier[] = ['world-finals', 'stadium', 'arena'];
/** Group headers as the player reads them. */
export const TIER_LABEL: Record<TrackTier, string> = {
  'world-finals': 'World Finals',
  stadium: 'Large Stadiums',
  arena: 'Small Arenas',
};

/** The places that ARE large stadiums by name (their footprints are arena-sized — see above). */
const STADIUM_NAME_RE = new RegExp(
  '\\b(?:stadium|speedway|dome|superdome|coliseum)\\b'
  + '|allegiant|\\bvegas\\b|atlanta 2009|atlanta 25|atlanta 2025|detroit',
);

/** A dirt footprint big enough to read as a stadium with no name or field to go on. */
export const STADIUM_MIN_SPAN = 200;
export const STADIUM_MIN_AREA = 15000;

export interface TrackVenue {
  /** Stable, storage-safe place id (`mj-venue-id`). */
  key: string;
  /** What the picker prints: 'Allegiant 2026', 'World Finals 25', … */
  name: string;
  tier: TrackTier;
  /** The level to load for freestyle (the venue's default load). */
  freestyle?: string;
  /** The level to load for racing (=== freestyle when that build ships racing.json). */
  racing?: string;
  /** The level to load for a 2-Wheel Skills run, when the place has one. */
  skills?: string;
  /** The index rows behind the place (freestyle, racing, skills). */
  levels: TrackIndexRow[];
}

function slug(s: unknown): string {
  return String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Ids whose place key is not `<key>-<mode>` (the shipped Allegiant pair). */
const VENUE_ALIAS: Record<string, string> = {
  allegiant2026: 'allegiant-2026',
  'allegiant-2026': 'allegiant-2026',
};

const MODE_SUFFIXES = ['-freestyle', '-racing', '-skills', '-fs-mania', '-race', '-fs'];

/** The place a row belongs to (see the VENUES note: explicit field, alias, then suffix strip). */
export function venueKeyFor(row: TrackIndexRow): string {
  const explicit = slug(row.venue);
  if (explicit) return explicit;
  let id = slug(row.id);
  const alias = VENUE_ALIAS[id];
  if (alias) return alias;
  for (let i = 0; i < 4; i++) {
    const hit = MODE_SUFFIXES.find((suf) => id.endsWith(suf) && id.length > suf.length);
    if (!hit) break;
    id = id.slice(0, -hit.length);
  }
  // 'glendale-wf-custom-skills' → 'glendale-wf-custom' → 'glendale-wf'
  if (id.endsWith('-custom') && id.length > '-custom'.length) id = id.slice(0, -'-custom'.length);
  return id || slug(row.id);
}

/** Which discipline a level is the physical build of (explicit field, else the id/name suffix). */
export function modeForRow(row: TrackIndexRow): TrackMode {
  if (row.mode === 'freestyle' || row.mode === 'racing' || row.mode === 'skills') return row.mode;
  const id = String(row.id || '').toLowerCase();
  const name = String(row.name || '').toLowerCase();
  if (id.endsWith('-racing') || id.endsWith('-race') || /\bracing\s*$/.test(name)) return 'racing';
  if (id.endsWith('-skills') || /\bskills\s*$/.test(name)) return 'skills';
  if (id.endsWith('-freestyle') || id.includes('-fs-mania') || id.endsWith('-fs')
    || /\bfreestyle\b/.test(name)) return 'freestyle';
  // the shipped default (`allegiant2026`) and any unsuffixed single-mode level is a freestyle arena
  return 'freestyle';
}

const VENUE_NAME_TAIL = /\s+(?:freestyle\s+mania|freestyle|racing|skills|custom\s+skills)\s*$/i;

/** The place name shown in the picker: `venueName`, else the row name minus its mode words. */
export function venueDisplayName(key: string, rows: TrackIndexRow[]): string {
  const explicit = rows.map((r) => String(r.venueName || '').trim()).find((n) => n.length > 0);
  if (explicit) return explicit;
  // the freestyle build names the place best — a racing build is the same words plus 'Racing'
  const pick = rows.find((r) => modeForRow(r) === 'freestyle') || rows[0];
  let s = String(pick?.name || '').trim();
  for (let i = 0; i < 3 && VENUE_NAME_TAIL.test(s); i++) s = s.replace(VENUE_NAME_TAIL, '').trim();
  s = s.replace(/^mj\s+/i, '').trim();          // 'MJ Detroit 2022' → 'Detroit 2022'
  if (s) return s;
  return key.split('-').filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') || key;
}

/** Longest side of a dirt footprint, in metres (0 when the row has no usable bounds). */
export function dirtSpan(b: TrackBounds | undefined): number {
  if (!b) return 0;
  const w = Number(b.maxX) - Number(b.minX), d = Number(b.maxZ) - Number(b.minZ);
  if (!Number.isFinite(w) || !Number.isFinite(d) || w <= 0 || d <= 0) return 0;
  return Math.max(w, d);
}

/** Dirt footprint area, in square metres (0 when the row has no usable bounds). */
export function dirtArea(b: TrackBounds | undefined): number {
  if (!b) return 0;
  const w = Number(b.maxX) - Number(b.minX), d = Number(b.maxZ) - Number(b.minZ);
  if (!Number.isFinite(w) || !Number.isFinite(d) || w <= 0 || d <= 0) return 0;
  return w * d;
}

/** Which group a place belongs to (see the VENUES note for the rule and its order). */
export function venueTier(key: string, name: string, rows: TrackIndexRow[]): TrackTier {
  const explicit = rows.map((r) => r.tier)
    .find((t): t is TrackTier => t === 'world-finals' || t === 'stadium' || t === 'arena');
  if (explicit) return explicit;
  const hay = `${key} ${name}`.toLowerCase().replace(/[-_]+/g, ' ');
  if (/\bworld finals\b/.test(hay) || /\bwf\b/.test(hay)) return 'world-finals';
  if (STADIUM_NAME_RE.test(hay)) return 'stadium';
  let span = 0, area = 0;
  for (const r of rows) { span = Math.max(span, dirtSpan(r.bounds)); area = Math.max(area, dirtArea(r.bounds)); }
  if (span >= STADIUM_MIN_SPAN || area >= STADIUM_MIN_AREA) return 'stadium';
  return 'arena';
}

/**
 * Group index rows into places. Deterministic: venues come out in display order (tier top to
 * bottom, then a venue literally named "World Finals …" first inside its tier, then by name), and
 * `levels` is sorted by id so nothing depends on the order tools/import_track.py wrote the file in.
 */
export function buildVenues(rows: TrackIndexRow[]): TrackVenue[] {
  const groups = new Map<string, TrackIndexRow[]>();
  for (const r of rows) {
    if (!r || !r.id) continue;
    const k = venueKeyFor(r);
    const list = groups.get(k);
    if (list) list.push(r); else groups.set(k, [r]);
  }
  const out: TrackVenue[] = [];
  for (const [key, list] of groups) {
    const levels = list.slice().sort((a, b) => a.id.localeCompare(b.id));
    const v: TrackVenue = { key, name: '', tier: 'arena', levels };
    for (const r of levels) {
      const m = modeForRow(r);
      if (m === 'freestyle' && !v.freestyle) v.freestyle = r.id;
      else if (m === 'racing' && !v.racing) v.racing = r.id;
      else if (m === 'skills' && !v.skills) v.skills = r.id;
    }
    // A freestyle build that ships its own authored racing.json races where it stands.
    if (!v.racing) {
      const canRace = levels.find((r) => r.racing === true);
      if (canRace) v.racing = canRace.id;
    }
    // Every place can be freestyled on; a skills-only or racing-only place falls back to its build.
    if (!v.freestyle) v.freestyle = v.skills || v.racing || levels[0]?.id;
    v.name = venueDisplayName(key, levels);
    v.tier = venueTier(key, v.name, levels);
    out.push(v);
  }
  out.sort((a, b) => {
    const t = TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier);
    if (t !== 0) return t;
    const aw = /^world finals\b/i.test(a.name) ? 0 : 1;
    const bw = /^world finals\b/i.test(b.name) ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
  });
  return out;
}

/** The place a track id belongs to, or null when the id is unknown. */
export function venueForTrack(venues: TrackVenue[], trackId: string): TrackVenue | null {
  if (!trackId) return null;
  return venues.find((v) => v.levels.some((r) => r.id === trackId)) ?? null;
}

/** The level a venue loads when it is picked: freestyle first — the mode decides the rest. */
export function venueDefaultLevel(v: TrackVenue): string {
  return v.freestyle || v.skills || v.racing || v.levels[0]?.id || '';
}

/** The index row behind one of a venue's levels (undefined when the id is not part of it). */
export function venueLevelRow(v: TrackVenue | null | undefined, id: string): TrackIndexRow | undefined {
  if (!v || !id) return undefined;
  return v.levels.find((r) => r.id === id);
}

/**
 * THE LEVEL RACE MUST LOAD for a place, given the level the page is on RIGHT NOW ('' = the place
 * cannot race at all). One answer for both readers — the pill's enable (`src/main.ts`) and the
 * switch behind it (`src/trackPicker.ts`) — so they can never disagree about what RACE means:
 *
 *   1. the place's own RACING build, when it is another level and that build ships an AUTHORED
 *      course (`racing: true` in the index);
 *   2. the level already loaded, when that build ships racing.json (Las Vegas races in place);
 *   3. '' — nothing on this place has a course, so the pill stays disabled and prints why.
 *
 * Rule 1 OUTRANKS rule 2. `atlanta-25-freestyle` still carries the old drag-strip racing.json it
 * was imported with, and that legacy sprint must never outrank the place's authored 354 m racing
 * course (`atlanta-2025-racing`): a build that CAN race where it stands is not the same thing as
 * the build the place RACES ON.
 */
export function venueRaceLevel(v: TrackVenue | null | undefined, here: string): string {
  if (!v) return '';
  const hasCourse = (id: string): boolean => !!id && venueLevelRow(v, id)?.racing === true;
  if (v.racing && v.racing !== here && hasCourse(v.racing)) return v.racing;
  return hasCourse(here) ? here : '';
}

// ---------------------------------------------------------------- the chosen place (localStorage)

/** localStorage key: the place the player picked (the level lives in `mj-track-id`). */
export const VENUE_ID_KEY = 'mj-venue-id';

/** The place the player picked, or ''. Never invents a key. */
export function selectedVenueKey(): string {
  const s = store();
  const raw = s ? s.getItem(VENUE_ID_KEY) : null;
  return raw && /^[a-z0-9][a-z0-9._-]*$/i.test(raw) ? raw : '';
}

/** Remember the place without reloading (the picker reloads onto its level). */
export function setSelectedVenueKey(key: string): void {
  const s = store();
  const k = slug(key);
  if (s && k) s.setItem(VENUE_ID_KEY, k);
}

// ---------------------------------------------------------------- RACE-arm flag (sessionStorage)

/**
 * Pressing RACE on a venue whose freestyle build has no authored racing.json switches to the
 * venue's racing build (`selectTrack` → reload). This one-shot flag is what makes the page come
 * back with the RACE pill ARMED instead of in freestyle: the picker writes it just before the
 * reload, the boot consumes it once the tracks index proves the level can race. It is per-tab,
 * consumed on every boot that sees it (a stale flag can never arm a later boot), and the career
 * drops it — a career track switch owns its own boot.
 */
export const RACE_ARM_KEY = 'mj-race-arm';

let raceArmMemory = false;

/** Ask the next boot to arm the RACE pill (the picker calls this right before a RACE switch). */
export function armRaceOnNextBoot(): void {
  raceArmMemory = true;
  const s = session();
  try { if (s) s.setItem(RACE_ARM_KEY, '1'); } catch { /* ignore */ }
}

/** Read the flag WITHOUT consuming it. */
export function raceArmed(): boolean {
  const s = session();
  try { if (s && s.getItem(RACE_ARM_KEY) === '1') return true; } catch { /* ignore */ }
  return raceArmMemory;
}

/** Read and clear the flag — one boot, one arm. */
export function consumeRaceArm(): boolean {
  const on = raceArmed();
  clearRaceArm();
  return on;
}

/** Forget the flag (a fresh place pick lands in freestyle; the mode pill decides after that). */
export function clearRaceArm(): void {
  raceArmMemory = false;
  const s = session();
  try { if (s) s.removeItem(RACE_ARM_KEY); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- free-arm flag (sessionStorage)

/**
 * The MIRROR of the RACE arm, for the OTHER direction. A layout locked to its own discipline
 * (`levelLockFor` — an index row whose `mode` is 'racing' or 'skills') cannot host the menu's
 * other modes, so the menu prints why and offers ONE switch back to the place's FREESTYLE build.
 * That switch is the same reload as the RACE arm (`selectTrack`), and this one-shot flag is what
 * makes the reloaded page come back on EVENT — the free-play mode — instead of whatever the last
 * page was left in. Per-tab, consumed on every boot that sees it, and dropped by the career
 * exactly like the RACE arm (a career track switch owns its own boot and picks its own mode).
 */
export const FREE_ARM_KEY = 'mj-free-arm';

let freeArmMemory = false;

/** Ask the next boot to land on EVENT / freestyle (the picker writes this before a switch). */
export function armFreeOnNextBoot(): void {
  freeArmMemory = true;
  const s = session();
  try { if (s) s.setItem(FREE_ARM_KEY, '1'); } catch { /* ignore */ }
}

/** Read the flag WITHOUT consuming it. */
export function freeArmed(): boolean {
  const s = session();
  try { if (s && s.getItem(FREE_ARM_KEY) === '1') return true; } catch { /* ignore */ }
  return freeArmMemory;
}

/** Read and clear the flag — one boot, one arm. */
export function consumeFreeArm(): boolean {
  const on = freeArmed();
  clearFreeArm();
  return on;
}

/** Forget the flag (a fresh place pick lands in freestyle on its own). */
export function clearFreeArm(): void {
  freeArmMemory = false;
  const s = session();
  try { if (s) s.removeItem(FREE_ARM_KEY); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- what a LAYOUT can host

/** The free-play modes the menu offers: EVENT (judged freestyle), PRACTICE, RACE. */
export type FreePlayMode = 'event' | 'practice' | 'race';

/** The one-tap switch's label, printed on the menu and in the picker. */
export const SWITCH_TO_FREESTYLE_LABEL = 'SWITCH TO FREESTYLE LAYOUT';

/** The inline reason a locked layout prints next to its disabled mode pills. */
export const LOCK_WHY: Record<'racing' | 'skills', string> = {
  racing: 'This is the racing layout — RACE only. Switch to the freestyle layout to free-run.',
  skills: 'This is the skills layout — 2-Wheel Skills only. Switch to the freestyle layout to free-run.',
};

/**
 * WHAT ONE LAYOUT CAN HOST IN FREE PLAY. Derived from the index row's own `mode` — never from the
 * place, and never from what the same place ships on OTHER levels:
 *
 *   mode 'racing'  → RACE is the only mode.   EVENT + PRACTICE disabled, with the reason printed.
 *   mode 'skills'  → no free-play mode at all. EVENT + PRACTICE + RACE disabled, reason printed.
 *   mode 'freestyle' (or anything else) → every mode, exactly as shipped: `allow.race` only says
 *                    the LOCK does not block RACE — whether this build actually ships an authored
 *                    racing.json is still `row.racing` / `venueRaceLevel()` (main.ts's
 *                    `setRaceAvailable`), which is what a freestyle level has always used.
 *
 * A career competition is NEVER gated by this: the career resolves its own level per kind
 * (`career.trackFor(kind)` → `careerCompLevel()` in main.ts) and starts it through its own hook,
 * never through the menu's mode pills. This lock is the MENU's rule for free play only.
 */
export interface LevelLock {
  /** The level this was computed for. */
  level: string;
  /** The discipline this build IS (the row's `mode`; 'freestyle' when there is no row). */
  mode: TrackMode;
  /** True when the layout is locked to its own discipline in free play. */
  locked: boolean;
  /** Per free-play mode: may the menu offer it on this layout? */
  allow: Record<FreePlayMode, boolean>;
  /** The inline reason, '' when nothing is blocked. */
  why: string;
  /** The place's FREESTYLE level the one-tap switch loads ('' when there is none to switch to). */
  switchTo: string;
  /** The place's key (`mj-venue-id`), '' when the level belongs to no known place. */
  venueKey: string;
  /** What the switch button reads. */
  switchLabel: string;
}

const ALLOW_ALL: Record<FreePlayMode, boolean> = { event: true, practice: true, race: true };

/** A permissive lock: nothing is blocked. The answer for a level with no index row yet. */
export function openLevelLock(level: string): LevelLock {
  return {
    level, mode: 'freestyle', locked: false, allow: { ...ALLOW_ALL },
    why: '', switchTo: '', venueKey: '', switchLabel: '',
  };
}

/**
 * The lock for one level, from the tracks index.
 *
 * `switchTo` is the place's FREESTYLE build — and it is only offered when that build really is a
 * freestyle level (a place whose only build is the locked one would otherwise reload onto itself).
 */
export function levelLockFor(levelId: string, rows: TrackIndexRow[]): LevelLock {
  const id = String(levelId || '');
  const row = rows.find((r) => r.id === id);
  if (!row) return openLevelLock(id);
  const mode = modeForRow(row);
  if (mode !== 'racing' && mode !== 'skills') return { ...openLevelLock(id), mode };
  const venues = buildVenues(rows);
  const v = venueForTrack(venues, id);
  const freeId = v ? venueDefaultLevel(v) : '';
  const freeRow = freeId ? rows.find((r) => r.id === freeId) : undefined;
  const switchTo = (freeRow && freeId !== id && modeForRow(freeRow) === 'freestyle') ? freeId : '';
  const allow: Record<FreePlayMode, boolean> = (() => {
    if (mode === 'racing') return { event: false, practice: false, race: true };
    return { event: false, practice: false, race: false };   // skills: no free-play mode at all
  })();
  return {
    level: id, mode, locked: true, allow, why: LOCK_WHY[mode],
    switchTo, venueKey: v ? v.key : '', switchLabel: switchTo ? SWITCH_TO_FREESTYLE_LABEL : '',
  };
}

/** The level THIS PAGE was built on: main.ts publishes `__MJ.track.id`; the stored choice is the
 *  fallback for a page that has not published it yet. */
export function loadedLevelId(): string {
  try {
    const live = (globalThis as any).__MJ?.track?.id;
    if (typeof live === 'string' && live) return live;
  } catch { /* no handle yet */ }
  return selectedTrackId();
}

/**
 * THE ONE-TAP SWITCH BACK TO FREESTYLE: remember the place, drop the RACE arm, arm the free arm
 * and reload onto the place's freestyle build. Returns the level it is loading, or '' when there
 * is nothing to switch to (the button is hidden then, so this is only a guard).
 */
export function switchToFreestyleLayout(lock: LevelLock | null | undefined): string {
  if (!lock || !lock.switchTo) return '';
  if (lock.venueKey) setSelectedVenueKey(lock.venueKey);
  clearRaceArm();
  armFreeOnNextBoot();
  selectTrack(lock.switchTo);
  return lock.switchTo;
}

// ---------------------------------------------------------------- urls

export function trackBase(id: string): string { return `./assets/tracks/${id}`; }
export function trackUrl(id: string, file: string): string { return `${trackBase(id)}/${file}`; }
export function terrainUrl(id: string): string { return trackUrl(id, 'terrain.json'); }
export function propsUrl(id: string): string { return trackUrl(id, 'props.json'); }
export function vehiclesUrl(id: string): string { return trackUrl(id, 'vehicles.json'); }
export function decalsUrl(id: string): string { return trackUrl(id, 'decals.json'); }
export function metaUrl(id: string): string { return trackUrl(id, 'meta.json'); }

// ---------------------------------------------------------------- fetching

async function readJson(url: string, timeoutMs = 10000): Promise<any | null> {
  // A stalled request must not hang the caller: the picker's list and the boot's meta.json both
  // go through here, and "the tracks button does nothing" is exactly a fetch that never settles.
  let timer: any = 0;
  let ctrl: AbortController | null = null;
  try {
    let signal: AbortSignal | undefined;
    if (typeof AbortController !== 'undefined') {
      ctrl = new AbortController();
      signal = ctrl.signal;
      timer = setTimeout(() => { try { ctrl!.abort(); } catch { /* ignore */ } }, timeoutMs);
    }
    const res = await fetch(url, { cache: 'no-cache', signal });
    if (!res.ok) return null;
    // the dev server answers a 404 with index.html, so the body has to prove it is JSON
    if (!(res.headers.get('content-type') || '').includes('json')) return null;
    return await res.json();
  } catch { return null; } finally { if (timer) clearTimeout(timer); }
}

let indexPromise: Promise<TrackIndexRow[]> | null = null;

/** `assets/tracks/index.json`, cached for the page's lifetime. */
export function loadTrackIndex(force = false): Promise<TrackIndexRow[]> {
  if (!indexPromise || force) {
    indexPromise = readJson(TRACKS_INDEX_URL).then((json) => {
      const rows = Array.isArray(json) ? json : (Array.isArray(json?.tracks) ? json.tracks : []);
      return rows
        .filter((r: any) => r && typeof r.id === 'string' && r.id)
        .map((r: any) => ({
          id: String(r.id), name: String(r.name || r.id), date: r.date ? String(r.date) : undefined,
          bounds: r.bounds, source: r.source ? String(r.source) : undefined,
          racing: r.racing === true,          // authored racing.json present -> RACE allowed
          // The venue fields are OPTIONAL: tools/import_track.py writes them, and everything
          // degrades to the derived values in buildVenues()/venueTier() when it has not.
          venue: r.venue ? String(r.venue) : undefined,
          tier: r.tier === 'world-finals' || r.tier === 'stadium' || r.tier === 'arena'
            ? (r.tier as TrackTier) : undefined,
          mode: r.mode === 'freestyle' || r.mode === 'racing' || r.mode === 'skills'
            ? (r.mode as TrackMode) : undefined,
          venueName: r.venueName ? String(r.venueName) : undefined,
        })) as TrackIndexRow[];
    });
  }
  return indexPromise;
}

/** The track list, falling back to the default track when the index is missing. */
export async function listTracks(): Promise<TrackIndexRow[]> {
  const rows = await loadTrackIndex();
  return rows.length ? rows : [{ id: DEFAULT_TRACK_ID, name: 'Allegiant 2026 Freestyle' }];
}

const defCache = new Map<string, Promise<TrackDef | null>>();

/**
 * meta.json -> the grid the arena has to allocate. Falls back to the shipped Allegiant shape when
 * the file is missing or malformed, which is exactly what the arena did before tracks were pluggable.
 */
export function loadTrackDef(id: string): Promise<TrackDef | null> {
  const hit = defCache.get(id);
  if (hit) return hit;
  const p = (async (): Promise<TrackDef | null> => {
    const meta = await readJson(metaUrl(id));
    const b = meta && (meta.bounds as TrackBounds | undefined);
    const cols = Number(meta?.cols), rows = Number(meta?.rows);
    const cell = Number(meta?.cell ?? meta?.cellX);
    const fallback = id === DEFAULT_TRACK_ID ? DEFAULT_TRACK_SHAPE : null;
    if (!meta || !(cols > 1 && rows > 1) || !(cell > 0)) {
      if (!fallback) return null;
      return {
        id, name: meta?.name || 'Allegiant 2026 Freestyle',
        cols: fallback.cols, rows: fallback.rows,
        cellX: fallback.cellX, cellZ: fallback.cellZ,
        originX: fallback.originX, originZ: fallback.originZ,
      };
    }
    const originX = Number.isFinite(Number(b?.minX)) ? Number(b!.minX)
      : (Number.isFinite(Number(meta.originX)) ? Number(meta.originX) : DEFAULT_TRACK_SHAPE.originX);
    const originZ = Number.isFinite(Number(b?.minZ)) ? Number(b!.minZ)
      : (Number.isFinite(Number(meta.originZ)) ? Number(meta.originZ) : DEFAULT_TRACK_SHAPE.originZ);
    const sp = meta.spawn;
    const spawn = sp && Number.isFinite(Number(sp.x)) && Number.isFinite(Number(sp.z))
      ? { x: Number(sp.x), y: Number(sp.y) || 0, z: Number(sp.z) } : undefined;
    // the generated stadium's fit (tools/import_track.py writes it; sanity-checked, never trusted
    // blindly — a malformed block just means the arena falls back to the footprint bounds)
    const st = meta.stadium;
    const stadium: TrackStadium | undefined =
      st && Number.isFinite(Number(st.a)) && Number.isFinite(Number(st.b)) && Number(st.a) > 1 && Number(st.b) > 1
        ? {
            cx: Number.isFinite(Number(st.cx)) ? Number(st.cx) : originX,
            cz: Number.isFinite(Number(st.cz)) ? Number(st.cz) : originZ,
            a: Number(st.a), b: Number(st.b),
            n: Number.isFinite(Number(st.n)) && Number(st.n) >= 2 ? Number(st.n) : 4,
            margin: Number.isFinite(Number(st.margin)) ? Number(st.margin) : 2.5,
            edge: Array.isArray(st.edge)
              ? st.edge.map((v: any) => Number(v)).filter((v: number) => Number.isFinite(v) && v >= 0)
              : [],
          }
        : undefined;
    return {
      id, name: String(meta.name || id),
      cols, rows,
      cellX: cell, cellZ: Number(meta.cellZ) > 0 ? Number(meta.cellZ) : cell,
      originX, originZ, spawn, stadium,
      // THE DIRT FOOTPRINT. It was already readable from every field of this def by arithmetic
      // (originX/originZ + cols/cellX), but the RII (src/rii.ts) needs the rectangle the importer
      // wrote, not one rebuilt from the grid, so it rides along here.
      bounds: b,
      floorElevation: Number.isFinite(Number(meta.floorElevation)) ? Number(meta.floorElevation) : undefined,
      counts: meta.counts,
      source: { zip: meta.sourceZip, level: meta.sourceLevel },
    };
  })();
  defCache.set(id, p);
  return p;
}

// ---------------------------------------------------------------- the terrain grid

/**
 * Shape `grid` to the track BEFORE the dirt mesh is allocated: buildDirt() sizes every buffer
 * from grid.cols / grid.rows / grid.cellX / grid.cellZ / grid.originX / grid.originZ at call
 * time, so this has to run first and must never resize the grid afterwards.
 */
export function applyTrackShape(grid: TerrainGrid, def: TrackDef | null | undefined): void {
  if (!def) return;
  if (!(def.cols > 1 && def.rows > 1)) return;
  grid.cols = def.cols;
  grid.rows = def.rows;
  grid.cellX = def.cellX;
  grid.cellZ = def.cellZ;
  grid.originX = def.originX;
  grid.originZ = def.originZ;
  if (grid.heights.length !== def.cols * def.rows) {
    grid.heights = new Float32Array(def.cols * def.rows);
  } else {
    grid.heights.fill(0);
  }
  grid.loaded = false;
}

interface WireTerrain {
  cols: number; rows: number; cellX: number; cellZ: number;
  originX: number; originZ: number; heights: ArrayLike<number>;
}

/** Copy `src` onto `g`: identity when the shapes match, bilinear resample otherwise (edges clamp). */
export function blitTerrain(g: TerrainGrid, src: WireTerrain): void {
  const same = src.cols === g.cols && src.rows === g.rows && src.cellX === g.cellX
    && src.cellZ === g.cellZ && src.originX === g.originX && src.originZ === g.originZ;
  const sh = src.heights;
  if (same) {
    for (let k = 0; k < g.heights.length; k++) {
      const v = Number(sh[k]);
      g.heights[k] = Number.isFinite(v) ? v : 0;
    }
    return;
  }
  for (let j = 0; j < g.rows; j++) {
    for (let i = 0; i < g.cols; i++) {
      const x = g.originX + i * g.cellX, z = g.originZ + j * g.cellZ;
      const fx = Math.max(0, Math.min(src.cols - 1, (x - src.originX) / src.cellX));
      const fz = Math.max(0, Math.min(src.rows - 1, (z - src.originZ) / src.cellZ));
      const i0 = Math.floor(fx), j0 = Math.floor(fz);
      const i1 = Math.min(src.cols - 1, i0 + 1), j1 = Math.min(src.rows - 1, j0 + 1);
      const tx = fx - i0, tz = fz - j0;
      const a = Number(sh[j0 * src.cols + i0]) || 0, b = Number(sh[j0 * src.cols + i1]) || 0;
      const c = Number(sh[j1 * src.cols + i0]) || 0, d = Number(sh[j1 * src.cols + i1]) || 0;
      g.heights[j * g.cols + i] = (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
    }
  }
}

/**
 * Fetch this track's terrain.json and load it into the grid the arena already allocated.
 * Guarded like the old loadTerrain(): a missing file, an HTML 404 or a malformed payload leaves
 * the grid flat and resolves false, so the arena degrades to a flat floor instead of failing to boot.
 */
export async function loadTrackTerrain(grid: TerrainGrid, id: string): Promise<{ ok: boolean; url: string }> {
  const url = terrainUrl(id);
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return { ok: false, url };
    if (!(res.headers.get('content-type') || '').includes('json')) return { ok: false, url };
    const json: any = await res.json();
    if (!json || !json.heights || typeof json.heights.length !== 'number') return { ok: false, url };
    const cols = Number(json.cols), rows = Number(json.rows);
    if (!(cols > 1 && rows > 1) || json.heights.length < cols * rows) return { ok: false, url };
    const heights = json.heights instanceof Float32Array
      ? json.heights
      : Float32Array.from(json.heights as number[], (v) => (Number.isFinite(v) ? v : 0));
    blitTerrain(grid, {
      cols, rows,
      cellX: Number(json.cellX) || grid.cellX,
      cellZ: Number(json.cellZ) || grid.cellZ,
      originX: Number.isFinite(json.originX) ? Number(json.originX) : grid.originX,
      originZ: Number.isFinite(json.originZ) ? Number(json.originZ) : grid.originZ,
      heights,
    });
    grid.loaded = true;
    return { ok: true, url };
  } catch (err) {
    console.warn('[track] could not read', url, err);
    return { ok: false, url };
  }
}
