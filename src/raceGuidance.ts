/**
 * src/raceGuidance.ts — "WHERE DO I GO?" for RACE mode. Everything the driver sees on the
 * track that is not a truck or the arena: the gate you drive through, the path along the
 * dirt, and the arrows in the air.
 *
 * WHAT IT DRAWS (all of it visual-only: no colliders, nothing physical, no shadow casters)
 *
 *   1. THE GATE YOU DRIVE THROUGH — one big translucent panel standing across the finish
 *      line, spanning both lanes plus a margin, ~5.6 m tall: a chequered top band, FINISH
 *      text, bright end posts and a faint fill so the truck visibly passes THROUGH it. The
 *      start gate is the same idea in green; on the two real racing tracks the level's own
 *      start and finish gates are the SAME line, so the panel becomes one combined
 *      START · FINISH gate instead of two panels on top of each other. The two mid-lap
 *      checkpoints are deliberately quieter: two slim posts and a thin translucent ribbon.
 *   2. THE PATH — a warm yellow dashed centre-line ribbon draped on the dirt along the
 *      PLAYER's lane (the opponent's lane is left unmarked), with dashes that flow forward
 *      from the truck.
 *   3. THE ARROWS — floating chevrons every ~10 m along the player's lane, ~4.2 m above the
 *      dirt, tilted so a chase camera sees the face of the arrow rather than its edge, and
 *      pulsing brightest for the next couple ahead of the truck.
 *   4. THE BEACON — a tall pulsing column of light dropped on the NEXT gate (checkpoint or
 *      finish) so it can be found from anywhere in the arena.
 *
 * COST / DESIGN RULES
 *   - 4 draw calls TOTAL: the gate panels + the checkpoint ribbons are one merged
 *     BufferGeometry sharing one atlas texture (1 draw call), the arrows are ONE
 *     InstancedMesh with per-instance colour (1), the lane ribbon is one mesh with a
 *     scrolling dash texture (1), the beacon is one mesh (1).
 *   - No per-frame allocation: every matrix/quaternion/colour is a scratch object reused.
 *   - Additive blending, depthWrite off, DoubleSide: the panels never z-fight the scene and
 *     never hide the truck, and they read as bright under the iPhone preset's bloom-OFF
 *     pipeline (no reliance on a bloom pass).
 *   - Built when a race starts, `setVisible(false)` the moment race mode ends: freestyle and
 *     practice never see a single vertex of it, and nothing is allocated for them.
 */
import * as THREE from 'three';
import { Path2, pointAt } from './aiDriver';

// ------------------------------------------------------------------ constants ---

/** Metres between the floating chevrons along the player's lane. */
const ARROW_SPACING = 10;
/** Chevrons per lane: hard cap so a silly layout cannot flood the instanced mesh. */
const ARROW_MAX = 40;
/** Height of the chevrons above the dirt (m). */
const ARROW_HEIGHT = 4.2;
/** Radians the chevron's forward axis is tipped up. A chevron lying flat is edge-on to the
 *  chase camera (which sits ~4.9 m up and 12.4 m back); tipping it ~38 deg puts its face
 *  square in front of the driver while the arrow still clearly points along the lane. */
const ARROW_TILT = 0.66;
/** Chevron half extents in its own plane (m): 2.1 m wide, 1.7 m long, a fat band so the two
 *  arms read as ONE arrow from 30 m rather than as two separate wedges. */
const ARROW_HALF_W = 1.05;
const ARROW_LEN = 1.70;
const ARROW_THICK = 0.62;

/** Lane ribbon: half width (m), sample spacing (m), lift above the dirt (m). */
const RIBBON_HALF_W = 0.70;
const RIBBON_STEP = 1.7;
const RIBBON_LIFT = 0.06;
/** Metres of lane per dash repeat, and how fast (m/s) the dashes travel forward. */
const RIBBON_PERIOD = 3.4;
const RIBBON_FLOW = 5.5;

/** Gate panel height (m) above the lowest ground across the panel. */
const GATE_H = 5.6;
/** Checkpoint marker: width (m) and ribbon height (m). */
const CHECK_W = 9.0;
const CHECK_H = 2.0;
/** Beacon column height (m) and its radii (m). */
const BEACON_H = 11;
const BEACON_R0 = 1.15;
const BEACON_R1 = 0.22;
/** Chevrons this far ahead of the truck (m) are hidden: behind the truck they sit between the
 *  chase camera and the truck and fill the screen instead of guiding anybody. */
const ARROW_BEHIND_HIDE = 13;

/** THE RAMP'S WHITE LINES (the judged face, see GuidanceLaneInput.jumps): the strip's half width
 *  (m), the sample spacing along the ramp (m) and its lift above the dirt (m). */
const RAMP_LINE_HALF_W = 0.24;
const RAMP_LINE_STEP = 1.5;
const RAMP_LINE_LIFT = 0.09;

/** Warm palette for the player's lane; nothing here touches the opponent's lane.
 *  Deliberately deep orange/yellow: an additive guide that is pale reads WHITE once it lands
 *  on the bright dirt, and a white arrow is a light, not a colour-coded direction. */
