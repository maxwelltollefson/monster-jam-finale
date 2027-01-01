/**
 * controlMap.ts — the controller / steering-wheel BINDING MODEL and its persisted store.
 *
 * `src/inputs.ts` reads this store on every gamepad poll; `src/controlSettings.ts` draws the
 * mapping screen. Nothing in here touches the physics.
 *
 * THE DEFAULTS ARE THE BINDINGS THE GAME SHIPPED WITH, so a driver who never opens the mapping
 * screen drives exactly as before (the reader in inputs.ts is arithmetically identical to the old
 * hard-coded one — see the note on `readBindingValue`):
 *
 *   THROTTLE          button 7  (RT)     STEER LEFT / RIGHT    axis 0, −/+      dz 0.08
 *   BRAKE / REVERSE   button 6  (LT)     REAR STEER L / R      axis 2, −/+      dz 0.18
 *   HANDBRAKE         button 0  (A)      CAMERA Y · RESET X · STEER MODE B · START A
 *   SHIFT DOWN        button 4  (LB)     SHIFT UP              button 5  (RB)
 *
 * THE SHIFT ROWS are the newest: the gearbox's two bumper buttons (read by src/shift.ts, which is
 * the ONLY consumer of those two bindings — src/inputs.ts never reads them, so the per-step drive
 * input is untouched). They are ordinary DIGITAL rows here, so they list in the mapping screen and
 * capture/rebind/swap like every other row. 4 and 5 are free of the other defaults above, and the
 * pause button's own 9 stays free too (see PAD_PAUSE_BUTTON in src/main.ts). A mapping stored
 * BEFORE these rows existed has no `shiftUp` / `shiftDown` entry and normalizes straight back to
 * the stock bumpers (see normalizeControlMap), so an old save keeps working.
 *
 * A BINDING is ONE physical input:
 *   { kind:'button', index, ... }   a button (a trigger's analog `value` is what is read, so RT/LT
 *                                   keep their 0..1 travel)
 *   { kind:'axis', index, sign, deadzone, rest, reach }
 *                                  an axis read AROUND ITS REST VALUE. A stick rests at 0 (rest 0,
 *                                  reach 1 → value = sign·raw, the old `|ax| > dz ? ax : 0`).
 *                                  A WHEEL PEDAL rests at an END STOP: rest ±1 and reach = the
 *                                  travel it actually makes, so the pedal reads 0 at rest and 1.0
 *                                  flat — and a pedal wired backwards only needs INVERT, the same
 *                                  sign flip the rear-steer toggle uses (`sign *= -1`).
 *
 * INVERT and the rear-steer FLIP are the same mechanism: one `sign` flip on the axis read. The
 * rear-steer toggle is that flip applied to the two rear-steer bindings (`rearSteerInvert`).
 *
 * Persisted format — localStorage `mj-controls-v1`, ONE JSON object:
 *   { "v":1, "rearSteerInvert":false,
 *     "bindings": { "throttle": {"kind":"button","index":7,"sign":1,"deadzone":0.02,"rest":0,"reach":1}, … } }
 * Nothing is written until something is actually changed; RESET TO DEFAULTS removes the key.
 */
import type { Action } from './inputs';

/** localStorage key for the whole mapping. */
export const CONTROL_MAP_KEY = 'mj-controls-v1';

export type BindingKind = 'button' | 'axis';
/** How inputs.ts consumes a control — fixed per control, never per binding. */
export type ControlUse = 'analog' | 'steer' | 'rear' | 'digital' | 'action';
export type ControlGroup = 'pedals' | 'steer' | 'buttons' | 'shift';

export type ControlId =
  | 'throttle' | 'brakeReverse'
  | 'steerLeft' | 'steerRight' | 'rearSteerLeft' | 'rearSteerRight'
  | 'handbrake' | 'camera' | 'reset' | 'steerMode' | 'start'
  | 'shiftUp' | 'shiftDown'
  | 'replay' | 'replayPlayPause' | 'replayBack' | 'replayForward' | 'replaySlow';

