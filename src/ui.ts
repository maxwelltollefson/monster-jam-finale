import {
  Game, RunResult, JudgeCard, MoveRecord,
  loadLeaderboard, endReasonText, QUALIFY_TIME, EVENT_TIME, FINISH_WINDOW,
  SKILL_ATTEMPTS, SKILL_SETTLE, SKILL_COMPLETE, SKILL_GRACE, SK, maneuverName,
} from './game';
import { installMenuChrome, refreshMenuChrome } from './menuUi';
import { installShiftControls } from './shift';
import { padActive } from './inputs';
import { peek as careerPeek, SAVE_KEY as CAREER_SAVE_KEY } from './career';
import {
  LevelLock, SWITCH_TO_FREESTYLE_LABEL, TrackIndexRow, consumeFreeArm, levelLockFor, loadTrackIndex,
  loadedLevelId, openLevelLock, switchToFreestyleLayout,
} from './tracks';

const $ = (id: string) => document.getElementById(id) as HTMLElement | null;

/** The one-line explanation under the menu's mode control — what the chosen mode actually is. */
const MODE_NOTE = {
  event: 'Four drivers, two minutes of freestyle each; three judges score every run.',
  practice: 'One truck, no clock, no judges — learn the venue.',
  race: 'Two-lane bracket. Win your heat to move on.',
} as const;

/** The reason the RACE pill is disabled when the build has no authored course (shipped text). */
const RACE_WHY_TEXT = 'No race course on this venue — freestyle only.';

/** The shorter line under the mode control while a LAYOUT LOCK is in force (see `refreshLayoutLock`). */
const LOCK_NOTE = {
  racing: 'RACE only on this layout — press START RACE.',
  skills: 'No free-play mode on this layout — 2-Wheel Skills runs in the career.',
} as const;

/**
 * IS THIS BOOT THE CAREER'S? The same three signals main.ts uses to drop the venue RACE arm
 * (`careerOwnsBoot` there): a career track switch in flight, a career event in the loaded save,
 * or an event in the stored save. The free arm is dropped on those boots — a career track switch
 * picks its own level AND its own mode, so the menu must not arm anything behind it.
 */
function careerOwnsBoot(): boolean {
  try { if (sessionStorage.getItem('mj-career-resume')) return true; } catch { /* private mode */ }
  try { if (careerPeek()?.event) return true; } catch { /* no career module/save */ }
  try {
    const raw = localStorage.getItem(CAREER_SAVE_KEY);
    if (raw) {
      const s = JSON.parse(raw) as { v?: number; event?: unknown };
      if (s && s.v === 1 && s.event) return true;
    }
  } catch { /* malformed save: not a career boot */ }
  return false;
}

export interface UiHooks {
  onStart: (drivers: string[], practice: boolean, race?: boolean) => void;
  onNext: () => void;
  onMenu: () => void;
  /** Touch camera-angle button: the same action the keyboard 'C' emits (chase <-> onboard). */
  onCamera?: () => void;
  /**
   * The scorecard's WATCH REPLAY: play THIS run back from the recorded footage (main.ts's
   * `watchRunReplay`). The card is NOT hidden here — the hook hides it once the replay has
   * actually started, so a run with no footage leaves the player on the card instead of on a
   * black screen. Leaving the replay returns to the same card (main.ts re-shows it).
   */
  onWatchReplay?: () => void;
}

/** Per-frame chassis/suspension telemetry fed to the HUD by main.ts. */
export interface ChassisReadout {
  /** Suspension travel per wheel in inches, order FL, FR, BL, BR. */
  travelIn: number[];
  /** Wheel-on-ground flags, same order as travelIn. */
  contacts: boolean[];
  /** Chassis articulation (twist between axles) in inches. */
  articulationIn: number;
  /** True when the truck is beached / high-centred and not making progress. */
  stuck: boolean;
  /** Non-zero (or a count) while a shock is bottomed out this frame. */
  bottomOut: number;
}

/** Full suspension travel the bars map to: 0 in = empty, 34 in = fully stuffed. */
export const CHASSIS_TRAVEL_MAX_IN = 34;
/** How long the BOTTOM flash lingers after the last bottom-out report (ms). */
const CHASSIS_BOTTOM_HOLD_MS = 420;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Green at 0 in → amber mid → red near full compression. */
function travelColor(frac: number): string {
  const hue = 132 * (1 - clamp01(frac));
  return `hsl(${hue.toFixed(0)}, 92%, 48%)`;
}

// ------------------------------------------------------------ scorecard DOM ---

const CSS_ID = 'mjScorecardCss';
/**
 * The detailed scorecard's own styles. Injected from here rather than added to index.html so the
 * judging model and the card that shows it stay in one file; every rule is scoped under
 * #scorecard so nothing else in the game can be affected.
 */
