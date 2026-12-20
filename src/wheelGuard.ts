import * as THREE from 'three';
import type { Truck } from './truck';
import type { Dirt } from './ruts';

// ============================================================================
// Wheel guard — nothing the player can see on the truck is ever drawn below
// the dirt it is driving on.
// ============================================================================
//
// MEASURED ROOT CAUSES (60 s of slalom driving over the ramps, 7200 physics
// steps, every wheel's lowest rendered point against the dirt under it):
//
//   1. JOLT'S WHEEL IS PLACED ALONG THE *TILTED* SUSPENSION AXIS.
//      VehicleCollisionTesterRay::Collide() sets
//          suspensionLength = rayLength * hitFraction - radius
//      measured along the wheel's suspension direction (the body's down axis),
//      and the hub is then put at `suspensionOrigin + suspensionLength * dir`.
//      On a body pitched or rolled by theta the tyre is therefore tangent to the
//      ground *along that axis* and its lowest point ends up R * (1 - cos theta)
//      under the surface: 28.6 mm at 15 deg, 73 mm at 24 deg, 112 mm at 30 deg.
//      Measured: 73.05 mm worst in 60 s of driving (wheel BL, 21.5 mph, upright,
//      mid-travel, not on the bump stop), and 29.1 mm on a truck parked at
//      roll 15 deg on flat dirt (the formula predicts 28.6 mm).
//      A second, transient form of the same lag: the ray determines the hub's
//      local offset at the START of a step, so a hard landing buries the tyre by
//      |vy| * dt for one to three steps — measured 78.2 mm at 9.26 m/s, and
//      78.2 mm = 9.26 / 120 exactly.
//      NOTE: lifting the BODY does not fix this. Raising the body by D moves the
//      ray origin up by D, the ray hit distance grows by D / cos(theta), the
//      suspension extends by the same amount and the wheel stays exactly where
//      it was. Measured: a 20 mm/step body lift left the tyres at the same
//      height and the penetration unchanged (13.8 mm vs 4.4 mm) while the body
//      climbed 337 mm. So the correction has to be applied to what is DRAWN.
//
//   2. THE COLLIDER AND THE DRAWN DIRT DISAGREE ON THE TRIANGLE DIAGONAL.
//      Jolt's HeightFieldShape splits every cell along (i,j)-(i+1,j+1); the dirt
//      mesh (ruts.ts) splits along (i+1,j)-(i,j+1). On flat ground that is
//      0 mm, but the two surfaces differ by half the cell's twist term
//      (h00 + h11 - h10 - h01) / 2: mean 2.1 mm, 7.2 % of cells over 6 mm, worst
//      cell 90 mm (twist 180 mm at x 17, z 29). Probed point by point with the
//      wheels' own ray hits: the collider is up to 75.4 mm ABOVE the drawn mesh
//      on one cell and the same amount BELOW it where the twist has the other
//      sign — i.e. the tyre either hovers 7 cm over the dirt or sinks 7 cm into
//      it, and never touches what the player sees.
//      FIXED AT THE SOURCE by alignDirtMeshToHeightField() below: the mesh's
//      index buffer is rewritten to Jolt's diagonal, so the drawn surface and
//      the collider become the same surface (verified: 0.00 mm apart).
//
//   RULED OUT BY MEASUREMENT:
//     * the rut layer — 0.0 mm of the worst events (the tyre's lowest point sits
//       in the rut the stamp digs, and the berm the stamp piles up is a ring
//       0.47-0.74 m away from it);
//     * the tyre radius — rendered 0.83882 m vs Jolt's 0.8382 m = 0.62 mm, and
//       both scale with tyre pressure (truck.ts sets mRadius = tireRadius(psi)),
//       so they stay in step at any psi;
//     * suspension bottom-out — 7-13 of the 2001 penetration events; the worst
//       event was at mid-travel.
//
// WHAT THIS MODULE DOES
//   alignDirtMeshToHeightField()  : root-cause fix for (2).
//   createWheelGuard().update()   : per-frame guard for (1) (and for anything
//       else that would put a tyre, or any part of the visible body, under the
//       dirt). It measures the lowest DRAWN point of each tyre (the exact
//       support function of the rendered wheel's profile, correct at any
//       attitude, including a truck on its side where the lowest point is the
//       sidewall and not the tread) and the exact lowest drawn vertex of the
//       whole rigid body (a voxel-cloud scan, see "shell cloud" below), compares
//       them with the dirt under them, and lifts the rendered truck by the
//       worst deficit.
//       It is a rendering correction: it writes truck.root.position.y and
//       nothing else, so the physics body, its velocities and therefore the
//       handling are untouched — verified bit for bit (see below), no energy is
//       added and nothing can bounce. The lift rises the instant a deficit
//       appears (a landing: the truck stops at the dirt instead of sinking into
//       it) and releases over LIFT_FALL_TAU so it cannot pop on the way out.
//       With no deficit it applies exactly 0 (on level dirt at rest: the 1.5-2 mm
//       static sag of the springs, which is the tyre squishing into loose dirt).
//
// MEASURED, 60 s of slalom driving over the ramps (7200 steps, 7197 of them
// upright), worst / share of steps with any wheel's drawn lowest point below the
// drawn dirt, and the per-wheel maxima:
//     ruts.ts diagonal, no guard   66.8 mm   22.0 %   50 / 62 / 67 / 67 mm
//     mesh on Jolt's diagonal      74.9 mm   41.1 %   34 / 35 / 75 / 66 mm
//     mesh + this guard            0.52 mm    0.03 %   0.5 / 0.4 / 0.5 / 0.5 mm
// (the middle row keeps the same worst depth because the guard is what fixes the
// tilted-ray term; its extra small events are the tyre now resting exactly on
// the drawn dirt and showing its 1-2 mm static sag instead of hovering.)
// A 2.5 m drop with -7 m/s: 77.3 mm without the guard (the landing lag), 0.16 mm
// with it. Truck placed on its roof: the light bar / cage used to hang 195 mm
// under the dirt while the shell collider held the body up; the guard's body
// term lifts it clear (that is why the body term is measured on the whole
// visible body and not on the collider).
// Handling A/B, same build, guard on vs off, two fresh page loads, 6 s of full
// throttle from the spawn: 0-28 mph time, steps with all four wheels in contact,
// airborne steps, max pitch and the final body position, rotation, linear and
// angular velocity are IDENTICAL to the last bit; the only difference is
// root.position.y (11.2 mm at that instant).
// Cost: ~95 us per call on the dev machine (4 tyre probes + the body scan).
// ============================================================================

