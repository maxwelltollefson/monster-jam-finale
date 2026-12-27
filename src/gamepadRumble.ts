/**
 * gamepadRumble.ts — THE GAMEPAD'S OWN MOTORS. Standard Gamepad API rumble for the seat-of-the-pants
 * layer the screen cannot give you: you LANDED.
 *
 * THE API. A gamepad that can vibrate exposes `gamepad.vibrationActuator`:
 *
 *     actuator.playEffect('dual-rumble', { duration, startDelay, strongMagnitude, weakMagnitude })
 *
 * `dual-rumble` drives TWO motors: the STRONG (low-frequency, whole-rumble-pack) motor and the WEAK
 * (high-frequency) one. Everything here is built on that split, because it is the honest way to say
 * what a monster truck does:
 *
 *   strong  the CHASSIS THUD. It is the landing impact — the same number that drives the audio
 *           thump, the camera kick and the dust ring in main.ts: `s = min(1, |vy| / 11)`.
 *   weak    the TYRE / SUSPENSION CHATTER. Scaled by the same impact, then by how much the tyres
 *           were actually working at touch-down (mean wheel slip and road speed) — a dead-vertical
 *           drop from a standstill is a thud, a quarter-mile jump landed sideways at 40 mph is a
 *           thud WITH a rattle on top.
 *
 * THE CURVE IS CONTINUOUS, NOT A SWITCH (this is the "intelligently implemented" part):
 *
 *   impact   strong            weak (chatter 1.0)   duration
 *   0.10     0.12              0.02                 56 ms    <- barely a tick
 *   0.30     0.26              0.15                 88 ms
 *   0.50     0.43              0.33                 120 ms
 *   0.80     0.76              0.70                 179 ms
 *   1.00     1.00              1.00                 220 ms   <- a full slam
 *
 * Everything is scaled again by the RUMBLE setting (Off / Low / Normal / Strong = 0 / 0.45 / 0.75 / 1),
 * and the duration is capped at RUMBLE_MAX_MS.
 *
 * THE GATES (rough dirt must never machine-gun the motors):
 *   - an impact below RUMBLE_MIN_IMPACT (0.10) is not a landing, it is a washboard crest — no call;
 *   - a hard REFRACTORY period (90 ms) between ANY two effects, and a longer one (220 ms) after a
 *     SMALL landing, so a truck skipping across whoops ticks at ~4.5 Hz instead of 60;
 *   - nothing is called per FRAME: one `playEffect` per LANDING EVENT (a physics-step edge), and the
 *     module allocates nothing per frame (typed-array state only, no closures built in frame());
 *   - a pad that refuses an effect (`playEffect` rejects) is remembered and never called again, so a
 *     half-implemented rumble driver cannot spam the console;
 *   - a pad with no `vibrationActuator` at all (iOS Safari, an old driver, a pad without motors) is
 *     ignored silently — nothing is called, nothing throws, `noActuator` is counted. SILENTLY IN
 *     THE FRAME LOOP, NOT ON SCREEN: `diagnoseRumble()` gives the CONTROLS row the exact reason
 *     (its `note` is non-empty only when a pad IS connected and cannot be driven), because on an
 *     iPhone the pad works perfectly and only the motors are unreachable — see `actuatorApiPresent`.
 *
 * WHICH PAD. More than one can be connected, so the module keeps a slot per index (the array is
 * capped at 4) and remembers the LAST pad that produced input within the last 10 s — the same rule
 * src/inputs.ts uses for the touch overlay. If that pad has no actuator, the first connected pad
 * that DOES is used (a wheel plus a rumbling pad still rumbles); if there is none, silence.
 * NOTE the browser rule: `navigator.getGamepads()` does NOT list a pad until it has produced its
 * first input report — a Bluetooth pad has to be woken with a button press before any of this can
 * see it. The settings row says so.
 *
 * THE OTHER THINGS A TRUCK DOES (cheap, and only off the same gate):
 *   crush   a pulse on a crush-car hit / obstacle collision, from the audio one-shot counter
 *           (`audio.eventCounts().crush` — the single place that already knows sheet metal moved):
 *           strong 0.30, weak 0.16, 55 ms, at most every 120 ms.
 *   slam    a chassis buzz when the suspension really stops (`eventCounts().bottomOut`): strong
 *           0.42, weak 0.20, 80 ms, at most every 240 ms — and SUPPRESSED for 400 ms after a landing,
 *           because a landing already carries its own bottom-out term and one thud is better than
 *           two.
 * There is deliberately NO continuous engine rumble: it would be a vibration call every frame or a
 * second timer, on a phone-first build with a hard frame budget. The VR controllers' engine buzz
 * lives in src/xrHaptics.ts and is untouched — that path drives `inputSource.gamepad.hapticActuators`
 * (a different API, a different device, its own rate gate), and nothing here touches it.
 *
 * NOTHING IS IMPORTED. localStorage is guarded, the Gamepad API is feature-detected on EVERY call,
 * so this module loads and runs in a page (or a test shim) with no `navigator`, no pads and no
 * vibration at all.
 */

