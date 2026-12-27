/**
 * controlSettings.ts — the CONTROLLER / WHEEL mapping screen (own DOM + own CSS).
 *
 * Nothing here relies on index.html or on any other module's markup: the panel, its stylesheet and a
 * small CONTROLS tab are created on demand and appended to <body>, the way src/tuningUi.ts and
 * src/careerUi.ts do. All ids/classes are prefixed `mj-ctl` so they cannot collide with the HUD.
 *
 * It is bound straight to `controlMapStore` (src/controlMap.ts), which is the same store the
 * driving code reads (src/inputs.ts): every tap writes through and persists, there is no APPLY.
 *
 * WHAT IT SHOWS
 *   · the connected pad: its `id`, whether the browser reports `mapping: standard` or a raw device,
 *     how many buttons/axes it has, and a live read-out of them (the only way to identify a button
 *     on an un-mapped wheel);
 *   · the REAR STEER INVERT switch — the user's "flip the input for the rear wheels" — with a line
 *     saying exactly what it does;
 *   · EVERY control src/inputs.ts reads (throttle, brake/reverse, steer left/right, rear steer
 *     left/right, handbrake, camera, reset, steer mode, start) with its CURRENT binding, its
 *     keyboard reference (fixed), and REMAP / INVERT / deadzone controls;
 *   · the TRANSMISSION section: SHIFT UP (RB) and SHIFT DOWN (LB), the same rows — read by
 *     src/shift.ts, the gearbox buttons, rebindable and swappable like any other;
 *   · RESET TO DEFAULTS, which removes the stored mapping.
 *
 * REMAP UX — tap REMAP: the row says "PRESS A BUTTON…", the next button OR axis you press on the
 * pad is captured (an axis also records where it RESTS, so a pedal that sits at an end stop reads 0
 * at rest and 1.0 flat). CANCEL, Escape or an 8 s timeout aborts. A CONFLICT — the input is already
 * used by another control — is RESOLVED BY SWAPPING: the two controls trade bindings and the panel
 * says so in words ("Swapped: HANDRAKE → Button 2"). Nothing is ever left unbound, and nothing is
 * ever refused without an explanation.
 *
 * Public API: openControls(), closeControls(), isControlsOpen(), mountControlsTab(),
 *             unmountControlsTab(), CONTROLS_PANEL_ID, and window.__CONTROLS for the probes.
 */
import {
  CONTROLS, CONTROL_IDS, GROUP_LABEL, REAR_PAIR, controlDef, controlMapStore,
} from './controlMap';
import type { Binding, ControlDef, ControlId, ControlGroup } from './controlMap';
import { suppressDriverKeys } from './inputs';
import { RUMBLE_LABELS, RUMBLE_LEVELS, diagnoseRumble, rumble } from './gamepadRumble';

declare global {
  interface Window {
    __CONTROLS?: {
      open: () => void;
      close: () => void;
      isOpen: () => boolean;
      store: typeof controlMapStore;
      devices: () => DeviceInfo[];
      state: () => ControlState;
      /** Drive the screen the way a finger does. */
      remap: (id: ControlId, b: Partial<Binding>) => { swapped: string[]; text: string };
      capture: (id: ControlId) => boolean;
      cancelCapture: () => boolean;
      capturing: () => string;
      invert: (id: ControlId) => boolean;
      deadzone: (id: ControlId, dz: number) => number;
      reset: () => boolean;
      refresh: () => void;
      /** GAMEPAD RUMBLE (src/gamepadRumble.ts): the live state and the row's own setter. */
      rumble: () => Record<string, any>;
      setRumble: (v: string) => string;
    };
  }
}

// --------------------------------------------------------------------------- ids ----

export const CONTROLS_PANEL_ID = 'mj-ctl-panel';
export const CONTROLS_SCRIM_ID = 'mj-ctl-scrim';
export const CONTROLS_TAB_ID = 'mj-ctl-tab';
/** The in-menu link that replaces the floating tab on a TOUCH device (see the CSS note). */
export const CONTROLS_LINK_ID = 'mj-ctl-link';
export const CONTROLS_STYLE_ID = 'mj-ctl-style';
export const CONTROLS_CAPTURE_ID = 'mj-ctl-capture';

const idRow = (id: ControlId) => `mj-ctl-row-${id}`;
const idBind = (id: ControlId) => `mj-ctl-bind-${id}`;
const idRemap = (id: ControlId) => `mj-ctl-remap-${id}`;
const idInv = (id: ControlId) => `mj-ctl-inv-${id}`;
const idDzBox = (id: ControlId) => `mj-ctl-dz-${id}`;
const idDzVal = (id: ControlId) => `mj-ctl-dzval-${id}`;
const idDzDec = (id: ControlId) => `mj-ctl-dzdec-${id}`;
const idDzInc = (id: ControlId) => `mj-ctl-dzinc-${id}`;

/** How long a capture waits before it gives up. */
const CAPTURE_TIMEOUT_MS = 8000;
/** How far an axis must move from its rest value to be captured. */
const CAPTURE_AXIS_DELTA = 0.35;
/** Deadzone step for the − / + buttons. */
const DZ_STEP = 0.05;

/** The names a `mapping: standard` pad's buttons have (XInput layout). Raw devices show numbers. */
const STD_BUTTON_NAMES = [
  'A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'BACK', 'START', 'LS', 'RS',
  'D↑', 'D↓', 'D←', 'D→', 'GUIDE',
];

// --------------------------------------------------------------------------- css ----

