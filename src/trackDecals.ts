import * as THREE from 'three';
import { TerrainGrid, terrainHeightAt } from './trackTerrain';

// ---------------------------------------------------------------- track paint ----
//
// The Allegiant 2026 Freestyle level paints its whole track with 516 BeamNG `DecalRoad` splines
// (Freestyle Decals, Dirt Decals, Chalk Lines, Paint, Decals/*, WaterDecals): tyre marks, dirt
// splatters, coloured paint swaths, chalk boundary lines and the Monster Jam logo. Every one of
// them is a polyline with a width, a material and a `textureLength`; nothing was rendering them.
//
// This module turns each spline into a RIBBON that is draped onto the real terrain height field
// and merged per atlas, so the entire paint layer of the track is 2 draw calls:
//
//   atlas 0 "paint"  chalk_real, monsterjamlogo, paint_base*, paint_side*, water_*
//   atlas 1 "dirt"   dirt_colora, dirt_smooth, dirt_splatter*, dirt_track, mttreads*
//
// The textures and the normalised road list come from tools/convert_decals.py (public/assets/
// tex/decals/atlas_*.png + public/assets/track/decals.json). Each tile already carries the
// material's opacity mask in its alpha channel - that mask is the shape of the paint - and the
// per-material `baseColorFactor` is applied as a vertex colour (see the converter's header for
// why: it collapses 29 materials into 15 tiles).
//
// Implementation notes that matter:
//   * UVs follow BeamNG: U across the road width (0..1), V along the road, one tile per
//     `textureLength` metres. With an atlas, V has to wrap INSIDE the tile, so the ribbon is
//     split at every tile boundary (a vertex ring is emitted twice, ending the old tile at v=1
//     and starting the new one at v=0) - otherwise a single quad would smear the whole tile.
//   * Vertices are draped one by one (terrainHeightAt + 0.025 m), so the ribbons follow the
//     sculpted dirt instead of floating over the ramps. polygonOffset(-1,-2) plus depthWrite
//     false keeps them off the terrain's depth values.
//   * The dirt atlas has a lower renderOrder than the paint atlas, so paint and chalk always
//     blend on top of the tyre marks, exactly like BeamNG's renderPriority ordering.
//   * Triangle budget: measured 20,604 triangles / 26,946 vertices for all 516 splines (~8.8 km
//     of spline at a 0.9 m step); anything above `maxTriangles` (default 60k, the phone budget)
//     is skipped and counted (currently 0 skipped).

const DECALS_URL = './assets/track/decals.json';

export interface TrackDecalOpts {
  /** The shared terrain grid: ribbons are draped onto it, so pass it AFTER terrain.json loaded. */
  grid: TerrainGrid;
  /** Road list written by tools/convert_decals.py. */
  url?: string;
  /** Height above the terrain surface (metres) - keeps the ribbons clear of the dirt mesh. */
  yOffset?: number;
  /** Hard cap on the whole layer, in triangles. */
  maxTriangles?: number;
  /** Target spine sample spacing in metres. */
  step?: number;
  /** Anisotropy for the atlas (the dev/phone renderer usually sits at 4). */
  anisotropy?: number;
  /** Log a one-line summary (default true). */
  log?: boolean;
}

export interface TrackDecalResult {
  group: THREE.Group;
  meshes: THREE.Mesh[];
  /** Splines that produced geometry. */
  roads: number;
  /** Splines dropped because they were degenerate or over budget. */
  skipped: number;
  triangles: number;
  vertices: number;
  /** Draw calls this layer adds (one per atlas that got geometry). */
  drawCalls: number;
  byAtlas: { url: string; roads: number; triangles: number }[];
}

interface DecalDoc {
  atlas: {
    tile: number; cols: number; rows: number; pad: number;
    images: { url: string; w: number; h: number }[];
  };
  tiles: { name: string; atlas: number; col: number; row: number }[];
  materials: Record<string, { tile: number; tint: number[] }>;
  roadCount: number;
  roads: { m: string; p: number; t: number | null; f: number[]; w: number[]; n: number[]; g: string }[];
}

/** One spine sample of a ribbon: world x/z, full width, unit lateral ("right"), arc length. */
interface Ring { x: number; z: number; w: number; rx: number; rz: number; s: number; }

interface Acc {
  pos: number[]; nrm: number[]; uv: number[]; col: number[];
  idx: number[]; verts: number; tris: number; roads: number;
}

/**
 * Build the track's paint layer and add it to the scene. Safe to call once; returns counts so
 * the headless checks can assert the paint actually landed.
 */
