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
 *
 * AXLES: both solid axles are posed from the hub attach points the WHEELS are drawn on. The
 * axle's own +X IS the hub-to-hub vector, so the tube passes through both hubs at any
 * articulation (roll, pitch and yaw all fall out of where the two hubs are) and every mount on
 * the housing — link brackets, shock clevises, sway arms, the pinion yoke — is a fixed point in
 * axle space that rolls with it. Steering never turns the tube, the diff or the pinion: on a
 * solid axle only the knuckles pivot, and here the hub carriers are the wheel batch's 12-lug
 * spindles, one instance per hub, already steered by Jolt with each wheel's own angle. The
 * steering linkage is aimed from those same per-wheel angles. Still 10 draw calls.
 */

const INCH = 0.0254;

/** Tube radii (metres). 2.5" chromoly is 63.5 mm across. */
const TUBE_R = 0.032;
const TUBE_RADIAL = 8;

/**
 * The radial count `buildChassisDetail` uses when the caller does not pass `tubeRadial`.
 *
 * The caller is src/truck.ts, which knows nothing about the quality preset, so main.ts sets
 * this ONCE at boot from the preset it resolved — the same shape as the wreck-merge policy
 * (`setWreckMergePolicy` in src/crush.ts) rather than a per-call argument truck.ts would have
 * to plumb. It is read at BUILD time only: a preset step later in the session never rebuilds
 * the cage (no geometry, no GL upload — the pass-5/6 rule), so the tube count can never change
 * mid-drive.
 */
let tubeRadialDefault = TUBE_RADIAL;

/** Set the default radial count for the tube runs (read at the next build). `null` = authored 8. */
export function setChassisTubeRadial(n?: number | null): number {
  const v = typeof n === 'number' && isFinite(n) ? Math.round(n) : TUBE_RADIAL;
  tubeRadialDefault = Math.max(3, Math.min(TUBE_RADIAL, v));
  return tubeRadialDefault;
}

/** The radial count the next build will use (probe-visible; see setChassisTubeRadial). */
export function chassisTubeRadial(): number {
  return tubeRadialDefault;
}

/**
 * Engine layout. `'mid'` = the truck this kit has always built (blown big block at 68 % of the
 * wheelbase: behind the cab, ahead of the rear axle, gearbox out of its FRONT face, radiator and
 * fuel cell in the rear basket). `'front'` = the front-engine truck the Willman pack builds: the
 * block over/just behind the front axle, bellhousing + Powerglide hanging BEHIND it and running
 * back to the transfer case in the belly, and the radiator + fan + shroud in the nose.
 *
 * The two are the same parts in a different order, so everything that is not on the driveline
 * path (frame, cage, cockpit, axles, shocks, links, fuel cell) is common to both.
 */
export type EnginePlacement = 'mid' | 'front';

/** Engine centre (body z, m) of the mid-engine truck: 68.4 % of the 3.048 m wheelbase. */
export const ENGINE_Z_MID = -0.56;
/**
 * Engine centre (body z, m) of the front-engine truck.
 *
 * The front axle line is z = +HALF_BASE = +1.524 m and the block is 0.66 m long, so +1.08 puts
 * the block from +0.75 to +1.41 m: just BEHIND the front axle, its front face 0.11 m short of
 * the axle line. That is the layout the pack builds (engine over/just behind the nose, the
 * driver behind it) and it is also what makes the rest of the driveline fit:
 *   bellhousing  EZ - 0.36 = +0.72   (its front face meets the block's rear face at +0.75)
 *   Powerglide   EZ - 0.51 = +0.57   (0.39 .. 0.75)
 *   tail housing EZ - 0.72 = +0.36   (0.28 .. 0.44) -> the transfer case at z +0.14 (fixed, in
 *   the belly under the cab, 45 % of the wheelbase — identical in both layouts)
 * so the whole driveline is one continuous chain from the nose to the transfer case, exactly as
 * the mid-engine layout's chain runs forward from the block to the same transfer case.
 */
export const ENGINE_Z_FRONT = 1.08;
/**
 * The cooling pack's plane (body z, m): where the radiator core, shroud and fan hang. The mid
 * engine's is in the elevated rear basket behind the rear shock mounts (-1.45, 97.6 % of the
 * wheelbase); a front engine's is in the grille, ahead of the front axle (+1.78). Everything on
 * the cooling path (radiator, core face, shroud, fan, supports, the cooler line) hangs off this
 * one number and `DR` below, so there is exactly one place the pack lives.
 */
export const RADIATOR_Z_MID = -1.45;
export const RADIATOR_Z_FRONT = 1.78;

export interface ChassisOptions {
  /**
   * Suspension limits and axle geometry, normally handed over from TRUCK. `suspMin`/`suspMax` are
   * the fallback for both axles; `suspMinFront`/`suspMaxFront`/`suspMinRear`/`suspMaxRear` are the
   * per-axle limits the 1:1 model runs (25 in front / 30 in rear, riding at the same length —
   * see SUSP_AXLE_FRONT / SUSP_AXLE_REAR in src/truck.ts).
   */
  suspMin?: number;
  suspMax?: number;
  suspMinFront?: number;
  suspMaxFront?: number;
  suspMinRear?: number;
  suspMaxRear?: number;
  track?: number;
  wheelbase?: number;
  /** The suspension length the truck rests at, m (0.553 stock). */
  rideLen?: number;
  /**
   * WHERE THE ENGINE SITS — the one layout switch in the kit. `'mid'` (the default, and the
   * authored geometry) is the mid-engine truck: the blown big block at 68 % of the wheelbase,
   * behind the cab, gearbox out of its FRONT face, radiator + fuel cell in the rear basket.
   * `'front'` is the front-engine truck the Willman pack builds: the same block in the nose just
   * behind the front axle, bellhousing + Powerglide BEHIND it running back to the transfer case,
   * and the cooling pack in the grille ahead of the front axle. Everything else in the detail
   * (frame, cage, cockpit, axles, shocks) is identical — see ENGINE_Z_MID / ENGINE_Z_FRONT.
   */
  enginePlacement?: EnginePlacement;
  /**
   * Engine centre in body space (m, +Z = forward). Default: `ENGINE_Z_MID` / `ENGINE_Z_FRONT`
   * for the placement above. Hoisted out of the builder so the layout can be measured, tuned and
   * re-used without touching the geometry code; passing -0.56 is the authored mid-engine truck.
   */
  engineZ?: number;
  /**
   * Radial segments for the cage's TUBE RUNS — and, scaled by the same ratio, for the tube-like
   * bodies that ride on them (the shock bodies, the reservoir canisters, the link / driveshaft
   * rods and the polished shafts). Default 8 = the authored value, so any caller that omits it
   * gets byte-identical geometry.
   *
   * Why it exists: the tube runs are **16 596 of the chassis detail's 22 540 triangles**
   * (frame tubes 6 244, shock bodies 7 776 = 972 x 8 instances, links 2 576 = 112 x 23) — for
   * 63.5 mm chromoly tube that is a handful of pixels wide in the Low preset's 1280x800 dpr 1
   * frame. main.ts sets the module default to 5 for `detailLod >= 2` (the Low / `performance`
   * tier) once, BEFORE the truck is built: the same tubes with a pentagon cross-section instead
   * of an octagon, ~5.5 k fewer triangles on every frame the cage is drawn. `high` keeps 8.
   */
  tubeRadial?: number;
}

