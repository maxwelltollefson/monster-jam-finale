import * as THREE from 'three';
import { Materials } from './assets';
import { TerrainGrid, makeDirtMaterial } from './trackTerrain';

/** Deformable dirt: the real terrain mesh, whose vertices drop where tires spin. */
export interface Dirt {
  mesh: THREE.Mesh;
  /** Stamp a rut at world (x,z). amount in metres (positive digs down). */
  stamp(x: number, z: number, amount: number, radius: number): void;
  /** Upload pending vertex changes to the GPU. */
  flush(): void;
  /**
   * Terrain MESH level of detail: index stride 1 = every vertex (the authored mesh), 2 = every
   * other row/col (a quarter of the triangles). Only the index buffer changes — the vertex
   * buffer, the heights, the rut deltas and above all Jolt's height-field collider are
   * untouched, so physics is bit-identical. `force` re-captures the current index as the full
   * one (needed after alignment code has rewritten it).
   */
  setLod(stride: number, force?: boolean): number;
  /** Deformed ground height at world (x,z): base terrain plus whatever the tires did to it. */
  heightAt(x: number, z: number): number;
  /**
   * Re-seat every vertex on the (possibly just-fetched) base terrain and re-drop the clods.
   * Called once after terrain.json has been copied into the shared grid.
   */
  rebase(): void;
  /** Where the truck starts: the clods keep a clear ring around it, and it re-seats them. */
  spawnAt(x: number, z: number): void;
}

// ---- look tuning ------------------------------------------------------------
/** World metres covered by one dirt-texture tile. UVs are metres / TILE_M and the map repeat is 1. */
const TILE_M = 4.5;
/** Deepest a rut can dig below the base terrain (metres). */
const RUT_DEPTH = 0.26;
/** Highest a berm can pile up above the base terrain (metres). */
const BERM_CEIL = 0.10;
/** Rut depth at which the vertex tint is fully "wet, compacted" dirt. */
const WET_AT = -0.06;
/** Berm height at which the vertex tint is fully "dry, dusty" dirt. */
const DRY_AT = 0.03;
/** Wet rut tint (linear multipliers on the material colour): darker, slightly cool. */
const WET: [number, number, number] = [0.56, 0.60, 0.68];
/** Dry berm tint: lighter, slightly warm. */
const DRY: [number, number, number] = [1.16, 1.11, 1.04];
/** Scattered static dirt clods on the floor. */
const CLOD_RADIUS = 0.11;
/** Keep the truck spawn area clear of clods. */
const SPAWN_CLEAR_R = 5;
/**
 * Dirt clods per square metre of floor. Allegiant's 80 x 130 m field carried 420 of them (one per
 * 25 m2); an imported 222 x 91 m Glendale field is twice the area, and the same 420 read as a
 * sparse scatter, so the count follows the floor instead of being fixed.
 */
const CLOD_DENSITY = 1 / 24.76;
const CLOD_MIN = 240;
const CLOD_MAX = 1600;

/** Smoothstep, so the tint fades in instead of banding at the threshold. */
const smooth = (t: number): number => t * t * (3 - 2 * t);

/**
 * Builds the dirt floor from the real Allegiant terrain grid: one vertex per terrain sample
 * (161 x 261 = 42 021 verts, indexed, ~84k tris), heights straight out of `grid`, plus a deformable
 * rut layer (a delta array) that stamp() digs into and flush() pushes to the GPU.
 * `grid` is held by reference, so terrain.json can still be in flight: rebase() re-seats every
 * vertex (and re-drops the clods) once the real heights have been copied in.
 */
