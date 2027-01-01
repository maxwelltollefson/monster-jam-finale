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
 * IT RUNS WITH THE MECHANICAL DAMAGE SWITCH OFF TOO: DamageModel.step() advances the shell above
 * its `enabled` gate (the gate then clears the mechanical effects and returns), so the bodywork
 * still cracks, holes and falls off while the driveline stays new. Only the MECHANICAL half is
 * switched.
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
 * THE INNER LINER IS THE SAME PANEL SEEN FROM THE OTHER SIDE — a hole has to be a hole from
 * inside the truck too. The body is TWO surfaces: the painted outer skin and a fibreglass liner
 * coincident with it and facing the other way (measured on the mounted Son-uva Digger: 23 963
 * liner triangles, 17.573 m², of which 17.559 m² lies within 5 mm of the outer skin — worst
 * 8 mm — against 17.853 m² of paint). The liner is what the camera sees from INSIDE the body
 * cavity: single-sided, inward-facing, so from outside its back faces are culled and a torn-off
 * panel reads perfectly — and from inside it is an opaque sheet across the opening. Measured
 * before this fix, camera inside the cab with the roof at stage `gone`: the opening rendered as a
 * flat dark sheet (vision: "completely blocked ... opaque, flat, uniformly very dark"), and the
 * SAME frame with only the liner mesh hidden was see-through to the stadium. So the liner is now
 * drawn PER PANEL, as a child of the panel mesh, with `side: THREE.BackSide` — three flips the
 * normal for FLIP_SIDED, so it lights like the inward face it replaces. It shares the panel's
 * GEOMETRY OBJECT, which is the whole point: the refinement, the slit cut, the punched hole, the
 * hinge and the tear-off are one set of triangles, so the hole in the paint and the hole in the
 * liner can never disagree, and a panel that tears off takes its inside face with it (a debris
 * piece used to be invisible from its unpainted side). The merged liner mesh is taken OUT of the
 * tree (it is put back on teardown): it can only ever be intact.
 *
 * WHAT IT COSTS. Each panel is its own mesh, so the painted shell goes 1 draw → 8, plus one liner
 * draw per panel (8, replacing the single merged liner: 9 → 16 for the body, +7 of a 563-call
 * frame measured here) and NO new geometry, textures or vertex data — the liner shares the panel's
 * geometry and its triangles are the same 23 215, slightly FEWER than the 23 963-triangle merged
 * liner it replaces. Nothing in the shell step changes, and no work is added per stage: there is
 * no bookkeeping to keep two surfaces in step because there is only one. The triangles are
 * re-packed into the panel's own vertex arrays; the merge in truckMerge.ts is not undone, it is
 * partitioned. Crack webs are one dark ribbon mesh per cracked panel, counted in the per-panel
 * budget below; a holed panel is the SAME mesh with a ragged ring of triangles cut out of its
 * index. Debris is the panel mesh itself, re-parented into the world — no clones, no placeholder
 * boxes, no new textures — capped at SHELL.debrisMax pieces.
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
  /** m² the hole must remove at least; the radius is grown until it does. Measured at chase
   *  distance the whole roof is 108 x 62 px of a 1280x720 frame, so a hole under ~0.2 m² is a
   *  dark fleck nobody reads. 0.30 m² is a 62 cm tear: 44 px of the roof gone. */
  holeMinArea: 0.30,
  /** ±fraction of that radius, hashed per triangle, so the tear is ragged, not a circle. */
  holeRagged: 0.55,
  /** m — how far the torn edge of a hole stands up out of the skin (the crown of pale fibreglass
   *  spikes the rim is built from). A flat hole seen from a 12° grazing chase camera is 3 pixels
   *  of dark; the crown breaks the roof's silhouette line. */
  holeCurl: 0.055,
  /** m² of skin a HARD impact punches straight out at the cracked stage, and the m radius it
   *  starts at. A spider web with nothing open at its centre reads as a painted-on scratch from
   *  the chase camera (measured: 660 changed pixels, vision verdict "pristine"); a small ragged
   *  puncture with the web radiating out of it shows the cage and reads at any distance, and it
   *  is what a real hit does to a stiff glass panel. */
  crackPunchArea: 0.10,
  crackPunchRadius: 0.16,
  /** Crack webs a panel carries before it is holed (then two more go in around the rim). */
  crackWebs: 3,
  crackRays: 10,
  /** m a ray walks (each spoke takes 55-120 % of it, and forks). MEASURED at the chase camera:
   *  the whole roof is 108 x 62 px of a 1280x720 frame and foreshortened 3.5x along the truck, so
   *  a web that does not span most of the roof is a few pixels of nothing. 0.80 m rays from the
   *  roof centre reach the panel edges. */
  crackLen: 0.80,
  /** m wide at the centre, tapering to nothing: the GAP cut through the skin. 13 cm is 9 px at
   *  chase distance — a black line you can see; 8 cm was not. */
  crackWidth: 0.190,
  /** m the frayed edge of a crack stands up out of the skin (2 cm was 1.4 px at chase distance). */
  crackCurl: 0.034,
  /** m a peeled flap of skin stands out of the roof at the cracked stage, how wide (`reach`, m
   *  either side of its hinge) and how long (`span`, m along it) it is. The flap is the one cue
   *  the chase camera cannot miss: the roof is 62 px tall there, and 9 cm of skin standing out of
   *  it breaks the silhouette with a shadow under it. */
  flapLift: 0.130,
  flapReach: 0.300,
  flapSpan: 0.230,
  /** m the panel buckles IN around the crack — a crack nobody can see from a chase camera is not
   *  a crack: the buckle changes the silhouette and the shading on every livery. */
  dentRadius: 0.64,
  dentDepth: 0.160,
  /** m the skin RISES just outside the buckle: the crease a folded fibreglass panel keeps. */
  dentLip: 0.024,
  /** m² target triangle area in the damage zone (~ a 6 cm triangle). The roof of a converted shell
   *  is 26 triangles of 15-250 cm around its centre (measured), so a 6 cm slit and a 10 cm buckle
   *  have nothing to cut or push until the skin is refined (see refinePanel). */
  refineArea: 0.0018,
  /** m ball around the crack site that gets refined — covers the rays, the hole and the curl. */
  refineRadius: 1.35,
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
  /** Dirt samples kept from the truck's own track, and how far (m) a piece may be from the
   *  nearest one before the estimate gives up and falls back to the plane under the truck. */
  groundSamples: 96,
  groundReach: 6.0,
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
  /** m² of fibreglass gone from this panel (the slits + the hole). */
  cutArea: number;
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
  /** The INSIDE face of this panel: the SAME geometry drawn from the other side (BackSide), a
   *  child of `mesh`, so a triangle cut out of the paint is cut out of the liner too and the panel
   *  takes its inner face with it when it hinges, tears off and tumbles. */
  liner: THREE.Mesh | null;
  geom: THREE.BufferGeometry | null;
  /** The region's full vertex arrays (geometry space) — kept for the crack builder + repair. */
  pos: Float32Array | null;
  nor: Float32Array | null;
  uv: Float32Array | null;
  /** Vertex positions in the BODY's own metres (holder space), parallel to `pos`: every cut, every
   *  refinement and the hole radius are authored in metres, so this saves a matrix multiply per
   *  vertex per pass. Refinement keeps it in step with `pos`. */
  hpos: Float32Array | null;
  /** Every triangle of the region, so a punched hole can be restored on repair. */
  full: Uint32Array | null;
  /** The triangles still ON the panel (a subset of `full`: slits and the hole come out of this). */
  keep: Uint32Array | null;
  /** Triangle count of the region (and how many are cut out right now). */
  tris: number;
  cut: number;
  /** m² of skin cut out of the panel since the last repair (slits + the hole). */
  cutArea: number;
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
  /** Vertices a dent moved, with the position/normal each had before (geometry space AND the
   *  body's metres) — the repair undo list. */
  dentUndo: Array<{ i: number; x: number; y: number; z: number; nx: number; ny: number; nz: number;
    hx: number; hy: number; hz: number }>;
  /** s left before the next stage the wear already earned. */
  pendingT: number;
  /** s the panel has been hanging. */
  flapT: number;
  /** The panel's PRISTINE triangle index into the merged intact skin, and the vertex offset it
   *  occupies there. The skin is a snapshot of the untouched shell, so these stay valid forever:
   *  the skin drops this range the moment the panel is hit and takes it back on repair. */
  skinIdx: Uint32Array | null;
  vbase: number;
  /** Bumped whenever `hpos` changes (refine, dent, flap, repair), so the quantised vertex ids
   *  below can be reused — a cut does not move a vertex and must not re-quantise the panel. */
  hver: number;
  qid: Int32Array | null;
  qidVer: number;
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
  /** The merged inner LINER mesh that was taken out of the tree: every panel now draws its own
   *  inside face off its own geometry, so nothing is left for the merged one to cover. Put back on
   *  teardown. */
  srcLiner: THREE.Mesh | null;
  srcLinerParent: THREE.Object3D | null;
  /** The BackSide clone of the liner material the per-panel inside faces draw through (cloned so
   *  the body's own liner material — shared with every other mount of this body — keeps its side). */
  linerMat: THREE.Material | null;
  group: THREE.Group;
  material: THREE.Material;
  /** THE INTACT SKIN: every undamaged panel's pristine triangles in ONE geometry, drawn by the
   *  paint and by the BackSide liner (two draws off one geometry). A panel that has never been hit
   *  is drawn from here — 1 colour + 1 shadow + 1 liner draw for the whole shell instead of the
   *  8 + 8 + 8 the per-panel meshes cost; a hit panel materialises its own mesh and its triangle
   *  range comes out of this index. */
  skin: THREE.BufferGeometry | null;
  skinMesh: THREE.Mesh | null;
  skinLiner: THREE.Mesh | null;
  /** Shadow / render-order flags the skin meshes and every materialised panel mesh copy. */
  skinCast: boolean;
  skinReceive: boolean;
  skinOrder: number;
  linerOrder: number;
  panels: Panel[];
  debris: Debris[];
  /** Ground plane the debris settles on, tracked from the truck while it is upright. */
  groundY: number;
  /** Ring of (x, z, y) dirt samples taken while the truck was upright on its tyres, so a piece of
   *  debris far from the truck still lands on the dirt at ITS OWN x/z. 3 floats per sample. */
  gs: Float32Array;
  gsN: number;
  gsI: number;
  /** Last x/z a sample was taken at (only sample when the truck has moved). */
  gsX: number;
  gsZ: number;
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
/**
 * THE PEER'S SHELL (netplay: the other player's truck as the watcher sees it).
 *
 * `cur` was the only slot, so a second panelised truck could not exist at all: attaching a shell
 * to the net ghost TORE THE PLAYER'S OWN SHELL DOWN (`attachShell` → `teardown(cur)`), which is
 * why the ghost could only ever be shown with a merged, undamaged body. The peer gets its own
 * slot, filled by attachPeerShell() and driven by the SYNCED world state (peerShellApply /
 * peerDebrisApply, src/netplay.ts) — never by shellStep(): the watcher DRAWS the peer's damage,
 * it does not simulate it.
 */
let peerCur: Shell | null = null;
/** Why the last attachShell() bailed (diagnostics only — the probes read it). */
let lastBail = '';
function bail(why: string): false { lastBail = why; return false; }

/**
 * PER-TEAR PROFILE (probes only). `__SHELL.prof(true)` starts collecting and `__SHELL.prof()`
 * reads the ms per phase and clears — the tear path is measured, never guessed. OFF by default,
 * and while it is off these two helpers cost one falsy test: no `performance.now()` is called.
 */
let prof: Record<string, number> | null = null;
function profT0(): number { return prof ? performance.now() : 0; }
function profT(name: string, t0: number): void {
  if (!prof) return;
  prof[name] = Math.round(((prof[name] || 0) + (performance.now() - t0)) * 10) / 10;
}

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

/** One candidate slot of a mounted body, measured for the shell hunt below. */
interface ShellSlot {
  mesh: THREE.Mesh;
  /** The converter's `mjTwoSidedShell` tag ('outer' | 'inner' | '' when the export is untagged). */
  role: string;
  name: string;
  tris: number;
  /** Length (m) of the slot's bounding box along the body's forward axis: the shell spans the hull. */
  spanZ: number;
}

/** The liner slot: what the inside face of the shell is called in every pack. */
const LINER_NAME = /fib(?:er|re)glass|liner/i;
/** Slots that are never the painted shell: glazing, lamps, hardware, trim, decals. */
const NOT_SHELL = /lexan|plex|glass|lens|light|lamp|bolt|chassis|mirror|emissive|windshield|decal|extras|misc/i;
/** The packs spell the painted shell this way (`BM_Body_*`, `CRC_body_*`, `Willman_body_*`, …). */
const PAINT_NAME = /body|shell|paint/i;

