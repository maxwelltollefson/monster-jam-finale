import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_NON_MOVING, PhysicsCtx } from './physics';
import { mergeStaticByMaterial, mergeSummary, MergeStats } from './truckMerge';
import { Materials } from './assets';
import { buildDirt, Dirt } from './ruts';
import { buildCars, Cars, CarModel, CarSpot, CrushCar, addCookieCars } from './crush';
import { addPropColliders, buriedRampPartsSkipped, describePropColliders, flatPlatesSkipped, PropColliderInfo, PROP_FRICTION } from './propColliders';
import {
  TerrainGrid, TerrainBounds, makeTerrainGrid, terrainHeightAt, terrainSlopeAt,
  terrainBounds, terrainMaxHeight, buildTerrainCollider, TerrainCollider, makeApronMaterial,
  TERRAIN_FRICTION, findFlatSpawn, FlatSpawn,
} from './trackTerrain';
import { dressImportedProp, polishPropPlacement, floodLayout } from './trackPolish';
import { buildTrackDecals } from './trackDecals';
import { buildStadium, STADIUM_RISE, STADIUM_RUN, STADIUM_WALL_Y } from './stadium';
import {
  TrackDef, DEFAULT_TRACK_ID, applyTrackShape, decalsUrl, loadTrackTerrain, propsUrl,
  vehiclesUrl,
} from './tracks';

// Dirt half extents. The real Allegiant 2026 terrain (public/assets/track/terrain.json) covers
// x -40..40, z -64..66, so the half extents are 40 x 65 about the origin. Nothing else in the
// project reads FIELD (the ruts module now takes the terrain grid directly); it is exported so
// that code which wants the rough floor size can still ask for it.
export const FIELD = { x: 40, z: 65 };
const APRON = 4.5;                        // concrete strip between dirt and the front wall

// The arena boundary is no longer a set of invisible static boxes (they sat at x ±39.6 and
// z -64.1 / 65.6 and stopped the truck with a single 105 g contact impulse). It is a soft
// spring-damper applied to the body velocity inside the physics step - see "soft boundary" in the
// physics section below, and `Arena.boundary` for the live numbers.

// stadium bowl: a 4th-order superellipse that has to enclose the whole 80 x 130 m dirt field.
// Measured against every terrain sample with height > 5 mm, the outermost one lands at
// |x/42|^4 + |z/68|^4 = 0.958, so a 42 x 68 bowl puts the wall 1-4 m outside the dirt all the way
// round and the apron fills the gap (the old 34.5 x 22.5 bowl was sized for the 60 x 36 m floor).
const BOWL = { a: 42, b: 68, n: 4, rows: 26, rise: 0.84, run: 0.98, y0: 1.55, seg: 160 };

// ------------------------------------------------------------------ physics ----

/** Jolt's live body count (PhysicsSystem::GetNumBodies); -1 when the binding is unavailable. */
function bodyCount(ctx: PhysicsCtx): number {
  try { return ctx.system.GetNumBodies(); } catch { return -1; }
}

function staticBox(ctx: PhysicsCtx, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, quat?: any, friction?: number) {
  const { Jolt, bodyInterface } = ctx;
  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), 0.04, null);
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(cx, cy, cz), quat ?? Jolt.Quat.prototype.sIdentity(),
    Jolt.EMotionType_Static, LAYER_NON_MOVING,
  );
  // A static body with no mFriction carries Jolt's 0.20 default. The safety floor sits at the
  // same y as the terrain datum (0), so wherever the height field is at height 0 the truck can
  // touch BOTH — and a 0.20 contact under a 1.0 terrain is the "slippery" report all over again.
  if (friction !== undefined) {
    bcs.mFriction = friction;
    bcs.mRestitution = 0;
  }
  const body = bodyInterface.CreateBody(bcs);
  bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
  return body;
}

// ------------------------------------------------------------------ soft boundary ----
//
// The four invisible static boxes that used to close the arena off (x ±39.6, z -64.1 / 65.6) did
// their job, but they did it with a contact impulse: a 5.4 t truck arriving at top speed has its
// whole velocity change resolved in one 1/120 s step, and Jolt applies that against the chassis
// box at ground height. Measured with the same full-throttle ram on all four sides, the boxes
// took 8.0 - 12.2 m/s of |dv| in a single step (98 - 149 g), threw the truck 1.7 - 2.6 m into the
// air and rolled it onto its roof: the "it pushes me really hard away" the player reported.
//
// The boundary is now soft: no collider at all, just a spring-damper on the horizontal velocity
// of every dynamic body, applied inside the physics step by a Jolt PhysicsStepListener. Four
// properties make it gentle:
//
//   * one-sided      - only the velocity component pointing OUT of the arena is ever touched. The
//                      component along the edge is left alone, so the truck keeps rolling and
//                      steering along the barrier, and there is no restitution, so no bounce.
//   * no torque      - the correction is a change of the chassis linear velocity about its own
//                      centre of mass. Nothing pitches, rolls or yaws: the old walls applied their
//                      impulse at a contact point, which is what tipped the truck.
//   * rate limited   - the outward component is bled by at most a * dt per step, with a <= aCap
//                      (30 m/s^2 * 1/120 s = 0.25 m/s per step at the very worst, 30-50x smaller
//                      than the single-step impulse the boxes delivered). There is no discontinuity
//                      to feel: the truck eats a smooth deceleration instead of a hit.
//   * progressive    - the resistance ramps from aMin (2 m/s^2, a hand on the bumper) at the inner
//                      edge of the band up to aMax (28 m/s^2) at the limit, over `band` metres.
//                      A slow drift into the edge is turned around at ~0.4 g; a full-throttle ram
//                      is stopped over ~4 m at 2.6 - 3 g.
//
// Measured after (same 600-step full-throttle ram, all four sides): 0.21 - 0.35 m/s of |dv| in the
// worst single step, no airtime beyond the suspension (clearance 1.33 - 1.63 m against 1.35 at
// rest), roll <= 3.3 deg, yaw <= 10 deg, and the truck can still turn and drive along the barrier.
//
// A position guard sits `over` metres past the limit as the last resort: if anything is still
// driving out after the band (a 14 m/s ram with the throttle pinned, a landing on the edge), the
// body is pinned at the guard while the same rate-limited ramp bleeds the remaining outward
// velocity, so the truck can never leave the heightfield collider, let alone fall off the dirt.

/**
 * Furthest point of the truck from the chassis origin: half the wheelbase plus the tire radius
 * (truck.ts TRUCK.wheelbase 3.048 m / 2 + wheelRadius 0.838 m = 2.36 m; the fibreglass shell ends
 * inside that). The boundary is applied to the chassis origin, so the limit is pulled this far in
 * from the dirt edge to keep the WHOLE truck on the dirt, not just its centre.
 */
const TRUCK_REACH = 2.4;

export interface SoftBoundary {
  /** innermost body-centre coordinate of each side: the full-resistance line, `over` inside the dirt edge. */
  limit: { xMin: number; xMax: number; zMin: number; zMax: number };
  /** outermost body-centre coordinate of each side: the position guard. */
  guard: { xMin: number; xMax: number; zMin: number; zMax: number };
  /** depth of the resistance band measured in from the limit (m). */
  band: number;
  /** room between the limit and the position guard (m). */
  over: number;
  /** resistance at the band's inner edge (m/s^2). */
  aMin: number;
  /** resistance at the limit (m/s^2). */
  aMax: number;
  /** ramp exponent of the resistance with depth (1 = linear, >1 = soft start). */
  power: number;
  /** hard cap on the deceleration one step may apply (m/s^2). */
  aCap: number;
  /** inward drift the boundary asks for at the limit (m/s); keeps a parked truck easing off the edge. */
  vBack: number;
  /** live numbers for the headless checks (__MJ.arena.boundary.stats). */
  stats: {
    /** physics steps the boundary has run in. */
    steps: number;
    /** steps in which at least one body was inside a band. */
    touches: number;
    /** position-guard clamps applied. */
    guards: number;
    /** largest velocity change the boundary itself applied in one step (m/s). */
    maxDv: number;
    /** the same, as a deceleration (m/s^2), and in g. */
    maxAccel: number;
    maxG: number;
    /** dynamic bodies the boundary is watching. */
    bodies: number;
  };
}

function makeSoftBoundary(bounds: TerrainBounds): SoftBoundary {
  const over = 0.4;
  const q = (v: number) => Math.round(v * 100) / 100;
  return {
    limit: {
      xMin: q(bounds.minX + TRUCK_REACH), xMax: q(bounds.maxX - TRUCK_REACH),
      zMin: q(bounds.minZ + TRUCK_REACH), zMax: q(bounds.maxZ - TRUCK_REACH),
    },
    guard: {
      xMin: q(bounds.minX + TRUCK_REACH - over), xMax: q(bounds.maxX - TRUCK_REACH + over),
      zMin: q(bounds.minZ + TRUCK_REACH - over), zMax: q(bounds.maxZ - TRUCK_REACH + over),
    },
    band: 3.5, over,
    aMin: 2, aMax: 28, power: 1.8, aCap: 30, vBack: 1.2,
    stats: { steps: 0, touches: 0, guards: 0, maxDv: 0, maxAccel: 0, maxG: 0, bodies: 0 },
  };
}

/**
 * How much outward speed (m/s) to take off ONE side in ONE step.
 * `depth` is how far the body is past the band's inner edge, `room` how much further it may go
 * before the position guard. Returns 0 when the body is already doing what the boundary wants.
 */
function bleedOutward(vOut: number, depth: number, room: number, sb: SoftBoundary, dt: number): number {
  if (depth <= 0) return 0;
  const u = Math.min(1, depth / (sb.band + sb.over));
  // What the boundary would like: at rest, a slow inward drift that grows with depth, so a truck
  // parked against the barrier eases off it instead of sitting on it. Never more than vBack, so
  // the boundary can never flick a truck inwards.
  const wanted = -sb.vBack * u * u;
  const excess = vOut - wanted;
  if (excess <= 0) return 0;
  const ramp = sb.aMin + (sb.aMax - sb.aMin) * Math.pow(u, sb.power);
  // Still fast? Then the ramp is not enough on its own: ask for the deceleration that stops the
  // truck exactly at the guard (v^2 / 2s) instead, so a top-speed ram is always arrested before
  // the guard while a slow one never sees more than the ramp.
  const stop = vOut > 0 ? (vOut * vOut) / (2 * Math.max(room, 0.6)) : 0;
  const a = Math.min(Math.max(ramp, stop), sb.aCap);
  return Math.min(excess, a * dt);
}

