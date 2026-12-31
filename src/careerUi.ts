/**
 * src/careerUi.ts — CAREER MODE: every screen of a season.
 *
 * Self-contained like src/netplayUi.ts: it injects its own <style> (`mjCareerCss`) and its own
 * overlay (`#mjCareer`, z-index 57 — above the multiplayer lobby 56, below the garage 60), so
 * index.html only carries the menu's CAREER button. The engine (`src/career.ts`) is the single
 * source of truth: this file renders what the engine says and never keeps a second copy of the
 * standings, the points or the calendar.
 *
 * The screens, in the order the player walks them:
 *
 *   home        no career saved yet: team name + blank body + CONFIRM, plus the HOW IT WORKS
 *               affordance that opens the briefing
 *   briefing    HOW IT WORKS: how career mode works and what the end goal is. Readable from the
 *               home screen before START A CAREER, shown once right after the first CONFIRM (a
 *               fresh career), and re-readable from the hub (`? HOW IT WORKS`). Every number it
 *               prints comes off the engine (`rules()`, `TIERS`, `qualificationLine()`), so the
 *               copy cannot drift from the build
 *   intro       the drawn calendar: "Season 1 — Arena Series, 8 events, WF cutoff top 4"
 *   hub         between events: points, position, the qualification line, the standings table,
 *               the calendar, the titles, NEXT EVENT (or WORLD FINALS / SEASON OVER)
 *   board       the 3-day board of the running event (9 competitions, their state)
 *   comp        a competition: the running order with the player's slot highlighted, THE SCORE TO
 *               BEAT, then the run through `hooks.runCompetition`
 *   reveal      the trucks after the player come in ONE AT A TIME (engine `revealsAfterYourRun`)
 *               with the live position + points, a SKIP to fast-forward
 *   compResult  your score, finishing position, points, the whole competition table, the day board
 *   eventResult the overall Event Champion, the event points table, titles, 'CONTINUE'
 *   wf          qualified for the World Finals (16-truck field) -> GO TO WORLD FINALS
 *   seasonEnd   final standings, the qualification result, the team offers (ACCEPT / STAY
 *               INDEPENDENT), promotion / relegation copy, NEXT SEASON
 *   copy        CAREER COPY between two devices (src/careerSync.ts): SEND A COPY publishes this
 *               device's career as a RETAINED broker message under `mj/career/<CODE>` and shows the
 *               code to read out; RECEIVE CODE looks a code up and shows a SUMMARY (team, season,
 *               tier, points, events, titles) before anything happens; only "REPLACE THIS DEVICE'S
 *               CAREER" writes the save (`localStorage['mj-career-v1']` + the engine's own
 *               `load()`) and the UI lands on the copied career. The SOURCE device's career is
 *               never touched: sending is a pure read + one publish. The two controls sit on the
 *               home screen, the hub and the running event's board, so a career can be copied at
 *               any point of a season — mid-event included.
 *
 * Rules the screens keep (they are the engine's, spelled out in src/career.ts):
 *   - no restart of an event or a competition, ever;
 *   - no preview: the calendar shows a venue NAME, the board shows no track and no AI score
 *     until the player has run;
 *   - career damage is always on (`careerDamageForced`), and a run's `damage[]` goes to
 *     `reportDamage()` so the engine rules on it.
 *
 * ---------------------------------------------------------------------------------------------
 * THE WIRING CONTRACT (`CareerHooks`, implemented by main.ts / racing.ts)
 * ---------------------------------------------------------------------------------------------
 *   runCompetition(kind, ctx): Promise<CareerRunResult>
 *     kind  'skills' | 'racing' | 'freestyle'
 *     ctx   { day, round?, trackId, trackName, playerPos, field }
 *             day       1..3 of the event
 *             round     1-based bracket round for 'racing' (undefined for skills / freestyle)
 *             trackId   the id the engine resolved (`trackFor(kind)` / `comp.track`)
 *             trackName the EVENT / venue name ("Allegheny …"), for the HUD (a display string —
 *                       the level's own name is the wiring's to look up from `trackId`)
 *             playerPos 1-based: the player's slot in the running order (skills / freestyle) or
 *                       in the bracket seeds (racing)
 *             field     trucks in the field
 *     result { score?, won?, timeMs?, damage?, dnf?, note? }
 *             score  0..30 for skills / freestyle (ignored for racing)
 *             won    racing: did the player win that heat
 *             timeMs racing: the player's heat time in ms (ties inside a position band)
 *             damage failed subsystem names from src/damage.ts -> `reportDamage()`
 *             dnf    true = no score (DNS / DNF / broke) -> `submitScore(null)`
 *             note   free text shown on the result card
 *     The overlay HIDES itself for the duration of the promise (the game owns the screen) and
 *     re-opens when it resolves.
 *   loadTrack(trackId, trackName): called when an event opens (the engine's `tracks.skills`
 *     id, i.e. the first competition of day 1). May be sync or async; errors are swallowed.
 *   onClose(): the overlay closed (BACK / CLOSE / Escape).
 *
 * `createCareerUi(hooks)` returns `{ open, close, isOpen, refresh }` and also binds the menu's
 * `#careerBtn` once, so index.html only has to carry the button.
 *
 * Debug handle: `window.__CAREER_UI` (the api, plus `screen()` and `contract` for probes).
 */
import * as C from './career';
import * as SY from './careerSync';
import { venueBest } from './game';
import type {
  BracketView, CalendarEvent, CareerTier, CompetitionKind, CompetitionResult, CompetitionRow,
  CompetitionView, EventSummary, Offer, Reveal, SeasonView, StandingRow, TitleRecord,
} from './career';

const STYLE_ID = 'mjCareerCss';
const OVERLAY_ID = 'mjCareer';
/** The Tuning panel's edge tab (`src/tuningUi.ts` TUNING_TAB_ID): hidden while the career is open. */
const TAB_ID = 'mj-tune-tab';
/** sessionStorage: the player closed the career overlay himself in this tab (main.ts reads it at
 *  boot so his exit is not undone by the next reload — his career event may still be in the save). */
const CLOSED_KEY = 'mj-career-closed-v1';
/** How long one revealed competitor takes to land on the board after the player's run. */
const REVEAL_MS = 700;

// ----------------------------------------------------------------------------------- hooks ----

export interface CareerRunCtx {
  day: number;
  round?: number;
  trackId: string;
  trackName: string;
  playerPos: number;
  field: number;
}

export interface CareerRunResult {
  /** 0..30 card for skills / freestyle. null / undefined = no score. */
  score?: number | null;
  /** Racing: did the player win his heat. */
  won?: boolean;
  /** Racing: the player's heat time in ms. */
  timeMs?: number;
  /** Failed subsystem names from src/damage.ts -> reportDamage(). */
  damage?: string[];
  /** No score: DNS / DNF / broke -> submitScore(null). */
  dnf?: boolean;
  note?: string;
}

export interface CareerHooks {
  runCompetition(kind: CompetitionKind, ctx: CareerRunCtx): Promise<CareerRunResult>;
  loadTrack(trackId: string, trackName: string): Promise<void> | void;
  onClose(): void;
  /**
   * The career overlay just took the screen (CLOSE / BACK / Escape reverses it through
   * `onClose`). main.ts puts the single-player menu away: the career overlay is the screen while
   * it is open — the menu behind it is a door out of career mode (and a 1 % ghost through the
   * overlay's near-opaque backdrop). Optional: a host without a menu can ignore it.
   */
  onOpen?(): void;
}

export interface CareerUiApi {
  open(): void;
  close(): void;
  isOpen(): boolean;
  refresh(): void;
}

type ScreenName =
  | 'home' | 'briefing' | 'intro' | 'hub' | 'board' | 'comp' | 'reveal' | 'compResult'
  | 'eventResult' | 'wf' | 'seasonEnd' | 'copy';

/** A screen's scrolling body (`b`) and its pinned action strip (`f`). */
interface ScreenOut { b: string; f: string; }

// ----------------------------------------------------------------------------------- style ----

