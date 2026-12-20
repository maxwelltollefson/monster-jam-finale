import * as THREE from 'three';
import { ConvexGeometry } from 'three/examples/jsm/geometries/ConvexGeometry.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_NON_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';
import { buildDirt, Dirt } from './ruts';
import { buildCars, Cars, CarModel, CarSpot } from './crush';

export const FIELD = { x: 30, z: 18 }; // half extents of the dirt floor (60 x 36 m)
const APRON = 7;                        // concrete surround width
const STAND_DEPTH = 17;
const STAND_HEIGHT = 19;

function staticBox(ctx: PhysicsCtx, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, quat?: any) {
  const { Jolt, bodyInterface } = ctx;
  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), 0.04, null);
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(cx, cy, cz), quat ?? Jolt.Quat.prototype.sIdentity(),
    Jolt.EMotionType_Static, LAYER_NON_MOVING,
  );
  const body = bodyInterface.CreateBody(bcs);
  bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
  return body;
}

function addConvex(ctx: PhysicsCtx, pts: THREE.Vector3[], mat: THREE.Material, scene: THREE.Scene) {
  const { Jolt, bodyInterface } = ctx;
  const geo = new ConvexGeometry(pts);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true; mesh.receiveShadow = true;
  scene.add(mesh);

  const settings = new Jolt.ConvexHullShapeSettings();
  settings.mMaxConvexRadius = 0.05;
  for (const p of pts) settings.mPoints.push_back(new Jolt.Vec3(p.x, p.y, p.z));
  const shape = settings.Create().Get();
  const bcs = new Jolt.BodyCreationSettings(shape, new Jolt.RVec3(0, 0, 0), Jolt.Quat.prototype.sIdentity(),
    Jolt.EMotionType_Static, LAYER_NON_MOVING);
  const body = bodyInterface.CreateBody(bcs);
  bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
  return { mesh, body };
}

/** Dirt ramp / mound built from a footprint rectangle and a peak height. */
function dirtRamp(scene: THREE.Scene, ctx: PhysicsCtx, mat: THREE.Material,
  cx: number, cz: number, len: number, wid: number, height: number, yaw = 0, type: 'wedge' | 'mound' = 'wedge') {
  const pts: THREE.Vector3[] = [];
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const tf = (x: number, y: number, z: number) =>
    new THREE.Vector3(cx + x * cos + z * sin, y, cz - x * sin + z * cos);

  if (type === 'wedge') {
    const hw = wid / 2, hl = len / 2;
    pts.push(tf(-hw, -0.4, -hl), tf(hw, -0.4, -hl));
    pts.push(tf(hw, height, hl), tf(-hw, height, hl)); // high edge
    pts.push(tf(-hw, -0.35, hl - 0.5), tf(hw, -0.35, hl - 0.5));
  } else {
    const R = len / 2, rw = wid / 2;
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      pts.push(tf(Math.cos(a) * rw, -0.3, Math.sin(a) * R));
    }
    pts.push(tf(0, height, 0));
    pts.push(tf(0, height * 0.6, R * 0.45), tf(0, height * 0.6, -R * 0.45));
    pts.push(tf(rw * 0.45, height * 0.6, 0), tf(-rw * 0.45, height * 0.6, 0));
  }
  return addConvex(ctx, pts, mat, scene);
}

/** Crush sedan (static for now; crush physics arrives with the damage module). */
function makeCrushCar(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  x: number, y: number, z: number, yaw: number, color: THREE.Color) {
  const g = new THREE.Group();
  const bodyMat = mats.carBody.clone();
  bodyMat.color = color;
  const lower = new THREE.Mesh(new THREE.BoxGeometry(4.55, 0.72, 1.86), bodyMat);
  lower.position.y = 0.72 + y;
  lower.castShadow = true; lower.receiveShadow = true;
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.15, 0.62, 1.66), bodyMat);
  cabin.position.set(-0.18, 1.39 + y, 0);
  cabin.castShadow = true;
  const glass = new THREE.Mesh(new THREE.BoxGeometry(2.19, 0.46, 1.68), mats.carGlass);
  glass.position.set(-0.18, 1.42 + y, 0);
  // sloped windscreen + boot lid so the pile reads as cars, not bricks
  const wind = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.60, 1.62), mats.carGlass);
  wind.position.set(0.95, 1.30 + y, 0);
  wind.rotation.z = 0.62;
  const hood = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.16, 1.80), bodyMat);
  hood.position.set(1.62, 1.09 + y, 0);
  hood.rotation.z = -0.06;
  const boot = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.18, 1.80), bodyMat);
  boot.position.set(-1.72, 1.10 + y, 0);
  g.add(lower, cabin, glass, wind, hood, boot);
  const wg = new THREE.CylinderGeometry(0.33, 0.33, 0.24, 14);
  wg.rotateX(Math.PI / 2);
  for (const [wx, wz] of [[1.45, 0.88], [1.45, -0.88], [-1.45, 0.88], [-1.45, -0.88]]) {
    const w = new THREE.Mesh(wg, mats.rubber);
    w.position.set(wx, 0.33 + y, wz);
    g.add(w);
  }
  g.position.set(x, 0, z);
  g.rotation.y = yaw;
  scene.add(g);

  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  const Jolt = ctx.Jolt;
  const jq = new Jolt.Quat(q.x, q.y, q.z, q.w);
  staticBox(ctx, x, 0.72 + y, z, 2.28, 0.36, 0.93, jq);
  staticBox(ctx, x, 1.40 + y, z, 1.18, 0.33, 0.85, jq);
  return g;
}