/** localStorage key (same shape as quality.ts's `mj-graphics-v1`). */
export const RUMBLE_KEY = 'mj-rumble-v1';

/** The setting's values, weakest to strongest. */
export const RUMBLE_LEVELS = ['off', 'low', 'normal', 'strong'] as const;
export type RumbleLevel = (typeof RUMBLE_LEVELS)[number];
export const RUMBLE_LABELS: Record<RumbleLevel, string> = {
  off: 'OFF', low: 'LOW', normal: 'NORMAL', strong: 'STRONG',
};
/** Defaults to the middle: felt on a real pad, never overwhelming on a desk test. */
export const RUMBLE_DEFAULT: RumbleLevel = 'normal';
/** Magnitude scale per level ('off' is checked BEFORE anything else, so its 0 is never a divisor). */
const LEVEL_SCALE: Record<RumbleLevel, number> = { off: 0, low: 0.45, normal: 0.75, strong: 1 };

/** Below this an "impact" is a washboard crest, not a landing: nothing is called. */
export const RUMBLE_MIN_IMPACT = 0.1;
/** Hard floor between ANY two effects (11.1 Hz ceiling, the same rate xrHaptics.ts uses). */
export const RUMBLE_REFRACTORY_MS = 90;
/** After a SMALL landing the motors wait this long: crest-skips cannot rattle at frame rate. */
export const RUMBLE_CHATTER_GAP_MS = 220;
/** An impact under this counts as "small" for the longer gap above. */
export const RUMBLE_CHATTER_BELOW = 0.3;
/** No single effect may last longer than this. */
export const RUMBLE_MAX_MS = 240;
/** Crush / slam channels wait longer than a landing does, so they can never dominate it. */
export const RUMBLE_CRUSH_GAP_MS = 120;
export const RUMBLE_SLAM_GAP_MS = 240;
/** A bottom-out this soon after a landing is the landing's own bottom-out: no second effect. */
export const RUMBLE_SLAM_AFTER_LAND_MS = 400;
/** A pad quiet for longer than this stops counting as the one in use (matches inputs.ts). */
export const RUMBLE_PAD_IDLE_MS = 10000;

const PAD_MOVE_EPS = 0.05;
const PAD_SLOTS = 4;
const PAD_BTN_CAP = 32;
const PAD_AXIS_CAP = 8;
/** Scan the pads every 8th frame (7.5 Hz at 60): a per-frame scan buys nothing for a landing. */
const PAD_POLL_MASK = 7;

/** Effect kinds (a number, so the log ring needs no strings). */
export const RUMBLE_KIND_LANDING = 0;
export const RUMBLE_KIND_CRUSH = 1;
export const RUMBLE_KIND_SLAM = 2;
export const RUMBLE_KIND_NAMES = ['landing', 'crush', 'slam'] as const;

const LOG_CAP = 16;
const NO_ACTUATOR = 0;
const MODE_DUAL = 1;
const MODE_PULSE = 2;

export interface RumbleStats {
  /** Effects actually handed to a real actuator. */
  fired: number;
  landings: number;
  crush: number;
  slam: number;
  /** Landings under RUMBLE_MIN_IMPACT — counted, never fired. */
  small: number;
  /** Requests swallowed by the refractory gate. */
  gated: number;
  /** Requests dropped because the setting is OFF. */
  off: number;
  /** Requests dropped because no connected pad had an actuator (iOS, an old driver, no pad). */
  noActuator: number;
  /** Effects a pad's actuator refused (a rejected promise or a throw) — it is muted after this. */
  refused: number;
}

// ------------------------------------------------------------------------- the setting ----