/**
 * Installs the soft boundary: the velocity half runs INSIDE the physics step (a Jolt
 * PhysicsStepListener, so the correction is part of the simulation and not a teleport after it),
 * the position guard runs just after the step returns.
 *
 * Two Jolt rules this binding insists on, both found the hard way (a hung page):
 *   - the per-body calls must go through PhysicsSystem.GetBodyInterfaceNoLock(); the locking
 *     interface deadlocks on the first GetMotionType() from inside a step listener;
 *   - SetPosition() must NOT be called from inside the listener at all (the broad phase is locked
 *     during the step), which is why the position guard lives in the wrapper instead.
 *
 * The wrapper also tells the boundary how long a step is: PhysicsStepListener.OnStep receives a
 * context pointer the JS binding cannot read back, so the length comes from the Step(dt, n) call
 * main.ts already makes (fixed 1/120 s in main.ts).
 */
function attachSoftBoundary(ctx: PhysicsCtx, sb: SoftBoundary): void {
  const Jolt = ctx.Jolt, system = ctx.system;
  if ((ctx as any).__softBoundary) return;           // one boundary per physics world
  (ctx as any).__softBoundary = sb;
  const bi = system.GetBodyInterfaceNoLock();
  const pos = new Jolt.RVec3(0, 0, 0);
  const rot = new Jolt.Quat(0, 0, 0, 1);
  const vel = new Jolt.Vec3(0, 0, 0);

  let dt = 1 / 120;

  // The bodies to watch: every dynamic body in the world (the truck and anything loose). The list
  // is only rebuilt when Jolt's body count changes, i.e. during boot.
  let ids: any[] = [];
  let idList: any = null;                      // kept alive: the BodyIDs come out of it without being copied
  let knownCount = -1;
  const refresh = () => {
    const n = system.GetNumBodies();
    if (n === knownCount) return;
    knownCount = n;
    try {
      idList = new Jolt.BodyIDVector();
      system.GetBodies(idList);
      const list: any[] = [];
      for (let i = 0; i < idList.size(); i++) {
        const id = idList.at(i);
        try {
          if (bi.GetMotionType(id) === Jolt.EMotionType_Dynamic) list.push(id);
        } catch { /* a body that vanished mid-listing */ }
      }
      ids = list;
      sb.stats.bodies = list.length;
    } catch (err) {
      console.warn('[arena] soft boundary could not list the dynamic bodies', err);
      ids = [];
    }
  };

  /** The spring-damper half: bleed the outward velocity component, inside the physics step. */
  const applyVelocity = (h: number): void => {
    sb.stats.steps++;
    refresh();
    for (let k = 0; k < ids.length; k++) {
      const id = ids[k];
      try {
        bi.GetPositionAndRotation(id, pos, rot);
        const px = pos.GetX(), pz = pos.GetZ();
        // Depth into each side's band; positive only inside it.
        const dXp = px - (sb.limit.xMax - sb.band);
        const dXm = (sb.limit.xMin + sb.band) - px;
        const dZp = pz - (sb.limit.zMax - sb.band);
        const dZm = (sb.limit.zMin + sb.band) - pz;
        if (dXp <= 0 && dXm <= 0 && dZp <= 0 && dZm <= 0) continue;

        sb.stats.touches++;
        const v = bi.GetLinearVelocity(id);
        const vx0 = v.GetX(), vy = v.GetY(), vz0 = v.GetZ();
        let vx = vx0, vz = vz0;
        if (dXp > 0) vx -= bleedOutward(vx, dXp, sb.guard.xMax - px, sb, h);
        if (dXm > 0) vx += bleedOutward(-vx, dXm, px - sb.guard.xMin, sb, h);
        if (dZp > 0) vz -= bleedOutward(vz, dZp, sb.guard.zMax - pz, sb, h);
        if (dZm > 0) vz += bleedOutward(-vz, dZm, pz - sb.guard.zMin, sb, h);
        if (vx === vx0 && vz === vz0) continue;

        vel.Set(vx, vy, vz);
        bi.SetLinearVelocity(id, vel);
        bi.ActivateBody(id);
        const dv = Math.hypot(vx - vx0, vz - vz0);
        if (dv > sb.stats.maxDv) {
          sb.stats.maxDv = dv;
          sb.stats.maxAccel = dv / h;
          sb.stats.maxG = dv / h / 9.81;
        }
      } catch { /* never let one body stop the boundary from containing the others */ }
    }
  };

  /**
   * The position guard: the outermost a body's centre may get. It is driven by the velocity ramp
   * above, so it only fires on a full-throttle top-speed ram, and then it pins the body while the
   * ramp keeps bleeding the rest of the outward speed instead of bouncing it back.
   */
  const applyGuard = (): void => {
    for (let k = 0; k < ids.length; k++) {
      const id = ids[k];
      try {
        bi.GetPositionAndRotation(id, pos, rot);
        const ox = pos.GetX(), oz = pos.GetZ();
        let px = ox, pz = oz;
        if (px > sb.guard.xMax) px = sb.guard.xMax;
        else if (px < sb.guard.xMin) px = sb.guard.xMin;
        if (pz > sb.guard.zMax) pz = sb.guard.zMax;
        else if (pz < sb.guard.zMin) pz = sb.guard.zMin;
        if (px === ox && pz === oz) continue;
        pos.Set(px, pos.GetY(), pz);
        bi.SetPosition(id, pos, Jolt.EActivation_Activate);
        sb.stats.guards++;
      } catch { /* keep containing the rest */ }
    }
  };

  try {
    const listener = new Jolt.PhysicsStepListenerJS();
    // Own property on purpose: the binding checks hasOwnProperty("OnStep") on the JS object.
    listener.OnStep = () => {
      try { applyVelocity(dt); } catch (err) { console.warn('[arena] soft boundary step failed', err); }
    };
    system.AddStepListener(listener);
  } catch (err) {
    console.warn('[arena] soft boundary listener unavailable — falling back to hard wall boxes', err);
    // A binding without JS step listeners cannot run the soft boundary at all. Rather than leave
    // the arena with no edge, put the old boxes back exactly on the dirt line: a hard stop is
    // better than driving off the world, and this path is never taken with the shipped binding.
    const xw = sb.limit.xMax + TRUCK_REACH, zw = sb.limit.zMax + TRUCK_REACH;
    const xx = xw + 0.6, zc = (zw + sb.limit.zMin - TRUCK_REACH) / 2;
    const zh = (zw - (sb.limit.zMin - TRUCK_REACH)) / 2;
    staticBox(ctx, xx, 4, zc, 0.6, 5, zh + 2);
    staticBox(ctx, -xx, 4, zc, 0.6, 5, zh + 2);
    staticBox(ctx, 0, 4, zw + 0.6, xw + 1, 5, 0.6);
    staticBox(ctx, 0, 4, sb.limit.zMin - TRUCK_REACH - 0.6, xw + 1, 5, 0.6);
  }

  try {
    const jolt: any = ctx.jolt;
    if (typeof jolt.Step === 'function' && !jolt.__softBoundaryStep) {
      const step = jolt.Step.bind(jolt);
      jolt.Step = (h: number, n: number) => {
        if (typeof h === 'number' && h > 0) dt = h;
        const result = step(h, n);
        try { applyGuard(); } catch (err) { console.warn('[arena] soft boundary guard failed', err); }
        return result;
      };
      jolt.__softBoundaryStep = true;
    }
  } catch (err) {
    console.warn('[arena] soft boundary guard not installed, the velocity ramp still contains the truck', err);
  }
}

// ------------------------------------------------------------------ stadium ----

/** Superellipse outline point at angle t, pushed out by `s` metres, at height y. */
function ringPoint(t: number, s: number, y: number, out = new THREE.Vector3()) {
  const c = Math.cos(t), sn = Math.sin(t);
  const e = 2 / BOWL.n;
  const px = Math.sign(c) * Math.pow(Math.abs(c), e) * (BOWL.a + s);
  const pz = Math.sign(sn) * Math.pow(Math.abs(sn), e) * (BOWL.b + s);
  return out.set(px, y, pz);
}