const ARROW_RGB: [number, number, number] = [1.0, 0.42, 0.03];

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// -------------------------------------------------------------- public types ---

export type GateKind = 'start' | 'checkpoint' | 'finish';

/** A gate line in the XZ plane: through (x,z), travel normal (nx,nz), line direction (tx,tz). */
export interface GuidancePlane {
  x: number; z: number;
  nx: number; nz: number;
  tx: number; tz: number;
  /** Half the width the gate should span (m). */
  half: number;
}

export interface GuidanceCheckpoint {
  /** Arc distance along ONE lap where the checkpoint is crossed. */
  s: number;
  x: number; z: number;
  nx: number; nz: number;
  tx: number; tz: number;
}

export interface GuidanceLaneInput {
  path: Path2;
  /** Total race distance, laps unrolled (m). */
  length: number;
  lapLength: number;
  laps: number;
  /** True when the lap closes back on itself. */
  closed: boolean;
  checkpoints: GuidanceCheckpoint[];
  /**
   * THE MANDATORY OBSTACLES, in arc length (per lap): the two WHITE LINES are painted here, at
   * +-`halfWidthM` either side of the lane centreline, along the ramp from `s0` to `s1`.
   *
   * This is the single most important presentation item in the rule: Monster Jam points at the
   * paint when it calls the penalty ("if you look at the race ramps on either side of the race
   * ramp, you see the white lines"), and a 5-second penalty judged against an INVISIBLE line reads
   * as random. The lines are static geometry in the existing overlay: no per-frame work at all.
   */
  jumps?: Array<{ s0: number; s1: number; halfWidthM: number }>;
}

export interface GuidanceInput {
  /** lanes[0] is the PLAYER's lane — the only one that gets a ribbon and arrows. */
  lanes: GuidanceLaneInput[];
  finish: GuidancePlane;
  /** The start line, or null when there is none. */
  start: GuidancePlane | null;
  /** The two lanes' combined finish span (m): the panel covers both lanes. */
  laneSpan: number;
}

export interface GuidanceHooks {
  scene: THREE.Scene;
  /** Dirt height under a world point (main.ts's terrainYAt). */
  groundY: (x: number, z: number) => number;
}

export interface NextGate {
  kind: GateKind;
  label: string;
  /** Arc distance still to drive along the lane to reach it (m). */
  aheadM: number;
  /** World centre of the gate (the HUD's bearing is taken to this point). */
  x: number;
  z: number;
}

export interface GuidanceStats {
  built: boolean;
  visible: boolean;
  drawCalls: number;
  tris: number;
  instances: number;
  gates: number;
}

export interface RaceGuidanceApi {
  build(input: GuidanceInput): void;
  setVisible(v: boolean): void;
  /** Once per rendered frame (dt is clamped internally, no allocation). */
  update(dt: number, playerS: number): void;
  nextGate(playerS: number): NextGate;
  stats(): GuidanceStats;
  dispose(): void;
}

// ---------------------------------------------------------------- atlas cells ---

const ATLAS_W = 1024;
const ATLAS_H = 1024;
/** Cell heights: 184 px tall, ~1024 wide (a ~35 m x 5.6 m panel = 6.2:1, the cells are 5.5:1). */
const CELL_H = 184;
interface Cell { x: number; y: number; w: number; h: number; }
const CELL_FINISH: Cell = { x: 0, y: 0, w: ATLAS_W, h: CELL_H };
const CELL_START: Cell = { x: 0, y: CELL_H, w: ATLAS_W, h: CELL_H };
const CELL_CHECK: Cell = { x: 0, y: CELL_H * 2, w: ATLAS_W, h: CELL_H };
const CELL_BOTH: Cell = { x: 0, y: CELL_H * 3, w: ATLAS_W, h: CELL_H };

const IMPACT = 'Impact, "Arial Black", "Haettenschweiler", sans-serif';

/** Chequered band, `rows` tall, across the top of a cell. */
function chequerBand(g: CanvasRenderingContext2D, c: Cell, rows: number, sq: number): void {
  for (let r = 0; r < rows; r++) {
    const y = c.y + r * sq;
    for (let i = 0; i * sq < c.w; i++) {
      const white = (i + r) % 2 === 0;
      g.fillStyle = white ? 'rgba(255,255,255,0.96)' : 'rgba(10,10,14,0.92)';
      g.fillRect(c.x + i * sq, y, sq + 0.5, sq + 0.5);
    }
  }
}

/** The end posts: two bright vertical bars, the "goalposts" of the gate. */
function posts(g: CanvasRenderingContext2D, c: Cell, w: number, colour: string): void {
  g.fillStyle = colour;
  g.fillRect(c.x, c.y, w, c.h);
  g.fillRect(c.x + c.w - w, c.y, w, c.h);
  g.fillStyle = 'rgba(255,255,255,0.55)';
  g.fillRect(c.x + w * 0.34, c.y, w * 0.32, c.h);
  g.fillRect(c.x + c.w - w + w * 0.34, c.y, w * 0.32, c.h);
}

