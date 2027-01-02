import * as THREE from 'three';
import { LAYER_NON_MOVING, PhysicsCtx } from './physics';
import type { Materials } from './assets';

// ---------------------------------------------------------------- terrain data ----
//
// The real Allegiant 2026 freestyle terrain, as shipped in public/assets/track/terrain.json:
// a 161 x 261 grid of 0.5 m cells over x -40..40, z -64..66. `heights[j * cols + i]` is metres
// above the stadium floor at world (originX + i * cellX, originZ + j * cellZ).
//
// The stadium floor itself is y 0; the dirt is ~0.07 m thick over most of the bowl, the central
// freestyle platform sits at ~1.45 m, the north/south banks and the twelve ramps rise to 3.405 m.

export interface TerrainGrid {
  cols: number;
  rows: number;
  cellX: number;
  cellZ: number;
  originX: number;
  originZ: number;
  /** metres above the stadium floor, row-major: heights[j * cols + i]. */
  heights: Float32Array;
  /** true once terrain.json has been fetched and copied in. */
  loaded: boolean;
}

export const TERRAIN_URL = './assets/track/terrain.json';

/**
 * Jolt friction of the static terrain body (the height field the wheels actually roll on).
 *
 * THIS IS HALF OF EVERY μ THE TRUCK HAS. Jolt combines the wheel's friction-curve value with the
 * body it touches as sqrt(wheel x body), and the height field was created with no mFriction at
 * all — so it carried Jolt's default 0.20 and every grip number in truck.ts arrived on the ground
 * divided by ~2.2: a tire curve of 2.32/2.016 (long/lat) produced 0.68/0.635 μ, i.e. the "the
 * friction when sliding is still wayyy too low" report. The tires were not the limit; the ground
 * was, and no amount of GRIP_SCALE could get more than sqrt(0.20 x anything) out of it cheaply
 * (a μ of 1.0 on the dirt needs a tire curve of 5.0 if the ground only gives 0.2).
 *
 * 1.0 = the dirt is no longer the limiting surface: the tires are. With it, GRIP_SCALE 1.0 in
 * truck.ts gives effective μ_long 1.20 (peak at 6 % slip) and μ_lat 1.12 (peak at 5 deg) — a
 * realistic dirt figure and 1.77x / 1.77x the 0.68 / 0.635 the truck had on the 0.20 default.
 * Restitution stays 0: the ground is not a trampoline (the old value was already 0).
 */
export const TERRAIN_FRICTION = 1.0;

/** Restitution of the dirt body: the ground is not a trampoline. Every track gets the same value. */
export const TERRAIN_RESTITUTION = 0.0;

/** Grid shape of the shipped terrain. Hard-coded so the mesh can be allocated before the fetch. */
export const TERRAIN_DEFAULT = {
  cols: 161, rows: 261, cellX: 0.5, cellZ: 0.5, originX: -40, originZ: -64,
};

/** Fresh, flat (y = 0) grid to be filled by loadTerrain(). */
export function makeTerrainGrid(): TerrainGrid {
  const { cols, rows, cellX, cellZ, originX, originZ } = TERRAIN_DEFAULT;
  return { cols, rows, cellX, cellZ, originX, originZ, heights: new Float32Array(cols * rows), loaded: false };
}

export interface TerrainBounds { minX: number; maxX: number; minZ: number; maxZ: number; }

export function terrainBounds(g: TerrainGrid): TerrainBounds {
  return {
    minX: g.originX,
    maxX: g.originX + (g.cols - 1) * g.cellX,
    minZ: g.originZ,
    maxZ: g.originZ + (g.rows - 1) * g.cellZ,
  };
}

export function terrainMaxHeight(g: TerrainGrid): number {
  let m = 0;
  for (let k = 0; k < g.heights.length; k++) if (g.heights[k] > m) m = g.heights[k];
  return m;
}

