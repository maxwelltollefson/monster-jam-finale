/** Unified driver input: keyboard, gamepad, touch. Sim-first, input smoothing only on touch/keyboard ramps. */
import {
  ACTION_CONTROLS, buttonValue, controlMapStore, readBindingValue,
} from './controlMap';

export type Action = 'steerMode' | 'camera' | 'reset' | 'start';

export interface DriveInput {
  forward: number;   // -1..1  (negative = reverse)
  right: number;     // -1..1  (positive = steer right)
  brake: number;     // 0..1
  handbrake: number; // 0..1
  /** A/D = quick-turn rear steer (4WS while held). -1 left, +1 right, 0 released. */
  rearSteer?: number;
}

const STEER_RATE = 5.2;      // how fast the steering input builds (keyboard/touch)
const STEER_RETURN = 6.5;
// ------------------------------------------------------------ throttle ramp ----
// Two rates, not one. The pedal used to be a single exponential (3.4/s, a 0.29 s time constant) in
// BOTH directions — which is why a lift took ~1.15 s to reach the deadzone where truck.ts's loose
// converter takes over (|pedal| < IDLE_BRAKE_PEDAL 0.02: measured 0.70 of the pedal still commanded
// 0.1 s after the key came up and 0.25 at 0.4 s, so the crank was still being DRIVEN for half a
// second after the driver let go). The driver asked for "a little bit more instant ... rev up
// quicker and rev down quicker": the tip-in ramp went up 35 % and the release got its own, faster
// rate, so the pedal arrives sooner going in and gets out of the engine's way coming off.
// Reverse from a standstill still uses THROTTLE_RATE (rising), so reverse keeps matching forward.
//
// THE THIRD ASK — "the engine needs to be even more responsive up and down ... they can blip the
// throttle and it will go almost instantly up and down" — measured in docs/ENGINE-RESPONSE-
// RESEARCH.md: the PEDAL was the bottleneck, not the engine. A real blip is a 100-300 ms gesture
// (Haltech "Throttle Blip Duration": "a value of 250 means a 250 ms blip"; MaxxECU blip tables) and
// a real linkage opens in 50-100 ms; this filter's 4.6/s is a 0.22 s time constant, so it only
// commanded 0.37 pedal at 100 ms into a full press (target: >= 0.9) and took 0.45 s after the key
// came up to reach the 0.02 deadzone where the crank is finally allowed to fall (target: <= 0.08 s).
// The rates are set so the filter is FASTER than the driver's finger instead of slower:
//   12/s press   -> tau 0.083 s: 0.70 of the pedal at 100 ms (with THROTTLE_LEAD 2 the engine is
//                   handed ~0.9 of full throttle a frame later), 0.95 by 250 ms
//   25/s release -> tau 0.040 s: inside the 0.02 deadzone 0.11 s after a 300 ms press (was 0.45 s),
//                   i.e. the crank starts falling 3-5 frames after the finger lifts
// Neither is a step: a 10-80 ms ramp still keeps keyboard chatter and the tuning panel's
// part-throttle tests sane, and the keyboard is digital, so a true step pedal is what once "put the
// engine on the limiter the instant the pedal was touched".
// MEASURED through this path (real key events, 120 Hz steps, truck.ts held fixed, before -> after):
//   300 ms press, AUTO from a standstill: peak 217-242 ms AFTER the key came up, 1.94-2.40 s of
//     gesture -> peak 67 ms after the keyup, 0.91 s of gesture; the pedal is at 0.98 when the key
//     comes up (was 0.755)
//   120 ms stab, AUTO: throttle handed to the engine at the end of the stab 0.197 -> 0.771 (the
//     LAUNCH_RAMP_TIME change in main.ts carries the rest), peak latency 175 -> 58 ms, gesture
//     825 -> 583 ms
//   300 ms press, manual neutral (the pit rev): peak 7,584 rpm at 192 ms after the keyup and 1.26 s
//     of gesture -> 125 ms after the keyup and 0.97 s of gesture; with the lighter crank
//     (ENGINE_INERTIA 0.50) the same press reaches the 7,600 limiter at 250 ms, i.e. BEFORE the key
//     is released — the limiter blip the driver is listening for
//   part throttle (analog pad), 30/60/80 %: the pedal still rises smoothly (max 0.027-0.072 per
//     1/120 s step), the standing-start 0-28 mph is unchanged at 2.00 s and the 50 % launch reaches
//     5 mph in 0.39 s
const THROTTLE_RATE = 12;
/** 1/s: the pedal's fall rate (a lift is handed back to the engine faster than a press builds). */
const THROTTLE_RELEASE_RATE = 25;

