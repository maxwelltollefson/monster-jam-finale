/**
 * pauseUi.ts — the PAUSE overlay (own DOM + own CSS, appended to <body> on demand).
 *
 * Nothing here relies on index.html or on any other module's markup, the way src/tuningUi.ts,
 * src/controlSettings.ts and src/careerUi.ts are built: ids/classes are prefixed `mj-pause`/
 * `mj-pj` so they cannot collide with the HUD. The 46 px pause BUTTON itself lives in index.html
 * next to the mute button (it is HUD chrome, and its measured placement belongs with the rest of
 * the chrome's placement comments); this module owns the screen that button opens.
 *
 * IT DOES NOT PAUSE ANYTHING. The freeze lives in main.ts (`setPaused` + the paused branch at the
 * top of stepFrame): this file is a *menu*, it only calls back. That split is deliberate — the one
 * place that knows what a pause must stop is the frame loop.
 *
 * WHAT IT SHOWS (every row is a >= 46 px target, the body scrolls inside the viewport, and the
 * whole sheet is padded by the safe-area insets):
 *   RESUME                     the primary action — back to the frozen truck, exactly where it was
 *   GRAPHICS  auto/low/med/high  the preset from src/quality.ts (the same call the tuning panel's
 *                              own SETTINGS row makes: saveGraphicsSetting)
 *   TRANSMISSION auto / manual  src/shift.ts (setManual / shiftIsManual) — the same store the G key
 *                              and the menu's AUTO / MANUAL pills write
 *   SOUND on/off, MECHANICAL DAMAGE on/off, CAMERA chase/onboard — the rest of the shipped rows
 *   TRUCK SETUP & TUNING       opens src/tuningUi.ts's panel (graphics, damage, erase career data,
 *                              every slider) ON TOP of this screen
 *   CONTROLLER & WHEEL MAPPING opens src/controlSettings.ts's panel, same stacking
 *   QUIT TO MAIN MENU          the way out of the run (main.ts does the teardown)
 *
 * SUB-PANELS: the two panel buttons call main.ts, which opens the module's own overlay. Those
 * panels are z 117-130 and this sheet is z 100, so they paint ON TOP; closing one (its own CLOSE
 * button, its own scrim, its own Escape) uncovers this sheet again with the sim still frozen,
 * because nothing about the pause depends on the panel being open. There is no row here that
 * restarts a run: career has no restarts (the user's own rule), and the quit row says so.
 *
 * Public API: mountPauseUi(hooks) -> { show, isOpen, refresh, boxes, root }, and window.__PAUSE
 * for the probes.
 */
import {
  GRAPHICS_LABELS, GRAPHICS_OPTIONS, loadGraphicsSetting, saveGraphicsSetting,
} from './quality';
import type { GraphicsSetting } from './quality';
import { setManual, shiftIsManual } from './shift';
import { VR_COMFORT_DEFAULTS, sanitizeComfort, saveVrComfort } from './xrComfort';
import * as career from './career';

export const PAUSE_ID = 'mj-pause';
export const PAUSE_STYLE_ID = 'mj-pause-style';
export const PAUSE_PANEL_ID = 'mj-pause-panel';
export const PAUSE_RESUME_ID = 'mj-pause-resume';
export const PAUSE_QUIT_ID = 'mj-pause-quit';

/** What the frozen run is, for the line under the title. */
export interface PauseContext {
  /** 'FREESTYLE' | 'PRACTICE' | 'RACE — QUARTERFINAL' | '2-WHEEL SKILLS' | 'CAREER · …' */
  mode: string;
  /** Who is driving (the driver/team name the run was started with). */
  driver: string;
  /** The run clock as it reads right now — it is frozen, and the sheet says so. */
  clock: string;
  /** One plain-English line: what the pause is holding (the run clock, the 60 s skills cap, …). */
  note: string;
  /** The label on the exit row (career: a forfeit, and it says so). */
  quitLabel: string;
  /** The consequence of the exit row, in words (the career rule, the bracket, the saves kept). */
  quitNote: string;
}

