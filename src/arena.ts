import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { ConvexGeometry } from 'three/examples/jsm/geometries/ConvexGeometry.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_NON_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';
import { buildDirt, Dirt } from './ruts';
import { buildCars, Cars, CarModel, CarSpot } from './crush';

export const FIELD = { x: 30, z: 18 };   // dirt floor half extents (60 x 36 m)
const APRON = 4.5;                        // concrete strip between dirt and the front wall

// stadium bowl
const BOWL = { a: 34.5, b: 22.5, n: 4, rows: 26, rise: 0.84, run: 0.98, y0: 1.55, seg: 112 };

// ------------------------------------------------------------------ physics ----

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

// ------------------------------------------------------------------ terrain ----

// Ramp profile shaping. The wedge used to be pow(sin(t*pi/2), 1.35) * pow(cos(u*pi/2), 0.55).
// The 0.55 side exponent is what stopped the truck: its flank slope reaches ~89 deg at the
// rim, and the convex hull (built from the sampled grid nodes) could only close onto the
// ground through a 67-69 deg skirt along both long sides - a wall. Both exponents are now
// 1.0: one concave arc whose flanks reach the floor at a finite slope (42 deg worst case on
// the launch ramp, 31-36 deg on the others) with the rim within 2-4 cm of the floor, so the
// hull closes on a 42-46 deg skirt instead of a wall. Raise WEDGE_SIDE_POW to 1.2-1.3 if the
// flanks still feel steep: that rounds the rim to ~0 deg and drops the skirt to ~30 deg.
const WEDGE_ALONG_POW = 1.0;   // rise: sin(t*pi/2)   -> uniform climb, slope 0 at the lip
const WEDGE_SIDE_POW = 1.0;    // flanks: cos(u*pi/2) -> slope to the ground, no cliff
const MOUND_POW = 1.6;         // domes are 360-degree climbable already (max ~35 deg)