/** Horizontal strip (seat deck) between two outline offsets at height y. */
function ringStrip(s0: number, s1: number, y: number, uvScale = 0.15): THREE.BufferGeometry {
  const N = BOWL.seg;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  let run = 0;
  const prev = ringPoint(0, (s0 + s1) / 2, y, new THREE.Vector3());
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * Math.PI * 2;
    ringPoint(t, s0, y, A);
    ringPoint(t, s1, y, B);
    run += A.distanceTo(prev) * 0.5 + B.distanceTo(prev) * 0.5;
    prev.copy(A);
    pos.push(A.x, A.y, A.z, B.x, B.y, B.z);
    uv.push(run * uvScale, 0, run * uvScale, (s1 - s0) * uvScale);
    if (i < N) {
      const a = i * 2;
      idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Vertical strip (riser) between two heights at outline offset s. */
function ringRiser(s: number, y0: number, y1: number, uvScale = 0.15): THREE.BufferGeometry {
  const N = BOWL.seg;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  let run = 0;
  const prev = ringPoint(0, s, y0, new THREE.Vector3());
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * Math.PI * 2;
    ringPoint(t, s, y0, A);
    ringPoint(t, s, y1, B);
    run += A.distanceTo(prev);
    prev.copy(A);
    pos.push(A.x, A.y, A.z, B.x, B.y, B.z);
    uv.push(run * uvScale, 0, run * uvScale, (y1 - y0) * uvScale);
    if (i < N) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** One seated spectator (very low poly: torso + head + legs), origin at seat height. */
function spectatorGeometry(): THREE.BufferGeometry {
  const torso = new THREE.BoxGeometry(0.44, 0.56, 0.34);
  torso.translate(0, 0.28, 0);
  const shoulders = new THREE.BoxGeometry(0.50, 0.16, 0.30);
  shoulders.translate(0, 0.55, 0);
  const head = new THREE.IcosahedronGeometry(0.125, 0);
  head.scale(1, 1.15, 1);
  head.translate(0, 0.78, 0);
  const legs = new THREE.BoxGeometry(0.36, 0.22, 0.52);
  legs.translate(0, 0.11, 0.22);
  const parts = [torso, shoulders, head, legs].map((g) => (g.index ? g.toNonIndexed() : g));
  const merged = mergeGeometries(parts, false)!;
  merged.computeVertexNormals();
  // skin-toned heads, clothes tinted per instance
  const n = merged.attributes.position.count;
  const col = new Float32Array(n * 3).fill(1);
  const hIdx0 = parts[0].attributes.position.count + parts[1].attributes.position.count - 1; // head spans this range
  const headStart = parts[0].attributes.position.count + parts[1].attributes.position.count;
  const headCount = parts[2].attributes.position.count;
  for (let i = headStart; i < Math.min(n, headStart + headCount); i++) {
    col[i * 3 + 0] = 0.86; col[i * 3 + 1] = 0.66; col[i * 3 + 2] = 0.52;
  }
  merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return merged;
}

function buildCrowd(scene: THREE.Scene, mats: Materials, density: number) {
  const geo = spectatorGeometry();
  const dummy = new THREE.Object3D();
  const P = new THREE.Vector3();
  const matrices: number[] = [];
  const colors: number[] = [];
  const shades = [0x2b3a52, 0x3b3e46, 0x6b2b30, 0x8d8577, 0x24402f, 0x4a3a5c, 0x7a5a34, 0x9aa0a8, 0x1f2733, 0x5c5348];
  const aisles = 8;
  const aisleHalf = 0.05;

  for (let r = 0; r < BOWL.rows; r++) {
    const y = BOWL.y0 + r * BOWL.rise;
    const sMid = r * BOWL.run + BOWL.run * 0.54;
    // perimeter of this row
    let per = 0;
    let prev = ringPoint(0, sMid, y, new THREE.Vector3());
    for (let i = 1; i <= 48; i++) {
      ringPoint((i / 48) * Math.PI * 2, sMid, y, P);
      per += P.distanceTo(prev);
      prev.copy(P);
    }
    const count = Math.max(8, Math.floor(per / (0.62 / density)));
    // aisle centre points for this row (world space) so exclusion is measured in metres
    const aislePts: THREE.Vector3[] = [];
    for (let a = 0; a < aisles; a++) {
      aislePts.push(ringPoint((a / aisles) * Math.PI * 2, sMid, y, new THREE.Vector3()));
    }
    for (let i = 0; i < count; i++) {
      const t = (i / count) * Math.PI * 2 + (r % 2) * (Math.PI / count);
      ringPoint(t, sMid + (Math.random() - 0.5) * 0.3, y, P);
      let inAisle = false;
      for (const ap of aislePts) {
        if (Math.hypot(P.x - ap.x, P.z - ap.z) < 0.75) { inAisle = true; break; }
      }
      if (inAisle) continue;
      if (Math.random() < 0.1) continue;        // some empty seats

      dummy.position.copy(P);
      dummy.lookAt(P.x * 0.2, y + 1.1, P.z * 0.2);
      dummy.rotateY(Math.PI);
      dummy.scale.setScalar(0.8 + Math.random() * 0.2);
      dummy.updateMatrix();
      matrices.push(...dummy.matrix.elements);
      const c = new THREE.Color(shades[(Math.random() * shades.length) | 0]);
      c.multiplyScalar((0.6 + Math.random() * 0.4) * (1 - 0.42 * (r / BOWL.rows)));
      colors.push(c.r, c.g, c.b);
    }
  }

  const count = colors.length / 3;
  const inst = new THREE.InstancedMesh(geo, mats.crowd3d, count);
  inst.instanceMatrix.array.set(matrices);
  inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(colors), 3);
  inst.instanceMatrix.needsUpdate = true;
  inst.frustumCulled = false;
  inst.castShadow = false;
  inst.receiveShadow = false;
  scene.add(inst);
  return { count, inst };
}

function buildAllegiantStadium(scene: THREE.Scene, mats: Materials) {
  // ---- apron ----
  // Concrete surround, tiled with the Allegiant apron set (colour + normal + AO) and sized to
  // reach behind the front wall so no gap can open between the dirt and the stands.
  const apronMat = makeApronMaterial(mats, Math.round((BOWL.a + 2) * 2 / 6), Math.round((BOWL.b + 2) * 2 / 6));
  // The apron plane runs under the whole dirt field, 20 mm below the terrain mesh — and 12.5 %
  // of the terrain samples are at exactly y 0, so at 100 m+ (the camera near plane is 0.2 m, the
  // depth step ~3 mm there) the two planes trade places and the far dirt shimmers. A positive
  // polygon offset always loses the depth test to the terrain it sits under, with no geometric
  // change and no gap at the dirt edge.
  apronMat.polygonOffset = true;
  apronMat.polygonOffsetFactor = 3;
  apronMat.polygonOffsetUnits = 3;
  const apron = new THREE.Mesh(
    new THREE.PlaneGeometry((BOWL.a + 2) * 2, (BOWL.b + 2) * 2), apronMat);
  apron.rotation.x = -Math.PI / 2;
  apron.position.y = -0.02;
  apron.receiveShadow = true;
  apron.name = 'apron';
  scene.add(apron);

  // ---- front wall + LED ribbon around the field ----
  const wall = new THREE.Mesh(ringRiser(0.2, 0.0, BOWL.y0, 0.2), mats.wallConcrete);
  wall.receiveShadow = true;
  scene.add(wall);
  const ribbon = new THREE.Mesh(ringRiser(0.16, BOWL.y0 - 1.05, BOWL.y0 - 0.15, 0.06), mats.ledRibbon);
  scene.add(ribbon);

  // ---- seating bowl: rows of deck + riser ----
  const seatGeos: THREE.BufferGeometry[] = [];
  const riserGeos: THREE.BufferGeometry[] = [];
  for (let r = 0; r < BOWL.rows; r++) {
    const y = BOWL.y0 + r * BOWL.rise;
    const s0 = r * BOWL.run, s1 = (r + 1) * BOWL.run;
    seatGeos.push(ringStrip(s0, s1, y));
    riserGeos.push(ringRiser(s1, y, y + BOWL.rise));
  }
  const seats = new THREE.Mesh(mergeGeometries(seatGeos, false)!, mats.seatDeck);
  seats.receiveShadow = true;
  scene.add(seats);
  const risers = new THREE.Mesh(mergeGeometries(riserGeos, false)!, mats.riserConcrete);
  risers.receiveShadow = true;
  scene.add(risers);

  // aisle strips (world-space ~1.1 m wide, scaled per row so the superellipse does not widen them)
  const aisleGeos: THREE.BufferGeometry[] = [];
  for (let a = 0; a < 8; a++) {
    const t = (a / 8) * Math.PI * 2;
    for (let r = 0; r < BOWL.rows; r++) {
      const y = BOWL.y0 + r * BOWL.rise;
      const s0 = r * BOWL.run, s1 = (r + 1) * BOWL.run;
      const rr = (BOWL.a + BOWL.b) / 2 + r * BOWL.run;
      const halfAng = Math.min(0.16, 0.55 / rr);
      const A = ringPoint(t - halfAng, s0, y), B = ringPoint(t + halfAng, s0, y);
      const C = ringPoint(t - halfAng, s1, y), D = ringPoint(t + halfAng, s1, y);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([
        A.x, A.y + 0.03, A.z, B.x, B.y + 0.03, B.z, C.x, C.y + 0.03, C.z,
        B.x, B.y + 0.03, B.z, D.x, D.y + 0.03, D.z, C.x, C.y + 0.03, C.z,
      ], 3));
      g.computeVertexNormals();
      aisleGeos.push(g);
    }
  }
  scene.add(new THREE.Mesh(mergeGeometries(aisleGeos, false)!, mats.aisleMat));

  // ---- 3D crowd ----
  // density 0.62 (was 1.15): the bowl perimeter roughly doubled when it grew to 42 x 68 to enclose
  // the real 80 x 130 m dirt, so the per-metre density is scaled to keep the crowd at ~10k
  // instances instead of ~19k.
  const { count: crowdCount, inst: crowdInst } = buildCrowd(scene, mats, 0.62);

  // ---- upper deck (textured ring) + suite band ----
  const sTop = BOWL.rows * BOWL.run;
  const yTop = BOWL.y0 + BOWL.rows * BOWL.rise;
  scene.add(new THREE.Mesh(ringRiser(sTop + 0.2, yTop, yTop + 9), mats.crowd));
  scene.add(new THREE.Mesh(ringRiser(sTop + 0.1, yTop - 2.0, yTop - 0.5, 0.1), mats.suiteGlow));

  // ---- roof ring + trusses ----
  // Everything concentric with the bowl or hung at the field centre is merged per material
  // before it reaches the scene: roofMat (deck + soffit), trussMat (the truss ring, the
  // videoboard frame, the hanger) and canopyLed (the two fascia strips) were six separate draw
  // calls, and their bounding spheres are concentric — they are either all in the frustum or all
  // out of it, so merging cannot lose a cull. Measured: the Allegiant bowl was 13 of the phone
  // preset's 53 colour-pass draw calls, 3 of them these.
  const roofGroup = new THREE.Group();
  roofGroup.name = 'bowl#roof';
  roofGroup.matrixAutoUpdate = false;
  const roofDeck = new THREE.Mesh(mergeGeometries([ringStrip(sTop + 0.2, sTop + 27, yTop + 11)], false)!, mats.roofMat);
  roofDeck.name = 'bowl-roofdeck';
  roofGroup.add(roofDeck);
  const soffit = new THREE.Mesh(mergeGeometries([ringStrip(sTop + 0.2, sTop + 27, yTop + 9.6)], false)!, mats.roofMat);
  soffit.name = 'bowl-soffit';
  roofGroup.add(soffit);

  const trussGeos: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 16; i++) {
    const t = (i / 16) * Math.PI * 2;
    const a = ringPoint(t, 5, yTop + 10.6, new THREE.Vector3());
    const b = ringPoint(t, sTop + 2, yTop + 10.6, new THREE.Vector3());
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    const box = new THREE.BoxGeometry(0.42, 0.42, len);
    const m = new THREE.Matrix4().lookAt(a, b, new THREE.Vector3(0, 1, 0));
    m.setPosition(new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5));
    box.applyMatrix4(m);
    trussGeos.push(box);
  }
  for (const rr of [11, 25, sTop]) {
    const p: number[] = [], idx: number[] = [];
    const N = 72;
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * Math.PI * 2;
      const pt = ringPoint(t, rr, yTop + 10.2, new THREE.Vector3());
      p.push(pt.x, pt.y - 0.25, pt.z, pt.x, pt.y + 0.25, pt.z);
      if (i < N) { const k = i * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((p.length / 3) * 2), 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    trussGeos.push(g);
  }
  const trussMesh = new THREE.Mesh(mergeGeometries(trussGeos, false)!, mats.trussMat);
  trussMesh.name = 'bowl-truss';
  roofGroup.add(trussMesh);

  // ---- canopy lighting: warm LED strips around the roof fascia and soffit ring ----
  for (const [sOff, yOff, thick] of [[sTop + 0.4, yTop + 9.4, 0.55], [sTop + 8, yTop + 9.45, 0.4]] as [number, number, number][]) {
    const strip = new THREE.Mesh(ringRiser(sOff, yTop + yOff, yTop + yOff + thick, 0.02), mats.canopyLed);
    strip.name = 'bowl-canopyled';
    roofGroup.add(strip);
  }
  // soft downlight panel ring under the canopy edge so the roof is never a black void
  const soffitGlow = new THREE.Mesh(ringStrip(sTop + 2, sTop + 9, yTop + 9.5, 0.02), mats.canopyGlow);
  scene.add(soffitGlow);

  // ---- hanging videoboard ----
  const board = new THREE.Mesh(new THREE.BoxGeometry(19, 8.4, 19), mats.videoboard);
  board.position.y = yTop + 6.2;
  scene.add(board);
  const boardFrame = new THREE.Mesh(new THREE.BoxGeometry(20.4, 9.8, 20.4), mats.trussMat);
  boardFrame.position.y = yTop + 6.2;
  roofGroup.add(boardFrame);
  const hanger = new THREE.Mesh(new THREE.BoxGeometry(1.2, 6.5, 1.2), mats.trussMat);
  hanger.position.y = yTop + 10.6;
  roofGroup.add(hanger);
  // fold the six roof/truss/LED meshes into one draw per material (roofMat, trussMat, canopyLed)
  try {
    const roofStats = mergeStaticByMaterial(roofGroup);
    if (roofStats.groups) console.info(mergeSummary('bowl roof', roofStats));
  } catch (e) {
    console.warn('[merge] bowl roof left as it was', e);
  }
  scene.add(roofGroup);

  // ---- floodlight rigs + haze ----
  const banks: [number, number][] = [[-24, -15], [24, -15], [-24, 15], [24, 15], [0, -19], [0, 19]];
  for (const [bx, bz] of banks) {
    const rig = new THREE.Group();
    rig.add(new THREE.Mesh(new THREE.BoxGeometry(9, 0.5, 0.5), mats.trussMat));
    for (let c = 0; c < 4; c++) {
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.9, 0.9), mats.lampFace);
      lamp.position.set((c - 1.5) * 2.2, -0.5, 0);
      rig.add(lamp);
      const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.85, 1.1, 0.7, 12, 1, true), mats.trussMat);
      shade.position.set((c - 1.5) * 2.2, -1.05, 0);
      rig.add(shade);
    }
    rig.position.set(bx, yTop + 7.4, bz);
    rig.lookAt(0, 1, 0);
    scene.add(rig);

  }

  return { count: crowdCount, inst: crowdInst };
}