const CSS = `
#${CONTROLS_SCRIM_ID}{position:fixed;inset:0;z-index:129;background:rgba(3,5,9,.62);opacity:0;pointer-events:none;transition:opacity .2s ease;}
#${CONTROLS_SCRIM_ID}.on{opacity:1;pointer-events:auto;}
#${CONTROLS_PANEL_ID}{
  position:fixed;left:0;top:0;bottom:0;z-index:130;width:min(462px,100vw);max-width:100vw;
  display:flex;flex-direction:column;min-height:0;
  background:linear-gradient(180deg,#0e1118 0%,#07090d 100%);
  border-right:1px solid rgba(255,255,255,.12);box-shadow:10px 0 44px rgba(0,0,0,.66);
  color:#e7ecf6;font-family:inherit;font-size:13px;line-height:1.35;
  transform:translateX(-104%);transition:transform .24s cubic-bezier(.22,.8,.28,1);
  -webkit-tap-highlight-color:transparent;}
#${CONTROLS_PANEL_ID}.open{transform:none;}
#${CONTROLS_PANEL_ID} *{box-sizing:border-box;}
#${CONTROLS_PANEL_ID} .ctlHead{flex:0 0 auto;display:flex;align-items:center;gap:10px;
  padding:calc(10px + var(--safe-t,0px)) calc(10px + var(--safe-r,0px)) 10px calc(14px + var(--safe-l,0px));
  border-bottom:1px solid rgba(255,255,255,.10);background:rgba(255,255,255,.035);}
#${CONTROLS_PANEL_ID} .ctlHeadT{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px;}
#${CONTROLS_PANEL_ID} .ctlKicker{font-size:9.5px;font-weight:900;letter-spacing:.22em;color:#ffd23f;text-transform:uppercase;}
#${CONTROLS_PANEL_ID} .ctlDevName{font-size:12.5px;font-weight:800;color:#eef2fa;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
#${CONTROLS_PANEL_ID} .ctlX{flex:0 0 auto;width:46px;height:46px;min-width:46px;min-height:46px;
  border-radius:12px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.07);
  color:#e7ecf6;font-size:16px;font-weight:800;line-height:1;cursor:pointer;}
#${CONTROLS_PANEL_ID} .ctlX:active{background:rgba(255,255,255,.16);}
#${CONTROLS_PANEL_ID} .ctlBody{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;
  -webkit-overflow-scrolling:touch;
  padding:12px calc(12px + var(--safe-r,0px)) calc(20px + var(--safe-b,0px)) calc(12px + var(--safe-l,0px));}
#${CONTROLS_PANEL_ID} .ctlSec{margin:0 0 14px;}
#${CONTROLS_PANEL_ID} .ctlSecH{font-size:9.5px;font-weight:900;letter-spacing:.2em;color:rgba(255,255,255,.45);
  text-transform:uppercase;margin:0 0 7px 2px;}
#${CONTROLS_PANEL_ID} .ctlDevLine{font-size:11.5px;line-height:1.45;color:rgba(255,255,255,.72);
  padding:9px 11px;border-radius:12px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.08);}
#${CONTROLS_PANEL_ID} .ctlDevLine b{color:#eef2fa;}
#${CONTROLS_PANEL_ID} .ctlDevId{display:block;margin-bottom:5px;font-size:12px;font-weight:800;color:#eef2fa;
  overflow-wrap:anywhere;line-height:1.35;}
#${CONTROLS_PANEL_ID} .ctlStd{display:inline-block;margin-left:6px;padding:1px 7px;border-radius:8px;
  font-size:9.5px;font-weight:900;letter-spacing:.08em;vertical-align:1px;}
#${CONTROLS_PANEL_ID} .ctlStd.yes{background:rgba(57,211,83,.18);color:#7ff09a;border:1px solid rgba(57,211,83,.42);}
#${CONTROLS_PANEL_ID} .ctlStd.no{background:rgba(255,210,63,.14);color:#ffd23f;border:1px solid rgba(255,210,63,.38);}
#${CONTROLS_PANEL_ID} .ctlMon{margin-top:7px;padding:8px 10px;border-radius:10px;
  background:rgba(6,8,12,.72);border:1px solid rgba(255,255,255,.07);
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;line-height:1.5;
  color:rgba(255,255,255,.66);white-space:pre-wrap;word-break:break-word;}
#${CONTROLS_PANEL_ID} .ctlMon b{color:#7ff09a;font-weight:700;}
#${CONTROLS_PANEL_ID} .ctlRow{padding:9px 11px 10px;border-radius:13px;margin:0 0 8px;
  background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.085);}
#${CONTROLS_PANEL_ID} .ctlRow.capturing{border-color:rgba(255,210,63,.72);background:rgba(255,210,63,.10);
  box-shadow:0 0 0 1px rgba(255,210,63,.28) inset;}
#${CONTROLS_PANEL_ID} .ctlRowTop{display:flex;align-items:baseline;gap:8px;}
#${CONTROLS_PANEL_ID} .ctlLabel{flex:1 1 auto;min-width:0;font-size:12.5px;font-weight:800;letter-spacing:.02em;
  text-transform:uppercase;color:#eef2fa;}
#${CONTROLS_PANEL_ID} .ctlKeys{flex:0 0 auto;font-size:10px;font-weight:800;letter-spacing:.06em;
  color:rgba(255,255,255,.42);white-space:nowrap;}
#${CONTROLS_PANEL_ID} .ctlBind{margin-top:3px;font-size:13.5px;font-weight:800;color:#ffd23f;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}
#${CONTROLS_PANEL_ID} .ctlRow.capturing .ctlBind{color:#fff;}
#${CONTROLS_PANEL_ID} .ctlActions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;}
#${CONTROLS_PANEL_ID} .ctlBtn{min-height:46px;min-width:46px;padding:0 13px;border-radius:12px;
  border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.075);color:#e7ecf6;
  font-family:inherit;font-size:11px;font-weight:900;letter-spacing:.12em;text-transform:uppercase;
  cursor:pointer;touch-action:manipulation;-webkit-user-select:none;user-select:none;}
#${CONTROLS_PANEL_ID} .ctlBtn:active{background:rgba(255,255,255,.18);}
#${CONTROLS_PANEL_ID} .ctlBtn[disabled]{opacity:.4;cursor:default;}
#${CONTROLS_PANEL_ID} .ctlBtn.on{background:rgba(255,210,63,.24);border-color:rgba(255,210,63,.65);color:#ffe680;}
#${CONTROLS_PANEL_ID} .ctlBtn.remap{background:rgba(120,180,255,.14);border-color:rgba(120,180,255,.42);}
#${CONTROLS_PANEL_ID} .ctlBtn.danger{background:rgba(255,90,70,.16);border-color:rgba(255,110,90,.5);color:#ffb3a6;}
#${CONTROLS_PANEL_ID} .ctlDz{display:flex;align-items:center;gap:0;border-radius:12px;overflow:hidden;
  border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.05);}
#${CONTROLS_PANEL_ID} .ctlStep{width:46px;height:46px;min-width:46px;min-height:46px;border:0;
  background:rgba(255,255,255,.07);color:#e7ecf6;font-size:19px;font-weight:800;line-height:1;
  cursor:pointer;touch-action:manipulation;-webkit-user-select:none;user-select:none;}
#${CONTROLS_PANEL_ID} .ctlStep:active{background:rgba(255,255,255,.2);}
#${CONTROLS_PANEL_ID} .ctlDzVal{width:52px;text-align:center;font-size:12px;font-weight:800;
  font-variant-numeric:tabular-nums;color:#cfd8e8;}
#${CONTROLS_PANEL_ID} .ctlDzLbl{font-size:9px;font-weight:900;letter-spacing:.14em;color:rgba(255,255,255,.4);
  margin-right:6px;text-transform:uppercase;}
#${CONTROLS_PANEL_ID} .ctlHint{margin-top:8px;font-size:11px;line-height:1.45;color:rgba(255,255,255,.58);}
#${CONTROLS_PANEL_ID} .ctlHint b{color:#ffd23f;}
#${CONTROLS_PANEL_ID} .ctlFoot{margin-bottom:0;}
#${CONTROLS_PANEL_ID} .ctlFootRow{display:flex;flex-wrap:wrap;gap:8px;}
#${CONTROLS_PANEL_ID} .ctlCap{flex:0 0 auto;display:none;align-items:center;gap:10px;
  padding:10px calc(12px + var(--safe-r,0px)) calc(10px + var(--safe-b,0px)) calc(12px + var(--safe-l,0px));
  border-top:1px solid rgba(255,210,63,.4);background:rgba(255,210,63,.10);}
#${CONTROLS_PANEL_ID} .ctlCap.on{display:flex;}
#${CONTROLS_PANEL_ID} .ctlCapT{flex:1 1 auto;min-width:0;}
#${CONTROLS_PANEL_ID} .ctlCapA{font-size:12.5px;font-weight:900;letter-spacing:.04em;color:#ffe680;}
#${CONTROLS_PANEL_ID} .ctlCapB{font-size:11px;line-height:1.4;color:rgba(255,255,255,.68);margin-top:2px;}
#${CONTROLS_PANEL_ID} .ctlCap .ctlBtn{flex:0 0 auto;}
#${CONTROLS_TAB_ID}{position:fixed;z-index:117;left:calc(68px + var(--safe-l,0px));top:calc(12px + var(--safe-t,0px));
  display:flex;align-items:center;justify-content:center;gap:5px;
  min-width:46px;min-height:46px;padding:0 13px;cursor:pointer;
  border-radius:12px;border:1px solid rgba(255,255,255,.16);background:rgba(12,14,20,.74);
  -webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);
  color:#cfd6e4;font-family:inherit;font-size:10.5px;font-weight:900;letter-spacing:.16em;
  text-transform:uppercase;white-space:nowrap;box-shadow:0 6px 22px rgba(0,0,0,.4);
  touch-action:manipulation;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;}
#${CONTROLS_TAB_ID}:active{color:#ffd23f;}
#${CONTROLS_TAB_ID}.hidden{display:none;}
/* On a PHONE the tab lives in the free top-left band under the mute button, and only while the
   menu is up: during a run the touch pad (y 110-300 at 844x390) and the title/chassis panels own
   every usable corner, and the mapping screen is a before-you-drive screen anyway. */
/* PHONES: the floating tab used to sit at (14,62) - measured 390x844 tab [14,62,98,46] against the
   menu panel .mjMenu [34,99,322,706], and 844x390 tab [14,62,98,46] against .mjMenu [34,75,776,296],
   i.e. ON TOP OF THE MAIN MENU (the user: "The controls button on mobile at least is over top of
   the main menu"). There is no clear corner on a phone with the menu up, so on touch the floating
   tab is GONE and a small link inside the menu footer takes its place - it is laid out in the
   panel, so it cannot overlap anything. Desktop keeps the tab. */
body.mj-touch #${CONTROLS_TAB_ID}{display:none;}
#${CONTROLS_LINK_ID}{display:none;align-items:center;justify-content:center;gap:6px;margin:2px auto 0;
  padding:8px 14px;min-height:36px;border-radius:10px;cursor:pointer;
  border:1px solid rgba(255,255,255,.16);background:rgba(12,14,20,.55);
  color:#cfd6e4;font-family:inherit;font-size:11px;font-weight:900;letter-spacing:.14em;
  text-transform:uppercase;touch-action:manipulation;-webkit-tap-highlight-color:transparent;}
body.mj-touch #${CONTROLS_LINK_ID}{display:inline-flex;}
#${CONTROLS_LINK_ID}:active{color:#ffd23f;}
body.mj-garage-open #${CONTROLS_LINK_ID},
body.mj-career-open #${CONTROLS_LINK_ID}{display:none;}
body.mj-touch:not(.mj-menu-open) #${CONTROLS_TAB_ID}{display:none;}
body.mj-garage-open #${CONTROLS_TAB_ID},
body.mj-career-open #${CONTROLS_TAB_ID}{display:none;}
@media (orientation: landscape) and (max-height: 560px){
  #${CONTROLS_TAB_ID}{left:calc(152px + var(--safe-l,0px));}
  #${CONTROLS_PANEL_ID} .ctlBody{padding-top:9px;}
  #${CONTROLS_PANEL_ID} .ctlSec{margin-bottom:10px;}
  #${CONTROLS_PANEL_ID} .ctlRow{padding:7px 10px 8px;}
  #${CONTROLS_PANEL_ID} .ctlBind{font-size:12.5px;}
}
/* ---- GAMEPAD RUMBLE row: four levels in one line, every one of them a >= 44 px target ---- */
#${CONTROLS_PANEL_ID} .ctlSeg{display:flex;gap:5px;margin-top:6px;}
#${CONTROLS_PANEL_ID} .ctlSeg .ctlBtn{flex:1 1 0;min-width:44px;padding:0 5px;letter-spacing:.06em;font-size:10.5px;}
#${CONTROLS_PANEL_ID} .ctlSeg .ctlBtn.on{background:rgba(255,210,63,.26);border-color:rgba(255,210,63,.66);color:#ffe680;}
#${CONTROLS_PANEL_ID} .ctlRumVal{margin-top:5px;font-size:13.5px;font-weight:800;color:#ffd23f;}
#${CONTROLS_PANEL_ID} .ctlRumDev{margin-top:2px;font-size:10.5px;line-height:1.45;color:rgba(255,255,255,.5);
  overflow-wrap:anywhere;}
/* The "this pad cannot rumble" note: shown ONLY when a pad is connected and cannot be driven
   (an iPhone, or a pad with no motors), never on the PC where the same pad rumbles. */
#${CONTROLS_PANEL_ID} .ctlRumNote{margin-top:6px;padding:7px 9px;border-left:3px solid #ff9f43;
  background:rgba(255,159,67,.13);border-radius:0 6px 6px 0;
  font-size:10.5px;line-height:1.5;font-weight:700;color:#ffd9a3;overflow-wrap:anywhere;}
#${CONTROLS_PANEL_ID} .ctlRumNote[hidden]{display:none;}
@media (prefers-reduced-motion: reduce){
  #${CONTROLS_PANEL_ID}, #${CONTROLS_SCRIM_ID}{transition:none;}
}
`;

function injectStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(CONTROLS_STYLE_ID)) return;
  const st = document.createElement('style');
  st.id = CONTROLS_STYLE_ID;
  st.textContent = CSS;
  (document.head || document.documentElement).appendChild(st);
}

// ------------------------------------------------------------------- module state ----

interface RowRefs {
  row: HTMLElement;
  bind: HTMLElement;
  remap: HTMLButtonElement;
  inv: HTMLButtonElement | null;
  dzBox: HTMLElement | null;
  dzVal: HTMLElement | null;
  dzDec: HTMLButtonElement | null;
  dzInc: HTMLButtonElement | null;
  def: ControlDef;
}

let panelEl: HTMLElement | null = null;
let scrimEl: HTMLElement | null = null;
let tabEl: HTMLElement | null = null;
/** The in-menu link the touch layout uses instead of the floating tab. */
let linkEl: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let devNameEl: HTMLElement | null = null;
let devLineEl: HTMLElement | null = null;
let monEl: HTMLElement | null = null;
let invBtn: HTMLButtonElement | null = null;
let invVal: HTMLElement | null = null;
let resetBtn: HTMLButtonElement | null = null;
let footHintEl: HTMLElement | null = null;
let capEl: HTMLElement | null = null;
let capTEl: HTMLElement | null = null;
let capBEl: HTMLElement | null = null;
let cancelBtn: HTMLButtonElement | null = null;
/** GAMEPAD RUMBLE row (src/gamepadRumble.ts): the read-out, the pad line and the four buttons. */
let rumbleValEl: HTMLElement | null = null;
let rumbleDevEl: HTMLElement | null = null;
/** The "this pad cannot rumble" note (hidden unless a connected pad has no actuator). */
let rumbleNoteEl: HTMLElement | null = null;
const rumbleBtns: HTMLButtonElement[] = [];
/** What the two rumble lines currently say, so the 20 Hz poll can change-gate its DOM writes. */
let rumbleValText = '';
let rumbleDevText = '';
let rumbleNoteText = '';

const rows: Partial<Record<ControlId, RowRefs>> = {};
let isOpen = false;
let tabWanted = true;
let pollTimer: number | null = null;
let capTimer: number | null = null;

/** The row waiting for a press. */
let capture: {
  id: ControlId;
  until: number;
  baseBtn: number[];
  baseAx: number[];
  /** the last conflict line, kept for the toast after the capture lands */
  note: string;
} | null = null;

// ------------------------------------------------------------------------- helpers ----

function nowMs(): number {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

function fmt2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2);
}

/** Escape a device id before it goes into innerHTML (a pad id is attacker-supplied in theory). */
function esc(s: string): string {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}

/** Connected pads right now (the array can be stale, so call it when you need it). */
export interface DeviceInfo {
  index: number;
  id: string;
  mapping: string;
  buttons: number;
  axes: number;
}
export function padDevices(): DeviceInfo[] {
  const out: DeviceInfo[] = [];
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return out;
  let pads: any;
  try { pads = navigator.getGamepads(); } catch { return out; }
  // `getGamepads()` is allowed to hand back anything (null, a short array, a shim's odd object):
  // never `for..of` it and never trust its length — index into it, guarded.
  if (!pads || typeof pads.length !== 'number') return out;
  for (let i = 0; i < pads.length && i < 16; i++) {
    let p: any;
    try { p = pads[i]; } catch { continue; }
    if (p && typeof p === 'object' && p.connected) {
      out.push({
        index: p.index ?? i,
        id: p.id || 'Gamepad',
        mapping: p.mapping || '',
        buttons: p.buttons ? p.buttons.length : 0,
        axes: p.axes ? p.axes.length : 0,
      });
    }
  }
  return out;
}