/**
 * Find the painted outer skin mesh of a mounted body, and its inner liner.
 *
 * Both are needed: the outer skin is split into the panels, and the liner material is the inside
 * face every panel draws (see the inside-face block in attachShell — without it a torn-off panel
 * is only a hole from outside).
 *
 * THE BUG THIS FIXES — THE PACK BODIES WERE DAMAGING THE WRONG SURFACE. The 24 families the
 * pack-aware converter path added (Willman / CRC / Meents `.dae` and `.dts` bodies) arrive
 * WITHOUT the converter's `mjTwoSidedShell` tags (19 of the 49 bodies are untagged), so they fell
 * through to the old fibreglass-name scan — and in these packs the fibreglass slot is the LINER,
 * not the paint (measured on the mounted GLBs: `Meents8_fiberglass` 24 321 tris, outward-ness
 * −0.20; the paint `Meents3_body_2000FuturisticSpikedSUV` +0.24). So the panelised mesh was the
 * INWARD-facing sheet: it cracked, holed and tore off while the painted body the camera sees was
 * left in the tree untouched — measured live on Max-D, Outlaw and TMNT (`paintMat:
 * Meents8_fiberglass`, 0.003-0.02 m² cut out of a body that never changed). The shell has to be
 * the slot that SPANS THE HULL and faces OUT, which is what the picks below measure.
 *
 * Three rules, all evidence-backed on all 49 conversions:
 *   1. TAGGED slots win — but the LARGEST tagged one, not the first. A body can carry a second
 *      tagged skin that is not the truck on the wheels: bigfoot ships `BM_Body_CustomSnake`
 *      (5 045 tris, 2.05 m long) beside its real `BM_Body_2020FordRaptor` (22 536 tris, 5.16 m),
 *      and thor tags its chrome trim (`BM_Chrome`, 1 814 tris) 'outer' too. Traversal order
 *      decided before; hull-span + triangle count decides now.
 *   2. Untagged: the painted slot is the one that spans the hull (>90 % of the body's length),
 *      is not glass / a lamp / hardware / trim, and prefers the pack's `*body*` spelling. That is
 *      the fibreglass liner's OPPOSITE number in every one of the 19 untagged bodies.
 *   3. The liner is the biggest hull-spanning `*fiberglass*` slot — and it is the INNER face, so
 *      a panel that tears off takes its inside face with it. Bodies that ship the two surfaces in
 *      one slot (nea, whiplash, digatron, piratescurse, alieninvasion: `BM_Body_2014CustomHelmet`
 *      … outward-ness 0.01 — the double shell is inside that one geometry) have no liner slot
 *      and need none: cutting their triangles opens both faces.
 */
function findOuter(body: THREE.Object3D): { outer: THREE.Mesh | null; inner: THREE.Mesh | null } {
  body.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(body.matrixWorld).invert();
  const mi = new THREE.Matrix4();
  const bb = new THREE.Box3();
  const slots: ShellSlot[] = [];
  let minZ = Infinity, maxZ = -Infinity;
  body.traverse((o: any) => {
    if (!o.isMesh || !o.material || Array.isArray(o.material)) return;
    const g: any = o.geometry;
    const posA = g?.attributes?.position;
    if (!posA) return;
    if (!g.boundingBox) g.computeBoundingBox();
    mi.multiplyMatrices(inv, o.matrixWorld);
    bb.copy(g.boundingBox).applyMatrix4(mi);
    if (bb.min.z < minZ) minZ = bb.min.z;
    if (bb.max.z > maxZ) maxZ = bb.max.z;
    const m: any = o.material;
    slots.push({
      mesh: o as THREE.Mesh,
      role: String((m.userData && m.userData.mjTwoSidedShell) || ''),
      name: String(m.name || ''),
      tris: Math.floor((g.index ? g.index.count : posA.count) / 3),
      spanZ: bb.max.z - bb.min.z,
    });
  });
  const hullZ = maxZ - minZ;
  const spans = (s: ShellSlot): boolean => hullZ > 0 && s.spanZ >= 0.9 * hullZ;
  const biggest = (list: ShellSlot[]): ShellSlot | null => {
    let best: ShellSlot | null = null;
    for (const s of list) if (!best || s.tris > best.tris) best = s;
    return best;
  };

  // ---- 1. tagged slots (the converter's own answer) ----
  const tOut = slots.filter((s) => s.role === 'outer');
  if (tOut.length) {
    const full = tOut.filter(spans);
    const outer = biggest(full.length ? full : tOut);
    const tIn = slots.filter((s) => s.role === 'inner');
    const inner = biggest(tIn) ?? biggest(slots.filter((s) => spans(s) && LINER_NAME.test(s.name)));
    return { outer: outer ? outer.mesh : null, inner: inner ? inner.mesh : null };
  }

  // ---- 2. untagged: the hull-spanning painted slot, and its liner ----
  const liner = biggest(slots.filter((s) => spans(s) && LINER_NAME.test(s.name)));
  const paintAll = slots.filter((s) => spans(s) && !LINER_NAME.test(s.name) && !NOT_SHELL.test(s.name));
  const paintNamed = paintAll.filter((s) => PAINT_NAME.test(s.name));
  const paint = biggest(paintNamed.length ? paintNamed : paintAll);
  // Nothing that looks like a painted shell (an old export whose outer slot IS the fibreglass
  // one): keep the previous behaviour rather than dropping the shell off the truck.
  if (!paint) return { outer: liner ? liner.mesh : null, inner: null };
  return { outer: paint.mesh, inner: liner && liner.mesh !== paint.mesh ? liner.mesh : null };
}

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
    const uv = out.uv.length ? new Float32Array(out.uv) : null;
    const hpos = new Float32Array(out.hpos);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (uv) geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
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
      id, mesh: null, liner: null, geom: geo, pos, nor, uv, hpos, full, keep: new Uint32Array(full),
      tris, cut: 0, cutArea: 0, wear: 0, stage: 0, webs: 0,
      crackMesh: null, crackGeom: null,
      centre, centreB: cB, box: pbox, radius, flatAxis: flat, halfThick, seedV,
      hingeAxis, hingePoint, hingeSign,
      dentUndo: [], pendingT: 0, flapT: 0,
      skinIdx: null, vbase: 0, hver: 0, qid: null, qidVer: -1,
    });
  }
  return panels;
}

// ------------------------------------------------------------------ mesh surgery ----

/** Edge key constant: vertex ids stay far below 2^20, so a*K + b is an exact integer key. */
const EDGE_K = 1048576;
/** Undirected edge key of two (quantised) vertex ids. */
function edgeKey(a: number, b: number): number {
  return a < b ? a * EDGE_K + b : b * EDGE_K + a;
}

/**
 * Quantised geometric vertex id: the same point in space gets the same id even where an export
 * carries one vertex per triangle corner (Beam-Monsters `.dts` panels are often unwelded). Every
 * edge test below — the refinement's midpoint sharing and the cut boundary the fray is built on —
 * keys on these, so an unwelded skin still refines and frays conformingly.
 */
function quantIds(hpos: ArrayLike<number>): Int32Array {
  const n = Math.floor(hpos.length / 3);
  const out = new Int32Array(n);
  // 0.5 mm buckets in body metres, hashed into an open-addressed table of coordinate TRIPLES. The
  // Map with a `${x}|${y}|${z}` string key this replaces built one template string per vertex per
  // call, and a tear quantises the same 12 000-vertex panel three or four times (punch, every cut,
  // every fray) — that string churn was measurable on its own at 4x CPU throttle.
  let cap = 16;
  while (cap < n * 2) cap <<= 1;
  const mask = cap - 1;
  const kx = new Int32Array(cap), ky = new Int32Array(cap), kz = new Int32Array(cap);
  const val = new Int32Array(cap);
  const used = new Uint8Array(cap);
  let next = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.round(hpos[i * 3] * 2000);
    const b = Math.round(hpos[i * 3 + 1] * 2000);
    const c = Math.round(hpos[i * 3 + 2] * 2000);
    let h = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791)) & mask;
    for (;;) {
      if (!used[h]) {
        used[h] = 1; kx[h] = a; ky[h] = b; kz[h] = c; val[h] = next;
        out[i] = next; next++;
        break;
      }
      if (kx[h] === a && ky[h] === b && kz[h] === c) { out[i] = val[h]; break; }
      h = (h + 1) & mask;
    }
  }
  return out;
}

/** The panel's quantised vertex ids, computed ONCE per version of `hpos`. */
function panelQids(p: Panel): Int32Array | null {
  if (!p.hpos) return null;
  if (!p.qid || p.qidVer !== p.hver) {
    p.qid = quantIds(p.hpos);
    p.qidVer = p.hver;
  }
  return p.qid;
}

/** Deterministic 0..1 hash of a point — the ragged tear and the fray lengths need no rng. */
function hash01(x: number, y: number, z: number): number {
  const v = Math.abs(Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453);
  return v - Math.floor(v);
}

/**
 * REFINE THE SKIN AROUND THE IMPACT SITE — 1 -> 4 subdivision of a ball, by AREA.
 *
 * THE MEASUREMENT THIS EXISTS FOR: on the mounted Son-uva Digger, 100 % of the roof area inside a
 * 0.60 m ball of the panel centroid is covered by 26 triangles with 15-250 cm edges (the median
 * roof triangle elsewhere is 4.5 cm). A 6 cm slit cannot be cut out of a 35 cm triangle and a
 * 10 cm buckle has no vertex to push — which is why a ribbon painted on the skin and a 5 cm
 * vertex buckle both failed to read.
 *
 * Every triangle whose CENTROID is inside the ball and whose AREA is still over `targetArea` is
 * cut into four at its edge midpoints, with the midpoints shared through an edge map so two
 * neighbouring triangles agree about the vertex between them. Nothing outside the ball is
 * touched: a midpoint created on a boundary triangle's edge lies exactly ON that edge (coplanar
 * and collinear), so there is no gap to rasterise.
 *
 * Two criteria were tried and rejected on measurement:
 *  - a "green" conforming closure of the boundary: a large triangle just outside the ball is
 *    re-cut every round by its neighbour's new edges and the slivers multiply — 130 911 triangles.
 *  - max-EDGE length instead of area: the shell carries big slivers (the largest roof triangle is
 *    2.5 m long and 11 cm wide), and splitting a sliver in four never shortens it, so it needs
 *    six rounds — 112 550 triangles. By AREA it stops as soon as the piece is small enough to cut
 *    through, and the long thin ones are the very triangles a slit wants to remove anyway.
 *
 * The surface does not move: the children are the same plane, their UVs interpolated, their
 * normals the normalised average of the parents'. A refined panel IS the same panel, which is
 * what lets repairShell() restore the index without undoing any of it.
 */