/** Deficits at or below this are ignored: sub-millimetre churn around the static sag. */
const LIFT_EPS = 0.0005;
/** Hard ceiling on the lift (m). Past this the under-terrain net in main.ts owns the situation. */
const LIFT_MAX = 0.8;
/** Time constant (s) over which an existing lift releases, so the correction cannot pop. */
const LIFT_FALL_TAU = 0.06;

export interface WheelGuardStats {
  /** Frames the guard has run in. */
  frames: number;
  /** Frames in which it lifted anything (target above LIFT_EPS). */
  activeFrames: number;
  /** Frames in which a tyre (not the body) set the lift. */
  wheelFrames: number;
  /** Frames in which the visible body set the lift (rollovers, a corner digging into a ramp). */
  shellFrames: number;
  /** Largest lift ever applied (m). */
  maxLift: number;
  /** Lift applied on the last update (m). */
  lift: number;
  /** Largest deficit ever measured on each tyre (m), FL FR BL BR. */
  wheelMax: number[];
  /** Largest deficit ever measured on the visible body (m). */
  shellMax: number;
  /** Where the worst tyre deficit was seen: [x, y, z] world. */
  wheelMaxAt: number[];
  /** Where the worst body deficit was seen: [x, y, z] world. */
  shellMaxAt: number[];
  /** Dirt height under each wheel hub, as measured BEFORE the lift of the last update (m). */
  surface: number[];
  /** Lowest drawn point of each tyre, as measured BEFORE the lift of the last update (m). */
  bottom: number[];
}