function firstPad(): Gamepad | null {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
  let pads: any;
  try { pads = navigator.getGamepads(); } catch { return null; }
  if (!pads || typeof pads.length !== 'number') return null;
  for (let i = 0; i < pads.length && i < 16; i++) {
    let p: any;
    try { p = pads[i]; } catch { continue; }
    if (p && typeof p === 'object' && p.connected) return p as Gamepad;
  }
  return null;
}

function isStandard(p: Gamepad | null): boolean {
  return !!p && p.mapping === 'standard';
}

function stdButtonName(i: number): string {
  return STD_BUTTON_NAMES[i] || '';
}

/** What a binding currently is, in words — "Button 7 (RT)", "Axis 2 ← − · rest +1.00". */
export function describeBinding(b: Binding, standard: boolean, flipped = false): string {
  if (!b) return '—';
  if (b.kind === 'button') {
    const nm = standard ? stdButtonName(b.index) : '';
    return `Button ${b.index}${nm ? ` (${nm})` : ''}`;
  }
  // `flipped` is the REAR STEER INVERT switch, which is applied to the pair after it is read; the
  // row shows the direction the driver actually gets, and says why.
  const sgn = flipped ? -b.sign : b.sign;
  const dir = sgn > 0 ? '→ +' : '← −';
  const rest = Math.abs(b.rest) < 0.005 ? '' : ` · rest ${fmt2(b.rest)}`;
  const travel = b.reach === 1 ? '' : ` · travel ${fmt2(b.reach)}`;
  return `Axis ${b.index} ${dir}${rest}${travel}${flipped ? ' · flipped' : ''}`;
}

/** True when the rear-steer switch is flipping this control's reading. */
function rowFlipped(id: ControlId): boolean {
  return (id === REAR_PAIR[0] || id === REAR_PAIR[1]) && controlMapStore.rearSteerInvert();
}

function setHint(html: string): void {
  if (footHintEl) footHintEl.innerHTML = html;
}

// ------------------------------------------------------------------- device read-out ----

function refreshDevice(): void {
  if (!devNameEl) return;
  const pads = padDevices();
  if (!pads.length) {
    devNameEl.textContent = 'No controller detected';
    if (devLineEl) {
      devLineEl.innerHTML = 'Plug in a controller, wheel or pedals — the browser lists it here the ' +
        'moment it appears (a Bluetooth pad needs one press to wake up). The bindings below still ' +
        'apply to the first pad that connects.';
    }
    if (monEl) { monEl.textContent = 'no pad — waiting for a controller'; monEl.classList.remove('on'); }
    return;
  }
  const d = pads[0];
  const standard = d.mapping === 'standard';
  const more = pads.length > 1 ? ` · +${pads.length - 1} more` : '';
  devNameEl.textContent = d.id;
  devNameEl.title = d.id;
  if (devLineEl) {
    // The header ellipsizes a long device name on a 320 px phone, so the full `id` is repeated here
    // where it can wrap: the driver has to be able to read which wheel the browser actually found.
    devLineEl.innerHTML = `<span class="ctlDevId">${esc(d.id)}</span>` +
      `Pad #${d.index} · <b>${d.buttons}</b> buttons · <b>${d.axes}</b> axes${more}` +
      `<span class="ctlStd ${standard ? 'yes' : 'no'}">${standard ? 'mapping: standard' : 'mapping: raw / unmapped'}</span>`;
  }
}

function refreshMonitor(): void {
  if (!monEl) return;
  const p = firstPad();
  if (!p) { monEl.textContent = 'no pad — waiting for a controller'; return; }
  // WHO OWNS EACH BUTTON right now (the stored mapping), so a press in the live read-out names its
  // own control — "5(RB) → SHIFT UP". That is the answer to "is this button already taken?" shown
  // BEFORE a REMAP is started; the capture itself answers it again in words afterwards (see the
  // swap note in finishCapture).
  const owners: string[] = [];
  const bindings = controlMapStore.get().bindings;
  for (const id of CONTROL_IDS) {
    const b = bindings[id];
    if (b && b.kind === 'button' && b.index >= 0 && b.index < 32) {
      const nm = controlDef(id).label.toUpperCase();
      owners[b.index] = owners[b.index] ? `${owners[b.index]} + ${nm}` : nm;
    }
  }
  const pressed: string[] = [];
  const nb = Math.min(p.buttons ? p.buttons.length : 0, 32);
  for (let i = 0; i < nb; i++) {
    const b = p.buttons[i];
    const v = (typeof b.value === 'number' && b.value > 0 ? b.value : 0) || (b.pressed ? 1 : 0);
    if (v > 0.02) {
      pressed.push((v >= 0.99 ? String(i) : `${i}(${fmt2(v)})`) + (owners[i] ? ` \u2192 ${owners[i]}` : ''));
    }
  }
  const axes: string[] = [];
  const na = Math.min(p.axes ? p.axes.length : 0, 8);
  for (let i = 0; i < na; i++) {
    const v = p.axes[i];
    axes.push(`${i}:${fmt2(Number.isFinite(v) ? v : 0)}`);
  }
  monEl.textContent = `buttons pressed: ${pressed.length ? pressed.join(' ') : '—'}\naxes: ${axes.join('  ') || '—'}`;
}

// ------------------------------------------------------------------------- rows ----