export interface Binding {
  kind: BindingKind;
  /** Button or axis index on the pad. */
  index: number;
  /** Axis only: +1 = the positive end of the axis is "pressed", −1 = the negative end (INVERT). */
  sign: 1 | -1;
  /** Value below which the input reads 0 (axis deadzone / analog trigger gate / digital threshold). */
  deadzone: number;
  /** Axis only: the value the axis rests at (0 for a stick, ±1 for a pedal at an end stop). */
  rest: number;
  /** Axis only: |travel| from `rest` to a full press (1 for a stick, 2 for a −1..+1 pedal). */
  reach: number;
}

export interface ControlDef {
  id: ControlId;
  label: string;
  group: ControlGroup;
  /** Keyboard reference (fixed — the keyboard is not remappable, it is shown for orientation). */
  keys: string;
  use: ControlUse;
  /** True for the two controls that read an analog 0..1 value (triggers, pedals). */
  analog: boolean;
  /** For `use: 'action'`: the Action inputs.ts emits. */
  action?: Action;
  def: Binding;
  hint: string;
}

const btn = (index: number, deadzone: number): Binding =>
  ({ kind: 'button', index, sign: 1, deadzone, rest: 0, reach: 1 });
const axis = (index: number, sign: 1 | -1, deadzone: number): Binding =>
  ({ kind: 'axis', index, sign, deadzone, rest: 0, reach: 1 });