const SCORECARD_CSS = `
#scorecard .card { text-align: left; padding: 18px 18px 60px; }
#scorecard .card .brand { text-align: center; }
#scorecard #scDriver { text-align: center; margin: 2px 0 4px; font-size: 24px; }
#scorecard #scReason { text-align: center; margin-bottom: 10px; line-height: 1.35; letter-spacing: 1px; }
#scorecard .mjVerdict { display: flex; flex-direction: column; align-items: center; gap: 2px; margin: 4px 0 12px; }
#scorecard #scTotal { font-size: 42px; line-height: 1; margin: 0; }
#scorecard #scTotal span { font-size: 14px; }
#scorecard #scTotal.empty { color: #ff5b5b; font-size: 30px; letter-spacing: 2px; }
#scorecard .mjSplit { font-size: 11px; letter-spacing: 1.2px; opacity: .62; font-variant-numeric: tabular-nums; }
#scorecard #scFan { font-size: 12px; opacity: .8; margin: 2px 0 0; }
#scorecard .mjBadge { display: inline-block; margin-top: 6px; padding: 3px 10px; border-radius: 999px;
  font-size: 10px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; }
#scorecard .mjBadge.ok { background: rgba(52,199,89,.16); border: 1px solid rgba(52,199,89,.5); color: #5ee07f; }
#scorecard .mjBadge.no { background: rgba(255,69,58,.14); border: 1px solid rgba(255,69,58,.5); color: #ff7a70; }
#scorecard .mjHead { font-size: 10px; letter-spacing: 2.4px; text-transform: uppercase; opacity: .6;
  margin: 14px 0 6px; display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
#scorecard #scJudges { display: grid; grid-template-columns: 1fr; gap: 8px; margin: 0; }
#scorecard .jcard { min-width: 0; padding: 9px 11px; border-radius: 12px; text-align: left; overflow: hidden; }
#scorecard .mjTop { display: flex; align-items: baseline; gap: 6px; }
#scorecard .jcard .jl { font-size: 10px; letter-spacing: 1.6px; opacity: .66; }
#scorecard .mjPersona { font-size: 10px; letter-spacing: 1px; opacity: .55; flex: 1; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
#scorecard .jcard .jn { font-size: 22px; font-weight: 900; font-variant-numeric: tabular-nums; }
#scorecard .mjCrit { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 1px 12px; margin-top: 5px; }
#scorecard .mjC { display: flex; justify-content: space-between; align-items: baseline; gap: 6px;
  font-size: 11.5px; line-height: 1.55; min-width: 0; }
#scorecard .mjC .k { opacity: .66; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#scorecard .mjC .v { font-weight: 800; font-variant-numeric: tabular-nums; white-space: nowrap; }
#scorecard .mjC .v i { font-style: normal; opacity: .45; font-weight: 600; }
#scorecard .break { margin: 0; }
#scorecard .brow { padding: 7px 0; font-size: 12px; }
#scorecard .brow .hd { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
#scorecard .brow .pts { float: none; font-weight: 800; color: #ffd400; font-variant-numeric: tabular-nums; }
#scorecard .brow .det { font-size: 11px; opacity: .62; margin-top: 2px; line-height: 1.42; }
#scorecard .mjLog { margin-top: 10px; border-top: 1px solid rgba(255,255,255,.1); padding-top: 2px; }
#scorecard .mjLog .mjHead { margin-top: 10px; }
#scorecard #scMoves { max-height: 34vh; overflow-y: auto; -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain; border-radius: 10px; }
#scorecard .mjMove { display: flex; align-items: baseline; gap: 8px; padding: 5px 2px;
  border-bottom: 1px solid rgba(255,255,255,.06); font-size: 12px; }
#scorecard .mjMove .t { flex: none; width: 34px; font-size: 11px; opacity: .55; font-variant-numeric: tabular-nums; }
#scorecard .mjMove .n { flex: 1; font-weight: 700; min-width: 0; }
#scorecard .mjMove .n em { display: block; font-style: normal; font-weight: 400; font-size: 11px;
  opacity: .55; margin-top: 1px; line-height: 1.35; overflow-wrap: anywhere; }
#scorecard .mjMove .p { flex: none; font-weight: 900; color: #ffd400; font-variant-numeric: tabular-nums; }
#scorecard .mjMove.hi .n { color: #ffd400; }
#scorecard .mjEmpty { font-size: 12px; opacity: .55; padding: 8px 2px; line-height: 1.4; }
#scorecard .mjNote { font-size: 10.5px; opacity: .46; line-height: 1.45; margin-top: 10px; }
#scorecard .cta { margin-top: 14px; }
/* WATCH REPLAY: obvious, but it is NOT the card's accent button. A neutral pill with a thin gold
   hairline so the eye lands on the score first and the gold CTA second, and a 48 px target
   (>= the 44 px floor) on both phone orientations. */
#scorecard #scReplay { min-height: 48px; padding: 12px 22px; font-size: 13px; font-weight: 900;
  letter-spacing: 1.2px; border-color: rgba(255,212,0,.5); color: #ffe680; background: rgba(255,212,0,.07); }
#scorecard #scReplay:hover { background: rgba(255,212,0,.13); border-color: rgba(255,212,0,.75); }
#scorecard #scReplay:focus-visible { outline: 2px solid #ffd400; outline-offset: 2px; }
#scorecard #scReplay.off { opacity: .4; pointer-events: none; }
@media (min-width: 560px) {
  #scorecard #scJudges { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  #scorecard #scMoves { max-height: 30vh; }
}
`;

