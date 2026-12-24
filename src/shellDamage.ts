/**
 * shellDamage.ts — damage to the FIBREGLASS SHELL of the player's truck body.
 *
 * The hero body (src/heroModel.ts) is an imported BeamNG fibreglass shell: a painted outer skin
 * and an inner fibreglass liner coincident to < 0.2 mm facing the other way (see the two-sided
 * shell note in heroModel.ts). Fibreglass does not dent and spring back like steel — it CRACKS in
 * large sections, then a section tears and hangs, then it lets go. That is the progression this
 * module runs, per panel:
 *
 *   intact → cracked → holed → broken (hinged, hanging) → gone (a piece tumbling on the dirt)
 *
 * WHAT IT IS NOT: a mechanical model. src/damage.ts owns the engine, trans, ring & pinion,
 * wheels, tie rods and 4-link and everything there is a physics lever. Nothing here touches the
 * truck's physics, its mass, its collider or a single lever: the shell is the painted glass.
 * The two are only joined at the readout (src/damage.ts state()/hud() carry the shell summary) and
 * at the run reset (DamageModel.reset() repairs the shell with the rest of the truck).
 *
 * PANELISATION. The mounted body is a small number of merged meshes (src/truckMerge.ts welds the
 * 28 GLB meshes into one per material slot: 10), so the painted outer shell is ONE mesh of ~23 k
 * triangles with a bounding box the whole truck's size. It is split here, once, when the body is
 * mounted, by clustering its own triangles — centroid + face normal against the hull's bounding
 * box, the same bucketing idea src/crushModels.ts uses for the wrecks (there: region/zone/side
 * per vertex; here: a named panel per triangle):
 *
 *   roof      the top skin: up-facing, at the very top of the hull, behind the nose
 *   hood      the nose: grille, engine cover and everything forward of the fender line
 *   fenderL/R the front corners (outboard of the nose, ahead of the door line)
 *   doorL/R   the mid flank (cab / bed side, whichever the body has)
 *   rearL/R   the rear flank + tailgate halves
 *
 * `L`/`R` are the truck's own sides as the player sees them: the body is +Z forward, +Y up, so
 * its LEFT flank is +X (src/truck.ts calls that same axis the "right" axis — the panel names
 * here follow the screen). The split is geometric, never a name lookup, so it works on all 25
 * converted families (van, pickup, bus, monster school bus) without touching the GLBs.
 *
 * WHAT IT COSTS. Each panel is its own mesh, so the painted shell goes 1 draw → 8 (the inner
 * liner stays ONE mesh: it is never split, and it is what you see through a hole from inside).
 * The triangles are re-packed into the panel's own vertex arrays; the merge in truckMerge.ts is
 * not undone, it is partitioned. Crack webs are one dark ribbon mesh per cracked panel, counted in
 * the per-panel budget below; a holed panel is the SAME mesh with a ragged ring of triangles cut
 * out of its index. Debris is the panel mesh itself, re-parented into the world — no clones, no
 * placeholder boxes, no new textures — capped at SHELL.debrisMax pieces.
 *
 * WHAT DRIVES IT (all of it from the post-step telemetry the mechanical model already gets, see
 * DamageModel.step): velocity-change IMPULSES, gated on acceleration so ordinary driving, jumps
 * and wheel landings count for nothing:
 *
 *   on the lid   upY < −0.45 — a roof landing and sliding on the roof: the ROOF takes it
 *   on a flank   |upY| < 0.45 — the panel that is down takes it (rollSin says which side)
 *   upright hit  a lateral impulse over the gate: the STRUCK side (door, then rear, then fender)
 *   nose / tail  pitched over 33° with a vertical impulse: hood, or the rear quarters
 *
 * Cost: one O(1) step per fixed physics step (a handful of floats, no allocation), the debris
 * integration for at most SHELL.debrisMax pieces, and the geometry work only when a stage
 * crosses (a few ms, once, when a panel cracks / is holed / tears off).
 */

import * as THREE from 'three';
import { TRUCK } from './truck';

/** Tunables. Exported so probes and the tuning panel can read them back. */
export const SHELL = {
  // ---- stage thresholds on a panel's wear (0 fresh .. 1 gone) ----
  cracked: 0.30,
  holed: 0.58,
  broken: 0.82,
  gone: 1.00,

  // ---- what drives it. Impulses are m/s of velocity change; the gate is an acceleration in
  //      m/s² so the same collision counts the same at any step rate (the sim runs 120 Hz). ----
  /** Acceleration an impact needs before it is a hit at all. 150 m/s² ≈ 15 g. */
  hitAccel: 150,
  /** Roof landing: wear per m/s of vertical impulse, capped per event. Calibrated by
   *  tools/__SH.roll on the flat floor: a 4 m/s landing (a 0.8 m drop) adds 0.33, so roll 1
   *  cracks the roof, roll 2 punctures it and roll 3 tears it off the truck. */
  roofWear: 0.082,
  /** …and per second of sliding on the roof, per m/s of ground speed. */
  roofSlide: 0.022,
  /** Flank landing: wear per m/s of vertical impulse (door 1.0, rear 0.7, fender 0.5 of it). */
  sideWear: 0.085,
  sideSlide: 0.018,
  /** Upright sideways impact: wear per m/s of lateral impulse, same door/rear/fender split. */
  impactWear: 0.115,
  /** Nose-down / tail-down landing. */
  noseWear: 0.070,
  /** Most wear ONE event can add (so a single hit never skips more than one stage at once). */
  eventCap: 8.0,
  /** s between two stage crossings the same hit earned (crack … then it hangs … then it goes). */
  stageGap: 0.40,

  // ---- geography ----
  /** m — radius of the hole punched through the outer skin at the `holed` stage. */
  holeRadius: 0.42,
  /** m² the hole must remove at least; the radius is grown until it does. A fibreglass shell has
   *  large flat triangles on its roof, and 8 of them can be a 15 cm sliver nobody can see. */
  holeMinArea: 0.14,
  /** ±fraction of that radius, hashed per triangle, so the tear is ragged, not a circle. */
  holeRagged: 0.55,
  /** Crack webs a panel carries before it is holed (then two more go in around the rim). */
  crackWebs: 3,
  crackRays: 9,
  crackLen: 0.46,        // m a ray walks (each spoke takes 55-120 % of it, and forks)
  crackWidth: 0.075,     // m wide at the centre, tapering to nothing
  /** m the panel buckles IN around the crack — a crack nobody can see from a chase camera is not
   *  a crack: the buckle changes the silhouette and the shading on every livery. */
  dentRadius: 0.34,
  dentDepth: 0.055,
  crackLift: 0.006,      // m above the skin, so the ribbon never z-fights it
  /** rad a broken panel hangs out before it lets go, and the s it hangs. */
  hingeAmp: 0.34,
  hingeTime: 1.30,

  // ---- debris ----
  debrisMax: 10,
  gravity: 9.81,
  bounce: 0.26,
  friction: 0.60,
  /** s before a settled piece is recycled when the cap is reached. */
  debrisLife: 24,
};

/** The panels of the shell, in the order the hull yields them back. */
export const PANEL_IDS = ['roof', 'hood', 'fenderL', 'fenderR', 'doorL', 'doorR', 'rearL', 'rearR'] as const;
export type PanelId = typeof PANEL_IDS[number];

const STAGES = ['intact', 'cracked', 'holed', 'broken', 'gone'] as const;
export type PanelStageName = typeof STAGES[number];

// ------------------------------------------------------------------ types ----

/** The per-step snapshot shell damage reads. A subset of src/damage.ts `DamageInput`. */
export interface ShellStepInput {
  dt: number;
  /** Body up-axis y: 1 upright, 0 on a flank, −1 on the roof. */
  upY: number;
  /** Body right-axis y: + = the right side is HIGH (rolled to the left). */
  rollSin: number;
  /** sin(pitch): + = nose up. */
  fwdY: number;
  /** Vertical velocity, m/s. */
  vy: number;
  /** Velocity along the body's right axis, m/s. */
  latMps: number;
  /** Velocity along the body's forward axis, m/s. */
  fwdMps: number;
  /** |velocity|, m/s. */
  speedMps: number;
  /** Per-wheel contact blend 0..1. */
  loaded: ArrayLike<number>;
  /** Raw suspension travel per wheel, m (the hub sits this far below the body origin). */
  suspLen: ArrayLike<number>;
}

export interface ShellPanelState {
  id: PanelId;
  /** 0 fresh · 1 cracked · 2 holed · 3 hanging · 4 gone. */
  stage: number;
  stageName: PanelStageName;
  wear: number;
  /** Crack webs on this panel (0..crackWebs + 2). */
  webs: number;
  /** Triangles left on the panel and triangles cut out of it. */
  tris: number;
  cut: number;
}

export interface ShellState {
  /** A panelised shell is on the truck. */
  attached: boolean;
  /** Truck id the mounted body belongs to ('' = the procedural shell, nothing to damage). */
  body: string;
  panels: ShellPanelState[];
  /** Worst panel wear 0..1, and the panels at or past each stage. */
  worst: number;
  cracked: number;
  holed: number;
  hanging: number;
  gone: number;
  /** Live debris pieces and how many of them have come to rest. */
  debris: number;
  settled: number;
  /** Draw calls the panelised shell costs (outer panels + crack webs), and its triangles. */
  draws: number;
  tris: number;
  /** Events counted since the last repair (what the readout reports). */
  events: { roofHits: number; sideHits: number; impacts: number; noseHits: number; breaks: number };
  /** Ground plane the debris settles on (m, y). */
  groundY: number;
  /** ms the panelisation took when the body was mounted (one-off, at mount time). */
  buildMs: number;
}

