/**
 * Rollover assist — a CARRY for a truck that is already rolling over, and nothing else.
 *
 * WHY IT IS WEAK NOW (user: "its too easy to roll back over ... the run should end sooner when you
 * flip"). Measured on the previous build (10 rest placements, `__MJ.stepSim` at 120 Hz, this
 * module live, tools/mjroll_probe.js): a truck DROPPED on its roof with no roll momentum at all
 * was tipped over its roof edge at 150 kN·m and put back on its wheels inside 6 s — flat on the
 * lid at yaw 90 deg reached up.y 1.000 with 4 tyres down after 5.9 s (149.7 kN·m peak, 77.5
 * kN·m·s of this module's impulse), and 5 of the 10 placements never ended a run at all in the
 * 6 s window. The cause was the two FALLBACK side branches: with no roll momentum the module
 * picked a side from the decaying LATERAL integral and, failing that, from a yaw hash, and then
 * tipped at full torque from a standstill. A real truck parked on its roof stays on its roof.
 *
 * WHAT IT DOES NOW — the carry
 *   1. IT ONLY FIRES ON ROLL THAT IS THERE RIGHT NOW. Three gates, and no fallback can stand in
 *      for any of them:
 *        (a) it really rolled over: the roll rate latched at the instant it went past inverted is
 *            at least flipRateMin (1.0 rad/s; was 0.25), or the decaying roll integral agrees
 *            (`|rollMom| / momentumTau >= flipRateMin`, rollMomMin 0.20 rad, was 0.02);
 *        (b) it is STILL rolling that way: |rollRate| in the direction of the flip is at least
 *            carryMinRate (0.4 rad/s) — a truck at rest on its roof or its flank has a roll rate
 *            of 0 and is never touched, which is what makes righting a settled truck impossible;
 *        (c) it is DOWN on the dirt (`landedInv`: inverted with the hull on the ground, body
 *            origin under landedHeight 2.45 m) — a truck turning over in the AIR is never helped.
 *      The lateral-integral and yaw-hash fallbacks are GONE. Measured after the change, the same
 *      10 rest placements: 0 fires and 0 N·m·s of impulse on every one of them that stayed put
 *      (the two flank placements it did fire on had been thrown into a real 2.6 rad/s roll by
 *      their own suspension, and the carry finished those rolls onto the wheels).
 *   2. THE TORQUE IS A NUDGE, NOT A RIGHTING. tipTorque 150 kN·m -> 90 kN·m, scaled by how much
 *      roll the truck arrived with (flipRateFull: 0.5x at the 1.0 rad/s gate, 1.0x at 2.0 rad/s),
 *      scaled AGAIN by the current roll rate (carryFade: 0 at rest, 1 at 1.2 rad/s), and faded to
 *      zero as the rate approaches tipRateCap so it can never wind the truck up. Measured peak
 *      torque on the rest placements: 0 N·m. On the momentum roll (below): 62.8 kN·m.
 *   3. IT CARRIES THE ROLL FAR ENOUGH TO FINISH IT. `tipEnd` 34 -> 130 deg off inverted. At 34 the
 *      nudge stopped 52 deg in and the truck fell back onto its lid (measured: up.y -0.61, back
 *      to -1.000, run ended); at 130 it keeps pushing until the truck is up on its wheels.
 *      `tipRateCap` 1.35 -> 4.0 rad/s: at 1.35 the headroom term was ZERO for a truck already
 *      rolling at 1.35 rad/s, i.e. a moving truck got no help while a parked one got everything —
 *      exactly backwards. The old "settle" phase (a pure roll damper that ran after the tip) is
 *      kept for the hand-over after tipEnd.
 *   4. EVERYTHING ELSE IN THE MODULE IS A PURE DAMPER — the settle damper, the horizontal scrub
 *      and the flank settle all produce a torque/force proportional to the rate they oppose, so
 *      they can only ever take energy out and cannot right a truck. The input gate (`gain`) fades
 *      every one of them to nothing while the driver is working the pedals on a truck that is on
 *      its side: a save in progress is the driver's truck (measured: a truck on its side at roll
 *      110 deg with the throttle held got 0 fires / 0 impulse from this module, rocked itself back
 *      onto four wheels after 7.4-9.4 s and the run survived with its saves credited).
 *   5. UPRIGHT AND DRIVING: nothing is computed, no torque is handed to Jolt. Measured over a
 *      0-28 mph launch plus 3 s of driving: 0 fires, 0 N·m·s of impulse, phase 'idle'.
 *
 * THE MOMENTUM CASE, MEASURED (truck resting on its back at 130 deg, given a real roll rate —
 * 2, 3 and 4 rad/s, 6 s each): with the carry it completes the roll and ends on all four wheels
 * (up.y 0.999-1.000, 4 contacts, upright at 2.5-2.9 s), 62.8-62.9 kN·m peak, 79-86 kN·m·s; with
 * this module disabled the same placement stalls and falls back flat on its lid (up.y -1.000) and
 * the run ends at 0.83-0.88 s. A truck flipped over at 150-180 deg with the same roll rates does
 * NOT get helped out: its own flat roof face kills the rotation inside 2 cm of roll, so it stays
 * on its lid and the run ends at ~1.0 s.
 *
 * LYING ON ITS FLANK: the flank skid boxes in src/truck.ts make ~90 deg a real resting attitude,
 * so there is nothing to tip. With no pedal input for `flankT` (0.6 s, was 1.0) this module
 * applies a PURE ROTARY DAMPER about the roll axis (tau = -flankDampPerRate * roll rate, capped)
 * to stop a parked truck balancing on a skid edge and rocking. `flankT` sits inside the run-end
 * window (HANG_UP_HOLD 1.8 s), and the damping is what lets the rest gate (|v| < 0.98 m/s,
 * |omega| < 0.6 rad/s) inside that window actually open.
 *
 * NOT this module's doing, but it shows up in every trace here: a truck placed at exactly 90 deg
 * of roll (up.y 0.00) is rolled back onto its wheels in ~0.5 s by its OWN suspension and wheel
 * rays — measured with this module disabled (0 fires, 0 N·m·s): up.y 0.34 -> 0.98 with a 3.1
 * rad/s roll rate. The wheel-ray mounts sit under the dirt at that attitude, so 90.0 deg is not
 * a resting state; the attitudes that do rest on the flank / roof measure 110-180 deg.
 */