// ------------------------------------------------------------------ reverse ----
// "The reverse should happen almost immediately. Keep the momentum but basically lock the wheels up
// and throw it into reverse if I hold the reverse button even if I'm going forward. The reverse
// should be the same speed as forward."
//
// What it used to do: while the truck was rolling forward faster than 0.8 m/s, holding reverse just
// held the BRAKES (forward = 0, brake = 1) and waited for the truck to stop, and only then selected
// reverse — so from 20 mph the driver sat through ~1.5 s of braking before anything reversed, and
// reverse never engaged while there was still way on.
//
// What it does now: REVERSE_LOCK_TIME (0.22 s) of full lock — brake = 1 on all four AND the
// handbrake, which is the lock-up torque in truck.ts (brake straight to 1, pedal straight to 0), and
// then reverse is commanded straight away without waiting for the truck to stop. Jolt's auto box
// drops into gear -1 on the first negative input, so the reverse torque fights the forward motion
// and the truck goes forward-to-back in one continuous move.
//
// MEASURED through the real input path (__MJ.stepAssisted, keys via __MJ.press, 120 Hz), holding S
// from 21 mph:
//   full lock + throttle to 0   t = 0.008 s      (was: brake only, and it waited for a stop)
//   gear -1                     t = 0.225 s      (was 1.708 s)
//   direction reversed (fwd<=0) t = 1.375 s      (was 1.850 s)
//   20 mph IN REVERSE           t = 2.783 s      (was 3.283 s)
// and 0-20 mph from a standstill, same path: forward 1.508 s, reverse 1.508 s (ratio 1.000) with
// TRUCK.reverseRatio 2.46 (was 2.18, 11 % less torque multiplication).
//
// The stop itself is grip-limited, not logic-limited: the tires make 0.78-0.80 g on this dirt, so
// from 20 mph the truck cannot physically be going backwards in under ~1.2 s (8.94 m/s / 7.8 m/s^2)
// — the 1.375 s measured above is within 15 % of that floor, and the lock-up is what makes it read
// as "locked up and thrown into reverse" rather than as braking.
//
// The throttle is smoothed, so the reverse command arrives over ~0.11 s (REVERSE_ENGAGE_RATE)
// instead of the pedal's usual 0.29 s. That rate is used ONLY for the throw-into-reverse sequence:
// reverse from a standstill keeps the stock THROTTLE_RATE and is untouched (0-20 in 1.508 s).
// A tap of S shorter than REVERSE_LOCK_TIME only ever sees the brakes: measured, a 0.1 s tap at 20
// mph brakes to 15.5 mph, stays in gear 1 and never selects reverse.
/** Rolling-forward speed (m/s) above which holding reverse counts as "throw it into reverse". */
const REVERSE_ENGAGE_SPEED = 0.8;
/** Seconds of full lock (brakes + handbrake) before reverse is engaged while still rolling. */
const REVERSE_LOCK_TIME = 1.10;   // user: the throw into reverse should take ~1-1.5 s, 0.22 s was too fast
/** Throttle ramp rate while throwing the truck into reverse. Kept at 9.0/s (0.11 s) — the throw
 *  sequence has its own measured timing and is deliberately NOT part of the throttle-ramp retune
 *  (THROTTLE_RATE is now 12/s, so the throw ramp is no longer faster than a plain press; it is the
 *  same order and the reverse numbers are unchanged). */
const REVERSE_ENGAGE_RATE = 9.0;

// ---------------------------------------------------------------- the power-brake ----
// "If you hold the brake and the gas at the same time it should preload the converter for racing
// so you can get a good launch. Just like in real monster jam." (the player)
//
// This file's job is the INPUT CHANNEL ONLY (docs/CONVERTER-PRELOAD.md §7): both pedals have to be
// reportable at once — keyboard `w`+`s`, touch GAS+BRAKE, the pad's two triggers — and only while
// the truck is stationary, so a rolling power-brake never becomes free torque. The hold brake, the
// 3400 rpm stall and the one-step release all live in src/truck.ts (PRELOAD_* there).
/** Rolling speed (mph) under which both pedals are a power-brake. MUST match truck.ts's gate. */
const PRELOAD_MAX_MPH = 1.5;
/**
 * Hysteresis EXIT speed (mph). The pedal filters (THROTTLE_RATE 12/s, brakeVal 8/s) let the truck
 * twitch past 1.5 mph in the first 0.2 s of a live power-brake — measured through the real input
 * path, the keyboard `w`+`s` reached 2.3 mph before the brake filter had built and the state then
 * dropped. So the ENTRY gate stays at PRELOAD_MAX_MPH and an engaged hold survives up to this;
 * far below the ~20 mph rolling power-brake the gate exists to exclude.
 */
