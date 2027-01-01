/**
 * replayUi.ts — THE REPLAY CONTROL BAR (own DOM + own CSS, appended to <body> on install).
 *
 * Built the way src/pauseUi.ts, src/tuningUi.ts and src/controlSettings.ts are built: ids/classes
 * are prefixed `mj-rb-` / `mjReplayBar` so they cannot collide with the HUD, and nothing here
 * depends on index.html's markup. It owns NO replay logic — every button and every pad edge calls
 * a hook in main.ts, which is the one place that knows what a replay is (src/fx.ts's `Replay`
 * playhead, src/replayCam.ts's shots, the frozen frame loop).
 *
 * TWO STATES, ONE DOM
 *   collapsed (no replay playing) — a single 46 px chip: the START/STOP button. It is HUD chrome,
 *     so it is reachable during a run, and it sits where the measured chrome leaves room (see the
 *     placement note on the CSS below).
 *   expanded (`body.mj-replay`, set by main.ts while footage plays) — the same chip becomes the
 *     END button and the transport unfolds: STEP BACK · PLAY/PAUSE · STEP FORWARD · SLOW-MO ·
 *     NEXT SHOT, plus a draggable position track and a `0:07 / 0:41 · 1x · ORBIT` readout.
 *
 * WHY THE PAD IS POLLED HERE AND NOT IN src/inputs.ts
 *   `inputs.sample()` — and with it the pad read and the four action edges — runs inside the fixed
 *   physics step, and a replay NEVER STEPS THE SIM (main.ts's frame loop returns before it). So a
 *   replay binding read only there could not fire while a replay is playing, which is exactly when
 *   the pad has to work. This module therefore polls the five replay rows of the control map itself
 *   on an 80 ms timer (the same cadence main.ts's own PAD_PAUSE_BUTTON poll uses), and reads the
 *   CAMERA binding for "next shot" ONLY while a replay is playing — while the sim is running
 *   `inputs.ts` owns that binding, so the two can never both fire on one press.
 *
 * The rows are ordinary DIGITAL controls in src/controlMap.ts (`use: 'digital'`, never read by
 * inputs.ts — the same pattern the two shift rows use), so they list and rebind in the mapping
 * screen and setBinding's swap protects every driving binding from a collision.
 */
import { controlMapStore, readBindingValue } from './controlMap';
import type { ControlId } from './controlMap';

export const REPLAY_BAR_ID = 'mjReplayBar';
export const REPLAY_BAR_STYLE_ID = 'mj-rb-style';

/** Everything the bar paints from — read fresh on each 80 ms tick. */
export interface ReplayBarState {
  /** A replay is playing OR paused right now (the world is frozen either way). */
  active: boolean;
  /** The playhead is held still (a paused replay keeps the world frozen). */
  paused: boolean;
  /** Footage seconds the playhead is at. */
  t: number;
  /** Footage seconds this replay plays for. */
  duration: number;
  /** The slow-motion step the transport will use: 1 | 0.5 | 0.25. */
  slowmo: number;
  /** The live replay camera shot, for the caption ("ORBIT", "TRACKSIDE", …). */
  shot: string;
  /** False when there is no recorded footage to watch yet (the chip reads as unavailable). */
  canReplay: boolean;
}

export interface ReplayBarHooks {
  state(): ReplayBarState;
  /** START / STOP the replay (the chip). */
  toggle(): void;
  /** PLAY / PAUSE the playhead. */
  playPause(): void;
  /** Step the playhead: −1 back, +1 forward. */
  step(dir: number): void;
  /** Absolute scrub, 0..1 of the footage. */
  seek(frac: number): void;
  /** Cycle slow motion 1x → 0.5x → 0.25x. */
  slowmo(): void;
  /** Cut to the next replay camera shot (the CAMERA button's replay meaning). */
  nextShot(): void;
  /** Called at the top of every tick so the host can keep its own chrome in step. */
  tick?(): void;
}

export interface ReplayBarApi {
  /** Repaint now (after a state change) instead of waiting for the next tick. */
  sync(): void;
  /** Every tappable control's box (id → [left, top, right, bottom]) — the layout probes read this. */
  boxes(): Record<string, number[]>;
  root(): HTMLElement | null;
  /** Stop the poll (tests / teardown). */
  stop(): void;
}