/** Smooth dirt ramp: subdivided grid with a rounded profile, blended into the floor at its edges. */
function dirtRamp(scene: THREE.Scene, ctx: PhysicsCtx, mat: THREE.Material,
  cx: number, cz: number, len: number, wid: number, height: number, yaw = 0, type: 'wedge' | 'mound' = 'wedge') {
  const NX = 26, NZ = 26;
  const geo = new THREE.PlaneGeometry(wid, len, NX, NZ);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const pts: THREE.Vector3[] = [];
  const colors: number[] = [];

  for (let i = 0; i < pos.count; i++) {
    const lx = pos.getX(i);           // across (width)
    const lz = pos.getY(i);           // along (length)
    const u = lx / (wid / 2);         // -1..1
    let h: number;
    if (type === 'wedge') {
      const t = THREE.MathUtils.clamp((lz + len / 2) / len, 0, 1);   // 0 at the foot, 1 at the lip
      const prof = Math.pow(Math.sin((t * Math.PI) / 2), WEDGE_ALONG_POW);
      const cross = Math.cos(THREE.MathUtils.clamp(u, -1, 1) * Math.PI / 2);
      h = height * prof * Math.pow(Math.max(0, cross), WEDGE_SIDE_POW);
    } else {
      const r = Math.hypot(lx / (wid / 2), lz / (len / 2));
      const prof = Math.pow(Math.cos(THREE.MathUtils.clamp(r, 0, 1) * Math.PI / 2), MOUND_POW);
      h = height * prof;
    }
    // lumpy dirt noise so it does not read as a plastic wedge
    h += Math.sin(lx * 1.7 + cz) * 0.05 + Math.cos(lz * 2.3 + cx) * 0.04 + Math.sin((lx + lz) * 0.9) * 0.03;
    if (h < 0.02) h = -0.07;          // dip the rim under the floor so there is no seam
    const wx = cx + lx * cos + lz * sin;
    const wz = cz - lx * sin + lz * cos;
    pos.setXYZ(i, wx, h, wz);
    if (h > 0.05) pts.push(new THREE.Vector3(wx, h * 0.93, wz));
    // shade: crests lighter/dustier, feet darker
    const k = THREE.MathUtils.clamp(h / height, 0, 1);
    const shade = 0.72 + k * 0.42;
    colors.push(shade, shade * 0.99, shade * 0.97);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

  const hw = wid / 2, hl = len / 2;
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const lx = sx * hw, lz = sz * hl;
    pts.push(new THREE.Vector3(cx + lx * cos + lz * sin, -0.05, cz - lx * sin + lz * cos));
  }

  geo.computeVertexNormals();
  // the displaced grid inherits PlaneGeometry's winding, which can end up facing the floor
  {
    const nrm = geo.attributes.normal as THREE.BufferAttribute;
    let sumY = 0;
    for (let i = 0; i < nrm.count; i++) sumY += nrm.getY(i);
    if (sumY < 0) {
      const idx = geo.index!;
      const arr = idx.array as Uint16Array | Uint32Array;
      for (let i = 0; i < arr.length; i += 3) {
        const t = arr[i + 1]; arr[i + 1] = arr[i + 2]; arr[i + 2] = t;
      }
      idx.needsUpdate = true;
      geo.computeVertexNormals();
    }
  }
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true; mesh.receiveShadow = true;
  scene.add(mesh);

  const Jolt = ctx.Jolt;
  const settings = new Jolt.ConvexHullShapeSettings();
  settings.mMaxConvexRadius = 0.06;
  for (const p of pts) settings.mPoints.push_back(new Jolt.Vec3(p.x, p.y, p.z));
  const shape = settings.Create().Get();
  const bcs = new Jolt.BodyCreationSettings(shape, new Jolt.RVec3(0, 0, 0), Jolt.Quat.prototype.sIdentity(),
    Jolt.EMotionType_Static, LAYER_NON_MOVING);
  const body = ctx.bodyInterface.CreateBody(bcs);
  ctx.bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
  return { mesh, body };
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

function buildStadium(scene: THREE.Scene, mats: Materials) {
  // ---- apron ----
  const apron = new THREE.Mesh(
    new THREE.PlaneGeometry((FIELD.x + APRON) * 2 + 0.5, (FIELD.z + APRON) * 2 + 0.5), mats.concrete);
  apron.rotation.x = -Math.PI / 2;
  apron.position.y = -0.02;
  apron.receiveShadow = true;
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
  const { count: crowdCount, inst: crowdInst } = buildCrowd(scene, mats, 1.15);

  // ---- upper deck (textured ring) + suite band ----
  const sTop = BOWL.rows * BOWL.run;
  const yTop = BOWL.y0 + BOWL.rows * BOWL.rise;
  scene.add(new THREE.Mesh(ringRiser(sTop + 0.2, yTop, yTop + 9), mats.crowd));
  scene.add(new THREE.Mesh(ringRiser(sTop + 0.1, yTop - 2.0, yTop - 0.5, 0.1), mats.suiteGlow));

  // ---- roof ring + trusses ----
  const roofDeck = new THREE.Mesh(mergeGeometries([ringStrip(sTop + 0.2, sTop + 27, yTop + 11)], false)!, mats.roofMat);
  scene.add(roofDeck);
  const soffit = new THREE.Mesh(mergeGeometries([ringStrip(sTop + 0.2, sTop + 27, yTop + 9.6)], false)!, mats.roofMat);
  scene.add(soffit);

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
  scene.add(new THREE.Mesh(mergeGeometries(trussGeos, false)!, mats.trussMat));

  // ---- canopy lighting: warm LED strips around the roof fascia and soffit ring ----
  for (const [sOff, yOff, thick] of [[sTop + 0.4, yTop + 9.4, 0.55], [sTop + 8, yTop + 9.45, 0.4]] as [number, number, number][]) {
    const strip = new THREE.Mesh(ringRiser(sOff, yTop + yOff, yTop + yOff + thick, 0.02), mats.canopyLed);
    scene.add(strip);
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
  scene.add(boardFrame);
  const hanger = new THREE.Mesh(new THREE.BoxGeometry(1.2, 6.5, 1.2), mats.trussMat);
  hanger.position.y = yTop + 10.6;
  scene.add(hanger);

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

export interface Arena {
  ready: Promise<void>;
  dirt: Dirt;
  cars: Cars;
  crowdCount: number;
  crowdInstances: THREE.InstancedMesh[];
}

export function createArena(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials, carModels: CarModel[] = []): Arena {
  // ---------- dirt floor + apron ground collider ----------
  staticBox(ctx, 0, -0.5, 0, FIELD.x + APRON + 1, 0.5, FIELD.z + APRON + 1);
  const dirt = buildDirt(scene, mats, FIELD.x, FIELD.z);

  // invisible boundary walls
  const bx = FIELD.x + APRON, bz = FIELD.z + APRON;
  staticBox(ctx, bx + 0.6, 4, 0, 0.6, 5, bz + 22);
  staticBox(ctx, -(bx + 0.6), 4, 0, 0.6, 5, bz + 22);
  staticBox(ctx, 0, 4, bz + 0.6, bx + 1, 5, 0.6);
  staticBox(ctx, 0, 4, -(bz + 0.6), bx + 1, 5, 0.6);

  const crowd = buildStadium(scene, mats);

  // ---------- lights ----------
  const key = new THREE.DirectionalLight(0xfff1dc, 2.7);
  key.position.set(16, 52, 24);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.camera.left = -34; key.shadow.camera.right = 34;
  key.shadow.camera.top = 30; key.shadow.camera.bottom = -30;
  key.shadow.camera.near = 1; key.shadow.camera.far = 130;
  key.shadow.bias = -0.0009;
  key.shadow.normalBias = 0.05;
  key.shadow.radius = 3;
  scene.add(key);

  scene.add(new THREE.HemisphereLight(0x2b3b5c, 0x241a12, 0.36));

  const floods: [number, number, number][] = [[-26, 30, -16], [26, 30, -16], [-26, 30, 16], [26, 30, 16]];
  for (const [fx, fy, fz] of floods) {
    const sp = new THREE.SpotLight(0xffe9c8, 1500, 80, 0.62, 0.75, 1.5);
    sp.position.set(fx, fy, fz);
    sp.target.position.set(fx * 0.25, 0, fz * 0.25);
    scene.add(sp, sp.target);
  }
  const rim = new THREE.SpotLight(0x9db8ff, 700, 90, 0.7, 0.9, 1.6);
  rim.position.set(0, 34, -22);
  rim.target.position.set(0, 0, 6);
  scene.add(rim, rim.target);

  // ---------- dirt features ----------
  // Double-jump line (runs along +X): launch x -24..-14 -> landing x -9.75..-1.25 ->
  // transition x 9..15 -> the school bus. Footprints: launch/landing z -4.1..4.1,
  // transition z -5.7..-1.3. The transition sits at z -3.5 rather than z -2 because the
  // tabletop rim at (9.5, 2.5) reaches z -0.7 and the rollers line is at z -9: z -3.5 is
  // the only band with clearance to both (0.6 m each way, 1.75 m to the bus).
  const rampMat = mats.rampDirt;
  dirtRamp(scene, ctx, rampMat, -19, 0, 10, 8.2, 2.35, Math.PI / 2, 'wedge');       // launch, rises toward +X
  dirtRamp(scene, ctx, rampMat, -5.5, 0, 8.5, 8.2, 1.55, -Math.PI / 2, 'wedge');    // landing, falls away toward +X
  dirtRamp(scene, ctx, rampMat, 12, -3.5, 6.0, 4.4, 1.0, Math.PI / 2, 'wedge');     // transition for the second jump
  for (let i = 0; i < 3; i++) dirtRamp(scene, ctx, rampMat, 8 + i * 6.5, -9, 5.4, 5.4, 1.05, 0, 'mound');
  dirtRamp(scene, ctx, rampMat, 16, 7.5, 8.6, 8.6, 1.85, 0, 'mound');
  // the corner kickers are domes, not wedges: a wedge's lip is a 1.15-1.25 m vertical face
  // facing the approach, which is exactly what stopped the truck dead. A dome is climbable
  // from every direction (~29 deg max slope) and still throws the truck off its crest.
  dirtRamp(scene, ctx, rampMat, -22, -11.5, 8, 6.6, 1.25, 0.4, 'mound');
  dirtRamp(scene, ctx, rampMat, 9.5, 2.5, 6.4, 6.4, 1.35, 0, 'mound');      // tabletop between the rollers
  dirtRamp(scene, ctx, rampMat, -8.0, -10.5, 7.5, 6.0, 1.15, 1.15, 'mound'); // angled kicker off the south lane

  // ---------- crush cars ----------
  // models: 0 taxi, 1 police, 2 bus, 3 fire truck
  // Footprints as normalised by loadCarModels: taxi 5.2x2.1, police 5.15x1.9,
  // bus 10.5x3.1, firetruck 8.5x2.8. Lanes that must stay drivable: the double-jump
  // line (z -6..+1, x -24..30), the roller line (z -12..-6, rollers at x 8/14.5/21),
  // the north crush row (z 7) and the south corridor (z -18..-12).
  const carLayout: CarSpot[] = [
    // north row: was z 6.5, where the car tails poked 0.2 m into the landing ramp
    // footprint (z -4.1..4.1). z 7.0 leaves 0.3 m of clear dirt in front of the skirt.
    [-9.0, 7.0, 0, 0, 0], [-6.4, 7.0, 0, 0, 1], [-1.2, 7.0, 0, 0, 0], [1.6, 7.0, 0, 0, 1],
    // wreck pile: shifted +2 m east so the row's last car (police at x 1.6) is no longer
    // buried 0.9-1.2 m inside it. The members' overlap with each other is deliberate.
    [4.6, 10.8, 0.05, 0, 0], [4.9, 10.4, 0.35, 0, 1], [7.6, 10.9, -0.1, 0, 1], [7.2, 10.3, -0.45, 0, 0],
    // school bus: was x 19.5, spanning x 14.25..24.75 across z -3.74..-0.66 - it sat right
    // in the double-jump lane and swallowed the transition ramp's mouth. At x 22 it is
    // 1.75 m clear of the lip and becomes the second jump's target instead.
    [22.0, -2.2, Math.PI / 2, 0, 2], [-16.5, 10.4, Math.PI / 2, 0, 3],
    // loose wrecks: the one at (21, -8) was in the roller line and clipped the roller at
    // (21, -9) by 0.3 m, so it moved to the empty north-east pocket (2.25 m off the centre
    // mound, 2.1 m off the searchlight prop). The south-west wreck is 1.5 m clear of the
    // south kicker where it already stands.
    [-13, -7.5, 0.6, 0, 0], [22.0, 12.0, -0.7, 0, 1],
  ];
  const cars = buildCars(scene, ctx, mats, carLayout, carModels);

  // ---------- props ----------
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
      place('./assets/models/prop-barricade/barricade.glb', -8.0, 0, 17.6, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', -4.4, 0, 17.6, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', 4.4, 0, 17.6, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', 8.0, 0, 17.6, 1, 0),
      place('./assets/models/prop-cones/cones.glb', -16, 0, 15.2, 1.2, 0.4),
      place('./assets/models/prop-cones/cones.glb', 16, 0, 15.0, 1.2, -0.5),
      place('./assets/models/prop-cones/cones.glb', 24.5, 0, -10.0, 1.2, 1.2),
      place('./assets/models/prop-cones/cones.glb', 0, 0, 16.4, 1.1, 0.1),
      place('./assets/models/prop-cones/cones.glb', -20, 0, -16.4, 1.1, 2.4),
      place('./assets/models/prop-barricade/barricade.glb', -14.0, 0, 17.6, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', 14.0, 0, 17.6, 1, 0),
      place('./assets/models/prop-barricade/barricade.glb', 0.0, 0, -17.4, 1, Math.PI),
      place('./assets/models/prop-barricade/barricade.glb', 4.0, 0, -17.4, 1, Math.PI),
    ]);
  })();

  return { ready, dirt, cars, crowdCount: crowd.count, crowdInstances: [crowd.inst] };
}
