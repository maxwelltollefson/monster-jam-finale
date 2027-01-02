import * as THREE from 'three';
import { Materials } from './assets';
import { followPaintHeight } from './trackDecals';
import { TerrainGrid, makeDirtMaterial } from './trackTerrain';

/** Deformable dirt: the real terrain mesh, whose vertices drop where tires spin. */
export interface Dirt {
  mesh: THREE.Mesh;
  /** Stamp a rut at world (x,z). amount in metres (positive digs down). */
  stamp(x: number, z: number, amount: number, radius: number): void;
  /** Upload pending vertex changes to the GPU. */
  flush(): void;
  /**
   * REAL RUTS (docs/GRAPHICS-DIRT.md §2.3, layer 0) — turn the rut the wheel just dug into a rut
   * the wheel has to climb out of, by pushing the same `delta` array into Jolt's live
   * `HeightFieldShape` with `SetHeights`.
   *
   * The collider's samples ARE the grid vertices (`H[padJ + j][padI + i] = heights[j*cols + i]`), so
   * the mapping is the identity — no resampling, no second source of truth. Call it with the live
   * terrain collider and the Jolt handles; **immediately before `jolt.Step`, never inside a step**
   * (Jolt's own rule for editing a shape in use). One coalesced patch per dirty rect; the cost
   * measured on this host is 0.012 ms for a 9x9 patch and 0.047 ms for 21x21.
   *
   * Silently does nothing when the binding has no `SetHeights`, when no collider has been bound
   * yet, when nothing is dirty, or when the patch would exceed `PHYS_MAX_SAMPLES` — `phys.err`
   * says which. Returns true when a patch was actually written.
   */
  syncCollider(collider: DirtColliderRef | null, Jolt: any, joltInterface: any, every?: number): boolean;
  /** Live counters for the SetHeights layer (probed as `__MJ.arena.dirt.phys`). */
  phys: DirtPhys;
  /**
   * VERIFY (probes only): the LIVE collider's height at grid sample (gi, gj), read straight back
   * out of Jolt with `HeightFieldShape::GetPosition`. The honest check that a rut landed in the
   * physics at the same sample the mesh drew it at. null = no collider bound, or off the field.
   */
  colliderHeightAt(gi: number, gj: number): number | null;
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
  /** How deep the rut is at world (x, z), metres. 0 on undug dirt or off the field. */
  digAt(x: number, z: number): number;
  /**
   * Re-seat every vertex on the (possibly just-fetched) base terrain and re-drop the clods.
   * Called once after terrain.json has been copied into the shared grid.
   */
  rebase(): void;
  /** Where the truck starts: the clods keep a clear ring around it, and it re-seats them. */
  spawnAt(x: number, z: number): void;
}

/** The bit of the live terrain collider the SetHeights layer needs (`arena.terrain`). */
export interface DirtColliderRef {
  /** Jolt static body of the height field; `GetShape()` gives the HeightFieldShape. */
  body: any;
  /** Samples per axis of the square shape. */
  sampleCount: number;
  /** Empty square samples on the low side of each axis: the grid's data sits at padI, padJ. */
  padI: number;
  padJ: number;
}

/** Measured cost + health of the collider-deformation layer. */
export interface DirtPhys {
  /** True once the live shape has been bound and can be written. */
  bound: boolean;
  /** SetHeights calls made, and how many samples they carried in total. */
  calls: number;
  samples: number;
  /** Patches refused (too large / nothing dirty). */
  skipped: number;
  /** Last call's wall time in ms, a smoothed average of it, and the worst single call. */
  ms: number;
  emaMs: number;
  maxMs: number;
  /** Deepest physical rut written to the collider, metres (positive = dug). */
  depth: number;
  /** Why the layer is off, when it is. Empty string = working. */
  err: string;
}


// ---- look tuning ------------------------------------------------------------
/** World metres covered by one dirt-texture tile. UVs are metres / TILE_M and the map repeat is 1. */
const TILE_M = 4.5;
/** Deepest a rut can dig below the base terrain (metres). */
const RUT_DEPTH = 0.26;
/**
 * Centreline a working tyre opens in one pass (metres). A cruise stays at ~2 cm (`inc` ≈ 0.02);
 * this is the burnout trench — inside RUT_DEPTH, deep enough that the concrete floor and the
 * lip pile read from a chase camera. The collider still clamps at PHYS_DEPTH.
 */