const PRELOAD_EXIT_MPH = 3.0;

export class Inputs {
  keys = new Set<string>();
  steerPad = 0;      // -1..1 from touch pad
  touchGas = 0;
  touchBrake = 0;
  touchSteerActive = false;
  touch = false;
  /**
   * THE PAD'S TWO PEDALS, READ SEPARATELY (see the note in readGamepad): `padGas` is the throttle
   * binding's own value and `padBrakeReverse` the brake/reverse one, so holding BOTH triggers can
   * be told apart from holding neither — which the signed `forward` axis cannot do. Written every
   * pad read, zeroed when no pad is connected.
   */
  padGas = 0;
  padBrakeReverse = 0;
  /** True while an engaged POWER-BRAKE hold is still in force (the hysteresis flag, see sample()). */
  pbHold = false;

  /**
   * ---- VR CONTROLLERS (src/xr.ts) ------------------------------------------------------------
   * The WebXR hand controllers are a FOURTH source feeding this same object, for the same reason
   * the gamepad is: every assist, the gearbox, the reverse lock and the 4WS logic live downstream
   * of `sample()`, so a VR cockpit that wrote its own driving path would drift out of step with
   * the flat game the first time any of that changed. src/xr.ts writes these five numbers once per
   * XR frame (allocation-free) and nothing else in the game knows they exist.
   *
   * The values are already deadzoned and clamped by the writer. `active` is false whenever no
   * controller is tracked, so a session with hand-tracking (or with the controllers asleep) falls
   * straight back to the keyboard / gamepad.
   */
  xr = {
    active: false, forward: 0, steer: 0, rearSteer: 0, handbrake: 0,
    /**
     * THE VR CONTROLLERS' GEAR-SHIFT REQUESTS: one-frame pulses, edge-detected in src/xr.ts and
     * cleared by the same frame. They live on the inputs object (not in a private field of the VR
     * module) so that the request is part of the game's input state, exactly as a pad bumper press
     * is — a probe can see it, and a future consumer reads it here instead of reaching into the VR
     * module. src/xr.ts consumes them by calling src/shift.ts's own shiftUp()/shiftDown().
     */
    shiftUp: false, shiftDown: false,
  };

  /**
   * The rear-axle steer command the last sample() handed the truck (-1..+1, + = the rear wheels
   * point right). Public so the VR cab can show it honestly: the upright handle on the right hand
   * and the rear-axle readout in the instrument panel both follow this number, which is the SAME
   * value that drives the rear axle — the mode pill (FWD / 4WS / CRAB) is read from the truck.
   */
  lastRearSteerOut = 0;

  /** Fire a driver action from outside (the VR controllers' face buttons). */
  emitAction(a: Action) { this.emit(a); }

  private steer = 0;
  private throttle = 0;
  private brakeVal = 0;
  private prevHandbrake = 0;
  private listeners: ((a: Action) => void)[] = [];
  /** Edge state of the four pad ACTIONS, keyed by CONTROL (not by button index) so a remap through
   *  the mapping screen can never re-fire or swallow an edge. */
  private gpPrev = new Map<string, boolean>();

