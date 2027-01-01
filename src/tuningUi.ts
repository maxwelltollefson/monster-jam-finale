/**
 * tuningUi.ts — self-contained slide-in tuning panel (own DOM + own CSS).
 *
 * Nothing here relies on index.html or on any other module's markup: the panel, its
 * stylesheet and a small "TUNE" edge tab are created on demand and appended to <body>.
 * All ids/classes are prefixed `mj-tune`/`mj-tuning` so they cannot collide with the
 * game HUD (#hud, #menu, #scorecard, #touch, #boot, ...).
 *
 * It is bound straight to `tuningStore` (src/tuning.ts): every slider `input` writes
 * through immediately — there is no APPLY button — and `tuningStore` notifies whoever
 * wired `truck.applyTuning` in main.ts.
 *
 * SETTINGS live at the top of the same panel (`#mj-tune-settings`): the GRAPHICS preset, the
 * MECHANICAL DAMAGE switch, and ERASE CAREER DATA — the play-test reset that wipes every season,
 * point, standing, title, team offer, the calendar and the saved truck/team name (two-step
 * confirm; `career.wipeAll()` in src/career.ts does the work, the same call the career hub's own
 * control makes).
 *
 * Public API: openTuningPanel(), closeTuningPanel(), isTuningPanelOpen(),
 *             mountTuningTab(), unmountTuningTab(), TUNING_PANEL_ID, and
 *             window.__TUNING_UI = { open, close, store } for tests.
 */
import {
  TUNING_GROUPS,
  TUNING_KEYS,
  TUNING_PRESETS,
  tuningStore,
  limitsFor,
  formatValue,
  defaultTuning,
  findPreset,
  suspensionReadout,
} from './tuning';
import type { TruckTuning, TuningKey, TuningStore } from './tuning';
import { loadDamageEnabled, setDamageEnabledPersisted } from './damage';
import {
  GRAPHICS_OPTIONS, GRAPHICS_LABELS, loadGraphicsSetting, saveGraphicsSetting, normalizeGraphics,
} from './quality';
import type { GraphicsSetting } from './quality';
import * as career from './career';
import type { WipeReport } from './career';

declare global {
  interface Window {
    __TUNING_UI?: {
      open: () => void;
      close: () => void;
      store: TuningStore;
      /** The SETTINGS DAMAGE switch (localStorage `mj-damage-v1`, default ON). */
      damageOn: () => boolean;
      setDamage: (on: boolean) => boolean;
      refreshDamage: () => boolean;
      /** The SETTINGS GRAPHICS row (localStorage `mj-graphics-v1`, default Auto). */
      graphics: () => GraphicsSetting;
      setGraphics: (g: string) => GraphicsSetting;
      graphicsNow: () => string;
      /** The SETTINGS ERASE CAREER DATA row: what it shows, and its three taps. */
      eraseState: () => {
        hasCareer: boolean;
        armed: boolean;
        label: string;
        disabled: boolean;
        ids: string[];
        hint: string;
        toast: string;
      };
      eraseArm: () => boolean;
      eraseCancel: () => boolean;
      eraseConfirm: () => WipeReport | null;
    };
  }
}

// ---------------------------------------------------------------------------
// Element ids (all created by this file)
// ---------------------------------------------------------------------------

export const TUNING_PANEL_ID = 'mj-tuning-panel';
export const TUNING_SCRIM_ID = 'mj-tuning-scrim';
export const TUNING_TAB_ID = 'mj-tune-tab';
export const TUNING_STYLE_ID = 'mj-tune-style';

const idRow = (k: string) => 'mj-tune-row-' + k;
const idRange = (k: string) => 'mj-tune-range-' + k;
const idVal = (k: string) => 'mj-tune-val-' + k;
const idReset = (k: string) => 'mj-tune-reset-' + k;
const idPill = (p: string) => 'mj-tune-pill-' + p;

/** Keys a focused control inside the panel should own (never the truck's input handler). */
const CONTROL_KEYS = [
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', ' ', 'Spacebar',
];