import type { Truck, TruckTelemetry } from './truck';

const RAD2DEG = 180 / Math.PI;

/** Tunables (exported so probes and the tuning panel can read them back). */
export const ROLLOVER_ASSIST = {
  enabled: true,
  /** Body up-vector y below which the truck counts as inverted (120 deg of tilt). */
  upY: -0.6,
  /**
   * m the body origin may sit above the dirt for the truck to count as "DOWN on it". Measured
   * resting heights of the body origin over the dirt in this build: 1.885 flat on its roof, 2.12
   * on its back at 150 deg, 2.10 at 130 deg, 1.59 on its flank — the shell hull is what holds the
   * origin up there, so inverted it is ~2.0-2.2 m. It replaced the old 3.2 m `restHeight` (which
   * let the old tipping torque reach a truck that was still turning over in the AIR). 2.45 leaves
   * ~0.3 m over the worst resting attitude and stays under a normal jump (3-8 m).
   */
  landedHeight: 2.45,
  /** s of continuous "inverted + down on it + still rolling" before the carry engages. */
  confirmT: 0.08,
  /**
   * rad/s of CURRENT roll rate (in the direction the flip went) below which the carry will not
   * arm and above which it keeps pushing. THIS is what makes it impossible for the module to
   * right a settled truck: a truck at rest on its roof or its flank has a roll rate of 0 and is
   * never touched, however it got there.
   */
  carryMinRate: 0.4,
  /** rad/s of current roll rate at which the carry's nudge is at full strength (see carryFade). */
  carryRamp: 1.2,
  /**
   * N·m tipping torque about the forward axis at full scale. Was 150000, which lifted a truck
   * that had settled flat on its lid straight back over its roof edge; 90000 is a nudge on top of
   * momentum the truck already has (and it is scaled DOWN by how much momentum there was — see
   * flipRateFull — so a marginal roll gets ~45 kN·m, under the ~51 kN·m gravity holds it there).
   */
  tipTorque: 90000,
  /** s the tipping torque takes to ramp in (smoothstep). */
  tipRamp: 0.18,
  /**
   * rad/s — the carry fades to nothing as the roll rate approaches this. Was 1.35, which meant a
   * truck that was ALREADY ROLLING got no help at all (headroom 0 at 1.35 rad/s, while a truck
   * standing still on its lid got the full 150 kN·m — exactly backwards for a momentum nudge) and
   * a truck that was nudged off its lid never got past ~52 deg. 4.0 rad/s is a runaway guard.
   */
  tipRateCap: 4.0,
  /**
   * deg off inverted at which the carry lets go. Was 34 (stop nudging and let gravity finish),
   * which is short of the balance point: measured, a nudged truck stopped at 52 deg and fell back
   * onto its lid. 130 keeps pushing until the truck is up on its wheels (up.y 0.64).
   */
  tipEnd: 130,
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
   * The game's run-end rule waits HANG_UP_HOLD (1.8 s) for the same rest, longer than `flankT`
   * (0.6 s), so a truck that is still being damped down is never ended early. `flankInputGate` keeps it off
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
  flankT: 0.6,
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
  /**
   * rad/s: the roll rate at the moment the truck went past inverted that counts as "it really
   * rolled". Was 0.25 (a slow lean counted), which together with the removed fallbacks is what
   * let the module right a truck that had simply been parked on its roof. 1.0 rad/s is ~57 deg/s
   * of roll — the slowest flip that actually carries a truck over its roof edge.
   */
  flipRateMin: 1.0,
  /** rad/s of latched roll rate at which the nudge is at full scale (see tipTorque). */
  flipRateFull: 2.0,
  /**
   * Decaying roll integral (rad) below which it counts as "no momentum". Was 0.02 rad, which any
   * wobble cleared; 0.20 rad is ~11 deg of net roll in the last 0.45 s, which a rocking truck
   * cannot fake (its roll integral oscillates around zero).
   */
  rollMomMin: 0.20,
  /** s the flip roll rate stays usable as the side source. Was 2.0 s. */
  flipRateLife: 1.2,
};

