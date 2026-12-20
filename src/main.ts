import * as THREE from 'three';
import { initPhysics, PhysicsCtx } from './physics';
import { loadMaterials, Materials } from './assets';
import { createArena } from './arena';
import {
  createTruck, TRUCK, Truck, SteerMode, readBodyTransform, applyInterpolatedTransform, latchPrevTransform,
} from './truck';
import { Inputs } from './inputs';

const FIXED_DT = 1 / 120;
const MAX_STEPS_PER_FRAME = 6;

const bootBar = document.getElementById('bootBar') as HTMLElement;
const bootTxt = document.getElementById('bootTxt') as HTMLElement;
const bootErr = document.getElementById('bootErr') as HTMLElement;

function progress(pct: number, label: string) {
  if (bootBar) bootBar.style.width = `${pct}%`;
  if (bootTxt) bootTxt.textContent = label;
}

async function main() {
  progress(8, 'starting engine…');
  const ctx: PhysicsCtx = await initPhysics();

  progress(24, 'loading textures…');
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.92;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  document.getElementById('app')!.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05070c);
  scene.fog = new THREE.FogExp2(0x0a0f1c, 0.0075);

  const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.2, 400);
  camera.position.set(0, 6, -16);

  const mats: Materials = await loadMaterials(renderer, scene);

  progress(52, 'building the stadium…');
  const arena = createArena(scene, ctx, mats);

  progress(72, 'rolling out Son-uva Digger…');
  const truck = createTruck(scene, ctx, mats);

  const inputs = new Inputs(document.body);
  let camMode: 'chase' | 'onboard' | 'free' = 'chase';
  const freeCam = { pos: new THREE.Vector3(8, 4, -18), look: new THREE.Vector3(0, 2, -14) };
  const steerModes: SteerMode[] = ['FWD', '4WS', 'CRAB'];
  let steerModeIdx = 0;

  inputs.onAction((a) => {
    if (a === 'camera') { camMode = camMode === 'chase' ? 'onboard' : 'chase'; }
    if (a === 'steerMode') {
      steerModeIdx = (steerModeIdx + 1) % steerModes.length;
      truck.setSteerMode(steerModes[steerModeIdx]);
      const el = document.getElementById('steerModeTxt');
      if (el) el.textContent = steerModes[steerModeIdx];
      const tel = document.getElementById('steerMode');
      if (tel) tel.textContent = `4WS: ${steerModes[steerModeIdx]}`;
    }
    if (a === 'reset') resetTruck();
  });

  function resetTruck() {
    const Jolt = ctx.Jolt;
    const bi = ctx.bodyInterface;
    const id = truck.body.GetID();
    const pos = new Jolt.RVec3(0, TRUCK.originHeight + 1.5, -14);
    if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, Jolt.Quat.prototype.sIdentity(), Jolt.EActivation_Activate);
    else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, Jolt.Quat.prototype.sIdentity(), Jolt.EActivation_Activate); }
    truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
    truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
    timer = 120; runStarted = false; airTime = 0; bestAir = 0;
  }

  await arena.ready.catch(() => undefined);
  progress(92, 'warming up the lights…');

  // ---------- run clock ----------
  let timer = 120;            // 2:00 freestyle clock
  let runStarted = false;
  let airTime = 0;
  let bestAir = 0;
  let acc = 0;
  let lastTime = performance.now();

  // ---------- chase camera state ----------
  const camPos = new THREE.Vector3(0, 6, -16);
  const camLook = new THREE.Vector3(0, 2, -6);
  const tmpV = new THREE.Vector3();
  const tmpF = new THREE.Vector3();

  function stepPhysics(dt: number) {
    latchPrevTransform(truck);
    const inp = inputs.sample(dt);
    inputs.lastSpeed = truck.telemetry().speedMph * 0.44704;
    truck.drive(inp.forward, inp.right, inp.brake, inp.handbrake);
    ctx.jolt.Step(dt, 1);
    readBodyTransform(truck);
  }

  function updateHud(tel: any, inp: any) {
    const spdEl = document.getElementById('spd'); if (spdEl) spdEl.textContent = tel.speedMph.toFixed(0);
    const rpmEl = document.getElementById('rpm'); if (rpmEl) rpmEl.textContent = tel.rpm.toFixed(0);
    const gearEl = document.getElementById('gear'); if (gearEl) gearEl.textContent = String(tel.gear);
    const bar = document.getElementById('rpmBar'); if (bar) bar.style.width = `${Math.min(100, (tel.rpm / TRUCK.maxRPM) * 100)}%`;
    const suspEl = document.getElementById('susp'); if (suspEl) {
      const avg = tel.suspIn.reduce((a: number, b: number) => a + b, 0) / 4;
      suspEl.textContent = avg.toFixed(1);
    }
    const airEl = document.getElementById('airT'); if (airEl) airEl.textContent = airTime.toFixed(1);
    const bestEl = document.getElementById('airBest'); if (bestEl) bestEl.textContent = bestAir.toFixed(1);
    const clk = document.getElementById('clockT'); if (clk) {
      const t = Math.max(0, timer);
      clk.textContent = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    }
  }

  function updateCamera(dt: number) {
    if (camMode === 'free') {
      camera.position.copy(freeCam.pos);
      camera.lookAt(freeCam.look);
      return;
    }
    const p = truck.root.position;
    tmpF.set(0, 0, 1).applyQuaternion(truck.root.quaternion);
    tmpF.y = 0;
    if (tmpF.lengthSq() < 1e-4) tmpF.set(0, 0, 1);
    tmpF.normalize();

    if (camMode === 'onboard') {
      tmpV.set(0, 1.28, 0.55).applyQuaternion(truck.root.quaternion).add(p);
      camera.position.copy(tmpV);
      camera.quaternion.copy(truck.root.quaternion);
      const flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
      camera.quaternion.multiply(flip);
      camera.rotation.x -= 0.06;
      return;
    }
    const dist = 13.4, height = 5.8;
    tmpV.copy(p).addScaledVector(tmpF, -dist);
    tmpV.y = p.y + height;
    const kPos = 1 - Math.exp(-dt * 3.2);
    camPos.lerp(tmpV, kPos);
    // look target: slightly ahead of the truck
    tmpV.copy(p).addScaledVector(tmpF, 4.0);
    tmpV.y = p.y + 2.0;
    camLook.lerp(tmpV, 1 - Math.exp(-dt * 6.5));
    camera.position.copy(camPos);
    camera.lookAt(camLook);
  }

  // ---------- main loop ----------
  let lastNow = performance.now();
  let frameCount = 0;

  function frame() {
    requestAnimationFrame(frame);
    const now = performance.now();
    const dt = Math.min((now - lastNow) / 1000, 0.05);
    lastNow = now;
    acc += dt;
    let steps = 0;
    while (acc >= FIXED_DT && steps < MAX_STEPS_PER_FRAME) {
      stepPhysics(FIXED_DT);
      acc -= FIXED_DT;
      steps++;
      if (steps === 1) {
        const tel = truck.telemetry();
        const inAir = !tel.contact.some((c: boolean) => c);
        if (inAir && tel.speedMph > 3) {
          airTime += FIXED_DT;
          bestAir = Math.max(bestAir, airTime);
        } else {
          airTime = 0;
        }
        if (runStarted && timer > 0) timer = Math.max(0, timer - FIXED_DT);
        if (!runStarted && Math.abs(tel.speedMph) > 2) runStarted = true;
      }
    }
    if (steps === 0) { /* sub-step frame, nothing to do */ }

    applyInterpolatedTransform(truck, acc / FIXED_DT);
    truck.updateWheels();
    updateCamera(dt);

    const tel = truck.telemetry();
    updateHud(tel, null);

    renderer.render(scene, camera);
    frameCount++;
  }

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // ---------- debug / verification handle ----------
  (window as any).__MJ = {
    THREE, scene, camera, renderer, ctx, truck, inputs,
    get frame() { return frameCount; },
    state() {
      const t = truck.telemetry();
      const p = truck.root.position;
      const q = truck.root.quaternion;
      const f = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      return {
        pos: { x: p.x, y: p.y, z: p.z },
        fwd: { x: f.x, y: f.y, z: f.z },
        speedMph: t.speedMph, rpm: t.rpm, gear: t.gear,
        suspIn: t.suspIn, contact: t.contact, steerMode: truck.steerMode,
        timer, airTime, bestAir, camMode,
      };
    },
    /** Run N fixed steps with a fixed input, synchronously (headless testing). */
    stepSim(n: number, input: { forward?: number; right?: number; brake?: number; handbrake?: number } = {}) {
      const inp = { forward: input.forward ?? 0, right: input.right ?? 0, brake: input.brake ?? 0, handbrake: input.handbrake ?? 0 };
      for (let i = 0; i < n; i++) {
        latchPrevTransform(truck);
        truck.drive(inp.forward, inp.right, inp.brake, inp.handbrake);
        ctx.jolt.Step(FIXED_DT, 1);
        readBodyTransform(truck);
      }
      applyInterpolatedTransform(truck, 1);
      truck.updateWheels();
      return this.state();
    },
    reset: resetTruck,
    /** Teleport the truck to a spot with a heading (degrees, 0 = +Z). */
    place(x: number, y: number, z: number, yawDeg = 0) {
      const Jolt = ctx.Jolt;
      const bi = ctx.bodyInterface;
      const id = truck.body.GetID();
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (yawDeg * Math.PI) / 180);
      const jq = new Jolt.Quat(q.x, q.y, q.z, q.w);
      const pos = new Jolt.RVec3(x, y, z);
      if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, jq, Jolt.EActivation_Activate);
      else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, jq, Jolt.EActivation_Activate); }
      truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
    },
    setSteerMode(m: SteerMode) {
      steerModeIdx = steerModes.indexOf(m);
      truck.setSteerMode(m);
    },
    setCamera(m: 'chase' | 'onboard' | 'free', p?: number[], l?: number[]) {
      camMode = m;
      if (p && l) { freeCam.pos.set(p[0], p[1], p[2]); freeCam.look.set(l[0], l[1], l[2]); }
    },
    press(key: string, down = true) { if (down) inputs.keys.add(key); else inputs.keys.delete(key); },
    keyAction(a: 'steerMode' | 'camera' | 'reset') { inputs['emit'](a); },
  };

  // PWA service worker (needs HTTPS or localhost; LAN http dev stays offline-free)
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('[sw]', e));
  }

  document.body.classList.add('ready');
  progress(100, 'ready');
  const hint = document.getElementById('hint');
  setTimeout(() => { if (hint) hint.style.opacity = '0.25'; }, 9000);

  frame();
}

main().catch((e) => {
  console.error(e);
  if (bootErr) bootErr.textContent = String(e && e.stack ? e.stack : e);
  if (bootTxt) bootTxt.textContent = 'failed to start';
});