interface RowRefs {
  row: HTMLElement;
  range: HTMLInputElement;
  val: HTMLElement;
  reset: HTMLButtonElement;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let panelEl: HTMLElement | null = null;
let scrimEl: HTMLElement | null = null;
let tabEl: HTMLElement | null = null;
let blurbEl: HTMLElement | null = null;
let groupsEl: HTMLElement | null = null;

let isOpen = false;
let wired = false;
let tabWanted = true;

const rows: Record<string, RowRefs> = {};
const pills: Record<string, HTMLElement> = {};

/** The SETTINGS DAMAGE switch (not tuning — its own localStorage key, see src/damage.ts). */
let damageBtn: HTMLButtonElement | null = null;

/** The SETTINGS GRAPHICS row: one button per choice plus the "what is live now" line. */
const graphicsBtns: Record<string, HTMLButtonElement> = {};
let graphicsNowEl: HTMLElement | null = null;
/** Polls the live preset while the panel is open (the fps ladder can still move it). */
let graphicsPoll: any = null;

// --- SETTINGS: ERASE CAREER DATA (the play-test reset; wipes the career save + the resume note) ---
// The row is a TWO-STEP confirm: the first tap only arms it (the button is replaced by
// CANCEL / ERASE EVERYTHING and the hint turns into the warning), the second tap wipes. Nothing
// is destroyed by a single tap, and the row disarms itself whenever the panel closes.
let eraseArmed = false;
/** The last state rendered, so `refreshErase()` never rebuilds (or drops focus) needlessly. */
let eraseKey = '';
let eraseRowEl: HTMLElement | null = null;
let eraseActionsEl: HTMLElement | null = null;
let eraseHintEl: HTMLElement | null = null;
/** The confirmation toast element (created on first use, appended to <body>). */
let toastEl: HTMLElement | null = null;
let toastTimer: any = null;

/** Is there a career to erase? Memory OR the save on this device (`career.hasCareer()`). */
function eraseHasCareer(): boolean {
  try { return career.hasCareer(); } catch { return false; }
}

function mkEraseBtn(cls: string, text: string, id: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.id = id;
  b.textContent = text;
  return b;
}

/** Paint the ERASE CAREER DATA row from the live career state + the arm flag. */
function renderErase(): void {
  const box = eraseActionsEl;
  if (!box || typeof document === 'undefined') return;
  const has = eraseHasCareer();
  if (!has) eraseArmed = false;            // nothing left to erase: never stay armed
  const key = (eraseArmed ? 'armed' : 'idle') + '|' + (has ? '1' : '0');
  if (key === eraseKey && box.childElementCount) return;
  eraseKey = key;

  const keepFocus = !!document.activeElement && box.contains(document.activeElement);
  if (eraseRowEl) eraseRowEl.classList.toggle('armed', eraseArmed && has);
  if (eraseHintEl) {
    eraseHintEl.textContent = !has ? career.ERASE_EMPTY_HINT
      : eraseArmed ? career.ERASE_ARMED_HINT
        : career.ERASE_HINT;
  }
  while (box.firstChild) box.removeChild(box.firstChild);

  if (!has) {
    const b = mkEraseBtn('mj-erase-btn', career.ERASE_EMPTY_LABEL, 'mj-set-erase');
    b.disabled = true;
    b.setAttribute('aria-disabled', 'true');
    b.title = 'There is no career on this device';
    box.appendChild(b);
  } else if (!eraseArmed) {
    const b = mkEraseBtn('mj-erase-btn', career.ERASE_LABEL, 'mj-set-erase');
    b.title = 'Erase all career progress on this device';
    b.addEventListener('click', (ev) => { ev.preventDefault(); armErase(); });
    box.appendChild(b);
  } else {
    const no = mkEraseBtn('mj-erase-btn mj-erase-no', career.ERASE_CANCEL_LABEL, 'mj-set-erase-no');
    no.title = 'Keep the career';
    no.addEventListener('click', (ev) => { ev.preventDefault(); disarmErase(); });
    const go = mkEraseBtn('mj-erase-btn mj-erase-go', career.ERASE_ARM_LABEL, 'mj-set-erase-yes');
    go.title = 'Erase every season, title, offer and save — cannot be undone';
    go.addEventListener('click', (ev) => { ev.preventDefault(); doErase(); });
    box.appendChild(no);
    box.appendChild(go);
  }

  // A keyboard / screen-reader user keeps their place: the armed row focuses CANCEL (the safe
  // choice), a disarmed one the ERASE button.
  if (keepFocus && isOpen) {
    const el = box.querySelector(eraseArmed ? '#mj-set-erase-no' : '#mj-set-erase') as HTMLElement | null;
    try { el?.focus?.({ preventScroll: true }); } catch { /* older engines */ }
  }
}

/** Step 1 — arm the row (never wipes anything on its own). */
function armErase(): boolean {
  if (!eraseHasCareer()) { eraseArmed = false; renderErase(); return false; }
  eraseArmed = true;
  renderErase();
  return true;
}

/** Back out: CANCEL, a closed panel, or Escape. */
function disarmErase(): void {
  if (!eraseArmed) return;
  eraseArmed = false;
  renderErase();
}

/**
 * Step 2 — ERASE EVERYTHING. `career.wipeAll()` removes `localStorage['mj-career-v1']`, the career
 * in memory and `sessionStorage['mj-career-resume']`, then fires `mj-career-wipe` (the career
 * overlay drops its screen state on it). The overlay is closed here if it is still open, so the
 * game goes back to the menu with the career lock released and the next CAREER tap offers
 * START A CAREER.
 */
function doErase(): WipeReport | null {
  let report: WipeReport | null = null;
  try { report = career.wipeAll('settings'); } catch { report = null; }
  eraseArmed = false;
  try {
    const api = (window as unknown as Record<string, { isOpen?: () => boolean; close?: () => void } | undefined>).__CAREER_UI;
    if (api && api.isOpen?.() === true) api.close?.();
  } catch { /* the career overlay may not be in this build */ }
  renderErase();
  showToast(career.ERASE_TOAST);
  if (report) console.info('[tuning] career erased', report);
  return report;
}

/** One-line confirmation toast (own element, above the panel). */
function showToast(text: string, ms = 4200): void {
  if (typeof document === 'undefined' || !document.body) return;
  injectStyle();
  if (!toastEl || !toastEl.parentNode) {
    toastEl = document.createElement('div');
    toastEl.id = 'mj-wipe-toast';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = text;
  toastEl.classList.remove('on');
  void toastEl.offsetWidth;                 // restart the fade-in on a second toast
  toastEl.classList.add('on');
  if (toastTimer) { try { clearTimeout(toastTimer); } catch { /* ignore */ } }
  if (typeof setTimeout === 'function') {
    toastTimer = setTimeout(() => {
      try { toastEl?.classList.remove('on'); } catch { /* ignore */ }
      toastTimer = null;
    }, ms);
  }
}

function refreshErase(): void {
  renderErase();
}

/** Human-readable state of the live preset for the line under the GRAPHICS buttons. */
function graphicsNowText(): string {
  const q: any = (typeof window !== 'undefined' && (window as any).__MJ) ? (window as any).__MJ.quality : null;
  const g = normalizeGraphics(loadGraphicsSetting());
  if (!q || !q.preset) return `Active preset: — (${GRAPHICS_LABELS[g]})`;
  let stepHz = 0, shadowEvery = 0, cap = 0;
  try {
    const f = q.featureState ? q.featureState() : null;
    if (f) { stepHz = f.stepHz; shadowEvery = f.shadowEvery; cap = f.pixelRatioCap; }
  } catch { /* cosmetic */ }
  const bits: string[] = [];
  if (cap > 0) bits.push(`max ${cap}x pixels`);
  if (stepHz > 0) bits.push(`${stepHz} Hz physics`);
  if (shadowEvery > 0) bits.push(`shadows 1/${shadowEvery}`);
  const name = String(q.preset.name || '?');
  return `Active preset: ${name}${bits.length ? ' — ' + bits.join(' · ') : ''}`;
}

/** Repaint the GRAPHICS buttons + the active-preset line from the values in effect. */
function refreshGraphics(): void {
  const cur = normalizeGraphics(loadGraphicsSetting());
  for (const id of GRAPHICS_OPTIONS) {
    const b = graphicsBtns[id];
    if (!b) continue;
    const on = id === cur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  if (graphicsNowEl) graphicsNowEl.textContent = graphicsNowText();
}

/** Repaint the DAMAGE switch from the value actually in effect. */
function refreshDamageSwitch(): void {
  if (!damageBtn) return;
  const locked = careerDamageLocked();
  const on = locked || loadDamageEnabled();
  damageBtn.classList.toggle('on', on);
  damageBtn.classList.toggle('off', !on);
  damageBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  damageBtn.textContent = on ? (locked ? 'ON · CAREER' : 'ON') : 'OFF';
  // THE CAREER RULE: mechanical damage is ALWAYS on in a career (main.ts forces the model on for
  // every career run and never writes the setting) — so the switch must not offer to turn it off.
  damageBtn.disabled = locked;
  damageBtn.setAttribute('aria-disabled', locked ? 'true' : 'false');
  damageBtn.title = locked
    ? 'Career: damage is always on — it cannot be switched off while a career event is running'
    : '';
}

/**
 * Is mechanical damage locked on right now? True while a career event is under way: the career's
 * own rule (src/career.ts) is damage-on with no toggle, and main.ts forces the model on for the
 * run. Outside a career event the player's own setting applies and the switch is theirs.
 */
function careerDamageLocked(): boolean {
  try {
    // ONLY while the career is the screen or a career competition is in flight. It used to ask
    // career.progress().eventRunning, which stays true for as long as a career SAVE has an event
    // in it — so a player with a career on file could not switch damage off in FREE PLAY either
    // (the user: "when I'm not in career it won't let me turn off damage"). The career overlay
    // being open (__CAREER_UI.isOpen) or a competition pending (__CAREER_HOOKS.pending) is the
    // real test; everywhere else the player's own mj-damage-v1 setting rules.
    const hooks = (window as any).__CAREER_HOOKS;
    let inRun = false;
    try { inRun = !!hooks?.pending?.(); } catch { inRun = false; }
    const uiOpen = (window as any).__CAREER_UI?.isOpen?.() === true;
    if (!uiOpen && !inRun) return false;
    if (!career.hasCareer()) return false;
    const pr = career.progress();
    return pr.eventRunning === true || pr.compRunning === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Stylesheet
// ---------------------------------------------------------------------------

const CSS = `
#${TUNING_PANEL_ID}{
  position:fixed; top:0; right:0; bottom:0;
  width:min(360px, 92vw); max-width:100vw;
  z-index:120;
  display:flex; flex-direction:column;
  color:#e9edf5;
  font:400 13px/1.25 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  -webkit-font-smoothing:antialiased;
  background:linear-gradient(180deg,rgba(20,22,30,.86),rgba(8,9,13,.94));
  -webkit-backdrop-filter:blur(20px) saturate(150%);
  backdrop-filter:blur(20px) saturate(150%);
  border-left:1px solid rgba(255,255,255,.10);
  box-shadow:-28px 0 70px rgba(0,0,0,.6);
  padding-top:env(safe-area-inset-top);
  padding-right:env(safe-area-inset-right);
  transform:translateX(104%);
  visibility:hidden;
  pointer-events:none;
  overscroll-behavior:contain;
  transition:transform .26s cubic-bezier(.2,.85,.2,1), visibility 0s linear .26s;
  box-sizing:border-box;
}
#${TUNING_PANEL_ID}.open{
  transform:translateX(0);
  visibility:visible;
  pointer-events:auto;
  transition:transform .26s cubic-bezier(.2,.85,.2,1), visibility 0s;
}
#${TUNING_PANEL_ID} *{box-sizing:border-box;}
#mj-tune-head{
  flex:none; display:flex; align-items:center; gap:10px;
  padding:14px 12px 10px 16px;
  border-bottom:1px solid rgba(255,255,255,.09);
}
.mj-tune-title{
  font-size:12.5px; font-weight:900; letter-spacing:.16em; text-transform:uppercase;
  display:flex; align-items:center; gap:8px;
}
.mj-tune-live{
  font-size:9px; letter-spacing:.18em; color:#14161e; background:#ffd23f;
  padding:3px 5px; border-radius:4px; font-weight:900;
}
#mj-tune-close{
  margin-left:auto; flex:none; width:38px; height:38px; padding:0;
  border-radius:10px; border:1px solid rgba(255,255,255,.12);
  background:rgba(255,255,255,.05); color:#cfd6e4;
  font-size:15px; line-height:1; cursor:pointer;
  -webkit-tap-highlight-color:transparent;
}
#mj-tune-close:active{background:rgba(255,255,255,.12);}
#mj-tune-body{
  flex:1 1 auto; min-height:0; overflow-y:auto; -webkit-overflow-scrolling:touch;
  overscroll-behavior:contain;
  padding:12px 14px 10px;
  scrollbar-width:thin; scrollbar-color:rgba(255,255,255,.22) transparent;
}
#mj-tune-body::-webkit-scrollbar{width:8px;}
#mj-tune-body::-webkit-scrollbar-track{background:transparent;}
#mj-tune-body::-webkit-scrollbar-thumb{
  background:rgba(255,255,255,.18); border-radius:4px; border:2px solid transparent; background-clip:padding-box;
}
#mj-tune-body::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.30); background-clip:padding-box;}
#mj-tune-presets{display:flex; flex-wrap:wrap; gap:8px; margin:0 0 8px;}
/* SETTINGS (not tuning): the mechanical-damage switch. Same panel, own block above the presets. */
#mj-tune-settings{display:flex; flex-direction:column; gap:6px; margin:0 0 10px;
  padding:9px 10px; border-radius:12px; background:rgba(255,255,255,.045);
  border:1px solid rgba(255,255,255,.09);}
.mj-set-row{display:flex; align-items:center; gap:10px; min-width:0;}
.mj-set-txt{flex:1 1 auto; min-width:0;}
.mj-set-label{display:block; font:800 11px/1.2 inherit; letter-spacing:1.6px; color:#e6ecf7;
  text-transform:uppercase;}
.mj-set-hint{display:block; margin-top:3px; font-size:9.5px; line-height:1.35; color:#8b95a7;
  letter-spacing:.2px;}
.mj-switch{flex:0 0 auto; min-width:74px; min-height:40px; padding:0 12px; border-radius:10px;
  border:1px solid rgba(255,255,255,.16); background:rgba(255,255,255,.06); color:#9aa5b6;
  font:900 12px/1 inherit; letter-spacing:2px; cursor:pointer;
  -webkit-tap-highlight-color:transparent; transition:background .15s, border-color .15s, color .15s;}
.mj-switch.on{background:#ffd23f; border-color:#ffd23f; color:#14161e;}
.mj-switch:active{transform:translateY(1px);}
/* GRAPHICS: a four-way segmented control (Auto / Low / Medium / High) + the live preset line. */
#mj-set-graphics-row{flex-direction:column; align-items:stretch; gap:8px;}
#mj-set-graphics-seg{display:flex; gap:6px; flex-wrap:nowrap;}
.mj-gfx-btn{
  flex:1 1 0; min-width:0; min-height:40px; padding:0 4px; border-radius:10px;
  border:1px solid rgba(255,255,255,.16); background:rgba(255,255,255,.06); color:#9aa5b6;
  font:900 10.5px/1 inherit; letter-spacing:.12em; text-transform:uppercase; cursor:pointer;
  -webkit-tap-highlight-color:transparent; transition:background .15s, border-color .15s, color .15s;
}
.mj-gfx-btn.on{background:#ffd23f; border-color:#ffd23f; color:#14161e;}
.mj-gfx-btn:active{transform:translateY(1px);}
.mj-set-now{
  display:block; font-size:9.5px; line-height:1.35; color:#9fb0c8;
  font-variant-numeric:tabular-nums; letter-spacing:.1px;
}
@media (max-width:520px){ .mj-gfx-btn{min-height:44px; font-size:10px;} }
@media (max-width:520px){ .mj-switch{min-width:84px; min-height:44px;} }
/* ERASE CAREER DATA: the one destructive setting. Label + hint, then a full-width danger button
   (2-step: ERASE CAREER DATA -> CANCEL / ERASE EVERYTHING). Both buttons are >= 44 px tall. */
#mj-set-erase-row{flex-direction:column; align-items:stretch; gap:8px;}
#mj-set-erase-row.armed .mj-set-hint{color:#ff9aa6;}
#mj-set-erase-actions{display:flex; gap:8px; align-items:stretch;}
.mj-erase-btn{
  flex:1 1 auto; min-width:0; min-height:44px; padding:8px 10px; border-radius:10px;
  font-family:inherit; font-weight:900; font-size:11px; line-height:1.15; letter-spacing:.12em;
  text-transform:uppercase; cursor:pointer; -webkit-tap-highlight-color:transparent;
  border:1px solid rgba(255,90,110,.45); background:rgba(255,60,90,.10); color:#ff9aa6;
  transition:background .15s, border-color .15s, color .15s;
}
.mj-erase-btn:active{transform:translateY(1px);}
.mj-erase-btn[disabled]{border-color:rgba(255,255,255,.10); background:rgba(255,255,255,.04);
  color:#5d6675; cursor:default;}
.mj-erase-btn[disabled]:active{transform:none;}
.mj-erase-go{flex:1.45 1 auto; border-color:rgba(255,60,90,.8); color:#fff;
  background:linear-gradient(180deg,#ff4a63,#e01f3d); box-shadow:0 6px 18px rgba(224,31,61,.26);}
.mj-erase-go:active{background:linear-gradient(180deg,#ff5f74,#c81733);}
.mj-erase-no{border-color:rgba(255,255,255,.16); background:rgba(255,255,255,.06); color:#cfd6e4;}
/* The confirmation toast (one wide line, above the panel's Done button: z 132 > the panel's 120). */
#mj-wipe-toast{
  position:fixed; left:12px; right:12px; bottom:calc(96px + env(safe-area-inset-bottom));
  width:max-content; max-width:min(440px, calc(100vw - 24px)); margin:0 auto;
  transform:translateY(10px); z-index:132;
  padding:11px 16px; border-radius:12px;
  background:rgba(10,12,18,.96); border:1px solid rgba(255,90,110,.5); color:#ffe9ec;
  font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  font-weight:800; font-size:12px; line-height:1.4; letter-spacing:.3px; text-align:center;
  box-shadow:0 12px 34px rgba(0,0,0,.55); opacity:0; pointer-events:none;
  transition:opacity .18s ease, transform .18s ease;
}
#mj-wipe-toast.on{opacity:1; transform:translateY(0);}
@media (prefers-reduced-motion:reduce){ #mj-wipe-toast{transition:none;} }
.mj-tune-pill{
  flex:0 0 auto; min-height:38px; padding:0 14px; border-radius:999px;
  border:1px solid rgba(255,255,255,.14); background:rgba(255,255,255,.05);
  color:#c7d0e0; font:900 11px/1 inherit; letter-spacing:.1em; cursor:pointer;
  -webkit-tap-highlight-color:transparent;
  transition:background .15s ease, color .15s ease, border-color .15s ease;
}
.mj-tune-pill.on{background:#ffd23f; border-color:#ffd23f; color:#14161e;}
.mj-tune-pill:active{transform:translateY(1px);}
#mj-tune-blurb{
  min-height:15px; margin:0 2px 4px; font-size:11px; line-height:1.35; color:#8b95a8;
}
.mj-tune-ghead{
  display:flex; align-items:center; gap:8px;
  margin:16px 2px 4px;
  font-size:10px; font-weight:800; letter-spacing:.18em; text-transform:uppercase; color:#8b95a8;
}
.mj-tune-ghead::after{
  content:""; flex:1 1 auto; height:1px;
  background:linear-gradient(90deg, rgba(255,255,255,.16), rgba(255,255,255,0));
}
.mj-tune-row{padding:6px 0 8px; border-bottom:1px solid rgba(255,255,255,.05);}
.mj-tune-row:last-child{border-bottom:0;}
.mj-tune-rowtop{display:flex; align-items:center; gap:8px;}
.mj-tune-label{
  flex:1 1 auto; min-width:0; font-size:11.5px; font-weight:700; letter-spacing:.06em;
  text-transform:uppercase; color:#b9c3d4;
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
}
.mj-tune-val{
  flex:none; min-width:52px; text-align:right;
  font-size:13px; font-weight:800; color:#fff; font-variant-numeric:tabular-nums;
}
.mj-tune-unit{flex:none; min-width:26px; font-size:10px; color:#7a8698;}
.mj-tune-row.dirty .mj-tune-val{color:#ffd23f;}
.mj-tune-x{
  flex:none; width:28px; height:28px; padding:0; margin-left:2px;
  border-radius:8px; border:1px solid rgba(255,255,255,.10);
  background:rgba(255,255,255,.03); color:#5d6675;
  font-size:15px; line-height:1; cursor:pointer;
  -webkit-tap-highlight-color:transparent;
  transition:color .15s ease, background .15s ease, border-color .15s ease;
}
.mj-tune-x:hover{color:#cfd6e4; background:rgba(255,255,255,.08);}
.mj-tune-row.dirty .mj-tune-x{color:#cfd6e4; border-color:rgba(255,210,63,.45); background:rgba(255,210,63,.08);}
.mj-tune-range{
  -webkit-appearance:none; appearance:none;
  display:block; width:100%; height:36px; margin:2px 0 0; padding:0;
  background:transparent; cursor:pointer;
  -webkit-tap-highlight-color:transparent;
}
.mj-tune-range:focus{outline:none;}
.mj-tune-range:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 3px rgba(255,210,63,.45);}
.mj-tune-range:focus-visible::-moz-range-thumb{box-shadow:0 0 0 3px rgba(255,210,63,.45);}
.mj-tune-range::-webkit-slider-runnable-track{
  height:6px; border-radius:3px; background:linear-gradient(90deg,#39415a,#22283a);
}
.mj-tune-range::-webkit-slider-thumb{
  -webkit-appearance:none; appearance:none;
  width:24px; height:24px; margin-top:-9px; border-radius:50%;
  background:radial-gradient(circle at 35% 30%,#ffffff,#cfd6e4 62%,#96a1b4);
  border:1px solid rgba(0,0,0,.4); box-shadow:0 2px 8px rgba(0,0,0,.55);
}
.mj-tune-range:active::-webkit-slider-thumb{
  background:radial-gradient(circle at 35% 30%,#ffffff,#ffd23f 72%,#e0a800);
}
.mj-tune-range::-moz-range-track{
  height:6px; border-radius:3px; background:linear-gradient(90deg,#39415a,#22283a);
}
.mj-tune-range::-moz-range-thumb{
  width:22px; height:22px; border-radius:50%; background:#e8ecf4; border:1px solid rgba(0,0,0,.4);
}
#mj-tune-foot{
  flex:none; display:flex; flex-direction:column; gap:6px;
  padding:10px 14px calc(10px + env(safe-area-inset-bottom));
  border-top:1px solid rgba(255,255,255,.09);
  background:linear-gradient(180deg, rgba(0,0,0,0), rgba(0,0,0,.28));
}
#mj-tune-done{
  width:100%; min-height:48px; border-radius:12px; cursor:pointer;
  border:1px solid rgba(255,210,63,.6);
  background:linear-gradient(180deg,#ffd23f,#f0b400); color:#14161e;
  font:900 13px/1 inherit; letter-spacing:.16em;
  -webkit-tap-highlight-color:transparent;
  box-shadow:0 6px 20px rgba(255,210,63,.18);
}
#mj-tune-done:active{transform:translateY(1px);}
#mj-tune-resetall{
  align-self:center; min-height:30px; padding:6px 12px; cursor:pointer;
  background:none; border:0; color:#7a8698;
  font:700 10.5px/1 inherit; letter-spacing:.14em;
  text-decoration:underline; text-underline-offset:2px;
  -webkit-tap-highlight-color:transparent;
}
#mj-tune-resetall:hover{color:#c7d0e0;}
#${TUNING_SCRIM_ID}{
  position:fixed; inset:0; z-index:119;
  background:rgba(4,5,9,.55);
  opacity:0; pointer-events:none;
  transition:opacity .2s ease;
}
@media (max-width:520px){
  #${TUNING_SCRIM_ID}.on{opacity:1; pointer-events:auto;}
}
#${TUNING_TAB_ID}{
  position:fixed; right:0; top:50%; transform:translateY(-50%); z-index:118;
  padding:12px 6px; cursor:pointer;
  writing-mode:vertical-rl; -webkit-writing-mode:vertical-rl;
  border-radius:10px 0 0 10px; border:1px solid rgba(255,255,255,.12); border-right:0;
  background:rgba(12,14,20,.72);
  -webkit-backdrop-filter:blur(10px); backdrop-filter:blur(10px);
  color:#cfd6e4; font:900 10.5px/1 inherit; letter-spacing:.22em;
  box-shadow:-6px 0 24px rgba(0,0,0,.45);
  -webkit-tap-highlight-color:transparent;
}
#${TUNING_TAB_ID}:active{color:#ffd23f;}
#${TUNING_TAB_ID}.hidden{display:none;}
@media (prefers-reduced-motion:reduce){
  #${TUNING_PANEL_ID}, #${TUNING_PANEL_ID}.open, #${TUNING_SCRIM_ID}{transition:none;}
}
`;

/** Styles for the SHOCKS readout (inside the same injected stylesheet). */
const SHOCKS_CSS = `
#mj-tune-shocks{margin:10px 0 4px;padding:10px 12px;border-radius:10px;background:rgba(12,16,22,.72);
  border:1px solid rgba(255,210,63,.18);font-size:11px;line-height:1.35;color:#cfd6e2;}
#mj-tune-shocks .mj-susp-head{font-weight:700;letter-spacing:.08em;font-size:10px;color:#ffd23f;margin-bottom:6px;}
#mj-tune-shocks .mj-susp-ref{color:#8b97a8;margin-bottom:8px;font-size:10px;line-height:1.35;}
#mj-tune-shocks table.mj-susp-table{width:100%;border-collapse:collapse;margin-bottom:6px;}
#mj-tune-shocks table.mj-susp-table th{font-size:9px;letter-spacing:.1em;color:#8b97a8;text-align:right;
  padding:0 0 3px;font-weight:600;}
#mj-tune-shocks table.mj-susp-table td{padding:2px 0;border-top:1px solid rgba(255,255,255,.05);}
#mj-tune-shocks table.mj-susp-table td:first-child{color:#9fb0c4;}
#mj-tune-shocks table.mj-susp-table td:not(:first-child){text-align:right;font-variant-numeric:tabular-nums;
  color:#e8eef7;padding-left:10px;}
#mj-tune-shocks .mj-susp-line{border-top:1px solid rgba(255,255,255,.06);padding-top:5px;margin-top:5px;
  color:#9fb0c4;font-size:10px;}
#mj-tune-shocks .mj-susp-note{color:#7f8b9c;}
`;

function injectStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(TUNING_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = TUNING_STYLE_ID;
  style.textContent = CSS + SHOCKS_CSS;
  (document.head || document.documentElement).appendChild(style);
}

// ---------------------------------------------------------------------------
// Panel construction
// ---------------------------------------------------------------------------

function buildRow(key: TuningKey): HTMLElement {
  const lim = limitsFor(key);
  const def = defaultTuning();
  const cur = tuningStore.get()[key];
  const value = typeof cur === 'number' && Number.isFinite(cur) ? cur : lim.min;

  const row = document.createElement('div');
  row.className = 'mj-tune-row';
  row.id = idRow(key);
  row.dataset.key = key;
  row.title = lim.hint || lim.label;

  const top = document.createElement('div');
  top.className = 'mj-tune-rowtop';

  const label = document.createElement('label');
  label.className = 'mj-tune-label';
  label.id = 'mj-tune-label-' + key;
  label.htmlFor = idRange(key);
  label.textContent = lim.label;

  const val = document.createElement('span');
  val.className = 'mj-tune-val';
  val.id = idVal(key);
  val.textContent = formatValue(key, value);

  const unit = document.createElement('span');
  unit.className = 'mj-tune-unit';
  unit.id = 'mj-tune-unit-' + key;
  unit.textContent = lim.unit;

  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'mj-tune-x';
  reset.id = idReset(key);
  reset.textContent = '×';
  reset.title = 'Reset ' + lim.label + ' to stock';
  reset.setAttribute('aria-label', 'Reset ' + lim.label + ' to stock');
  reset.addEventListener('click', (ev) => {
    ev.preventDefault();
    const patch: Partial<TruckTuning> = {};
    (patch as any)[key] = def[key];
    tuningStore.set(patch);
  });

  top.appendChild(label);
  top.appendChild(val);
  top.appendChild(unit);
  top.appendChild(reset);

  const range = document.createElement('input');
  range.type = 'range';
  range.className = 'mj-tune-range';
  range.id = idRange(key);
  range.min = String(lim.min);
  range.max = String(lim.max);
  range.step = String(lim.step);
  range.value = String(value);
  range.setAttribute('aria-label', lim.label);
  range.setAttribute('aria-valuetext', formatValue(key, value) + ' ' + lim.unit);

  const commit = () => {
    const v = Number(range.value);
    if (!Number.isFinite(v)) return;
    const patch: Partial<TruckTuning> = {};
    (patch as any)[key] = v;
    const next = tuningStore.set(patch);
    const applied = next[key];
    if (typeof applied === 'number') {
      val.textContent = formatValue(key, applied);
      range.setAttribute('aria-valuetext', formatValue(key, applied) + ' ' + lim.unit);
    }
  };
  range.addEventListener('input', commit);
  range.addEventListener('change', commit);

  row.appendChild(top);
  row.appendChild(range);

  rows[key] = { row, range, val, reset };
  return row;
}

/** The live SHOCKS readout: what the sliders above actually ADD UP TO, in physical units. */
let shocksEl: HTMLElement | null = null;

/** The researched reference, shown next to the live numbers so a custom setup has a datum. */
const REAL_TRUCK_LINE =
  'Real Monster Jam truck (MID-ENGINED, so rear-biased): 47.7 % front / 52.3 % rear · 25 in front / 30 in rear travel '
  + '· 320 / 351 psi at droop, 519 / 558 at ride, 1,410 / 1,516 at full bump '
  + '· 25.8 / 23.6 kN/m at ride · 0.86 / 0.77 Hz on the 880 / 1,005 kg sprung corners · 0.35 / 0.55 damping ratio '
  + '(3,537 / 5,556 N·s/m) · bypass 1.00x to 65 %, 1.78x to 85 %, 4.0x after · bump stops 84 % / 80 % '
  + '· sway bars 88.6 / 70.9 kN·m/rad.';

function fmt(v: number, d = 1): string {
  return Number.isFinite(v) ? v.toFixed(d) : '—';
}

/**
 * Render the SHOCKS readout from `suspensionModel()` (src/truck.ts). This is the consumer the
 * baseline audit found missing: the model surface existed with nothing displaying it, so the psi /
 * gas volume / force curve / damper curve were invisible. Now every slider move updates it, and it
 * shows the CONSEQUENCE of the slider (ride frequency, corner load, damping ratio, travel,
 * full-bump force) next to the researched reference.
 */
function refreshShocks(): void {
  if (!shocksEl) return;
  const t = tuningStore.get();
  const m = suspensionReadout(t);        // the LIVE tuning, not the defaults
  if (!m) { shocksEl.textContent = 'Suspension model unavailable.'; return; }
  const f = m.front, r = m.rear;
  const rows: [string, string, string][] = [
    ['', 'FRONT', 'REAR'],
    ['STATIC LOAD (this corner)', `${fmt(f.cornerLoadN / 1000, 2)} kN`, `${fmt(r.cornerLoadN / 1000, 2)} kN`],
    ['Weight share', `${fmt(m.splitFront * 100, 1)} %`, `${fmt(m.splitRear * 100, 1)} %`],
    ['Corner mass / sprung', `${fmt(f.cornerMassKg, 0)} / ${fmt(f.sprungKg, 0)} kg`,
      `${fmt(r.cornerMassKg, 0)} / ${fmt(r.sprungKg, 0)} kg`],
    ['Ride compression (from droop)', `${fmt(f.rideCompIn, 1)} in (${fmt(f.rideCompM, 3)} m)`,
      `${fmt(r.rideCompIn, 1)} in (${fmt(r.rideCompM, 3)} m)`],
    ['Travel (stroke)', `${fmt(f.strokeM * 39.3701, 1)} in`, `${fmt(r.strokeM * 39.3701, 1)} in`],
    ['Bump / droop from ride', `${fmt(f.bumpTravelM * 39.37, 1)} / ${fmt(f.droopTravelM * 39.37, 1)} in`,
      `${fmt(r.bumpTravelM * 39.37, 1)} / ${fmt(r.droopTravelM * 39.37, 1)} in`],
    ['Ride height (susp length)', `${fmt(f.rideLenM, 3)} m`, `${fmt(r.rideLenM, 3)} m`],
    ['Nitrogen charge at droop', `${fmt(f.chargePsi, 0)} psi`, `${fmt(r.chargePsi, 0)} psi`],
    ['... at ride', `${fmt(f.psiRide, 0)} psi`, `${fmt(r.psiRide, 0)} psi`],
    ['... at full bump', `${fmt(f.psiBump, 0)} psi`, `${fmt(r.psiBump, 0)} psi`],
    ['Gas volume (per corner)', `${fmt(f.gasVolExtL, 2)} L (${fmt(f.kVol, 2)}x swept)`, `${fmt(r.gasVolExtL, 2)} L (${fmt(r.kVol, 2)}x swept)`],
    ['Corner force at ride', `${fmt(f.fRideN / 1000, 2)} kN`, `${fmt(r.fRideN / 1000, 2)} kN`],
    ['Corner force at full bump', `${fmt(f.fBumpN / 1000, 1)} kN + ${fmt(f.bumpStopForceN / 1000, 0)} kN stop`,
      `${fmt(r.fBumpN / 1000, 1)} kN + ${fmt(r.bumpStopForceN / 1000, 0)} kN stop`],
    ['Bump / ride force ratio', `${fmt(f.bumpRideRatio, 2)}x`, `${fmt(r.bumpRideRatio, 2)}x`],
    ['Wheel rate at ride', `${fmt(f.kRideNm / 1000, 1)} kN/m`, `${fmt(r.kRideNm / 1000, 1)} kN/m`],
    ['... at full bump', `${fmt(f.kBumpNm / 1000, 0)} kN/m`, `${fmt(r.kBumpNm / 1000, 0)} kN/m`],
    ['Ride frequency (each axle\'s sprung)', `${fmt(f.rideHz, 3)} Hz`, `${fmt(r.rideHz, 3)} Hz`],
    ['... where it ACTUALLY rests', `${fmt(f.staticHz, 3)} Hz`, `${fmt(r.staticHz, 3)} Hz`],
    ['Static ride height vs stock', `${f.staticLiftM >= 0 ? '+' : ''}${fmt(f.staticLiftM * 1000, 0)} mm (${fmt(f.staticLenM, 3)} m)`,
      `${r.staticLiftM >= 0 ? '+' : ''}${fmt(r.staticLiftM * 1000, 0)} mm (${fmt(r.staticLenM, 3)} m)`],
    ['Wheel rate where it rests', `${fmt(f.staticRateNm / 1000, 1)} kN/m`, `${fmt(r.staticRateNm / 1000, 1)} kN/m`],
    ['Damping ratio comp / reb', `${fmt(f.zComp, 2)} / ${fmt(f.zReb, 2)}`, `${fmt(r.zComp, 2)} / ${fmt(r.zReb, 2)}`],
    ['Damper c_low comp / reb', `${fmt(f.cLowCompNsM, 0)} / ${fmt(f.cLowRebNsM, 0)} N·s/m`,
      `${fmt(r.cLowCompNsM, 0)} / ${fmt(r.cLowRebNsM, 0)} N·s/m`],
    ['Rebound : compression', `${fmt(f.biasReb, 2)} : 1`, `${fmt(r.biasReb, 2)} : 1`],
    ['Bump stop engages at', `${fmt(f.bumpStopEngageFrac * 100, 0)} % (${fmt(f.bumpStopTravelM * 39.37, 1)} in)`,
      `${fmt(r.bumpStopEngageFrac * 100, 0)} % (${fmt(r.bumpStopTravelM * 39.37, 1)} in)`],
  ];
  const zones = `Bypass zones: ${fmt(m.zoneRideEndPct, 0)} % ride 1.00x → ${fmt(m.zoneTransEndPct, 0)} % `
    + `transition ${fmt(m.zoneMultTrans, 2)}x → bottom-out ${fmt(m.zoneMultBump, 2)}x · top-out `
    + `${fmt(m.zoneTopPct, 0)} % at ${fmt(m.zoneMultTop, 2)}x · tubes ${fmt(m.valves.m1, 2)}x / `
    + `${fmt(m.valves.m2, 2)}x / ${fmt(m.valves.mRebTube, 2)}x · clickers ${fmt(m.valves.mCompClick, 2)}x / `
    + `${fmt(m.valves.mRebClick, 2)}x`;
  const bars = `Sway bars: front ${fmt(m.swayFrontKnmRad, 1)} kN·m/rad (${fmt(m.swayFrontNm, 0)} N/m), `
    + `rear ${fmt(m.swayRearKnmRad, 1)} kN·m/rad (${fmt(m.swayRearNm, 0)} N/m)`
    + ` · corner load ${fmt(f.cornerLoadN / 1000, 2)} kN front / ${fmt(r.cornerLoadN / 1000, 2)} kN rear`
    + ` · sprung corner ${fmt(f.sprungKg, 0)} / ${fmt(r.sprungKg, 0)} kg (corner ${fmt(f.cornerMassKg, 0)} / `
    + `${fmt(r.cornerMassKg, 0)} - unsprung ${fmt(m.unsprungKg, 0)})`;
  const cg = `Centre of gravity: ${fmt(m.cgHeightM, 3)} m above the dirt, ${fmt(m.cgPctFromFront, 1)} % of the `
    + `wheelbase back from the front axle (cgZ ${fmt(m.cgZ, 2)} m) — a MID-ENGINED truck, so the rear axle `
    + `carries ${fmt(m.splitRear * 100, 1)} % of the 12,000 lb. The rates, charges and damping above follow that load.`;
  const links = `4-link bars: ${fmt(m.linkAngleRear, 1)}° rear / ${fmt(m.linkAngleFront, 1)}° front — `
    + `anti-squat ${fmt(m.antiSquatRearPct, 0)} % / anti-dive ${fmt(m.antiSquatFrontPct, 0)} % of the `
    + `nose-up drive moment (F_v = F_long · tan θ at the axle's frame cradle); the bars take that much `
    + `pitch OUT of the springs under power. Steeper bars = more traction, less lift.`;
  // TYRE GRIP ON THE DIRT — the mu the tyres actually get, per axis, and what the real surface is.
  // Stock (1.00) IS the real loose dry dirt: 1.05 longitudinal / 0.90 lateral. Jolt combines the
  // tyre curve with the dirt body (1.0) by sqrt, so the curve peak has to be the square of this.
  const tyres = `Tyres on this surface: μ ${fmt(m.muLong, 2)} longitudinal / ${fmt(m.muLat, 2)} lateral `
    + `(surface ${fmt(m.surfaceGrip, 2)}× loose dry dirt — Jolt curve peaks ${fmt(m.curveLongPeak, 2)} / `
    + `${fmt(m.curveLatPeak, 2)} since the tyre and the dirt combine by √; the dirt body itself carries `
    + `1.00). Real truck: loose dry dirt is μ 1.0–1.1 long / 0.85–0.95 lat for a 66 in tyre — stock is `
    + `1.05 / 0.90. The pressure sliders scale it too, by the square root of their curve factor `
    + `(6 psi ≈ +2 %, 13 psi ≈ −5 %).`;

  // DIFFERENTIALS — what each axle's diff is, in Jolt's own unit (see the DIFFERENTIALS block in
  // src/truck.ts). The values come from the panel's own store, and `src/tuning.ts` does NOT carry
  // the diff keys yet (its TruckTuning mirror and TUNING_GROUPS are its own file), so the readout
  // must not pretend to read them: when the keys are absent it prints the SHIPPED driveline and
  // says where the live switch is. The tuning keys themselves are live through
  // `__MJ.truck.applyTuning({diffFrontMode, diffRearMode, diffFrontLsdRatio, diffRearLsdRatio})`.
  const dq: any = m.tuning;
  const hasDiff = typeof dq.diffFrontMode === 'number' && typeof dq.diffRearMode === 'number';
  const diffName = (v: number) => (Math.round(v) === 1 ? 'LOCKED (spool)' : Math.round(v) === 2 ? 'LIMITED SLIP' : 'OPEN (unlocked)');
  const diffLsr = (v: number, rr: number) => (Math.round(v) === 1 ? 'Jolt α=1 past a 5 % hub difference'
    : Math.round(v) === 2 ? `Jolt α=1 past ${fmt(rr, 2)}:1` : 'Jolt FLT_MAX (always a 50/50 split)');
  const diffs = hasDiff
    ? `Driveline: front axle ${diffName(dq.diffFrontMode)} — ${diffLsr(dq.diffFrontMode, dq.diffFrontLsdRatio)}; `
      + `rear axle ${diffName(dq.diffRearMode)} — ${diffLsr(dq.diffRearMode, dq.diffRearLsdRatio)}. `
      + `Real truck: a locked (spool) rear, and up front either a spool or a tight limited slip — no `
      + `Monster Jam truck is documented running a fully open front, and the measurement agrees. The `
      + `front diff's own job is to let the inside front roll at the radius it is travelling, so the `
      + `axle does not scrub; both axles are driven and the centre diff is 50/50.`
    : `Driveline (shipped): front axle LIMITED SLIP at 1.10:1 — Jolt α=1 past a 10 % hub difference; `
      + `rear axle LOCKED (spool) — Jolt α=1 past a 5 % difference, so the torque goes to the slower rear `
      + `wheel; both axles driven, centre diff 50/50. `
      + `(This panel's store does not carry the diff keys yet — move them with `
      + `__MJ.truck.applyTuning({diffFrontMode, diffRearMode}).)`;
  const centreTxt = typeof dq.diffCentreLsdRatio === 'number'
    ? (dq.diffCentreLsdRatio <= 0 ? 'a fixed 50/50 split to both axles at any speed (Jolt FLT_MAX)'
      : `bias to the slower axle past ${fmt(dq.diffCentreLsdRatio, 2)}:1`)
    : 'bias to the slower axle past 1.40:1 (stock — a fixed 50/50 was measured WORSE in a donut)';

  let html = '<div class="mj-susp-head">SHOCKS — what these sliders add up to</div>';
  html += `<div class="mj-susp-ref">${REAL_TRUCK_LINE}</div>`;
  html += '<table class="mj-susp-table">';
  for (let i = 0; i < rows.length; i++) {
    const [label, a, b] = rows[i];
    if (i === 0) html += `<tr><th></th><th>${a}</th><th>${b}</th></tr>`;
    else html += `<tr><td>${label}</td><td>${a}</td><td>${b}</td></tr>`;
  }
  html += '</table>';
  html += `<div class="mj-susp-line">${zones}</div>`;
  html += `<div class="mj-susp-line">${bars}</div>`;
  html += `<div class="mj-susp-line">${cg}</div>`;
  html += `<div class="mj-susp-line">${links}</div>`;
  html += `<div class="mj-susp-line">${tyres}</div>`;
  html += `<div class="mj-susp-line">${diffs}</div>`;
  html += `<div class="mj-susp-line">Centre diff: ${centreTxt}.</div>`;
  const wheelless = Math.sqrt(f.sprungKg / f.cornerMassKg);
  html += `<div class="mj-susp-line mj-susp-note">A real shock's adjusters are the nitrogen charge, the gas `
    + `volume (oil level — that is what sets the rate), the four bypass tubes and the two piston clickers; `
    + `those are the sliders above. Two things the sim cannot do: Jolt's wheel has no unsprung mass, so the `
    + `dampers act on the whole ${fmt(f.cornerMassKg, 0)} kg front corner instead of the ${fmt(f.sprungKg, 0)} kg sprung part `
    + `— the ratios the truck actually feels are ${fmt(m.tuning.compressionDamping * wheelless, 2)} / `
    + `${fmt(m.tuning.reboundDamping * wheelless, 2)} and it rides at ${fmt(m.front.rideHz * wheelless, 2)} Hz front / `
    + `${fmt(m.rear.rideHz * wheelless, 2)} Hz rear — and there is no tyre spring under the wheel, so a landing `
    + `bounces more than a real truck's 23 psi 66-inch tyres would.</div>`;
  shocksEl.innerHTML = html;
}

function buildPanel(): void {
  if (panelEl || typeof document === 'undefined') return;
  if (!document.body) return;

  injectStyle();

  // scrim (only visible on narrow screens — the game stays visible while tuning)
  scrimEl = document.createElement('div');
  scrimEl.id = TUNING_SCRIM_ID;
  scrimEl.addEventListener('pointerdown', (ev) => { ev.preventDefault(); closeTuningPanel(); });

  panelEl = document.createElement('div');
  panelEl.id = TUNING_PANEL_ID;
  panelEl.className = 'mj-tune-panel';
  panelEl.setAttribute('role', 'dialog');
  panelEl.setAttribute('aria-label', 'Truck tuning');
  panelEl.setAttribute('aria-hidden', 'true');
  panelEl.innerHTML = ''
    + '<div id="mj-tune-head">'
    + '  <div class="mj-tune-title">Tuning <span class="mj-tune-live">Live</span></div>'
    + '  <button id="mj-tune-close" type="button" aria-label="Close tuning">✕</button>'
    + '</div>'
    + '<div id="mj-tune-body">'
    + '  <div id="mj-tune-settings">'
    + '    <div class="mj-set-row" id="mj-set-graphics-row">'
    + '      <div class="mj-set-txt">'
    + '        <span class="mj-set-label">Graphics</span>'
    + '        <span class="mj-set-hint">Auto follows this device. Low = 60 Hz physics, 1x pixels, no post, lightest scene. Medium = the phone preset. High = full detail, bloom and SMAA. Pick an explicit level and the game will not climb above it.</span>'
    + '      </div>'
    + '      <div id="mj-set-graphics-seg" role="radiogroup" aria-label="Graphics quality"></div>'
    + '      <span class="mj-set-now" id="mj-set-graphics-now">Active preset: —</span>'
    + '    </div>'
    + '    <div class="mj-set-row" id="mj-set-damage-row">'
    + '      <div class="mj-set-txt">'
    + '        <span class="mj-set-label">Mechanical damage</span>'
    + '        <span class="mj-set-hint">Wear and real failures: ring &amp; pinion, transmission, engine over-rev, wheel hubs, rear axle, 4-link. Tie rods are intact or SNAPPED — only a near-vertical nose-first drop from high up breaks one.</span>'
    + '      </div>'
    + '      <button type="button" id="mj-set-damage" class="mj-switch" role="switch" aria-checked="true">ON</button>'
    + '    </div>'
    + '    <div class="mj-set-row" id="mj-set-erase-row">'
    + '      <div class="mj-set-txt">'
    + '        <span class="mj-set-label" id="mj-set-erase-label">Erase career data</span>'
    + '        <span class="mj-set-hint" id="mj-set-erase-hint">Deletes the whole career on this device.</span>'
    + '      </div>'
    + '      <div id="mj-set-erase-actions"></div>'
    + '    </div>'
    + '  </div>'
    + '  <div id="mj-tune-presets"></div>'
    + '  <div id="mj-tune-blurb"></div>'
    + '  <div id="mj-tune-shocks"></div>'
    + '  <div id="mj-tune-groups"></div>'
    + '</div>'
    + '<div id="mj-tune-foot">'
    + '  <button id="mj-tune-done" type="button">Done</button>'
    + '  <button id="mj-tune-resetall" type="button">Reset all</button>'
    + '</div>';

  // SETTINGS: the mechanical-damage switch (persists to localStorage `mj-damage-v1`)
  damageBtn = panelEl.querySelector('#mj-set-damage') as HTMLButtonElement | null;
  if (damageBtn) {
    damageBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      // locked ON while a career event is running (see careerDamageLocked): the click does nothing
      if (careerDamageLocked()) { refreshDamageSwitch(); return; }
      setDamageEnabledPersisted(!loadDamageEnabled());
      refreshDamageSwitch();
    });
    refreshDamageSwitch();
    // the career overlay opening/closing changes whether the switch is locked (src/careerUi.ts
    // dispatches this on every show()) - repaint, or it keeps the last state it painted
    window.addEventListener('mj-career-ui', () => { try { refreshDamageSwitch(); } catch { /* ignore */ } });
  }

  // SETTINGS: the GRAPHICS row (persists to localStorage `mj-graphics-v1`, applied by main.ts)
  const seg = panelEl.querySelector('#mj-set-graphics-seg') as HTMLElement | null;
  graphicsNowEl = panelEl.querySelector('#mj-set-graphics-now') as HTMLElement | null;
  if (seg) {
    for (const id of GRAPHICS_OPTIONS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mj-gfx-btn';
      b.id = 'mj-gfx-' + id;
      b.dataset.graphics = id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.textContent = GRAPHICS_LABELS[id];
      b.title = id === 'auto' ? 'Follow this device' : `Force the ${GRAPHICS_LABELS[id]} preset`;
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        saveGraphicsSetting(id as GraphicsSetting);
        refreshGraphics();
      });
      seg.appendChild(b);
      graphicsBtns[id] = b;
    }
    refreshGraphics();
  }

  // SETTINGS: the ERASE CAREER DATA row (two-step confirm; wipes the save, memory and the
  // per-tab resume note through `career.wipeAll()`). Its buttons are rebuilt from the live state,
  // so the row can never show ERASE for a career that is not there.
  eraseRowEl = panelEl.querySelector('#mj-set-erase-row') as HTMLElement | null;
  eraseActionsEl = panelEl.querySelector('#mj-set-erase-actions') as HTMLElement | null;
  eraseHintEl = panelEl.querySelector('#mj-set-erase-hint') as HTMLElement | null;
  eraseKey = '';
  renderErase();

  // preset pills
  const presetWrap = panelEl.querySelector('#mj-tune-presets') as HTMLElement | null;
  if (presetWrap) {
    if (!TUNING_PRESETS.length) presetWrap.style.display = 'none';
    for (const preset of TUNING_PRESETS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mj-tune-pill';
      b.id = idPill(preset.id);
      b.dataset.preset = preset.id;
      b.textContent = preset.name;
      b.title = preset.blurb;
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        tuningStore.applyPreset(preset.id);
      });
      presetWrap.appendChild(b);
      pills[preset.id] = b;
    }
  }

  blurbEl = panelEl.querySelector('#mj-tune-blurb') as HTMLElement | null;
  shocksEl = panelEl.querySelector('#mj-tune-shocks') as HTMLElement | null;
  groupsEl = panelEl.querySelector('#mj-tune-groups') as HTMLElement | null;

  // rows, grouped
  if (groupsEl) {
    for (const group of TUNING_GROUPS) {
      const g = document.createElement('div');
      g.className = 'mj-tune-group';
      g.id = 'mj-tune-group-' + group.key;

      const h = document.createElement('div');
      h.className = 'mj-tune-ghead';
      h.id = 'mj-tune-ghead-' + group.key;
      h.textContent = group.title;
      g.appendChild(h);

      for (const key of group.keys) g.appendChild(buildRow(key));
      groupsEl.appendChild(g);
    }
    // Any key in TUNING_KEYS that no group claimed still gets a row, so nothing is unreachable.
    const orphanWrap = document.createElement('div');
    orphanWrap.id = 'mj-tune-group-other';
    let orphans = 0;
    for (const key of TUNING_KEYS) {
      if (rows[key]) continue;
      orphanWrap.appendChild(buildRow(key));
      orphans++;
    }
    if (orphans) groupsEl.appendChild(orphanWrap);
  }

  const closeBtn = panelEl.querySelector('#mj-tune-close') as HTMLElement | null;
  if (closeBtn) closeBtn.addEventListener('click', (ev) => { ev.preventDefault(); closeTuningPanel(); });

  const doneBtn = panelEl.querySelector('#mj-tune-done') as HTMLElement | null;
  if (doneBtn) doneBtn.addEventListener('click', (ev) => { ev.preventDefault(); closeTuningPanel(); });

  const resetAll = panelEl.querySelector('#mj-tune-resetall') as HTMLElement | null;
  if (resetAll) resetAll.addEventListener('click', (ev) => { ev.preventDefault(); tuningStore.reset(); });

  document.body.appendChild(scrimEl);
  document.body.appendChild(panelEl);

  if (tabWanted) mountTuningTab();

  if (!wired) {
    wired = true;
    tuningStore.subscribe(() => refresh());
    wireGlobalListeners();
  }

  refresh();
}

