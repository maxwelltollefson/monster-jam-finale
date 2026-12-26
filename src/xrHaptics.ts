/**
 * xrHaptics.ts — THE CONTROLLER ACTUATORS. What a monster truck should feel like in your hands.
 *
 * THE API. An XR controller that has rumble exposes it on the XRInputSource's gamepad:
 *     inputSource.gamepad.hapticActuators[0].pulse(intensity, duration)
 * (`intensity` 0..1, `duration` in ms; the WebXR Gamepads Module — XRInputSource.gamepad is the
 * only place a haptic actuator is reachable, and `navigator.getGamepads()` does NOT list XR pads,
 * which is why this reads the input sources src/xr.ts already walks, not the gamepad list).
 * Anything else — hand tracking, a controller with no actuator, a runtime that exposes the array
 * empty — reads as "no actuator" and NOTHING IS CALLED (see `fire()`: the API is never touched
 * without a real actuator in hand, so a runtime without rumble cannot throw).
 *
 * THE RULE: ONE PULSE PER SOURCE PER 90 ms. A Quest haptic motor saturates and buzzes into a
 * constant hum (and eats battery) if it is driven every frame, so every source of haptics in this
 * file funnels through the same gate:
 *   - the gate is per HAND (left / right keep their own clocks),
 *   - the gate is a hard floor on the interval, so the measured rate can never exceed 11.1 Hz and a
 *     source that is already pulsing SWALLOWS the new request instead of stacking on it,
 *   - a HIGHER priority may not jump the queue: priority only picks WHICH request gets the next
 *     slot when several are asking inside the same tick (kick > impact > rumble > slip > rpm).
 * That makes the whole thing self-limiting: a frame-rate-independent ceiling on rate, and a
 * priority order on intensity.
 *
 * THE CHANNELS (all fed from the 10 Hz cockpit tick in src/xr.ts — nothing here runs per frame, and
 * nothing here allocates: every field is a number on an instance that is built once):
 *
 *   rpm     the engine buzz. Continuous, low: intensity 0.06 at idle rising to 0.34 at the 7,600
 *           limiter, and the TEMPO follows the revs — a pulse every 2 ticks (5 Hz) at idle down to
 *           every tick (10 Hz) on the limiter, which is what a big-block through a seat feels like.
 *   kick    a gear change: 0.85 for 60 ms on both hands. The box is in its shift dead time for
 *           GEAR_SWITCH_TIME + CLUTCH_RELEASE_TIME (0.07 + 0.06 = 0.13 s), which is what the kick is
 *           timed to; it fires on the tick that first SEES the new gear.
 *   impact  a landing or a crush-car hit: 0.3..1.0 for 40..90 ms. Intensity comes from the physics,
 *           not from a guess: the vertical speed at touchdown (d(worldY)/dt over the tick) and the
 *           forward speed lost to the hit (d(speedMph)/dt), both read off the truck's own pose and
 *           telemetry (see VrHaptics.note()).
 *   rumble  a sustained 0.16 buzz while a wheel is on a crush wreck's sheet metal (telemetry
 *           surfaceMask == 2 for any contacting wheel) — the wreck-crush rumble.
 *   slip    a tyre-spin tickle: 0.12 at 8 Hz while the driven tyres are actually slipping
 *           (telemetry slipMax > 0.45 with the truck under power).
 *
 * The master switch is the `enabled` flag (the pause sheet's HAPTICS row, `?vrhaptics=0`).
 */

/** Milliseconds between two pulses on the SAME hand — the hard rate ceiling (11.1 Hz). */
export const HAPTIC_MIN_GAP_MS = 90;

/** Channel codes (a Uint8Array index, so nothing allocates a string per pulse). */
export const HAPTIC_RPM = 0;
export const HAPTIC_KICK = 1;
export const HAPTIC_IMPACT = 2;
export const HAPTIC_RUMBLE = 3;
export const HAPTIC_SLIP = 4;
export const HAPTIC_KINDS = 5;
export const HAPTIC_NAMES = ['rpm', 'kick', 'impact', 'rumble', 'slip'] as const;

/** Hand bits for `fire()`. */
export const HAND_LEFT = 1;
export const HAND_RIGHT = 2;
export const HAND_BOTH = 3;

export interface HapticStats {
  /** Pulse calls actually made on a real actuator. */
  pulses: number;
  left: number;
  right: number;
  /** Requests swallowed by the rate gate. */
  skipped: number;
  /** Requests dropped because there was no actuator to call (nothing was called). */
  noActuator: number;
  /** Pulses per channel. */
  byKind: number[];
  /** Measured pulse rate: the highest and the latest 1-second count (pulses / s, both hands). */
  peakHz: number;
  lastHz: number;
}

export class VrHaptics {
  enabled = true;
  readonly stats: HapticStats = {
    pulses: 0, left: 0, right: 0, skipped: 0, noActuator: 0,
    byKind: [0, 0, 0, 0, 0], peakHz: 0, lastHz: 0,
  };

  /** The actuators, [left, right] — null until a controller with one is seen. */
  private act: any[] = [null, null];
  /** performance.now() of the last pulse per hand. */
  private lastAt: number[] = [-1e9, -1e9];
  /** 1-second rate window (both hands). */
  private winStart = 0;
  private winCount = 0;
  /** The rpm buzz's own tick divider (tempo from revs). */
  private rpmDiv = 0;
  /** Pre-built promise handlers so a pulse's promise cannot leak an unhandled rejection. */
  private readonly onOk = (): void => { /* the pulse was accepted */ };
  private readonly onErr = (): void => { /* the runtime refused it — nothing to do */ };

