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
}

export function buildTerrainCollider(ctx: PhysicsCtx, g: TerrainGrid): TerrainCollider | null {
  const { Jolt, bodyInterface } = ctx;
  try {
    const BLOCK = 2;
    const N = Math.ceil(Math.max(g.cols, g.rows) / BLOCK) * BLOCK;      // 262
    // The data occupies square columns padI .. padI + cols - 1 (so the square is centred on the
    // data in x) and square rows 0 .. rows - 1 (the one spare row is +0.5 m past the far rim).
    const padI = Math.ceil((g.cols - 1) / 2);                           // 80
    const ox = g.originX - padI * g.cellX;                              // -80
    const oz = g.originZ;                                               // -64

    const H = new Float32Array(N * N);
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const di = i - padI, dj = j;
        H[j * N + i] = (di >= 0 && di < g.cols && dj >= 0 && dj < g.rows)
          ? g.heights[dj * g.cols + di]
          : 0;
      }
    }

    const maxH = Math.max(0.5, terrainMaxHeight(g));
    const settings = new Jolt.HeightFieldShapeSettings();
    settings.mSampleCount = N;
    settings.mBlockSize = BLOCK;
    settings.mBitsPerSample = 16;
    settings.mScale = new Jolt.Vec3(g.cellX, 1, g.cellZ);
    settings.mOffset = new Jolt.Vec3(ox, 0, oz);
    settings.mMinHeightValue = 0;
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
    bcs.mFriction = 1.0;
    bcs.mRestitution = 0.0;
    const body = bodyInterface.CreateBody(bcs);
    bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
    return {
      kind: 'heightfield', sampleCount: N, body, shape,
      offsetX: ox, offsetZ: oz,
      spanX: (N - 1) * g.cellX, spanZ: (N - 1) * g.cellZ,
    };
  } catch (err) {
    console.warn('[terrain] height field build failed, keeping the flat floor box', err);
    return null;
  }
}

// ---------------------------------------------------------------- materials ----

const TEX_TRACK = './assets/tex/track/';

/** Copy of a texture that can carry its own repeat/offset without touching the shared original. */
function ownTexture(t: THREE.Texture | null | undefined): THREE.Texture | null {
  if (!t) return null;
  const c = t.clone();
  c.needsUpdate = true;
  return c;
}

function loadTrackMap(
  file: string, srgb: boolean, onReady: (t: THREE.Texture) => void,
): void {
  new THREE.TextureLoader().load(
    `${TEX_TRACK}${file}`,
    (tex) => {
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.anisotropy = 8;
      onReady(tex);
    },
    undefined,
    () => { /* keep the fallback maps the assets module already loaded */ },
  );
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