export interface WheelGuard {
  /**
   * Measure and apply the guard. Call once per rendered transform, immediately after the render
   * transform and the wheel transforms have been written (applyInterpolatedTransform +
   * updateWheels in main.ts) and before anything reads root.position (the camera does).
   */
  update(dt?: number): void;
  /** The lift applied on the last update (m). */
  readonly lift: number;
  /** Live counters for the headless checks (__MJ.wheelGuard.stats). */
  readonly stats: WheelGuardStats;
  /** Re-read the rendered geometry after a wheel or body model swap. */
  refresh(): void;
}

// ----------------------------------------------------------------- surface ----

interface DirtSurface {
  cols: number;
  rows: number;
  nx: number;
  nz: number;
  ox: number;
  oz: number;
  cellX: number;
  cellZ: number;
  pos: Float32Array;
  index: ArrayLike<number>;
  /** Drawn dirt height at world (x, z), exactly as the mesh' triangles draw it. */
  at(x: number, z: number): number;
}

/**
 * The drawn dirt surface, read straight out of the mesh that is rendered: the same vertices (base
 * terrain + rut delta, so the ruts the tyres dig are part of it) and the same triangle split. No
 * interpolation of our own, so this is the surface the player sees to the millimetre.
 */
function readDirtSurface(dirt: Dirt): DirtSurface | null {
  const geo = dirt?.mesh?.geometry as THREE.BufferGeometry | undefined;
  const posAttr = geo?.getAttribute?.('position') as THREE.BufferAttribute | undefined;
  const idxAttr = geo?.getIndex?.() ?? null;
  if (!posAttr || !idxAttr) return null;
  const pos = posAttr.array as Float32Array;
  const index = idxAttr.array as ArrayLike<number>;
  const count = posAttr.count;
  if (!pos || !index || count < 4) return null;

  // Grid shape, derived from the vertex positions: one row of vertices runs +x, then x wraps.
  let cols = 0;
  for (let k = 1; k < count; k++) {
    if (pos[k * 3] <= pos[(k - 1) * 3] + 1e-6) { cols = k; break; }
  }
  if (!cols) cols = Math.round(Math.sqrt(count));
  const rows = Math.floor(count / cols);
  if (!(cols > 1 && rows > 1)) return null;
  const ox = pos[0], oz = pos[2];
  const cellX = pos[3] - pos[0] || 1;
  const cellZ = pos[cols * 3 + 2] - pos[2] || 1;
  const nx = cols - 1, nz = rows - 1;

  const tri = (
    ia: number, ib: number, ic: number, x: number, z: number,
  ): number => {
    const ax = pos[ia * 3], ay = pos[ia * 3 + 1], az = pos[ia * 3 + 2];
    const bx = pos[ib * 3], by = pos[ib * 3 + 1], bz = pos[ib * 3 + 2];
    const cx = pos[ic * 3], cy = pos[ic * 3 + 1], cz = pos[ic * 3 + 2];
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(d) < 1e-14) return NaN;
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const w = 1 - u - v;
    if (u < -1e-7 || v < -1e-7 || w < -1e-7) return NaN;
    return u * ay + v * by + w * cy;
  };

  const at = (x: number, z: number): number => {
    const fx = (x - ox) / cellX, fz = (z - oz) / cellZ;
    let i = Math.floor(fx), j = Math.floor(fz);
    if (i < 0) i = 0; else if (i > nx - 1) i = nx - 1;
    if (j < 0) j = 0; else if (j > nz - 1) j = nz - 1;
    const c = (j * nx + i) * 6;
    if (c + 5 < index.length) {
      const a = tri(index[c], index[c + 1], index[c + 2], x, z);
      if (a === a) return a;
      const b = tri(index[c + 3], index[c + 4], index[c + 5], x, z);
      if (b === b) return b;
    }
    return pos[(j * cols + i) * 3 + 1];
  };

  return { cols, rows, nx, nz, ox, oz, cellX, cellZ, pos, index, at };
}