/** Bilinear height at world (x, z). Outside the grid the edge value is clamped (the rim is flat). */
export function terrainHeightAt(g: TerrainGrid, x: number, z: number): number {
  const fx = (x - g.originX) / g.cellX;
  const fz = (z - g.originZ) / g.cellZ;
  const i0 = Math.max(0, Math.min(g.cols - 1, Math.floor(fx)));
  const j0 = Math.max(0, Math.min(g.rows - 1, Math.floor(fz)));
  const i1 = Math.min(g.cols - 1, i0 + 1);
  const j1 = Math.min(g.rows - 1, j0 + 1);
  const tx = Math.max(0, Math.min(1, fx - i0));
  const tz = Math.max(0, Math.min(1, fz - j0));
  const h = g.heights;
  const a = h[j0 * g.cols + i0], b = h[j0 * g.cols + i1];
  const c = h[j1 * g.cols + i0], d = h[j1 * g.cols + i1];
  return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
}

/** Local gradient magnitude (rise / run) — 0 is flat, 1 is 45 degrees. */
export function terrainSlopeAt(g: TerrainGrid, x: number, z: number): number {
  const d = Math.max(g.cellX, g.cellZ);
  const dx = (terrainHeightAt(g, x + d, z) - terrainHeightAt(g, x - d, z)) / (2 * d);
  const dz = (terrainHeightAt(g, x, z + d) - terrainHeightAt(g, x, z - d)) / (2 * d);
  return Math.hypot(dx, dz);
}

/** Lowest / highest terrain height under a square footprint (props seat on the low side). */
export function terrainFootprint(
  g: TerrainGrid, x: number, z: number, halfX: number, halfZ: number, n = 3,
): { min: number; max: number; centre: number } {
  let min = Infinity, max = -Infinity;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const px = x + (i / (n - 1) - 0.5) * 2 * halfX;
      const pz = z + (j / (n - 1) - 0.5) * 2 * halfZ;
      const h = terrainHeightAt(g, px, pz);
      if (h < min) min = h;
      if (h > max) max = h;
    }
  }
  return { min, max, centre: terrainHeightAt(g, x, z) };
}

/**
 * Height spread under the truck's footprint (metres, max - min). The wheels sit 1.52 m either
 * side of the chassis centre and 1.52 m along it, so a 3.2 m square is the contact patch that
 * decides whether the truck starts flat or rolls away on its own.
 */
export function spawnSpread(g: TerrainGrid, x: number, z: number, half = 1.6): number {
  const f = terrainFootprint(g, x, z, half, half, 3);
  return f.max - f.min;
}

export interface FlatSpawn {
  x: number;
  z: number;
  y: number;
  /** Spread under the footprint at the point returned (m). */
  spread: number;
  /** Spread at the authored point (m). */
  authoredSpread: number;
  /** How far the spawn moved from the authored point (m). */
  moved: number;
  /** True when the authored point was flat enough and was kept. */
  kept: boolean;
}

/**
 * The spawn pad: keep the authored point when the truck's whole footprint is flat there, and
 * otherwise walk outwards for the flattest ground within `radius`.
 *
 * The imported tracks take their spawn from the level's own ground evidence, which is a point on
 * the level floor and not necessarily a flat one: measured at the shipped spawn,
 * `allegiant-2026-racing` (6.5, 12.5) has 39 cm of relief under the 3.2 m footprint and
 * `world-finals-25-freestyle` (-11, -69.5) has 60 cm — the truck is released on a slope and
 * creeps off it before the player touches the throttle. Allegiant's (0, -12) measures 4 cm and is
 * inside the tolerance, so the tuned arena spawn is never moved.
 */