// ---------------------------------------------------------------------------
// Live refresh from the store
// ---------------------------------------------------------------------------

function refresh(): void {
  if (!panelEl) return;
  refreshDamageSwitch();
  refreshGraphics();
  refreshErase();
  const t = tuningStore.get();
  const dirty = tuningStore.dirtyKeys(t);

  for (const key of TUNING_KEYS) {
    const refs = rows[key];
    if (!refs) continue;
    const lim = limitsFor(key);
    const raw = t[key];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : lim.min;

    if (refs.range.min !== String(lim.min)) refs.range.min = String(lim.min);
    if (refs.range.max !== String(lim.max)) refs.range.max = String(lim.max);
    if (refs.range.step !== String(lim.step)) refs.range.step = String(lim.step);
    // Same grid as the browser's own stepping, so this never fights an in-progress drag.
    if (refs.range.value !== String(v)) refs.range.value = String(v);

    refs.val.textContent = formatValue(key, v);
    refs.range.setAttribute('aria-valuetext', formatValue(key, v) + ' ' + lim.unit);
    refs.row.classList.toggle('dirty', !!dirty[key]);
  }

  const active = tuningStore.matchingPreset(t);
  for (const id in pills) pills[id].classList.toggle('on', id === active);

  if (blurbEl) {
    const p = active ? findPreset(active) : null;
    blurbEl.textContent = p ? p.blurb : 'Custom setup — no preset matches.';
  }

  refreshShocks();
}

