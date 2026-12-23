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
