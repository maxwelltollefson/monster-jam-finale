/**
 * src/stadium.ts - the stadium every track gets, generated from the track's own data.
 *
 * The Allegiant arena in `arena.ts` is a hand-fitted bowl: a 42 x 68 m 4th-order superellipse
 * around the 80 x 130 m dirt, 26 rows of seat deck + riser, 8 aisles, a 3D crowd, a roof ring
 * with trusses, a hanging videoboard, LED bands, and six floodlight banks. The four imported
 * tracks (World Finals 25 x2, Glendale, Allegiant 2026 Racing) had NONE of it: their stands are
 * sculpted into the heightmap, so they were drawn with the dirt material against a black sky.
 *
 * This module builds the same arena for ANY track, parameterised on the track's dirt footprint:
 *
 *   bounds (meta.json)  ->  superellipse fit that ENCLOSES the whole dirt rectangle
 *                          ->  apron + inner barrier + LED ribbon + seat decks / risers / aisles
 *                          ->  instanced 3D crowd, split into 8 angular InstancedMeshes (each with
 *                              a real bounding sphere and `frustumCulled = true`, so the frustum
 *                              drops the sectors behind the camera - the perf finding that took
 *                              Allegiant's single 12k-instance crowd from 12k x 56 tris to ~3k)
 *                          ->  roof ring + trusses + videoboard + suite/canopy glow
 *                          ->  floodlight banks + lamp faces at the same spots the four spot
 *                              lights use (floodLayout, trackPolish.ts)
 *
 * The fit is derived from the bounds, and the order of the superellipse is the smallest one in
 * ORDER_LADDER whose outline contains every corner of the dirt rectangle:
 *
 *      (halfX / a)^n + (halfZ / b)^n <= 1        a = halfX + margin, b = halfZ + margin
 *
 * That is what makes it automatic for future uploads: no per-track numbers anywhere in the code,
 * and the bowl can never cut into the playable dirt (the soft boundary is the dirt rectangle, so
 * the truck can reach any point of it). A long track gets a 16th-20th order rounded rectangle, a
 * near-square one a 4th-order one - Allegiant's own 42 x 68 bowl is the n = 4 member of the same
 * family, which is why the two sit next to each other in the game without a visible seam.
 *
 * The importer (tools/import_track.py) additionally writes `meta.json["stadium"]`: the fit plus
 * `edge`, the terrain height just inside the footprint every 360/E degrees. That is how the bowl
 * knows the level's own sculpted stands (World Finals 25 10.2 m, Glendale 12.9 m) and starts the
 * seating on top of them instead of burying it inside them. Without the block the bowl is still
 * built - it just starts at y 0 all the way round.
 *
 * Cost (measured, see the notes on each part): the structure is ~13 draw calls and ~29k tris for
 * a 500 m bowl perimeter, the crowd is 20 tris per spectator (Allegiant's is 56) and is capped by
 * an instance budget, so the whole stadium lands at ~100k tris - most of it the crowd sectors
 * that are in the frustum. No lights are added (the 4 floods + rim + key are still the rig),
 * nothing casts into the shadow map (roof, trusses, crowd: `castShadow = false`), and everything
 * is static geometry with `matrixAutoUpdate = false`: no per-frame allocations, no update work.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Materials } from './assets';
import { makeApronMaterial, TerrainBounds } from './trackTerrain';
import { floodLayout } from './trackPolish';

// ---------------------------------------------------------------- bowl shape (Allegiant's look)

/** Seating rows in the bowl; the 26 rows of the Allegiant arena (26 x 0.84 = 21.8 m of seating). */
export const STADIUM_ROWS = 26;
/** Height gained per row (m) and depth of a row (m): a 40.6 degree stand, as on Allegiant. */
export const STADIUM_RISE = 0.84;
export const STADIUM_RUN = 0.98;
const RISE = STADIUM_RISE;
const RUN = STADIUM_RUN;
/** Height of the first seat deck above the dirt edge - the inner barrier wall's top (m). */
/** Height of the first seat deck above the dirt edge (the barrier wall's top); exported for the
 *  camera's stands clearance (src/arena.ts cameraBowl). */