const BURNOUT_OPEN = 0.24;
/** `inc` of a rolling pass. Above this the tyre is scrubbing, and the trench opens toward BURNOUT_OPEN. */
const ROLL_PASS = 0.050;
/**
 * Deepest rut the COLLIDER gets, metres. The drawn furrow can be 26 cm; the physical one stops at
 * 22 cm because a height field sampled every 0.5 m turns anything deeper into a wall the tyre has
 * to climb, and the truck would start launching off its own ruts (docs/GRAPHICS-DIRT.md §2.3:
 * "cap RUT_PHYS_DEPTH at ~0.22 m ... a 1.75 m diameter tyre does not feel a 4 cm notch").
 */
const PHYS_DEPTH = 0.22;
/** Largest SetHeights patch (samples) we will send in one call. 32x32 = 0.08 ms measured. */
const PHYS_MAX_SAMPLES = 1024;
/** Highest a berm can pile up above the base terrain (metres). Tall enough that the lip reads. */
const BERM_CEIL = 0.13;
/** Rut depth at which the vertex tint is fully "wet, compacted" dirt. */
const WET_AT = -0.06;
/** Berm height at which the vertex tint is fully "dry, dusty" dirt. */
const DRY_AT = 0.03;
/** Wet rut tint: backup for the shader. The per-pixel darkening lives in makeDirtMaterial. */
const WET: [number, number, number] = [0.62, 0.52, 0.42];
/** Dry berm tint: the lip, lighter than the field so the ridge is not the same brown as the hole. */
const DRY: [number, number, number] = [1.32, 1.16, 0.96];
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
 * Cross-section of a rut, in metres off the tyre centreline. `R` is the stamp radius the caller
 * passes (0.55 for a tyre — about half the 43 in tread). The old stamp used that as the radius of
 * a cone, so on a 0.5 m grid only the vertex under the hub went deep and the berm was a ring: a
 * dotted scar. This is a channel: a flat floor, a wall, one lip, then a toe that is zero at the
 * outer edge so the displaced dirt meets the untouched grid on a slope instead of a cliff.
 */