function clamp01(n: number): number {
  return !(n > 0) ? 0 : n > 1 ? 1 : n;
}

/** Narrow any stored/typed value to a level. Never throws, never returns undefined. */
export function normalizeRumbleLevel(v: any): RumbleLevel {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  for (let i = 0; i < RUMBLE_LEVELS.length; i++) if (RUMBLE_LEVELS[i] === s) return RUMBLE_LEVELS[i];
  return RUMBLE_DEFAULT;
}

/** The persisted level (defaults to NORMAL when nothing is stored, or when storage is unavailable). */
export function readRumbleLevel(): RumbleLevel {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      const raw = localStorage.getItem(RUMBLE_KEY);
      if (raw !== null && raw !== '') return normalizeRumbleLevel(raw);
    }
  } catch { /* private mode / a node shim: the default is fine */ }
  return RUMBLE_DEFAULT;
}

/** Persist a level and return the value that stuck (never throws). */
export function writeRumbleLevel(v: any): RumbleLevel {
  const lv = normalizeRumbleLevel(v);
  try {
    if (typeof localStorage !== 'undefined' && localStorage) localStorage.setItem(RUMBLE_KEY, lv);
  } catch { /* ignore */ }
  return lv;
}

// --------------------------------------------------------------- the physics -> motor curves ----

/**
 * How long the effect lasts, from the landing impact alone. 45 ms for a nudge, 220 ms for a slam,
 * never over RUMBLE_MAX_MS. Continuous and monotonic: a bigger drop is a longer, harder rumble.
 */
export function rumbleDurationMs(impact: number): number {
  const s = clamp01(impact);
  const ms = 45 + 175 * Math.pow(s, 1.2);
  return ms > RUMBLE_MAX_MS ? RUMBLE_MAX_MS : ms;
}

/** The LOW (strong) motor: the chassis thud. 0.16 at a tick .. 1.00 at a full slam, pre-level-scale. */
export function rumbleStrong(impact: number): number {
  const s = clamp01(impact);
  return clamp01(0.16 + 0.84 * Math.pow(s, 1.35));
}

/**
 * The HIGH (weak) motor: tyre and suspension chatter. Powered by the impact, then by how much the
 * tyres were actually working at touch-down — `chatter` is 0..1 (mean wheel slip and road speed,
 * see main.ts's landing block). A dead drop from a standstill is mostly the thud; a fast, sideways
 * landing is thud + rattle. A floor of 0.10 x impact keeps some high-motor presence on a real slam.
 */
export function rumbleWeak(impact: number, chatter: number): number {
  const s = clamp01(impact);
  const c = 0.3 + 0.7 * clamp01(chatter);
  const w = Math.pow(s, 1.6) * c;
  const floor = 0.1 * s;
  return clamp01(w > floor ? w : floor);
}

/** True when this browser can hand out gamepads at all (iOS Safari: false). */
export function gamepadApiPresent(): boolean {
  return typeof navigator !== 'undefined' && typeof (navigator as any).getGamepads === 'function';
}

function readPads(): ArrayLike<any> | null {
  if (!gamepadApiPresent()) return null;
  try {
    return (navigator as any).getGamepads();
  } catch {
    return null;
  }
}

/** Does this actuator advertise dual-rumble? (No `effects` list: assume yes, the promise decides.) */
function dualSupported(a: any): boolean {
  const e = a && a.effects;
  if (!e || typeof e.length !== 'number' || e.length === 0) return true;
  for (let i = 0; i < e.length; i++) if (e[i] === 'dual-rumble') return true;
  return false;
}

/**
 * A pad's actuator object, whichever way its browser spells it: the standard
 * `gamepad.vibrationActuator`, or the legacy `gamepad.hapticActuators[0]` array that Firefox
 * exposed and never replaced. Both are optional and both are feature-detected here, so a shimmed
 * or hostile pad object (a getter that throws, a missing field) is simply "no actuator".
 */
function padActuator(p: any): any {
  try {
    if (!p || p.connected === false) return null;
    const a: any = p.vibrationActuator;
    if (a && (typeof a.playEffect === 'function' || typeof a.pulse === 'function')) return a;
    const list: any = p.hapticActuators;
    if (list && typeof list.length === 'number' && list.length > 0) {
      const first: any = list[0];
      if (first && (typeof first.playEffect === 'function' || typeof first.pulse === 'function')) return first;
    }
  } catch { /* a throwing getter on a shimmed pad: treat it as a pad with no motors */ }
  return null;
}