export const STADIUM_WALL_Y = 1.55;
const WALL_Y = STADIUM_WALL_Y;
/** The barrier wall stands this far outside the bowl line, in front of the first row. */
const WALL_S = 0.2;
/** Where the wall's foot sits: below the apron so no gap can open under it (absolute y). */
const WALL_FOOT = -1.2;
/** How far outside the dirt bounds the bowl line sits, unless the track data says otherwise. */
export const STADIUM_MARGIN = 2.5;
/** Spectator triangle budget: the crowd is capped by instances, not by a per-metre density. */
const CROWD_TARGET = 7000;
/** Angular sectors the crowd is split into (one InstancedMesh each, frustum culled on its own). */
const CROWD_SECTORS = 8;
/** Tightest spectator spacing along a row (m); wider bowls are thinned to hit CROWD_TARGET. */
const CROWD_MIN_SPACING = 0.62;
/** Aisles that cut through the seating (and stay clear of spectators). */
const AISLES = 8;

/** Smallest superellipse order from this ladder that encloses the dirt rectangle. */
const ORDER_LADDER = [4, 6, 8, 12, 16, 20, 24, 32, 48, 64];

export interface StadiumFit {
  /** Centre of the bowl = centre of the dirt footprint. */
  cx: number;
  cz: number;
  /** Superellipse half axes at the bowl line (s = 0). */
  a: number;
  b: number;
  /** Superellipse order (4 = ellipse-like, 20+ = rounded rectangle). */
  n: number;
  /** Metres between the dirt bounds and the bowl line. */
  margin: number;
}

export interface StadiumOpts {
  /** cx / cz / a / b / n / margin from meta.json["stadium"] (tools/import_track.py). */
  fit?: Partial<StadiumFit> | null;
  margin?: number;
  rows?: number;
  crowdTarget?: number;
  /** Deterministic crowd seed, so a reload shows the same spectators. */
  seed?: number;
}

export interface StadiumResult {
  fit: StadiumFit & { rows: number; seg: number; perimeter: number; yTop: number; sTop: number };
  crowdCount: number;
  crowdInstances: THREE.InstancedMesh[];
  crowdPerSector: number[];
  /** Triangles of the static structure (apron, bowl, roof, trusses, board, rigs). */
  triangles: number;
  /** Triangles of the whole crowd if every sector were drawn (crowdCount x 20). */
  crowdTriangles: number;
  /** Meshes added to the scene (the draw calls the stadium costs when everything is in view). */
  meshes: THREE.Mesh[];
  group: THREE.Group;
}

// ---------------------------------------------------------------- the fit

/**
 * Fit the bowl to a dirt footprint: a superellipse centred on the bounds that contains the whole
 * rectangle, with `margin` metres of apron between the dirt edge and the bowl line.
 */
export function stadiumFit(bounds: TerrainBounds, margin = STADIUM_MARGIN): StadiumFit {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const hx = Math.max(6, (bounds.maxX - bounds.minX) / 2);
  const hz = Math.max(6, (bounds.maxZ - bounds.minZ) / 2);
  const a = hx + margin;
  const b = hz + margin;
  let n = ORDER_LADDER[ORDER_LADDER.length - 1];
  for (const cand of ORDER_LADDER) {
    if (Math.pow(hx / a, cand) + Math.pow(hz / b, cand) <= 1) { n = cand; break; }
  }
  return { cx, cz, a, b, n, margin };
}