  constructor(private el: HTMLElement) {
    this.touch = (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || navigator.maxTouchPoints > 1;
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
    if (this.touch) this.setupTouch();
    // Pad presence (see `padActive()` at the bottom of this file): hook the two events, take the
    // first sample, and announce the initial state on the next tick — the HUD that hides the
    // on-screen buttons is built later in the boot than this constructor runs.
    wirePadEvents();
    notePad(firstPad());
    try { setTimeout(() => dispatchPadState(padActiveState, padActiveId), 0); } catch { /* ignore */ }
  }

  onAction(cb: (a: Action) => void) { this.listeners.push(cb); }
  private emit(a: Action) { this.listeners.forEach((cb) => cb(a)); }

  private onKey(e: KeyboardEvent, down: boolean) {
    // A settings modal (src/controlSettings.ts) owns the keyboard while it is open: its keys must
    // not fly the truck behind the panel, and the browser's own default (arrow keys in a list,
    // Space on a focused button) must survive, so this returns before preventDefault.
    if (driverKeysSuppressed) return;
    const k = e.key.toLowerCase();
    if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)) e.preventDefault();
    if (down) {
      if (!this.keys.has(k)) {
        if (k === 'r') this.emit('steerMode');
        if (k === 'c') this.emit('camera');
        if (k === 't') this.emit('reset');
      }
      this.keys.add(k);
    } else {
      this.keys.delete(k);
    }
  }

  private setupTouch() {
    document.getElementById('touch')?.classList.add('on');
    const pad = document.getElementById('steerPad') as HTMLElement;
    const knob = document.getElementById('steerKnob') as HTMLElement;
    if (pad) {
      const rect = () => pad.getBoundingClientRect();
      let activeId = -1;
      const update = (ev: PointerEvent) => {
        const r = rect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        let dx = (ev.clientX - cx) / (r.width / 2);
        dx = Math.max(-1, Math.min(1, dx));
        this.steerPad = dx;
        this.touchSteerActive = true;
        if (knob) knob.style.transform = `translate(${dx * 52}px, 0px)`;
      };
      pad.addEventListener('pointerdown', (ev) => {
        activeId = ev.pointerId;
        pad.setPointerCapture(ev.pointerId);
        update(ev);
      });
      pad.addEventListener('pointermove', (ev) => { if (ev.pointerId === activeId) update(ev); });
      const end = (ev: PointerEvent) => {
        if (ev.pointerId !== activeId) return;
        activeId = -1; this.steerPad = 0; this.touchSteerActive = false;
        if (knob) knob.style.transform = 'translate(0px, 0px)';
      };
      pad.addEventListener('pointerup', end);
      pad.addEventListener('pointercancel', end);
    }
    const bindPedal = (id: string, set: (v: number) => void) => {
      const el = document.getElementById(id) as HTMLElement;
      if (!el) return;
      const on = (e: PointerEvent) => { e.preventDefault(); el.classList.add('down'); set(1); };
      const off = (e: PointerEvent) => { e.preventDefault(); el.classList.remove('down'); set(0); };
      el.addEventListener('pointerdown', on);
      el.addEventListener('pointerup', off);
      el.addEventListener('pointercancel', off);
      el.addEventListener('pointerleave', off);
    };
    bindPedal('gas', (v) => { this.touchGas = v; });
    bindPedal('brake', (v) => { this.touchBrake = v; });
    document.getElementById('steerMode')?.addEventListener('pointerdown', (e) => {
      e.preventDefault(); this.emit('steerMode');
    });
  }

  private readGamepad(): DriveInput | null {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const p of pads) {
      if (!p || !p.connected) continue;
      // The pad read is driven by the BINDING MAP (src/controlMap.ts): every control below asks
      // `readBindingValue(p, map.bindings[<control>])`, and with the stock map that is arithmetically
      // the reader this file has always had — `p.axes[0]` with a 0.08 deadzone, `axes[2]` with 0.18,
      // buttons 6/7 gated at 0.02, buttons 0..3 on `.pressed`. Nothing else changed.
      notePad(p);                                  // pad presence (mj-pad-state), see padActive()
      const m = controlMapStore.get();
      const b = m.bindings;
      // ---- steering: a PAIR of bindings on the same axis (default axis 0, − left / + right), so
      // one stick still drives both ways and a remapped axis keeps working on both. right − left
      // is exactly the old `|ax| > 0.08 ? ax : 0`.
      const steer = readBindingValue(p, b.steerRight) - readBindingValue(p, b.steerLeft);
      // ---- edge-triggered actions (camera / reset / steer mode / start): the same four actions on
      // the same default buttons (Y / X / B / A), but read through their bindings so a remap moves
      // them and the edge is tracked per CONTROL.
      for (const c of ACTION_CONTROLS) {
        const now = readBindingValue(p, b[c.id]) > 0.5;
        if (now && this.gpPrev.get(c.id) !== true) this.emit(c.action as Action);
        this.gpPrev.set(c.id, now);
      }
      // ---- throttle / brake: analog (RT/LT by default, a wheel's pedal axis once remapped). The
      // binding's own deadzone gates each side, which is the old `(rt > 0.02 ? rt : 0) - (lt > 0.02
      // ? lt : 0)`.
      const fwd = readBindingValue(p, b.throttle) - readBindingValue(p, b.brakeReverse);
      // ...BUT THE TWO PEDALS HAVE TO BE READABLE SEPARATELY TOO. That one signed axis is why a
      // power-brake (brake + throttle at once) was impossible on a pad: a pad that holds RT and LT
      // together reads `fwd` 0. `bothPedals` below needs each side on its own, so they are latched
      // here (same binding values, same deadzones — nothing about `fwd` changes).
      this.padGas = readBindingValue(p, b.throttle);
      this.padBrakeReverse = readBindingValue(p, b.brakeReverse);
      // RIGHT STICK = the REAR axle's own steer, independent of the left stick: push it right and
      // the rear wheels point right while the fronts stay where the left stick has them (rear-only
      // steering, or a crab walk when the two sticks disagree). Standard XInput mapping: axes[0/1]
      // left stick, axes[2/3] right stick. Deadzone 0.18 so a resting stick never adds rear lock.
      // REAR STEER INVERT (the mapping screen's flip) negates this ONE result — the same sign flip
      // a binding's own INVERT does — and nothing else: the keyboard A/D quick turn below is not a
      // pad read and never passes through here.
      let rear = readBindingValue(p, b.rearSteerRight) - readBindingValue(p, b.rearSteerLeft);
      if (m.rearSteerInvert) rear = -rear;
      const handbrake = readBindingValue(p, b.handbrake) > 0.5 ? 1 : 0;
      const brake = 0;
      return { forward: fwd, right: steer, brake, handbrake, rearSteer: rear };
    }
    // No pad at all: keep the presence flag honest (a pad unplugged between frames flips here too).
    this.padGas = 0;
    this.padBrakeReverse = 0;
    notePad(null);
    return null;
  }

  /** Smoothed drive input for one physics step. */
  sample(dt: number): DriveInput {
    // ---- target steering ----
    const k = this.keys;
    // While a settings modal holds the keyboard nothing held there may reach the truck: drop the
    // set so no key is left stuck down when the modal closes (the pad still drives — see onKey).
    if (driverKeysSuppressed) k.clear();
    let steerTarget = 0;
    // Desktop layout: LEFT/RIGHT ARROWS steer the front axle. A/D drive the REAR axle's own steer,
    // independently of the fronts (rearSteer below is the rear wheels' physical direction, +1 =
    // right). A is also a front-left key, so its rear command is the counter-steer (+1 = rear
    // right) which is what makes A a tight left quick-turn; D mirrors it. A/D held with the fronts
    // straight steers the rear axle on its own, and an arrow plus the opposite A/D is a crab walk.
    // R still cycles the steer modes for when A/D is idle.
    if (k.has('arrowleft')) steerTarget -= 1;
    if (k.has('arrowright')) steerTarget += 1;
    if (k.has('a')) steerTarget -= 1;
    if (k.has('d')) steerTarget += 1;
    if (steerTarget > 1) steerTarget = 1; else if (steerTarget < -1) steerTarget = -1;
    // A → +1 (rear points right: the counter-steer of a left quick-turn), D → -1.
    let rearSteer = (k.has('a') ? 1 : 0) - (k.has('d') ? 1 : 0);
    if (this.touchSteerActive) steerTarget = this.steerPad;

    // ---- target throttle / brake ----
    // The pad is read FIRST: it latches its two pedals separately (`padGas` / `padBrakeReverse`),
    // and the both-pedals test below needs them on the same step. Nothing between here and the old
    // call site reads `gp`, so the order of the other logic is unchanged.
    const gp = this.readGamepad();
    let fwdTarget = 0;
    let brakeTarget = 0;
    const keyGas = k.has('w') || k.has('arrowup');
    const keyBrake = k.has('s') || k.has('arrowdown');
    if (keyGas) fwdTarget += 1;
    if (keyBrake) fwdTarget -= 1;
    if (this.touchGas) fwdTarget = 1;
    if (this.touchBrake) { fwdTarget = -1; }
    let hb = k.has(' ') ? 1 : 0;
    if (this.touchBrake) hb = 1;

    // ============================================================================================
    // BOTH PEDALS = THE POWER-BRAKE (docs/CONVERTER-PRELOAD.md §7, the player's "hold the brake and
    // the gas at the same time and it preloads the converter for a good launch").
    // ============================================================================================
    // BEFORE THIS PASS NO INPUT PATH COULD PRODUCE A THROTTLE AND A BRAKE AT ONCE: `w` + `s`
    // cancelled to 0, the touch BRAKE button forced the pedal to -1 (and set the handbrake), and the
    // pad subtracted its two triggers into ONE signed axis with `brake = 0`. So the pedals are read
    // independently on all three devices here, and only when BOTH are held AND the truck is
    // stationary (< PRELOAD_MAX_MPH — a rolling power-brake must not become free torque) does the
    // state become "gas + brake": `forward = +1` through the existing rising filter, `brake = 1`
    // through the 8/s brakeVal filter, and NO reverse-lock window (today `s` alone turns into
    // REVERSE the moment the truck is under 0.8 m/s). Everything else — reverse from a standstill
    // with `s` alone, brake-only stops, the handbrake, the touch BRAKE button — is untouched.
    const bothPedals = (keyGas && keyBrake)
      || (this.touchGas > 0.5 && this.touchBrake > 0.5)
      || (this.padGas > 0.5 && this.padBrakeReverse > 0.5);
    const stationary = Math.abs(this.lastSpeed) < PRELOAD_MAX_MPH * 0.447;
    // hysteresis: ENTER under PRELOAD_MAX_MPH, STAY engaged up to PRELOAD_EXIT_MPH (see the note on
    // the constant — the pedal filters otherwise drop the state in its first 0.2 s)
    if (bothPedals && stationary) this.pbHold = true;
    else if (!bothPedals || Math.abs(this.lastSpeed) >= PRELOAD_EXIT_MPH * 0.447) this.pbHold = false;
    const powerBrakeIn = bothPedals && (stationary || this.pbHold);
    // (applied AFTER the pad / VR override below, which would otherwise overwrite the pedal:
    //  `fwdTarget = gp.forward` is 0 when a pad holds both triggers)

    // ---- WHICH PAD IS DRIVING? (see the VR block at the top of this file) --------------------------
    // A real gamepad outranks the headset's controllers while it is actually in use — the existing
    // `padActiveState` rule from the PAD PRESENCE block at the bottom of this file: connected AND it
    // produced input within the last 10 s. So a wheel or a pad on the desk keeps driving a VR
    // session, and the moment it goes quiet the controllers take over. With no pad connected at all
    // the VR controllers simply ARE the pad.
    const xrDriving = this.xr.active && (!gp || !padActiveState);
    if (gp && !xrDriving) {
      if (Math.abs(gp.right) > 0) steerTarget = gp.right;
      fwdTarget = gp.forward;
      if (gp.handbrake) hb = 1;
      if (Math.abs(gp.rearSteer ?? 0) > 0) rearSteer = gp.rearSteer as number;   // Xbox right stick → rear steer
    }
    if (xrDriving) {
      // The VR cockpit's two controllers, already deadzoned by src/xr.ts. Same four channels as the
      // pad above and in the same order, so the reverse lock / 4WS / assists below cannot tell the
      // difference between a thumbstick in a headset and a thumbstick on a desk.
      const x = this.xr;
      if (Math.abs(x.steer) > 0) steerTarget = x.steer;
      fwdTarget = x.forward;
      if (x.handbrake > 0.5) hb = 1;
      if (Math.abs(x.rearSteer) > 0) rearSteer = x.rearSteer;
    }

    // ---- braking vs reverse (see the reverse block at the top of the file) ----
    const speed = this.lastSpeed;
    let forward = fwdTarget;
    let brake = brakeTarget;
    // THE POWER-BRAKE PAIR: both pedals down and the truck stationary -> full throttle through the
    // rising filter AND full brake through the 8/s filter, with the handbrake released (brake +
    // handbrake together is truck.ts's 20000 N·m LOCK-UP state, which would pre-empt the 36000 N·m
    // preload brake). `fwdTarget` is +1 here, so the reverse-lock branch below cannot fire either.
    if (powerBrakeIn) {
      fwdTarget = 1;
      forward = 1;
      brake = 1;
      hb = 0;
    }
    let lockNow = false;        // wheels locked, waiting out REVERSE_LOCK_TIME
    let throwReverse = false;   // reverse commanded while the truck is still rolling forward
    if (fwdTarget < 0 && speed > REVERSE_ENGAGE_SPEED) {
      // WALL-CLOCK lock window: the sim can fall behind real time on a slow phone (dropped
      // catch-up steps), so accumulating sim dt stretched the 1.1 s lock into several seconds
      // there ("reverse is very very slow on iPhone but not on desktop"). Measure real time.
      const nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      if (this.reverseLockWall === 0) this.reverseLockWall = nowMs;
      this.reverseLockT = Math.max(0, (nowMs - this.reverseLockWall) / 1000);
      if (this.reverseLockT < REVERSE_LOCK_TIME) {
        forward = 0; brake = 1; lockNow = true;
      } else {
        forward = fwdTarget; brake = 0; throwReverse = true;
      }
    } else {
      this.reverseLockT = 0;
      this.reverseLockWall = 0;
    }

    // The touch BRAKE button is also the reverse button, and it sets handbrake = 1. That is right
    // during the lock window (brake + handbrake = the 20 kN·m lock brake in truck.ts), but if it
    // stays on while reversing the brakes stay locked and reverse becomes a crawl — which is
    // exactly what happened on iPhone ("reverse is a crawl on iPhone, fine on desktop": the
    // keyboard S key never sets the handbrake). Release it the moment we are no longer locking.
    if (fwdTarget < 0 && !lockNow) hb = 0;

    // ---- smoothing ----
    const rate = Math.abs(steerTarget) > Math.abs(this.steer) ? STEER_RATE : STEER_RETURN;
    this.steer += (steerTarget - this.steer) * Math.min(1, dt * rate);
    if (Math.abs(this.steer) < 0.002) this.steer = 0;
    // The throw-into-reverse ramp is faster than the pedal's (0.11 s); reverse from a standstill
    // (reverseLockT = 0) keeps the stock rising rate, so that launch is unchanged. Falling uses
    // THROTTLE_RELEASE_RATE: a lift hands the pedal back to the engine faster than a press builds
    // it (see the throttle ramp block at the top of this file).
    const rising = Math.abs(forward) > Math.abs(this.throttle);
    const throttleRate = throwReverse ? REVERSE_ENGAGE_RATE : rising ? THROTTLE_RATE : THROTTLE_RELEASE_RATE;
    this.throttle += (forward - this.throttle) * Math.min(1, dt * throttleRate);
    this.brakeVal += (Math.max(brake, hb) - this.brakeVal) * Math.min(1, dt * 8);
    if (lockNow) {
      // The lock is a step, not a ramp: brakes straight to 1 and the pedal straight to 0. Leaving
      // the pedal to decay on its own 0.29 s time constant fought the brakes — it still pushed
      // ~half throttle through the whole lock window and measured 0.28 g instead of the 0.54-0.80 g
      // the tires can actually give.
      this.brakeVal = 1;
      this.throttle = 0;
    } else if (this.wasLocked) {
      this.brakeVal = 0;       // ... and the brakes let go the instant reverse is called
    }
    this.wasLocked = lockNow;

    this.prevHandbrake = hb;
    this.lastThrottle = this.throttle;
    this.lastRearSteer = rearSteer;
    this.lastRearSteerOut = rearSteer;
    return { forward: this.throttle, right: this.steer, brake: this.brakeVal, handbrake: lockNow ? 1 : hb, rearSteer };
  }

  lastSpeed = 0;
  lastThrottle = 0;
  private lastRearSteer = 0;
  /** Seconds the reverse lock window has been running while the truck rolls forward. */
  private reverseLockT = 0;
  /** performance.now() when the current lock window started (0 = not locking). */
  private reverseLockWall = 0;
  /** True on the step after a lock-up window, so the brakes can let go at once. */
  private wasLocked = false;

  /** Pad presence for this instance (`__MJ.inputs.padActive()`), same answer as the module export. */
  padActive(): boolean { return padActive(); }
}