export function findFlatSpawn(
  g: TerrainGrid, x: number, z: number,
  opts: { tol?: number; radius?: number; step?: number; half?: number } = {},
): FlatSpawn {
  const tol = opts.tol ?? 0.05;
  const radius = opts.radius ?? 12;
  const step = opts.step ?? 0.5;
  const half = opts.half ?? 1.6;
  const authoredSpread = spawnSpread(g, x, z, half);
  const here: FlatSpawn = {
    x, z, y: terrainHeightAt(g, x, z), spread: authoredSpread,
    authoredSpread, moved: 0, kept: true,
  };
  if (authoredSpread <= tol) return here;

  const b = terrainBounds(g);
  let best: FlatSpawn | null = null;
  const n = Math.ceil(radius / step);
  for (let j = -n; j <= n; j++) {
    for (let i = -n; i <= n; i++) {
      const dx = i * step, dz = j * step;
      const dist = Math.hypot(dx, dz);
      if (dist > radius) continue;
      const px = x + dx, pz = z + dz;
      if (px < b.minX + 2 || px > b.maxX - 2 || pz < b.minZ + 2 || pz > b.maxZ - 2) continue;
      const sp = spawnSpread(g, px, pz, half);
      if (sp > tol) continue;
      // flattest wins; on a tie the closest to the authored point wins
      if (!best || sp < best.spread - 1e-6 || (Math.abs(sp - best.spread) <= 1e-6 && dist < best.moved)) {
        best = {
          x: px, z: pz, y: terrainHeightAt(g, px, pz), spread: sp,
          authoredSpread, moved: dist, kept: false,
        };
      }
    }
  }
  if (best) return best;
  // nothing under the tolerance: take the flattest point in range, and never move far
  for (let j = -n; j <= n; j++) {
    for (let i = -n; i <= n; i++) {
      const dx = i * step, dz = j * step;
      const dist = Math.hypot(dx, dz);
      if (dist > radius) continue;
      const px = x + dx, pz = z + dz;
      const sp = spawnSpread(g, px, pz, half);
      if (!best || sp < best.spread - 1e-6) {
        best = {
          x: px, z: pz, y: terrainHeightAt(g, px, pz), spread: sp,
          authoredSpread, moved: dist, kept: false,
        };
      }
    }
  }
  return best ?? here;
}

interface WireTerrain {
  cols: number; rows: number; cellX: number; cellZ: number;
  originX: number; originZ: number; heights: ArrayLike<number>;
}

/** Resample a source grid onto `g` (identity copy when the shapes match). */
function blitTerrain(g: TerrainGrid, src: WireTerrain): void {
  const same = src.cols === g.cols && src.rows === g.rows
    && src.cellX === g.cellX && src.cellZ === g.cellZ
    && src.originX === g.originX && src.originZ === g.originZ;
  const sh = src.heights;
  if (same) {
    for (let k = 0; k < g.heights.length; k++) g.heights[k] = sh[k] || 0;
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
      const a = sh[j0 * src.cols + i0], b = sh[j0 * src.cols + i1];
      const c = sh[j1 * src.cols + i0], d = sh[j1 * src.cols + i1];
      g.heights[j * g.cols + i] = (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
    }
  }
}

/**
 * Fetch terrain.json and copy its heights into `g`. Guarded: a missing file, a non-JSON answer
 * (the dev server replies to a 404 with index.html) or a malformed payload leaves `g` flat and
 * resolves false, so the arena degrades to the old flat floor instead of failing to boot.
 */
export async function loadTerrain(g: TerrainGrid): Promise<boolean> {
  try {
    const res = await fetch(TERRAIN_URL, { cache: 'no-cache' });
    if (!res.ok) return false;
    if (!(res.headers.get('content-type') || '').includes('json')) return false;
    const json: any = await res.json();
    if (!json || !json.heights || typeof json.heights.length !== 'number') return false;
    const cols = Number(json.cols), rows = Number(json.rows);
    if (!(cols > 1 && rows > 1) || json.heights.length < cols * rows) return false;
    const heights = json.heights instanceof Float32Array
      ? json.heights
      : Float32Array.from(json.heights as number[], (v) => (Number.isFinite(v) ? v : 0));
    blitTerrain(g, {
      cols, rows,
      cellX: Number(json.cellX) || g.cellX,
      cellZ: Number(json.cellZ) || g.cellZ,
      originX: Number.isFinite(json.originX) ? Number(json.originX) : g.originX,
      originZ: Number.isFinite(json.originZ) ? Number(json.originZ) : g.originZ,
      heights,
    });
    g.loaded = true;
    return true;
  } catch (err) {
    console.warn('[terrain] terrain.json unavailable, keeping the flat floor', err);
    return false;
  }
}