export interface PauseHooks {
  /** RESUME / Escape / P / gamepad Start: continue the run from exactly where it stopped. */
  onResume(): void;
  /** QUIT TO MAIN MENU: main.ts does the mode's own teardown. */
  onQuit(): void;
  /** Open the tuning/garage-panel module (src/tuningUi.ts) on top of this sheet. */
  onTune(): void;
  /** Open the controller / wheel mapping screen (src/controlSettings.ts) on top of this sheet. */
  onControls(): void;
  /** The master mute. `get()` is TRUE when the game is AUDIBLE (main.ts inverts audio.isMuted). */
  sound: { get(): boolean; set(on: boolean): void };
  /** The mechanical-damage switch (src/damage.ts, localStorage mj-damage-v1). */
  damage: { get(): boolean; set(on: boolean): void };
  /** The chase / onboard camera (the same 'camera' action the C key and the CAM button emit). */
  camera: { get(): string; toggle(): void };
  /** The quality preset actually running right now (e.g. 'balanced') — shown under the graphics row. */
  graphicsNow(): string;
  context(): PauseContext;
  /**
   * VR (src/xr.ts): the row is only painted when the browser can actually start an
   * `immersive-vr` session (`supported()`), so the sheet never shows a dead VR button either —
   * every iOS browser and every desktop without a headset hides it. Optional: a build without the
   * VR module simply has no row.
   */
  vr?: { supported(): boolean; active(): boolean; enter(): void };
}

/**
 * Is mechanical damage locked on? True while a career event is under way — the career's own rule
 * is damage-on with no toggle (src/career.ts) and main.ts forces the model on for every career run,
 * so the switch must not offer to turn it off. Outside a career event the player's setting applies.
 */
