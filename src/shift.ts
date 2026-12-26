/**
 * shift.ts — MANUAL vs AUTOMATIC transmission: the SETTING, the gear selection, the on-screen
 * shifter (the touch UP/DOWN pair + the gear badge) and THE PAD'S BUMPER BUTTONS.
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
 * KEYS (the keyboard is fixed, never remapped — the mapping screen only lists it):
 *   keyboard  E = shift up, Q = shift down, N = neutral, G = toggle AUTO / MANUAL
 *   gamepad   SHIFT UP   (default RB, button 5)   and   SHIFT DOWN (default LB, button 4)
 *
 * THE PAD BINDINGS ARE REAL CONTROLS in src/controlMap.ts ('shiftUp' / 'shiftDown'): they list in
 * the CONTROLS screen, capture/rebind/swap like every other row, and persist in `mj-controls-v1`.
 * This file READS THEM and hard-codes no button: `controlMapStore.get().bindings.shiftUp` /
 * `.shiftDown`, interpreted by the same `readBindingValue()` the mapping screen uses, so the row
 * the player sees and the button the truck obeys can never disagree. The stock indices are kept
 * here ONLY as the fallback for a store with no usable entry for them (an old or hand-edited
 * mapping) — `PAD_SHIFT_UP` / `PAD_SHIFT_DOWN`, read with the old `pressed || value > 0.5`.
 * src/inputs.ts never reads these two controls (they are `use: 'digital'`, not actions), so the
 * per-step drive input beside them is untouched.
 *
 * THE BUMPERS WORK IN AUTOMATIC — THAT IS THE POINT OF THEM. The default gearbox is AUTO and the
 * auto box has no idea the pad exists, so a bumper press in AUTO used to be a dead button (the
 * report this was built for: "no buttons for switching gears on the controller"). SO THE FIRST
 * BUMPER PRESS IS THE PLAYER TELLING US HE WANTS TO SHIFT: it switches the gearbox to MANUAL and
 * takes that shift.
 *   - IT DOES NOT REWRITE THE SAVED SETTING. `mj-shift-v1` stays whatever the player left it as
 *     ('auto' by default), so a session that used the bumpers leaves the flat game exactly as it
 *     was — nothing is silently persisted behind the player's back. The switch lives for the rest
 *     of the page session (a reload is AUTO again, and one bumper press gets him back). Choosing
 *     MANUAL in the menu / pause screen is still the thing that PERSISTS (setManual()).
 *   - THE SHIFT ACTUALLY HAPPENS, with the normal dead time. The wake cannot shift on the spot:
 *     the truck adopts the auto box's gear on the step it enters manual (shiftAdoptGear), which
 *     would overwrite an immediate selectGear(). So the press is REMEMBERED as `pendingDir` and
 *     taken one step later, once the adopt has happened — the truck then sees a real gear change
 *     (`want !== manualGear` in drive()) and pays the usual 0.07 s + 0.06 s. The reverse gate is
 *     checked against the FRESH road speed of that step, so a bumper press while rolling the wrong
 *     way flashes the badge instead of slamming a gear.
 *   - THE ADOPT TURNS THE BOX'S NEUTRAL INTO 1ST (as it always has), so from a standstill RB = 2nd
 *     and LB = reverse — one step from where the gate put the truck. At the top of the gate (2nd)
 *     RB is a no-op, exactly as 'e' is in manual.
 *   - BOTH BUMPERS TOGETHER DO NOTHING: LB + RB in the same sample cancel out, so a thumb resting
 *     across both cannot shift — and in AUTO they do not wake the gearbox either.
 *   - THE DOCK ONLY EVER APPEARS FROM A PAD PRESS, so a device with no controller (a phone, a
 *     keyboard) can never reach the pad-only wake and never sees the UP/DOWN dock: the touch path
 *     is exactly what it was (a phone only gets the dock by choosing MANUAL itself, and the badge
 *     then follows the setting). With a controller driving, body.mj-pad hides the two buttons
 *     anyway (index.html) — the controller player sees the GEAR BADGE and nothing else.
 *
 * THE POLL. Reading the pad is the only recurring work here and it is a 50 ms setInterval, NOT a
 * per-frame hook — nothing is added to the render or physics step. It runs only while there is
 * something to watch: MANUAL is on (the badge blink + the deny flash need it) or a pad is CONNECTED
 * (the `gamepadconnected` / `gamepaddisconnected` events, plus one probe at install for a pad that
 * was already there). A phone, or a desktop driving on the keyboard, therefore costs exactly ZERO:
 * no timer exists. While it does run, one tick is `navigator.getGamepads()`, find the first
 * connected pad, read two bindings, compare two booleans — no allocation, and no DOM work at all
 * unless MANUAL is on.
 */