function refinePanel(p: Panel, cx: number, cy: number, cz: number, radius: number, targetArea: number): boolean {
  if (!p.pos || !p.nor || !p.hpos || !p.keep || !p.geom) return false;
  // GROWABLE TYPED SCRATCH, NOT BOXED ARRAYS. The version this replaces did `Array.from(p.pos)`
  // (one boxed double per coordinate of the whole panel) and a fresh `number[]` for the index on
  // every one of up to six rounds, over every triangle of the panel — the whole skin reallocated
  // several times per tear. Float64 keeps the midpoint arithmetic bit-for-bit what it was (a
  // midpoint of midpoints is computed from unrounded parents) and the result is narrowed back to
  // Float32 at the end, exactly where it used to be.
  const r2 = radius * radius;
  let nv = p.pos.length / 3;
  let cap = Math.max(64, Math.ceil(nv * 1.8));
  let P = new Float64Array(cap * 3); P.set(p.pos);
  let N = new Float64Array(cap * 3); N.set(p.nor);
  let H = new Float64Array(cap * 3); H.set(p.hpos);
  let U: Float64Array | null = p.uv ? new Float64Array(cap * 2) : null;
  if (U && p.uv) U.set(p.uv);
  const grow = (): void => {
    cap = Math.ceil(cap * 1.7);
    const p2 = new Float64Array(cap * 3); p2.set(P.subarray(0, nv * 3)); P = p2;
    const n2 = new Float64Array(cap * 3); n2.set(N.subarray(0, nv * 3)); N = n2;
    const h2 = new Float64Array(cap * 3); h2.set(H.subarray(0, nv * 3)); H = h2;
    if (U) { const u2 = new Float64Array(cap * 2); u2.set(U.subarray(0, nv * 2)); U = u2; }
  };
  let inArr: Uint32Array = p.keep;
  let outArr: Uint32Array = new Uint32Array(Math.max(1024, inArr.length * 4));
  let made = 0;

  /** Area in m² of triangle (a, b, c) of the metric array. */
  const area = (a: number, b: number, c: number): number => {
    const ux = H[b * 3] - H[a * 3], uy = H[b * 3 + 1] - H[a * 3 + 1], uz = H[b * 3 + 2] - H[a * 3 + 2];
    const vx = H[c * 3] - H[a * 3], vy = H[c * 3 + 1] - H[a * 3 + 1], vz = H[c * 3 + 2] - H[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    return 0.5 * Math.hypot(nx, ny, nz);
  };

  for (let round = 0; round < 6; round++) {
    const mids = new Map<number, number>();
    const mid = (a: number, b: number): number => {
      const k = edgeKey(a, b);
      const got = mids.get(k);
      if (got !== undefined) return got;
      if (nv >= cap) grow();
      const v = nv++;
      for (let j = 0; j < 3; j++) {
        P[v * 3 + j] = (P[a * 3 + j] + P[b * 3 + j]) * 0.5;
        H[v * 3 + j] = (H[a * 3 + j] + H[b * 3 + j]) * 0.5;
      }
      const nx = N[a * 3] + N[b * 3], ny = N[a * 3 + 1] + N[b * 3 + 1], nz = N[a * 3 + 2] + N[b * 3 + 2];
      const l = Math.hypot(nx, ny, nz) || 1;
      N[v * 3] = nx / l; N[v * 3 + 1] = ny / l; N[v * 3 + 2] = nz / l;
      if (U) { U[v * 2] = (U[a * 2] + U[b * 2]) * 0.5; U[v * 2 + 1] = (U[a * 2 + 1] + U[b * 2 + 1]) * 0.5; }
      mids.set(k, v);
      made++;
      return v;
    };
    if (outArr.length < inArr.length * 4) outArr = new Uint32Array(inArr.length * 4);
    let n = 0;
    let any = false;
    for (let t = 0; t < inArr.length; t += 3) {
      const a = inArr[t], b = inArr[t + 1], c = inArr[t + 2];
      const mx = (H[a * 3] + H[b * 3] + H[c * 3]) / 3 - cx;
      const my = (H[a * 3 + 1] + H[b * 3 + 1] + H[c * 3 + 1]) / 3 - cy;
      const mz = (H[a * 3 + 2] + H[b * 3 + 2] + H[c * 3 + 2]) / 3 - cz;
      if (mx * mx + my * my + mz * mz > r2 || area(a, b, c) <= targetArea) {
        outArr[n++] = a; outArr[n++] = b; outArr[n++] = c;
        continue;
      }
      any = true;
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      outArr[n++] = a; outArr[n++] = ab; outArr[n++] = ca;
      outArr[n++] = ab; outArr[n++] = b; outArr[n++] = bc;
      outArr[n++] = ca; outArr[n++] = bc; outArr[n++] = c;
      outArr[n++] = ab; outArr[n++] = bc; outArr[n++] = ca;
    }
    // hand over: what was just written is the next round's input, and the buffer this round read
    // (never `p.keep` — that one is only ever read) becomes the next output buffer
    const old = inArr;
    inArr = outArr.subarray(0, n);
    if (!any) break;
    outArr = (old === p.keep || old.length < inArr.length * 4)
      ? new Uint32Array(inArr.length * 4) : old;
  }
  if (!made) return false;

  p.pos = new Float32Array(P.subarray(0, nv * 3));
  p.nor = new Float32Array(N.subarray(0, nv * 3));
  p.hpos = new Float32Array(H.subarray(0, nv * 3));
  if (U) p.uv = new Float32Array(U.subarray(0, nv * 2));
  p.keep = new Uint32Array(inArr);
  p.full = new Uint32Array(inArr);      // nothing is cut yet: the refined skin IS the whole panel
  p.tris = p.keep.length / 3;
  p.cut = 0;
  p.hver++;                             // the metric array was rebuilt: quantised ids are stale
  p.qid = null;
  const geom = p.geom;
  geom.setAttribute('position', new THREE.BufferAttribute(p.pos, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(p.nor, 3));
  if (p.uv) geom.setAttribute('uv', new THREE.BufferAttribute(p.uv, 2));
  geom.setIndex(new THREE.BufferAttribute(p.keep, 1));
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  return true;
}

// ------------------------------------------------------------------ cracks ----

/**
 * A crack web is walked over the panel's own TRIANGLES and then CUT OUT of the skin.
 *
 * The walker (below) marches in the tangent plane and projects every step onto whichever refined
 * triangle is really there, so a web follows the buckled surface. What it produces is a list of
 * rays; the rays are then used twice — cut out of the index (a genuine gap) and turned into the
 * fray that stands up along the tear.
 */
interface WebStep {
  x: number; y: number; z: number;       // surface point, holder metres (unlifted)
  nx: number; ny: number; nz: number;    // surface normal there
  hw: number;                            // half width of the gap at this step, m
}
type WebRay = WebStep[];

function walkWeb(sh: Shell, p: Panel, scale: number, ou: number, ov: number): WebRay[] | null {
  const pos = p.pos;
  if (!pos || !p.geom || !p.keep) return null;
  const mx = sh.M.elements;
  const cx0 = p.centreB.x, cy0 = p.centreB.y, cz0 = p.centreB.z;
  const reach = SHELL.crackLen * scale * 1.6 + 0.34;
  const reach2 = reach * reach;
  const idx = p.keep;
  const H = (k: number, out: number): number => {
    const x = pos[k * 3], y = pos[k * 3 + 1], z = pos[k * 3 + 2];
    return out === 0 ? mx[0] * x + mx[4] * y + mx[8] * z + mx[12]
      : out === 1 ? mx[1] * x + mx[5] * y + mx[9] * z + mx[13]
        : mx[2] * x + mx[6] * y + mx[10] * z + mx[14];
  };
  // the tangent frame comes from the triangle nearest the region centroid
  let baseNx = 0, baseNy = 1, baseNz = 0;
  let nearD = Infinity;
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
  const t1 = new THREE.Vector3(1, 0, 0);
  if (Math.abs(baseNx) > 0.8) t1.set(0, 1, 0);
  const baseN = new THREE.Vector3(baseNx, baseNy, baseNz);
  t1.crossVectors(baseN, t1).normalize();
  const t2 = new THREE.Vector3().crossVectors(baseN, t1).normalize();
  const c0 = new THREE.Vector3(cx0, cy0, cz0);

  // FLAT TYPED ARRAYS + A TANGENT-PLANE GRID, not one object per candidate triangle scored on
  // every walk step. A roof refined in the 1.35 m ball is ~3 200 candidate triangles and a web is
  // 10 rays + forks over ~14 steps: the version this replaces scored 3 200 objects per step
  // (~600 full scans) and measured 360 ms of an 815 ms tear at 4x CPU throttle. The grid is filled
  // in ASCENDING triangle order, so a step's candidate list is the linear scan's candidate list in
  // the linear scan's order — same scores, same `best`, same web the rng replays.
  const MARGIN = 0.075;
  const triN = Math.floor(idx.length / 3);
  const tAx = new Float64Array(triN), tAy = new Float64Array(triN), tAz = new Float64Array(triN);
  const tnx = new Float64Array(triN), tny = new Float64Array(triN), tnz = new Float64Array(triN);
  const tu0 = new Float64Array(triN), tu1 = new Float64Array(triN);
  const tv0 = new Float64Array(triN), tv1 = new Float64Array(triN);
  let nTri = 0;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (let t = 0; t < triN; t++) {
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
    if (l < 1e-10) continue;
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
    const ti = nTri++;
    tAx[ti] = ax; tAy[ti] = ay; tAz[ti] = az;
    tnx[ti] = fx / l; tny[ti] = fy / l; tnz[ti] = fz / l;
    tu0[ti] = u0; tu1[ti] = u1; tv0[ti] = v0; tv1[ti] = v1;
    if (u0 - MARGIN < minU) minU = u0 - MARGIN;
    if (u1 + MARGIN > maxU) maxU = u1 + MARGIN;
    if (v0 - MARGIN < minV) minV = v0 - MARGIN;
    if (v1 + MARGIN > maxV) maxV = v1 + MARGIN;
  }
  if (!nTri) return null;
  // CSR cell lists over the M-expanded boxes: a triangle goes in every cell its expanded box
  // touches, so any point with `gap <= M` to it finds it in the point's own cell.
  const cell = 0.28;
  const gw = Math.max(1, Math.floor((maxU - minU) / cell) + 1);
  const gh = Math.max(1, Math.floor((maxV - minV) / cell) + 1);
  const nCell = gw * gh;
  const starts = new Int32Array(nCell + 1);
  for (let i = 0; i < nTri; i++) {
    const i0 = clamp(Math.floor((tu0[i] - MARGIN - minU) / cell), 0, gw - 1);
    const i1 = clamp(Math.floor((tu1[i] + MARGIN - minU) / cell), 0, gw - 1);
    const j0 = clamp(Math.floor((tv0[i] - MARGIN - minV) / cell), 0, gh - 1);
    const j1 = clamp(Math.floor((tv1[i] + MARGIN - minV) / cell), 0, gh - 1);
    for (let j = j0; j <= j1; j++) for (let ii = i0; ii <= i1; ii++) starts[j * gw + ii + 1]++;
  }
  for (let c = 0; c < nCell; c++) starts[c + 1] += starts[c];
  const items = new Int32Array(starts[nCell]);
  const fill = new Int32Array(nCell);
  for (let i = 0; i < nTri; i++) {
    const i0 = clamp(Math.floor((tu0[i] - MARGIN - minU) / cell), 0, gw - 1);
    const i1 = clamp(Math.floor((tu1[i] + MARGIN - minU) / cell), 0, gw - 1);
    const j0 = clamp(Math.floor((tv0[i] - MARGIN - minV) / cell), 0, gh - 1);
    const j1 = clamp(Math.floor((tv1[i] + MARGIN - minV) / cell), 0, gh - 1);
    for (let j = j0; j <= j1; j++) {
      for (let ii = i0; ii <= i1; ii++) {
        const c = j * gw + ii;
        items[starts[c] + fill[c]++] = i;
      }
    }
  }

  /** The surface point above tangent-plane (u, v) and its normal; false when the panel ends. */
  const surf = (u: number, v: number, out: THREE.Vector3, outN: THREE.Vector3): boolean => {
    let best = -1;
    let bestD = Infinity;
    const qx = cx0 + t1.x * u + t2.x * v;
    const qy = cy0 + t1.y * u + t2.y * v;
    const qz = cz0 + t1.z * u + t2.z * v;
    // MARGE: the tangent-plane box of a 6 cm triangle is a coarse stand-in for the triangle, and
    // the walk steps 5.5 cm at a time — with a bare inside test a ray died at the first triangle
    // boundary it straddled (measured: 3-5 steps out of 14, and a web that varied 0.15-0.40 m²
    // from one run to the next). A candidate is scored by how far OUTSIDE its box the point is,
    // then by plane distance, so the ray crosses a seam instead of stopping at it.
    const ci = Math.floor((u - minU) / cell);
    const cj = Math.floor((v - minV) / cell);
    if (ci < 0 || ci >= gw || cj < 0 || cj >= gh) return false;
    const c = cj * gw + ci;
    const s0 = starts[c], s1 = starts[c + 1];
    for (let k = s0; k < s1; k++) {
      const i = items[k];
      const du = u < tu0[i] ? tu0[i] - u : u > tu1[i] ? u - tu1[i] : 0;
      const dv = v < tv0[i] ? tv0[i] - v : v > tv1[i] ? v - tv1[i] : 0;
      const gap = Math.hypot(du, dv);
      if (gap > MARGIN) continue;
      const d = gap * 4 + Math.abs((qx - tAx[i]) * tnx[i] + (qy - tAy[i]) * tny[i] + (qz - tAz[i]) * tnz[i]);
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best < 0) return false;
    out.set(qx, qy, qz);
    const d = (out.x - tAx[best]) * tnx[best] + (out.y - tAy[best]) * tny[best] + (out.z - tAz[best]) * tnz[best];
    out.x -= tnx[best] * d; out.y -= tny[best] * d; out.z -= tnz[best] * d;
    outN.set(tnx[best], tny[best], tnz[best]);
    return true;
  };

  const rays = Math.max(5, Math.round(SHELL.crackRays * scale));
  const len = SHELL.crackLen * scale;
  const step = 0.055;
  const base = rand01(sh) * Math.PI * 2;

  interface Ray { u: number; v: number; ang: number; len: number; width: number; }
  const queue: Ray[] = [];
  for (let r = 0; r < rays; r++) {
    const ang = base + (r / rays) * Math.PI * 2 + (rand01(sh) - 0.5) * 0.55;
    queue.push({ u: ou, v: ov, ang, width: 1, len: len * (0.55 + rand01(sh) * 0.65) });
  }

  const C = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  const out: WebRay[] = [];
  for (let qi = 0; qi < queue.length && qi < rays * 3; qi++) {
    const ray = queue[qi];
    const steps = Math.max(2, Math.round(ray.len / step));
    let a = ray.ang;
    let u = ray.u, v = ray.v;
    const forkAt = 2 + Math.floor(rand01(sh) * Math.max(1, steps - 2));
    const pts: WebRay = [];
    for (let k = 1; k <= steps; k++) {
      a += (rand01(sh) - 0.5) * 0.42;          // the fissure wanders
      u += Math.cos(a) * step; v += Math.sin(a) * step;
      if (!surf(u, v, C, nrm)) break;          // the panel ends here
      const taper = 1 - k / (steps + 1.6);
      pts.push({
        x: C.x, y: C.y, z: C.z, nx: nrm.x, ny: nrm.y, nz: nrm.z,
        hw: Math.max(0.006, SHELL.crackWidth * ray.width * 0.5 * scale * taper),
      });
      if (k === forkAt && qi < rays) {
        queue.push({ u, v, ang: a + (rand01(sh) > 0.5 ? 1 : -1) * (0.5 + rand01(sh) * 0.5),
          len: ray.len * (0.35 + rand01(sh) * 0.35), width: 0.7 });
      }
    }
    if (pts.length >= 2) out.push(pts);
  }
  return out.length ? out : null;
}

/**
 * CUT THE RAYS OUT OF THE SKIN.
 *
 * Every kept triangle whose centroid is within the tapering half-width of a ray point goes. On a
 * 6 cm refined skin that is a jagged 8-13 cm gap along the crack — REAL GEOMETRY, so what shows
 * through is the dark of the cab and the roll cage, from EITHER side: the panel's inside face is
 * the same geometry drawn BackSide (see attachShell), so the gap in the paint is the gap in the
 * liner. Nothing about the read depends on the paint: a black gap is a black gap on
 * Son-uva Digger's van and on Grave Digger's periwinkle roof alike.
 *
 * Returns the (quantised) edges of the removed triangles, so the fray can be planted on exactly
 * the tear that was made.
 */
function cutSlits(p: Panel, rays: WebRay[]): Set<number> {
  const cutEdges = new Set<number>();
  if (!p.keep || !p.hpos || !p.geom) return cutEdges;
  const h = p.hpos;
  const idx = p.keep;
  const P: number[] = [];
  for (let r = 0; r < rays.length; r++) {
    const ray = rays[r];
    for (let k = 0; k < ray.length; k++) {
      const s = ray[k];
      P.push(s.x, s.y, s.z, s.hw);
    }
  }
  const n = P.length / 4;
  if (!n) return cutEdges;
  let minX = 1e9, minY = 1e9, minZ = 1e9, maxX = -1e9, maxY = -1e9, maxZ = -1e9, hwMax = 0;
  for (let i = 0; i < n; i++) {
    const x = P[i * 4], y = P[i * 4 + 1], z = P[i * 4 + 2], w = P[i * 4 + 3];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    if (w > hwMax) hwMax = w;
  }
  const qid = panelQids(p);
  if (!qid) return cutEdges;
  const keep = new Uint32Array(idx.length);
  let kn = 0;
  let cut = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const gx = (h[a * 3] + h[b * 3] + h[c * 3]) / 3;
    const gy = (h[a * 3 + 1] + h[b * 3 + 1] + h[c * 3 + 1]) / 3;
    const gz = (h[a * 3 + 2] + h[b * 3 + 2] + h[c * 3 + 2]) / 3;
    if (gx < minX - hwMax || gx > maxX + hwMax || gy < minY - hwMax || gy > maxY + hwMax
      || gz < minZ - hwMax || gz > maxZ + hwMax) {
      keep[kn++] = a; keep[kn++] = b; keep[kn++] = c;
      continue;
    }
    let gone = false;
    for (let i = 0; i < n; i++) {
      const dx = P[i * 4] - gx, dy = P[i * 4 + 1] - gy, dz = P[i * 4 + 2] - gz;
      const w = P[i * 4 + 3];
      if (dx * dx + dy * dy + dz * dz < w * w) { gone = true; break; }
    }
    if (gone) {
      cut++;
      p.cutArea += triAreaH(h, a, b, c);
      cutEdges.add(edgeKey(qid[a], qid[b]));
      cutEdges.add(edgeKey(qid[b], qid[c]));
      cutEdges.add(edgeKey(qid[c], qid[a]));
      continue;
    }
    keep[kn++] = a; keep[kn++] = b; keep[kn++] = c;
  }
  if (!cut) return cutEdges;
  p.keep = keep.slice(0, kn);
  p.geom.setIndex(new THREE.BufferAttribute(p.keep, 1));
  p.geom.computeBoundingSphere();
  p.cut = ((p.full ? p.full.length : p.keep.length) - p.keep.length) / 3;
  return cutEdges;
}

/**
 * FRAY THE TORN EDGE.
 *
 * Every edge of a kept triangle that borders a cut one is raw fibreglass: a pale spike is planted
 * on it, lifted along the surface normal and PEELED BACK over the intact skin (the lean is the
 * direction from the tear to the triangle that still stands). This is the half of the read that
 * works on a livery the same colour as the gap, and the half that survives the chase camera —
 * measured, the whole roof is 108 x 62 px of a 1280x720 frame seen at a 12° grazing angle, so a
 * flat tear is three pixels of dark and nothing else.
 *
 * The lean matters: spikes standing straight up around a 60 cm hole read as a thicket of shards
 * pasted over the roof and hide the hole completely (measured on the vision pass); peeled back,
 * the hole stays open and you see the cage inside it.
 *
 * Geometry space (the crack mesh hangs off the panel mesh with an identity matrix), so the length
 * is converted with the body's own units-per-metre.
 */
function frayTornEdge(sh: Shell, p: Panel, cutEdges: Set<number>, height: number): THREE.BufferGeometry | null {
  if (!p.keep || !p.pos || !p.hpos || !cutEdges.size) return null;
  const pos = p.pos, h = p.hpos, idx = p.keep;
  const qid = panelQids(p);
  if (!qid) return null;
  const unit = sh.unit > 0 ? sh.unit : 1;
  const hG = height * unit;
  const verts: number[] = [];
  const cols: number[] = [];
  // WARM pale: every livery on these bodies is a cool palette (Grave Digger's periwinkle, the
  // Son-uva Digger grey/cyan/white skull), so a cream-tinted tip reads as raw glass resin rather
  // than as more of the same paint
  const BASE = 0.54, TIP = 0.99;
  const BR = 0.90, BG = 0.93, BB = 0.78;   // tip tint (r, g, b)

  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    for (let j = 0; j < 3; j++) {
      const i0 = j === 0 ? a : j === 1 ? b : c;
      const i1 = j === 0 ? b : j === 1 ? c : a;
      if (!cutEdges.has(edgeKey(qid[i0], qid[i1]))) continue;
      // a spike on ~60 % of the torn edges: one on every edge builds a thatch that buries the
      // hole (measured: the vision pass could not see the cage for the shards)
      if (((qid[i0] * 31 + qid[i1] * 17) % 10) < 4) continue;
      // the face normal of the triangle that still stands (geometry space)
      const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
      const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
      const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nx, ny, nz);
      if (nl < 1e-12) continue;
      nx /= nl; ny /= nl; nz /= nl;
      const p0x = pos[i0 * 3], p0y = pos[i0 * 3 + 1], p0z = pos[i0 * 3 + 2];
      const p1x = pos[i1 * 3], p1y = pos[i1 * 3 + 1], p1z = pos[i1 * 3 + 2];
      // the edge's midpoint, and the direction from the tear BACK into the skin that still stands
      // (the third vertex of the kept triangle) — the spike peels that way, off the hole
      const mx0 = (p0x + p1x) * 0.5, my0 = (p0y + p1y) * 0.5, mz0 = (p0z + p1z) * 0.5;
      const third = i0 === a && i1 === b ? c : (i0 === b && i1 === c ? a : (i0 === c && i1 === a ? b : -1));
      let lx = 0, ly = 0, lz = 0;
      if (third >= 0) {
        lx = pos[third * 3] - mx0; ly = pos[third * 3 + 1] - my0; lz = pos[third * 3 + 2] - mz0;
        const ll = Math.hypot(lx, ly, lz) || 1;
        lx /= ll; ly /= ll; lz /= ll;
      }
      // the tip: the edge's midpoint, out along the normal, peeled back, a little jagged
      const jitter = 0.45 + 1.15 * hash01(h[i0 * 3], h[i0 * 3 + 1], h[i1 * 3 + 2]);
      const tx = mx0 + nx * hG * jitter + lx * hG * 1.1;
      const ty = my0 + ny * hG * jitter + ly * hG * 1.1;
      const tz = mz0 + nz * hG * jitter + lz * hG * 1.1;
      verts.push(p0x, p0y, p0z, p1x, p1y, p1z, tx, ty, tz);
      cols.push(BASE, BASE * 0.97, BASE * 0.90, BASE, BASE * 0.97, BASE * 0.90,
        TIP * BR, TIP * BG, TIP * BB);
    }
  }
  if (verts.length < 9) return null;
  const cg = new THREE.BufferGeometry();
  cg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  cg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cols), 3));
  cg.computeBoundingSphere();
  return cg;
}