/** Word drawn `n` times across the cell so any slice of a 35 m panel says what it is. */
function repeatText(g: CanvasRenderingContext2D, c: Cell, text: string, n: number, size: number,
  fill: string, y: number): void {
  g.font = `900 ${size}px ${IMPACT}`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let i = 0; i < n; i++) {
    const x = c.x + c.w * ((i + 0.5) / n);
    g.lineWidth = Math.max(5, size * 0.13);
    g.strokeStyle = 'rgba(4,6,10,0.92)';
    g.strokeText(text, x, y);
    g.fillStyle = fill;
    g.fillText(text, x, y);
  }
}

/** The faint translucent wall the truck drives through: brighter up top, fading to the dirt. */
function wallFill(g: CanvasRenderingContext2D, c: Cell, rgb: string, topA: number, botA: number): void {
  const gr = g.createLinearGradient(0, c.y, 0, c.y + c.h);
  gr.addColorStop(0, `rgba(${rgb},${topA})`);
  gr.addColorStop(0.55, `rgba(${rgb},${topA * 0.55})`);
  gr.addColorStop(1, `rgba(${rgb},${botA})`);
  g.fillStyle = gr;
  g.fillRect(c.x, c.y, c.w, c.h);
  // vertical light bars: reads as a lit gate rather than a flat sheet
  for (let i = 1; i < 12; i++) {
    const x = c.x + (c.w * i) / 12;
    g.fillStyle = `rgba(${rgb},${i % 3 === 0 ? 0.16 : 0.07})`;
    g.fillRect(x - 3, c.y, 6, c.h);
  }
}

function drawFinishCell(g: CanvasRenderingContext2D, c: Cell, both: boolean): void {
  wallFill(g, c, '255,244,210', 0.13, 0.03);
  chequerBand(g, c, 2, 28);
  posts(g, c, 24, both ? '#3ff07a' : '#fffbe6');
  // a green stripe under the chequers marks the gate as BOTH start and finish (on the two real
  // racing layouts the level's start and finish gates are one and the same line)
  if (both) {
    g.fillStyle = 'rgba(60,220,110,0.85)';
    g.fillRect(c.x, c.y + 56, c.w, 9);
  }
  repeatText(g, c, 'FINISH', 3, 74, '#ffffff', c.y + c.h * 0.70);
  // a bright lip along the bottom so the line on the dirt is visible from the seat
  g.fillStyle = 'rgba(255,246,213,0.6)';
  g.fillRect(c.x, c.y + c.h - 12, c.w, 12);
  // a thin border all the way round: this is what makes the panel read as a defined
  // translucent SQUARE you drive across rather than a floating banner
  g.strokeStyle = 'rgba(255,252,235,0.8)';
  g.lineWidth = 5;
  g.strokeRect(c.x + 2.5, c.y + 2.5, c.w - 5, c.h - 5);
}

function drawStartCell(g: CanvasRenderingContext2D, c: Cell): void {
  wallFill(g, c, '150,255,190', 0.17, 0.04);
  // green banded top
  for (let i = 0; i * 44 < c.w; i++) {
    g.fillStyle = i % 2 === 0 ? 'rgba(57,211,83,0.95)' : 'rgba(12,60,30,0.9)';
    g.fillRect(c.x + i * 44, c.y, 44, 52);
  }
  posts(g, c, 22, '#9dffbe');
  repeatText(g, c, 'START', 3, 62, '#d8ffe8', c.y + c.h * 0.68);
  g.fillStyle = 'rgba(160,255,200,0.45)';
  g.fillRect(c.x, c.y + c.h - 10, c.w, 10);
  g.strokeStyle = 'rgba(200,255,225,0.75)';
  g.lineWidth = 5;
  g.strokeRect(c.x + 2.5, c.y + 2.5, c.w - 5, c.h - 5);
}

function drawCheckCell(g: CanvasRenderingContext2D, c: Cell): void {
  // deliberately quiet: two slim posts and a thin translucent ribbon, nothing like a wall
  g.fillStyle = 'rgba(190,240,255,0.80)';
  g.fillRect(c.x, c.y, 14, c.h);
  g.fillRect(c.x + c.w - 14, c.y, 14, c.h);
  const gr = g.createLinearGradient(0, c.y, 0, c.y + c.h);
  gr.addColorStop(0, 'rgba(120,220,255,0.0)');
  gr.addColorStop(0.34, 'rgba(120,220,255,0.30)');
  gr.addColorStop(0.50, 'rgba(160,235,255,0.46)');
  gr.addColorStop(0.66, 'rgba(120,220,255,0.30)');
  gr.addColorStop(1, 'rgba(120,220,255,0.0)');
  g.fillStyle = gr;
  g.fillRect(c.x, c.y, c.w, c.h);
  // chevrons on the ribbon
  g.strokeStyle = 'rgba(235,252,255,0.85)';
  g.lineWidth = 10;
  g.lineJoin = 'miter';
  for (let i = 0; i < 6; i++) {
    const x = c.x + c.w * ((i + 0.5) / 6);
    const y = c.y + c.h * 0.5;
    g.beginPath();
    g.moveTo(x - 22, y - 20);
    g.lineTo(x + 16, y);
    g.lineTo(x - 22, y + 20);
    g.stroke();
  }
}

