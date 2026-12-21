import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';
import { CarCrusher, GlassBurst, CRUSH, heightFraction, shardPoolSize } from './crushModels';

/** A drivable-over wreck model (downloaded car, bus, etc.) normalised to its own bounding box. */
export interface CarModel {
  scene: THREE.Object3D;
  len: number;   // along +Z after normalisation
  wid: number;   // along X
  hgt: number;   // along Y
}

export interface CrushCar {
  group: THREE.Group;
  body: any;
  crush: number;
  hx: number; hy: number; hz: number;
  flat: boolean;
  blob: THREE.Mesh;
  /** Terrain height under the wreck's footprint, refreshed every update (see setGroundY). */
  groundY: number;
  /** Progressive vertex deformation for this wreck (see crushModels.ts). */
  deformer: CarCrusher | null;
  /** Damage currently baked into the vertex data — lags `crush` by a frame or two. */
  deformed: number;
  /** Height of the wreck's top above its own footprint at the current damage, metres. */
  topY: number;
  /** Collider the wreck started with; the crush shrinks the box down from these. */
  baseHy: number; baseHx: number; baseHz: number;
  /** Glass shatter bookkeeping: fade clock (-1 = intact), materials owned by this wreck. */
  glassT: number;
  glassMats: THREE.Material[] | null;
  burst: GlassBurst | null;
  /** Mass this wreck keeps for life, kg (a~2.4 t sedan, ~11 t bus, ~12 t fire truck). */
  mass: number;
  /**
   * Motion lock: true while the wreck is parked (its speed capped, see PARK_SPEED). It is released
   * when a real impact wakes it (WAKE_SPEED / WAKE_OVER / WAKE_DOWN / WAKE_LOAD in crush.ts) and
   * parked again once it has come to rest on the dirt.
   */
  frozen: boolean;
  /** Seconds of continuous loading this parked wreck has taken while the truck drives into it. */
  contactT: number;
  /** Truck speed latched on the first step of the current contact episode, m/s. */
  hitSpeed: number;
  /** True while a contact episode is being judged (see the motion lock in stepCar). */
  hitTested: boolean;
  /** Seconds this parked wreck has spent under the truck's own footprint. */
  overT: number;
  /** Seconds this parked wreck has spent being pressed down (the truck's weight on it). */
  downT: number;
  /** Seconds this awake wreck has been at rest on the dirt (drives the re-park). */
  restT: number;
}

/** One row of the perf/height report `Cars.stats()` hands back to the probes. */
export interface CrushStat {
  index: number; name: string; crush: number; deformed: number; flat: boolean;
  height: number; restHeight: number; ratio: number;
  verts: number; tris: number; glassBroken: boolean;
  lastMs: number; lastVerts: number; passes: number; hy: number;
  /** Mass the wreck actually carries right now, kg (must stay at its vehicle mass). */
  mass: number;
  /** Motion lock: true while the wreck is pinned in place like a parked car. */
  frozen: boolean;
}

export interface Cars {
  list: CrushCar[];
  update(dt: number, truckPos: THREE.Vector3, speedMps: number): number;
  /**
   * Add more wrecks to this same set after it was built (used for the converted Cookies pack,
   * which only arrives once its manifest and GLBs have loaded). The new wrecks join the existing
   * update loop, so they inherit the crush physics, contact-shadow blobs and the flatten-at-0.55
   * plate swap without the caller having to update them separately.
   */
  register(layout: CarSpot[], models?: CarModel[], colorOffset?: number): CrushCar[];
  /**
   * Where the ground is, in world y, at any (x, z). The contact-shadow blobs sit on it, so a
   * wreck up on the 1.45 m Allegiant platform gets its shadow on the platform instead of 1.4 m
   * below it on the stadium floor. Without a callback the blobs assume a flat floor at y 0.
   * Arena/main passes `(x, z) => arena.dirt.heightAt(x, z)`, which already includes the ruts.
   */
  setGroundY(fn: GroundY | null): void;
  /**
   * Drive one wreck to a damage level directly (0..1) and bake the vertex data right now, skipping
   * the per-frame vertex budget. Used by the scripted crush checks to sample the damage -> height
   * curve, and handy for level loads.
   */
  setDamage(index: number, d: number): CrushStat | null;
  /** Per-wreck damage / height / cost report (for the probes and the headless checks). */
  stats(): CrushStat[];
  /**
   * Crush-side health report: exceptions the update guard swallowed (with the first message),
   * shard bursts in the air, glass materials mid-fade, and every non-finite vertex the warp
   * had to repair. All of these must stay at zero on a healthy run.
   */
  audit(): CrushAudit;
}

/** Health counters for the crush system — see Cars.audit(). */
export interface CrushAudit {
  /** Exceptions caught by the update / setDamage guards. */
  updateErrors: number;
  /** Text (and stack) of the first one, null while there were none. */
  firstError: string | null;
  /** Glass bursts alive right now, and the cap on concurrent bursts. */
  burstsLive: number; burstCap: number;
  /** Wreck meshes with glass currently fading out. */
  glassFading: number;
  /** Vertices the warp repaired because the result was non-finite (must be 0). */
  badVerts: number;
  /** Vertices that arrived non-finite in the source GLBs and were repaired at bake time. */
  badRest: number;
  /** Shard geometries parked in the reuse pool. */
  shardPool: number;
}

/** World y of the ground under a wreck at (x, z). */
export type GroundY = (x: number, z: number) => number;

/** Height the contact-shadow blob is held above the dirt, metres. */
const BLOB_LIFT = 0.02;

const CAR_LEN = 4.55, CAR_WID = 1.86, CAR_H = 1.24;

// ---------- crush-car physics tuning ----------
// The wrecks must be pushable and driveable-over, not walls. A tyre (r ~ 0.84 m) that meets the
// side of a full-height box with a 0.05 convex radius is stopped dead, because the contact normal
// is horizontal. So: the collider is a LOW, round-shouldered box covering only the bottom part of
// the wreck (its top sits below the roof, so the tyre can climb the shoulder), and it is slippery
// enough that the tyre slides over it.
const COL_HEIGHT_FRAC = 0.62;   // collider height = this fraction of the model height
// ...capped at 0.40 m, NOT at the tyre radius. Measured (fixed 1/120 s steps, 7 m flank hit, truck
// at 12 mph, collider half-height forced directly): a 0.84 m box is a WALL to the truck's wheels —
// the tyre meets the face at its widest point, the contact normal is horizontal and Jolt's solver
// blows a single step apart: truck forward speed 12 -> -28 mph, wreck punted at 44 mph, truck
// thrown 4.1 m into the air. 0.60 m -> -8.9 mph. 0.40 m -> clean (12 -> 6.6 mph, maxDv 2.3 mph,
// no airtime): the tyre climbs the shoulder instead of hitting it. The step a 0.84 m tyre can
// roll over is ~0.48 of its radius, so this sits one third below it for margin.
const COL_HEIGHT_MAX = 0.40;    // ...capped so the tyre rolls up the shoulder, never hits a wall
const CONVEX_RADIUS = 0.14;     // rounded edges -> the tyre rolls up the side instead of biting in
const CAR_FRICTION = 0.75;      // was 0.34: wreck-vs-dirt mu = sqrt(0.75 x 1.0 terrain) = 0.87,
                                // so a nudged wreck bites the dirt instead of skating across it