// ------------------------------------------------------------------ props ----

/** Places one GLB; resolves true only when the mesh actually landed in the scene. */
type PlaceFn = (url: string, x: number, y: number, z: number, scale: number, yaw?: number) => Promise<boolean>;

/** Places one GLB and hands back the object that was added (null when it failed). */
type PlaceObjectFn = (url: string, x: number, y: number, z: number, scale: number, yaw?: number) => Promise<THREE.Object3D | null>;

interface ModelStore {
  /** Fetches each url once, then hands out a clone per placement. Never rejects. */
  place: PlaceFn;
  /** Same, but resolves the placed object so a collider can be built from its mesh. */
  placeObject: PlaceObjectFn;
}

/** GLB store: repeat props (6 barricades, 4 tyres, the clump scatter) cost one download each. */
function makeModelStore(scene: THREE.Scene): ModelStore {
  const gltf = new GLTFLoader();
  const cache = new Map<string, Promise<THREE.Object3D | null>>();
  const load = (url: string): Promise<THREE.Object3D | null> => {
    let p = cache.get(url);
    if (!p) {
      p = new Promise<THREE.Object3D | null>((resolve) => {
        gltf.load(url, (g) => {
          try {
            g.scene.traverse((o: any) => {
              if (o.isMesh) {
                o.castShadow = true; o.receiveShadow = true;
                const m = o.material as THREE.MeshStandardMaterial;
                if (m && m.map) m.map.anisotropy = 8;
              }
            });
            resolve(g.scene);
          } catch (err) {
            console.warn('[props] malformed', url, err);
            resolve(null);
          }
        }, undefined, (e) => { console.warn('[props] failed', url, e); resolve(null); });
      });
      cache.set(url, p);
    }
    return p;
  };
  const placeObject: PlaceObjectFn = (url, x, y, z, scale, yaw = 0) =>
    load(url).then((root) => {
      if (!root) return null;
      try {
        const o = root.clone(true);
        o.position.set(x, y, z);
        o.rotation.y = yaw;
        o.scale.setScalar(scale);
        // every prop placed through the store is a STATIC set piece: tag it so the draw-call
        // pass (mergeStaticProps, below) can batch it with the others by material. The clones
        // share their material objects with the cached prototype, which is what makes a
        // 24-barricade field one draw call.
        o.userData = { ...(o.userData || {}), mjStaticProp: true };
        scene.add(o);
        return o;
      } catch (err) {
        console.warn('[props] clone failed', url, err);
        return null;
      }
    });
  const place: PlaceFn = (url, x, y, z, scale, yaw = 0) =>
    placeObject(url, x, y, z, scale, yaw).then((o) => o !== null);
  return { place, placeObject };
}

/**
 * Draw-call pass for the static set dressing: every prop placed through the store (the track's
 * authored props, Allegiant's dressing and the dirt clumps) is merged PER MATERIAL into a
 * handful of big buffers.
 *
 * Measured on the iPhone proxy at the menu camera: 88 static objects = 79 of the main pass's
 * draw calls, and 18 calls even in the driving view (24 barricades alone are 24 draws for one
 * 11 k-triangle mesh that never moves). Merging preserves every triangle's world transform, material and
 * castShadow/receiveShadow flag, so the picture is identical — only how it is submitted
 * changes. Colliders are built BEFORE this runs (propColliders reads the mesh), and nothing
 * here has a Jolt body of its own.
 */
function mergeStaticProps(scene: THREE.Scene): { roots: number; groups: number; saved: number } | null {
  const roots = scene.children.filter((c: any) => c && c.userData && c.userData.mjStaticProp === true);
  if (roots.length < 2) return null;
  // ONLY merge material groups that actually repeat: a merged mesh gets one bounding sphere
  // around the whole field, so it can never be frustum-culled again, and merging two or three
  // one-off props trades 2 draw calls for always drawing all their triangles (measured: an
  // unconditional merge took the driving view from 750 k to 861 k triangles for 2 calls). Four
  // or more copies — the 24 barricades, the clump and gravel scatters — is where it pays.
  const MIN_GROUP = 4;
  const perMat = new Map<any, number>();
  for (const r of roots) {
    r.traverse((o: any) => {
      if (!o.isMesh || o.isInstancedMesh) return;
      const m: any = Array.isArray(o.material) ? null : o.material;
      if (m) perMat.set(m, (perMat.get(m) || 0) + 1);
    });
  }
  const batch = new THREE.Group();
  batch.name = 'props#batch';
  scene.add(batch);
  for (const r of roots) batch.add(r);       // both parents are at the origin: transforms hold
  let stats: MergeStats | null = null;
  try {
    stats = mergeStaticByMaterial(batch, {
      disposeSources: true,
      skip: (mesh: any) => (perMat.get(mesh.material) || 0) < MIN_GROUP,
    });
  } catch (e) {
    console.warn('[merge] static props left as they were', e);
    return null;
  }
  if (!stats.groups) {
    // nothing merged: put the props back where they were so the scene graph is untouched
    for (const r of roots) { scene.add(r); }
    batch.removeFromParent();
    return null;
  }
  console.info(mergeSummary('static props', stats));
  return { roots: roots.length, groups: stats.groups, saved: stats.saved };
}

// ---- the authored Allegiant track furniture ------------------------------------------
// public/assets/track/props.json (extracted from the real level) lists the three MJTrackPropPack
// TSStatics the level author placed, and public/assets/track/vehicles.json lists the four wrecked
// spawn cars. Both fetches are guarded and both lists are inlined below with the verified values,
// so a missing or half-written file changes nothing.
//
// The authored y values are heights above the dirt plane and all three props are MEANT to be
// planted in the terrain: the miniflip's top edge (1.797 m) is level with the sculpted dirt
// plateau it sits in, the pipe lies half buried along the platform lip, and the trenchbox is sunk
// 1.96 m into the south ridge with 1.46 m of it standing proud. They used to carry NO physics
// body at all, which is why the truck drove straight through them; each one is now backed by
// static Jolt colliders built from its own mesh (see propColliders.ts), sunk into the dirt with
// it. The Polyl Haven dressing props below are still visual only.

const TRACK_BASE = './assets/models/track/';

interface AuthoredProp {
  kind: string; model: string;
  pos: [number, number, number];
  yawDeg: number; scale: number;
  /** per-track GLB (assets/tracks/<id>/props/<model>.glb); when absent the shared
   *  assets/models/track/<model>.glb is used, which is what the Allegiant props.json wants. */
  url?: string;
  /** full 3x3 rotation in the three.js frame (row-major) when the level is not a pure yaw. */
  rot3?: number[];
  /** non-uniform scale (three order x, y, z) - a level stretches its ramp pieces. */
  scaleVec?: [number, number, number];
  /** false = visual only: no Jolt collider is built from the mesh. */
  collide: boolean;
  /**
   * true = the level itself does NOT draw this TSStatic — either it carries `hidden: true`
   * (Glendale's 143 hidden RampPack ramp pieces) or it sits in a SimGroup the author named for
   * the job (Las Vegas's `hidden/Blocks` + `hidden/TrenchBox` + `hidden/Dirt`, 384 placements),
   * both superseded by the level's sculpted dirt. The polish pass hides it before anything else:
   * no draw, no collider, no shadow.
   */
  levelHidden?: boolean;
  /** the hide SimGroup that made it levelHidden (`hidden/Blocks`), for the counters. */
  hiddenGroup?: string;
}