const trenchDig = (v: number, R: number): number => {
  const floor = R * 1.05;
  const lipIn = R * 1.65;
  if (v <= floor) {
    const t = v / floor;
    return 1 - 0.10 * t * t;
  }
  if (v >= lipIn) return 0;
  const t = (v - floor) / (lipIn - floor);
  return 0.90 * (1 - t * t * (3 - 2 * t));
};
const trenchBerm = (v: number, R: number): number => {
  const lipIn = R * 1.65;
  const lipOut = R * 3.85;
  if (v < lipIn || v >= lipOut) return 0;
  return Math.sin(((v - lipIn) / (lipOut - lipIn)) * Math.PI);
};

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
  // Metres of rut (negative = dug). The dirt shader reads it to darken the centre and to stop
  // the flat normal map from erasing the lip. Same values as `delta`; not a second height.
  const deltA = new Float32Array(count);
  const delAttr = new THREE.BufferAttribute(deltA, 1);
  delAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aDelta', delAttr);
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
    // Warm soil, not a gray multiply. The rut's dark centre / pale lip is the shader.
    const n = 0.74 + 0.18 * Math.sin(i * 0.07) * Math.cos(j * 0.055) + 0.08 * Math.sin((i + j) * 0.021);
    col[k * 3 + 0] = r * n * 1.14;
    col[k * 3 + 1] = g * n * 0.80;
    col[k * 3 + 2] = b * n * 0.56;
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
  const ROOST_N = CLOD_COUNT >= 320 ? 160 : 80;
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
    while (placed < CLOD_COUNT - ROOST_N && guard < CLOD_COUNT * 40) {
      guard++;
      const x = minX + rnd() * (maxX - minX);
      const z = minZ + rnd() * (maxZ - minZ);
      const sc = 0.45 + rnd() * 1.05;
      const ys = sc * (0.42 + rnd() * 0.28);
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
      // Sit IN the dirt: the icosahedron's centre is below the surface by most of its height,
      // so a resting clod reads as a lump, not a rock hovering on the plane.
      vPos.set(x, here - ys * CLOD_RADIUS * 0.62, z);
      vScale.set(sc * (0.75 + rnd() * 0.4), ys, sc * (0.75 + rnd() * 0.4));
      m4.compose(vPos, quat, vScale);
      clods.setMatrixAt(placed, m4);
      tint.setRGB(kt, kt * 0.96, kt * 0.9);
      clods.setColorAt(placed, tint);
      placed++;
    }
    // The tail of the instance buffer is the roost: chunks thrown by a working tyre. Same
    // InstancedMesh, so a burnout cloud costs no extra draw call. Parked at scale ~0 until launched.
    const hide = new THREE.Matrix4().makeScale(0.001, 0.001, 0.001);
    hide.setPosition(0, -40, 0);
    for (let i = placed; i < CLOD_COUNT; i++) clods.setMatrixAt(i, hide);
    clods.count = CLOD_COUNT;
    clods.instanceMatrix.needsUpdate = true;
    if (clods.instanceColor) clods.instanceColor.needsUpdate = true;
  };

  // Roost volume: the last ROOST_N clod instances are ballistic chunks of THIS mesh (no new draw).
  // Phone keeps the same fall-and-land behaviour and only uses fewer of the tail slots.
  const roost0 = CLOD_COUNT - ROOST_N;
  const roostUse = (() => {
    try {
      const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
      if (/iPhone|iPad|Android/i.test(ua)) return Math.min(ROOST_N, 64);
    } catch { /* desktop pool */ }
    return ROOST_N;
  })();
  const roostBudget = roostUse > 100 ? 10 : 5;
  const rPx = new Float32Array(ROOST_N);
  const rPy = new Float32Array(ROOST_N);
  const rPz = new Float32Array(ROOST_N);
  const rVx = new Float32Array(ROOST_N);
  const rVy = new Float32Array(ROOST_N);
  const rVz = new Float32Array(ROOST_N);
  const rLife = new Float32Array(ROOST_N);
  const rSc = new Float32Array(ROOST_N);
  const rSpin = new Float32Array(ROOST_N);
  const rSim = new Float64Array(ROOST_N);
  const rAlive = new Uint8Array(ROOST_N); // 0 dead, 1 in flight, 2 resting on the dirt
  let roostLive = 0;
  let roostBurstT = 0;
  let roostBurstN = 0;
  const roostM = new THREE.Matrix4();
  const roostQ = new THREE.Quaternion();
  const roostE = new THREE.Euler();
  const roostP = new THREE.Vector3();
  const roostS = new THREE.Vector3();
  const roostTint = new THREE.Color();

  const groundAt = (x: number, z: number): number => {
    const ci = Math.max(0, Math.min(NX, Math.round((x - ox) / cellX)));
    const cj = Math.max(0, Math.min(NZ, Math.round((z - oz) / cellZ)));
    const k = cj * cols + ci;
    return grid.heights[k] + delta[k];
  };
  const hideRoost = (i: number): void => {
    roostM.makeScale(0.001, 0.001, 0.001);
    roostM.setPosition(0, -40, 0);
    clods.setMatrixAt(roost0 + i, roostM);
  };
  const seatY = (gy: number, sc: number): number => gy + CLOD_RADIUS * sc * 0.62 * 0.28;

  const claimRoost = (): number => {
    let rest = -1;
    let restAge = -1;
    let fly = -1;
    let flyAge = -1;
    for (let t = 0; t < roostUse; t++) {
      if (!rAlive[t]) return t;
      if (rAlive[t] === 2 && rLife[t] > restAge) { restAge = rLife[t]; rest = t; }
      else if (rAlive[t] === 1 && rLife[t] > flyAge) { flyAge = rLife[t]; fly = t; }
    }
    return rest >= 0 ? rest : fly;
  };

  const launchRoost = (x: number, z: number, amount: number): void => {
    // A cruise furrow is the dust haze. Chunks leave the tyre when it is actually working
    // the dirt (spin, a loaded corner, a bottom-out — those stamps are the big amounts).
    if (amount < 0.008) return;
    const now = (typeof performance !== 'undefined' ? performance.now() : 0);
    const nowS = now * 0.001;
    if (nowS - roostBurstT > 0.016) { roostBurstT = nowS; roostBurstN = 0; }
    if (roostBurstN >= roostBudget) return;
    const want = amount > 0.028 ? 6 : amount > 0.014 ? 3 : 2;
    const n = Math.min(want, roostBudget - roostBurstN);
    if (n <= 0) return;
    roostBurstN += n;
    const gy0 = groundAt(x, z);
    for (let k = 0; k < n; k++) {
      const i = claimRoost();
      if (i < 0) return;
      if (!rAlive[i]) roostLive++;
      const ang = Math.random() * Math.PI * 2;
      const sp = 1.1 + Math.random() * 2.6 + Math.min(2.2, amount * 28);
      const up = 1.8 + Math.random() * 2.4 + Math.min(2.4, amount * 32);
      rPx[i] = x + Math.cos(ang) * (0.06 + Math.random() * 0.22);
      rPy[i] = gy0 + 0.04 + Math.random() * 0.06;
      rPz[i] = z + Math.sin(ang) * (0.06 + Math.random() * 0.22);
      rVx[i] = Math.cos(ang) * sp;
      rVz[i] = Math.sin(ang) * sp;
      rVy[i] = up;
      rLife[i] = 0;
      rSc[i] = 0.38 + Math.random() * 0.55;
      rSpin[i] = Math.random() * Math.PI * 2;
      rSim[i] = now;
      rAlive[i] = 1;
    }
  };

  const writeRoost = (i: number, flying: boolean): void => {
    const sc = rSc[i];
    const u = flying ? Math.min(1, rLife[i] / 0.45) : 1;
    roostE.set(rSpin[i] + (flying ? u * 2.2 : 0), rSpin[i] * 1.3, rSpin[i] * 0.4);
    roostQ.setFromEuler(roostE);
    roostP.set(rPx[i], rPy[i], rPz[i]);
    roostS.set(sc, sc * 0.62, sc);
    roostM.compose(roostP, roostQ, roostS);
    clods.setMatrixAt(roost0 + i, roostM);
    const k = flying ? 0.62 : 0.48;
    roostTint.setRGB(k * 0.85, k * 0.58, k * 0.36);
    clods.setColorAt(roost0 + i, roostTint);
  };

  const integrateRoost = (i: number, dt: number): void => {
    if (rAlive[i] !== 1) return;
    rLife[i] += dt;
    rVy[i] -= 14 * dt;
    const drag = Math.exp(-1.15 * dt);
    rVx[i] *= drag;
    rVz[i] *= drag;
    rPx[i] += rVx[i] * dt;
    rPy[i] += rVy[i] * dt;
    rPz[i] += rVz[i] * dt;
    const gy = groundAt(rPx[i], rPz[i]);
    const seat = seatY(gy, rSc[i]);
    if (rVy[i] <= 0 && rPy[i] <= seat) {
      rPx[i] = rPx[i];
      rPy[i] = seat;
      rPz[i] = rPz[i];
      rVx[i] *= 0.15;
      rVz[i] *= 0.15;
      rVy[i] = 0;
      rAlive[i] = 2;
      rLife[i] = 0;
    }
  };

  const stepRoost = (): void => {
    if (roostLive <= 0) return;
    const now = (typeof performance !== 'undefined' ? performance.now() : 0);
    let live = 0;
    for (let i = 0; i < roostUse; i++) {
      const st = rAlive[i];
      if (!st) continue;
      if (st === 2) {
        rLife[i] += Math.min(0.05, Math.max(0, (now - rSim[i]) / 1000));
        rSim[i] = now;
        if (rLife[i] > 2.4) {
          rAlive[i] = 0;
          hideRoost(i);
          continue;
        }
        const gy = groundAt(rPx[i], rPz[i]);
        rPy[i] = seatY(gy, rSc[i]);
        writeRoost(i, false);
        live++;
        continue;
      }
      // Catch up to wall time in small steps so a stepSim burst still lands before the shot.
      let guard = 0;
      while (rAlive[i] === 1 && rSim[i] + 16 < now && guard < 36) {
        integrateRoost(i, 0.016);
        rSim[i] += 16;
        guard++;
      }
      if (rAlive[i] === 1) {
        const rem = Math.min(0.05, Math.max(0, (now - rSim[i]) / 1000));
        if (rem > 1e-4) integrateRoost(i, rem);
        rSim[i] = now;
      }
      if (!rAlive[i]) { hideRoost(i); continue; }
      if (rAlive[i] === 1 && rLife[i] > 1.6) {
        const gy = groundAt(rPx[i], rPz[i]);
        rPy[i] = seatY(gy, rSc[i]);
        rVy[i] = 0;
        rAlive[i] = 2;
        rLife[i] = 0;
      }
      writeRoost(i, rAlive[i] === 1);
      live++;
    }
    roostLive = live;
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

  // One trail per tyre. A stamp links to the closest recent one within TRAIL_LINK (longer than a
  // wheel radius, shorter than the 2.72 m track) and digs the whole segment, so a straight roll is
  // one trench and a turn is a polyline of chords. Slots are reused when a wheel teleports.
  const TRAIL_N = 8;
  const TRAIL_LINK = 1.75;
  const TRAIL_LINK2 = TRAIL_LINK * TRAIL_LINK;
  const TRENCH_REACH = 0.42;
  const TRENCH_NOSE = 1.15;
  const trails = Array.from({ length: TRAIL_N }, () => ({ x: 0, z: 0, live: 0 }));
  let trailClock = 1;

  /** Deepest dig already in the ground within a cell of (x, z). Ignores berms. */
  const depthNear = (x: number, z: number): number => {
    const i = Math.round((x - ox) / cellX);
    const j = Math.round((z - oz) / cellZ);
    let deep = 0;
    for (let jj = j - 1; jj <= j + 1; jj++) {
      if (jj < 0 || jj > NZ) continue;
      const row = jj * cols;
      for (let ii = i - 1; ii <= i + 1; ii++) {
        if (ii < 0 || ii > NX) continue;
        const d = -delta[row + ii];
        if (d > deep) deep = d;
      }
    }
    return deep;
  };

  /**
   * Dig a channel from A to B (or a round pit when the tyre has not moved). Every vertex whose
   * projection lies on the segment gets the same cross-section, so neighbouring 0.5 m cells join
   * up — including when the next stamp is a wheel-radius away. Depth added on fresh dirt is this
   * step's own dig (`inc`), not a copy of the hole behind the tyre, so a burnout does not extrude
   * itself down the whole straight. A second pass over the same ground digs deeper. The metre past
   * B is a provisional slope (at most 72 % of this step) that the next segment replaces, so the
   * tip is not a cliff and the centreline does not wave.
   */
  const carve = (ax: number, az: number, bx: number, bz: number, amount: number, R: number): void => {
    const abx = bx - ax, abz = bz - az;
    const L2 = abx * abx + abz * abz;
    const L = Math.sqrt(L2);
    const disc = L < 0.02;
    const inc = disc ? amount : amount * (TRENCH_REACH / Math.max(L, 0.05));
    // hard^2: a light scrub stays a furrow; a burnout (inc ~2–3× a roll) opens the slab.
    const hard = inc <= ROLL_PASS ? 0 : Math.min(1, (inc - ROLL_PASS) / 0.055);
    const openM = inc + hard * hard * (BURNOUT_OPEN - inc);
    // A cruise stays a tyre-width furrow. Only a real scrub opens the full channel.
    const shapeR = R * (0.48 + 0.52 * hard);
    const ref = disc ? 0 : depthNear(ax, az);
    const outer = shapeR * 3.85 + 0.05;
    const pad = outer + (disc ? 0 : TRENCH_NOSE);
    const minX = Math.min(ax, bx) - pad, maxX = Math.max(ax, bx) + pad;
    const minZ = Math.min(az, bz) - pad, maxZ = Math.max(az, bz) + pad;
    const i0 = Math.max(0, Math.floor((minX - ox) / cellX));
    const i1 = Math.min(NX, Math.ceil((maxX - ox) / cellX));
    const j0 = Math.max(0, Math.floor((minZ - oz) / cellZ));
    const j1 = Math.min(NZ, Math.ceil((maxZ - oz) / cellZ));
    if (i1 < i0 || j1 < j0) return;
    // Half-open once a trench exists, so the joint vertex is not dug twice. The first segment
    // still includes its start, or the disc that opened the rut stays a dimple.
    const open0 = !disc && ref >= inc * 0.5 ? 0.02 : -0.001;
    let endFloor = inc;
    const digAt = (k: number, dig: number, freshOnlyFloor: boolean): void => {
      const have = -delta[k];
      const dug = have > 0 ? have : 0;
      const add = inc * dig;
      const open = openM * dig;
      const fresh = dug < add * 0.92;
      const next = Math.min(RUT_DEPTH, Math.max(fresh ? add : dug + add, open));
      const d = -next;
      if (d < delta[k] - 1e-7) {
        delta[k] = d;
        dirty = true;
      }
      if (freshOnlyFloor && dig > 0.85 && next > endFloor) endFloor = next;
    };
    for (let j = j0; j <= j1; j++) {
      const wz = oz + j * cellZ;
      const row = j * cols;
      for (let i = i0; i <= i1; i++) {
        const wx = ox + i * cellX;
        let v: number;
        if (disc) {
          const dx = wx - ax, dz = wz - az;
          v = Math.sqrt(dx * dx + dz * dz);
        } else {
          const t = ((wx - ax) * abx + (wz - az) * abz) / L2;
          if (t < open0 || t > 1) continue;
          const cx = ax + abx * t, cz = az + abz * t;
          const dx = wx - cx, dz = wz - cz;
          v = Math.sqrt(dx * dx + dz * dz);
        }
        if (v > outer) continue;
        const k = row + i;
        const dig = trenchDig(v, shapeR);
        if (dig > 0.02) {
          const before = delta[k];
          digAt(k, dig, true);
          if (delta[k] !== before) mark(i, j);
        } else {
          const berm = trenchBerm(v, shapeR);
          if (berm > 0.02 && delta[k] > -0.02) {
            // The lip piles with the hole, not with the 2 cm cruise increment, so a burnout
            // throws a spoil ridge on the first pass.
            const pile = Math.min(BERM_CEIL, Math.max(inc, openM) * 0.62 * berm);
            const d = delta[k] < pile * 0.92 ? Math.max(delta[k], pile) : Math.min(BERM_CEIL, delta[k] + pile);
            if (d > delta[k] + 1e-7) {
              delta[k] = d;
              dirty = true;
              mark(i, j);
            }
          }
        }
      }
    }
    if (disc) return;
    for (let j = j0; j <= j1; j++) {
      const wz = oz + j * cellZ;
      const row = j * cols;
      for (let i = i0; i <= i1; i++) {
        const wx = ox + i * cellX;
        const t = ((wx - ax) * abx + (wz - az) * abz) / L2;
        if (t <= 1) continue;
        const along = (t - 1) * L;
        if (along > TRENCH_NOSE) continue;
        const dx = wx - bx, dz = wz - bz;
        const v = Math.sqrt(dx * dx + dz * dz);
        if (v > outer) continue;
        const k = row + i;
        const f = 0.72 * (1 - smooth(along / TRENCH_NOSE));
        const dig = trenchDig(v, shapeR);
        if (dig > 0.02) {
          const target = -Math.min(RUT_DEPTH, endFloor * dig * f);
          if (target < delta[k] - 1e-7) {
            delta[k] = target;
            dirty = true;
            mark(i, j);
          }
        } else {
          const berm = trenchBerm(v, shapeR);
          if (berm > 0.02 && delta[k] > -0.02) {
            const target = Math.min(BERM_CEIL, endFloor * 0.62 * berm * f);
            if (target > delta[k] + 1e-7) {
              delta[k] = target;
              dirty = true;
              mark(i, j);
            }
          }
        }
      }
    }
  };

  const stamp: Dirt['stamp'] = (x, z, amount, radius) => {
    if (!(amount > 0) || !(radius > 0)) return;
    let best = -1;
    let bestD = TRAIL_LINK2;
    for (let h = 0; h < TRAIL_N; h++) {
      if (trails[h].live === 0) continue;
      const dx = trails[h].x - x, dz = trails[h].z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD) { bestD = d2; best = h; }
    }
    if (best >= 0) carve(trails[best].x, trails[best].z, x, z, amount, radius);
    else carve(x, z, x, z, amount, radius);
    let slot = best;
    if (slot < 0) {
      slot = 0;
      let oldest = trails[0].live;
      for (let h = 0; h < TRAIL_N; h++) {
        if (trails[h].live === 0) { slot = h; break; }
        if (trails[h].live < oldest) { oldest = trails[h].live; slot = h; }
      }
    }
    trails[slot].x = x;
    trails[slot].z = z;
    trails[slot].live = ++trailClock;
    launchRoost(x, z, amount);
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

  /**
   * Height of the drawn triangle at (x, z), same diagonal as the mesh index buffer
   * (a-c-b / b-c-e), plus how deep that point sits below the base. Paint ribbons
   * re-seat from this so a quad cannot lid the trench.
   */
  const paintSample = (x: number, z: number): { y: number; dig: number } => {
    const fx = (x - ox) / cellX;
    const fz = (z - oz) / cellZ;
    if (!(fx >= 0 && fz >= 0 && fx <= NX && fz <= NZ)) return { y: 0, dig: 0 };
    const i = Math.min(NX - 1, fx | 0);
    const j = Math.min(NZ - 1, fz | 0);
    const tx = fx - i;
    const tz = fz - j;
    const a = j * cols + i;
    const b = a + 1;
    const c = a + cols;
    const e = c + 1;
    const lower = tx + tz <= 1;
    const wA = lower ? 1 - tx - tz : 0;
    const wB = lower ? tx : 1 - tz;
    const wC = lower ? tz : 1 - tx;
    const wE = lower ? 0 : tx + tz - 1;
    const bary = (arr: ArrayLike<number>): number =>
      arr[a] * wA + arr[b] * wB + arr[c] * wC + arr[e] * wE;
    const d = bary(delta);
    return { y: bary(grid.heights) + d, dig: d < 0 ? -d : 0 };
  };

  const flush: Dirt['flush'] = () => {
    stepRoost();
    if (!dirty) return;
    const j0 = minJ, j1 = maxJ, i0 = minI, i1 = maxI;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = j * cols + i;
        pos[k * 3 + 1] = grid.heights[k] + delta[k];
        deltA[k] = delta[k];
        shade(k);
      }
    }
    // normals one cell wider than the vertices that moved, so the rut edge slopes correctly
    const n0 = Math.max(0, j0 - 1), n1 = Math.min(NZ, j1 + 1);
    writeNormals(Math.max(0, i0 - 1), Math.min(NX, i1 + 1), n0, n1);
    uploadRows(posAttr, j0, j1);
    uploadRows(colAttr, j0, j1);
    uploadRows(nrmAttr, n0, n1);
    {
      const from = Math.max(0, j0);
      const to = Math.min(NZ, j1);
      if (to >= from) {
        delAttr.addUpdateRange(from * cols, (to - from + 1) * cols);
        delAttr.needsUpdate = true;
      }
    }
    // Ribbons that cross this rect were draped on the undug field. Drop them onto the
    // new triangles (and fade the ones in the floor) or they form a lid over the hole.
    followPaintHeight(
      ox + i0 * cellX, ox + i1 * cellX,
      oz + j0 * cellZ, oz + j1 * cellZ,
      paintSample,
    );
    dirty = false;
    minI = NX; maxI = 0; minJ = NZ; maxJ = 0;
  };

  // ---- REAL RUTS: the collider, deformed -----------------------------------------------
  /**
   * LAYER 0 of the dirt (docs/GRAPHICS-DIRT.md §2.3). Everything above draws a furrow; this makes
   * the furrow REAL by writing the same `delta` array into Jolt's live `HeightFieldShape`.
   *
   * Why it is safe: the collider is built from this exact grid (`H[padJ+j][padI+i] = heights[j*cols+i]`),
   * so a rut delta is a height change of collider sample (padI+i, padJ+j) — the mapping is the
   * identity, one source of truth. Jolt's own author confirms runtime height edits need no
   * re-add: "Height fields can already be (partially) updated on the fly through
   * HeightFieldShape::SetHeights without triggering allocations" (JoltPhysics.js#280). The shape is
   * built with `mMinHeightValue = -PHYS_DEPTH` (src/trackTerrain.ts) so the static body's broadphase
   * AABB already contains every height we can write, and no broadphase refresh is needed.
   *
   * Why it is cheap: `flush()` already knows the dirty rect, so this is ONE SetHeights per dirty
   * rect — never per wheel, never per vertex. Measured on this host in Node against the shipped
   * wasm: 9x9 = 0.012 ms, 21x21 = 0.047 ms, 41x41 = 0.128 ms. A frame's four tyre stamps touch
   * ~10x10 samples, i.e. ~0.015 ms.
   *
   * Rules: call immediately BEFORE `jolt.Step` (never inside a step), align the patch to Jolt's
   * block size (it asserts `inX % mBlockSize == 0`), and never write a height outside the shape's
   * declared [min, max] range.
   */
  const phys: DirtPhys = {
    bound: false, calls: 0, samples: 0, skipped: 0,
    ms: 0, emaMs: 0, maxMs: 0, depth: 0, err: '',
  };
  let hfShape: any = null;
  let hfBody: any = null;
  let hfAlloc: any = null;
  let hfN = 0;
  let hfPadI = 0, hfPadJ = 0;
  let patchBuf: any = null;
  /** The FloatMemRef of `patchBuf` — `SetHeights` takes a memref, NOT the vector object itself
   *  (passing the ArrayFloat writes a buffer of ZEROS: measured in Node, the values simply never
   *  arrive). Cached because `data()` points at the vector's buffer: stable while it never
   *  reallocates, so it is refreshed only when `reserve()` grows it. */
  let patchMem: any = null;
  let patchCap = 0;
  let physTick = 0;

  const syncCollider: Dirt['syncCollider'] = (collider, Jolt, joltInterface, every = 1) => {
    if (!collider || !collider.body) return false;
    if (hfBody !== collider.body) {
      // (re)bind: a new collider means a new track / a fresh terrain.json
      hfBody = collider.body;
      hfShape = null;
      patchBuf = null;
      patchCap = 0;
      phys.bound = false;
      try {
        const raw = collider.body.GetShape();
        const cast = Jolt && typeof Jolt.castObject === 'function' && Jolt.HeightFieldShape
          ? Jolt.castObject(raw, Jolt.HeightFieldShape) : raw;
        if (!cast || typeof cast.SetHeights !== 'function') {
          phys.err = 'this Jolt binding has no HeightFieldShape.SetHeights';
          return false;
        }
        const n = cast.GetSampleCount();
        if (!(n > 1) || n !== collider.sampleCount) {
          phys.err = `height field sample count mismatch (${n} vs ${collider.sampleCount})`;
          return false;
        }
        hfAlloc = joltInterface && typeof joltInterface.GetTempAllocator === 'function'
          ? joltInterface.GetTempAllocator() : null;
        if (!hfAlloc) { phys.err = 'no Jolt temp allocator (GetTempAllocator)'; return false; }
        hfN = n;
        hfPadI = collider.padI;
        hfPadJ = collider.padJ;
        hfShape = cast;
        phys.bound = true;
        phys.err = '';
      } catch (e: any) {
        phys.err = `bind failed: ${e && e.message ? e.message : e}`;
        hfShape = null;
        return false;
      }
    }
    if (!hfShape) return false;
    // phone presets patch every second/third step: a rut does not need 120 Hz fidelity
    if (every > 1 && (physTick++ % every) !== 0) return false;
    if (!dirty) return false;
    const i0 = minI, i1 = maxI, j0 = minJ, j1 = maxJ;
    if (i1 < i0 || j1 < j0) return false;
    // grid -> collider sample space, then to Jolt's block boundary (mBlockSize 2)
    let X0 = hfPadI + i0, Y0 = hfPadJ + j0;
    let X1 = hfPadI + i1, Y1 = hfPadJ + j1;
    X0 -= X0 & 1;
    Y0 -= Y0 & 1;
    if (X1 & 1) X1++;
    if (Y1 & 1) Y1++;
    if (X1 > hfN - 1) X1 = hfN - 1;
    if (Y1 > hfN - 1) Y1 = hfN - 1;
    let sizeX = X1 - X0 + 1;
    let sizeY = Y1 - Y0 + 1;
    if (sizeX > 0 && (sizeX & 1)) sizeX--;      // an odd size would straddle a block
    if (sizeY > 0 && (sizeY & 1)) sizeY--;
    if (X0 < 0 || Y0 < 0 || sizeX < 2 || sizeY < 2 || sizeX * sizeY > PHYS_MAX_SAMPLES) {
      phys.skipped++;
      return false;
    }
    try {
      if (!patchBuf) { patchBuf = new Jolt.ArrayFloat(); patchMem = null; }
      const total = sizeX * sizeY;
      if (patchCap < total) { patchBuf.reserve(total); patchCap = total; patchMem = null; }
      if (!patchMem) patchMem = patchBuf.data();
      const t0 = performance.now();
      patchBuf.clear();
      let deepest = 0;
      for (let y = 0; y < sizeY; y++) {
        const gj = Y0 - hfPadJ + y;
        const rowOk = gj >= 0 && gj < rows;
        for (let x = 0; x < sizeX; x++) {
          const gi = X0 - hfPadI + x;
          let h = 0;
          if (rowOk && gi >= 0 && gi < cols) {
            const k = gj * cols + gi;
            const d = delta[k];
            const dc = d < -PHYS_DEPTH ? -PHYS_DEPTH : d > BERM_CEIL ? BERM_CEIL : d;
            if (dc < deepest) deepest = dc;
            h = grid.heights[k] + dc;
          }
          patchBuf.push_back(h);
        }
      }
      hfShape.SetHeights(X0, Y0, sizeX, sizeY, patchMem, sizeX, hfAlloc);
      const ms = performance.now() - t0;
      phys.calls++;
      phys.samples += total;
      phys.ms = ms;
      phys.emaMs = phys.emaMs > 0 ? phys.emaMs * 0.9 + ms * 0.1 : ms;
      if (ms > phys.maxMs) phys.maxMs = ms;
      if (-deepest > phys.depth) phys.depth = -deepest;
      return true;
    } catch (e: any) {
      phys.err = `SetHeights failed: ${e && e.message ? e.message : e}`;
      hfShape = null;
      return false;
    }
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

  const digAt: Dirt['digAt'] = (x, z) => {
    const i = Math.round((x - ox) / cellX), j = Math.round((z - oz) / cellZ);
    if (i < 0 || j < 0 || i > NX || j > NZ) return 0;
    const d = -delta[j * cols + i];
    return d > 0 ? d : 0;
  };

  const rebase: Dirt['rebase'] = () => {
    for (let k = 0; k < count; k++) pos[k * 3 + 1] = grid.heights[k] + delta[k];
    writeNormals(0, NX, 0, NZ);
    for (let k = 0; k < count; k++) shade(k);
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    nrmAttr.needsUpdate = true;
    seatClods();
    for (let h = 0; h < TRAIL_N; h++) trails[h].live = 0;
    dirty = false;
    minI = NX; maxI = 0; minJ = NZ; maxJ = 0;
  };

  const spawnAt: Dirt['spawnAt'] = (x, z) => {
    spawnClearX = x; spawnClearZ = z;
    seatClods();
  };

  const colliderHeightAt: Dirt['colliderHeightAt'] = (gi, gj) => {
    if (!hfShape) return null;
    const i = hfPadI + gi, j = hfPadJ + gj;
    if (i < 0 || j < 0 || i >= hfN || j >= hfN) return null;
    try { return hfShape.GetPosition(i, j).GetY(); } catch { return null; }
  };

  return { mesh, stamp, flush, heightAt, digAt, rebase, spawnAt, setLod, syncCollider, phys, colliderHeightAt };
}