// ------------------------------------------------------------------------------------------------
// PAD PRESENCE — "if I Bluetooth a connection to a controller on mobile or iPhone I want the
// onscreen button to not show up." (user)
//
// The on-screen touch controls listen for `mj-pad-state` on window and/or poll `padActive()`.
//
// THE RULE: a pad is ACTIVE while at least one gamepad is connected AND IT HAS ACTUALLY PRODUCED
// INPUT within the last PAD_IDLE_MS (10 s). "Produced input" means any button or axis value moved
// by more than PAD_MOVE_EPS (0.05) since the PREVIOUS sample. Two consequences, both deliberate:
//   * a controller that is merely PAIRED and lying on the seat (the phone case: Bluetooth menu,
//     then nothing) leaves the touch controls exactly where they are, and the first press or stick
//     movement takes them away — which is the moment the driver has switched to the pad;
//   * a wheel whose pedals REST at ±1.0 is not "producing input" either, because movement is
//     measured against the previous sample and never against zero. A resting end-stop cannot fake
//     activity the way an `|axis| > 0.02` test would.
//
// `navigator.getGamepads()` is polled on every physics step (the array can go stale and the two
// events alone miss a pad that is already connected when the page boots); the events are hooked
// for the instant answer, and every FLIP of the state dispatches on window:
//     window.dispatchEvent(new CustomEvent('mj-pad-state', { detail: { active, id } }))
// once on boot with the initial value too, so a page loaded with a pad already in use settles
// without waiting for a change.
// ------------------------------------------------------------------------------------------------