function makeGateAtlas(): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = ATLAS_W;
  cv.height = ATLAS_H;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, ATLAS_W, ATLAS_H);
  drawFinishCell(g, CELL_FINISH, false);
  drawStartCell(g, CELL_START);
  drawCheckCell(g, CELL_CHECK);
  drawFinishCell(g, CELL_BOTH, true);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

/** The UV rect of a cell (flipY: canvas row 0 is v 1). */
function cellUV(c: Cell): { u0: number; u1: number; v0: number; v1: number } {
  const pad = 3;
  return {
    u0: c.x / ATLAS_W,
    u1: (c.x + c.w) / ATLAS_W,
    v1: 1 - c.y / ATLAS_H,
    v0: 1 - (c.y + c.h) / ATLAS_H,
  };
}

// ------------------------------------------------------------- lane ribbon tex ---

/** The scrolling dash strip: a faint lane-wide wash, a bright dash and a chevron head. */
function makeRibbonTexture(): THREE.CanvasTexture {
  const W = 128, H = 256;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, W, H);
  // soft wash so the lane is readable even between the dashes — kept FAINT: additive black is
  // nothing, so the gaps between the dashes are what make the line read as dashes and not as
  // one continuous smear of light
  const wash = g.createLinearGradient(0, 0, W, 0);
  wash.addColorStop(0, 'rgba(255,214,60,0.0)');
  wash.addColorStop(0.22, 'rgba(255,214,60,0.10)');
  wash.addColorStop(0.5, 'rgba(255,228,120,0.18)');
  wash.addColorStop(0.78, 'rgba(255,214,60,0.10)');
  wash.addColorStop(1, 'rgba(255,214,60,0.0)');
  g.fillStyle = wash;
  g.fillRect(0, 0, W, H);
  // the travelling chevron: v = 0 is the BOTTOM of the canvas (flipY), so a chevron whose
  // apex sits at higher canvas-y points along +v = forward along the lane
  g.strokeStyle = 'rgba(255,250,215,1)';
  g.lineWidth = 22;
  g.lineJoin = 'miter';
  const cy = H * 0.62;
  g.beginPath();
  g.moveTo(W * 0.10, cy + 66);
  g.lineTo(W * 0.5, cy - 36);
  g.lineTo(W * 0.90, cy + 66);
  g.stroke();
  // a solid dash behind the chevron
  g.fillStyle = 'rgba(255,238,150,0.95)';
  g.fillRect(W * 0.16, H * 0.06, W * 0.68, H * 0.20);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

// ------------------------------------------------------------------ chevron geo ---