const CAR_RESTITUTION = 0.0;       // was 0.02: a wreck contact must never add energy back
const CAR_LINEAR_DAMPING = 0.55;   // was 0.05: a shoved wreck sheds speed instead of gliding on
const CAR_ANGULAR_DAMPING = 1.10;  // was 0.15: no lazy spin after a light touch
// Masses. A real full-size sedan is ~1800 kg and a school bus 12000+ kg; the old 700 kg wreck was
// lighter than a quad bike, which is why the 5.4 t truck punted them across the yard.
const MASS_SEDAN = 2400;        // 4.4-6.4 m sedan / wagon (a 1964 Continental is ~2400 kg)
const MASS_FIRETRUCK = 12000;   // 7.5-9.5 m fire truck / heavy truck
const MASS_BUS = 11000;         // >= 9.5 m school bus

// ---------- the motion lock (static-until-hard-impact) ----------
// A wreck is a PARKED car: it stays put until something actually hits it, so a light bump neither
// slides nor dents it, and a real hit takes it as a normal 2.4 t / 11 t / 12 t wreck. See the
// motion-lock block in stepCar for how the parked state is enforced (a velocity cap, NOT a frozen
// transform and NOT extra mass — both of those were measured and both make the truck the projectile).
//
// The release decision is the truck's own speed on the first step of the contact, which is also
// exactly what the player feels: <= ~8 mph is a bump, 12+ mph is an impact. Measured with the
// handbrake in place: 5 mph contact -> the parked wreck only ever sees dv 0.16 m/s, 12 mph -> 7.8,
// 25 mph -> 17.2, so a dv threshold would work too; the speed one is the clearer contract.
const WAKE_SPEED = 3.6;         // m/s (8.1 mph) truck speed at contact -> a real hit, wake it
const WAKE_FLOOR = 2.0;         // m/s (4.5 mph): below this the truck is only rolling over / leaning
                                // on a wreck, which is a bump: it neither dents the car nor wakes it.
                                // (Measured at 5 mph with the old wall collider the wreck moved
                                // 0.017 m and took no damage; this keeps that contract while the
                                // 0.40 m collider lets the truck roll across a parked wreck.)
const WAKE_TAU = 0.06;          // s: low-pass on the truck's speed, in SIMULATED time, so the
                                // wake decision is a ramp of the approach and never a one-step spike
const CONTACT_DV = 0.02;        // m/s in ONE step -> something is genuinely touching the wreck
const TRUCK_MASS = 5443;        // kg (TRUCK.mass) — the share of the truck's velocity a woken wreck
                                // takes is mTruck/(mTruck+mWreck), the plastic two-body result
const TRUCK_HALF_W = 1.91;      // m: the truck's tyre envelope half-width (track/2 + width/2)
const TRUCK_HALF_L = 2.60;      // m: nose tip ahead of the body origin
const WAKE_LOAD = 0.45;         // seconds of continuous loading before it gives way: a truck
                                // parked on the roof, dropped on it, or a slow bulldoze
const WAKE_OVER = 0.02;         // seconds the wreck may sit UNDER the truck before it gives way
const WAKE_DOWN = 0.15;         // seconds the wreck may be pressed DOWN before it gives way: a
const WAKE_DOWN_DV = 0.05;      // m/s of downward dv in one step that counts as "pressed on"
const UNDER_R = 2.4;            // m: how close the wreck's centre is to the truck's centre and still
                                // count as under it (the truck is 5.18 m long, so this is well in)
const WAKE_PUSH_SPEED = 0.5;    // m/s: below this the truck is only resting against the wreck, which
                                // is a bump and must not count as loading it
// The handbrake: how fast a PARKED wreck is allowed to creep when something nudges it, and how
// fast it may spin. A real parked car takes a shove from its tyres and its brakes; these two caps
// are that, and they are what makes a light bump cost the wreck nothing.
const PARK_SPEED = 0.15;        // m/s
const PARK_SPIN = 0.4;          // rad/s
// Once a wreck has come to rest again it is parked again (the handbrake goes back on), so a crushed
// car lying on a bank cannot creep downhill for the rest of the run. "At rest" is 0.15 m/s /
// 0.35 rad/s for 0.6 s AND sitting on the dirt (not riding on the truck's roof or another wreck).
// Measured after a full crush: 1200 steps (10 s) of no input -> 0.000 m of drift, 0.0001 m/s peak,
// 0.000 rad/s peak.
const REST_SPEED = 0.15;
const REST_SPIN = 0.35;
const REST_TIME = 0.60;
const REST_GAP = 0.10;          // how far the box bottom may sit off the ground and still count

// ---------- progressive crush tuning ----------
// The wreck's box height follows the roof collapse (crushModels.ts gives the fraction). The
// underside of the box stays put, so a crushed wreck keeps sitting on the dirt instead of
// floating or blocking the truck at full height.
const MIN_COLLIDER_H = 0.10;    // thinnest collider half-height, metres
const COLLIDER_STEP = 0.03;     // only rebuild the box when its half height moves this much
const FLAT_AT = 0.55;           // damage at which the wreck becomes its wide, low plate
const GLASS_FADE = 0.25;        // seconds the window panes take to fade once they let go

/**
 * Mass from the model length: a sedan / wagon ~2.4 t, a fire truck ~12 t, the school bus ~11 t.
 * These are the numbers the wreck keeps for its whole life — see `applyMass` (Jolt re-derives a
 * body's mass from the collider's volume every time the box is rebuilt for the crush).
 */
function carMass(len: number): number {
  if (len >= 9.5) return MASS_BUS;
  if (len >= 7.5) return MASS_FIRETRUCK;
  return MASS_SEDAN;
}

/** Convex radius Jolt accepts for these half extents (it must stay well below every half extent). */
function safeRadius(r: number, hx: number, hy: number, hz: number): number {
  return Math.max(0.01, Math.min(r, 0.45 * Math.min(hx, hy, hz)));
}