interface Panel {
  id: PanelId;
  /** The panel mesh. It is the debris piece once the panel tears off. */
  mesh: THREE.Mesh | null;
  geom: THREE.BufferGeometry | null;
  /** The region's full vertex arrays (geometry space) — kept for the crack builder + repair. */
  pos: Float32Array | null;
  nor: Float32Array | null;
  /** Every triangle of the region, so a punched hole can be restored on repair. */
  full: Uint32Array | null;
  /** Triangle count of the region (and how many are cut out right now). */
  tris: number;
  cut: number;
  wear: number;
  stage: number;
  webs: number;
  crackMesh: THREE.Mesh | null;
  crackGeom: THREE.BufferGeometry | null;
  /** Region centroid, in the panel geometry's own space and in holder space (metres). */
  centre: THREE.Vector3;
  centreB: THREE.Vector3;
  /** Bounding box in holder space (metres) — the hinge and the hole scale hang off it. */
  box: THREE.Box3;
  /** Radius of the region in holder space (m). */
  radius: number;
  /** The panel's thin axis (its surface normal, in geometry space) and half its thickness, so a
   *  piece of debris can come to rest FLAT on the dirt instead of standing on an edge. */
  flatAxis: THREE.Vector3;
  halfThick: number;
    /** Vertex nearest the region centroid (the dent site). */
  seedV: number;
  /** Hinge in geometry space: the edge the panel hangs from, and which way it swings. */
  hingeAxis: THREE.Vector3;
  hingePoint: THREE.Vector3;
  hingeSign: number;
  /** Vertices a dent moved, with the position/normal each had before — the repair undo list. */
  dentUndo: Array<{ i: number; x: number; y: number; z: number; nx: number; ny: number; nz: number }>;
  /** s left before the next stage the wear already earned. */
  pendingT: number;
  /** s the panel has been hanging. */
  flapT: number;
}

interface Debris {
  group: THREE.Group;
  panel: Panel;
  vx: number; vy: number; vz: number;
  wx: number; wy: number; wz: number;
  age: number;
  settled: boolean;
  settleY: number;
}

interface Shell {
  /** The mounted body holder (`heroBody`): its world matrix is the panel frame. */
  body: THREE.Object3D;
  /** The truck root the body hangs off (world position → the ground estimate). */
  root: THREE.Object3D | null;
  /** The node the panels hang under (the outer mesh's old parent) and its local frame. */
  parent: THREE.Object3D;
  /** Local → holder space: the classifier works in METRES, the geometry is in model units. */
  M: THREE.Matrix4;
  Minv: THREE.Matrix4;
  /** Geometry units per metre (1 / the scale in M): the dent radius is authored in metres. */
  unit: number;
  /** The merged outer mesh that was taken out of the tree (kept, restored on teardown). */
  srcMesh: THREE.Mesh;
  srcParent: THREE.Object3D;
  group: THREE.Group;
  material: THREE.Material;
  panels: Panel[];
  debris: Debris[];
  /** Ground plane the debris settles on, tracked from the truck while it is upright. */
  groundY: number;
  /** Per-step memory (all fixed fields, no allocation). */
  prevVy: number; prevLat: number; prevFwd: number;
  rootX: number; rootY: number; rootZ: number;
  vx: number; vy: number; vz: number;
  hasRootPos: boolean;
  rng: number;
  events: { roofHits: number; sideHits: number; impacts: number; noseHits: number; breaks: number };
  hidden: boolean;
  /** ms the panelisation took (diagnostics). */
  buildMs: number;
}

// ------------------------------------------------------------------ state ----

let cur: Shell | null = null;
/** Why the last attachShell() bailed (diagnostics only — the probes read it). */
let lastBail = '';
function bail(why: string): false { lastBail = why; return false; }

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _n1 = new THREE.Vector3();
const _m1 = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _nm = new THREE.Matrix3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

