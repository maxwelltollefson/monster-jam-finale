import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';

/** Real Son-uva Digger figures (see SPEC): 66x43 tires, 12,000 lb, 4-link, blown methanol big block. */
export const TRUCK = {
  wheelRadius: 0.8382,   // 66 in
  wheelWidth: 1.0922,    // 43 in
  wheelbase: 3.048,      // 10 ft
  track: 2.7178,         // centre-to-centre (12.5 ft overall - 43 in tire)
  mass: 5443,            // 12,000 lb
  wheelMass: 360,        // 800 lb tire+wheel each
  originHeight: 1.39,    // suspension attach plane above ground at ride height
  suspMin: 0.30,
  suspMax: 0.86,         // ~22 in of travel
  frontSteer: 0.52,      // rad (~30 deg)
  rearSteer: 0.42,       // rad (~24 deg) when 4WS is engaged
  fMaxTorque: 1650,      // N·m (~1,500 hp at ~6,500 rpm)
  idleRPM: 1200,
  maxRPM: 7000,
  gearRatios: [2.46, 1.46, 1.0],
  reverseRatio: 2.18,
  diffRatio: 18.65,      // 3.73 final drive x 5.0 planetary hubs
  bodyWidth: 1.60,       // fibreglass shell is narrower than the track so tires clear it
  bodyBottom: 1.80,      // rocker height above ground
  roofHeight: 3.20,
};

export const WHEEL_FL = 0, WHEEL_FR = 1, WHEEL_BL = 2, WHEEL_BR = 3;
export type SteerMode = 'FWD' | '4WS' | 'CRAB';

export interface TruckTelemetry {
  speedMph: number;
  rpm: number;
  gear: number;
  suspIn: number[];
  contact: boolean[];
  airTime: number;
  wheelSlip: number[];
}

export interface Truck {
  root: THREE.Group;
  body: any;
  constraint: any;
  controller: any;
  prevPos: THREE.Vector3;
  currPos: THREE.Vector3;
  prevQuat: THREE.Quaternion;
  currQuat: THREE.Quaternion;
  setSteerMode(m: SteerMode): void;
  steerMode: SteerMode;
  drive(forward: number, right: number, brake: number, handbrake: number): void;
  updateWheels(): void;
  telemetry(): TruckTelemetry;
  wheelWorlds: THREE.Vector3[];
}

// ---------------------------------------------------------------- geometry ----

function makeTireGeometry(r: number, w: number, rimR: number): THREE.BufferGeometry {
  const hw = w / 2;
  // cross section: bead -> sidewall bulge -> shoulder -> tread -> mirror
  const prof: THREE.Vector2[] = [
    new THREE.Vector2(rimR, -hw * 0.72),
    new THREE.Vector2(rimR + 0.09, -hw * 0.95),
    new THREE.Vector2(rimR + 0.26, -hw * 1.00),
    new THREE.Vector2(r - 0.20, -hw * 1.00),
    new THREE.Vector2(r - 0.07, -hw * 0.90),
    new THREE.Vector2(r - 0.012, -hw * 0.66),
    new THREE.Vector2(r, 0),
    new THREE.Vector2(r - 0.012, hw * 0.66),
    new THREE.Vector2(r - 0.07, hw * 0.90),
    new THREE.Vector2(r - 0.20, hw * 1.00),
    new THREE.Vector2(rimR + 0.26, hw * 1.00),
    new THREE.Vector2(rimR + 0.09, hw * 0.95),
    new THREE.Vector2(rimR, hw * 0.72),
  ];
  const parts: THREE.BufferGeometry[] = [new THREE.LatheGeometry(prof, 60)];

  // aggressive staggered tread blocks (3 rows, 32 lugs each)
  const N = 32;
  for (let row = 0; row < 3; row++) {
    const yOff = (row - 1) * hw * 0.42;
    const phase = (row % 2) * (Math.PI / N);
    const lugR = r - 0.030;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2 + phase;
      const g = new THREE.BoxGeometry(0.115, hw * 0.36, 0.155);
      const m = new THREE.Matrix4().makeRotationY(-a);
      m.setPosition(Math.cos(a) * lugR, yOff, Math.sin(a) * lugR);
      g.applyMatrix4(m);
      parts.push(g);
    }
  }
  const merged = mergeGeometries(parts, false)!;
  merged.rotateZ(Math.PI / 2); // axle along X
  merged.computeVertexNormals();
  return merged;
}