/** The shape of the assist's tunables (the exported ROLLOVER_ASSIST is one of these). */
export type RolloverAssistTunables = typeof ROLLOVER_ASSIST;

type Phase = 'idle' | 'carry' | 'settling';

/** Everything the assist knows. Read-only snapshot handed out by {@link rolloverAssistState}. */
export interface RolloverAssistState {
  phase: Phase;
  /** True on a step where a torque actually went to Jolt. */
  active: boolean;
  /** +1 = rolled in the positive sense about the forward axis (the truck goes over its right). */
  dir: number;
  /**
   * 'roll@flip' | 'roll' | 'none' — where the momentary side came from. There is no longer a
   * 'lateral' or a 'yaw' source: with no roll momentum the tool stays 'none' and nothing fires.
   */
  side_from: string;
  momentum: number;
  /** 0..1 scale on tipTorque: 0.5 at flipRateMin, 1 at flipRateFull (0 = no moment scale). */
  momentumScale: number;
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
  /** True once the truck has been down on the dirt while inverted (an aerial flip never sets it). */
  landedInv: boolean;
}

/** The assist's mutable clock/latch set — one per instance (see createRolloverAssist). */
interface AssistState extends RolloverAssistState {
  quietT: number;
  cooldown: number;
  flipRateAge: number;
  wasInverted: boolean;
}