/** The pad rows the bar polls, in the order a media player reads them. */
const PAD_ROWS: Array<{ id: ControlId; run: () => void; repeat: boolean }> = [];
/** How often the bar reads the pad and repaints (ms) — the same cadence as main.ts's pad pause poll. */
const TICK_MS = 80;
/** A held STEP button repeats: first repeat after this long, then at the fast cadence. */
const REPEAT_DELAY_MS = 380;
const REPEAT_MS = 150;

const CSS = `
#${REPLAY_BAR_ID} {
  position: fixed; z-index: 24; display: flex; flex-direction: column; align-items: center; gap: 5px;
  /* COLLAPSED CHIP PLACEMENT (measured with elementFromPoint at 390x844 and 844x390 with
     body.mj-touch + #touch.on): portrait — the left HUD column under the chassis panel
     (#chassis ends y 212, the steering pad starts y 564, the TRACKS pill and #dmg live on the
     right), i.e. left 14 / top 224; landscape — bottom-centre (the pedals own the right column,
     the pad and #drive the left, so x 210-700 / y 300-390 is free). */
  left: calc(14px + var(--safe-l)); top: calc(224px + var(--safe-t));
  max-width: calc(100vw - 24px); pointer-events: none;
}
#${REPLAY_BAR_ID} > * { pointer-events: auto; }
#${REPLAY_BAR_ID} .rbBtn {
  -webkit-appearance: none; appearance: none; font: inherit; color: #fff; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-width: 48px; min-height: 48px; padding: 0 10px; border-radius: 12px;
  background: rgba(8,10,14,.66); border: 1px solid rgba(255,255,255,.2);
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px);
  font-size: 13px; font-weight: 800; letter-spacing: .06em; touch-action: none;
  transition: background .1s linear, border-color .1s linear, transform .06s linear;
}
#${REPLAY_BAR_ID} .rbBtn b { font-size: 15px; line-height: 1; font-weight: 900; }
#${REPLAY_BAR_ID} .rbBtn.down { background: rgba(255,180,60,.42); border-color: rgba(255,200,120,.75); }
#${REPLAY_BAR_ID} .rbBtn.off { opacity: .4; }
#${REPLAY_BAR_ID} .rbBtn:focus-visible { outline: 2px solid #ffd400; outline-offset: 2px; }
#mj-rb-rest { display: none; flex-direction: column; align-items: center; gap: 5px; }
body.mj-replay #mj-rb-rest { display: flex; }
body.mj-replay #${REPLAY_BAR_ID} {
  left: 0; right: 0; margin-left: auto; margin-right: auto; width: fit-content;
  top: auto; bottom: calc(12px + var(--safe-b)); padding: 8px 10px; border-radius: 16px;
  background: rgba(8,10,14,.74); border: 1px solid rgba(255,255,255,.14);
  -webkit-backdrop-filter: blur(7px); backdrop-filter: blur(7px);
}
#mj-rb-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; }
/* the position track: 20 px of hit band around a 5 px bar, so a finger can drag it while the
   48 px STEP buttons beside it stay the ≥44 px targets of record */
#mj-rb-track { position: relative; width: 100%; min-width: 208px; height: 20px; touch-action: none;
  display: flex; align-items: center; cursor: pointer; }
#mj-rb-track .rbRail { position: absolute; left: 0; right: 0; height: 5px; border-radius: 3px;
  background: rgba(255,255,255,.2); overflow: hidden; }
#mj-rb-fill { display: block; height: 100%; width: 100%; border-radius: 3px;
  background: linear-gradient(90deg,#ffd400,#ff8a00); transform: scaleX(0); transform-origin: left center; }
#mj-rb-knob { position: absolute; top: 50%; width: 10px; height: 14px; margin: -7px 0 0 -5px;
  border-radius: 3px; background: #fff; box-shadow: 0 1px 5px rgba(0,0,0,.6); left: 0; }
#mj-rb-meta { display: flex; align-items: baseline; gap: 8px; font-size: 11px; letter-spacing: .08em;
  opacity: .9; white-space: nowrap; font-variant-numeric: tabular-nums; }
#mj-rb-time { font-weight: 800; }
#mj-rb-cap { opacity: .72; text-transform: uppercase; letter-spacing: .14em; font-size: 10px; }
#mj-rb-progState { color: #ffd400; font-weight: 800; text-transform: uppercase; font-size: 10px;
  letter-spacing: .14em; }
/* short landscape: the chip keeps its bottom-centre anchor (the rail is wider than the free
   vertical band is tall), and the expanded bar tightens its padding */
@media (orientation: landscape) and (max-height: 560px) {
  #${REPLAY_BAR_ID} {
    left: 0; right: 0; margin-left: auto; margin-right: auto; width: fit-content;
    top: auto; bottom: calc(12px + var(--safe-b));
  }
  /* the short landscape screens are the ones a tall bar hurts: the END chip joins the transport's
     own row (chip | track + buttons + readout) instead of stacking above it, which takes the
     expanded bar from ~164 px to ~104 px of a 390 px-tall screen. */
  body.mj-replay #${REPLAY_BAR_ID} { flex-direction: row; align-items: center; gap: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  #${REPLAY_BAR_ID} .rbBtn { transition: none; }
}
`;