// ---------------------------------------------------------------- Jolt collider ----
//
// HeightFieldShape conventions, measured against jolt-physics 1.1.2 (probed in node: the shape is
// SQUARE, its sample count is round-tripped up to a multiple of
// mBlockSize, and it spans (sampleCountRounded - 1) * mScale from mOffset in +x / +z. Samples are
// row-major with x fastest: mHeightSamples[j * sampleCount + i] is the height at
// mOffset + (i * mScale.x, height * mScale.y, j * mScale.z).
//
// The real grid is 161 x 261, so it is padded to a 262 x 262 square that is centred in x (the
// leftover columns carry height 0, which is exactly the height of the terrain rim) and sits on
// the terrain's own z range. mBitsPerSample 16 keeps the sample error at ~5e-5 m, i.e. the
// collider matches the mesh to well under a millimetre.

export interface TerrainCollider {
  kind: 'heightfield' | 'none';
  /** samples per axis of the square Jolt shape. */
  sampleCount: number;
  body: any;
  shape: any;
  /** world-space origin of sample (0, 0) and the span of the square. */
  offsetX: number;
  offsetZ: number;
  spanX: number;
  spanZ: number;
  /** Empty square samples on the low side of each axis (the data sits at padI .. padI+cols-1). */
  padI: number;
  padJ: number;
  /** The grid this collider was built from, and its friction / restitution. */
  cols: number;
  rows: number;
  cellX: number;
  cellZ: number;
  friction: number;
  restitution: number;
  /** True when every sample of the grid landed inside the square (the whole dirt has a floor). */
  covers: boolean;
}

/**
 * Where the grid's samples sit inside the square Jolt height field.
 *
 * Jolt's HeightFieldShape is SQUARE: mSampleCount is one number, rounded up to a multiple of
 * mBlockSize, and it spans (N - 1) * mScale from mOffset along +x and +z. Our grid is not
 * square (Allegiant is 161 x 261, World Finals 25 is 330 x 165, Glendale is 356 x 147), so the
 * data has to be placed INSIDE the square with padding on the two short sides.
 *
 * This used to pad x only (`padI = ceil((cols-1)/2)`, `padJ = 0`), which is correct for a grid
 * that is taller than it is wide (Allegiant) and silently WRONG for a grid that is wider than
 * tall: at cols = 330 with N = 330 the data columns are written to square columns 165 .. 494 and
 * everything past column 329 falls off the end. Measured on the shipped imports:
 *
 *   world-finals-25-freestyle  330 x 165 -> 165 of 330 columns survived (50 %)
 *   world-finals-25-racing     318 x 155 -> 159 of 318 columns survived (50 %)
 *   glendale-wf-custom-skills  356 x 147 -> 178 of 356 columns survived (50 %)
 *
 * i.e. HALF OF THE DIRT HAD NO COLLIDER AT ALL. The truck drove off the height field onto the
 * flat y 0 safety box (friction 0.20, the Jolt default) while the drawn dirt rose up to 12.9 m
 * above it: the tyres went under the track and every surface felt slippery — the two reports.
 * Sampling the collider surface against the drawn mesh on Glendale (1000 points) before the fix:
 * 496 of 1000 rays missed the height field entirely and the worst collider-vs-drawn gap was 12.78 m.
 *
 * Padding the short axis (both axes, floor) fixes it for ANY grid shape, and leaves Allegiant's
 * collider exactly where it was in world space (its data lands on the same samples at the same
 * x/z; only the empty border around it moved).
 */