/** Load car GLBs and normalise them: length along +Z, wheels on y = 0, origin on the footprint centre. */
export async function loadCarModels(urls: string[]): Promise<CarModel[]> {
  const loader = new GLTFLoader();
  const out: CarModel[] = [];
  for (const url of urls) {
    try {
      const gltf = await loader.loadAsync(url);
      const root = gltf.scene;
      root.updateMatrixWorld(true);
      let box = new THREE.Box3().setFromObject(root);
      let size = box.getSize(new THREE.Vector3());

      // some FBX exports arrive standing on their nose (length along +Y): lay them down first
      if (size.y > size.x * 1.35 && size.y > size.z * 1.35 && size.y > 2.5) {
        root.rotation.x -= Math.PI / 2;
        root.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(root);
        size = box.getSize(new THREE.Vector3());
      }

      // make the longest horizontal axis the length (+Z)
      if (size.x > size.z) {
        root.rotation.y += Math.PI / 2;
        root.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(root);
        size = box.getSize(new THREE.Vector3());
      }
      const center = box.getCenter(new THREE.Vector3());
      const holder = new THREE.Group();
      root.position.sub(new THREE.Vector3(center.x, box.min.y, center.z));
      holder.add(root);
      root.traverse((o: any) => {
        if (o.isMesh) {
          o.castShadow = true; o.receiveShadow = true;
          const m = o.material as THREE.MeshStandardMaterial;
          if (m) {
            if (m.map) m.map.anisotropy = 4;
            m.side = THREE.DoubleSide;   // FBX exports often rely on two-sided materials
            // An alpha-MASK material whose base colour alpha arrived as 0 discards every fragment
            // (three keeps alphaTest and opacity 0 -> diffuseColor.a is 0 everywhere), so the whole
            // wreck renders as nothing while still casting shadows. taxi.glb ships exactly that:
            // main_frame/interior2/wheels_and_parts/plate/taxi_sign are MASK with alpha 0.
            if (m.alphaTest > 0 && m.opacity < 0.02) {
              m.opacity = 1;
              console.info('[cars] repaired alpha-mask material', m.name, 'on', url);
            }
            // ...and the opposite hazard: a material whose opacity arrived as NaN (or 0 with no
            // alphaTest) is invisible, and a NaN there survives the clone into the deformer.
            if (!Number.isFinite(m.opacity)) {
              m.opacity = 1;
              console.info('[cars] repaired non-finite opacity on', m.name, 'of', url);
            }
            if (m.transparent && m.depthWrite) m.depthWrite = false;   // sorting artefacts
          }
        }
      });
      out.push({ scene: holder, len: size.z, wid: size.x, hgt: size.y });
      console.log('[cars] loaded', url, size.x.toFixed(2), size.y.toFixed(2), size.z.toFixed(2));
    } catch (e) {
      console.warn('[cars] failed', url, e);
    }
  }
  return out;
}

/** Procedural fallback sedan (used when no GLB models were supplied). */
function proceduralCar(mats: Materials, color: THREE.Color, halfH: number): THREE.Object3D {
  const g = new THREE.Group();
  const bodyMat = mats.carBody.clone();
  bodyMat.color = color;
  const lower = new THREE.Mesh(new THREE.BoxGeometry(CAR_LEN, 0.70, CAR_WID), bodyMat);
  lower.position.y = -halfH + 0.35;
  lower.castShadow = true; lower.receiveShadow = true;
  const hood = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.16, 1.80), bodyMat);
  hood.position.set(1.52, -halfH + 0.78, 0);
  const boot = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.18, 1.80), bodyMat);
  boot.position.set(-1.62, -halfH + 0.79, 0);
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.62, 1.66), bodyMat);
  cabin.position.set(-0.16, -halfH + 1.02, 0);
  cabin.castShadow = true;
  const glass = new THREE.Mesh(new THREE.BoxGeometry(2.14, 0.46, 1.68), mats.carGlass);
  glass.position.set(-0.16, -halfH + 1.06, 0);
  g.add(lower, hood, boot, cabin, glass);
  const wg = new THREE.CylinderGeometry(0.33, 0.33, 0.24, 14);
  wg.rotateX(Math.PI / 2);
  for (const [wx, wz] of [[1.45, 0.88], [1.45, -0.88], [-1.45, 0.88], [-1.45, -0.88]]) {
    const w = new THREE.Mesh(wg, mats.rubber);
    w.position.set(wx, -halfH + 0.33, wz);
    g.add(w);
  }
  return g;
}

function makeCar(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  x: number, z: number, yaw: number, color: THREE.Color, model?: CarModel, baseY = 0,
  groundAt: GroundY = () => 0, name = 'wreck'): CrushCar {
  const { Jolt, bodyInterface: bi } = ctx;

  const len = model ? model.len : CAR_LEN;
  const wid = model ? model.wid : CAR_WID;
  const hgt = model ? model.hgt : CAR_H;
  const halfH = hgt / 2;

  // Collider dimensions: a low, round-shouldered box. The body origin is the collider centre, `hy`
  // above the dirt; `inner` is offset by -hy so the mesh keeps its wheels on the ground even though
  // the box only covers the bottom part of the wreck.
  const hx = wid / 2, hz = len / 2;
  const hy = Math.min(hgt * COL_HEIGHT_FRAC, COL_HEIGHT_MAX) / 2;
  const cr = safeRadius(CONVEX_RADIUS, hx, hy, hz);

  const g = new THREE.Group();
  // `inner` has its origin at the model's ground plane, so the crush (vertex data) keeps it planted
  const inner = new THREE.Group();
  if (model) {
    inner.add(model.scene.clone(true));
  } else {
    const proc = proceduralCar(mats, color, halfH);
    proc.position.y = halfH;
    inner.add(proc);
  }
  // Progressive crush: bake the wreck's geometry into `inner`'s frame (y = 0 on the ground plane,
  // +Z along the length) and remember what it takes to fold it up region by region. Guarded — a
  // model the deformer cannot read simply keeps the old uniform squash.
  let deformer: CarCrusher | null = null;
  try {
    deformer = new CarCrusher(inner);
  } catch (e) {
    console.warn('[cars] crush deformer unavailable for', name, e);
    deformer = null;
  }
  inner.position.y = -hy;
  g.add(inner);
  g.userData.inner = inner;

  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  g.position.set(x, hy + baseY, z);
  g.quaternion.copy(q);
  scene.add(g);

  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), cr, null);
  // A wreck is born KINEMATIC (see the motion lock below): a parked car is a rigid wall that
  // cannot be pushed, so no contact with it can ever put energy into the truck. It is switched
  // back to Dynamic the moment a real impact wakes it (wakeWreck in buildCars).
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(x, hy + baseY, z), new Jolt.Quat(q.x, q.y, q.z, q.w),
    Jolt.EMotionType_Kinematic, LAYER_MOVING,
  );
  const mass = carMass(len);
  bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bcs.mMassPropertiesOverride.mMass = mass;
  bcs.mFriction = CAR_FRICTION;
  bcs.mRestitution = CAR_RESTITUTION;
  bcs.mLinearDamping = CAR_LINEAR_DAMPING;
  bcs.mAngularDamping = CAR_ANGULAR_DAMPING;
  const body = bi.CreateBody(bcs);
  bi.AddBody(body.GetID(), Jolt.EActivation_Activate);

  g.userData.body = body;

  // soft contact shadow that follows the wreck on the dirt. Its y comes from the caller's ground
  // function (the real terrain, ruts included) — a wreck sitting up on the 1.45 m platform used to
  // get a blob at a hard-coded 0.035 m, i.e. 1.4 m below the car.
  const blobGeo = new THREE.PlaneGeometry(1, 1);
  blobGeo.rotateX(-Math.PI / 2);
  const blob = new THREE.Mesh(blobGeo, mats.contactShadow);
  blob.scale.set(wid * 1.1, 1, len * 1.08);
  const ground = groundAt(x, z);
  blob.position.set(x, ground + BLOB_LIFT, z);
  blob.quaternion.copy(q);
  blob.renderOrder = 1;
  scene.add(blob);

  return {
    group: g, body, crush: 0, hx, hy, hz, flat: false, blob, groundY: ground,
    deformer, deformed: 0,
    topY: deformer ? deformer.H : hgt,
    baseHy: hy, baseHx: hx, baseHz: hz,
    glassT: -1, glassMats: deformer && deformer.glassMeshes.length
      ? deformer.glassMeshes.map((m) => m.material as THREE.Material) : null,
    burst: null,
    mass, frozen: true,
    contactT: 0, hitTested: false, overT: 0, downT: 0, hitSpeed: 0, restT: 0,
  };
}