/** Single stadium stand: sloped crowd seating facing the field. */
function standSide(scene: THREE.Scene, mats: Materials, L: number) {
  const g = new THREE.Group();
  const hw = L / 2;

  // crowd seating plane (faces -Z, i.e. toward the field)
  // winding chosen so the seating faces the field (-Z locally)
  const pos = new Float32Array([
    -hw, 1.4, 0, hw, STAND_HEIGHT, STAND_DEPTH, hw, 1.4, 0,
    -hw, 1.4, 0, -hw, STAND_HEIGHT, STAND_DEPTH, hw, STAND_HEIGHT, STAND_DEPTH,
  ]);
  const reps = Math.max(1, Math.round(L / 11));
  const uv = new Float32Array([
    0, 0, reps, 2.4, reps, 0,
    0, 0, 0, 2.4, reps, 2.4,
  ]);
  const seatGeo = new THREE.BufferGeometry();
  seatGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  seatGeo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  seatGeo.computeVertexNormals();
  const seats = new THREE.Mesh(seatGeo, mats.crowd);
  seats.receiveShadow = false;
  g.add(seats);

  // front wall under the seating + railing
  const wall = new THREE.Mesh(new THREE.BoxGeometry(L, 1.4, 0.5), mats.concrete);
  wall.position.set(0, 0.7, -0.25);
  g.add(wall);

  // back wall
  const back = new THREE.Mesh(new THREE.BoxGeometry(L, STAND_HEIGHT + 6, 1.2), mats.paintDark);
  back.position.set(0, (STAND_HEIGHT + 6) / 2, STAND_DEPTH + 0.6);
  g.add(back);

  // LED ribbon on the front wall
  const ribbon = new THREE.Mesh(new THREE.PlaneGeometry(L, 1.05), mats.ledRibbon);
  ribbon.position.set(0, 0.75, -0.52);
  ribbon.rotation.y = Math.PI;
  g.add(ribbon);

  return g;
}