const AUTHORED_PROPS: AuthoredProp[] = [
  { kind: 'miniflip', model: 'miniflip', pos: [20.0663, 0, 29.3162], yawDeg: 0, scale: 1, collide: true },
  { kind: 'pipe', model: 'pipe', pos: [-23.4104, 0.5271, -1.1984], yawDeg: -90, scale: 1.25, collide: true },
  { kind: 'trenchbox', model: 'trenchbox', pos: [0, 0, -53.3776], yawDeg: -90, scale: 1, collide: true },
];

interface AuthoredWreck { pos: [number, number, number]; yawDeg: number; }

/** The authored crush-car row: two pairs of wrecks on the banks of the two corner ramps. */
const AUTHORED_WRECKS: AuthoredWreck[] = [
  { pos: [-19.6749, 1.0951, 7.4936], yawDeg: -107.58 },
  { pos: [19.9319, 1.132, 7.2886], yawDeg: 105.2 },
  { pos: [-20.1158, 0.6416, 9.2446], yawDeg: -107.57 },
  { pos: [20.2286, 0.5768, 9.1562], yawDeg: 105.2 },
];

/** Guarded JSON fetch. `res.ok` alone proves nothing: the dev server answers a 404 with index.html. */
async function readJson(url: string): Promise<any | null> {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    if (!(res.headers.get('content-type') || '').includes('json')) return null;
    return await res.json();
  } catch (e) {
    console.warn('[track] could not read', url, e);
    return null;
  }
}

/**
 * props.json -> authored props. `here` is true for the Allegiant track, the only one that has
 * verified fallback values inlined: another track's props.json is the whole truth, and when it
 * fails to load that track simply has no props instead of Allegiant's three.
 */
async function readAuthoredProps(url: string, fallback: boolean): Promise<AuthoredProp[]> {
  const json = await readJson(url);
  const out: AuthoredProp[] = [];
  for (const e of (json && Array.isArray(json.props) ? json.props : [])) {
    const p = e && e.pos;
    if (!p || p.length < 3) continue;
    const pos: [number, number, number] = [Number(p[0]), Number(p[1]), Number(p[2])];
    if (!pos.every((v) => Number.isFinite(v))) continue;
    const model = String(e.model || e.kind || e.id || '');
    if (!model) continue;
    const yaw = Number(e.yawDeg), scale = Number(e.scale);
    const sv = e.scaleVec;
    const rot = e.rot3;
    out.push({
      kind: String(e.kind || model), model, pos,
      yawDeg: Number.isFinite(yaw) ? yaw : 0,
      scale: Number.isFinite(scale) && scale > 0.05 ? scale : 1,
      url: typeof e.url === 'string' ? e.url : undefined,
      rot3: Array.isArray(rot) && rot.length === 9 ? rot.map(Number) : undefined,
      scaleVec: Array.isArray(sv) && sv.length === 3
        ? [Number(sv[0]), Number(sv[1]), Number(sv[2])] as [number, number, number] : undefined,
      collide: e.collide !== false,
      // a placement the level does NOT draw is not part of its art: accepted from the importer's
      // `levelHidden` (which covers both the TSStatic's own `hidden: true` and the hide SimGroup
      // it was parked in) or parse_level's own `hidden`. The other tracks' props.json set
      // neither, so nothing else changes.
      levelHidden: e.levelHidden === true || e.hidden === true,
      hiddenGroup: typeof e.hiddenGroup === 'string' ? e.hiddenGroup : undefined,
    });
  }
  return out.length ? out : (fallback ? AUTHORED_PROPS : []);
}

/** vehicles.json -> authored wreck row (falls back to the verified values for Allegiant only). */
async function readAuthoredWrecks(url: string, fallback: boolean): Promise<AuthoredWreck[]> {
  const json = await readJson(url);
  const out: AuthoredWreck[] = [];
  for (const e of (json && Array.isArray(json.vehicles) ? json.vehicles : [])) {
    if (e && e.hero) continue;                                 // hero vehicles are not wrecks
    const p = e && e.pos;
    if (!p || p.length < 3) continue;
    const pos: [number, number, number] = [Number(p[0]), Number(p[1]), Number(p[2])];
    if (!pos.every((v) => Number.isFinite(v))) continue;
    const yaw = Number(e.yawDeg);
    out.push({ pos, yawDeg: Number.isFinite(yaw) ? yaw : 0 });
  }
  return out.length ? out : (fallback ? AUTHORED_WRECKS : []);
}

// Dressing props around the field: [x, z, yaw, scale, url]. Their y is sampled from the terrain.
const M_BARRIER = './assets/models/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf';
const M_TYRE = './assets/models/old_tyre/old_tyre_1k.gltf';

const DRESSING: [number, number, number, number, string][] = [
  [-26.0, 14.0, 0.2, 1, M_BARRIER],
  [-24.5, 15.4, 0.2, 1, M_BARRIER],
  [26.5, -14.5, -1.4, 1, M_BARRIER],
  [-27.5, -12.0, 0.4, 0.65, M_TYRE],
  [-26.2, -13.4, 1.1, 0.65, M_TYRE],
  [26.5, -13.0, 2.0, 0.65, M_TYRE],
  [27.4, -11.6, 0.9, 0.65, M_TYRE],
  [-26.5, 9.5, 0.8, 1.15, './assets/models/covered_car/covered_car_1k.gltf'],
  [26.0, 13.5, -0.6, 1.1, './assets/models/portable_searchlight/portable_searchlight_1k.gltf'],
  // The A-frame road barricades (prop-barricade/barricade.glb, material 'traffic_barricade') that
  // stood here are gone: eight of them — a row of six along z 17.6 at x -14 .. 14 across the
  // middle of the dirt, plus two at z -21.5 by the school bus and the wreck row (the previous
  // round had already moved those two off the south slope). They read as traffic fencing in the
  // middle of the course. Nothing else in the dressing changed: the concrete road barriers, tyre
  // stacks, covered car, searchlight, clumps and the authored miniflip/pipe/trenchbox stay.
  // (the five cone clusters that stood at (-16, 15.2), (16, 15), (24.5, -10), (0, 31) and
  //  (-20, -16.4) are gone too: no traffic cones on the track)
];

// The crush-car LINE-UP: [x, z, yaw, modelIndex] — modelIndex is the position in
// `COOKIE_POOL` (src/crush.ts), which is also the order the GLBs load in. Twelve wrecks in
// COOKIE_POOL order: 6 vintage American iron from the Cookies pack + 6 BeamNG FPSCrushPack types
// (coupe, pickup, van, stretch limo, garbage truck, dump truck). The old list hard-coded a model
// index of 0 for every spot, so all six wrecks were the SAME country squire and the other five
// models were downloaded and never drawn.
//
// Every footprint is verified flat on the real terrain.json (height spread over the model's own
// box: 0.00-0.21 m) and clear of every other wreck, prop, dressing piece and the spawn pad by
// >= 4.8 m (checked against the level's own prop list + DRESSING). Spots 0/2/4/6/8/10 are the
// original six; 1/3/5/7/9/11 are new — the limo on the west low floor, the two 12 t heavies on
// the flat south-east / east edges (heavier ones are rarer).
const COOKIE_SPOTS: [number, number, number, number][] = [
  [-8.0, -3.0, 0.0, 0],     // country-squire-80  (2.4 t) platform
  [0.0, 6.0, 1.57, 1],      // barstow-73         (2.4 t) platform centre, crossways
  [11.0, 0.0, 0.0, 2],      // gran-torino-75     (2.4 t) platform
  [13.0, -11.0, 1.57, 3],   // d-series-79        (2.4 t) platform south-east edge
  [18.0, 1.0, 0.4, 4],      // impala-66          (2.4 t) platform
  [8.0, 14.0, 0.6, 5],      // van-74             (2.4 t) foot of the central mound
  [-28.0, 0.0, 0.0, 6],     // lincoln-64         (2.4 t) west low floor
  [-34.0, 26.0, 0.6, 7],    // pessima-limo-90    (3.8 t) west low floor, behind the mound
  [27.0, 6.0, 0.6, 8],      // monaco-72          (2.4 t) east low floor
  [26.0, -34.0, 0.6, 9],    // garbage-truck      (12 t)  south-east flat floor
  [-12.0, 14.0, -1.3, 10],  // riviera-64         (2.4 t) west of the mound
  [34.0, -25.0, 1.2, 11],   // dump-truck         (12 t)  east low floor
];

/** Flat-dirt scatter for the dirtclumps / gravelclumps GLBs (1.17 x 0.04 x 0.98 m clod decals). */
function scatterClumps(
  grid: TerrainGrid, store: ModelStore, jobs: Promise<unknown>[], count = 14, clearZ = -12,
): void {
  const CLUMPS = [`${TRACK_BASE}dirtclumps.glb`, `${TRACK_BASE}gravelclumps.glb`];
  const b = terrainBounds(grid);
  let seed = 0x1a2b3c4d;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  let placed = 0, guard = 0;
  while (placed < count && guard++ < count * 40) {
    const x = b.minX + 2 + rnd() * (b.maxX - b.minX - 4);
    const z = b.minZ + 2 + rnd() * (b.maxZ - b.minZ - 4);
    const scale = 0.8 + rnd() * 0.7;
    const yaw = rnd() * Math.PI * 2;
    if (terrainSlopeAt(grid, x, z) > 0.08) continue;            // 4 cm decals only sit on flat dirt
    if (Math.hypot(x, z - clearZ) < 6) continue;                // keep the spawn clear
    jobs.push(store.place(CLUMPS[placed % CLUMPS.length], x, terrainHeightAt(grid, x, z) - 0.01, z, scale, yaw));
    placed++;
  }
}

// ------------------------------------------------------------------ arena ----