export function heightFieldLayout(
  cols: number, rows: number, cellX: number, cellZ: number, originX: number, originZ: number,
): { N: number; padI: number; padJ: number; offsetX: number; offsetZ: number; covers: boolean } {
  const BLOCK = 2;
  const N = Math.ceil(Math.max(cols, rows) / BLOCK) * BLOCK;
  const padI = Math.floor((N - cols) / 2);
  const padJ = Math.floor((N - rows) / 2);
  return {
    N, padI, padJ,
    offsetX: originX - padI * cellX,
    offsetZ: originZ - padJ * cellZ,
    covers: padI >= 0 && padJ >= 0 && padI + cols <= N && padJ + rows <= N,
  };
}

/**
 * How far below the terrain datum the collider's declared height range reaches, metres — the
 * headroom `ruts.ts` digs into with `HeightFieldShape::SetHeights` (it clamps to 0.22 m, so 0.30
 * leaves margin). Must stay in step with `PHYS_DEPTH` in src/ruts.ts.
 */
const RUT_PHYS_HEADROOM = 0.30;

export function buildTerrainCollider(ctx: PhysicsCtx, g: TerrainGrid): TerrainCollider | null {
  const { Jolt, bodyInterface } = ctx;
  try {
    const lay = heightFieldLayout(g.cols, g.rows, g.cellX, g.cellZ, g.originX, g.originZ);
    const { N, padI, padJ, offsetX: ox, offsetZ: oz } = lay;

    const H = new Float32Array(N * N);
    for (let j = 0; j < N; j++) {
      const dj = j - padJ;
      if (dj < 0 || dj >= g.rows) continue;
      for (let i = 0; i < N; i++) {
        const di = i - padI;
        if (di < 0 || di >= g.cols) continue;
        H[j * N + i] = g.heights[dj * g.cols + di];
      }
    }

    const maxH = Math.max(0.5, terrainMaxHeight(g));
    const settings = new Jolt.HeightFieldShapeSettings();
    settings.mSampleCount = N;
    settings.mBlockSize = 2;
    settings.mBitsPerSample = 16;
    settings.mScale = new Jolt.Vec3(g.cellX, 1, g.cellZ);
    settings.mOffset = new Jolt.Vec3(ox, 0, oz);
    // REAL RUTS (docs/GRAPHICS-DIRT.md §2.3): the height field is built with its declared range
    // reaching RUT_PHYS_HEADROOM below the terrain datum so `ruts.ts` can DIG the collider with
    // HeightFieldShape::SetHeights without ever leaving the shape's range. Jolt derives the static
    // body's AABB from mMinHeightValue / mMaxHeightValue ("can be used to determine the allowed
    // range when setting the height values with SetHeights"), so the broadphase box already
    // contains every rut we can write and no NotifyShapeChanged / re-add is ever needed. It costs
    // 0.30 m of AABB and 1/4 of a bit of sample precision (65536 levels over 0.30 + maxH).
    settings.mMinHeightValue = -RUT_PHYS_HEADROOM;
    settings.mMaxHeightValue = maxH;
    const samples = new Jolt.ArrayFloat();
    samples.reserve(N * N);
    for (let k = 0; k < N * N; k++) samples.push_back(H[k]);
    settings.mHeightSamples = samples;

    const result = settings.Create();
    if (!result.IsValid()) {
      console.warn('[terrain] height field rejected, keeping the flat floor box');
      return null;
    }
    const shape = result.Get();
    const bcs = new Jolt.BodyCreationSettings(
      shape, new Jolt.RVec3(0, 0, 0), Jolt.Quat.prototype.sIdentity(),
      Jolt.EMotionType_Static, LAYER_NON_MOVING,
    );
    // Jolt combines friction as sqrt(a*b) and its default is 0.20 — with that the tyres only ever got
    // ~sqrt(2.32*0.20)=0.68 mu however high the wheel curves went ("still way too slippery").
    bcs.mFriction = TERRAIN_FRICTION;
    bcs.mRestitution = TERRAIN_RESTITUTION;
    const body = bodyInterface.CreateBody(bcs);
    bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
    return {
      kind: 'heightfield', sampleCount: N, body, shape,
      offsetX: ox, offsetZ: oz,
      spanX: (N - 1) * g.cellX, spanZ: (N - 1) * g.cellZ,
      padI, padJ,
      cols: g.cols, rows: g.rows, cellX: g.cellX, cellZ: g.cellZ,
      friction: TERRAIN_FRICTION, restitution: TERRAIN_RESTITUTION,
      covers: lay.covers,
    };
  } catch (err) {
    console.warn('[terrain] height field build failed, keeping the flat floor box', err);
    return null;
  }
}