/** Deterministic LCG — the crack patterns and the debris spin must replay identically. */
function rand01(sh: Shell): number {
  sh.rng = (Math.imul(sh.rng, 1664525) + 1013904223) >>> 0;
  return sh.rng / 4294967296;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// ------------------------------------------------------------------ panelising ----

/** `doorL` / `doorR` / `rearL` / `rearR` — the flank panel for a side and a front/rear half. */
function flankId(front: boolean, left: boolean): PanelId {
  if (front) return left ? 'doorL' : 'doorR';
  return left ? 'rearL' : 'rearR';
}

/** Hull-space classification of ONE triangle: centroid + face normal in metres. */
function panelOf(cx: number, cy: number, cz: number, nx: number, ny: number, box: Box6): PanelId {
  const uz = (cz - box.minZ) / box.L;                   // 0 rear .. 1 nose
  const sx = Math.abs(cx) / box.halfW;                  // 0 centreline .. 1 outboard
  // The truck's own sides as the PLAYER sees them: the body is +Z forward and +Y up, so its LEFT
  // flank is +X (src/truck.ts calls that same axis the "right" axis — the panel names here
  // follow the screen instead).
  const left = cx > 0;
  // The top skin: up-facing, at the very top of the hull (the roof is the highest surface on
  // every one of the converted bodies — a pickup's bed rail is ~0.5 m lower and stays a side).
  if (ny > 0.35 && cy > box.maxY - 0.10 * box.H && uz < 0.86) return 'roof';
  // The nose: grille, engine cover and the front corners.
  if (uz >= 0.80) {
    if (sx > 0.55 && Math.abs(nx) > 0.30) return left ? 'fenderL' : 'fenderR';
    return 'hood';
  }
  // A flank: outward-facing, or simply outboard of the body.
  if (Math.abs(nx) > 0.35 || sx > 0.62) return flankId(uz >= 0.45, left);
  // Everything else (floor pan, inner structure, the small patches nobody sees) falls to the
  // flank it is nearest: front half = door, rear half = rear quarter.
  return flankId(uz >= 0.45, left);
}

interface Box6 { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number; L: number; H: number; halfW: number; }

/**
 * Find the painted outer skin mesh of a mounted body (and, for diagnostics, the liner).
 *
 * The converter tags every shell material slot through the glTF extras (`mjTwoSidedShell`:
 * 'outer' | 'inner', see the two-sided shell note in src/heroModel.ts) — that is the only thing
 * looked at when the tags are there, because the bodies' other slots are named `BM_Body_*` too
 * (lens, lamps) and picking one of those would panelise a headlight. Only an untagged export
 * falls through to the name scan, and that one accepts fibreglass names alone.
 */
function findOuter(body: THREE.Object3D): { outer: THREE.Mesh | null; inner: THREE.Mesh | null } {
  let outer: THREE.Mesh | null = null;
  let inner: THREE.Mesh | null = null;
  let tagged = false;
  let fbA: THREE.Mesh | null = null;
  let fbB: THREE.Mesh | null = null;
  let best = 0;
  body.traverse((o: any) => {
    if (!o.isMesh || !o.material || Array.isArray(o.material)) return;
    const m: any = o.material;
    const role = m.userData ? m.userData.mjTwoSidedShell : undefined;
    if (role === 'outer') { tagged = true; if (!outer) outer = o as THREE.Mesh; return; }
    if (role === 'inner') { tagged = true; if (!inner) inner = o as THREE.Mesh; return; }
    if (FIBREGLASS_ONLY.test(String(m.name || ''))) {
      const g: any = o.geometry;
      const n = g?.index ? g.index.count : (g?.attributes?.position?.count ?? 0);
      if (n > best) { best = n; fbB = fbA; fbA = o as THREE.Mesh; }
    }
  });
  if (tagged && outer) return { outer, inner };
  return { outer: fbA, inner: fbB };
}

/** Untagged fallback only: a fibreglass slot, never a lens / lamp / bolt cluster. */
const FIBREGLASS_ONLY = /fib(?:er|re)glass/i;

/**
 * Cut one merged shell geometry into the named panels.
 *
 * Every triangle is classified once (centroid + normal, transformed into the body's metric frame)
 * and re-packed into its panel's OWN vertex arrays: a vertex shared by two panels is duplicated,
 * so each panel owns its geometry outright — that is what makes per-panel hole punching, the
 * crack builder's nearest-vertex search, a clean dispose at teardown and a real debris mesh out
 * of the panel itself possible. Vertex data total ≈ the source geometry (no more than a few per
 * cent duplicated across seams).
 */
function panelise(body: THREE.Object3D, M: THREE.Matrix4, outer: THREE.Mesh): Panel[] | null {
  const g: any = outer.geometry;
  const posA = g?.attributes?.position;
  const norA = g?.attributes?.normal;
  if (!posA || !norA) { bail('outer shell geometry has no position/normal attribute'); return null; }
  const uvA = g.attributes.uv ?? null;
  const srcIdx: any = g.index ? g.index.array : null;
  const triN = Math.floor((srcIdx ? srcIdx.length : posA.count) / 3);
  if (triN < 64) { bail(`outer shell geometry is only ${triN} triangles`); return null; }

  _nm.setFromMatrix4(M);

  // ---- every vertex once, in the body's own METRES ----------------
  // The geometry itself is in model units; the classifier, the crack builder's spatial grid and
  // the hole radii all want metres (+Z = the nose), so each vertex is transformed ONCE here and
  // every pass below reads this array. (Measured: 73 ms -> ~20 ms for the whole panelisation.)
  const VN = posA.count;
  const H = new Float32Array(VN * 3);
  const mx = M.elements;
  const box: Box6 = { minX: 1e9, maxX: -1e9, minY: 1e9, maxY: -1e9, minZ: 1e9, maxZ: -1e9, L: 1, H: 1, halfW: 1 };
  for (let i = 0; i < VN; i++) {
    const px = posA.getX(i), py = posA.getY(i), pz = posA.getZ(i);
    const x = mx[0] * px + mx[4] * py + mx[8] * pz + mx[12];
    const y = mx[1] * px + mx[5] * py + mx[9] * pz + mx[13];
    const z = mx[2] * px + mx[6] * py + mx[10] * pz + mx[14];
    H[i * 3] = x; H[i * 3 + 1] = y; H[i * 3 + 2] = z;
    if (x < box.minX) box.minX = x;
    if (x > box.maxX) box.maxX = x;
    if (y < box.minY) box.minY = y;
    if (y > box.maxY) box.maxY = y;
    if (z < box.minZ) box.minZ = z;
    if (z > box.maxZ) box.maxZ = z;
  }
  box.L = box.maxZ - box.minZ;
  box.H = box.maxY - box.minY;
  box.halfW = Math.max(Math.abs(box.minX), Math.abs(box.maxX));
  // Not a truck shell (a single flat panel, a degenerate export): leave it as it is.
  if (!(box.L > 1.5) || !(box.H > 0.4) || !(box.halfW > 0.3)) {
    bail(`hull box ${box.L.toFixed(2)} x ${box.H.toFixed(2)} x ${(box.halfW * 2).toFixed(2)} m is not a truck shell`);
    return null;
  }

  // ---- classify + re-pack ----------------
  const slot: Record<string, number> = {};
  for (let i = 0; i < PANEL_IDS.length; i++) slot[PANEL_IDS[i]] = i;
  const maps: Array<Map<number, number>> = PANEL_IDS.map(() => new Map());
  const packs = PANEL_IDS.map(() => ({
    pos: [] as number[], nor: [] as number[], uv: [] as number[], idx: [] as number[], hpos: [] as number[],
  }));

  for (let t = 0; t < triN; t++) {
    const a = srcIdx ? srcIdx[t * 3] : t * 3;
    const b = srcIdx ? srcIdx[t * 3 + 1] : t * 3 + 1;
    const c = srcIdx ? srcIdx[t * 3 + 2] : t * 3 + 2;
    const a3 = a * 3, b3 = b * 3, c3 = c * 3;
    const cx = (H[a3] + H[b3] + H[c3]) / 3;
    const cy = (H[a3 + 1] + H[b3 + 1] + H[c3 + 1]) / 3;
    const cz = (H[a3 + 2] + H[b3 + 2] + H[c3 + 2]) / 3;
    const nx = norA.getX(a) + norA.getX(b) + norA.getX(c);
    const ny = norA.getY(a) + norA.getY(b) + norA.getY(c);
    const nz = norA.getZ(a) + norA.getZ(b) + norA.getZ(c);
    _n1.set(nx, ny, nz).applyMatrix3(_nm);
    const len = _n1.length();
    if (len > 1e-9) _n1.multiplyScalar(1 / len);
    const pi = slot[panelOf(cx, cy, cz, _n1.x, _n1.y, box)];
    const map = maps[pi];
    const out = packs[pi];
    for (let j = 0; j < 3; j++) {
      const k = j === 0 ? a : j === 1 ? b : c;
      let li = map.get(k);
      if (li === undefined) {
        li = out.pos.length / 3;
        map.set(k, li);
        out.pos.push(posA.getX(k), posA.getY(k), posA.getZ(k));
        out.nor.push(norA.getX(k), norA.getY(k), norA.getZ(k));
        if (uvA) out.uv.push(uvA.getX(k), uvA.getY(k));
        out.hpos.push(H[k * 3], H[k * 3 + 1], H[k * 3 + 2]);
      }
      out.idx.push(li);
    }
  }

  // ---- one mesh per panel ----------------
  const panels: Panel[] = [];
  const geoM = new THREE.Matrix4().copy(M).invert();
  for (let pi = 0; pi < PANEL_IDS.length; pi++) {
    const id = PANEL_IDS[pi];
    const out = packs[pi];
    const tris = out.idx.length / 3;
    const full = new Uint32Array(out.idx);
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(out.pos);
    const nor = new Float32Array(out.nor);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (out.uv.length) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(out.uv), 2));
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(full), 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    // holder-space box of the region (metres) — one pass over the panel's own metre array
    const hp = out.hpos;
    const pbox = new THREE.Box3();
    const cB = new THREE.Vector3();
    for (let i = 0; i < hp.length; i += 3) {
      _v1.set(hp[i], hp[i + 1], hp[i + 2]);
      pbox.expandByPoint(_v1);
      cB.add(_v1);
    }
    const n = Math.max(1, hp.length / 3);
    cB.multiplyScalar(1 / n);
    const radius = Math.max(0.05, Math.max(
      pbox.max.x - pbox.min.x, pbox.max.y - pbox.min.y, pbox.max.z - pbox.min.z,
    ) * 0.5);

    // the region centroid, back in the geometry's own space (for the debris pivot)
    const centre = new THREE.Vector3();
    let seedV = 0;
    if (tris > 0) {
      centre.copy(cB).applyMatrix4(geoM);
      // the vertex nearest that centroid: the crack web grows from it
      let bestD = Infinity;
      for (let i = 0; i < hp.length; i += 3) {
        const dx = hp[i] - cB.x, dy = hp[i + 1] - cB.y, dz = hp[i + 2] - cB.z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestD) { bestD = d; seedV = i / 3; }
      }
    } else {
      centre.copy(cB).applyMatrix4(geoM);
    }

    // hinge: the edge the panel hangs from, and which way it swings
    const hingeAxis = new THREE.Vector3();
    const hingePoint = new THREE.Vector3();
    let hingeSign = 1;
    if (id === 'roof') {
      hingeAxis.set(1, 0, 0); hingePoint.set(cB.x, cB.y, pbox.max.z); hingeSign = 1;
    } else if (id === 'hood') {
      hingeAxis.set(1, 0, 0); hingePoint.set(cB.x, cB.y, pbox.min.z); hingeSign = -1;
    } else {
      // a flank panel hangs from its top edge and swings outboard at the bottom: about +Z, the
      // +X flank needs a positive angle and the −X flank a negative one
      hingeAxis.set(0, 0, 1); hingePoint.set(cB.x, pbox.max.y, cB.z);
      hingeSign = cB.x >= 0 ? 1 : -1;
    }
    hingePoint.applyMatrix4(geoM);

    // the thinnest axis of the panel is its surface normal: what a resting piece lies on
    const ex = pbox.max.x - pbox.min.x, ey = pbox.max.y - pbox.min.y, ez = pbox.max.z - pbox.min.z;
    const flat = new THREE.Vector3(0, 1, 0);
    let halfThick = ey * 0.5;
    if (ex <= ey && ex <= ez) { flat.set(1, 0, 0); halfThick = ex * 0.5; }
    else if (ez <= ey && ez <= ex) { flat.set(0, 0, 1); halfThick = ez * 0.5; }
    flat.applyMatrix3(_nm.setFromMatrix4(geoM)).normalize();

    panels.push({
      id, mesh: null, geom: geo, pos, nor, full,
      tris, cut: 0, wear: 0, stage: 0, webs: 0,
      crackMesh: null, crackGeom: null,
      centre, centreB: cB, box: pbox, radius, flatAxis: flat, halfThick, seedV,
      hingeAxis, hingePoint, hingeSign,
      dentUndo: [], pendingT: 0, flapT: 0,
    });
  }
  return panels;
}

// ------------------------------------------------------------------ cracks ----

/**
 * A crack web, walked over the panel's TRIANGLES.
 *
 * The first version snapped each step to the nearest VERTEX of the panel. That is what a mesh
 * with an even vertex density would want, and it is why the crack was invisible: the roof of a
 * converted shell is a handful of huge flat triangles (the middle of the Son-uva Digger roof has
 * no vertex within 0.55 m of its centre), so every ray ran out of vertices at the first step and
 * the whole web collapsed into a 9 cm sliver on one edge. The walk below marches in the tangent
 * plane and projects each step onto whichever triangle of the panel is actually there, so the
 * ribbon follows the real surface no matter how coarse the geometry is.
 *
 * One dark-edged pale ribbon per web, three profiles wide (dark band / pale core / dark band).
 */