export interface Arena {
  ready: Promise<void>;
  dirt: Dirt;
  cars: Cars;
  /**
   * The crush wrecks, which are NOT part of `ready` when the boot passes `deferWrecks` (main.ts
   * does, so the menu is up while ~30 MB of GLBs decode): `register(models)` adds the layout that
   * came from the track's vehicles.json with the models now in hand, and `cookies` is the optional
   * Cookies pack, already downloading. Both resolve to what they added, so the caller can refresh
   * the scene pass and report it. Without `deferWrecks` the same work happens inside `ready` and
   * `register` is a no-op returning [].
   */
  wrecks: {
    register(models: CarModel[]): CrushCar[];
    cookies: Promise<CrushCar[]>;
    /** True while the wrecks still have to be registered by the caller (see deferWrecks). */
    deferred: boolean;
  };
  /**
   * The track's paint layer (DecalRoad splines draped on the terrain + its atlas textures).
   * With `deferDecals` the boot does not wait for it: the promise settles whenever the decals
   * land, and the caller refreshes the scene pass (see main.ts `attachDeferred`).
   */
  decals: Promise<unknown>;
  crowdCount: number;
  crowdInstances: THREE.InstancedMesh[];
  /** What the ground actually is, for the headless checks (__MJ.arena.terrain). */
  terrain: {
    collider: TerrainCollider['kind'];
    sampleCount: number;
    verts: number;
    triangles: number;
    maxHeight: number;
    loaded: boolean;
    /** Jolt friction / restitution of the static dirt body (the height field the wheels roll on). */
    friction: number;
    restitution: number;
    /** Where the grid's samples sit inside the square height field (see heightFieldLayout). */
    padI: number;
    padJ: number;
    offsetX: number;
    offsetZ: number;
    spanX: number;
    spanZ: number;
    /** True when every sample of the grid is inside the square: the whole dirt has a collider. */
    covers: boolean;
    /** The live Jolt body (probing GetFriction() / the shape), null while flat. */
    body: any;
  };
  /**
   * Where the truck should start. Allegiant's is the flat top of the central platform (x 0,
   * z -12, ground 1.477): the terrain under the whole 3.05 m wheelbase is 1.46-1.50 m there,
   * whereas at the old (0, -14) the rear axle already hung 0.3 m down the south approach slope
   * and a truck with its brakes released crept backwards (measured: 8.4 mph and rolling at
   * z -19 after 5 s of idle stepSim). An imported track's comes from its meta.json and is then
   * settled onto the flattest ground within 12 m (findFlatSpawn) — see `spawnPad`.
   */
  spawn: { x: number; y: number; z: number };
  /** What the spawn search did (which point it used, how flat it is, how far it moved). */
  spawnPad: FlatSpawn | null;
  /**
   * Static Jolt colliders for the authored MJTrackPropPack props (miniflip / pipe /
   * trenchbox). One body per material, built from the mesh that is drawn, filled in by
   * `ready`; `bodiesBefore` / `bodiesAfter` are Jolt's GetNumBodies() either side of the
   * synchronous block that adds them.
   */
  props: {
    colliders: PropColliderInfo[];
    bodiesBefore: number;
    bodiesAfter: number;
    friction: number;
    /** true once every authored prop has been placed and collided. */
    ready: boolean;
    /** Props hidden because the level's own dirt buries them completely (no draw, no collider). */
    hidden: number;
    /** Of those, the ones the LEVEL itself does not draw — not part of its art at all. */
    levelHidden: number;
    /** Of those, the ones a hide SimGroup (`hidden`, `hidden/Blocks`, ...) removed. */
    hiddenByGroup: number;
    /** Props lowered onto the dirt because they floated above it. */
    seated: number;
    /**
     * Collider PARTS skipped because the level's own sculpted dirt has swallowed that material
     * (trackPolish.ts BURIED_RAMP — the ATL container boxes' `Trench_Box_Ramp_A/B` backflip face,
     * 80-100 % of it under the terrain: the dirt IS the ramp there, so a body for that material
     * would be an invisible surface over the launch face).
     *
     * It counts MATERIALS, not props: the container body and the dirt pile on the lid of the same
     * box are built exactly as before, so the box is a real, solid, landable object. (This counter
     * used to be `noCollide`, a whole-prop switch that took the containers out of the world.)
     */
    buriedRampSkipped: number;
    /** Untextured prop materials re-dressed with a dust-toned albedo (trackPolish.ts). */
    dressed: number;
    /**
     * Collider parts skipped because they are flat plates (1-2 cm thick — the level's branding
     * quads), see FLAT_PLATE_M in src/propColliders.ts. They are drawn, they just have no body.
     */
    flatSkipped: number;
    /** Per-prop placement decisions, for the headless checks. */
    placement: {
      model: string; action: string; reason: string; dropped: number; float: number; proud: number;
      /** materials of this prop that got no collider body (see `buriedRampSkipped` above). */
      skipMats?: string[];
      /** share of the prop's own ramp face that is under the dirt (0..1, -1 = no ramp material). */
      rampBuried?: number;
    }[];
  };
  /**
   * The soft arena boundary (see "soft boundary" above): the limits it keeps, the spring-damper
   * constants, and live counters from the physics steps (touches / guards / the largest velocity
   * change it ever applied). Read by the headless checks as __MJ.arena.boundary.
   */
  boundary: SoftBoundary;
  /**
   * The generated stadium (src/stadium.ts): null on Allegiant, which keeps its own hand-fitted
   * arena. Everything here comes from the track's footprint — no per-track numbers in the code.
   * Read by the headless checks as __MJ.arena.stadium.
   */
  stadium: {
    generated: true;
    /** The superellipse the bowl was fitted to, and the numbers the builder derived from it. */
    bowl: {
      cx: number; cz: number; a: number; b: number; n: number; margin: number;
      rows: number; seg: number; perimeter: number; yTop: number; sTop: number;
    };
    crowdCount: number;
    crowdPerSector: number[];
    crowdTriangles: number;
    structureTriangles: number;
    drawCalls: number;
  } | null;

  /**
   * The seating bowl as plain numbers, for the CAMERA (src/main.ts standsFloorY): the chase camera
   * has to know how high the seats are under it so it can lift over them instead of clipping
   * through them when the truck backs into the wall. Same superellipse the seats are built from:
   * a generated stadium reports the fit it used, Allegiant reports its own hand-fitted 42 x 68 bowl.
   * `y0` is the height of the first seat deck (the barrier wall's top), `rise`/`run` one row's step,
   * `rows` the row count. Nothing per-track here - it is the number the builder used.
   */
  cameraBowl: {
    cx: number; cz: number; a: number; b: number; n: number;
    rows: number; rise: number; run: number; y0: number;
  } | null;
}