function css(): string {
  return `
#${OVERLAY_ID} { position: fixed; inset: 0; z-index: 57; display: flex; align-items: stretch; justify-content: center;
  padding: calc(10px + var(--safe-t)) calc(10px + var(--safe-r)) calc(10px + var(--safe-b)) calc(10px + var(--safe-l));
  background: radial-gradient(1000px 620px at 72% 8%, rgba(255,196,0,.10), transparent 60%),
              radial-gradient(900px 620px at 14% 94%, rgba(255,60,120,.10), transparent 62%),
              linear-gradient(180deg, rgba(7,9,13,.975), rgba(3,4,8,.992)); }
#${OVERLAY_ID}.hidden { display: none; }
#${OVERLAY_ID} .cCard { width: min(560px, 100%); margin: auto; display: flex; flex-direction: column; gap: 9px;
  min-height: 0; max-height: 100%; }
#${OVERLAY_ID} .cHead { display: flex; align-items: flex-end; justify-content: space-between; gap: 10px; }
#${OVERLAY_ID} .cBrand { font-size: 10px; letter-spacing: 4px; opacity: .55; text-transform: uppercase; }
#${OVERLAY_ID} h1 { font-size: clamp(20px, 5.6vw, 28px); margin: 2px 0 0; letter-spacing: 1px; }
#${OVERLAY_ID} .cBody { display: flex; flex-direction: column; gap: 9px; min-height: 0; overflow-y: auto;
  -webkit-overflow-scrolling: touch; overscroll-behavior: contain; padding-bottom: 2px; }
#${OVERLAY_ID} .cBtn { flex: 1 1 auto; min-height: 46px; padding: 12px 14px; border-radius: 12px; cursor: pointer;
  border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.08); color: #fff; font: inherit;
  font-size: 13px; font-weight: 800; letter-spacing: 1.5px; text-transform: uppercase; }
#${OVERLAY_ID} .cBtn:active { transform: translateY(1px); }
#${OVERLAY_ID} .cBtn.primary { border-color: transparent; background: linear-gradient(90deg,#00c2ff,#2a6bff); color: #04121a; }
#${OVERLAY_ID} .cBtn.gold { border-color: transparent; background: linear-gradient(90deg,#ffd400,#ff8a00); color: #14110a; }
#${OVERLAY_ID} .cBtn.ghost { flex: 0 0 auto; min-height: 44px; padding: 9px 12px; font-size: 11px; opacity: .82; }
#${OVERLAY_ID} .cBtn.small { min-height: 44px; padding: 9px 10px; font-size: 11px; letter-spacing: 1.1px; }
#${OVERLAY_ID} .cBtn[disabled] { opacity: .4; cursor: default; }
#${OVERLAY_ID} .cRow { display: flex; gap: 8px; flex-wrap: wrap; }
/* ---- text ---- */
#${OVERLAY_ID} .cNote { font-size: 12px; line-height: 1.5; opacity: .82; }
#${OVERLAY_ID} .cNote b { color: #ffd400; }
#${OVERLAY_ID} .cHint { font-size: 11px; opacity: .55; letter-spacing: .4px; }
#${OVERLAY_ID} .cLabel { font-size: 10px; letter-spacing: 2.6px; text-transform: uppercase; opacity: .58; margin-top: 3px; }
#${OVERLAY_ID} .cBig { font-size: clamp(17px, 4.6vw, 22px); font-weight: 900; letter-spacing: 1px; line-height: 1.15; }
#${OVERLAY_ID} .cSub { font-size: 11px; letter-spacing: 1.4px; opacity: .62; text-transform: uppercase; }
#${OVERLAY_ID} .cLine { font-size: 12.5px; line-height: 1.5; padding: 9px 11px; border-radius: 10px;
  background: rgba(0,194,255,.09); border: 1px solid rgba(0,194,255,.34); color: #b6ecff; }
#${OVERLAY_ID} .cLine.warn { background: rgba(255,212,0,.09); border-color: rgba(255,212,0,.34); color: #ffe680; }
#${OVERLAY_ID} .cLine.bad { background: rgba(255,69,58,.1); border-color: rgba(255,69,58,.38); color: #ff8f88; }
#${OVERLAY_ID} .cBanner { font-size: 12.5px; font-weight: 800; line-height: 1.45; padding: 9px 11px; border-radius: 10px;
  letter-spacing: .3px; background: rgba(255,69,58,.12); border: 1px solid rgba(255,69,58,.45); color: #ff9a92; }
#${OVERLAY_ID} .cBanner.info { background: rgba(255,255,255,.06); border-color: rgba(255,255,255,.18); color: #fff;
  font-weight: 700; }
#${OVERLAY_ID} .cChamp { text-align: center; font-size: clamp(21px, 6.4vw, 30px); font-weight: 900; letter-spacing: 1.5px;
  color: #ffd400; text-shadow: 0 0 26px rgba(255,212,0,.42); line-height: 1.1; }
#${OVERLAY_ID} .cChamp span { display: block; font-size: 11px; letter-spacing: 2.4px; color: #fff; opacity: .74;
  text-shadow: none; font-weight: 700; margin-top: 4px; }
/* ---- the new-career form ---- */
#${OVERLAY_ID} .cInput { width: 100%; min-height: 52px; padding: 11px 12px; border-radius: 12px; min-width: 0;
  font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 22px; font-weight: 900; letter-spacing: 3px;
  text-transform: uppercase; background: rgba(255,255,255,.07); color: #fff; border: 1px solid rgba(255,255,255,.25); }
#${OVERLAY_ID} .cInput:focus { outline: none; border-color: rgba(255,212,0,.7); background: rgba(255,212,0,.06); }
#${OVERLAY_ID} .cCards { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 8px; }
#${OVERLAY_ID} .cBodyCard { display: flex; align-items: center; gap: 9px; min-height: 62px; padding: 9px 10px;
  border-radius: 12px; cursor: pointer; text-align: left; font: inherit; color: #fff; min-width: 0;
  border: 1px solid rgba(255,255,255,.18); background: rgba(255,255,255,.05); }
#${OVERLAY_ID} .cBodyCard.on { border-color: rgba(255,212,0,.75); background: rgba(255,212,0,.12); }
#${OVERLAY_ID} .cSwatch { flex: none; width: 26px; height: 40px; border-radius: 6px; border: 1px solid rgba(0,0,0,.45);
  box-shadow: inset 0 0 0 1px rgba(255,255,255,.16); }
#${OVERLAY_ID} .cBodyTxt { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
#${OVERLAY_ID} .cBodyTxt b { font-size: 12px; letter-spacing: 1.2px; }
#${OVERLAY_ID} .cBodyTxt span { font-size: 10px; opacity: .6; line-height: 1.2; overflow: hidden;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
/* ---- the stat strip ---- */
#${OVERLAY_ID} .cStat { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 7px; }
#${OVERLAY_ID} .cStat > div { min-width: 0; padding: 8px 6px; border-radius: 10px; text-align: center;
  background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.12); }
#${OVERLAY_ID} .cStat span { display: block; font-size: 8.5px; letter-spacing: 1.4px; opacity: .58; text-transform: uppercase;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${OVERLAY_ID} .cStat b { display: block; font-size: 17px; font-weight: 900; font-variant-numeric: tabular-nums;
  line-height: 1.25; }
#${OVERLAY_ID} .cStat b.gold { color: #ffd400; }
/* ---- tables ---- */
#${OVERLAY_ID} .cTable { display: flex; flex-direction: column; gap: 2px; }
#${OVERLAY_ID} .cTr { display: grid; grid-template-columns: 20px minmax(0,1fr) 34px 40px; gap: 6px; align-items: center;
  padding: 5px 6px; border-radius: 8px; font-size: 12px; }
#${OVERLAY_ID} .cTr.th { font-size: 8.5px; letter-spacing: 1.5px; opacity: .5; text-transform: uppercase; padding-bottom: 2px; }
#${OVERLAY_ID} .cTr.me { background: rgba(255,212,0,.13); border: 1px solid rgba(255,212,0,.45); }
#${OVERLAY_ID} .cTr .rk { font-weight: 900; opacity: .72; font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .cTr .who { min-width: 0; display: flex; flex-direction: column; line-height: 1.22; }
#${OVERLAY_ID} .cTr .who b { font-size: 12px; font-weight: 700; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; }
#${OVERLAY_ID} .cTr .who span { font-size: 9.5px; opacity: .55; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; }
#${OVERLAY_ID} .cTr .pt { text-align: right; font-weight: 900; font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .cTr .gb { text-align: right; font-size: 11px; opacity: .62; font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .cTr5 { grid-template-columns: 20px minmax(0,1fr) 32px 38px 34px 34px; }
#${OVERLAY_ID} .cTr4 { grid-template-columns: 20px minmax(0,1fr) 40px 48px; }
#${OVERLAY_ID} .cTr3 { grid-template-columns: 22px minmax(0,1fr) 46px; }
#${OVERLAY_ID} .cCal { display: grid; grid-template-columns: 22px minmax(0,1fr) auto; gap: 7px; align-items: center;
  padding: 6px; border-radius: 8px; font-size: 12px; }
#${OVERLAY_ID} .cCal.done { opacity: .48; }
#${OVERLAY_ID} .cCal.next { background: rgba(255,212,0,.1); border: 1px solid rgba(255,212,0,.36); }
#${OVERLAY_ID} .cCal .who { min-width: 0; display: flex; flex-direction: column; line-height: 1.22; }
#${OVERLAY_ID} .cCal .who b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; }
#${OVERLAY_ID} .cCal .who span { font-size: 9.5px; opacity: .55; }
#${OVERLAY_ID} .cTag { font-size: 8.5px; font-weight: 800; letter-spacing: 1.3px; padding: 3px 7px; border-radius: 999px;
  text-transform: uppercase; white-space: nowrap; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.2); }
#${OVERLAY_ID} .cTag.next { background: rgba(255,212,0,.16); border-color: rgba(255,212,0,.55); color: #ffe680; }
#${OVERLAY_ID} .cTag.now { background: rgba(0,194,255,.16); border-color: rgba(0,194,255,.5); color: #9be8ff; }
#${OVERLAY_ID} .cTag.ok { background: rgba(52,199,89,.14); border-color: rgba(52,199,89,.45); color: #6de08c; }
#${OVERLAY_ID} .cTag.no { background: rgba(255,69,58,.13); border-color: rgba(255,69,58,.45); color: #ff8f88; }
/* ---- the 3-day board ---- */
#${OVERLAY_ID} .cDays { display: grid; grid-template-columns: minmax(0,1fr); gap: 8px; }
#${OVERLAY_ID} .cDay { display: flex; flex-direction: column; gap: 5px; padding: 9px; border-radius: 12px;
  background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.12); min-width: 0; }
#${OVERLAY_ID} .cDay.now { border-color: rgba(0,194,255,.45); background: rgba(0,194,255,.07); }
#${OVERLAY_ID} .cDay.fin { opacity: .68; }
#${OVERLAY_ID} .cDayHead { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
#${OVERLAY_ID} .cDayHead b { font-size: 11px; letter-spacing: 2px; }
#${OVERLAY_ID} .cDayHead span { font-size: 9px; letter-spacing: 1px; opacity: .55; }
#${OVERLAY_ID} .cCell { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 6px; align-items: center;
  padding: 5px 6px; border-radius: 8px; background: rgba(255,255,255,.04); font-size: 11.5px; }
#${OVERLAY_ID} .cCell .k { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; letter-spacing: .4px; }
#${OVERLAY_ID} .cCell .v { font-size: 10.5px; font-variant-numeric: tabular-nums; opacity: .8; white-space: nowrap; }
#${OVERLAY_ID} .cCell .v.done { color: #ffd400; font-weight: 800; opacity: 1; }
#${OVERLAY_ID} .cCell .v.next { color: #9be8ff; font-weight: 800; opacity: 1; }
#${OVERLAY_ID} .cCell .v.out { color: #ff8f88; font-weight: 700; opacity: 1; }
#${OVERLAY_ID} .cCell.on { background: rgba(0,194,255,.1); border: 1px solid rgba(0,194,255,.35); }
/* ---- running order ---- */
#${OVERLAY_ID} .cOrder { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
#${OVERLAY_ID} .cRun { display: grid; grid-template-columns: 20px minmax(0,1fr) auto; gap: 7px; align-items: center;
  padding: 6px 7px; border-radius: 9px; font-size: 12px; background: rgba(255,255,255,.035);
  border: 1px solid transparent; }
#${OVERLAY_ID} .cRun .slot { font-size: 10px; opacity: .5; font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .cRun .who { min-width: 0; display: flex; flex-direction: column; line-height: 1.2; }
#${OVERLAY_ID} .cRun .who b { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#${OVERLAY_ID} .cRun .who span { font-size: 9.5px; opacity: .55; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; }
#${OVERLAY_ID} .cRun .sc { font-size: 13px; font-weight: 900; font-variant-numeric: tabular-nums; white-space: nowrap; }
#${OVERLAY_ID} .cRun .sc.tbd { font-size: 10px; font-weight: 700; letter-spacing: 1.2px; opacity: .5; }
#${OVERLAY_ID} .cRun.me { background: rgba(255,212,0,.14); border-color: rgba(255,212,0,.55); }
#${OVERLAY_ID} .cRun.me .sc { color: #ffd400; }
#${OVERLAY_ID} .cRun.ran { opacity: .82; }
#${OVERLAY_ID} .cRun.fresh { animation: mjCareerIn .28s ease-out; }
@keyframes mjCareerIn { from { opacity: 0; transform: translateY(-5px) scale(.985); } to { opacity: 1; transform: none; } }
#${OVERLAY_ID} .cBeat { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; padding: 9px 11px;
  border-radius: 12px; background: rgba(255,212,0,.1); border: 1px solid rgba(255,212,0,.42); }
#${OVERLAY_ID} .cBeat .k { font-size: 9px; letter-spacing: 2px; opacity: .72; text-transform: uppercase; }
#${OVERLAY_ID} .cBeat .n { font-size: 24px; font-weight: 900; color: #ffd400; font-variant-numeric: tabular-nums;
  line-height: 1; }
#${OVERLAY_ID} .cBeat .d { font-size: 11px; opacity: .78; min-width: 0; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; flex: 1 1 80px; }
/* ---- the result cards ---- */
#${OVERLAY_ID} .cRes { display: flex; align-items: flex-end; gap: 12px; padding: 10px 12px; border-radius: 12px;
  background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.14); flex-wrap: wrap; }
#${OVERLAY_ID} .cRes .big { font-size: clamp(28px, 8vw, 40px); font-weight: 900; line-height: 1; color: #ffd400;
  font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .cRes .big span { font-size: 13px; opacity: .6; font-weight: 700; color: #fff; margin-left: 3px; }
#${OVERLAY_ID} .cRes .meta { flex: 1 1 120px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
#${OVERLAY_ID} .cRes .meta b { font-size: 14px; letter-spacing: .6px; }
#${OVERLAY_ID} .cRes .meta span { font-size: 11px; opacity: .68; line-height: 1.35; }
#${OVERLAY_ID} .cVs { display: grid; grid-template-columns: minmax(0,1fr) auto minmax(0,1fr); gap: 8px;
  align-items: center; }
#${OVERLAY_ID} .cVsSide { min-width: 0; padding: 10px 8px; border-radius: 12px; text-align: center;
  background: rgba(255,255,255,.05); border: 1px solid rgba(255,255,255,.14); }
#${OVERLAY_ID} .cVsSide.me { border-color: rgba(255,212,0,.55); background: rgba(255,212,0,.1); }
#${OVERLAY_ID} .cVsSide .who { font-size: 11px; font-weight: 800; letter-spacing: .6px; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
#${OVERLAY_ID} .cVsSide .tr { font-size: 9.5px; opacity: .6; margin-top: 2px; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
#${OVERLAY_ID} .cVsMid { font-size: 11px; font-weight: 900; letter-spacing: 2px; opacity: .6; }
#${OVERLAY_ID} .cChips { display: flex; flex-wrap: wrap; gap: 6px; }
#${OVERLAY_ID} .cChip { font-size: 10px; font-weight: 800; letter-spacing: .8px; padding: 5px 9px; border-radius: 999px;
  background: rgba(255,212,0,.13); border: 1px solid rgba(255,212,0,.42); color: #ffe680; }
#${OVERLAY_ID} .cOffer { display: flex; flex-direction: column; gap: 6px; padding: 10px; border-radius: 12px;
  background: linear-gradient(120deg, rgba(0,194,255,.1), rgba(123,44,255,.08)); border: 1px solid rgba(0,194,255,.4); }
#${OVERLAY_ID} .cOffer .t { font-size: 14px; font-weight: 900; letter-spacing: .8px; }
#${OVERLAY_ID} .cOffer .s { font-size: 11px; opacity: .74; line-height: 1.4; }
#${OVERLAY_ID} .cFoot { flex: none; display: flex; flex-direction: column; gap: 6px; padding-top: 8px;
  border-top: 1px solid rgba(255,255,255,.08); }
#${OVERLAY_ID} .cFootRow { display: flex; gap: 8px; flex-wrap: wrap; }
#${OVERLAY_ID} .cWipe { border-color: rgba(255,69,58,.4); color: #ff8f88; }
/* ---- CAREER COPY between devices (src/careerSync.ts) ---- */
#${OVERLAY_ID} .cCodeRow { display: flex; gap: 8px; align-items: stretch; }
#${OVERLAY_ID} .cCodeIn { flex: 1 1 auto; min-width: 0; min-height: 46px; padding: 9px 10px; font-size: 18px;
  letter-spacing: 2px; }
#${OVERLAY_ID} .cCodeRow .cBtn { flex: 0 0 auto; min-height: 46px; padding: 9px 12px; }
#${OVERLAY_ID} .cCode { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: clamp(26px, 8.4vw, 38px);
  font-weight: 900; letter-spacing: 6px; text-align: center; padding: 12px 8px; border-radius: 14px;
  color: #ffd400; background: rgba(255,212,0,.09); border: 1px solid rgba(255,212,0,.45);
  user-select: all; -webkit-user-select: all; overflow-wrap: anywhere; line-height: 1.1; }
#${OVERLAY_ID} .cKV { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 5px 10px; align-items: baseline; }
#${OVERLAY_ID} .cKV span { font-size: 9.5px; letter-spacing: 1.6px; text-transform: uppercase; opacity: .55;
  white-space: nowrap; }
#${OVERLAY_ID} .cKV b { font-size: 13px; font-weight: 800; overflow-wrap: anywhere; }
/* ---- HOW IT WORKS: the briefing ---- */
#${OVERLAY_ID} .cHow { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 56px;
  padding: 10px 12px; border-radius: 12px; cursor: pointer; text-align: left; font: inherit; color: #fff;
  min-width: 0; border: 1px solid rgba(0,194,255,.42);
  background: linear-gradient(120deg, rgba(0,194,255,.13), rgba(255,255,255,.03)); }
#${OVERLAY_ID} .cHow:active { transform: translateY(1px); }
#${OVERLAY_ID} .cHowTxt { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 3px; }
#${OVERLAY_ID} .cHowK { font-size: 12px; font-weight: 900; letter-spacing: 2px; text-transform: uppercase;
  color: #9be8ff; line-height: 1.15; }
#${OVERLAY_ID} .cHowS { font-size: 11px; line-height: 1.4; color: rgba(255,255,255,.82); }
#${OVERLAY_ID} .cHowA { flex: none; font-size: 11px; font-weight: 900; letter-spacing: 1.4px; opacity: .9; }
#${OVERLAY_ID} .cBriefs { display: flex; flex-direction: column; gap: 8px; }
#${OVERLAY_ID} .cBrief { display: flex; flex-direction: column; gap: 5px; padding: 10px 11px; border-radius: 12px;
  background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.13); min-width: 0; }
#${OVERLAY_ID} .cBrief.goal { background: linear-gradient(120deg, rgba(255,212,0,.11), rgba(255,255,255,.03));
  border-color: rgba(255,212,0,.42); }
#${OVERLAY_ID} .cBriefK { font-size: 11.5px; font-weight: 900; letter-spacing: 2.1px; text-transform: uppercase;
  color: #ffd400; line-height: 1.2; }
#${OVERLAY_ID} .cBriefP { margin: 0; font-size: 13px; line-height: 1.5; color: rgba(255,255,255,.92); }
#${OVERLAY_ID} .cBriefP b { font-weight: 800; color: #fff; }
#${OVERLAY_ID} .cBriefU { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
#${OVERLAY_ID} .cBriefU li { position: relative; padding-left: 12px; font-size: 13px; line-height: 1.5;
  color: rgba(255,255,255,.9); }
#${OVERLAY_ID} .cBriefU li::before { content: ''; position: absolute; left: 2px; top: 8px; width: 4px; height: 4px;
  border-radius: 1px; background: rgba(255,212,0,.8); }
#${OVERLAY_ID} .cBriefU li b { font-weight: 800; color: #fff; letter-spacing: .3px; }
#${OVERLAY_ID} .cScale { display: flex; flex-direction: column; gap: 4px; }
#${OVERLAY_ID} .cScale > div { display: flex; flex-direction: column; gap: 1px; padding: 5px 8px; border-radius: 8px;
  background: rgba(255,255,255,.05); min-width: 0; }
#${OVERLAY_ID} .cScale span { font-size: 11px; letter-spacing: 1.1px; text-transform: uppercase;
  color: rgba(255,255,255,.7); }
#${OVERLAY_ID} .cScale b { font-size: 12px; font-weight: 800; font-variant-numeric: tabular-nums; color: #ffd400;
  overflow-wrap: anywhere; }
#${OVERLAY_ID} .cBriefFoot { font-size: 11px; line-height: 1.45; color: rgba(255,255,255,.62); letter-spacing: .3px;
  padding-bottom: 4px; }
#${OVERLAY_ID} .cLede { padding-left: 9px; border-left: 2px solid rgba(255,212,0,.55); font-size: 12.5px;
  line-height: 1.5; opacity: .88; }
#${OVERLAY_ID} .cBriefP, #${OVERLAY_ID} .cBriefU li, #${OVERLAY_ID} .cLede { text-wrap: pretty; }
/* the Tuning edge tab (z 118, tuningUi) sits over the right edge of every career screen: the
   briefing keeps its text column clear of it so no line is ever read through the tab */
#${OVERLAY_ID}[data-screen="briefing"] .cBody { padding-right: 22px; }
/* …and while the career overlay is OPEN the tab steps aside completely (body.mj-career-open is set
   by show() below, cleared on close): at z 118 it sat over the career home's team-name field and
   clipped the right-hand columns of the hub's standings and calendar. It is the tuning panel's own
   affordance and comes straight back on the menu — and while the panel itself is open it is hidden
   by its own CSS anyway, so a CLOSE straight from Tune cannot leave it on top of a career screen. */
body.mj-career-open #${TAB_ID} { display: none; }

@media (min-width: 620px) {
  #${OVERLAY_ID} .cDays { grid-template-columns: repeat(3, minmax(0,1fr)); }
}
@media (orientation: landscape) and (max-height: 560px) {
  #${OVERLAY_ID} { padding: calc(6px + var(--safe-t)) calc(10px + var(--safe-r)) calc(6px + var(--safe-b)) calc(10px + var(--safe-l)); }
  #${OVERLAY_ID} h1 { font-size: 18px; }
  #${OVERLAY_ID} .cBrand { display: none; }
  #${OVERLAY_ID} .cBtn { min-height: 44px; padding: 9px 12px; }
  #${OVERLAY_ID} .cCard { gap: 6px; }
  #${OVERLAY_ID} .cBody { gap: 6px; }
  #${OVERLAY_ID} .cStat b { font-size: 15px; }
  #${OVERLAY_ID} .cRes .big { font-size: 28px; }
  #${OVERLAY_ID} .cChamp { font-size: 20px; }
  #${OVERLAY_ID} .cCode { font-size: 22px; letter-spacing: 4px; padding: 8px 6px; }
}
`;
}

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = css();
  document.head.appendChild(s);
}

// --------------------------------------------------------------------------------- helpers ----

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
));

/** A throw from the engine (no career, an event already running, …) must never blank the UI. */
function safe<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

const KIND_LABEL: Record<CompetitionKind, string> = {
  skills: '2-WHEEL SKILLS', racing: 'RACING', freestyle: 'FREESTYLE',
};

const ORD = ['st', 'nd', 'rd'];
/** 1st / 2nd / 3rd / 4th … (11th-13th take the plain 'th'). */
function ord(n: number): string {
  const v = Math.round(n);
  const t = v % 100;
  if (t >= 11 && t <= 13) return `${v}th`;
  return `${v}${ORD[(v % 10) - 1] || 'th'}`;
}

const one = (n: number | null | undefined) => (n == null || !isFinite(n) ? '—' : n.toFixed(1));
const gapText = (g: number) => (g > 0 ? `-${g}` : '—');

/** The plain body's display name (the engine stores the id only until a team signs him). */
function bodyName(bodyId: string): string {
  const b = (C.START_BODIES || []).find((x) => x.id === bodyId);
  return b ? b.name : 'Plain Body';
}

/** The swatch colour of each start body — the shells are all grey, so the picker tells them apart. */
function bodySwatch(id: string): string {
  switch (id) {
    case 'gravediggerlegend': return 'linear-gradient(160deg,#9aa3ad,#5d646d)';
    case 'sonuvadigger': return 'linear-gradient(160deg,#b9a184,#6d5a44)';
    case 'peterbilt': return 'linear-gradient(160deg,#8f9bb3,#4b5468)';
    case 'knucklehead': return 'linear-gradient(160deg,#a8a29a,#5f5b55)';
    default: return 'linear-gradient(160deg,#9aa3ad,#5d646d)';
  }
}

function tierLabel(tier: CareerTier | string): string {
  const t = (C.TIERS as Record<string, { label: string }>)[tier];
  return t ? t.label : String(tier || '');
}

/** "Matt Cody (Grave Digger)" — the player has no truck name until he signs with a team. */
function whoText(driver: string, truckName: string, isPlayer: boolean, teamName: string): string {
  if (isPlayer) return teamName || driver;
  return truckName ? `${driver} (${truckName})` : driver;
}

// -------------------------------------------------------------------------------- the UI ----