function buildCrackWeb(sh: Shell, p: Panel, scale: number): THREE.BufferGeometry | null {
  const pos = p.pos, geom = p.geom;
  if (!pos || !geom || !p.full) return null;
  const M = sh.M, Minv = sh.Minv;
  const mx = M.elements;
  /** Positions and per-vertex colours of the web (both in the panel geometry's own space). */
  const verts: number[] = [];
  const cols: number[] = [];

  // ---- the panel's own triangles, in the body's metres, around the crack site ----
  const cx0 = p.centreB.x, cy0 = p.centreB.y, cz0 = p.centreB.z;
  const reach = SHELL.crackLen * scale * 1.5 + 0.30;
  const reach2 = reach * reach;
  const idx = p.full;
  interface Tri {
    px: number; py: number; pz: number;      // a point on the triangle (holder space, m)
    nx: number; ny: number; nz: number;      // its plane normal
    u0: number; u1: number; v0: number; v1: number;   // its extent in the tangent frame
  }
  // the frame comes from the triangle nearest the region centroid
  let baseNx = 0, baseNy = 1, baseNz = 0;
  let nearD = Infinity;
  const H = (k: number, out: number): number => {
    const x = pos[k * 3], y = pos[k * 3 + 1], z = pos[k * 3 + 2];
    return out === 0 ? mx[0] * x + mx[4] * y + mx[8] * z + mx[12]
      : out === 1 ? mx[1] * x + mx[5] * y + mx[9] * z + mx[13]
        : mx[2] * x + mx[6] * y + mx[10] * z + mx[14];
  };
  for (let t = 0; t < idx.length / 3; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const ax = H(a, 0), ay = H(a, 1), az = H(a, 2);
    const bx = H(b, 0), by = H(b, 1), bz = H(b, 2);
    const cxx = H(c, 0), cyy = H(c, 1), czz = H(c, 2);
    const sx = (ax + bx + cxx) / 3 - cx0, sy = (ay + by + cyy) / 3 - cy0, sz = (az + bz + czz) / 3 - cz0;
    const d = sx * sx + sy * sy + sz * sz;
    if (d < nearD) {
      nearD = d;
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cxx - ax, e2y = cyy - ay, e2z = czz - az;
      const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
      const l = Math.hypot(fx, fy, fz);
      if (l > 1e-9) { baseNx = fx / l; baseNy = fy / l; baseNz = fz / l; }
    }
  }
  // tangent frame at the crack site
  const t1 = new THREE.Vector3(1, 0, 0);
  if (Math.abs(baseNx) > 0.8) t1.set(0, 1, 0);
  const baseN = new THREE.Vector3(baseNx, baseNy, baseNz);
  t1.crossVectors(baseN, t1).normalize();
  const t2 = new THREE.Vector3().crossVectors(baseN, t1).normalize();
  // the crack centre: the surface point above the region centroid
  const c0 = new THREE.Vector3(cx0, cy0, cz0);

  const tris: Tri[] = [];
  for (let t = 0; t < idx.length / 3; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const ax = H(a, 0), ay = H(a, 1), az = H(a, 2);
    const bx = H(b, 0), by = H(b, 1), bz = H(b, 2);
    const cxx = H(c, 0), cyy = H(c, 1), czz = H(c, 2);
    const gx = (ax + bx + cxx) / 3 - cx0, gy = (ay + by + cyy) / 3 - cy0, gz = (az + bz + czz) / 3 - cz0;
    if (gx * gx + gy * gy + gz * gz > reach2) continue;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cxx - ax, e2y = cyy - ay, e2z = czz - az;
    const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(fx, fy, fz);
    if (l < 1e-10) continue;                       // degenerate triangle
    // the triangle's extent in the tangent frame (u, v)
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (let j = 0; j < 3; j++) {
      const px = j === 0 ? ax : j === 1 ? bx : cxx;
      const py = j === 0 ? ay : j === 1 ? by : cyy;
      const pz = j === 0 ? az : j === 1 ? bz : czz;
      _v1.set(px - cx0, py - cy0, pz - cz0);
      const u = _v1.dot(t1), v = _v1.dot(t2);
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    tris.push({ px: ax, py: ay, pz: az, nx: fx / l, ny: fy / l, nz: fz / l, u0, u1, v0, v1 });
  }
  if (!tris.length) return null;

  /** The surface point above tangent-plane (u, v) and its normal; false when the panel ends. */
  const surf = (u: number, v: number, out: THREE.Vector3, outN: THREE.Vector3): boolean => {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < tris.length; i++) {
      const t = tris[i];
      if (u < t.u0 || u > t.u1 || v < t.v0 || v > t.v1) continue;
      // distance from the query point to this triangle's plane
      const qx = cx0 + t1.x * u + t2.x * v;
      const qy = cy0 + t1.y * u + t2.y * v;
      const qz = cz0 + t1.z * u + t2.z * v;
      const d = Math.abs((qx - t.px) * t.nx + (qy - t.py) * t.ny + (qz - t.pz) * t.nz);
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best < 0) return false;
    const t = tris[best];
    out.set(cx0 + t1.x * u + t2.x * v, cy0 + t1.y * u + t2.y * v, cz0 + t1.z * u + t2.z * v);
    // slide onto the triangle's plane, then lift off it
    const d = (out.x - t.px) * t.nx + (out.y - t.py) * t.ny + (out.z - t.pz) * t.nz;
    out.x -= t.nx * d; out.y -= t.ny * d; out.z -= t.nz * d;
    outN.set(t.nx, t.ny, t.nz);
    out.x += t.nx * SHELL.crackLift; out.y += t.ny * SHELL.crackLift; out.z += t.nz * SHELL.crackLift;
    return true;
  };
  // start exactly on the skin, over the region centroid
  _v2.copy(c0); _n1.copy(baseN);
  if (surf(0, 0, _v2, _n1)) c0.copy(_v2);

  const rays = Math.max(5, Math.round(SHELL.crackRays * scale));
  const len = SHELL.crackLen * scale;
  const step = 0.052;
  const base = rand01(sh) * Math.PI * 2;

  // The web is a three-vertex profile at every step: dark edge, pale core, dark edge. On gloss
  // black paint the pale core is what reads; on a white livery the dark edges are.
  const push3 = (a: THREE.Vector3, col: number): void => {
    _v1.copy(a).applyMatrix4(Minv);
    verts.push(_v1.x, _v1.y, _v1.z);
    cols.push(col, col, col * 0.98);
  };
  const EDGE = 0.025, CORE = 0.92;

  // A queue of rays in the tangent plane: the primary spokes, then the FORKS a spoke throws off
  // part way out (a real impact web is not a star, it forks). u/v are metres from the centre.
  interface Ray { u: number; v: number; ang: number; len: number; width: number; }
  const queue: Ray[] = [];
  for (let r = 0; r < rays; r++) {
    const ang = base + (r / rays) * Math.PI * 2 + (rand01(sh) - 0.5) * 0.55;
    queue.push({ u: 0, v: 0, ang, width: 1, len: len * (0.55 + rand01(sh) * 0.65) });
  }

  // Four vertices per step — a DARK BAND, a pale core, a DARK BAND — because the shells are
  // liveried in anything from charcoal to bright orange and either half has to carry the crack
  // on some truck: the pale core reads on the dark roofs, the wide dark bands read on the light
  // ones (Grave Digger's roof is a pale glowing skull over charcoal, measured on the screenshot).
  const prevA = new THREE.Vector3(), prevB = new THREE.Vector3();
  const prevC = new THREE.Vector3(), prevD = new THREE.Vector3();
  const pA = new THREE.Vector3(), pB = new THREE.Vector3();
  const pC = new THREE.Vector3(), pD = new THREE.Vector3();
  const C = new THREE.Vector3();
  const dir = new THREE.Vector3();
  for (let qi = 0; qi < queue.length && qi < rays * 3; qi++) {
    const ray = queue[qi];
    const steps = Math.max(2, Math.round(ray.len / step));
    let a = ray.ang;
    let have = false;
    let u = ray.u, v = ray.v;
    const forkAt = 2 + Math.floor(rand01(sh) * Math.max(1, steps - 2));
    for (let k = 1; k <= steps; k++) {
      // the crack wanders: a small random turn each step, so the path is a jagged fissure rather
      // than a ruler line
      a += (rand01(sh) - 0.5) * 0.42;
      u += Math.cos(a) * step; v += Math.sin(a) * step;
      if (!surf(u, v, C, _n1)) break;              // the panel ends here
      dir.copy(t1).multiplyScalar(Math.cos(a)).addScaledVector(t2, Math.sin(a));
      // ribbon: lateral = surface normal × segment direction, width tapering to nothing at the tip
      const w = Math.max(0.0022, SHELL.crackWidth * ray.width * (1 - k / (steps + 1.6)) * 0.5 * scale);
      _v1.copy(dir).multiplyScalar(-1);
      const lat = new THREE.Vector3().crossVectors(_n1, _v1).normalize().multiplyScalar(w);
      pA.copy(C).addScaledVector(lat, 1.0);      // outer dark edge
      pB.copy(C).addScaledVector(lat, 0.34);     // pale core, + side
      pC.copy(C).addScaledVector(lat, -0.34);    // pale core, − side
      pD.copy(C).addScaledVector(lat, -1.0);     // outer dark edge
      if (have) {
        push3(prevA, EDGE); push3(prevB, CORE); push3(pB, CORE);
        push3(prevA, EDGE); push3(pB, CORE); push3(pA, EDGE);
        push3(prevB, CORE); push3(prevC, CORE); push3(pC, CORE);
        push3(prevB, CORE); push3(pC, CORE); push3(pB, CORE);
        push3(prevC, CORE); push3(prevD, EDGE); push3(pD, EDGE);
        push3(prevC, CORE); push3(pD, EDGE); push3(pC, CORE);
      }
      prevA.copy(pA); prevB.copy(pB); prevC.copy(pC); prevD.copy(pD);
      have = true;
      // one fork per spoke, thrown off part way out
      if (k === forkAt && qi < rays) {
        queue.push({ u, v, ang: a + (rand01(sh) > 0.5 ? 1 : -1) * (0.5 + rand01(sh) * 0.5),
          len: ray.len * (0.35 + rand01(sh) * 0.35), width: 0.7 });
      }
    }
  }
  if (verts.length < 18) return null;
  const cg = new THREE.BufferGeometry();
  cg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  cg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cols), 3));
  cg.computeBoundingSphere();
  return cg;
}

/**
 * One crack material for every web on the truck.
 *
 * VERTEX COLOURS, because a fibreglass crack is a pale line with a dark edge on it and the shells
 * are liveried in anything from gloss black to bright orange: a single dark ribbon vanished on
 * Grave Digger's charcoal roof (measured on the screenshot, and it is the roof that cracks
 * first). Each step of a web is three vertices — dark edge, pale core, dark edge — so the same
 * web reads on every livery. Two-sided: a web is a thin ribbon over a curved surface and half
 * its quads face away from the camera.
 */