/** A flat chevron in the XZ plane, pointing +Z, centred on the origin. */
function makeChevronGeometry(): THREE.BufferGeometry {
  const hw = ARROW_HALF_W, len = ARROW_LEN, th = ARROW_THICK;
  // outer V (leading edge) and inner V (trailing edge), the band between them is the arrow
  const outerL = [-hw, 0, -len * 0.5];
  const outerA = [0, 0, len * 0.5];
  const outerR = [hw, 0, -len * 0.5];
  const innerL = [-hw, 0, -len * 0.5 + th];
  const innerA = [0, 0, len * 0.5 - th];
  const innerR = [hw, 0, -len * 0.5 + th];
  const verts = [
    ...outerL, ...outerA, ...innerA, ...outerL, ...innerA, ...innerL,
    ...outerA, ...outerR, ...innerR, ...outerA, ...innerR, ...innerA,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  geo.computeBoundingSphere();
  return geo;
}

// --------------------------------------------------------------------- factory ---

interface Target {
  kind: GateKind;
  label: string;
  s: number;
  x: number;
  z: number;
}

const EMPTY_GATE: NextGate = { kind: 'finish', label: 'FINISH', aheadM: 0, x: 0, z: 0 };

export function createRaceGuidance(hooks: GuidanceHooks): RaceGuidanceApi {
  const groundY = hooks.groundY;

  const group = new THREE.Group();
  group.name = 'raceGuidance';
  group.visible = false;
  hooks.scene.add(group);

  // scratch (never re-allocated per frame)
  const _v = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _e = new THREE.Euler();
  const _m = new THREE.Matrix4();
  const _s = new THREE.Vector3();
  const _c = new THREE.Color();

  let gateMesh: THREE.Mesh | null = null;
  let gateMat: THREE.MeshBasicMaterial | null = null;
  let gateTex: THREE.CanvasTexture | null = null;
  let ribbonMesh: THREE.Mesh | null = null;
  let ribbonMat: THREE.MeshBasicMaterial | null = null;
  let ribbonTex: THREE.CanvasTexture | null = null;
  let arrows: THREE.InstancedMesh | null = null;
  let arrowMat: THREE.MeshBasicMaterial | null = null;
  let arrowGeo: THREE.BufferGeometry | null = null;
  let beacon: THREE.Mesh | null = null;
  let beaconMat: THREE.MeshBasicMaterial | null = null;
  let beaconGeo: THREE.BufferGeometry | null = null;
  /** The ramp lines: one static mesh, one draw call, built once (see GuidanceLaneInput.jumps). */
  let rampLines: THREE.Mesh | null = null;
  let rampMat: THREE.MeshBasicMaterial | null = null;

  let built = false;
  let visible = false;
  let timeS = 0;
  let tris = 0;

  // per-arrow state (allocated once at build)
  let arrowCount = 0;
  const arrowS: number[] = [];
  const arrowX: number[] = [];
  const arrowZ: number[] = [];
  const arrowY: number[] = [];
  const arrowYaw: number[] = [];

  /** Metres of ONE lap to wrap the chevron lookahead by, or 0 when the lane does not close. */
  let lapWrap = 0;
  let closed = true;
  let targets: Target[] = [];

  const disposeObj = (o: THREE.Mesh | THREE.InstancedMesh | null, geo?: THREE.BufferGeometry | null,
    mat?: THREE.Material | null): void => {
    if (!o) return;
    group.remove(o);
    (geo ?? (o.geometry as THREE.BufferGeometry))?.dispose?.();
    (mat ?? (o.material as THREE.Material))?.dispose?.();
  };

  function clear(): void {
    disposeObj(gateMesh, null, gateMat);
    disposeObj(ribbonMesh, null, ribbonMat);
    disposeObj(rampLines, null, rampMat);
    if (arrows) { group.remove(arrows); arrows.dispose(); }
    if (arrowGeo) arrowGeo.dispose();
    if (arrowMat) arrowMat.dispose();
    disposeObj(beacon, beaconGeo, beaconMat);
    gateTex?.dispose();
    ribbonTex?.dispose();
    gateMesh = null; gateMat = null; gateTex = null;
    ribbonMesh = null; ribbonMat = null; ribbonTex = null;
    rampLines = null; rampMat = null;
    arrows = null; arrowMat = null; arrowGeo = null;
    beacon = null; beaconMat = null; beaconGeo = null;
    arrowCount = 0; arrowS.length = 0; arrowX.length = 0; arrowZ.length = 0;
    arrowY.length = 0; arrowYaw.length = 0;
    targets = [];
    tris = 0;
    built = false;
  }

  /** The ground under a gate: lowest sample across its width, so it never floats. */
  function gateGround(cx: number, cz: number, tx: number, tz: number, half: number): { lo: number; mid: number } {
    const mid = groundY(cx, cz);
    let lo = mid;
    for (let i = -2; i <= 2; i++) {
      if (i === 0) continue;
      const k = (half * i) / 2;
      const h = groundY(cx + tx * k, cz + tz * k);
      if (h < lo) lo = h;
    }
    return { lo, mid };
  }

  /**
   * Highest dirt sample in a small cross around (x,z).
   *
   * `groundY` is `arena.dirt.heightAt`, which returns the NEAREST VERTEX of the 0.5 m terrain
   * grid — not the triangle the GPU draws there. On a bank the drawn surface can sit up to
   * ~15 cm ABOVE that vertex (a quarter of a cell of slope), so a ribbon draped on heightAt
   * alone vanishes into the dirt for most of its length. Taking the highest of four samples a
   * quarter of a cell around the point keeps the whole strip on top of the mesh; on flat
   * ground all five agree and it costs nothing visually.
   */
  function drapeY(x: number, z: number): number {
    let h = groundY(x, z);
    const d = 0.26;
    const a = groundY(x + d, z); if (a > h) h = a;
    const b = groundY(x - d, z); if (b > h) h = b;
    const c = groundY(x, z + d); if (c > h) h = c;
    const e = groundY(x, z - d); if (e > h) h = e;
    return h;
  }

  // ---- the batched gate quads -------------------------------------------------

  interface QuadBatch {
    pos: number[];
    uv: number[];
    idx: number[];
  }
  const batch: QuadBatch = { pos: [], uv: [], idx: [] };

  /**
   * One vertical gate quad: from the driver's bottom-left, corner order left->right and
   * bottom->top so the texture reads the right way round when approached along the travel
   * direction (the plane's tangent IS the driver's right).
   */
  function addGate(gate: GuidancePlane, halfW: number, height: number, cell: Cell,
    lift = 0): void {
    const { tx, tz } = gate;
    const g0 = gateGround(gate.x, gate.z, tx, tz, halfW);
    const yBot = g0.lo - 0.25 + lift;
    const yTop = g0.mid + height;
    const p = batch.pos, uv = batch.uv, ix = batch.idx;
    const base = p.length / 3;
    // 4 corners: BL, BR, TR, TL
    p.push(gate.x - tx * halfW, yBot, gate.z - tz * halfW);
    p.push(gate.x + tx * halfW, yBot, gate.z + tz * halfW);
    p.push(gate.x + tx * halfW, yTop, gate.z + tz * halfW);
    p.push(gate.x - tx * halfW, yTop, gate.z - tz * halfW);
    const r = cellUV(cell);
    uv.push(r.u0, r.v0, r.u1, r.v0, r.u1, r.v1, r.u0, r.v1);
    ix.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  // ---- build ------------------------------------------------------------------

  function build(input: GuidanceInput): void {
    clear();
    const lane0 = input.lanes[0];
    if (!lane0 || lane0.path.pts.length < 2) return;
    closed = !!lane0.closed;
    lapWrap = closed ? Math.max(1, lane0.lapLength) : 0;

    // ---------- 1. the gate panels (one merged geometry, one atlas) ----------
    const spanHalf = Math.max(4, input.laneSpan * 0.5 + 5);
    const finHalf = clamp(Math.max(input.finish.half, spanHalf), 6, 26);
    const startSame = !!input.start &&
      Math.hypot(input.start.x - input.finish.x, input.start.z - input.finish.z) < 8;
    addGate(input.finish, finHalf, GATE_H, startSame ? CELL_BOTH : CELL_FINISH);
    if (input.start && !startSame) {
      const stHalf = clamp(Math.max(input.start.half, spanHalf), 6, 26);
      addGate(input.start, stHalf, GATE_H * 0.85, CELL_START);
    }
    for (const cp of lane0.checkpoints) {
      addGate({ x: cp.x, z: cp.z, nx: cp.nx, nz: cp.nz, tx: cp.tx, tz: cp.tz, half: CHECK_W * 0.5 },
        CHECK_W * 0.5, CHECK_H, CELL_CHECK);
    }
    if (batch.pos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(batch.pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(batch.uv, 2));
      geo.setIndex(batch.idx);
      geo.computeBoundingSphere();
      gateTex = makeGateAtlas();
      gateMat = new THREE.MeshBasicMaterial({
        map: gateTex,
        color: new THREE.Color(1.04, 1.04, 1.04),
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        // additive blending is order-independent, so the back/front two-pass render three does
        // for a double-sided transparent material buys nothing and costs a second draw call
        forceSinglePass: true,
        toneMapped: true,
      });
      gateMesh = new THREE.Mesh(geo, gateMat);
      gateMesh.name = 'raceGates';
      gateMesh.renderOrder = 6;
      gateMesh.frustumCulled = true;
      group.add(gateMesh);
      tris += batch.idx.length / 3;
    }
    batch.pos.length = 0; batch.uv.length = 0; batch.idx.length = 0;

    // ---------- 2. the player's lane ribbon ----------
    {
      const path = lane0.path;
      const pos: number[] = [];
      const uv: number[] = [];
      const idx: number[] = [];
      const steps = Math.max(2, Math.ceil(lane0.length / RIBBON_STEP));
      let row = 0;
      for (let i = 0; i <= steps; i++) {
        const s = (lane0.length * i) / steps;
        const p = pointAt(path, s);
        // the driver's right at this point is (-tz, tx)
        const rx = -p.tz, rz = p.tx;
        const lx = p.x - rx * RIBBON_HALF_W, lz = p.z - rz * RIBBON_HALF_W;
        const rxp = p.x + rx * RIBBON_HALF_W, rzp = p.z + rz * RIBBON_HALF_W;
        pos.push(lx, drapeY(lx, lz) + RIBBON_LIFT, lz);
        pos.push(rxp, drapeY(rxp, rzp) + RIBBON_LIFT, rzp);
        const v = s / RIBBON_PERIOD;
        uv.push(0, v, 1, v);
        if (i > 0) {
          const a = (row - 1) * 2, b = row * 2;
          idx.push(a, b, b + 1, a, b + 1, a + 1);
        }
        row++;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx);
      geo.computeBoundingSphere();
      ribbonTex = makeRibbonTexture();
      ribbonMat = new THREE.MeshBasicMaterial({
        map: ribbonTex,
        color: new THREE.Color(1.85, 1.12, 0.20),
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        // the strip rides 6 cm over the dirt; the offset is the second half of the same fix as
        // drapeY() — a banked cell must never be able to swallow it in the depth test
        polygonOffset: true,
        polygonOffsetFactor: -6,
        polygonOffsetUnits: -8,
        forceSinglePass: true,
        toneMapped: true,
      });
      ribbonMesh = new THREE.Mesh(geo, ribbonMat);
      ribbonMesh.name = 'raceLaneRibbon';
      ribbonMesh.renderOrder = 5;
      group.add(ribbonMesh);
      tris += idx.length / 3;
    }

    // ---------- 2b. THE WHITE LINES ON EVERY RAMP ----------
    // Two bright strips per ramp, at +-halfWidthM either side of the lane centreline, draped on
    // the dirt across the ramp face. THIS IS THE JUDGED LINE — the runtime's 5-second rule is
    // `|lat| + TRUCK.track/2 <= halfWidthM`, i.e. both front tyres INSIDE these two lines — so it
    // has to be visible: a penalty judged against an invisible line reads as random, and Monster
    // Jam itself points at the paint when it calls one. Static geometry in the same additive
    // overlay: ONE more draw call, and ZERO per-frame work (nothing here is touched by update()).
    {
      const jumps = (lane0.jumps || []).slice(0, 12);
      if (jumps.length) {
        const pos: number[] = [];
        const idx: number[] = [];
        const lapsShown = Math.max(1, Math.min(12, Math.round(lane0.laps || 1)));
        for (let lap = 0; lap < lapsShown; lap++) {
          const off = lap * Math.max(1, lane0.lapLength);
          for (const j of jumps) {
            const halfW = Math.max(1.2, j.halfWidthM);
            for (let side = -1; side <= 1; side += 2) {
              const steps = Math.max(2, Math.ceil((j.s1 - j.s0) / RAMP_LINE_STEP));
              const base = pos.length / 3;
              let row = 0;
              for (let i = 0; i <= steps; i++) {
                const s = off + j.s0 + ((j.s1 - j.s0) * i) / steps;
                const p = pointAt(lane0.path, s);
                const rx = -p.tz, rz = p.tx;                     // the driver's right
                const cx = p.x + rx * (halfW * side), cz = p.z + rz * (halfW * side);
                const lx = cx - rx * RAMP_LINE_HALF_W, lz = cz - rz * RAMP_LINE_HALF_W;
                const hx = cx + rx * RAMP_LINE_HALF_W, hz = cz + rz * RAMP_LINE_HALF_W;
                pos.push(lx, drapeY(lx, lz) + RAMP_LINE_LIFT, lz);
                pos.push(hx, drapeY(hx, hz) + RAMP_LINE_LIFT, hz);
                if (i > 0) {
                  const a = base + (row - 1) * 2, b = base + row * 2;
                  idx.push(a, b, b + 1, a, b + 1, a + 1);
                }
                row++;
              }
            }
          }
        }
        if (pos.length) {
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
          geo.setIndex(idx);
          geo.computeBoundingSphere();
          rampMat = new THREE.MeshBasicMaterial({
            color: new THREE.Color(1.62, 1.62, 1.55),
            transparent: true,
            opacity: 0.94,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide,
            // same depth-fight fix as the lane ribbon: 9 cm of lift is not enough on a bank
            polygonOffset: true,
            polygonOffsetFactor: -8,
            polygonOffsetUnits: -10,
            forceSinglePass: true,
            toneMapped: true,
          });
          rampLines = new THREE.Mesh(geo, rampMat);
          rampLines.name = 'raceRampLines';
          rampLines.renderOrder = 5;
          group.add(rampLines);
          tris += idx.length / 3;
        }
      }
    }

    // ---------- 3. the floating chevrons ----------
    {
      const n = clamp(Math.round(lane0.lapLength / ARROW_SPACING), 3, ARROW_MAX);
      const span = lane0.lapLength > 1 ? lane0.lapLength : lane0.length;
      for (let i = 0; i < n; i++) {
        const s = (span * (i + 0.5)) / n;
        const p = pointAt(lane0.path, s);
        const gy = groundY(p.x, p.z);
        arrowS.push(s);
        arrowX.push(p.x);
        arrowZ.push(p.z);
        arrowY.push(gy + ARROW_HEIGHT);
        arrowYaw.push(Math.atan2(p.tx, p.tz));
      }
      arrowCount = arrowS.length;
      if (arrowCount) {
        arrowGeo = makeChevronGeometry();
        arrowMat = new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          side: THREE.DoubleSide,
          forceSinglePass: true,
          toneMapped: true,
        });
        arrows = new THREE.InstancedMesh(arrowGeo, arrowMat, arrowCount);
        arrows.name = 'raceLaneArrows';
        arrows.frustumCulled = false;   // they span the whole lane; a single sphere test is useless
        arrows.renderOrder = 7;
        for (let i = 0; i < arrowCount; i++) {
          _c.setRGB(ARROW_RGB[0], ARROW_RGB[1], ARROW_RGB[2]);
          arrows.setColorAt(i, _c);
          _v.set(arrowX[i], arrowY[i], arrowZ[i]);
          _e.set(-ARROW_TILT, arrowYaw[i], 0, 'YXZ');
          _q.setFromEuler(_e);
          _s.setScalar(1);
          _m.compose(_v, _q, _s);
          arrows.setMatrixAt(i, _m);
        }
        if (arrows.instanceColor) arrows.instanceColor.needsUpdate = true;
        arrows.instanceMatrix.needsUpdate = true;
        group.add(arrows);
        tris += (arrowGeo.getAttribute('position') as THREE.BufferAttribute).count / 3 * arrowCount;
      }
    }

    // ---------- 4. the beacon column ----------
    {
      beaconGeo = new THREE.CylinderGeometry(BEACON_R1, BEACON_R0, BEACON_H, 12, 1, true);
      beaconGeo.translate(0, BEACON_H * 0.5, 0);
      beaconMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(1.25, 0.85, 0.22),
        transparent: true,
        opacity: 0.5,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        forceSinglePass: true,
        toneMapped: true,
      });
      beacon = new THREE.Mesh(beaconGeo, beaconMat);
      beacon.name = 'raceBeacon';
      beacon.renderOrder = 8;
      beacon.visible = false;
      beacon.frustumCulled = false;
      group.add(beacon);
      tris += 24;
    }

    // ---------- the gate list the HUD and the beacon follow ----------
    const list: Target[] = [];
    const laps = Math.max(1, Math.min(12, Math.round(lane0.laps || 1)));
    for (let lap = 0; lap < laps; lap++) {
      for (const cp of lane0.checkpoints) {
        list.push({
          kind: 'checkpoint', label: 'CHECKPOINT',
          s: lap * lane0.lapLength + cp.s, x: cp.x, z: cp.z,
        });
      }
    }
    list.push({ kind: 'finish', label: 'FINISH', s: lane0.length, x: input.finish.x, z: input.finish.z });
    list.sort((a, b) => a.s - b.s);
    targets = list;

    built = true;
    group.visible = visible && built;
  }

  // ---- per-frame ---------------------------------------------------------------

  function nextGate(playerS: number): NextGate {
    if (!targets.length) return EMPTY_GATE;
    const s = Number.isFinite(playerS) ? playerS : 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (t.s > s + 0.25) {
        return { kind: t.kind, label: t.label, aheadM: t.s - s, x: t.x, z: t.z };
      }
    }
    const last = targets[targets.length - 1];
    return { kind: last.kind, label: last.label, aheadM: 0, x: last.x, z: last.z };
  }

  function update(dtRaw: number, playerS: number): void {
    if (!built || !visible) return;
    const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0.1, 0, 0.1);
    timeS += dt;

    // ---- the gate panels + the checkpoint ribbons breathe together ----
    if (gateMat) gateMat.opacity = 0.86 + 0.14 * Math.sin(timeS * 2.1);

    // ---- the dashes flow forward along the lane ----
    if (ribbonTex) {
      ribbonTex.offset.y = (ribbonTex.offset.y - (dt * RIBBON_FLOW) / RIBBON_PERIOD) % 1;
      if (ribbonTex.offset.y > 1) ribbonTex.offset.y -= 1;
    }

    // ---- the chevrons: brighten the next few ahead of the truck, with a pulse that runs
    //      forward along the lane from wherever the truck is ----
    if (arrows && arrowCount) {
      const ps = Number.isFinite(playerS) ? playerS : 0;
      for (let i = 0; i < arrowCount; i++) {
        let ahead = arrowS[i] - ps;
        if (lapWrap > 0) ahead = ((ahead % lapWrap) + lapWrap) % lapWrap;
        // an arrow behind the truck is between the chase camera and the truck: hide it
        // outright (scale 0) instead of letting a 3 m chevron fill the screen
        const behind = lapWrap > 0 ? ahead > lapWrap - ARROW_BEHIND_HIDE : ahead < -ARROW_BEHIND_HIDE;
        let b: number;
        if (behind) b = 0;
        else if (ahead <= 18) b = 1;
        else if (ahead <= 46) b = 1 - 0.5 * ((ahead - 18) / 28);
        else b = 0.42;
        // the one you are about to drive through dims a little: it is inches from the bumper
        // and a full-brightness chevron there is a screen-filler, not a guide
        if (ahead < 5) b *= 0.45 + 0.55 * (ahead / 5);
        // a crest every ~18 m, travelling forward at ~22 m/s
        const wave = Math.sin(ahead * 0.34 - timeS * 7.5);
        const breath = 0.5 + 0.5 * Math.sin(timeS * 2.4 + i * 0.7);
        const k = b * (0.84 + 0.16 * wave);
        _c.setRGB(ARROW_RGB[0] * k, ARROW_RGB[1] * k, ARROW_RGB[2] * k);
        arrows.setColorAt(i, _c);
        // gentle bob + a bit of extra size on the bright ones
        _v.set(arrowX[i], arrowY[i] + 0.16 * Math.sin(timeS * 2.2 + i * 0.55), arrowZ[i]);
        _e.set(-ARROW_TILT, arrowYaw[i], 0, 'YXZ');
        _q.setFromEuler(_e);
        _s.setScalar(behind ? 0.0001 : 0.88 + 0.20 * b + 0.04 * breath);
        _m.compose(_v, _q, _s);
        arrows.setMatrixAt(i, _m);
      }
      arrows.instanceMatrix.needsUpdate = true;
      if (arrows.instanceColor) arrows.instanceColor.needsUpdate = true;
    }

    // ---- the beacon sits on the next gate ----
    if (beacon && beaconMat) {
      const g = nextGate(playerS);
      const on = !!targets.length;
      beacon.visible = on;
      if (on) {
        const gy = groundY(g.x, g.z) - 0.4;
        beacon.position.set(g.x, gy, g.z);
        beacon.rotation.y = timeS * 0.7;
        const pulse = 0.5 + 0.5 * Math.sin(timeS * 3.6);
        // fade the column out as the truck closes on the gate: up close the 11 m beam is a
        // wall of white light that hides the gate itself, which is the thing to look at by then
        const nearFade = clamp((g.aheadM - 10) / 26, 0.10, 1);
        beaconMat.opacity = (0.30 + 0.24 * pulse) * nearFade;
        const sc = 0.94 + 0.12 * pulse;
        beacon.scale.set(1, sc, 1);
      }
    }
  }

  function setVisible(v: boolean): void {
    visible = !!v;
    group.visible = visible && built;
  }

  function stats(): GuidanceStats {
    let drawCalls = 0;
    if (gateMesh) drawCalls++;
    if (ribbonMesh) drawCalls++;
    if (rampLines) drawCalls++;
    if (arrows && arrowCount) drawCalls++;
    if (beacon) drawCalls++;
    return { built, visible: group.visible, drawCalls, tris: Math.round(tris), instances: arrowCount, gates: targets.length };
  }

  return { build, setVisible, update, nextGate, stats, dispose: clear };
}