export interface ChassisTelemetry {
  /** Suspension length per wheel in INCHES (TruckTelemetry.suspIn), index 0..3 = FL, FR, BL, BR. */
  suspIn: number[];
  contact?: boolean[];
  /**
   * Per-wheel HUB attach points in body space, index 0..3 = FL, FR, BL, BR — the exact
   * transforms the wheels are drawn with (truck.ts writes them from Jolt's wheel-local
   * transform every frame). Optional: without it the hubs are rebuilt from `suspIn` on the same
   * planes the wheels are built on, which is the identical rest pose the headless probes use.
   */
  hub?: ArrayLike<THREE.Vector3 | undefined>;
  /** Per-wheel STEER angle in radians, FL, FR, BL, BR (Jolt GetSteerAngle: + turns left). */
  steer?: ArrayLike<number>;
  /** Bent 4-link: the rear HOUSING's own skew in radians (both rear wheels toe with it). */
  linkSteer?: number;
}

export interface ChassisStats {
  /** Named cage/frame nodes and the tube runs joining them. */
  nodes: number;
  edges: number;
  /** Triangles in the added geometry (instanced parts counted once per instance). */
  triangles: number;
  /** Draw calls the detail adds: one per material, instanced parts included. */
  drawCalls: number;
  /** Which engine layout this build drew, the engine centre it used and the cooling pack's plane. */
  enginePlacement: EnginePlacement;
  engineZ: number;
  radiatorZ: number;
}

export interface ChassisDetail {
  group: THREE.Group;
  /** Drive the moving hardware from live telemetry. No allocation, no geometry rebuild. */
  update(telemetry: ChassisTelemetry, dt?: number, steer?: number): void;
  stats: ChassisStats;
  /**
   * Give the GPU memory back: every geometry the detail owns (the merged static meshes and the
   * five instanced ones) plus the materials it created itself. The two it BORROWS from the truck
   * (`mats.frame`, `mats.rubber` — they carry the truck's own maps) are left alone, so a rebuild
   * re-uses them and no texture is re-uploaded. Call this before dropping the group.
   */
  dispose(): void;
}

// ------------------------------------------------------------------ helpers ----