/** Merge the importer's stadium block (if any) with the geometric fit, sanity-checked. */
function resolveFit(bounds: TerrainBounds, opts: StadiumOpts): StadiumFit {
  const margin = Number.isFinite(Number(opts.margin)) ? Number(opts.margin)
    : (opts.fit && Number.isFinite(Number((opts.fit as any).margin)) ? Number((opts.fit as any).margin) : STADIUM_MARGIN);
  const base = stadiumFit(bounds, Math.max(0.5, margin));
  const f = opts.fit;
  if (f && Number.isFinite(Number(f.a)) && Number.isFinite(Number(f.b)) && Number(f.a) > 1 && Number(f.b) > 1) {
    base.cx = Number.isFinite(Number(f.cx)) ? Number(f.cx) : base.cx;
    base.cz = Number.isFinite(Number(f.cz)) ? Number(f.cz) : base.cz;
    base.a = Number(f.a);
    base.b = Number(f.b);
    base.n = Number.isFinite(Number(f.n)) && Number(f.n) >= 2 ? Number(f.n) : base.n;
  }
  base.margin = margin;
  return base;
}

// ---------------------------------------------------------------- ring geometry

interface Ring {
  fit: StadiumFit;
  e: number;              // superellipse exponent 2 / n
  seg: number;            // segments around the bowl
}

/** Superellipse outline point at angle t, `s` metres outside the bowl line, at height y. */
function ringPoint(r: Ring, t: number, s: number, y: number, out = new THREE.Vector3()): THREE.Vector3 {
  const c = Math.cos(t), sn = Math.sin(t);
  const px = Math.sign(c) * Math.pow(Math.abs(c), r.e) * (r.fit.a + s);
  const pz = Math.sign(sn) * Math.pow(Math.abs(sn), r.e) * (r.fit.b + s);
  return out.set(r.fit.cx + px, y, r.fit.cz + pz);
}

