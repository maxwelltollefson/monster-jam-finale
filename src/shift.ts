/**
 * shift.ts — MANUAL vs AUTOMATIC transmission: the SETTING, the gear selection, and the on-screen
 * shifter (the touch UP/DOWN pair + the gear badge).
 *
 * THE SETTING lives in localStorage `mj-shift-v1` ('auto' | 'manual'); the default is AUTO, so a
 * player who never touches it gets exactly the automatic truck that has always been there — no
 * shift buttons, no gear badge, no new pixels anywhere in a run (the dock is `display:none` until
 * `body.mj-manual` is set). It can be switched from the menu's TRANSMISSION row (index.html bound
 * here), from the SETTINGS row the parent adds to src/tuningUi.ts (same pattern as the mechanical
 * damage switch: `setManual(!manualOn())`), and with the 'g' key.
 *
 * WHAT MANUAL MEANS (src/truck.ts applies it in drive(), see the block there):
 *   - the Jolt box goes to ETransmissionMode::Manual and the gear is written with
 *     `transmission.Set(gear, clutchFriction)` every step, so the box HOLDS the gear the player
 *     picked: no automatic up shift, no road-speed down shift, no drop to neutral. Lugging 2nd from
 *     a standstill and sitting on the rev limiter in 1st are both possible — that is the point.
 *   - a shift costs GEAR_SWITCH_TIME of zero clutch friction plus CLUTCH_RELEASE_TIME of release:
 *     the SAME two constants the automatic 1->2 uses, so the dead time is the one that was tuned,
 *     and a damaged box (damage.shiftScale) stretches it exactly as the auto box does.
 *   - R is a real selectable gear. It is `-TRUCK.reverseRatio` (1.82 — the same ratio 1st has, the
 *     "reverse matches forward" tune), the ratio the automatic box has always driven in reverse.
 *
 * GEAR SELECTION is a 3-position gate — R <-> 1 <-> 2 — one press per step, so a touch player
 * never has to walk through neutral to get to reverse. NEUTRAL is the fourth position and is
 * reachable from the keyboard ('n'); flipping to manual in a stopped truck starts in 1st rather
 * than in the box's standstill neutral.
 *
 * THE REVERSE GATE: R is refused while the truck is still rolling FORWARD faster than
 * REVERSE_LOCK_MPH (3 mph) and 1st/2nd are refused while it is rolling BACKWARDS faster than
 * that. A refused shift leaves the gear where it is and flashes the badge. The automatic throw in
 * src/inputs.ts (REVERSE_LOCK_TIME 1.10 s of lock-up on the S key / touch BRAKE button) is
 * untouched and still governs those pedals; in manual a pedal is only ever a pedal — see the
 * pedal-sign note in src/truck.ts drive().
 *
 * KEYS / PAD BUTTONS (for the parent to reconcile with src/controlMap.ts):
 *   keyboard  E = shift up, Q = shift down, N = neutral, G = toggle AUTO / MANUAL
 *   gamepad   LB (button 4) = shift down, RB (button 5) = shift up
 *     — buttons 4 and 5 are NOT in controlMap.ts's defaults (0 A, 1 B, 2 X, 3 Y, 6 LT, 7 RT,
 *       axes 0 and 2), so nothing collides. The pad read here is a plain edge-detect on those two
 *       buttons, only while manual is ON; nothing else of the pad is touched.
 */

import { driverKeysAreSuppressed } from './inputs';

/** The four gate positions: reverse, neutral, 1st, 2nd. */
export type ShiftGear = -1 | 0 | 1 | 2;

/** localStorage key for the setting: 'auto' (default) or 'manual'. */
export const SHIFT_SETTING_KEY = 'mj-shift-v1';

/** mph: how fast the truck may still roll the WRONG way when a gear is selected (the reverse gate). */
export const REVERSE_LOCK_MPH = 3.0;

/** Pad buttons (standard Gamepad mapping). Free of src/controlMap.ts's default bindings. */
export const PAD_SHIFT_DOWN = 4;      // LB
export const PAD_SHIFT_UP = 5;        // RB
/** Keyboard reference, also shown in the tuning row's hint. */
export const SHIFT_KEYS = { up: 'E', down: 'Q', neutral: 'N', toggle: 'G' };

/** ms a refused shift keeps the badge red. */
const DENY_FLASH_MS = 450;
/** ms between pad samples while manual is on (one rAF-free timer, no work in automatic). */
const PAD_POLL_MS = 50;

const GATE: ShiftGear[] = [-1, 0, 1, 2];

// ------------------------------------------------------------------- state ----

