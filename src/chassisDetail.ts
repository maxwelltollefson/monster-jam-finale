import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Materials } from './assets';

/**
 * Exposed monster-truck chassis: chromoly tube frame + roll cage, nitrogen-charged coil-less
 * bypass shocks, 4-link suspension with solid axles, a blown big block, and the cockpit.
 *
 * Everything here is procedural (Catmull-Rom tube runs, lathes, instanced shock hardware) and is
 * authored in BODY SPACE — the same space `truck.root` lives in: +Z forward, +Y up, origin on the
 * suspension attach plane 1.39 m above the ground. Measured landmarks it is built around:
 *
 *   wheels        |x| 1.359, z ±1.524, hub y = -suspension length (-0.20 bump .. -1.02 droop)
 *   tyre inner    |x| 0.813  — nothing structural goes outboard of 0.78 near the wheels
 *   hero shell    underside y 0.41, interior hollow up to the roof at 2.05 (no floor pan), side
 *                 skins at |x| 0.61..0.86, lexan windscreen at z 0.85..1.03, y 1.50..1.79
 *   ground        y ~ -1.42 at ride height
 *
 * So the frame band is y -0.20 .. +0.40 (visible under the shell from every angle), the cage
 * continues up inside the shell behind the windscreen, and the shocks hang below the frame band
 * where the axle is.
 *
 * BUDGET: the static cage/frame/engine/cockpit is merged into five meshes (one per material) and
 * every moving part is an InstancedMesh whose matrices are written in place every frame: 10 draw
 * calls for the whole detail, no per-frame allocation, no geometry rebuilds.
 */

const INCH = 0.0254;

/** Tube radii (metres). 2.5" chromoly is 63.5 mm across. */
const TUBE_R = 0.032;
const TUBE_RADIAL = 8;

export interface ChassisOptions {
  /** Suspension limits and axle geometry, normally handed over from TRUCK. */
  suspMin?: number;
  suspMax?: number;
  track?: number;
  wheelbase?: number;
}

export interface ChassisTelemetry {
  /** Suspension length per wheel in INCHES (TruckTelemetry.suspIn), index 0..3 = FL, FR, BL, BR. */
  suspIn: number[];
  contact?: boolean[];
}

export interface ChassisStats {
  /** Named cage/frame nodes and the tube runs joining them. */
  nodes: number;
  edges: number;
  /** Triangles in the added geometry (instanced parts counted once per instance). */
  triangles: number;
  /** Draw calls the detail adds: one per material, instanced parts included. */
  drawCalls: number;
}

export interface ChassisDetail {
  group: THREE.Group;
  /** Drive the moving hardware from live telemetry. No allocation, no geometry rebuild. */
  update(telemetry: ChassisTelemetry, dt?: number, steer?: number): void;
  stats: ChassisStats;
}

// ------------------------------------------------------------------ helpers ----

const UP = new THREE.Vector3(0, 1, 0);
const ZAXIS = new THREE.Vector3(0, 0, 1);
const ONE = new THREE.Vector3(1, 1, 1);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();

/** Open-ended straight round tube between two points (the open ends are buried in the joint). */
function tube(a: THREE.Vector3, b: THREE.Vector3, r: number, radial = TUBE_RADIAL): THREE.BufferGeometry {
  const len = Math.max(1e-4, a.distanceTo(b));
  const g = new THREE.CylinderGeometry(r, r, len, radial, 1, true);
  _a.subVectors(b, a).multiplyScalar(1 / len);
  _q.setFromUnitVectors(UP, _a);
  _b.addVectors(a, b).multiplyScalar(0.5);
  g.applyMatrix4(_m.compose(_b, _q, ONE));
  return g;
}

/** Bent tube through a node list — chordal Catmull-Rom, so it never overshoots the nodes. */
function bentTube(pts: THREE.Vector3[], r: number, tubular = 14, radial: number = TUBE_RADIAL): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(pts, false, 'chordal');
  return new THREE.TubeGeometry(curve, tubular, r, radial, false);
}

/** Capped or open cylinder on an arbitrary axis (r1 at `a`, r2 at `b`). */
function cylAt(a: THREE.Vector3, b: THREE.Vector3, r1: number, r2: number, radial = 10, open = false): THREE.BufferGeometry {
  const len = Math.max(1e-4, a.distanceTo(b));
  const g = new THREE.CylinderGeometry(r1, r2, len, radial, 1, open);
  _a.subVectors(b, a).multiplyScalar(1 / len);
  _q.setFromUnitVectors(UP, _a);
  _b.addVectors(a, b).multiplyScalar(0.5);
  g.applyMatrix4(_m.compose(_b, _q, ONE));
  return g;
}

/** Y-axis cylinder segment: base at y0, top at y1. */
function yCyl(y0: number, y1: number, r0: number, r1: number, radial = 12, open = false, x = 0, z = 0): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r1, r0, y1 - y0, radial, 1, open);
  g.translate(x, (y0 + y1) / 2, z);
  return g;
}

/** Lathe about Y from [radius, height] profile points. */
function latheAt(profile: [number, number][], radial = 14, x = 0, y = 0, z = 0): THREE.BufferGeometry {
  const g = new THREE.LatheGeometry(profile.map(([r, h]) => new THREE.Vector2(r, h)), radial);
  g.translate(x, y, z);
  return g;
}

const _euler = new THREE.Euler();
function boxAt(
  w: number, h: number, d: number, cx: number, cy: number, cz: number,
  rx = 0, ry = 0, rz = 0,
): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rx || ry || rz) g.applyMatrix4(_m.makeRotationFromEuler(_euler.set(rx, ry, rz, 'XYZ')));
  g.translate(cx, cy, cz);
  return g;
}

function sphereAt(r: number, x: number, y: number, z: number, ws = 8, hs = 6): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(r, ws, hs);
  g.translate(x, y, z);
  return g;
}

/** Paint a geometry with a per-vertex colour so several metals can share one material. */
function paint(g: THREE.BufferGeometry, r: number, gr: number, b: number): THREE.BufferGeometry {
  const n = (g.attributes.position as THREE.BufferAttribute).count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = r; arr[i * 3 + 1] = gr; arr[i * 3 + 2] = b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

/** Merge a part list into one BufferGeometry and release the parts. */
function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false) as THREE.BufferGeometry;
  for (const p of parts) p.dispose();
  parts.length = 0;
  return g;
}

/** Triangles a geometry will draw, times its instance count. */
function triCount(g: THREE.BufferGeometry, instances = 1): number {
  const n = g.index ? g.index.count : (g.attributes.position as THREE.BufferAttribute).count;
  return Math.round((n / 3) * instances);
}

// ------------------------------------------------------------------- build ----