// ---------------------------------------------------------------------------
// Global listeners (installed once, no-ops while the panel is closed)
// ---------------------------------------------------------------------------

function insidePanel(node: EventTarget | null): boolean {
  return !!(node && panelEl && panelEl.contains(node as Node));
}

function onKeyDownCapture(ev: KeyboardEvent): void {
  if (!isOpen) return;
  if (ev.key === 'Escape' || ev.key === 'Esc') {
    ev.preventDefault();
    ev.stopPropagation();
    closeTuningPanel();
    return;
  }
  // A focused slider/pill keeps its own arrow/space handling; the truck's window-level
  // input handler (src/inputs.ts) never sees those keys.
  if (insidePanel(ev.target) && CONTROL_KEYS.indexOf(ev.key) >= 0) ev.stopPropagation();
}

function onKeyUpCapture(ev: KeyboardEvent): void {
  if (!isOpen) return;
  if (insidePanel(ev.target) && CONTROL_KEYS.indexOf(ev.key) >= 0) ev.stopPropagation();
}

function onPointerDownCapture(ev: PointerEvent): void {
  if (!isOpen || !panelEl) return;
  if (insidePanel(ev.target)) return;
  // Clicking out on the game gives the keyboard back to the truck.
  const active = document.activeElement as HTMLElement | null;
  if (active && panelEl.contains(active) && typeof active.blur === 'function') active.blur();
}