/**
 * One crack material for every web on the truck.
 *
 * The mesh it draws is the FRAY (frayTornEdge): pale fibreglass spikes standing out of the torn
 * edge, one triangle per raw edge of the tear, vertex-coloured from a dim base to a near-white
 * tip. Unlit and two-sided: an unlit near-white reads at any light level and from any angle, and
 * the spikes are thin so half of them face away from the camera.
 */
let crackMat: THREE.MeshBasicMaterial | null = null;
function shellCrackMaterial(): THREE.MeshBasicMaterial {
  if (!crackMat) {
    crackMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, vertexColors: true, side: THREE.DoubleSide, fog: true,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -4,
    });
    crackMat.name = 'shellCrack';
  }
  return crackMat;
}

/** Put one fray geometry on the panel's crack mesh (creating it the first time). */
function addFray(p: Panel, cg: THREE.BufferGeometry | null): void {
  if (!cg || !p.mesh) return;
  const mat = shellCrackMaterial();
  if (!p.crackMesh) {
    p.crackMesh = new THREE.Mesh(cg, mat);
    p.crackMesh.name = `shellCrack:${p.id}`;
    p.crackMesh.castShadow = false;
    p.crackMesh.receiveShadow = false;
    // Identity local matrix, but `matrixAutoUpdate` stays ON: the web appears mid-run and has to
    // pick up the panel's world matrix on the very next render, not on the next time the truck's
    // own transform happens to dirty the chain.
    p.crackMesh.matrixAutoUpdate = true;
    p.mesh.add(p.crackMesh);                 // travels with the panel (and with the debris)
    p.crackGeom = cg;
  } else if (p.crackGeom) {
    mergeCrack(p.crackGeom, cg);
  } else {
    p.crackGeom = cg;
  }
}

/**
 * ONE WEB: walk the rays over the panel's surface, CUT them out of the skin, FRAY the tear.
 *
 * Order matters: the rays are walked on the surface as it is NOW (the panel has been refined and
 * buckled by the time a web is added), so the gap follows the buckle instead of floating over it.
 */
function addWeb(sh: Shell, p: Panel): void {
  if (!p.mesh || p.webs >= SHELL.crackWebs + 2) return;
  const scale = p.stage >= 2 ? 1.25 : 1.0;
  // the first web opens at the middle of the panel; later ones bite somewhere else on it (the
  // cracks around a hole), still inside the ball the skin was refined in
  const ang = p.webs === 0 ? 0 : p.webs * 2.4 + rand01(sh) * 1.2;
  // the webs after the first bite OUTSIDE the hole (0.45-0.65 m from the centre): starting one
  // inside it shredded the hole into a thicket of spikes the vision pass could not see through
  const off = p.webs === 0 ? 0 : 0.46 + rand01(sh) * 0.19;
  let tw = profT0();
  const rays = walkWeb(sh, p, scale, Math.cos(ang) * off, Math.sin(ang) * off);
  profT('walk', tw);
  p.webs++;
  if (!rays) return;
  tw = profT0(); const cutEdges = cutSlits(p, rays); profT('cut', tw);
  tw = profT0(); if (p.stage <= 1) peelFlaps(sh, p, rays); profT('peel', tw);
  tw = profT0(); addFray(p, frayTornEdge(sh, p, cutEdges, SHELL.crackCurl)); profT('frayW', tw);
}

