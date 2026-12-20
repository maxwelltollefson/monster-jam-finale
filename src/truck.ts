import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';
import { tryHeroBody } from './heroModel';

/** Real Son-uva Digger figures (see SPEC): 66x43 tires, 12,000 lb, 4-link, blown methanol big block. */
export const TRUCK = {
  wheelRadius: 0.8382,   // 66 in
  wheelWidth: 1.0922,    // 43 in
  wheelbase: 3.048,      // 10 ft
  track: 2.7178,         // centre-to-centre (12.5 ft overall - 43 in tire)
  mass: 5443,            // 12,000 lb
  wheelMass: 360,        // 800 lb tire+wheel each
  originHeight: 1.39,    // suspension attach plane above ground at ride height
  // Long-travel, soft, near-anti-roll-free suspension: the point of a monster truck is that
  // one wheel can be stuffed up onto a car while the other three stay planted (articulation).
  suspMin: 0.20,         // 7.9 in — bump stop (was 0.30)
  suspMax: 1.02,         // 40.2 in — full droop (was 0.86); 0.20..1.02 = 32.3 in of travel, was 22 in
  suspPreload: 0.05,     // m: the spring is already compressed this much at full droop (was 0.05)
  suspFrequency: 1.09,   // Hz ride frequency (was 1.32): ~27 kN/m wheel rate, soft enough to soak a car
  suspDampingRatio: 0.32, // damping ratio (was 0.36): body control without the harsh rock-hard feel
  antiRollFront: 6200,   // N/m roll-bar stiffness between FL/FR (was 11000) — still allows articulation
  antiRollRear: 4200,    // N/m roll-bar stiffness between BL/BR (was 8000)
  frontSteer: 0.52,      // rad (~30 deg)
  rearSteer: 0.42,       // rad (~24 deg) when 4WS is engaged
  fMaxTorque: 1900,      // N·m (~1,400 lb-ft — a blown 572 big block; was 1650)
  idleRPM: 1200,
  maxRPM: 7000,
  gearRatios: [2.46, 1.46, 1.0],
  reverseRatio: 2.18,
  diffRatio: 18.65,      // 3.73 final drive x 5.0 planetary hubs
  bodyWidth: 1.60,       // fibreglass shell is narrower than the track so tires clear it
  bodyBottom: 1.80,      // rocker height above ground
  roofHeight: 3.20,
};

// ------------------------------------------------------------- idle brake ----
// A monster truck parked on a grade with nobody on the pedals must not creep away on its own:
// the arena has real sculpted terrain now (ramps, banks, the 1.45 m platform), so "spawned on the
// flat, brakes off" is not guaranteed anywhere. The idle brake is a small floor under the brake
// input, applied inside drive() — so it covers every caller (live steps, the rocking assist and
// the headless __MJ.stepSim probe, which bypasses main.ts's input plumbing).
//
// It is deliberately NOT a handling change: it only exists while |forward| is ~0 AND the truck is
// already crawling (< IDLE_BRAKE_SPEED), so a truck pushed at 5 mph (2.24 m/s) rolls exactly as
// freely as before, and the brake torque it adds is 8 % of the 9000 N·m wheel brake — enough to
// hold the truck on a ~4 degree grade, nowhere near a driver's brake.
/** Fraction of the wheel brake torque (mMaxBrakeTorque 9000 N·m) held when nobody is on the pedals. */
const IDLE_BRAKE_INPUT = 0.08;
/** m/s: above this the idle brake is off, so a rolling truck is never held back. */
const IDLE_BRAKE_SPEED = 1.0;
/** |forward| below this counts as "no throttle" (the input smoothing never quite reaches 0). */
const IDLE_BRAKE_PEDAL = 0.02;

// ------------------------------------------------------------ throttle lead ----
// The pedal reaches the truck already smoothed by inputs.ts (THROTTLE_RATE 3.4/s — a 0.29 s time
// constant, so 0.25 s into a stabbed throttle only ~0.57 of it has arrived). That lag is what makes
// the engine feel like it has to spool. `drive()` leads the command instead of rewriting the pedal:
// while the pedal is rising, the throttle handed to the engine is `pedal + THROTTLE_LEAD × rise`,
// so a blower engine goes to full throttle with the foot. At a held pedal the rise is 0 and the
// command is exactly the pedal. 25 ≈ half of the pedal's 0.29 s time constant, i.e. the pedal
// reaches the engine in ~1/3 of the time it used to. Set to 0 for the stock (laggy) pedal.
const THROTTLE_LEAD = 25;
/** Last pedal value drive() saw, for the lead above. One driven truck, one value. */
let prevPedal = 0;

// ----------------------------------------------------------------- tuning ----
//
// LIVE TUNING CONTRACT. A tuning UI keeps a TruckTuning, pushes it into the running truck with
// `truck.applyTuning(t)` and reads it back with `truck.getTuning()`. Ranges come from
// `tuningLimits()`, anything a slider hands over is clamped by `sanitizeTuning()` (NaN and
// missing fields included), and DEFAULT_TUNING is exactly the truck this file has always built.
//
// Every field is live — none of them needs the body, the constraint or the wheels rebuilt.
// Measured on this exact Jolt build in a headless probe (VehicleConstraint already created):
//   spring rate   1.09 -> 1.60 Hz      frame 1.416 -> 1.680 m above ground
//   preload       +0.12 m              frame 1.416 -> 1.537 m
//   travel        0.82 -> 0.52 m       frame 1.416 -> 1.115 m
//   tire radius   +2.4 % (14 psi)      frame 1.416 -> 1.437 m
//   grip curve    peak x 0.10          4 s launch 32.0 -> 18.2 mph (wheels spin up)
//   anti-roll     6200 -> 0            one-wheel 0.5 m step articulation 0.824 -> 0.846 m
//   mMaxTorque    1650 -> 3300 N·m     4 s launch 32.0 -> 46.8 mph
//   final drive   18.65 -> 9.0         4 s launch 32.1 mph in 2nd -> 27.4 mph in 1st
//   mass          x1.25 / x0.80        invMass 1.837e-4 -> 1.470e-4 / 2.297e-4, 4 s launch
//                                      28.7 / 35.3 mph, ride height unchanged (Jolt derives the
//                                      spring rate from the local effective mass)
//   CG offset     -0.14 -> +0.10       full-lock corner roll 6.97 -> 9.81 deg

export interface TruckTuning {
  springRateFront: number;   // Hz ride frequency, front coil-overs — 0.7–1.8
  springRateRear: number;    // Hz ride frequency, rear coil-overs — 0.7–1.8
  damping: number;           // damping ratio (both axles) — 0.15–0.6
  antiRollFront: number;     // N/m sway-bar stiffness between FL/FR — 0–12000
  antiRollRear: number;      // N/m sway-bar stiffness between BL/BR — 0–12000
  rideHeight: number;        // m added to suspension preload: + raises, - lowers — -0.08–+0.12
  travel: number;            // m of usable suspension travel; suspMin stays 0.20 — 0.5–0.95
  tirePressureFront: number; // psi — 6–14 (8 = stock)
  tirePressureRear: number;  // psi — 6–14 (8 = stock)
  engineTorqueScale: number; // multiplier on TRUCK.fMaxTorque — 0.6–1.4
  finalDrive: number;        // differential ratio, both axles — 12–24 (18.65 = stock)
  cgOffset: number;          // m centre-of-mass offset, negative = lower — -0.30–+0.10
  massScale: number;         // multiplier on TRUCK.mass — 0.8–1.25
}

/**
 * Stock truck — the numbers createTruck has always used, so `applyTuning(DEFAULT_TUNING)`
 * (or no tuning at all) leaves the handling exactly as it was.
 * cgOffset -0.14 is the COM offset the chassis collider has always been built with.
 */
export const DEFAULT_TUNING: TruckTuning = {
  springRateFront: TRUCK.suspFrequency,          // 1.09 Hz
  springRateRear: TRUCK.suspFrequency,           // 1.09 Hz
  damping: TRUCK.suspDampingRatio,               // 0.32
  antiRollFront: TRUCK.antiRollFront,            // 6200
  antiRollRear: TRUCK.antiRollRear,              // 4200
  rideHeight: 0,
  travel: TRUCK.suspMax - TRUCK.suspMin,         // 0.82 m (suspMin 0.20 .. suspMax 1.02)
  tirePressureFront: 8,
  tirePressureRear: 8,
  engineTorqueScale: 1,
  finalDrive: TRUCK.diffRatio,                   // 18.65
  cgOffset: -0.14,
  massScale: 1,
};

/** Slider contract for one tuning value. */
export interface TuningLimit {
  min: number;
  max: number;
  step: number;
  unit: string;
  label: string;
}