function wireGlobalListeners(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('keydown', onKeyDownCapture, true);
  window.addEventListener('keyup', onKeyUpCapture, true);
  document.addEventListener('pointerdown', onPointerDownCapture, true);
}

// ---------------------------------------------------------------------------
// Edge tab
// ---------------------------------------------------------------------------

export function mountTuningTab(): void {
  tabWanted = true;
  if (typeof document === 'undefined' || !document.body) return;
  if (tabEl && tabEl.parentNode) return;
  injectStyle();
  const tab = document.createElement('div');
  tab.id = TUNING_TAB_ID;
  tab.setAttribute('role', 'button');
  tab.setAttribute('tabindex', '0');
  tab.setAttribute('aria-label', 'Open tuning');
  tab.textContent = 'Tune';
  tab.addEventListener('click', (ev) => { ev.preventDefault(); openTuningPanel(); });
  tab.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openTuningPanel(); }
  });
  document.body.appendChild(tab);
  tabEl = tab;
  if (isOpen) tab.classList.add('hidden');
}

export function unmountTuningTab(): void {
  tabWanted = false;
  if (tabEl && tabEl.parentNode) tabEl.parentNode.removeChild(tabEl);
  tabEl = null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function openTuningPanel(): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (!panelEl) buildPanel();
  if (!panelEl) return;
  eraseArmed = false;          // never open on a primed ERASE button
  refresh(); // paint current values before the slide-in starts
  isOpen = true;
  panelEl.classList.add('open');
  panelEl.setAttribute('aria-hidden', 'false');
  if (scrimEl) scrimEl.classList.add('on');
  if (tabEl) tabEl.classList.add('hidden');
  // The fps ladder can still move the preset while the panel is open, and the career can be
  // created / erased behind the panel: keep both rows honest. One textContent write every 750 ms,
  // and only while the panel is open.
  if (!graphicsPoll && typeof setInterval === 'function') {
    graphicsPoll = setInterval(() => { if (isOpen) { refreshGraphics(); refreshErase(); } }, 750);
  }
  refreshGraphics();
  try { tuningStore.save(); } catch { /* ignore */ }
}