export function createArena(
  scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials, carModels: CarModel[] = [],
  track: TrackDef | null = null,
  /**
   * `deferWrecks` / `deferDecals`: keep the crush wrecks (and the Cookies pack) and the paint
   * layer OUT of `ready`. The boot passes both so the first frame, the splash dismissal and the
   * menu never wait on the wreck GLBs (~6 MB) or the decal atlases (~8 MB of PNG): a wreck is a
   * static prop until the truck hits it and the paint is 2 draw calls on the dirt. main.ts
   * registers the wrecks through `arena.wrecks.register(models)` and awaits `arena.decals` once
   * the first frame is up, then refreshes the scene pass.
   */
  opts: { deferWrecks?: boolean; deferDecals?: boolean } = {},
): Arena {
  const deferWrecks = opts.deferWrecks === true;
  const deferDecals = opts.deferDecals === true;
  // ---------- the selected track ----------
  // Every asset the arena used to hard-code under ./assets/track/ now lives per track in
  // ./assets/tracks/<id>/ (tools/import_track.py writes it, src/tracks.ts resolves it). The id is
  // passed in by main.ts from localStorage `mj-track-id`; `allegiant2026` is what the game shipped.
  const trackId = track?.id || DEFAULT_TRACK_ID;
  const isAllegiant = trackId === DEFAULT_TRACK_ID;

  // ---------- dirt: the track's heightmap ----------
  // The grid is shaped from the track's meta.json BEFORE the mesh is allocated (buildDirt sizes
  // every buffer from grid.cols / rows / cell / origin), then terrain.json is fetched inside
  // `ready`, the ruts are re-seated on it and the Jolt height field is built from the same
  // samples. If the fetch fails the heights stay 0 (flat floor) and the safety box below is the
  // ground, exactly like the arena used to be.
  const grid: TerrainGrid = makeTerrainGrid();
  applyTrackShape(grid, track);
  // The clod scatter keeps a clear ring around the spawn pad; the arena's spawn may still move
  // (findFlatSpawn), which calls dirt.spawnAt() again once the pad is settled.
  const dirt = buildDirt(scene, mats, grid, {
    spawnX: isAllegiant ? 0 : (track?.spawn?.x ?? 0),
    spawnZ: isAllegiant ? -12 : (track?.spawn?.z ?? -12),
  });

  const terrain: Arena['terrain'] = {
    collider: 'none', sampleCount: 0,
    verts: grid.cols * grid.rows, triangles: (grid.cols - 1) * (grid.rows - 1) * 2,
    maxHeight: 0, loaded: false,
    friction: TERRAIN_FRICTION, restitution: 0,
    padI: 0, padJ: 0, offsetX: grid.originX, offsetZ: grid.originZ,
    spanX: (grid.cols - 1) * grid.cellX, spanZ: (grid.rows - 1) * grid.cellZ,
    covers: false, body: null,
  };
  // Allegiant's verified platform spawn; another track's comes from its meta.json (below).
  const spawn: Arena['spawn'] = { x: 0, y: 1.46, z: -12 };
  if (!isAllegiant && track?.spawn) {
    spawn.x = track.spawn.x;
    spawn.z = track.spawn.z;
    spawn.y = track.spawn.y || 0;
  }
  // Filled in `ready` (the object identity is kept, so the returned handle sees the result).
  const spawnPad: FlatSpawn = {
    x: spawn.x, z: spawn.z, y: spawn.y, spread: 0, authoredSpread: 0, moved: 0, kept: true,
  };

  // The authored prop colliders (filled in `ready`, once each GLB has been placed).
  const props: Arena['props'] = {
    colliders: [], bodiesBefore: 0, bodiesAfter: 0, friction: PROP_FRICTION, ready: false,
    hidden: 0, levelHidden: 0, hiddenByGroup: 0, seated: 0, buriedRampSkipped: 0, dressed: 0, flatSkipped: 0, placement: [],
  };

  // Under-terrain safety floor with its top at y 0: the terrain minimum is 0 and the dirt floor
  // sits at 0.07, so this never fights the height field - it only catches anything that would
  // otherwise fall out of the world, and it is the whole ground while terrain.json is missing.
  // Sized from the grid, so it covers whatever footprint this track has.
  // Its friction is the TERRAIN's, not Jolt's 0.20 default: its top face coincides with the
  // terrain datum, so anywhere the dirt is at height 0 the truck can touch both bodies, and a
  // 0.20 contact under a 1.0 height field is exactly the "still too slippery" complaint.
  const gb = terrainBounds(grid);
  staticBox(ctx, (gb.minX + gb.maxX) / 2, -0.5, (gb.minZ + gb.maxZ) / 2,
    (gb.maxX - gb.minX) / 2 + APRON + 1, 0.5, (gb.maxZ - gb.minZ) / 2 + APRON + 1,
    undefined, TERRAIN_FRICTION);

  // Soft arena boundary: replaces the four invisible static wall boxes that used to sit at
  // x ±39.6 / z -64.1 .. 65.6. A rate-limited spring-damper on the outward velocity component,
  // run inside the physics step (see "soft boundary" above), instead of a hard contact impulse.
  const boundary = makeSoftBoundary(gb);
  attachSoftBoundary(ctx, boundary);

  // The stadium. Allegiant has always had its own hand-fitted arena (the 42 x 68 superellipse below,
  // built by buildAllegiantStadium), so it keeps it. EVERY OTHER TRACK gets one generated from its
  // own footprint by src/stadium.ts (standing practice: a track without a stadium is not a
  // track): same bowl, seat decks/risers/aisles, crowd, roof, videoboard and flood rigs, fitted to
  // the dirt rectangle by superellipse order, with the seating starting on top of the level's own
  // sculpted stands (meta.json["stadium"].edge). Its crowd arrives as 8 angular InstancedMeshes so
  // the frustum can drop the sectors behind the camera.
  let crowd: { count: number; inst: THREE.InstancedMesh[] };
  let stadiumInfo: Arena['stadium'] = null;
  let cameraBowl: Arena['cameraBowl'] = null;
  if (isAllegiant) {
    const a = buildAllegiantStadium(scene, mats);
    crowd = { count: a.count, inst: a.inst ? [a.inst] : [] };
    // Allegiant's own hand-fitted bowl: the literal its seats are built from (see BOWL above).
    cameraBowl = { cx: 0, cz: 0, a: BOWL.a, b: BOWL.b, n: BOWL.n, rows: BOWL.rows, rise: BOWL.rise, run: BOWL.run, y0: BOWL.y0 };
  } else {
    try {
      const built = buildStadium({ scene, mats }, gb, { fit: track?.stadium ?? null });
      crowd = { count: built.crowdCount, inst: built.crowdInstances };
      cameraBowl = {
        cx: built.fit.cx, cz: built.fit.cz, a: built.fit.a, b: built.fit.b, n: built.fit.n,
        rows: built.fit.rows, rise: STADIUM_RISE, run: STADIUM_RUN, y0: STADIUM_WALL_Y,
      };
      stadiumInfo = {
        generated: true,
        bowl: {
          cx: built.fit.cx, cz: built.fit.cz, a: built.fit.a, b: built.fit.b, n: built.fit.n,
          margin: built.fit.margin, rows: built.fit.rows, seg: built.fit.seg,
          perimeter: built.fit.perimeter, yTop: built.fit.yTop, sTop: built.fit.sTop,
        },
        crowdCount: built.crowdCount,
        crowdPerSector: built.crowdPerSector,
        crowdTriangles: built.crowdTriangles,
        structureTriangles: built.triangles,
        drawCalls: built.meshes.length + built.crowdInstances.length,
      };
    } catch (err) {
      // Never a dead end: a stadium that cannot be built leaves the old concrete apron and no crowd.
      console.warn('[stadium] generation failed, keeping the bare apron', err);
      const aw = gb.maxX - gb.minX + 40, ad = gb.maxZ - gb.minZ + 40;
      const apronMat = makeApronMaterial(mats, Math.round(aw / 6), Math.round(ad / 6));
      apronMat.polygonOffset = true;
      apronMat.polygonOffsetFactor = 3;
      apronMat.polygonOffsetUnits = 3;
      const apron = new THREE.Mesh(new THREE.PlaneGeometry(aw, ad), apronMat);
      apron.rotation.x = -Math.PI / 2;
      apron.position.set((gb.minX + gb.maxX) / 2, -0.02, (gb.minZ + gb.maxZ) / 2);
      apron.receiveShadow = true;
      apron.name = 'apron';
      scene.add(apron);
      crowd = { count: 0, inst: [] };
    }
  }

  // ---------- lights ----------
  const key = new THREE.DirectionalLight(0xfff1dc, 2.7);
  key.position.set(18, 62, 28);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  // the shadow frustum covers the whole dirt field of THIS track: Allegiant's 80 x 130 m grid
  // gives the same ±46 / ±72 it was tuned to, a bigger track gets a bigger frustum.
  const shX = (gb.maxX - gb.minX) / 2 + 6;
  const shZ = (gb.maxZ - gb.minZ) / 2 + 7;
  key.shadow.camera.left = -shX; key.shadow.camera.right = shX;
  key.shadow.camera.top = shZ; key.shadow.camera.bottom = -shZ;
  key.shadow.camera.near = 1; key.shadow.camera.far = 170;
  key.shadow.bias = -0.0009;
  key.shadow.normalBias = 0.05;
  key.shadow.radius = 3;
  scene.add(key);

  scene.add(new THREE.HemisphereLight(0x2b3b5c, 0x241a12, 0.36));

  // The four warm pitch floods and the cool back/rim spot: spread over THIS track's field
  // (floodLayout, trackPolish.ts) at the same 30 m height, so the illuminance the ground gets is
  // the rig that was tuned on Allegiant. Before, the four lamps sat at fixed (+-26, 30, +-16),
  // which on a 222 m Glendale field lit one small pool in the middle of it and left the rest to
  // the key light. On Allegiant the layout returns exactly (+-26, +-16): unchanged.
  const floods = floodLayout(gb);
  const floodScale = Math.max(1, Math.min(2.6, Math.max(gb.maxX - gb.minX, gb.maxZ - gb.minZ) / 130));
  for (const [fx, fy, fz] of floods.spots) {
    const sp = new THREE.SpotLight(0xffe9c8, 1500, 80 * floodScale, 0.62, 0.75, 1.5);
    sp.position.set(fx, fy, fz);
    // aim at the quarter point between the lamp's own footprint and the field centre, so the four
    // cones overlap across the middle of the arena (the tuned Allegiant relationship)
    sp.target.position.set(
      fx * 0.25 + floods.target[0] * 0.75, 0, fz * 0.25 + floods.target[1] * 0.75,
    );
    scene.add(sp, sp.target);
  }
  const rim = new THREE.SpotLight(0x9db8ff, 700, 90 * floodScale, 0.7, 0.9, 1.6);
  rim.position.set(floods.target[0], 34, floods.target[1] - 22 * floodScale);
  rim.target.position.set(floods.target[0], 0, floods.target[1] + 6 * floodScale);
  scene.add(rim, rim.target);

  // ---------- crush cars ----------
  // The set is built empty and filled in `ready` below, because every wreck's baseY comes from the
  // real terrain heights: the authored wreck row sits on the banks of the two corner ramps, the
  // school bus and the fire truck go on verified-flat low ground south of the platform, and two
  // loose sedans share that yard. (The old layout was tuned to hand-placed ramps that no longer
  // exist: at z 7 half of its wrecks stood inside the 2.7 m high north ramp.)
  const cars = buildCars(scene, ctx, mats, [], carModels);

  /**
   * The crush-wreck hook (see `deferWrecks`). `ready` fills it in once the layout is known. When
   * the wrecks are deferred, main.ts registers them itself once the GLBs are in and awaits
   * `cookies`; `register` is a no-op returning [] when they were already built inside `ready`.
   */
  const wrecksHook: Arena['wrecks'] = {
    register: () => [],
    cookies: Promise.resolve([]),
    deferred: deferWrecks,
  };
  /** The paint-layer promise (see `deferDecals`); `ready` starts it, the caller may await it. */
  const decalsHook: { promise: Promise<unknown> } = { promise: Promise.resolve(null) };

  // ---------- props ----------
  const store = makeModelStore(scene);
  const ready = (async () => {
    // 0) BOOT: the prop list and its GLB downloads are the biggest thing this track loads
    // (~23 MB of models on Allegiant, and the same on the imported levels). Nothing before step
    // 3 needs them, so the fetch chain starts HERE, in parallel with terrain.json, the spawn
    // search and the wreck layout — the download is what used to sit on the critical path.
    // Placement, the polish pass and the collider build all still happen in step 3, in the same
    // authored order, so the result is identical; only the wait overlaps.
    const propsListP = readAuthoredProps(propsUrl(trackId), isAllegiant);
    const placedPropsP = propsListP.then((list) => Promise.all(list.map((p) =>
      store.placeObject(
        p.url ?? `${TRACK_BASE}${p.model}.glb`,
        p.pos[0], p.pos[1], p.pos[2], p.scale, (p.yawDeg * Math.PI) / 180,
      ).then((object) => ({ p, object })))));
    placedPropsP.catch(() => undefined);

    // 1) the track's terrain.json -> shared grid -> re-seat the ruts -> Jolt height field
    const loaded = (await loadTrackTerrain(grid, trackId)).ok;
    if (loaded) {
      dirt.rebase();
      terrain.maxHeight = terrainMaxHeight(grid);
      terrain.loaded = true;
      const collider = buildTerrainCollider(ctx, grid);
      if (collider) {
        terrain.collider = collider.kind;
        terrain.sampleCount = collider.sampleCount;
        terrain.friction = collider.friction;
        terrain.restitution = collider.restitution;
        terrain.padI = collider.padI;
        terrain.padJ = collider.padJ;
        terrain.offsetX = collider.offsetX;
        terrain.offsetZ = collider.offsetZ;
        terrain.spanX = collider.spanX;
        terrain.spanZ = collider.spanZ;
        terrain.covers = collider.covers;
        terrain.body = collider.body;
        if (!collider.covers) {
          console.warn('[terrain] height field does not cover the whole grid', {
            cols: collider.cols, rows: collider.rows, sampleCount: collider.sampleCount,
            padI: collider.padI, padJ: collider.padJ,
          });
        }
        console.info('[terrain] collider', {
          track: trackId, cols: collider.cols, rows: collider.rows,
          cell: [collider.cellX, collider.cellZ], sampleCount: collider.sampleCount,
          padI: collider.padI, padJ: collider.padJ,
          offset: [collider.offsetX, collider.offsetZ],
          span: [collider.spanX, collider.spanZ],
          friction: collider.friction, restitution: collider.restitution,
          covers: collider.covers, maxHeight: terrain.maxHeight,
        });
      }
    } else {
      console.warn('[terrain] terrain.json did not load — the arena keeps the flat dirt floor');
    }
    // 1b) the track's paint: DecalRoad splines draped on the terrain, 2 draw calls (trackDecals.ts)
    decalsHook.promise = buildTrackDecals(scene, { grid, url: decalsUrl(trackId) })
      .catch((e) => { console.warn('[decals] paint layer skipped', e); return null; });
    if (!deferDecals) await decalsHook.promise;
    const gy = (x: number, z: number): number => terrainHeightAt(grid, x, z) - 0.01;

    // 1c) the spawn pad: keep the authored point when the whole 3.2 m footprint is flat under it,
    // otherwise walk out to the flattest ground within 12 m (findFlatSpawn). Allegiant's (0, -12)
    // measures a 4 cm spread and is kept exactly; an imported spawn on a slope is not.
    const authoredSpawn = { x: spawn.x, z: spawn.z };
    const pad = findFlatSpawn(grid, spawn.x, spawn.z, { tol: 0.05, radius: 12, step: 0.5 });
    spawn.x = pad.x; spawn.z = pad.z;
    spawn.y = terrainHeightAt(grid, spawn.x, spawn.z);
    Object.assign(spawnPad, pad);
    dirt.spawnAt(spawn.x, spawn.z);            // the clod clear ring follows the settled pad
    if (!pad.kept) {
      console.info('[spawn] moved off a slope', {
        track: trackId, authored: authoredSpawn, used: { x: pad.x, z: pad.z },
        authoredSpread: +pad.authoredSpread.toFixed(3), spread: +pad.spread.toFixed(3),
        moved: +pad.moved.toFixed(2), ground: +pad.y.toFixed(3),
      });
    }

    // 2) crush cars: the level's spawned wrecks (plus Allegiant's bus / fire truck / sedans)
    const wrecks = await readAuthoredWrecks(vehiclesUrl(trackId), isAllegiant);
    const layout: CarSpot[] = [];
    wrecks.forEach((w, i) => {
      const x = w.pos[0], z = w.pos[2];
      layout.push([x, z, (w.yawDeg * Math.PI) / 180, terrainHeightAt(grid, x, z), i % 2]);
    });
    if (isAllegiant) {
      for (const [x, z, yaw, mi] of [
        [7.0, -23.0, Math.PI / 2, 2],      // school bus: 10.5 x 3.1 m, flat low ground south of the platform
        [-11.0, -23.0, 0.0, 3],            // fire truck: 8.5 x 2.8 m
        [2.0, -30.0, 0.0, 0],
        [-25.0, -29.0, 0.35, 1],
      ] as [number, number, number, number][]) {
        layout.push([x, z, yaw, terrainHeightAt(grid, x, z), mi]);
      }
    }
    // The models are loaded by main.ts (`loadCarModels`). With `deferWrecks` the wrecks are
    // registered by the caller once those GLBs are in: nothing in the boot waits for them, they
    // are static props until the truck hits them, so the menu is up while they decode.
    wrecksHook.register = (models: CarModel[]) => (deferWrecks ? cars.register(layout, models, 0) : []);
    if (!deferWrecks) cars.register(layout, carModels, 0);

    // 2b) the optional Cookies pack: its GLBs (up to 6 files, ~6 MB) are requested HERE, alongside
    //     the props below, instead of being serialised behind them. With `deferWrecks` nothing
    //     waits on it — main.ts awaits `arena.wrecks.cookies` for the scene-pass refresh once the
    //     first frame is up.
    wrecksHook.cookies = isAllegiant
      ? addCookieCars(cars, COOKIE_SPOTS.map(([x, z, yaw, mi]) =>
          [x, z, yaw, terrainHeightAt(grid, x, z), mi] as CarSpot))
          .catch((e) => {
            console.warn('[cars] cookies pack skipped', e);
            return [] as CrushCar[];
          })
      : Promise.resolve([] as CrushCar[]);
    if (!deferWrecks) await wrecksHook.cookies;

    // 3) the authored props at their authored position / rotation / scale
    // Every one of them is loaded first, then (in one synchronous block, so Jolt's body count
    // brackets exactly these bodies) given static colliders built from the mesh just placed.
    // A prop's own `url` points at its track's converted GLB; `rot3` carries the level's full
    // rotation (a pitched ramp is not a yaw) and `scaleVec` its non-uniform scale.
    const jobs: Promise<unknown>[] = [];
    // (the list + the GLB downloads were started at the top of ready() — see step 0)
    const placedProps = await placedPropsP;
    props.bodiesBefore = bodyCount(ctx);
    const placement: {
      model: string; action: string; reason: string; dropped: number; float: number; proud: number;
      skipMats?: string[]; rampBuried?: number;
    }[] = [];
    for (const { p, object } of placedProps) {
      if (!object) { console.warn('[props] not placed, no collider:', p.model); continue; }
      if (p.scaleVec) {
        object.scale.set(p.scaleVec[0], p.scaleVec[1], p.scaleVec[2]);
        object.updateMatrixWorld(true);
      }
      if (p.rot3) {
        // Matrix4.fromArray wants 16 elements and reads them column-major: a 9-element rot3 would
        // leave the last 7 undefined and turn the whole transform into NaN (measured: every prop
        // vertex collapsed to one point and propColliders reported "nothing to build").
        // Matrix4.set takes its arguments row-major, which is how props.json stores rot3.
        const r = p.rot3;
        const m = new THREE.Matrix4().set(
          r[0], r[1], r[2], 0,
          r[3], r[4], r[5], 0,
          r[6], r[7], r[8], 0,
          0, 0, 0, 1,
        );
        object.quaternion.setFromRotationMatrix(m);
        object.updateMatrixWorld(true);
      }
      // The polish pass (trackPolish.ts): dust-tone the untextured materials a converted BeamNG
      // prop arrives with (0.8 grey, metalness 0.5, no map — the "pale" read), then settle the
      // prop on the dirt: a placement the LEVEL marks hidden is dropped outright (no draw, no
      // collider — Glendale's 143 leftover RampPack ramp pieces, replaced by its sculpted dirt),
      // one the dirt buries completely is hidden, and a hovering one is lowered.
      // Allegiant's props are textured and deliberately buried, so none of the rules touch them.
      const dressed = dressImportedProp(object);
      const placed = polishPropPlacement(object, grid, { levelHidden: p.levelHidden });
      placement.push({
        model: p.model, action: placed.action, reason: placed.reason,
        dropped: +placed.dropped.toFixed(3), float: +placed.float.toFixed(3), proud: +placed.proud.toFixed(3),
        skipMats: placed.skipMats, rampBuried: +placed.rampBuried.toFixed(2),
      });
      if (dressed.materials > 0) props.dressed += dressed.materials;
      if (placed.action === 'hidden') {
        props.hidden += 1;
        if (placed.reason === 'level-hidden') {
          props.levelHidden += 1;
          if (p.hiddenGroup) props.hiddenByGroup += 1;
        }
        scene.remove(object);
        continue;                             // nothing visible: no collider either
      }
      if (placed.action === 'seated') props.seated += 1;
      if (!p.collide) continue;              // visual only (level art that was still worth loading)
      // One body per MATERIAL, minus any material the level's own sculpted dirt has swallowed
      // (`placed.skipMats`: the ATL container boxes' buried `Trench_Box_Ramp_A/B` backflip face —
      // the dirt is the ramp there). Everything else on the prop — the container body the player
      // runs into and lands on, and the dirt pile on its lid — keeps its body exactly as before.
      const info = addPropColliders(ctx, object, {
        model: p.model, pos: p.pos, yawDeg: p.yawDeg, scale: p.scale, skip: placed.skipMats,
      });
      if (info) props.colliders.push(info);
    }
    props.placement = placement;
    props.flatSkipped = flatPlatesSkipped();
    props.buriedRampSkipped = buriedRampPartsSkipped();
    props.bodiesAfter = bodyCount(ctx);
    props.ready = true;
    const addedBodies = props.bodiesAfter - props.bodiesBefore;
    console.info('[props] static colliders', {
      track: trackId,
      props: props.colliders.length,
      placed: placedProps.filter((x) => x.object).length,
      hidden: props.hidden,
      levelHidden: props.levelHidden,
      hiddenByGroup: props.hiddenByGroup,
      seated: props.seated,
      buriedRampSkipped: props.buriedRampSkipped,
      dressedMaterials: props.dressed,
      flatSkipped: props.flatSkipped,
      bodies: addedBodies,
      bodiesBefore: props.bodiesBefore,
      bodiesAfter: props.bodiesAfter,
      friction: props.friction,
      detail: props.colliders.map(describePropColliders),
    });

    // 4) Allegiant-only dressing, seated on the dirt: its layout was authored for that field
    if (isAllegiant) {
      for (const [x, z, yaw, scale, url] of DRESSING) jobs.push(store.place(url, x, gy(x, z), z, scale, yaw));

      // 5) dirt / gravel clump decals on the flat dirt
      scatterClumps(grid, store, jobs);
    }

    await Promise.all(jobs);

    // 7) draw-call pass: the static set dressing, merged per material (see mergeStaticProps).
    // Runs after the colliders are built (they read the placed meshes) and after every prop,
    // dressing piece and clump has arrived.
    try {
      mergeStaticProps(scene);
    } catch (e) {
      console.warn('[merge] static props left as they were', e);
    }

    // 6) the optional Cookies wrecks were already requested in 2b and registered into the same
    //    `cars` set, so arena.cars.update() drives them; with `deferWrecks` they land whenever
    //    their GLBs do (main.ts awaits `arena.wrecks.cookies` for the scene-pass refresh).
  })();

  return {
    ready, dirt, cars, wrecks: wrecksHook,
    get decals() { return decalsHook.promise; },
    crowdCount: crowd.count,
    crowdInstances: crowd.inst, terrain, spawn, spawnPad, props, boundary, stadium: stadiumInfo,
    cameraBowl,
  };
}