/** Append one web's vertices to the panel's fray mesh (a web is a few hundred triangles). */
function mergeCrack(into: THREE.BufferGeometry, add: THREE.BufferGeometry): void {
  const a = into.getAttribute('position') as THREE.BufferAttribute;
  const b = add.getAttribute('position') as THREE.BufferAttribute;
  const merged = new Float32Array(a.count * 3 + b.count * 3);
  merged.set(a.array as Float32Array, 0);
  merged.set(b.array as Float32Array, a.count * 3);
  into.setAttribute('position', new THREE.BufferAttribute(merged, 3));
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
/** Remember a vertex's authored position/normal (once) so repairShell can put it back. */
function undoRecord(p: Panel, vi: number, saved: Set<number>): void {
  if (saved.has(vi)) return;
  const pos = p.pos, nor = p.nor, hpos = p.hpos;
  if (!pos || !nor) return;
  const i = vi * 3;
  p.dentUndo.push({ i: vi, x: pos[i], y: pos[i + 1], z: pos[i + 2],
    nx: nor[i], ny: nor[i + 1], nz: nor[i + 2],
    hx: hpos ? hpos[i] : 0, hy: hpos ? hpos[i + 1] : 0, hz: hpos ? hpos[i + 2] : 0 });
  saved.add(vi);
}

/** Rebuild the normals of `touched` from the triangles around them — only those, so the rest of
 *  the panel keeps the normals the GLB was authored with. */
/** Reusable accumulators for rebuildNormalsAt: a stamp array instead of a Set, a flat sum array
 *  instead of a Map of [x, y, z] triples — the version this replaces allocated one 3-element array
 *  per touched vertex and hashed a Set for every corner of every triangle on the panel. */
let nrmSum = new Float64Array(0);
let nrmStamp = new Int32Array(0);
let nrmGen = 0;

function rebuildNormalsAt(p: Panel, touched: number[]): void {
  const pos = p.pos, nor = p.nor, geom = p.geom;
  if (!pos || !nor || !geom || !touched.length) return;
  const V = Math.floor(pos.length / 3);
  if (nrmSum.length < V * 3) {
    nrmSum = new Float64Array(V * 3);
    nrmStamp = new Int32Array(V);
    nrmGen = 0;
  }
  if (nrmGen >= 0x7ffffff0) { nrmStamp.fill(0); nrmGen = 0; }
  const gen = ++nrmGen;
  for (let i = 0; i < touched.length; i++) nrmStamp[touched[i]] = gen;
  const index = geom.getIndex();
  if (index) {
    const ia = index.array as any;
    for (let t = 0; t < ia.length; t += 3) {
      const a = ia[t], b = ia[t + 1], c = ia[t + 2];
      const ta = nrmStamp[a] === gen, tb = nrmStamp[b] === gen, tc = nrmStamp[c] === gen;
      if (!ta && !tb && !tc) continue;
      const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
      const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
      const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
      const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
      if (ta) { nrmSum[a * 3] += fx; nrmSum[a * 3 + 1] += fy; nrmSum[a * 3 + 2] += fz; }
      if (tb) { nrmSum[b * 3] += fx; nrmSum[b * 3 + 1] += fy; nrmSum[b * 3 + 2] += fz; }
      if (tc) { nrmSum[c * 3] += fx; nrmSum[c * 3 + 1] += fy; nrmSum[c * 3 + 2] += fz; }
    }
    for (let i = 0; i < touched.length; i++) {
      const vi = touched[i];
      const x = nrmSum[vi * 3], y = nrmSum[vi * 3 + 1], z = nrmSum[vi * 3 + 2];
      nrmSum[vi * 3] = 0; nrmSum[vi * 3 + 1] = 0; nrmSum[vi * 3 + 2] = 0;
      const len = Math.hypot(x, y, z);
      if (len < 1e-9) continue;
      nor[vi * 3] = x / len; nor[vi * 3 + 1] = y / len; nor[vi * 3 + 2] = z / len;
    }
  }
  const geomPos = geom.getAttribute('position') as THREE.BufferAttribute;
  const geomNor = geom.getAttribute('normal') as THREE.BufferAttribute;
  geomPos.needsUpdate = true;
  geomNor.needsUpdate = true;
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
}

function dentPanel(sh: Shell, p: Panel, radius: number, depth: number): boolean {
  const pos = p.pos, nor = p.nor, geom = p.geom, hpos = p.hpos;
  if (!pos || !nor || !geom) return false;
  // the buckle moves the geometry AND the metric array: the slit cut and the hole radius are
  // measured against `hpos`, so a dent it does not see is a dent every later cut misses
  const mx = sh.M.elements;
  const unit = sh.unit > 0 ? sh.unit : 1;
  const rG = radius * unit;                       // the radius in the geometry's own units
  const rOut = rG * 1.35;                         // ...and out to the lip that rings the buckle
  // centred on the region centroid: the panel's vertex centroid can sit 0.5 m off the middle of a
  // roof made of a few huge triangles, and a buckle in one corner is not a buckle in the panel
  const ox = p.centre.x, oy = p.centre.y, oz = p.centre.z;
  const saved = new Set<number>();
  for (const u of p.dentUndo) saved.add(u.i);
  const touched: number[] = [];
  for (let i = 0; i < pos.length; i += 3) {
    const dx = pos[i] - ox, dy = pos[i + 1] - oy, dz = pos[i + 2] - oz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > rOut * rOut) continue;
    const vi = i / 3;
    undoRecord(p, vi, saved);
    // cosine falloff: 1 at the centre, 0 at the rim — and a LIP outside the rim, so the panel
    // keeps the crease a folded fibreglass skin keeps instead of a soft saucer
    const t = Math.sqrt(d2) / rG;
    let push: number;
    if (t <= 1) push = -depth * (0.5 + 0.5 * Math.cos(t * Math.PI));
    else push = SHELL.dentLip * Math.sin(Math.PI * (t - 1) / 0.35);
    push *= unit;
    pos[i] += nor[i] * push; pos[i + 1] += nor[i + 1] * push; pos[i + 2] += nor[i + 2] * push;
    if (hpos) {
      // the same displacement in the body's own metres: M's 3x3 applied to the geometry normal
      const nx0 = nor[i], ny0 = nor[i + 1], nz0 = nor[i + 2];
      hpos[i] += (mx[0] * nx0 + mx[4] * ny0 + mx[8] * nz0) * push;
      hpos[i + 1] += (mx[1] * nx0 + mx[5] * ny0 + mx[9] * nz0) * push;
      hpos[i + 2] += (mx[2] * nx0 + mx[6] * ny0 + mx[10] * nz0) * push;
    }
    touched.push(vi);
  }
  if (!touched.length) return false;
  p.hver++;                       // the metric array moved: quantised vertex ids are stale
  rebuildNormalsAt(p, touched);
  return true;
}

/**
 * PEEL A FLAP.
 *
 * A crack in a stiff glass panel does not stay flush: the skin delaminates on one side and curls
 * up. That is the cue the chase camera can actually see — measured, the whole roof is 108 x 62 px
 * of a 1280x720 frame, so a 12 cm slit lying flat is four pixels of dark and the vision pass reads
 * the roof as pristine; a flap standing 9 cm out of the surface breaks the silhouette, and the
 * shadow under it does the rest.
 *
 * The hinge is a ray of the web: everything within `reach` of it (and within `span` along it) is
 * lifted along its own normal, hardest at the ray and fading to nothing over `reach`. Vertices are
 * shared with the skin around them, so the lift stretches a continuous peeled ridge — no new
 * geometry, and the undo list keeps repair exact.
 */
function peelFlap(sh: Shell, p: Panel, at: THREE.Vector3, hinge: THREE.Vector3,
                  crackDir: THREE.Vector3, reach: number, span: number, lift: number): boolean {
  const pos = p.pos, nor = p.nor, hpos = p.hpos;
  if (!pos || !nor || !hpos) return false;
  const unit = sh.unit > 0 ? sh.unit : 1;
  const mx = sh.M.elements;
  const sG = span * unit, lG = lift * unit;
  const saved = new Set<number>();
  for (const u of p.dentUndo) saved.add(u.i);
  const touched: number[] = [];
  for (let i = 0; i < pos.length; i += 3) {
    // metric-space offsets from the hinge point
    const dx = hpos[i] - at.x, dy = hpos[i + 1] - at.y, dz = hpos[i + 2] - at.z;
    const s = dx * hinge.x + dy * hinge.y + dz * hinge.z;
    if (s < -sG || s > sG) continue;
    const px = dx - hinge.x * s, py = dy - hinge.y * s, pz = dz - hinge.z * s;
    const d2 = px * px + py * py + pz * pz;
    if (d2 > reach * reach) continue;
    // ONE SIDED: only the skin on the +crackDir side of the hinge curls up — a flap torn along the
    // crack, not a symmetric ridge sitting on it
    const side = px * crackDir.x + py * crackDir.y + pz * crackDir.z;
    if (side <= 0) continue;
    const t = Math.sqrt(d2) / reach;
    const along = 1 - (s / sG) * (s / sG);
    const ramp = Math.min(1, side / (0.35 * reach));
    const push = lG * (1 - t) * (1 - t) * Math.max(0, along) * ramp;
    if (push < 1e-6) continue;
    const vi = i / 3;
    undoRecord(p, vi, saved);
    const nx0 = nor[i], ny0 = nor[i + 1], nz0 = nor[i + 2];
    pos[i] += nx0 * push; pos[i + 1] += ny0 * push; pos[i + 2] += nz0 * push;
    hpos[i] += (mx[0] * nx0 + mx[4] * ny0 + mx[8] * nz0) * push;
    hpos[i + 1] += (mx[1] * nx0 + mx[5] * ny0 + mx[9] * nz0) * push;
    hpos[i + 2] += (mx[2] * nx0 + mx[6] * ny0 + mx[10] * nz0) * push;
    touched.push(vi);
  }
  if (!touched.length) return false;
  p.hver++;                       // the metric array moved: quantised vertex ids are stale
  rebuildNormalsAt(p, touched);
  return true;
}

/** Peel the flaps the chase camera needs: on the two outermost rays of a fresh web. */
function peelFlaps(sh: Shell, p: Panel, rays: WebRay[]): void {
  if (!rays.length) return;
  const picks = rays.length > 4 ? [0, Math.floor(rays.length / 2)] : [0];
  for (const ri of picks) {
    const ray = rays[ri];
    if (!ray || ray.length < 3) continue;
    const k = Math.min(ray.length - 1, 2);
    const s = ray[k];
    _v1.set(s.x, s.y, s.z);
    // the hinge runs ACROSS the crack at that point
    const hy = new THREE.Vector3(s.nx, s.ny, s.nz);
    const dir = new THREE.Vector3(ray[ray.length - 1].x - ray[0].x,
      ray[ray.length - 1].y - ray[0].y, ray[ray.length - 1].z - ray[0].z);
    if (dir.lengthSq() < 1e-8) continue;
    dir.normalize();
    const hinge = new THREE.Vector3().crossVectors(hy, dir).normalize();
    peelFlap(sh, p, _v1, hinge, dir, SHELL.flapReach, SHELL.flapSpan, SHELL.flapLift);
  }
}

/**
 * PUNCH THE RAGGED HOLE.
 *
 * Every triangle still on the panel whose centroid falls inside an irregular radius of the crack
 * centre comes out of the index (`p.keep`, so the slits that are already open stay open). The
 * radius is GROWN until enough area has actually gone: at a 12° grazing chase camera a hole has
 * to be a real bite out of the roof, and 0.30 m² is a 62 cm tear — 44 px of the roof's 108.
 *
 * The tear is ragged because the radius is hashed per triangle, and the panel's inside face is the
 * same geometry (BackSide), so the hole is the same hole seen from the cab as from the stands.
 *
 * Returns the edges of the removed triangles for the fray (frayTornEdge).
 */
function punchHole(sh: Shell, p: Panel, minArea: number, startR: number): Set<number> {
  const none = new Set<number>();
  if (!p.geom || !p.hpos || !p.keep) return none;
  const h = p.hpos;
  const idx = p.keep;
  const cxB = p.centreB;
  const qid = panelQids(p);
  if (!qid) return none;
  let r0 = Math.max(0.10, Math.min(startR, p.radius * 0.9));
  // THE GROWTH ROUNDS RE-WALK THE WHOLE PANEL, so what does not depend on r0 is computed ONCE.
  // The version this replaces recomputed the centroid AND a `Math.sin` hash for every one of a
  // 12 000-triangle panel on each of up to six passes just to cut three hundred of them; the
  // centroid distance and the ragged factor are fixed, so they live in two typed arrays here and a
  // pass only does two array reads per triangle.
  const nT = Math.floor(idx.length / 3);
  const dist2 = new Float64Array(nT);
  const rag = new Float64Array(nT);
  for (let t = 0; t < nT; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const gx = (h[a * 3] + h[b * 3] + h[c * 3]) / 3;
    const gy = (h[a * 3 + 1] + h[b * 3 + 1] + h[c * 3 + 1]) / 3;
    const gz = (h[a * 3 + 2] + h[b * 3 + 2] + h[c * 3 + 2]) / 3;
    dist2[t] = (gx - cxB.x) ** 2 + (gy - cxB.y) ** 2 + (gz - cxB.z) ** 2;
    // hashed ragged radius, so the hole is a tear and not a circle
    rag[t] = 1 + SHELL.holeRagged * (hash01(gx, gy, gz) - 0.5);
  }
  const keep = new Uint32Array(idx.length);
  let edges = none;
  let cut = 0;
  let kn = 0;
  let lastArea = 0;
  for (let pass = 0; pass < 6; pass++) {
    edges = new Set<number>();
    cut = 0;
    let cutArea = 0;
    kn = 0;
    // no triangle further out than the widest ragged radius can go this pass
    const reach = r0 * (1 + SHELL.holeRagged * 0.5);
    const reach2 = reach * reach;
    for (let t = 0; t < nT; t++) {
      const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
      const d2 = dist2[t];
      if (d2 > reach2) { keep[kn++] = a; keep[kn++] = b; keep[kn++] = c; continue; }
      const rr = r0 * rag[t];
      if (d2 < rr * rr) {
        cut++;
        cutArea += triAreaH(h, a, b, c);
        // (p.cutArea is only written once the grown radius has been settled on, below)
        edges.add(edgeKey(qid[a], qid[b]));
        edges.add(edgeKey(qid[b], qid[c]));
        edges.add(edgeKey(qid[c], qid[a]));
        continue;
      }
      keep[kn++] = a; keep[kn++] = b; keep[kn++] = c;
    }
    lastArea = cutArea;
    if (cutArea >= minArea || r0 >= 0.95) break;
    r0 *= 1.30;
  }
  if (cut === 0 || kn === 0) return none;
  p.keep = keep.slice(0, kn);
  p.geom.setIndex(new THREE.BufferAttribute(p.keep, 1));
  p.geom.computeBoundingSphere();
  p.cut = ((p.full ? p.full.length : p.keep.length) - p.keep.length) / 3;
  p.cutArea += lastArea;
  return edges;
}