function careerDamageLocked(): boolean {
  try {
    // ONLY while the career is the screen or a career competition is in flight (see the same
    // helper in src/tuningUi.ts): career.progress().eventRunning is true for as long as the SAVE
    // holds an event, which locked the switch in free play too.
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

export interface PauseApi {
  /** Show / hide the sheet. Hiding it does NOT resume anything by itself (main.ts calls both). */
  show(on: boolean): void;
  isOpen(): boolean;
  /** Re-read every row from its live store (mute, damage, camera, gearbox, graphics + context). */
  refresh(): void;
  /** Every tappable row's box (id -> [left, top, right, bottom]) — the layout probes read this. */
  boxes(): Record<string, number[]>;
  root(): HTMLElement | null;
}

const CSS = `
#${PAUSE_ID} {
  position: fixed; inset: 0; z-index: 100; display: none;
  align-items: center; justify-content: center;
  padding: calc(10px + var(--safe-t, 0px)) calc(10px + var(--safe-r, 0px))
           calc(10px + var(--safe-b, 0px)) calc(10px + var(--safe-l, 0px));
  background: rgba(3, 5, 9, .74);
  -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);
  -webkit-tap-highlight-color: transparent;
}
#${PAUSE_ID}.on { display: flex; }
#${PAUSE_PANEL_ID} {
  width: min(430px, 100%); max-height: 100%; min-height: 0;
  display: flex; flex-direction: column; overflow: hidden;
  background: rgba(10, 12, 18, .97); border: 1px solid rgba(255, 255, 255, .16);
  border-radius: 18px; box-shadow: 0 24px 70px rgba(0, 0, 0, .62);
  color: #f4f6fb; font: inherit;
}
#${PAUSE_ID} .pjHead { flex: 0 0 auto; padding: 12px 16px 10px; text-align: center;
  border-bottom: 1px solid rgba(255, 255, 255, .10); }
#${PAUSE_ID} .pjKick { font-size: 9px; letter-spacing: 4px; text-transform: uppercase; opacity: .5; }
#${PAUSE_ID} .pjTitle { margin: 3px 0 2px; font-size: 25px; font-weight: 900; letter-spacing: 3px; }
#${PAUSE_ID} .pjSub { font-size: 11px; letter-spacing: 1.4px; opacity: .72;
  font-variant-numeric: tabular-nums; }
#${PAUSE_ID} .pjBody {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain; scrollbar-width: none;
  padding: 10px 12px calc(12px + var(--safe-b, 0px));
  display: flex; flex-direction: column; gap: 8px;
}
#${PAUSE_ID} .pjBody::-webkit-scrollbar { display: none; }
#${PAUSE_ID} .pjNote { font-size: 11px; line-height: 1.5; opacity: .62; padding: 0 2px; }
#${PAUSE_ID} .pjSec { margin: 2px 0 0; font-size: 9px; letter-spacing: 2.6px; text-transform: uppercase;
  opacity: .5; }
/* every tappable row: 46 px floor, full width, label left / value right */
#${PAUSE_ID} button { font: inherit; color: inherit; cursor: pointer; -webkit-appearance: none;
  appearance: none; }
#${PAUSE_ID} .pjRow {
  min-height: 46px; width: 100%; display: flex; align-items: center; justify-content: space-between;
  gap: 10px; padding: 8px 13px; border-radius: 12px; text-align: left;
  background: rgba(255, 255, 255, .07); border: 1px solid rgba(255, 255, 255, .22);
  font-size: 12.5px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase;
}
#${PAUSE_ID} .pjRow:active { background: rgba(255, 255, 255, .16); }
#${PAUSE_ID} .pjRow .pjVal { font-size: 11px; font-weight: 900; letter-spacing: 1.2px; opacity: .95;
  white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
#${PAUSE_ID} .pjRow .pjVal .dot { width: 8px; height: 8px; border-radius: 50%;
  background: rgba(255, 255, 255, .28); }
#${PAUSE_ID} .pjRow.on .pjVal .dot { background: #39d353; box-shadow: 0 0 8px rgba(57, 211, 83, .9); }
#${PAUSE_ID} .pjRow.on { border-color: rgba(57, 211, 83, .55); }
#${PAUSE_ID} .pjRow.off .pjVal { opacity: .6; }
#${PAUSE_ID} .pjCta {
  min-height: 52px; width: 100%; padding: 12px; border: none; border-radius: 12px;
  background: linear-gradient(90deg, #ffd400, #ff8a00); color: #14110a;
  font-size: 16px; font-weight: 900; letter-spacing: 1.6px; text-transform: uppercase;
}
#${PAUSE_ID} .pjCta:active { filter: brightness(1.12); }
#${PAUSE_ID} .pjSeg { display: flex; gap: 6px; }
#${PAUSE_ID} .pjSeg > button {
  flex: 1 1 0; min-width: 0; min-height: 46px; padding: 6px 2px; border-radius: 12px;
  background: rgba(255, 255, 255, .07); border: 1px solid rgba(255, 255, 255, .22);
  font-size: 11px; font-weight: 800; letter-spacing: 1px; text-transform: uppercase;
  display: flex; align-items: center; justify-content: center; overflow: hidden;
}
#${PAUSE_ID} .pjSeg > button.on {
  background: linear-gradient(90deg, #7b2cff, #2a6bff); border-color: transparent; color: #fff;
}
#${PAUSE_ID} .pjRow.pjQuit { border-color: rgba(255, 120, 100, .55); background: rgba(255, 90, 70, .16);
  color: #ffd7d2; }
#${PAUSE_ID} .pjFoot { flex: 0 0 auto; padding: 7px 14px calc(8px + var(--safe-b, 0px));
  border-top: 1px solid rgba(255, 255, 255, .08); font-size: 9.5px; letter-spacing: 1.6px;
  text-transform: uppercase; opacity: .45; text-align: center; }
@media (orientation: landscape) and (max-height: 560px) {
  #${PAUSE_ID} .pjHead { padding: 8px 14px 7px; }
  #${PAUSE_ID} .pjTitle { font-size: 19px; letter-spacing: 2px; }
  #${PAUSE_ID} .pjFoot { display: none; }
}
@media (max-height: 430px) {
  #${PAUSE_ID} .pjKick { display: none; }
}
`;

/** Build (once) the sheet. Returns null when there is no DOM to attach it to. */
function build(h: PauseHooks): PauseApi | null {
  if (typeof document === 'undefined') return null;
  if (!document.getElementById(PAUSE_STYLE_ID)) {
    const st = document.createElement('style');
    st.id = PAUSE_STYLE_ID;
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  const root = document.createElement('div');
  root.id = PAUSE_ID;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-labelledby', 'mj-pause-title');

  const panel = document.createElement('div');
  panel.id = PAUSE_PANEL_ID;
  root.appendChild(panel);

  // ---- header ---------------------------------------------------------------------------
  const head = document.createElement('header');
  head.className = 'pjHead';
  const kick = document.createElement('div');
  kick.className = 'pjKick';
  kick.textContent = 'Monster Jam · The Real Finale';
  const title = document.createElement('h2');
  title.className = 'pjTitle';
  title.id = 'mj-pause-title';
  title.textContent = 'PAUSED';
  const sub = document.createElement('div');
  sub.className = 'pjSub';
  sub.id = 'mj-pause-sub';
  head.append(kick, title, sub);
  panel.appendChild(head);

  // ---- scrollable body -------------------------------------------------------------------
  const body = document.createElement('div');
  body.className = 'pjBody';
  body.id = 'mj-pause-body';
  panel.appendChild(body);

  const btn = (id: string, cls: string, label?: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = id;
    b.className = cls;
    if (label !== undefined) b.textContent = label;
    return b;
  };

  // RESUME — the primary action, first in the DOM so keyboard focus lands on it.
  const resume = btn(PAUSE_RESUME_ID, 'pjCta', 'RESUME');
  resume.setAttribute('aria-label', 'Resume the run');
  resume.addEventListener('click', () => { try { h.onResume(); } catch (e) { console.warn('[pause] resume failed', e); } });
  body.appendChild(resume);

  const note = document.createElement('p');
  note.className = 'pjNote';
  note.id = 'mj-pause-note';
  body.appendChild(note);

  // ---- graphics (src/quality.ts) -----------------------------------------------------------
  const gfxHead = document.createElement('h3');
  gfxHead.className = 'pjSec';
  gfxHead.textContent = 'Graphics';
  body.appendChild(gfxHead);
  const gfxSeg = document.createElement('div');
  gfxSeg.className = 'pjSeg';
  gfxSeg.id = 'mj-pause-gfx';
  gfxSeg.setAttribute('role', 'group');
  gfxSeg.setAttribute('aria-label', 'Graphics quality preset');
  const gfxBtns = new Map<GraphicsSetting, HTMLButtonElement>();
  for (const id of GRAPHICS_OPTIONS) {
    const b = btn(`mj-pause-gfx-${id}`, '', GRAPHICS_LABELS[id]);
    b.setAttribute('aria-pressed', 'false');
    b.title = id === 'auto' ? 'Follow this device' : `Force the ${GRAPHICS_LABELS[id]} preset`;
    b.addEventListener('click', () => {
      try { saveGraphicsSetting(id); } catch (e) { console.warn('[pause] graphics preset failed', e); }
      refresh();
    });
    gfxBtns.set(id, b);
    gfxSeg.appendChild(b);
  }
  body.appendChild(gfxSeg);
  const gfxNow = document.createElement('p');
  gfxNow.className = 'pjNote';
  gfxNow.id = 'mj-pause-gfx-now';
  body.appendChild(gfxNow);

  // ---- transmission (src/shift.ts) ----------------------------------------------------------
  const transHead = document.createElement('h3');
  transHead.className = 'pjSec';
  transHead.textContent = 'Transmission';
  body.appendChild(transHead);
  const transSeg = document.createElement('div');
  transSeg.className = 'pjSeg';
  transSeg.id = 'mj-pause-trans';
  transSeg.setAttribute('role', 'group');
  transSeg.setAttribute('aria-label', 'Transmission: automatic or manual');
  const transAuto = btn('mj-pause-trans-auto', '', 'AUTO');
  const transManual = btn('mj-pause-trans-manual', '', 'MANUAL');
  transAuto.setAttribute('aria-pressed', 'false');
  transManual.setAttribute('aria-pressed', 'false');
  transAuto.addEventListener('click', () => { try { setManual(false); } catch { /* ignore */ } refresh(); });
  transManual.addEventListener('click', () => { try { setManual(true); } catch { /* ignore */ } refresh(); });
  transSeg.append(transAuto, transManual);
  body.appendChild(transSeg);
  const transNote = document.createElement('p');
  transNote.className = 'pjNote';
  transNote.id = 'mj-pause-trans-note';
  body.appendChild(transNote);

  // ---- the shipped switches ----------------------------------------------------------------
  const row = (id: string, label: () => string, value: () => string): HTMLButtonElement => {
    const b = btn(id, 'pjRow');
    const l = document.createElement('span');
    l.className = 'pjLbl';
    const v = document.createElement('span');
    v.className = 'pjVal';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const txt = document.createElement('span');
    txt.className = 'pjTxt';
    v.append(dot, txt);
    b.append(l, v);
    (b as any)._paint = () => {
      l.textContent = label();
      txt.textContent = value();
    };
    return b;
  };

  const sound = row('mj-pause-sound', () => 'Sound', () => (h.sound.get() ? 'ON' : 'MUTED'));
  sound.addEventListener('click', () => { try { h.sound.set(!h.sound.get()); } catch { /* ignore */ } refresh(); });
  body.appendChild(sound);

  const damage = row('mj-pause-damage', () => 'Mechanical damage', () =>
    (careerDamageLocked() ? 'ON · CAREER' : (h.damage.get() ? 'ON' : 'OFF')));
  damage.addEventListener('click', () => {
    // THE CAREER RULE: a career event runs with damage ON and no toggle (src/career.ts; main.ts
    // forces the model on for the run) — the pause row must not offer to switch it off.
    if (careerDamageLocked()) { refresh(); return; }
    try { h.damage.set(!h.damage.get()); } catch { /* ignore */ }
    refresh();
  });
  body.appendChild(damage);

  const cam = row('mj-pause-camera', () => 'Camera', () => String(h.camera.get() || 'chase').toUpperCase());
  cam.addEventListener('click', () => { try { h.camera.toggle(); } catch { /* ignore */ } refresh(); });
  // the damage row's lock follows the career overlay (src/careerUi.ts dispatches this on show())
  window.addEventListener('mj-career-ui', () => { try { refresh(); } catch { /* ignore */ } });
  body.appendChild(cam);

  // ---- VR (src/xr.ts) ------------------------------------------------------------------------
  // Only there when the browser can really start an `immersive-vr` session: `h.vr.supported()` is
  // the same `isSessionSupported('immersive-vr')` answer that gates the menu tile, so on iOS and on
  // a desktop with no headset the row is not in the sheet at all (never a dead button).
  const vrRow = h.vr ? row('mj-pause-vr', () => 'VR cockpit', () =>
    (h.vr!.active() ? 'ON · SEATED' : 'ENTER ›')) : null;
  if (vrRow) {
    vrRow.addEventListener('click', () => { try { h.vr!.enter(); } catch (e) { console.warn('[pause] VR failed', e); } });
    body.appendChild(vrRow);
  }

  // ---- VR COMFORT (src/xrComfort.ts) ---------------------------------------------------------
  // Every switch is individually settable and persists in localStorage `mj-vr-comfort-v1`; the same
  // switches exist as URL params (`?vrshake= ?vrvig= ?vrlean= ?vrseat= ?vrhaptics= ?vrsteer= ?vrvisor=`)
  // — see the header of src/xrComfort.ts for what each one does and why the default is the default.
  // The live state is read off the VR module itself (main.ts's `__MJ.vr` handle) rather than through
  // a new pause hook, so the sheet needs nothing from src/main.ts.
  const vrLive = (): any => { try { return (window as any).__MJ?.vr || null; } catch { return null; } };
  const vrComfort = (): any => {
    const v = vrLive();
    const c = v && v.comfort ? v.comfort : null;
    return c || { ...VR_COMFORT_DEFAULTS };
  };
  const vrSet = (patch: Record<string, any>): void => {
    const v = vrLive();
    if (v && typeof v.setComfort === 'function') { try { v.setComfort(patch); return; } catch { /* ignore */ } }
    // no VR module yet (a build without it): remember the choice anyway, so the next session uses it
    try { saveVrComfort(sanitizeComfort({ ...vrComfort(), ...patch })); } catch { /* ignore */ }
  };
  const vrHead = document.createElement('h3');
  vrHead.className = 'pjSec';
  vrHead.textContent = 'VR comfort';
  body.appendChild(vrHead);
  const vrComfortRows: HTMLButtonElement[] = [];
  const SHAMES = [0, 0.25, 0.5, 0.75, 1];
  const SEATS = [-0.08, -0.04, 0, 0.04, 0.08];
  const vrToggle = (id: string, label: string, get: () => boolean, set: (v: boolean) => void): HTMLButtonElement => {
    const b = row(id, () => label, () => (get() ? 'ON' : 'OFF'));
    b.addEventListener('click', () => { set(!get()); refresh(); });
    vrComfortRows.push(b);
    body.appendChild(b);
    return b;
  };
  const vrShake = row('mj-pause-vr-shake', () => 'VR impact shake', () => `${Math.round(vrComfort().shake * 100)}%`);
  vrShake.addEventListener('click', () => {
    const cur = vrComfort().shake;
    let next = SHAMES[0];
    for (const s of SHAMES) { if (Math.abs(s - cur) > 0.02 && s > cur) { next = s; break; } }
    vrSet({ shake: next });
    refresh();
  });
  vrComfortRows.push(vrShake);
  body.appendChild(vrShake);
  vrToggle('mj-pause-vr-vignette', 'VR rollover vignette', () => vrComfort().vignette === true, (v) => vrSet({ vignette: v }));
  vrToggle('mj-pause-vr-lean', 'VR harness G-lean', () => vrComfort().lean === true, (v) => vrSet({ lean: v }));
  const vrSeat = row('mj-pause-vr-seat', () => 'VR seated height', () => {
    const cm = Math.round(vrComfort().seat * 100);
    return `${cm > 0 ? '+' : ''}${cm} cm`;
  });
  vrSeat.addEventListener('click', () => {
    const cur = vrComfort().seat;
    let next = SEATS[0];
    for (const s of SEATS) { if (Math.abs(s - cur) > 0.005 && s > cur) { next = s; break; } }
    vrSet({ seat: next });
    refresh();
  });
  vrComfortRows.push(vrSeat);
  body.appendChild(vrSeat);
  vrToggle('mj-pause-vr-haptics', 'VR controller haptics', () => vrComfort().haptics === true, (v) => vrSet({ haptics: v }));
  vrToggle('mj-pause-vr-handsteer', 'VR hand steering', () => vrComfort().handSteer === true, (v) => vrSet({ handSteer: v }));
  vrToggle('mj-pause-vr-visor', 'VR helmet visor', () => vrComfort().visor === true, (v) => vrSet({ visor: v }));
  // THE INSTRUMENT PANEL'S OWN SWITCH. Right A used to toggle it on the controller; that button is
  // now the WORLD-SPACE UI panel (src/xrUi.ts — the bracket, the lobby, the venue picker, the pause
  // sheet and the menu in the headset), so the dash toggle lives here, where the in-headset panel
  // can reach it too (it mirrors this row). `?vrdash=0` and `__MJ.vr.setDashVisible()` still work.
  vrToggle('mj-pause-vr-dash', 'VR instrument panel', () => {
    const v = vrLive();
    return !(v && v.dashVisible === false);
  }, (on) => {
    const v = vrLive();
    if (v && typeof v.setDashVisible === 'function') { try { v.setDashVisible(on); return; } catch { /* ignore */ } }
  });
  const vrRecentre = row('mj-pause-vr-recentre', () => 'VR recentre', () => 'NOW ›');
  vrRecentre.addEventListener('click', () => {
    const v = vrLive();
    if (v && typeof v.recentre === 'function') { try { v.recentre(); } catch { /* ignore */ } }
    refresh();
  });
  vrComfortRows.push(vrRecentre);
  body.appendChild(vrRecentre);
  const vrReset = row('mj-pause-vr-reset', () => 'Reset VR comfort', () => 'RESET ›');
  vrReset.addEventListener('click', () => {
    const v = vrLive();
    if (v && typeof v.resetComfort === 'function') { try { v.resetComfort(); refresh(); return; } catch { /* ignore */ } }
    vrSet({ ...VR_COMFORT_DEFAULTS });
    refresh();
  });
  vrComfortRows.push(vrReset);
  body.appendChild(vrReset);

  // ---- the two sub-panels ------------------------------------------------------------------
  const secHead = document.createElement('h3');
  secHead.className = 'pjSec';
  secHead.textContent = 'Settings';
  body.appendChild(secHead);

  const tune = row('mj-pause-tune', () => 'Truck setup & tuning', () => 'OPEN ›');
  tune.addEventListener('click', () => { try { h.onTune(); } catch (e) { console.warn('[pause] tuning panel failed', e); } });
  body.appendChild(tune);

  const controls = row('mj-pause-controls', () => 'Controller & wheel mapping', () => 'OPEN ›');
  controls.addEventListener('click', () => { try { h.onControls(); } catch (e) { console.warn('[pause] controls screen failed', e); } });
  body.appendChild(controls);

  // ---- the way out -------------------------------------------------------------------------
  const quitHead = document.createElement('h3');
  quitHead.className = 'pjSec';
  quitHead.textContent = 'Leave';
  body.appendChild(quitHead);

  const quit = btn(PAUSE_QUIT_ID, 'pjRow pjQuit');
  const quitLbl = document.createElement('span');
  quitLbl.className = 'pjLbl';
  const quitVal = document.createElement('span');
  quitVal.className = 'pjVal';
  quitVal.textContent = 'EXIT ›';
  quit.append(quitLbl, quitVal);
  quit.addEventListener('click', () => { try { h.onQuit(); } catch (e) { console.warn('[pause] quit failed', e); } });
  body.appendChild(quit);

  const quitNote = document.createElement('p');
  quitNote.className = 'pjNote';
  quitNote.id = 'mj-pause-quitnote';
  body.appendChild(quitNote);

  // ---- footer ------------------------------------------------------------------------------
  const foot = document.createElement('footer');
  foot.className = 'pjFoot';
  foot.textContent = 'Esc / P resumes · gamepad START (9) resumes';
  panel.appendChild(foot);

  // a tap on the dimmed backdrop resumes (the panel has its own click surface)
  root.addEventListener('pointerdown', (e) => {
    if (e.target === root) { try { h.onResume(); } catch { /* ignore */ } }
  });

  // ---- the live refresh (also on a light interval while the sheet is up, so a change made
  // with the G key, the mute button or the tuning panel's own rows is reflected here) --------
  let timer: any = null;
  function refresh(): void {
    let ctx: PauseContext;
    try {
      ctx = h.context();
    } catch {
      ctx = { mode: '', driver: '', clock: '', note: '', quitLabel: 'Quit to main menu', quitNote: '' };
    }
    sub.textContent = [ctx.mode, ctx.driver, ctx.clock].filter((s) => !!s && s.length > 0).join(' · ');
    note.textContent = ctx.note || '';
    note.style.display = ctx.note ? '' : 'none';
    quitLbl.textContent = ctx.quitLabel || 'Quit to main menu';
    quitNote.textContent = ctx.quitNote || '';
    quitNote.style.display = ctx.quitNote ? '' : 'none';

    // graphics: the stored SETTING is the pressed one, and the resolved preset is spelled out
    let setting: GraphicsSetting = 'auto';
    try { setting = loadGraphicsSetting(); } catch { setting = 'auto'; }
    for (const [id, b] of gfxBtns) {
      const on = id === setting;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    let now = '';
    try { now = h.graphicsNow(); } catch { now = ''; }
    gfxNow.textContent = `Chosen: ${GRAPHICS_LABELS[setting]} · running: ${now || '—'}`;

    // transmission
    let manual = false;
    try { manual = shiftIsManual(); } catch { manual = false; }
    transAuto.classList.toggle('on', !manual);
    transManual.classList.toggle('on', manual);
    transAuto.setAttribute('aria-pressed', manual ? 'false' : 'true');
    transManual.setAttribute('aria-pressed', manual ? 'true' : 'false');
    transNote.textContent = manual
      ? 'MANUAL: Q / E (or the on-screen ▲▼, or LB / RB) shift; N is neutral.'
      : 'AUTO: the gearbox shifts itself. MANUAL adds the gear badge and the shifter.';

    // the three switches
    const dmgLocked = careerDamageLocked();
    for (const [b, on] of [[sound, h.sound.get()], [damage, dmgLocked || h.damage.get()]] as [HTMLButtonElement, boolean][]) {
      b.classList.toggle('on', on);
      b.classList.toggle('off', !on);
      (b as any)._paint?.();
    }
    damage.disabled = dmgLocked;
    damage.setAttribute('aria-disabled', dmgLocked ? 'true' : 'false');
    damage.title = dmgLocked ? 'Career: damage is always on — it cannot be switched off during a career event' : '';
    (cam as any)._paint?.();
    // the two panel rows (their label is static, but a paint keeps them honest if it ever is not)
    (tune as any)._paint?.();
    (controls as any)._paint?.();
    // VR: the row is in the DOM only when the browser can really start a session (see the row's own
    // comment) — re-asked on every refresh, because a headset can be plugged in after boot.
    if (vrRow) {
      const vrOk = !!(h.vr && h.vr.supported());
      if (vrRow.hidden !== !vrOk) vrRow.hidden = !vrOk;
      const disp = vrOk ? '' : 'none';
      if (vrRow.style.display !== disp) vrRow.style.display = disp;
      vrRow.classList.toggle('on', !!(h.vr && h.vr.active()));
      (vrRow as any)._paint?.();
      // the VR comfort rows appear and disappear with the VR row (no headset, no dead switches)
      const cHead = vrHead.style.display !== disp ? disp : null;
      if (cHead !== null) vrHead.style.display = cHead;
      for (const b of vrComfortRows) {
        if (b.hidden !== !vrOk) b.hidden = !vrOk;
        if (b.style.display !== disp) b.style.display = disp;
        (b as any)._paint?.();
      }
    }
  }

  const api: PauseApi = {
    show(on: boolean) {
      root.classList.toggle('on', on === true);
      root.setAttribute('aria-hidden', on ? 'false' : 'true');
      if (on) {
        refresh();
        if (!timer) { try { timer = setInterval(() => { if (root.classList.contains('on')) refresh(); }, 400); } catch { /* ignore */ } }
        try { resume.focus({ preventScroll: true }); } catch { /* old browsers */ }
      } else if (timer) {
        try { clearInterval(timer); } catch { /* ignore */ }
        timer = null;
      }
    },
    isOpen() { return root.classList.contains('on'); },
    refresh,
    boxes() {
      const out: Record<string, number[]> = {};
      root.querySelectorAll<HTMLElement>('button').forEach((b) => {
        const r = b.getBoundingClientRect();
        if (r.width > 0) out[b.id] = [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
      });
      return out;
    },
    root() { return root; },
  };

  document.body.appendChild(root);
  refresh();
  return api;
}

let api: PauseApi | null = null;
let bound: PauseHooks | null = null;

/**
 * Mount the pause sheet once and return its api. Idempotent: a second call re-binds the hooks to
 * the same DOM (the sheet is built once) and returns the same api.
 */
export function mountPauseUi(hooks: PauseHooks): PauseApi {
  bound = hooks;
  if (api) { api.refresh(); return api; }
  api = build({
    onResume: () => bound?.onResume(),
    onQuit: () => bound?.onQuit(),
    onTune: () => bound?.onTune(),
    onControls: () => bound?.onControls(),
    sound: { get: () => !!bound?.sound.get(), set: (on) => bound?.sound.set(on) },
    damage: { get: () => !!bound?.damage.get(), set: (on) => bound?.damage.set(on) },
    camera: { get: () => String(bound?.camera.get() ?? 'chase'), toggle: () => bound?.camera.toggle() },
    graphicsNow: () => String(bound?.graphicsNow() ?? ''),
    context: () => (bound ? bound.context() : { mode: '', driver: '', clock: '', note: '', quitLabel: '', quitNote: '' }),
    // VR (src/xr.ts): the `vr` hook has to be FORWARDED, not dropped. Without it `h.vr` is
    // undefined, `vrRow` is never built and the VR COMFORT rows are never painted — the sheet then
    // shows a column of empty boxes (the labels and the values are set by the paint, not in the
    // markup) and no VR COCKPIT row at all. Forwarded here so the sheet is what it says it is.
    vr: hooks.vr ? {
      supported: () => !!bound?.vr?.supported(),
      active: () => !!bound?.vr?.active(),
      enter: () => { try { bound?.vr?.enter(); } catch { /* ignore */ } },
    } : undefined,
  });
  if (!api) {
    // no DOM (headless): keep a stub so the callers and the probes still work
    api = {
      show() { /* nothing to show */ }, isOpen() { return false; }, refresh() { /* nothing */ },
      boxes() { return {}; }, root() { return null; },
    };
  }
  try {
    (window as any).__PAUSE = {
      open: () => { api?.show(true); return !!api?.isOpen(); },
      close: () => { api?.show(false); return !api?.isOpen(); },
      isOpen: () => !!api?.isOpen(),
      refresh: () => { api?.refresh(); return true; },
      boxes: () => (api ? api.boxes() : {}),
      tap: (id: string) => {
        const el = document.getElementById(id) as HTMLElement | null;
        if (!el) return false;
        el.click();
        return true;
      },
    };
  } catch { /* no window */ }
  return api;
}

declare global {
  interface Window {
    __PAUSE?: {
      open: () => boolean;
      close: () => boolean;
      isOpen: () => boolean;
      refresh: () => void;
      boxes: () => Record<string, number[]>;
      /** Click a row the way a thumb does (probes). */
      tap: (id: string) => boolean;
    };
  }
}
