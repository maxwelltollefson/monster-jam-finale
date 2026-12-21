/**
 * Inverted rollover assist — a truck that ends up on its roof always rolls off onto one side,
 * and WHICH side comes from the roll momentum it arrived with.
 *
 * Why it is needed (measured in this build): the shell hull now covers the roof, so a flipped
 * truck rests on its lid at up.y = -1.000 and stays there for ever — 3 s of settling at the start
 * pad ends with angSpeed 0.000, wheelsDown 0, and nothing in the physics left to tip it. The
 * rocking assist in main.ts cannot help either: its wheels are 1.9 m in the air, so every leg of
 * the rock just spins them. A real monster truck does not balance on its roof; the roll that put
 * it there carries it over one flank.
 *
 * What this does, and what it deliberately does not do:
 *   - It only fires on a truck that is inverted (up.y < -0.6), has NO tyre on the ground, is at
 *     rest, and is within three metres of the dirt — a truck in the air mid-flip is never
 *     touched, so a saved flip is still the driver's.
 *   - IT STANDS DOWN WHILE THE DRIVER IS ON THE PEDALS. A truck that is on its SIDE (from ~37 deg
 *     off inverted, up.y -0.82, and above) with the throttle or the steering above 0.08 is a save
 *     in progress, and every torque in this module — the tipping torque, the settle damper and the
 *     horizontal scrub — is scaled by `gain` = 1 - (smoothed input gate) x (off-the-roof blend),
 *     so it fades to nothing over ~0.12 s rather than switching. Measured on a truck at 105 deg
 *     with the throttle held: the settle damper's torque in the on-its-side band drops from
 *     114.6 kN m to 6 N m (0 steps above 1 kN m), which is what "it fights me when I try to save
 *     it" was. Flat on the roof the gate is open again: the wheels are 1.9 m in the air and the
 *     pedals do nothing, so the assist may still roll the truck off its lid.
 *   - The side is decided by the rollover momentum: the roll rate about the truck's own forward
 *     axis at the moment it went inverted, falling back to the decaying roll integral, then to
 *     the lateral velocity, and finally to a yaw-derived side. Never random, never per frame.
 *   - It applies ONE smooth torque about the forward axis. Gravity alone holds ~51 kN·m against
 *     a truck balanced on its roof edge (5443 kg x 9.81 x 0.949 m lever), which is why anything
 *     under 60 kN·m just rocks and settles back (measured: 25 kN·m and 40 kN·m do nothing).
 *     The torque ramps in over 0.18 s, fades to zero as the roll rate approaches a cap so it can
 *     never wind the truck up, and stops dead the moment the up vector is 34 degrees off
 *     inverted — from there gravity and contact finish the roll.
 *   - It then bleeds the rocking with a pure damper (torque proportional to the roll rate,
 *     opposing it, plus a horizontal scrubbing force so the truck does not skate 3-6 m sideways
 *     off the landing pad with its tyres lying flat). A damper can only ever remove energy;
 *     without it the truck arrives on its flank at 2-3 rad/s, swings through and lands back on
 *     its wheels (measured: 5 of 5 capped torque rolls from 60-120 kN·m ended upright), which is
 *     a save, not the side the driver asked for.
 *   - Upright and driving: nothing is computed, no torque is handed to Jolt, `active` stays
 *     false and `impulse` stays 0. Measured over 10 s of throttle (19.6 m/s): 0 AddTorque and 0
 *     AddForce calls attributed to this module by call stack, `impulse` 0.
 *   - LYING ON ITS FLANK: the truck now genuinely rests on its side (the flank skid boxes in
 *     src/truck.ts make 89-91 deg a stable attitude), so there is nothing left to tip. With no
 *     pedal input for `flankT` (1 s) this module applies a PURE ROTARY DAMPER about the roll axis
 *     (tau = -flankDampPerRate * roll rate, capped at flankDampMax) to stop a parked truck
 *     balancing on a skid edge: no tipping torque, no added energy, and the same input gate as
 *     everything else, so a driver rocking the truck back onto its wheels is never pushed against.
 *     It is a hold, not a righting — the way out of a flank rest is the run-end rule (src/game.ts
 *     ends a not-upright, not-moving truck after 3 s), and flankT sits well inside that window.
 *
 * Measured through the real physics path (`__MJ.stepAssisted`, tools/mjroll_probe.js), 6 rollover
 * scenarios (front flip, back flip, left roll, right roll, dead-flat invert, fast aerial flip):
 * the truck is on its side (|up.y| < 0.35, up.y at that moment -0.05..+0.05) 1.7-2.3 s after the
 * flip, never fully inverted (|up.y| > 0.9) for more than 1.05 s, and the side is the momentum's
 * side in 7 of 7 cases (roll rate +-1.2/+-2.4, lateral slide either way, and the yaw fallback).
 * A truck that arrives with a lot of roll (3.2 rad/s) rolls itself back onto its wheels, which
 * this file deliberately does not touch.
 *
 * NOT this module's doing, but worth knowing when reading the traces: in the current build a
 * truck that comes to rest on its flank (body origin ~1.0-1.2 m above the dirt, so the wheel ray
 * mounts sit 0.2-0.4 m UNDER the surface) is thrown 11-27 m into the air 0.3-1 s later. Reproduced
 * with this module never called — placing the truck at tilt 92-140 deg with `__MJ.stepSim` alone
 * launches it in 6 of 6 trials (max 18.6 m/s vertical) — and with the scrub force at 0 as well as
 * 30 kN, so it is the vehicle's wheel/suspension contact, not the assist.
 */