/** A fresh, zeroed state object (one per instance: nothing here is shared). */
function newState(): AssistState {
  return {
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
  landedInv: false,
  momentum: 0,
  momentumScale: 0,
  inputGate: 0,
  gain: 1,
  flankT: 0,
  flankArmed: false,
};
}

/** Reused Jolt Vec3 (one WASM object for the whole session, like main.ts's air-pitch torque). */
let torqueVec: any = null;
/** Reused Jolt Vec3 for the horizontal scrubbing force. */
let forceVec: any = null;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Smoothstep 0..1 over [lo, hi] — the same shape truck.ts's suspension blends use. */
const smooth01 = (x: number, lo: number, hi: number): number => {
  if (!(x > lo)) return 0;
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
};

/** Everything one assist instance is: its tunables, its own state, and the per-step update. */
export interface RolloverAssistInstance {
  /** The tunables this instance reads (the shared ROLLOVER_ASSIST by default, live-readable). */
  readonly tunables: RolloverAssistTunables;
  /** One physics step (see the module header). `pedalOverride` replaces the pedals the input gate
   *  reads — the AI passes its own, a probe can pass 0 to see the carry with nobody on the pedals. */
  step(
    dt: number, truck: Truck, tel: TruckTelemetry | null,
    groundYAt: ((x: number, z: number) => number) | null, Jolt: any,
    pedalOverride?: number,
  ): void;
  /** Zero every clock and latch (a heat start, a re-spot, the probes between scenarios). */
  reset(): void;
  /** Live state, as a plain copy (safe to JSON.stringify). */
  state(): RolloverAssistState;
}

/**
 * ONE ROLLOVER ASSIST INSTANCE. Everything the module used to keep in module scope — the phase
 * machine, the momentum memory, the flank/settle clocks — lives in this closure, so the PLAYER'S
 * truck (main.ts) and the AI'S truck (racing.ts) can each have their own without sharing a clock.
 *
 * The default `tunables` is the exported ROLLOVER_ASSIST object itself, not a copy: a probe that
 * patches it is still patching the same numbers for the instance it made, exactly as before.
 */