export function createCareerUi(hooks: CareerHooks): CareerUiApi & {
  screen(): string; contract: Record<string, unknown>;
} {
  if (typeof document === 'undefined') {
    return {
      open() {}, close() {}, isOpen: () => false, refresh() {},
      screen: () => 'none', contract: {},
    };
  }
  ensureStyle();

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.className = 'hidden';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Career mode');
  overlay.innerHTML = `
    <div class="cCard">
      <div class="cHead">
        <div>
          <div class="cBrand">Monster Jam · career</div>
          <h1 id="cTitle">CAREER</h1>
        </div>
        <button id="cClose" class="cBtn ghost" type="button" data-act="close">CLOSE</button>
      </div>
      <div class="cBody" id="cBody"></div>
      <div class="cFoot" id="cFoot"></div>
    </div>`;
  document.body.appendChild(overlay);

  const bodyEl = () => document.getElementById('cBody');
  const footEl = () => document.getElementById('cFoot');
  const titleEl = () => document.getElementById('cTitle');

  // ---- screen state (the engine holds everything else) ----
  let screen: ScreenName | null = null;
  let open = false;
  let busy = false;                 // a hook promise is in flight (the overlay is hidden)
  let revealTimer = 0;
  let confirmWipe = false;
  let banner: { text: string; kind: 'info' | 'bad' } | null = null;

  // ---- CAREER COPY between devices (src/careerSync.ts): SEND A COPY / RECEIVE CODE ----
  // `copy` is the whole state of the copy flow; while it is set the overlay shows the copy screen
  // (one screen, four faces: sending the code, looking a code up, the summary to confirm, and a
  // failure). Nothing about the player's career is touched until `copyReplace()` runs, and that
  // only ever writes THIS device.
  let copy: CopyUi | null = null;
  let copyTick = 0;
  let sendSession: SY.SendSession | null = null;
  let recvDraft = '';

  interface CopyUi {
    mode: 'send' | 'lookup' | 'summary' | 'fail';
    /** The 6-char code this screen is about ('' when the player never got that far). */
    code: string;
    msg: string;
    /** send: the summary of THIS device's career; summary: of the career coming in. */
    summary?: SY.CopySummary;
    bytes?: number;
    /** The save text to install (summary mode only — nothing is written before the CONFIRM). */
    save?: string;
    broker?: string;
    ms?: number;
    at?: number;
  }

  // the HOW IT WORKS briefing: where it returns to ('home' = the start-a-career screen, 'intro' =
  // the first-run interstitial right after the first CONFIRM, 'hub' = re-read from the hub)
  let briefBack: ScreenName = 'home';

  /** Per-career "already read the briefing" note: `${seed}:${createdAt}` of each career seen. */
  const BRIEF_SEEN_KEY = 'mj-career-briefed-v1';

  // the new-career form
  let teamDraft = 'INDEPENDENT';
  let bodyDraft: string = (C.START_BODIES && C.START_BODIES[0]) ? String(C.START_BODIES[0].id) : 'gravediggerlegend';

  // the competition the overlay is currently inside
  let comp: CompetitionView | null = null;
  let lastResult: CompetitionResult | null = null;
  let lastSummary: EventSummary | null = null;
  let lastSeason: { summary: SeasonSummaryLike | null } = { summary: null };
  let lastDamage: { effect: string; note: string; outForEvent: boolean; outDays: number[] } | null = null;
  let runNote = '';

  interface SeasonSummaryLike {
    season: number; tier: string; champion: string;
    player: { rank: number; points: number };
    released: boolean; nextTier: string;
    titlesEarned: TitleRecord[];
    qualification: { line: string; invited: boolean; decided: boolean };
    wf: { invited: boolean; won: boolean; position: number; source: string };
  }

  let reveal: {
    kind: CompetitionKind;
    tier: CareerTier;
    rows: Array<{
      id: string; driver: string; truckName: string; isPlayer: boolean;
      score: number | null; ranBefore: boolean; state: 'ran' | 'you' | 'pending';
    }>;
    yourScore: number | null;
    field: number;
    done: boolean;
  } | null = null;

  // ---- lifecycle ----
  function hasCareer(): boolean {
    return safe(() => C.peek() !== null, false);
  }

  // ---- the briefing's "already read" note (one flag list, keyed per career) ----
  // A fresh career is a fresh `${seed}:${createdAt}` (newCareer draws a new seed), so the first-run
  // briefing shows again for a new career and never again for the one already read.
  function briefFingerprint(): string {
    const st = safe(() => C.state(), null);
    return st ? `${st.seed}:${st.createdAt}` : '';
  }

  function briefAlreadySeen(fp: string): boolean {
    if (!fp) return true;                 // nothing to key off: never nag
    try {
      const raw = localStorage.getItem(BRIEF_SEEN_KEY) || '';
      return raw.split(',').indexOf(fp) >= 0;
    } catch { return true; }              // private mode: no storage, no nagging
  }

  function markBriefSeen(fp: string): void {
    if (!fp) return;
    try {
      const raw = localStorage.getItem(BRIEF_SEEN_KEY) || '';
      const list = raw ? raw.split(',') : [];
      if (list.indexOf(fp) >= 0) return;
      list.push(fp);
      localStorage.setItem(BRIEF_SEEN_KEY, list.slice(-16).join(','));
    } catch { /* private mode: the briefing simply shows again next time */ }
  }

  /** Leave the briefing for whatever it interrupted (home, the drawn calendar, or the hub). */
  function leaveBriefing(): void {
    const back = briefBack;
    briefBack = 'home';
    if (back === 'intro') { go('intro'); return; }
    if (back === 'home') { go('home'); return; }
    go(null);                             // hub, or the running event's board
  }

  function clearRevealTimer(): void {
    if (revealTimer) { clearInterval(revealTimer); revealTimer = 0; }
  }

  /** Close the track picker / garage / multiplayer lobby: they are fixed overlays too. */
  function closeOtherOverlays(): void {
    const w = window as unknown as Record<string, { close?: () => void } | undefined>;
    try { w.__GARAGE?.close?.(); } catch { /* ignore */ }
    try { w.__TRACKS?.close?.(); } catch { /* ignore */ }
    try { w.__NET?.close?.(); } catch { /* ignore */ }
    try { document.getElementById('mjNet')?.classList.add('hidden'); } catch { /* ignore */ }
    try { document.getElementById('mj-track-overlay')?.classList.add('mj-tr-hidden'); } catch { /* ignore */ }
  }

  function show(vis: boolean): void {
    overlay.classList.toggle('hidden', !vis);
    open = vis;
    // body.mj-career-open: the career overlay owns the screen, so the Tuning edge tab (z 118, over
    // the overlay's 57) steps aside — see the CSS rule. It comes back the moment the overlay is
    // closed, which is the only way out of career mode.
    try { document.body.classList.toggle('mj-career-open', vis); } catch { /* ignore */ }
    // The MECHANICAL DAMAGE switch locks while the career owns the screen (src/tuningUi.ts and
    // src/pauseUi.ts both ask careerDamageLocked()): tell them the answer just changed, or the
    // switch keeps whatever it painted last (measured: it stayed 'ON · CAREER' / disabled after
    // the overlay closed and no longer locked a thing).
    try { window.dispatchEvent(new CustomEvent('mj-career-ui', { detail: { open: vis } })); } catch { /* ignore */ }
  }

  /** Remember the player's own exit for the tab: main.ts reads this at boot so a reload does not
   *  undo a CLOSE he already made (his career event may still be in the save, half-run). */
  function setClosedFlag(closed: boolean): void {
    try {
      if (closed) sessionStorage.setItem(CLOSED_KEY, '1');
      else sessionStorage.removeItem(CLOSED_KEY);
    } catch { /* private mode: the boot falls back to re-opening the career, which is the safe way */ }
  }

  function api_open(): void {
    safe(() => C.load(), null);
    closeOtherOverlays();
    setAudioHint(true);
    setClosedFlag(false);              // the career is open: a reload resumes it (see main.ts)
    banner = null;                     // a banner from the last time the overlay was up is stale now
    try { hooks.onOpen?.(); } catch { /* never let the host's menu stop the career opening */ }
    // The briefing is an interstitial, never a trap: re-opening the overlay returns to whatever it
    // interrupted (the first run lands on the drawn calendar, the home/hub links go back).
    if (screen === 'briefing') {
      screen = briefBack === 'intro' ? 'intro' : briefBack === 'home' ? 'home' : null;
      briefBack = 'home';
    }
    show(true);
    render();
  }

  function api_close(): void {
    // Nothing to close: a second CLOSE / an Escape with the overlay already shut must not record an
    // exit the player never made (the closed flag would then survive a reload he did not ask for)
    // and must not raise the single-player menu over whatever is on screen.
    if (!open) return;
    clearRevealTimer();
    busy = false;
    // the copy flow (and its broker sockets) does not outlive the overlay: a half-typed code, a
    // summary nobody confirmed and a retained copy still being re-published all stop here
    stopSend();
    stopCopyTick();
    copy = null;
    setClosedFlag(true);               // the player's own exit: a reload stays on the menu
    setAudioHint(false);
    show(false);
    try { hooks.onClose?.(); } catch { /* never let a callback break the close */ }
  }

  /** The decorative "TAP TO ENABLE SOUND" pill sits at z 9999 over the bottom of the screen: the
   *  career screens own the whole viewport, so it steps aside (and comes back on the way out). */
  function setAudioHint(hide: boolean): void {
    try {
      const hint = document.getElementById('audioTapHint');
      if (hint) hint.style.display = hide ? 'none' : '';
    } catch { /* ignore */ }
  }

  function refresh(): void {
    if (open) render();
  }

  // ---- geometry: what screen is the career on? ----
  function derive(): ScreenName {
    if (!hasCareer()) return 'home';
    return safe(() => (C.progress().eventRunning ? 'board' : 'hub'), 'hub');
  }

  function current(): ScreenName {
    // the copy flow is a screen of its own and exists WITH or WITHOUT a career: a device with no
    // career receives one, a device with a career sends one (or replaces its own with one)
    if (copy) return 'copy';
    // the briefing is the one screen that exists WITH or WITHOUT a career: it is the explanation
    // section that opens the career mode, readable before START A CAREER
    if (!hasCareer()) return screen === 'briefing' ? 'briefing' : 'home';
    if (screen) return screen;
    return derive();
  }

  // =====================================================================================
  // Screens
  // =====================================================================================

  // ---- no career yet: the team name + the blank body ----
  function homeScreen(): ScreenOut {
    const name = teamDraft.trim();
    const ok = name.length >= 2 && name.length <= 14;
    const bodies = C.START_BODIES || [];
    const cards = bodies.map((b, i) => `
      <button class="cBodyCard ${b.id === bodyDraft ? 'on' : ''}" type="button" data-act="pickBody" data-id="${esc(b.id)}"
        aria-pressed="${b.id === bodyDraft ? 'true' : 'false'}">
        <span class="cSwatch" style="background:${bodySwatch(b.id)}"></span>
        <span class="cBodyTxt"><b>PLAIN BODY ${i + 1}</b><span>${esc(b.name)}</span></span>
      </button>`).join('');
    return {
      b: `
      <div class="cBig">START A CAREER</div>
      <div class="cNote">You run your own team. You pick the name, you start in a plain truck with no
        sponsor and no team, and you earn a seat on a real Monster Jam team by beating them.</div>
      <button class="cHow" type="button" data-act="briefing" data-from="home" id="cHowHome"
        aria-label="How career mode works — read the briefing">
        <span class="cHowTxt">
          <span class="cHowK">HOW IT WORKS</span>
          <span class="cHowS">The goal, a season, an event, the points, how you get a ride, damage and the rules. Read this first.</span>
        </span>
        <span class="cHowA">READ ›</span>
      </button>
      <div class="cLabel">TEAM NAME</div>
      <input id="cTeam" class="cInput" type="text" maxlength="14" value="${esc(teamDraft)}" placeholder="INDEPENDENT"
        autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" inputmode="text" />
      <div class="cHint" id="cTeamHint">2–14 characters, uppercase. This is the name on the scoreboard.</div>
      <div class="cLabel">STARTING BODY — a plain shell, no livery</div>
      <div class="cCards" id="cBodies">${cards}</div>
      ${recvRow()}`,
      f: `
      <button class="cBtn gold" type="button" data-act="confirmNew" id="cConfirm" ${ok ? '' : 'disabled'}>
        CONFIRM — START SEASON 1</button>
      <div class="cHint">Once the season is drawn it cannot be restarted — no re-draws, no resets.</div>`,
    };
  }

  // ---- the drawn calendar intro ----
  function introScreen(): ScreenOut {
    const sv = safe(() => C.seasonView(), null);
    if (!sv) return homeScreen();
    const topN = (C.TIERS as Record<string, { qualifyTopN: number }>)[sv.tier]?.qualifyTopN ?? 0;
    const thr = safe(() => (C.rules() as unknown as { qualifyThreshold: Record<string, number> })
      .qualifyThreshold[sv.tier], 0);
    const cal = sv.calendar.map((e: CalendarEvent) => `
      <div class="cCal">
        <span class="rk">${e.index + 1}</span>
        <span class="who"><b>${esc(e.name)}</b><span>${esc(e.city)}</span></span>
        <span class="cTag">3 days</span>
      </div>`).join('');
    return {
      b: `
      <div class="cChamp">SEASON 1<span>${esc(sv.label)}</span></div>
      <div class="cNote">Team <b>${esc(sv.player.teamName)}</b> is entered in the ${esc(sv.label)} —
        ${sv.events} events, 3 days each, 9 competitions per event: 2-Wheel Skills, Racing, Freestyle.</div>
      <div class="cLine">World Finals cutoff: top ${topN} of the standings${thr ? ` or ${thr} points` : ''}.
        Your truck is a ${esc(bodyName(sv.player.bodyId))} with no livery — a blank body.</div>
      <div class="cLabel">THE CALENDAR — drawn for the season</div>
      <div class="cTable">${cal}</div>`,
      f: `<button class="cBtn gold" type="button" data-act="goHub">CONTINUE TO THE HUB</button>`,
    };
  }

  // ---- HOW IT WORKS: the briefing that opens the career section ----
  //
  // Readable from the home screen BEFORE START A CAREER, shown once right after the first CONFIRM
  // (a fresh career), and re-readable from the hub. Every number in the copy is read off the
  // engine — `rules()`, `TIERS`, `qualificationLine()` — so the briefing cannot drift from the
  // build: field sizes, season length, the points ladder, the World Finals cutoff, the release
  // rule and the damage rules are all live values, and where a career is in progress the live
  // qualification line is printed verbatim.

  /** The slice of `rules()` the briefing prints. */
  interface BriefRules {
    points?: Record<string, { field?: number; skills?: number[]; freestyle?: number[]; racing?: number[] }>;
    qualifyThreshold?: Record<string, number>;
    qualifyTopN?: Record<string, number>;
    maxEventPoints?: Record<string, number>;
    compsPerEvent?: number;
    days?: number;
    damage?: { forced?: boolean; fatal?: string[]; minor?: string[] };
  }
  interface BriefTier {
    label?: string; field?: number; events?: number; days?: number;
    compsPerDay?: number; qualifyTopN?: number; releaseAfterOutside?: number; releaseOutsideTop?: number;
  }

  /** Hardware names as the player reads them, keyed by the engine's normalised subsystem names. */
  const SUBSYSTEM_LABEL: Record<string, string> = {
    engine: 'engine', trans: 'transmission', transmission: 'transmission',
    ring: 'ring & pinion', pinion: 'ring & pinion', tie: 'tie rod', 'tie-rod': 'tie rod',
    // U+2011 non-breaking hyphen: "4-link" must never split across two lines
    link: '4\u2011link', '4link': '4\u2011link', rear: 'rear axle', axle: 'rear axle', wheel: 'wheel',
  };

  function briefFacts() {
    const R = safe(() => C.rules() as unknown as BriefRules, {} as BriefRules);
    const T = safe(() => C.TIERS as unknown as Record<string, BriefTier>, {} as Record<string, BriefTier>);
    const arena = T.arena ?? {}, stadium = T.stadium ?? {}, wf = T.worldfinals ?? {};
    const pts = R.points ?? {};
    const days = arena.days ?? R.days ?? 3;
    const perDay = arena.compsPerDay ?? (Array.isArray(C.DAY_COMPS) ? C.DAY_COMPS.length : 3) ?? 3;
    return {
      field: { arena: arena.field ?? 8, stadium: stadium.field ?? 12, wf: wf.field ?? 16 },
      events: { arena: arena.events ?? 8, stadium: stadium.events ?? 8 },
      days, perDay,
      compsPerEvent: R.compsPerEvent ?? C.COMPS_PER_EVENT ?? days * perDay,
      topN: { arena: R.qualifyTopN?.arena ?? arena.qualifyTopN ?? 4, stadium: R.qualifyTopN?.stadium ?? stadium.qualifyTopN ?? 6 },
      cutoff: { arena: R.qualifyThreshold?.arena ?? 0, stadium: R.qualifyThreshold?.stadium ?? 0 },
      maxEvent: R.maxEventPoints?.arena ?? 0,
      release: { after: arena.releaseAfterOutside ?? 3, top: arena.releaseOutsideTop ?? 5 },
      damage: {
        fatal: R.damage?.fatal ?? ['engine', 'trans'],
        minor: R.damage?.minor ?? ['ring', 'tie', 'link', 'rear'],
      },
      pts: { arena: pts.arena ?? {}, stadium: pts.stadium ?? {}, worldfinals: pts.worldfinals ?? {} },
    };
  }

  /** The points ladder as printed: the full row when it is short, "12 down to 1" when it is long. */
  function ladderText(arr: number[] | undefined): string {
    const a = Array.isArray(arr) ? arr : [];
    if (!a.length) return '—';
    return a.length <= 8 ? a.join('·') : `${a[0]} down to ${a[a.length - 1]}`;
  }

  /** "3rd & 4th share 4 points" — built from a points row, so the bracket copy stays true. */
  function sharedPlaces(arr: number[] | undefined): string[] {
    const a = Array.isArray(arr) ? arr : [];
    const byPoints = new Map<number, number[]>();
    a.forEach((v, i) => {
      const g = byPoints.get(v) || [];
      g.push(i + 1);
      byPoints.set(v, g);
    });
    const out: string[] = [];
    byPoints.forEach((places, value) => {
      if (places.length < 2) return;
      if (places.length === 2) { out.push(`${ord(places[0])} & ${ord(places[1])} share ${value}`); return; }
      const last = places[places.length - 1];
      const contiguous = places.every((p, i) => i === 0 || p === places[i - 1] + 1);
      out.push(contiguous
        ? `${ord(places[0])} to ${ord(last)} share ${value}`
        : `${places.map(ord).join(', ')} share ${value}`);
    });
    return out;
  }

  function briefingScreen(): ScreenOut {
    const f = briefFacts();
    const live = hasCareer() ? safe(() => C.qualificationLine(), null) : null;
    const arenaLabel = tierLabel('arena');
    const stadiumLabel = tierLabel('stadium');
    const minors = f.damage.minor.map((k) => SUBSYSTEM_LABEL[k] || k).join(', ');
    const fatals = f.damage.fatal.map((k) => SUBSYSTEM_LABEL[k] || k).join(' or ');
    const bracket = sharedPlaces(f.pts.arena.racing);
    const back = briefBack;
    const backLabel = back === 'intro' ? 'CONTINUE'
      : back === 'home' ? 'BACK — START A CAREER' : 'BACK TO THE HUB';

    const brief = (title: string, inner: string, cls = ''): string =>
      `<div class="cBrief ${cls}"><div class="cBriefK">${esc(title)}</div>${inner}</div>`;
    const ul = (items: string[]): string =>
      `<ul class="cBriefU">${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
    const p = (text: string): string => `<p class="cBriefP">${text}</p>`;

    const goal = brief('THE GOAL', [
      p(`Win the World Finals. That is the end of the line — a field of ${f.field.wf} trucks on its own
         weekend, one champion, and your name on it.`),
      ul([
        `<b>THE LADDER</b> — ${esc(arenaLabel)} first, ${f.field.arena} trucks a night. Then the
         ${esc(stadiumLabel)}, ${f.field.stadium} trucks. Then the World Finals, ${f.field.wf} trucks.`,
        `<b>UP THE LADDER</b> — qualify for the World Finals out of the ${esc(arenaLabel)} and next
         season you race stadiums. Qualify there and you stay. Miss the cut and you are back in the
         arenas.`,
        `<b>THE DEFENDING BERTH</b> — win the World Finals and next season you are in the Finals
         whatever the series says. It is a one-season pass: win it again to keep it. Lose it and the
         berth is gone.`,
      ]),
    ].join(''), 'goal');

    const season = brief('A SEASON', ul([
      `<b>${f.events.arena} EVENTS</b> in the ${esc(arenaLabel)} and ${f.events.stadium} in the
       ${esc(stadiumLabel)} — and the World Finals is one more weekend, if you earn the invite.`,
      `<b>DRAWN ONCE, THEN FIXED</b> — the calendar is randomised the moment the season starts and
       it cannot be re-drawn. You read a venue name and nothing else: no track, no rivals' scores
       until you have run.`,
      `<b>EVERYONE STARTS ON ZERO</b> — points reset every season, and the fields and the calendar
       are drawn again.`,
    ]));

    const event = brief('AN EVENT', ul([
      `<b>${f.days} DAYS, ${f.perDay} COMPETITIONS A DAY</b> — 2-WHEEL SKILLS, RACING and FREESTYLE,
       the same order every day. ${f.compsPerEvent} competitions in one event.`,
      `<b>ALL NINE COUNT</b> — every point goes to the Event Champion (most points over the weekend)
       and to your season total.`,
      f.maxEvent ? `<b>${f.maxEvent} IS A PERFECT WEEKEND</b> — win all ${f.compsPerEvent} and that
       is the most one truck can score.` : '',
    ].filter(Boolean)));

    const points = brief('POINTS & STANDINGS', [
      `<div class="cScale">
         <div><span>${esc(arenaLabel)} — 2-WHEEL SKILLS &amp; FREESTYLE</span><b>${esc(ladderText(f.pts.arena.skills))}</b></div>
         <div><span>${esc(arenaLabel)} — RACING (BRACKET)</span><b>${esc(ladderText(f.pts.arena.racing))}</b></div>
         <div><span>${esc(stadiumLabel)} — ALL THREE</span><b>${esc(ladderText(f.pts.stadium.skills))}</b></div>
         <div><span>World Finals — all three</span><b>${esc(ladderText(f.pts.worldfinals.skills))}</b></div>
       </div>`,
      ul([
        `<b>THE REAL MONSTER JAM SCALE</b>, by finishing position — first place is the first number.`,
        bracket.length ? `<b>RACING PAYS A BRACKET</b> — ${esc(bracket.join('; '))}.` : '',
        `<b>ONE TABLE, ORDERED BY TOTAL</b> — the standings are the season's points, nothing else.
         Most points at the end of the ${esc(arenaLabel)} is the series champion.`,
        `<b>THE WORLD FINALS CUT</b> — top ${f.topN.arena} of the ${esc(arenaLabel)} standings
         <b>or</b> ${f.cutoff.arena} points; top ${f.topN.stadium} of the ${esc(stadiumLabel)}
         <b>or</b> ${f.cutoff.stadium} points.`,
      ].filter(Boolean)),
    ].join(''));

    const ride = brief('GETTING A RIDE', ul([
      `<b>YOU START WITH NOTHING</b> — a blank body: a plain shell with no livery, no sponsor and no
       team, racing under a team name you choose.`,
      `<b>OFFERS ARRIVE AT SEASON END</b> — ACCEPT takes the truck, the name and the seat;
       STAY INDEPENDENT turns every one of them down and keeps what you have.`,
      `<b>RESULTS EARN THEM</b> — make the World Finals and the doors open; win it and the top seats
       do. A bad season earns nothing.`,
      `<b>THE LEASH</b> — on a named truck, <b>${f.release.after} straight events outside the top
       ${f.release.top}</b> and the team releases you: back to a blank body, and one tier down.`,
    ]));

    const truck = brief('THE TRUCK', [
      p(`<b>Career damage is always on</b> — there is no toggle, and no clean-run setting.`),
      ul([
        `<b>ONE MINOR FAILURE</b> — ${esc(minors)} — is repaired before the next competition and
         costs you nothing.`,
        `<b>${esc(fatals.toUpperCase())}</b> — you are out for the rest of the event: everything left
         that weekend is scored last, with no score.`,
        `<b>A LOST WHEEL, or two failed subsystems at once</b> — you sit out the next day, all
         ${f.perDay} competitions of it.`,
        `<b>BETWEEN EVENTS EVERYTHING IS FIXED</b> — every weekend starts with a clean truck.`,
      ]),
    ].join(''));

    const rules = brief('THE RULES', ul([
      `<b>NO RESTARTS</b> — not an event, not a competition. Once it is run, it is run.`,
      `<b>NO PRACTICE</b> — there is no un-scored pass at the venue. What you run is what counts.`,
      `<b>NO PREVIEW</b> — you do not see the venue or the track until you get there.`,
      `<b>NO SCORE = LAST</b> — a run that posts nothing (DNS, DNF, broke) is placed behind every
       scored truck and takes last-place points.`,
      `<b>NO UNDO</b> — the season cannot be re-drawn once it is drawn. Tune → Settings →
       ERASE CAREER DATA wipes the career if you want a clean sheet.`,
    ]));

    return {
      b: `
      <div class="cNote cLede">You run your own team through a Monster Jam season — one venue at a
        time, nothing handed to you, no restarts. Read this once and you know exactly what the game
        will hold you to.</div>
      <div class="cBriefs">
        ${goal}
        ${season}
        ${event}
        ${points}
        ${live ? `<div class="cLine">${esc(live.line)}</div>` : ''}
        ${ride}
        ${truck}
        ${rules}
      </div>
      <div class="cBriefFoot">Read it again any time — the hub has a HOW IT WORKS button.</div>`,
      f: `<button class="cBtn gold" type="button" data-act="briefDone" id="cBriefDone">${esc(backLabel)}</button>`,
    };
  }

  // ---- between events ----
  function standingsTable(rows: StandingRow[], teamName: string): string {
    const head = `<div class="cTr cTr4 th"><span class="rk">#</span><span class="who">DRIVER</span>
      <span class="pt">PTS</span><span class="gb">BEHIND</span></div>`;
    const body = rows.map((r) => `
      <div class="cTr cTr4 ${r.isPlayer ? 'me' : ''}">
        <span class="rk">${r.rank}</span>
        <span class="who"><b>${esc(r.isPlayer ? (teamName || r.driver) : r.driver)}</b>
          <span>${esc(r.isPlayer ? (r.truckName || bodyName(safe(() => C.playerView().bodyId, ''))) : r.truckName)}</span></span>
        <span class="pt">${r.points}</span>
        <span class="gb">${gapText(r.gap)}</span>
      </div>`).join('');
    return `<div class="cTable">${head}${body}</div>`;
  }

  function calendarList(sv: SeasonView): string {
    const evDone = sv.eventIndex;
    const rows = sv.calendar.map((e: CalendarEvent) => {
      const done = e.index < evDone;
      const next = e.index === evDone;
      const tag = done ? '<span class="cTag ok">DONE</span>'
        : next ? '<span class="cTag next">NEXT</span>' : '<span class="cTag">—</span>';
      return `
        <div class="cCal ${done ? 'done' : next ? 'next' : ''}">
          <span class="rk">${e.index + 1}</span>
          <span class="who"><b>${esc(e.name)}</b><span>${esc(e.city)}</span></span>
          ${tag}
        </div>`;
    }).join('');
    return `<div class="cTable">${rows}</div>`;
  }

  function titlesStrip(recs: TitleRecord[], emptyText: string): string {
    if (!recs.length) return `<div class="cHint">${esc(emptyText)}</div>`;
    return `<div class="cChips">${recs.map((t) => `<span class="cChip" title="${esc(t.blurb)}">${esc(t.label)}${
      t.count > 1 ? ` ×${t.count}` : ''}</span>`).join('')}</div>`;
  }

  // =====================================================================================
  // CAREER COPY between devices — the SEND / RECEIVE controls and the copy screen
  // =====================================================================================
  //
  // The engine side lives in src/careerSync.ts (code, retained broker message, envelope, install).
  // Here it is only the screens: a RECEIVE CODE row on the home screen (a device with no career
  // yet), on the hub, and on the board of an event that is under way (a career can be copied from
  // ANY point of it — an event in progress is one of the cases, so the control has to be reachable
  // while the board owns the screen), a SEND A COPY button beside it, and one copy screen with
  // four faces — the code being sent, a code being looked up, the summary the player CONFIRMS, and
  // a plain-spoken failure.
  //
  // The rules the screens keep:
  //   - SENDING never changes anything on this device. The control says so and the copy screen
  //     says so again: nothing is deleted, cleared or marked as sent, and the same career can be
  //     sent again for a fresh code.
  //   - RECEIVING shows the summary FIRST and replaces nothing until the player taps
  //     "REPLACE THIS DEVICE'S CAREER" — and that button is about THIS device, never the other one.
  //   - a code that is wrong, expired or empty says so in words the player can act on.

  /** "Team · season 3 · Arena Series · 42 pts" — the one-line identity of a career in a copy. */
  function copyIdentity(sm: SY.CopySummary): string {
    return `${sm.teamName} · season ${sm.season} · ${sm.tierLabel} · ${sm.points} pts`;
  }

  /** How long ago a copy was sent, in words a phone screen can hold. */
  function ageText(ms: number): string {
    if (!(ms > 0) || ms < 45000) return 'just now';
    const m = Math.round(ms / 60000);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    return `${h} h ago`;
  }

  /** The RECEIVE CODE row: a 46 px input + a 46 px button (the whole row is one tap target each). */
  function recvRow(): string {
    const ok = SY.normCodeInput(recvDraft).length === SY.SYNC_CODE_LEN;
    return `
      <div class="cLabel">${esc(SY.RECEIVE_TITLE)}</div>
      <div class="cHint">${esc(SY.RECEIVE_HINT)}</div>
      <div class="cCodeRow">
        <input id="cRecvCode" class="cInput cCodeIn" type="text" inputmode="text" maxlength="9"
          value="${esc(recvDraft)}" placeholder="MJ-XXXXXX" autocapitalize="characters"
          autocomplete="off" autocorrect="off" spellcheck="false"
          aria-label="Career copy code from your other device" />
        <button class="cBtn ${ok ? 'primary' : ''}" type="button" data-act="recvLookup" id="cRecvGo"
          ${ok ? '' : 'disabled'}>${esc(SY.RECEIVE_LABEL)}</button>
      </div>`;
  }

  /** The SEND A COPY control — on the hub and on a running event's board (never without a career). */
  function sendBlock(): string {
    return `
      <div class="cLabel">COPY TO ANOTHER DEVICE</div>
      <div class="cHint">${esc(SY.SEND_HINT)}</div>
      <button class="cBtn" type="button" data-act="sendCopy" id="cSendCopy">${esc(SY.SEND_LABEL)}</button>`;
  }

  /** The status line of the copy screen, repainted in place every second while it is up. */
  function copyStatusText(): string {
    const c = copy;
    if (!c) return '';
    if (c.mode === 'send') {
      const s = sendSession;
      if (!s) return 'The copy link is closed.';
      if (s.taken()) return 'Your other device has taken the copy — this code is used up.';
      if (s.acks() > 0) return 'The copy is on the brokers — your other device can enter the code now.';
      if (s.brokers() > 0) return 'Handing the copy to the brokers…';
      return 'Connecting to the brokers…';
    }
    if (c.mode === 'lookup') {
      const s = c.at ? Math.round((Date.now() - c.at) / 1000) : 0;
      return `Asking the brokers for the copy… ${s}s`;
    }
    return '';
  }

  function repaintCopy(): void {
    const el = document.getElementById('cCopyStatus');
    if (el && copy) el.textContent = copyStatusText();
  }

  function startCopyTick(): void {
    if (copyTick) return;
    copyTick = window.setInterval(() => repaintCopy(), 1000);
  }

  function stopCopyTick(): void {
    if (copyTick) { clearInterval(copyTick); copyTick = 0; }
  }

  function stopSend(): void {
    if (sendSession) {
      try { sendSession.stop(); } catch { /* already closed */ }
      sendSession = null;
    }
  }

  function copyScreen(): ScreenOut {
    const c = copy;
    if (!c) return hasCareer() ? hubScreen() : homeScreen();

    if (c.mode === 'send') {
      const sm = c.summary;
      return {
        b: `
        <div class="cBig">${esc(SY.SEND_LABEL)}</div>
        ${sm ? `<div class="cNote">Sending a copy of <b>${esc(sm.teamName)}</b> — season ${sm.season} ·
          ${esc(sm.tierLabel)} · ${sm.points} pts · ${sm.titles} title${sm.titles === 1 ? '' : 's'} ·
          ${sm.eventsPlayed} of ${sm.eventsTotal} events run.</div>` : ''}
        <div class="cLabel">COPY CODE — TYPE THIS ON YOUR OTHER DEVICE</div>
        <div class="cCode" id="cCopyCode">${esc(SY.displayCode(c.code))}</div>
        <div class="cHint">On the other device: CAREER → RECEIVE CODE → type this code. It works for
          24 hours, and your other device can enter it more than once while it lasts.</div>
        <div class="cLine" id="cCopyStatus">${esc(copyStatusText())}</div>
        <div class="cLine">This device keeps its career — nothing here is deleted, reset or marked as
          sent. You can send the same career again for a fresh code whenever you like.</div>
        <div class="cHint">${Math.max(1, Math.round((c.bytes || 0) / 1024))} kB of career data on two public
          brokers: anything that knows the code can read it, nothing else on the brokers can.</div>`,
        f: `<button class="cBtn gold" type="button" data-act="copyDone" id="cCopyDone">DONE</button>`,
      };
    }

    if (c.mode === 'lookup') {
      return {
        b: `
        <div class="cBig">LOOKING FOR ${esc(SY.displayCode(c.code))}</div>
        <div class="cHint">Asking the brokers for the copy the other device sent. Nothing has been
          changed on this device.</div>
        <div class="cLine" id="cCopyStatus">${esc(copyStatusText())}</div>`,
        f: `<button class="cBtn" type="button" data-act="copyCancel" id="cCopyCancel">CANCEL</button>`,
      };
    }

    if (c.mode === 'summary') {
      const sm = c.summary as SY.CopySummary;
      // what is on THIS device right now (it is the only career a replace can lose)
      const here = safe(() => {
        const raw = SY.readSave();
        return raw ? SY.summarizeSave(raw) : null;
      }, null);
      const hereLine = here
        ? `What is on this device now — <b>${esc(here.teamName)}</b>, season ${here.season}, ${here.points} pts,
           ${here.eventsPlayed} of ${here.eventsTotal} events — will be gone.`
        : 'This device has no career of its own yet, so nothing is lost.';
      const titles = sm.titleLabels.length ? ` · ${esc(sm.titleLabels.join(', '))}` : '';
      return {
        b: `
        <div class="cBig">CAREER FOUND — ${esc(SY.displayCode(c.code))}</div>
        <div class="cKV" id="cCopySummary">
          <span>TEAM</span><b>${esc(sm.teamName)}</b>
          <span>SEASON</span><b>${sm.season} · ${esc(sm.tierLabel)}</b>
          <span>TRUCK</span><b>${esc(sm.truckLine)}</b>
          <span>POINTS</span><b>${sm.points}</b>
          <span>EVENTS</span><b>${sm.eventsPlayed} of ${sm.eventsTotal} run${sm.inEvent
            ? ` · event ${sm.eventsPlayed + 1} is under way${sm.inCompetition ? ', a competition is open' : ''}` : ''}</b>
          <span>TITLES</span><b>${sm.titles}${titles}</b>
          <span>SEASONS DONE</span><b>${sm.seasonsDone}</b>
          <span>SENT</span><b>${esc(ageText(sm.ageMs))} · ${Math.max(1, Math.round((sm.bytes || 0) / 1024))} kB</b>
        </div>
        <div class="cLine warn">This ${esc(SY.REPLACE_NOTE)}. ${hereLine}</div>
        <div class="cHint">Nothing is written until you confirm. Your other device is not touched by
          this — sending a copy never changes the device it came from.</div>`,
        f: `
        <button class="cBtn gold" type="button" data-act="copyReplace" id="cCopyReplace">${esc(SY.REPLACE_LABEL)}</button>
        <button class="cBtn ghost" type="button" data-act="copyCancel" id="cCopyCancel">${esc(SY.REPLACE_BACK)}</button>`,
      };
    }

    // fail
    return {
      b: `
      <div class="cBig">${c.code ? `NO COPY FOR ${esc(SY.displayCode(c.code))}` : 'NO COPY'}</div>
      <div class="cLine bad" id="cCopyFail">${esc(c.msg)}</div>
      <div class="cHint">A copy code comes from the other device's career screen: ${esc(SY.SEND_LABEL)}.
        Nothing on this device has been changed.</div>`,
      f: `<button class="cBtn gold" type="button" data-act="copyCancel" id="cCopyCancel">BACK</button>`,
    };
  }

  // ---- the copy actions ----

  /** SEND A COPY: publish this device's career (retained, both brokers) and show the code. */
  function startSendCopy(): void {
    stopSend();
    const start = safe(() => SY.startSend(() => repaintCopy()), null);
    if (!start || !start.session) {
      copy = { mode: 'fail', code: '', msg: (start && start.error) || 'the copy could not be sent from this device' };
      startCopyTick();
      render();
      return;
    }
    sendSession = start.session;
    const sm = safe(() => {
      const raw = SY.readSave();
      return raw ? SY.summarizeSave(raw) : null;
    }, null);
    copy = {
      mode: 'send', code: sendSession.code, msg: '', bytes: sendSession.bytes,
      summary: sm || undefined, at: Date.now(),
    };
    startCopyTick();
    render();
  }

  /** RECEIVE CODE: look the code up on the brokers, then show what is on it (writes nothing). */
  async function recvLookup(): Promise<void> {
    const inp = document.getElementById('cRecvCode') as HTMLInputElement | null;
    if (inp) recvDraft = inp.value;
    const code = SY.normCodeInput(recvDraft);
    recvDraft = code;
    if (code.length !== SY.SYNC_CODE_LEN) {
      copy = {
        mode: 'fail', code: '',
        msg: `a copy code is ${SY.SYNC_CODE_LEN} letters and numbers — check the code on the other device`,
      };
      startCopyTick();
      render();
      return;
    }
    if (copy && copy.mode === 'lookup') return;        // one lookup at a time
    copy = { mode: 'lookup', code, msg: '', at: Date.now() };
    startCopyTick();
    render();
    const out = await SY.fetchCopy(code, { onState: () => repaintCopy() });
    // the player may have cancelled (or closed the overlay) while the brokers were being asked
    if (!open || !copy || copy.mode !== 'lookup' || copy.code !== code) return;
    if (out && out.ok && out.summary && out.envelope) {
      copy = {
        mode: 'summary', code, msg: '', summary: out.summary, save: out.envelope.save,
        bytes: out.envelope.bytes, broker: out.broker || '', ms: out.ms || 0, at: Date.now(),
      };
      render();
      return;
    }
    copy = { mode: 'fail', code, msg: (out && out.message) || 'no career found for that code', at: Date.now() };
    render();
  }

  /**
   * REPLACE THIS DEVICE'S CAREER — the only write in the whole copy feature, and it writes THIS
   * device only. The save goes in through the engine's own footer (src/careerSync.installSave:
   * schema check, localStorage, `career.load()`), then every screen that belonged to the career
   * that just went away is dropped and the UI lands on the copied career's hub (or its board when
   * the copied career is mid-event).
   */
  function copyReplace(): void {
    const c = copy;
    if (!c || c.mode !== 'summary' || !c.save) return;
    const res = safe(() => SY.installSave(c.save as string), null);
    if (!res || !res.ok) {
      copy = { mode: 'fail', code: c.code, msg: (res && res.message) || 'this device would not take that career' };
      render();
      return;
    }
    // the copy is now this device's career: clear the retained topic so the code stops working and
    // nothing of the career is left sitting on a public broker
    void SY.ackCopy(c.code);
    const sm = c.summary as SY.CopySummary;
    clearRevealTimer();
    stopCopyTick();
    busy = false;
    comp = null; reveal = null; lastResult = null; lastSummary = null; lastSeason = { summary: null };
    lastDamage = null; runNote = '';
    confirmWipe = false;
    teamDraft = 'INDEPENDENT';
    recvDraft = '';
    copy = null;
    screen = null;                     // derive(): the hub, or the board of an event under way
    banner = {
      text: `career copied to this device — ${copyIdentity(sm)}`
        + (sm.inEvent ? ' (mid-event: the board picks it up where it left off)' : ''),
      kind: 'info',
    };
    render();
  }

  /** Leave the copy flow: stop the sockets, drop the screen, land on the hub (or the home screen). */
  function leaveCopy(keepSend = false): void {
    if (!keepSend) stopSend();
    stopCopyTick();
    copy = null;
    screen = hasCareer() ? null : 'home';
    render();
  }

  function hubScreen(): ScreenOut {
    const sv = safe(() => C.seasonView(), null);
    if (!sv) return homeScreen();
    const q = sv.qualification;
    const me = sv.standings.find((r) => r.isPlayer);
    const prog = safe(() => C.progress(), null);
    const state = safe(() => C.state(), null);
    const eventsRun = me?.events ?? 0;

    // the primary call to action, straight off the engine's phase
    let cta: string;
    let ctaAct = 'nextEvent';
    if (prog?.phase === 'worldfinals') { cta = 'GO TO WORLD FINALS'; ctaAct = 'nextEvent'; }
    else if (prog?.phase === 'offseason') { cta = 'SEASON OVER — SEE THE RESULTS'; ctaAct = 'nextEvent'; }
    else if (prog?.phase === 'offers') { cta = 'SEASON END — TEAM OFFERS'; ctaAct = 'nextEvent'; }
    else {
      const next = sv.calendar[sv.eventIndex];
      cta = next ? `NEXT EVENT — ${next.name}` : 'NEXT EVENT';
    }

    const truck = sv.player.named
      ? `${sv.player.truckName} · ${sv.player.teamOrg}`
      : `${bodyName(sv.player.bodyId)} (blank body, no team)`;

    // A live World Finals berth names the place: the venue alternates by Finals year.
    const wfv = sv.wfVenue;
    const wfLine = wfv && (prog?.phase === 'worldfinals' || sv.wf.invited)
      ? `<div class="cLine">World Finals venue: ${esc(wfv.name)}${wfv.appearance > 1 ? ` · your ${ord(wfv.appearance)} trip` : ''}</div>`
      : '';

    const titles = safe(() => C.titles(), []);
    const hist = safe(() => C.history(), []);
    const streakLine = (state?.streakOutsideTop5 ?? 0) > 0 && sv.player.named
      ? `<div class="cHint">On a short leash: ${state?.streakOutsideTop5} straight events outside the top
          ${(C.TIERS as Record<string, { releaseOutsideTop: number }>)[sv.tier]?.releaseOutsideTop ?? 5} —
          the team lets you go after ${(C.TIERS as Record<string, { releaseAfterOutside: number }>)[sv.tier]?.releaseAfterOutside ?? 3}.</div>`
      : '';

    // The same control as the Tuning panel's SETTINGS → ERASE CAREER DATA row, with the same
    // wording (both read the ERASE_* strings from src/career.ts) and the same two-step confirm:
    // the first tap only arms it, the second one wipes.
    const wipeArea = confirmWipe
      ? `<div class="cLine bad">${esc(C.ERASE_ARMED_HINT)}</div>
         <div class="cFootRow">
           <button class="cBtn small" type="button" data-act="wipeNo" id="cWipeNo">${esc(C.ERASE_CANCEL_LABEL.toUpperCase())}</button>
           <button class="cBtn small cWipe" type="button" data-act="wipeYes" id="cWipeYes">${esc(C.ERASE_ARM_LABEL.toUpperCase())}</button>
         </div>`
      : `<button class="cBtn ghost cWipe" type="button" data-act="wipeAsk" id="cWipeAsk">${esc(C.ERASE_LABEL.toUpperCase())} — WIPES SAVE</button>`;

    return {
      b: `
      ${banner ? `<div class="cBanner ${banner.kind === 'info' ? 'info' : ''}">${esc(banner.text)}</div>` : ''}
      <div class="cBig">SEASON ${sv.season} · ${esc(sv.label)}</div>
      <div class="cNote"><b>${esc(sv.player.teamName)}</b> — ${esc(truck)}</div>
      <div class="cStat">
        <div><span>POSITION</span><b>${me ? ord(me.rank) : '—'}</b></div>
        <div><span>POINTS</span><b class="gold">${me?.points ?? 0}</b></div>
        <div><span>BEHIND</span><b>${gapText(me?.gap ?? 0)}</b></div>
        <div><span>EVENTS</span><b>${eventsRun}/${sv.events}</b></div>
      </div>
      <div class="cLine ${q.invited || q.onPace ? '' : 'warn'}">${esc(q.line)}</div>
      ${wfLine}
      <div class="cLabel">STANDINGS — ${esc(sv.label)}</div>
      ${standingsTable(sv.standings, sv.player.teamName)}
      <div class="cLabel">CALENDAR — ${sv.events} EVENTS</div>
      ${calendarList(sv)}
      <div class="cLabel">TITLES</div>
      ${titlesStrip(titles, 'No titles yet. Win something.')}
      <div class="cLabel">CAREER</div>
      <div class="cHint">${hist.length} season${hist.length === 1 ? '' : 's'} completed ·
        ${sv.released} release${sv.released === 1 ? '' : 's'} ·
        ${sv.defending ? 'defending World Finals champion' : 'not defending a title'}</div>
      ${streakLine}
      ${sendBlock()}
      ${recvRow()}
      <button class="cHow" type="button" data-act="briefing" data-from="hub" id="cHowHub"
        aria-label="How career mode works — read the briefing again">
        <span class="cHowTxt">
          <span class="cHowK">HOW IT WORKS</span>
          <span class="cHowS">The goal, the season, the points, the World Finals cut, damage and the rules.</span>
        </span>
        <span class="cHowA">READ ›</span>
      </button>`,
      f: `
      <button class="cBtn gold" type="button" data-act="${ctaAct}">${esc(cta)}</button>
      ${wipeArea}`,
    };
  }

  // ---- the 3-day board of the running event ----
  function boardScreen(): ScreenOut {
    const ev = safe(() => C.eventView(), null);
    if (!ev) return hubScreen();
    const results = ev.results || [];
    const blocks: string[] = [];
    for (let day = 1; day <= ev.days; day++) {
      const cells: string[] = [];
      let dayDone = true;
      for (let i = 0; i < (C.DAY_COMPS || []).length; i++) {
        const kind = (C.DAY_COMPS as CompetitionKind[])[i];
        const res = results.find((r) => r.day === day && r.compIndex === i);
        const isNow = !res && !ev.complete && ev.day === day && ev.compIndex === i;
        const out = ev.outForEvent ? 'out for the event' : ev.outDays.includes(day) ? `sitting out day ${day}` : '';
        let v = '—';
        let cls = '';
        if (res) {
          const p = res.player;
          if (p.dns) { v = `OUT · ${p.points} pt${p.points === 1 ? '' : 's'}`; cls = 'out'; }
          else if (kind === 'racing') {
            v = `${p.position === 1 ? 'WON' : ord(p.position)} · ${p.points} pts`;
            cls = 'done';
          } else { v = `${one(p.score)} · ${p.points} pts`; cls = 'done'; }
        } else if (isNow) { v = 'NEXT'; cls = 'next'; }
        else if (out) { v = 'OUT'; cls = 'out'; }
        if (!res) dayDone = false;
        cells.push(`
          <div class="cCell ${isNow ? 'on' : ''}">
            <span class="k">${esc(KIND_LABEL[kind])}</span>
            <span class="v ${cls}">${esc(v)}</span>
          </div>`);
      }
      const isNowDay = !ev.complete && ev.day === day;
      blocks.push(`
        <div class="cDay ${isNowDay ? 'now' : dayDone ? 'fin' : ''}">
          <div class="cDayHead"><b>DAY ${day}</b><span>${isNowDay ? 'running now' : dayDone ? 'done' : 'to come'}</span></div>
          ${cells.join('')}
        </div>`);
    }

    const avail = safe(() => C.availability(), null);
    let cta: string;
    let ctaAct: string;
    if (ev.complete) { cta = 'EVENT COMPLETE — SEE THE RESULT'; ctaAct = 'endEvent'; }
    else if (avail && !avail.next.ok) {
      cta = avail.next.reason
        ? `SIT OUT DAY ${ev.day} · ${KIND_LABEL[avail.next.kind]}`
        : `NEXT — DAY ${ev.day} · ${KIND_LABEL[avail.next.kind]}`;
      ctaAct = 'nextComp';
    } else {
      cta = `START DAY ${ev.day} · ${KIND_LABEL[safe(() => C.progress().compKind as CompetitionKind, 'skills')]}`;
      ctaAct = 'nextComp';
    }

    const outBanner = ev.outForEvent
      ? `<div class="cBanner">OUT OF THE EVENT — engine / transmission failure. Every competition
          left is scored last (1 pt each).</div>`
      : ev.outDays.includes(ev.day)
        ? `<div class="cBanner">SITTING OUT DAY ${ev.day} — the truck took too much damage. All three
            competitions of the day are scored last.</div>`
        : ev.outDays.length
          ? `<div class="cBanner info">Sitting out day ${ev.outDays.join(' and ')} — the truck needs the time.</div>`
          : '';

    const dmgLog = (ev.damage || []).filter((d) => d.effect !== 'none');
    const dmgLine = dmgLog.length
      ? `<div class="cHint">Damage this event: ${dmgLog.map((d) => `day ${d.day} ${KIND_LABEL[d.kind as CompetitionKind] || ''} — ${esc(d.note)}`).join(' · ')}</div>`
      : '';

    return {
      b: `
      <div class="cBig">${esc(ev.name)}</div>
      <div class="cSub">${ev.isWorldFinals ? 'WORLD FINALS' : `${esc(tierLabel(ev.tier))} · event ${ev.index + 1}`}
        · Day ${ev.day} of ${ev.days}</div>
      ${banner ? `<div class="cBanner ${banner.kind === 'info' ? 'info' : ''}">${esc(banner.text)}</div>` : ''}
      ${outBanner}
      <div class="cDays">${blocks.join('')}</div>
      <div class="cHint">Running order, scores and points land here the moment you run a competition.
        Nothing about a track or a rival's score is shown before then.</div>
      ${dmgLine}
      ${ev.complete ? '' : `${sendBlock()}${recvRow()}`}`,
      f: `
      <button class="cBtn gold" type="button" data-act="${ctaAct}">${esc(cta)}</button>
      <button class="cBtn ghost" type="button" data-act="toBoard">EVENT BOARD</button>`,
    };
  }

  // ---- running order of the live competition ----
  function orderRows(comp_: CompetitionView, revealScores?: Map<string, number | null>): string {
    const before = new Map<string, number | null>();
    for (const b of comp_.before) before.set(b.id, b.score);
    return comp_.runners.map((slot, i) => {
      const isMe = slot.isPlayer;
      const ranBefore = i < comp_.playerSlot;
      let score: number | null | undefined;
      if (isMe) score = undefined;
      else if (ranBefore) score = before.has(slot.id) ? before.get(slot.id) as number | null : null;
      else score = revealScores ? revealScores.get(slot.id) : undefined;
      const sc = isMe
        ? '<span class="sc">YOUR RUN</span>'
        : score === undefined
          ? '<span class="sc tbd">TO RUN</span>'
          : score === null
            ? '<span class="sc tbd">NO SCORE</span>'
            : `<span class="sc">${one(score)}</span>`;
      return `
        <li class="cRun ${isMe ? 'me' : ranBefore ? 'ran' : ''}">
          <span class="slot">${i + 1}</span>
          <span class="who"><b>${esc(isMe ? 'YOU' : slot.driver)}</b>
            <span>${esc(isMe ? 'your team' : (slot.truckName || slot.team || ''))}</span></span>
          ${sc}
        </li>`;
    }).join('');
  }

  function venueLine(trackId: string | null | undefined): string {
    const best = trackId ? venueBest(trackId) : 0;
    if (!(best > 0)) return '';
    return `<div class="cNote">Venue best ${one(best)} — beat it.</div>`;
  }

  /** The best score the player has to beat, from `beforeYou()`. */
  function scoreToBeat(before: Reveal[], trackId?: string | null): string {
    let best: Reveal | null = null;
    for (const r of before) {
      if (r.score == null) continue;
      if (!best || (r.score as number) > (best.score as number)) best = r;
    }
    if (!best) {
      return `<div class="cBeat"><span class="k">YOU RUN FIRST</span>
        <span class="d">Nothing on the board — set the score to beat.</span></div>${venueLine(trackId)}`;
    }
    return `
      <div class="cBeat">
        <span class="k">THE SCORE TO BEAT</span>
        <span class="n">${one(best.score)}</span>
        <span class="d">${esc(whoText(best.driver, best.truckName, false, ''))}</span>
      </div>${venueLine(trackId)}`;
  }

  function compScreen(): ScreenOut {
    const cv = comp;
    if (!cv) return boardScreen();
    const ev = safe(() => C.eventView(), null);
    const head = `
      <div class="cBig">DAY ${cv.day} · ${esc(KIND_LABEL[cv.kind])}</div>
      <div class="cSub">${esc(ev?.name || '')}</div>
      ${cv.rival ? `<div class="cBanner">${esc(cv.rival)}</div>` : ''}
      ${cv.theme ? `<div class="cNote">${esc(cv.theme)}</div>` : ''}`;

    if (cv.blocked) {
      return {
        b: `
        ${head}
        <div class="cBanner">${esc(cv.reason || 'you cannot enter this one')}</div>
        <div class="cNote">The field still runs it: you are placed last with no score and take the
          last rung of the points ladder.</div>`,
        f: `<button class="cBtn primary" type="button" data-act="forfeit">SIT THIS ONE OUT</button>`,
      };
    }

    if (cv.kind === 'racing') {
      const b: BracketView | null = safe(() => C.bracket(), null);
      if (!b) return boardScreen();
      const rounds = b.rounds.map((r) => `<span class="cTag ${r.done ? 'ok' : 'next'}">${esc(r.name)}${r.done ? ' ✓' : ''}</span>`).join('');
      if (!b.alive || b.complete) {
        const why = b.complete
          ? (b.champion === C.PLAYER ? 'you won the bracket' : `${esc(driverOfField(b.champion, ev))} won the bracket`)
          : `knocked out in the ${esc(b.eliminatedIn)}`;
        return {
          b: `
          ${head}
          <div class="cVs">
            <div class="cVsSide me"><div class="who">YOU</div><div class="tr">${b.alive ? 'winner' : 'out'}</div></div>
            <div class="cVsMid">—</div>
            <div class="cVsSide"><div class="who">${esc(driverOfField(b.champion, ev) || '—')}</div><div class="tr">champion</div></div>
          </div>
          <div class="cLine ${b.champion === C.PLAYER ? '' : 'warn'}">${why}.</div>
          <div class="cLabel">THE BRACKET</div>
          <div class="cChips">${rounds}</div>`,
          f: `<button class="cBtn gold" type="button" data-act="finishComp">SEE THE RACING RESULT</button>`,
        };
      }
      const opp = b.opponent;
      return {
        b: `
        ${head}
        <div class="cLine">${esc(b.roundName)}${b.bye ? ' — you have a bye' : ''} · bracket of ${b.size}</div>
        ${opp ? `
          <div class="cVs">
            <div class="cVsSide me"><div class="who">YOU</div><div class="tr">${esc(safe(() => C.playerView().teamName, 'your team'))}</div></div>
            <div class="cVsMid">VS</div>
            <div class="cVsSide"><div class="who">${esc(opp.driver)}</div><div class="tr">${esc(opp.truckName)}</div></div>
          </div>` : ''}
        <div class="cLabel">THE BRACKET</div>
        <div class="cChips">${rounds}</div>
        <div class="cHint">One heat per round: win and you advance, lose and you are placed on the
          round you went out in. Racing pays the ladder — winner ${safe(() => (C.POINTS as Record<string, { racing: number[] }>)[cv.tier].racing[0], 0)} pts.</div>
        ${banner ? `<div class="cBanner ${banner.kind === 'info' ? 'info' : ''}">${esc(banner.text)}</div>` : ''}`,
        f: `<button class="cBtn gold" type="button" data-act="raceHeat">
          ${opp ? `RACE ${esc(b.roundName)} — ${esc(opp.driver)}` : `RACE ${esc(b.roundName)}`}</button>`,
      };
    }

    // skills / freestyle: the running order + the score to beat
    const rows = orderRows(cv);
    return {
      b: `
      ${head}
      <div class="cLabel">RUNNING ORDER — ${cv.runners.length} TRUCKS</div>
      <ol class="cOrder">${rows}</ol>
      ${scoreToBeat(cv.before, cv.track)}
      <div class="cHint">Your slot is highlighted. The trucks after you only run once your score is
        in — you wait for theirs.</div>
      ${banner ? `<div class="cBanner ${banner.kind === 'info' ? 'info' : ''}">${esc(banner.text)}</div>` : ''}`,
      f: `<button class="cBtn gold" type="button" data-act="startRun">START YOUR RUN</button>`,
    };
  }

  function driverOfField(id: string, ev: ReturnType<typeof C.eventView> | null): string {
    if (!id) return '';
    if (id === C.PLAYER) return 'you';
    const slot = ev?.field.find((f) => f.id === id);
    return slot ? `${slot.driver} (${slot.truckName})` : id;
  }

  // ---- the stepwise reveal after the player's run ----
  function livePosition(rv: NonNullable<typeof reveal>): number | null {
    if (rv.yourScore == null) return null;         // no score = last of all
    let ahead = 0;
    for (const r of rv.rows) {
      if (r.isPlayer) continue;
      if (r.state === 'pending') continue;
      const s = r.score;
      if (s == null) continue;
      if (s > (rv.yourScore as number)) ahead++;
      else if (s === rv.yourScore && r.ranBefore) ahead++;
    }
    return ahead + 1;
  }

  function revealScreen(): ScreenOut {
    const rv = reveal;
    if (!rv) return boardScreen();
    const pos = livePosition(rv);
    const pts = pos == null
      ? safe(() => C.pointsFor(rv.tier, rv.kind, rv.field), 1)
      : safe(() => C.pointsFor(rv.tier, rv.kind, pos), 0);
    const rows = rv.rows.map((r, i) => `
      <li class="cRun ${r.isPlayer ? 'me' : r.state === 'ran' ? 'ran' : ''}">
        <span class="slot">${i + 1}</span>
        <span class="who"><b>${esc(r.isPlayer ? 'YOU' : r.driver)}</b>
          <span>${esc(r.isPlayer ? 'your run' : (r.truckName || ''))}</span></span>
        ${r.isPlayer
          ? `<span class="sc">${rv.yourScore == null ? 'NO SCORE' : one(rv.yourScore)}</span>`
          : r.state === 'pending'
            ? '<span class="sc tbd">TO RUN</span>'
            : r.score == null
              ? '<span class="sc tbd">NO SCORE</span>'
              : `<span class="sc">${one(r.score)}</span>`}
      </li>`).join('');
    const waiting = rv.rows.filter((r) => r.state === 'pending').length;
    return {
      b: `
      <div class="cBig">DAY ${comp?.day ?? 1} · ${esc(KIND_LABEL[rv.kind])}</div>
      <div class="cSub">${rv.done ? 'THE BOARD IS FINAL' : `WAITING FOR THE TRUCKS AFTER YOU — ${waiting} to run`}</div>
      <div class="cRes">
        <div class="big">${rv.yourScore == null ? '—' : one(rv.yourScore)}<span>/30</span></div>
        <div class="meta">
          <b>${pos == null ? 'NO SCORE — LAST' : `${ord(pos)} as it stands`}</b>
          <span>${pts} point${pts === 1 ? '' : 's'}${rv.done ? '' : ' · updates as each truck lands'}</span>
        </div>
      </div>
      <ol class="cOrder">${rows}</ol>`,
      f: rv.done
        ? `<button class="cBtn gold" type="button" data-act="showResult">SHOW THE RESULT</button>`
        : `<button class="cBtn" type="button" data-act="skipReveal">SKIP — SHOW ME THE RESULT NOW</button>`,
    };
  }

  // ---- competition result ----
  function compResultScreen(): ScreenOut {
    const r = lastResult;
    if (!r) return boardScreen();
    const ev = safe(() => C.eventView(), null);
    const p = r.player;
    const head = `
      <div class="cBig">DAY ${r.day} · ${esc(KIND_LABEL[r.kind])}</div>
      <div class="cSub">${esc(ev?.name || '')} · ${esc(tierLabel(r.tier))}</div>`;

    const big = r.kind === 'racing'
      ? `<div class="big">${p.position === 1 ? 'WON' : ord(p.position)}<span>${esc(pointsText(p.points))}</span></div>`
      : `<div class="big">${p.dns ? '—' : one(p.score)}<span>/30</span></div>`;

    const meta = p.dns
      ? `<b>DID NOT SCORE — LAST</b><span>${esc(p.note || r.reason || 'no score')} · ${esc(pointsText(p.points))}</span>`
      : `<b>${p.position === 1 ? 'COMPETITION WINNER' : `${ord(p.position)} PLACE`}</b>
         <span>${esc(pointsText(p.points))}${p.note ? ` · ${esc(p.note)}` : ''}</span>`;

    const rows = r.rows.map((x: CompetitionRow) => `
      <div class="cTr cTr4 ${x.isPlayer ? 'me' : ''}">
        <span class="rk">${x.position}</span>
        <span class="who"><b>${esc(x.isPlayer ? 'YOU' : x.driver)}</b>
          <span>${esc(x.isPlayer ? (x.truckName || 'your team') : x.truckName)}</span></span>
        <span class="pt">${r.kind === 'racing' ? esc(howText(x.note)) : (x.score == null ? '—' : one(x.score))}</span>
        <span class="gb">${esc(pointsText(x.points))}</span>
      </div>`).join('');

    const days = safe(() => C.dayStandings(), []);
    const day = days.find((d) => d.day === r.day);
    const dayRows = day
      ? day.rows.map((x) => `
        <div class="cTr cTr3 ${x.isPlayer ? 'me' : ''}">
          <span class="rk">${x.rank}</span>
          <span class="who"><b>${esc(x.isPlayer ? 'YOU' : x.driver)}</b><span>${x.dayPoints} today</span></span>
          <span class="pt">${x.total}</span>
        </div>`).join('')
      : '';

    const dmgBanner = lastDamage && lastDamage.effect !== 'none'
      ? `<div class="cBanner">${lastDamage.effect === 'rest-of-event'
          ? 'OUT OF THE EVENT'
          : `SITTING OUT DAY ${(lastDamage.outDays || []).join(' and ') || ''}`}
          — ${esc(lastDamage.note)}</div>`
      : lastDamage
        ? `<div class="cBanner info">${esc(lastDamage.note)}</div>`
        : '';

    return {
      b: `
      ${head}
      <div class="cRes">${big}<div class="meta">${meta}</div></div>
      ${dmgBanner}
      ${runNote ? `<div class="cHint">${esc(runNote)}</div>` : ''}
      <div class="cLabel">${esc(KIND_LABEL[r.kind])} — FULL RESULT</div>
      <div class="cTable">
        <div class="cTr cTr4 th"><span class="rk">#</span><span class="who">DRIVER</span>
          <span class="pt">${r.kind === 'racing' ? 'HOW' : 'SCORE'}</span><span class="gb">PTS</span></div>
        ${rows}
      </div>
      <div class="cLabel">DAY ${r.day} BOARD — AFTER ${r.compIndex + 1} OF 3</div>
      <div class="cTable">
        <div class="cTr cTr3 th"><span class="rk">#</span><span class="who">DRIVER</span><span class="pt">TOTAL</span></div>
        ${dayRows}
      </div>`,
      f: `<button class="cBtn gold" type="button" data-act="continue">CONTINUE</button>`,
    };
  }

  function pointsText(pts: number): string {
    return `${pts} pt${pts === 1 ? '' : 's'}`;
  }

  /** The one-word "how they finished" for the racing result table. */
  function howText(note: string): string {
    const n = String(note || '').toLowerCase();
    if (n.startsWith('winner')) return 'WIN';
    if (n.startsWith('runner')) return 'RU';
    if (n.startsWith('semi')) return 'SF';
    if (n.startsWith('quarter')) return 'QF';
    if (n.includes('16')) return 'R16';
    if (n.startsWith('no score')) return '—';
    return (note || '—').slice(0, 8);
  }

  // ---- event result ----
  function eventResultScreen(): ScreenOut {
    const s = lastSummary;
    if (!s) return boardScreen();
    const champ = s.champion;
    const youWon = s.player.won;
    const title = s.isWorldFinals ? 'WORLD FINALS CHAMPION' : 'EVENT CHAMPION';
    const champLine = youWon
      ? `<div class="cChamp">YOU ARE THE ${title}<span>${esc(s.name)}${s.isWorldFinals ? '' : ` · season ${safe(() => C.seasonView().season, 1)}`}</span></div>
         <div class="cNote">${s.isWorldFinals
            ? 'The stadium is on its feet — the fireworks are going off over the track in your name.'
            : 'The fireworks are going up over the stadium in your name.'}</div>`
      : `<div class="cChamp" style="color:#fff;text-shadow:none">${esc(champ ? `${champ.driver}${champ.truckName ? ` · ${champ.truckName}` : ''}` : '—')}<span>${title} · ${esc(s.name)}</span></div>`;

    const rows = s.board.map((r) => `
      <div class="cTr cTr5 ${r.isPlayer ? 'me' : ''}">
        <span class="rk">${r.rank}</span>
        <span class="who"><b>${esc(r.isPlayer ? 'YOU' : r.driver)}</b>
          <span>${esc(r.isPlayer ? (r.truckName || 'your team') : r.truckName)}</span></span>
        <span class="pt">${r.skills}</span>
        <span class="gb">${r.racing}</span>
        <span class="gb">${r.freestyle}</span>
      </div>`).join('');

    const titles = s.titlesEarned.length
      ? `<div class="cLabel">TITLES EARNED</div><div class="cChips">${s.titlesEarned.map((t) =>
          `<span class="cChip">${esc(t.label)}</span>`).join('')}</div>`
      : '';

    const released = s.released
      ? `<div class="cBanner">RELEASED — ${esc(s.releaseNote || 'the team let you go')}. You are back in a
          blank body as an independent, one tier down.</div>`
      : '';

    const streak = s.streak && s.streak.outsideTop5 > 0 && safe(() => C.playerView().named, false)
      ? `<div class="cHint">${s.streak.outsideTop5} straight event${s.streak.outsideTop5 === 1 ? '' : 's'} outside the
          top ${(C.TIERS as Record<string, { releaseOutsideTop: number }>)[s.tier]?.releaseOutsideTop ?? 5} —
          the team lets you go after ${s.streak.limit}.</div>`
      : '';

    return {
      b: `
      ${champLine}
      <div class="cRes">
        <div class="big">${ord(s.player.rank)}<span>${esc(pointsText(s.player.points))}</span></div>
        <div class="meta"><b>YOUR EVENT TOTAL</b><span>${esc(s.name)} — ${s.competitions.length} of 9 competitions scored</span></div>
      </div>
      ${released}
      <div class="cLabel">EVENT POINTS — SKILLS · RACING · FREESTYLE</div>
      <div class="cTable">
        <div class="cTr cTr5 th"><span class="rk">#</span><span class="who">DRIVER</span>
          <span class="pt">SK</span><span class="gb">RC</span><span class="gb">FS</span></div>
        ${rows}
      </div>
      ${titles}
      ${streak}`,
      f: `<button class="cBtn gold" type="button" data-act="continue">CONTINUE</button>`,
    };
  }

  // ---- qualified for the World Finals ----
  function wfScreen(): ScreenOut {
    const sv = safe(() => C.seasonView(), null);
    if (!sv) return hubScreen();
    const wf = sv.wf;
    const line = safe(() => C.qualificationLine().line, '');
    // WHERE these World Finals are: the venue alternates every year the career reaches the Finals
    // (World Finals 25 → Glendale WF → World Finals 25 …), so the place is named from the engine's
    // own answer and never assumed.
    const wfv = sv.wfVenue;
    const trip = wfv && wfv.appearance > 0
      ? `${wfv.appearance === 1 ? 'your first trip' : `your ${ord(wfv.appearance)} trip`} to the World Finals — the venue alternates every year you reach them`
      : '';
    return {
      b: `
      <div class="cChamp">WORLD FINALS<span>16 trucks · one night · season ${sv.season}</span></div>
      ${wfv ? `<div class="cBig">${esc(wfv.name)}</div>` : ''}
      <div class="cNote">${esc(line)}</div>
      <div class="cLine">${wf.source === 'defending'
        ? 'Your berth is held as the defending World Finals champion.'
        : `You finished ${ord(wf.rank)} in the ${esc(sv.label)} with ${wf.points} pts.`}
        Points here do not count toward the series — the series is already decided.</div>
      ${trip ? `<div class="cHint">${esc(trip[0].toUpperCase() + trip.slice(1))}.</div>` : ''}
      <div class="cStat">
        <div><span>FIELD</span><b>16</b></div>
        <div><span>DAYS</span><b>3</b></div>
        <div><span>COMPS</span><b>9</b></div>
        <div><span>MAX PTS</span><b>144</b></div>
      </div>`,
      f: `
      <button class="cBtn gold" type="button" data-act="goWf">GO TO WORLD FINALS</button>
      <button class="cBtn ghost" type="button" data-act="toHub">BACK TO THE HUB</button>`,
    };
  }

  // ---- season end: standings, qualification, offers ----
  function seasonEndScreen(): ScreenOut {
    const sv = safe(() => C.seasonView(), null);
    if (!sv) return hubScreen();
    const q = sv.qualification;
    const st = safe(() => C.state(), null);
    const me = sv.standings.find((r) => r.isPlayer);
    const offers = safe(() => C.offers(), []);
    const nextTier = st?.nextTier ?? sv.tier;
    const hist = safe(() => C.history(), []);
    const lastHist = hist.length ? hist[hist.length - 1] : null;
    const earned = (lastSeason.summary?.titlesEarned && lastSeason.summary.titlesEarned.length)
      ? lastSeason.summary.titlesEarned
      : safe(() => C.titles().filter((t) => t.lastSeason === sv.season), []);
    const champion = lastSeason.summary?.champion || sv.standings[0]?.driver || '';
    const seriesChampion = !!me && me.rank === 1;
    const championTitle = sv.tier === 'arena' ? 'ARENA SERIES CHAMPION' : 'STADIUM SERIES CHAMPION';

    const wfWon = !!lastSeason.summary?.wf?.won || (sv.wf.won === true);
    const wfBlock = wfWon
      ? `<div class="cChamp">WORLD FINALS CHAMPION<span>season ${sv.season}</span></div>
         <div class="cNote">You won the Monster Jam World Finals. The fireworks are for you.</div>`
      : '';

    // with the World Finals won the series title is the second headline, not a rival to it
    const champBlock = seriesChampion
      ? (wfWon
        ? `<div class="cLine">${championTitle} — season ${sv.season} · ${me.points} pts. The series is yours too.</div>`
        : `<div class="cChamp">${championTitle}<span>season ${sv.season} · ${me.points} pts</span></div>
           <div class="cNote">The fireworks are going up over the stadium — the series is yours.</div>`)
      : `<div class="cBig">SEASON ${sv.season} · ${esc(sv.label)} — FINAL</div>
         <div class="cNote">${esc(champion)} takes the series. You finished
           <b>${me ? ord(me.rank) : '—'}</b> on ${me?.points ?? 0} pts.</div>`;

    const rows = sv.standings.map((r) => `
      <div class="cTr cTr4 ${r.isPlayer ? 'me' : ''}">
        <span class="rk">${r.rank}</span>
        <span class="who"><b>${esc(r.isPlayer ? 'YOU' : r.driver)}</b>
          <span>${esc(r.isPlayer ? (r.truckName || 'your team') : r.truckName)}</span></span>
        <span class="pt">${r.points}</span>
        <span class="gb">${gapText(r.gap)}</span>
      </div>`).join('');

    const offerCards = offers.map((o: Offer) => `
      <div class="cOffer">
        <div class="t">${esc(o.truckName)} — ${esc(o.team)}</div>
        <div class="s">Ride the ${esc(o.truckName)} for the ${esc(tierLabel(o.tier))}. The seat is
          ${esc(o.driver)}'s, rated ${o.rating.toFixed(2)}. ${esc(o.reason ? `Offer earned: ${o.reason}.` : '')}</div>
        <button class="cBtn primary small" type="button" data-act="acceptOffer" data-id="${esc(o.id)}">
          ACCEPT — DRIVE THE ${esc(o.truckName.toUpperCase())}</button>
      </div>`).join('');

    const offersBlock = offers.length
      ? `${offerCards}
         <div class="cHint">Take a seat or stay Independent — the next season does not start until you decide.</div>`
      : `<div class="cHint">No team offers on the table this year. ${sv.released ? 'You were released — nobody is calling yet.' : 'Win more and they will call.'}</div>`;

    // promotion / relegation copy, straight off nextTier
    let move: string;
    let moveCls = '';
    if (lastHist?.released) {
      move = `RELEGATED — released by ${lastHist.truckName || 'your team'}, back to a blank body as an
        independent in the ${esc(tierLabel(nextTier))}.`;
      moveCls = 'bad';
    } else if (sv.tier === 'arena' && nextTier === 'stadium') {
      move = `PROMOTED — you've been invited to the Stadium Series next season.`;
      moveCls = '';
    } else if (sv.tier === 'stadium' && nextTier === 'arena') {
      move = `RELEGATED — no World Finals berth, so it's back to the Arena Series next season.`;
      moveCls = 'bad';
    } else {
      move = `Another season in the ${esc(tierLabel(nextTier))}.`;
    }
    const defending = safe(() => C.state()?.defending, false)
      ? `<div class="cLine warn">Defending champion berth: you are back at the World Finals next season
          whatever the series table says.</div>` : '';

    return {
      b: `
      ${wfBlock}
      ${champBlock}
      <div class="cRes">
        <div class="big">${me ? ord(me.rank) : '—'}<span>${me?.points ?? 0} pts</span></div>
        <div class="meta"><b>${wfWon ? 'WORLD FINALS — WON' : q.invited ? 'WORLD FINALS — INVITED' : 'WORLD FINALS — NOT INVITED'}</b>
          <span>${wfWon ? `champion of the ${sv.season} World Finals`
            : q.invited ? (q.source === 'defending' ? 'defending champion berth' : `qualified ${ord(q.rank)} in the series`)
              : 'no berth this season'}</span></div>
      </div>
      <div class="cLine ${q.invited ? '' : 'bad'}">${esc(q.line)}</div>
      <div class="cLine ${moveCls}">${move}</div>
      ${defending}
      <div class="cLabel">FINAL STANDINGS — ${esc(sv.label)} ${sv.season}</div>
      <div class="cTable">
        <div class="cTr cTr4 th"><span class="rk">#</span><span class="who">DRIVER</span>
          <span class="pt">PTS</span><span class="gb">BEHIND</span></div>
        ${rows}
      </div>
      <div class="cLabel">TITLES THIS SEASON</div>
      ${titlesStrip(earned, 'No titles this season.')}
      <div class="cLabel">TEAM OFFERS</div>
      ${offersBlock}
      ${banner ? `<div class="cBanner ${banner.kind === 'info' ? 'info' : ''}">${esc(banner.text)}</div>` : ''}`,
      f: offers.length
        ? `<button class="cBtn" type="button" data-act="stayIndep">STAY INDEPENDENT — TURN THEM ALL DOWN</button>`
        : `<button class="cBtn gold" type="button" data-act="nextSeason">NEXT SEASON — ${esc(tierLabel(nextTier)).toUpperCase()}</button>
           <button class="cBtn ghost" type="button" data-act="toHub">BACK TO THE HUB</button>`,
    };
  }

  // =====================================================================================
  // Render
  // =====================================================================================

  /** The screen the body currently holds: a screen change starts at the top, a re-render does not. */
  let renderedScreen: ScreenName | null = null;

  function render(): void {
    if (!open) return;
    const name = current();
    const el = bodyEl();
    const foot = footEl();
    if (!el || !foot) return;
    const titles: Record<ScreenName, string> = {
      home: 'CAREER', briefing: 'HOW IT WORKS', intro: 'SEASON 1', hub: 'CAREER', board: 'EVENT',
      comp: 'COMPETITION', reveal: 'SCORES COMING IN', compResult: 'RESULT',
      eventResult: 'EVENT RESULT', wf: 'WORLD FINALS', seasonEnd: 'SEASON END', copy: 'CAREER COPY',
    };
    const t = titleEl();
    if (t) t.textContent = titles[name];
    const out: ScreenOut = name === 'copy' ? copyScreen()
      : name === 'home' ? homeScreen()
      : name === 'briefing' ? briefingScreen()
        : name === 'intro' ? introScreen()
          : name === 'hub' ? hubScreen()
            : name === 'board' ? boardScreen()
              : name === 'comp' ? compScreen()
                : name === 'reveal' ? revealScreen()
                  : name === 'compResult' ? compResultScreen()
                    : name === 'eventResult' ? eventResultScreen()
                      : name === 'wf' ? wfScreen()
                        : seasonEndScreen();
    if (name !== renderedScreen) { el.scrollTop = 0; renderedScreen = name; }
    el.innerHTML = out.b;
    foot.innerHTML = out.f;
    overlay.dataset.screen = name;
  }

  function go(next: ScreenName | null): void {
    screen = next;
    render();
  }

  // =====================================================================================
  // Actions
  // =====================================================================================

  function startCareer(): void {
    const name = teamDraft.trim().toUpperCase();
    if (name.length < 2 || name.length > 14) {
      banner = { text: 'the team name has to be 2–14 characters', kind: 'bad' };
      render();
      return;
    }
    banner = null;
    const ok = safe(() => { C.newCareer({ teamName: name, bodyId: bodyDraft }); return true; }, false);
    if (!ok) { banner = { text: 'the engine refused to start a career', kind: 'bad' }; render(); return; }
    // The first run of a career reads the briefing once, right here: the season is drawn, the
    // player has committed, and CONTINUE drops him on the new calendar. A career already briefed
    // (this save, read once) goes straight to the intro — no friction for a returning player.
    const fp = briefFingerprint();
    if (!briefAlreadySeen(fp)) {
      markBriefSeen(fp);
      briefBack = 'intro';
      go('briefing');
      return;
    }
    go('intro');
  }

  /**
   * Load the level the event OPENS on. A career event's first competition is 2-Wheel Skills, and
   * every competition resolves its own level in the wiring (`careerCompLevel()`), so this is only
   * the prime: the same level the first run would ask for, loaded before the board is shown.
   */
  async function primeEventTrack(): Promise<void> {
    const ev = safe(() => C.eventView(), null);
    if (!ev) return;
    const id = ev.tracks.skills || ev.tracks.freestyle || ev.tracks.racing || '';
    if (!id) return;
    try { await hooks.loadTrack?.(id, ev.name); } catch { /* the wiring owns the track load */ }
  }

  async function nextEvent(): Promise<void> {
    if (busy) return;
    banner = null;
    confirmWipe = false;
    const prog = safe(() => C.progress(), null);
    if (!prog) return;
    if (prog.eventRunning) { go('board'); return; }
    if (prog.phase === 'offers') { go('seasonEnd'); return; }
    if (prog.phase === 'worldfinals') { go('wf'); return; }
    if (prog.phase === 'offseason') { endSeasonNow(); return; }
    // phase 'series': start the next event on the calendar
    busy = true;
    const ev = safe(() => C.startEvent(), null);
    if (ev) await primeEventTrack();
    busy = false;
    if (!ev) { banner = { text: 'the engine refused to start the next event', kind: 'bad' }; go('hub'); return; }
    lastSummary = null;
    go('board');
  }

  async function goWorldFinals(): Promise<void> {
    if (busy) return;
    busy = true;
    const ev = safe(() => C.startWorldFinals(), null);
    if (ev) await primeEventTrack();
    busy = false;
    if (!ev) { banner = { text: 'the World Finals could not start', kind: 'bad' }; go('wf'); return; }
    go('board');
  }

  function endSeasonNow(): void {
    const sum = safe(() => C.endSeason(), null);
    lastSeason = { summary: sum as unknown as SeasonSummaryLike | null };
    banner = null;
    go('seasonEnd');
  }

  /** The next competition of the running event: begin it, or show why he cannot enter. */
  function nextComp(): void {
    banner = null;
    const kind = safe(() => C.progress().compKind as CompetitionKind, 'skills' as CompetitionKind);
    const cv = safe(() => C.beginCompetition(kind), null);
    if (!cv) {
      // a competition is already open (the page was closed mid-competition): pick it up
      const live = safe(() => C.currentCompetition(), null);
      if (live) {
        comp = live;
        lastResult = null;
        lastDamage = null;
        runNote = '';
        banner = { text: 'picking up the competition that was already under way', kind: 'info' };
        go('comp');
        return;
      }
      banner = { text: 'the competition could not start', kind: 'bad' };
      go('board');
      return;
    }
    comp = cv;
    lastResult = null;
    lastDamage = null;
    runNote = '';
    go('comp');
  }

  function forfeit(kind: CompetitionKind, reason: string): void {
    const res = safe(() => C.forfeitCompetition(reason), null);
    comp = null;
    lastResult = res;
    if (!res) { banner = { text: 'the forfeit was refused', kind: 'bad' }; go('board'); return; }
    go('compResult');
  }

  /** The hook's ctx: what the wiring needs to run the player's real run. */
  function ctxFor(kind: CompetitionKind, round?: number): CareerRunCtx {
    const cv = comp;
    const ev = safe(() => C.eventView(), null);
    const trackId = (cv && cv.track) || safe(() => C.trackFor(kind), null) || '';
    return {
      day: cv?.day ?? ev?.day ?? 1,
      round,
      trackId,
      trackName: ev?.name || '',
      playerPos: (cv && cv.kind === 'racing' && cv.bracket)
        ? playerSlotOfBracket() || 1
        : (cv ? cv.playerSlot + 1 : 1),
      field: cv ? (cv.order.length || cv.runners.length || ev?.field.length || 0) : (ev?.field.length || 0),
    };
  }

  function playerSlotOfBracket(): number {
    const b = safe(() => C.bracket(), null);
    if (!b) return 0;
    const i = b.seeds.findIndex((s) => s.isPlayer);
    return i >= 0 ? i + 1 : 0;
  }

  /** Hand the engine the damage report (it rules on it: minor, next-day, rest-of-event). */
  function reportDamage(failed: string[] | undefined): void {
    if (!failed || !failed.length) return;
    const rep = safe(() => C.reportDamage(failed), null);
    if (rep) lastDamage = { effect: rep.effect, note: rep.note, outForEvent: rep.outForEvent, outDays: rep.outDays };
  }

  /** Hide the overlay while the game owns the screen; show it again on the way back. */
  async function withRun<T>(kind: CompetitionKind, ctx: CareerRunCtx): Promise<{ res: CareerRunResult; err: boolean }> {
    busy = true;
    clearRevealTimer();
    overlay.classList.add('hidden');
    try { document.body.classList.remove('mj-career-run'); } catch { /* ignore */ }
    let res: CareerRunResult = { score: null, dnf: true };
    let err = false;
    try {
      res = (await hooks.runCompetition(kind, ctx)) || { score: null, dnf: true };
    } catch (e) {
      err = true;
      res = { score: null, dnf: true, note: `the run hook failed: ${(e as Error)?.message || 'unknown'}` };
    }
    busy = false;
    // The career can be erased while a run is in flight (Tuning → Settings → ERASE CAREER DATA
    // clears the engine and closes the overlay): there is nothing left to submit or reveal, so
    // drop the overlay instead of re-opening it on a career that no longer exists.
    if (!hasCareer()) { api_close(); return { res, err }; }
    // THE PLAYER'S OWN EXIT WHILE THE RUN WAS IN FLIGHT (Escape on the overlay, or main.ts
    // settling the run as a DNS on close): the overlay STAYS SHUT. Without this the
    // `remove('hidden')` below put the overlay's last screen back over the single-player menu
    // with `open` false — a zombie overlay that `isOpen()` denies and nothing can close.
    if (!open) return { res, err };
    overlay.classList.remove('hidden');
    return { res, err };
  }

  // ---- skills / freestyle: run, submit, reveal ----
  async function startRun(): Promise<void> {
    const cv = comp;
    if (!cv || busy) return;
    const kind = cv.kind;
    const ctx = ctxFor(kind);
    const { res } = await withRun(kind, ctx);
    if (!hasCareer()) return;             // erased mid-run: the engine is gone, nothing to submit
    if (!open) return;                    // the player closed the career mid-run: it stays closed
    // the damage report first: the engine rules on it and the result screen shows the banner
    reportDamage(res.damage);
    runNote = res.note || '';
    const score = res.dnf || res.score == null ? null : Number(res.score);
    const submitted = safe(() => C.submitScore(score == null || !isFinite(score as number) ? null : score), null);
    if (!submitted) {
      // the score was already in (the page was closed between the run and the reveal): pick the
      // reveal up with the engine's own number instead of refusing to continue. `currentCompetition()`
      // carries the player's side of the running competition (playerSubmitted / playerScore), so the
      // resume does not have to copy the whole career out of `state()`.
      const live = safe(() => C.currentCompetition(), null);
      const nx = safe(() => C.revealsAfterYourRun(), null);
      if (live && live.playerSubmitted && nx) {
        banner = { text: 'your score for this competition was already in', kind: 'info' };
        startReveal(cv, live.playerScore);
        return;
      }
      banner = { text: 'the score was refused by the engine', kind: 'bad' };
      const res2 = safe(() => C.finishCompetition(), null);
      comp = null; lastResult = res2;
      go(res2 ? 'compResult' : 'board');
      return;
    }
    startReveal(cv, score);
  }

  function startReveal(cv: CompetitionView, yourScore: number | null): void {
    const rows = cv.runners.map((slot, i) => {
      const before = cv.before.find((b) => b.id === slot.id);
      const ranBefore = i < cv.playerSlot;
      return {
        id: slot.id, driver: slot.driver, truckName: slot.truckName, isPlayer: slot.isPlayer,
        score: ranBefore && before ? before.score : null,
        ranBefore,
        state: (slot.isPlayer ? 'you' : ranBefore ? 'ran' : 'pending') as 'ran' | 'you' | 'pending',
      };
    });
    reveal = {
      kind: cv.kind, tier: cv.tier, rows, yourScore, field: cv.runners.length, done: false,
    };
    clearRevealTimer();
    revealTimer = window.setInterval(() => stepReveal(), REVEAL_MS);
    go('reveal');
  }

  /** One competitor after the player lands on the board (the engine pops them one at a time). */
  function stepReveal(): boolean {
    const rv = reveal;
    if (!rv) return true;
    if (rv.done) return true;
    const nx = safe(() => C.revealsAfterYourRun(), null);
    if (!nx || nx.done || !nx.reveal) {
      rv.done = true;
      clearRevealTimer();
      render();
      return true;
    }
    const r = rv.rows.find((x) => x.id === (nx.reveal as Reveal).id);
    if (r) { r.score = nx.reveal.score; r.state = 'ran'; }
    if (nx.remaining <= 0) { rv.done = true; clearRevealTimer(); }
    render();
    return false;
  }

  function skipReveal(): void {
    const rv = reveal;
    if (!rv) return;
    clearRevealTimer();
    let guard = 0;
    while (!rv.done && guard++ < 64) {
      const nx = safe(() => C.revealsAfterYourRun(), null);
      if (!nx || nx.done || !nx.reveal) { rv.done = true; break; }
      const r = rv.rows.find((x) => x.id === (nx.reveal as Reveal).id);
      if (r) { r.score = nx.reveal.score; r.state = 'ran'; }
      if (nx.remaining <= 0) { rv.done = true; break; }
    }
    rv.done = true;
    render();
  }

  function finishComp(): void {
    clearRevealTimer();
    // the engine writes the save inside finishCompetition() (recordCompetition persists) — the UI
    // must NOT save again; a reload here resumes at the next slot, not inside this competition
    const res = safe(() => C.finishCompetition(), null);
    comp = null;
    reveal = null;
    lastResult = res;
    if (!res) { banner = { text: 'the competition could not be closed', kind: 'bad' }; go('board'); return; }
    go('compResult');
  }

  // ---- racing: one heat per round, then the bracket is decided ----
  async function raceHeat(): Promise<void> {
    const cv = comp;
    if (!cv || busy) return;
    const b = safe(() => C.bracket(), null);
    if (!b) return;
    if (!b.alive || b.complete) { finishComp(); return; }
    const round = b.round + 1;
    const { res } = await withRun('racing', ctxFor('racing', round));
    if (!hasCareer()) return;             // erased mid-run: the engine is gone, nothing to submit
    if (!open) return;                    // the player closed the career mid-run: it stays closed
    reportDamage(res.damage);
    runNote = res.note || '';
    if (!res.won && res.dnf) runNote = runNote || 'did not finish the heat';
    const nb = safe(() => C.submitRaceRound(!!res.won, res.timeMs), null);
    if (!nb) {
      banner = { text: 'the engine refused the heat', kind: 'bad' };
      finishComp();
      return;
    }
    if (!nb.alive || nb.complete) {
      banner = res.won
        ? { text: `you won the ${b.roundName}`, kind: 'info' }
        : { text: `knocked out in the ${b.roundName}`, kind: 'info' };
      render();
      return;
    }
    // another round to run
    banner = res.won ? { text: `you won the ${b.roundName} — on to the ${safe(() => C.bracket()?.roundName || 'next round', 'next round')}`, kind: 'info' } : null;
    render();
  }

  function endEventNow(): void {
    const sum = safe(() => C.endEvent(), null);
    comp = null;
    reveal = null;
    lastResult = null;
    lastDamage = null;
    lastSummary = sum;
    if (!sum) { banner = { text: 'the event could not be closed', kind: 'bad' }; go('board'); return; }
    go('eventResult');
  }

  function acceptOffer(id: string): void {
    const p = safe(() => C.acceptOffer(id), null);
    if (!p) { banner = { text: 'that offer is no longer on the table', kind: 'bad' }; render(); return; }
    banner = { text: `signed — you drive the ${p.truckName} for ${p.teamOrg}`, kind: 'info' };
    render();
  }

  function stayIndependent(): void {
    safe(() => C.declineOffers(), null);
    banner = { text: 'stayed independent — no team, no livery', kind: 'info' };
    render();
  }

  function nextSeason(): void {
    const sv = safe(() => C.startNextSeason(), null);
    if (!sv) { banner = { text: 'the next season could not start', kind: 'bad' }; render(); return; }
    lastSeason = { summary: null };
    lastSummary = null;
    banner = { text: `season ${sv.season} — ${sv.label}`, kind: 'info' };
    go('hub');
  }

  function wipeCareer(): void {
    // ERASE ALL CAREER DATA: the save, the in-memory career AND the per-tab reload-resume note.
    // (`C.reset()` alone leaves `sessionStorage['mj-career-resume']` behind, so the next reload
    // re-opens a career that no longer exists.) `wipeAll()` fires `mj-career-wipe`, which
    // `onCareerWipe()` below picks up to drop this overlay's own screen state.
    const rep = safe(() => C.wipeAll('career-hub'), null);
    confirmWipe = false;
    comp = null; reveal = null; lastResult = null; lastSummary = null; lastSeason = { summary: null };
    lastDamage = null;
    banner = null;
    teamDraft = 'INDEPENDENT';
    screen = null;
    go('home');
    if (rep && rep.had) console.info('[career] erased — every season, title, offer and save is gone', rep);
  }

  /**
   * The career was erased from somewhere else (the Tuning panel's SETTINGS row, or a probe): drop
   * every screen the overlay was holding on to. It does NOT close the overlay — whoever wiped
   * decides that (the settings row closes it so the game goes back to the menu).
   */
  function onCareerWipe(): void {
    clearRevealTimer();
    stopSend();
    stopCopyTick();
    copy = null;
    busy = false;
    comp = null; reveal = null; lastResult = null; lastSummary = null; lastSeason = { summary: null };
    lastDamage = null; runNote = '';
    confirmWipe = false; banner = null; screen = null;
    teamDraft = 'INDEPENDENT';
    if (open) render();
  }
  try {
    const w = window as unknown as Record<string, unknown>;
    const prev = w.__mjCareerWipe as (() => void) | undefined;
    if (typeof prev === 'function') window.removeEventListener('mj-career-wipe', prev);
    w.__mjCareerWipe = onCareerWipe;
    window.addEventListener('mj-career-wipe', onCareerWipe);
  } catch { /* ignore */ }

  /**
   * A TRACK SWITCH FOR THE NEXT COMPETITION (main.ts fires `mj-career-resume` with the resume note
   * once the overlay is back up after the reload). The board already marks the competition the
   * switch was for as NEXT — the engine still has it open — so this only says so in words, with the
   * competition the note names, that the player is looking at the same event on a new level.
   */
  function onCareerResume(ev: Event): void {
    const n = (ev as CustomEvent).detail as { trackId?: string; kind?: string; day?: number } | undefined;
    if (!n || !hasCareer()) return;
    const label = KIND_LABEL[String(n.kind || '') as CompetitionKind];
    if (!label) return;                       // no competition in the note (an event-level prime)
    const day = Number(n.day);
    const where = Number.isFinite(day) && day > 0 ? ` — DAY ${day} · ${label.toUpperCase()} IS NEXT` : ` — ${label.toUpperCase()} IS NEXT`;
    banner = { text: `the level is ready for the next competition${where}`, kind: 'info' };
    if (open) render();
  }
  try {
    const w = window as unknown as Record<string, unknown>;
    const prev = w.__mjCareerResume as ((e: Event) => void) | undefined;
    if (typeof prev === 'function') window.removeEventListener('mj-career-resume', prev);
    w.__mjCareerResume = onCareerResume;
    window.addEventListener('mj-career-resume', onCareerResume);
  } catch { /* ignore */ }

  function toBoardScreen(): void {
    if (!hasCareer()) { go('home'); return; }
    go(safe(() => C.progress().eventRunning, false) ? 'board' : 'hub');
  }

  // =====================================================================================
  // Wiring: one delegated listener for every button in the body
  // =====================================================================================

  overlay.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement | null;
    const btn = t && (t.closest ? (t.closest('[data-act]') as HTMLElement | null) : null);
    const act = btn ? btn.getAttribute('data-act') : null;
    if (!act) return;
    ev.preventDefault();
    switch (act) {
      case 'close': api_close(); break;
      case 'pickBody': {
        const id = btn?.getAttribute('data-id') || '';
        if (id) bodyDraft = id;
        const inp = document.getElementById('cTeam') as HTMLInputElement | null;
        if (inp) teamDraft = inp.value.toUpperCase();
        render();
        break;
      }
      case 'confirmNew': startCareer(); break;
      case 'briefing': {
        const from = btn?.getAttribute('data-from') || 'home';
        briefBack = from === 'hub' ? 'hub' : 'home';
        go('briefing');
        break;
      }
      case 'briefDone': leaveBriefing(); break;
      case 'goHub': go('hub'); break;
      case 'nextEvent': void nextEvent(); break;
      case 'nextComp': nextComp(); break;
      case 'startRun': void startRun(); break;
      case 'raceHeat': void raceHeat(); break;
      case 'finishComp': finishComp(); break;
      case 'skipReveal': skipReveal(); break;
      case 'showResult': finishComp(); break;
      case 'forfeit': forfeit(comp?.kind || 'skills', comp?.reason || 'did not start'); break;
      case 'endEvent': endEventNow(); break;
      case 'continue': {
        if (current() === 'compResult') { banner = null; lastResult = null; go(null); }
        else if (current() === 'eventResult') {
          // FINISHING AN EVENT KEEPS THE PLAYER IN CAREER MODE. Nothing here closes the overlay or
          // shows the menu — the engine's phase picks the next CAREER screen and the only way out
          // is the career's own CLOSE / BACK / Escape:
          //   'series'      -> the hub (the next event, or its board)
          //   'worldfinals' -> the World Finals screen (qualified; it was the last event)
          //   'offseason' / 'offers' -> the season end (final standings, offers, NEXT SEASON)
          banner = null;
          lastSummary = null;
          const phase = safe(() => C.progress().phase, 'series');
          if (phase === 'worldfinals') go('wf');
          else if (phase === 'offseason' || phase === 'offers') endSeasonNow();
          else go(null);
        } else go(null);
        break;
      }
      case 'goWf': void goWorldFinals(); break;
      case 'toHub': go('hub'); break;
      case 'toBoard': toBoardScreen(); break;
      case 'acceptOffer': acceptOffer(btn?.getAttribute('data-id') || ''); break;
      case 'stayIndep': stayIndependent(); break;
      case 'nextSeason': nextSeason(); break;
      case 'wipeAsk': confirmWipe = true; render(); break;
      case 'wipeNo': confirmWipe = false; render(); break;
      case 'wipeYes': wipeCareer(); break;
      // ---- career copy (src/careerSync.ts) ----
      case 'sendCopy': startSendCopy(); break;
      case 'recvLookup': void recvLookup(); break;
      case 'copyReplace': copyReplace(); break;
      case 'copyDone': leaveCopy(true); break;
      case 'copyCancel': leaveCopy(false); break;
      default: break;
    }
  });

  // the team-name field: uppercase as it is typed, and the CONFIRM button follows its length
  overlay.addEventListener('input', (ev) => {
    const t = ev.target as HTMLInputElement | null;
    if (!t) return;
    // the COPY CODE field: uppercase as it is typed, and RECEIVE lights up on a full code. A paste
    // of "MJ-9KQ4RT" is accepted as it is (`normCodeInput` drops the prefix).
    if (t.id === 'cRecvCode') {
      const up = t.value.toUpperCase();
      if (up !== t.value) {
        const pos = t.selectionStart;
        t.value = up;
        try { t.setSelectionRange(pos, pos); } catch { /* ignore */ }
      }
      recvDraft = t.value;
      const ready = SY.normCodeInput(recvDraft).length === SY.SYNC_CODE_LEN;
      const btn = document.getElementById('cRecvGo') as HTMLButtonElement | null;
      if (btn) {
        btn.disabled = !ready;
        btn.classList.toggle('primary', ready);
      }
      return;
    }
    if (t.id !== 'cTeam') return;
    const up = t.value.toUpperCase();
    if (up !== t.value) {
      const pos = t.selectionStart;
      t.value = up;
      try { t.setSelectionRange(pos, pos); } catch { /* ignore */ }
    }
    teamDraft = up;
    const ok = teamDraft.trim().length >= 2 && teamDraft.trim().length <= 14;
    const btn = document.getElementById('cConfirm') as HTMLButtonElement | null;
    if (btn) btn.disabled = !ok;
    const hint = document.getElementById('cTeamHint');
    if (hint) {
      hint.textContent = ok
        ? '2–14 characters, uppercase. This is the name on the scoreboard.'
        : 'the team name has to be 2–14 characters (the game shows it on the scoreboard)';
    }
  });

  overlay.addEventListener('keydown', (ev) => {
    const e = ev as KeyboardEvent;
    const t = e.target as HTMLInputElement | null;
    if (e.key === 'Enter' && t && t.id === 'cTeam') { e.preventDefault(); startCareer(); }
    if (e.key === 'Enter' && t && t.id === 'cRecvCode') { e.preventDefault(); void recvLookup(); }
    if (e.key === 'Escape') { e.preventDefault(); api_close(); }
  });

  const api = {
    open: api_open,
    close: api_close,
    isOpen: () => open && !overlay.classList.contains('hidden'),
    refresh,
    screen: () => current(),
    /** The copy flow's state (null when the career screens are showing) — for probes and tests. */
    copy: () => (copy ? {
      mode: copy.mode, code: copy.code, msg: copy.msg,
      summary: copy.summary || null, save: copy.save ? copy.save.length : 0,
      broker: copy.broker || '', ms: copy.ms || 0,
      send: sendSession ? { code: sendSession.code, brokers: sendSession.brokers(), acks: sendSession.acks(), rounds: sendSession.rounds(), bytes: sendSession.bytes } : null,
    } : null),
    contract: {
      hooks: ['runCompetition(kind, ctx)', 'loadTrack(trackId, trackName)', 'onClose()'],
      ctx: ['day', 'round?', 'trackId', 'trackName', 'playerPos', 'field'],
      result: ['score?', 'won?', 'timeMs?', 'damage?', 'dnf?', 'note?'],
      save: C.SAVE_KEY,
      damageForced: C.careerDamageForced,
      copy: {
        topic: `${SY.SYNC_TOPIC_ROOT}/<CODE>`, codeLen: SY.SYNC_CODE_LEN, ttlMs: SY.SYNC_TTL_MS,
        brokers: SY.SYNC_BROKERS, retained: true, ack: 'empty retained payload',
      },
    },
  };

  // the menu's CAREER button (index.html) opens the hub. Bound by whichever instance is created
  // last, so a re-created UI (HMR, a second mount) never leaves the pill pointing at a dead one.
  try {
    const btn = document.getElementById('careerBtn') as (HTMLElement & { __careerOpen?: () => void }) | null;
    if (btn) {
      if (btn.__careerOpen) btn.removeEventListener('click', btn.__careerOpen);
      const handler = () => api_open();
      btn.__careerOpen = handler;
      btn.addEventListener('click', handler);
      btn.setAttribute('data-career-bound', '1');
      // it is a mode entry: keep it out of the tab order only while it has nothing to open
      btn.setAttribute('aria-haspopup', 'dialog');
    }
  } catch { /* the menu may not be in the DOM yet */ }

  try { (window as unknown as Record<string, unknown>).__CAREER_UI = api; } catch { /* ignore */ }
  // make sure the career in localStorage is in memory before the first paint
  safe(() => C.load(), null);

  return api;
}

// (no module-level state: everything lives inside createCareerUi's closure)