const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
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
  const suspMin = opts.suspMin ?? 0.1339;
  const suspMax = opts.suspMax ?? 0.8959;
  // Per-corner limits: index 0..3 = FL, FR, BL, BR (the front pair is the SHORT 25 in stroke).
  const suspMinCorner = [
    opts.suspMinFront ?? suspMin, opts.suspMinFront ?? suspMin,
    opts.suspMinRear ?? suspMin, opts.suspMinRear ?? suspMin,
  ];
  const suspMaxCorner = [
    opts.suspMaxFront ?? suspMax, opts.suspMaxFront ?? suspMax,
    opts.suspMaxRear ?? suspMax, opts.suspMaxRear ?? suspMax,
  ];
  const track = opts.track ?? 2.7178;
  const wheelbase = opts.wheelbase ?? 3.048;
  const HALF_TRACK = track / 2;
  const HALF_BASE = wheelbase / 2;
  const Z_AXLE_F = HALF_BASE;
  const Z_AXLE_R = -HALF_BASE;

  // ---- engine layout (see ChassisOptions.enginePlacement) ---------------------------------
  // FRONT=false and DR=+1 and RZ=RADIATOR_Z_MID reproduce the authored mid-engine truck: every
  // number below that uses EZ/DR/RZ evaluates to the literal it replaced, so a caller that does
  // not ask for the front layout gets byte-identical geometry (checked against the pre-change
  // build's vertex hash).
  const PLACEMENT: EnginePlacement = opts.enginePlacement === 'front' ? 'front' : 'mid';
  const FRONT = PLACEMENT === 'front';
  /** Engine centre. */
  const EZ = opts.engineZ ?? (FRONT ? ENGINE_Z_FRONT : ENGINE_Z_MID);
  /** Driveline direction: +1 = the gearbox leaves the block's FRONT face (mid), -1 = its REAR. */
  const DR = FRONT ? -1 : 1;
  /** The cooling pack's plane: the rear basket (mid) or the grille (front). */
  const RZ = FRONT ? RADIATOR_Z_FRONT : RADIATOR_Z_MID;

  // ---- the tube radial count for this build (see ChassisOptions.tubeRadial) -----------------
  // TR is the cage's own radial count; RS is that count over the authored 8, and `rad(base)`
  // scales the shock / reservoir / link / shaft radial counts by the same ratio, so one number
  // moves every tube in the detail together. With the default (TR = 8) RS is exactly 1 and
  // `rad(base)` returns `base`, i.e. the authored build is byte-for-byte the same geometry.
  const TR = Math.max(3, Math.min(TUBE_RADIAL, Math.round(opts.tubeRadial ?? tubeRadialDefault)));
  const RS = TR / TUBE_RADIAL;
  const rad = (base: number): number => Math.max(3, Math.round(base * RS));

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
  // Straight runs: one open cylinder each, TR radial segments (a 2.5" tube reads round at 8;
  // the Low preset builds 5 — see ChassisOptions.tubeRadial).
  for (const [a, b] of edges) {
    binFrame.push(tube(at(a), at(b), TUBE_R, TR));
  }
  for (const nodeset of bentRuns) {
    const pts = nodeset.map(at);
    binFrame.push(bentTube(pts, TUBE_R, Math.max(8, pts.length * 3), TR));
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
    // engine mounts: two frame-side pads under the block's own rails, so they follow the engine
    // (mid: z -0.34 and -0.80; front: +1.30 and +0.84)
    binFrame.push(boxAt(0.07, 0.10, 0.09, s * 0.24, 0.06, EZ + 0.22));        // engine mount
    binFrame.push(boxAt(0.07, 0.10, 0.09, s * 0.24, 0.06, EZ - 0.24));
    // radiator support uprights, on the cooling pack's own plane (rear basket or grille)
    binFrame.push(boxAt(0.05, 0.42, 0.06, s * 0.30, 0.02, RZ));               // radiator support
  }
  binFrame.push(boxAt(0.92, 0.05, 0.06, 0, -0.10, RZ));                       // radiator cross member
  binFrame.push(boxAt(0.52, 0.32, 0.42, 0, 0.02, -1.16));                    // fuel cell cradle walls
  binFrame.push(boxAt(0.50, 0.06, 0.06, 0, 0.19, -1.16));

  // ============================================================ 2. engine bay ----
  //
  // TWO LAYOUTS, one set of parts. The mid-engine truck is the authored one (the blown big block
  // at 68 % of the wheelbase, behind the cab, gearbox out of its FRONT face, radiator + fuel cell
  // in the rear basket); the front-engine truck puts the same block in the nose just behind the
  // front axle with the gearbox BEHIND it and the cooling pack in the grille. `EZ` is the engine
  // centre, `DR` is the direction the driveline leaves the block (+1 forward = mid, -1 rearward =
  // front) and `RZ` is the cooling pack's plane — so the offset that assumes the engine sat
  // behind the cab is written `EZ + DR * 0.51`, never `EZ + 0.51`.
  //   mid:   EZ = -0.56 -> (1.524 + 0.56) / 3.048 = 68.4 % of the wheelbase from the front axle
  //   front: EZ = +1.08 -> (1.524 - 1.08) / 3.048 = 14.6 %   (block 0.75 .. 1.41 m, just behind
  //          the front axle line at 1.524 m, radiator in the nose at 1.78 m)
  // (the reference mid layout for the kit: engine 60-75 %, transmission 50-60 %, transfer case
  //  ~45 %, driver 35-45 %, fuel cell / radiator in the rear basket 85-95 %; the front layout is
  //  the Willman pack's: engine at the nose, transmission right behind it, transfer case still
  //  under the cab, fuel cell still in the bed, cooling pack in the grille.)
  // Supercharged big block: block, heads, valve covers, ribbed blower, intake hat + scoop,
  // 4-into-1 headers per side, radiator and shroud, fuel cell, fire bottle, battery, lines.
  binAlu.push(boxAt(0.36, 0.26, 0.66, 0, 0.02, EZ));                          // block
  binAlu.push(boxAt(0.30, 0.11, 0.58, 0, 0.17, EZ));                          // valley
  binFrame.push(boxAt(0.26, 0.15, 0.50, 0, -0.19, EZ));                       // oil pan
  for (const s of [1, -1]) {
    binAlu.push(boxAt(0.15, 0.18, 0.62, s * 0.17, 0.25, EZ));                 // head
    binAlu.push(boxAt(0.13, 0.08, 0.56, s * 0.20, 0.37, EZ));                 // valve cover
    binChrome.push(boxAt(0.135, 0.018, 0.57, s * 0.20, 0.415, EZ));           // cover rail
  }
  // transmission, out of the block's driveline face: forward to the transfer case on the mid
  // engine (50-60 % of the wheelbase: z -0.32 .. 0), rearward to the same transfer case on the
  // front engine (z +0.28 .. +0.78). Casing, pan, tail housing, bellhousing.
  binAlu.push(boxAt(0.24, 0.24, 0.36, 0, 0.00, EZ + DR * 0.51));              // transmission case
  binAlu.push(boxAt(0.30, 0.10, 0.42, 0, 0.13, EZ + DR * 0.51));              // case top
  binFrame.push(boxAt(0.20, 0.10, 0.30, 0, -0.16, EZ + DR * 0.51));           // transmission pan
  binAlu.push(boxAt(0.30, 0.30, 0.10, 0, 0.02, EZ + DR * 0.36));              // bellhousing
  binAlu.push(boxAt(0.20, 0.20, 0.16, 0, 0.00, EZ + DR * 0.72));              // tail housing to t-case
  // transfer case: low in the belly under the cab floor (~45 % of the wheelbase), with its two
  // output yokes forward to the front diff and back to the rear diff.
  binAlu.push(boxAt(0.30, 0.24, 0.30, 0, -0.02, 0.14));
  binChrome.push(cylAt(new THREE.Vector3(0.10, -0.02, 0.30), new THREE.Vector3(0.10, -0.16, 0.52), 0.055, 0.045, 10));
  binChrome.push(cylAt(new THREE.Vector3(-0.10, -0.02, -0.01), new THREE.Vector3(-0.10, -0.06, -0.30), 0.06, 0.05, 10));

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
    // collector cone and tail pipe back under the frame (short: the engine is at the back now)
    binChrome.push(cylAt(
      new THREE.Vector3(s * 0.45, -0.14, EZ - 0.60),
      new THREE.Vector3(s * 0.41, -0.30, EZ - 0.80), 0.058, 0.045, 12));
    binChrome.push(cylAt(
      new THREE.Vector3(s * 0.41, -0.30, EZ - 0.80),
      new THREE.Vector3(s * 0.38, -0.34, EZ - 0.98), 0.045, 0.042, 10));
  }

  // radiator + fan shroud + fan. Mid engine: the elevated rear basket BEHIND the rear shock mounts
  // (85-95 % of the wheelbase). Front engine: the grille, AHEAD of the front axle (z +1.78), with
  // the fan between the radiator and the block's front face — which is what a front-engine truck
  // is. The whole pack hangs off RZ, and DR decides which side of it the fan and core face sit on.
  binAlu.push(boxAt(0.46, 0.40, 0.07, 0, 0.06, RZ));
  binChrome.push(boxAt(0.44, 0.36, 0.02, 0, 0.06, RZ - DR * 0.045));            // core face
  // shroud: a ring revolved about Z, parked on the engine side of the radiator
  const shroud = new THREE.CylinderGeometry(0.21, 0.21, 0.12, 16, 1, true);
  shroud.rotateX(Math.PI / 2);
  binAlu.push(shroud.translate(0, 0.06, RZ + DR * 0.09));
  // fan: hub + six blades
  binChrome.push(cylAt(
    new THREE.Vector3(0, 0.06, RZ + DR * 0.15), new THREE.Vector3(0, 0.06, RZ + DR * 0.05),
    0.055, 0.045, 10));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    binFrame.push(boxAt(0.16, 0.055, 0.012, Math.cos(a) * 0.11, 0.06 + Math.sin(a) * 0.11,
      RZ + DR * 0.10, 0, 0, a));
  }

  // fuel cell + straps + filler (rear basket, in front of the radiator)
  binAlu.push(boxAt(0.42, 0.26, 0.34, 0, 0.03, -1.16));
  binFrame.push(boxAt(0.44, 0.03, 0.36, 0, 0.16, -1.16));
  binFrame.push(boxAt(0.44, 0.03, 0.36, 0, -0.10, -1.16));
  binChrome.push(yCyl(0.16, 0.22, 0.045, 0.045, 10, false, 0.12, -1.16));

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

  // battery + cables: low in the right frame rail under the cab door
  binRubber.push(boxAt(0.22, 0.17, 0.26, -0.34, 0.02, 0.56));
  binChrome.push(yCyl(0.10, 0.14, 0.014, 0.014, 6, false, -0.40, 0.62));
  binChrome.push(yCyl(0.10, 0.14, 0.014, 0.014, 6, false, -0.28, 0.62));
  binFrame.push(boxAt(0.26, 0.02, 0.30, -0.34, -0.08, 0.56));

  // braided lines: fuel (cell -> engine), cooler (engine -> radiator), brake
  binRubber.push(bentTube([
    new THREE.Vector3(0.16, 0.14, -1.02),
    new THREE.Vector3(0.30, 0.24, -0.90),
    new THREE.Vector3(0.34, 0.26, -0.70),
    new THREE.Vector3(0.26, 0.16, EZ + DR * 0.30),
  ], 0.011, 14, 6));
  // cooler line: block -> radiator, so both ends move with the layout (RZ is the core, DR is
  // which side of it the block is on)
  binRubber.push(bentTube([
    new THREE.Vector3(-0.18, 0.10, RZ + DR * 0.43),
    new THREE.Vector3(-0.32, 0.22, RZ + DR * 0.45),
    new THREE.Vector3(-0.30, 0.24, RZ + DR * 0.25),
    new THREE.Vector3(-0.22, 0.14, RZ + DR * 0.07),
  ], 0.009, 12, 6));
  binRubber.push(bentTube([
    new THREE.Vector3(0.10, 0.02, 1.72),
    new THREE.Vector3(0.14, 0.14, 1.50),
    new THREE.Vector3(0.20, 0.24, 1.00),
    new THREE.Vector3(0.16, 0.30, 0.40),
  ], 0.010, 12, 6));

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
  // Every radial count below goes through rad(): 972 triangles per shock as authored, and
  // rad() scales the lot with the cage's own tube radial (ChassisOptions.tubeRadial).
  const eyeTop = new THREE.CylinderGeometry(0.040, 0.040, 0.115, rad(10));
  eyeTop.rotateZ(Math.PI / 2);
  shockParts.push(eyeTop.translate(0, 0.03, 0));
  shockParts.push(yCyl(0.058, 0.085, 0.036, 0.062, rad(12)));            // eye boss into the cap
  shockParts.push(yCyl(0.085, 0.145, 0.066, 0.066, rad(12)));            // top cap
  shockParts.push(yCyl(0.145, 0.44, 0.058, 0.058, rad(14), true));       // monotube body (open)
  shockParts.push(yCyl(0.055, 0.10, 0.060, 0.060, rad(12), true));       // upper collar ring
  shockParts.push(yCyl(0.20, 0.235, 0.062, 0.062, rad(12)));             // threaded preload collar
  shockParts.push(yCyl(0.26, 0.295, 0.062, 0.062, rad(12)));             // second collar
  shockParts.push(yCyl(0.44, 0.49, 0.064, 0.064, rad(12)));              // lower cap
  shockParts.push(yCyl(0.49, 0.525, 0.050, 0.048, rad(12)));             // seal head / gland
  shockParts.push(yCyl(0.40, 0.47, 0.074, 0.062, rad(12), true));        // bump stop cone
  // two external bypass tubes clamped to the body, ribbed, with adjuster knobs
  for (const s of [1, -1]) {
    shockParts.push(yCyl(0.13, 0.47, 0.021, 0.021, rad(8), true, s * 0.055, 0.048 * s));
    for (let i = 0; i < 5; i++) {
      shockParts.push(yCyl(0.16 + i * 0.06, 0.178 + i * 0.06, 0.026, 0.026, rad(8), false, s * 0.055, 0.048 * s));
    }
    for (let i = 0; i < 3; i++) {                                        // adjuster knobs
      const k = new THREE.CylinderGeometry(0.015, 0.015, 0.045, rad(6));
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
  resParts.push(yCyl(0.02, 0.34, 0.036, 0.036, rad(12)));                // canister
  resParts.push(yCyl(0.0, 0.02, 0.030, 0.036, rad(12)));                  // bottom cap
  resParts.push(yCyl(0.34, 0.37, 0.036, 0.030, rad(12)));                 // top cap
  resParts.push(yCyl(0.13, 0.21, 0.0385, 0.0385, rad(12), true));         // label band
  resParts.push(yCyl(0.37, 0.41, 0.014, 0.014, rad(8)));                  // hose fitting
  const geoReservoir = mergeParts(resParts);

  // ---- 5c. polished shaft: a unit cylinder along +Y, scaled per instance ------------------
  const shaftGeoBase = new THREE.CylinderGeometry(1, 1, 1, rad(8), 1, true);
  shaftGeoBase.translate(0, 0.5, 0);
  const geoUnitShaft = shaftGeoBase;

  // ---- 5d. link / driveshaft / tie rod: unit rod with a bushing collar at each end --------
  // Authored at radius 1 and length 1 so one instance matrix can size any rod. The collars are
  // only 7 % of the unit length, so the Y stretch that sets the span keeps them in proportion.
  const linkParts: THREE.BufferGeometry[] = [];
  linkParts.push(yCyl(0, 1, 1, 1, rad(8), true));
  linkParts.push(yCyl(0, 0.07, 1.45, 1.45, rad(8)));
  linkParts.push(yCyl(0.93, 1, 1.45, 1.45, rad(8)));
  linkParts.push(yCyl(0.42, 0.58, 1.12, 1.12, rad(8)));      // wrench flats / adjuster sleeve
  const geoUnitLink = mergeParts(linkParts);

  // ---- 5e. solid axle assembly (beam, diff, pinion, brackets, sway bar) ------------------
  // Authored centred on the axle centre; the pinion points along -Z (front) and the rear
  // instance is turned 180 degrees so its pinion faces the transfer case too.
  const axleParts: THREE.BufferGeometry[] = [];
  const DARK: [number, number, number] = [0.16, 0.17, 0.19];
  const BRIGHT: [number, number, number] = [0.85, 0.87, 0.90];
  // THE BEAM RUNS ALL THE WAY TO THE HUB CENTRE PLANE — THE MIDDLE OF EACH TYRE. It used to
  // stop at HALF_TRACK - 0.5 m, which drew the tube out to the tyre's inner sidewall only:
  // measured 50.0 cm short of the wheel centre on all four corners in every pose. The gap was
  // filled by nothing but the wheel batch's own planetary hub, which STEERS WITH THE WHEEL, so
  // at full lock its inboard face swung 24 cm off the axle's line and the tube ended in mid-air
  // — the "axle is not in the middle of the tyre" read. The last half metre is now part of the
  // axle itself: a knuckle collar at the tyre's inner edge (where a solid axle's kingpin really
  // sits), a spindle sleeve that plugs into the rim, and an end flange whose outer face lies on
  // the centre plane, so the axle visibly terminates in the middle of the tyre. update()
  // stretches the instance's own +X by the live hub span (the hub-to-hub distance grows up to
  // 6 cm when the axle rolls off level), which keeps that true in every pose; the beam must
  // still never steer — only the knuckles do.
  const HALF_BEAM = HALF_TRACK;                                            // 1.3589 m each way
  const BEAM_R = 0.075;
  const KNUCKLE_X = 0.86;                                                  // kingpin station
  axleParts.push(paint(yCyl(-HALF_BEAM + 0.02, HALF_BEAM - 0.02, BEAM_R, BEAM_R, 12), ...DARK).rotateZ(Math.PI / 2));
  for (const s of [1, -1]) {
    // knuckle: a fat collar on the tyre's inner sidewall, the pivot the steering turns about
    axleParts.push(paint(cylAt(new THREE.Vector3(s * (KNUCKLE_X - 0.06), 0, 0), new THREE.Vector3(s * (KNUCKLE_X + 0.07), 0, 0), 0.098, 0.098, 12), ...DARK));
    // spindle sleeve: continues the beam into the rim (open ends, buried in the collar/flange)
    axleParts.push(paint(cylAt(new THREE.Vector3(s * (KNUCKLE_X + 0.04), 0, 0), new THREE.Vector3(s * (HALF_BEAM - 0.03), 0, 0), 0.062, 0.054, 10, true), ...BRIGHT));
    // end flange on the hub centre plane: the axle's visible end is dead centre in the tyre
    axleParts.push(paint(cylAt(new THREE.Vector3(s * (HALF_BEAM - 0.03), 0, 0), new THREE.Vector3(s * HALF_BEAM, 0, 0), 0.088, 0.082, 12), ...DARK));
  }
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
  // 32, not 25: the four spare slots are the buckled 4-link drawn as two halves each
  // (lower + upper on the failed side). Same InstancedMesh, no extra draw call.
  const LINK_CAP = 32;
  const instLink = new THREE.InstancedMesh(geoUnitLink, matChrome, LINK_CAP);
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
  // Two frames meet here, and keeping them apart is what makes a solid axle read as one:
  //
  //   body space   what root.children live in: +Z forward, +Y up, origin on the suspension
  //                attach plane. The four HUB ATTACH POINTS are exact in it every frame — they
  //                are the transforms the wheels themselves are drawn with, handed over by
  //                truck.ts straight from Jolt's wheel-local transform.
  //   axle space   each axle's own frame: origin at the midpoint of its two hubs, +X along the
  //                hub-to-hub line, +Y as upright as the body allows. The tube, diff, pinion,
  //                link brackets and sway bar are authored in it, so every mount on the housing
  //                is a constant point in it and follows the housing wherever it rolls.
  //
  // A SOLID AXLE IS ONE TUBE, so it has one motion the wheels cannot describe for it: it ROLLS
  // about the truck's longitudinal axis until both ends are back on their hubs. The axle's own
  // +X IS the hub-to-hub vector — that is what puts the tube through both hubs at any
  // articulation. The rig this replaces tilted by atan2(yR - yL, track) about +Z instead, which
  // is the same roll with the sign the wrong way round, so it drove both ends OFF their hubs by
  // the full left/right travel difference (measured 66 cm on the rear axle of a truck straddling
  // a berm, 15-20 cm on a moderate one).
  //
  // Steering never turns the tube, the diff or the pinion: on a solid axle only the knuckles
  // pivot about the kingpins, and here the knuckles are the AXLE'S OWN: the beam runs out to
  // the hub centre plane with a collar at the kingpin station (KNUCKLE_X, the tyre's inner
  // edge) and a spindle sleeve into the rim, all of it inside the one rigid instance, so it
  // cannot steer however hard the wheel is turned. The wheel batch's 12-lug Rockwell planetary
  // hub still rides each hub and still steers with its wheel — that is the wheel's own hub, not
  // the axle, and the axle no longer depends on it to reach the tyre: at full lock the hub's
  // inboard face swings 24 cm off the axle's line, and the tube used to end short of the wheel
  // there, in mid-air. So nothing below rotates the housing with the steering wheel; the
  // steering LINKAGE is aimed from those same per-wheel angles, and the driveshaft stays on the
  // diff whatever the wheels are doing.

  /** Rest planes of the four hubs — the numbers the wheels are built on. */
  const HUB_X = HALF_TRACK;              // 1.3589 m
  /** Shock bottom eyes sit this far above the axle centre line. */
  const AXLE_EYE = 0.085;
  const SHAFT_R = 0.030;
  const RAM_ROD_R = 0.022;
  /** Tie rod plane in the front axle's own space (it rides ahead of the tube). */
  const TIE_X = 0.72;
  const TIE_Y = 0.055;
  const TIE_Z = 0.18;
  /** Steering-arm length: how far the tie rod's ends swing round the kingpin per radian. */
  const TIE_ARM = TIE_Z;

  interface ShockRef {
    top: THREE.Vector3;     // fixed top eye on the frame tower (body space)
    axle: number;           // 0 front, 1 rear
    lx: number; lz: number; // bottom eye, in that axle's own space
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
    // the rear instance is the same geometry turned 180 deg (its pinion faces the transfer
    // case), so an axle-space z is mirrored fore/aft on it
    const sgn = front ? 1 : -1;
    for (let e = 0; e < EYE_Z.length; e++) {
      shocks.push({
        top: new THREE.Vector3(side * TOWER_X, TOWER_Y - 0.02, zc + EYE_Z[e]),
        axle: front ? 0 : 1,
        lx: sgn * side * 0.72,           // the shock clevis on the tube
        lz: sgn * EYE_Z[e],
        res: true,                       // EVERY shock carries its own external (piggyback)
                                         // reservoir canister: two shafts per corner, four tubes.
                                         // (FELD: 2 shocks per corner; the reservoir IS the gas
                                         // spring's volume — the physics keeps 2 shafts, see
                                         // truck.ts GAS_SHAFT_AREA / the gas volume k_vol)
      });
    }
  }

  interface LinkRef {
    /** Fixed end: the frame / transfer-case mount in body space. Never moves. */
    a: THREE.Vector3;
    /** Axle the moving end rides on (0 front, 1 rear). */
    axle: number;
    /** Moving end in that axle's OWN space. */
    lx: number; ly: number; lz: number;
    /** A rigid part whose BOTH ends ride the axle (the steering ram bodies). */
    both?: boolean;
    l2x?: number; l2y?: number; l2z?: number;
    r: number;
    /**
     * Body +X sign of a REAR 4-link trailing arm that buckles when the link fails.
     * 0 (or absent) = hardware that stays straight. +1 = left bar, -1 = right bar.
     */
    buckle?: number;
  }
  const links: LinkRef[] = [];

  for (const front of [true, false]) {
    const dir = front ? 1 : -1;
    const end = front ? 0 : 1;
    const sgn = front ? 1 : -1;      // the rear instance is turned 180 deg about Y
    for (const side of [1, -1]) {
      const sx = sgn * side;         // which side of the housing this corner's bracket is on
      // lower trailing arm: frame floor to the bottom link bracket on the tube.
      // Only the REAR pair buckles — the damage model bends the rear 4-link.
      links.push({
        a: new THREE.Vector3(side * 0.58, -0.10, dir * 0.62), axle: end,
        lx: sx * 0.58, ly: -0.095, lz: -0.10, r: 0.030,
        buckle: front ? 0 : side,
      });
      // upper trailing arm: belt rail to the top link bracket
      links.push({
        a: new THREE.Vector3(side * 0.56, 0.24, dir * 0.80), axle: end,
        lx: sx * 0.52, ly: 0.125, lz: 0, r: 0.030,
        buckle: front ? 0 : side,
      });
      // sway bar end link: frame rail to the sway arm on the housing
      links.push({
        a: new THREE.Vector3(side * 0.56, 0.22, dir * 1.05), axle: end,
        lx: sx * 0.62, ly: 0.24, lz: -0.16, r: 0.016,
      });
      // limit strap
      links.push({
        a: new THREE.Vector3(side * 0.54, 0.28, dir * 1.14), axle: end,
        lx: sx * 0.64, ly: 0.10, lz: 0.06, r: 0.009,
      });
    }
    // panhard / track bar: across the frame to the bracket on the housing's far side
    links.push({
      a: new THREE.Vector3(-0.58, 0.04, dir * 1.78), axle: end,
      lx: sgn * 0.60, ly: 0.04, lz: 0.10, r: 0.024,
    });
  }
  // driveshafts: transfer case out to each pinion yoke. The pinion is a fixed point in AXLE
  // space, so the shaft stays on the diff through any roll, pitch and steering angle.
  links.push({
    a: new THREE.Vector3(0.10, -0.16, 0.32), axle: 0,
    lx: 0, ly: 0.02, lz: -0.34, r: 0.042,
  });
  links.push({
    a: new THREE.Vector3(0, -0.12, -0.06), axle: 1,
    lx: 0, ly: 0.02, lz: -0.34, r: 0.042,
  });
  // steering ram bodies: bolted to the FRONT tube, so both ends are axle-space points and the
  // ram rolls with the housing instead of hanging at a corner's height
  for (const side of [1, -1]) {
    links.push({
      a: new THREE.Vector3(), axle: 0,
      lx: side * 0.30, ly: AXLE_EYE - 0.02, lz: 0.62,
      both: true, l2x: side * 0.30, l2y: AXLE_EYE - 0.02, l2z: 0.36, r: 0.034,
    });
  }
  // tie rod: aimed between the two front knuckle arms in update() (last instance)
  const TIE_ROD_IDX = links.length;
  links.push({
    a: new THREE.Vector3(), axle: 0, lx: TIE_X, ly: TIE_Y, lz: TIE_Z, r: 0.018,
  });
  // Two spare pairs (lower + upper on the failed side), each drawn as two halves when
  // the bar is kinked. An unwritten instance would sit at the origin at unit scale, so
  // `count` stays at the straight rods until a bend actually claims the spare slots.
  const KINK0 = links.length;
  if (KINK0 + 4 > LINK_CAP) throw new Error(`chassisDetail: ${KINK0} link instances plus a kink, ${LINK_CAP} allocated`);
  instLink.count = KINK0;

  // ---- per-frame scratch (no allocation in update) ---------------------------------------
  const lenM = [0, 0, 0, 0];
  /** The four hub attach points this frame, in body space. */
  const attach = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  /** Each axle's live frame: origin (hub midpoint) and the basis that puts +X on hub-to-hub. */
  const axOrigin = [new THREE.Vector3(), new THREE.Vector3()];
  const axQuat = [new THREE.Quaternion(), new THREE.Quaternion()];
  /** Each axle's live +X stretch: the hub span over the rest span the beam is authored at. */
  const axScale = [1, 1];
  /** Live steer angle per corner (radians, + = left), from the wheels themselves. */
  const steerRad = [0, 0, 0, 0];
  /** Tie rod ends, body space (index 0 = the +X front knuckle, 1 = the -X one). */
  const tieEnd = [new THREE.Vector3(), new THREE.Vector3()];
  const _xA = new THREE.Vector3();
  const _yA = new THREE.Vector3();
  const _zA = new THREE.Vector3();
  const _basis = new THREE.Matrix4();
  /** Kink joint, and the body-space bow applied at the middle of a buckled bar. */
  const _mid = new THREE.Vector3();
  const _bend = new THREE.Vector3();
  /**
   * Readback for probes. `midCm` is how far the buckled bar's midpoint sits off the straight
   * chord; `axleYawDeg` is the rear housing's yaw (it equals linkSteer). Mutated in place.
   */
  const bendRead = { midCm: 0, axleYawDeg: 0, side: 0 };
  // The static pose the detail draws before it is ever handed live telemetry: the ride length the
  // truck actually rests at (0.553 m on both axles at the stock travel — see SUSP_RIDE_LEN).
  const REST_SUSP = opts.rideLen ?? 0.553;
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

  /** A mount on an axle: axle-space point -> body space, through the live instance frame. */
  const axlePoint = (end: number, lx: number, ly: number, lz: number, out: THREE.Vector3): THREE.Vector3 =>
    out.set(lx * axScale[end], ly, lz).applyQuaternion(axQuat[end]).add(axOrigin[end]);

  const update = (tel: ChassisTelemetry, _dt = 0, steer = 0): void => {
    // 1. live suspension length per corner, clamped to the truck's own limits
    const src = tel && tel.suspIn ? tel.suspIn : null;
    for (let i = 0; i < 4; i++) {
      const v = src ? src[i] : undefined;
      const inches = typeof v === 'number' && isFinite(v) ? v : REST_SUSP / INCH;
      const m = inches * INCH;
      const lo = suspMinCorner[i], hi = suspMaxCorner[i];
      lenM[i] = m < lo ? lo : m > hi ? hi : m;
    }

    // 2. the four hub attach points, in the frame the wheels are drawn in. truck.ts hands over
    // the real wheel transforms; without them (headless probes) they are rebuilt from the
    // lengths above on the very planes the wheels are built on, which is the same rest pose.
    const hubSrc = tel ? tel.hub : null;
    for (let i = 0; i < 4; i++) {
      const h = hubSrc ? hubSrc[i] : undefined;
      const a = attach[i];
      if (h && isFinite(h.x) && isFinite(h.y) && isFinite(h.z)) a.copy(h);
      else a.set(CORNER_SIDE[i] * HUB_X, -lenM[i], CORNER_FRONT[i] ? HALF_BASE : -HALF_BASE);
    }
    // per-wheel steer angles: the front pair is the steering (a snapped tie rod gives the two
    // wheels their own wander), the rear pair the 4WS/CRAB offset. `steer` is the FL fallback.
    const steerSrc = tel ? tel.steer : null;
    for (let i = 0; i < 4; i++) {
      const v = steerSrc ? steerSrc[i] : undefined;
      steerRad[i] = typeof v === 'number' && isFinite(v) ? v : (i < 2 ? steer : 0);
    }
    // Bent 4-link: the rear housing is held in yaw by its four links, so a bent set really does
    // turn the TUBE (both rear wheels carry that toe). 4WS / CRAB rear steer does NOT — a
    // steering angle on a solid axle pivots the outer knuckle, never the housing.
    // Negative linkSteer is a LEFT pull (src/damage.ts): the axle toes the other way. This yaw
    // is that skew exactly — both rear hubs rotate about their midpoint, so the housing sits
    // cocked and the truck turns toward the bend. 4WS / CRAB never reaches this path.
    const skew = tel && typeof tel.linkSteer === 'number' && isFinite(tel.linkSteer) ? tel.linkSteer : 0;
    const pullSide = skew < 0 ? 1 : skew > 0 ? -1 : 0;
    const skewAbs = Math.abs(skew);
    if (skew !== 0) {
      _a.copy(attach[2]).add(attach[3]).multiplyScalar(0.5);
      _q.setFromAxisAngle(UP, skew);
      attach[2].sub(_a).applyQuaternion(_q).add(_a);
      attach[3].sub(_a).applyQuaternion(_q).add(_a);
    }

    // 3. both solid axles: origin at the hub midpoint, +X straight down the hub-to-hub line and
    // +Y as upright as the body allows. That single basis is the whole articulation — roll,
    // pitch and yaw all fall out of where the two hubs actually are, so the tube passes through
    // both hubs however uneven the ground is. Nothing here reads the steering.
    for (let end = 0; end < 2; end++) {
      const A = attach[end * 2];             // the +X (left) hub
      const B = attach[end * 2 + 1];
      axOrigin[end].copy(A).add(B).multiplyScalar(0.5);
      // the beam is authored along +X; the rear instance is the same geometry turned 180 deg so
      // its pinion faces the transfer case, which makes its +X the RIGHT hub
      if (end === 0) _xA.subVectors(A, B); else _xA.subVectors(B, A);
      const l = _xA.length();
      if (l < 1e-5) _xA.set(end === 0 ? 1 : -1, 0, 0); else _xA.multiplyScalar(1 / l);
      _yA.copy(UP).addScaledVector(_xA, -UP.dot(_xA));
      if (_yA.lengthSq() < 1e-8) _yA.set(0, 0, 1);
      _yA.normalize();
      _zA.crossVectors(_xA, _yA);
      axQuat[end].setFromRotationMatrix(_basis.makeBasis(_xA, _yA, _zA));
      // The beam is authored to END on the hub centre planes at the rest track. The hubs are
      // where the wheels are actually drawn, and their span grows with articulation (up to
      // 6 cm at a full split), so the instance's own +X is stretched by the ratio — the tube's
      // outer ends then sit EXACTLY on both hub centres, i.e. dead centre in each tyre, in every
      // pose. Everything authored in axle space scales with it (see axlePoint), so no mount on
      // the housing comes off it.
      axScale[end] = l > 1e-5 ? (l * 0.5) / HUB_X : 1;
      setInstance(instAxle, end, axOrigin[end], axQuat[end], axScale[end], 1, 1);
    }

    // 4. shocks: the body aims down from its fixed top eye to the clevis on the tube (which now
    // rolls with the housing), and the polished shaft fills what is left
    let shockI = 0;
    let shaftI = 0;
    let resI = 0;
    for (let i = 0; i < SHOCK_SLOTS; i++) {
      const sh = shocks[i];
      axlePoint(sh.axle, sh.lx, AXLE_EYE, sh.lz, _b);
      _c.subVectors(_b, sh.top);
      const len = _c.length();
      if (len < 1e-4) continue;
      _c.multiplyScalar(1 / len);
      _q.setFromUnitVectors(UP, _c);
      setInstance(instShock, shockI++, sh.top, _q, 1, 1, 1);
      if (sh.res) setInstance(instRes, resI++, sh.top, _q, 1, 1, 1);
      _a.copy(sh.top).addScaledVector(_c, BODY_TO_SHAFT);
      setInstance(instShaft, shaftI++, _a, _q, SHAFT_R, Math.max(0.015, len - BODY_TO_SHAFT), SHAFT_R);
    }

    // 5. the steering arms: the tie rod rides the two FRONT knuckles, so each of its ends is
    // carried round its own kingpin by its OWN wheel's steer angle. Both arms point the same way,
    // so the bar TRANSLATES with the average angle and yaws / stretches with the difference —
    // zero with an intact tie rod, wide when one has snapped and its wheel wanders.
    for (let i = 0; i < 2; i++) {
      const d = steerRad[i];
      tieEnd[i].set(
        CORNER_SIDE[i] * TIE_X * axScale[0] - TIE_ARM * Math.sin(d),
        TIE_Y,
        TIE_Z + TIE_ARM * (1 - Math.cos(d)),
      );
      tieEnd[i].applyQuaternion(axQuat[0]).add(axOrigin[0]);      // axle space -> body space
    }

    // 6. links, panhard bars, sway links, limit straps, driveshafts, ram bodies: every moving
    // end is a mount ON THE AXLE, so it is a constant point in axle space and it rolls, pitches
    // and yaws with the housing — nothing floats above the dirt or hangs off a tyre.
    //
    // A failed rear 4-link buckles the lower AND upper bar on the pull side. The straight
    // instance would still be a chord between the eyes, so those two rods are hidden and the
    // spare slots draw each as two halves meeting off the chord — a kink, same draw call.
    // 18 cm outboard and 10 cm down at 0.055 rad, so it still reads when the skew is only a
    // few degrees. It scales with linkSteer but stops short of the tyre's inner sidewall
    // (the cocked axle already walks the eye outboard).
    _xA.set(1, 0, 0).applyQuaternion(axQuat[1]);
    bendRead.side = pullSide;
    bendRead.axleYawDeg = Math.atan2(_xA.z, -_xA.x) * (180 / Math.PI);
    bendRead.midCm = 0;
    let kinkN = 0;
    const kinkWant = pullSide === 0 ? 0 : Math.min(0.20, (skewAbs / 0.055) * 0.18);
    for (let i = 0; i < links.length; i++) {
      if (i === TIE_ROD_IDX) continue;
      const l = links[i];
      if (l.both) {
        axlePoint(l.axle, l.lx, l.ly, l.lz, _a);
        axlePoint(l.axle, l.l2x as number, l.l2y as number, l.l2z as number, _b);
      } else {
        _a.copy(l.a);
        axlePoint(l.axle, l.lx, l.ly, l.lz, _b);
      }
      const room = 0.78 - Math.abs((_a.x + _b.x) * 0.5);
      const kinkLat = Math.min(kinkWant, Math.max(0, room));
      if (l.buckle && l.buckle === pullSide && kinkLat > 0.012) {
        _bend.set(pullSide * kinkLat, -kinkLat * (0.10 / 0.18), 0);
        _mid.copy(_a).add(_b).multiplyScalar(0.5).add(_bend);
        setSpan(instLink, KINK0 + kinkN, _a, _mid, l.r);
        setSpan(instLink, KINK0 + kinkN + 1, _mid, _b, l.r);
        kinkN += 2;
        // A zero scale makes the instance normal matrix singular (normalize(0) → NaN → bloom
        // smears the frame). A 1 mm stub at the eye is invisible and stays finite.
        setInstance(instLink, i, _a, _q, l.r, 0.001, l.r);
        if (bendRead.midCm === 0) bendRead.midCm = _bend.length() * 100;
      } else {
        setSpan(instLink, i, _a, _b, l.r);
      }
    }
    setSpan(instLink, TIE_ROD_IDX, tieEnd[0], tieEnd[1], links[TIE_ROD_IDX].r);
    instLink.count = kinkN > 0 ? KINK0 + kinkN : KINK0;

    // 7. ram rods: from the gland on the ram body (bolted to the tube) out to the tie rod, and
    // the point they reach is the one AT THE RAM'S OWN STATION along the bar — so the rod stays
    // coaxial with its body at full lock, and still follows the tie rod when a snapped one hangs
    // at an angle between two different knuckle angles
    for (let s = 0; s < RAM_SLOTS; s++) {
      const side = s === 0 ? 1 : -1;
      const lx = side * 0.30;
      axlePoint(0, lx, AXLE_EYE - 0.02, 0.36, _a);                  // ram rod gland
      const span = tieEnd[1].x - tieEnd[0].x;
      const t = Math.abs(span) > 1e-4 ? (lx - tieEnd[0].x) / span : 0;
      _b.lerpVectors(tieEnd[0], tieEnd[1], t);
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
  triangles += triCount(geoUnitLink, KINK0 + 4);
  triangles += triCount(geoAxle, 2);
  drawCalls += instanced.length;

  const stats: ChassisStats = {
    nodes: nodes.size, edges: edges.length + bentRuns.length, triangles, drawCalls,
    enginePlacement: PLACEMENT, engineZ: EZ, radiatorZ: RZ,
  };
  // handy for probes: the live object is reachable from the scene graph
  group.userData.chassis = { update, stats, shocks, links, group, bend: bendRead };

  /**
   * Release everything this build owns. Geometries are deduped (a geometry shared between a
   * static mesh and an instanced one is disposed once) and only the materials created HERE are
   * disposed — `mats.frame` / `mats.rubber` belong to the truck and carry its maps.
   */
  const ownedMats: THREE.Material[] = [matChrome, matShaft, matShock, matAlu, matRed, matAnod, matAxle];
  const dispose = (): void => {
    const geos = new Set<THREE.BufferGeometry>();
    group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && m.geometry) geos.add(m.geometry);
    });
    for (const g of geos) g.dispose();
    for (const m of ownedMats) m.dispose();
    group.removeFromParent();
    group.clear();
    group.userData.chassis = null;
  };

  return { group, update, stats, dispose };
}