/** What sort of actuator a pad has, for the settings read-out and the probes. */
export function actuatorKind(p: any): 'dual' | 'pulse' | 'none' {
  const a = padActuator(p);
  if (!a) return 'none';
  if (typeof a.playEffect === 'function' && dualSupported(a)) return 'dual';
  if (typeof a.pulse === 'function') return 'pulse';
  return 'none';
}

/**
 * DOES THIS BROWSER IMPLEMENT GAMEPAD RUMBLE AT ALL? A PLATFORM question, asked separately from
 * the per-pad question, because the two failures need different words on screen.
 *
 * `vibrationActuator` exists on `Gamepad.prototype` in Chrome/Edge (desktop and Android) and in
 * Safari on macOS 16.4+. It does NOT exist in Safari on iOS/iPadOS in ANY version up to and
 * including 27.3 (caniuse "Gamepad haptic feedback": Safari on iOS = not supported) — WebKit's iOS
 * Gamepad binding never wires up GameController.framework's haptics (WebKit bug 263022, filed
 * against Safari 17 iOS, still open, and bug 288839 covering iPadOS/visionOS was merged into it).
 * `navigator.getGamepads()` itself HAS worked on iOS since 10.3, so the pad enumerates and drives
 * the truck perfectly on an iPhone; it is only this one property that is missing, and the motors
 * are unreachable from a web page. The same is true of every other route on iOS: WebHID and WebUSB
 * (the HID output-report way to drive a rumble pack) are Chromium-desktop only, and
 * `navigator.vibrate` has never shipped in Safari on iOS either.
 */
export function actuatorApiPresent(): boolean {
  try {
    const proto: any = typeof Gamepad !== 'undefined' ? (Gamepad as any).prototype : null;
    if (proto && ('vibrationActuator' in proto || 'hapticActuators' in proto)) return true;
  } catch { /* a shim with no usable prototype: fall through to the instance check */ }
  const pads = readPads();
  if (pads) {
    for (let i = 0; i < pads.length && i < 8; i++) {
      try {
        if (padActuator(pads[i])) return true;
      } catch { /* ignore an odd slot */ }
    }
  }
  return false;
}

/**
 * What the CONTROLS row prints about the motors — the honest answer to "why does nothing vibrate?".
 * Split into a `line` (what is connected and what it can do) and a `note` that is ONLY non-empty
 * when a pad IS connected and cannot rumble, so the warning appears on an iPhone and on a pad with
 * no motors, and never on the PC where the same pad rumbles fine.
 */
export interface RumbleDiagnosis {
  /** 'no-api': no Gamepad API at all · 'no-pad': nothing connected · 'no-actuator': a connected pad
   *  that cannot be made to vibrate · 'ok': a connected pad that can. */
  state: 'no-api' | 'no-pad' | 'no-actuator' | 'ok';
  /** The browser implements a gamepad rumble API (false on Safari for iOS). */
  api: boolean;
  /** How the pad that WILL be driven is driven; 'none' when nothing can vibrate. */
  kind: 'dual' | 'pulse' | 'none';
  padCount: number;
  /** The id of the pad the module would drive (or of the first connected pad). */
  padId: string;
  /** True only when a connected pad cannot rumble: the note below is shown then, and only then. */
  warn: boolean;
  line: string;
  note: string;
}

