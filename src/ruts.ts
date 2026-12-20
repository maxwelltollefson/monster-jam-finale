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

export function buildDirt(scene: THREE.Scene, mats: Materials, halfX: number, halfZ: number): Dirt {
  const NX = 150, NZ = 90;
  const w = halfX * 2, d = halfZ * 2;
  const cols = NX + 1, rows = NZ + 1;
  const heights = new Float32Array(cols * rows);
  const pos = new Float32Array(cols * rows * 3);
  const uv = new Float32Array(cols * rows * 2);

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i;
      const x = -halfX + (i / NX) * w;
      const z = -halfZ + (j / NZ) * d;
      pos[k * 3 + 0] = x;
      pos[k * 3 + 1] = 0;
      pos[k * 3 + 2] = z;
      uv[k * 2 + 0] = (x / w) * 18;
      uv[k * 2 + 1] = (z / d) * 11;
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

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(pos, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  normAttr.setUsage(THREE.DynamicDrawUsage);

  const mesh = new THREE.Mesh(geo, mats.dirt);
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  scene.add(mesh);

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
        const floor = -0.26;
        const next = Math.max(floor, heights[k] - amount * f * f);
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
        heights[k] = Math.min(0.10, heights[k] + amount * 0.28 * f);
        dirty = true;
        minI = Math.min(minI, i); maxI = Math.max(maxI, i);
        minJ = Math.min(minJ, j); maxJ = Math.max(maxJ, j);
      }
    }
  };

  const flush: Dirt['flush'] = () => {
    if (!dirty) return;
    for (let j = minJ; j <= maxJ; j++) {
      for (let i = minI; i <= maxI; i++) {
        const k = j * cols + i;
        pos[k * 3 + 1] = heights[k];
      }
    }
    posAttr.needsUpdate = true;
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