export type CarSpot = [number, number, number, number?, number?]; // x, z, yaw, baseY?, modelIndex?

export function buildCars(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  layout: CarSpot[], models: CarModel[] = []): Cars {
  const { Jolt, bodyInterface: bi } = ctx;
  const colors = [0x8a1c1c, 0x1c3f8a, 0x2b2b2e, 0x7a7a80, 0x1f5a2a, 0x9a8f2a, 0x8a5a1c];
  // Ground under the wrecks: replaced by setGroundY() once the arena knows its terrain (arena/
  // main pass `dirt.heightAt`), and always read through this one binding so wrecks registered
  // later (the Cookies pack) and the per-frame blob update see the same function.
  let groundAt: GroundY = () => 0;
  const list: CrushCar[] = layout.map(([x, z, yaw, baseY = 0, mi], i) =>
    makeCar(scene, ctx, mats, x, z, yaw, new THREE.Color(colors[i % colors.length]),
      models.length ? models[mi !== undefined ? mi % models.length : i % models.length] : undefined,
      baseY, (gx, gz) => groundAt(gx, gz)));

  const prevVel = list.map(() => ({ x: 0, y: 0, z: 0 }));

  // ---- the truck's own motion, measured from consecutive steps (frame-rate independent) ----
  // update() is handed the truck's position once per fixed step, so the step's displacement IS
  // its contact velocity: direction + rate, no dependence on how many steps a frame ran.
  let driveX = 0, driveZ = 0, truckVy = 0;
  const lastTruck = new THREE.Vector3(0, 0, 0);
  let haveTruck = false;

  /**
   * Parked -> dynamic. The wreck takes the truck's own contact velocity, scaled by the plastic
   * two-body result mTruck / (mTruck + mWreck): zero relative velocity at the hand-off, so waking
   * a wreck can never put a momentum jump into the truck. (The old wake left the wreck's mass
   * re-derived by SetShape at unit density and let the solver sort the impulse out — with the
   * truck 2.3x heavier that is exactly the step that flung it.)
   */
  const wakeWreck = (car: CrushCar, dirX: number, dirZ: number, speed: number): void => {
    const id = car.body.GetID();
    try {
      const cr = safeRadius(car.flat ? 0.10 : CONVEX_RADIUS, car.hx, car.hy, car.hz);
      const shape = new Jolt.BoxShape(new Jolt.Vec3(car.hx, car.hy, car.hz), cr, null);
      bi.SetShape(id, shape, true, Jolt.EActivation_Activate);
      bi.SetMotionType(id, Jolt.EMotionType_Dynamic, Jolt.EActivation_Activate);
      applyMass(car);                     // SetShape re-derived it at unit density
      const share = TRUCK_MASS / (TRUCK_MASS + Math.max(1, car.mass));
      const v = Math.max(0, Number.isFinite(speed) ? speed : 0) * share;
      car.body.SetLinearVelocity(new Jolt.Vec3(dirX * v, 0, dirZ * v));
      car.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
    } catch (e) {
      noteError('wake ' + car.mass, e);
    }
  };

  /** Dynamic -> parked: stop it dead, then make it kinematic so nothing can push it again. */
  const parkWreck = (car: CrushCar): void => {
    const id = car.body.GetID();
    try {
      car.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      car.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
      bi.SetMotionType(id, Jolt.EMotionType_Kinematic, Jolt.EActivation_Activate);
    } catch (e) {
      noteError('park ' + car.mass, e);
    }
  };

  const register: Cars['register'] = (layout, models = [], colorOffset = list.length) => {
    const added = layout.map(([x, z, yaw, baseY = 0, mi], i) =>
      makeCar(scene, ctx, mats, x, z, yaw,
        new THREE.Color(colors[(colorOffset + i) % colors.length]),
        models.length ? models[mi !== undefined ? mi % models.length : i % models.length] : undefined,
        baseY, (gx, gz) => groundAt(gx, gz)));
    list.push(...added);
    for (let i = 0; i < added.length; i++) prevVel.push({ x: 0, y: 0, z: 0 });
    return added;
  };

  const setGroundY: Cars['setGroundY'] = (fn) => {
    groundAt = typeof fn === 'function' ? fn : () => 0;
    // re-seat every blob that is already in the scene, so the first frame is right too
    for (const car of list) {
      const p = car.body.GetPosition();
      const x = p.GetX(), z = p.GetZ();
      car.groundY = groundAt(x, z);
      car.blob.position.set(x, car.groundY + BLOB_LIFT, z);
    }
  };

  // ---------- crush plumbing ----------
  // Vertex budget shared by every wreck each frame: deformers take turns and resume next frame, so
  // even a pile-up of 72k-vertex wrecks cannot blow the frame budget. Measured 21-41 ns/vertex on
  // this scene (18.8k-vertex Cookies wagon = 0.5-0.8 ms for a whole pass), so 9000 vertices keeps
  // the crush work at ~0.3 ms on any single frame.
  const FRAME_VERTS = 9000;
  // Hard cap on shard bursts in the air at once. A pile-up can shatter several wrecks in the
  // same frame; each burst is one more transparent draw call, and past three of them nobody can
  // tell them apart. Counted from the wrecks themselves so the counter can never drift.
  const MAX_BURSTS = 3;
  const liveBursts = (): number => {
    let n = 0;
    for (const c of list) if (c.burst) n++;
    return n;
  };
  /** Fault counters for audit(); the update loop never throws out into the render loop. */
  let updateErrors = 0;
  let firstError: string | null = null;
  const noteError = (where: string, e: unknown): void => {
    updateErrors++;
    const text = `${where}: ${e && (e as any).stack ? (e as any).stack : String(e)}`;
    if (!firstError) {
      firstError = text;
      console.error('[cars] crush fault (guarded, frame continues):', text);
    }
  };

  /**
   * Put the wreck's own mass back on it. Jolt recalculates a body's mass properties from the shape
   * on every `SetShape` (at its default unit density), so without this the same sedan measures
   * 782 kg when it is parked and ~9 200 kg the moment the crush box shrinks — the wreck literally
   * changed vehicle mid-run. ScaleToMass keeps the shape-derived inertia and rescales it to `mass`.
   */
  const applyMass = (car: CrushCar): void => {
    try {
      const mp = car.body.GetMotionProperties();
      if (mp && mp.ScaleToMass) mp.ScaleToMass(car.mass);
    } catch (e) {
      noteError('mass ' + car.mass, e);
    }
  };

  /**
   * Rebuild a wreck's box so its HEIGHT follows the roof collapse. The underside stays where it is
   * (the wreck sags from the top, not from the ground), so a flattened car neither floats over the
   * dirt nor stands there as a full-height wall the truck has to climb.
   */
  const refreshCollider = (car: CrushCar, c: number): void => {
    const frac = car.deformer ? heightFraction(c) : 1 - 0.58 * c;
    const nh = Math.max(MIN_COLLIDER_H, car.baseHy * frac);
    const flatNow = c >= FLAT_AT;
    const swapFlat = flatNow && !car.flat;
    if (!swapFlat && Math.abs(nh - car.hy) < COLLIDER_STEP) return;
    if (flatNow) car.flat = true;
    const fx = car.baseHx * (flatNow ? 1.12 : 1);
    const fz = car.baseHz * (flatNow ? 1.06 : 1);
    const cr = safeRadius(flatNow ? 0.10 : CONVEX_RADIUS, fx, nh, fz);
    const id = car.body.GetID();
    const cur = car.body.GetPosition();
    const bottom = cur.GetY() - car.hy;
    const shape = new Jolt.BoxShape(new Jolt.Vec3(fx, nh, fz), cr, null);
    bi.SetShape(id, shape, true, Jolt.EActivation_Activate);
    bi.SetPosition(id, new Jolt.RVec3(cur.GetX(), bottom + nh, cur.GetZ()), Jolt.EActivation_Activate);
    applyMass(car);              // SetShape just re-derived the mass from the new box volume
    car.hx = fx; car.hy = nh; car.hz = fz;
    const inner = car.group.userData.inner as THREE.Group | undefined;
    if (inner) inner.position.y = -nh;
  };

  /**
   * The glass lets go: fade the panes out and throw a burst of shards out of the greenhouse. Used
   * whether or not the model shipped a glass material — a wreck with painted-on windows still
   * sheds glass, it just has no pane to fade.
   */
  const shatter = (car: CrushCar, vx: number, vy: number, vz: number): void => {
    const d = car.deformer;
    // one shatter per wreck: car.glassT >= 0 means the panes are already letting go, so a second
    // call during the 0.25 s fade must not orphan the burst that is already in the air
    if (!d || d.glassBroken || car.glassT >= 0) return;
    if (!car.glassMats && d.glassMeshes.length) {
      car.glassMats = d.glassMeshes.map((m) => m.material as THREE.Material);
    }
    if (car.glassMats) {
      for (const m of car.glassMats) {
        const mm = m as THREE.MeshStandardMaterial;
        mm.transparent = true;
        mm.depthWrite = false;          // transparent + depthWrite sorts the panes against each other
        if (!(mm.opacity > 0)) mm.opacity = 1;    // never start a fade from 0 or NaN
      }
      car.glassT = 0;
      if (!d.glassMeshes.length) car.deformer?.killGlass();
    } else {
      d.killGlass();          // no pane to fade: the glass is gone the moment it breaks
    }
    if (car.burst) { car.burst.dispose(); car.burst = null; }
    if (liveBursts() >= MAX_BURSTS) return;
    // sample points where the glass was, in model space, then push them into the world
    const H = d.H, W = d.W, L = d.L;
    const centres = d.glassCentres.length ? d.glassCentres : [new THREE.Vector3(0, 0.78 * H, 0)];
    const mid = new THREE.Vector3();
    const origins: THREE.Vector3[] = [];
    for (const c of centres) {
      mid.add(c);
      for (let k = 0; k < 3; k++) {
        origins.push(new THREE.Vector3(
          c.x + (Math.random() - 0.5) * 0.45 * W,
          c.y + (Math.random() - 0.45) * 0.22 * H,
          c.z + (Math.random() - 0.5) * 0.35 * L,
        ));
      }
    }
    mid.multiplyScalar(1 / centres.length);
    const g = car.group;
    g.updateMatrixWorld(true);
    for (const p of origins) p.applyMatrix4(g.matrixWorld);
    mid.applyMatrix4(g.matrixWorld);
    // A wreck whose own transform went non-finite (a physics blow-up) would put NaN into the
    // shard positions; skip the burst instead of publishing it.
    if (!Number.isFinite(mid.x) || !Number.isFinite(mid.y) || !Number.isFinite(mid.z)) return;
    for (let i = origins.length - 1; i >= 0; i--) {
      const o = origins[i];
      if (!Number.isFinite(o.x) || !Number.isFinite(o.y) || !Number.isFinite(o.z)) origins.splice(i, 1);
    }
    if (!origins.length) return;
    const mat = (car.glassMats && car.glassMats[0]) || mats.carGlass;
    const burst = new GlassBurst(mat, origins, mid,
      new THREE.Vector3(vx * 0.5, vy * 0.4, vz * 0.5), car.groundY + 0.04);
    scene.add(burst.mesh);
    car.burst = burst;
  };

  /**
   * One wreck's slice of the update: sync the visual to the body, run its glass + shard burst,
   * and apply the truck's crush to it. Returns the number of crush events (0..1) it produced.
   * Wrapped by the caller in a try/catch so a single bad wreck can never take the frame down.
   */
  const stepCar = (car: CrushCar, i: number, dt: number, truckPos: THREE.Vector3, speedMps: number): number => {
    let events = 0;
    const pv = prevVel[i];

    // ---- the motion lock: a parked car, not a wall ------------------------------------------
    // A wreck stays parked until something actually hits it. "Parked" is a HANDBRAKE, not a frozen
    // transform and not extra mass:
    //   * the body keeps its real mass (2.4 t sedan / 11 t bus / 12 t fire truck), so Jolt resolves
    //     the tyre contact between a 5.4 t truck and a 2.4 t car physically — the truck loses only
    //     the momentum a car can absorb, and it neither stops dead nor rebounds;
    //   * what the wreck does with that momentum is capped: while it is parked its speed is clamped
    //     to PARK_SPEED (0.15 m/s) and its spin to PARK_SPIN, so a bump slides it a couple of
    //     centimetres and then it is standing still again. Measured: 5 mph nudge -> 0.017 m of
    //     creep, 4.2 deg of yaw, 0 crush, glass intact; the truck keeps rolling over it (contacts 4).
    //     (Two designs that were tried and measured BAD: teleporting the wreck back to its pose each
    //     step, and parking it at 8x mass. Both make the wreck immovable, so the whole penetration
    //     correction ends up on the truck: the 5 mph nudge fired the truck backwards at 15 mph and a
    //     12 mph hit at 44 mph. Jolt needs the wreck to be able to move.)
    //   * it is released the moment the contact is a real hit — the truck's speed on the first step
    //     of the contact >= WAKE_SPEED (8 mph) — or when the truck's weight is on it: the wreck under
    //     the truck's own footprint (WAKE_OVER), pressed down (WAKE_DOWN), or driven into for
    //     WAKE_LOAD. Measured 12 mph -> 3.7 m and crush 0.12; 25 mph -> 9-14 m and crush 0.23-0.25;
    //     a crawl up onto a wreck -> crushed flat (0.56, 0.78 m of 1.57 m left, glass gone).
    if (car.frozen) {
      const lv = car.body.GetLinearVelocity();
      const vx0 = lv.GetX(), vy0 = lv.GetY(), vz0 = lv.GetZ();
      const bp0 = car.body.GetPosition();
      const bpx = bp0.GetX(), bpy = bp0.GetY(), bpz = bp0.GetZ();
      const br0 = car.body.GetRotation();
      const bqx = br0.GetX(), bqy = br0.GetY(), bqz = br0.GetZ(), bqw = br0.GetW();
      // ---- contact test: GEOMETRIC, so it cannot depend on where the steps fell ----------
      // The old test was the wreck's own dv in one step. A parked wreck is kinematic now (it
      // cannot move), so its dv is identically zero — and a dv test also reads differently at 20
      // and 60 fps. The truck's own tyre envelope against the wreck's box is the same number at
      // any frame rate: rotate the truck into the wreck's frame and overlap the two boxes.
      const yaw = Math.atan2(2 * (bqw * bqy + bqx * bqz), 1 - 2 * (bqy * bqy + bqx * bqx));
      const cy = Math.cos(yaw), sy = Math.sin(yaw);
      const dxw = truckPos.x - bpx, dzw = truckPos.z - bpz;
      const lx = dxw * cy - dzw * sy, lz = dxw * sy + dzw * cy;
      const touching = Math.abs(lx) < car.hx + TRUCK_HALF_W
        && Math.abs(lz) < car.hz + TRUCK_HALF_L
        && Math.abs(truckPos.y - bpy) < 3.0;
      // Windowed truck speed: a first-order low-pass in SIMULATED TIME, so a single step's speed
      // spike is averaged down and the same approach decides the same way at 20 and 60 fps.
      const k = dt > 0 ? dt / (dt + WAKE_TAU) : 0;
      car.hitSpeed += ((touching ? speedMps : 0) - car.hitSpeed) * k;
      if (touching) car.hitTested = true;
      else if (car.contactT <= 0 && car.hitSpeed < 0.2) car.hitTested = false;
      // Three ways the truck's WEIGHT (rather than a bump) can land on the wreck, each with its own
      // short timer: the wreck under the truck's own footprint (`over`), the wreck being pushed down
      // (`pressed`, from the truck's own descent rather than the wreck's motion), or the truck still
      // driving into it (`loaded`). A truck that has merely rolled to a stop against a parked car
      // is doing none of the three: that is a bump, and a bump must not wake the wreck.
      let loaded = false, over = false, pressed = false;
      if (touching) {
        // a truck coming DOWN onto the wreck (dropped on it, a tyre landing on it) is weight
        // however slow it is horizontally; a slow roll-across is not
        pressed = truckVy < -WAKE_DOWN_DV && (car.hitSpeed >= WAKE_FLOOR || truckVy < -1.0);
        const ddx = bpx - truckPos.x, ddz = bpz - truckPos.z;
        over = car.hitSpeed >= WAKE_FLOOR && (ddx * ddx + ddz * ddz) < UNDER_R * UNDER_R;
        loaded = car.hitSpeed >= WAKE_FLOOR && speedMps > WAKE_PUSH_SPEED;   // a real bulldoze
      }
      if (loaded) car.contactT += dt;
      else car.contactT = Math.max(0, car.contactT - 2 * dt);
      if (over) car.overT += dt;
      else car.overT = Math.max(0, car.overT - 2 * dt);
      if (pressed) car.downT += dt;
      else car.downT = Math.max(0, car.downT - 2 * dt);
      const woken = (touching && car.hitSpeed >= WAKE_SPEED)
        || car.overT >= WAKE_OVER
        || car.downT >= WAKE_DOWN
        || car.contactT >= WAKE_LOAD;
      if (woken) {
        // released: a fully dynamic 2.4 t (or 11 t) wreck from here on, taking the truck's own
        // contact velocity (see the motion-lock note above)
        car.frozen = false;
        car.contactT = 0;
        car.overT = 0;
        car.downT = 0;
        car.hitTested = false;
        car.restT = 0;
        wakeWreck(car, driveX, driveZ, car.hitSpeed);
        pv.x = 0; pv.y = 0; pv.z = 0;
      } else {
        // Parked: the body is KINEMATIC, so the solver cannot move it and there is nothing to
        // clamp. (The old handbrake — clamp a DYNAMIC body's velocity to PARK_SPEED every step —
        // is what pumped the truck: the solver took its impulse off a free 2.4 t body, the clamp
        // then reset that body, and the next step did it again. Measured at 0.84 m colliders:
        // 12 mph hit -> the truck's forward speed 12 -> -28 mph, wreck punted at 44 mph.)
        const sp = Math.hypot(vx0, vy0, vz0);
        const av0 = car.body.GetAngularVelocity();
        const spin = Math.hypot(av0.GetX(), av0.GetY(), av0.GetZ());
        if (sp > PARK_SPEED || spin > PARK_SPIN) {
          car.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
          car.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
        }
        pv.x = 0; pv.y = 0; pv.z = 0;
      }
    }


    const bp = car.body.GetPosition();
    const br = car.body.GetRotation();
    car.group.position.set(bp.GetX(), bp.GetY(), bp.GetZ());
    car.group.quaternion.set(br.GetX(), br.GetY(), br.GetZ(), br.GetW());
    // keep the contact shadow on the ground under the body, yaw-aligned. "Ground" is the real
    // terrain height at the wreck (terrainHeightAt via setGroundY), so a wreck on the platform
    // or halfway up a bank keeps its shadow under it instead of on the stadium floor.
    car.groundY = groundAt(bp.GetX(), bp.GetZ());
    car.blob.position.set(bp.GetX(), car.groundY + BLOB_LIFT, bp.GetZ());
    const qy = Math.atan2(2 * (br.GetW() * br.GetY() + br.GetX() * br.GetZ()), 1 - 2 * (br.GetY() * br.GetY() + br.GetX() * br.GetX()));
    car.blob.rotation.y = qy;
    // the contact patch shrinks a little as the wreck spreads out and flattens
    const spread = 1 - 0.10 * car.crush;
    car.blob.scale.set(car.baseHx * 2 * 1.1 * spread, 1, car.baseHz * 2 * 1.08 * spread);
    const v = car.body.GetLinearVelocity();
    const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
    const dvx = vx - pv.x, dvy = vy - pv.y, dvz = vz - pv.z;
    const dv = Math.hypot(dvx, dvy, dvz);
    pv.x = vx; pv.y = vy; pv.z = vz;

    // ---- glass + shard bursts keep running on a wreck that is already flat ----
    if (car.burst && !car.burst.update(dt)) {
      car.burst.dispose();
      car.burst = null;
    }
    if (car.glassT >= 0) {
      car.glassT += dt;
      const k = Math.min(1, Math.max(0, car.glassT / GLASS_FADE));
      // opacity is clamped: a NaN here (or a negative) has the same effect as the alpha-0 bug —
      // the panes either vanish early or poison the frame
      if (car.glassMats) for (const m of car.glassMats) (m as any).opacity = Math.max(0, Math.min(1, 1 - k));
      if (k >= 1) {
        if (car.glassMats) for (const m of car.glassMats) (m as any).opacity = 0;
        car.glassT = -1; car.glassMats = null; car.deformer?.killGlass();
      }
    }

    // ---- a crushed wreck that has come to rest is pinned back down ----
    // Otherwise a car that was knocked onto a bank keeps creeping downhill for the rest of the run
    // (and a settled wreck flickers against the terrain). Only wrecks actually sitting ON the dirt
    // are pinned: one riding on the truck's roof or on another wreck must stay free to fall.
    if (!car.frozen) {
      const sp = Math.hypot(vx, vy, vz);
      const av = car.body.GetAngularVelocity();
      const spin = Math.hypot(av.GetX(), av.GetY(), av.GetZ());
      const gap = (bp.GetY() - car.hy) - car.groundY;
      if (gap > -0.08 && gap < 0.25 && sp < REST_SPEED && spin < REST_SPIN) {
        car.restT += dt;
        if (car.restT >= REST_TIME) {
          car.frozen = true;
          car.restT = 0;
          car.contactT = 0;
          car.overT = 0;
          car.downT = 0;
          car.hitTested = false;
          car.hitSpeed = 0;
          parkWreck(car);            // stopped dead, then kinematic again (a wall once more)
          pv.x = 0; pv.y = 0; pv.z = 0;
          return events;
        }
      } else {
        car.restT = 0;
      }
    }

    if (car.flat) return events;
    // a pinned wreck does not deform: it has not been hit, it has only been touched (any real load
    // wakes it above, and an awake wreck is crushed by the same rules as before)
    if (car.frozen) return events;

    const dx = bp.GetX() - truckPos.x, dz = bp.GetZ() - truckPos.z, dy = bp.GetY() - truckPos.y;
    // reach that scales with the wreck so a bus is caught along its whole length, not just at its
    // centre, while a car does not flatten its neighbours on the other side of the yard
    const reach = 3.5 + 0.5 * Math.max(car.hx, car.hz);   // see the note below
    const d2 = dx * dx + dz * dz;
    const near = d2 < reach * reach && Math.abs(dy) < 3.2;
    let add = 0;
    // 1) the truck's weight ARRIVES: a vertical impulse (landing on the roof) caves the car in far
    //    faster than shoving it sideways does — this is the big one in Monster Jam
    if (near) {
      const dvV = Math.abs(dvy);
      if (dvV > 1.1) add = Math.min(0.17, dvV * 0.036);
      // 2) real hit: the wreck got knocked about with the truck right there
      const dvH = Math.hypot(dvx, dvz);
      if (dvH > 1.0) add = Math.max(add, Math.min(0.09, dvH * 0.016));
    }
    // 3) the truck is rolling over / pressing on it: crush fast, even at a crawl, so a wreck that
    //    ends up under the truck never turns into a wall. Under the truck's belly it goes faster.
    //    and note the 3.5 m base above: the truck's nose tip reaches 2.59 m ahead of its body origin
    //    and the wreck's flank another ~1.05 m, so the first contact lands with the body centres
    //    3.6-4.9 m apart (measured 4.8 m at 12 mph). With the old 2.2 m base the radius only closed
    //    once the truck was already on top of the wreck, and a 12-25 mph hit punted the car out of
    //    range before it took any damage at all.
    if (near && speedMps > 0.6 && Math.abs(dy) < 2.2) {
      const under = d2 < reach * reach * 0.36 && truckPos.y > bp.GetY() + car.hy * 0.5;
      add = Math.max(add, dt * (0.55 + 0.12 * Math.min(speedMps, 8)) * (under ? 1.35 : 1));
    }
    if (!(add > 0)) return events;
    bi.ActivateBody(car.body.GetID());

    const before = car.crush;
    car.crush = Math.min(1, car.crush + add);
    if (Math.floor(car.crush / 0.25) > Math.floor(before / 0.25)) events++;
    const c = car.crush;

    if (car.deformer) {
      // progressive crumple: the vertex data follows the damage on the shared vertex budget
      car.deformer.setDamage(c);
      // ...and the windows go once the cabin starts to fold
      if (c >= CRUSH.glassBreak && !car.deformer.glassBroken) shatter(car, vx, vy, vz);
    } else {
      // no deformer (unreadable model): the old uniform squash is still better than nothing
      const inner = car.group.userData.inner as THREE.Group | undefined;
      const sy = 1 - 0.58 * c;
      if (inner) inner.scale.set(1 + 0.20 * c, sy, 1 + 0.16 * c);
      else car.group.scale.set(1 + 0.20 * c, sy, 1 + 0.16 * c);
    }
    refreshCollider(car, c);
    return events;
  };

  const update: Cars['update'] = (dt, truckPos, speedMps) => {
    let events = 0;
    // The crush update runs inside the fixed-step loop: an exception escaping here would abort
    // the physics step and, through it, the whole rAF loop — i.e. a frozen or black frame. Every
    // wreck is therefore serviced under its own guard and counted, never thrown.
    try {
      const step = Number.isFinite(dt) ? dt : 0;
      // the truck's contact velocity for this step, from its own displacement since the last one
      if (step > 0) {
        if (haveTruck) {
          const dx = truckPos.x - lastTruck.x, dy = truckPos.y - lastTruck.y, dz = truckPos.z - lastTruck.z;
          const l = Math.hypot(dx, dz);
          if (l > 1e-5) { driveX = dx / l; driveZ = dz / l; }
          truckVy = dy / step;
        }
        lastTruck.copy(truckPos);
        haveTruck = true;
      }
      for (let i = 0; i < list.length; i++) {
        try {
          events += stepCar(list[i], i, step, truckPos, speedMps);
        } catch (e) {
          noteError('wreck ' + i, e);
          // drop this wreck's burst so a half-updated shard mesh cannot linger in the scene
          try { if (list[i].burst) { list[i].burst.dispose(); list[i].burst = null; } } catch { /* ignore */ }
        }
      }

      // ---- vertex budget pass: every pending wreck gets a slice, biggest first is not needed since
      //      the share is per wreck ----
      let pending = 0;
      for (const car of list) if (car.deformer && car.deformer.pending) pending++;
      if (pending) {
        const share = Math.max(1200, Math.floor(FRAME_VERTS / pending));
        for (const car of list) {
          const d = car.deformer;
          if (!d || !d.pending) continue;
          try {
            d.step(share);
            car.deformed = d.damage;
            if (d.appliedD >= 0) car.topY = d.topAt(d.appliedD);
          } catch (e) {
            noteError('deform', e);
            d.cancelPending();          // stop retrying a wreck whose warp keeps failing
          }
        }
      }
    } catch (e) {
      noteError('update', e);
    }
    return events;
  };

  const statOf = (car: CrushCar, index: number): CrushStat => {
    const d = car.deformer;
    const rest = d ? d.H : car.baseHy * 2 / COL_HEIGHT_FRAC;
    const height = d ? d.bboxTopAt(car.deformed) : rest * (1 - 0.58 * car.crush);
    return {
      index, name: d ? 'deform' : 'plain',
      crush: car.crush, deformed: car.deformed, flat: car.flat,
      height, restHeight: rest, ratio: rest > 0 ? height / rest : 1,
      verts: d ? d.verts : 0, tris: d ? d.tris : 0,
      glassBroken: !!(d && d.glassBroken),
      lastMs: d ? d.lastMs : 0, lastVerts: d ? d.lastVerts : 0, passes: d ? d.passes : 0,
      hy: car.hy,
      mass: car.mass, frozen: car.frozen,
    };
  };

  const setDamage: Cars['setDamage'] = (index, d0) => {
    const car = list[index];
    if (!car) return null;
    const c = Math.max(0, Math.min(1, Number.isFinite(d0) ? d0 : 0));
    car.crush = c;
    // un-flatten on the way back down so a scripted sweep can start from an intact wreck again
    if (c < FLAT_AT) car.flat = false;
    try {
      if (car.deformer) {
        car.deformer.flush(c);
        car.deformed = car.deformer.damage;
        car.topY = car.deformer.topAt(c);
        if (c >= CRUSH.glassBreak && !car.deformer.glassBroken) {
          const v = car.body.GetLinearVelocity();
          shatter(car, v.GetX(), v.GetY(), v.GetZ());
        }
      }
      refreshCollider(car, c);
    } catch (e) {
      noteError('setDamage ' + index, e);
    }
    return statOf(car, index);
  };

  const stats: Cars['stats'] = () => list.map((car, i) => statOf(car, i));

  const audit: Cars['audit'] = () => {
    let badVerts = 0, badRest = 0, glassFading = 0;
    for (const car of list) {
      const d = car.deformer;
      if (d) { badVerts += d.badVerts; badRest += d.badRest; }
      if (car.glassT >= 0) glassFading++;
    }
    return {
      updateErrors, firstError,
      burstsLive: liveBursts(), burstCap: MAX_BURSTS,
      glassFading, badVerts, badRest,
      shardPool: shardPoolSize(),
    };
  };

  return { list, update, register, setGroundY, setDamage, stats, audit };
}