export function createRolloverAssist(T: RolloverAssistTunables = ROLLOVER_ASSIST): RolloverAssistInstance {
  const S = newState();
  /** Zero every clock and latch (the probes call this between scenarios). */
  const reset = (): void => {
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
    S.landedInv = false;
    S.momentum = 0;
    S.momentumScale = 0;
    S.inputGate = 0;
    S.gain = 1;
    S.flankT = 0;
    S.flankArmed = false;
  };

  /** Live state, as a plain copy (safe to JSON.stringify). */
  const state = (): RolloverAssistState => {
    return {
      phase: S.phase,
      active: S.active,
      dir: S.dir,
      side_from: S.side_from,
      momentum: S.momentum,
      momentumScale: S.momentumScale,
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
      landedInv: S.landedInv,
    };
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
  const stepFn = (
    dt: number,
    truck: Truck,
    tel: TruckTelemetry | null,
    groundYAt: ((x: number, z: number) => number) | null,
    Jolt: any,
    pedalOverride?: number,
  ): void => {
    S.active = false;
    S.torque = 0;
    S.torque_sign = 0;
    if (!T.enabled || !(dt > 0)) return;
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

    // ---- IS THE DRIVER WORKING THE PEDALS? (the save stand-down, see T.inputThresh)
    // A truck on its side with the driver on the throttle and the steering is a save in progress.
    // Nothing in this module may push against that, so the tipping torque, the settle damper and
    // the scrub force are all scaled by `gain`, which goes to zero while the pedals are being
    // worked AND the truck is off its roof. Flat on the lid it is a different case: the wheels are
    // 1.9 m in the air and the pedals do nothing, so the assist may still roll it onto a flank.
    // Measured before this gate: a truck at 92 deg rocking under steer+throttle had the 90 kN m/rad
    // settle damper (up to 200 kN m) holding the roll rate down for the whole 5 s — the rock the
    // driver was using to right it was being damped away by the assist.
    // `pedalOverride` (optional) is what the AI instance passes when it wants this instance to see a
    // different set of pedals from the body's own `lastInput`; the player's path never passes one.
    const li = truck ? truck.lastInput : null;
    const pedal = pedalOverride !== undefined
      ? Math.max(0, Number.isFinite(pedalOverride) ? Math.abs(pedalOverride) : 0)
      : (li ? Math.max(Math.abs(li.forward), Math.abs(li.right)) : 0);
    const aGate = 1 - Math.exp(-dt / T.inputTau);
    const gateTarget = pedal > T.inputThresh ? 1 : 0;
    S.inputGate += (gateTarget - S.inputGate) * aGate;
    if (!(S.inputGate >= 0) || S.inputGate > 1) S.inputGate = clamp(S.inputGate || 0, 0, 1);
    const onSideBand = smooth01(upY, T.sideUpLo, T.sideUpHi);
    const gain = clamp(1 - S.inputGate * onSideBand, 0, 1);
    S.gain = gain;

    // ---- momentum memory: runs on every step, driving or not, so the history is always there
    // when the truck does go over. Both integrals decay with a 0.45 s time constant, so a roll that
    // happened a second ago still counts, and one from a minute ago counts for nothing.
    const decay = Math.exp(-dt / T.momentumTau);
    S.rollMom = S.rollMom * decay + rollRate * dt;
    S.lateralMom = S.lateralMom * decay + lateral * dt;

    const inverted = upY < T.upY;
    if (inverted && !S.wasInverted) {
      // the exact moment it went past the point of no return: the roll rate here IS the momentum
      if (Math.abs(rollRate) >= T.flipRateMin) {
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
      const k = clamp(T.scrubPerSpeed * vh, 0, T.scrubMax) * g;
      if (!(k > 1)) return;
      const f = k / vh;
      if (!forceVec) forceVec = new Jolt.Vec3(0, 0, 0);
      forceVec.Set(-vx * f, 0, -vz * f);
      body.AddForce(forceVec);
      S.active = true;
    };

    // --------------------------------------------------------------------- carry ----
    // THE NUDGE. It exists for one case only: a truck that rolled over with real momentum and is
    // still rolling the way it went — the push finishes that roll and puts it back on its wheels,
    // which is the save the driver earned. Everything about it is gated on the roll still being
    // there, so it cannot start, and cannot continue, on a truck that has settled.
    if (S.phase === 'carry') {
      S.assistT += dt;
      const along = rollRate * S.dir;
      // Let go: the truck is up past tipEnd (on its wheels — the roll is finished), the roll has
      // STALLED (along has gone: it is settling on its roof or its flank, so from here on it is the
      // run-end rule's business, not this module's), or the hard cap is up.
      if (tiltInv > T.tipEnd) {
        S.phase = 'settling';
        S.quietT = 0;
      } else if (along < T.carryMinRate * 0.5
        || S.assistT > T.maxAssistT) {
        S.phase = 'idle';
        S.cooldown = T.cooldown;
        return;
      }
    }

    if (S.phase === 'carry') {
      // smoothstep ramp, then three separate reasons it fades to nothing:
      //   carryFade  — the CURRENT roll rate in the direction of travel (0 at rest, 1 at carryRamp):
      //                with no roll there is no torque, whatever the momentum memory says;
      //   headroom   — the roll rate approaching tipRateCap, so it can never wind the truck up;
      //   gain       — the driver is on the pedals with the truck on its side (a save in progress).
      // `S.momentumScale` is how much roll the truck actually arrived with: 0.5 at the flipRateMin
      // gate, 1.0 at flipRateFull. All of it used to be a flat 150 kN·m for anything, momentum or
      // not, which is what rolled a truck that had merely been parked on its roof back over.
      const k = clamp(S.assistT / T.tipRamp, 0, 1);
      const ramp = k * k * (3 - 2 * k);
      const along = rollRate * S.dir;
      const carryFade = clamp(along / T.carryRamp, 0, 1);
      const headroom = clamp(1 - along / T.tipRateCap, 0, 1);
      applyTorque(S.dir * T.tipTorque * ramp * carryFade * headroom
        * S.momentumScale * gain);
      return;
    }

    // ---------------------------------------------------------------- settling ----
    // The hand-over after the carry lets go: nothing but a damper, so a truck that lands on its
    // wheels has its residual rock bled instead of bouncing back over. The band it can act in is
    // tilt 62-130 deg (up.y 0.47 down to -0.64), i.e. the flank — a truck the carry just finished
    // arrives past it and is never slowed by it. `upY > 0.5` -> `upY > 0.9`: at 0.5 the phase used
    // to end on the same step the carry handed over (tipEnd is 130 deg off inverted, up.y 0.64),
    // which left the damper unreachable.
    if (S.phase === 'settling') {
      S.assistT += dt;
      const quiet = angSpeed < T.settleSpin;
      S.quietT = quiet ? S.quietT + dt : 0;
      // Done: the truck has come to rest, it is up on its wheels, it is back on the roof, or the
      // hard cap is up. Either way the assist is out of the way again.
      if (S.quietT >= T.settleT
        || upY > 0.9
        || tiltInv < 8
        || S.assistT > T.maxAssistT) {
        S.phase = 'idle';
        S.cooldown = T.cooldown;
        S.confirmT = 0;
        return;
      }
      // A damper, and only about the roll axis: torque opposes the roll rate, so it can never add
      // energy and can never push the truck back over the roof edge it just came over. Faded out by
      // `gain` while the driver is on the pedals — a truck being rocked back onto its wheels must
      // not have its roll rate damped away by this module.
      const inBand = tilt < T.dampTiltHi && tilt > T.dampTiltLo;
      if (inBand) {
        const tau = clamp(-T.dampPerRate * rollRate,
          -T.dampMax, T.dampMax) * gain;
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
    // run-end rule (src/game.ts, HANG_UP_HOLD 1.8 s for the same rest) is waiting on. flankT is
    // 0.6 s, i.e. well inside that window, so a truck that is still being settled is never ended
    // early — and the damping is what lets the rest gate (|v| < 0.98 m/s, |omega| < 0.6 rad/s)
    // inside the window actually open.
    const onFlank = tilt > T.flankTiltLo && tilt < T.flankTiltHi
      && linSpeed < T.flankRestSpeed
      && angSpeed < T.flankRestSpin
      && S.cooldown <= 0;
    const flankQuiet = onFlank && S.inputGate < T.flankInputGate;
    S.flankT = flankQuiet ? S.flankT + dt : 0;
    S.flankArmed = S.flankT >= T.flankT;
    if (S.flankArmed) {
      // torque OPPOSES the roll rate (negative sign): pure damping, no tipping torque
      const tau = clamp(-T.flankDampPerRate * rollRate,
        -T.flankDampMax, T.flankDampMax) * gain;
      applyTorque(tau);
      return;
    }

    // -------------------------------------------------------------------- idle ----
    // ARMING THE CARRY. Three things must all be true, and no fallback of any kind can stand in
    // for the third one:
    //   (a) it rolled over for real — the roll rate latched at the instant it went past inverted is
    //       at least flipRateMin (1.0 rad/s), or the decaying roll integral says the same;
    //   (b) it is STILL rolling that way NOW — |rollRate| in the direction of the flip is at least
    //       carryMinRate. A truck that has settled on its roof or its flank has no roll rate and is
    //       never touched, so nothing here can right it;
    //   (c) it is DOWN on it — the shell hull is on the dirt, so a truck turning over in the AIR is
    //       never helped (that would make every aerial flip easier, which nobody asked for).
    // The old lateral-integral and yaw-hash fallbacks are gone: with no momentum the answer is
    // nothing at all (they were what picked a side for a truck parked on its roof and tipped it
    // back onto its wheels — measured up.y 1.000, 4 tyres, 5.9 s, 77.5 kN·m·s of impulse).
    const anyWheel = !!(tel && tel.contact && (tel.contact[0] || tel.contact[1] || tel.contact[2] || tel.contact[3]));
    if (upY > 0.5) S.landedInv = false;                        // back on its wheels: next flip is new
    else if (inverted && (height < T.landedHeight || anyWheel)) S.landedInv = true;

    let dir = 0;
    let source = 'none';
    let momentum = 0;
    if (S.flipRateAge <= T.flipRateLife
      && Math.abs(S.flipRate) >= T.flipRateMin) {
      // the roll rate at the instant the truck went past inverted: a positive rate about the
      // forward axis carries it over its RIGHT flank (up ends pointing to the truck's left)
      dir = S.flipRate > 0 ? 1 : -1;
      momentum = S.flipRate;
      source = 'roll@flip';
    } else {
      const momRate = S.rollMom / T.momentumTau;
      if (Math.abs(S.rollMom) >= T.rollMomMin
        && Math.abs(momRate) >= T.flipRateMin) {
        dir = S.rollMom > 0 ? 1 : -1;
        momentum = momRate;
        source = 'roll';
      }
    }
    const armed = dir !== 0
      && inverted
      && S.landedInv
      && rollRate * dir >= T.carryMinRate
      && S.cooldown <= 0;
    S.confirmT = armed ? S.confirmT + dt : 0;
    if (!armed || S.confirmT < T.confirmT) {
      // No roll momentum, or it has stopped rolling, or it is still in the air: leave the truck
      // exactly where it is. Nothing is handed to Jolt, `fires`/`impulse` stay put, `side_from`
      // reads 'none'.
      S.side_from = 'none';
      S.momentum = 0;
      S.momentumScale = 0;
      return;
    }

    S.dir = dir;
    S.side_from = source;
    S.momentum = momentum;
    // the nudge scales with how much roll the truck actually arrived with: 0.5 at the gate,
    // 1.0 at flipRateFull, never 0 (the gate above guarantees |momentum| >= flipRateMin)
    S.momentumScale = clamp(Math.abs(momentum) / T.flipRateFull, 0.25, 1);
    S.phase = 'carry';
    S.assistT = 0;
    S.quietT = 0;
    S.confirmT = 0;
    S.flankT = 0;
    S.fires++;
    // The ramp starts at zero, so this step applies nothing yet: the torque eases in over tipRamp.
  }

  return {
    tunables: T,
    step(dt, truck, tel, groundYAt, Jolt, pedalOverride) {
      stepFn(dt, truck, tel, groundYAt, Jolt, pedalOverride);
    },
    reset,
    state,
  };
}

// ------------------------------------------------------------- the player's instance ---
/**
 * THE PLAYER'S ASSIST — the one `src/main.ts` calls (`rolloverAssistStep(dt, truck, tel,
 * terrainYAt, ctx.Jolt)`), kept as module-level exports so nothing in main.ts changed. It is a
 * plain default instance of createRolloverAssist(), with the same ROLLOVER_ASSIST numbers.
 */
const playerAssist = createRolloverAssist();

/** Zero every clock and latch (the probes call this between scenarios). */
export function resetRolloverAssist(): void {
  playerAssist.reset();
}

/** Live state, as a plain copy (safe to JSON.stringify). */
export function rolloverAssistState(): RolloverAssistState {
  return playerAssist.state();
}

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
  tel: TruckTelemetry | null,
  groundYAt: ((x: number, z: number) => number) | null,
  Jolt: any,
): void {
  playerAssist.step(dt, truck, tel, groundYAt, Jolt);
}