const TUNING_LIMITS: Record<keyof TruckTuning, TuningLimit> = {
  springRateFront: { min: 0.7, max: 1.8, step: 0.01, unit: 'Hz', label: 'Spring rate — front' },
  springRateRear: { min: 0.7, max: 1.8, step: 0.01, unit: 'Hz', label: 'Spring rate — rear' },
  damping: { min: 0.15, max: 0.6, step: 0.01, unit: 'ratio', label: 'Damping' },
  antiRollFront: { min: 0, max: 12000, step: 100, unit: 'N/m', label: 'Anti-roll — front' },
  antiRollRear: { min: 0, max: 12000, step: 100, unit: 'N/m', label: 'Anti-roll — rear' },
  rideHeight: { min: -0.08, max: 0.12, step: 0.005, unit: 'm', label: 'Ride height' },
  travel: { min: 0.5, max: 0.95, step: 0.01, unit: 'm', label: 'Suspension travel' },
  tirePressureFront: { min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — front' },
  tirePressureRear: { min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — rear' },
  engineTorqueScale: { min: 0.6, max: 1.4, step: 0.01, unit: 'x', label: 'Engine torque' },
  finalDrive: { min: 12, max: 24, step: 0.05, unit: ':1', label: 'Final drive' },
  cgOffset: { min: -0.30, max: 0.10, step: 0.01, unit: 'm', label: 'CG offset' },
  massScale: { min: 0.8, max: 1.25, step: 0.01, unit: 'x', label: 'Mass' },
};

/** Min/max/step for every tuning value, plus the unit and a label a UI can print. Fresh copies,
 *  so a caller that mutates the table cannot corrupt the limits the truck enforces. */
export function tuningLimits(): Record<keyof TruckTuning, { min: number; max: number; step: number; unit: string; label: string }> {
  const out = {} as Record<keyof TruckTuning, { min: number; max: number; step: number; unit: string; label: string }>;
  for (const key of Object.keys(TUNING_LIMITS) as (keyof TruckTuning)[]) out[key] = { ...TUNING_LIMITS[key] };
  return out;
}

/** Clamp a partial tuning to `tuningLimits()`, fill in what is missing from DEFAULT_TUNING and
 *  drop anything that is not a finite number (NaN, null, undefined, strings). */
export function sanitizeTuning(t: Partial<TruckTuning>): TruckTuning {
  const out: TruckTuning = { ...DEFAULT_TUNING };
  if (!t || typeof t !== 'object') return out;
  for (const key of Object.keys(TUNING_LIMITS) as (keyof TruckTuning)[]) {
    const v = (t as Record<string, unknown>)[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;   // keep the default
    const lim = TUNING_LIMITS[key];
    out[key] = v < lim.min ? lim.min : v > lim.max ? lim.max : v;
  }
  return out;
}

/**
 * Base tire grip curves, before tire pressure scales them. These are the numbers the truck has
 * always run on and must stay the source of truth: `writeFrictionCurve` rewrites the Jolt curves
 * from here every time, so repeated tuning never compounds onto itself.
 *
 * Longitudinal (x = slip ratio |ωR - v| / |v|): peak moved from 9 % slip down to 6 % and up from
 * 1.20 to 1.45, then held near 1.1 out to 50 % slip and 1.02 beyond it — Jolt clamps the curve at
 * the last point, and a standing start has slip → ∞, so that last value is what the truck launches
 * (and restarts on a climb) with. Was 0.84 there: a dead stop on a slope had almost no grip.
 *
 * Lateral (x is in DEGREES — WheelWV feeds RadiansToDegrees(lateral slip angle) in): the old
 * 0.14/0.55/1.20 points were effectively radians, so the tire peaked at 0.14° and sat on a flat
 * 0.80 everywhere real, i.e. it understeered and then washed out. Peak 1.26 at 5°, still 1.12 at
 * 15°, 0.92 at 35°.
 *
 * GRIP × 1.40 IN BOTH AXES ("the track is just way too slippery"). Every point in both tables is
 * the old number × 1.40 and no x moved, so where the tire breaks away (6 % slip, 5°), how much it
 * gives up after the peak (77 % of peak left at 50 % slip, 73 % at 35°) and the flat tail a
 * standing start launches on are all unchanged — the curve is the same shape, 40 % taller.
 *   longitudinal  was 1.25 / 1.45 / 1.40 / 1.12 / 1.05   now 1.75 / 2.03 / 1.96 / 1.568 / 1.47
 *   lateral       was 1.05 / 1.26 / 1.12 / 0.92          now 1.47 / 1.764 / 1.568 / 1.288
 * Peak μ is 2.03 longitudinal (6 % slip) and 1.764 lateral (5°) on 8 psi.
 *
 * Where 1.40 came from (outdoor flat lane, 120 Hz, old engine, one variable): the full-lock
 * skidpad's lateral g went 0.87 (×1.10) -> 1.09 (×1.30) -> 1.20 (×1.40) -> 1.16 (×1.50), and at
 * ×1.50 the truck two-wheeled through it (body roll 35° vs 4-6° at the others), which is the
 * "twitchy" wall. The ramp climb from a standstill gained 1.00 / 2.00 / 2.32 / 2.07 m of height at
 * ×1.10 / ×1.30 / ×1.40 / ×1.50, and the full-lock donut carried 10.6 / 17.2 / 15.8 / 20.8 mph —
 * more grip means it hooks up and drives round the circle instead of spinning on the spot.
 * ×1.40 is the peak of that curve and it stays flat through every rollover test.
 */
const FRICTION_LONGITUDINAL: [number, number][] = [
  [0.00, 1.75], [0.06, 2.03], [0.15, 1.96], [0.50, 1.568], [1.20, 1.47],
];
const FRICTION_LATERAL: [number, number][] = [
  [0.0, 1.47], [5.0, 1.764], [15.0, 1.568], [35.0, 1.288],
];

/** Tire pressure the two curves above were tuned at. */
const TIRE_REFERENCE_PSI = 8;

/**
 * Grip multiplier for a tire pressure: 0.02 of peak grip per psi, so 6 psi bites and 14 psi
 * slides. The slope is the requested `1.10 - 0.02 * (psi - 8)`, divided by its own value at
 * 8 psi so the stock pressure stays exactly 1.0x — otherwise every tire would get a phantom
 * 10 % more grip at the default setting and the handling that was tuned on this truck would
 * be gone.
 */
function gripScale(psi: number): number {
  return (1.10 - 0.02 * (psi - TIRE_REFERENCE_PSI)) / 1.10;
}

/** Rolling radius for a tire pressure: 0.4 % of radius per psi about the 8 psi default. */
function tireRadius(psi: number): number {
  return TRUCK.wheelRadius * (1 + (psi - TIRE_REFERENCE_PSI) * 0.004);
}

/** Rewrite a Jolt LinearCurve from the base points, scaled. Clear() first: no accumulation. */
function writeFrictionCurve(curve: any, points: [number, number][], scale: number): void {
  curve.Clear();
  for (const [x, y] of points) curve.AddPoint(x, y * scale);
}

export const WHEEL_FL = 0, WHEEL_FR = 1, WHEEL_BL = 2, WHEEL_BR = 3;
export type SteerMode = 'FWD' | '4WS' | 'CRAB';

export interface TruckTelemetry {
  speedMph: number;
  /** Signed speed along the truck's forward axis (m/s): negative while reversing. */
  fwdMps: number;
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
  /** Push a tuning into the live Jolt vehicle (see the implementation for what goes where). */
  applyTuning(tuning: TruckTuning): void;
  /** The tuning the truck is running right now — a copy, so mutating it changes nothing. */
  getTuning(): TruckTuning;
}

// ---------------------------------------------------------------- geometry ----

function makeTireGeometry(r: number, w: number, rimR: number): THREE.BufferGeometry {
  const hw = w / 2;
  // Jolt drives this tyre at exactly TRUCK.wheelRadius, so the carcass drops below `r`
  // and the tread lugs are the outermost surface, never past `r`.
  const lugDepth = 0.100;            // radial size of one lug block
  const lugOuter = r - 0.002;        // lug face, a hair inside the rolling radius
  const crown = lugOuter - 0.052;    // carcass crown radius under the lugs
  // cross section: bead -> sidewall bulge -> shoulder -> tread -> mirror
  const prof: THREE.Vector2[] = [
    new THREE.Vector2(rimR, -hw * 0.72),
    new THREE.Vector2(rimR + 0.09, -hw * 0.95),
    new THREE.Vector2(rimR + 0.26, -hw * 1.00),
    new THREE.Vector2(crown - 0.146, -hw * 1.00),
    new THREE.Vector2(crown - 0.040, -hw * 0.90),
    new THREE.Vector2(crown - 0.012, -hw * 0.66),
    new THREE.Vector2(crown, 0),
    new THREE.Vector2(crown - 0.012, hw * 0.66),
    new THREE.Vector2(crown - 0.040, hw * 0.90),
    new THREE.Vector2(crown - 0.146, hw * 1.00),
    new THREE.Vector2(rimR + 0.26, hw * 1.00),
    new THREE.Vector2(rimR + 0.09, hw * 0.95),
    new THREE.Vector2(rimR, hw * 0.72),
  ];
  const parts: THREE.BufferGeometry[] = [new THREE.LatheGeometry(prof, 60)];

  // aggressive staggered tread blocks (3 rows, 40 lugs each, deeper lug inset
  // so the blocks read as blocks instead of a smooth band)
  const N = 40;
  const lugW = 0.085;                // tangential width of a lug (pitch ~0.124)
  const lugL = hw * 0.34;            // axial length of a lug
  const lugR = lugOuter - lugDepth / 2;
  for (let row = 0; row < 3; row++) {
    const yOff = (row - 1) * hw * 0.44;
    const phase = (row % 2) * (Math.PI / N);
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2 + phase;
      const g = new THREE.BoxGeometry(lugDepth, lugL, lugW);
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

// --------------------------------------------------- converted wheel model ----
//
// The converted Firestone wheel, three GLBs authored in one shared wheel space: axle along +X,
// origin at the wheel centre, tyre 1.6764 m dia x 1.0922 m wide (66x43 in — exactly
// TRUCK.wheelRadius / TRUCK.wheelWidth, so the mounted wheel needs no scale). The rim's bead ring
// and the planetary hub are already where they bolt onto the tyre, so the three can be parented
// at identity.
//
// firestone.glb is the tyre — without it there is nothing to show and the procedural tire above
// stays. beadlock.glb (rim + beadlock ring) and hub.glb (planetary hub) are dress parts: each is
// optional, because a rim with no hub still reads as a wheel while no tyre at all does not.

const WHEEL_TIRE_URL = './assets/models/tires/firestone.glb';
const WHEEL_DRESS_URLS = [
  './assets/models/tires/beadlock.glb',
  './assets/models/tires/hub.glb',
];

let wheelProtoPromise: Promise<THREE.Object3D | null> | null = null;

/** The wheel to clone onto each hub, or null when the tyre GLB is not on disk. Loaded once. */
function loadWheelPrototype(): Promise<THREE.Object3D | null> {
  if (!wheelProtoPromise) wheelProtoPromise = buildWheelPrototype();
  return wheelProtoPromise;
}

async function buildWheelPrototype(): Promise<THREE.Object3D | null> {
  const loader = new GLTFLoader();
  const proto = new THREE.Group();
  proto.name = 'wheel-glb';

  const add = async (url: string): Promise<boolean> => {
    try {
      const gltf = await loader.loadAsync(url);
      const model = (gltf.scene ?? gltf.scenes?.[0]) as THREE.Object3D | undefined;
      if (!model) return false;
      model.traverse((o: any) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = true;
      });
      proto.add(model);
      return true;
    } catch {
      return false;
    }
  };

  if (!(await add(WHEEL_TIRE_URL))) {
    console.info(`[truck] no converted tyre at ${WHEEL_TIRE_URL} — keeping the procedural tires`);
    return null;
  }
  for (const url of WHEEL_DRESS_URLS) await add(url);
  console.info(`[truck] converted Firestone wheel loaded (${proto.children.length} parts)`);
  return proto;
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

/** Door-window aperture in the side profile, as [z, height-above-ground]. Shared by the
 *  shell cut-out, the flank decal cut-out and the window trim so the three stay aligned. */
const APERTURE = { zRear: 0.24, zFront: 1.02, zFrontTop: 0.94, yLow: 2.46, yHigh: 2.94 };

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

  // Door-window aperture. The shell is extruded across the full width, so one cut in the
  // side profile becomes a tunnel through the cab: both door windows get real depth and
  // the roll cage / driver sit inside it. The cut clears the roof line by >0.15 m, well
  // beyond the 0.06 m bevel, so the bevel never self-intersects.
  const win = new THREE.Path();
  ([
    [APERTURE.zRear, APERTURE.yLow], [APERTURE.zFront, APERTURE.yLow],
    [APERTURE.zFrontTop, APERTURE.yHigh], [APERTURE.zRear, APERTURE.yHigh],
  ] as [number, number][]).forEach(([z, gy], i) => {
    const v = new THREE.Vector2(z, gy - originH);
    if (i === 0) win.moveTo(v.x, v.y); else win.lineTo(v.x, v.y);
  });
  win.closePath();
  shape.holes.push(win);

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

/**
 * A flank decal plane with a rectangular cut-out (the door-window aperture), UV-mapped
 * exactly like PlaneGeometry(w, h) so the decal canvas lands where it always did and the
 * graphics stop at the window instead of floating across the opening.
 */
function flankDecalGeometry(
  w: number, h: number, holeX: [number, number], holeY: [number, number],
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2, -h / 2);
  shape.lineTo(w / 2, -h / 2);
  shape.lineTo(w / 2, h / 2);
  shape.lineTo(-w / 2, h / 2);
  shape.closePath();
  const hole = new THREE.Path();
  hole.moveTo(holeX[0], holeY[0]);
  hole.lineTo(holeX[1], holeY[0]);
  hole.lineTo(holeX[1], holeY[1]);
  hole.lineTo(holeX[0], holeY[1]);
  hole.closePath();
  shape.holes.push(hole);
  const geo = new THREE.ShapeGeometry(shape, 1);
  const pos = geo.attributes.position;
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = (pos.getX(i) + w / 2) / w;
    uv[i * 2 + 1] = (pos.getY(i) + h / 2) / h;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.computeVertexNormals();
  return geo;
}

const UP = new THREE.Vector3(0, 1, 0);
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();

/** Stretch + aim a Y-aligned mesh between two points (body space). */
function aim(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3, baseLen: number) {
  _va.subVectors(b, a);
  const len = _va.length();
  mesh.position.copy(a).addScaledVector(_va, 0.5);
  // Coincident points would leave _vb at zero and NaN the quaternion; with 32 in of travel the
  // spring can get very short, so fall back to "straight up" instead of normalising zero.
  if (len > 1.0e-6) _vb.copy(_va).multiplyScalar(1 / len); else _vb.copy(UP);
  mesh.quaternion.setFromUnitVectors(UP, _vb);
  mesh.scale.set(1, Math.max(0.05, len) / baseLen, 1);
}

// ------------------------------------------------------------------ build ----

/** Where the truck is built when the caller does not hand over a spawn point. */
export interface TruckSpawn { x: number; y: number; z: number; }

export interface TruckBuildOptions {
  /**
   * World position of the GROUND under the truck (arena.spawn). The body origin is placed
   * `TRUCK.originHeight + SPAWN_RIDE_DROP` above it so the springs take up the weight on the
   * first steps. Default: the flat top of the central platform.
   */
  spawn?: TruckSpawn;
}

/**
 * Fallback spawn: the flat top of the central Allegiant platform (x 0, z -12). The terrain under
 * the whole 3.05 m wheelbase is 1.46-1.50 m there. The previous hard-coded (0, y, -14) sat on the
 * south approach slope — the rear axle hung 0.3 m down the grade and the truck rolled away by
 * itself with the brakes released (measured 8.4 mph and rolling at z -19 after 5 s of idle sim).
 */
const SPAWN_FALLBACK: TruckSpawn = { x: 0, y: 1.477, z: -12 };

/** Metres the body is created above its settled ride height, so it drops onto the springs. */
export const SPAWN_RIDE_DROP = 0.30;

export function createTruck(
  scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  inputTuning?: TruckTuning, opts?: TruckBuildOptions,
): Truck {
  const { Jolt, system, bodyInterface } = ctx;
  // Live tuning, sanitised on the way in. Everything below is built from `tuning` rather than
  // from TRUCK, so the truck always starts out running exactly what getTuning() reports and
  // DEFAULT_TUNING (or no 4th argument at all) reproduces the stock truck.
  let tuning: TruckTuning = sanitizeTuning(inputTuning ?? {});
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
  // Each wheel group lives in the hub frame Jolt reports (local X = axle) and holds two sets of
  // parts: the procedural tire + rim + beadlock ring below, and — once the converted Firestone
  // wheel has loaded — the real wheel in their place. The swap only ever touches the children of
  // the group, never the group transform, so the physics keeps driving the same node.
  const tireGeo = makeTireGeometry(R, TRUCK.wheelWidth, 0.345);
  const rimGeo = makeRimGeometry(0.345, TRUCK.wheelWidth);
  const ringGeo = new THREE.TorusGeometry(0.325, 0.022, 8, 36);
  ringGeo.rotateY(Math.PI / 2);
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x2a1140, emissive: 0x8a3cff, emissiveIntensity: 1.6, roughness: 0.35, metalness: 0.4,
  });

  const wheelGroups: THREE.Group[] = [];
  const wheelFallback: THREE.Group[] = [];
  for (let i = 0; i < 4; i++) {
    const g = new THREE.Group();
    g.name = `wheel-${i}`;
    const proc = new THREE.Group();
    proc.name = 'wheel-procedural';
    const tire = new THREE.Mesh(tireGeo, mats.rubber);
    tire.castShadow = true; tire.receiveShadow = true;
    const rim = new THREE.Mesh(rimGeo, mats.rim);
    rim.castShadow = true;
    const ringA = new THREE.Mesh(ringGeo, ringMat); ringA.position.x = TRUCK.wheelWidth * 0.33;
    const ringB = new THREE.Mesh(ringGeo, ringMat); ringB.position.x = -TRUCK.wheelWidth * 0.33;
    proc.add(tire, rim, ringA, ringB);
    g.add(proc);
    root.add(g);
    wheelGroups.push(g);
    wheelFallback.push(proc);
  }

  // ---------- body shell ----------
  // every body-shell part lives in its own group so a converted body model can replace it
  const shellGroup = new THREE.Group();
  shellGroup.name = 'shellGroup';
  root.add(shellGroup);

  const shell = new THREE.Mesh(bodyShellGeometry(O, BW), mats.paint);
  shell.castShadow = true; shell.receiveShadow = true;
  shellGroup.add(shell);

  // The extrusion puts the painted surface (|x| <= BW/2) 0.06 m outside the authored
  // silhouette and the flat flank panels at |x| = BW/2 + bevelThickness, so everything
  // stuck on the body is measured from those planes, not from BW/2.
  const SHELL_X = BW / 2 + 0.05;     // 0.85 m — outer face of the flat flank panel
  const TRIM_X = SHELL_X + 0.012;    // 0.862 m — 12 mm proud of the paint

  // livery decals on both flanks (canvas texture, transparent background), trimmed at the
  // door-window aperture so the graphics stop at the window instead of spanning the opening
  const decalY = 2.44, decalZ = -0.15;
  for (const sx of [1, -1]) {
    // local +X maps to -Z on the right flank and +Z on the left, so the cut-out mirrors
    const xA = sx > 0 ? decalZ - APERTURE.zFront : APERTURE.zRear - decalZ;
    const xB = sx > 0 ? decalZ - APERTURE.zRear : APERTURE.zFront - decalZ;
    const decal = new THREE.Mesh(
      flankDecalGeometry(
        3.9, 1.05,
        [Math.min(xA, xB), Math.max(xA, xB)],
        [APERTURE.yLow - decalY, APERTURE.yHigh - decalY],
      ),
      mats.livery,
    );
    decal.name = sx > 0 ? 'livery-decal-R' : 'livery-decal-L';
    decal.position.set(sx * (SHELL_X + 0.005), decalY - O, decalZ);
    decal.rotation.y = sx * Math.PI / 2;
    shellGroup.add(decal);
  }

  // ---------- mud decals (mats.mudDecal: alpha-tested splatter, polygon-offset) ----------
  const mudGeo = new THREE.PlaneGeometry(3.70, 0.60);
  for (const sx of [1, -1]) {
    const mud = new THREE.Mesh(mudGeo, mats.mudDecal);
    mud.name = sx > 0 ? 'mud-flank-R' : 'mud-flank-L';
    mud.position.set(sx * TRIM_X, 2.06 - O, -0.25);
    mud.rotation.y = sx * Math.PI / 2;
    mud.renderOrder = 2;   // draw after the livery so splatter sits over the paint work
    shellGroup.add(mud);
  }
  // tailgate: the rear panel is the wall at |x| <= 0.80, its face runs
  // z = -2.341 + 0.143 * (y - 2.15), so the decal sits just behind the deepest point.
  const mudTail = new THREE.Mesh(new THREE.PlaneGeometry(1.44, 0.40), mats.mudDecal);
  mudTail.name = 'mud-tailgate';
  mudTail.position.set(0, 2.30 - O, -2.370);
  mudTail.rotation.y = Math.PI;   // faces -Z, out the back
  mudTail.renderOrder = 2;
  shellGroup.add(mudTail);

  // ---------- greenhouse: door-window trim, glass, mirrors ----------
  // The cab interior is the tunnel cut through the shell (see bodyShellGeometry): the
  // aperture measures z 0.24-1.02, y 2.46-2.94 at the flank and closes to z 0.30-0.96,
  // y 2.52-2.88 inside, so the cage and driver are framed by the door windows.
  const trimSill = new THREE.BoxGeometry(0.05, 0.055, 0.92);
  const trimHeader = new THREE.BoxGeometry(0.05, 0.05, 0.92);
  const trimPost = new THREE.BoxGeometry(0.05, 0.56, 0.05);
  const trimMidZ = (APERTURE.zRear + APERTURE.zFront) / 2;
  const trimMidY = (APERTURE.yLow + APERTURE.yHigh) / 2;
  for (const sx of [1, -1]) {
    const sill = new THREE.Mesh(trimSill, mats.frame);
    sill.name = 'window-trim-sill';
    sill.position.set(sx * TRIM_X, APERTURE.yLow - 0.025 - O, trimMidZ);
    const header = new THREE.Mesh(trimHeader, mats.frame);
    header.name = 'window-trim-header';
    header.position.set(sx * TRIM_X, APERTURE.yHigh + 0.025 - O, trimMidZ);
    const bPost = new THREE.Mesh(trimPost, mats.frame);
    bPost.name = 'window-trim-bpost';
    bPost.position.set(sx * TRIM_X, trimMidY - O, APERTURE.zRear - 0.025);
    const aPost = new THREE.Mesh(trimPost, mats.frame);
    aPost.name = 'window-trim-apost';
    aPost.position.set(sx * TRIM_X, trimMidY - O, (APERTURE.zFront + APERTURE.zFrontTop) / 2 + 0.025);
    aPost.rotation.x = -0.165;   // leans with the raked front edge of the aperture
    for (const bar of [sill, header, bPost, aPost]) {
      bar.castShadow = true; bar.receiveShadow = true;
      shellGroup.add(bar);
    }
  }

  // windscreen: the cowl facet of the shell runs through (y 2.606, z 1.434) with normal
  // (0, 0.447, 0.894); the glass is laid 20 mm off it at the same rake, in a dark frame.
  const windshield = new THREE.Group();
  windshield.name = 'windshield';
  windshield.position.set(0, 2.836 - O, 1.342);
  windshield.rotation.x = 1.107;
  const wsGlass = new THREE.Mesh(new THREE.BoxGeometry(1.28, 0.03, 0.28), mats.glass);
  wsGlass.name = 'glass-windshield';
  windshield.add(wsGlass);
  const wsFrameX = new THREE.BoxGeometry(1.34, 0.05, 0.04);
  const wsFrameZ = new THREE.BoxGeometry(0.04, 0.05, 0.36);
  for (const sz of [1, -1]) {
    const bar = new THREE.Mesh(wsFrameX, mats.frame);
    bar.position.set(0, 0.006, sz * 0.16);
    windshield.add(bar);
  }
  for (const sx of [1, -1]) {
    const bar = new THREE.Mesh(wsFrameZ, mats.frame);
    bar.position.set(sx * 0.655, 0.006, 0);
    windshield.add(bar);
  }
  windshield.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
  shellGroup.add(windshield);

  // rear glass: the tailgate wall runs z = -2.341 + 0.143 * (y - 2.15), same slope as
  // rotation.x = 0.142, so the pane lies flat on it with the frame standing proud.
  const rearGlass = new THREE.Group();
  rearGlass.name = 'rear-glass';
  rearGlass.position.set(0, 2.60 - O, -2.267);
  rearGlass.rotation.x = 0.142;
  const rgPane = new THREE.Mesh(new THREE.BoxGeometry(1.24, 0.40, 0.03), mats.glass);
  rgPane.name = 'glass-rear';
  rearGlass.add(rgPane);
  const rgFrameY = new THREE.BoxGeometry(1.30, 0.05, 0.05);
  const rgFrameX = new THREE.BoxGeometry(0.05, 0.50, 0.05);
  for (const sy of [1, -1]) {
    const bar = new THREE.Mesh(rgFrameY, mats.frame);
    bar.position.set(0, sy * 0.225, -0.014);
    rearGlass.add(bar);
  }
  for (const sx of [1, -1]) {
    const bar = new THREE.Mesh(rgFrameX, mats.frame);
    bar.position.set(sx * 0.645, 0, -0.014);
    rearGlass.add(bar);
  }
  rearGlass.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
  shellGroup.add(rearGlass);

  // door mirrors on the A-pillar: visual only, they stand ~0.09 m proud of the 0.80 m collider
  const mirrorArmGeo = new THREE.BoxGeometry(0.06, 0.028, 0.028);
  const mirrorHeadGeo = new THREE.BoxGeometry(0.045, 0.15, 0.09);
  const mirrorFaceGeo = new THREE.BoxGeometry(0.032, 0.11, 0.012);
  for (const sx of [1, -1]) {
    const arm = new THREE.Mesh(mirrorArmGeo, mats.frame);
    arm.name = 'mirror-arm';
    arm.position.set(sx * (SHELL_X + 0.035), 2.72 - O, 1.10);
    arm.castShadow = true;
    const head = new THREE.Mesh(mirrorHeadGeo, mats.paintDark);
    head.name = 'mirror-head';
    head.position.set(sx * (SHELL_X + 0.043), 2.72 - O, 1.10);
    head.castShadow = true;
    const face = new THREE.Mesh(mirrorFaceGeo, mats.chrome);
    face.name = 'mirror-face';
    face.position.set(sx * (SHELL_X + 0.043), 2.72 - O, 1.048);
    shellGroup.add(arm, head, face);
  }

  // ---------- driver + roll cage, seen through the door windows ----------
  const driverMat = new THREE.MeshStandardMaterial({ color: 0x121419, roughness: 0.85, metalness: 0.1 });
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.13, 18, 14), mats.paintDark);
  helmet.name = 'driver-helmet';
  helmet.position.set(0, 2.70 - O, 0.60);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.06, 0.03), mats.accent);
  visor.name = 'driver-visor';
  visor.position.set(0, 2.72 - O, 0.715);
  const shoulders = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.28, 0.30), driverMat);
  shoulders.name = 'driver-shoulders';
  shoulders.position.set(0, 2.50 - O, 0.60);
  const seatBack = new THREE.Mesh(new THREE.BoxGeometry(0.50, 0.52, 0.12), driverMat);
  seatBack.name = 'driver-seat';
  seatBack.position.set(0, 2.62 - O, 0.40);
  helmet.castShadow = true; helmet.receiveShadow = true;
  shoulders.castShadow = true; shoulders.receiveShadow = true;
  shellGroup.add(helmet, visor, shoulders, seatBack);

  // roll cage: main hoop behind the seat, A-pillar legs, door bars (low tube segments)
  const cageMain = new THREE.Mesh(tubeCurve([
    [-0.52, 2.34 - O, 0.36], [-0.50, 2.64 - O, 0.32], [-0.36, 2.82 - O, 0.31],
    [0, 2.85 - O, 0.31],
    [0.36, 2.82 - O, 0.31], [0.50, 2.64 - O, 0.32], [0.52, 2.34 - O, 0.36],
  ], 0.03, 12), mats.frame);
  cageMain.name = 'cage-main-hoop';
  cageMain.castShadow = true;
  shellGroup.add(cageMain);
  for (const sx of [1, -1]) {
    const leg = new THREE.Mesh(tubeCurve([
      [sx * 0.46, 2.30 - O, 1.02], [sx * 0.48, 2.60 - O, 0.96], [sx * 0.45, 2.80 - O, 0.88],
    ], 0.03, 8), mats.frame);
    leg.name = 'cage-a-pillar';
    const door = new THREE.Mesh(tubeCurve([
      [sx * 0.50, 2.56 - O, 0.34], [sx * 0.52, 2.58 - O, 0.64], [sx * 0.48, 2.62 - O, 0.92],
    ], 0.028, 8), mats.frame);
    door.name = 'cage-door-bar';
    leg.castShadow = true; door.castShadow = true;
    shellGroup.add(leg, door);
  }

  // grille, headlights (purple LED), bumpers
  // The shell's nose wall sits at z ~ 2.37-2.38, so the grille and lamps are mounted on
  // that face rather than buried 50 mm inside it.
  const grille = new THREE.Mesh(new THREE.BoxGeometry(BW * 0.78, 0.30, 0.07), mats.chrome);
  grille.position.set(0, 2.28 - O, 2.365);
  shellGroup.add(grille);
  const ledMat = new THREE.MeshStandardMaterial({
    color: 0x1a0a30, emissive: 0x9a55ff, emissiveIntensity: 1.1, roughness: 0.25, metalness: 0.2,
  });
  const lampHousing = new THREE.MeshStandardMaterial({ color: 0x1b1d22, roughness: 0.5, metalness: 0.6 });
  for (const sx of [-0.52, 0.52]) {
    const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.155, 0.09, 22), lampHousing);
    housing.rotation.x = Math.PI / 2;
    housing.position.set(sx, 2.36 - O, 2.36);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.125, 0.125, 0.02, 22), ledMat);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(sx, 2.36 - O, 2.412);
    shellGroup.add(housing, lens);
  }
  const bumperF = new THREE.Mesh(new THREE.BoxGeometry(BW + 0.1, 0.16, 0.14), mats.chrome);
  bumperF.position.set(0, 2.02 - O, 2.33);
  const bumperR = bumperF.clone();
  bumperR.position.set(0, 1.96 - O, -2.30);
  shellGroup.add(bumperF, bumperR);
  // tail lights + rear plate
  const tailMat = new THREE.MeshStandardMaterial({ color: 0x3a0508, emissive: 0xd41a1a, emissiveIntensity: 1.0, roughness: 0.4 });
  for (const sx of [-0.56, 0.56]) {
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.16, 0.05), tailMat);
    tail.position.set(sx, 2.18 - O, -2.36);
    shellGroup.add(tail);
  }
  const plate = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.24, 0.03), mats.chrome);
  plate.position.set(0, 1.98 - O, -2.33);
  shellGroup.add(plate);

  // ---------- hood pins + hinges ----------
  // The hood/top wall runs y ~ 2.62 at z 1.66 and 2.60 at z 2.0, so the pin plates sit
  // on those heights with the pins standing 33 mm proud.
  const pinGeo = new THREE.CylinderGeometry(0.024, 0.024, 0.05, 12);
  const pinPlateGeo = new THREE.BoxGeometry(0.075, 0.012, 0.075);
  for (const sx of [-0.60, 0.60]) {
    for (const [pinY, pinZ] of [[2.643, 1.66], [2.620, 2.00]]) {
      const pin = new THREE.Mesh(pinGeo, mats.chrome);
      pin.name = 'hood-pin';
      pin.position.set(sx, pinY - O, pinZ);
      pin.castShadow = true;
      const plate = new THREE.Mesh(pinPlateGeo, mats.frame);
      plate.name = 'hood-pin-plate';
      plate.position.set(sx, pinY - O - 0.014, pinZ);
      shellGroup.add(pin, plate);
    }
  }
  const hingeGeo = new THREE.BoxGeometry(0.14, 0.035, 0.07);
  for (const sx of [-0.58, 0.58]) {
    const hinge = new THREE.Mesh(hingeGeo, mats.frame);
    hinge.name = 'hood-hinge';
    hinge.position.set(sx, 2.670 - O, 1.45);
    hinge.castShadow = true;
    shellGroup.add(hinge);
  }

  // ---------- roof clearance-light bar ----------
  // Roof line measured at y 3.137 (z 1.0) and 3.170 (z 0.9); rail + four amber pods sit
  // on it with the pod tops level with the highest point of the roof (3.22).
  const amberMat = new THREE.MeshStandardMaterial({
    color: 0xffb020, emissive: 0xff9200, emissiveIntensity: 1.7, roughness: 0.32, metalness: 0.1,
  });
  const lightBar = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.045, 0.06), mats.chrome);
  lightBar.name = 'light-bar';
  lightBar.position.set(0, 3.155 - O, 1.00);
  lightBar.castShadow = true;
  shellGroup.add(lightBar);
  const podHousingGeo = new THREE.BoxGeometry(0.155, 0.085, 0.11);
  const podLensGeo = new THREE.BoxGeometry(0.12, 0.05, 0.02);
  for (const px of [-0.42, -0.14, 0.14, 0.42]) {
    const pod = new THREE.Mesh(podHousingGeo, lampHousing);
    pod.name = 'light-pod';
    pod.position.set(px, 3.1775 - O, 1.02);
    pod.castShadow = true;
    const lens = new THREE.Mesh(podLensGeo, amberMat);
    lens.name = 'light-pod-lens';
    lens.position.set(px, 3.1775 - O, 1.083);
    shellGroup.add(pod, lens);
  }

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
  shellGroup.add(blowerCase, blowerLid, scoopBase, scoopMouthA, scoopMouthB, intakeA, intakeB);

  // zoomie headers, 3 per side
  for (const sx of [-1, 1]) {
    for (let k = 0; k < 3; k++) {
      const z0 = 1.42 - k * 0.34;
      const pipe = new THREE.Mesh(tubeCurve([
        [sx * 0.50, 2.05 - O, z0], [sx * (BW / 2 + 0.06), 2.14 - O, z0 - 0.05],
        [sx * (BW / 2 + 0.20), 2.44 - O, z0 - 0.16], [sx * (BW / 2 + 0.14), 2.72 - O, z0 - 0.26],
      ], 0.052), mats.chrome);
      pipe.castShadow = true;
      shellGroup.add(pipe);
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

  // Coilover mesh: with 0.20..1.02 m of suspension length the live frame-to-hub span runs
  // ≈0.57 m (full bump) to ≈1.09 m (full droop), so the mesh is authored 0.80 m long and simply
  // stretches/squashes in Y. 10 turns keeps the coil pitch the same as the old 7-turn 0.52 m spring.
  const springLen = 0.80;
  const springGeo = makeSpringGeometry(0.085, springLen, 10, 0.017);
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
  // ANTI-SNAG CHASSIS. A single 0.92 x 0.68 x 2.10 slab centred on the body origin put the
  // underside 0.71 m off the ground — below the 0.84 m wheel centre — so every car, ramp lip and
  // berm the tires climbed also hooked the chassis and stopped the truck dead. Three rounded
  // boxes instead (half width 0.80, half length 1.95 overall, was 0.92 x 2.10):
  //   belly : the only box that reaches down to body y = -0.39, i.e. 1.00 m above the ground at
  //           ride height — clear of the wheel centres so the TIRES do the riding over;
  //   nose  : short bumper box, bottom 1.30 m above ground, ends at z = 1.95 while the front
  //           tire reaches z = 2.36, so the tire is always the leading edge of the truck;
  //   tail  : mirror of the nose.
  // Convex radius 0.12 m (was 0.06) rounds every edge so nothing can catch on a lip.
  const chassisBoxes = [
    // [halfX, halfY, halfZ] then [centreX, centreY, centreZ] in body space (origin = susp attach)
    { h: [0.80, 0.52, 1.30], c: [0, 0.13, 0], r: 0.12 },      // belly: y -0.39 .. +0.65 (1.00 .. 2.04 m up)
    { h: [0.74, 0.30, 0.65], c: [0, 0.21, 1.30], r: 0.12 },   // nose:  y -0.09 .. +0.51, z 0.65 .. 1.95
    { h: [0.74, 0.30, 0.65], c: [0, 0.21, -1.30], r: 0.12 },  // tail:  y -0.09 .. +0.51, z -1.95 .. -0.65
  ];
  // SHELL HULL: the box the visible body lives in, so the paint can never sink into the dirt.
  //
  // The three boxes above describe how the truck RIDES (they reach 0.80 m below the rocker line and
  // 1.07 m short of the bumpers), and the visible body is none of that: measured off the mounted
  // Beam-Monsters panel van in the running scene (18 900 shell vertices walked in body space) it is
  // x +-0.967, y 0.410..1.898, z -2.587..+2.590 — 1.934 m wide, 1.489 m tall, 5.18 m long. Against
  // the ride boxes alone the shell hung 0.167 m out on each flank, 0.640 m out at each bumper and
  // 1.248 m out over the roof: support-function sweep over 1 800 directions, the worst protrusion
  // was +1.342 m, and a truck dropped onto its lid on flat dirt came to rest with the roof 1.246 m
  // UNDER the terrain surface (measured live; the same test now ends 0.000 m).
  //
  // Four rounded boxes cover it exactly — every shell vertex is inside the union (0 of 9 459
  // outside, worst 0.1 mm), and the collider is only 3.6 mm proud of the paint in the tightest
  // direction. They are stacked on top of the ride boxes rather than replacing them: the lowest
  // point of the whole shape is still the belly at 1.00 m above ground, so the way the truck rides
  // over cars, ramp lips and berms is untouched. Convex radius 0.04 m keeps them tight to the art.
  const shellBoxes = [
    { h: [0.967, 0.744, 1.850], c: [0, 1.154, -0.500], r: 0.04 },  // cab + bed  y 0.410..1.898, z -2.350..1.350
    { h: [0.965, 0.440, 0.500], c: [0, 0.845, 1.850], r: 0.04 },   // hood       y 0.405..1.285, z  1.350..2.350
    { h: [0.790, 0.375, 0.170], c: [0, 0.820, 2.420], r: 0.04 },   // nose tip   y 0.445..1.195, z  2.250..2.590
    { h: [0.925, 0.505, 0.145], c: [0, 1.100, -2.445], r: 0.04 },  // tail       y 0.595..1.605, z -2.590..-2.300
  ];
  const chassisBoxesFull = [...chassisBoxes, ...shellBoxes];
  const noRot = Jolt.Quat.prototype.sIdentity();

  const compoundOf = (boxes: { h: number[]; c: number[]; r: number }[]): any => {
    const compound = new Jolt.StaticCompoundShapeSettings();
    for (const b of boxes) {
      const sub = new Jolt.BoxShapeSettings(new Jolt.Vec3(b.h[0], b.h[1], b.h[2]), b.r, null);
      compound.AddShape(new Jolt.Vec3(b.c[0], b.c[1], b.c[2]), noRot, sub, 0);
    }
    return compound;
  };
  /** Centre of mass of a compound, in body space, before any tuning CG shift. */
  const shapeCom = (boxes: { h: number[]; c: number[]; r: number }[]) => {
    const c = compoundOf(boxes).Create().Get().GetCenterOfMass();
    return { x: c.GetX(), y: c.GetY(), z: c.GetZ() };
  };

  /**
   * Chassis collider for a given centre-of-mass offset. A factory rather than a one-off because
   * the COM is the only tuning value Jolt cannot write onto a live body: there is no runtime
   * setter for it, so `applyTuning` swaps in a freshly built shape instead (same boxes, new
   * OffsetCenterOfMassShape) with SetShape(..., inUpdateMassProperties = false), which leaves the
   * mass and inertia tensor alone and only moves the COM.
   *
   * The shell hull sits ~0.63 m above and 0.13 m aft of the ride boxes' own centre of mass, so the
   * offset is measured against the RIDE boxes: the body ends up with exactly the COM the truck has
   * always had (ride-box COM + cgY), and `cgOffset` keeps meaning what the tuning panel says.
   * Measured both ways in this build: ride COM y +0.158, full COM y +0.784 / z -0.134.
   */
  let RIDE_COM = { x: 0, y: 0, z: 0 };
  let FULL_COM = { x: 0, y: 0, z: 0 };
  try {
    RIDE_COM = shapeCom(chassisBoxes);
    FULL_COM = shapeCom(chassisBoxesFull);
  } catch (err) {
    console.warn('[truck] compound COM probe failed — shell hull keeps the legacy COM', err);
  }
  const makeChassisShape = (cgY: number): any => {
    // COM stays on the frame (offset 0, was +0.02): the mass sits ~1.40 m off the ground, under the
    // collider volume, so the tall soft body still resists tipping — and body.GetPosition() is then
    // exactly the body origin the visuals are authored around. DEFAULT_TUNING.cgOffset = -0.14 m is
    // the stock value: lower CG, resists roll-over without killing articulation.
    const offShapeSettings = new Jolt.OffsetCenterOfMassShapeSettings(
      new Jolt.Vec3(
        RIDE_COM.x - FULL_COM.x,
        RIDE_COM.y - FULL_COM.y + cgY,
        RIDE_COM.z - FULL_COM.z,
      ),
      compoundOf(chassisBoxesFull),
    );
    return offShapeSettings.Create();
  };
  let shapeResult: any = makeChassisShape(tuning.cgOffset);
  const chassisShape = shapeResult.Get();

  /**
   * Inverse inertia of the RIDE boxes alone, at `mass` — the tensor every handling number in this
   * file was tuned on. The shell hull multiplies the raw inertia about x/y by 1.6 and about z by
   * 2.1 (measured: 6 570 / 5 958 / 1 594 -> 10 506 / 10 070 / 3 389 kg m2 at 5 443 kg), which would
   * slow every yaw and roll response, so the finished body is pinned back to this. The collision
   * shape changes, the rotational dynamics do not.
   */
  const referenceInverseInertia = (cgY: number, mass: number) => {
    const off = new Jolt.OffsetCenterOfMassShapeSettings(new Jolt.Vec3(0, cgY, 0), compoundOf(chassisBoxes));
    const sr = off.Create();
    const bcs = new Jolt.BodyCreationSettings(
      sr.Get(), new Jolt.RVec3(0, 0, 0), noRot, Jolt.EMotionType_Dynamic, LAYER_MOVING,
    );
    bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    bcs.mMassPropertiesOverride.mMass = mass;
    const scratch = bodyInterface.CreateBody(bcs);          // created, never added to the world
    const mp = scratch.GetMotionProperties();
    const d = mp.GetInverseInertiaDiagonal();
    const r = mp.GetInertiaRotation();
    const invI = new Jolt.Vec3(d.GetX(), d.GetY(), d.GetZ());
    const rot = new Jolt.Quat(r.GetX(), r.GetY(), r.GetZ(), r.GetW());
    bodyInterface.DestroyBody(scratch.GetID());
    return { invI, rot };
  };

  const spawnPoint = opts?.spawn ?? SPAWN_FALLBACK;
  const spawn = new Jolt.RVec3(spawnPoint.x, spawnPoint.y + O + SPAWN_RIDE_DROP, spawnPoint.z);
  const bodySettings = new Jolt.BodyCreationSettings(
    chassisShape, spawn, Jolt.Quat.prototype.sIdentity(), Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  bodySettings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bodySettings.mMassPropertiesOverride.mMass = TRUCK.mass * tuning.massScale;
  bodySettings.mFriction = 0.35;
  // The vehicle must never fall asleep: Jolt's wheel forces do not wake a sleeping body.
  bodySettings.mAllowSleeping = false;
  // Continuous collision detection for the chassis. Jolt's HeightFieldShape is infinitely thin,
  // so a discrete body that moves more than its own thickness in one step (a phone stepping
  // several catch-up steps, a big landing onto a ramp face) can pass straight through the dirt
  // and fall out of the world. LinearCast sweeps the shape along its motion vector instead.
  // Guarded: a binding without the field keeps the discrete default.
  try {
    if (Jolt.EMotionQuality_LinearCast !== undefined) {
      bodySettings.mMotionQuality = Jolt.EMotionQuality_LinearCast;
    }
  } catch (e) {
    console.warn('[truck] CCD (mMotionQuality) unavailable', e);
  }
  const body = bodyInterface.CreateBody(bodySettings);
  // The shell hull is a bigger shape, so Jolt's CalculateInertia gave it a bigger tensor: pin the
  // body back onto the ride-box tensor (same mass, same COM). Guarded — a binding that cannot do
  // this keeps the shape-derived inertia, and the truck still drives.
  try {
    const ref = referenceInverseInertia(tuning.cgOffset, TRUCK.mass * tuning.massScale);
    const mp = body.GetMotionProperties();
    if (mp && ref) mp.SetInverseInertia(ref.invI, ref.rot);
  } catch (err) {
    console.warn('[truck] inertia pin skipped — shell hull keeps its own inertia', err);
  }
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
    // wheelDefs is FL, FR, BL, BR, so the front axle is the pair with z > 0
    const front = d.z > 0;
    const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
    const radius = tireRadius(psi);
    const grip = gripScale(psi);
    w.mPosition = new Jolt.Vec3(d.x, 0, d.z);
    w.mRadius = radius;
    w.mWidth = TRUCK.wheelWidth;
    w.mMaxSteerAngle = d.steer;
    w.mSuspensionMinLength = TRUCK.suspMin;                             // 0.20 m bump stop, never tuned
    w.mSuspensionMaxLength = TRUCK.suspMin + tuning.travel;             // 0.20 + travel (0.82 m stock = 1.02)
    w.mSuspensionPreloadLength = TRUCK.suspPreload + tuning.rideHeight; // 0.05 m: spring still pushing at full droop
    w.mInertia = 0.5 * TRUCK.wheelMass * radius * radius;
    w.mAngularDamping = 0.15;
    w.mMaxBrakeTorque = 9000;
    w.mMaxHandBrakeTorque = d.z < 0 ? 5000 : 0;

    // Jolt turns frequency/damping into stiffness/damping against the *local* effective mass at
    // the contact, so the spring rate lands near 27 kN/m rather than the naive mass/4 estimate.
    // Measured in a headless Jolt probe against this exact build: static sag 0.52 m from full droop
    // leaves the frame at 1.392 m above the ground (the authored originHeight is 1.39) with the
    // suspension at 0.553 m — 0.35 m of bump and 0.47 m of droop still in hand. 1.05 Hz was 4 cm
    // too soggy and let the frame sit at 1.35 m with the belly 0.96 m up. Damping ratio 0.32 keeps
    // the body from pogo-ing on landing without going stiff.
    const spring = w.mSuspensionSpring;
    spring.mMode = Jolt.ESpringMode_FrequencyAndDamping;
    spring.mFrequency = front ? tuning.springRateFront : tuning.springRateRear;  // 1.09 Hz stock
    spring.mDamping = tuning.damping;                                            // 0.32 stock

    // Grip curves, scaled by tire pressure (see FRICTION_LONGITUDINAL / FRICTION_LATERAL for what
    // the base points are and why). 8 psi — the stock pressure — scales by exactly 1.0.
    writeFrictionCurve(w.mLongitudinalFriction, FRICTION_LONGITUDINAL, grip);
    writeFrictionCurve(w.mLateralFriction, FRICTION_LATERAL, grip);

    vehicle.mWheels.push_back(w);
    wheelSettings.push(w);
  }

  // controller: engine + 3-speed auto + 4WD diffs
  const ctrl = new Jolt.WheeledVehicleControllerSettings();
  ctrl.mEngine.mMaxTorque = TRUCK.fMaxTorque * tuning.engineTorqueScale;
  ctrl.mEngine.mMinRPM = TRUCK.idleRPM;
  ctrl.mEngine.mMaxRPM = TRUCK.maxRPM;
  // SUPERCHARGED, not turbocharged. Two things made the engine feel like it had to spool:
  //   - mInertia 0.9 was a heavy rotating assembly. 0.22 is a light blower crank: the same
  //     idle->5000 rpm blip in the air takes 0.200 s instead of 0.667 s, and a standing-start
  //     rev takes 0.275 s instead of 1.725 s.
  //   - mAngularDamping 0.55 fought every rev. 0.30 keeps the idle pinned at exactly 1200 rpm at
  //     rest (measured over 8 s, gear 0, no throttle) while letting it spool.
  // The torque curve itself is now a blower curve: positive-displacement boost from just off idle,
  // flat across the whole usable band, instead of a ramp that only woke up past 4000 rpm.
  ctrl.mEngine.mInertia = 0.22;
  ctrl.mEngine.mAngularDamping = 0.30;
  const tq = ctrl.mEngine.mNormalizedTorque;
  tq.Clear();
  // Was 900:0.55, 2000:0.82, 4200:0.95, 5600:1.0, 7000:0.78 — 1029 N·m at the 1200 rpm idle and
  // still only 1353 N·m at 2000 rpm, so the truck had to be revved before it pulled.
  // Now 0.88 at 900 rpm and 0.97 by 1500: at idle it already makes 1729 N·m and it holds 1900 N·m
  // (full boost) from 2200 to 4500 rpm, 0.97 at 6000, 0.88 at the 7000 redline.
  tq.AddPoint(900, 0.88); tq.AddPoint(1500, 0.97); tq.AddPoint(2200, 1.0);
  tq.AddPoint(4500, 1.0); tq.AddPoint(6000, 0.97); tq.AddPoint(7000, 0.88);

  ctrl.mTransmission.mMode = Jolt.ETransmissionMode_Auto;
  ctrl.mTransmission.mGearRatios.clear();
  for (const g of TRUCK.gearRatios) ctrl.mTransmission.mGearRatios.push_back(g);
  ctrl.mTransmission.mReverseGearRatios.clear();
  // REVERSE RATIO IS NEGATIVE ON PURPOSE. This Jolt build's VehicleTransmission::GetCurrentRatio()
  // returns the reverse ratio exactly as it was pushed (measured: gear -1 reported ratio +2.18),
  // so a positive 2.18 — the number that has been here since the truck was written — put POSITIVE
  // torque on the wheels: selecting reverse drove the truck forwards (22 mph in "reverse" from a
  // standstill, and the reason holding S only ever braked and crept). Pushed as -2.18 the same
  // gear reports ratio -2.18 and the truck backs up: 8.9 mph at 1 s, 12.8 mph at 1.33 s, 20.2 mph
  // at 2 s from a standstill. Forward (gear 1, ratio 2.46) is untouched.
  ctrl.mTransmission.mReverseGearRatios.push_back(-TRUCK.reverseRatio);
  // Shift a little earlier (6650 -> 6300) and quicker (0.34 -> 0.26 s) with a firmer clutch
  // (24 -> 30): less time with zero clutch torque on a climb, so it does not lose the revs and
  // bog between gears. Gear ratios and diffRatio are untouched, so 7000 rpm in 3rd is still
  // 7000/18.65 = 375 wheel rpm = 32.9 m/s = 73.7 mph.
  ctrl.mTransmission.mShiftUpRPM = 6300;
  ctrl.mTransmission.mShiftDownRPM = 2950;
  ctrl.mTransmission.mSwitchTime = 0.26;
  ctrl.mTransmission.mClutchReleaseTime = 0.18;
  ctrl.mTransmission.mSwitchLatency = 0.02;
  ctrl.mTransmission.mClutchStrength = 30.0;

  ctrl.mDifferentials.clear();
  const front = new Jolt.VehicleDifferentialSettings();
  front.mLeftWheel = WHEEL_FL; front.mRightWheel = WHEEL_FR;
  front.mDifferentialRatio = tuning.finalDrive;
  // Limited slip 1.5 -> 1.3: the diff locks (sends the torque to the wheel that still has grip)
  // at a smaller left/right speed difference, which is what a lifted wheel needs.
  front.mLeftRightSplit = 0.5; front.mLimitedSlipRatio = 1.3; front.mEngineTorqueRatio = 0.5;
  ctrl.mDifferentials.push_back(front);
  const rear = new Jolt.VehicleDifferentialSettings();
  rear.mLeftWheel = WHEEL_BL; rear.mRightWheel = WHEEL_BR;
  rear.mDifferentialRatio = tuning.finalDrive;
  rear.mLeftRightSplit = 0.5; rear.mLimitedSlipRatio = 1.3; rear.mEngineTorqueRatio = 0.5;
  ctrl.mDifferentials.push_back(rear);
  ctrl.mDifferentialLimitedSlipRatio = 1.4;   // 1.6 -> 1.4: bias torque to the slower axle sooner

  vehicle.mController = ctrl;

  // Anti-roll bars: Jolt applies impulse = (left length - right length) * mStiffness * dt, so
  // mStiffness acts like a spring in N/m between the two sides of an axle. 11000/8000 against a
  // 43.6 kN/m main spring coupled the left and right wheels so hard that lifting one wheel rolled
  // the whole truck; 3000/2200 is ≈11 % of the wheel rate, so a corner can climb a car and the
  // other three stay planted (front bar is stiffer than the rear, as on the real truck).
  vehicle.mAntiRollBars.clear();
  const barF = new Jolt.VehicleAntiRollBar();
  barF.mLeftWheel = WHEEL_FL; barF.mRightWheel = WHEEL_FR; barF.mStiffness = tuning.antiRollFront;
  const barR = new Jolt.VehicleAntiRollBar();
  barR.mLeftWheel = WHEEL_BL; barR.mRightWheel = WHEEL_BR; barR.mStiffness = tuning.antiRollRear;
  vehicle.mAntiRollBars.push_back(barF);
  vehicle.mAntiRollBars.push_back(barR);

  const constraint = new Jolt.VehicleConstraint(body, vehicle);
  // Second argument is the convex radius as a FRACTION of the tire radius (Jolt default 0.05), not
  // metres: 0.12 -> a 0.10 m round on the tire's shoulders, so a tread can roll over a ramp lip or
  // a fender edge instead of butting square against it.
  constraint.SetVehicleCollisionTester(new Jolt.VehicleCollisionTesterCastCylinder(LAYER_MOVING, 0.12));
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

  // COM offset the live body's chassis shape currently carries, and whether this Jolt build lets
  // us swap that shape at all (see applyTuning).
  let appliedCg = tuning.cgOffset;
  let cgLive = true;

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

    /**
     * Push a tuning into the live Jolt vehicle. Safe to call at any time — parked, mid-air or at
     * speed — and never rebuilds the body, the constraint or the wheels. Every value is live:
     *
     *   spring rate   -> WheelSettingsWV.mSuspensionSpring.mFrequency, per axle (FL/FR, BL/BR)
     *   damping       -> .mSuspensionSpring.mDamping, all four corners
     *   ride height   -> .mSuspensionPreloadLength = suspPreload + rideHeight, which raises or
     *                    lowers the whole truck (+0.12 m of preload lifted the frame 1.416 -> 1.537 m)
     *   travel        -> .mSuspensionMaxLength = suspMin + travel; suspMin stays at 0.20 m
     *   tire pressure -> .mRadius, .mInertia and both grip curves, per axle
     *   anti-roll     -> constraint.GetAntiRollBars().at(0|1).mStiffness
     *   engine torque -> controller.GetEngine().mMaxTorque
     *   final drive   -> controller.GetDifferentials().at(0|1).mDifferentialRatio
     *   mass          -> body.GetMotionProperties().ScaleToMass(TRUCK.mass * massScale)
     *   cg offset     -> a freshly built chassis shape (same three boxes, new COM offset) swapped
     *                    onto the live body with SetShape(..., inUpdateMassProperties = false,
     *                    Activate), which keeps mass and inertia untouched and only moves the COM.
     *                    This is the one value that needs an allocation per change; if a future
     *                    Jolt build refuses the swap it is caught, and cgOffset then stays a
     *                    build-time-only value for the rest of the session.
     *
     * Steering geometry (mMaxSteerAngle) belongs to setSteerMode and is deliberately untouched.
     * Fields that are missing or not finite numbers keep their current value, so a UI can push a
     * partial object or a half-edited slider without the rest of the truck snapping back to stock.
     */
    applyTuning(next: TruckTuning): void {
      const merged: any = { ...tuning };
      if (next && typeof next === 'object') {
        for (const key of Object.keys(merged) as (keyof TruckTuning)[]) {
          const v: any = (next as any)[key];
          if (typeof v === 'number' && Number.isFinite(v)) merged[key] = v;
        }
      }
      const t = sanitizeTuning(merged);
      tuning = t;

      // --- springs, dampers, ride height, travel, tires -------------------------------------
      for (let i = 0; i < 4; i++) {
        const front = i === WHEEL_FL || i === WHEEL_FR;
        const psi = front ? t.tirePressureFront : t.tirePressureRear;
        const w = wheelSettings[i];
        const spring = w.mSuspensionSpring;
        spring.mMode = Jolt.ESpringMode_FrequencyAndDamping;
        spring.mFrequency = front ? t.springRateFront : t.springRateRear;
        spring.mDamping = t.damping;
        w.mSuspensionPreloadLength = TRUCK.suspPreload + t.rideHeight;
        w.mSuspensionMaxLength = TRUCK.suspMin + t.travel;
        const radius = tireRadius(psi);
        w.mRadius = radius;
        w.mInertia = 0.5 * TRUCK.wheelMass * radius * radius;
        const grip = gripScale(psi);
        writeFrictionCurve(w.mLongitudinalFriction, FRICTION_LONGITUDINAL, grip);
        writeFrictionCurve(w.mLateralFriction, FRICTION_LATERAL, grip);
      }
      applyWheelVisualScale();   // converted tyres grow/shrink with the radius Jolt rolls on

      // --- anti-roll bars: bar 0 is the front axle, bar 1 the rear ---------------------------
      const bars = constraint.GetAntiRollBars();
      if (bars && bars.size() >= 2) {
        bars.at(0).mStiffness = t.antiRollFront;
        bars.at(1).mStiffness = t.antiRollRear;
      }

      // --- engine + final drive (the live objects, not the settings they were built from) ----
      const engine = controller.GetEngine();
      if (engine) engine.mMaxTorque = TRUCK.fMaxTorque * t.engineTorqueScale;
      const diffs = controller.GetDifferentials();
      if (diffs) {
        for (let i = 0; i < diffs.size(); i++) diffs.at(i).mDifferentialRatio = t.finalDrive;
      }

      // --- mass: scales inverse mass and inertia together. Ride height does not move, because
      // Jolt derives the spring rate from the local effective mass each step. ----------------
      const mp = body.GetMotionProperties();
      if (mp) mp.ScaleToMass(TRUCK.mass * t.massScale);

      // --- centre of gravity -----------------------------------------------------------------
      if (cgLive && Math.abs(t.cgOffset - appliedCg) > 1.0e-4) {
        try {
          const res = makeChassisShape(t.cgOffset);
          bodyInterface.SetShape(body.GetID(), res.Get(), false, Jolt.EActivation_Activate);
          shapeResult = res;         // the body holds its own ref; this keeps ours alive too
          appliedCg = t.cgOffset;
        } catch (err) {
          cgLive = false;            // build-time-only COM on this build; keep the rest working
        }
      }
    },

    /** The tuning the truck is running right now: what createTruck was given plus every
     *  applyTuning since. A copy — mutating it changes nothing until it is applied back. */
    getTuning(): TruckTuning {
      return { ...tuning };
    },

    drive(forward, right, brake, handbrake) {
      // Pedal deadzone. inputs.ts smooths the pedal exponentially, so a released pedal decays
      // towards 0 without ever reaching it (0.02 after 1.2 s, 0.006 after 2 s). Jolt's auto box
      // reads ANY positive throttle as "still driving" and stays in gear 1, where the idle-RPM
      // clamp pushes the truck along against its own brakes at ~2.8 mph — which is above the
      // 0.8 m/s threshold inputs.ts waits for before it will ask for reverse, so holding S just
      // held the brakes and rolled forwards: reverse never engaged. Snapping a pedal this small to
      // exactly 0 lets the box drop to neutral, the truck actually stops, and reverse comes in.
      if (Math.abs(forward) < IDLE_BRAKE_PEDAL) forward = 0;
      // Idle brake (see IDLE_BRAKE_* above): with nobody on the pedals and the truck crawling, a
      // small brake floor stops it creeping down a grade. Nothing above 1 m/s is touched.
      if (brake < IDLE_BRAKE_INPUT && handbrake < IDLE_BRAKE_INPUT && Math.abs(forward) < IDLE_BRAKE_PEDAL) {
        const v = body.GetLinearVelocity();
        if (Math.hypot(v.GetX(), v.GetY(), v.GetZ()) < IDLE_BRAKE_SPEED) brake = IDLE_BRAKE_INPUT;
      }
      // Throttle lead — the "supercharged" pedal. The pedal arrives already smoothed (inputs.ts
      // THROTTLE_RATE 3.4/s, a 0.29 s time constant: 0.25 s into a stabbed throttle the input is
      // only ~0.57), which is the spool the driver feels. The pedal itself is NOT changed; while it
      // is RISING the throttle handed to the engine is led by THROTTLE_LEAD × that step's rise, so
      // the blower goes to full throttle with the foot. At a held pedal the rise is 0 and the
      // command is exactly the pedal, so part-throttle driving, the idle brake and every probe that
      // calls drive(1, …) behave as they always did. One step is 1/120 s (main.ts FIXED_DT).
      const pedal = forward;
      if (pedal > prevPedal) forward = Math.min(1, pedal + THROTTLE_LEAD * (pedal - prevPedal));
      prevPedal = pedal;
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
        fwdMps: (() => {
          // signed speed along the body's +Z (forward) axis — reverse must read negative so the
          // brake-vs-reverse logic in inputs.ts does not brake a reversing truck
          const q = body.GetRotation();
          const qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW();
          const fx = 2 * (qx * qz + qw * qy);
          const fy = 2 * (qy * qz - qw * qx);
          const fz = 1 - 2 * (qx * qx + qy * qy);
          return v.GetX() * fx + v.GetY() * fy + v.GetZ() * fz;
        })(),
        rpm: eng.GetCurrentRPM(),
        gear: trans.GetCurrentGear(),
        suspIn, contact, airTime: 0, wheelSlip: slip,
      };
    },
  };

  // ---------- converted wheels ----------
  // Hot-swap the procedural tire + rim for the converted Firestone wheel as soon as it lands.
  // Nothing about the wheel pipeline changes: updateWheels still writes the Jolt hub transform
  // (position + quaternion) onto the group, and the GLB wheel is just a child of that group.
  //
  // Measured on this Jolt build, the hub frame's local +X points to -X of the vehicle on every
  // corner (GetWheelLocalTransform(1,0,0) comes back as -X for FL, FR, BL and BR alike), so:
  //   FR/BR sit at -X and their +X faces outboard -> the wheel goes on as authored;
  //   FL/BL sit at +X and their +X faces inboard   -> turned 180 deg about Y, which puts the
  //     rim's beadlock ring and bolts (authored on +X) outboard and the planetary hub inboard.
  //
  // The wheel is scaled by tireRadius(psi) / TRUCK.wheelRadius (exactly 1.0 at the stock 8 psi),
  // so the visible diameter keeps matching the radius Jolt rolls on when tire pressure is tuned.
  const wheelModels: THREE.Object3D[] = [];
  const wheelVisualScale = (i: number): number => {
    const front = i === WHEEL_FL || i === WHEEL_FR;
    const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
    return tireRadius(psi) / TRUCK.wheelRadius;
  };
  const applyWheelVisualScale = (): void => {
    for (let i = 0; i < wheelModels.length; i++) {
      const w = wheelModels[i];
      if (w) w.scale.setScalar(wheelVisualScale(i));
    }
  };
  void loadWheelPrototype().then((proto) => {
    if (!proto) return;                       // no GLB on disk: the procedural tire is the wheel
    for (let i = 0; i < 4; i++) {
      const wheel = proto.clone(true);        // geometry + materials are shared, the node is not
      if (i === WHEEL_FL || i === WHEEL_BL) wheel.rotation.y = Math.PI;   // outboard face on +X
      wheel.scale.setScalar(wheelVisualScale(i));
      wheelFallback[i].removeFromParent();    // procedural tire + rim + beadlock rings out
      wheelGroups[i].add(wheel);
      wheelModels[i] = wheel;
    }
    console.info('[truck] converted Firestone wheels mounted on all four hubs');
    // the procedural tire/rim/ring geometry is now referenced by nothing: give its buffers back
    tireGeo.dispose(); rimGeo.dispose(); ringGeo.dispose();
  });

  // if a converted body model is installed (./assets/models/hero/body.glb) it replaces the shell
  void tryHeroBody(root, shellGroup);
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