let manual = false;
/** The gear the player has selected — this is what src/truck.ts writes into the box. */
let gear: ShiftGear = 1;
/** Last signed forward road speed reported by the truck (mph): the reverse gate's input. */
let fwdMph = 0;
/** True while the box is in its shift dead time (the truck reports it back for the badge). */
let shifting = false;
let denyUntil = 0;
let wired = false;
let poll: any = null;
const padPrev: boolean[] = [false, false, false, false, false, false, false, false];

// ----------------------------------------------------------------- settings ----

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return null;
    return localStorage;
  } catch { return null; }
}

function loadSetting(): boolean {
  const s = storage();
  if (!s) return false;
  try { return s.getItem(SHIFT_SETTING_KEY) === 'manual'; } catch { return false; }
}

/** Is the gearbox MANUAL? (false = AUTOMATIC, the default and the unchanged game.) */
export function shiftIsManual(): boolean { return manual; }

/** The gear the truck should be in (what src/truck.ts writes into the box every step). */
export function shiftGear(): ShiftGear { return gear; }

/** Signed forward road speed in mph, pushed every step by the truck (the reverse gate). */
export function shiftNoteSpeed(mph: number): void {
  if (Number.isFinite(mph)) fwdMph = mph;
}

/** True while the box is in a shift dead time (badge blink). */
export function shiftNoteShifting(on: boolean): void { shifting = on === true; }

/** Adopt the gear the automatic box was in when manual was switched on (kept legal). */
export function shiftAdoptGear(g: number): void {
  // The auto box sits in neutral at a crawl; a manual truck simply starts in 1st instead.
  const n = Number(g);
  const next: ShiftGear = n === -1 ? -1 : n === 2 ? 2 : 1;
  gear = next;
  paint();
}

/** Toggle (or set) AUTO / MANUAL. Persists, and repaints everything the HUD shows. */
export function setManual(on: boolean): boolean {
  const next = on === true;
  if (next === manual) { paint(); return manual; }
  manual = next;
  const s = storage();
  if (s) { try { s.setItem(SHIFT_SETTING_KEY, manual ? 'manual' : 'auto'); } catch { /* private mode */ } }
  paint();
  if (manual) startPoll(); else stopPoll();
  return manual;
}

/** AUTO / MANUAL flip. */
export function toggleManual(): boolean { return setManual(!manual); }

// ---------------------------------------------------------------- selection ----

function label(g: ShiftGear): string { return g === -1 ? 'R' : g === 0 ? 'N' : String(g); }

/** Flash the badge: the shift was refused (reverse gate). */
function deny(): boolean {
  denyUntil = Date.now() + DENY_FLASH_MS;
  const badge = $('gearBadge');
  if (badge) {
    badge.classList.remove('deny');
    // restart the CSS animation on a repeated refusal
    void badge.offsetWidth;
    badge.classList.add('deny');
  }
  try { navigator.vibrate?.(12); } catch { /* not on iOS */ }
  return false;
}

/**
 * Select a gear. Everything that makes a shift illegal lives HERE (the reverse gate), so a manual
 * gear can never be written into the box while the truck is rolling the other way at speed.
 * Returns true when the box will be in `g` on the next step.
 */
export function selectGear(g: ShiftGear): boolean {
  if (!manual) return false;
  if (GATE.indexOf(g) < 0) return false;
  if (g === gear) return true;
  if (g === -1 && fwdMph > REVERSE_LOCK_MPH) return deny();
  if (g > 0 && fwdMph < -REVERSE_LOCK_MPH) return deny();
  gear = g;
  paint();
  return true;
}

/** One press UP the gate: R -> 1 -> 2 (2 stays 2). */
export function shiftUp(): boolean {
  return selectGear(gear === -1 ? 1 : gear === 0 ? 1 : gear === 1 ? 2 : 2);
}

/** One press DOWN the gate: 2 -> 1 -> R (R stays R). */
export function shiftDown(): boolean {
  return selectGear(gear === 2 ? 1 : gear === 1 ? -1 : gear === 0 ? -1 : -1);
}

/** Straight to neutral (the keyboard 'n'; the touch gate skips it — see the header note). */
export function shiftNeutral(): boolean {
  return selectGear(0);
}

// ---------------------------------------------------------------------- DOM ----

function $(id: string): HTMLElement | null {
  return typeof document === 'undefined' ? null : (document.getElementById(id) as HTMLElement | null);
}