function makeRimGeometry(rimR: number, w: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const barrel = new THREE.CylinderGeometry(rimR * 0.96, rimR * 0.96, w * 0.60, 44, 1, true);
  parts.push(barrel);
  const face = new THREE.CylinderGeometry(rimR * 0.94, rimR * 0.84, 0.05, 44);
  face.translate(0, w * 0.28, 0);
  parts.push(face);
  const hub = new THREE.CylinderGeometry(0.165, 0.19, w * 0.76, 24);
  parts.push(hub);
  for (let i = 0; i < 16; i++) { // beadlock bolts
    const a = (i / 16) * Math.PI * 2;
    const stud = new THREE.CylinderGeometry(0.021, 0.021, 0.06, 6);
    stud.rotateX(Math.PI / 2);
    stud.translate(Math.cos(a) * rimR * 0.90, 0, Math.sin(a) * rimR * 0.90);
    stud.translate(0, w * 0.315, 0);
    parts.push(stud);
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const spoke = new THREE.BoxGeometry(0.075, 0.055, rimR * 0.86);
    spoke.translate(0, 0, rimR * 0.44);
    spoke.rotateY(a);
    spoke.translate(0, w * 0.22, 0);
    parts.push(spoke);
  }
  const merged = mergeGeometries(parts, false)!;
  merged.rotateZ(Math.PI / 2);
  merged.computeVertexNormals();
  return merged;
}

function makeSpringGeometry(radius: number, height: number, turns: number, tubeR: number): THREE.BufferGeometry {
  const pts: THREE.Vector3[] = [];
  const N = Math.round(turns * 14);
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const a = t * turns * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a) * radius, t * height, Math.sin(a) * radius));
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  return new THREE.TubeGeometry(curve, N * 3, tubeR, 7, false);
}

/** 1950 Willys panel van side silhouette, authored as [z, height-above-ground]. */
function bodyShellGeometry(originH: number, width: number): THREE.BufferGeometry {
  const pts: [number, number][] = [
    [2.20, 1.98], [2.32, 2.22], [2.30, 2.46], [2.02, 2.54], [1.38, 2.58],
    [1.16, 3.02], [0.86, 3.12], [-1.62, 3.16], [-2.02, 3.10], [-2.20, 2.72],
    [-2.28, 2.15], [-2.22, 1.86], [-1.90, 1.78], [1.86, 1.78], [2.06, 1.84],
  ];
  const shape = new THREE.Shape();
  pts.forEach(([z, gy], i) => {
    const v = new THREE.Vector2(z, gy - originH);
    if (i === 0) shape.moveTo(v.x, v.y); else shape.lineTo(v.x, v.y);
  });
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.06,
    bevelSegments: 3, steps: 1, curveSegments: 2,
  });
  geo.translate(0, 0, -width / 2);
  geo.rotateY(-Math.PI / 2); // shape-x -> +Z (truck forward)
  geo.computeVertexNormals();
  return geo;
}

function tubeCurve(points: number[][], radius: number, seg = 26): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
  return new THREE.TubeGeometry(curve, seg, radius, 9, false);
}

const UP = new THREE.Vector3(0, 1, 0);
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();

/** Stretch + aim a Y-aligned mesh between two points (body space). */
function aim(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3, baseLen: number) {
  _va.subVectors(b, a);
  const len = _va.length();
  mesh.position.copy(a).addScaledVector(_va, 0.5);
  _vb.copy(_va).normalize();
  mesh.quaternion.setFromUnitVectors(UP, _vb);
  mesh.scale.set(1, Math.max(0.05, len) / baseLen, 1);
}

// ------------------------------------------------------------------ build ----