/** Every control the game reads from a pad, in the order the mapping screen lists them. */
export const CONTROLS: ControlDef[] = [
  {
    id: 'throttle', label: 'Throttle', group: 'pedals', keys: 'W / ↑',
    use: 'analog', analog: true, def: btn(7, 0.02),
    hint: 'Right trigger (RT) on a standard pad — an analog value 0..1.',
  },
  {
    id: 'brakeReverse', label: 'Brake / Reverse', group: 'pedals', keys: 'S / ↓',
    use: 'analog', analog: true, def: btn(6, 0.02),
    hint: 'Left trigger (LT). Held while rolling forward it locks up, then throws the truck into reverse.',
  },
  {
    id: 'steerLeft', label: 'Steer left', group: 'steer', keys: '← / A',
    use: 'steer', analog: false, def: axis(0, -1, 0.08),
    hint: 'Left stick X, pushed left.',
  },
  {
    id: 'steerRight', label: 'Steer right', group: 'steer', keys: '→ / D',
    use: 'steer', analog: false, def: axis(0, 1, 0.08),
    hint: 'Left stick X, pushed right.',
  },
  {
    id: 'rearSteerLeft', label: 'Rear steer left', group: 'steer', keys: 'D (4WS)',
    use: 'rear', analog: false, def: axis(2, -1, 0.18),
    hint: 'Right stick X, pushed left. The REAR STEER INVERT switch below flips both rear rows at once.',
  },
  {
    id: 'rearSteerRight', label: 'Rear steer right', group: 'steer', keys: 'A (4WS)',
    use: 'rear', analog: false, def: axis(2, 1, 0.18),
    hint: 'Right stick X, pushed right.',
  },
  {
    id: 'handbrake', label: 'Handbrake', group: 'buttons', keys: 'SPACE',
    use: 'digital', analog: false, def: btn(0, 0.5),
    hint: 'A on a standard pad. Locks all four wheels.',
  },
  {
    id: 'camera', label: 'Camera', group: 'buttons', keys: 'C',
    use: 'action', analog: false, action: 'camera', def: btn(3, 0.5),
    hint: 'Chase / onboard toggle. While a REPLAY is playing the same button cuts to the next ' +
      'replay camera shot (orbit → trackside → …), which is why the replay transport has no ' +
      'separate "next shot" row.',
  },
  {
    id: 'reset', label: 'Reset truck', group: 'buttons', keys: 'T',
    use: 'action', analog: false, action: 'reset', def: btn(2, 0.5),
    hint: 'Puts the truck back on its wheels at the last checkpoint.',
  },
  {
    id: 'steerMode', label: 'Steer mode', group: 'buttons', keys: 'R',
    use: 'action', analog: false, action: 'steerMode', def: btn(1, 0.5),
    hint: 'Cycles FWD → 4WS → CRAB for when no rear-steer input is held.',
  },
  {
    id: 'start', label: 'Start / confirm', group: 'buttons', keys: '—',
    use: 'action', analog: false, action: 'start', def: btn(0, 0.5),
    hint: 'Shares button 0 (A) with the handbrake by default.',
  },
  {
    id: 'shiftUp', label: 'Shift up', group: 'shift', keys: 'E',
    use: 'digital', analog: false, def: btn(5, 0.5),
    hint: 'Right bumper (RB). One gear UP the R ↔ 1 ↔ 2 gate. In AUTOMATIC the first press switches ' +
      'the gearbox to MANUAL and takes that shift. N (neutral) and G (AUTO / MANUAL) are keyboard only.',
  },
  {
    id: 'shiftDown', label: 'Shift down', group: 'shift', keys: 'Q',
    use: 'digital', analog: false, def: btn(4, 0.5),
    hint: 'Left bumper (LB). One gear DOWN the gate. In AUTOMATIC the first press switches the ' +
      'gearbox to MANUAL and takes that shift.',
  },
  // ---- THE REPLAY TRANSPORT (src/replayUi.ts is the ONLY consumer) ------------------------------
  // Same shape as the two shift rows: ordinary DIGITAL rows, never read by `src/inputs.ts`, so the
  // per-step drive input is untouched and no driving binding can be disturbed. The one reader is
  // src/replayUi.ts, which polls them ITSELF because a replay freezes the live sim — `inputs.sample()`
  // (and with it the pad read) does not run while footage is playing, so a binding read only there
  // would never fire during a replay. They list, capture, rebind and swap like every other row
  // (group 'buttons' = the mapping screen's "Buttons & actions" section, which is the only group
  // list src/controlSettings.ts carries).
  //
  // WHY THESE BUTTONS: 8 (Back / View) is the one free face-ish button left on a standard Xbox pad
  // — 0 is handbrake+start, 1/2/3 are steer mode / reset / camera, 4/5 are the shifters, 6/7 the
  // pedals and 9 is the pause sheet (PAD_PAUSE_BUTTON in main.ts) — and "View" is the button that
  // means "look at something" on a console. The four D-pad directions (12-15) are entirely unused
  // by the game and read like a media player: left/right scrub, up = slow motion, down = play/pause.
  // NEXT SHOT is not a new row: the CAMERA binding (Y, button 3) already cuts to the next replay
  // camera while a replay is playing (main.ts's onAction handler), which is the same meaning the
  // keyboard's 'C' has there — and binding it twice would trip setBinding's swap and unseat it.
  {
    id: 'replay', label: 'Replay start / stop', group: 'buttons', keys: 'V',
    use: 'digital', analog: false, def: btn(8, 0.5),
    hint: 'Back / View button (8). Starts a replay of your run; press it again to end it. Works ' +
      'during a run and on the scorecard (the WATCH REPLAY doorway).',
  },
  {
    id: 'replayPlayPause', label: 'Replay play / pause', group: 'buttons', keys: 'K',
    use: 'digital', analog: false, def: btn(13, 0.5),
    hint: 'D-pad down (13). PAUSES the replay with the world still frozen, and plays it again from ' +
      'the same frame.',
  },
  {
    id: 'replayBack', label: 'Replay step back', group: 'buttons', keys: ',',
    use: 'digital', analog: false, def: btn(14, 0.5),
    hint: 'D-pad left (14). Steps the playhead back through the footage (hold to rewind).',
  },
  {
    id: 'replayForward', label: 'Replay step forward', group: 'buttons', keys: '.',
    use: 'digital', analog: false, def: btn(15, 0.5),
    hint: 'D-pad right (15). Steps the playhead forward through the footage (hold to fast-forward).',
  },
  {
    id: 'replaySlow', label: 'Replay slow motion', group: 'buttons', keys: 'M',
    use: 'digital', analog: false, def: btn(12, 0.5),
    hint: 'D-pad up (12). Cycles the replay speed 1x → 0.5x → 0.25x. The replay clock only — the ' +
      'live simulation is never slowed.',
  },
];