let crackMat: THREE.MeshBasicMaterial | null = null;
function shellCrackMaterial(): THREE.MeshBasicMaterial {
  if (!crackMat) {
    crackMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, vertexColors: true, side: THREE.DoubleSide, fog: true,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -3,
    });
    crackMat.name = 'shellCrack';
  }
  return crackMat;
}

function addWeb(sh: Shell, p: Panel): void {
  if (!p.mesh || p.webs >= SHELL.crackWebs + 2) return;
  const scale = p.stage >= 2 ? 1.25 : 1.0;
  const cg = buildCrackWeb(sh, p, scale);
  if (!cg) return;
  const mat = shellCrackMaterial();
  if (!p.crackMesh) {
    p.crackMesh = new THREE.Mesh(cg, mat);
    p.crackMesh.name = `shellCrack:${p.id}`;
    p.crackMesh.castShadow = false;
    p.crackMesh.receiveShadow = false;
    // Identity local matrix, but `matrixAutoUpdate` stays ON: the web appears mid-run and has to
    // pick up the panel's world matrix on the very next render, not on the next time the truck's
    // own transform happens to dirty the chain (that is what left a fresh web sitting at the
    // world origin for a frame in the headless probes).
    p.crackMesh.matrixAutoUpdate = true;
    p.mesh.add(p.crackMesh);                 // travels with the panel (and with the debris)
    p.crackGeom = cg;
  } else if (p.crackGeom) {
    mergeCrack(p.crackGeom, cg);
  }
  p.webs++;
}

/** Append one web's vertices to the panel's web mesh (a web is a few hundred triangles). */
function mergeCrack(into: THREE.BufferGeometry, add: THREE.BufferGeometry): void {
  const a = into.getAttribute('position') as THREE.BufferAttribute;
  const b = add.getAttribute('position') as THREE.BufferAttribute;
  const merged = new Float32Array(a.count * 3 + b.count * 3);
  merged.set(a.array as Float32Array, 0);
  merged.set(b.array as Float32Array, a.count * 3);
  into.setAttribute('position', new THREE.BufferAttribute(merged, 3));
  // the per-vertex colours travel with the positions (dark edge, pale core, dark edge)
  const ca = into.getAttribute('color') as THREE.BufferAttribute | undefined;
  const cb = add.getAttribute('color') as THREE.BufferAttribute | undefined;
  if (ca && cb) {
    const cm = new Float32Array(ca.count * 3 + cb.count * 3);
    cm.set(ca.array as Float32Array, 0);
    cm.set(cb.array as Float32Array, ca.count * 3);
    into.setAttribute('color', new THREE.BufferAttribute(cm, 3));
  }
  into.computeBoundingSphere();
  add.dispose();
}

// ------------------------------------------------------------------ stages ----

/**
 * BUCKLE THE PANEL. The vertices around the crack are pushed IN along their own normals on a
 * cosine falloff, and the normals of every vertex the buckle touched are rebuilt from the
 * triangles around them (only those: the rest of the panel keeps the normals the GLB was
 * authored with, so the shell does not change shade where nothing happened).
 *
 * This is what makes a crack READ. A ribbon on a livery painted with pale flames and glowing
 * lettering is invisible from a chase camera (measured — the crack web was drawn, 2 700 changed
 * pixels, and two independent vision passes still called the roof pristine); a 5 cm buckle
 * changes the silhouette and catches the light on ANY livery, and it is what a real fibreglass
 * panel does around a crack. Undo list kept for the repair.
 */
function dentPanel(sh: Shell, p: Panel, radius: number, depth: number): boolean {
  const pos = p.pos, nor = p.nor, geom = p.geom;
  if (!pos || !nor || !geom) return false;
  const unit = sh.unit > 0 ? sh.unit : 1;
  const rG = radius * unit;                       // the radius in the geometry's own units
  // centred on the region centroid: the panel's vertex centroid can sit 0.5 m off the middle of a
  // roof made of a few huge triangles, and a buckle in one corner is not a buckle in the panel
  const ox = p.centre.x, oy = p.centre.y, oz = p.centre.z;
  const saved = new Set<number>();
  for (const u of p.dentUndo) saved.add(u.i);
  const touched: number[] = [];
  for (let i = 0; i < pos.length; i += 3) {
    const dx = pos[i] - ox, dy = pos[i + 1] - oy, dz = pos[i + 2] - oz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > rG * rG) continue;
    const vi = i / 3;
    if (!saved.has(vi)) {
      p.dentUndo.push({ i: vi, x: pos[i], y: pos[i + 1], z: pos[i + 2],
        nx: nor[i], ny: nor[i + 1], nz: nor[i + 2] });
      saved.add(vi);
    }
    // cosine falloff: 1 at the centre, 0 at the rim, and a hair of a lip just outside it
    const t = Math.sqrt(d2) / rG;
    const f = 0.5 + 0.5 * Math.cos(t * Math.PI);
    const push = -depth * unit * f;
    pos[i] += nor[i] * push; pos[i + 1] += nor[i + 1] * push; pos[i + 2] += nor[i + 2] * push;
    touched.push(vi);
  }
  if (!touched.length) return false;

  // rebuild the normals of the touched vertices from the triangles that use them
  const geomPos = geom.getAttribute('position') as THREE.BufferAttribute;
  const geomNor = geom.getAttribute('normal') as THREE.BufferAttribute;
  const index = geom.getIndex();
  const set = new Set<number>(touched);
  if (index) {
    const acc = new Map<number, [number, number, number]>();
    const ia = index.array as any;
    for (let t = 0; t < ia.length; t += 3) {
      const a = ia[t], b = ia[t + 1], c = ia[t + 2];
      if (!set.has(a) && !set.has(b) && !set.has(c)) continue;
      const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
      const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
      const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
      for (let j = 0; j < 3; j++) {
        const vi = j === 0 ? a : j === 1 ? b : c;
        if (!set.has(vi)) continue;
        const cur = acc.get(vi);
        if (cur) { cur[0] += fx; cur[1] += fy; cur[2] += fz; }
        else acc.set(vi, [fx, fy, fz]);
      }
    }
    for (const [vi, n] of acc) {
      const len = Math.hypot(n[0], n[1], n[2]);
      if (len < 1e-9) continue;
      nor[vi * 3] = n[0] / len; nor[vi * 3 + 1] = n[1] / len; nor[vi * 3 + 2] = n[2] / len;
    }
  }
  geomPos.needsUpdate = true;
  geomNor.needsUpdate = true;
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  return true;
}

/**
 * Punch the ragged hole: every triangle of the outer skin whose centroid is inside an
 * irregular radius of the panel's crack centre is cut out of the index. The inner liner is
 * untouched — it is what you see from inside — and the chassis cage behind it is what you see
 * from outside, which is the whole point of the two-skin body (see heroModel.ts).
 *
 * The radius is GROWN until enough area has gone: the roof of a converted shell is a handful of
 * large flat triangles, and cutting "a 0.42 m circle" can take 8 of them and leave a sliver the
 * size of a hand. 0.14 m² minimum (a 42 cm hole) or the tear is not a tear.
 */
function punchHole(sh: Shell, p: Panel): void {
  if (!p.geom || !p.pos || !p.full) return;
  const M = sh.M;
  const cxB = p.centreB;
  const keep: number[] = [];
  let cut = 0;
  let cutArea = 0;
  const idx = p.full;
  const pos = p.pos;
  const mx = M.elements;
  let r0 = Math.max(0.18, Math.min(SHELL.holeRadius, p.radius * 0.9));
  for (let pass = 0; pass < 4; pass++) {
    keep.length = 0;
    cut = 0;
    cutArea = 0;
    for (let t = 0; t < idx.length / 3; t++) {
      const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
      let sx = 0, sy = 0, sz = 0;
      for (let j = 0; j < 3; j++) {
        const k = (j === 0 ? a : j === 1 ? b : c) * 3;
        const px = pos[k], py = pos[k + 1], pz = pos[k + 2];
        sx += mx[0] * px + mx[4] * py + mx[8] * pz + mx[12];
        sy += mx[1] * px + mx[5] * py + mx[9] * pz + mx[13];
        sz += mx[2] * px + mx[6] * py + mx[10] * pz + mx[14];
      }
      sx /= 3; sy /= 3; sz /= 3;
      // hashed ragged radius, so the hole is a tear and not a circle
      const h = Math.abs(Math.sin(sx * 12.9898 + sy * 78.233 + sz * 37.719) * 43758.5453) % 1;
      const r = r0 * (1 + SHELL.holeRagged * (h - 0.5));
      const d2 = (sx - cxB.x) ** 2 + (sy - cxB.y) ** 2 + (sz - cxB.z) ** 2;
      if (d2 < r * r) {
        cut++;
        // the triangle's area, in metres, so the loop can tell a tear from a sliver
        cutArea += triArea(sx, sy, sz, pos, mx, a, b, c);
        continue;
      }
      keep.push(a, b, c);
    }
    if (cutArea >= SHELL.holeMinArea || r0 >= 0.8) break;
    r0 *= 1.28;
  }
  if (cut === 0 || keep.length === 0) return;
  p.geom.setIndex(new THREE.BufferAttribute(new Uint32Array(keep), 1));
  p.geom.computeBoundingSphere();
  p.cut = cut;
}

