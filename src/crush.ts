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
}

export interface Cars {
  list: CrushCar[];
  update(dt: number, truckPos: THREE.Vector3, speedMps: number): number;
}

const CAR_LEN = 4.55, CAR_WID = 1.86, CAR_H = 1.24;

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
  x: number, z: number, yaw: number, color: THREE.Color, model?: CarModel, baseY = 0): CrushCar {
  const { Jolt, bodyInterface: bi } = ctx;

  const len = model ? model.len : CAR_LEN;
  const wid = model ? model.wid : CAR_WID;
  const hgt = model ? model.hgt : CAR_H;
  const halfH = hgt / 2;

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
  inner.position.y = -halfH;
  g.add(inner);
  g.userData.inner = inner;

  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  g.position.set(x, halfH + baseY, z);
  g.quaternion.copy(q);
  scene.add(g);

  const hx = wid / 2, hy = halfH, hz = len / 2;
  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), 0.05, null);
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(x, halfH + baseY, z), new Jolt.Quat(q.x, q.y, q.z, q.w),
    Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bcs.mMassPropertiesOverride.mMass = 900 + 260 * (len / 4.5); // heavier for buses
  bcs.mFriction = 0.5;
  bcs.mRestitution = 0.05;
  const body = bi.CreateBody(bcs);
  bi.AddBody(body.GetID(), Jolt.EActivation_Activate);

  g.userData.body = body;

  // soft contact shadow that follows the wreck on the dirt
  const blobGeo = new THREE.PlaneGeometry(1, 1);
  blobGeo.rotateX(-Math.PI / 2);
  const blob = new THREE.Mesh(blobGeo, mats.contactShadow);
  blob.scale.set(wid * 1.1, 1, len * 1.08);
  blob.position.set(x, 0.035, z);
  blob.quaternion.copy(q);
  blob.renderOrder = 1;
  scene.add(blob);

  return { group: g, body, crush: 0, hx, hy, hz, flat: false, blob };
}

export type CarSpot = [number, number, number, number?, number?]; // x, z, yaw, baseY?, modelIndex?

export function buildCars(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  layout: CarSpot[], models: CarModel[] = []): Cars {
  const { Jolt, bodyInterface: bi } = ctx;
  const colors = [0x8a1c1c, 0x1c3f8a, 0x2b2b2e, 0x7a7a80, 0x1f5a2a, 0x9a8f2a, 0x8a5a1c];
  const list: CrushCar[] = layout.map(([x, z, yaw, baseY = 0, mi], i) =>
    makeCar(scene, ctx, mats, x, z, yaw, new THREE.Color(colors[i % colors.length]),
      models.length ? models[mi !== undefined ? mi % models.length : i % models.length] : undefined, baseY));

  const prevVel = list.map(() => ({ x: 0, y: 0, z: 0 }));

  const update: Cars['update'] = (dt, truckPos, speedMps) => {
    let events = 0;
    for (let i = 0; i < list.length; i++) {
      const car = list[i];
      const bp = car.body.GetPosition();
      const br = car.body.GetRotation();
      car.group.position.set(bp.GetX(), bp.GetY(), bp.GetZ());
      car.group.quaternion.set(br.GetX(), br.GetY(), br.GetZ(), br.GetW());
      // keep the contact shadow on the ground under the body, yaw-aligned
      car.blob.position.set(bp.GetX(), 0.035, bp.GetZ());
      const qy = Math.atan2(2 * (br.GetW() * br.GetY() + br.GetX() * br.GetZ()), 1 - 2 * (br.GetY() * br.GetY() + br.GetX() * br.GetX()));
      car.blob.rotation.y = qy;
      const v = car.body.GetLinearVelocity();
      const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
      const pv = prevVel[i];
      const dv = Math.hypot(vx - pv.x, vy - pv.y, vz - pv.z);
      pv.x = vx; pv.y = vy; pv.z = vz;

      if (car.flat) continue;

      const dx = bp.GetX() - truckPos.x, dz = bp.GetZ() - truckPos.z, dy = bp.GetY() - truckPos.y;
      const near = Math.abs(dx) < 4.5 && Math.abs(dz) < 4.5 && Math.abs(dy) < 3.0;
      let add = 0;
      if (dv > 1.2 && near) add = Math.min(0.06, dv * 0.012);
      if (near && speedMps > 1.0 && Math.abs(dy) < 1.6) add = Math.max(add, dt * 0.25);
      if (add <= 0) continue;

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
        const nh = car.hy * 0.42;
        const shape = new Jolt.BoxShape(new Jolt.Vec3(car.hx * 1.12, nh, car.hz * 1.06), 0.04, null);
        bi.SetShape(car.body.GetID(), shape, true, Jolt.EActivation_Activate);
        const cur = car.body.GetPosition();
        bi.SetPosition(car.body.GetID(), new Jolt.RVec3(cur.GetX(), Math.max(0.12, nh * 0.9), cur.GetZ()), Jolt.EActivation_Activate);
      }
    }
    return events;
  };

  return { list, update };
}