export function createTruck(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials): Truck {
  const { Jolt, system, bodyInterface } = ctx;
  const O = TRUCK.originHeight;
  const R = TRUCK.wheelRadius;
  const halfTrack = TRUCK.track / 2;
  const halfBase = TRUCK.wheelbase / 2;
  const BW = TRUCK.bodyWidth;

  // ---------- visual root (local space = Jolt body space) ----------
  const root = new THREE.Group();
  root.name = 'Son-uva Digger';
  scene.add(root);

  // ---------- wheels ----------
  const tireGeo = makeTireGeometry(R, TRUCK.wheelWidth, 0.345);
  const rimGeo = makeRimGeometry(0.345, TRUCK.wheelWidth);
  const ringGeo = new THREE.TorusGeometry(0.325, 0.022, 8, 36);
  ringGeo.rotateY(Math.PI / 2);
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x2a1140, emissive: 0x8a3cff, emissiveIntensity: 1.6, roughness: 0.35, metalness: 0.4,
  });

  const wheelGroups: THREE.Group[] = [];
  for (let i = 0; i < 4; i++) {
    const g = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, mats.rubber);
    tire.castShadow = true; tire.receiveShadow = true;
    const rim = new THREE.Mesh(rimGeo, mats.rim);
    rim.castShadow = true;
    const ringA = new THREE.Mesh(ringGeo, ringMat); ringA.position.x = TRUCK.wheelWidth * 0.33;
    const ringB = new THREE.Mesh(ringGeo, ringMat); ringB.position.x = -TRUCK.wheelWidth * 0.33;
    g.add(tire, rim, ringA, ringB);
    root.add(g);
    wheelGroups.push(g);
  }

  // ---------- body shell ----------
  const shell = new THREE.Mesh(bodyShellGeometry(O, BW), mats.paint);
  shell.castShadow = true; shell.receiveShadow = true;
  root.add(shell);

  // livery decals on both flanks (canvas texture, transparent background)
  const decalGeo = new THREE.PlaneGeometry(3.9, 1.05);
  for (const sx of [1, -1]) {
    const decal = new THREE.Mesh(decalGeo, mats.livery);
    decal.position.set(sx * (BW / 2 + 0.055), 2.44 - O, -0.15);
    decal.rotation.y = sx * Math.PI / 2;
    root.add(decal);
  }

  // glass
  const glassGeo = new THREE.BoxGeometry(0.02, 0.62, 0.78);
  for (const sx of [1, -1]) {
    const side = new THREE.Mesh(glassGeo, mats.glass);
    side.position.set(sx * (BW / 2 - 0.01), 2.70 - O, 0.62);
    root.add(side);
  }
  const windshield = new THREE.Mesh(new THREE.BoxGeometry(BW - 0.22, 0.02, 0.80), mats.glass);
  windshield.position.set(0, 2.72 - O, 1.24);
  windshield.rotation.x = -0.72;
  root.add(windshield);
  const rearGlass = new THREE.Mesh(new THREE.BoxGeometry(BW - 0.24, 0.46, 0.02), mats.glass);
  rearGlass.position.set(0, 2.60 - O, -2.10);
  rearGlass.rotation.x = 0.2;
  root.add(rearGlass);

  // grille, headlights (purple LED), bumpers
  const grille = new THREE.Mesh(new THREE.BoxGeometry(BW * 0.78, 0.30, 0.07), mats.chrome);
  grille.position.set(0, 2.28 - O, 2.29);
  root.add(grille);
  const ledMat = new THREE.MeshStandardMaterial({
    color: 0x1a0a30, emissive: 0x9a55ff, emissiveIntensity: 2.2, roughness: 0.25, metalness: 0.2,
  });
  const lampHousing = new THREE.MeshStandardMaterial({ color: 0x1b1d22, roughness: 0.5, metalness: 0.6 });
  for (const sx of [-0.52, 0.52]) {
    const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.155, 0.09, 22), lampHousing);
    housing.rotation.x = Math.PI / 2;
    housing.position.set(sx, 2.36 - O, 2.26);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.125, 0.125, 0.02, 22), ledMat);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(sx, 2.36 - O, 2.215);
    root.add(housing, lens);
  }
  const bumperF = new THREE.Mesh(new THREE.BoxGeometry(BW + 0.1, 0.16, 0.14), mats.chrome);
  bumperF.position.set(0, 2.02 - O, 2.33);
  const bumperR = bumperF.clone();
  bumperR.position.set(0, 1.96 - O, -2.30);
  root.add(bumperF, bumperR);
  // tail lights + rear plate
  const tailMat = new THREE.MeshStandardMaterial({ color: 0x3a0508, emissive: 0xd41a1a, emissiveIntensity: 1.6, roughness: 0.4 });
  for (const sx of [-0.56, 0.56]) {
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.16, 0.05), tailMat);
    tail.position.set(sx, 2.18 - O, -2.30);
    root.add(tail);
  }
  const plate = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.24, 0.03), mats.chrome);
  plate.position.set(0, 1.98 - O, -2.33);
  root.add(plate);

  // blown methanol big block + bug-catcher scoop through the hood
  const hoodY = 2.58 - O;
  const blowerCase = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.30, 0.74), mats.chrome);
  blowerCase.position.set(0, hoodY + 0.10, 1.70);
  const blowerLid = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.12, 0.80), mats.chrome);
  blowerLid.position.set(0, hoodY + 0.32, 1.70);
  const scoopBase = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.10, 0.62), mats.chrome);
  scoopBase.position.set(0, hoodY + 0.50, 1.74);
  const scoopMouthA = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.30, 20), mats.chrome);
  scoopMouthA.rotation.x = Math.PI / 2;
  scoopMouthA.position.set(-0.17, hoodY + 0.70, 1.78);
  const scoopMouthB = scoopMouthA.clone(); scoopMouthB.position.x = 0.17;
  const intakeMat = new THREE.MeshStandardMaterial({ color: 0x0a0a0c, roughness: 0.9, metalness: 0.1 });
  const intakeA = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.02, 20), intakeMat);
  intakeA.rotation.x = Math.PI / 2; intakeA.position.set(-0.17, hoodY + 0.70, 1.93);
  const intakeB = intakeA.clone(); intakeB.position.x = 0.17;
  root.add(blowerCase, blowerLid, scoopBase, scoopMouthA, scoopMouthB, intakeA, intakeB);

  // zoomie headers, 3 per side
  for (const sx of [-1, 1]) {
    for (let k = 0; k < 3; k++) {
      const z0 = 1.42 - k * 0.34;
      const pipe = new THREE.Mesh(tubeCurve([
        [sx * 0.50, 2.05 - O, z0], [sx * (BW / 2 + 0.06), 2.14 - O, z0 - 0.05],
        [sx * (BW / 2 + 0.20), 2.44 - O, z0 - 0.16], [sx * (BW / 2 + 0.14), 2.72 - O, z0 - 0.26],
      ], 0.052), mats.chrome);
      pipe.castShadow = true;
      root.add(pipe);
    }
  }

  // ---------- tube frame ----------
  const frameMat = mats.frame;
  for (const sx of [-0.42, 0.42]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.16, 4.35), frameMat);
    rail.position.set(sx, 1.52 - O, 0.02);
    rail.castShadow = true;
    root.add(rail);
  }
  for (const z of [-1.75, -0.6, 0.55, 1.7]) {
    const cross = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.10, 0.10), frameMat);
    cross.position.set(0, 1.52 - O, z);
    root.add(cross);
  }
  for (const z of [0.55, -1.2]) {
    const hoop = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.045, 8, 20, Math.PI), mats.frame);
    hoop.position.set(0, 1.60 - O, z);
    root.add(hoop);
  }

  // ---------- running gear (updated from wheel transforms each frame) ----------
  const axleGeo = new THREE.CylinderGeometry(0.085, 0.085, TRUCK.track + 0.30, 18);
  axleGeo.rotateZ(Math.PI / 2);
  const axles: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    const axle = new THREE.Mesh(axleGeo, mats.frame);
    axle.castShadow = true;
    root.add(axle);
    axles.push(axle);
  }

  const springLen = 0.52;
  const springGeo = makeSpringGeometry(0.085, springLen, 7, 0.017);
  const springs: THREE.Mesh[] = [];
  for (let i = 0; i < 4; i++) {
    const s = new THREE.Mesh(springGeo, mats.spring);
    s.castShadow = true;
    root.add(s);
    springs.push(s);
  }

  const linkLen = 1.0;
  const linkGeo = new THREE.CylinderGeometry(0.032, 0.032, linkLen, 8);
  const links: THREE.Mesh[][] = [[], []];
  for (let i = 0; i < 8; i++) {
    const l = new THREE.Mesh(linkGeo, mats.chrome);
    root.add(l);
    links[i < 4 ? 0 : 1].push(l);
  }
  const shaftGeo = new THREE.CylinderGeometry(0.055, 0.055, 1.0, 10);
  const shafts: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    const s = new THREE.Mesh(shaftGeo, mats.chrome);
    root.add(s);
    shafts.push(s);
  }

  // ---------- Jolt vehicle ----------
  const boxShapeSettings = new Jolt.BoxShapeSettings(new Jolt.Vec3(0.92, 0.68, 2.10), 0.06, null);
  const comOffset = new Jolt.Vec3(0, 0.02, 0);
  const offShapeSettings = new Jolt.OffsetCenterOfMassShapeSettings(comOffset, boxShapeSettings);
  const shapeResult = offShapeSettings.Create();
  const chassisShape = shapeResult.Get();

  const spawn = new Jolt.RVec3(0, O + 1.5, -14);
  const bodySettings = new Jolt.BodyCreationSettings(
    chassisShape, spawn, Jolt.Quat.prototype.sIdentity(), Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  bodySettings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bodySettings.mMassPropertiesOverride.mMass = TRUCK.mass;
  bodySettings.mFriction = 0.35;
  // The vehicle must never fall asleep: Jolt's wheel forces do not wake a sleeping body.
  bodySettings.mAllowSleeping = false;
  const body = bodyInterface.CreateBody(bodySettings);
  bodyInterface.AddBody(body.GetID(), Jolt.EActivation_Activate);

  const vehicle = new Jolt.VehicleConstraintSettings();
  vehicle.mUp = new Jolt.Vec3(0, 1, 0);
  vehicle.mForward = new Jolt.Vec3(0, 0, 1);
  vehicle.mMaxPitchRollAngle = Math.PI; // rollovers must be possible
  vehicle.mWheels.clear();

  const wheelDefs = [
    { x: +halfTrack, z: +halfBase, steer: TRUCK.frontSteer, name: 'FL' },
    { x: -halfTrack, z: +halfBase, steer: TRUCK.frontSteer, name: 'FR' },
    { x: +halfTrack, z: -halfBase, steer: 0, name: 'BL' },
    { x: -halfTrack, z: -halfBase, steer: 0, name: 'BR' },
  ];

  const wheelSettings: any[] = [];
  for (const d of wheelDefs) {
    const w = new Jolt.WheelSettingsWV();
    w.mPosition = new Jolt.Vec3(d.x, 0, d.z);
    w.mRadius = R;
    w.mWidth = TRUCK.wheelWidth;
    w.mMaxSteerAngle = d.steer;
    w.mSuspensionMinLength = TRUCK.suspMin;
    w.mSuspensionMaxLength = TRUCK.suspMax;
    w.mSuspensionPreloadLength = 0.05;
    w.mInertia = 0.5 * TRUCK.wheelMass * R * R;
    w.mAngularDamping = 0.15;
    w.mMaxBrakeTorque = 9000;
    w.mMaxHandBrakeTorque = d.z < 0 ? 5000 : 0;

    const spring = w.mSuspensionSpring;
    spring.mMode = Jolt.ESpringMode_FrequencyAndDamping;
    spring.mFrequency = 1.32;
    spring.mDamping = 0.36;

    const lf = w.mLongitudinalFriction;
    lf.Clear();
    lf.AddPoint(0.0, 1.00); lf.AddPoint(0.09, 1.20); lf.AddPoint(0.35, 1.02); lf.AddPoint(0.90, 0.84);
    const lat = w.mLateralFriction;
    lat.Clear();
    lat.AddPoint(0.0, 1.02); lat.AddPoint(0.14, 1.18); lat.AddPoint(0.55, 0.96); lat.AddPoint(1.20, 0.80);

    vehicle.mWheels.push_back(w);
    wheelSettings.push(w);
  }

  // controller: engine + 3-speed auto + 4WD diffs
  const ctrl = new Jolt.WheeledVehicleControllerSettings();
  ctrl.mEngine.mMaxTorque = TRUCK.fMaxTorque;
  ctrl.mEngine.mMinRPM = TRUCK.idleRPM;
  ctrl.mEngine.mMaxRPM = TRUCK.maxRPM;
  ctrl.mEngine.mInertia = 0.9;
  ctrl.mEngine.mAngularDamping = 0.55;
  const tq = ctrl.mEngine.mNormalizedTorque;
  tq.Clear();
  tq.AddPoint(1200, 0.46); tq.AddPoint(2600, 0.70); tq.AddPoint(4300, 0.90);
  tq.AddPoint(5600, 1.0); tq.AddPoint(6400, 0.93); tq.AddPoint(7000, 0.72);

  ctrl.mTransmission.mMode = Jolt.ETransmissionMode_Auto;
  ctrl.mTransmission.mGearRatios.clear();
  for (const g of TRUCK.gearRatios) ctrl.mTransmission.mGearRatios.push_back(g);
  ctrl.mTransmission.mReverseGearRatios.clear();
  ctrl.mTransmission.mReverseGearRatios.push_back(TRUCK.reverseRatio);
  ctrl.mTransmission.mShiftUpRPM = 6650;
  ctrl.mTransmission.mShiftDownRPM = 3100;
  ctrl.mTransmission.mSwitchTime = 0.34;
  ctrl.mTransmission.mClutchReleaseTime = 0.22;
  ctrl.mTransmission.mSwitchLatency = 0.02;
  ctrl.mTransmission.mClutchStrength = 24.0;

  ctrl.mDifferentials.clear();
  const front = new Jolt.VehicleDifferentialSettings();
  front.mLeftWheel = WHEEL_FL; front.mRightWheel = WHEEL_FR;
  front.mDifferentialRatio = TRUCK.diffRatio;
  front.mLeftRightSplit = 0.5; front.mLimitedSlipRatio = 1.5; front.mEngineTorqueRatio = 0.5;
  ctrl.mDifferentials.push_back(front);
  const rear = new Jolt.VehicleDifferentialSettings();
  rear.mLeftWheel = WHEEL_BL; rear.mRightWheel = WHEEL_BR;
  rear.mDifferentialRatio = TRUCK.diffRatio;
  rear.mLeftRightSplit = 0.5; rear.mLimitedSlipRatio = 1.5; rear.mEngineTorqueRatio = 0.5;
  ctrl.mDifferentials.push_back(rear);
  ctrl.mDifferentialLimitedSlipRatio = 1.6;

  vehicle.mController = ctrl;

  vehicle.mAntiRollBars.clear();
  const barF = new Jolt.VehicleAntiRollBar();
  barF.mLeftWheel = WHEEL_FL; barF.mRightWheel = WHEEL_FR; barF.mStiffness = 11000;
  const barR = new Jolt.VehicleAntiRollBar();
  barR.mLeftWheel = WHEEL_BL; barR.mRightWheel = WHEEL_BR; barR.mStiffness = 8000;
  vehicle.mAntiRollBars.push_back(barF);
  vehicle.mAntiRollBars.push_back(barR);

  const constraint = new Jolt.VehicleConstraint(body, vehicle);
  constraint.SetVehicleCollisionTester(new Jolt.VehicleCollisionTesterCastCylinder(LAYER_MOVING, 0.05));
  system.AddConstraint(constraint);
  // The JS binding needs the constraint registered as a physics step listener explicitly.
  const stepListener = new Jolt.VehicleConstraintStepListener(constraint);
  system.AddStepListener(stepListener);
  const controller = Jolt.castObject(constraint.GetController(), Jolt.WheeledVehicleController);

  const wheelRight = new Jolt.Vec3(1, 0, 0);
  const wheelUp = new Jolt.Vec3(0, 1, 0);
  const wheelWorlds = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const pAxleF = new THREE.Vector3();
  const pAxleR = new THREE.Vector3();
  const pFrameA = new THREE.Vector3();
  const pFrameB = new THREE.Vector3();

  const truck: Truck = {
    root, body, constraint, controller,
    prevPos: new THREE.Vector3(), currPos: new THREE.Vector3(),
    prevQuat: new THREE.Quaternion(), currQuat: new THREE.Quaternion(),
    steerMode: 'FWD' as SteerMode,
    wheelWorlds,

    setSteerMode(m: SteerMode) {
      truck.steerMode = m;
      const rearAngle = m === 'FWD' ? 0 : (m === '4WS' ? -TRUCK.rearSteer : TRUCK.rearSteer);
      for (const wi of [WHEEL_BL, WHEEL_BR]) wheelSettings[wi].mMaxSteerAngle = rearAngle;
    },

    drive(forward, right, brake, handbrake) {
      controller.SetDriverInput(forward, right, brake, handbrake);
    },

    updateWheels() {
      for (let i = 0; i < 4; i++) {
        const t = constraint.GetWheelLocalTransform(i, wheelRight, wheelUp);
        const tr = t.GetTranslation();
        const q = t.GetRotation().GetQuaternion();
        wheelGroups[i].position.set(tr.GetX(), tr.GetY(), tr.GetZ());
        wheelGroups[i].quaternion.set(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
      }

      for (let i = 0; i < 4; i++) {
        wheelWorlds[i].copy(wheelGroups[i].position).applyQuaternion(root.quaternion).add(root.position);
      }

      // axle tubes follow the average wheel position of each end
      pAxleF.copy(wheelGroups[0].position).add(wheelGroups[1].position).multiplyScalar(0.5);
      pAxleR.copy(wheelGroups[2].position).add(wheelGroups[3].position).multiplyScalar(0.5);
      for (let end = 0; end < 2; end++) {
        const a = wheelGroups[end * 2], b = wheelGroups[end * 2 + 1];
        const c = end === 0 ? pAxleF : pAxleR;
        axles[end].position.copy(c);
        axles[end].rotation.z = Math.atan2(b.position.y - a.position.y, TRUCK.track);
      }
      // coilover springs: frame rail -> wheel hub, stretched to live length
      for (let i = 0; i < 4; i++) {
        const w = wheelGroups[i].position;
        const side = i % 2 === 0 ? 1 : -1;
        pFrameA.set(side * 0.43, 1.62 - O, w.z * 0.94);
        pFrameB.set(w.x - side * 0.38, w.y + 0.32, w.z);
        aim(springs[i], pFrameA, pFrameB, springLen);
      }
      // 4-link bars
      for (let end = 0; end < 2; end++) {
        const c = end === 0 ? pAxleF : pAxleR;
        const dir = end === 0 ? 1 : -1;
        let li = 0;
        for (const side of [1, -1]) {
          for (const up of [1, 0]) {
            pFrameA.set(side * 0.42, 1.52 - O + (up ? 0.10 : -0.06), c.z - dir * 0.95);
            pFrameB.set(side * 0.46, c.y + (up ? 0.16 : -0.12), c.z - dir * 0.12);
            aim(links[end][li], pFrameA, pFrameB, linkLen);
            li++;
          }
        }
      }
      // driveshafts from the transfer case to each axle
      pFrameA.set(0, 1.42 - O, 0.12);
      aim(shafts[0], pFrameA, pAxleF, 1.0);
      aim(shafts[1], pFrameA, pAxleR, 1.0);
    },

    telemetry(): TruckTelemetry {
      const v = body.GetLinearVelocity();
      const speed = Math.hypot(v.GetX(), v.GetY(), v.GetZ());
      const eng = controller.GetEngine();
      const trans = controller.GetTransmission();
      const suspIn: number[] = [];
      const contact: boolean[] = [];
      const slip: number[] = [];
      for (let i = 0; i < 4; i++) {
        const w = constraint.GetWheel(i);
        suspIn.push((w.GetSuspensionLength() / 0.0254));
        contact.push(w.HasContact());
        slip.push(Math.abs(w.mLongitudinalSlip ?? 0) + Math.abs(w.mLateralSlip ?? 0));
      }
      return {
        speedMph: speed * 2.23694,
        rpm: eng.GetCurrentRPM(),
        gear: trans.GetCurrentGear(),
        suspIn, contact, airTime: 0, wheelSlip: slip,
      };
    },
  };

  truck.prevPos.copy(root.position);
  truck.setSteerMode('FWD');
  return truck;
}

// ---------------------------------------------------------------- helpers ----

export function readBodyTransform(truck: Truck): void {
  const p = truck.body.GetPosition();
  const q = truck.body.GetRotation();
  truck.currPos.set(p.GetX(), p.GetY(), p.GetZ());
  truck.currQuat.set(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
}

export function applyInterpolatedTransform(truck: Truck, alpha: number): void {
  truck.root.position.lerpVectors(truck.prevPos, truck.currPos, alpha);
  truck.root.quaternion.slerpQuaternions(truck.prevQuat, truck.currQuat, alpha);
}

export function latchPrevTransform(truck: Truck): void {
  truck.prevPos.copy(truck.currPos);
  truck.prevQuat.copy(truck.currQuat);
}