function buildRow(def: ControlDef): HTMLElement {
  const row = document.createElement('div');
  row.className = 'ctlRow';
  row.id = idRow(def.id);
  row.dataset.ctl = def.id;
  row.title = def.hint;

  const top = document.createElement('div');
  top.className = 'ctlRowTop';
  const label = document.createElement('span');
  label.className = 'ctlLabel';
  label.textContent = def.label;
  const keys = document.createElement('span');
  keys.className = 'ctlKeys';
  keys.textContent = def.keys;
  top.appendChild(label);
  top.appendChild(keys);

  const bind = document.createElement('div');
  bind.className = 'ctlBind';
  bind.id = idBind(def.id);

  const actions = document.createElement('div');
  actions.className = 'ctlActions';

  const remap = document.createElement('button');
  remap.type = 'button';
  remap.className = 'ctlBtn remap';
  remap.id = idRemap(def.id);
  remap.textContent = 'Remap';
  remap.setAttribute('aria-label', `Remap ${def.label}`);
  remap.addEventListener('click', (ev) => {
    ev.preventDefault();
    if (capture && capture.id === def.id) cancelCapture(); else beginCapture(def.id);
  });
  actions.appendChild(remap);

  // INVERT and the deadzone only make sense for an axis (or for an analog control, whose trigger
  // gate is the same deadzone). A digital button gets REMAP and nothing else.
  const wantsAxisUi = def.def.kind === 'axis';
  let inv: HTMLButtonElement | null = null;
  let dzBox: HTMLElement | null = null;
  let dzVal: HTMLElement | null = null;
  let dzDec: HTMLButtonElement | null = null;
  let dzInc: HTMLButtonElement | null = null;

  if (wantsAxisUi || def.analog) {
    if (wantsAxisUi) {
      inv = document.createElement('button');
      inv.type = 'button';
      inv.className = 'ctlBtn';
      inv.id = idInv(def.id);
      inv.textContent = 'Invert';
      inv.setAttribute('aria-label', `Invert ${def.label} axis`);
      inv.addEventListener('click', (ev) => {
        ev.preventDefault();
        const b = controlMapStore.binding(def.id);
        if (b.kind !== 'axis') return;
        const now = controlMapStore.toggleInvert(def.id);
        const rearPair = def.id === REAR_PAIR[0] || def.id === REAR_PAIR[1];
        setHint(rearPair
          ? `Rear steer <b>${now ? 'FLIPPED' : 'back to stock'}</b> — the whole rear-steer axis is read the ` +
            `${now ? 'other' : 'normal'} way round (the same switch as REAR STEER INVERT above).`
          : `<b>${def.label}</b> INVERT is now ${now ? 'ON' : 'OFF'} — the axis is read the ${now ? 'other' : 'normal'} way round.`);
        refresh();
      });
      actions.appendChild(inv);
    }
    dzBox = document.createElement('span');
    dzBox.className = 'ctlDz';
    dzBox.id = idDzBox(def.id);
    const lbl = document.createElement('span');
    lbl.className = 'ctlDzLbl';
    lbl.textContent = 'dz';
    dzDec = document.createElement('button');
    dzDec.type = 'button';
    dzDec.className = 'ctlStep';
    dzDec.id = idDzDec(def.id);
    dzDec.textContent = '−';
    dzDec.setAttribute('aria-label', `Lower the ${def.label} deadzone`);
    dzDec.addEventListener('click', (ev) => { ev.preventDefault(); stepDeadzone(def.id, -DZ_STEP); });
    dzVal = document.createElement('span');
    dzVal.className = 'ctlDzVal';
    dzVal.id = idDzVal(def.id);
    dzInc = document.createElement('button');
    dzInc.type = 'button';
    dzInc.className = 'ctlStep';
    dzInc.id = idDzInc(def.id);
    dzInc.textContent = '+';
    dzInc.setAttribute('aria-label', `Raise the ${def.label} deadzone`);
    dzInc.addEventListener('click', (ev) => { ev.preventDefault(); stepDeadzone(def.id, DZ_STEP); });
    dzBox.appendChild(lbl);
    dzBox.appendChild(dzDec);
    dzBox.appendChild(dzVal);
    dzBox.appendChild(dzInc);
    actions.appendChild(dzBox);
  }

  row.appendChild(top);
  row.appendChild(bind);
  row.appendChild(actions);
  rows[def.id] = { row, bind, remap, inv, dzBox, dzVal, dzDec, dzInc, def };
  return row;
}

function stepDeadzone(id: ControlId, delta: number): void {
  const b = controlMapStore.binding(id);
  const next = controlMapStore.setDeadzone(id, b.deadzone + delta);
  setHint(`<b>${controlDef(id).label}</b> deadzone <b>${fmt2(next)}</b> — anything below it reads as zero.`);
  refreshRow(id);
}

function refreshRow(id: ControlId): void {
  const r = rows[id];
  if (!r) return;
  const p = firstPad();
  const b = controlMapStore.binding(id);
  const flipped = rowFlipped(id);
  const capturing = !!capture && capture.id === id;
  r.bind.textContent = capturing ? 'PRESS A BUTTON OR AXIS…' : describeBinding(b, isStandard(p), flipped);
  r.row.classList.toggle('capturing', capturing);
  r.remap.textContent = capturing ? 'Cancel' : 'Remap';
  if (r.inv) {
    r.inv.style.display = b.kind === 'axis' ? '' : 'none';
    const inv = b.kind === 'axis' && (flipped || b.sign === -1);
    r.inv.classList.toggle('on', inv);
    r.inv.setAttribute('aria-pressed', inv ? 'true' : 'false');
    r.inv.textContent = inv ? 'Inverted' : 'Invert';
  }
  if (r.dzBox) {
    const show = b.kind === 'axis' || r.def.analog;
    r.dzBox.style.display = show ? '' : 'none';
    if (r.dzVal) r.dzVal.textContent = fmt2(b.deadzone);
  }
}

function refreshInvertSwitch(): void {
  const on = controlMapStore.rearSteerInvert();
  if (invBtn) {
    invBtn.classList.toggle('on', on);
    invBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    invBtn.textContent = on ? 'Flipped' : 'Flip rear steer';
  }
  if (invVal) {
    invVal.textContent = on ? 'ON — push right = rear swings left' : 'OFF — push right = rear swings right';
    invVal.style.color = on ? '#ffe680' : 'rgba(255,255,255,.6)';
  }
}

function refreshReset(): void {
  if (!resetBtn) return;
  resetBtn.disabled = controlMapStore.isDefault();
  resetBtn.textContent = controlMapStore.isDefault() ? 'Defaults in use' : 'Reset to defaults';
}

/**
 * The GAMEPAD RUMBLE row: the current level in words, the four buttons, a line that says what the
 * pad can actually do, and — only when a pad IS connected and cannot be driven — the honest
 * "this browser/pad has no rumble" note. All of it comes from `diagnoseRumble()` in
 * src/gamepadRumble.ts, which reads the pads the way the module itself does (so the row can never
 * disagree with what will actually be called). Change-gated (the panel polls at 20 Hz) so it never
 * dirties the DOM for the same value twice.
 */
function refreshRumble(): void {
  const lv = rumble.level;
  if (rumbleValEl) {
    const txt = lv === 'off' ? 'OFF — no vibration' : RUMBLE_LABELS[lv];
    if (txt !== rumbleValText) { rumbleValText = txt; rumbleValEl.textContent = txt; }
  }
  for (let i = 0; i < rumbleBtns.length; i++) {
    const on = rumbleBtns[i].dataset.level === lv;
    if (rumbleBtns[i].classList.contains('on') !== on) rumbleBtns[i].classList.toggle('on', on);
    const pressed = on ? 'true' : 'false';
    if (rumbleBtns[i].getAttribute('aria-pressed') !== pressed) rumbleBtns[i].setAttribute('aria-pressed', pressed);
  }
  if (!rumbleDevEl) return;
  const d = diagnoseRumble();
  if (d.line !== rumbleDevText) { rumbleDevText = d.line; rumbleDevEl.textContent = d.line; }
  if (!rumbleNoteEl) return;
  // shown ONLY for a connected pad that cannot rumble: never for "no pad yet", and never on a
  // browser whose pad reports a working actuator (the PC).
  const note = d.warn ? d.note : '';
  if (note !== rumbleNoteText) {
    rumbleNoteText = note;
    rumbleNoteEl.textContent = note;
    rumbleNoteEl.hidden = note === '';
  }
}

function refresh(): void {
  if (!panelEl) return;
  refreshDevice();
  refreshMonitor();
  refreshInvertSwitch();
  refreshReset();
  refreshRumble();
  for (const id of CONTROL_IDS) refreshRow(id);
}

// ---------------------------------------------------------------------- capture ----

function beginCapture(id: ControlId): boolean {
  const p = firstPad();
  const baseBtn: number[] = [];
  const baseAx: number[] = [];
  if (p) {
    for (let i = 0; i < (p.buttons ? p.buttons.length : 0); i++) {
      const b = p.buttons[i];
      baseBtn[i] = (typeof b.value === 'number' && b.value > 0 ? b.value : 0) || (b.pressed ? 1 : 0);
    }
    for (let i = 0; i < (p.axes ? p.axes.length : 0); i++) {
      const v = p.axes[i];
      baseAx[i] = Number.isFinite(v) ? v : 0;
    }
  }
  capture = { id, until: nowMs() + CAPTURE_TIMEOUT_MS, baseBtn, baseAx, note: '' };
  if (capEl) capEl.classList.add('on');
  if (capTEl) capTEl.textContent = `Press a button or axis for ${controlDef(id).label.toUpperCase()}…`;
  if (capBEl) {
    capBEl.textContent = !p
      ? 'No controller detected — plug one in, or CANCEL.  (8 s)'
      : `${controlDef(id).hint}  ·  CANCEL, Escape or 8 s aborts.`;
  }
  if (capTimer !== null) { try { clearTimeout(capTimer); } catch { /* ignore */ } }
  capTimer = (typeof setTimeout === 'function')
    ? (setTimeout(() => { if (capture && capture.id === id) abortCapture('timed out — nothing was pressed.'); }, CAPTURE_TIMEOUT_MS) as unknown as number)
    : null;
  refreshRow(id);
  return true;
}