import { driverKeysAreSuppressed } from './inputs';
import { controlMapStore, readBindingValue } from './controlMap';

/** The four gate positions: reverse, neutral, 1st, 2nd. */
export type ShiftGear = -1 | 0 | 1 | 2;

/** localStorage key for the setting: 'auto' (default) or 'manual'. */
export const SHIFT_SETTING_KEY = 'mj-shift-v1';

/** mph: how fast the truck may still roll the WRONG way when a gear is selected (the reverse gate). */
export const REVERSE_LOCK_MPH = 3.0;

/**
 * The STOCK pad buttons (standard Gamepad mapping): LB = shift down, RB = shift up.
 * The live buttons come from the CONTROLS mapping (src/controlMap.ts); these two are the defaults
 * the mapping ships with AND the fallback this file reads if the store has no usable entry for them
 * (an old or hand-edited `mj-controls-v1`), so the bumpers shift either way.
 */
export const PAD_SHIFT_DOWN = 4;      // LB
export const PAD_SHIFT_UP = 5;        // RB
/** Keyboard reference, also shown in the mapping row and the tuning row's hint. */
export const SHIFT_KEYS = { up: 'E', down: 'Q', neutral: 'N', toggle: 'G' };

/** ms a refused shift keeps the badge red. */
const DENY_FLASH_MS = 450;
/** ms between pad samples while the poll is running (one rAF-free timer, no work in automatic). */
const PAD_POLL_MS = 50;

const GATE: ShiftGear[] = [-1, 0, 1, 2];

// ------------------------------------------------------------------- state ----

let manual = false;
/** The PERSISTED setting (localStorage `mj-shift-v1`); `manual` can also be a pad-only wake. */
let savedManual = false;
/** The gear the player has selected — this is what src/truck.ts writes into the box. */
let gear: ShiftGear = 1;
/** Last signed forward road speed reported by the truck (mph): the reverse gate's input. */
let fwdMph = 0;
/** True while the box is in its shift dead time (the truck reports it back for the badge). */
let shifting = false;
let denyUntil = 0;
let wired = false;
let poll: any = null;
/** A pad is connected, so the bumper buttons have to be watched. */
let padPresent = false;
/** Edge detection for the two shift bindings (a held button must not repeat a shift). */
let padHeldDown = false;
let padHeldUp = false;
/** The direction the bumper press that WOKE manual asked for, taken once the truck has adopted. */
let pendingDir: 0 | 1 | -1 = 0;
/** True between the wake and the truck's adopt on the next step (see the header note). */
let awaitingAdopt = false;
/** Diagnostics only: how many times the 50 ms tick has run (`window.__SHIFT.polls()`). */
let pollCalls = 0;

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

/** Is the SAVED setting manual? (false while the gearbox is manual only because a bumper woke it.) */
export function shiftIsSavedManual(): boolean { return savedManual; }

/** The gear the truck should be in (what src/truck.ts writes into the box every step). */
export function shiftGear(): ShiftGear { return gear; }

/**
 * Signed forward road speed in mph, pushed every step by the truck (the reverse gate).
 * The pending shift of a bumper-wake is taken HERE, at the end of the step that adopted the box's
 * gear: the truck has already read `shiftGear()` for this step, so the shift lands on the next one
 * and pays the normal dead time, and the reverse gate sees this step's real road speed.
 */
export function shiftNoteSpeed(mph: number): void {
  if (Number.isFinite(mph)) fwdMph = mph;
  if (pendingDir !== 0 && !awaitingAdopt) {
    const dir = pendingDir;
    pendingDir = 0;
    if (dir > 0) shiftUp(); else shiftDown();
  }
}

/** True while the box is in a shift dead time (badge blink). */
export function shiftNoteShifting(on: boolean): void { shifting = on === true; }