/** Read the pads the same way `pick()` does: the ACTIVE pad first, then any connected pad. */
export function diagnoseRumble(): RumbleDiagnosis {
  const api = actuatorApiPresent();
  const res: RumbleDiagnosis = {
    state: 'no-api', api, kind: 'none', padCount: 0, padId: '', warn: false, line: '', note: '',
  };
  const pads = readPads();
  if (!pads) {
    res.line = 'this browser exposes no Gamepad API — no pad can be read at all';
    return res;
  }
  let count = 0;
  let firstId = '';
  let kind: 'dual' | 'pulse' | 'none' = 'none';
  let bestId = '';
  for (let i = 0; i < pads.length && i < 8; i++) {
    let p: any;
    try { p = pads[i]; } catch { continue; }
    if (!p || typeof p !== 'object' || p.connected === false) continue;
    count++;
    const id = String(p.id || 'Gamepad');
    if (count === 1) firstId = id;
    const k = actuatorKind(p);
    if (k !== 'none' && kind === 'none') { kind = k; bestId = id; }
  }
  res.padCount = count;
  res.kind = kind;
  res.padId = bestId || firstId;
  if (!count) {
    res.state = 'no-pad';
    res.line = 'no pad yet — press a button on the controller so the browser lists it';
    return res;
  }
  if (kind === 'none') {
    res.state = 'no-actuator';
    res.warn = true;
    res.line = `${firstId} · connected, but nothing here can drive its motors`;
    res.note = api
      ? `${firstId} reports no vibration actuator, so rumble is off for this pad. The pad still ` +
        'drives the truck; the landing is carried by the camera kick and the audio thump.'
      : 'Safari on iPhone has no controller-rumble API — it never exposes ' +
        'Gamepad.vibrationActuator (WebKit bug 263022), so your pad\'s motors cannot be reached ' +
        'from a web page. The phone\'s own vibration cannot be triggered from a page either. The ' +
        'pad still drives the truck and the landing is carried by the camera kick and the audio ' +
        'thump; the same game rumbles on the PC.';
    return res;
  }
  res.state = 'ok';
  res.line = `${bestId} · ` + (kind === 'dual' ? 'two motors (strong + weak)' : 'one motor (single-pulse fallback)');
  if (count > 1) res.line += ` · +${count - 1} more pad(s)`;
  return res;
}

// ------------------------------------------------------------------------------ the class ----

interface Slot {
  id: string;
  at: number;
  nb: number;
  na: number;
}

export class GamepadRumble {
  /** The live setting (Off / Low / Normal / Strong). */
  level: RumbleLevel = RUMBLE_DEFAULT;

  readonly stats: RumbleStats = {
    fired: 0, landings: 0, crush: 0, slam: 0, small: 0, gated: 0, off: 0, noActuator: 0, refused: 0,
  };

  /** The clock every gate reads: set by frame() each frame (or by the probe's setClock). */
  private now = 0;
  /** A probe has taken the clock over — frame() may not overwrite it. */
  private clockLock = false;

  private lastAt = -1e9;
  private gapMs = RUMBLE_REFRACTORY_MS;
  private lastLandAt = -1e9;

  private pollTick = 0;
  private activeIndex = -1;
  private activeId = '';
  private readonly slots: Slot[] = [];
  private readonly prevB = new Float32Array(PAD_SLOTS * PAD_BTN_CAP);
  private readonly prevA = new Float32Array(PAD_SLOTS * PAD_AXIS_CAP);

  /** The actuator the last pick() found, and how it is driven. */
  private actRef: any = null;
  private actMode = NO_ACTUATOR;
  /** Set when a pad's actuator refuses an effect: that pad is never called again. */
  private refused = false;

  /** Audio one-shot counters, diffed so a burst inside one frame makes ONE pulse. */
  private lastCrush = 0;
  private lastBottomOut = 0;

  /** Effect log (preallocated ring — a fire allocates nothing). */
  private readonly logAt = new Float32Array(LOG_CAP);
  private readonly logS = new Float32Array(LOG_CAP);
  private readonly logW = new Float32Array(LOG_CAP);
  private readonly logD = new Float32Array(LOG_CAP);
  private readonly logK = new Float32Array(LOG_CAP);
  private logN = 0;
  private logCur = 0;

  /** Pre-built promise handlers, so a rejected effect cannot leak an unhandled rejection. */
  private readonly onOk = (): void => { /* the pad accepted the effect */ };
  private readonly onErr = (): void => { this.refused = true; this.stats.refused++; };

  constructor() {
    for (let i = 0; i < PAD_SLOTS; i++) this.slots.push({ id: '', at: 0, nb: 0, na: 0 });
    this.level = readRumbleLevel();
  }

  // ---- the setting ----
  /** Change the level and persist it (the settings row and `__MJ.rumble.setLevel` both come here). */
  setLevel(v: any): RumbleLevel {
    this.level = writeRumbleLevel(v);
    return this.level;
  }

  /** Re-read the stored level (another tab / a probe wrote it). */
  reload(): RumbleLevel {
    this.level = readRumbleLevel();
    return this.level;
  }