function abortCapture(msg: string): void {
  if (!capture) return;
  const id = capture.id;
  capture = null;
  if (capTimer !== null) { try { clearTimeout(capTimer); } catch { /* ignore */ } capTimer = null; }
  if (capEl) capEl.classList.remove('on');
  setHint(msg);
  refreshRow(id);
}

function cancelCapture(): boolean {
  const had = !!capture;
  abortCapture('Capture cancelled — nothing changed.');
  return had;
}

/** One capture poll: the biggest move since the baseline wins. */
function pollCapture(): void {
  if (!capture) return;
  const c = capture;
  if (nowMs() > c.until) { abortCapture('timed out — nothing was pressed.'); return; }
  const p = firstPad();
  if (!p) {
    if (capBEl) capBEl.textContent = 'No controller detected — plug one in, or CANCEL.';
    return;
  }
  let best: { kind: 'button' | 'axis'; index: number; delta: number; value: number } | null = null;
  const nb = p.buttons ? p.buttons.length : 0;
  for (let i = 0; i < nb; i++) {
    const b = p.buttons[i];
    const v = (typeof b.value === 'number' && b.value > 0 ? b.value : 0) || (b.pressed ? 1 : 0);
    const d = v - (c.baseBtn[i] ?? 0);
    if (v > 0.5 && d > 0.5 && (!best || d > best.delta)) best = { kind: 'button', index: i, delta: d, value: v };
  }
  const na = p.axes ? p.axes.length : 0;
  for (let i = 0; i < na; i++) {
    const raw = p.axes[i];
    if (!Number.isFinite(raw)) continue;
    const d = Math.abs(raw - (c.baseAx[i] ?? 0));
    if (d > CAPTURE_AXIS_DELTA && (!best || d > best.delta)) best = { kind: 'axis', index: i, delta: d, value: raw };
  }
  if (!best) return;
  finishCapture(p, best);
}

/** Turn the captured input into a binding and write it through (swapping on a conflict). */
function finishCapture(
  p: Gamepad,
  pick: { kind: 'button' | 'axis'; index: number; delta: number; value: number },
): void {
  const c = capture;
  if (!c) return;
  const id = c.id;
  const def = controlDef(id);
  const prevDz = controlMapStore.binding(id).deadzone;
  let next: Partial<Binding>;
  let what = '';
  if (pick.kind === 'button') {
    next = { kind: 'button', index: pick.index, sign: 1, deadzone: prevDz, rest: 0, reach: 1 };
    what = `Button ${pick.index}`;
  } else {
    // Where the axis RESTS decides how it is read. A stick rests at ~0 (bipolar): rest stays 0,
    // reach 1, and the sign is the direction it was pushed. A pedal rests at an END STOP: rest is
    // that value and reach is how far it actually travelled, so it reads 0 at rest and 1.0 flat —
    // a pedal that rests at 1.0 needs no manual invert, and INVERT still flips it if it is wired
    // the other way round.
    const rest = Math.max(-1, Math.min(1, c.baseAx[pick.index] ?? 0));
    const pressed = pick.value;
    if (Math.abs(rest) <= 0.25) {
      next = { kind: 'axis', index: pick.index, sign: pressed >= 0 ? 1 : -1, deadzone: prevDz, rest: 0, reach: 1 };
      what = `Axis ${pick.index}`;
    } else {
      const sign: 1 | -1 = pressed < rest ? -1 : 1;
      const reach = Math.max(0.1, Math.min(2, Math.abs(pressed - rest)));
      next = { kind: 'axis', index: pick.index, sign, deadzone: prevDz, rest, reach };
      what = `Axis ${pick.index}`;
    }
  }
  capture = null;
  if (capTimer !== null) { try { clearTimeout(capTimer); } catch { /* ignore */ } capTimer = null; }
  if (capEl) capEl.classList.remove('on');
  const res = controlMapStore.setBinding(id, next);
  const b = res.binding;
  const swapped = res.swapped.filter((o) => o !== id);
  let msg = `<b>${def.label}</b> → <b>${describeBinding(b, isStandard(p))}</b>`;
  if (swapped.length) {
    const names = swapped.map((o) => controlDef(o).label.toUpperCase()).join(' + ');
    msg += ` — that input was already used by <b>${names}</b>, so they SWAPPED: ` +
      swapped.map((o) => `${controlDef(o).label} → ${describeBinding(controlMapStore.binding(o), isStandard(p))}`).join(', ');
  }
  setHint(`${msg}.`);
  refresh();
}

// ----------------------------------------------------------------------- panel ----