/** Triangle area in metres (holder space) from three indices of `pos` under the matrix `mx`. */
function triArea(cx: number, cy: number, cz: number, pos: Float32Array, mx: number[] | Float32Array,
                  a: number, b: number, c: number): number {
  const px = (i: number, out: number): number => {
    const k = i * 3;
    const x = pos[k], y = pos[k + 1], z = pos[k + 2];
    return out === 0 ? mx[0] * x + mx[4] * y + mx[8] * z + mx[12]
      : out === 1 ? mx[1] * x + mx[5] * y + mx[9] * z + mx[13]
        : mx[2] * x + mx[6] * y + mx[10] * z + mx[14];
  };
  const ax = px(a, 0), ay = px(a, 1), az = px(a, 2);
  const bx = px(b, 0), by = px(b, 1), bz = px(b, 2);
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  return 0.5 * Math.hypot(nx, ny, nz);
}

/** A broken panel hangs from its hinge edge: the mesh gets a rotation about that edge. */
function applyHinge(p: Panel, angle: number): void {
  if (!p.mesh) return;
  _m1.makeTranslation(p.hingePoint.x, p.hingePoint.y, p.hingePoint.z);
  _m2.makeRotationAxis(p.hingeAxis, angle * p.hingeSign);
  p.mesh.matrix.copy(_m1).multiply(_m2);
  _m1.makeTranslation(-p.hingePoint.x, -p.hingePoint.y, -p.hingePoint.z);
  p.mesh.matrix.multiply(_m1);
  p.mesh.matrixWorldNeedsUpdate = true;
}

function startHinge(sh: Shell, p: Panel): void {
  p.flapT = 0;
  applyHinge(p, 0.001);
  sh.events.breaks++;
}

function setStage(sh: Shell, p: Panel, stage: number): void {
  while (p.stage < stage) {
    p.stage++;
    if (p.stage === 1) {
      // cracked: the panel buckles around the impact and a web of cracks opens on it
      dentPanel(sh, p, SHELL.dentRadius, SHELL.dentDepth);
      addWeb(sh, p);
    } else if (p.stage === 2) {
      // holed: the buckle deepens, a ragged hole is torn through the outer skin, more cracks
      dentPanel(sh, p, SHELL.dentRadius * 1.5, SHELL.dentDepth * 0.8);
      punchHole(sh, p);
      addWeb(sh, p);
      addWeb(sh, p);
    } else if (p.stage === 3) startHinge(sh, p);
    else if (p.stage === 4) detachPanel(sh, p);
  }
}

function wantedStage(wear: number): number {
  if (wear >= SHELL.gone) return 4;
  if (wear >= SHELL.broken) return 3;
  if (wear >= SHELL.holed) return 2;
  if (wear >= SHELL.cracked) return 1;
  return 0;
}

/** Add wear to one panel and move it one stage if the wear earned it (the rest is queued). */
function hit(sh: Shell, p: Panel, amount: number): void {
  if (!(amount > 0) || p.stage >= 4) return;
  p.wear = Math.min(1, p.wear + amount);
  const want = wantedStage(p.wear);
  if (want > p.stage) {
    setStage(sh, p, p.stage + 1);
    if (want > p.stage) p.pendingT = SHELL.stageGap;
  }
}

function panelById(sh: Shell, id: PanelId): Panel | null {
  for (let i = 0; i < sh.panels.length; i++) if (sh.panels[i].id === id) return sh.panels[i];
  return null;
}

// ------------------------------------------------------------------ debris ----

function detachPanel(sh: Shell, p: Panel): void {
  const mesh = p.mesh;
  if (!mesh) return;
  // The panel mesh's world matrix already carries the hinge rotation: the piece leaves exactly
  // where the player sees it.
  mesh.updateWorldMatrix(true, false);
  const Mw = _m1.copy(mesh.matrixWorld);
  const wc = _v1.copy(p.centre).applyMatrix4(Mw);
  _q1.setFromRotationMatrix(_m2.extractRotation(Mw));
  const sc = _v2.setFromMatrixScale(Mw);

  let top: THREE.Object3D = mesh;
  while (top.parent) top = top.parent;
  mesh.removeFromParent();

  const group = new THREE.Group();
  group.name = `shellDebris:${p.id}`;
  group.position.copy(wc);
  group.quaternion.copy(_q1);
  group.scale.copy(sc);
  top.add(group);

  // The mesh goes back to an identity local transform and the geometry's own space: the group
  // now pivots about the panel's centroid, so the piece tumbles about its own middle.
  mesh.matrixAutoUpdate = true;
  mesh.position.copy(_v3.copy(p.centre).negate());
  mesh.quaternion.identity();
  mesh.scale.set(1, 1, 1);
  mesh.matrix.identity();
  mesh.matrixWorldNeedsUpdate = true;
  mesh.frustumCulled = true;
  group.add(mesh);

  const sh2 = sh;
  const spin = 2.2 + rand01(sh2) * 3.4;
  const d: Debris = {
    group, panel: p,
    vx: sh.vx * 0.85 + (rand01(sh2) - 0.5) * 1.2,
    vy: Math.max(-1, sh.vy) * 0.7 + 0.6 + rand01(sh2) * 1.1,
    vz: sh.vz * 0.85 + (rand01(sh2) - 0.5) * 1.2,
    wx: (rand01(sh2) - 0.5) * spin * 2,
    wy: (rand01(sh2) - 0.5) * spin,
    wz: (rand01(sh2) - 0.5) * spin * 2,
    age: 0, settled: false,
    // a piece lies on its own thickness, not on a point: the roof panel rests 8 cm up
    settleY: sh.groundY + Math.max(0.02, p.halfThick),
  };
  sh.debris.push(d);
  // Budget: the oldest settled piece goes when the cap is reached.
  while (sh.debris.length > SHELL.debrisMax) {
    let kill = -1;
    let oldest = -1;
    for (let i = 0; i < sh.debris.length - 1; i++) {
      const c = sh.debris[i];
      if (!c.settled) continue;
      if (c.age > oldest) { oldest = c.age; kill = i; }
    }
    if (kill < 0) kill = 0;
    dropDebris(sh, kill);
  }
}

/**
 * Take a piece of debris out of the world and hand its mesh back to the shell group.
 *
 * The mesh and its geometry are NEVER thrown away: they are the panel. A recycled piece is parked
 * invisible (the panel stays torn off, the geometry is still there for the crash investigator and
 * for the repair), and REPAIR SHELL simply makes it visible again with its full index restored —
 * so a panel that went over the fence and was recycled can still come back.
 */
function returnMesh(sh: Shell, i: number): Panel | null {
  const d = sh.debris[i];
  if (!d) return null;
  const p = d.panel;
  d.group.removeFromParent();
  const mesh = p.mesh;
  if (mesh) {
    d.group.remove(mesh);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.identity();
    mesh.matrixWorldNeedsUpdate = true;
    mesh.position.set(0, 0, 0);
    mesh.quaternion.identity();
    mesh.scale.set(1, 1, 1);
    sh.group.add(mesh);
  }
  sh.debris.splice(i, 1);
  return p;
}

/** Over the debris cap: the oldest settled piece leaves the world (its panel stays torn off). */
function dropDebris(sh: Shell, i: number): void {
  const p = returnMesh(sh, i);
  if (p && p.mesh) p.mesh.visible = false;
}

function stepDebris(sh: Shell, dt: number): void {
  for (let i = 0; i < sh.debris.length; i++) {
    const d = sh.debris[i];
    d.age += dt;
    if (d.settled) {
      layFlat(d, dt, 1);
      continue;
    }
    d.vy -= SHELL.gravity * dt;
    const g = d.group;
    g.position.x += d.vx * dt;
    g.position.y += d.vy * dt;
    g.position.z += d.vz * dt;
    const w = Math.hypot(d.wx, d.wy, d.wz);
    if (w > 1e-4) {
      _q2.setFromAxisAngle(_v1.set(d.wx / w, d.wy / w, d.wz / w), w * dt);
      g.quaternion.premultiply(_q2).normalize();
    }
    if (g.position.y <= d.settleY && d.vy < 0) {
      g.position.y = d.settleY;
      const hit = -d.vy;
      layFlat(d, dt, 0.5);
      if (hit > 1.3) {
        d.vy = hit * SHELL.bounce;
        d.vx *= SHELL.friction; d.vz *= SHELL.friction;
        d.wx *= 0.55; d.wy *= 0.55; d.wz *= 0.55;
      } else {
        d.vy = 0;
        d.vx *= 0.70; d.vz *= 0.70;
        d.wx *= 0.35; d.wy *= 0.35; d.wz *= 0.35;
        if (Math.hypot(d.vx, d.vz) < 0.35) {
          d.vx = 0; d.vz = 0; d.wx = 0; d.wy = 0; d.wz = 0;
          d.settled = true;
        }
      }
    }
  }
}

/**
 * Roll a piece onto its face: the panel's own thin axis is rotated towards world up, keeping the
 * yaw it landed at. A fibreglass roof panel does not balance on its edge — and a 3 m panel
 * standing on end on the dirt looks broken in a way the damage did not intend.
 */
function layFlat(d: Debris, dt: number, rate: number): void {
  const axis = d.panel.flatAxis;
  if (!axis) return;
  _v1.copy(axis).applyQuaternion(d.group.quaternion);
  if (_v1.y > 0.999) return;
  _q2.setFromUnitVectors(_v1, UP);
  _q1.identity().slerp(_q2, Math.min(1, 5 * rate * dt));
  d.group.quaternion.premultiply(_q1).normalize();
}

// ------------------------------------------------------------------ attach / teardown ----

/**
 * Take a mounted hero body and give it a damageable shell. Called by src/heroModel.ts right
 * after the GLB is mounted (and only for the player's truck: the AI truck and the net ghost
 * keep their single merged shell).
 *
 * Idempotent per body: a body that already has its shell keeps it, so re-pointing the hero
 * singleton at the player's truck again (src/racing.ts does that every race) does NOT wipe the
 * damage. A DIFFERENT body replaces the old shell — a truck swap starts intact.
 */
