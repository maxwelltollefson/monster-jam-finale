/** Unified driver input: keyboard, gamepad, touch. Sim-first, input smoothing only on touch/keyboard ramps. */

export type Action = 'steerMode' | 'camera' | 'reset' | 'start';

export interface DriveInput {
  forward: number;   // -1..1  (negative = reverse)
  right: number;     // -1..1  (positive = steer right)
  brake: number;     // 0..1
  handbrake: number; // 0..1
}

const STEER_RATE = 5.2;      // how fast the steering input builds (keyboard/touch)
const STEER_RETURN = 6.5;
const THROTTLE_RATE = 3.4;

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
      const brake = (p.buttons[0]?.pressed ? 0.0 : 0) || 0;
      return { forward: fwd, right: steer, brake, handbrake: p.buttons[0]?.pressed ? 1 : 0 };
    }
    return null;
  }

  /** Smoothed drive input for one physics step. */
  sample(dt: number): DriveInput {
    // ---- target steering ----
    const k = this.keys;
    let steerTarget = 0;
    if (k.has('a') || k.has('arrowleft')) steerTarget -= 1;
    if (k.has('d') || k.has('arrowright')) steerTarget += 1;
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
    }

    // braking vs reverse: if rolling forward and asking to go back -> brake
    const speed = this.lastSpeed;
    let forward = fwdTarget;
    let brake = brakeTarget;
    if (fwdTarget < 0 && speed > 0.8) { forward = 0; brake = 1; }

    // ---- smoothing ----
    const rate = Math.abs(steerTarget) > Math.abs(this.steer) ? STEER_RATE : STEER_RETURN;
    this.steer += (steerTarget - this.steer) * Math.min(1, dt * rate);
    if (Math.abs(this.steer) < 0.002) this.steer = 0;
    this.throttle += (forward - this.throttle) * Math.min(1, dt * THROTTLE_RATE);
    this.brakeVal += (Math.max(brake, hb) - this.brakeVal) * Math.min(1, dt * 8);

    this.prevHandbrake = hb;
    this.lastThrottle = this.throttle;
    return { forward: this.throttle, right: this.steer, brake: this.brakeVal, handbrake: hb };
  }

  lastSpeed = 0;
  lastThrottle = 0;
}
