import * as THREE from 'three';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';

export interface CrushCar {
  group: THREE.Group;
  body: any;
  crush: number;
  hx: number; hy: number; hz: number;
  flat: boolean;
}

export interface Cars {
  list: CrushCar[];
  /** Feed the truck each fixed step; returns how many crush events fired this tick. */
  update(dt: number, truckPos: THREE.Vector3, speedMps: number): number;
}

const CAR_LEN = 4.55, CAR_WID = 1.86, CAR_H = 1.24;

/** One junk sedan, built as a dynamic Jolt body with a crushable body shell. */
function makeCar(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  x: number, z: number, yaw: number, color: THREE.Color): CrushCar {
  const { Jolt, bodyInterface: bi } = ctx;
  const g = new THREE.Group();
  const bodyMat = mats.carBody.clone();
  bodyMat.color = color;

  // meshes are authored around the body centre (y = 0 at half the car's height)
  const halfH = CAR_H / 2;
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
  const wind = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.60, 1.62), mats.carGlass);
  wind.position.set(0.95, -halfH + 0.97, 0);
  wind.rotation.z = 0.62;
  g.add(lower, hood, boot, cabin, glass, wind);

  const wg = new THREE.CylinderGeometry(0.33, 0.33, 0.24, 14);
  wg.rotateX(Math.PI / 2);
  for (const [wx, wz] of [[1.45, 0.88], [1.45, -0.88], [-1.45, 0.88], [-1.45, -0.88]]) {
    const w = new THREE.Mesh(wg, mats.rubber);
    w.position.set(wx, -halfH + 0.33, wz);
    g.add(w);
  }

  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  g.position.set(x, halfH, z);
  g.quaternion.copy(q);
  scene.add(g);

  // physics body: one box for the shell that shrinks as it gets flattened
  const hx = CAR_LEN / 2, hy = halfH, hz = CAR_WID / 2;
  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), 0.05, null);
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(x, halfH, z), new Jolt.Quat(q.x, q.y, q.z, q.w),
    Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bcs.mMassPropertiesOverride.mMass = 900;
  bcs.mFriction = 0.5;
  bcs.mRestitution = 0.05;
  const body = bi.CreateBody(bcs);
  bi.AddBody(body.GetID(), Jolt.EActivation_Activate);

  g.userData.body = body;
  return { group: g, body, crush: 0, hx, hy, hz, flat: false };
}

export function buildCars(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  layout: [number, number, number][]): Cars {
  const { Jolt, bodyInterface: bi } = ctx;
  const colors = [0x8a1c1c, 0x1c3f8a, 0x2b2b2e, 0x7a7a80, 0x1f5a2a, 0x9a8f2a, 0x8a5a1c];
  const list: CrushCar[] = layout.map(([x, z, yaw], i) =>
    makeCar(scene, ctx, mats, x, z, yaw, new THREE.Color(colors[i % colors.length])));

  // remember each car's velocity so a sudden change = an impact = crush
  const prevVel = list.map(() => ({ x: 0, y: 0, z: 0 }));

  const update: Cars['update'] = (dt, truckPos, speedMps) => {
    let events = 0;
    for (let i = 0; i < list.length; i++) {
      const car = list[i];
      const bp = car.body.GetPosition();
      const v = car.body.GetLinearVelocity();
      const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
      const pv = prevVel[i];
      const dv = Math.hypot(vx - pv.x, vy - pv.y, vz - pv.z);
      pv.x = vx; pv.y = vy; pv.z = vz;

      if (car.flat) continue;

      // crush is driven by how hard the car gets hit, not by proximity
      const dx = bp.GetX() - truckPos.x, dz = bp.GetZ() - truckPos.z, dy = bp.GetY() - truckPos.y;
      const near = Math.abs(dx) < 4.5 && Math.abs(dz) < 4.5 && Math.abs(dy) < 3.0;
      let add = 0;
      if (dv > 1.2 && near) add = Math.min(0.06, dv * 0.012);
      // grinding under a slow truck still flattens it
      if (near && speedMps > 1.0 && Math.abs(dy) < 1.6) add = Math.max(add, dt * 0.25);
      if (add <= 0) continue;

      const before = car.crush;
      car.crush = Math.min(1, car.crush + add);
      if (Math.floor(car.crush / 0.25) > Math.floor(before / 0.25)) events++;
      const c = car.crush;
      car.group.scale.set(1 + 0.20 * c, 1 - 0.58 * c, 1 + 0.16 * c);

      if (c >= 0.55 && !car.flat) {
        car.flat = true;
        // collapse the collider so the truck rides over the flattened wreck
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