// ----------------------------------------------------------- converted cookies pack ----
// The Cookies pack is a sibling conversion (public/assets/models/cookies/cars.json + <id>.glb) of
// vintage American iron - Lincoln 64, Fomoco 71, Impala 66, Monaco 72, Gran Torino 75, Country
// Squire 80 ... It may not exist yet, or may arrive half-written, so every step below is guarded:
// no manifest, no file or an empty list simply contributes nothing.

const COOKIE_BASE = './assets/models/cookies/';

/** One entry of the converted crush-car pack. */
export interface CookieCarSpec {
  id: string;
  file: string;
  name?: string;
  year?: number;
  lengthM?: number;
}

/** `file` as shipped by the converter: a bare name, or a path already rooted at assets/models. */
function cookieUrl(file: string): string {
  const f = file.replace(/^\.?\//, '');
  return f.includes('/') ? `./assets/models/${f}` : COOKIE_BASE + f;
}

/**
 * Read cars.json whatever shape it landed in - a bare array, `{ cars: [...] }` or an id-keyed map -
 * and keep only entries with a usable id. The manifest may omit `file`, in which case `<id>.glb`
 * is the convention.
 */
function readCarManifest(json: any): CookieCarSpec[] {
  const out: CookieCarSpec[] = [];
  const seen = new Set<string>();
  const push = (key: string | undefined, e: any) => {
    if (typeof e === 'string') {
      if (!/\.[a-z0-9]+$/i.test(e)) return;                  // a version string, not a file name
      const id = key || e.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ id, file: e });
      return;
    }
    if (!e || typeof e !== 'object') return;
    const file = typeof e.file === 'string' && e.file ? e.file : undefined;
    const id = (typeof e.id === 'string' && e.id) || key
      || (file ? file.replace(/^.*\//, '').replace(/\.[^.]+$/, '') : '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id, file: file || `${id}.glb`,
      name: typeof e.name === 'string' ? e.name : undefined,
      year: typeof e.year === 'number' ? e.year : undefined,
      lengthM: typeof e.lengthM === 'number' ? e.lengthM : undefined,
    });
  };
  if (Array.isArray(json)) json.forEach((e) => push(undefined, e));
  else if (json && typeof json === 'object') {
    for (const [k, v] of Object.entries(json)) {
      if (Array.isArray(v)) v.forEach((e) => push(undefined, e));
      else push(k, v);
    }
  }
  return out;
}