export function closeTuningPanel(): void {
  isOpen = false;
  eraseArmed = false;          // a closed panel never keeps the confirm armed
  if (graphicsPoll) {
    try { clearInterval(graphicsPoll); } catch { /* ignore */ }
    graphicsPoll = null;
  }
  if (!panelEl) return;
  panelEl.classList.remove('open');
  panelEl.setAttribute('aria-hidden', 'true');
  if (scrimEl) scrimEl.classList.remove('on');
  if (tabEl && tabWanted) tabEl.classList.remove('hidden');
  try {
    const active = document.activeElement as HTMLElement | null;
    if (active && panelEl.contains(active) && typeof active.blur === 'function') active.blur();
  } catch { /* ignore */ }
  try { tuningStore.save(); } catch { /* ignore */ }
}

export function isTuningPanelOpen(): boolean {
  return isOpen;
}

/** Re-read the store (e.g. after `window.__TUNING_UI.store.load()`). */
export function refreshTuningPanel(): void {
  refresh();
}

// ---------------------------------------------------------------------------
// Boot: build lazily on first open, but offer the edge tab right away
// ---------------------------------------------------------------------------

function boot(): void {
  if (typeof document === 'undefined') return;
  // The career can be erased from somewhere else while the panel is closed (the career hub's own
  // control): repaint the row so the next open is honest. `career.wipeAll()` fires this event.
  try { window.addEventListener('mj-career-wipe', () => { eraseKey = ''; refreshErase(); }); } catch { /* ignore */ }
  if (document.body) {
    if (tabWanted) mountTuningTab();
    // ?tune / #tune opens the panel straight away (handy for tests and screenshots).
    try {
      const hay = (window.location.search || '') + ' ' + (window.location.hash || '');
      if (/(?:^|[?&#\s])(?:tune|tuning)(?:=1)?(?:$|[\s&#])/.test(hay)) openTuningPanel();
    } catch { /* ignore */ }
  } else {
    try {
      document.addEventListener('DOMContentLoaded', () => { if (tabWanted) mountTuningTab(); }, { once: true });
    } catch { /* ignore */ }
  }
}

if (typeof window !== 'undefined') {
  try {
    window.__TUNING_UI = {
      open: openTuningPanel, close: closeTuningPanel, store: tuningStore,
      /** The SETTINGS DAMAGE switch: read it, or flip it the way the panel's button does. */
      damageOn: () => loadDamageEnabled(),
      setDamage: (on: boolean) => { const v = setDamageEnabledPersisted(on); refreshDamageSwitch(); return v; },
      refreshDamage: () => { refreshDamageSwitch(); return loadDamageEnabled(); },
      /** The SETTINGS GRAPHICS row: read it, or set it the way the buttons do. */
      graphics: () => loadGraphicsSetting(),
      setGraphics: (g: string) => { const v = saveGraphicsSetting(g); refreshGraphics(); return v; },
      graphicsNow: () => graphicsNowText(),
      /**
       * The SETTINGS ERASE CAREER DATA row. `eraseState()` is what the row is showing right now;
       * `eraseArm()` / `eraseCancel()` / `eraseConfirm()` are the three buttons (the first tap
       * only arms — `eraseConfirm()` is the second tap).
       */
      eraseState: () => {
        const box = eraseActionsEl;
        const btn = box ? (box.querySelector('button') as HTMLButtonElement | null) : null;
        return {
          hasCareer: eraseHasCareer(),
          armed: eraseArmed,
          label: btn ? btn.textContent || '' : '',
          disabled: !!btn?.disabled,
          ids: box ? Array.from(box.querySelectorAll('button')).map((b) => b.id) : [],
          hint: eraseHintEl ? eraseHintEl.textContent || '' : '',
          toast: toastEl && toastEl.classList.contains('on') ? toastEl.textContent || '' : '',
        };
      },
      eraseArm: () => armErase(),
      eraseCancel: () => { disarmErase(); return eraseArmed; },
      eraseConfirm: () => doErase(),
    };
  } catch { /* ignore */ }
}

boot();