export const CONTROL_IDS: ControlId[] = CONTROLS.map((c) => c.id);
/** The four edge-triggered controls, in the order the old reader emitted them. */
export const ACTION_CONTROLS: ControlDef[] = CONTROLS.filter((c) => c.use === 'action');
/**
 * The two AXIS PAIRS: one physical axis drives both halves of a stick (left = negative side, right
 * = positive side), so INVERT on one half alone is meaningless — it would just make both halves
 * read the same way and cancel the pair out. INVERT therefore flips the PAIR.
 */
export const AXIS_PAIRS: Partial<Record<ControlId, ControlId>> = {
  steerLeft: 'steerRight', steerRight: 'steerLeft',
  rearSteerLeft: 'rearSteerRight', rearSteerRight: 'rearSteerLeft',
};
export const REAR_PAIR: ControlId[] = ['rearSteerLeft', 'rearSteerRight'];
export const GROUP_LABEL: Record<ControlGroup, string> = {
  pedals: 'Pedals', steer: 'Steering', buttons: 'Buttons & actions', shift: 'Transmission',
};

const BY_ID: Record<string, ControlDef> = {};
for (const c of CONTROLS) BY_ID[c.id] = c;
export function controlDef(id: ControlId): ControlDef { return BY_ID[id]; }

export interface ControlMap {
  v: number;
  /** The Xbox right-stick REAR STEER flip (the user's INVERT switch). */
  rearSteerInvert: boolean;
  bindings: Record<ControlId, Binding>;
}

export function defaultBinding(id: ControlId): Binding {
  const d = BY_ID[id];
  return { ...(d ? d.def : btn(0, 0.5)) };
}

export function defaultControlMap(): ControlMap {
  const bindings = {} as Record<ControlId, Binding>;
  for (const c of CONTROLS) bindings[c.id] = { ...c.def };
  return { v: 1, rearSteerInvert: false, bindings };
}

// ------------------------------------------------------------------ clamping ----

const MAX_BUTTONS = 31;
const MAX_AXES = 15;

function clampDeadzone(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(0.95, Math.max(0.02, n)) * 100) / 100;
}
function clampRest(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(1, n));
}
function clampReach(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0.1, Math.min(2, n));
}

/** Make any stored/partial binding safe. Anything unusable falls back to `fallback` (or stock). */
export function normalizeBinding(id: ControlId, raw: any, fallback?: Binding): Binding {
  const def = fallback ? { ...fallback } : defaultBinding(id);
  if (!raw || typeof raw !== 'object') return def;
  const kind: BindingKind = raw.kind === 'axis' ? 'axis' : raw.kind === 'button' ? 'button' : def.kind;
  const index = Number(raw.index);
  if (!Number.isFinite(index)) return def;
  const max = kind === 'button' ? MAX_BUTTONS : MAX_AXES;
  if (index < 0 || index > max) return def;
  const isAxis = kind === 'axis';
  return {
    kind,
    index: Math.round(index),
    sign: raw.sign === -1 ? -1 : 1,
    deadzone: clampDeadzone(raw.deadzone, def.deadzone),
    rest: isAxis ? clampRest(raw.rest) : 0,
    reach: isAxis ? clampReach(raw.reach) : 1,
  };
}

export function normalizeControlMap(raw: any): ControlMap {
  const out = defaultControlMap();
  if (!raw || typeof raw !== 'object') return out;
  out.rearSteerInvert = raw.rearSteerInvert === true;
  const b = raw.bindings;
  if (b && typeof b === 'object') {
    for (const id of CONTROL_IDS) {
      if (b[id]) out.bindings[id] = normalizeBinding(id, b[id], out.bindings[id]);
    }
  }
  return out;
}

export function bindingEquals(a: Binding, b: Binding): boolean {
  return a.kind === b.kind && a.index === b.index && a.sign === b.sign &&
    a.deadzone === b.deadzone && a.rest === b.rest && a.reach === b.reach;
}

/** Do two bindings drive the SAME physical input? (kind + index, and the sign for an axis — the
 *  two halves of one stick axis are complementary, not a conflict.) */