// ------------------------------------------------------------------ terrain ----

/**
 * Put the drawn dirt on the same triangles Jolt's height field collides with.
 *
 * Measured: Jolt's HeightFieldShape splits a cell along (i,j)-(i+1,j+1) and the dirt mesh built by
 * ruts.ts splits it along (i+1,j)-(i,j+1), so the two surfaces differ by half the cell's twist
 * term. That is 0 mm on flat ground but up to 90 mm on the steep ramp faces (mean 2.1 mm, 7.2 % of
 * cells over 6 mm); probed with the wheels' own ray hits, the collider sat up to 75.4 mm above the
 * drawn dirt and, where the twist has the other sign, the same amount below it — so the tyres
 * hovered over the dirt in some cells and sank into it in others.
 *
 * Rewriting the index buffer to Jolt's diagonal makes the drawn surface and the collider the same
 * surface (verified point by point: 0.00 mm apart), which is what makes "the wheel rests on the
 * dirt you can see" true everywhere. The vertex heights, the UVs, the rut delta and the analytic
 * normals are all untouched — only which diagonal each quad is folded along changes.
 *
 * Returns the number of quads rewritten (`cells` of them, `skipped` that did not match the expected
 * layout and were left alone).
 */
export function alignDirtMeshToHeightField(dirt: Dirt): { cells: number; skipped: number } {
  const geo = dirt?.mesh?.geometry as THREE.BufferGeometry | undefined;
  const posAttr = geo?.getAttribute?.('position') as THREE.BufferAttribute | undefined;
  const idxAttr = geo?.getIndex?.() ?? null;
  if (!posAttr || !idxAttr) return { cells: 0, skipped: 0 };
  const pos = posAttr.array as Float32Array;
  const index = idxAttr.array as unknown as { [k: number]: number; length: number };
  const count = posAttr.count;
  let cols = 0;
  for (let k = 1; k < count; k++) {
    if (pos[k * 3] <= pos[(k - 1) * 3] + 1e-6) { cols = k; break; }
  }
  if (!cols) return { cells: 0, skipped: 0 };
  const nx = cols - 1, nz = Math.floor(count / cols) - 1;
  if (nx < 1 || nz < 1) return { cells: 0, skipped: 0 };

  let cells = 0, skipped = 0;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = (j * nx + i) * 6;
      if (k + 5 >= index.length) { skipped++; continue; }
      const a = j * cols + i, b = a + 1, c = a + cols, e = c + 1;
      // ruts.ts writes (a, c, b) and (b, c, e): diagonal b-c. Jolt's is a-e.
      if (index[k] === a && index[k + 1] === c && index[k + 2] === b
        && index[k + 3] === b && index[k + 4] === c && index[k + 5] === e) {
        // (a, c, e) and (a, e, b): same winding, so the face normal still points up
        index[k] = a; index[k + 1] = c; index[k + 2] = e;
        index[k + 3] = a; index[k + 4] = e; index[k + 5] = b;
        cells++;
      } else if (!(index[k] === a && index[k + 1] === c && index[k + 2] === e
        && index[k + 3] === a && index[k + 4] === e && index[k + 5] === b)) {
        skipped++;                       // some other layout: leave it alone
      }
    }
  }
  if (cells > 0) idxAttr.needsUpdate = true;
  return { cells, skipped };
}

// ------------------------------------------------------------- wheel geometry ----

interface TyreProfile {
  /** Convex hull of the wheel's (axial x, radial r) profile, pairs of numbers. */
  hull: number[];
  /** Child node the hull was measured from, and the scale it was measured at. */
  child: THREE.Object3D | null;
  scale: number;
}