function buildStadium(scene: THREE.Scene, mats: Materials) {
  // concrete apron around the dirt
  const apron = new THREE.Mesh(
    new THREE.PlaneGeometry((FIELD.x + APRON) * 2 + 0.5, (FIELD.z + APRON) * 2 + 0.5), mats.concrete);
  apron.rotation.x = -Math.PI / 2;
  apron.position.y = -0.02;
  apron.receiveShadow = true;
  scene.add(apron);

  const sx = FIELD.x + APRON, sz = FIELD.z + APRON;

  // four stands
  const north = standSide(scene, mats, sx * 2 + 8);
  north.position.set(0, 0, sz);
  scene.add(north);
  const south = standSide(scene, mats, sx * 2 + 8);
  south.position.set(0, 0, -sz);
  south.rotation.y = Math.PI;
  scene.add(south);
  const east = standSide(scene, mats, sz * 2 + 8);
  east.position.set(sx, 0, 0);
  east.rotation.y = -Math.PI / 2;
  scene.add(east);
  const west = standSide(scene, mats, sz * 2 + 8);
  west.position.set(-sx, 0, 0);
  west.rotation.y = Math.PI / 2;
  scene.add(west);

  // roof: dark deck with trusses
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x0a0c10, roughness: 0.95, metalness: 0.25 });
  const roofY = STAND_HEIGHT + 7;
  const roof = new THREE.Mesh(new THREE.BoxGeometry((sx + STAND_DEPTH) * 2, 1.2, (sz + STAND_DEPTH) * 2), roofMat);
  roof.position.y = roofY;
  scene.add(roof);
  const trussMat = new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: 0.8, metalness: 0.5 });
  for (let i = -6; i <= 6; i++) {
    const truss = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.0, (sz + STAND_DEPTH) * 2), trussMat);
    truss.position.set(i * 9.2, roofY - 0.9, 0);
    scene.add(truss);
  }
  for (let i = -3; i <= 3; i++) {
    const truss = new THREE.Mesh(new THREE.BoxGeometry((sx + STAND_DEPTH) * 2, 0.9, 0.6), trussMat);
    truss.position.set(0, roofY - 0.8, i * 9.5);
    scene.add(truss);
  }

  // videoboard hanging at the south end
  const board = new THREE.Mesh(new THREE.BoxGeometry(18, 7.6, 0.5), mats.videoboard);
  board.position.set(0, roofY - 6.5, -(sz - 2));
  board.rotation.y = 0;
  scene.add(board);
  const boardBack = new THREE.Mesh(new THREE.BoxGeometry(18.6, 8.2, 0.3), trussMat);
  boardBack.position.set(0, roofY - 6.5, -(sz - 1.7));
  scene.add(boardBack);

  // floodlight banks + volumetric haze cones
  const lampMat = new THREE.MeshBasicMaterial({ color: 0xfff4de });
  const hazeMat = new THREE.MeshBasicMaterial({
    color: 0xffe9c4, transparent: true, opacity: 0.045, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const banks: [number, number][] = [[-26, -17], [26, -17], [-26, 17], [26, 17]];
  for (const [bx, bz] of banks) {
    const bank = new THREE.Group();
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 5; c++) {
        const lamp = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.22, 1.2), lampMat);
        lamp.position.set((c - 2) * 2.3, 0, (r - 0.5) * 1.5);
        bank.add(lamp);
      }
    }
    bank.position.set(bx, roofY - 1.8, bz);
    bank.lookAt(0, 1.5, 0);
    scene.add(bank);

    // fake light shaft
    const coneLen = 26;
    const cone = new THREE.Mesh(new THREE.ConeGeometry(9.5, coneLen, 20, 1, true), hazeMat);
    cone.position.set(bx * 0.86, roofY - 1.8 - coneLen / 2 + 1, bz * 0.86);
    scene.add(cone);

    const sp = new THREE.SpotLight(0xfff2dc, 2600, 95, 0.8, 0.6, 1.9);
    sp.position.set(bx, roofY - 1.8, bz);
    sp.target.position.set(bx * 0.15, 0, bz * 0.15);
    scene.add(sp, sp.target);
  }
}

export interface Arena {
  ready: Promise<void>;
  dirt: Dirt;
  cars: Cars;
}