export async function buildTrackDecals(
  scene: THREE.Scene, opts: TrackDecalOpts,
): Promise<TrackDecalResult> {
  const grid = opts.grid;
  const yOffset = opts.yOffset ?? 0.025;
  const maxTris = opts.maxTriangles ?? 60000;
  const step = opts.step ?? 0.9;
  const aniso = opts.anisotropy ?? 4;
  const url = opts.url ?? DECALS_URL;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`[decals] ${url} -> ${res.status} ${res.statusText}`);
  const doc = (await res.json()) as DecalDoc;

  const loader = new THREE.TextureLoader();
  const textures = await Promise.all(doc.atlas.images.map((im) => loader.loadAsync(im.url)));
  for (const t of textures) {
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = aniso;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
  }

  const tile = doc.atlas.tile;
  const pad = doc.atlas.pad;
  // tile index -> the UV rectangle of its art inside its atlas sheet, V flipped for three
  const rect: { atlas: number; u0: number; u1: number; v0: number; v1: number }[] = doc.tiles.map((tl) => {
    const im = doc.atlas.images[tl.atlas];
    const x0 = tl.col * tile + pad, x1 = (tl.col + 1) * tile - pad;
    const y0 = tl.row * tile + pad, y1 = (tl.row + 1) * tile - pad;
    return {
      atlas: tl.atlas,
      u0: x0 / im.w, u1: x1 / im.w,
      v0: 1 - y1 / im.h, v1: 1 - y0 / im.h,
    };
  });

  const accs: Acc[] = doc.atlas.images.map(() => ({
    pos: [], nrm: [], uv: [], col: [], idx: [], verts: 0, tris: 0, roads: 0,
  }));

  let skipped = 0;
  for (const road of doc.roads) {
    const mat = doc.materials[road.m];
    const tr = mat ? rect[mat.tile] : null;
    const acc = tr ? accs[tr.atlas] : null;
    if (!mat || !tr || !acc) { skipped++; continue; }

    const rings = spine(road, step);
    if (rings.length < 2) { skipped++; continue; }
    const total = rings[rings.length - 1].s;
    if (total < 0.05) { skipped++; continue; }

    // V tiling: one tile per textureLength metres, else one per road width (square tiles)
    const width = Math.max(...road.w);
    const tl = road.t && road.t > 0.2 ? road.t : Math.max(1, Math.min(12, width));
    const split = splitAtTileBounds(rings, tl);

    // how many strips (triangle batches) this road will add, for the budget check
    const trisNeeded = 2 * (split.length - 1);
    if (acc.tris + trisNeeded > maxTris) { skipped++; continue; }

    const [f0, f1] = [road.f?.[0] ?? 0, road.f?.[1] ?? 0];
    const cr = mat.tint[0], cg = mat.tint[1], cb = mat.tint[2];

    // rings already carry U across the width and V inside one tile; emit a strip per tile run
    let start = 0;
    for (let i = 1; i <= split.length; i++) {
      const bend = i === split.length || Math.floor(split[i].s / tl) !== Math.floor(split[start].s / tl);
      if (!bend) continue;
      emitRun(acc, split, start, i - 1, tl, tr, cr, cg, cb, grid, yOffset, total, f0, f1);
      start = i;
    }
    acc.roads++;
  }

  const group = new THREE.Group();
  group.name = 'trackDecals';
  const meshes: THREE.Mesh[] = [];
  const byAtlas: TrackDecalResult['byAtlas'] = [];
  let triangles = 0, vertices = 0, roads = 0;

  for (let a = 0; a < accs.length; a++) {
    const acc = accs[a];
    if (acc.verts === 0) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(acc.nrm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(acc.col, 4));   // rgb = tint, a = fade
    geo.setIndex(acc.verts > 65535 ? new THREE.Uint32BufferAttribute(acc.idx, 1)
                                   : new THREE.Uint16BufferAttribute(acc.idx, 1));
    geo.computeBoundingSphere();

    const mat = new THREE.MeshStandardMaterial({
      map: textures[a],
      transparent: true,
      depthWrite: false,
      // the mask is in the alpha channel: discarding the near-zero tail saves a lot of fill
      alphaTest: 0.006,
      vertexColors: true,
      roughness: 0.94,
      metalness: 0.0,
      side: THREE.FrontSide,
      // sit on top of the terrain's depth values without touching the terrain material
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `trackDecals:${a}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    // atlas 0 is the paint/chalk family: draw it after the dirt marks so paint reads on top
    mesh.renderOrder = a === 0 ? 2 : 1;
    mesh.frustumCulled = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    meshes.push(mesh);
    triangles += acc.tris;
    vertices += acc.verts;
    roads += acc.roads;
    byAtlas.push({ url: doc.atlas.images[a].url, roads: acc.roads, triangles: acc.tris });
  }

  scene.add(group);
  const result: TrackDecalResult = {
    group, meshes, roads, skipped, triangles, vertices,
    drawCalls: meshes.length, byAtlas,
  };
  // debug / verification handle (the headless checks read this)
  (globalThis as any).__MJ_DECALS = result;
  if (opts.log !== false) {
    console.info(`[decals] ${roads} paint splines, ${meshes.length} draw calls, `
      + `${triangles} tris, ${vertices} verts, ${skipped} skipped`);
  }
  return result;
}

// ------------------------------------------------------------------- geometry ----

/** Resample a DecalRoad polyline into evenly spaced rings with miter-corrected lateral vectors. */
function spine(road: { n: number[]; w: number[] }, step: number): Ring[] {
  const N = Math.min(road.w.length, Math.floor(road.n.length / 3));
  if (N < 2) return [];
  const xs: number[] = [], zs: number[] = [];
  for (let i = 0; i < N; i++) { xs.push(road.n[i * 3]); zs.push(road.n[i * 3 + 2]); }

  // per-segment unit direction, then a per-node tangent = normalised average of its two segments
  const segT: [number, number][] = [];
  for (let i = 0; i + 1 < N; i++) {
    const dx = xs[i + 1] - xs[i], dz = zs[i + 1] - zs[i];
    const L = Math.hypot(dx, dz);
    segT.push(L > 1e-6 ? [dx / L, dz / L] : [1, 0]);
  }
  const nodeT: [number, number][] = [];
  for (let i = 0; i < N; i++) {
    const a = segT[Math.max(0, i - 1)], b = segT[Math.min(segT.length - 1, i)];
    let tx = a[0] + b[0], tz = a[1] + b[1];
    const L = Math.hypot(tx, tz) || 1;
    nodeT.push([tx / L, tz / L]);
  }

  const rings: Ring[] = [];
  let s = 0;
  for (let i = 0; i + 1 < N; i++) {
    const x0 = xs[i], z0 = zs[i], x1 = xs[i + 1], z1 = zs[i + 1];
    const w0 = road.w[i], w1 = road.w[i + 1];
    const t0 = nodeT[i], t1 = nodeT[i + 1];
    const L = Math.hypot(x1 - x0, z1 - z0);
    if (L < 1e-4) continue;
    const segs = Math.max(1, Math.ceil(L / step));
    for (let k = 0; k < segs; k++) {
      const u = k / segs;
      let tx = t0[0] + (t1[0] - t0[0]) * u, tz = t0[1] + (t1[1] - t0[1]) * u;
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl; tz /= tl;
      rings.push({
        x: x0 + (x1 - x0) * u, z: z0 + (z1 - z0) * u,
        w: w0 + (w1 - w0) * u,
        rx: -tz, rz: tx,                       // lateral = tangent x up
        s,
      });
      s += L / segs;
    }
  }
  if (!rings.length) return [];
  const i = N - 1;
  rings.push({ x: xs[i], z: zs[i], w: road.w[i], rx: -nodeT[i][1], rz: nodeT[i][0], s });
  return rings;
}

/** Insert a ring exactly at every tile boundary so no triangle straddles a V wrap. */
function splitAtTileBounds(rings: Ring[], tl: number): Ring[] {
  const out: Ring[] = [rings[0]];
  for (let i = 1; i < rings.length; i++) {
    const a = out[out.length - 1], b = rings[i];
    let k = Math.floor(a.s / tl) + 1;
    while (k * tl < b.s - 1e-6) {
      const sB = k * tl;
      const u = (sB - a.s) / (b.s - a.s);
      let rx = a.rx + (b.rx - a.rx) * u, rz = a.rz + (b.rz - a.rz) * u;
      const L = Math.hypot(rx, rz) || 1;
      rx /= L; rz /= L;
      out.push({
        x: a.x + (b.x - a.x) * u, z: a.z + (b.z - a.z) * u,
        w: a.w + (b.w - a.w) * u, rx, rz, s: sB,
      });
      k++;
    }
    out.push(b);
  }
  return out;
}

/** Emit one tile-run strip (rings start..end inclusive) into an atlas accumulator. */
function emitRun(
  acc: Acc, rings: Ring[], start: number, end: number, tl: number,
  tr: { u0: number; u1: number; v0: number; v1: number },
  cr: number, cg: number, cb: number,
  grid: TerrainGrid, yOffset: number, total: number, f0: number, f1: number,
): void {
  const count = end - start + 1;
  if (count < 2) return;
  const base = acc.verts;
  for (let i = start; i <= end; i++) {
    const r = rings[i];
    const hw = r.w * 0.5;
    // right (+lateral) vertex -> U = 1, left -> U = 0
    for (let side = 0; side < 2; side++) {
      const sgn = side === 0 ? 1 : -1;
      const x = r.x + r.rx * hw * sgn;
      const z = r.z + r.rz * hw * sgn;
      const y = terrainHeightAt(grid, x, z) + yOffset;
      acc.pos.push(x, y, z);
      acc.nrm.push(0, 1, 0);
      const vFrac = r.s / tl - Math.floor(r.s / tl);
      acc.uv.push(
        side === 0 ? tr.u1 : tr.u0,
        tr.v0 + Math.max(0, Math.min(1, vFrac)) * (tr.v1 - tr.v0),
      );
      // BeamNG's start/end fade, applied as vertex alpha
      let a = 1;
      if (f0 > 0) a *= Math.min(1, r.s / f0);
      if (f1 > 0) a *= Math.min(1, (total - r.s) / f1);
      acc.col.push(cr, cg, cb, a);
    }
  }
  for (let i = 0; i + 1 < count; i++) {
    const a0 = base + i * 2, b0 = a0 + 1;      // right, left
    const a1 = a0 + 2, b1 = a0 + 3;
    acc.idx.push(a0, a1, b0, a1, b1, b0);      // wound so the face normal points up
  }
  acc.verts += count * 2;
  acc.tris += (count - 1) * 2;
}