export function attachShell(body: THREE.Object3D, root?: THREE.Object3D | null): boolean {
  if (!body) return false;
  if (cur && cur.body === body) {
    if (root) cur.root = root;
    return true;
  }
  if (cur) teardown(cur);

  const { outer } = findOuter(body);
  if (!outer || !outer.parent) return bail('no outer shell mesh on the body');
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;

  body.updateMatrixWorld(true);      // the body was just mounted: its children's matrices are stale
  const M = new THREE.Matrix4().copy(body.matrixWorld).invert().multiply(outer.matrixWorld);
  // a non-uniform scale or a shear in that frame would make the metric classification lie;
  // the normalising pass in src/trucks.ts only ever scales uniformly, so this is a sanity check.
  const sc = new THREE.Vector3().setFromMatrixScale(M);
  if (!(sc.x > 1e-4) || Math.abs(sc.x - sc.y) > 0.05 * sc.x || Math.abs(sc.x - sc.z) > 0.05 * sc.x) {
    return bail(`non-uniform frame scale ${sc.x.toFixed(3)}/${sc.y.toFixed(3)}/${sc.z.toFixed(3)}`);
  }

  const panels = panelise(body, M, outer);
  if (!panels) return bail(lastBail || 'geometry did not cluster into panels');

  const parent = outer.parent;
  const group = new THREE.Group();
  group.name = 'shellPanels';
  group.matrixAutoUpdate = false;
  parent.add(group);

  for (const p of panels) {
    if (!p.geom) continue;
    const mesh = new THREE.Mesh(p.geom, outer.material as THREE.Material);
    mesh.name = `shellPanel:${p.id}`;
    mesh.castShadow = outer.castShadow;
    mesh.receiveShadow = outer.receiveShadow;
    mesh.renderOrder = outer.renderOrder;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.identity();
    mesh.frustumCulled = true;
    group.add(mesh);
    p.mesh = mesh;
  }

  // The merged outer mesh comes out of the tree: its triangles live on in the eight panels.
  // The mesh and its geometry are kept (the geometry is a prototype-shared one in src/trucks.ts)
  // so a teardown can put the body back exactly as it was.
  outer.removeFromParent();

  cur = {
    body, root: root ?? null, parent, M, Minv: new THREE.Matrix4().copy(M).invert(), unit: 1 / sc.x,
    srcMesh: outer, srcParent: parent, group,
    material: outer.material as THREE.Material,
    panels, debris: [],
    groundY: 0,
    prevVy: 0, prevLat: 0, prevFwd: 0,
    rootX: 0, rootY: 0, rootZ: 0,
    vx: 0, vy: 0, vz: 0,
    hasRootPos: false,
    rng: 0x1b873593,
    events: { roofHits: 0, sideHits: 0, impacts: 0, noseHits: 0, breaks: 0 },
    hidden: false,
    buildMs: t0 ? Math.round((performance.now() - t0) * 10) / 10 : 0,
  };
  return true;
}

/** Undo a panelised shell: put the merged mesh back and drop every piece of debris. */
function teardown(sh: Shell): void {
  for (let i = sh.debris.length - 1; i >= 0; i--) returnMesh(sh, i);
  sh.debris.length = 0;
  for (const p of sh.panels) {
    p.crackGeom?.dispose();
    p.crackGeom = null;
    if (p.mesh) {
      p.mesh.removeFromParent();
      p.geom?.dispose();
    }
    p.mesh = null;
    p.geom = null;
  }
  sh.group.removeFromParent();
  // the merged outer mesh goes back where it came from, so a body that outlives its shell
  // (a garage preview clone, the AI truck, a failed swap) is whole again
  if (sh.srcMesh.parent !== sh.srcParent) sh.srcParent.add(sh.srcMesh);
  sh.srcMesh.matrixAutoUpdate = false;
  sh.srcMesh.matrix.identity();
  sh.srcMesh.visible = true;
  if (cur === sh) cur = null;
}

/** Called by src/heroModel.ts when a body is taken off the truck. */
export function detachShell(body?: THREE.Object3D | null): void {
  const sh = cur;
  if (!sh) return;
  if (body && sh.body !== body) return;
  teardown(sh);
}

/** Put every panel back on the truck: the garage's REPAIR SHELL, and a fresh run / reset. */
export function repairShell(): boolean {
  const sh = cur;
  if (!sh) return false;
  // every piece on the dirt comes back to the truck first (its mesh re-parents into the shell
  // group with its own triangle index restored below)
  for (let i = sh.debris.length - 1; i >= 0; i--) returnMesh(sh, i);
  for (const p of sh.panels) {
    p.wear = 0;
    p.stage = 0;
    p.webs = 0;
    p.cut = 0;
    p.pendingT = 0;
    p.flapT = 0;
    if (p.crackGeom) { p.crackGeom.dispose(); p.crackGeom = null; }
    if (p.mesh && p.crackMesh) { p.mesh.remove(p.crackMesh); p.crackMesh = null; }
    // undo every buckle: the vertices the dents moved go back to the shape the GLB authored
    if (p.dentUndo.length) {
      for (const u of p.dentUndo) {
        const i = u.i * 3;
        if (p.pos) { p.pos[i] = u.x; p.pos[i + 1] = u.y; p.pos[i + 2] = u.z; }
        if (p.nor) { p.nor[i] = u.nx; p.nor[i + 1] = u.ny; p.nor[i + 2] = u.nz; }
      }
      p.dentUndo.length = 0;
      if (p.geom) {
        p.geom.getAttribute('position').needsUpdate = true;
        p.geom.getAttribute('normal').needsUpdate = true;
      }
    }
    if (p.geom && p.full) {
      p.geom.setIndex(new THREE.BufferAttribute(new Uint32Array(p.full), 1));
      p.geom.computeBoundingSphere();
      p.geom.computeBoundingBox();
    }
    if (p.mesh) {
      p.mesh.visible = true;
      p.mesh.matrixAutoUpdate = false;
      p.mesh.matrix.identity();
      p.mesh.matrixWorldNeedsUpdate = true;
    }
  }
  sh.events.roofHits = 0;
  sh.events.sideHits = 0;
  sh.events.impacts = 0;
  sh.events.noseHits = 0;
  sh.events.breaks = 0;
  sh.prevVy = 0; sh.prevLat = 0; sh.prevFwd = 0;
  return true;
}

// ------------------------------------------------------------------ the step ----

/** Wear spread over the flank that is being hit: door worst, then the rear quarter, then the fender. */
function sideHit(sh: Shell, side: 'L' | 'R', amount: number): void {
  const door = panelById(sh, side === 'L' ? 'doorL' : 'doorR');
  const rear = panelById(sh, side === 'L' ? 'rearL' : 'rearR');
  const fender = panelById(sh, side === 'L' ? 'fenderL' : 'fenderR');
  if (door) hit(sh, door, amount);
  if (rear) hit(sh, rear, amount * 0.7);
  if (fender) hit(sh, fender, amount * 0.5);
}

function driveShell(sh: Shell, s: ShellStepInput, dt: number): void {
  const dVy = s.vy - sh.prevVy;
  const dLat = s.latMps - sh.prevLat;
  const dFwd = s.fwdMps - sh.prevFwd;
  sh.prevVy = s.vy; sh.prevLat = s.latMps; sh.prevFwd = s.fwdMps;

  // impacts are gated on ACCELERATION (dt-independent); the wear is scaled by the impulse
  const aV = dVy / dt;
  const aLat = dLat / dt;
  const upY = s.upY;
  const inverted = upY < -0.45;         // on the lid
  const onSide = !inverted && upY < 0.45; // on a flank
  const upright = upY > 0.7;
  const spd = s.speedMps;
  const roof = panelById(sh, 'roof');

  // ---- queued stage crossings (one per stageGap) and the hanging panel's flap clock ----
  for (let i = 0; i < sh.panels.length; i++) {
    const p = sh.panels[i];
    if (p.pendingT > 0) {
      p.pendingT -= dt;
      if (p.pendingT <= 0 && p.stage < wantedStage(p.wear)) {
        setStage(sh, p, p.stage + 1);
        if (p.stage < wantedStage(p.wear)) p.pendingT = SHELL.stageGap;
      }
    }
    if (p.stage === 3 && p.flapT >= 0) {
      p.flapT += dt;
      // hang out and wobble, then let go
      const t = p.flapT;
      const grow = Math.min(1, t / 0.35);
      const wob = Math.sin(t * 11) * 0.10 * Math.max(0, 1 - t / (SHELL.hingeTime * 2)) * grow;
      applyHinge(p, SHELL.hingeAmp * grow + wob);
      if (t >= SHELL.hingeTime) setStage(sh, p, 4);
    }
  }

  // ---- on the lid: the roof takes it ----
  if (inverted) {
    if (aV > SHELL.hitAccel && dVy > 0 && roof) {
      sh.events.roofHits++;
      hit(sh, roof, SHELL.roofWear * Math.min(SHELL.eventCap, dVy));
      // the flank that went over with it gets a share
      sideHit(sh, s.rollSin > 0 ? 'R' : 'L', SHELL.roofWear * 0.25 * Math.min(SHELL.eventCap, dVy));
    }
    if (roof && spd > 1.5) hit(sh, roof, SHELL.roofSlide * (spd - 1.5) * dt);
  }

  // ---- on a flank: the side that is down takes it ----
  if (onSide) {
    // rollSin is the body's +X axis y: + means the +X flank is HIGH, so the −X (RIGHT) flank is
    // the one on the dirt.
    const down = s.rollSin > 0 ? 'R' : 'L';
    if (aV > SHELL.hitAccel && dVy > 0) {
      sh.events.sideHits++;
      sideHit(sh, down, SHELL.sideWear * Math.min(SHELL.eventCap, dVy));
    }
    if (spd > 1.5) sideHit(sh, down, SHELL.sideSlide * (spd - 1.5) * dt);
  }

  // ---- upright, hit from the side: the struck flank ----
  if (upright && Math.abs(aLat) > SHELL.hitAccel) {
    // latMps runs along body +X: a hit on the +X (LEFT) flank pushes the truck towards −X, so
    // dLat < 0 means the LEFT flank took it.
    const struck = dLat > 0 ? 'R' : 'L';
    sh.events.impacts++;
    sideHit(sh, struck, SHELL.impactWear * Math.min(SHELL.eventCap, Math.abs(dLat)));
  }

  // ---- nose-down / tail-down landings ----
  if (upright && Math.abs(s.fwdY) > 0.55 && aV > SHELL.hitAccel && dVy > 0) {
    sh.events.noseHits++;
    const amt = SHELL.noseWear * Math.min(SHELL.eventCap, dVy);
    if (s.fwdY < 0) {
      const hood = panelById(sh, 'hood');
      if (hood) hit(sh, hood, amt);
    } else {
      const rl = panelById(sh, 'rearL'); const rr = panelById(sh, 'rearR');
      if (rl) hit(sh, rl, amt * 0.7);
      if (rr) hit(sh, rr, amt * 0.7);
    }
  }
}