/** Adopt the gear the automatic box was in when manual was switched on (kept legal). */
export function shiftAdoptGear(g: number): void {
  // The auto box sits in neutral at a crawl; a manual truck simply starts in 1st instead.
  const n = Number(g);
  const next: ShiftGear = n === -1 ? -1 : n === 2 ? 2 : 1;
  gear = next;
  awaitingAdopt = false;                 // the box's gear is in hand: a wake shift may now run
  paint();
}

/** Toggle (or set) AUTO / MANUAL. Persists, and repaints everything the HUD shows. */
export function setManual(on: boolean): boolean {
  const next = on === true;
  pendingDir = 0; awaitingAdopt = false;
  if (next === manual) {
    // An explicit choice (the menu row, the pause screen, the 'g' key) IS the saved setting even
    // when the gearbox already happens to be in that state because a bumper woke it.
    savedManual = next;
    const s0 = storage();
    if (s0) { try { s0.setItem(SHIFT_SETTING_KEY, next ? 'manual' : 'auto'); } catch { /* private mode */ } }
    paint();
    syncPoll();
    return manual;
  }
  manual = next;
  savedManual = next;
  const s = storage();
  if (s) { try { s.setItem(SHIFT_SETTING_KEY, manual ? 'manual' : 'auto'); } catch { /* private mode */ } }
  paint();
  syncPoll();
  return manual;
}

/** AUTO / MANUAL flip. */
export function toggleManual(): boolean { return setManual(!manual); }

/**
 * THE BUMPER WAKE: the player pressed a shift button on the pad while the gearbox was AUTOMATIC,
 * so the gearbox becomes MANUAL for the rest of this session and takes the shift he asked for —
 * WITHOUT writing `mj-shift-v1` (the saved setting is the player's, not the pad's).
 */
function wakeManual(dir: 1 | -1): void {
  manual = true;
  awaitingAdopt = true;
  pendingDir = dir;
  paint();
  syncPoll();
}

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
    if (!manual && denyUntil) { denyUntil = 0; badge.classList.remove('deny'); }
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

/** Is one of the two shift bindings pressed? Read from the CONTROLS mapping, with a 4/5 fallback. */
function padShiftPressed(p: Gamepad, id: 'shiftUp' | 'shiftDown', fallbackIndex: number): boolean {
  const bindings = controlMapStore.get().bindings;
  const b = bindings ? bindings[id] : null;
  if (!b) {
    // No usable entry in the store (an old or corrupt `mj-controls-v1`): the stock bumper, read
    // exactly as this file always read it — `pressed` or an analog value over half.
    const raw = p.buttons ? p.buttons[fallbackIndex] : undefined;
    if (!raw) return false;
    return raw.pressed === true || (typeof raw.value === 'number' && raw.value > 0.5);
  }
  // The mapping's own reader, so a rebound bumper (or a paddle bound instead) works here at once
  // and the mapping screen can never disagree with the truck.
  return readBindingValue(p, b) > 0.5;
}

/** The first connected pad, or null. */
function anyPad(): Gamepad | null {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
  let pads: any;
  try { pads = navigator.getGamepads(); } catch { return null; }
  if (!pads) return null;
  for (const q of pads) { if (q && q.connected) return q as Gamepad; }
  return null;
}

/**
 * One bumper press: shift in MANUAL, or wake MANUAL and shift when the box is AUTOMATIC.
 *
 * EXPORTED for src/xr.ts: the VR controllers' shift goes through THIS function, so the headset
 * gets the identical path the pad bumper does - the same gate, the same dead time, and the same
 * session-only AUTO wake (a first press in automatic wakes manual and takes the shift). xr.ts
 * prefers it when it exists and falls back to shiftUp()/shiftDown() otherwise.
 */
export function padShift(dir: 1 | -1): void {
  if (!manual) { wakeManual(dir); return; }      // the first bumper press IS the ask to shift
  if (dir > 0) shiftUp(); else shiftDown();
}

/** Edge-detected SHIFT UP / SHIFT DOWN on any connected pad (see the header note on the poll). */
function pollPad(): void {
  const p = anyPad();
  if (!p) {
    // pad gone (unplugged mid-run): forget the held state, so a reconnect starts level
    if (padHeldDown || padHeldUp) { padHeldDown = false; padHeldUp = false; }
    return;
  }
  const down = padShiftPressed(p, 'shiftDown', PAD_SHIFT_DOWN);
  const up = padShiftPressed(p, 'shiftUp', PAD_SHIFT_UP);
  const prevDown = padHeldDown;
  const prevUp = padHeldUp;
  padHeldDown = down;
  padHeldUp = up;
  if (driverKeysAreSuppressed()) return;         // the mapping screen is capturing a button
  if (down && up) return;                        // LB + RB together cancel out: no shift, no wake
  if (down && !prevDown) padShift(-1);           // rising edge only: a held button shifts ONCE
  else if (up && !prevUp) padShift(1);
}