/** Triangle area in m² (holder space) from three indices of the metric vertex array `h`. */
function triAreaH(h: Float32Array, a: number, b: number, c: number): number {
  const ux = h[b * 3] - h[a * 3], uy = h[b * 3 + 1] - h[a * 3 + 1], uz = h[b * 3 + 2] - h[a * 3 + 2];
  const vx = h[c * 3] - h[a * 3], vy = h[c * 3 + 1] - h[a * 3 + 1], vz = h[c * 3 + 2] - h[a * 3 + 2];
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
    let tp = 0;
    if (p.stage === 1) {
      // CRACKED. The skin is refined first (a roof is 26 triangles of 15-250 cm around the impact
      // site — measured — so there is nothing to cut or buckle until it is), then buckled, then
      // the web is CUT through it and the tear frayed.
      ensurePanelMesh(sh, p);      // its own mesh from here on; the skin drops its triangles
      tp = profT0();
      refinePanel(p, p.centreB.x, p.centreB.y, p.centreB.z, SHELL.refineRadius, SHELL.refineArea);
      profT('refine', tp);
      tp = profT0(); dentPanel(sh, p, SHELL.dentRadius, SHELL.dentDepth); profT('dent', tp);
      // a small ragged puncture at the impact point, then the web radiating out of it
      tp = profT0(); const pe = punchHole(sh, p, SHELL.crackPunchArea, SHELL.crackPunchRadius); profT('punch', tp);
      tp = profT0(); addFray(p, frayTornEdge(sh, p, pe, SHELL.holeCurl * 0.7)); profT('fray', tp);
      tp = profT0(); addWeb(sh, p); profT('web', tp);
    } else if (p.stage === 2) {
      // HOLED: the buckle deepens, the puncture is torn out to a real hole and its rim frays,
      // then two more webs bite around it
      tp = profT0(); dentPanel(sh, p, SHELL.dentRadius * 1.35, SHELL.dentDepth * 0.8); profT('dent', tp);
      tp = profT0();
      const edges = punchHole(sh, p, SHELL.holeMinArea,
        Math.max(0.20, Math.min(SHELL.holeRadius, p.radius * 0.9)));
      profT('punch', tp);
      tp = profT0(); addFray(p, frayTornEdge(sh, p, edges, SHELL.holeCurl)); profT('fray', tp);
      tp = profT0(); addWeb(sh, p); addWeb(sh, p); profT('web', tp);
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

// ------------------------------------------------------------------ the dirt ----

/**
 * The dirt height under a world point, for the debris.
 *
 * A piece of fibreglass that tears off the truck has to land on the DIRT WHERE IT IS, not on a
 * flat plane that was true back at the truck (the user has watched panels hang in the air over a
 * bank, and sink into one). Two sources, in order:
 *
 *  1. `setShellGround(fn)` — the arena's own sampler (src/main.ts `terrainYAt`, which sits on the
 *     same grid the Jolt height field is built from). src/main.ts can hand it over with one call
 *     next to the `arena.cars.setGroundY(...)` line: `setShellGround(terrainYAt)`.
 *  2. When nothing is injected, the samples this module takes itself while the truck is upright
 *     on its tyres (one every 0.4 m of travel, a 96-deep ring = ~38 m of the truck's own track),
 *     interpolated by nearest sample within SHELL.groundReach. Every piece of debris is born at
 *     the truck and lands a few metres from it, so the truck's own track is the right terrain for
 *     it — and where the truck has never been, the last known ground stands.
 */
let groundFn: ((x: number, z: number) => number) | null = null;
/** Give the shell the arena's dirt height sampler (src/main.ts: `setShellGround(terrainYAt)`). */
export function setShellGround(fn: ((x: number, z: number) => number) | null): void {
  groundFn = typeof fn === 'function' ? fn : null;
  arenaChecked = false;
}

/**
 * THE ARENA'S OWN DIRT SAMPLER, picked up without a wiring change.
 *
 * src/main.ts already builds `terrainYAt(x, z)` (it sits on the same grid as the Jolt height
 * field and is what src/race.ts and arena.cars are given) and already hangs the arena on the
 * debug surface as `__MJ.arena`. Until main.ts calls `setShellGround(terrainYAt)` next to its
 * `arena.cars.setGroundY(...)` line, this reads `__MJ.arena.dirt.heightAt` directly — the same
 * function, one property lookup, no import back into main.ts.
 */
let arenaChecked = false;
function arenaGround(): ((x: number, z: number) => number) | null {
  if (arenaChecked) return groundFn;
  arenaChecked = true;
  if (groundFn) return groundFn;
  try {
    const w: any = typeof window !== 'undefined' ? window : null;
    const fn = w && w.__MJ && w.__MJ.arena && w.__MJ.arena.dirt && w.__MJ.arena.dirt.heightAt;
    if (typeof fn === 'function') {
      groundFn = (x: number, z: number) => { const h = fn(x, z); return h > 0 ? h : 0; };
    }
  } catch { /* the sample ring below still answers */ }
  return groundFn;
}

/** The dirt under (x, z) in world metres. */
function groundUnder(sh: Shell, x: number, z: number): number {
  const fn = groundFn || arenaGround();
  if (fn) {
    try {
      const h = fn(x, z);
      if (Number.isFinite(h)) return h;
    } catch { /* fall through to the samples */ }
  }
  const gs = sh.gs;
  const n = Math.min(sh.gsN, SHELL.groundSamples);
  let best = -1;
  let bestD = SHELL.groundReach * SHELL.groundReach;
  for (let i = 0; i < n; i++) {
    const dx = gs[i * 3] - x, dz = gs[i * 3 + 2] - z;
    const d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best >= 0) return gs[best * 3 + 1];
  return sh.groundY;
}

/** Remember the dirt under the truck (called while it is upright and a tyre is carrying it). */
function sampleGround(sh: Shell, x: number, z: number, y: number): void {
  const dx = x - sh.gsX, dz = z - sh.gsZ;
  if (dx * dx + dz * dz < 0.16) return;         // 0.4 m of travel between samples
  sh.gsX = x; sh.gsZ = z;
  const i = sh.gsI;
  sh.gs[i * 3] = x; sh.gs[i * 3 + 1] = y; sh.gs[i * 3 + 2] = z;
  sh.gsI = (i + 1) % SHELL.groundSamples;
  sh.gsN = Math.min(sh.gsN + 1, SHELL.groundSamples);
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
    // a piece lies on its own thickness, not on a point: the roof panel rests 8 cm up — and on
    // the dirt where the piece IS, not the plane that was under the truck when it let go
    settleY: groundUnder(sh, wc.x, wc.z) + Math.max(0.02, p.halfThick),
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
      // the piece rests on the dirt under IT, so a piece that settles and is then nudged (or
      // whose ground estimate was taken from a bank it has since slid off) re-seats correctly
      d.settleY = groundUnder(sh, d.group.position.x, d.group.position.z) + Math.max(0.02, d.panel.halfThick);
      layFlat(d, dt, 1);
      continue;
    }
    d.vy -= SHELL.gravity * dt;
    const g = d.group;
    g.position.x += d.vx * dt;
    g.position.y += d.vy * dt;
    g.position.z += d.vz * dt;
    // THE DIRT UNDER THIS PIECE, re-read every step it falls: the ground under the truck when the
    // panel tore off is not the ground where it lands (the truck was on a bank, or moving).
    d.settleY = groundUnder(sh, g.position.x, g.position.z) + Math.max(0.02, d.panel.halfThick);
    const w = Math.hypot(d.wx, d.wy, d.wz);
    if (w > 1e-4) {
      _q2.setFromAxisAngle(_v1.set(d.wx / w, d.wy / w, d.wz / w), w * dt);
      g.quaternion.premultiply(_q2).normalize();
    }
    if (g.position.y <= d.settleY && d.vy < 0) {
      g.position.y = d.settleY;
      d.group.position.y = d.settleY;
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
/**
 * Materialise ONE panel's own mesh (and its inside face) the first time it is hit.
 *
 * An intact panel is drawn by the merged skin; a panel whose wear has moved it off `intact` is
 * drawn from its OWN geometry from here on — refine, slits, the punched hole, the buckle, the hinge
 * and the tear-off all write to that geometry and to no one else's — and its triangle range comes
 * out of the skin's index in the same call, so the skin never draws over a hole.
 */
function ensurePanelMesh(sh: Shell, p: Panel): void {
  if (p.mesh || !p.geom || !sh.group) return;
  const mesh = new THREE.Mesh(p.geom, sh.material);
  mesh.name = `shellPanel:${p.id}`;
  mesh.castShadow = sh.skinCast;
  mesh.receiveShadow = sh.skinReceive;
  mesh.renderOrder = sh.skinOrder;
  mesh.matrixAutoUpdate = false;
  mesh.matrix.identity();
  mesh.frustumCulled = true;
  sh.group.add(mesh);
  p.mesh = mesh;
  if (sh.linerMat) {
    const face = new THREE.Mesh(p.geom, sh.linerMat);
    face.name = `shellLiner:${p.id}`;
    // the same triangles as the painted face: a second depth-pass draw would land in exactly the
    // same texels, so it buys nothing
    face.castShadow = false;
    face.receiveShadow = sh.skinReceive;
    face.renderOrder = sh.linerOrder;
    face.matrixAutoUpdate = false;
    face.matrix.identity();
    face.frustumCulled = true;
    mesh.add(face);
    p.liner = face;
  }
  refreshSkinIndex(sh);
}

/** Put an intact panel's own mesh away again (repair): the merged skin draws it from then on.
 *  The GEOMETRY is kept — refine, cut and dent all write to it, and the next hit reuses it. */
function dropPanelMesh(sh: Shell, p: Panel): void {
  if (p.crackMesh) { p.crackMesh.removeFromParent(); p.crackMesh = null; }
  if (p.liner) { p.liner.removeFromParent(); p.liner = null; }
  const mesh = p.mesh;
  if (mesh) {
    mesh.removeFromParent();
    mesh.matrixAutoUpdate = false;
    mesh.matrix.identity();
    mesh.matrixWorldNeedsUpdate = true;
    mesh.position.set(0, 0, 0);
    mesh.quaternion.identity();
    mesh.scale.set(1, 1, 1);
    mesh.visible = true;
    p.mesh = null;
  }
  refreshSkinIndex(sh);
}

/**
 * Rewrite the intact skin's index from the panels that are still intact.
 *
 * The panels partition the shell, so the skin's index is their pristine index arrays one after
 * another, each offset by that panel's vertex base — and the skin's vertex arrays are a snapshot
 * that never moves, so this touches the index alone: a few tens of thousands of integer moves once
 * per panel damaged, and the GPU upload is the written prefix only (`addUpdateRange`).
 */
function refreshSkinIndex(sh: Shell): void {
  const g = sh.skin;
  if (!g) return;
  const attr = g.getIndex();
  if (!attr) return;
  const ia = attr.array as Uint32Array;
  let o = 0;
  for (let i = 0; i < sh.panels.length; i++) {
    const p = sh.panels[i];
    if (p.stage > 0 || !p.skinIdx) continue;
    const f = p.skinIdx;
    const vb = p.vbase;
    for (let k = 0; k < f.length; k++) ia[o++] = f[k] + vb;
  }
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, o);
  attr.needsUpdate = true;
  g.setDrawRange(0, o);
}

export function attachShell(body: THREE.Object3D, root?: THREE.Object3D | null): boolean {
  return attachInto('local', body, root);
}

/**
 * Give the PEER's truck its own damageable shell (the net ghost, src/netplay.ts).
 *
 * The same panelisation the player's truck gets, in the `peer` slot: attachShell() never touches
 * it and it never touches `cur`, so BOTH trucks can be damaged at the same time — which is what
 * "we are playing in the same arena" needs. Returns false (see `lastBail`) when the body has no
 * usable outer shell mesh.
 */
export function attachPeerShell(body: THREE.Object3D, root?: THREE.Object3D | null): boolean {
  return attachInto('peer', body, root);
}

function attachInto(slot: 'local' | 'peer', body: THREE.Object3D, root?: THREE.Object3D | null): boolean {
  if (!body) return false;
  const have = slot === 'peer' ? peerCur : cur;
  if (have && have.body === body) {
    if (root) have.root = root;
    return true;
  }
  if (have) teardown(have);

  const { outer, inner } = findOuter(body);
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

  // ---- ONE INTACT SKIN ---------------------------------------------------------------------
  // THE DRAW-CALL BLOCK THIS REMOVES: eight panel meshes + eight per-panel inside faces = 16
  // colour + 8 shadow draws, the largest single block of the truck's draw calls. Every triangle of
  // the shell belongs to exactly one panel, so the panels that are still INTACT are drawn instead
  // from ONE geometry holding all eight panels' pristine triangles: `position`, `normal` and `uv`
  // are a snapshot of the untouched shell and never change, and the index is the panels' own
  // pristine index arrays laid end to end (refreshSkinIndex). Two meshes draw it — the paint and
  // the BackSide liner — so an intact shell is 1 colour + 1 shadow + 1 liner draw.
  //
  // A panel that has been hit gets its own mesh (ensurePanelMesh) and its triangle range is dropped
  // from the skin's index in the same breath, so the skin never draws a hole. Same triangles, same
  // material, same vertex data as the per-panel meshes: pixel identical by construction, and the
  // damage path (refine, buckle, cut, hole, hinge, tear-off) is untouched.
  let vTot = 0;
  for (const p of panels) { p.vbase = vTot; vTot += p.pos ? p.pos.length / 3 : 0; }
  const sp = new Float32Array(vTot * 3);
  const sn = new Float32Array(vTot * 3);
  let su: Float32Array | null = null;
  let tTot = 0;
  for (const p of panels) {
    if (!p.pos || !p.nor) continue;
    sp.set(p.pos, p.vbase * 3);
    sn.set(p.nor, p.vbase * 3);
    if (p.uv) {
      if (!su) su = new Float32Array(vTot * 2);
      su.set(p.uv, p.vbase * 2);
    }
    p.skinIdx = p.full ? new Uint32Array(p.full) : new Uint32Array(0);
    tTot += p.skinIdx.length;
  }
  const skin = new THREE.BufferGeometry();
  skin.setAttribute('position', new THREE.BufferAttribute(sp, 3));
  skin.setAttribute('normal', new THREE.BufferAttribute(sn, 3));
  if (su) skin.setAttribute('uv', new THREE.BufferAttribute(su, 2));
  skin.setIndex(new THREE.BufferAttribute(new Uint32Array(tTot), 1));
  skin.computeBoundingSphere();
  skin.computeBoundingBox();
  const skinMesh = new THREE.Mesh(skin, outer.material as THREE.Material);
  skinMesh.name = 'shellSkin:paint';
  skinMesh.castShadow = outer.castShadow;
  skinMesh.receiveShadow = outer.receiveShadow;
  skinMesh.renderOrder = outer.renderOrder;
  skinMesh.matrixAutoUpdate = false;
  skinMesh.matrix.identity();
  skinMesh.frustumCulled = true;
  group.add(skinMesh);
  let skinLiner: THREE.Mesh | null = null;

  // ---- the inside face of every panel ------------------------------------------------
  // PASS 14: the INTACT shell's inside face is one draw on the merged skin (the same geometry as
  // the paint, BackSide — see the skin build above); a panel that has been hit still draws its own
  // inside face off its own geometry, which is what this block's reasoning is about.
  // THE BUG THIS FIXES: a torn-off panel was only a hole from OUTSIDE. The body carries a second
  // surface — the fibreglass liner, coincident with the paint and facing the other way — and it
  // was never touched, so a camera inside the body cavity saw an opaque sheet across the opening
  // (measured: the roof at stage `gone`, camera inside the cab, opened straight onto the liner;
  // hiding ONLY the liner mesh in the same frame made the stadium visible). It cannot be cut
  // alongside the panel either: it is one merged mesh of its own with a different tessellation,
  // and a cut that is right for the paint is wrong for the liner everywhere they disagree.
  //
  // So each panel draws its own inside face: the panel's OWN GEOMETRY — the very same
  // BufferGeometry object, so every refine, slit, hole and the tear-off are one set of triangles —
  // through a BackSide clone of the liner material. three negates the normal for FLIP_SIDED, so it
  // shades exactly like the inward-facing liner it replaces, the two sides never cover the same
  // pixel (a triangle is front-facing or back-facing, never both), and being a CHILD of the panel
  // mesh it hinges, tears off and tumbles with the panel as a debris piece that finally has two
  // faces. No geometry is copied, no vertex data is added, and there is nothing to keep in step.
  let linerMat: THREE.Material | null = null;
  if (inner) {
    linerMat = (inner.material as THREE.Material).clone();
    (linerMat as any).side = THREE.BackSide;
    (linerMat as any).name = `${(inner.material as any).name || 'liner'}:panel`;
    // The inside face of the intact shell: the very same skin geometry drawn from the other side,
    // so it is ONE draw for all eight panels (it was eight). A triangle is front-facing or
    // back-facing and never both, so the paint and the liner never cover the same pixel; and a
    // damaged panel draws its own inside face off its own geometry (ensurePanelMesh), which is what
    // keeps a hole open from the cab as well as from the stands.
    skinLiner = new THREE.Mesh(skin, linerMat);
    skinLiner.name = 'shellSkin:liner';
    // the same triangles as the painted face: a second depth-pass draw would land in exactly the
    // same texels, so it buys nothing
    skinLiner.castShadow = false;
    skinLiner.receiveShadow = outer.receiveShadow;
    skinLiner.renderOrder = inner.renderOrder;
    skinLiner.matrixAutoUpdate = false;
    skinLiner.matrix.identity();
    skinLiner.frustumCulled = true;
    group.add(skinLiner);
  }

  // The merged liner comes out of the tree: it is intact everywhere by definition, so leaving it
  // in is leaving an opaque sheet over every hole. The mesh is kept (its geometry is shared) so
  // teardown can put the body back exactly as it was.
  let srcLiner: THREE.Mesh | null = null;
  let srcLinerParent: THREE.Object3D | null = null;
  if (inner && linerMat) {
    srcLiner = inner;
    srcLinerParent = inner.parent;
    inner.removeFromParent();
  }

  // The merged outer mesh comes out of the tree: its triangles live on in the eight panels.
  // The mesh and its geometry are kept (the geometry is a prototype-shared one in src/trucks.ts)
  // so a teardown can put the body back exactly as it was.
  outer.removeFromParent();

  const shell: Shell = {
    body, root: root ?? null, parent, M, Minv: new THREE.Matrix4().copy(M).invert(), unit: 1 / sc.x,
    srcMesh: outer, srcParent: parent, srcLiner, srcLinerParent, linerMat, group,
    skin, skinMesh, skinLiner,
    material: outer.material as THREE.Material,
    skinCast: outer.castShadow, skinReceive: outer.receiveShadow,
    skinOrder: outer.renderOrder, linerOrder: inner ? inner.renderOrder : 0,
    panels, debris: [],
    groundY: 0,
    gs: new Float32Array(SHELL.groundSamples * 3), gsN: 0, gsI: 0, gsX: 1e9, gsZ: 1e9,
    prevVy: 0, prevLat: 0, prevFwd: 0,
    rootX: 0, rootY: 0, rootZ: 0,
    vx: 0, vy: 0, vz: 0,
    hasRootPos: false,
    rng: 0x1b873593,
    events: { roofHits: 0, sideHits: 0, impacts: 0, noseHits: 0, breaks: 0 },
    hidden: false,
    buildMs: t0 ? Math.round((performance.now() - t0) * 10) / 10 : 0,
  };
  if (slot === 'peer') peerCur = shell; else cur = shell;
  refreshSkinIndex(shell);
  return true;
}

/** Undo a panelised shell: put the merged mesh back and drop every piece of debris. */
function teardown(sh: Shell): void {
  for (let i = sh.debris.length - 1; i >= 0; i--) returnMesh(sh, i);
  sh.debris.length = 0;
  for (const p of sh.panels) {
    p.crackGeom?.dispose();
    p.crackGeom = null;
    if (p.liner) { p.liner.removeFromParent(); p.liner = null; }
    if (p.mesh) p.mesh.removeFromParent();
    p.geom?.dispose();                    // an intact panel has no mesh now — its geometry is still ours
    p.mesh = null;
    p.geom = null;
    p.skinIdx = null;
  }
  sh.skinMesh?.removeFromParent();
  sh.skinLiner?.removeFromParent();
  sh.skin?.dispose();
  sh.skin = null;
  sh.skinMesh = null;
  sh.skinLiner = null;
  sh.group.removeFromParent();
  // the merged liner goes back first (the panelised inside faces were its stand-in), then the
  // merged outer mesh, so a body that outlives its shell (a garage preview clone, the AI truck, a
  // failed swap) is whole again
  if (sh.srcLiner && sh.srcLinerParent && sh.srcLiner.parent !== sh.srcLinerParent) {
    sh.srcLinerParent.add(sh.srcLiner);
    sh.srcLiner.visible = true;
  }
  if (sh.linerMat) { sh.linerMat.dispose(); sh.linerMat = null; }
  sh.srcLiner = null;
  sh.srcLinerParent = null;
  if (sh.srcMesh.parent !== sh.srcParent) sh.srcParent.add(sh.srcMesh);
  sh.srcMesh.matrixAutoUpdate = false;
  sh.srcMesh.matrix.identity();
  sh.srcMesh.visible = true;
  if (cur === sh) cur = null;
  if (peerCur === sh) peerCur = null;
}

/** Called by src/heroModel.ts when a body is taken off the truck. */
export function detachShell(body?: THREE.Object3D | null): void {
  // the peer's shell goes with ITS body (a ghost body swap in heroModel, a re-arm, a teardown)
  if (peerCur && (!body || peerCur.body === body)) teardown(peerCur);
  const sh = cur;
  if (!sh) return;
  if (body && sh.body !== body) return;
  teardown(sh);
}

/** Drop the PEER's shell (netplay: a fresh ghost body, a new round, a match exit). */
export function detachPeerShell(body?: THREE.Object3D | null): void {
  const sh = peerCur;
  if (!sh) return;
  if (body && sh.body !== body) return;
  teardown(sh);
}

/**
 * Put ONE panel back to the shape the GLB authored — the per-panel half of REPAIR SHELL.
 *
 * This is what lets a replay scrub BACKWARDS. `setStage()` only ever moves a panel FORWARD (it is
 * the live damage path and it is monotonic by design, see peerShellApply), so rewinding a panel
 * means restoring it to pristine and rebuilding the recorded stage from there. Everything the
 * panel's construction touched is undone here and nothing else: its debris piece (if it had torn
 * off) comes back into the shell group and is spliced out of `debris`, its own mesh goes away so
 * the merged intact skin draws it again, the crack web geometry is disposed (a rebuilt panel
 * builds its own), every buckle is undone from the panel's own undo list, and its triangle index
 * is put back together from `full`. `sh.events` is untouched — the event counters describe the
 * RUN, not the panel.
 *
 * The refined vertex arrays are kept (refinePanel is idempotent: a panel that is already below the
 * target triangle area returns immediately), so a rebuild after a rewind is the same work the
 * live run did once, not more.
 */
function restorePanel(sh: Shell, p: Panel): void {
  for (let i = sh.debris.length - 1; i >= 0; i--) {
    if (sh.debris[i].panel === p) returnMesh(sh, i);
  }
  p.wear = 0;
  p.stage = 0;
  p.webs = 0;
  p.cut = 0;
  p.cutArea = 0;
  p.pendingT = 0;
  p.flapT = 0;
  if (p.crackMesh) { p.crackMesh.removeFromParent(); p.crackMesh = null; }
  if (p.crackGeom) { p.crackGeom.dispose(); p.crackGeom = null; }
  dropPanelMesh(sh, p);                   // intact again: the merged skin draws it
  if (p.dentUndo.length) {
    for (const u of p.dentUndo) {
      const i = u.i * 3;
      if (p.pos) { p.pos[i] = u.x; p.pos[i + 1] = u.y; p.pos[i + 2] = u.z; }
      if (p.nor) { p.nor[i] = u.nx; p.nor[i + 1] = u.ny; p.nor[i + 2] = u.nz; }
      if (p.hpos) { p.hpos[i] = u.hx; p.hpos[i + 1] = u.hy; p.hpos[i + 2] = u.hz; }
    }
    p.dentUndo.length = 0;
    p.hver++;                             // the metric array moved back: re-quantise
    if (p.geom) {
      p.geom.getAttribute('position').needsUpdate = true;
      p.geom.getAttribute('normal').needsUpdate = true;
    }
  }
  if (p.geom && p.full) {
    p.keep = new Uint32Array(p.full);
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

/** Put every panel back on the truck: the garage's REPAIR SHELL, and a fresh run / reset. */
export function repairShell(): boolean {
  const sh = cur;
  if (!sh) return false;
  // every piece on the dirt comes back to the truck first (its mesh re-parents into the shell
  // group with its own triangle index restored below)
  for (let i = sh.debris.length - 1; i >= 0; i--) returnMesh(sh, i);
  for (const p of sh.panels) restorePanel(sh, p);
  sh.events.roofHits = 0;
  sh.events.sideHits = 0;
  sh.events.impacts = 0;
  sh.events.noseHits = 0;
  sh.events.breaks = 0;
  sh.prevVy = 0; sh.prevLat = 0; sh.prevFwd = 0;
  refreshSkinIndex(sh);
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
      if (n > 0) {
        sh.groundY = y - sum / n - TRUCK.wheelRadius;
        sampleGround(sh, x, z, sh.groundY);
      }
    }
  }

  stepDebris(sh, dt);
  if (sh.panels.length) driveShell(sh, s, dt);
}

// ------------------------------------------------------------------ readback ----

/** The shell's state for the HUD / the damage readout / the probes. */
/** The PEER's shell state (what the watcher is drawing for the other player's truck). */
export function peerShellState(): ShellState | null { return stateOf(peerCur); }

/** Is a peer shell mounted right now (netplay's attach check)? */
export function peerShellAttached(): THREE.Object3D | null { return peerCur ? peerCur.body : null; }

export function shellState(): ShellState | null { return stateOf(cur); }

function stateOf(sh: Shell | null): ShellState | null {
  if (!sh) return null;
  const panels: ShellPanelState[] = [];
  let worst = 0, cracked = 0, holed = 0, hanging = 0, gone = 0, draws = 0, tris = 0;
  for (const p of sh.panels) {
    if (p.wear > worst) worst = p.wear;
    if (p.stage >= 1 && p.stage < 2) cracked++;
    if (p.stage >= 2 && p.stage < 3) holed++;
    if (p.stage === 3) hanging++;
    if (p.stage >= 4) gone++;
    // a parked mesh (a recycled piece, a torn-off panel) is not drawn; a live panel is two draws
    // (the painted face and its inside face, which share one geometry)
    const live = p.mesh && p.mesh.parent && p.mesh.visible ? 1 : 0;
    draws += live + (p.liner && live ? 1 : 0) + (p.crackMesh ? 1 : 0);
    tris += Math.max(0, p.tris - p.cut);
    panels.push({
      id: p.id,
      stage: p.stage,
      stageName: STAGES[Math.min(p.stage, 4)],
      wear: Math.round(p.wear * 1000) / 1000,
      webs: p.webs,
      tris: Math.max(0, p.tris - p.cut),
      cut: p.cut,
      cutArea: Math.round(p.cutArea * 10000) / 10000,
    });
  }
  // the merged skin: paint + its inside face (one draw each, one geometry between them)
  const skinLive = sh.skinMesh && sh.skinMesh.parent && sh.skinMesh.visible ? 1 : 0;
  draws += skinLive + (sh.skinLiner && skinLive ? 1 : 0);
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
/** The PEER's live debris list (the same readback, for the ghost's shell). */
export function peerShellDebrisState(): DebrisStateV[] { return debrisOf(peerCur); }

export function shellDebrisState(): DebrisStateV[] { return debrisOf(cur); }

function debrisOf(sh: Shell | null): DebrisStateV[] {
  if (!sh) return [];
  return sh.debris.map((d) => {
    const gy = groundUnder(sh, d.group.position.x, d.group.position.z);
    const ax = d.panel.flatAxis ? _v1.copy(d.panel.flatAxis).applyQuaternion(d.group.quaternion) : _v1.set(0, 1, 0);
    return {
      panel: d.panel.id,
      x: Math.round(d.group.position.x * 100) / 100,
      y: Math.round(d.group.position.y * 100) / 100,
      z: Math.round(d.group.position.z * 100) / 100,
      restY: Math.round(d.settleY * 100) / 100,
      flat: Math.round(ax.y * 1000) / 1000,
      ground: Math.round(gy * 1000) / 1000,
      above: Math.round((d.group.position.y - gy) * 1000) / 1000,
      settled: d.settled,
      age: Math.round(d.age * 100) / 100,
      // the piece's own orientation: the world pose a watcher needs to draw the panel where the
      // runner's device dropped it (src/netplay.ts `ws/deb`)
      qx: Math.round(d.group.quaternion.x * 1000) / 1000,
      qy: Math.round(d.group.quaternion.y * 1000) / 1000,
      qz: Math.round(d.group.quaternion.z * 1000) / 1000,
      qw: Math.round(d.group.quaternion.w * 1000) / 1000,
    };
  });
}

export interface DebrisStateV {
  panel: PanelId; x: number; y: number; z: number; restY: number; flat: number;
  ground: number; above: number; settled: boolean; age: number;
  qx: number; qy: number; qz: number; qw: number;
}

// -------------------------------------------------------------- peer shell sync (netplay) ----

/** One panel byte on the wire: stage (0..4) in the high nibble, wear in the low one. */
export function peerPanelByte(stage: number, wear: number): number {
  const st = Math.max(0, Math.min(4, Math.round(stage)));
  const w = Math.max(0, Math.min(1, Number.isFinite(wear) ? wear : 0));
  return st * 16 + Math.round(w * 15);
}

/**
 * Apply the peer's SYNCED panel state to its shell (src/netplay.ts `ws/snap`).
 *
 * `bytes` = the 8 panel bytes in PANEL_IDS order. The sender's STAGE is authoritative and only
 * ever moves forward (setStage is monotonic), so a dropped or reordered snapshot costs nothing
 * and a stale one cannot put a panel back on the truck. The geometry work is the game's own
 * setStage() path — crack, hole, hinge, tear off — i.e. exactly what the other device did.
 * Returns the number of panels that moved a stage.
 */
export function peerShellApply(bytes: ArrayLike<number>): number {
  const sh = peerCur;
  if (!sh) return 0;
  let moved = 0;
  for (let i = 0; i < PANEL_IDS.length; i++) {
    const b = Number(bytes[i]);
    if (!Number.isFinite(b)) continue;
    const p = panelById(sh, PANEL_IDS[i]);
    if (!p) continue;
    const stage = Math.max(0, Math.min(4, Math.floor(b / 16)));
    const wear = Math.max(0, Math.min(1, (b % 16) / 15));
    if (wear > p.wear) p.wear = wear;
    if (stage > p.stage) { setStage(sh, p, stage); moved++; }
  }
  return moved;
}

/**
 * Put a debris piece where the PEER's device has it (`ws/deb`): the panel has torn off there, so
 * tear the same panel here (the same setStage path, the same mesh) and then place the piece at
 * the synced WORLD pose, at rest. Returns false while there is no peer shell.
 */
export function peerDebrisApply(panel: PanelId | number, x: number, y: number, z: number,
  qx: number, qy: number, qz: number, qw: number, settled: boolean): boolean {
  const sh = peerCur;
  if (!sh) return false;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  const id = typeof panel === 'number' ? PANEL_IDS[panel] : panel;
  const p = panelById(sh, id);
  if (!p) return false;
  if (p.stage < 4) setStage(sh, p, 4);          // the piece IS the panel: it must be torn off
  let d: Debris | null = null;
  for (const k of sh.debris) if (k.panel === p) { d = k; break; }
  if (!d) return false;
  d.group.position.set(x, y, z);
  if (Number.isFinite(qx) && Number.isFinite(qy) && Number.isFinite(qz) && Number.isFinite(qw)) {
    d.group.quaternion.set(qx, qy, qz, qw);
    if (d.group.quaternion.lengthSq() > 1e-6) d.group.quaternion.normalize();
  }
  d.vx = 0; d.vy = 0; d.vz = 0; d.wx = 0; d.wy = 0; d.wz = 0;
  d.settleY = y;
  d.settled = !!settled;
  return true;
}

// -------------------------------------------------------------- replay (src/fx.ts) ----

/**
 * RECORD: the local shell's 8 panel bytes at this instant (`stage * 16 + round(wear * 15)`,
 * `PANEL_IDS` order) — the same packing netplay streams to the peer. No allocation, eight integer
 * writes: this is what src/main.ts calls once per fixed step next to `replay.push()`.
 * Returns false when no panelised shell is mounted (nothing to record — the bytes stay 0).
 */
export function shellPanelBytes(out: { [i: number]: number }): boolean {
  const sh = cur;
  if (!sh) return false;
  for (let i = 0; i < PANEL_IDS.length; i++) {
    const p = panelById(sh, PANEL_IDS[i]);
    out[i] = p ? peerPanelByte(p.stage, p.wear) : 0;
  }
  return true;
}

/**
 * RECORD: one snapshot of the loose debris pieces, 8 slots × 9 floats in `PANEL_IDS` order:
 *   [valid, x, y, z, qx, qy, qz, qw, settled]
 * No allocation (the caller owns `out`); returns how many pieces are loose. `src/main.ts` hands
 * each valid slot to `Replay.pushDebris()`, which decides whether this frame needs a sample.
 */
export function shellDebrisSnapshot(out: Float32Array): number {
  const sh = cur;
  if (!sh) return 0;
  for (let i = 0; i < PANEL_IDS.length; i++) out[i * 9] = 0;
  let n = 0;
  for (const d of sh.debris) {
    let slot = -1;
    for (let i = 0; i < PANEL_IDS.length; i++) if (PANEL_IDS[i] === d.panel.id) { slot = i; break; }
    if (slot < 0) continue;
    const o = slot * 9;
    out[o] = 1;
    out[o + 1] = d.group.position.x;
    out[o + 2] = d.group.position.y;
    out[o + 3] = d.group.position.z;
    out[o + 4] = d.group.quaternion.x;
    out[o + 5] = d.group.quaternion.y;
    out[o + 6] = d.group.quaternion.z;
    out[o + 7] = d.group.quaternion.w;
    out[o + 8] = d.settled ? 1 : 0;
    n++;
  }
  return n;
}

/**
 * A deterministic RNG seed for a REPLAYED stage crossing.
 *
 * The live run's tear geometry comes out of the shell's running `rng`, so re-staging the same panel
 * later would give a different crack web, a different slit pattern and a different cut area — the
 * replay would show a body that never existed. Reseeding per (panel, stage) means a panel at a
 * given stage is built IDENTICALLY every time: playing forward, scrubbed back and re-entered, or
 * rebuilt from pristine after a rewind all land on the same mesh.
 *
 * What it cannot do is reproduce the EXACT web the live run drew (that RNG state is not in the
 * recording): the recorded STAGE and WEAR are exact, the crack pattern is the same seed every time
 * but not the same one the live run happened to draw.
 */
function replaySeed(panelIdx: number, stage: number): number {
  let h = (0x9e3779b1 ^ Math.imul(panelIdx + 1, 0x85ebca6b) ^ Math.imul(stage + 1, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x2545f491) >>> 0; h ^= h >>> 13;
  return h || 1;
}

/**
 * APPLY THE REPLAYED BODY STATE TO THE LOCAL SHELL — EXACT, IN BOTH DIRECTIONS.
 *
 * The peer path (`peerShellApply`) is monotonic on purpose: a stale snapshot must never put a
 * panel back on a truck. A REPLAY is the opposite problem — the playhead can jump anywhere, so the
 * body has to be the body that was there at time t, backwards included. So this one:
 *
 *   stage > current   → `setStage()` (the live path: crack, hole, hinge, tear off)
 *   stage < current   → restore the panel to pristine (`restorePanel`) and rebuild the recorded
 *                        stage from there, which is the ONLY way back: setStage cannot undo a cut
 *   stage == current  → no geometry work at all — just the recorded wear, exactly
 *
 * WEAR IS SET EXACTLY (not raised). STAGE is exact. The three things that are NOT identical to
 * the live run: the crack/slit pattern comes from a deterministic per-(panel,stage) seed (same
 * every time, not the live run's), the hanging panel (stage 3) is posed at its hinge's rest angle
 * rather than mid-flap, and the cut AREA is whatever the seeded geometry produces (the recording
 * carries stage + wear only).
 *
 * Cost: nothing at all while the state holds; the same geometry work the live run did when a stage
 * is crossed forward; on a backward jump, one restore (index + dent undo, no geometry) plus the
 * rebuild up to the recorded stage. Nothing is allocated per call except inside the geometry
 * builders that only run on a change.
 */
export function replayShellApply(panels: ArrayLike<number>): number {
  const sh = cur;
  if (!sh) return 0;
  let moved = 0;
  let dirty = false;
  for (let i = 0; i < PANEL_IDS.length; i++) {
    const b = Number(panels[i]);
    if (!Number.isFinite(b)) continue;
    const id = PANEL_IDS[i];
    const p = panelById(sh, id);
    if (!p) continue;
    const stage = Math.max(0, Math.min(4, Math.floor(b / 16)));
    const wear = Math.max(0, Math.min(1, (b % 16) / 15));
    if (stage < p.stage) {
      restorePanel(sh, p);              // BACKWARD: back to pristine...
      dirty = true;
      moved++;
    }
    p.wear = wear;                      // EXACT, in both directions, gone panels included: the
                                        // live shell's wear is NOT forced to 1 when a panel tears
                                        // off (a hinged panel that lets go keeps its 0.90), and
                                        // overwriting it would make the replayed body read a wear
                                        // the run never had.
    if (stage > p.stage) {
      sh.rng = replaySeed(i, stage + 1); // ...or forward: the live path, seeded per (panel, stage)
      setStage(sh, p, stage);
      moved++;
    }
    // a panel that is hanging must stay frozen where the footage has it: neither the queued stage
    // clock nor the flap clock may fire if the live sim resumes after the replay
    p.pendingT = 0;
    if (p.stage === 3) p.flapT = -1;
  }
  if (dirty) refreshSkinIndex(sh);
  return moved;
}

/**
 * APPLY ONE REPLAYED DEBRIS POSE (exact set, never a simulation).
 *
 * The panel has to be torn off already (`stage 4`, which the same frame's panel bytes ask for, so
 * `replayShellApply` has just called setStage(4) → detachPanel); the piece is then placed at the
 * recorded world pose. Nothing integrates: the replay is a pure function of footage time, so a
 * scrub, a pause or a 0.25x replay all put the piece exactly where the recording has it.
 */
export function replayDebrisApply(slot: number, x: number, y: number, z: number,
  qx: number, qy: number, qz: number, qw: number, settled = false): boolean {
  const sh = cur;
  if (!sh) return false;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  const id = PANEL_IDS[slot | 0];
  if (!id) return false;
  const p = panelById(sh, id);
  if (!p) return false;
  if (p.stage < 4) setStage(sh, p, 4);            // the piece IS the panel
  let d: Debris | null = null;
  for (const k of sh.debris) if (k.panel === p) { d = k; break; }
  if (!d) return false;
  d.group.position.set(x, y, z);
  if (Number.isFinite(qx) && Number.isFinite(qy) && Number.isFinite(qz) && Number.isFinite(qw)) {
    d.group.quaternion.set(qx, qy, qz, qw);
    if (d.group.quaternion.lengthSq() > 1e-6) d.group.quaternion.normalize();
  }
  d.vx = 0; d.vy = 0; d.vz = 0; d.wx = 0; d.wy = 0; d.wz = 0;
  d.settleY = y;
  d.settled = !!settled;
  return true;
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
    /** Hand the shell the arena's dirt sampler: `__SHELL.setGround(terrainYAt)`. */
    setGround: (fn: ((x: number, z: number) => number) | null) => { setShellGround(fn); return true; },
    /** Dirt samples the shell has taken off the truck's own track. */
    groundSamples: () => (cur ? { n: cur.gsN, plane: Math.round(cur.groundY * 1000) / 1000 } : null),
    /** THE PEER'S SHELL (netplay's watcher side): state, debris, and which body it is on. */
    peer: () => ({
      attached: !!peerCur,
      body: peerCur ? String(((peerCur.body as any).userData ?? {}).truckId ?? '') : '',
      state: peerShellState(),
      debris: peerShellDebrisState(),
    }),
    /** The tunables. */
    SHELL,
    /** Why the last attach bailed ('' = it did not). */
    bail: () => lastBail,
    /** The tear RNG: `rng()` reads it, `rng(0x1b873593)` reseeds it so a probe can replay a tear
     *  and compare the geometry it produced to the last one down to the triangle count. */
    rng: (v?: number) => {
      if (!cur) return 0;
      if (v !== undefined) cur.rng = (v >>> 0) || 1;
      return cur.rng;
    },
    /** Per-tear profile: `prof(true)` starts collecting, `prof()` reads the ms per phase. */
    prof: (on?: boolean) => {
      if (on) { prof = {}; return null; }
      const r = prof;
      prof = null;
      return r;
    },
  };
}
