/** Unified driver input: keyboard, gamepad, touch. Sim-first, input smoothing only on touch/keyboard ramps. */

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
const THROTTLE_RATE = 4.6;
/** 1/s: the pedal's fall rate (a lift is handed back to the engine faster than a press builds). */
const THROTTLE_RELEASE_RATE = 8.0;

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
/** Throttle ramp rate while throwing the truck into reverse (THROTTLE_RATE 3.4 = 0.29 s). */
const REVERSE_ENGAGE_RATE = 9.0;

export class Inputs {
  keys = new Set<string>();
  steerPad = 0;      // -1..1 from touch pad
  touchGas = 0;
  touchBrake = 0;
  touchSteerActive = false;
  touch = false;

  private steer = 0;
  private throttle = 0;
  private brakeVal = 0;
  private prevHandbrake = 0;
  private listeners: ((a: Action) => void)[] = [];
  private gpPrev: boolean[] = [];

  constructor(private el: HTMLElement) {
    this.touch = (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || navigator.maxTouchPoints > 1;
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
    if (this.touch) this.setupTouch();
  }

  onAction(cb: (a: Action) => void) { this.listeners.push(cb); }
  private emit(a: Action) { this.listeners.forEach((cb) => cb(a)); }

  private onKey(e: KeyboardEvent, down: boolean) {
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
      const ax = p.axes[0] ?? 0;
      const rt = p.buttons[7]?.value ?? 0;
      const lt = p.buttons[6]?.value ?? 0;
      const steer = Math.abs(ax) > 0.08 ? ax : 0;
      // edge-trigger actions
      const pressed = (i: number) => !!(p.buttons[i] && p.buttons[i].pressed);
      const edges: [number, Action][] = [[1, 'steerMode'], [3, 'camera'], [2, 'reset'], [0, 'start']];
      for (const [i, act] of edges) {
        const now = pressed(i);
        if (now && !this.gpPrev[i]) this.emit(act);
        this.gpPrev[i] = now;
      }
      const fwd = (rt > 0.02 ? rt : 0) - (lt > 0.02 ? lt : 0);
      // RIGHT STICK = the REAR axle's own steer, independent of the left stick: push it right and
      // the rear wheels point right while the fronts stay where the left stick has them (rear-only
      // steering, or a crab walk when the two sticks disagree). Standard XInput mapping: axes[0/1]
      // left stick, axes[2/3] right stick. Deadzone 0.18 so a resting stick never adds rear lock.
      const rxRaw = p.axes[2] ?? 0;
      const rear = Math.abs(rxRaw) > 0.18 ? rxRaw : 0;
      const brake = (p.buttons[0]?.pressed ? 0.0 : 0) || 0;
      return { forward: fwd, right: steer, brake, handbrake: p.buttons[0]?.pressed ? 1 : 0, rearSteer: rear };
    }
    return null;
  }

  /** Smoothed drive input for one physics step. */
  sample(dt: number): DriveInput {
    // ---- target steering ----
    const k = this.keys;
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
    let fwdTarget = 0;
    let brakeTarget = 0;
    if (k.has('w') || k.has('arrowup')) fwdTarget += 1;
    if (k.has('s') || k.has('arrowdown')) fwdTarget -= 1;
    if (this.touchGas) fwdTarget = 1;
    if (this.touchBrake) { fwdTarget = -1; }
    let hb = k.has(' ') ? 1 : 0;
    if (this.touchBrake) hb = 1;

    const gp = this.readGamepad();
    if (gp) {
      if (Math.abs(gp.right) > 0) steerTarget = gp.right;
      fwdTarget = gp.forward;
      if (gp.handbrake) hb = 1;
      if (Math.abs(gp.rearSteer ?? 0) > 0) rearSteer = gp.rearSteer as number;   // Xbox right stick → rear steer
    }

    // ---- braking vs reverse (see the reverse block at the top of the file) ----
    const speed = this.lastSpeed;
    let forward = fwdTarget;
    let brake = brakeTarget;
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
}
