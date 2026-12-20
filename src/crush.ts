import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';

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
// the wreck (its top sits below the roof, so the tyre can climb the shoulder), it is light enough
// for the 5.4 t truck to shove aside, and slippery enough that the tyre slides over it.
const COL_HEIGHT_FRAC = 0.62;   // collider height = this fraction of the model height
const COL_HEIGHT_MAX = 0.84;    // ...capped at the tyre radius (TRUCK.wheelRadius) so even a bus
                                // stays below the axle line and can be climbed, not just bumped into
const CONVEX_RADIUS = 0.14;     // rounded edges -> the tyre rolls up the side instead of biting in
const CAR_FRICTION = 0.34;      // low: the truck slides along/over the wreck rather than gripping
const CAR_RESTITUTION = 0.02;
const MASS_LIGHT = 700;         // ~4.5 m sedan
const MASS_HEAVY = 1400;        // ~10.5 m bus / fire truck

/** Mass from the model length: ~700 kg for a car, ~1400 kg for the bus/firetruck. */
function carMass(len: number): number {
  const t = Math.max(0, Math.min(1, (len - 4.5) / 6));
  return MASS_LIGHT + (MASS_HEAVY - MASS_LIGHT) * t;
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
  groundAt: GroundY = () => 0): CrushCar {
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
  // `inner` has its origin at the model's ground plane, so crushing (scale.y) keeps it planted
  const inner = new THREE.Group();
  if (model) {
    inner.add(model.scene.clone(true));
  } else {
    const proc = proceduralCar(mats, color, halfH);
    proc.position.y = halfH;
    inner.add(proc);
  }
  inner.position.y = -hy;
  g.add(inner);
  g.userData.inner = inner;

  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  g.position.set(x, hy + baseY, z);
  g.quaternion.copy(q);
  scene.add(g);

  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), cr, null);
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(x, hy + baseY, z), new Jolt.Quat(q.x, q.y, q.z, q.w),
    Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bcs.mMassPropertiesOverride.mMass = carMass(len);
  bcs.mFriction = CAR_FRICTION;
  bcs.mRestitution = CAR_RESTITUTION;
  bcs.mLinearDamping = 0.05;
  bcs.mAngularDamping = 0.15;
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

  return { group: g, body, crush: 0, hx, hy, hz, flat: false, blob, groundY: ground };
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

  const update: Cars['update'] = (dt, truckPos, speedMps) => {
    let events = 0;
    for (let i = 0; i < list.length; i++) {
      const car = list[i];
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
      const v = car.body.GetLinearVelocity();
      const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
      const pv = prevVel[i];
      const dv = Math.hypot(vx - pv.x, vy - pv.y, vz - pv.z);
      pv.x = vx; pv.y = vy; pv.z = vz;

      if (car.flat) continue;

      const dx = bp.GetX() - truckPos.x, dz = bp.GetZ() - truckPos.z, dy = bp.GetY() - truckPos.y;
      // reach that scales with the wreck so a bus is caught along its whole length, not just at its
      // centre, while a car does not flatten its neighbours on the other side of the yard
      const reach = 2.2 + 0.5 * Math.max(car.hx, car.hz);
      const near = (dx * dx + dz * dz) < reach * reach && Math.abs(dy) < 3.2;
      let add = 0;
      // 1) real hit: the wreck got knocked about with the truck right there
      if (dv > 1.0 && near) add = Math.min(0.09, dv * 0.016);
      // 2) the truck is rolling over / pressing on it: flatten fast, even at a crawl, so a wreck
      //    that ends up under the truck never turns into a wall
      if (near && speedMps > 0.6 && Math.abs(dy) < 2.2) {
        add = Math.max(add, dt * (0.55 + 0.12 * Math.min(speedMps, 8)));
      }
      if (add <= 0) continue;
      bi.ActivateBody(car.body.GetID());

      const before = car.crush;
      car.crush = Math.min(1, car.crush + add);
      if (Math.floor(car.crush / 0.25) > Math.floor(before / 0.25)) events++;
      const c = car.crush;
      const inner = car.group.userData.inner as THREE.Group | undefined;
      const sy = 1 - 0.58 * c;
      if (inner) inner.scale.set(1 + 0.20 * c, sy, 1 + 0.16 * c);
      else car.group.scale.set(1 + 0.20 * c, sy, 1 + 0.16 * c);

      if (c >= 0.55 && !car.flat) {
        car.flat = true;
        // swap in a thin, low, round-edged plate: from here on the wreck is just a bump to drive over
        const nh = Math.max(0.10, car.hy * 0.42);
        const fx = car.hx * 1.12, fz = car.hz * 1.06;
        const shape = new Jolt.BoxShape(new Jolt.Vec3(fx, nh, fz), safeRadius(0.10, fx, nh, fz), null);
        bi.SetShape(car.body.GetID(), shape, true, Jolt.EActivation_Activate);
        const ny = Math.max(0.12, nh * 0.9);
        const cur = car.body.GetPosition();
        bi.SetPosition(car.body.GetID(), new Jolt.RVec3(cur.GetX(), ny, cur.GetZ()), Jolt.EActivation_Activate);
        car.hx = fx; car.hy = nh; car.hz = fz;
        // the collider centre dropped to `ny`, so re-seat the mesh on the dirt instead of sinking it
        if (inner) inner.position.y = -nh;
      }
    }
    return events;
  };

  return { list, update, register, setGroundY };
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