export function createArena(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials, carModels: CarModel[] = []): Arena {
  // ---------- dirt floor + apron ground collider ----------
  staticBox(ctx, 0, -0.5, 0, FIELD.x + APRON, 0.5, FIELD.z + APRON);
  const dirt = buildDirt(scene, mats, FIELD.x, FIELD.z);

  // invisible boundary walls so the truck cannot leave the building
  const bx = FIELD.x + APRON, bz = FIELD.z + APRON;
  staticBox(ctx, bx + 0.6, 4, 0, 0.6, 5, bz + 1);
  staticBox(ctx, -(bx + 0.6), 4, 0, 0.6, 5, bz + 1);
  staticBox(ctx, 0, 4, bz + 0.6, bx + 1, 5, 0.6);
  staticBox(ctx, 0, 4, -(bz + 0.6), bx + 1, 5, 0.6);

  buildStadium(scene, mats);

  // ---------- lights ----------
  const key = new THREE.DirectionalLight(0xfff0d8, 1.95);
  key.position.set(18, 46, 22);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  const d = 30;
  key.shadow.camera.left = -d; key.shadow.camera.right = d;
  key.shadow.camera.top = d; key.shadow.camera.bottom = -d;
  key.shadow.camera.near = 1; key.shadow.camera.far = 120;
  key.shadow.bias = -0.0007;
  key.shadow.normalBias = 0.035;
  scene.add(key);

  const hemi = new THREE.HemisphereLight(0x2b3a58, 0x1a1410, 0.42);
  scene.add(new THREE.AmbientLight(0x33405c, 0.55));
  const fill = new THREE.DirectionalLight(0xbfd4ff, 0.55);
  fill.position.set(-16, 12, -20);
  scene.add(fill);
  scene.add(hemi);

  // ---------- dirt features ----------
  const rampMat = mats.rampDirt;
  dirtRamp(scene, ctx, rampMat, -19, 0, 9, 7.5, 2.1, Math.PI / 2, 'wedge');   // big launch ramp facing +X
  dirtRamp(scene, ctx, rampMat, -4, 0, 8, 7.5, 1.7, -Math.PI / 2, 'wedge');   // landing ramp
  for (let i = 0; i < 3; i++) {
    dirtRamp(scene, ctx, rampMat, 8 + i * 6.5, -8, 5.2, 5.2, 1.15, 0, 'mound');
  }
  dirtRamp(scene, ctx, rampMat, 16, 7, 7.5, 7.5, 1.9, 0, 'mound');            // centre step-up
  dirtRamp(scene, ctx, rampMat, -22, -11, 8, 6.5, 1.35, 0.4, 'wedge');        // side kicker

  // ---------- crush cars (dynamic, crushable) ----------
  // models: 0 taxi, 1 police, 2 bus, 3 fire truck
  const carLayout: CarSpot[] = [
    [-9.0, 6.5, 0, 0, 0], [-6.4, 6.5, 0, 0, 1], [-1.2, 6.5, 0, 0, 0], [1.6, 6.5, 0, 0, 1],
    // tight cluster of wrecks (physics stacks them when the truck hits them)
    [2.6, 10.8, 0.05, 0, 0], [2.9, 10.4, 0.35, 0, 1], [5.6, 10.9, -0.1, 0, 1], [5.2, 10.3, -0.45, 0, 0],
    // school bus across the east end, fire truck across the west
    [19.5, -2.2, Math.PI / 2, 0, 2], [-16.5, 10.4, Math.PI / 2, 0, 3],
    // loose wrecks
    [-13, -7.5, 0.6, 0, 0], [21.0, -8.0, -0.7, 0, 1],
  ];
  const cars = buildCars(scene, ctx, mats, carLayout, carModels);

  // ---------- photoreal props (Poly Haven CC0 scans) ----------
  const gltf = new GLTFLoader();
  const ready = (async () => {
    const place = (url: string, x: number, y: number, z: number, scale: number, yaw = 0) =>
      new Promise<void>((resolve) => {
        gltf.load(url, (g) => {
          const root = g.scene;
          root.traverse((o: any) => {
            if (o.isMesh) {
              o.castShadow = true; o.receiveShadow = true;
              const m = o.material as THREE.MeshStandardMaterial;
              if (m && m.map) m.map.anisotropy = 8;
            }
          });
          root.position.set(x, y, z);
          root.rotation.y = yaw;
          root.scale.setScalar(scale);
          scene.add(root);
          resolve();
        }, undefined, (e) => { console.warn('[props] failed', url, e); resolve(); });
      });

    await Promise.all([
      place('./assets/models/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf', -26, 0, 14, 1, 0.2),
      place('./assets/models/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf', -24.5, 0, 15.4, 1, 0.2),
      place('./assets/models/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf', 26.5, 0, -14.5, 1, -1.4),
      place('./assets/models/old_tyre/old_tyre_1k.gltf', -27.5, 0.02, -12, 0.65, 0.4),
      place('./assets/models/old_tyre/old_tyre_1k.gltf', -26.2, 0.02, -13.4, 0.65, 1.1),
      place('./assets/models/old_tyre/old_tyre_1k.gltf', 26.5, 0.02, -13.0, 0.65, 2.0),
      place('./assets/models/old_tyre/old_tyre_1k.gltf', 27.4, 0.02, -11.6, 0.65, 0.9),
      place('./assets/models/covered_car/covered_car_1k.gltf', -26.5, 0, 9.5, 1.15, 0.8),
      place('./assets/models/portable_searchlight/portable_searchlight_1k.gltf', 26.0, 0, 13.5, 1.1, -0.6),
      place('./assets/models/flood_lights/flood_lights_1k.gltf', -33.5, 0.6, 20.5, 1.6, 0.9),
      place('./assets/models/flood_lights/flood_lights_1k.gltf', 33.5, 0.6, 20.5, 1.6, -0.9),
      // downloaded track dressing (CC0 pack)
      place('./assets/models/prop-barricade/barricade.glb', -8.0, 0, 17.4, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', -4.4, 0, 17.4, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', 4.4, 0, 17.4, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', 8.0, 0, 17.4, 1, 0),
      place('./assets/models/prop-cones/cones.glb', -16, 0, 15.5, 1.2, 0.4),
      place('./assets/models/prop-cones/cones.glb', 16, 0, 15.0, 1.2, -0.5),
      place('./assets/models/prop-cones/cones.glb', 24, 0, -10.0, 1.2, 1.2),
    ]);
  })();

  return { ready, dirt, cars };
}