function ensureCss(): void {
  if (typeof document === 'undefined' || document.getElementById(REPLAY_BAR_STYLE_ID)) return;
  const st = document.createElement('style');
  st.id = REPLAY_BAR_STYLE_ID;
  st.textContent = CSS;
  document.head.appendChild(st);
}

/** mm:ss for a footage time (the bar's readout). */
function mmss(t: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(t) ? t : 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function installReplayBar(hooks: ReplayBarHooks): ReplayBarApi {
  ensureCss();

  const root = document.createElement('div');
  root.id = REPLAY_BAR_ID;
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Replay controls');

  const mk = (id: string, label: string, html: string, cls = ''): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = id;
    b.className = 'rbBtn' + (cls ? ' ' + cls : '');
    b.setAttribute('aria-label', label);
    b.title = label;
    b.innerHTML = html;
    return b;
  };

  // ---- the chip: START / STOP (always visible) ------------------------------------------------
  const toggleBtn = mk('mj-rb-toggle', 'Start or end the replay', '<b>&#10530;</b>REPLAY');

  // ---- the transport (only while a replay is on: `body.mj-replay`) ---------------------------
  const rest = document.createElement('div');
  rest.id = 'mj-rb-rest';

  const track = document.createElement('div');
  track.id = 'mj-rb-track';
  track.setAttribute('role', 'slider');
  track.setAttribute('aria-label', 'Replay position');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  const rail = document.createElement('div');
  rail.className = 'rbRail';
  const fill = document.createElement('i');
  fill.id = 'mj-rb-fill';
  rail.appendChild(fill);
  const knob = document.createElement('div');
  knob.id = 'mj-rb-knob';
  track.appendChild(rail);
  track.appendChild(knob);

  const row = document.createElement('div');
  row.id = 'mj-rb-row';
  const backBtn = mk('mj-rb-back', 'Step back through the footage', '<b>&#9664;&#9664;</b>');
  const playBtn = mk('mj-rb-play', 'Play or pause the replay', '<b>&#10074;&#10074;</b>');
  const fwdBtn = mk('mj-rb-fwd', 'Step forward through the footage', '<b>&#9654;&#9654;</b>');
  const slowBtn = mk('mj-rb-slow', 'Replay slow motion: 1x, 0.5x, 0.25x', '<b>1x</b>');
  const camBtn = mk('mj-rb-cam', 'Next replay camera shot', '<b>&#9673;</b>CAM');
  row.appendChild(backBtn);
  row.appendChild(playBtn);
  row.appendChild(fwdBtn);
  row.appendChild(slowBtn);
  row.appendChild(camBtn);

  const meta = document.createElement('div');
  meta.id = 'mj-rb-meta';
  const timeEl = document.createElement('span');
  timeEl.id = 'mj-rb-time';
  timeEl.textContent = '0:00 / 0:00';
  const progEl = document.createElement('span');
  progEl.id = 'mj-rb-progState';
  const capEl = document.createElement('span');
  capEl.id = 'mj-rb-cap';
  meta.appendChild(timeEl);
  meta.appendChild(progEl);
  meta.appendChild(capEl);

  rest.appendChild(track);
  rest.appendChild(row);
  rest.appendChild(meta);

  root.appendChild(toggleBtn);
  root.appendChild(rest);
  document.body.appendChild(root);

  // ---- tap handling ---------------------------------------------------------------------------
  // pointerdown (not click) so a control answers on press, the way the touch CAM button does; a
  // `click` is honoured only when it was NOT preceded by a pointerdown (i.e. a keyboard Enter on a
  // focused button), so nothing ever fires twice.
  let lastPointerAt = 0;
  const wire = (el: HTMLElement, fire: () => void) => {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      lastPointerAt = Date.now();
      el.classList.add('down');
      try { fire(); } catch { /* a hook must never break the touch layer */ }
    });
    const off = () => el.classList.remove('down');
    el.addEventListener('pointerup', off);
    el.addEventListener('pointercancel', off);
    el.addEventListener('pointerleave', off);
    el.addEventListener('click', (e) => {
      e.preventDefault();
      if (Date.now() - lastPointerAt < 600) return;
      try { fire(); } catch { /* ignore */ }
    });
  };
  wire(toggleBtn, () => hooks.toggle());
  wire(backBtn, () => hooks.step(-1));
  wire(playBtn, () => hooks.playPause());
  wire(fwdBtn, () => hooks.step(1));
  wire(slowBtn, () => hooks.slowmo());
  wire(camBtn, () => hooks.nextShot());

  // ---- the scrubbable position track ----------------------------------------------------------
  let dragId = -1;
  const fracFromEvent = (e: PointerEvent): number => {
    const r = track.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  track.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragId = (e as PointerEvent).pointerId;
    try { track.setPointerCapture(dragId); } catch { /* capture is a nicety */ }
    track.classList.add('down');
    try { hooks.seek(fracFromEvent(e)); } catch { /* ignore */ }
  });
  track.addEventListener('pointermove', (e) => {
    if (dragId === -1 || (e as PointerEvent).pointerId !== dragId) return;
    e.preventDefault();
    try { hooks.seek(fracFromEvent(e)); } catch { /* ignore */ }
  });
  const endDrag = (e: PointerEvent) => {
    if (dragId === -1 || e.pointerId !== dragId) return;
    dragId = -1;
    track.classList.remove('down');
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  // ---- paint ----------------------------------------------------------------------------------
  let lastPaint = '';
  let lastToggleText = '';
  function paint(): void {
    let s: ReplayBarState;
    try { s = hooks.state(); } catch { return; }
    const dur = s.duration > 0 ? s.duration : 0;
    const frac = dur > 0 ? Math.max(0, Math.min(1, s.t / dur)) : 0;
    const speed = s.slowmo === 1 ? '1x' : `${s.slowmo}x`;
    const key = [s.active, s.paused, Math.round(s.t * 10), Math.round(dur * 10), speed, s.shot, s.canReplay].join('|');
    if (key === lastPaint) return;
    lastPaint = key;

    // the chip: REPLAY → END while a replay is on
    const isEnd = s.active;
    const tText = isEnd ? '<b>&#9632;</b>END' : '<b>&#10530;</b>REPLAY';
    if (tText !== lastToggleText) {
      lastToggleText = tText;
      toggleBtn.innerHTML = tText;
    }
    toggleBtn.classList.toggle('off', !isEnd && !s.canReplay);
    toggleBtn.setAttribute('aria-pressed', isEnd ? 'true' : 'false');
    toggleBtn.setAttribute('aria-label', isEnd
      ? 'End the replay'
      : (s.canReplay ? 'Watch the replay of your run' : 'No footage recorded yet'));

    // the transport
    const playHtml = s.paused ? '<b>&#9654;</b>' : '<b>&#10074;&#10074;</b>';
    if (playBtn.innerHTML !== playHtml) playBtn.innerHTML = playHtml;
    playBtn.setAttribute('aria-label', s.paused ? 'Play the replay' : 'Pause the replay');
    playBtn.title = playBtn.getAttribute('aria-label') || '';
    const slowHtml = `<b>${speed}</b>`;
    if (slowBtn.innerHTML !== slowHtml) slowBtn.innerHTML = slowHtml;
    fill.style.transform = 'scaleX(' + frac.toFixed(3) + ')';
    knob.style.left = (frac * 100).toFixed(1) + '%';
    const tm = `${mmss(s.t)} / ${mmss(dur)}`;
    if (timeEl.textContent !== tm) timeEl.textContent = tm;
    const ps = s.paused ? 'PAUSED' : '';
    if (progEl.textContent !== ps) progEl.textContent = ps;
    if (capEl.textContent !== s.shot) capEl.textContent = s.shot;
    track.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
  }

  // ---- the pad poll ---------------------------------------------------------------------------
  const prev = new Map<string, boolean>();
  const heldSince = new Map<string, number>();
  const lastRepeat = new Map<string, number>();
  PAD_ROWS.length = 0;
  PAD_ROWS.push(
    { id: 'replay', run: () => hooks.toggle(), repeat: false },
    { id: 'replayPlayPause', run: () => hooks.playPause(), repeat: false },
    { id: 'replayBack', run: () => hooks.step(-1), repeat: true },
    { id: 'replayForward', run: () => hooks.step(1), repeat: true },
    { id: 'replaySlow', run: () => hooks.slowmo(), repeat: false },
  );

  function pollPad(): void {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return;
    let pad: Gamepad | null = null;
    try {
      const pads = navigator.getGamepads();
      for (const p of pads) { if (p && p.connected) { pad = p as Gamepad; break; } }
    } catch { pad = null; }
    if (!pad) {
      if (prev.size) prev.clear();
      heldSince.clear();
      lastRepeat.clear();
      return;
    }
    const now = Date.now();
    const fire = (row: { id: ControlId; run: () => void }) => {
      try { row.run(); } catch { /* a hook must never break the poll */ }
    };
    for (const row of PAD_ROWS) {
      let down = false;
      try { down = readBindingValue(pad, controlMapStore.binding(row.id)) > 0.5; } catch { down = false; }
      const was = prev.get(row.id) === true;
      prev.set(row.id, down);
      if (down && !was) {
        heldSince.set(row.id, now);
        lastRepeat.set(row.id, now);
        fire(row);
      } else if (down && was && row.repeat) {
        const t0 = heldSince.get(row.id) || now;
        const tr = lastRepeat.get(row.id) || now;
        if (now - t0 > REPEAT_DELAY_MS && now - tr > REPEAT_MS) {
          lastRepeat.set(row.id, now);
          fire(row);
        }
      } else if (!down) {
        heldSince.delete(row.id);
        lastRepeat.delete(row.id);
      }
    }
    // NEXT SHOT: the CAMERA binding (Y) is read here ONLY while a replay is playing — while the sim
    // runs, inputs.ts owns that binding and fires the same 'camera' action itself, so reading it
    // unconditionally would toggle the camera twice on one press.
    let camDown = false;
    let playing = false;
    try { playing = hooks.state().active; } catch { playing = false; }
    if (playing) {
      try { camDown = readBindingValue(pad, controlMapStore.binding('camera')) > 0.5; } catch { camDown = false; }
    }
    const camWas = prev.get('camera') === true;
    prev.set('camera', camDown);
    if (camDown && !camWas && playing) { try { hooks.nextShot(); } catch { /* ignore */ } }
  }

  let timer: any = null;
  function tick(): void {
    try { hooks.tick?.(); } catch { /* ignore */ }
    pollPad();
    paint();
  }
  try { timer = setInterval(tick, TICK_MS); } catch { timer = null; }

  const api: ReplayBarApi = {
    sync() { lastPaint = ''; paint(); },
    boxes() {
      const out: Record<string, number[]> = {};
      const ids = ['mj-rb-toggle', 'mj-rb-back', 'mj-rb-play', 'mj-rb-fwd', 'mj-rb-slow', 'mj-rb-cam', 'mj-rb-track'];
      for (const id of ids) {
        const e = document.getElementById(id);
        if (!e) continue;
        const cs = getComputedStyle(e);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        out[id] = [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
      }
      return out;
    },
    root() { return root; },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
  };
  paint();
  return api;
}