  // ---- the clock ----
  /**
   * Probe hook: take the clock over, so a scripted drop can be placed at an exact millisecond and
   * the refractory period can be tested without waiting in real time. Pass null to hand the clock
   * back to frame().
   */
  setClock(ms: number | null): void {
    if (ms === null || ms === undefined) { this.clockLock = false; return; }
    this.now = Number(ms) || 0;
    this.clockLock = true;
  }

  /** Zero the counters, the gates and the log — the probe's "start from a clean page" call. */
  reset(): void {
    const s = this.stats;
    s.fired = 0; s.landings = 0; s.crush = 0; s.slam = 0;
    s.small = 0; s.gated = 0; s.off = 0; s.noActuator = 0; s.refused = 0;
    this.lastAt = -1e9;
    this.lastLandAt = -1e9;
    this.gapMs = RUMBLE_REFRACTORY_MS;
    this.logN = 0;
    this.logCur = 0;
    this.refused = false;
    this.lastCrush = 0;
    this.lastBottomOut = 0;
  }

  // ---- the per-frame tick ----
  /**
   * Called ONCE per rendered frame from main.ts's stepFrame (an existing per-frame loop — this
   * module never installs an rAF of its own and never calls a vibration API here). It:
   *   - keeps the clock the gates read,
   *   - scans the pads on a 4-frame cadence to learn which one the player is using,
   *   - diffs the audio one-shot counters for a crush pulse / a chassis slam.
   * Nothing is allocated: the slot table and the counter fields are preallocated on the instance.
   */
  frame(now: number, crushCount = 0, bottomOutCount = 0): void {
    if (!this.clockLock) this.now = now;
    // `this.now`, never the argument: a probe that has taken the clock over (setClock) must see the
    // scan use the same milliseconds its scripted landings do.
    if ((this.pollTick++ & PAD_POLL_MASK) === 0) this.scan(this.now);
    if (crushCount > this.lastCrush) this.crush(crushCount - this.lastCrush);
    this.lastCrush = crushCount;
    if (bottomOutCount > this.lastBottomOut) this.slam();
    this.lastBottomOut = bottomOutCount;
  }

  /** Which pad is in use: the LAST one that moved, within the idle window. Nothing allocated. */
  private scan(now: number): void {
    const pads = readPads();
    if (!pads) { this.activeIndex = -1; this.activeId = ''; return; }
    for (let i = 0; i < PAD_SLOTS; i++) {
      const slot = this.slots[i];
      const p: any = pads[i];
      if (!p || p.connected === false) {
        if (slot.id !== '') { slot.id = ''; slot.at = 0; slot.nb = 0; slot.na = 0; }
        continue;
      }
      const id = String(p.id || 'Gamepad');
      if (slot.id !== id) {
        // A device we have not seen on this index: adopt its resting pose as the baseline, so
        // plugging a pad in (or a pedal resting at an end stop) is not mistaken for input.
        slot.id = id; slot.at = 0; slot.nb = 0; slot.na = 0;
        if (this.activeIndex === i) { this.activeIndex = -1; this.activeId = ''; }
        this.refused = false;
      }
      let d = 0;
      const nb = Math.min(p.buttons ? p.buttons.length : 0, PAD_BTN_CAP);
      const base = i * PAD_BTN_CAP;
      const hadB = slot.nb > 0;
      for (let b = 0; b < nb; b++) {
        const btn = p.buttons[b];
        let v = 0;
        if (btn) v = (typeof btn.value === 'number' && btn.value > 0 ? btn.value : 0) || (btn.pressed ? 1 : 0);
        if (hadB) { const dd = Math.abs(v - this.prevB[base + b]); if (dd > d) d = dd; }
        this.prevB[base + b] = v;
      }
      slot.nb = nb;
      const na = Math.min(p.axes ? p.axes.length : 0, PAD_AXIS_CAP);
      const abase = i * PAD_AXIS_CAP;
      const hadA = slot.na > 0;
      for (let a = 0; a < na; a++) {
        const raw = p.axes[a];
        const v = (typeof raw === 'number' && Number.isFinite(raw)) ? raw : 0;
        if (hadA) { const dd = Math.abs(v - this.prevA[abase + a]); if (dd > d) d = dd; }
        this.prevA[abase + a] = v;
      }
      slot.na = na;
      if (d > PAD_MOVE_EPS) slot.at = now;
    }
    // the most recently moved pad that is still "in use"; ties go to the higher index, which is
    // the pad the player most likely plugged in last
    let best = -1;
    let bestAt = 0;
    for (let i = 0; i < PAD_SLOTS; i++) {
      const slot = this.slots[i];
      if (slot.id === '' || slot.at <= 0) continue;
      if (now - slot.at > RUMBLE_PAD_IDLE_MS) continue;
      if (best < 0 || slot.at >= bestAt) { best = i; bestAt = slot.at; }
    }
    if (best !== this.activeIndex) {
      this.activeIndex = best;
      this.activeId = best >= 0 ? this.slots[best].id : '';
      this.refused = false;
    }
  }