/**
 * One call per fixed physics step, from src/damage.ts DamageModel.step (the post-step snapshot).
 * O(1): a few floats, the debris integration and at most SHELL.debrisMax quaternion writes.
 */
export function shellStep(s: ShellStepInput): void {
  const sh = cur;
  if (!sh) return;
  const dt = s.dt > 0 && s.dt < 0.05 ? s.dt : 1 / 120;

  // The truck's world motion: the debris inherits it, and the ground it settles on is the dirt
  // under the truck the last time the truck was upright on its wheels.
  const root = sh.root;
  if (root && root.parent) {
    root.updateWorldMatrix(true, false);
    const e = root.matrixWorld.elements;
    const x = e[12], y = e[13], z = e[14];
    if (sh.hasRootPos) {
      sh.vx = (x - sh.rootX) / dt;
      sh.vy = (y - sh.rootY) / dt;
      sh.vz = (z - sh.rootZ) / dt;
    } else {
      sh.vx = 0; sh.vy = 0; sh.vz = 0;
      sh.hasRootPos = true;
    }
    sh.rootX = x; sh.rootY = y; sh.rootZ = z;
    // THE DIRT UNDER THE TRUCK. The body origin is the suspension attach plane, so a loaded
    // wheel's hub is `suspLen` below it and the tyre's contact patch is one wheel radius below
    // that — the same arithmetic the suspension does (TRUCK.wheelRadius + suspRide = 1.39 m at
    // the design ride height). Measured at the spawn: 1.485 m against the arena's own 1.477 m.
    // It is only trusted while the truck is upright and a tyre is carrying it, so a roof landing
    // leaves the last good value in place — which is the dirt the debris then settles on.
    if (s.upY > 0.8) {
      let sum = 0, n = 0;
      for (let i = 0; i < 4; i++) {
        if (s.loaded[i] > 0.3 && s.suspLen[i] > 0) { sum += s.suspLen[i]; n++; }
      }
      if (n > 0) sh.groundY = y - sum / n - TRUCK.wheelRadius;
    }
  }

  stepDebris(sh, dt);
  if (sh.panels.length) driveShell(sh, s, dt);
}

// ------------------------------------------------------------------ readback ----

/** The shell's state for the HUD / the damage readout / the probes. */
export function shellState(): ShellState | null {
  const sh = cur;
  if (!sh) return null;
  const panels: ShellPanelState[] = [];
  let worst = 0, cracked = 0, holed = 0, hanging = 0, gone = 0, draws = 0, tris = 0;
  for (const p of sh.panels) {
    if (p.wear > worst) worst = p.wear;
    if (p.stage >= 1 && p.stage < 2) cracked++;
    if (p.stage >= 2 && p.stage < 3) holed++;
    if (p.stage === 3) hanging++;
    if (p.stage >= 4) gone++;
    // a parked mesh (a recycled piece, a torn-off panel) is not drawn
    const live = p.mesh && p.mesh.parent && p.mesh.visible ? 1 : 0;
    draws += live + (p.crackMesh ? 1 : 0);
    tris += Math.max(0, p.tris - p.cut);
    panels.push({
      id: p.id,
      stage: p.stage,
      stageName: STAGES[Math.min(p.stage, 4)],
      wear: Math.round(p.wear * 1000) / 1000,
      webs: p.webs,
      tris: Math.max(0, p.tris - p.cut),
      cut: p.cut,
    });
  }
  let settled = 0;
  for (const d of sh.debris) if (d.settled) settled++;
  const ud: any = (sh.body as any).userData ?? {};
  return {
    attached: true,
    body: String(ud.truckId ?? ''),
    panels,
    worst: Math.round(worst * 1000) / 1000,
    cracked, holed, hanging, gone,
    debris: sh.debris.length,
    settled,
    draws,
    tris,
    events: { ...sh.events },
    groundY: Math.round(sh.groundY * 100) / 100,
    buildMs: sh.buildMs,
  };
}

/** Compact summary for the mechanical model's readout (src/damage.ts state()/hud()). */
export function shellSummary(): {
  attached: boolean; worst: number; damaged: number; gone: number; debris: number;
  panels: Array<{ id: string; stage: number; wear: number }>;
} | null {
  const st = shellState();
  if (!st) return null;
  let damaged = 0;
  for (const p of st.panels) if (p.stage > 0) damaged++;
  return {
    attached: true, worst: st.worst, damaged, gone: st.gone, debris: st.debris,
    panels: st.panels.map((p) => ({ id: p.id, stage: p.stage, wear: p.wear })),
  };
}

/** True while any panel is no longer intact (the garage's REPAIR SHELL button reads this). */
export function shellDamaged(): boolean {
  const sh = cur;
  if (!sh) return false;
  for (const p of sh.panels) if (p.stage > 0) return true;
  return false;
}

/** Probe / tuning helper: stage one panel (or every panel) without staging the events. */
export function forceShellWear(panel: PanelId | 'all', wear: number): boolean {
  const sh = cur;
  if (!sh) return false;
  const w = clamp(Number.isFinite(wear) ? wear : 0, 0, 1);
  for (const p of sh.panels) {
    if (panel !== 'all' && p.id !== panel) continue;
    p.wear = w;
    if (p.stage < 4) setStage(sh, p, wantedStage(w));
    if (p.stage === 4) p.wear = 1;
  }
  return true;
}

/** Probe helper: feed one panel a hit as if an impact had just landed (same path as a rollover). */
export function shellImpact(panel: PanelId | 'all', wear: number): boolean {
  const sh = cur;
  if (!sh) return false;
  for (const p of sh.panels) {
    if (panel !== 'all' && p.id !== panel) continue;
    hit(sh, p, clamp(Number.isFinite(wear) ? wear : 0, 0, 1.2));
  }
  return true;
}

/** Probe helper: drop every live piece on the dirt right now (so a scripted check need not wait). */
export function settleShellDebris(): void {
  const sh = cur;
  if (!sh) return;
  for (const d of sh.debris) {
    d.group.position.y = Math.min(d.group.position.y, d.settleY);
    d.vy = 0; d.vx = 0; d.vz = 0; d.wx = 0; d.wy = 0; d.wz = 0;
    d.settled = true;
  }
}

/** The live debris list (probes: position / velocity / settle state). */
export function shellDebrisState(): Array<{
  panel: PanelId; x: number; y: number; z: number; restY: number; flat: number;
  settled: boolean; age: number;
}> {
  const sh = cur;
  if (!sh) return [];
  return sh.debris.map((d) => {
    const ax = d.panel.flatAxis ? _v1.copy(d.panel.flatAxis).applyQuaternion(d.group.quaternion) : _v1.set(0, 1, 0);
    return {
      panel: d.panel.id,
      x: Math.round(d.group.position.x * 100) / 100,
      y: Math.round(d.group.position.y * 100) / 100,
      z: Math.round(d.group.position.z * 100) / 100,
      restY: Math.round(d.settleY * 100) / 100,
      flat: Math.round(ax.y * 1000) / 1000,
      settled: d.settled,
      age: Math.round(d.age * 100) / 100,
    };
  });
}

if (typeof window !== 'undefined') {
  (window as any).__SHELL = {
    /** What the shell looks like right now: per-panel stage, wear, cracks, debris. */
    state: () => shellState(),
    /** Compact summary (same object the damage readout carries). */
    summary: () => shellSummary(),
    /** Is any panel off intact (the garage repair button's condition). */
    damaged: () => shellDamaged(),
    /** REPAIR SHELL — every panel back, every piece of debris gone. */
    repair: () => repairShell(),
    /** Stage wear directly: `__SHELL.forceWear('roof', 0.6)` / `('all', 1)`. */
    forceWear: (panel: PanelId | 'all', wear: number) => forceShellWear(panel, wear),
    /** Feed a hit through the same path an impact uses. */
    impact: (panel: PanelId | 'all', wear: number) => shellImpact(panel, wear),
    /** The live debris pieces. */
    debris: () => shellDebrisState(),
    /** Drop everything on the dirt now. */
    settle: () => settleShellDebris(),
    /** The tunables. */
    SHELL,
    /** Why the last attach bailed ('' = it did not). */
    bail: () => lastBail,
  };
}