/** Paint the badge, the two buttons' disabled look and the body class that shows the dock. */
function paint(): void {
  if (typeof document === 'undefined' || !document.body) return;
  document.body.classList.toggle('mj-manual', manual);
  const badge = $('gearBadge');
  if (badge) {
    const text = label(gear);
    if (badge.textContent !== text) badge.textContent = text;
    badge.classList.toggle('rev', gear === -1);
    badge.classList.toggle('neut', gear === 0);
    badge.classList.toggle('shift', manual && shifting);
    badge.setAttribute('aria-label', `Gear ${gear === -1 ? 'reverse' : gear === 0 ? 'neutral' : gear}`);
  }
  const up = $('shiftUp');
  const down = $('shiftDown');
  if (up) up.classList.toggle('atEnd', gear === 2);
  if (down) down.classList.toggle('atEnd', gear === -1);
  // the menu's own AUTO / MANUAL row (index.html) follows the setting
  const a = $('transAuto');
  const m = $('transManual');
  if (a) { a.classList.toggle('on', !manual); a.setAttribute('aria-pressed', manual ? 'false' : 'true'); }
  if (m) { m.classList.toggle('on', manual); m.setAttribute('aria-pressed', manual ? 'true' : 'false'); }
}

/** Bind a pointer-driven button (pointer events, so it works with other fingers already down). */
function bindHold(el: HTMLElement | null, fire: () => void): void {
  if (!el) return;
  el.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    el.classList.add('down');
    try { fire(); } catch { /* a shift must never break input */ }
  });
  const release = () => el.classList.remove('down');
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('pointerleave', release);
}

function typingTarget(t: any): boolean {
  if (!t || !t.tagName) return false;
  const n = String(t.tagName).toLowerCase();
  return n === 'input' || n === 'textarea' || n === 'select' || t.isContentEditable === true;
}

function onKey(e: KeyboardEvent): void {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (typingTarget(e.target)) return;
  if (driverKeysAreSuppressed()) return;         // the controller mapping screen owns the keyboard
  const k = (e.key || '').toLowerCase();
  if (k === 'g') { e.preventDefault(); toggleManual(); return; }
  if (!manual) return;                           // in AUTOMATIC the shift keys do nothing at all
  if (k === 'e') { e.preventDefault(); shiftUp(); }
  else if (k === 'q') { e.preventDefault(); shiftDown(); }
  else if (k === 'n') { e.preventDefault(); shiftNeutral(); }
}

/** Edge-detected LB / RB on any connected pad, only while manual is ON. */
function pollPad(): void {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return;
  let pads: any;
  try { pads = navigator.getGamepads(); } catch { return; }
  if (!pads) return;
  let p: Gamepad | null = null;
  for (const q of pads) { if (q && q.connected) { p = q as Gamepad; break; } }
  if (!p) { padPrev.fill(false); return; }
  const read = (i: number): boolean => {
    const b = p.buttons ? p.buttons[i] : undefined;
    if (!b) return false;
    return b.pressed === true || (typeof b.value === 'number' && b.value > 0.5);
  };
  const down = read(PAD_SHIFT_DOWN);
  const up = read(PAD_SHIFT_UP);
  const prevDown = padPrev[PAD_SHIFT_DOWN];
  const prevUp = padPrev[PAD_SHIFT_UP];
  padPrev[PAD_SHIFT_DOWN] = down;
  padPrev[PAD_SHIFT_UP] = up;
  if (driverKeysAreSuppressed()) return;
  if (down && !prevDown) shiftDown();
  if (up && !prevUp) shiftUp();
}

function tick(): void {
  // cheap once-per-50 ms work: the pad buttons, the dead-time blink and the deny flash expiry
  pollPad();
  const badge = $('gearBadge');
  if (!badge) return;
  badge.classList.toggle('shift', manual && shifting);
  if (denyUntil && Date.now() >= denyUntil) {
    denyUntil = 0;
    badge.classList.remove('deny');
  }
}

function startPoll(): void {
  if (poll !== null || typeof setInterval !== 'function') return;
  poll = setInterval(tick, PAD_POLL_MS);
}

function stopPoll(): void {
  if (poll === null) return;
  clearInterval(poll);
  poll = null;
  padPrev.fill(false);
  const badge = $('gearBadge');
  if (badge) { badge.classList.remove('shift'); badge.classList.remove('deny'); }
}

/**
 * Mount the manual shifter: reads the persisted setting, wires the touch UP/DOWN pair, the menu's
 * AUTO / MANUAL row, the keyboard and the pad buttons. Called once from src/ui.ts (the HUD), so
 * the in-run gear badge and the menu row exist with no other file involved. Idempotent.
 */
export function installShiftControls(): void {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  manual = loadSetting();
  const up = $('shiftUp');
  const down = $('shiftDown');
  bindHold(up, () => shiftUp());
  bindHold(down, () => shiftDown());
  const a = $('transAuto');
  const m = $('transManual');
  if (a) a.addEventListener('click', (ev) => { ev.preventDefault(); setManual(false); });
  if (m) m.addEventListener('click', (ev) => { ev.preventDefault(); setManual(true); });
  try { window.addEventListener('keydown', onKey); } catch { /* no window (a node shim) */ }
  paint();
  if (manual) startPoll();
}
