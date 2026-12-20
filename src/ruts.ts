import * as THREE from 'three';
import { Materials } from './assets';

/** Deformable dirt: a height-grid mesh whose vertices drop where tires spin. */
export interface Dirt {
  mesh: THREE.Mesh;
  /** Stamp a rut at world (x,z). amount in metres (positive digs down). */
  stamp(x: number, z: number, amount: number, radius: number): void;
  /** Upload pending vertex changes to the GPU. */
  flush(): void;
  heightAt(x: number, z: number): number;
}

// ---- look tuning ------------------------------------------------------------
/** World metres covered by one dirt-texture tile. UVs are metres / TILE_M and the map repeat is 1. */
const TILE_M = 4.5;
/** Deepest a rut can dig (metres). */
const RUT_FLOOR = -0.26;
/** Highest a berm can pile up (metres). */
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
const CLOD_COUNT = 420;
const CLOD_RADIUS = 0.11;
/** Keep the truck spawn area clear of clods. */
const SPAWN_CLEAR_X = 0;
const SPAWN_CLEAR_Z = -14;
const SPAWN_CLEAR_R = 6;

/** Smoothstep, so the tint fades in instead of banding at the threshold. */
const smooth = (t: number): number => t * t * (3 - 2 * t);

export function buildDirt(scene: THREE.Scene, mats: Materials, halfX: number, halfZ: number): Dirt {
  const NX = 150, NZ = 90;
  const w = halfX * 2, d = halfZ * 2;
  const cols = NX + 1, rows = NZ + 1;
  const heights = new Float32Array(cols * rows);
  const pos = new Float32Array(cols * rows * 3);
  const uv = new Float32Array(cols * rows * 2);
  const col = new Float32Array(cols * rows * 3);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = (j * cols + i) * 3;
      const n = 0.94 + 0.08 * Math.sin(i * 0.11) * Math.cos(j * 0.09) + 0.05 * Math.sin((i + j) * 0.045);
      col[k] = n; col[k + 1] = n * 0.995; col[k + 2] = n * 0.985;
    }
  }

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i;
      const x = -halfX + (i / NX) * w;
      const z = -halfZ + (j / NZ) * d;
      pos[k * 3 + 0] = x;
      pos[k * 3 + 1] = 0;
      pos[k * 3 + 2] = z;
      // UVs in world metres / TILE_M: one texture tile every TILE_M, so the 2k mud
      // detail stays crisp instead of collapsing into moire across the whole floor.
      uv[k * 2 + 0] = x / TILE_M;
      uv[k * 2 + 1] = z / TILE_M;
      col[k * 3 + 0] = 1;
      col[k * 3 + 1] = 1;
      col[k * 3 + 2] = 1;
    }
  }
  const idx = new Uint32Array(NX * NZ * 6);
  let t = 0;
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const a = j * cols + i, b = a + 1, c = a + cols, e = c + 1;
      idx[t++] = a; idx[t++] = c; idx[t++] = b;
      idx[t++] = b; idx[t++] = c; idx[t++] = e;
    }
  }

  // The UVs above are already in tile units, so the dirt maps must not repeat again.
  // assets.ts hands out a non-unit repeat on the mud set; those three textures are
  // referenced only by mats.dirt, so pinning them to 1 keeps tiling at exactly TILE_M.
  const dirtMaps = [
    mats.dirt.map, mats.dirt.normalMap, mats.dirt.roughnessMap,
    mats.dirt.metalnessMap, mats.dirt.aoMap,
  ];
  for (const tex of dirtMaps) {
    if (tex && (tex.repeat.x !== 1 || tex.repeat.y !== 1)) tex.repeat.set(1, 1);
  }

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(pos, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  // mats.dirt is vertexColors: true, so the mesh needs a colour attribute or it draws black.
  const colAttr = new THREE.BufferAttribute(col, 3);
  colAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('color', colAttr);
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  normAttr.setUsage(THREE.DynamicDrawUsage);

  const mesh = new THREE.Mesh(geo, mats.dirt);
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  scene.add(mesh);

  // ---- instanced dirt clods: cheap silhouette break-up across the floor --------
  const clodGeo = new THREE.IcosahedronGeometry(CLOD_RADIUS, 0);
  // Non-indexed polyhedron: recomputing normals yields per-face normals, so the
  // clods read as angular clumps of dirt rather than little spheres.
  clodGeo.computeVertexNormals();
  const clodVerts = clodGeo.getAttribute('position').count;
  const clodCol = new Float32Array(clodVerts * 3);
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
  clodGeo.setAttribute('color', new THREE.BufferAttribute(clodCol, 3));

  const clods = new THREE.InstancedMesh(clodGeo, mats.dirtRough, CLOD_COUNT);
  clods.castShadow = true;
  clods.receiveShadow = true;
  clods.frustumCulled = false;
  clods.name = 'dirtClods';

  const m4 = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const vPos = new THREE.Vector3();
  const vScale = new THREE.Vector3();
  const tint = new THREE.Color();
  const clearSq = SPAWN_CLEAR_R * SPAWN_CLEAR_R;
  let placed = 0, guard = 0;
  while (placed < CLOD_COUNT && guard < CLOD_COUNT * 24) {
    guard++;
    const x = (rnd() * 2 - 1) * (halfX - 0.35);
    const z = (rnd() * 2 - 1) * (halfZ - 0.35);
    const dx = x - SPAWN_CLEAR_X, dz = z - SPAWN_CLEAR_Z;
    if (dx * dx + dz * dz < clearSq) continue;
    const sc = 0.5 + rnd() * 1.3;                               // 0.5 .. 1.8
    euler.set((rnd() - 0.5) * 0.6, rnd() * Math.PI * 2, (rnd() - 0.5) * 0.6);
    quat.setFromEuler(euler);
    vPos.set(x, -0.02 + rnd() * 0.05, z);                       // half-buried
    vScale.set(sc * (0.8 + rnd() * 0.45), sc * (0.55 + rnd() * 0.4), sc * (0.8 + rnd() * 0.45));
    m4.compose(vPos, quat, vScale);
    clods.setMatrixAt(placed, m4);
    const kt = 0.72 + rnd() * 0.34;
    tint.setRGB(kt, kt * 0.96, kt * 0.9);
    clods.setColorAt(placed, tint);
    placed++;
  }
  clods.instanceMatrix.needsUpdate = true;
  if (clods.instanceColor) clods.instanceColor.needsUpdate = true;
  scene.add(clods);

  const cx = w / NX, cz = d / NZ;
  let dirty = false;
  let minI = NX, maxI = 0, minJ = NZ, maxJ = 0;

  const stamp: Dirt['stamp'] = (x, z, amount, radius) => {
    const i0 = Math.max(0, Math.floor((x - radius + halfX) / cx));
    const i1 = Math.min(NX, Math.ceil((x + radius + halfX) / cx));
    const j0 = Math.max(0, Math.floor((z - radius + halfZ) / cz));
    const j1 = Math.min(NZ, Math.ceil((z + radius + halfZ) / cz));
    if (i1 < i0 || j1 < j0) return;
    minI = Math.min(minI, i0); maxI = Math.max(maxI, i1);
    minJ = Math.min(minJ, j0); maxJ = Math.max(maxJ, j1);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const wx = -halfX + i * cx, wz = -halfZ + j * cz;
        const dist = Math.hypot(wx - x, wz - z);
        if (dist > radius) continue;
        const f = 1 - dist / radius;
        const k = j * cols + i;
        const next = Math.max(RUT_FLOOR, heights[k] - amount * f * f);
        if (next < heights[k]) { heights[k] = next; dirty = true; }
      }
    }
    // small berm around the rim so the rut reads in 3D
    const rb = radius * 1.35;
    const b0 = Math.max(0, Math.floor((x - rb + halfX) / cx));
    const b1 = Math.min(NX, Math.ceil((x + rb + halfX) / cx));
    const e0 = Math.max(0, Math.floor((z - rb + halfZ) / cz));
    const e1 = Math.min(NZ, Math.ceil((z + rb + halfZ) / cz));
    for (let j = e0; j <= e1; j++) {
      for (let i = b0; i <= b1; i++) {
        const wx = -halfX + i * cx, wz = -halfZ + j * cz;
        const dist = Math.hypot(wx - x, wz - z);
        if (dist < radius * 0.85 || dist > rb) continue;
        const f = Math.sin(((dist - radius * 0.85) / (rb - radius * 0.85)) * Math.PI);
        const k = j * cols + i;
        const next = Math.min(BERM_CEIL, heights[k] + amount * 0.28 * f);
        if (next === heights[k]) continue;   // already capped: nothing to upload
        heights[k] = next;
        dirty = true;
        minI = Math.min(minI, i); maxI = Math.max(maxI, i);
        minJ = Math.min(minJ, j); maxJ = Math.max(maxJ, j);
      }
    }
  };

  /** Tint one vertex from its height: dug ruts go dark/cool, berm crests go light/warm. */
  const shade = (k: number): void => {
    const h = heights[k];
    let r = 1, g = 1, b = 1;
    if (h < 0) {
      const s = smooth(Math.min(1, -h / -WET_AT));
      r = 1 + (WET[0] - 1) * s;
      g = 1 + (WET[1] - 1) * s;
      b = 1 + (WET[2] - 1) * s;
    } else if (h > 0) {
      const s = smooth(Math.min(1, h / DRY_AT));
      r = 1 + (DRY[0] - 1) * s;
      g = 1 + (DRY[1] - 1) * s;
      b = 1 + (DRY[2] - 1) * s;
    }
    col[k * 3 + 0] = r;
    col[k * 3 + 1] = g;
    col[k * 3 + 2] = b;
  };

  const flush: Dirt['flush'] = () => {
    if (!dirty) return;
    for (let j = minJ; j <= maxJ; j++) {
      for (let i = minI; i <= maxI; i++) {
        const k = j * cols + i;
        pos[k * 3 + 1] = heights[k];
        shade(k);
      }
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    geo.computeVertexNormals();
    normAttr.needsUpdate = true;
    dirty = false;
    minI = NX; maxI = 0; minJ = NZ; maxJ = 0;
  };

  const heightAt: Dirt['heightAt'] = (x, z) => {
    const i = Math.round((x + halfX) / cx), j = Math.round((z + halfZ) / cz);
    if (i < 0 || j < 0 || i > NX || j > NZ) return 0;
    return heights[j * cols + i];
  };

  return { mesh, stamp, flush, heightAt };
}