import type { Truck, TruckTelemetry } from './truck';

const RAD2DEG = 180 / Math.PI;

/** Tunables (exported so probes and the tuning panel can read them back). */
export const ROLLOVER_ASSIST = {
  enabled: true,
  /** Body up-vector y below which the truck counts as inverted (120 deg of tilt). */
  upY: -0.6,
  /** m/s linear speed below which an inverted truck counts as at rest. */
  restSpeed: 2.5,
  /** rad/s |angular velocity| below which an inverted truck counts as at rest. */
  restSpin: 1.0,
  /** m the body origin may be above the dirt (keeps a stalled mid-air flip out of this). */
  restHeight: 3.2,
  /** s of continuous "inverted + at rest + no tyre down" before the assist fires. */
  confirmT: 0.08,
  /** N·m tipping torque about the forward axis at full ramp. */
  tipTorque: 150000,
  /** s the tipping torque takes to ramp in (smoothstep). */
  tipRamp: 0.18,
  /** rad/s — the tipping torque fades to nothing as the roll rate approaches this. */
  tipRateCap: 1.35,
  /** deg off inverted at which the tipping torque stops and gravity takes over. */
  tipEnd: 34,
  /** N·m per rad/s of roll rate: rotary damping once the truck is going over. */
  dampPerRate: 90000,
  /** N·m cap on the damping torque. */
  dampMax: 200000,
  /** deg of tilt (from upright) between which the damper runs — the "on its flank" band. */
  dampTiltHi: 130,
  dampTiltLo: 62,
  /** rad/s |angular velocity| under which the truck counts as settled. */
  settleSpin: 0.07,
  /** s of quiet before the assist lets go of a settled truck. */
  settleT: 0.25,
  /** N per m/s of horizontal speed: the tires scrubbing as the truck goes over (a damper). */
  scrubPerSpeed: 30000,
  /** N cap on that scrubbing force. */
  scrubMax: 120000,
  /**
   * FLANK SETTLE — the truck is lying on its side with nobody on the pedals. The flank skid boxes
   * (src/truck.ts) make ~90 deg a real resting attitude, so there is nothing to tip it onto and
   * NO tipping torque is applied here: this is a pure rotary damper about the roll axis (it can
   * only ever take energy out) that stops a parked truck balancing on a skid edge and rocking.
   * The game's run-end rule waits HANG_UP_HOLD (3 s) for the same rest, longer than `flankT`, so a
   * truck that is still being damped down is never ended early. `flankInputGate` keeps it off
   * while the driver is working the pedals — a save in progress is the driver's truck, never this
   * module's — and it stays inside the `gain` gate as well.
   */
  /** deg of tilt (from upright) that count as "on its flank" — the band around 90 deg. */
  flankTiltLo: 76,
  flankTiltHi: 104,
  /** m/s body speed and rad/s |angular velocity| under which a flanked truck counts as resting. */
  flankRestSpeed: 1.0,
  flankRestSpin: 0.6,
  /** s of continuous flank + at rest + no pedal input before the flank settle engages. */
  flankT: 1.0,
  /** Smoothed input gate above which the pedals count as being worked (flank settle stands down). */
  flankInputGate: 0.05,
  /** N·m per rad/s of roll rate for the flank settle damper (pure damping: removes energy only). */
  flankDampPerRate: 26000,
  /** N·m cap on the flank settle damper. */
  flankDampMax: 40000,
  /**
   * |throttle| or |steer| above this counts as "the driver is on the pedals". While they are, a
   * truck that is on its SIDE (not flat on its roof) is being saved and this module stands down:
   * the tipping torque, the settle damper and the scrub force all fade to nothing.
   */
  inputThresh: 0.08,
  /** s time constant of that gate (a pedal tap cannot switch the assist off and on). */
  inputTau: 0.12,
  /**
   * Body up-axis band over which "flat on the roof" hands over to "on its side". On the roof the
   * wheels are 1.9 m in the air and the pedals do nothing, so the assist may still roll the truck
   * off its lid; from ~37 deg off inverted (upY -0.82) upward it is the driver's truck.
   */
  sideUpLo: -0.93,
  sideUpHi: -0.82,
  /** s hard cap on one assist (tipping + settling). */
  maxAssistT: 3.2,
  /** s of quiet after an assist before it may fire again. */
  cooldown: 0.8,
  /** s time constant of the roll-momentum memory. */
  momentumTau: 0.45,
  /** rad/s: a roll rate below this at the moment of inversion counts as "no momentum". */
  flipRateMin: 0.25,
  /** decaying roll integral (rad) below which it counts as "no momentum". */
  rollMomMin: 0.02,
  /** decaying lateral integral (m) below which it counts as "no momentum". */
  latMomMin: 0.05,
  /** s the flip roll rate stays usable as the side source. */
  flipRateLife: 2.0,
};