// ---------------------------------------------------------------- materials ----

const TEX_TRACK = './assets/tex/track/';

/**
 * Copy of a texture that can carry its own repeat/offset without touching the shared original.
 *
 * `clone()` already marks the copy for upload (three's Texture.copy sets needsUpdate), so this
 * does NOT set it again while the source image is still on the wire: a texture that is marked
 * for update with `image === null` makes three print `WebGLRenderer: Texture marked for update
 * but no image data found` on EVERY render until the image lands. The upload still happens —
 * `setTexture2D` uploads as soon as the image is there, because the clone's version never
 * matched its uploaded version — but the marking is done when there is something to mark.
 */
function ownTexture(t: THREE.Texture | null | undefined): THREE.Texture | null {
  if (!t) return null;
  const c = t.clone();
  if (c.image) c.needsUpdate = true;
  return c;
}

/**
 * The track's own surface maps (its dirt colour/normal/roughness and the apron's concrete set).
 * They replace the generic 1k sets the assets module seeded the materials with, so they are
 * VISIBLE ON THE TRACK AT SPAWN and the boot must not declare itself ready without them: they
 * are tracked here and awaited in main.ts (`awaitTrackMaps`) instead of swapping texture a
 * second or two into play.
 */
const trackMapJobs: Promise<unknown>[] = [];
const trackMaps: THREE.Texture[] = [];
let trackMapsPending = 0;

/** How many track surface maps are still on the wire, for the boot label. */
export function trackMapProgress(): { pending: number; total: number } {
  return { pending: trackMapsPending, total: trackMaps.length };
}

/** The track surface maps the dirt / apron materials sample — main.ts pushes these to the GPU. */
export function trackMapList(): THREE.Texture[] {
  return trackMaps.slice();
}

/**
 * Await every track surface map. Never rejects: a map that 404s leaves the seeded 1k set in
 * place (the dirt still renders), which is not a failed boot.
 */
export async function awaitTrackMaps(): Promise<void> {
  if (!trackMapJobs.length) return;
  await Promise.allSettled(trackMapJobs.slice());
}

function loadTrackMap(
  file: string, srgb: boolean, onReady: (t: THREE.Texture) => void,
): void {
  trackMapsPending++;
  trackMapJobs.push(new Promise<void>((resolve) => {
    const done = (): void => { trackMapsPending = Math.max(0, trackMapsPending - 1); resolve(); };
    new THREE.TextureLoader().load(
      `${TEX_TRACK}${file}`,
      (tex) => {
        tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = 8;
        // the seeded clone this replaces was cloned before the image existed, so make sure the
        // material rebuilds its shader with a texture that is ready to upload
        trackMaps.push(tex);
        onReady(tex);
        done();
      },
      undefined,
      () => {
        // keep the fallback maps the assets module already loaded — but say so once
        console.warn(`[terrain] ${file} did not load, the arena keeps the generic dirt map`);
        done();
      },
    );
  }));
}

/**
 * Metres of rut before the concrete starts to show, and where the floor is fully the slab.
 * The dirt shader and the tyre grip use the same two numbers.
 */
export const CONC_LO = 0.10;
export const CONC_HI = 0.27;

/** 0 on dirt, 1 once the dug floor is the slab. */
export function concreteMix(depthM: number): number {
  const t = (depthM - CONC_LO) / (CONC_HI - CONC_LO);
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t);
}