export function buildDirt(
  scene: THREE.Scene, mats: Materials, grid: TerrainGrid,
  opts: { spawnX?: number; spawnZ?: number } = {},
): Dirt {
  const cols = grid.cols, rows = grid.rows;
  const NX = cols - 1, NZ = rows - 1;
  const cellX = grid.cellX, cellZ = grid.cellZ;
  const ox = grid.originX, oz = grid.originZ;
  const count = cols * rows;

  /** rut delta on top of the base terrain (negative = dug, positive = berm). */
  const delta = new Float32Array(count);
  const pos = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  const col = new Float32Array(count * 3);
  const nrm = new Float32Array(count * 3);

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i;
      const x = ox + i * cellX;
      const z = oz + j * cellZ;
      pos[k * 3 + 0] = x;
      pos[k * 3 + 1] = grid.heights[k];
      pos[k * 3 + 2] = z;
      // UVs in world metres / TILE_M: one texture tile every TILE_M, so the 1k dirt maps stay
      // crisp instead of collapsing into moire across the whole floor.
      uv[k * 2 + 0] = x / TILE_M;
      uv[k * 2 + 1] = z / TILE_M;
    }
  }

  // clods for THIS floor, cleared around THIS track's spawn pad
  const area = NX * cellX * NZ * cellZ;
  const CLOD_COUNT = Math.max(CLOD_MIN, Math.min(CLOD_MAX, Math.round(area * CLOD_DENSITY)));
  let spawnClearX = opts.spawnX ?? 0;
  let spawnClearZ = opts.spawnZ ?? -12;

  const idx = new Uint32Array(NX * NZ * 6);
  let t = 0;
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const a = j * cols + i, b = a + 1, c = a + cols, e = c + 1;
      idx[t++] = a; idx[t++] = c; idx[t++] = b;   // wound so the face normal points up
      idx[t++] = b; idx[t++] = c; idx[t++] = e;
    }
  }

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(pos, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  // the dirt material is vertexColors: true, so the mesh needs a colour attribute or it draws black.
  const colAttr = new THREE.BufferAttribute(col, 3);
  colAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('color', colAttr);
  const nrmAttr = new THREE.BufferAttribute(nrm, 3);
  nrmAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('normal', nrmAttr);
  geo.setIndex(new THREE.BufferAttribute(idx, 1));

  const mesh = new THREE.Mesh(geo, makeDirtMaterial(mats));
  mesh.name = 'terrain';
  mesh.receiveShadow = true;      // receive only: 84k tris in the shadow pass is not free
  mesh.castShadow = false;
  mesh.frustumCulled = false;
  scene.add(mesh);

  // ---- normals straight from the height grid ----------------------------------------
  // Analytic central differences instead of geo.computeVertexNormals(): a rut flush then only
  // re-shades the dirty rect instead of re-averaging 84k faces every frame.
  const surf = (k: number): number => grid.heights[k] + delta[k];
  const writeNormals = (i0: number, i1: number, j0: number, j1: number): void => {
    for (let j = j0; j <= j1; j++) {
      const ja = j > 0 ? j - 1 : 0, jb = j < NZ ? j + 1 : NZ;
      for (let i = i0; i <= i1; i++) {
        const ia = i > 0 ? i - 1 : 0, ib = i < NX ? i + 1 : NX;
        const dx = (surf(j * cols + ib) - surf(j * cols + ia)) / ((ib - ia) * cellX);
        const dz = (surf(jb * cols + i) - surf(ja * cols + i)) / ((jb - ja) * cellZ);
        const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
        const k = (j * cols + i) * 3;
        nrm[k] = -dx * inv;
        nrm[k + 1] = inv;
        nrm[k + 2] = -dz * inv;
      }
    }
  };

  /** Base dirt tint (low-frequency, breaks up the 4.5 m tiling) times the rut tint. */
  const shade = (k: number): void => {
    const d = delta[k];
    let r = 1, g = 1, b = 1;
    if (d < 0) {
      const s = smooth(Math.min(1, -d / -WET_AT));
      r = 1 + (WET[0] - 1) * s;
      g = 1 + (WET[1] - 1) * s;
      b = 1 + (WET[2] - 1) * s;
    } else if (d > 0) {
      const s = smooth(Math.min(1, d / DRY_AT));
      r = 1 + (DRY[0] - 1) * s;
      g = 1 + (DRY[1] - 1) * s;
      b = 1 + (DRY[2] - 1) * s;
    }
    const i = k % cols, j = (k / cols) | 0;
    const n = 0.94 + 0.08 * Math.sin(i * 0.11) * Math.cos(j * 0.09) + 0.05 * Math.sin((i + j) * 0.045);
    col[k * 3 + 0] = r * n;
    col[k * 3 + 1] = g * n * 0.995;
    col[k * 3 + 2] = b * n * 0.985;
  };

  // ---- instanced dirt clods: cheap silhouette break-up across the floor --------
  const clodGeo = new THREE.IcosahedronGeometry(CLOD_RADIUS, 0);
  // Non-indexed polyhedron: recomputing normals yields per-face normals, so the
  // clods read as angular clumps of dirt rather than little spheres.
  clodGeo.computeVertexNormals();
  const clodVerts = clodGeo.getAttribute('position').count;
  const clodCol = new Float32Array(clodVerts * 3);
  {
    let seed = 0x5eed1234;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    // Per-face tint so each facet catches the light differently. dirtRough is also
    // vertexColors: true, so this geometry needs a colour attribute too.
    for (let f = 0; f < clodVerts; f += 3) {
      const s = 0.76 + rnd() * 0.24;
      for (let v = f; v < f + 3; v++) {
        clodCol[v * 3 + 0] = s;
        clodCol[v * 3 + 1] = s * 0.97;
        clodCol[v * 3 + 2] = s * 0.92;
      }
    }
  }
  clodGeo.setAttribute('color', new THREE.BufferAttribute(clodCol, 3));

  const clods = new THREE.InstancedMesh(clodGeo, mats.dirtRough, CLOD_COUNT);
  clods.castShadow = true;
  clods.receiveShadow = true;
  clods.frustumCulled = false;
  clods.name = 'dirtClods';
  scene.add(clods);

  /** Drop the clods onto whatever the terrain currently is. Deterministic: same spots every call. */
  const seatClods = (): void => {
    let seed = 0x5eed1234;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const m4 = new THREE.Matrix4();
    const quat = new THREE.Quaternion();
    const euler = new THREE.Euler();
    const vPos = new THREE.Vector3();
    const vScale = new THREE.Vector3();
    const tint = new THREE.Color();
    const clearSq = SPAWN_CLEAR_R * SPAWN_CLEAR_R;
    const minX = ox + 0.35, maxX = ox + NX * cellX - 0.35;
    const minZ = oz + 0.35, maxZ = oz + NZ * cellZ - 0.35;
    let placed = 0, guard = 0;
    while (placed < CLOD_COUNT && guard < CLOD_COUNT * 40) {
      guard++;
      const x = minX + rnd() * (maxX - minX);
      const z = minZ + rnd() * (maxZ - minZ);
      const sc = 0.5 + rnd() * 1.3;                               // 0.5 .. 1.8
      euler.set((rnd() - 0.5) * 0.6, rnd() * Math.PI * 2, (rnd() - 0.5) * 0.6);
      const kt = 0.72 + rnd() * 0.34;
      // keep the spawn clear, and skip the steep ramp faces where a clod would hang off the slope
      const dx = x - spawnClearX, dz = z - spawnClearZ;
      const ci = Math.round((x - ox) / cellX), cj = Math.round((z - oz) / cellZ);
      if (ci < 1 || cj < 1 || ci > NX - 1 || cj > NZ - 1) continue;
      const here = grid.heights[cj * cols + ci];
      const slope = Math.max(
        Math.abs(grid.heights[cj * cols + ci + 1] - here),
        Math.abs(grid.heights[cj * cols + ci - 1] - here),
        Math.abs(grid.heights[(cj + 1) * cols + ci] - here),
        Math.abs(grid.heights[(cj - 1) * cols + ci] - here),
      ) / Math.max(cellX, cellZ);
      if (slope > 0.35) continue;                                 // ~19 degrees
      if (dx * dx + dz * dz < clearSq) continue;
      quat.setFromEuler(euler);
      vPos.set(x, here - 0.015 + rnd() * 0.03, z);                // half-buried
      vScale.set(sc * (0.8 + rnd() * 0.45), sc * (0.55 + rnd() * 0.4), sc * (0.8 + rnd() * 0.45));
      m4.compose(vPos, quat, vScale);
      clods.setMatrixAt(placed, m4);
      tint.setRGB(kt, kt * 0.96, kt * 0.9);
      clods.setColorAt(placed, tint);
      placed++;
    }
    clods.count = placed;
    clods.instanceMatrix.needsUpdate = true;
    if (clods.instanceColor) clods.instanceColor.needsUpdate = true;
  };

  // ---- initial build -----------------------------------------------------------
  for (let k = 0; k < count; k++) shade(k);
  writeNormals(0, NX, 0, NZ);
  seatClods();

  let dirty = false;
  let minI = NX, maxI = 0, minJ = NZ, maxJ = 0;
  const mark = (i: number, j: number): void => {
    if (i < minI) minI = i;
    if (i > maxI) maxI = i;
    if (j < minJ) minJ = j;
    if (j > maxJ) maxJ = j;
  };

  const stamp: Dirt['stamp'] = (x, z, amount, radius) => {
    const i0 = Math.max(0, Math.floor((x - radius - ox) / cellX));
    const i1 = Math.min(NX, Math.ceil((x + radius - ox) / cellX));
    const j0 = Math.max(0, Math.floor((z - radius - oz) / cellZ));
    const j1 = Math.min(NZ, Math.ceil((z + radius - oz) / cellZ));
    if (i1 < i0 || j1 < j0) return;
    // Inner loop: Math.hypot is a variadic, overflow-safe helper (3-5x the cost of a sqrt on V8)
    // and world coordinates here are single-digit metres, so the plain form is exact. The world
    // x/z are stepped instead of recomputed: this runs once per wheel per physics step (8 stamps
    // a frame on a phone) and measured 0.55 ms/frame at 4x CPU throttle on Allegiant.
    const r2 = radius * radius;
    for (let j = j0; j <= j1; j++) {
      const wz = oz + j * cellZ;
      const dz = wz - z;
      const dz2 = dz * dz;
      const row = j * cols;
      for (let i = i0; i <= i1; i++) {
        const dx = ox + i * cellX - x;
        const d2 = dx * dx + dz2;
        if (d2 > r2) continue;
        const f = 1 - Math.sqrt(d2) / radius;
        const k = row + i;
        const next = Math.max(-RUT_DEPTH, delta[k] - amount * f * f);
        if (next < delta[k]) {
          delta[k] = next;
          dirty = true;
          mark(i, j);
        }
      }
    }
    // small berm around the rim so the rut reads in 3D
    const rb = radius * 1.35;
    const b0 = Math.max(0, Math.floor((x - rb - ox) / cellX));
    const b1 = Math.min(NX, Math.ceil((x + rb - ox) / cellX));
    const e0 = Math.max(0, Math.floor((z - rb - oz) / cellZ));
    const e1 = Math.min(NZ, Math.ceil((z + rb - oz) / cellZ));
    const rIn2 = (radius * 0.85) * (radius * 0.85);
    const rb2 = rb * rb;
    for (let j = e0; j <= e1; j++) {
      const dz = oz + j * cellZ - z;
      const dz2 = dz * dz;
      const row = j * cols;
      for (let i = b0; i <= b1; i++) {
        const dx = ox + i * cellX - x;
        const d2 = dx * dx + dz2;
        if (d2 < rIn2 || d2 > rb2) continue;
        const dist = Math.sqrt(d2);
        const f = Math.sin(((dist - radius * 0.85) / (rb - radius * 0.85)) * Math.PI);
        const k = row + i;
        const next = Math.min(BERM_CEIL, delta[k] + amount * 0.28 * f);
        if (next === delta[k]) continue;   // already capped: nothing to upload
        delta[k] = next;
        dirty = true;
        mark(i, j);
      }
    }
  };

  /**
   * Upload only the rows that changed.
   *
   * `attr.needsUpdate = true` re-sends the WHOLE buffer: 42,021 vertices x 3 floats x 3 attributes
   * = 1.5 MB through bufferSubData for a rut a couple of cells wide (docs/PERF.md P0 #2). The
   * dirty rect spans rows minJ..maxJ and every row of the grid is contiguous, so the changed
   * vertices are one contiguous slice of the array: [minJ * cols, (maxJ+1) * cols). One
   * addUpdateRange() per attribute narrows the upload to those rows — typically a few hundred
   * floats instead of 126 k. three clears the ranges once it has uploaded them.
   */
  const uploadRows = (attr: THREE.BufferAttribute, j0: number, j1: number): void => {
    const from = Math.max(0, j0);
    const to = Math.min(NZ, j1);
    if (to < from) return;
    const start = from * cols * 3;
    const count = (to - from + 1) * cols * 3;
    attr.addUpdateRange(start, count);
    attr.needsUpdate = true;
  };

  const flush: Dirt['flush'] = () => {
    if (!dirty) return;
    const j0 = minJ, j1 = maxJ, i0 = minI, i1 = maxI;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = j * cols + i;
        pos[k * 3 + 1] = grid.heights[k] + delta[k];
        shade(k);
      }
    }
    // normals one cell wider than the vertices that moved, so the rut edge slopes correctly
    const n0 = Math.max(0, j0 - 1), n1 = Math.min(NZ, j1 + 1);
    writeNormals(Math.max(0, i0 - 1), Math.min(NX, i1 + 1), n0, n1);
    uploadRows(posAttr, j0, j1);
    uploadRows(colAttr, j0, j1);
    uploadRows(nrmAttr, n0, n1);
    dirty = false;
    minI = NX; maxI = 0; minJ = NZ; maxJ = 0;
  };

  /** Full-resolution index as authored (or as the alignment pass left it). */
  let fullIndex: THREE.BufferAttribute | null = null;
  let lodStride = 1;
  const setLod: Dirt['setLod'] = (stride, force = false) => {
    const s = stride >= 2 ? Math.floor(stride) : 1;
    const geo = mesh.geometry;
    if (force || fullIndex === null || (s < 2 && lodStride < 2)) {
      // Capture the geometry's current index as the full-resolution reference — but ONLY when
      // it really is the full one: going 2 -> 1 must restore the stored full index, never
      // capture the coarse buffer it is about to replace (that pinned the LOD on forever).
      const idx = geo.index as THREE.BufferAttribute | null;
      if (idx && (force || s < 2)) fullIndex = idx;
    }
    if (s === lodStride && !force) return geo.index ? (geo.index as any).count : 0;
    lodStride = s;
    if (s < 2) {
      if (fullIndex) geo.setIndex(fullIndex);
      return geo.index ? (geo.index as any).count : 0;
    }
    // coarse column/row positions: every s-th vertex, always ending on the last one so the
    // drawn surface still covers the whole grid to its edge
    const cs: number[] = [];
    for (let i = 0; i <= NX; i += s) cs.push(i);
    if (cs[cs.length - 1] !== NX) cs.push(NX);
    const rs: number[] = [];
    for (let j = 0; j <= NZ; j += s) rs.push(j);
    if (rs[rs.length - 1] !== NZ) rs.push(NZ);
    const n = (cs.length - 1) * (rs.length - 1);
    const out = new (count > 65535 ? Uint32Array : Uint16Array)(n * 6);
    let t = 0;
    for (let r = 0; r < rs.length - 1; r++) {
      const j0 = rs[r], j1 = rs[r + 1];
      for (let c = 0; c < cs.length - 1; c++) {
        const i0 = cs[c], i1 = cs[c + 1];
        const a = j0 * cols + i0, b = j0 * cols + i1, cc = j1 * cols + i0, e = j1 * cols + i1;
        // the same winding + diagonal as the full mesh (Jolt's height field diagonal)
        out[t++] = a; out[t++] = cc; out[t++] = b;
        out[t++] = b; out[t++] = cc; out[t++] = e;
      }
    }
    const attr = new THREE.BufferAttribute(out, 1);
    attr.setUsage(THREE.StaticDrawUsage);
    geo.setIndex(attr);
    return attr.count;
  };

  const heightAt: Dirt['heightAt'] = (x, z) => {
    const i = Math.round((x - ox) / cellX), j = Math.round((z - oz) / cellZ);
    if (i < 0 || j < 0 || i > NX || j > NZ) return 0;
    const k = j * cols + i;
    return grid.heights[k] + delta[k];
  };

  const rebase: Dirt['rebase'] = () => {
    for (let k = 0; k < count; k++) pos[k * 3 + 1] = grid.heights[k] + delta[k];
    writeNormals(0, NX, 0, NZ);
    for (let k = 0; k < count; k++) shade(k);
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    nrmAttr.needsUpdate = true;
    seatClods();
    dirty = false;
    minI = NX; maxI = 0; minJ = NZ; maxJ = 0;
  };

  const spawnAt: Dirt['spawnAt'] = (x, z) => {
    spawnClearX = x; spawnClearZ = z;
    seatClods();
  };

  return { mesh, stamp, flush, heightAt, rebase, spawnAt, setLod };
}