function buildPanel(): void {
  if (panelEl || typeof document === 'undefined') return;
  injectStyle();

  const scrim = document.createElement('div');
  scrim.id = CONTROLS_SCRIM_ID;
  scrim.addEventListener('pointerdown', (ev) => { ev.preventDefault(); closeControls(); });

  const panel = document.createElement('aside');
  panel.id = CONTROLS_PANEL_ID;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Controller mapping');
  panel.setAttribute('aria-hidden', 'true');

  // ---- header ----
  const head = document.createElement('div');
  head.className = 'ctlHead';
  const headT = document.createElement('div');
  headT.className = 'ctlHeadT';
  const kicker = document.createElement('span');
  kicker.className = 'ctlKicker';
  kicker.textContent = 'Controls';
  devNameEl = document.createElement('span');
  devNameEl.className = 'ctlDevName';
  devNameEl.id = 'mj-ctl-devname';
  devNameEl.textContent = 'No controller detected';
  headT.appendChild(kicker);
  headT.appendChild(devNameEl);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'ctlX';
  close.id = 'mj-ctl-close';
  close.textContent = '✕';
  close.setAttribute('aria-label', 'Close controller settings');
  close.addEventListener('click', (ev) => { ev.preventDefault(); closeControls(); });
  head.appendChild(headT);
  head.appendChild(close);

  // ---- body ----
  bodyEl = document.createElement('div');
  bodyEl.className = 'ctlBody';
  bodyEl.id = 'mj-ctl-body';

  // device section
  const secDev = document.createElement('section');
  secDev.className = 'ctlSec';
  const hDev = document.createElement('div');
  hDev.className = 'ctlSecH';
  hDev.textContent = 'Controller';
  devLineEl = document.createElement('div');
  devLineEl.className = 'ctlDevLine';
  devLineEl.id = 'mj-ctl-devline';
  monEl = document.createElement('div');
  monEl.className = 'ctlMon';
  monEl.id = 'mj-ctl-mon';
  secDev.appendChild(hDev);
  secDev.appendChild(devLineEl);
  secDev.appendChild(monEl);
  bodyEl.appendChild(secDev);

  // ---- GAMEPAD RUMBLE section (src/gamepadRumble.ts) ----------------------------------------
  // The motors are scaled by the landing (a small drop ticks, a big one slams), so the row is a
  // LEVEL, not an on/off switch: Off / Low / Normal / Strong. It sits above the mapping rows
  // because it is the one thing on this screen a driver changes mid-session.
  const secRum = document.createElement('section');
  secRum.className = 'ctlSec';
  const hRum = document.createElement('div');
  hRum.className = 'ctlSecH';
  hRum.textContent = 'Rumble';
  const rumRow = document.createElement('div');
  rumRow.className = 'ctlRow';
  rumRow.id = 'mj-ctl-rumble-row';
  const rumTop = document.createElement('div');
  rumTop.className = 'ctlRowTop';
  const rumLabel = document.createElement('span');
  rumLabel.className = 'ctlLabel';
  rumLabel.textContent = 'Pad rumble on a hard landing';
  const rumKeys = document.createElement('span');
  rumKeys.className = 'ctlKeys';
  rumKeys.textContent = 'vibration';
  rumTop.appendChild(rumLabel);
  rumTop.appendChild(rumKeys);
  rumbleValEl = document.createElement('div');
  rumbleValEl.className = 'ctlRumVal';
  rumbleValEl.id = 'mj-ctl-rumble-val';
  const seg = document.createElement('div');
  seg.className = 'ctlSeg';
  seg.id = 'mj-ctl-rumble-seg';
  for (const lv of RUMBLE_LEVELS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ctlBtn';
    b.id = `mj-ctl-rumble-${lv}`;
    b.dataset.level = lv;
    b.textContent = RUMBLE_LABELS[lv];
    b.setAttribute('aria-label', `Rumble ${RUMBLE_LABELS[lv]}`);
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      const now = rumble.setLevel(lv);
      setHint(now === 'off'
        ? 'Pad rumble <b>OFF</b> — the controllers are never asked to vibrate.'
        : `Pad rumble <b>${RUMBLE_LABELS[now]}</b> — scaled by the landing: a small drop ticks the ` +
          'motors, a big one slams them. Saved with the rest of your settings.');
      refreshRumble();
      refresh();
    });
    rumbleBtns.push(b);
    seg.appendChild(b);
  }
  rumbleDevEl = document.createElement('div');
  rumbleDevEl.className = 'ctlRumDev';
  rumbleDevEl.id = 'mj-ctl-rumble-dev';
  // The honest "why nothing vibrates" note. Hidden by default and only ever shown when a pad IS
  // connected and the browser exposes no actuator for it — on the PC it never appears.
  rumbleNoteEl = document.createElement('div');
  rumbleNoteEl.className = 'ctlRumNote';
  rumbleNoteEl.id = 'mj-ctl-rumble-note';
  rumbleNoteEl.setAttribute('role', 'note');
  rumbleNoteEl.hidden = true;
  const rumHint = document.createElement('div');
  rumHint.className = 'ctlHint';
  rumHint.innerHTML = 'A landing is felt, not guessed: the <b>low motor</b> takes the chassis thud ' +
    '(from the impact speed) and the <b>high motor</b> the tyre and suspension chatter. A big drop ' +
    'is longer and harder; a small one barely ticks. <b>The browser only lists a pad after it has ' +
    'sent its first button press.</b> If this browser or this pad cannot vibrate the motors, the ' +
    'orange note just above says exactly why — on an iPhone the pad drives the truck perfectly ' +
    'and only its motors are out of reach, because Safari on iOS has no controller-rumble API.';
  rumRow.appendChild(rumTop);
  rumRow.appendChild(rumbleValEl);
  rumRow.appendChild(seg);
  rumRow.appendChild(rumbleDevEl);
  rumRow.appendChild(rumbleNoteEl);
  rumRow.appendChild(rumHint);
  secRum.appendChild(hRum);
  secRum.appendChild(rumRow);
  bodyEl.appendChild(secRum);

  // rear steer invert section
  const secInv = document.createElement('section');
  secInv.className = 'ctlSec';
  const hInv = document.createElement('div');
  hInv.className = 'ctlSecH';
  hInv.textContent = 'Rear steer';
  const invRow = document.createElement('div');
  invRow.className = 'ctlRow';
  invRow.id = 'mj-ctl-invert-row';
  const invTop = document.createElement('div');
  invTop.className = 'ctlRowTop';
  const invLabel = document.createElement('span');
  invLabel.className = 'ctlLabel';
  invLabel.textContent = 'Flip rear-steer input';
  invTop.appendChild(invLabel);
  invVal = document.createElement('span');
  invVal.className = 'ctlBind';
  invVal.id = 'mj-ctl-invval';
  invVal.style.marginTop = '0';
  invVal.style.fontSize = '12px';
  const invActions = document.createElement('div');
  invActions.className = 'ctlActions';
  invBtn = document.createElement('button');
  invBtn.type = 'button';
  invBtn.className = 'ctlBtn';
  invBtn.id = 'mj-ctl-invbtn';
  invBtn.textContent = 'Flip rear steer';
  invBtn.setAttribute('aria-pressed', 'false');
  invBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    const on = controlMapStore.setRearSteerInvert(!controlMapStore.rearSteerInvert());
    setHint(on
      ? 'Rear steer <b>FLIPPED</b>: pushing the right stick RIGHT now swings the rear wheels LEFT. ' +
        'The keyboard A/D quick turn is unchanged.'
      : 'Rear steer back to <b>stock</b>: pushing the right stick RIGHT swings the rear wheels RIGHT.');
    refresh();
  });
  invActions.appendChild(invBtn);
  const invHint = document.createElement('div');
  invHint.className = 'ctlHint';
  invHint.innerHTML = 'The Xbox/app controller <b>right stick</b> steers the rear axle on its own. ' +
    'Flipped, the same stick deflection swings the rear wheels the other way. Saved with the rest of ' +
    'the mapping.';
  invRow.appendChild(invTop);
  invRow.appendChild(invVal);
  invRow.appendChild(invActions);
  invRow.appendChild(invHint);
  secInv.appendChild(hInv);
  secInv.appendChild(invRow);
  bodyEl.appendChild(secInv);

  // mapping sections, one per group
  const groups: ControlGroup[] = ['pedals', 'steer', 'buttons', 'shift'];
  for (const g of groups) {
    const sec = document.createElement('section');
    sec.className = 'ctlSec';
    sec.dataset.group = g;
    const h = document.createElement('div');
    h.className = 'ctlSecH';
    h.textContent = GROUP_LABEL[g];
    sec.appendChild(h);
    for (const def of CONTROLS) if (def.group === g) sec.appendChild(buildRow(def));
    bodyEl.appendChild(sec);
  }

  // footer
  const foot = document.createElement('section');
  foot.className = 'ctlSec ctlFoot';
  const footRow = document.createElement('div');
  footRow.className = 'ctlFootRow';
  resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'ctlBtn danger';
  resetBtn.id = 'mj-ctl-reset';
  resetBtn.textContent = 'Reset to defaults';
  resetBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    doReset();
  });
  footRow.appendChild(resetBtn);
  footHintEl = document.createElement('div');
  footHintEl.className = 'ctlHint';
  footHintEl.id = 'mj-ctl-foot';
  footHintEl.innerHTML = 'Tap <b>REMAP</b> then press the button or move the axis you want. If that input is ' +
    'already in use the two controls <b>swap</b> places. The keyboard stays as it is — it is listed beside ' +
    'each control for reference.';
  foot.appendChild(footRow);
  foot.appendChild(footHintEl);
  bodyEl.appendChild(foot);

  // ---- capture bar ----
  capEl = document.createElement('div');
  capEl.className = 'ctlCap';
  capEl.id = CONTROLS_CAPTURE_ID;
  const capT = document.createElement('div');
  capT.className = 'ctlCapT';
  capTEl = document.createElement('div');
  capTEl.className = 'ctlCapA';
  capTEl.id = 'mj-ctl-captop';
  capBEl = document.createElement('div');
  capBEl.className = 'ctlCapB';
  capBEl.id = 'mj-ctl-capmsg';
  capT.appendChild(capTEl);
  capT.appendChild(capBEl);
  cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'ctlBtn';
  cancelBtn.id = 'mj-ctl-cancel';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', (ev) => { ev.preventDefault(); cancelCapture(); });
  capEl.appendChild(capT);
  capEl.appendChild(cancelBtn);

  panel.appendChild(head);
  panel.appendChild(bodyEl);
  panel.appendChild(capEl);

  document.body.appendChild(scrim);
  document.body.appendChild(panel);
  scrimEl = scrim;
  panelEl = panel;
}