/** A connected pad that has been quiet for longer than this stops counting as in use. */
const PAD_IDLE_MS = 10000;
/** How far a button/axis must move between samples to count as input. */
const PAD_MOVE_EPS = 0.05;

/**
 * True while a settings modal (the controller mapping screen, src/controlSettings.ts) is open: the
 * keyboard belongs to the panel then, so this file ignores it (no `preventDefault`, no key set, no
 * A/D quick turn, no R/C/T actions). The PAD keeps being read — the mapping screen shows a live
 * button/axis read-out and captures presses.
 */
let driverKeysSuppressed = false;
export function suppressDriverKeys(on: boolean): void { driverKeysSuppressed = on === true; }
export function driverKeysAreSuppressed(): boolean { return driverKeysSuppressed; }

let padActiveState = false;
let padActiveId = '';
/** performance.now() of the last real movement; −1 = this pad has not moved yet. */
let padLastInputAt = -1;
let padPrevId = '';
const padPrevB: number[] = [];
const padPrevA: number[] = [];
let padWired = false;

function nowMs(): number {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

/** The first connected gamepad right now, or null. Polls: the array can be stale. */
function firstPad(): Gamepad | null {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
  let pads: any;
  try { pads = navigator.getGamepads(); } catch { return null; }
  if (!pads) return null;
  for (const p of pads) { if (p && p.connected) return p as Gamepad; }
  return null;
}

function dispatchPadState(active: boolean, id: string): void {
  try {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
    window.dispatchEvent(new CustomEvent('mj-pad-state', { detail: { active, id } }));
  } catch { /* CustomEvent unavailable (a node shim) — the polled answer still works */ }
}

function updatePadActive(active: boolean, id: string): void {
  if (active === padActiveState) { padActiveId = id; return; }
  padActiveState = active;
  padActiveId = id;
  dispatchPadState(active, id);
}

function wirePadEvents(): void {
  if (padWired || typeof window === 'undefined') return;
  padWired = true;
  try {
    window.addEventListener('gamepadconnected', () => { notePad(firstPad()); });
    window.addEventListener('gamepaddisconnected', () => { notePad(firstPad()); });
  } catch { /* ignore */ }
}

/**
 * Fold one pad sample into the presence state. Allocation-free (the previous values live in two
 * reused arrays) because this runs on every physics step.
 */
function notePad(p: Gamepad | null): void {
  const t = nowMs();
  if (!p) {
    padPrevId = '';
    padPrevB.length = 0;
    padPrevA.length = 0;
    padLastInputAt = -1;
    updatePadActive(false, '');
    return;
  }
  const id = p.id || 'Gamepad';
  // A device we have not seen before: adopt its current pose as the baseline, so simply plugging a
  // pad in (or a pedal resting at an end stop) is not mistaken for a press.
  const fresh = id !== padPrevId;
  if (fresh) { padPrevId = id; padPrevB.length = 0; padPrevA.length = 0; }
  let d = 0;
  const nb = p.buttons ? p.buttons.length : 0;
  for (let i = 0; i < nb; i++) {
    const v = buttonValue(p, i);
    const prev = padPrevB[i];
    if (!fresh && prev !== undefined) { const dd = Math.abs(v - prev); if (dd > d) d = dd; }
    padPrevB[i] = v;
  }
  const na = p.axes ? p.axes.length : 0;
  for (let i = 0; i < na; i++) {
    const raw = p.axes[i];
    const v = (typeof raw === 'number' && Number.isFinite(raw)) ? raw : 0;
    const prev = padPrevA[i];
    if (!fresh && prev !== undefined) { const dd = Math.abs(v - prev); if (dd > d) d = dd; }
    padPrevA[i] = v;
  }
  padPrevB.length = nb;
  padPrevA.length = na;
  if (d > PAD_MOVE_EPS) padLastInputAt = t;
  const active = padLastInputAt >= 0 && (t - padLastInputAt) <= PAD_IDLE_MS;
  updatePadActive(active, active ? id : '');
}

/**
 * Is a controller in use right now? Polls `navigator.getGamepads()` and folds the sample into the
 * presence state, so calling this is always up to date and the `mj-pad-state` event stays in step.
 * Rule: connected AND has produced input within the last 10 s (see the block comment above).
 */
export function padActive(): boolean {
  notePad(firstPad());
  return padActiveState;
}

/** The id of the pad the last flip referred to ('' when inactive). */
export function activePadId(): string { return padActiveId; }
