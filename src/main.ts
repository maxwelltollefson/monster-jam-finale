import * as THREE from 'three';
import { initPhysics, PhysicsCtx } from './physics';
import { loadMaterials, Materials } from './assets';
import { createArena } from './arena';
import { loadCarModels } from './crush';
import {
  createTruck, TRUCK, Truck, SteerMode, readBodyTransform, applyInterpolatedTransform, latchPrevTransform,
} from './truck';
import { Inputs } from './inputs';
import { Game, TruckSnapshot } from './game';
import { Ui } from './ui';
import { audio } from './audio';
import { Fireworks, Replay } from './fx';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { Dust } from './dust';

const FIXED_DT = 1 / 120;
const MAX_STEPS_PER_FRAME = 6;

/** Chase-camera tuning. */
const CAM_DIST = 12.4;
const CAM_HEIGHT = 4.9;
const CAM_LOOK_AHEAD = 4.6;
const CAM_LOOK_Y = 1.9;
const CAM_FOV_BASE = 58;
const CAM_FOV_SPEED_GAIN = 0.22;
const CAM_FOV_SPEED_CAP = 40; // mph
/** Landing shake: peak metres of jitter for a full-strength impact. */
const CAM_SHAKE_MAX = 0.16;
const CAM_SHAKE_DECAY = 7;

/** Knock-up dust budget: hot loops at 120 Hz must not flood the particle pool. */
const MAX_PUFFS_PER_STEP = 2;