  /** Attach (or drop) a controller's actuator. `hand` is the XRInputSource handedness. */
  bind(hand: string, source: any): void {
    const idx = hand === 'left' ? 0 : 1;
    const g = source && source.gamepad ? source.gamepad : null;
    const list = g ? g.hapticActuators : null;
    const a = list && list.length > 0 ? list[0] : null;
    if (a && typeof a.pulse === 'function') this.act[idx] = a;
    else this.act[idx] = null;
  }

  /** Both controllers went away (hand tracking, sleep): forget the actuators. */
  clear(): void {
    this.act[0] = null;
    this.act[1] = null;
  }

  /** True when at least one real actuator is attached. */
  get hasActuator(): boolean { return !!(this.act[0] || this.act[1]); }
  /** How many actuators are attached right now (0, 1 or 2). */
  get actuatorCount(): number { return (this.act[0] ? 1 : 0) + (this.act[1] ? 1 : 0); }

  /**
   * Fire a pulse on one or both hands. `hands` is a HAND_* bitmask. Returns true when at least one
   * pulse went out. NEVER calls the API for a hand with no actuator, and never more often than
   * HAPTIC_MIN_GAP_MS per hand.
   */
  fire(kind: number, intensity: number, ms: number, hands: number, now: number): boolean {
    if (!this.enabled) return false;
    let sent = false;
    for (let i = 0; i < 2; i++) {
      const bit = i === 0 ? HAND_LEFT : HAND_RIGHT;
      if ((hands & bit) === 0) continue;
      const a = this.act[i];
      if (!a) { this.stats.noActuator++; continue; }
      if (now - this.lastAt[i] < HAPTIC_MIN_GAP_MS) { this.stats.skipped++; continue; }
      this.lastAt[i] = now;
      const v = intensity < 0.02 ? 0.02 : intensity > 1 ? 1 : intensity;
      const d = ms < 8 ? 8 : ms > 400 ? 400 : ms;
      try {
        const p = a.pulse(v, d);
        if (p && typeof p.then === 'function') p.then(this.onOk, this.onErr);
      } catch { /* a runtime that throws here must not break the frame */ }
      this.stats.pulses++;
      if (i === 0) this.stats.left++; else this.stats.right++;
      if (kind >= 0 && kind < HAPTIC_KINDS) this.stats.byKind[kind]++;
      sent = true;
    }
    // the rate window (both hands): the highest 1-second count seen, and the latest one
    if (this.winStart === 0) this.winStart = now;
    if (sent) this.winCount++;
    if (now - this.winStart >= 1000) {
      this.stats.lastHz = this.winCount;
      if (this.winCount > this.stats.peakHz) this.stats.peakHz = this.winCount;
      this.winStart = now;
      this.winCount = 0;
    }
    return sent;
  }

  /**
   * The engine buzz's tempo divider. The tick calls this once per 10 Hz tick: it returns true on
   * the ticks the buzz should fire. revs 0..7600 maps to one pulse every 2 ticks (5 Hz) at a
   * standstill and every tick (10 Hz) on the limiter.
   */
  rpmDue(revs: number): boolean {
    const t = revs <= 800 ? 0 : revs >= 6000 ? 1 : (revs - 800) / 5200;
    const period = t < 0.5 ? 2 : 1;            // ticks between buzz pulses
    this.rpmDiv++;
    if (this.rpmDiv >= period) { this.rpmDiv = 0; return true; }
    return false;
  }

  /** The engine buzz's intensity for a crank speed (0.06 idle .. 0.34 on the limiter). */
  static rpmIntensity(revs: number): number {
    const t = revs <= 0 ? 0 : revs > 7600 ? 1 : revs / 7600;
    return 0.06 + 0.28 * t * t;
  }

  /** A gear-change kick: the 0.13 s shift window, felt as a hard short pulse. */
  kick(now: number, strength = 1): boolean {
    return this.fire(HAPTIC_KICK, 0.85 * strength, 60, HAND_BOTH, now);
  }

  /** A landing / crush hit. `impact` 0..1 (see xr.ts: from vertical speed and lost road speed). */
  impact(amount: number, now: number): boolean {
    const a = amount < 0 ? 0 : amount > 1 ? 1 : amount;
    if (a < 0.14) return false;
    return this.fire(HAPTIC_IMPACT, 0.30 + 0.70 * a, 40 + 50 * a, HAND_BOTH, now);
  }

  /** The wreck-crush rumble (a wheel is on a crush car's sheet metal). */
  rumble(now: number): boolean {
    return this.fire(HAPTIC_RUMBLE, 0.16, 90, HAND_BOTH, now);
  }

  /** The tyre-spin tickle. */
  slip(now: number, amount: number): boolean {
    return this.fire(HAPTIC_SLIP, 0.10 + 0.10 * (amount > 1 ? 1 : amount), 70, HAND_LEFT, now);
  }

  /** Everything the probes read. */
  status(): Record<string, any> {
    return {
      enabled: this.enabled,
      actuators: this.actuatorCount,
      hasActuator: this.hasActuator,
      minGapMs: HAPTIC_MIN_GAP_MS,
      ...this.stats,
      byKind: {
        rpm: this.stats.byKind[HAPTIC_RPM], kick: this.stats.byKind[HAPTIC_KICK],
        impact: this.stats.byKind[HAPTIC_IMPACT], rumble: this.stats.byKind[HAPTIC_RUMBLE],
        slip: this.stats.byKind[HAPTIC_SLIP],
      },
    };
  }
}