export function buildChassisDetail(mats: Materials, opts: ChassisOptions = {}): ChassisDetail {
  const suspMin = opts.suspMin ?? 0.20;
  const suspMax = opts.suspMax ?? 1.02;
  const track = opts.track ?? 2.7178;
  const wheelbase = opts.wheelbase ?? 3.048;
  const HALF_TRACK = track / 2;
  const HALF_BASE = wheelbase / 2;
  const Z_AXLE_F = HALF_BASE;
  const Z_AXLE_R = -HALF_BASE;

  // ---- materials -------------------------------------------------------------------------
  // Satin black painted chromoly and the bright hardware come from the truck's own material
  // set; the detail adds only what the palette does not already have.
  const matFrame = mats.frame;
  const matRubber = mats.rubber;
  // Brushed steel for the links, headers and small hardware. The scene's HDRI is a green-tinted
  // stadium sky, so a mirror-chrome rod picks up a mint cast; at metalness 0.55 the steel reads
  // as steel and only the shock shafts stay genuinely polished.
  const matChrome = new THREE.MeshStandardMaterial({
    color: 0x9aa1a9, metalness: 0.55, roughness: 0.3, envMapIntensity: 0.9,
  });
  /** Polished piston rods: the one place a real truck is mirror-bright. */
  const matShaft = new THREE.MeshStandardMaterial({
    color: 0xe8edf4, metalness: 1.0, roughness: 0.12, envMapIntensity: 1.6,
  });
  const matShock = new THREE.MeshStandardMaterial({
    color: 0x8b929c, metalness: 0.55, roughness: 0.4, envMapIntensity: 0.9,
  });
  const matAlu = new THREE.MeshStandardMaterial({
    color: 0x9aa1aa, metalness: 0.5, roughness: 0.5, envMapIntensity: 0.85,
  });
  const matRed = new THREE.MeshStandardMaterial({
    color: 0xb0160f, metalness: 0.35, roughness: 0.38, envMapIntensity: 1.2,
  });
  /** Anodised reservoir canisters: the colour comes from the instance, blue front / red rear. */
  const matAnod = new THREE.MeshStandardMaterial({
    color: 0xffffff, metalness: 0.9, roughness: 0.22, envMapIntensity: 1.9,
  });
  /** Axle assemblies: one material, per-vertex colour separates the beam from the polished diff. */
  const matAxle = new THREE.MeshStandardMaterial({
    color: 0xffffff, metalness: 0.78, roughness: 0.4, envMapIntensity: 1.4, vertexColors: true,
  });

  const group = new THREE.Group();
  group.name = 'chassisDetail';

  // geometry bins, merged one mesh per material at the end
  const binFrame: THREE.BufferGeometry[] = [];
  const binAlu: THREE.BufferGeometry[] = [];
  const binChrome: THREE.BufferGeometry[] = [];
  const binRubber: THREE.BufferGeometry[] = [];
  const binRed: THREE.BufferGeometry[] = [];

  // ============================================================ 1. node / edge table ----
  //
  // The cage is a real triangulated space frame: ~90 named nodes in body space and a table of
  // tube runs between them. Side nodes are declared once at +X and mirrored to -X, so the two
  // halves cannot drift apart. `low#`..`belt#` are the two rails, `hoop*` the main hoop, and so
  // on; every run is a welded tube.

  const nodes = new Map<string, THREE.Vector3>();
  const def = (name: string, x: number, y: number, z: number): void => {
    nodes.set(name, new THREE.Vector3(x, y, z));
  };
  const defSide = (name: string, x: number, y: number, z: number): void => {
    nodes.set(name + '.L', new THREE.Vector3(x, y, z));
    nodes.set(name + '.R', new THREE.Vector3(-x, y, z));
  };
  const at = (name: string): THREE.Vector3 => {
    const v = nodes.get(name);
    if (!v) throw new Error(`chassisDetail: unknown cage node ${name}`);
    return v;
  };

  // --- key planes -------------------------------------------------------------------------
  const RAIL_X = 0.60;      // lower rail half width
  const RAIL_Y = -0.12;     // lower rail height: 1.30 m above the ground, 0.47 m over the axle
  const BELT_X = 0.56;      // upper (beltline) rail — the shell floor sits 0.11 m above it
  const BELT_Y = 0.30;
  const SHELL_Y = 0.41;     // underside of the hero shell: the frame must stay below this
  const TOWER_X = 0.50;
  const TOWER_Y = 0.48;     // shock tower top: the shock eyes hang just under it
  const CAGE_W = 0.47;      // roof hoop half width
  const ROOF_Y = 1.58;

  // --- longitudinal stations --------------------------------------------------------------
  // Station 8 and 2 are the axle centre lines (wheelbase / 2 = 1.524 m).
  const STATIONS = [-2.30, -2.05, -HALF_BASE, -1.05, -0.55, -0.05, 0.35, 0.90, HALF_BASE, 1.80, 2.05, 2.30];
  const S_LAST = STATIONS.length - 1;
  STATIONS.forEach((z, k) => {
    const bumper = k === 0 || k === S_LAST;             // nose / tail kick up above the rail
    defSide(`low${k}`, RAIL_X, bumper ? -0.02 : RAIL_Y, z);
    if (!bumper) defSide(`belt${k}`, BELT_X, BELT_Y, z);
  });
  /** Station index of a z position (the truss is built on these). */
  const stationAt = (z: number): number => STATIONS.findIndex((s) => Math.abs(s - z) < 1e-3);

  const K_TOWER_F = stationAt(Z_AXLE_F);   // 8
  const K_TOWER_R = stationAt(Z_AXLE_R);   // 2
  const K_HOOP = stationAt(0.35);          // 6
  const K_DASH = stationAt(0.90);          // 7

  // --- shock towers: a hoop across the frame above each axle, plus a fore-aft eye bar -------
  defSide('towerF', TOWER_X, TOWER_Y, Z_AXLE_F);
  defSide('towerR', TOWER_X, TOWER_Y, Z_AXLE_R);
  def('towerFC', 0, TOWER_Y, Z_AXLE_F);
  def('towerRC', 0, TOWER_Y, Z_AXLE_R);
  // two shock eyes per corner, fore and aft of the axle centre line
  const EYE_Z = [-0.15, 0.15];
  for (let i = 0; i < EYE_Z.length; i++) {
    defSide(`eyeF${i}`, TOWER_X, TOWER_Y - 0.02, Z_AXLE_F + EYE_Z[i]);
    defSide(`eyeR${i}`, TOWER_X, TOWER_Y - 0.02, Z_AXLE_R + EYE_Z[i]);
  }

  // --- roll cage (inside the shell, seen through the lexan windscreen) --------------------
  defSide('hoopMid', 0.505, 1.02, 0.32);
  defSide('hoopTop', CAGE_W, ROOF_Y, 0.30);
  def('hoopTopC', 0, ROOF_Y + 0.04, 0.30);
  defSide('roofMid', 0.45, 1.55, 0.62);
  defSide('header', 0.42, 1.50, 0.90);
  def('headerC', 0, 1.50, 0.90);
  defSide('cowlTop', 0.50, 1.28, 0.93);
  def('cowlTopC', 0, 1.28, 0.93);
  defSide('cowlMid', 0.53, 0.78, 0.93);
  defSide('doorH1', 0.52, 0.96, 0.36);
  defSide('doorH2', 0.49, 0.96, 0.89);
  defSide('stayMid', 0.52, 0.96, -0.55);
  defSide('stayEnd', 0.55, BELT_Y, -1.05);
  // seat frame
  defSide('seatLo', 0.30, BELT_Y + 0.06, 0.52);
  defSide('seatUp', 0.30, 0.92, 0.30);

  // --- body mounts: short posts from the belt rail up to the shell floor ------------------
  const MOUNT_K = [2, 4, 6, 8, 10];
  MOUNT_K.forEach((k) => defSide(`mt${k}`, BELT_X, SHELL_Y, STATIONS[k]));

  // ---- edge table: [nodeA, nodeB] straight runs, and bent runs through several nodes ------
  const edges: [string, string][] = [];
  const run = (a: string, b: string): void => { edges.push([a, b]); };
  const runBoth = (a: string, b: string): void => {
    edges.push([a + '.L', b + '.L'], [a + '.R', b + '.R']);
  };

  // lower rails and belt rails, station to station
  for (let k = 0; k < S_LAST; k++) runBoth(`low${k}`, `low${k + 1}`);
  for (let k = 1; k < STATIONS.length - 2; k++) runBoth(`belt${k}`, `belt${k + 1}`);
  // vertical posts between the rails
  for (let k = 1; k <= STATIONS.length - 2; k++) runBoth(`low${k}`, `belt${k}`);
  // side truss: alternating diagonals make the frame read as a welded space frame
  for (let k = 1; k < STATIONS.length - 2; k++) {
    if (k % 2 === 1) runBoth(`low${k}`, `belt${k + 1}`);
    else runBoth(`belt${k}`, `low${k + 1}`);
  }
  // nose and tail kick-ups into the belt rail
  runBoth('low0', 'belt1');
  runBoth(`low${S_LAST}`, `belt${STATIONS.length - 2}`);
  // floor cross members and upper cross members
  for (let k = 1; k <= STATIONS.length - 2; k++) run(`low${k}.L`, `low${k}.R`);
  for (const k of [2, 5, 7, 9]) run(`belt${k}.L`, `belt${k}.R`);
  // floor X braces in the three centre bays
  for (const k of [2, 5, 7]) {
    run(`low${k}.L`, `low${k + 1}.R`);
    run(`low${k}.R`, `low${k + 1}.L`);
  }
  // shock tower hoops, their cross tubes and the fore-aft eye bars
  for (const t of ['towerF', 'towerR'] as const) {
    const k = t === 'towerF' ? K_TOWER_F : K_TOWER_R;
    runBoth(`low${k}`, t);
    run(`${t}.L`, `${t}C`);
    run(`${t}C`, `${t}.R`);
  }
  // tower back-stays into the belt rails (both sides of both towers)
  runBoth('belt7', 'towerF');
  runBoth('belt9', 'towerF');
  runBoth('belt1', 'towerR');
  runBoth('belt3', 'towerR');
  for (const s of ['.L', '.R']) {
    run(`eyeF0${s}`, `eyeF1${s}`);
    run(`eyeR0${s}`, `eyeR1${s}`);
  }
  // body mounts
  MOUNT_K.forEach((k) => runBoth(`belt${k}`, `mt${k}`));

  // ---- bent runs: the roll cage itself ---------------------------------------------------
  const bentRuns: string[][] = [
    // main hoop: rails -> shoulder -> roof -> across -> mirror
    [`belt${K_HOOP}.L`, 'hoopMid.L', 'hoopTop.L', 'hoopTopC', 'hoopTop.R', 'hoopMid.R', `belt${K_HOOP}.R`],
    // hoop X brace
    ['hoopMid.L', 'hoopTop.R'],
    ['hoopMid.R', 'hoopTop.L'],
    // harness bar across the hoop legs
    ['hoopMid.L', 'hoopMid.R'],
    // A pillars / roof rails into the windscreen header
    ['hoopTop.L', 'roofMid.L', 'header.L', 'headerC'],
    ['hoopTop.R', 'roofMid.R', 'header.R', 'headerC'],
    // roof X brace
    ['hoopTop.L', 'header.R'],
    ['hoopTop.R', 'header.L'],
    // A pillar legs down the cowl into the belt rail
    ['header.L', 'cowlTop.L', 'cowlMid.L', `belt${K_DASH}.L`],
    ['header.R', 'cowlTop.R', 'cowlMid.R', `belt${K_DASH}.R`],
    // door bars: an X plus a horizontal
    [`belt${K_HOOP}.L`, 'cowlTop.L'],
    ['hoopMid.L', 'cowlMid.L'],
    ['doorH1.L', 'doorH2.L'],
    [`belt${K_HOOP}.R`, 'cowlTop.R'],
    ['hoopMid.R', 'cowlMid.R'],
    ['doorH1.R', 'doorH2.R'],
    // dash bars
    ['cowlTop.L', 'cowlTopC', 'cowlTop.R'],
    ['cowlMid.L', 'cowlMid.R'],
    // rear down bars into the engine cradle
    ['hoopTop.L', 'stayMid.L', 'stayEnd.L'],
    ['hoopTop.R', 'stayMid.R', 'stayEnd.R'],
    // seat frame
    ['seatLo.L', 'seatUp.L', 'seatUp.R', 'seatLo.R'],
  ];

  // ---- build the tubes -------------------------------------------------------------------
  // Straight runs: one open cylinder each, 8 radial segments (a 2.5" tube reads round at 8).
  for (const [a, b] of edges) {
    binFrame.push(tube(at(a), at(b), TUBE_R, TUBE_RADIAL));
  }
  for (const nodeset of bentRuns) {
    const pts = nodeset.map(at);
    binFrame.push(bentTube(pts, TUBE_R, Math.max(8, pts.length * 3), TUBE_RADIAL));
  }

  // ---- gussets, tabs, brackets -----------------------------------------------------------
  // Link mounts: a tab pair at each frame-side 4-link eye, on both sides of both axles.
  const LINK_TABS: [number, number, number][] = [];
  for (const s of [1, -1]) {
    for (const z of [0.62, 0.80, -0.62, -0.80]) {
      LINK_TABS.push([s * 0.58, -0.10, z], [s * 0.56, 0.24, z]);
    }
  }
  for (const [x, y, z] of LINK_TABS) {
    binFrame.push(boxAt(0.07, 0.055, 0.09, x, y + 0.03, z));
  }
  // Shock tower gussets and the eye clevises.
  for (const s of [1, -1]) {
    for (const zc of [Z_AXLE_F, Z_AXLE_R]) {
      const k = zc > 0 ? K_TOWER_F : K_TOWER_R;
      // a small triangular plate at the tower foot
      binFrame.push(boxAt(0.055, 0.13, 0.30, s * (RAIL_X - 0.01), RAIL_Y + 0.04, STATIONS[k]));
    }
  }
  // Bump stop cans on the frame above the axle pads (the rubber cones live in the rubber bin).
  for (const s of [1, -1]) {
    for (const zc of [Z_AXLE_F, Z_AXLE_R]) {
      binFrame.push(yCyl(RAIL_Y - 0.06, RAIL_Y + 0.02, 0.055, 0.055, 10, false, s * 0.46, zc));
      binRubber.push(yCyl(RAIL_Y - 0.19, RAIL_Y - 0.05, 0.05, 0.036, 10, false, s * 0.46, zc));
    }
  }
  // Transfer case cradle, engine mounts, radiator mounts, fuel cell cradle.
  binFrame.push(boxAt(0.30, 0.05, 0.42, 0, -0.14, 0.12));                    // skid plate under the transfer case
  for (const s of [1, -1]) {
    binFrame.push(boxAt(0.07, 0.10, 0.09, s * 0.24, 0.06, 0.72));            // engine mount
    binFrame.push(boxAt(0.07, 0.10, 0.09, s * 0.24, 0.06, 1.20));
    binFrame.push(boxAt(0.05, 0.42, 0.06, s * 0.30, 0.02, 1.92));            // radiator support
  }
  binFrame.push(boxAt(0.92, 0.05, 0.06, 0, -0.10, 1.92));
  binFrame.push(boxAt(0.52, 0.32, 0.42, 0, 0.02, -0.72));                    // fuel cell cradle walls
  binFrame.push(boxAt(0.50, 0.06, 0.06, 0, 0.19, -0.72));

  // ============================================================ 2. engine bay ----
  //
  // Supercharged big block: block, heads, valve covers, ribbed blower, intake hat + scoop,
  // 4-into-1 headers per side, radiator and shroud, fuel cell, fire bottle, battery, lines.
  const EZ = 0.96;   // engine centre, under the cowl / front floor
  binAlu.push(boxAt(0.36, 0.26, 0.66, 0, 0.02, EZ));                          // block
  binAlu.push(boxAt(0.30, 0.11, 0.58, 0, 0.17, EZ));                          // valley
  binFrame.push(boxAt(0.26, 0.15, 0.50, 0, -0.19, EZ));                       // oil pan
  for (const s of [1, -1]) {
    binAlu.push(boxAt(0.15, 0.18, 0.62, s * 0.17, 0.25, EZ));                 // head
    binAlu.push(boxAt(0.13, 0.08, 0.56, s * 0.20, 0.37, EZ));                 // valve cover
    binChrome.push(boxAt(0.135, 0.018, 0.57, s * 0.20, 0.415, EZ));           // cover rail
  }
  // blower: ribbed case, lid, intake hat, bug-catcher scoop
  binAlu.push(boxAt(0.30, 0.15, 0.46, 0, 0.47, EZ));
  for (let i = 0; i < 6; i++) binAlu.push(boxAt(0.315, 0.145, 0.028, 0, 0.47, EZ - 0.19 + i * 0.076));
  binChrome.push(boxAt(0.345, 0.045, 0.50, 0, 0.565, EZ));                    // blower lid
  binChrome.push(latheAt([[0.05, 0], [0.14, 0.025], [0.155, 0.075], [0.14, 0.10]], 14, 0, 0.585, EZ));
  binChrome.push(yCyl(0.68, 0.80, 0.13, 0.15, 14, false, 0, EZ));             // scoop throats
  binChrome.push(boxAt(0.30, 0.03, 0.10, 0, 0.735, EZ + 0.13));               // scoop lip
  binFrame.push(boxAt(0.36, 0.02, 0.02, 0, 0.70, EZ - 0.10));                 // scoop brace

  // headers: four curved primaries a side sweeping down and back into a collector
  for (const s of [1, -1]) {
    for (let k = 0; k < 4; k++) {
      const z0 = EZ - 0.24 + k * 0.16;
      binChrome.push(bentTube([
        new THREE.Vector3(s * 0.20, 0.34, z0),
        new THREE.Vector3(s * 0.33, 0.33, z0 - 0.03),
        new THREE.Vector3(s * 0.45, 0.19, z0 - 0.11),
        new THREE.Vector3(s * 0.49, 0.00, z0 - 0.21),
        new THREE.Vector3(s * 0.45, -0.16, z0 - 0.31),
      ], 0.030, 10, 8));
    }
    // collector cone and tail pipe back under the frame
    binChrome.push(cylAt(
      new THREE.Vector3(s * 0.45, -0.14, EZ - 0.60),
      new THREE.Vector3(s * 0.41, -0.30, EZ - 0.95), 0.058, 0.045, 12));
    binChrome.push(cylAt(
      new THREE.Vector3(s * 0.41, -0.30, EZ - 0.95),
      new THREE.Vector3(s * 0.36, -0.34, EZ - 1.45), 0.045, 0.042, 10));
  }

  // radiator + fan shroud + fan
  binAlu.push(boxAt(0.46, 0.40, 0.07, 0, 0.06, 1.95));
  binChrome.push(boxAt(0.44, 0.36, 0.02, 0, 0.06, 1.995));                    // core face
  // shroud: a ring revolved about Z, parked behind the radiator
  const shroud = new THREE.CylinderGeometry(0.21, 0.21, 0.12, 16, 1, true);
  shroud.rotateX(Math.PI / 2);
  binAlu.push(shroud.translate(0, 0.06, 1.86));
  // fan: hub + six blades
  binChrome.push(cylAt(
    new THREE.Vector3(0, 0.06, 1.80), new THREE.Vector3(0, 0.06, 1.90), 0.055, 0.045, 10));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    binFrame.push(boxAt(0.16, 0.055, 0.012, Math.cos(a) * 0.11, 0.06 + Math.sin(a) * 0.11, 1.85, 0, 0, a));
  }

  // fuel cell + straps + filler
  binAlu.push(boxAt(0.42, 0.26, 0.34, 0, 0.03, -0.72));
  binFrame.push(boxAt(0.44, 0.03, 0.36, 0, 0.16, -0.72));
  binFrame.push(boxAt(0.44, 0.03, 0.36, 0, -0.10, -0.72));
  binChrome.push(yCyl(0.16, 0.22, 0.045, 0.045, 10, false, 0.12, -0.72));

  // fire extinguisher: red bottle clamped to the cage beside the seat, nozzle up, hose down
  const BOTTLE_X = 0.34, BOTTLE_Y = 0.10, BOTTLE_Z0 = 0.18, BOTTLE_Z1 = 0.50;
  binRed.push(cylAt(
    new THREE.Vector3(BOTTLE_X, BOTTLE_Y, BOTTLE_Z0), new THREE.Vector3(BOTTLE_X, BOTTLE_Y, BOTTLE_Z1),
    0.058, 0.058, 12));
  // valve head + nozzle pointing forward
  binChrome.push(cylAt(
    new THREE.Vector3(BOTTLE_X, BOTTLE_Y, BOTTLE_Z1),
    new THREE.Vector3(BOTTLE_X, BOTTLE_Y + 0.06, BOTTLE_Z1 + 0.02), 0.022, 0.018, 8));
  binChrome.push(cylAt(
    new THREE.Vector3(BOTTLE_X, BOTTLE_Y + 0.05, BOTTLE_Z1 + 0.02),
    new THREE.Vector3(BOTTLE_X, BOTTLE_Y + 0.05, BOTTLE_Z1 + 0.13), 0.014, 0.011, 8));
  // two clamp bands around the bottle (tube rings, revolved about Z)
  for (const bz of [BOTTLE_Z0 + 0.07, BOTTLE_Z1 - 0.07]) {
    const band = new THREE.CylinderGeometry(0.063, 0.063, 0.035, 14, 1, true);
    band.rotateX(Math.PI / 2);
    binFrame.push(band.translate(BOTTLE_X, BOTTLE_Y, bz));
    binFrame.push(boxAt(0.05, 0.10, 0.035, BOTTLE_X - 0.075, BOTTLE_Y, bz));
  }
  // discharge hose stub
  binRubber.push(cylAt(
    new THREE.Vector3(BOTTLE_X, BOTTLE_Y - 0.04, BOTTLE_Z1),
    new THREE.Vector3(BOTTLE_X - 0.04, BOTTLE_Y - 0.16, BOTTLE_Z1 + 0.06), 0.012, 0.012, 6));

  // battery + cables
  binRubber.push(boxAt(0.22, 0.17, 0.26, -0.34, 0.05, -0.58));
  binChrome.push(yCyl(0.13, 0.17, 0.014, 0.014, 6, false, -0.40, -0.52));
  binChrome.push(yCyl(0.13, 0.17, 0.014, 0.014, 6, false, -0.28, -0.52));
  binFrame.push(boxAt(0.26, 0.02, 0.30, -0.34, -0.05, -0.58));

  // braided lines: fuel, brake, cooler
  binRubber.push(bentTube([
    new THREE.Vector3(0.16, 0.14, -0.56),
    new THREE.Vector3(0.28, 0.22, -0.30),
    new THREE.Vector3(0.30, 0.22, 0.30),
    new THREE.Vector3(0.26, 0.16, EZ - 0.30),
  ], 0.011, 14, 6));
  binRubber.push(bentTube([
    new THREE.Vector3(-0.18, 0.10, -0.56),
    new THREE.Vector3(-0.30, 0.20, -0.20),
    new THREE.Vector3(-0.28, 0.18, 0.40),
    new THREE.Vector3(-0.22, 0.12, EZ - 0.32),
  ], 0.009, 12, 6));
  binRubber.push(bentTube([
    new THREE.Vector3(0.10, 0.02, 1.72),
    new THREE.Vector3(0.14, 0.14, 1.50),
    new THREE.Vector3(0.16, 0.22, EZ + 0.30),
  ], 0.010, 10, 6));

  // ============================================================ 3. cockpit ----
  //
  // Visible through the lexan windscreen: seat, harness, wheel and column, pedals, dash panel.
  const SEAT_C = 0.52;
  binRubber.push(boxAt(0.46, 0.12, 0.46, 0, 0.92, SEAT_C));                   // cushion
  binRubber.push(boxAt(0.46, 0.64, 0.12, 0, 1.31, 0.28, -0.14));              // back
  binRubber.push(boxAt(0.30, 0.18, 0.12, 0, 1.70, 0.22, -0.14));              // headrest
  binRubber.push(boxAt(0.16, 0.30, 0.10, 0.20, 1.32, 0.29, -0.14));           // shoulder wings
  binRubber.push(boxAt(0.16, 0.30, 0.10, -0.20, 1.32, 0.29, -0.14));
  for (const s of [1, -1]) {                                                  // seat side rails (frame)
    binFrame.push(boxAt(0.05, 0.42, 0.06, s * 0.30, 0.60, 0.50));
    binFrame.push(boxAt(0.05, 0.05, 0.50, s * 0.30, 0.86, 0.50));
  }
  // harness: two shoulder straps off the harness bar, two lap belts
  for (const s of [1, -1]) {
    binRubber.push(boxAt(0.055, 0.62, 0.014, s * 0.13, 1.36, 0.255, -0.16));
    binRubber.push(boxAt(0.055, 0.014, 0.34, s * 0.15, 0.99, 0.42));
  }
  binChrome.push(boxAt(0.10, 0.06, 0.03, 0, 0.99, 0.58));                     // cam lock

  // steering wheel: rim, three spokes, hub, column with a u-joint
  const wheelC = new THREE.Vector3(0, 1.24, 0.76);
  const wheelTilt = -0.45;
  const rim = new THREE.TorusGeometry(0.165, 0.016, 6, 20);
  rim.rotateX(wheelTilt);
  binRubber.push(rim.translate(wheelC.x, wheelC.y, wheelC.z));
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + Math.PI / 2;
    binFrame.push(boxAt(0.028, 0.14, 0.012, 0, 0, 0));
    const spoke = binFrame.pop() as THREE.BufferGeometry;
    spoke.translate(0, 0.085, 0);
    spoke.rotateZ(a);
    spoke.rotateX(wheelTilt);
    spoke.translate(wheelC.x, wheelC.y, wheelC.z);
    binFrame.push(spoke);
  }
  binFrame.push(yCyl(0, 0.05, 0.045, 0.04, 10, false).rotateX(wheelTilt + Math.PI / 2).translate(wheelC.x, wheelC.y, wheelC.z));
  binChrome.push(cylAt(
    new THREE.Vector3(0, 1.22, 0.78), new THREE.Vector3(0, 1.06, 0.92), 0.022, 0.022, 8));
  binChrome.push(sphereAt(0.032, 0, 1.05, 0.93, 8, 6));
  binChrome.push(cylAt(
    new THREE.Vector3(0, 1.04, 0.94), new THREE.Vector3(0, 0.92, 0.96), 0.018, 0.018, 8));

  // pedals on the dash bar, hanging into the footwell
  for (const px of [0.11, -0.03]) {
    binRubber.push(boxAt(0.065, 0.15, 0.018, px, 0.86, 0.86, -0.25));
    binChrome.push(boxAt(0.014, 0.11, 0.014, px, 0.90, 0.90));
  }
  // dash panel + gauges
  binRubber.push(boxAt(0.52, 0.22, 0.03, 0, 1.14, 0.95));
  for (const px of [0.13, -0.09]) {
    binChrome.push(cylAt(
      new THREE.Vector3(px, 1.16, 0.93), new THREE.Vector3(px, 1.16, 0.97), 0.038, 0.038, 12));
  }

  // ============================================================ 4. static meshes ----
  const staticMeshes: THREE.Mesh[] = [];
  const addStatic = (
    parts: THREE.BufferGeometry[], mat: THREE.Material, name: string, cast: boolean, recv: boolean,
  ): THREE.Mesh => {
    if (parts.length === 0) return null as unknown as THREE.Mesh;
    const geo = mergeParts(parts);
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = cast;
    mesh.receiveShadow = recv;
    group.add(mesh);
    staticMeshes.push(mesh);
    return mesh;
  };
  addStatic(binFrame, matFrame, 'chassis-frame', true, true);
  addStatic(binAlu, matAlu, 'chassis-engine', true, true);
  addStatic(binChrome, matChrome, 'chassis-chrome', false, true);
  addStatic(binRubber, matRubber, 'chassis-black', false, false);
  addStatic(binRed, matRed, 'chassis-bottle', false, false);

  // ============================================================ 5. instanced hardware ----
  //
  // Everything that moves with the suspension is an InstancedMesh: one geometry, one draw call,
  // and the matrices are rewritten in update(). No geometry is ever rebuilt.

  // ---- 5a. shock bodies: a nitrogen-charged bypass shock (no coil) ---------------------
  // Authored along +Y from the top eye (y = 0) to the bottom of the body (y = BODY_LEN).
  const BODY_LEN = 0.54;
  const shockParts: THREE.BufferGeometry[] = [];
  // top eye: a rod-end bearing across the mount
  const eyeTop = new THREE.CylinderGeometry(0.040, 0.040, 0.115, 10);
  eyeTop.rotateZ(Math.PI / 2);
  shockParts.push(eyeTop.translate(0, 0.03, 0));
  shockParts.push(yCyl(0.058, 0.085, 0.036, 0.062, 12));                 // eye boss into the cap
  shockParts.push(yCyl(0.085, 0.145, 0.066, 0.066, 12));                 // top cap
  shockParts.push(yCyl(0.145, 0.44, 0.058, 0.058, 14, true));            // monotube body (open)
  shockParts.push(yCyl(0.055, 0.10, 0.060, 0.060, 12, true));            // upper collar ring
  shockParts.push(yCyl(0.20, 0.235, 0.062, 0.062, 12));                  // threaded preload collar
  shockParts.push(yCyl(0.26, 0.295, 0.062, 0.062, 12));                  // second collar
  shockParts.push(yCyl(0.44, 0.49, 0.064, 0.064, 12));                   // lower cap
  shockParts.push(yCyl(0.49, 0.525, 0.050, 0.048, 12));                  // seal head / gland
  shockParts.push(yCyl(0.40, 0.47, 0.074, 0.062, 12, true));             // bump stop cone
  // two external bypass tubes clamped to the body, ribbed, with adjuster knobs
  for (const s of [1, -1]) {
    shockParts.push(yCyl(0.13, 0.47, 0.021, 0.021, 8, true, s * 0.055, 0.048 * s));
    for (let i = 0; i < 5; i++) {
      shockParts.push(yCyl(0.16 + i * 0.06, 0.178 + i * 0.06, 0.026, 0.026, 8, false, s * 0.055, 0.048 * s));
    }
    for (let i = 0; i < 3; i++) {                                        // adjuster knobs
      const k = new THREE.CylinderGeometry(0.015, 0.015, 0.045, 6);
      k.rotateX(Math.PI / 2);
      shockParts.push(k.translate(s * 0.075, 0.19 + i * 0.10, 0.048 * s));
    }
    // clamp blocks that tie the bypass tube to the body
    shockParts.push(boxAt(0.05, 0.03, 0.05, s * 0.040, 0.155, 0.048 * s));
    shockParts.push(boxAt(0.05, 0.03, 0.05, s * 0.040, 0.445, 0.048 * s));
  }
  // piggyback reservoir clamp boss on the body (the canister itself is its own instance)
  shockParts.push(boxAt(0.055, 0.055, 0.05, 0.088, 0.30, 0));
  shockParts.push(boxAt(0.055, 0.055, 0.05, 0.088, 0.46, 0));
  const geoShockBody = mergeParts(shockParts);

  // ---- 5b. piggyback reservoir canister (anodised, instance-coloured) --------------------
  const resParts: THREE.BufferGeometry[] = [];
  resParts.push(yCyl(0.02, 0.34, 0.036, 0.036, 12));                      // canister
  resParts.push(yCyl(0.0, 0.02, 0.030, 0.036, 12));                       // bottom cap
  resParts.push(yCyl(0.34, 0.37, 0.036, 0.030, 12));                      // top cap
  resParts.push(yCyl(0.13, 0.21, 0.0385, 0.0385, 12, true));              // label band
  resParts.push(yCyl(0.37, 0.41, 0.014, 0.014, 8));                       // hose fitting
  const geoReservoir = mergeParts(resParts);

  // ---- 5c. polished shaft: a unit cylinder along +Y, scaled per instance ------------------
  const shaftGeoBase = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
  shaftGeoBase.translate(0, 0.5, 0);
  const geoUnitShaft = shaftGeoBase;

  // ---- 5d. link / driveshaft / tie rod: unit rod with a bushing collar at each end --------
  // Authored at radius 1 and length 1 so one instance matrix can size any rod. The collars are
  // only 7 % of the unit length, so the Y stretch that sets the span keeps them in proportion.
  const linkParts: THREE.BufferGeometry[] = [];
  linkParts.push(yCyl(0, 1, 1, 1, 8, true));
  linkParts.push(yCyl(0, 0.07, 1.45, 1.45, 8));
  linkParts.push(yCyl(0.93, 1, 1.45, 1.45, 8));
  linkParts.push(yCyl(0.42, 0.58, 1.12, 1.12, 8));      // wrench flats / adjuster sleeve
  const geoUnitLink = mergeParts(linkParts);

  // ---- 5e. solid axle assembly (beam, diff, pinion, brackets, sway bar) ------------------
  // Authored centred on the axle centre; the pinion points along -Z (front) and the rear
  // instance is turned 180 degrees so its pinion faces the transfer case too.
  const axleParts: THREE.BufferGeometry[] = [];
  const DARK: [number, number, number] = [0.16, 0.17, 0.19];
  const BRIGHT: [number, number, number] = [0.85, 0.87, 0.90];
  const HALF_BEAM = HALF_TRACK - 0.5;                                      // 0.859 m each way
  axleParts.push(paint(yCyl(-HALF_BEAM, HALF_BEAM, 0.075, 0.075, 12), ...DARK).rotateZ(Math.PI / 2));
  // centre housing (diff pumpkin) — a lathe about X
  const diff = latheAt([
    [0.075, 0.0], [0.13, 0.03], [0.175, 0.09], [0.185, 0.15],
    [0.175, 0.21], [0.13, 0.27], [0.075, 0.30],
  ], 16, 0, 0, 0);
  diff.rotateZ(Math.PI / 2);
  diff.translate(-0.15, 0, 0);
  axleParts.push(paint(diff, ...BRIGHT));
  // cover bolts ring + pinion snout
  axleParts.push(paint(
    cylAt(new THREE.Vector3(0, 0.02, -0.14), new THREE.Vector3(0, 0.02, -0.30), 0.075, 0.055, 12), ...DARK));
  axleParts.push(paint(
    cylAt(new THREE.Vector3(0, 0.02, -0.29), new THREE.Vector3(0, 0.02, -0.34), 0.062, 0.062, 10), ...BRIGHT));
  // 4-link and shock brackets
  for (const s of [1, -1]) {
    axleParts.push(paint(boxAt(0.07, 0.13, 0.12, s * 0.52, 0.12, 0), ...DARK));         // upper link bracket
    axleParts.push(paint(boxAt(0.07, 0.13, 0.12, s * 0.58, -0.11, 0), ...DARK));        // lower link bracket
    for (const dz of EYE_Z) {
      axleParts.push(paint(boxAt(0.06, 0.12, 0.055, s * 0.72, 0.075, dz), ...DARK));    // shock clevis
    }
    axleParts.push(paint(boxAt(0.09, 0.06, 0.10, s * 0.46, -0.09, 0), ...DARK));        // bump pad
  }
  // sway bar: a torsion bar across the axle with an arm at each end
  const swayBar = yCyl(-0.66, 0.66, 0.022, 0.022, 8);
  swayBar.rotateZ(Math.PI / 2);
  axleParts.push(paint(swayBar.translate(0, 0.20, -0.22), ...DARK));
  for (const s of [1, -1]) {
    axleParts.push(paint(boxAt(0.05, 0.16, 0.22, s * 0.62, 0.26, -0.16), ...DARK));
  }
  const geoAxle = mergeParts(axleParts);

  // ---- instanced meshes ------------------------------------------------------------------
  const instShock = new THREE.InstancedMesh(geoShockBody, matShock, 4 * EYE_Z.length);
  const instRes = new THREE.InstancedMesh(geoReservoir, matAnod, 4);
  const instShaft = new THREE.InstancedMesh(geoUnitShaft, matShaft, 4 * EYE_Z.length + 2);
  const instLink = new THREE.InstancedMesh(geoUnitLink, matChrome, 25);
  const instAxle = new THREE.InstancedMesh(geoAxle, matAxle, 2);
  const instanced: THREE.InstancedMesh[] = [instShock, instRes, instShaft, instLink, instAxle];
  const names = ['chassis-shocks', 'chassis-reservoirs', 'chassis-shafts', 'chassis-links', 'chassis-axles'];
  instanced.forEach((im, i) => {
    im.name = names[i];
    im.frustumCulled = false;             // the matrices move every frame; never cull the truck
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(im);
  });
  instShock.castShadow = true;
  instRes.castShadow = false;          // the canisters are small: no shadow pass for them
  instAxle.castShadow = true;
  instLink.castShadow = false;
  instShaft.castShadow = false;
  // reservoir colours: anodised blue on the front axle, red on the rear
  const COL_BLUE = new THREE.Color(0x1b4fd8);
  const COL_RED = new THREE.Color(0xb81a12);
  // instRes instances are written in corner order (FL, FR blue; BL, BR red)
  instRes.setColorAt(0, COL_BLUE);
  instRes.setColorAt(1, COL_BLUE);
  instRes.setColorAt(2, COL_RED);
  instRes.setColorAt(3, COL_RED);
  if (instRes.instanceColor) instRes.instanceColor.needsUpdate = true;

  // ============================================================ 6. animated layout ----
  //
  // Static endpoints of everything that moves, in body space. `suspIn[i]` gives the live
  // suspension length, which is also the hub height (hub y = -length), so the axle, the shock
  // eyes on it and every link follow the physics directly.

  /** Shock bottom eyes sit this far above the axle centre line. */
  const AXLE_EYE = 0.085;
  const SHAFT_R = 0.030;
  const RAM_ROD_R = 0.022;

  interface ShockRef {
    top: THREE.Vector3;
    bx: number;
    bz: number;
    corner: number;
    res: boolean;
  }
  // corner order matches TruckTelemetry.suspIn: FL(+X,front), FR(-X,front), BL(+X,rear), BR(-X,rear)
  const CORNER_SIDE = [1, -1, 1, -1];
  const CORNER_FRONT = [true, true, false, false];

  const shocks: ShockRef[] = [];
  for (let i = 0; i < 4; i++) {
    const side = CORNER_SIDE[i];
    const front = CORNER_FRONT[i];
    const zc = front ? Z_AXLE_F : Z_AXLE_R;
    for (let e = 0; e < EYE_Z.length; e++) {
      shocks.push({
        top: new THREE.Vector3(side * TOWER_X, TOWER_Y - 0.02, zc + EYE_Z[e]),
        bx: side * 0.72,
        bz: zc + EYE_Z[e],
        corner: i,
        res: e === EYE_Z.length - 1,     // one shock per corner carries the piggyback canister
      });
    }
  }

  interface LinkRef {
    a: THREE.Vector3;      // fixed (frame or transfer case) end
    corner: number;        // corner whose suspension length drives the moving end
    bx: number; by: number; bz: number;   // moving end offset relative to that corner's hub
    r: number;
  }
  const links: LinkRef[] = [];
  const cornerAt = (side: number, front: boolean): number =>
    (front ? 0 : 2) + (side > 0 ? 0 : 1);

  for (const front of [true, false]) {
    const dir = front ? 1 : -1;
    const zc = front ? Z_AXLE_F : Z_AXLE_R;
    for (const side of [1, -1]) {
      const c = cornerAt(side, front);
      // lower trailing arm: frame floor to the bottom of the axle
      links.push({
        a: new THREE.Vector3(side * 0.58, -0.10, dir * 0.62), corner: c,
        bx: side * 0.58, by: -0.095, bz: zc - dir * 0.10, r: 0.030,
      });
      // upper trailing arm: belt rail to the top of the axle
      links.push({
        a: new THREE.Vector3(side * 0.56, 0.24, dir * 0.80), corner: c,
        bx: side * 0.52, by: 0.125, bz: zc, r: 0.030,
      });
      // sway bar end link
      links.push({
        a: new THREE.Vector3(side * 0.56, 0.22, dir * 1.05), corner: c,
        bx: side * 0.62, by: 0.24, bz: zc - dir * 0.16, r: 0.016,
      });
      // limit strap
      links.push({
        a: new THREE.Vector3(side * 0.54, 0.28, dir * 1.14), corner: c,
        bx: side * 0.64, by: 0.10, bz: zc + dir * 0.06, r: 0.009,
      });
    }
    // panhard / track bar: across the frame to the axle on the far side
    links.push({
      a: new THREE.Vector3(-0.58, 0.04, dir * 1.78), corner: cornerAt(1, front),
      bx: 0.60, by: 0.04, bz: zc + dir * 0.10, r: 0.024,
    });
  }
  // driveshafts: transfer case out to each pinion (corner -1 = average of the axle's two corners)
  links.push({
    a: new THREE.Vector3(0.10, -0.16, 0.32), corner: 0,
    bx: 0, by: 0.05, bz: Z_AXLE_F - 0.34, r: 0.042,
  });
  links.push({
    a: new THREE.Vector3(0, -0.12, -0.06), corner: 2,
    bx: 0, by: 0.05, bz: Z_AXLE_R + 0.34, r: 0.042,
  });
  // steering ram bodies (fixed on the front axle) — 2 per front axle
  for (const side of [1, -1]) {
    const c = cornerAt(side, true);
    links.push({
      a: new THREE.Vector3(side * 0.30, AXLE_EYE - 0.02, Z_AXLE_F + 0.62), corner: c,
      bx: side * 0.30, by: -0.02, bz: Z_AXLE_F + 0.36, r: 0.034,
    });
  }
  // tie rod: translates with the steering angle (last instance, driven in update())
  const TIE_ROD_IDX = links.length;
  links.push({
    a: new THREE.Vector3(-0.72, AXLE_EYE - 0.03, Z_AXLE_F + 0.18), corner: 0,
    bx: 0.72, by: -0.03, bz: Z_AXLE_F + 0.18, r: 0.018,
  });
  if (links.length > 25) throw new Error(`chassisDetail: ${links.length} link instances, 25 allocated`);
  // exact instance count: an unwritten instance would sit at the origin at unit scale
  instLink.count = links.length;

  // ---- per-frame scratch (no allocation in update) ---------------------------------------
  const lenM = [0, 0, 0, 0];
  const REST_SUSP = suspMin + (suspMax - suspMin) * 0.47;
  /** Metres of shock body ahead of the shaft, measured from the top eye. */
  const BODY_TO_SHAFT = BODY_LEN;
  const SHOCK_SLOTS = shocks.length;
  const RAM_SLOTS = 2;

  const setInstance = (
    im: THREE.InstancedMesh, i: number, pos: THREE.Vector3, q: THREE.Quaternion,
    sx: number, sy: number, sz: number,
  ): void => {
    _s.set(sx, sy, sz);
    _m.compose(pos, q, _s);
    _m.toArray(im.instanceMatrix.array, i * 16);
  };

  /** Aim the unit shaft/link geometry from `a` to `b` and stretch it to the span. */
  const setSpan = (
    im: THREE.InstancedMesh, i: number, a: THREE.Vector3, b: THREE.Vector3, r: number,
    minLen = 0.02,
  ): void => {
    _c.subVectors(b, a);
    const len = _c.length();
    if (len < 1e-5) { _c.copy(UP); } else { _c.multiplyScalar(1 / len); }
    _q.setFromUnitVectors(UP, _c);
    setInstance(im, i, a, _q, r, Math.max(minLen, len), r);
  };

  /** Current hub height (body space y) of a corner. */
  const hubY = (corner: number): number => -lenM[corner];

  const update = (tel: ChassisTelemetry, _dt = 0, steer = 0): void => {
    // 1. live suspension length per corner, clamped to the truck's own limits
    const src = tel && tel.suspIn ? tel.suspIn : null;
    for (let i = 0; i < 4; i++) {
      const v = src ? src[i] : undefined;
      const inches = typeof v === 'number' && isFinite(v) ? v : REST_SUSP / INCH;
      const m = inches * INCH;
      lenM[i] = m < suspMin ? suspMin : m > suspMax ? suspMax : m;
    }

    // 2. shocks: the body aims down from its fixed top eye, the shaft fills what is left
    let shockI = 0;
    let shaftI = 0;
    let resI = 0;
    for (let i = 0; i < SHOCK_SLOTS; i++) {
      const sh = shocks[i];
      const axleY = hubY(sh.corner);
      _b.set(sh.bx, axleY + AXLE_EYE, sh.bz);
      _c.subVectors(_b, sh.top);
      const len = _c.length();
      if (len < 1e-4) continue;
      _c.multiplyScalar(1 / len);
      _q.setFromUnitVectors(UP, _c);
      setInstance(instShock, shockI++, sh.top, _q, 1, 1, 1);
      if (sh.res) setInstance(instRes, resI++, sh.top, _q, 1, 1, 1);
      // polished shaft: from the seal head down to the axle eye, length = span - body
      _a.copy(sh.top).addScaledVector(_c, BODY_TO_SHAFT);
      setInstance(instShaft, shaftI++, _a, _q, SHAFT_R, Math.max(0.015, len - BODY_TO_SHAFT), SHAFT_R);
    }

    // 3. axles: sit at the mean hub height, tilt with the left/right difference
    for (let end = 0; end < 2; end++) {
      const yL = hubY(end * 2);
      const yR = hubY(end * 2 + 1);
      const tilt = Math.atan2(yR - yL, track);
      _q.setFromAxisAngle(ZAXIS, tilt);
      if (end === 1) {
        _q2.setFromAxisAngle(UP, Math.PI);
        _q.multiply(_q2);
      }
      _a.set(0, (yL + yR) * 0.5, end === 0 ? Z_AXLE_F : Z_AXLE_R);
      setInstance(instAxle, end, _a, _q, 1, 1, 1);
    }

    // 4. links, panhard bars, sway links, limit straps, driveshafts, rams, tie rod
    const steerN = Math.max(-1, Math.min(1, steer / 0.52));
    const tieDz = 0.10 * steerN;                     // the tie rod slides fore/aft with the steer
    for (let i = 0; i < links.length; i++) {
      const l = links[i];
      const axleY = hubY(l.corner);
      _b.set(l.bx, axleY + l.by, l.bz);
      if (i === TIE_ROD_IDX) {
        _a.set(l.a.x, axleY + l.by, l.a.z + tieDz);
        _b.z += tieDz;
        setSpan(instLink, i, _a, _b, l.r);
      } else {
        setSpan(instLink, i, l.a, _b, l.r);
      }
    }

    // 5. steering ram rods: from the fixed ram gland out to the tie rod, both moving with steer
    for (let s = 0; s < RAM_SLOTS; s++) {
      const side = s === 0 ? 1 : -1;
      const axleY = hubY(cornerAt(side, true));
      _a.set(side * 0.30, axleY + AXLE_EYE - 0.02, Z_AXLE_F + 0.36);            // ram rod gland
      _b.set(side * 0.30, axleY + AXLE_EYE - 0.03, Z_AXLE_F + 0.18 + tieDz);
      setSpan(instShaft, shaftI + s, _a, _b, RAM_ROD_R, 0.01);
    }

    instShock.instanceMatrix.needsUpdate = true;
    instRes.instanceMatrix.needsUpdate = true;
    instShaft.instanceMatrix.needsUpdate = true;
    instLink.instanceMatrix.needsUpdate = true;
    instAxle.instanceMatrix.needsUpdate = true;
  };

  // first pose: settled ride height, straight ahead
  const restTel: ChassisTelemetry = { suspIn: [REST_SUSP / INCH, REST_SUSP / INCH, REST_SUSP / INCH, REST_SUSP / INCH] };
  update(restTel, 0, 0);

  // ---- stats ---------------------------------------------------------------------------
  let triangles = 0;
  let drawCalls = 0;
  for (const m of staticMeshes) { triangles += triCount(m.geometry); drawCalls++; }
  triangles += triCount(geoShockBody, SHOCK_SLOTS);
  triangles += triCount(geoReservoir, 4);
  triangles += triCount(geoUnitShaft, SHOCK_SLOTS + RAM_SLOTS);
  triangles += triCount(geoUnitLink, links.length);
  triangles += triCount(geoAxle, 2);
  drawCalls += instanced.length;

  const stats: ChassisStats = { nodes: nodes.size, edges: edges.length + bentRuns.length, triangles, drawCalls };
  // handy for probes: the live object is reachable from the scene graph
  group.userData.chassis = { update, stats, shocks, links, group };

  return { group, update, stats };
}