/**
 * Grip scale for a wheel standing on a dug patch. A dirt tyre on the hard slab has a little
 * less bite than it does in loose dirt, and it lets go sideways first.
 * 1 = dirt. Full slab = 0.90 drive, 0.84 lateral.
 */
export function concreteGrip(depthM: number): { long: number; lat: number } {
  const r = concreteMix(depthM);
  return { long: 1 - r * 0.10, lat: 1 - r * 0.16 };
}

/**
 * Dirt for the real terrain mesh: the Monster Jam base dirt set in public/assets/tex/track
 * (colour + OpenGL normal + roughness, used as-is). Seeded from `mats.dirt` so the mesh is never
 * untextured while the 1k maps are still downloading, and vertexColors stays on for the rut tint.
 * The mesh UVs are world metres / RUT_TILE_M, so every map repeats exactly once per tile.
 */
export function makeDirtMaterial(mats: Materials): THREE.MeshStandardMaterial {
  const mat = mats.dirt.clone();
  mat.vertexColors = true;
  mat.map = ownTexture(mat.map) as THREE.Texture;
  mat.normalMap = ownTexture(mat.normalMap) as THREE.Texture;
  mat.roughnessMap = ownTexture(mat.roughnessMap) as THREE.Texture;
  mat.metalnessMap = ownTexture(mat.metalnessMap) as THREE.Texture;
  mat.aoMap = null;
  for (const t of [mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap]) {
    if (t) t.repeat.set(1, 1);
  }

  const finish = () => { mat.needsUpdate = true; };
  loadTrackMap('dirt_color.jpg', true, (t) => {
    mat.map = t;
    mat.color.setRGB(1, 1, 1);          // the authored dirt colour needs no tint
    finish();
  });
  loadTrackMap('dirt_normal.jpg', false, (t) => {
    mat.normalMap = t;
    mat.normalScale.set(1.25, 1.25);
    finish();
  });
  loadTrackMap('dirt_rough.jpg', false, (t) => {
    mat.roughnessMap = t;
    finish();
  });

  // The tile normal map is fine grit. It does not erase a slope by itself, but a rut on a 0.5 m
  // grid shades like the untouched plane if the only cue is a vertex tint. One material, no
  // second draw: where aDelta goes negative, blend these dirt maps out and the EXISTING concrete
  // set in (mats.concrete — no new download). Full depth is the slab, the lip stays loose dirt,
  // untouched ground is unchanged. aDelta is written by ruts.ts.
  const concMap = mats.concrete.map;
  const concNor = mats.concrete.normalMap;
  const concRough = mats.concrete.roughnessMap;
  const hasConc = !!(concMap && concNor && concRough);
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aDelta;\nvarying float vDelta;\nvarying vec3 vDirtW;',
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vDelta = aDelta;
        vDirtW = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
      );
    if (hasConc) {
      shader.uniforms.uConcMap = { value: concMap };
      shader.uniforms.uConcNor = { value: concNor };
      shader.uniforms.uConcRough = { value: concRough };
    }
    const concDecl = hasConc
      ? 'uniform sampler2D uConcMap;\nuniform sampler2D uConcNor;\nuniform sampler2D uConcRough;\n'
      : '';
    // World-space concrete tile, metres. Independent of the shared texture's repeat, so the
    // apron and the stadium keep their own UV scale.
    const cuv = 'vDirtW.xz * 0.40';
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\nvarying float vDelta;\nvarying vec3 vDirtW;\n${concDecl}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          float depth = max(0.0, -vDelta);
          float dig = smoothstep(0.0, 0.08, depth);
          float lip = smoothstep(0.008, 0.055, vDelta);
          float reveal = smoothstep(${CONC_LO.toFixed(2)}, ${CONC_HI.toFixed(2)}, depth);
          vec3 dirtRgb = diffuseColor.rgb;
          dirtRgb *= mix(vec3(1.0), vec3(0.48, 0.34, 0.22), dig * (1.0 - reveal));
          dirtRgb *= mix(vec3(1.0), vec3(1.55, 1.30, 0.95), lip);
          dirtRgb *= mix(1.0, 0.86, dig * dig * (1.0 - reveal));
          ${hasConc ? `if (reveal > 0.004) {
            vec3 concRgb = texture2D(uConcMap, ${cuv}).rgb;
            diffuseColor.rgb = mix(dirtRgb, concRgb, reveal);
          } else {
            diffuseColor.rgb = dirtRgb;
          }` : 'diffuseColor.rgb = dirtRgb;'}
        }`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        {
          vec3 nW = cross(dFdx(vDirtW), dFdy(vDirtW));
          float nl = length(nW);
          if (nl > 1e-5) {
            vec3 nFace = normalize((viewMatrix * vec4(nW / nl, 0.0)).xyz);
            vec3 nGeo = normalize(vNormal);
            if (dot(nFace, nGeo) < 0.0) nFace = -nFace;
            nFace = normalize(mix(nGeo, nFace, 0.72));
            float w = smoothstep(0.006, 0.028, abs(vDelta));
            normal = normalize(mix(normal, nFace, w));
            ${hasConc ? `float reveal = smoothstep(${CONC_LO.toFixed(2)}, ${CONC_HI.toFixed(2)}, max(0.0, -vDelta));
            if (reveal > 0.004) {
              vec3 mapC = texture2D(uConcNor, ${cuv}).xyz * 2.0 - 1.0;
              mapC.xy *= 0.9;
              vec3 nConc = normalize(tbn * mapC);
              float floorish = smoothstep(0.35, 0.82, nW.y / nl);
              normal = normalize(mix(normal, nConc, reveal * floorish));
            }` : ''}
          }
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        {
          float depth = max(0.0, -vDelta);
          float dig = smoothstep(0.0, 0.06, depth);
          float lip = smoothstep(0.008, 0.05, vDelta);
          float reveal = smoothstep(${CONC_LO.toFixed(2)}, ${CONC_HI.toFixed(2)}, depth);
          roughnessFactor = mix(roughnessFactor, 0.98, dig * (1.0 - reveal));
          roughnessFactor = mix(roughnessFactor, 0.68, lip);
          ${hasConc ? `if (reveal > 0.004) {
            float concR = texture2D(uConcRough, ${cuv}).g;
            roughnessFactor = mix(roughnessFactor, clamp(concR, 0.35, 0.92), reveal);
          }` : ''}
        }`,
      );
  };
  mat.customProgramCacheKey = () => (hasConc ? 'mj-dirt-rut-conc2' : 'mj-dirt-rut-n2');
  return mat;
}