function tick(): void {
  pollCalls++;
  pollPad();
  if (!manual) return;                           // AUTOMATIC: nothing else (no DOM, no allocation)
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
  padHeldDown = false;
  padHeldUp = false;
  const badge = $('gearBadge');
  if (badge) { badge.classList.remove('shift'); badge.classList.remove('deny'); }
}

/**
 * The poll runs only while there is something to watch: MANUAL is on, or a pad is connected. A
 * phone — or a desktop driving on the keyboard — therefore has no timer at all.
 */
function syncPoll(): void {
  if (manual || padPresent) startPoll(); else stopPoll();
}

/** `gamepadconnected` / `gamepaddisconnected`: a pad appeared or went away. */
function onPadChange(): void {
  padPresent = anyPad() !== null;
  syncPoll();
}

/**
 * Mount the manual shifter: reads the persisted setting, wires the touch UP/DOWN pair, the menu's
 * AUTO / MANUAL row, the keyboard and the pad buttons. Called once from src/ui.ts (the HUD), so
 * the in-run gear badge and the menu row exist with no other file involved. Idempotent.
 */
export function installShiftControls(): void {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  savedManual = loadSetting();
  manual = savedManual;
  const up = $('shiftUp');
  const down = $('shiftDown');
  bindHold(up, () => shiftUp());
  bindHold(down, () => shiftDown());
  const a = $('transAuto');
  const m = $('transManual');
  if (a) a.addEventListener('click', (ev) => { ev.preventDefault(); setManual(false); });
  if (m) m.addEventListener('click', (ev) => { ev.preventDefault(); setManual(true); });
  try { window.addEventListener('keydown', onKey); } catch { /* no window (a node shim) */ }
  // THE PAD: watch for a controller so its bumpers shift in AUTOMATIC too. One probe now (for a
  // pad connected before this ran) and the two events for one that turns up later. No timer starts
  // here unless one of them says there IS a pad.
  try {
    window.addEventListener('gamepadconnected', onPadChange);
    window.addEventListener('gamepaddisconnected', onPadChange);
  } catch { /* no window */ }
  padPresent = anyPad() !== null;
  paint();
  syncPoll();
  installProbe();
}

// --------------------------------------------------------------------- probe ----

/**
 * `window.__SHIFT` — diagnostics for the probes (the same idea as `window.__CONTROLS` in
 * src/controlSettings.ts). Nothing in the game calls it.
 */
function installProbe(): void {
  if (typeof window === 'undefined') return;
  try {
    (window as any).__SHIFT = {
      manual: () => manual,
      saved: () => savedManual,
      gear: () => gear,
      fwdMph: () => fwdMph,
      shifting: () => shifting,
      pending: () => pendingDir,
      awaitingAdopt: () => awaitingAdopt,
      padPresent: () => padPresent,
      polling: () => poll !== null,
      polls: () => pollCalls,
      held: () => (padHeldDown ? 'down' : '') + (padHeldUp ? 'up' : ''),
      /** The two shift bindings as they are read right now (the stored mapping). */
      bindings: () => {
        const b = controlMapStore.get().bindings;
        return {
          up: b && b.shiftUp ? { ...b.shiftUp } : null,
          down: b && b.shiftDown ? { ...b.shiftDown } : null,
        };
      },
      /** Drive one tick by hand (the 50 ms timer is the only other caller). */
      pollOnce: () => { tick(); },
      /** Forget the held state, so the next poll reads as a fresh press. */
      resetPrev: () => { padHeldDown = false; padHeldUp = false; },
      /** Time n ticks — diagnostics only. */
      bench: (n: number) => {
        const t0 = performance.now();
        for (let i = 0; i < n; i++) tick();
        const t1 = performance.now();
        return { n, totalMs: t1 - t0, perCallUs: ((t1 - t0) * 1000) / Math.max(1, n) };
      },
      setManual, toggleManual, shiftUp, shiftDown, shiftNeutral,
    };
  } catch { /* ignore */ }
}