/**
 * Guard against a mis-scaled export: a car that arrives 3x too big would be a wall across a lane,
 * one 3x too small would be invisible. Anything outside a sane sedan/wagon range is rescaled to
 * ~5.4 m, and the collider numbers are rescaled with the scene so both stay in step.
 */
function fitCarLength(m: CarModel, minLen = 4.4, maxLen = 6.4): CarModel {
  if (!(m.len > 0.05) || (m.len >= minLen && m.len <= maxLen)) return m;
  const k = THREE.MathUtils.clamp(5.4 / m.len, 0.3, 3);
  m.scene.scale.multiplyScalar(k);
  return { scene: m.scene, len: m.len * k, wid: m.wid * k, hgt: m.hgt * k };
}

/**
 * Load up to `max` converted Cookies wreck models. Guarded: a missing manifest/GLB contributes
 * nothing. The GLBs go through loadCarModels(), so they get the same length-on-+Z, wheels-on-y=0,
 * footprint-centred, double-sided normalisation as the taxi/police/bus/firetruck set.
 */
export async function loadCookieCarModels(max = 6): Promise<CarModel[]> {
  if (max <= 0) return [];
  let specs: CookieCarSpec[];
  try {
    const res = await fetch(`${COOKIE_BASE}cars.json`, { cache: 'no-cache' });
    if (!res.ok) return [];                                  // the conversion has not landed yet
    // a missing file comes back as 200 + index.html from the dev server's SPA fallback, so only
    // an actual JSON payload counts as the manifest.
    if (!(res.headers.get('content-type') || '').includes('json')) return [];
    specs = readCarManifest(await res.json());
  } catch (e) {
    console.warn('[cars] cookies manifest unavailable', e);
    return [];
  }
  if (!specs.length) return [];
  const models = await loadCarModels(specs.slice(0, max).map((s) => cookieUrl(s.file)));
  return models.slice(0, max).map((m) => fitCarLength(m));
}

/**
 * Spread the converted Cookies wrecks through the crush-car layout. One wreck per loaded model,
 * capped at the number of spots offered (so a partial pack degrades to fewer wrecks, never to
 * duplicates). Returns the added wrecks, or [] when the pack is unavailable.
 */
export async function addCookieCars(cars: Cars, layout: CarSpot[], maxModels = 6): Promise<CrushCar[]> {
  if (!cars || !layout.length) return [];
  const models = await loadCookieCarModels(maxModels);
  if (!models.length) return [];
  const spots = layout.slice(0, Math.min(layout.length, models.length));
  console.log('[cars] cookies pack:', models.length, 'model(s) ->', spots.length, 'wreck(s)');
  return cars.register(spots, models);
}