/** 2D convex hull (monotone chain) of (x, r) pairs, flattened. */
function hull2d(pts: number[][]): number[] {
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cross = (o: number[], a: number[], b: number[]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: number[][] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: number[][] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  const out: number[] = [];
  for (const p of hull) out.push(p[0], p[1]);
  return out;
}

/**
 * The tyre as a solid of revolution about the hub's X axis (the axle): the convex hull of every
 * rendered vertex's (axial position, radius) profile. The support function of that hull gives the
 * wheel's lowest drawn point at ANY body attitude in a few dozen multiplies, exactly — including
 * the case the naive "hub.y - radius" misses, a truck rolled onto its side where the lowest point
 * is the sidewall and not the tread.
 */
function buildTyreProfile(group: THREE.Object3D): TyreProfile {
  const child = group.children.length ? group.children[0] : null;
  const hull: number[] = [];
  const scale = child ? Math.abs(child.scale.x) || 1 : 1;
  if (group) {
    group.updateWorldMatrix(true, true);
    const inv = new THREE.Matrix4().copy(group.matrixWorld).invert();
    const rel = new THREE.Matrix4();
    const v = new THREE.Vector3();
    const seen = new Set<string>();
    const pts: number[][] = [];
    group.traverse((o: any) => {
      if (!o.isMesh || o.isInstancedMesh) return;
      o.updateWorldMatrix(true, false);
      rel.multiplyMatrices(inv, o.matrixWorld);
      const pa = o.geometry?.getAttribute?.('position');
      if (!pa) return;
      for (let k = 0; k < pa.count; k++) {
        v.fromBufferAttribute(pa, k).applyMatrix4(rel);
        const r = Math.hypot(v.y, v.z);
        const key = (Math.round(v.x * 2000)) + '|' + (Math.round(r * 2000));
        if (seen.has(key)) continue;
        seen.add(key);
        pts.push([v.x, r]);
      }
    });
    if (pts.length >= 3) {
      const h = hull2d(pts);
      for (let k = 0; k < h.length; k += 2) hull.push(h[k], h[k + 1]);
    }
  }
  return { hull, child, scale };
}

/** Lowest point of the tyre profile, in metres below the hub, for an axle axis in world space. */
function tyreDrop(profile: TyreProfile, axle: THREE.Vector3, scaleNow: number): number {
  const n = profile.hull.length;
  if (n < 6) return 0;
  const ay = axle.y;
  const perp = Math.sqrt(Math.max(0, 1 - ay * ay));
  let low = Infinity;
  for (let k = 0; k < n; k += 2) {
    const s = profile.hull[k] * ay - profile.hull[k + 1] * perp;
    if (s < low) low = s;
  }
  const f = profile.scale > 1e-6 ? scaleNow / profile.scale : 1;
  return -low * f;                                    // positive: how far below the hub the tyre reaches
}

// ---------------------------------------------------------------- shell cloud ----
//
// The visible body — the painted procedural shell, and the converted body model that replaces it
// once it has loaded, plus the frame, cage and engine inside it — is a rigid set of ~105 000
// vertices. Its lowest drawn point in any attitude is the minimum of v · u over that set (u = world
// up in the truck's own frame), so the guard has to be able to ask "which vertex is lowest" every
// frame. Scanning all of them costs 0.67 ms; sampling directions cannot be bounded (a 5 deg sample
// spacing can be 0.2 m out on a 2.6 m body).
//
// So the cloud is bucketed into 5 cm voxels and scanned in two levels:
//   1. scan one representative vertex per voxel (10 000 of them, ~60 us) for the smallest v · u;
//   2. every vertex inside a voxel is within `diag` of its representative, so only the voxels whose
//      representative is within `diag` of the level-1 minimum can hold the true minimum — refine
//      over those (a handful of voxels).
// The answer is the exact minimum to the last bit, for ~70 us a frame.

interface ShellCloud {
  /** one representative vertex (a real one) per voxel. */
  coarse: Float32Array;
  /** every vertex, grouped by voxel. */
  fine: Float32Array;
  /** start index (in points) of each voxel's run in `fine`; length = voxels + 1. */
  run: Int32Array;
  /** bound on the distance from any vertex to its voxel's representative. */
  diag: number;
  /** the meshes the vertices came from, with the body-space matrix they were read at. */
  sources: { mesh: any; m: Float32Array }[];
  /** the whole cloud in body space (for the "is this mesh rigid?" check). */
  asBuilt: number;
}

const SHELL_VOXEL = 0.05;                 // m
const SHELL_DIAG = SHELL_VOXEL * Math.sqrt(3) * 1.0001;

/**
 * Every drawn vertex of the truck that is rigidly part of it, in the truck's own frame.
 * The tyres are excluded (they are guarded exactly, per wheel, from their own profiles), and so are
 * the instanced suspension links / axle tubes / coilovers: those are aimed at the wheel hubs every
 * frame (updateWheels) and hang 0.4-0.8 m above the bottom of the tyres, so the tyre term covers
 * them; their base geometry is a unit cylinder whose static vertices mean nothing in body space.
 * The same goes for the meshes updateWheels moves (the coilover springs, axle tubes, 4-link bars and
 * driveshafts are direct children of the truck root): `skip` carries the ones already caught moving.
 */
function buildShellCloud(root: THREE.Object3D, skip?: Set<any>): ShellCloud {
  const verts: number[] = [];
  const sources: { mesh: any; m: Float32Array }[] = [];
  root.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const v = new THREE.Vector3();
  root.traverse((o: any) => {
    if (!o.isMesh || o.isInstancedMesh) return;
    if (skip && skip.has(o)) return;
    let p: any = o;
    while (p && p !== root) {
      if (p.name && String(p.name).indexOf('wheel-') === 0) return;   // tyres: guarded per wheel
      p = p.parent;
    }
    o.updateWorldMatrix(true, false);
    rel.multiplyMatrices(inv, o.matrixWorld);
    const pa = o.geometry?.getAttribute?.('position');
    if (!pa) return;
    sources.push({ mesh: o, m: Float32Array.from(rel.elements) });
    for (let k = 0; k < pa.count; k++) {
      v.fromBufferAttribute(pa, k).applyMatrix4(rel);
      verts.push(v.x, v.y, v.z);
    }
  });
  const n = verts.length / 3;
  if (n < 4) {
    return { coarse: new Float32Array(0), fine: new Float32Array(0), run: new Int32Array(0), diag: SHELL_DIAG, sources, asBuilt: n };
  }

  const cell = 1 / SHELL_VOXEL;
  const index = new Map<string, number>();
  const groups: number[][] = [];
  for (let k = 0; k < n; k++) {
    const x = verts[k * 3], y = verts[k * 3 + 1], z = verts[k * 3 + 2];
    const key = Math.round(x * cell) + ',' + Math.round(y * cell) + ',' + Math.round(z * cell);
    let g = index.get(key);
    if (g === undefined) { g = groups.length; index.set(key, g); groups.push([]); }
    groups[g].push(x, y, z);
  }
  const nv = groups.length;
  const coarse = new Float32Array(nv * 3);
  const run = new Int32Array(nv + 1);
  let total = 0;
  for (let g = 0; g < nv; g++) {
    const list = groups[g];
    coarse[g * 3] = list[0]; coarse[g * 3 + 1] = list[1]; coarse[g * 3 + 2] = list[2];
    run[g] = total / 3;
    total += list.length;
  }
  run[nv] = total / 3;
  const fine = new Float32Array(total);
  let at = 0;
  for (let g = 0; g < nv; g++) {
    const list = groups[g];
    for (let i = 0; i < list.length; i++) fine[at++] = list[i];
  }
  return { coarse, fine, run, diag: SHELL_DIAG, sources, asBuilt: n };
}

/** Scratch for the level-1 dots, so the refinement pass does not recompute them. */
let _dots = new Float32Array(0);

/** Exact lowest vertex of the cloud along u: returns the value and the vertex. */
function shellSupport(cloud: ShellCloud, ux: number, uy: number, uz: number): {
  d: number; x: number; y: number; z: number;
} {
  const c = cloud.coarse;
  const nv = c.length / 3;
  if (nv === 0) return { d: Infinity, x: 0, y: 0, z: 0 };
  if (_dots.length < nv) _dots = new Float32Array(nv);
  let best = Infinity;
  for (let g = 0; g < nv; g++) {
    const d = c[g * 3] * ux + c[g * 3 + 1] * uy + c[g * 3 + 2] * uz;
    _dots[g] = d;
    if (d < best) best = d;
  }
  const limit = best + cloud.diag;
  const f = cloud.fine, run = cloud.run;
  let ex = Infinity, xi = 0;
  for (let g = 0; g < nv; g++) {
    if (_dots[g] > limit) continue;
    const s = run[g] * 3, e = run[g + 1] * 3;
    for (let k = s; k < e; k += 3) {
      const d = f[k] * ux + f[k + 1] * uy + f[k + 2] * uz;
      if (d < ex) { ex = d; xi = k; }
    }
  }
  return { d: ex, x: f[xi], y: f[xi + 1], z: f[xi + 2] };
}

// ---------------------------------------------------------------- the guard ----
export function createWheelGuard(truck: Truck, dirt: Dirt): WheelGuard {
  const root = truck.root;
  const surface = readDirtSurface(dirt);

  const groups: THREE.Object3D[] = [];
  for (let i = 0; i < 4; i++) {
    const g = root.getObjectByName('wheel-' + i);
    if (g) groups.push(g);
  }
  const profiles: TyreProfile[] = groups.map((g) => buildTyreProfile(g));

  const shellNode = root.getObjectByName('shellGroup') ?? null;
  const movers = new Set<any>();                 // meshes updateWheels moves: not rigid, not in the cloud
  let cloud = buildShellCloud(root, movers);
  // the converted body model lands as a new child of the truck's root: watch for it
  let cloudSignature = root.children.length * 1000 + (shellNode ? shellNode.children.length : 0);
  let moverCheckAt = 0;
  const _m4 = new THREE.Matrix4();

  /**
   * Anything whose body-space transform changes is animated (the coilover springs, axle tubes,
   * 4-link bars and driveshafts are aimed at the wheel hubs every frame by updateWheels), so its
   * vertices are not fixed in the truck's frame and must not sit in a static cloud. Checked every
   * 30 updates: ~150 matrix compares, a few microseconds.
   */
  function checkMovers(): void {
    root.updateMatrixWorld(true);
    _m4.copy(root.matrixWorld).invert();
    let changed = false;
    for (const src of cloud.sources) {
      if (movers.has(src.mesh)) continue;
      const e = _m4.multiplyMatrices(_m4, src.mesh.matrixWorld).elements;
      let moved = false;
      for (let i = 0; i < 16; i++) {
        if (Math.abs(e[i] - src.m[i]) > 1e-4) { moved = true; break; }
      }
      _m4.copy(root.matrixWorld).invert();
      if (moved) { movers.add(src.mesh); changed = true; }
    }
    if (changed) cloud = buildShellCloud(root, movers);
  }

  const stats: WheelGuardStats = {
    frames: 0, activeFrames: 0, wheelFrames: 0, shellFrames: 0,
    maxLift: 0, lift: 0,
    wheelMax: [0, 0, 0, 0], shellMax: 0,
    wheelMaxAt: [0, 0, 0], shellMaxAt: [0, 0, 0],
    surface: [0, 0, 0, 0], bottom: [0, 0, 0, 0],
  };
  let lift = 0;

  const _q = new THREE.Quaternion();
  const _ax = new THREE.Vector3();
  const _hub = new THREE.Vector3();
  const _p = new THREE.Vector3();

  function measure(): { deficit: number; byShell: boolean } {
    let worst = 0;
    let byShell = false;
    const rp = root.position, rq = root.quaternion;

    // ---- tyres: the exact lowest drawn point of each wheel ----
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const prof = profiles[i];
      if (prof.child !== (g.children.length ? g.children[0] : null)) {
        profiles[i] = buildTyreProfile(g);            // the wheel model was swapped
      }
      const p = profiles[i];
      const scaleNow = p.child ? Math.abs(p.child.scale.x) || 1 : 1;
      _hub.copy(g.position).applyQuaternion(rq).add(rp);
      _q.copy(rq).multiply(g.quaternion);
      _ax.set(1, 0, 0).applyQuaternion(_q);           // the axle, in world space
      const bottom = _hub.y - tyreDrop(p, _ax, scaleNow);
      const s = surface ? surface.at(_hub.x, _hub.z) : 0;
      const deficit = s - bottom;
      stats.surface[i] = s;
      stats.bottom[i] = bottom;
      if (deficit > stats.wheelMax[i]) {
        stats.wheelMax[i] = deficit;
        stats.wheelMaxAt[0] = _hub.x; stats.wheelMaxAt[1] = bottom; stats.wheelMaxAt[2] = _hub.z;
      }
      if (deficit > worst) { worst = deficit; byShell = false; stats.wheelMaxAt[0] = _hub.x; stats.wheelMaxAt[1] = bottom; stats.wheelMaxAt[2] = _hub.z; }
    }

    // ---- body: the exact lowest drawn vertex of the whole shell ----
    if (cloud.coarse.length >= 3) {
      _q.copy(rq).invert();
      _ax.set(0, 1, 0).applyQuaternion(_q);           // world up in the truck's own frame
      const low = shellSupport(cloud, _ax.x, _ax.y, _ax.z);
      _p.set(low.x, low.y, low.z).applyQuaternion(rq).add(rp);
      const s = surface ? surface.at(_p.x, _p.z) : 0;
      const deficit = s - _p.y;
      if (deficit > stats.shellMax) {
        stats.shellMax = deficit;
        stats.shellMaxAt[0] = _p.x; stats.shellMaxAt[1] = _p.y; stats.shellMaxAt[2] = _p.z;
      }
      if (deficit > worst) { worst = deficit; byShell = true; }
    }
    return { deficit: worst, byShell };
  }

  return {
    get lift() { return lift; },
    stats,
    refresh() {
      for (let i = 0; i < groups.length; i++) profiles[i] = buildTyreProfile(groups[i]);
      cloud = buildShellCloud(root, movers);
      cloudSignature = root.children.length * 1000 + (shellNode ? shellNode.children.length : 0);
    },
    update(dt = 1 / 60) {
      // the rut layer is part of the drawn surface: make sure the mesh carries this frame's stamps
      try { dirt.flush(); } catch { /* nothing to flush */ }
      const sig = root.children.length * 1000 + (shellNode ? shellNode.children.length : 0);
      if (sig !== cloudSignature) {
        // the converted body model landed (or was removed): re-read the drawn truck
        cloud = buildShellCloud(root, movers);
        cloudSignature = sig;
      }
      if (++moverCheckAt >= 30 || stats.frames < 8) { moverCheckAt = 0; checkMovers(); }
      // The caller writes the render transform fresh before every call (applyInterpolatedTransform
      // in main.ts, syncVisualToBody on a reset), so whatever root.position.y holds right now IS
      // the un-lifted base of this frame. Nothing of the previous frame's lift survives into it —
      // subtracting it here would push the truck down by the old lift and then lift it back, and
      // the deficit would be measured against a base that is wrong by the lift (measured: it
      // ratchets to the clamp and the correction stops doing anything).
      const baseY = root.position.y;

      const { deficit, byShell } = measure();
      stats.frames++;
      const target = deficit > LIFT_EPS ? Math.min(deficit, LIFT_MAX) : 0;
      if (target > 0) {
        stats.activeFrames++;
        if (byShell) stats.shellFrames++; else stats.wheelFrames++;
      }
      // rise at once (a wheel must never be drawn under the dirt, not even for one frame), fall
      // smoothly, so releasing the correction cannot pop the truck
      if (target >= lift) {
        lift = target;
      } else {
        const k = dt > 0 ? Math.exp(-dt / LIFT_FALL_TAU) : 0;
        lift = Math.max(target, lift * k);
        if (lift < LIFT_EPS) lift = 0;
      }
      root.position.y = baseY + lift;
      stats.lift = lift;
      if (lift > stats.maxLift) stats.maxLift = lift;
    },
  };
}