function ensureScorecardCss() {
  if (typeof document === 'undefined' || document.getElementById(CSS_ID)) return;
  const st = document.createElement('style');
  st.id = CSS_ID;
  st.textContent = SCORECARD_CSS;
  document.head.appendChild(st);
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/** mm:ss on the run clock. */
function clockText(t: number): string {
  const s = Math.max(0, Math.round(t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Drop the trailing "→ 79%" a criteria detail carries — the row itself shows the percentage. */
function stripPct(detail: string): string {
  const cut = detail.lastIndexOf(' → ');
  return cut > 0 ? detail.slice(0, cut) : detail;
}

export class Ui {
  private practice = false;
  /** RACE mode (src/racing.ts): a bracket, not a freestyle run — see `setMode`. */
  private race = false;
  private names: string[] = ['', '', '', ''];

  // controller presence (see `wirePadHiding`): body.mj-pad hides the on-screen touch controls
  private padWired = false;
  private padOn = false;
  private padPoll: any = null;

  // chassis panel element cache (filled on first setChassis call)
  private chCached = false;
  private chBars: (HTMLElement | null)[] = [null, null, null, null];
  private chDots: (HTMLElement | null)[] = [null, null, null, null];
  private chArt: HTMLElement | null = null;
  private chStuck: HTMLElement | null = null;
  private chBottom: HTMLElement | null = null;
  private chBottomUntil = 0;

  // mechanical-damage schematic cache (filled on first setDamage call)
  private dmgCached = false;
  private dmgEl: HTMLElement | null = null;
  private dmgListEl: HTMLElement | null = null;
  private dmgTipEl: HTMLElement | null = null;
  /** The coloured parts, in the model's pip order + the 4-link last. */
  private dmgParts: HTMLElement[] = [];
  /** Names for the legend, same order as `dmgParts`. */
  private dmgNames: string[] = [];
  /** Last stage written per part (index 0..3, -1 = unknown yet), so a tick that changed nothing
   *  writes nothing at all. */
  private dmgLastStage: number[] = [];
  /** Last wear (0..1) per part, for the hover / tap label. */
  private dmgWear: number[] = [];
  private dmgHot = false;
  private dmgInfo = false;
  private dmgListHtml = '';
  private dmgBent = '';
  private dmgTipTimer = 0;

  // scorecard element cache
  private scCached = false;
  private scSplit: HTMLElement | null = null;
  private scBadge: HTMLElement | null = null;
  private scMovesEl: HTMLElement | null = null;
  private scMovePts: HTMLElement | null = null;
  /** The card's brand line ("Freestyle score" / "2-Wheel Skills score") and the log header. */
  private scBrand: HTMLElement | null = null;
  private scLegend: HTMLElement | null = null;
  private scLogHead: HTMLElement | null = null;

  constructor(private hooks: UiHooks) {
    ensureScorecardCss();
    installMenuChrome();
    // MANUAL gearbox: mount the in-run shifter (the gear badge + UP/DOWN pair) and the menu's
    // AUTO / MANUAL row. Nothing of it is visible unless the setting is MANUAL (body.mj-manual).
    installShiftControls();
    this.wirePadHiding();
    // the shipped sub-labels, captured before any lock can rewrite them
    for (const id of ['modeEvent', 'modePractice', 'modeRace']) {
      const i = $(id)?.querySelector('i');
      if (i) this.pillSub.set(id, i.textContent || '');
    }
    $('modeEvent')?.addEventListener('click', () => this.setMode(false));
    $('modePractice')?.addEventListener('click', () => this.setMode(true));
    $('modeRace')?.addEventListener('click', () => { if (!this.raceOn()) return; this.setMode(false, true); });
    $('layoutSwitch')?.addEventListener('click', () => this.onLayoutSwitch());
    $('startBtn')?.addEventListener('click', () => this.start());
    $('scNext')?.addEventListener('click', () => { this.hideScorecard(); this.hooks.onNext(); });
    $('scMenu')?.addEventListener('click', () => { this.hideScorecard(); this.hooks.onMenu(); });
    // WATCH REPLAY: the card stays up until the replay really starts (see UiHooks.onWatchReplay).
    $('scReplay')?.addEventListener('click', () => {
      try { this.hooks.onWatchReplay?.(); } catch { /* never let a replay button break the card */ }
    });
    this.bindCamButton();
    this.restoreNames();
    this.setMode(false);
    // CONSUMED ON EVERY BOOT, armed or not — a flag that was set can never survive into a later
    // boot because the index happened to fail. Where it is APPLIED waits for the layout lock.
    this.freeArmPending = consumeFreeArm();
    this.askIndexOnce();          // the layout lock needs the tracks index (cached, no extra fetch)
  }

  /**
   * CONTROLLER PRESENCE — "if I Bluetooth a connection to a controller on mobile or iPhone I want
   * the onscreen button to not show up." (user)
   *
   * `src/inputs.ts` owns the detection: `padActive()` is true while a gamepad is CONNECTED AND HAS
   * PRODUCED INPUT within the last 10 s (a pad merely paired and lying on the seat does not take
   * the controls away), and it dispatches `mj-pad-state` on window on every flip plus once at boot.
   * This method only mirrors that into `body.mj-pad`, which is what index.html's CSS uses to hide
   * `#touch` (steering pad, GAS, BRAKE, the 4WS pill, the touch CAM toggle) and the two manual
   * shift buttons. The gear BADGE stays — the player must still be able to read the gear — and
   * so does everything that is not a touch control (menu, mute, HUD panels).
   *
   * Belt and braces, because an iPhone with a Bluetooth pad is exactly the case where the first
   * signal can be missed: the event is hooked, `padActive()` is read once at boot (a page loaded
   * with the pad already in use starts with the controls hidden), and a light 500 ms poll catches
   * a flip that arrived before this listener existed.
   */
  private wirePadHiding(): void {
    if (this.padWired) return;
    this.padWired = true;
    const apply = (on: boolean): void => {
      const want = on === true;
      if (want === this.padOn && document.body.classList.contains('mj-pad') === want) return;
      this.padOn = want;
      document.body.classList.toggle('mj-pad', want);
    };
    try {
      window.addEventListener('mj-pad-state', (e: Event) => {
        const d = (e as CustomEvent<{ active?: boolean }>).detail;
        apply(!!(d && d.active));
      });
    } catch { /* no window: the poll below still runs */ }
    try { apply(padActive()); } catch { /* ignore */ }
    try {
      this.padPoll = setInterval(() => {
        try { apply(padActive()); } catch { /* never let a pad poll break the HUD */ }
      }, 500);
    } catch { /* no timers */ }
  }

  /**
   * Camera-angle toggle for touch: lives in `#touch` (so it only exists on a touch device) and
   * fires the same `camera` action the keyboard 'C' does. Pointer events, not click, so the
   * button responds during a run when the player is already holding GAS/BRAKE with other fingers;
   * `pointerleave/cancel` clears the .down state so it can never stick on.
   */
  private bindCamButton(): void {
    const btn = $('camBtn');
    if (!btn) return;
    const fire = (e: Event) => {
      e.preventDefault();
      btn.classList.add('down');
      try { this.hooks.onCamera?.(); } catch { /* never let a camera toggle break input */ }
    };
    const release = () => btn.classList.remove('down');
    btn.addEventListener('pointerdown', fire);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('pointerleave', release);
  }

  /**
   * The three menu modes: EVENT (4 drivers, judged freestyle), PRACTICE (untimed) and RACE
   * (the two-lane bracket, src/racing.ts). Exactly one is active; RACE clears PRACTICE and vice
   * versa, so the existing EVENT/PRACTICE pills and the flows behind them are untouched.
   * The CTA says what will actually happen (START FREESTYLE / START PRACTICE / START RACE) and
   * the one-line note under the segmented control explains the choice — nothing has to be
   * guessed and nothing is signalled by colour alone (aria-pressed + the note carry it too).
   */
  private setMode(practice: boolean, race = false) {
    const lock = this.lock;
    let mode: 'event' | 'practice' | 'race' = race ? 'race' : (practice ? 'practice' : 'event');
    // A LOCKED LAYOUT cannot be switched into a mode it does not host: a tap on a disabled pill is
    // impossible (pointer-events: none) but every other caller still has to land on a legal mode.
    if (!lock.allow[mode]) {
      if (lock.allow.race) mode = 'race';
      else if (lock.allow.event) mode = 'event';
      else if (lock.allow.practice) mode = 'practice';
    }
    this.practice = mode === 'practice';
    this.race = mode === 'race';
    const menu = $('menu');
    if (menu) menu.dataset.mode = mode;
    const seg: Array<[string, 'event' | 'practice' | 'race']> = [
      ['modeEvent', 'event'], ['modePractice', 'practice'], ['modeRace', 'race'],
    ];
    for (const [id, m] of seg) {
      const b = $(id);
      if (!b) continue;
      // a mode this layout does not host is NEVER shown as the selected one: on a skills build all
      // three are out, and a struck-through pill with the gold "selected" ring read as a choice
      const on = mode === m && !!lock.allow[m];
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    // the driver-name boxes belong to the 4-driver EVENT; practice and race drive one truck
    const names = $('names');
    if (names) names.style.opacity = (this.practice || this.race) ? '0.35' : '1';
    const start = $('startBtn');
    if (start) {
      // the layout hosts this mode? a skills build hosts NONE of the free-play three, so the CTA
      // is put out of reach and says why instead of offering a run that cannot happen
      const live = !!lock.allow[mode];
      start.classList.toggle('off', !live);
      start.setAttribute('aria-disabled', live ? 'false' : 'true');
      if ('disabled' in start) (start as HTMLButtonElement).disabled = !live;
      start.textContent = live
        ? (this.race ? 'START RACE' : (this.practice ? 'START PRACTICE' : 'START FREESTYLE'))
        : 'NO FREE RUN HERE';
    }
    const note = $('modeNote');
    if (note) {
      note.textContent = lock.locked && (LOCK_NOTE as Record<string, string>)[lock.mode]
        ? (LOCK_NOTE as Record<string, string>)[lock.mode]
        : MODE_NOTE[mode];
    }
  }

  private restoreNames() {
    try {
      const raw = localStorage.getItem('mj-names');
      if (raw) {
        this.names = JSON.parse(raw);
        const inputs = document.querySelectorAll<HTMLInputElement>('input.name');
        inputs.forEach((inp, i) => { inp.value = this.names[i] ?? ''; });
      }
    } catch { /* ignore */ }
    refreshMenuChrome();
  }

  private start() {
    // A locked layout must not start a run it cannot host — the CTA is disabled, and this is the
    // belt-and-braces guard for a keyboard / probe that clicks it anyway.
    if (!this.lock.allow[this.race ? 'race' : this.practice ? 'practice' : 'event']) {
      console.info('[tracks] START refused — this layout hosts no free-play mode');
      return;
    }
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input.name')];
    const names = inputs.map((i) => i.value.trim()).filter((n) => n.length > 0);
    if (names.length === 0) names.push('Driver 1');
    this.names = inputs.map((i) => i.value.trim());
    try { localStorage.setItem('mj-names', JSON.stringify(this.names)); } catch { /* ignore */ }
    this.showMenu(false);
    this.hooks.onStart(names, this.practice, this.race);
  }

  /** True while the menu's RACE pill is the selected mode (the probes read this). */
  /** False when the loaded track has no authored racing layout: the RACE pill is disabled and
   *  the mode falls back to EVENT, so nobody can start a bracket on a course that does not exist.
   *  The REASON is printed on the menu (#raceWhy) as well as in the pill's title — a `title` is a
   *  hover tooltip and a phone never shows one, so the state has to be real text.
   *
   *  `raceOk` is main.ts's gate and it stays exactly what it was: does this level (or the place's
   *  racing build the RACE press switches to) ship an authored racing.json. The LAYOUT LOCK is the
   *  second gate — a racing build offers RACE and nothing else, a skills build offers nothing — so
   *  the pill is live only when BOTH allow it (see `paintPills`). */
  private raceOk = true;
  setRaceAvailable(ok: boolean): void {
    this.raceOk = !!ok;
    this.paintPills();
    if (!this.raceOn() && this.race) this.setMode(false, false);
  }
  get raceAvailable(): boolean { return this.raceOn(); }

  // ---- WHAT THIS LAYOUT CAN HOST IN FREE PLAY ------------------------------------------------
  //
  // A racing layout is RACE-only and a skills layout hosts no free-play mode at all: the menu must
  // not offer a run the build cannot host, so the pills that cannot run here are disabled with a
  // real reason printed on the menu (#raceWhy) and ONE switch back to the place's freestyle build
  // (#layoutSwitch → tracks.switchToFreestyleLayout, the same reload as the RACE arm, mirrored
  // flag `mj-free-arm`).
  //
  // The lock comes from the TRACKS INDEX row of the level this page was built on (`levelLockFor`),
  // so it also covers a boot the player never asked for — a career competition on a skills level,
  // a stale `mj-track-id`. It is the MENU's rule only: a career competition starts through its own
  // hook in main.ts (`runCompetition` → game.startSkills / game.beginEvent / race.startCareerHeat)
  // and never reads a pill or this CTA, so gating the menu can never block a career event.

  private indexRows: TrackIndexRow[] = [];
  private indexAsked = false;
  private lock: LevelLock = openLevelLock('');
  /** The free arm, consumed at construction and applied once the lock is known. */
  private freeArmPending = false;
  private freeArmDone = false;
  /** The `<i>` sub-label each pill shipped with, so a lock can put it back. */
  private pillSub = new Map<string, string>();

  /** Is RACE live right now? Both gates: main.ts's racing.json answer AND the layout lock. */
  private raceOn(): boolean { return this.raceOk && this.lock.allow.race; }

  /** The lock in force for the level this page was built on (probes read this). */
  get layoutLock(): LevelLock { return { ...this.lock, allow: { ...this.lock.allow } }; }

  /** Read the tracks index once (cached in src/tracks.ts — no extra fetch), then re-lock. */
  private askIndexOnce(): void {
    if (this.indexAsked) return;
    this.indexAsked = true;
    void loadTrackIndex()
      .then((rows) => { this.indexRows = rows; this.refreshLayoutLock(); })
      .catch(() => { this.indexAsked = false; });
  }

  /**
   * Re-read the lock for the level this page was built on and apply it everywhere: the three mode
   * pills, the inline reason, the switch button, and the mode/CTA the menu is left in. Cheap and
   * idempotent — called after the index lands and on every menu open.
   */
  refreshLayoutLock(): LevelLock {
    const lock = levelLockFor(loadedLevelId(), this.indexRows);
    this.lock = lock;
    this.paintPills();
    this.paintSwitch();
    this.applyFreeArm(lock);
    // Land the menu on a mode this layout hosts: RACE on a racing build (it is the only one), and
    // on a skills build nothing is offered — `setMode` puts the CTA out of reach.
    if (lock.locked) this.setMode(false, lock.allow.race);
    return lock;
  }

  /**
   * Write the three mode pills from BOTH gates in one place, so they can never disagree:
   *   · main.ts's `raceOk` (an authored racing.json here, or on the place's racing build), and
   *   · the layout lock (what the index row's `mode` is).
   * The inline REASON is real text on the menu (#raceWhy) — a `title` is a hover tooltip and a
   * phone never shows one.
   */
  private paintPills(): void {
    const lock = this.lock;
    const locked = lock.locked;
    const lockedWhy = locked ? lock.why : '';
    const short = lock.mode === 'racing' ? 'racing only' : 'skills only';
    const paint = (id: string, on: boolean, sub: string, title: string): void => {
      const b = $(id);
      if (!b) return;
      b.classList.toggle('off', !on);
      b.setAttribute('aria-disabled', on ? 'false' : 'true');
      b.title = title;
      const i = b.querySelector('i');
      if (i && i.textContent !== sub) i.textContent = sub;
    };
    const shipped = (id: string): string => this.pillSub.get(id) || '';
    paint('modeEvent', lock.allow.event,
      lock.allow.event ? shipped('modeEvent') : short,
      lock.allow.event ? '' : (lockedWhy || 'not on this layout'));
    paint('modePractice', lock.allow.practice,
      lock.allow.practice ? shipped('modePractice') : short,
      lock.allow.practice ? '' : (lockedWhy || 'not on this layout'));
    const raceOn = this.raceOn();
    paint('modeRace', raceOn,
      raceOn ? shipped('modeRace') : (lock.allow.race ? 'no course' : short),
      raceOn ? '' : (lock.allow.race ? 'no race course on this track — freestyle only' : lockedWhy));
    const why = $('raceWhy');
    if (why) {
      const text = lockedWhy || (this.raceOk ? '' : RACE_WHY_TEXT);
      if (why.textContent !== text) why.textContent = text;
      why.hidden = text === '';
    }
  }

  /** The one-tap switch back to the place's freestyle build: shown on a locked layout only. */
  private paintSwitch(): void {
    const btn = $('layoutSwitch');
    if (!btn) return;
    const show = this.lock.locked && !!this.lock.switchTo;
    btn.hidden = !show;
    if (!show) return;
    const label = this.lock.switchLabel || SWITCH_TO_FREESTYLE_LABEL;
    if (btn.textContent !== label) btn.textContent = label;
  }

  /** The switch button. `selectTrack` reloads the page, so nothing after it runs. */
  private onLayoutSwitch(): void {
    const from = this.lock.level;
    const to = switchToFreestyleLayout(this.lock);
    if (!to) return;
    const btn = $('layoutSwitch');
    if (btn) btn.textContent = 'loading…';
    console.info(`[tracks] SWITCH TO FREESTYLE LAYOUT: ${from} → ${to} (free arm set for the reload)`);
  }

  /**
   * Apply the FREE ARM (`mj-free-arm`, written by the one-tap switch just before its reload, read
   * once at construction) — the mirror of the RACE arm, which lands the page on RACE. This one
   * lands the menu on EVENT. Dropped on a career boot (a career track switch picks its own level
   * and mode) and on a layout with no freestyle mode to arm, exactly like main.ts's
   * `tryApplyRaceArm` drops the RACE arm.
   */
  private applyFreeArm(lock: LevelLock): void {
    if (this.freeArmDone) return;
    this.freeArmDone = true;
    if (!this.freeArmPending) return;               // consumed on every boot, armed or not
    if (careerOwnsBoot()) {
      console.info('[tracks] free arm dropped — the career owns this boot');
      return;
    }
    if (!lock.allow.event) {
      console.info('[tracks] free arm dropped — this layout hosts no freestyle mode');
      return;
    }
    this.setMode(false, false);
    console.info('[tracks] venue FREE arm applied — the menu is on EVENT (freestyle)');
  }

  get raceSelected(): boolean { return this.race; }
  get practiceSelected(): boolean { return this.practice; }

  /**
   * Show / hide the main menu. `body.mj-menu-open` is the flag index.html's CSS hangs the
   * layout off (it reserves the top band for the mute button and moves the TRACKS pill up into
   * it, so neither can ever sit on top of the menu), and every summary line on the menu is
   * refreshed on the way in — the career save, the truck, the driver names, the records.
   */
  showMenu(show: boolean) {
    const m = $('menu');
    if (!m) return;
    const wasHidden = m.classList.contains('hidden');
    m.classList.toggle('hidden', !show);
    document.body.classList.toggle('mj-menu-open', show);
    if (show) {
      this.refreshLayoutLock();     // a locked layout must never be left offering what it cannot run
      this.renderLeaderboard();
      refreshMenuChrome();
      // keyboard parity: coming back from a run / the scorecard, focus lands on the primary action
      if (wasHidden) { try { $('startBtn')?.focus({ preventScroll: true }); } catch { /* old browsers */ } }
    }
  }

  /**
   * Build (once) the detailed scorecard shell inside the existing #scorecard card: a verdict
   * block holding the /30 total, the judge split, the fan line and the qualified badge; the judge
   * cards; the criteria breakdown; and the scrollable move log. Every original id (#scTotal,
   * #scFan, #scJudges, #scBreak, #scNext, #scMenu, #scDriver, #scReason) is preserved and still
   * holds what it always held — the elements are moved, not replaced.
   */
  private buildScorecardShell(card: HTMLElement) {
    if (this.scCached) return;
    this.scCached = true;
    const judgesEl = $('scJudges');
    const breakEl = $('scBreak');
    const totalEl = $('scTotal');
    const fanEl = $('scFan');

    if (judgesEl) judgesEl.innerHTML = '';

    // the verdict block sits above the judge cards: big total, judge split, fan line, badge
    const verdict = el('div', 'mjVerdict');
    verdict.id = 'scVerdict';
    if (judgesEl && judgesEl.parentNode) judgesEl.parentNode.insertBefore(verdict, judgesEl);
    else card.appendChild(verdict);
    if (totalEl) verdict.appendChild(totalEl);
    const split = el('div', 'mjSplit');
    split.id = 'scSplit';
    verdict.appendChild(split);
    if (fanEl) verdict.appendChild(fanEl);
    const badge = el('div', 'mjBadge');
    badge.id = 'scQual';
    verdict.appendChild(badge);
    this.scSplit = split;
    this.scBadge = badge;

    // the move log goes under the criteria breakdown, above the buttons
    const wrap = el('div', 'mjLog');
    wrap.id = 'scMovesWrap';
    const head = el('div', 'mjHead');
    const logLabel = el('span', undefined, 'Move log');
    this.scLogHead = logLabel;
    head.appendChild(logLabel);
    const pts = el('span');
    pts.id = 'scMovePts';
    head.appendChild(pts);
    wrap.appendChild(head);
    const list = el('div');
    list.id = 'scMoves';
    wrap.appendChild(list);
    const note = el('div', 'mjNote');
    note.id = 'scLegend';
    note.textContent = `3 judges score every run 1–10 on air, variety, difficulty, use of the track, saves and the finish; a judge's sub-scores are their own weights and add up to their card. A run must complete ${QUALIFY_TIME} s to score at all, and a big move inside the last ${FINISH_WINDOW} s is the finish the judges reward.`;
    wrap.appendChild(note);
    this.scLegend = note;
    this.scBrand = (document.querySelector('#scorecard .card .brand') as HTMLElement | null);
    if (breakEl && breakEl.parentNode) breakEl.parentNode.insertBefore(wrap, breakEl.nextSibling);
    else card.appendChild(wrap);
    this.scMovesEl = list;
    this.scMovePts = pts;
  }

  showScorecard(r: RunResult, isLast: boolean, practice: boolean) {
    const sc = $('scorecard');
    if (!sc) return;
    ensureScorecardCss();
    sc.classList.remove('hidden');
    // the card OWNS the screen while it is up: `body.mj-scorecard` hides the replay bar's chip
    // (index.html's CSS keeps it out of the card's way; the card's own WATCH REPLAY replaces it)
    document.body.classList.add('mj-scorecard');
    const card = (sc.querySelector('.card') as HTMLElement | null) || sc;
    this.buildScorecardShell(card);

    const drv = $('scDriver'); if (drv) drv.textContent = r.driver;
    const reason = $('scReason');
    if (reason) {
      // The wording lives in game.ts next to the rule it describes, so the card can never claim
      // the truck "rolled over" for a run that ended some other way.
      reason.textContent = endReasonText(r, practice);
    }

    const j = r.judgement;
    const scored = !practice && j.qualified && !!j.cards && j.cards.length > 0;
    // ---- which competition this card is (the one screen shows both: freestyle and skills) ----
    const isSkills = r.mode === 'skills';
    const allot = j.eventTime || EVENT_TIME;
    if (this.scBrand) this.scBrand.textContent = isSkills ? '2-Wheel Skills score' : 'Freestyle score';
    if (this.scLogHead) this.scLogHead.textContent = isSkills ? 'Maneuver log' : 'Move log';
    if (this.scLegend) {
      this.scLegend.textContent = isSkills
        ? `3 judges score the two attempts at the driver's chosen two-wheel maneuver 1–10 on CREATIVITY, SKILL and EXECUTION — an expert judge and the fans score it equally, and a judge's sub-scores are their own weights that add up to their card. The section is TWO ATTEMPTS: it ends when the second one is judged, and a driver who never completes one scores nothing. An attempt is judged only when the trick is OVER — the truck back on all four wheels, upright, settled AND slowed to a stop for ${SKILL_COMPLETE.toFixed(1)} s — so a front-tyre kiss, a bounce, a dip in a spin or a truck still rolling out after a big move never splits a trick in two. After each attempt the truck has to be back on all four wheels and settled for ${SKILL_SETTLE.toFixed(1)} s before the next attempt can count — a bump or a hop coming off the landing is not a second trick. The last attempt is followed by a roll-out beat (up to ${SKILL_GRACE.toFixed(0)} s, or until the truck has come to rest) before the card appears, so the screen never changes while the truck is still moving. Going over the balance point and dropping back onto your wheels is a SAVE, not a fall: only a truck that stays past ~72 deg — stopped there, or over for ${SK.FALL_LONG.toFixed(1)} s — is scored as a miss.`
        : `3 judges score every run 1–10 on air, variety, difficulty, use of the track, saves and the finish; a judge's sub-scores are their own weights and add up to their card. A run must complete ${QUALIFY_TIME} s to score at all, and a big move inside the last ${FINISH_WINDOW} s is the finish the judges reward.`;
    }

    // ---- judge cards: each judge's sub-scores, summing exactly to their /10 ----
    const judgesEl = $('scJudges');
    if (judgesEl) {
      judgesEl.innerHTML = '';
      if (scored) {
        for (const c of j.cards) judgesEl.appendChild(judgeCardEl(c));
      } else if (!practice) {
        const d = el('div', 'mjEmpty');
        d.id = 'scNoScore';
        d.textContent = isSkills
          ? `No score — ${j.noScore || 'no attempt was completed'}.`
          : `No score — ${j.noScore || 'the run did not qualify'}. A truck has to complete ${QUALIFY_TIME} s to be judged (Monster Jam 2020+ rule).`;
        judgesEl.appendChild(d);
      }
    }

    // ---- the verdict: total /30, the split, the fan line, the qualified badge ----
    const totalEl = $('scTotal');
    if (totalEl) {
      if (practice) {
        totalEl.classList.add('empty');
        totalEl.textContent = 'PRACTICE';
      } else if (!j.qualified) {
        totalEl.classList.add('empty');
        totalEl.textContent = '0.0';
      } else {
        totalEl.classList.remove('empty');
        totalEl.innerHTML = `${j.total.toFixed(1)} <span>/ 30</span>`;
      }
    }
    if (this.scSplit) {
      this.scSplit.textContent = scored
        ? `JUDGE 1 ${j.judges[0].toFixed(1)} · JUDGE 2 ${j.judges[1].toFixed(1)} · JUDGE 3 ${j.judges[2].toFixed(1)}`
        : '';
    }
    const fan = $('scFan');
    if (fan) {
      fan.textContent = scored ? `Fan vote (JudgesZone): ${j.fan.toFixed(1)} / 10` : '';
    }
    if (this.scBadge) {
      this.scBadge.classList.remove('ok', 'no');
      if (practice) {
        this.scBadge.textContent = '';
        this.scBadge.style.display = 'none';
      } else {
        this.scBadge.style.display = '';
        this.scBadge.classList.add(j.qualified ? 'ok' : 'no');
        if (isSkills) {
          const hits = r.skills ? r.skills.hits : 0;
          const used = r.skills ? r.skills.attemptsUsed : 0;
          const label = r.skills && r.skills.attempts.length
            ? r.skills.attempts.map((a) => maneuverName(a.kind)).join(' then ')
            : 'two-wheel';
          this.scBadge.textContent = j.qualified
            ? `${hits} of ${SKILL_ATTEMPTS} landed · ${label}`
            : `No score · ${used} of ${SKILL_ATTEMPTS} attempts, none landed`;
        } else {
          this.scBadge.textContent = j.qualified
            ? `Qualified · ${r.stats.clockUsed.toFixed(0)} s of ${Math.round(allot / 60)}:${String(Math.round(allot % 60)).padStart(2, '0')}`
            : `Not qualified · under ${QUALIFY_TIME} s`;
        }
      }
    }

    // ---- how the judges saw it: the six criteria, with the numbers that produced them ----
    const br = $('scBreak');
    if (br) {
      br.innerHTML = '';
      if (!practice) {
        const head = el('div', 'mjHead');
        head.id = 'scBreakHead';
        head.appendChild(el('span', undefined, 'How the judges saw it'));
        head.appendChild(el('span', undefined, j.qualified ? `cleanliness ${(j.clean * 100).toFixed(0)}%` : ''));
        br.appendChild(head);
        for (const b of j.breakdown) {
          const row = el('div', 'brow');
          const hd = el('div', 'hd');
          hd.appendChild(el('b', undefined, b.label));
          // pts is 0-10 (the judges' scale); the percentage is what the row is really saying
          hd.appendChild(el('span', 'pts', `${Math.round(b.pts * 10)}%`));
          row.appendChild(hd);
          row.appendChild(el('div', 'det', stripPct(b.detail)));
          br.appendChild(row);
        }
      }
    }

    // ---- the move log: every recognised move, its value and when it landed ----
    if (this.scMovesEl && this.scMovePts) {
      const moves: MoveRecord[] = (j.moves && j.moves.length ? j.moves : r.stats.moves) || [];
      this.scMovesEl.innerHTML = '';
      this.scMovePts.textContent = moves.length
        ? (isSkills
          ? `${moves.length} attempt${moves.length === 1 ? '' : 's'} · ${Math.round(j.movePts || r.stats.movePts)} pts`
          : `${moves.length} moves · ${Math.round(j.movePts || r.stats.movePts)} pts`)
        : '';
      if (!moves.length) {
        this.scMovesEl.appendChild(el('div', 'mjEmpty', isSkills
          ? 'No attempt landed — nothing the judges could score.'
          : 'Nothing the judges could score — no air, no obstacles, no rotations.'));
      } else {
        for (const m of moves) this.scMovesEl.appendChild(moveRowEl(m));
      }
    }

    const next = $('scNext');
    if (next) next.textContent = isLast ? 'FINISH EVENT' : 'NEXT DRIVER';
  }

  hideScorecard() {
    $('scorecard')?.classList.add('hidden');
    document.body.classList.remove('mj-scorecard');
  }

  setCountdown(v: number) {
    const cd = $('countdown');
    if (!cd) return;
    if (v <= 0) { cd.textContent = ''; cd.classList.remove('show'); return; }
    const n = Math.ceil(v);
    cd.textContent = n > 0 ? String(n) : 'GO';
    cd.classList.add('show');
  }

  /**
   * Update the CHASSIS panel: four suspension-travel bars (0..34 in, green → red),
   * a contact dot per wheel, the articulation readout, and the STUCK / BOTTOM flags.
   * Safe to call every frame; callers may pass partial/garbage arrays.
   */
  setChassis(r: ChassisReadout) {
    if (!this.chCached) {
      for (let i = 0; i < 4; i++) {
        this.chBars[i] = $('chBar' + i);
        this.chDots[i] = $('chDot' + i);
      }
      this.chArt = $('chArt');
      this.chStuck = $('chStuck');
      this.chBottom = $('chBottom');
      this.chCached = true;
    }

    for (let i = 0; i < 4; i++) {
      const raw = Number(r && r.travelIn ? r.travelIn[i] : 0);
      const frac = clamp01(Number.isFinite(raw) ? raw / CHASSIS_TRAVEL_MAX_IN : 0);
      const bar = this.chBars[i];
      if (bar) {
        // Painted full width and squeezed (composited) — a width write invalidates layout on
        // every HUD tick. Same range as the old width: scaleX(0) empty, scaleX(1) fills the track.
        bar.style.transform = 'scaleX(' + frac.toFixed(3) + ')';
        bar.style.background = travelColor(frac);
        bar.style.boxShadow = frac > 0.92 ? '0 0 8px rgba(255,59,48,.85)' : '';
      }
      const dot = this.chDots[i];
      if (dot) dot.classList.toggle('on', !!(r && r.contacts && r.contacts[i]));
    }

    if (this.chArt) {
      const a = Number(r ? r.articulationIn : 0);
      this.chArt.textContent = `art ${(Number.isFinite(a) ? a : 0).toFixed(1)} in`;
    }

    if (this.chStuck) this.chStuck.classList.toggle('on', !!(r && r.stuck));

    const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    const bo = Number(r ? r.bottomOut : 0);
    if (Number.isFinite(bo) && bo > 0) this.chBottomUntil = now + CHASSIS_BOTTOM_HOLD_MS;
    if (this.chBottom) this.chBottom.classList.toggle('on', now < this.chBottomUntil);
  }

  /**
   * Mechanical-damage schematic (src/damage.ts): ONE small top-down truck whose parts are coloured
   * by their own state — green healthy, yellow worn, amber critical, red failed — plus a legend of
   * what is actually broken and, once the 4-link is bent, an arrow showing which way it pulls.
   * The TIE RODS are binary in the model (intact or snapped, no wear amount), so they only ever
   * read green or RED and their rows say `TIE ROD L SNAPPED` instead of a percentage.
   * Collapsed and dim while every subsystem is healthy (class `.hot` off); prominent the moment
   * something is worn. Safe to call every HUD tick with a partial object: it writes only what
   * changed, and nothing at all while nothing has changed.
   */
  setDamage(d: {
    enabled?: boolean; worst?: number; stages?: number[];
    link?: number; linkStage?: number; linkSide?: number;
  }) {
    if (!this.dmgCached) {
      this.dmgEl = $('dmg');
      this.dmgListEl = $('dmgList');
      this.dmgTipEl = $('dmgTip');
      // order = the model's pip order (engine, trans, ring, rear, FL, FR, BL, BR, tie L, tie R) + link
      const ids = ['dmEng', 'dmTrans', 'dmRing', 'dmRear', 'dmW0', 'dmW1', 'dmW2', 'dmW3', 'dmTieL', 'dmTieR', 'dmLink'];
      this.dmgNames = ['ENGINE', 'TRANS', 'RING', 'REAR', 'WHEEL FL', 'WHEEL FR', 'WHEEL BL', 'WHEEL BR', 'TIE ROD L', 'TIE ROD R', '4-LINK'];
      this.dmgParts = [];
      for (const id of ids) {
        const el = $(id);
        this.dmgParts.push(el as HTMLElement);
        if (el) {
          const nm = this.dmgNames[this.dmgParts.length - 1];
          const idx = this.dmgParts.length - 1;
          // hover (desktop) shows the label; a tap (touch) shows it for a moment and clears it
          el.addEventListener('pointerover', () => this.dmgTip(nm, idx));
          el.addEventListener('pointerout', () => this.dmgTip('', -1));
          el.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            this.dmgTip(nm, idx);
            if (this.dmgTipTimer) clearTimeout(this.dmgTipTimer);
            this.dmgTipTimer = window.setTimeout(() => this.dmgTip('', -1), 1800);
          });
        }
      }
      this.dmgLastStage = new Array(this.dmgParts.length).fill(-1);
      this.dmgWear = new Array(this.dmgParts.length).fill(0);
      this.dmgCached = true;
    }

    const stages = (d && d.stages) || [];
    const pips = (d as { pips?: number[] } | undefined)?.pips || [];
    const worst = Number(d && d.worst) || 0;
    const enabled = !!(d && d.enabled);
    const n = this.dmgParts.length;

    // ---- per-part colour classes (worn / crit / fail) ----
    for (let i = 0; i < n; i++) {
      const isLink = i === n - 1;
      const st = isLink ? (d && d.linkStage) | 0 : (stages[i] | 0);
      const v = enabled ? st : 0;
      // exact wear, kept for the hover / tap label
      this.dmgWear[i] = enabled ? (isLink ? (Number(d && d.link) || 0) : (Number(pips[i]) || 0)) : 0;
      if (v === this.dmgLastStage[i]) continue;
      this.dmgLastStage[i] = v;
      const el = this.dmgParts[i];
      if (!el) continue;
      el.classList.toggle('worn', v === 1);
      el.classList.toggle('crit', v === 2);
      el.classList.toggle('fail', v === 3);
    }

    // ---- collapsed while healthy, prominent once anything is worn ----
    const hot = enabled && worst >= 0.30;
    if (hot !== this.dmgHot && this.dmgEl) {
      this.dmgHot = hot;
      this.dmgEl.classList.toggle('hot', hot);
    }

    // ---- the 4-link pull arrow: shown once the link is BENT, pointing the way it pulls ----
    const bent = !enabled || (Number(d && d.link) || 0) < 1
      ? ''
      : ((Number(d && d.linkSide) || 0) > 0 ? 'l' : 'r');
    if (bent !== this.dmgBent && this.dmgEl) {
      this.dmgBent = bent;
      this.dmgEl.classList.toggle('bent-l', bent === 'l');
      this.dmgEl.classList.toggle('bent-r', bent === 'r');
    }

    // ---- legend: only the parts that are actually hurt, worst first ----
    let html = '';
    if (hot) {
      const rows: Array<{ i: number; w: number; s: number }> = [];
      for (let i = 0; i < n; i++) {
        const w = this.dmgWear[i] || 0;
        const s = i === n - 1 ? ((d && d.linkStage) as number) | 0 : (stages[i] | 0);
        if (w >= 0.30) rows.push({ i, w, s });
      }
      rows.sort((a, b) => b.w - a.w);
      const show = rows.slice(0, 4);
      html = show.map((r) => {
        let nm = this.dmgNames[r.i];
        // The tie rods are BINARY in the model: a row only exists once one has SNAPPED, and it
        // says so rather than printing a percentage there is no such thing as.
        if (r.i === 8 || r.i === 9) return `<div class="s3">${nm} SNAPPED</div>`;
        // once the 4-link is BENT its row also says which way it pulls (the arrow in the
        // schematic points the same way): ← = left, → = right
        if (r.i === n - 1 && r.s >= 3) nm += bent === 'l' ? ' \u2190' : bent === 'r' ? ' \u2192' : '';
        return `<div class="s${r.s}">${nm} ${Math.round(Math.min(1, r.w) * 100)}%</div>`;
      }).join('');
      if (rows.length > show.length) html += `<div class="s${rows[show.length].s}">+${rows.length - show.length} MORE</div>`;
    }
    if (html !== this.dmgListHtml && this.dmgListEl) {
      this.dmgListHtml = html;
      this.dmgListEl.innerHTML = html;
    }

    const info = html !== '' || !!this.dmgTipEl?.textContent;
    if (info !== this.dmgInfo && this.dmgEl) {
      this.dmgInfo = info;
      this.dmgEl.classList.toggle('info', info);
    }
  }

  /** The little hover / tap label: part name + its wear, in `#dmgTip`. */
  private dmgTip(name: string, idx: number) {
    if (this.dmgTipTimer) { clearTimeout(this.dmgTipTimer); this.dmgTipTimer = 0; }
    const tip = this.dmgTipEl;
    if (!tip) return;
    // Tie rods are binary (see src/damage.ts): they read SNAPPED or OK, never a percentage.
    const tie = idx === 8 || idx === 9;
    const text = idx >= 0 && name
      ? (tie ? `${name} ${(this.dmgWear[idx] || 0) >= 1 ? 'SNAPPED' : 'OK'}`
             : `${name} ${Math.round(Math.min(1, this.dmgWear[idx] || 0) * 100)}%`)
      : '';
    if (tip.textContent !== text) tip.textContent = text;
    const on = text !== '' || this.dmgListHtml !== '';
    if (on !== this.dmgInfo && this.dmgEl) {
      this.dmgInfo = on;
      this.dmgEl.classList.toggle('info', on);
    }
    this.dmgEl?.classList.toggle('tip', text !== '');
  }

  renderLeaderboard() {
    const list = $('lbList');
    if (!list) return;
    const entries = loadLeaderboard();
    list.innerHTML = entries.length
      ? entries.map((e) => `<li><span>${e.name}</span><b>${e.total.toFixed(1)}</b></li>`).join('')
      : `<li class="empty">no scores yet — run a freestyle</li>`;
    // the collapsed RECORDS row on the menu: the top score + how many there are, or the empty
    // state, so the leaderboard is readable without opening it (progressive disclosure)
    const sum = $('recSum');
    if (sum) {
      const top = entries[0];
      sum.textContent = top
        ? `${top.name} ${top.total.toFixed(1)}${entries.length > 1 ? ` · ${entries.length} scores` : ''}`
        : 'No scores yet';
    }
  }
}

/** One judge's card: persona, the /10, and the six weighted sub-scores behind it. */
function judgeCardEl(c: JudgeCard): HTMLElement {
  const card = el('div', 'jcard');
  card.dataset.judge = String(c.judge);
  card.dataset.score = c.score.toFixed(1);
  const top = el('div', 'mjTop');
  top.appendChild(el('div', 'jl', `JUDGE ${c.judge}`));
  top.appendChild(el('div', 'mjPersona', c.persona));
  top.appendChild(el('div', 'jn', c.score.toFixed(1)));
  card.appendChild(top);
  const grid = el('div', 'mjCrit');
  for (const k of c.criteria) {
    const row = el('div', 'mjC');
    row.dataset.key = k.key;
    row.dataset.pts = k.pts.toFixed(1);
    row.dataset.max = k.max.toFixed(1);
    row.appendChild(el('span', 'k', k.label));
    const v = el('span', 'v', k.pts.toFixed(1));
    v.appendChild(el('i', undefined, `/${k.max.toFixed(1)}`));
    row.appendChild(v);
    grid.appendChild(row);
  }
  card.appendChild(grid);
  return card;
}

/** One line of the move log: when, what, how much, and the physics that earned it. */
function moveRowEl(m: MoveRecord): HTMLElement {
  const row = el('div', 'mjMove' + (m.pts >= 26 ? ' hi' : ''));
  row.dataset.id = m.id;
  row.dataset.pts = String(m.pts);
  row.appendChild(el('span', 't', clockText(m.t)));
  const n = el('span', 'n', m.name);
  if (m.detail) n.appendChild(el('em', undefined, m.detail));
  row.appendChild(n);
  row.appendChild(el('span', 'p', `+${m.pts}`));
  return row;
}

export function bindGameUi(game: Game, ui: Ui) { return { game, ui }; }