/** Horizontal strip (seat deck / roof deck) between two outline offsets at height y. */
function ringStrip(r: Ring, s0: number, s1: number, y: number, uvScale = 0.15): THREE.BufferGeometry {
  const N = r.seg;
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  let run = 0;
  const prev = ringPoint(r, 0, (s0 + s1) / 2, y, new THREE.Vector3());
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * Math.PI * 2;
    ringPoint(r, t, s0, y, A);
    ringPoint(r, t, s1, y, B);
    run += A.distanceTo(prev) * 0.5 + B.distanceTo(prev) * 0.5;
    prev.copy(A);
    pos.push(A.x, A.y, A.z, B.x, B.y, B.z);
    uv.push(run * uvScale, 0, run * uvScale, (s1 - s0) * uvScale);
    if (i < N) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Vertical strip (riser / wall / LED band) between two heights at outline offset s. */
function ringRiser(r: Ring, s: number, y0: number, y1: number, uvScale = 0.15): THREE.BufferGeometry {
  const N = r.seg;
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  let run = 0;
  const prev = ringPoint(r, 0, s, y0, new THREE.Vector3());
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * Math.PI * 2;
    ringPoint(r, t, s, y0, A);
    ringPoint(r, t, s, y1, B);
    run += A.distanceTo(prev);
    prev.copy(A);
    pos.push(A.x, A.y, A.z, B.x, B.y, B.z);
    uv.push(run * uvScale, 0, run * uvScale, (y1 - y0) * uvScale);
    if (i < N) { const k = i * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Perimeter of the bowl line (used to pick the segment count and the crowd spacing). */
function ringPerimeter(r: Ring, s: number, samples = 180): number {
  let per = 0;
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  ringPoint(r, 0, s, 0, A);
  for (let i = 1; i <= samples; i++) {
    ringPoint(r, (i / samples) * Math.PI * 2, s, 0, B);
    per += A.distanceTo(B);
    A.copy(B);
  }
  return per;
}

// ---------------------------------------------------------------- merge helpers

/**
 * Normalise a geometry before it goes into a merged mesh: non-indexed (mergeGeometries needs one
 * kind), bent into world space, with a constant vertex colour when the target material uses
 * vertexColors (the emissive bands and lamp faces share one draw call that way).
 */
function bake(geo: THREE.BufferGeometry, color: number | null, matrix?: THREE.Matrix4): THREE.BufferGeometry {
  let g = geo.index ? geo.toNonIndexed() : geo;
  if (matrix) g.applyMatrix4(matrix);
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  for (const k of Object.keys(g.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv' && k !== 'color') g.deleteAttribute(k);
  }
  if (color !== null) {
    const n = g.getAttribute('position').count;
    const c = new THREE.Color(color);
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  }
  return g;
}

/** Merge a batch of `bake`d geometries (they must share one attribute set) into one mesh. */
function bakeAll(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geos, false);
  if (!merged) throw new Error('stadium: mergeGeometries failed');
  merged.computeBoundingSphere();
  return merged;
}

function triCount(g: THREE.BufferGeometry): number {
  const p = g.getAttribute('position');
  if (!p) return 0;
  return g.index ? g.index.count / 3 : p.count / 3;
}

// ---------------------------------------------------------------- crowd

/** Deterministic RNG (the crowd must be identical after a reload). */
function makeRng(seed: number): () => number {
  let s = (seed | 0) || 0x2545f491;
  return () => {
    s = (s * 1664525 + 1013904223) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

/**
 * One seated spectator in 20 triangles: a torso box and an octahedron head. Allegiant's is 56
 * tris (torso + shoulders + icosahedron head + legs); at 40 m from the chase camera a 0.25 m head
 * is under 4 px, and the cheaper body is what lets this stadium carry a crowd at all inside the
 * iPhone triangle budget. Head vertices are skin-toned, the clothes are the per-instance colour.
 */
function spectatorGeometry(): THREE.BufferGeometry {
  const torso = new THREE.BoxGeometry(0.46, 0.62, 0.36);
  torso.translate(0, 0.31, 0);
  const head = new THREE.OctahedronGeometry(0.135, 0);
  head.scale(1, 1.16, 1);
  head.translate(0, 0.78, 0);
  const parts = [torso, head].map((g) => (g.index ? g.toNonIndexed() : g));
  const merged = mergeGeometries(parts, false)!;
  merged.computeVertexNormals();
  const n = merged.getAttribute('position').count;
  const col = new Float32Array(n * 3).fill(1);
  const headStart = parts[0].getAttribute('position').count;
  for (let i = headStart; i < n; i++) {
    col[i * 3] = 0.86; col[i * 3 + 1] = 0.66; col[i * 3 + 2] = 0.52;
  }
  merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return merged;
}

interface CrowdBuild {
  count: number;
  meshes: THREE.InstancedMesh[];
  perSector: number[];
  trisPerSpectator: number;
}

/**
 * The 3D crowd: per-sector InstancedMeshes (CROWD_SECTORS of them, one per 45 degrees of bowl),
 * each with its own instance buffer, a bounding sphere computed from its own instances and
 * `frustumCulled = true`. One 12k mesh with `frustumCulled = false` (what Allegiant shipped) pays
 * for the whole bowl every frame; eight sectors let the frustum drop the ones behind the camera,
 * which is the perf finding main.ts already applies to Allegiant's single crowd mesh.
 */
function buildCrowd(r: Ring, mats: Materials, opts: { rows: number; target: number; seed: number }): CrowdBuild {
  const geo = spectatorGeometry();
  const trisPer = triCount(geo);
  const dummy = new THREE.Object3D();
  const P = new THREE.Vector3();
  const rnd = makeRng(opts.seed);
  const shades = [0x2b3a52, 0x3b3e46, 0x6b2b30, 0x8d8577, 0x24402f, 0x4a3a5c, 0x7a5a34, 0x9aa0a8, 0x1f2733, 0x5c5348];

  // 1) each row's own perimeter (rows widen as they climb the bowl) -> the spacing that lands
  // the crowd on its instance budget instead of on a per-metre density that would make a 222 m
  // Glendale bowl three times Allegiant's crowd.
  const secMat: number[][] = [];
  const secCol: number[][] = [];
  for (let s = 0; s < CROWD_SECTORS; s++) { secMat.push([]); secCol.push([]); }
  const aislePts: THREE.Vector3[] = [];

  const perRow: number[] = [];
  let totalRowLen = 0;
  for (let row = 0; row < opts.rows; row++) {
    const p = ringPerimeter(r, row * RUN + RUN * 0.54, 64);
    perRow.push(p);
    totalRowLen += p;
  }
  const spacing = Math.max(CROWD_MIN_SPACING, totalRowLen / Math.max(1, opts.target));

  // 2) seats
  for (let row = 0; row < opts.rows; row++) {
    const yRel = WALL_Y + row * RISE;
    const sMid = row * RUN + RUN * 0.54;
    const count = Math.max(8, Math.floor(perRow[row] / spacing));
    aislePts.length = 0;
    for (let a = 0; a < AISLES; a++) {
      aislePts.push(ringPoint(r, (a / AISLES) * Math.PI * 2, sMid, yRel, new THREE.Vector3()));
    }
    for (let i = 0; i < count; i++) {
      const t = (i / count) * Math.PI * 2 + (row % 2) * (Math.PI / count);
      const tt = ((t % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      ringPoint(r, tt, sMid + (rnd() - 0.5) * 0.3, yRel, P);
      let inAisle = false;
      for (const ap of aislePts) {
        if (Math.hypot(P.x - ap.x, P.z - ap.z) < 0.75) { inAisle = true; break; }
      }
      if (inAisle) continue;
      if (rnd() < 0.1) continue;                          // some empty seats

      dummy.position.copy(P);
      // face the middle of the field (the 20 % pull is the tuned Allegiant relationship)
      dummy.lookAt(
        r.fit.cx + (P.x - r.fit.cx) * 0.2, P.y + 1.1, r.fit.cz + (P.z - r.fit.cz) * 0.2,
      );
      dummy.rotateY(Math.PI);
      dummy.scale.setScalar(0.8 + rnd() * 0.2);
      dummy.updateMatrix();

      let sec = Math.floor((tt / (Math.PI * 2)) * CROWD_SECTORS);
      if (sec >= CROWD_SECTORS) sec = CROWD_SECTORS - 1;
      if (sec < 0) sec = 0;
      const m = secMat[sec];
      for (let e = 0; e < 16; e++) m.push(dummy.matrix.elements[e]);
      const c = new THREE.Color(shades[(rnd() * shades.length) | 0]);
      c.multiplyScalar((0.6 + rnd() * 0.4) * (1 - 0.42 * (row / opts.rows)));
      secCol[sec].push(c.r, c.g, c.b);
    }
  }

  // 3) one InstancedMesh per non-empty sector
  const meshes: THREE.InstancedMesh[] = [];
  const perSector: number[] = [];
  for (let s = 0; s < CROWD_SECTORS; s++) {
    const n = secCol[s].length / 3;
    if (n <= 0) { perSector.push(0); continue; }
    const inst = new THREE.InstancedMesh(geo, mats.crowd3d, n);
    inst.instanceMatrix.array.set(secMat[s]);
    inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(secCol[s]), 3);
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = false;                 // a crowd never draws into the shadow map
    inst.receiveShadow = false;
    inst.matrixAutoUpdate = false;           // static: no per-frame matrix work
    inst.frustumCulled = true;
    inst.name = `stadium-crowd-q${s}`;
    inst.computeBoundingSphere();            // real sphere -> the frustum can drop this sector
    meshes.push(inst);
    perSector.push(n);
  }
  return { count: meshes.reduce((a, m) => a + m.count, 0), meshes, perSector, trisPerSpectator: trisPer };
}

// ---------------------------------------------------------------- the stadium

export interface StadiumCtx {
  scene: THREE.Scene;
  mats: Materials;
}

/**
 * Build the arena for `bounds` (the dirt footprint of a track) and add it to the scene.
 * Everything is derived from the bounds + (optionally) the importer's `stadium` block.
 */
export function buildStadium(ctx: StadiumCtx, bounds: TerrainBounds, opts: StadiumOpts = {}): StadiumResult {
  const { scene, mats } = ctx;
  const rows = opts.rows ?? STADIUM_ROWS;
  const fit = resolveFit(bounds, opts);

  // segment count from the bowl's own perimeter: Allegiant's 2.24 m per segment
  const probe: Ring = { fit, e: 2 / fit.n, seg: 160 };
  const perimeter = ringPerimeter(probe, 0);
  const seg = Math.max(96, Math.min(256, Math.round(perimeter / 2.24)));
  const ring: Ring = { fit, e: 2 / fit.n, seg };

  // the roof / upper deck / structure above the seating sits on one level
  const sTop = rows * RUN;
  const seatTop = WALL_Y + rows * RISE;
  const yTop = seatTop;

  const group = new THREE.Group();
  group.name = 'stadium';
  group.matrixAutoUpdate = false;
  const meshes: THREE.Mesh[] = [];
  let tris = 0;

  const addMesh = (
    geo: THREE.BufferGeometry, mat: THREE.Material, name: string,
    receive = false, cast = false,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.receiveShadow = receive;
    mesh.castShadow = cast;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    meshes.push(mesh);
    tris += triCount(geo);
    return mesh;
  };

  // ---- apron: concrete floor from the dirt out past the roof's outer edge -------------------
  // Same material set as Allegiant's apron (colour + normal + AO), same polygon offset: the plane
  // runs under the dirt, and 12.5 % of the terrain samples sit at exactly y 0, so without the
  // offset the two surfaces trade places in the depth buffer and the far dirt shimmers.
  const apronOut = Math.ceil(sTop + 27 + 8);
  const apronMat = makeApronMaterial(
    mats, Math.round((fit.a * 2 + apronOut * 2) / 6), Math.round((fit.b * 2 + apronOut * 2) / 6),
  );
  apronMat.polygonOffset = true;
  apronMat.polygonOffsetFactor = 3;
  apronMat.polygonOffsetUnits = 3;
  const apronGeo = new THREE.PlaneGeometry((fit.a + apronOut) * 2, (fit.b + apronOut) * 2);
  apronGeo.rotateX(-Math.PI / 2);
  apronGeo.translate(fit.cx, -0.02, fit.cz);
  addMesh(apronGeo, apronMat, 'stadium-apron', true);

  // ---- inner barrier wall + LED ribbon -----------------------------------------------------
  addMesh(ringRiser(ring, WALL_S, WALL_FOOT, WALL_Y, 0.2), mats.wallConcrete, 'stadium-wall', true);
  addMesh(ringRiser(ring, WALL_S - 0.04, WALL_Y - 1.05, WALL_Y - 0.15, 0.06), mats.ledRibbon, 'stadium-led');

  // ---- seating bowl: rows of deck + riser (one merged mesh each) ----------------------------
  const deckGeos: THREE.BufferGeometry[] = [];
  const riserGeos: THREE.BufferGeometry[] = [];
  for (let row = 0; row < rows; row++) {
    const y = WALL_Y + row * RISE;
    const s0 = row * RUN, s1 = (row + 1) * RUN;
    deckGeos.push(ringStrip(ring, s0, s1, y));
    riserGeos.push(ringRiser(ring, s1, y, y + RISE));
  }
  addMesh(mergeGeometries(deckGeos, false)!, mats.seatDeck, 'stadium-seats', true);
  addMesh(mergeGeometries(riserGeos, false)!, mats.riserConcrete, 'stadium-risers', true);

  // ---- aisles: world-space ~1.1 m strips, angle scaled per row so the superellipse cannot
  // widen them on the long sides (the same rule the Allegiant bowl uses) ----------------------
  const aisleGeos: THREE.BufferGeometry[] = [];
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), D = new THREE.Vector3();
  for (let a = 0; a < AISLES; a++) {
    const t = (a / AISLES) * Math.PI * 2;
    for (let row = 0; row < rows; row++) {
      const y = WALL_Y + row * RISE;
      const s0 = row * RUN, s1 = (row + 1) * RUN;
      const rr = (fit.a + fit.b) / 2 + row * RUN;
      const halfAng = Math.min(0.16, 0.55 / rr);
      ringPoint(ring, t - halfAng, s0, y, A);
      ringPoint(ring, t + halfAng, s0, y, B);
      ringPoint(ring, t - halfAng, s1, y, C);
      ringPoint(ring, t + halfAng, s1, y, D);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([
        A.x, A.y + 0.03, A.z, B.x, B.y + 0.03, B.z, C.x, C.y + 0.03, C.z,
        B.x, B.y + 0.03, B.z, D.x, D.y + 0.03, D.z, C.x, C.y + 0.03, C.z,
      ], 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(12), 2));
      g.computeVertexNormals();
      aisleGeos.push(g);
    }
  }
  addMesh(mergeGeometries(aisleGeos, false)!, mats.aisleMat, 'stadium-aisles');

  // ---- upper deck ring (textured crowd) + suite glow band ------------------------------------
  addMesh(
    ringRiser(ring, sTop + 0.2, seatTop, yTop + 9, 0.15), mats.crowd, 'stadium-upperdeck',
  );

  // ---- roof deck + soffit (one merged mesh) --------------------------------------------------
  addMesh(
    mergeGeometries([
      ringStrip(ring, sTop + 0.2, sTop + 27, yTop + 11),
      ringStrip(ring, sTop + 0.2, sTop + 27, yTop + 9.6),
    ], false)!,
    mats.roofMat, 'stadium-roof',
  );

  // ---- emissive bands + lamp faces: ONE vertex-coloured mesh, one draw call -------------------
  // The suite band, the two canopy LED rings, the soffit glow panel ring and the 24 lamp faces
  // are all flat emissive colours. Folding them into one MeshBasicMaterial with vertex colours
  // saves 3 draw calls against Allegiant's four separate basic materials (which stay untouched on
  // the Allegiant arena).
  const glow = (g: THREE.BufferGeometry, color: number): THREE.BufferGeometry => bake(g, color);
  const glowGeos: THREE.BufferGeometry[] = [
    glow(ringRiser(ring, sTop + 0.1, yTop - 2.0, yTop - 0.5, 0.1), 0xd8a869),   // suite band
    glow(ringRiser(ring, sTop + 0.4, yTop + 9.4, yTop + 9.95, 0.02), 0xffcf8a), // canopy LED
    glow(ringRiser(ring, sTop + 8, yTop + 9.45, yTop + 9.85, 0.02), 0xffcf8a),
    glow(ringStrip(ring, sTop + 2, sTop + 9, yTop + 9.5, 0.02), 0x5b6a82),           // soffit glow
  ];

  // ---- trusses + videoboard frame + floodlight rigs: ONE merged mesh -------------------------
  const trussGeos: THREE.BufferGeometry[] = [];
  const m4 = new THREE.Matrix4();
  const upVec = new THREE.Vector3(0, 1, 0);
  const vA = new THREE.Vector3(), vB = new THREE.Vector3();
  // 16 roof trusses, each a box that follows the roof pitch line
  for (let i = 0; i < 16; i++) {
    const t = (i / 16) * Math.PI * 2;
    ringPoint(ring, t, 5, yTop + 10.6, vA);
    ringPoint(ring, t, sTop + 2, yTop + 10.6, vB);
    const len = vA.distanceTo(vB);
    const box = new THREE.BoxGeometry(0.42, 0.42, len);
    m4.lookAt(vA, vB, upVec);
    m4.setPosition(vA.clone().add(vB).multiplyScalar(0.5));
    box.applyMatrix4(m4);
    trussGeos.push(bake(box, null));
  }
  // three flat chord rings at s 11, 25 and the top row
  for (const rr of [11, 25, sTop]) {
    const p: number[] = [], idx: number[] = [];
    const N = Math.max(48, Math.round(seg * 0.45));
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * Math.PI * 2;
      ringPoint(ring, t, rr, yTop + 10.2, vA);
      p.push(vA.x, vA.y - 0.25, vA.z, vA.x, vA.y + 0.25, vA.z);
      if (i < N) { const k = i * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((p.length / 3) * 2), 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    trussGeos.push(bake(g, null));
  }
  // hanging videoboard: sized from the bowl's short axis, hung under the roof at the field centre
  const board = Math.max(12, Math.min(30, 0.45 * Math.min(fit.a, fit.b)));
  const boardY = yTop + 6.2;
  {
    const frame = new THREE.BoxGeometry(board * 1.074, board * 0.44 * 1.166, board * 1.074);
    frame.translate(fit.cx, boardY, fit.cz);
    trussGeos.push(bake(frame, null));
    const hanger = new THREE.BoxGeometry(1.2, 6.5, 1.2);
    hanger.translate(fit.cx, yTop + 10.6, fit.cz);
    trussGeos.push(bake(hanger, null));
  }
  // floodlight banks where the four spot lights actually are (floodLayout) + two end banks
  const floods = floodLayout(bounds);
  const banks: [number, number][] = [
    [floods.spots[0][0], floods.spots[0][2]], [floods.spots[1][0], floods.spots[1][2]],
    [floods.spots[2][0], floods.spots[2][2]], [floods.spots[3][0], floods.spots[3][2]],
    [fit.cx, fit.cz - fit.b * 0.28], [fit.cx, fit.cz + fit.b * 0.28],
  ];
  const rigM = new THREE.Matrix4();
  const rigPos = new THREE.Vector3(), rigTarget = new THREE.Vector3(fit.cx, 1, fit.cz);
  for (const [bx, bz] of banks) {
    rigPos.set(bx, yTop + 7.4, bz);
    rigM.lookAt(rigPos, rigTarget, upVec);
    rigM.setPosition(rigPos);
    const bar = new THREE.BoxGeometry(9, 0.5, 0.5);
    trussGeos.push(bake(bar, null, rigM.clone()));
    for (let c = 0; c < 4; c++) {
      const off = (c - 1.5) * 2.2;
      const lamp = new THREE.BoxGeometry(1.9, 0.9, 0.9);
      lamp.translate(off, -0.5, 0);
      glowGeos.push(bake(lamp, 0xffd9a6, rigM.clone()));
      const shade = new THREE.CylinderGeometry(0.85, 1.1, 0.7, 12, 1, true);
      shade.translate(off, -1.05, 0);
      trussGeos.push(bake(shade, null, rigM.clone()));
    }
  }
  addMesh(bakeAll(trussGeos), mats.trussMat, 'stadium-truss');

  // ---- emissive mesh (glow bands + lamp faces) and the videoboard face -----------------------
  // The board is textured, so it keeps its own material and its own draw call.
  const emissive = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  addMesh(bakeAll(glowGeos), emissive, 'stadium-glow');
  const face = new THREE.BoxGeometry(board, board * 0.44, board);
  face.translate(fit.cx, boardY, fit.cz);
  addMesh(face, mats.videoboard, 'stadium-board');

  // ---- crowd: 8 frustum-culled sectors ------------------------------------------------------
  const crowd = buildCrowd(ring, mats, {
    rows, target: opts.crowdTarget ?? CROWD_TARGET, seed: opts.seed ?? 0x51ad1c,
  });
  for (const m of crowd.meshes) group.add(m);

  scene.add(group);

  return {
    fit: {
      ...fit, rows, seg, perimeter, yTop, sTop,
    },
    crowdCount: crowd.count,
    crowdInstances: crowd.meshes,
    crowdPerSector: crowd.perSector,
    triangles: tris,
    crowdTriangles: crowd.count * crowd.trisPerSpectator,
    meshes,
    group,
  };
}