function doReset(): boolean {
  const wasDefault = controlMapStore.isDefault();
  controlMapStore.reset();
  if (capture) abortCapture('');
  setHint(wasDefault
    ? 'The stock bindings were already in use — nothing to clear.'
    : '<b>Reset to defaults.</b> The stored mapping is cleared and the stock bindings are live again ' +
      '(rear steer back to stock, A/D still the keyboard quick turn).');
  refresh();
  return true;
}

// ------------------------------------------------------------------ open / close ----

function wireGlobalListeners(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('keydown', onKeyCapture, true);
  window.addEventListener('keyup', onKeyCapture, true);
  try {
    window.addEventListener('gamepadconnected', () => { if (isOpen) refresh(); });
    window.addEventListener('gamepaddisconnected', () => { if (isOpen) refresh(); });
  } catch { /* ignore */ }
}

/**
 * While the panel is open the keyboard belongs to the panel: inputs.ts is told to ignore driver
 * keys (no arrow/space/WASD flying the truck behind the modal), Escape closes, and a key pressed
 * while a capture is running is ignored — bindings are captured from the PAD only.
 */
function onKeyCapture(ev: KeyboardEvent): void {
  if (!isOpen) return;
  if (ev.type === 'keydown' && (ev.key === 'Escape' || ev.key === 'Esc')) {
    ev.preventDefault();
    ev.stopPropagation();
    if (capture) cancelCapture(); else closeControls();
    return;
  }
  void ev;
}

function startPolling(): void {
  if (pollTimer !== null || typeof setInterval !== 'function') return;
  pollTimer = setInterval(() => {
    if (!isOpen) return;
    refreshMonitor();
    refreshRumble();          // change-gated: a pad appearing / disappearing shows up here
    if (capture) pollCapture();
  }, 50) as unknown as number;
}

function stopPolling(): void {
  if (pollTimer === null) return;
  try { clearInterval(pollTimer); } catch { /* ignore */ }
  pollTimer = null;
}

export function openControls(): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (!panelEl) buildPanel();
  if (!panelEl) return;
  isOpen = true;
  panelEl.classList.add('open');
  panelEl.setAttribute('aria-hidden', 'false');
  if (scrimEl) scrimEl.classList.add('on');
  if (tabEl) tabEl.classList.add('hidden');
  try { suppressDriverKeys(true); } catch { /* ignore */ }
  refresh();
  startPolling();
}

export function closeControls(): void {
  if (capture) abortCapture('');
  isOpen = false;
  if (panelEl) {
    panelEl.classList.remove('open');
    panelEl.setAttribute('aria-hidden', 'true');
  }
  if (scrimEl) scrimEl.classList.remove('on');
  if (tabEl && tabWanted) tabEl.classList.remove('hidden');
  stopPolling();
  try { suppressDriverKeys(false); } catch { /* ignore */ }
  try {
    const active = document.activeElement as HTMLElement | null;
    if (active && panelEl && panelEl.contains(active) && typeof active.blur === 'function') active.blur();
  } catch { /* ignore */ }
}

export function isControlsOpen(): boolean { return isOpen; }

// ------------------------------------------------------------------------- tab ----

export function mountControlsTab(): void {
  tabWanted = true;
  if (typeof document === 'undefined' || !document.body) return;
  if (tabEl && tabEl.parentNode) return;
  injectStyle();
  const tab = document.createElement('div');
  tab.id = CONTROLS_TAB_ID;
  tab.setAttribute('role', 'button');
  tab.setAttribute('tabindex', '0');
  tab.setAttribute('aria-label', 'Controller settings');
  tab.textContent = 'Controls';
  tab.addEventListener('click', (ev) => { ev.preventDefault(); openControls(); });
  tab.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openControls(); }
  });
  document.body.appendChild(tab);
  tabEl = tab;
  if (isOpen) tab.classList.add('hidden');

  // THE PHONE LINK (see the CSS note): a touch device gets a small button inside the menu footer
  // instead of the floating tab, so nothing lands on top of the main menu.
  if (!document.getElementById(CONTROLS_LINK_ID)) {
    const ver = document.getElementById('menuVersion');
    const link = document.createElement('button');
    link.id = CONTROLS_LINK_ID;
    link.type = 'button';
    link.textContent = 'Controls';
    link.setAttribute('aria-label', 'Controller settings');
    link.addEventListener('click', (ev) => { ev.preventDefault(); openControls(); });
    if (ver && ver.parentNode) ver.parentNode.insertBefore(link, ver);
    else document.body.appendChild(link);
    linkEl = link;
  }
}

export function unmountControlsTab(): void {
  tabWanted = false;
  if (tabEl && tabEl.parentNode) tabEl.parentNode.removeChild(tabEl);
  tabEl = null;
  if (linkEl && linkEl.parentNode) linkEl.parentNode.removeChild(linkEl);
  linkEl = linkEl && linkEl.parentNode ? linkEl : null;
}

// ----------------------------------------------------------------------- state ----

export interface ControlState {
  open: boolean;
  capturing: string;
  rearSteerInvert: boolean;
  isDefault: boolean;
  devices: DeviceInfo[];
  bindings: Record<string, Binding>;
  text: Record<string, string>;
}
function state(): ControlState {
  const p = firstPad();
  const standard = isStandard(p);
  const text: Record<string, string> = {};
  const bindings: Record<string, Binding> = {};
  for (const id of CONTROL_IDS) {
    bindings[id] = { ...controlMapStore.binding(id) };
    text[id] = describeBinding(controlMapStore.binding(id), standard, rowFlipped(id));
  }
  return {
    open: isOpen,
    capturing: capture ? capture.id : '',
    rearSteerInvert: controlMapStore.rearSteerInvert(),
    isDefault: controlMapStore.isDefault(),
    devices: padDevices(),
    bindings,
    text,
  };
}

// ------------------------------------------------------------------------ boot ----

function boot(): void {
  if (typeof document === 'undefined') return;
  wireGlobalListeners();
  if (document.body) {
    if (tabWanted) mountControlsTab();
    // ?controls / #controls opens the screen straight away (probes, screenshots).
    try {
      const hay = (window.location.search || '') + ' ' + (window.location.hash || '');
      if (/(?:^|[?&#\s])controls?(?:=1)?(?:$|[\s&#])/.test(hay)) openControls();
    } catch { /* ignore */ }
  } else {
    try {
      document.addEventListener('DOMContentLoaded', () => { if (tabWanted) mountControlsTab(); }, { once: true });
    } catch { /* ignore */ }
  }
  try {
    window.__CONTROLS = {
      open: openControls,
      close: closeControls,
      isOpen: () => isOpen,
      store: controlMapStore,
      devices: () => padDevices(),
      state,
      remap: (id, b) => {
        const res = controlMapStore.setBinding(id, b);
        refresh();
        return { swapped: res.swapped.slice(), text: describeBinding(res.binding, isStandard(firstPad())) };
      },
      capture: (id) => beginCapture(id),
      cancelCapture: () => cancelCapture(),
      capturing: () => (capture ? capture.id : ''),
      invert: (id) => controlMapStore.toggleInvert(id),
      deadzone: (id, dz) => { const v = controlMapStore.setDeadzone(id, dz); refreshRow(id); return v; },
      reset: () => doReset(),
      refresh: () => refresh(),
      rumble: () => rumble.state(),
      setRumble: (v) => { const lv = rumble.setLevel(v); refreshRumble(); return lv; },
    };
  } catch { /* ignore */ }
}

boot();