/**
 * Concrete surround: the apron set (colour + normal + AO) tiled `repeatX` x `repeatZ` times across
 * a 0..1 UV plane, seeded from `mats.concrete` until those maps land.
 */
export function makeApronMaterial(mats: Materials, repeatX: number, repeatZ: number): THREE.MeshStandardMaterial {
  const mat = mats.concrete.clone();
  mat.map = ownTexture(mat.map) as THREE.Texture;
  mat.normalMap = ownTexture(mat.normalMap) as THREE.Texture;
  mat.roughnessMap = ownTexture(mat.roughnessMap) as THREE.Texture;
  mat.aoMap = ownTexture(mat.aoMap) as THREE.Texture;
  for (const t of [mat.map, mat.normalMap, mat.roughnessMap, mat.aoMap]) {
    if (t) t.repeat.set(repeatX, repeatZ);
  }
  const finish = () => { mat.needsUpdate = true; };
  loadTrackMap('apron_color.jpg', true, (t) => {
    t.repeat.set(repeatX, repeatZ);
    mat.map = t;
    mat.color.setRGB(1, 1, 1);
    finish();
  });
  loadTrackMap('apron_normal.jpg', false, (t) => {
    t.repeat.set(repeatX, repeatZ);
    mat.normalMap = t;
    finish();
  });
  loadTrackMap('apron_ao.jpg', false, (t) => {
    t.repeat.set(repeatX, repeatZ);
    mat.aoMap = t;
    finish();
  });
  return mat;
}