export function samePhysical(a: Binding, b: Binding): boolean {
  if (a.kind !== b.kind || a.index !== b.index) return false;
  return a.kind === 'button' ? true : a.sign === b.sign;
}

// --------------------------------------------------------------------- reader ----

/** A button's 0..1 value: its analog `value` when the browser reports one, else 0/1 from
 *  `pressed`. (A digital button reports value 1 when down, so both paths agree.) */
export function buttonValue(p: Gamepad, index: number): number {
  const b = p.buttons ? p.buttons[index] : undefined;
  if (!b) return 0;
  const v = typeof b.value === 'number' && b.value > 0 ? b.value : 0;
  return v || (b.pressed ? 1 : 0);
}

/**
 * The value of one binding, 0..1 (0 = not pressed). The ONLY place a binding is interpreted, so
 * the mapping screen and the driving code can never disagree.
 *
 * Stock bindings reduce to the reader the game shipped with:
 *   button + deadzone 0.02  →  `rt > 0.02 ? rt : 0`   (the triggers)
 *   button + deadzone 0.5   →  `pressed ? 1 : 0`      (handbrake and the four actions)
 *   axis sign +1 dz 0.08    →  `ax > 0.08 ? ax : 0`   (right half of the left stick)
 *   axis sign −1 dz 0.08    →  `-ax > 0.08 ? -ax : 0` (left half — steer = right − left is the old
 *                                                      `|ax| > 0.08 ? ax : 0`, byte for byte)
 */
export function readBindingValue(p: Gamepad, b: Binding): number {
  if (!b) return 0;
  if (b.kind === 'button') {
    const btn = p.buttons ? p.buttons[b.index] : undefined;
    if (!btn) return 0;
    // A DIGITAL binding (the stock handbrake and all four actions sit at deadzone 0.5) reads
    // `pressed` and nothing else — exactly the old `pressed ? 1 : 0`, so an analog value on a
    // button wired to a digital control cannot half-trigger it.
    if (b.deadzone > 0.05) return btn.pressed ? 1 : 0;
    // An ANALOG binding (the stock triggers, deadzone 0.02) reads the analog `value` alone, which
    // is the old `rt > 0.02 ? rt : 0`: a contradictory `pressed` with no `value` cannot invent
    // throttle. (A digital button reports value 1 when down, so binding one to the throttle works.)
    const v = typeof btn.value === 'number' && btn.value > 0 ? btn.value : 0;
    return v > b.deadzone ? v : 0;
  }
  const raw = p.axes ? p.axes[b.index] : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const travel = b.reach > 0.001 ? b.reach : 1;
  let v = (b.sign * (raw - b.rest)) / travel;
  if (v <= 0) return 0;
  if (v > 1) v = 1;
  return v > b.deadzone ? v : 0;
}

// ---------------------------------------------------------------------- store ----

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return null;
    return localStorage;
  } catch { return null; }
}

export interface SetBindingResult {
  ok: boolean;
  binding: Binding;
  /** Controls that were moved to make room (SWAP), in the order they were displaced. */
  swapped: ControlId[];
}

export class ControlMapStore {
  private map: ControlMap = defaultControlMap();
  private subs: (() => void)[] = [];

  /** The live map. READ ONLY from outside this class. */
  get(): ControlMap { return this.map; }
  binding(id: ControlId): Binding { return this.map.bindings[id] || defaultBinding(id); }
  rearSteerInvert(): boolean { return this.map.rearSteerInvert === true; }

  subscribe(fn: () => void): () => void {
    this.subs.push(fn);
    return () => { this.subs = this.subs.filter((f) => f !== fn); };
  }
  private notify(): void {
    for (const f of this.subs) { try { f(); } catch { /* a listener must never break a remap */ } }
  }

  /** Read localStorage and adopt it (a missing or corrupt entry is simply the stock map). */
  load(): ControlMap {
    const s = storage();
    let raw: any = null;
    if (s) { try { const t = s.getItem(CONTROL_MAP_KEY); if (t) raw = JSON.parse(t); } catch { raw = null; } }
    this.map = normalizeControlMap(raw);
    this.notify();
    return this.map;
  }