type Phase = 'idle' | 'tipping' | 'settling';

/** Everything the assist knows. Read-only snapshot handed out by {@link rolloverAssistState}. */
export interface RolloverAssistState {
  phase: Phase;
  /** True on a step where a torque actually went to Jolt. */
  active: boolean;
  /** +1 = rolled in the positive sense about the forward axis (the truck goes over its right). */
  dir: number;
  /** 'roll@flip' | 'roll' | 'lateral' | 'yaw' | 'none' — where this side came from. */
  side_from: string;
  momentum: number;
  assistT: number;
  /** Last torque magnitude applied (N·m) and its sign about the forward axis. */
  torque: number;
  torque_sign: number;
  /** Tilt off upright in degrees (0 = upright, 180 = on the roof). */
  tilt: number;
  confirmT: number;
  /** How many times the assist has fired since the last reset. */
  fires: number;
  /** sum |torque| * dt (N·m·s) handed to Jolt since the last reset — the zero-torque proof. */
  impulse: number;
  /** Decaying roll integral (rad) and the roll rate latched at the moment of inversion. */
  rollMom: number;
  lateralMom: number;
  flipRate: number;
  /** 0..1: how much of the player's input the gate currently sees (1 = they are on the pedals). */
  inputGate: number;
  /** 0..1: how much of this module's authority is left after the save stand-down (1 = all of it). */
  gain: number;
  /** s the truck has been lying on its flank, at rest, with nobody on the pedals. */
  flankT: number;
  /** True once the flank settle has engaged (pure damper only — see ROLLOVER_ASSIST.flankT). */
  flankArmed: boolean;
}

const S = {
  phase: 'idle' as Phase,
  active: false,
  dir: 1,
  side_from: 'none',
  assistT: 0,
  torque: 0,
  torque_sign: 0,
  tilt: 180,
  confirmT: 0,
  quietT: 0,
  cooldown: 0,
  fires: 0,
  impulse: 0,
  rollMom: 0,
  lateralMom: 0,
  flipRate: 0,
  flipRateAge: 1e9,
  wasInverted: false,
  momentum: 0,
  inputGate: 0,
  gain: 1,
  flankT: 0,
  flankArmed: false,
};