/** Strength (0..1) of the most recent landing, consumed by the camera shake. */
let lastLandImpact = 0;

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
  // OutputPass does the tone mapping + sRGB encode now, so the exposure is applied there
  renderer.toneMappingExposure = 1.15;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  document.getElementById('app')!.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05070c);
  scene.fog = new THREE.FogExp2(0x191620, 0.0125);

  const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.2, 400);
  camera.position.set(0, 6, -16);

  // ---------- post-processing: render -> bloom -> tone map/sRGB -> SMAA ----------
  // Order matters: OutputPass performs the ACES tone map + sRGB encode, so bloom must run
  // on the linear HDR buffer before it, and SMAA anti-aliases the final display image.
  let composer: EffectComposer | null = null;
  let bloomPass: UnrealBloomPass | null = null;
  let smaaPass: SMAAPass | null = null;
  try {
    const vw = window.innerWidth, vh = window.innerHeight;
    const c = new EffectComposer(renderer);
    c.addPass(new RenderPass(scene, camera));
    bloomPass = new UnrealBloomPass(new THREE.Vector2(vw, vh), 0.26, 0.7, 0.9);
    c.addPass(bloomPass);
    c.addPass(new OutputPass());
    smaaPass = new SMAAPass();
    c.addPass(smaaPass);
    c.setPixelRatio(renderer.getPixelRatio());
    c.setSize(vw, vh); // forwards the size to every pass, bloom and SMAA included
    composer = c;
  } catch (e) {
    console.warn('[post] composer unavailable — rendering direct', e);
    composer = null;
    bloomPass = null;
    smaaPass = null;
  }

  /** Single render funnel: composer when available, plain forward render otherwise. */
  function render() {
    if (composer) composer.render();
    else renderer.render(scene, camera);
  }

  const mats: Materials = await loadMaterials(renderer, scene);
  const dust = new Dust(scene, mats.dustSprite);
  dust.setViewport(window.innerHeight, renderer.getPixelRatio());

  progress(46, 'loading wreck models…');
  const carModels = await loadCarModels([
    './assets/models/crush-taxi/taxi.glb',
    './assets/models/crush-police/police.glb',
    './assets/models/crush-bus/bus.glb',
    './assets/models/crush-firetruck/firetruck.glb',
  ]);

  progress(56, 'building the stadium…');
  const arena = createArena(scene, ctx, mats, carModels);

  progress(72, 'rolling out Son-uva Digger…');
  const truck = createTruck(scene, ctx, mats);
  const fireworks = new Fireworks(scene);
  const replay = new Replay(16, 120);
  let prevAirborne = false;
  let prevYVel = 0;

  const inputs = new Inputs(document.body);
  window.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() === 'v') replay.start(10);
  });
  const game = new Game();
  const ui = new Ui({
    onStart: (drivers: string[], practice: boolean) => { audio.start(); audio.resume(); resetTruck(); game.beginEvent(drivers, practice); },
    onNext: () => { resetTruck(); if (!game.nextDriver()) { ui.showMenu(true); } },
    onMenu: () => { resetTruck(); game.phase = 'menu'; game.stats = game.stats; ui.showMenu(true); },
  });
  game.onChange = () => {
    if (game.phase === 'ended' && game.lastResult) {
      audio.cheer(0.085, 2.2);
      const cols = [new THREE.Color(0xff3ba8), new THREE.Color(0x9a55ff), new THREE.Color(0xffd400), new THREE.Color(0x49b8ff)];
      for (let i = 0; i < 4; i++) {
        setTimeout(() => fireworks.burst(-14 + i * 10, 26 + Math.random() * 8, -6 + Math.random() * 12, cols[i % cols.length], 240, 17), i * 320);
      }
      ui.showScorecard(game.lastResult, game.currentIdx >= game.drivers.length - 1, game.practice);
    }
  };
  ui.showMenu(true);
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
  }

  await arena.ready.catch(() => undefined);
  progress(92, 'warming up the lights…');

  // ---------- run clock is owned by the Game object ----------
  let acc = 0;
  let lastTime = performance.now();

  // ---------- chase camera state ----------
  const camPos = new THREE.Vector3(0, 6, -16);
  const camLook = new THREE.Vector3(0, 2, -6);
  const tmpV = new THREE.Vector3();
  const tmpF = new THREE.Vector3();
  /** Decaying landing-impact shake (1 = as hard as it gets), driven from afterStep. */
  let camShake = 0;
  /** Smoothed speed-driven field of view. */
  let camFov = camera.fov;

  const _up = new THREE.Vector3();
  const _fwd = new THREE.Vector3();

  const _q = new THREE.Quaternion();
  const _bp = new THREE.Vector3();
  const _wp = new THREE.Vector3();

  function snapshot(): TruckSnapshot {
    const tel = truck.telemetry();
    const bp = truck.body.GetPosition();
    const bq = truck.body.GetRotation();
    _q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    _up.set(0, 1, 0).applyQuaternion(_q);
    _fwd.set(0, 0, 1).applyQuaternion(_q);
    const av = truck.body.GetAngularVelocity();
    const lv = truck.body.GetLinearVelocity();
    return {
      x: bp.GetX(), y: bp.GetY(), z: bp.GetZ(),
      upY: _up.y,
      pitch: Math.asin(Math.max(-1, Math.min(1, _fwd.y))),
      yawRate: av.GetX() * _up.x + av.GetY() * _up.y + av.GetZ() * _up.z,
      speedMph: tel.speedMph,
      yVel: lv.GetY(),
      contact: tel.contact,
      wheelTravelIn: tel.suspIn,
      grounded: tel.contact.some((c: boolean) => c),
    };
  }

  function stepPhysics(dt: number) {
    latchPrevTransform(truck);
    const inp = inputs.sample(dt);
    inputs.lastSpeed = truck.telemetry().speedMph * 0.44704;
    if (game.phase === 'running') {
      truck.drive(inp.forward, inp.right, inp.brake, inp.handbrake);
    } else {
      truck.drive(0, 0, 1, 1); // brakes held while the clock is not running
    }
    ctx.jolt.Step(dt, 1);
    readBodyTransform(truck);
    afterStep(dt);
  }

  /** Everything that reads the freshly stepped world: dirt ruts, crush cars, run rules. */
  function afterStep(dt: number) {
    const tel = truck.telemetry();
    const speedMps = tel.speedMph * 0.44704;
    const bp = truck.body.GetPosition();
    _bp.set(bp.GetX(), bp.GetY(), bp.GetZ());
    // refresh the body frame here: the wheel offsets below must use this step's rotation
    const bq = truck.body.GetRotation();
    _q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    const lv = truck.body.GetLinearVelocity();
    const vxT = lv.GetX();
    const vzT = lv.GetZ();
    let puffs = 0;
    // tire stamps: wheel x/z comes from the body transform + the fixed hub offsets
    for (let i = 0; i < 4; i++) {
      if (!tel.contact[i]) continue;
      const sx = i % 2 === 0 ? 1 : -1;
      const sz = i < 2 ? 1 : -1;
      _wp.set(sx * TRUCK.track * 0.5, -0.7, sz * TRUCK.wheelbase * 0.5).applyQuaternion(_q).add(_bp);
      const slip = tel.wheelSlip[i] ?? 0;
      const dig = 0.00022 + Math.min(0.0024, slip * 0.0010);
      arena.dirt.stamp(_wp.x, _wp.z, dig, 0.55);

      // roost: a contacting tire that is slipping or simply rolling fast throws dust
      if (puffs >= MAX_PUFFS_PER_STEP) continue;
      if (slip <= 0.15 && speedMps <= 4) continue;
      puffs++;
      const strength = Math.min(1, slip * 0.55 + (speedMps > 4 ? 0.2 : 0));
      const groundY = Math.max(0.05, _wp.y - TRUCK.wheelRadius);
      dust.emit(
        _wp.x + (Math.random() - 0.5) * 0.5,
        groundY + Math.random() * 0.25,
        _wp.z + (Math.random() - 0.5) * 0.5,
        vxT * 0.28 + (Math.random() - 0.5) * 1.8,
        0.55 + Math.random() * 1.2 + strength * 1.1,
        vzT * 0.28 + (Math.random() - 0.5) * 1.8,
        0.55 + Math.random() * 0.45 + strength * 0.35,
        0.7 + Math.random() * 0.7,
      );
    }
    const crushEvents = arena.cars.update(dt, _bp, speedMps);
    if (crushEvents > 0) game.noteObstacles(crushEvents);

    const snap = snapshot();
    // landing thump
    if (prevAirborne && snap.grounded) {
      const s = Math.min(1, Math.abs(prevYVel) / 11);
      if (s > 0.18) audio.impact(s);
      if (s > 0.04) {
        lastLandImpact = Math.max(lastLandImpact, s);
        camShake = Math.max(camShake, s); // camera kick, decays in updateCamera
        const n = Math.min(20, 12 + Math.round(8 * s));
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2 + Math.random() * 0.6;
          const r = 0.7 + Math.random() * 1.7;
          const out = 1.4 + Math.random() * 2.4 + s * 2.2;
          dust.emit(
            _bp.x + Math.cos(a) * r,
            Math.max(0.06, snap.y - TRUCK.originHeight + 0.1 + Math.random() * 0.35),
            _bp.z + Math.sin(a) * r,
            vxT * 0.35 + Math.cos(a) * out,
            0.9 + Math.random() * 1.8 + s * 1.6,
            vzT * 0.35 + Math.sin(a) * out,
            0.8 + Math.random() * 0.7 + s * 0.6,
            0.8 + Math.random() * 0.8,
          );
        }
      }
    }
    prevAirborne = !snap.grounded;
    prevYVel = snap.yVel;

    replay.push(_bp.x, _bp.y, _bp.z, _q.x, _q.y, _q.z, _q.w);
    game.update(dt, snap, resetTruck);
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
    const airEl = document.getElementById('airT'); if (airEl) airEl.textContent = game.stats.airTime.toFixed(1);
    const bestEl = document.getElementById('airBest'); if (bestEl) bestEl.textContent = game.stats.maxAir.toFixed(1);
    const clk = document.getElementById('clockT'); if (clk) {
      const t = Math.max(0, game.timer);
      clk.textContent = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    }
  }

  let menuAngle = 0;

  /** Ease the lens home when the chase cam is not driving it. */
  function relaxFov(dt: number) {
    camFov += (62 - camFov) * (1 - Math.exp(-dt * 4));
    if (Math.abs(camera.fov - camFov) > 0.01) { camera.fov = camFov; camera.updateProjectionMatrix(); }
  }

  function updateCamera(dt: number) {
    if (game.phase === 'menu') {
      // slow beauty orbit behind the event menu
      menuAngle += dt * 0.16;
      const p = truck.root.position;
      camera.position.set(p.x + Math.cos(menuAngle) * 15.5, p.y + 4.4, p.z + Math.sin(menuAngle) * 15.5);
      camera.lookAt(p.x, p.y + 1.1, p.z);
      relaxFov(dt);
      return;
    }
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
      relaxFov(dt);
      return;
    }
    const dist = CAM_DIST, height = CAM_HEIGHT;
    tmpV.copy(p).addScaledVector(tmpF, -dist);
    tmpV.y = p.y + height;
    const kPos = 1 - Math.exp(-dt * 3.2);
    camPos.lerp(tmpV, kPos);
    // look target: slightly ahead of the truck
    tmpV.copy(p).addScaledVector(tmpF, CAM_LOOK_AHEAD);
    tmpV.y = p.y + CAM_LOOK_Y;
    camLook.lerp(tmpV, 1 - Math.exp(-dt * 6.5));
    camera.position.copy(camPos);
    camera.lookAt(camLook);

    // speed widens the lens: 58 deg at rest, ~67 flat out
    const speedMph = truck.telemetry().speedMph;
    const targetFov = CAM_FOV_BASE + Math.min(CAM_FOV_SPEED_CAP, Math.max(0, speedMph)) * CAM_FOV_SPEED_GAIN;
    camFov += (targetFov - camFov) * (1 - Math.exp(-dt * 3.0));
    if (Math.abs(camera.fov - camFov) > 0.01) { camera.fov = camFov; camera.updateProjectionMatrix(); }

    // landing kick: random jitter that dies away fast
    camShake *= Math.exp(-dt * CAM_SHAKE_DECAY);
    if (camShake > 0.002) {
      const amp = CAM_SHAKE_MAX * camShake;
      camera.position.x += (Math.random() - 0.5) * 2 * amp;
      camera.position.y += (Math.random() - 0.5) * 2 * amp;
      camera.position.z += (Math.random() - 0.5) * 2 * amp;
      camera.rotation.z += (Math.random() - 0.5) * 0.03 * camShake;
    } else if (camShake !== 0) {
      camShake = 0;
    }
  }

  // ---------- main loop ----------
  let lastNow = performance.now();
  let frameCount = 0;

  let replayAngle = 0;

  function playReplayFrame(dt: number) {
    const fr = replay.sample(dt, 120);
    const msg = document.getElementById('msg');
    if (!fr) {
      if (msg) { msg.style.opacity = '0'; msg.textContent = ''; }
      return;
    }
    if (msg) { msg.style.opacity = '1'; msg.textContent = 'REPLAY'; }
    truck.root.position.set(fr.x, fr.y, fr.z);
    truck.root.quaternion.set(fr.qx, fr.qy, fr.qz, fr.qw);
    replayAngle += dt * 0.42;
    const r = 13.5;
    camera.position.set(fr.x + Math.cos(replayAngle) * r, fr.y + 3.6, fr.z + Math.sin(replayAngle) * r);
    camera.lookAt(fr.x, fr.y + 1.3, fr.z);
    fireworks.update(dt);
    dust.update(dt, camera); // let the roost die off while the replay spins
    render();
    frameCount++;
  }

  function frame() {
    requestAnimationFrame(frame);
    const now = performance.now();
    const dt = Math.min((now - lastNow) / 1000, 0.05);
    lastNow = now;
    if (replay.playing) { playReplayFrame(dt); return; }
    acc += dt;
    let steps = 0;
    while (acc >= FIXED_DT && steps < MAX_STEPS_PER_FRAME) {
      stepPhysics(FIXED_DT);
      acc -= FIXED_DT;
      steps++;
      if (steps === 1) {
        ui.setCountdown(game.phase === 'countdown' ? game.countdown : 0);
      }
    }
    if (steps === 0) { /* sub-step frame, nothing to do */ }

    applyInterpolatedTransform(truck, acc / FIXED_DT);
    truck.updateWheels();
    arena.dirt.flush();
    updateCamera(dt);
    fireworks.update(dt);
    dust.update(dt, camera);

    const tel = truck.telemetry();
    updateHud(tel, null);
    audio.update(tel.rpm, game.phase === 'running' ? inputs.lastThrottle : 0, tel.speedMph * 0.44704, game.phase === 'running');

    render();
    frameCount++;
  }

  window.addEventListener('resize', () => {
    const w = window.innerWidth, h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    // composer.setSize pushes the pixel-ratio-scaled size down to every pass (bloom + SMAA)
    if (composer) {
      composer.setPixelRatio(renderer.getPixelRatio());
      composer.setSize(w, h);
    }
    dust.setViewport(h, renderer.getPixelRatio());
  });

  // ---------- debug / verification handle ----------
  (window as any).__MJ = {
    THREE, scene, camera, renderer, ctx, truck, inputs, game, ui, arena, dust,
    composer, bloomPass, smaaPass,
    get postEnabled() { return composer !== null; },
    get dustAlive() { return dust.alive; },
    get lastLandImpact() { return lastLandImpact; },
    render,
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
        timer: game.timer, airTime: game.stats.airTime, bestAir: game.stats.maxAir, camMode,
        fov: camera.fov, dust: dust.alive,
        phase: game.phase, stats: game.stats, lastResult: game.lastResult,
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
        afterStep(FIXED_DT);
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
    /** Start an event programmatically (headless tests). */
    startEvent(names: string[], practice = false) {
      ui.showMenu(false);
      resetTruck();
      game.beginEvent(names, practice);
      if (game.phase === 'countdown') game.countdown = 0.02;
    },
    /** Hide/show the HUD + overlays for clean renders. */
    setUiVisible(v: boolean) {
      for (const id of ['hud', 'menu', 'scorecard', 'countdown', 'touch', 'hint']) {
        const el = document.getElementById(id);
        if (el) el.style.display = v ? '' : 'none';
      }
    },
    nextDriver() { resetTruck(); game.nextDriver(); if (game.phase === 'countdown') game.countdown = 0.02; },
    endRunNow(reason: 'clock' | 'rollover' = 'clock') { game.endRun(reason); },
    startReplay(seconds = 8) { return replay.start(seconds); },
    replay, fireworks,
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