  /** Write the map out now (remap, invert, deadzone — all user-paced, so no debounce). */
  save(): void {
    const s = storage();
    if (!s) return;
    try { s.setItem(CONTROL_MAP_KEY, JSON.stringify(this.map)); } catch { /* private mode */ }
  }

  /** Everything back to the stock bindings, and the stored mapping removed. */
  reset(): void {
    this.map = defaultControlMap();
    const s = storage();
    if (s) { try { s.removeItem(CONTROL_MAP_KEY); } catch { /* ignore */ } }
    this.notify();
  }

  isDefault(): boolean {
    const d = defaultControlMap();
    if (this.map.rearSteerInvert !== d.rearSteerInvert) return false;
    for (const id of CONTROL_IDS) if (!bindingEquals(this.map.bindings[id], d.bindings[id])) return false;
    return true;
  }

  /**
   * Bind `id` to a new physical input. If another control already uses that input the two SWAP
   * PLACES (the displaced control inherits the binding `id` just gave up), so nothing is ever left
   * unbound. Returns what happened, for the screen to explain.
   */
  setBinding(id: ControlId, next: Partial<Binding>): SetBindingResult {
    const m = this.map;
    const prev = m.bindings[id] || defaultBinding(id);
    const b = normalizeBinding(id, { ...prev, ...next }, prev);
    if (bindingEquals(b, prev)) return { ok: true, binding: prev, swapped: [] };
    const displaced = CONTROL_IDS.filter((o) => o !== id && samePhysical(m.bindings[o], b));
    m.bindings[id] = b;
    for (const o of displaced) m.bindings[o] = { ...prev };
    this.save();
    this.notify();
    return { ok: true, binding: b, swapped: displaced };
  }

  /** The deadzone / analog gate of one control (0.02 .. 0.95). */
  setDeadzone(id: ControlId, dz: number): number {
    const m = this.map;
    const b = m.bindings[id];
    if (!b) return 0;
    const v = clampDeadzone(dz, b.deadzone);
    if (v === b.deadzone) return v;
    m.bindings[id] = { ...b, deadzone: v };
    this.save();
    this.notify();
    return v;
  }

  /**
   * INVERT one axis reading: the sign flip a backwards pedal or a mirrored stick needs, and the
   * same flip the rear-steer switch uses.
   *   · the REAR pair IS the rear-steer switch (one flag, two entry points: the big switch and the
   *     INVERT button on either rear row);
   *   · the STEER pair flips both halves together — inverting one half alone would make both halves
   *     read the same way and cancel the pair out;
   *   · a lone axis binding (a pedal on the throttle, say) just flips its own sign.
   */
  toggleInvert(id: ControlId): boolean {
    const m = this.map;
    const b = m.bindings[id];
    if (!b) return false;
    if (id === REAR_PAIR[0] || id === REAR_PAIR[1]) return this.setRearSteerInvert(!m.rearSteerInvert);
    if (b.kind !== 'axis') return false;
    const mate = AXIS_PAIRS[id];
    const c = mate ? m.bindings[mate] : null;
    if (mate && c && c.kind === 'axis') {
      m.bindings[id] = { ...b, sign: b.sign === -1 ? 1 : -1 };
      m.bindings[mate] = { ...c, sign: c.sign === -1 ? 1 : -1 };
      this.save();
      this.notify();
      return m.bindings[id].sign === -1;
    }
    m.bindings[id] = { ...b, sign: b.sign === -1 ? 1 : -1 };
    this.save();
    this.notify();
    return m.bindings[id].sign === -1;
  }

  /** The Xbox right-stick rear-steer flip (persisted with the rest of the mapping). */
  setRearSteerInvert(on: boolean): boolean {
    const v = on === true;
    if (this.map.rearSteerInvert === v) return v;
    this.map.rearSteerInvert = v;
    this.save();
    this.notify();
    return v;
  }
}

export const controlMapStore = new ControlMapStore();
// Adopt whatever was stored from the previous session before anyone reads it.
try { controlMapStore.load(); } catch { /* ignore */ }