/** Reused Jolt Vec3 (one WASM object for the whole session, like main.ts's air-pitch torque). */
let torqueVec: any = null;
/** Reused Jolt Vec3 for the horizontal scrubbing force. */
let forceVec: any = null;

/** Zero every clock and latch (the probes call this between scenarios). */
export function resetRolloverAssist(): void {
  S.phase = 'idle';
  S.active = false;
  S.dir = 1;
  S.side_from = 'none';
  S.assistT = 0;
  S.torque = 0;
  S.torque_sign = 0;
  S.tilt = 180;
  S.confirmT = 0;
  S.quietT = 0;
  S.cooldown = 0;
  S.fires = 0;
  S.impulse = 0;
  S.rollMom = 0;
  S.lateralMom = 0;
  S.flipRate = 0;
  S.flipRateAge = 1e9;
  S.wasInverted = false;
  S.momentum = 0;
  S.inputGate = 0;
  S.gain = 1;
  S.flankT = 0;
  S.flankArmed = false;
}

/** Live state, as a plain copy (safe to JSON.stringify). */
export function rolloverAssistState(): RolloverAssistState {
  return {
    phase: S.phase,
    active: S.active,
    dir: S.dir,
    side_from: S.side_from,
    momentum: S.momentum,
    assistT: S.assistT,
    torque: S.torque,
    torque_sign: S.torque_sign,
    tilt: S.tilt,
    confirmT: S.confirmT,
    fires: S.fires,
    impulse: S.impulse,
    rollMom: S.rollMom,
    lateralMom: S.lateralMom,
    flipRate: S.flipRate,
    inputGate: S.inputGate,
    gain: S.gain,
    flankT: S.flankT,
    flankArmed: S.flankArmed,
  };
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Smoothstep 0..1 over [lo, hi] — the same shape truck.ts's suspension blends use. */
const smooth01 = (x: number, lo: number, hi: number): number => {
  if (!(x > lo)) return 0;
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
};

/**
 * One physics step of the assist. Call from the fixed-step loop, next to the air-pitch torque.
 *
 * @param dt      fixed step (s)
 * @param truck   the live truck (only `truck.body` is touched, and only to read + torque it)
 * @param tel     this step's telemetry (wheel contact comes from it)
 * @param groundYAt dirt height under a world x/z, for the "is it actually on the ground" gate
 * @param Jolt    the Jolt module, for the reused Vec3
 */
export function rolloverAssistStep(
  dt: number,
  truck: Truck,
  tel: TruckTelemetry,
  groundYAt: ((x: number, z: number) => number) | null,
  Jolt: any,
): void {
  S.active = false;
  S.torque = 0;
  S.torque_sign = 0;
  if (!ROLLOVER_ASSIST.enabled || !(dt > 0)) return;
  const body = truck && truck.body;
  if (!body) return;

  // ---- body frame, straight off the Jolt rotation (no allocation, no Three objects) ----
  const bq = body.GetRotation();
  const qx = bq.GetX(), qy = bq.GetY(), qz = bq.GetZ(), qw = bq.GetW();
  const upY = 1 - 2 * (qx * qx + qz * qz);
  let fx = 2 * (qx * qz + qw * qy);
  let fy = 2 * (qy * qz - qw * qx);
  let fz = 1 - 2 * (qx * qx + qy * qy);
  const fLen = Math.hypot(fx, fy, fz);
  if (!(fLen > 1e-6)) return;             // a degenerate rotation: touch nothing
  fx /= fLen; fy /= fLen; fz /= fLen;
  // horizontal "left" of the truck: worldUp x forward (the truck's +X, flattened)
  const flat = Math.hypot(fx, fz);
  const lx = flat > 1e-6 ? fz / flat : 1;
  const lz = flat > 1e-6 ? -fx / flat : 0;

  const av = body.GetAngularVelocity();
  const ax = av.GetX(), ay = av.GetY(), az = av.GetZ();
  // roll rate about the truck's own forward axis: the quantity the whole assist turns on
  const rollRate = ax * fx + ay * fy + az * fz;
  const angSpeed = Math.hypot(ax, ay, az);
  const lv = body.GetLinearVelocity();
  const vx = lv.GetX(), vy = lv.GetY(), vz = lv.GetZ();
  const linSpeed = Math.hypot(vx, vy, vz);
  const lateral = vx * lx + vz * lz;      // m/s along the truck's left
  const bp = body.GetPosition();
  const ground = groundYAt ? groundYAt(bp.GetX(), bp.GetZ()) : 0;
  const height = bp.GetY() - ground;

  /** Degrees off the roof: 0 = perfectly inverted, 90 = on a flank, 180 = upright. */
  const tiltInv = Math.acos(clamp(-upY, -1, 1)) * RAD2DEG;
  const tilt = 180 - tiltInv;
  S.tilt = tilt;

  // ---- IS THE DRIVER WORKING THE PEDALS? (the save stand-down, see ROLLOVER_ASSIST.inputThresh)
  // A truck on its side with the driver on the throttle and the steering is a save in progress.
  // Nothing in this module may push against that, so the tipping torque, the settle damper and
  // the scrub force are all scaled by `gain`, which goes to zero while the pedals are being
  // worked AND the truck is off its roof. Flat on the lid it is a different case: the wheels are
  // 1.9 m in the air and the pedals do nothing, so the assist may still roll it onto a flank.
  // Measured before this gate: a truck at 92 deg rocking under steer+throttle had the 90 kN m/rad
  // settle damper (up to 200 kN m) holding the roll rate down for the whole 5 s — the rock the
  // driver was using to right it was being damped away by the assist.
  const li = truck ? truck.lastInput : null;
  const pedal = li ? Math.max(Math.abs(li.forward), Math.abs(li.right)) : 0;
  const aGate = 1 - Math.exp(-dt / ROLLOVER_ASSIST.inputTau);
  const gateTarget = pedal > ROLLOVER_ASSIST.inputThresh ? 1 : 0;
  S.inputGate += (gateTarget - S.inputGate) * aGate;
  if (!(S.inputGate >= 0) || S.inputGate > 1) S.inputGate = clamp(S.inputGate || 0, 0, 1);
  const onSideBand = smooth01(upY, ROLLOVER_ASSIST.sideUpLo, ROLLOVER_ASSIST.sideUpHi);
  const gain = clamp(1 - S.inputGate * onSideBand, 0, 1);
  S.gain = gain;

  // ---- momentum memory: runs on every step, driving or not, so the history is always there
  // when the truck does go over. Both integrals decay with a 0.45 s time constant, so a roll that
  // happened a second ago still counts, and one from a minute ago counts for nothing.
  const decay = Math.exp(-dt / ROLLOVER_ASSIST.momentumTau);
  S.rollMom = S.rollMom * decay + rollRate * dt;
  S.lateralMom = S.lateralMom * decay + lateral * dt;

  const inverted = upY < ROLLOVER_ASSIST.upY;
  if (inverted && !S.wasInverted) {
    // the exact moment it went past the point of no return: the roll rate here IS the momentum
    if (Math.abs(rollRate) >= ROLLOVER_ASSIST.flipRateMin) {
      S.flipRate = rollRate;
      S.flipRateAge = 0;
    }
  } else if (S.flipRateAge < 1e8) {
    S.flipRateAge += dt;
  }
  S.wasInverted = inverted;

  if (S.cooldown > 0) S.cooldown = Math.max(0, S.cooldown - dt);

  /** Hand `tau` N·m about the body forward axis to Jolt. */
  const applyTorque = (tau: number): void => {
    if (Math.abs(tau) < 1) return;
    const hasTorque = typeof body.AddTorque === 'function';
    const hasImpulse = typeof body.AddAngularImpulse === 'function';
    if (!hasTorque && !hasImpulse) return;            // a build without either: stay silent
    if (!Jolt) return;
    if (!torqueVec) torqueVec = new Jolt.Vec3(0, 0, 0);
    if (hasTorque) {
      torqueVec.Set(fx * tau, fy * tau, fz * tau);
      body.AddTorque(torqueVec);
    } else {
      torqueVec.Set(fx * tau * dt, fy * tau * dt, fz * tau * dt);
      body.AddAngularImpulse(torqueVec);
    }
    S.active = true;
    S.torque = Math.abs(tau);
    S.torque_sign = tau >= 0 ? 1 : -1;
    S.impulse += Math.abs(tau) * dt;
  };

  /**
   * Horizontal scrubbing force: while the truck goes over, the tires lie on their sidewalls and
   * skate — measured 3-6 m/s of sideways slide, which is what carries a rolled truck off the
   * landing pad and down a bank instead of letting it settle. A force opposing the horizontal
   * velocity is pure damping (it can only ever remove energy) and is what a rolled truck's own
   * rubber does on dirt.
   */
  const applyScrub = (g: number): void => {
    const vh = Math.hypot(vx, vz);
    if (vh < 0.15) return;
    if (typeof body.AddForce !== 'function' || !Jolt) return;
    const k = clamp(ROLLOVER_ASSIST.scrubPerSpeed * vh, 0, ROLLOVER_ASSIST.scrubMax) * g;
    if (!(k > 1)) return;
    const f = k / vh;
    if (!forceVec) forceVec = new Jolt.Vec3(0, 0, 0);
    forceVec.Set(-vx * f, 0, -vz * f);
    body.AddForce(forceVec);
    S.active = true;
  };

  // ------------------------------------------------------------------ tipping ----
  if (S.phase === 'tipping') {
    S.assistT += dt;
    // Let go: the truck is off inverted (it is going over, or somebody righted it), it fell back
    // onto its wheels, or the assist has run its course.
    if (tiltInv > ROLLOVER_ASSIST.tipEnd) {
      S.phase = 'settling';
      S.quietT = 0;
    } else if (upY > -0.3 || S.assistT > ROLLOVER_ASSIST.maxAssistT) {
      S.phase = 'idle';
      S.cooldown = ROLLOVER_ASSIST.cooldown;
      return;
    }
  }

  if (S.phase === 'tipping') {
    // smoothstep ramp, then fade to nothing at the rate cap so the roll can never run away, and
    // faded out again by `gain` while the driver is working the pedals (a save attempt).
    const k = clamp(S.assistT / ROLLOVER_ASSIST.tipRamp, 0, 1);
    const ramp = k * k * (3 - 2 * k);
    const along = rollRate * S.dir;
    const headroom = clamp(1 - along / ROLLOVER_ASSIST.tipRateCap, 0, 1);
    applyTorque(S.dir * ROLLOVER_ASSIST.tipTorque * ramp * headroom * gain);
    return;
  }

  // ---------------------------------------------------------------- settling ----
  if (S.phase === 'settling') {
    S.assistT += dt;
    const quiet = angSpeed < ROLLOVER_ASSIST.settleSpin;
    S.quietT = quiet ? S.quietT + dt : 0;
    // Done: the truck has come to rest, it has landed back on its wheels, it is back on the roof,
    // or the hard cap is up. Either way the assist is out of the way again.
    if (S.quietT >= ROLLOVER_ASSIST.settleT
      || upY > 0.5
      || tiltInv < 8
      || S.assistT > ROLLOVER_ASSIST.maxAssistT) {
      S.phase = 'idle';
      S.cooldown = ROLLOVER_ASSIST.cooldown;
      S.confirmT = 0;
      return;
    }
    // A damper, and only about the roll axis: torque opposes the roll rate, so it can never add
    // energy and can never push the truck back over the roof edge it just came over. Faded out by
    // `gain` while the driver is on the pedals — a truck being rocked back onto its wheels must
    // not have its roll rate damped away by this module.
    const inBand = tilt < ROLLOVER_ASSIST.dampTiltHi && tilt > ROLLOVER_ASSIST.dampTiltLo;
    if (inBand) {
      const tau = clamp(-ROLLOVER_ASSIST.dampPerRate * rollRate,
        -ROLLOVER_ASSIST.dampMax, ROLLOVER_ASSIST.dampMax) * gain;
      applyTorque(tau);
      applyScrub(gain);
    }
    return;
  }

  // ------------------------------------------------------------------ flank ----
  // A truck lying ON ITS FLANK (up.y near 0 — the skid boxes make ~90 deg a real resting
  // attitude) with nobody on the pedals. Nothing is tipped here: the flank is already stable, so
  // the only thing this does is DAMP the residual rock about the roll axis. A damper can only
  // ever take energy out, so it cannot start a truck flopping about or walk it back over its
  // wheels, and the input gate (flankInputGate, then `gain`) means it is off the moment the
  // driver touches the pedals — a save in progress is the driver's truck. Its whole job is to stop
  // a parked truck balancing on a skid edge and rocking for ever, which is what the game's
  // run-end rule (src/game.ts, HANG_UP_HOLD 3 s for the same rest) is waiting on. flankT is 1 s,
  // i.e. well inside that 3 s window, so a truck that is still being settled is never ended early.
  const onFlank = tilt > ROLLOVER_ASSIST.flankTiltLo && tilt < ROLLOVER_ASSIST.flankTiltHi
    && linSpeed < ROLLOVER_ASSIST.flankRestSpeed
    && angSpeed < ROLLOVER_ASSIST.flankRestSpin
    && S.cooldown <= 0;
  const flankQuiet = onFlank && S.inputGate < ROLLOVER_ASSIST.flankInputGate;
  S.flankT = flankQuiet ? S.flankT + dt : 0;
  S.flankArmed = S.flankT >= ROLLOVER_ASSIST.flankT;
  if (S.flankArmed) {
    // torque OPPOSES the roll rate (negative sign): pure damping, no tipping torque
    const tau = clamp(-ROLLOVER_ASSIST.flankDampPerRate * rollRate,
      -ROLLOVER_ASSIST.flankDampMax, ROLLOVER_ASSIST.flankDampMax) * gain;
    applyTorque(tau);
    return;
  }

  // -------------------------------------------------------------------- idle ----
  // Fire only on a truck that is genuinely parked on its roof: inverted, no tyre touching, dead
  // still, and close to the dirt (a truck stalled inverted at the top of a jump is still flying).
  let wheelsDown = 0;
  if (tel && tel.contact) for (let i = 0; i < tel.contact.length; i++) if (tel.contact[i]) wheelsDown++;
  const parkedOnLid = inverted
    && wheelsDown === 0
    && linSpeed < ROLLOVER_ASSIST.restSpeed
    && angSpeed < ROLLOVER_ASSIST.restSpin
    && height < ROLLOVER_ASSIST.restHeight
    && S.cooldown <= 0;
  S.confirmT = parkedOnLid ? S.confirmT + dt : 0;
  if (S.confirmT < ROLLOVER_ASSIST.confirmT) return;

  // ---- the side: rollover momentum first, then lateral travel, then the yaw (deterministic) ----
  let dir = 0;
  let source = 'none';
  let momentum = 0;
  if (S.flipRateAge <= ROLLOVER_ASSIST.flipRateLife
    && Math.abs(S.flipRate) >= ROLLOVER_ASSIST.flipRateMin) {
    // the roll rate at the instant the truck went past inverted: a positive rate about the
    // forward axis carries it over its RIGHT flank (up ends pointing to the truck's left)
    dir = S.flipRate > 0 ? 1 : -1;
    momentum = S.flipRate;
    source = 'roll@flip';
  } else if (Math.abs(S.rollMom) >= ROLLOVER_ASSIST.rollMomMin) {
    dir = S.rollMom > 0 ? 1 : -1;
    momentum = S.rollMom / ROLLOVER_ASSIST.momentumTau;
    source = 'roll';
  } else if (Math.abs(S.lateralMom) >= ROLLOVER_ASSIST.latMomMin) {
    // no roll at all: fall toward the side it was sliding toward (positive lateral = to its left)
    dir = S.lateralMom > 0 ? -1 : 1;
    momentum = S.lateralMom / ROLLOVER_ASSIST.momentumTau;
    source = 'lateral';
  } else {
    // Dropped flat with no momentum at all: pick deterministically from the truck's yaw so a
    // truck dropped on its roof always lies down the same way and never dithers.
    const yaw = Math.atan2(fx, fz);
    const h = Math.sin(yaw * 12.9898) * 43758.5453;
    dir = (h - Math.floor(h)) >= 0.5 ? 1 : -1;
    source = 'yaw';
  }

  S.dir = dir;
  S.side_from = source;
  S.momentum = momentum;
  S.phase = 'tipping';
  S.assistT = 0;
  S.quietT = 0;
  S.confirmT = 0;
  S.flankT = 0;
  S.fires++;
  // The ramp starts at zero, so this step applies nothing yet: the torque eases in over tipRamp.
}