  /**
   * Find the actuator to drive into `actRef` / `actMode`. The ACTIVE pad first; if it has no
   * actuator, the first connected pad that does. Returns false when nothing can vibrate — which is
   * the normal case on iOS Safari and on any pad without motors.
   */
  private pick(): boolean {
    this.actRef = null;
    this.actMode = NO_ACTUATOR;
    const pads = readPads();
    if (!pads) return false;
    try {
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < PAD_SLOTS; i++) {
          if (pass === 0 && i !== this.activeIndex) continue;
          const a: any = padActuator(pads[i]);
          if (!a) continue;
          if (typeof a.playEffect === 'function' && dualSupported(a)) { this.actRef = a; this.actMode = MODE_DUAL; return true; }
          if (typeof a.pulse === 'function') { this.actRef = a; this.actMode = MODE_PULSE; return true; }
        }
      }
    } catch { /* an odd pad shape must never break the frame: "nothing can vibrate" */ }
    return false;
  }

  /** Push one effect out. `gapAfter` is the refractory period that follows it. */
  private emit(kind: number, strong: number, weak: number, ms: number, gapAfter: number): boolean {
    const st = this.stats;
    if (this.level === 'off' || LEVEL_SCALE[this.level] <= 0) { st.off++; return false; }
    if (this.refused) { st.noActuator++; return false; }
    const t = this.now;
    if (t - this.lastAt < this.gapMs) { st.gated++; return false; }
    if (!this.pick()) { st.noActuator++; return false; }
    const s = clamp01(strong);
    const w = clamp01(weak);
    const d = ms < 10 ? 10 : ms > RUMBLE_MAX_MS ? RUMBLE_MAX_MS : ms;
    this.lastAt = t;
    this.gapMs = gapAfter;
    try {
      let p: any;
      if (this.actMode === MODE_DUAL) {
        // One small object per EFFECT (a landing), never per frame: the dictionary is read by the
        // browser synchronously and the effect outlives it.
        p = this.actRef.playEffect('dual-rumble', {
          duration: d, startDelay: 0, strongMagnitude: s, weakMagnitude: w,
        });
      } else {
        p = this.actRef.pulse(s, d);
      }
      if (p && typeof p.then === 'function') p.then(this.onOk, this.onErr);
    } catch {
      // a pad that throws here is a pad we stop calling: nothing may break the frame
      this.refused = true;
      st.refused++;
      return false;
    }
    st.fired++;
    if (kind === RUMBLE_KIND_LANDING) st.landings++;
    else if (kind === RUMBLE_KIND_CRUSH) st.crush++;
    else st.slam++;
    const i = this.logCur;
    this.logAt[i] = t; this.logS[i] = s; this.logW[i] = w; this.logD[i] = d; this.logK[i] = kind;
    this.logCur = (i + 1) % LOG_CAP;
    if (this.logN < LOG_CAP) this.logN++;
    return true;
  }

  // ---- the channels ----
  /**
   * A LANDING. `impact` is the game's own landing number (0..1, main.ts: `min(1, |vy| / 11)`) — the
   * same value that drives the audio thump and the camera kick. `slip` is the mean wheel slip at
   * touch-down (0..1) and `bottom` how far the suspension was compressed (0..1 of full travel); the
   * bottom-out term sharpens the thud (a chassis that has stopped hits harder than one that is
   * still using its travel). Returns true when an effect actually went to a pad.
   */
  landing(impact: number, slip = 0, bottom = 0): boolean {
    const raw = clamp01(impact);
    if (raw < RUMBLE_MIN_IMPACT) { this.stats.small++; return false; }
    // the suspension bottoming out is a harder hit than the vertical speed alone says
    const s = clamp01(raw * (1 + 0.25 * clamp01(bottom)));
    const scale = LEVEL_SCALE[this.level];
    const chatter = clamp01(Math.max(clamp01(slip), 0.55 * s));
    const ok = this.emit(
      RUMBLE_KIND_LANDING,
      scale * rumbleStrong(s),
      scale * rumbleWeak(s, chatter),
      Math.round(rumbleDurationMs(s)),
      raw < RUMBLE_CHATTER_BELOW ? RUMBLE_CHATTER_GAP_MS : RUMBLE_REFRACTORY_MS,
    );
    if (ok) this.lastLandAt = this.now;
    return ok;
  }

  /** A crush-car hit / obstacle collision: a short mid pulse, at most every 120 ms. */
  crush(n = 1): boolean {
    if (!(n > 0)) return false;
    const scale = LEVEL_SCALE[this.level];
    const k = n > 3 ? 3 : n;
    return this.emit(RUMBLE_KIND_CRUSH, scale * (0.24 + 0.06 * k), scale * 0.16, 55, RUMBLE_CRUSH_GAP_MS);
  }

  /**
   * A hard chassis slam (the suspension has stopped dead). Not fired right after a landing — the
   * landing already carries that — and at most every 240 ms, so a hammered truck over rough ground
   * gets a felt thud at ~4 Hz, not a rumble pack in continuous buzz.
   */
  slam(): boolean {
    if (this.now - this.lastLandAt < RUMBLE_SLAM_AFTER_LAND_MS) return false;
    const scale = LEVEL_SCALE[this.level];
    return this.emit(RUMBLE_KIND_SLAM, scale * 0.42, scale * 0.2, 80, RUMBLE_SLAM_GAP_MS);
  }

  // ---- read-outs (probes + the settings row; these DO allocate, nothing here is per-frame) ----
  /** The last effects, oldest first. */
  log(): Array<{ kind: string; at: number; strong: number; weak: number; ms: number }> {
    const out: Array<{ kind: string; at: number; strong: number; weak: number; ms: number }> = [];
    for (let i = 0; i < this.logN; i++) {
      const idx = (this.logCur - this.logN + i + LOG_CAP * 2) % LOG_CAP;
      const k = this.logK[idx] | 0;
      out.push({
        kind: RUMBLE_KIND_NAMES[k] || 'landing',
        at: Math.round(this.logAt[idx] * 100) / 100,
        strong: Math.round(this.logS[idx] * 1000) / 1000,
        weak: Math.round(this.logW[idx] * 1000) / 1000,
        ms: Math.round(this.logD[idx] * 100) / 100,
      });
    }
    return out;
  }

  /** Connected pads and what each one can do. */
  pads(): Array<{ index: number; id: string; actuator: string }> {
    const out: Array<{ index: number; id: string; actuator: string }> = [];
    const pads = readPads();
    if (!pads) return out;
    for (let i = 0; i < pads.length && i < 8; i++) {
      const p: any = pads[i];
      if (!p || p.connected === false) continue;
      out.push({ index: i, id: String(p.id || 'Gamepad'), actuator: actuatorKind(p) });
    }
    return out;
  }

  /** Everything the probes and the settings row read. */
  state(): Record<string, any> {
    return {
      level: this.level,
      label: RUMBLE_LABELS[this.level],
      scale: LEVEL_SCALE[this.level],
      api: gamepadApiPresent(),
      /** False on Safari for iOS: the browser has no gamepad rumble API at all. */
      actuatorApi: actuatorApiPresent(),
      /** What the CONTROLS row prints (line + the no-actuator note). */
      diagnosis: diagnoseRumble(),
      padCount: this.pads().length,
      pads: this.pads(),
      activeIndex: this.activeIndex,
      activeId: this.activeId,
      actuator: this.actMode === MODE_DUAL ? 'dual-rumble' : this.actMode === MODE_PULSE ? 'pulse' : 'none',
      refused: this.refused,
      minImpact: RUMBLE_MIN_IMPACT,
      refractoryMs: RUMBLE_REFRACTORY_MS,
      chatterGapMs: RUMBLE_CHATTER_GAP_MS,
      maxMs: RUMBLE_MAX_MS,
      gapMs: this.gapMs,
      clock: this.now,
      clockLocked: this.clockLock,
      ...this.stats,
    };
  }
}

/** The one instance the game, the settings row and `__MJ.rumble` all share. */
export const rumble = new GamepadRumble();
