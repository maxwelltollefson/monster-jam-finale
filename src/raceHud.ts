/**
 * src/raceHud.ts — every pixel of RACE mode. Self-contained, like src/trackPicker.ts: it injects
 * its own <style> and its own DOM, so index.html needs no markup for any of it.
 *
 * Three things live here:
 *   1. the racing HUD strip — ONE row: the start tree's lamps, the live gap in seconds (that is
 *      the position readout: signed, green = you are ahead), your clock, the lap chip when the
 *      layout has laps, and the next gate as a rotated arrow + distance; a 6 px progress bar with
 *      one marker per truck sits under it (the markers ARE the "you / opp" percentages),
 *   2. the start tree (three bulbs + a big green GO), and the FINISH banner,
 *   3. the bracket overlay — the 8-truck single-elimination grid (QUARTERFINALS / SEMIFINALS /
 *      FINAL) with who advanced and with what time, the player's next opponent, and a trophy
 *      when the player wins the final.
 *
 * SIZING (the player: "make the racing screen way more narrow … I can't see when driving for
 * racing"): the strip is a readout over the LIVE VIEW, so it is judged by how little of the
 * screen it takes, not by how much it can hold. The previous layout measured 155 px tall at
 * 390x844 (y 92..247 = 17.2 % of the viewport) and 114 px of a 390 px tall landscape phone
 * (16.9 %): a truck-name block, a reaction-time row, a "YOU 0 % / OPP 3 %" line under the bar
 * and a full-width "NEXT: CHECKPOINT 68 m" line, all stacked. What a driver reads at a glance is
 * am I ahead, how far to the next gate, which lap — so:
 *   - the strip is ONE row (y 88..133 at 390x844 = 5.4 % of the viewport) plus a 6 px bar,
 *   - the gap pill is the loudest thing in it (14 px/900) and the clock is 17 px/900,
 *   - the next gate stays UNMISTAKABLE (SKILL: "race guidance must be unmistakable"): the rotated
 *     arrow in a gold chip with the gate and the distance, right-aligned on the same row; only
 *     the redundant "NEXT:" prefix and the second line went,
 *   - everything that is not a driving readout (round name, opponent, reaction time, penalties)
 *     moved to a 9 px line that is shown ONLY while the truck is standing still — the staging
 *     phase and the finish (.rh-idle) — so the strip is 45 px while driving, 59 px at the line.
 *
 * `body.mj-racing` (set by setVisible) hides the freestyle `#title` / `#chassis` / `#scoreBadge`
 * panels — suspension travel and the judges' score mean nothing in a race — and index.html keys
 * #pauseBtn / #dmg off the strip's height, so keep those two numbers in step with this file.
 */

const STYLE_ID = 'mjRaceCss';
const HUD_ID = 'mjRaceHud';
const BANNER_ID = 'mjRaceBanner';
const GO_ID = 'mjRaceGo';
const BRACKET_ID = 'mjRaceBracket';

export interface RaceHudView {
  active: boolean;
  phase: 'idle' | 'grid' | 'racing' | 'done';
  /**
   * @deprecated — the race start is a LIGHT SEQUENCE, not a countdown. There is no 3-2-1 anywhere
   * in Monster Jam (docs/MONSTER-JAM-RACING-RULES.md §1), so `Race.view()` returns 0 here and the
   * field is kept only so a probe that reads `.countdown` still compiles. Use `startLight`.
   */
  countdown: number;
  /**
   * THE START TREE'S STATE, one lamp at a time: 'dark' before a heat is armed / after it ends,
   * 'hold' (red — nobody may fire) -> 'fire' (one yellow — start it up) -> 'staged' (two yellow —
   * on the line) -> 'green' (go), and 'foul' when the player left the line before the green.
   */
  startLight: 'dark' | 'hold' | 'fire' | 'staged' | 'green' | 'foul';
  /** Seconds spent in the current tree state (a blink or a fade — never a number on screen). */
  startLightT: number;
  /** Reaction times (s from the green light to first forward motion); null until measured. */
  playerReact: number | null;
  aiReact: number | null;
  /** Penalties accrued this run (seconds): added to the time at the FINISH. */
  playerPenaltyS: number;
  aiPenaltyS: number;
  /** The times BEFORE the penalty, so the HUD can print "11.85 +5 = 16.85" like the real call. */
  playerRawTime: number | null;
  aiRawTime: number | null;
  /** Seconds of GO! still to flash. */
  goFlash: number;
  roundName: string;
  heatLabel: string;
  trackName: string;
  playerName: string;
  playerTruck: string;
  oppName: string;
  elapsed: number;
  playerTime: number | null;
  aiTime: number | null;
  playerFrac: number;
  aiFrac: number;
  playerLap: number;
  aiLap: number;
  laps: number;
  lapLength: number;
  /** Gap in seconds: positive = the player is ahead. */
  gapS: number;
  gapLeader: 'player' | 'ai';
  winner: 'player' | 'ai' | null;
  finished: boolean;
  aiSpeedMph: number;
  /** "Where do I go": the next gate's name, its distance along the lane (m) and its bearing
   *  relative to the camera's forward, in degrees (positive = to the driver's right). */
  hintLabel: string;
  hintDistM: number;
  hintRelDeg: number;
}

export interface BracketTruckView {
  slot: number;
  name: string;
  driver: string;
  rating: number;
  isPlayer: boolean;
}

export interface BracketHeatView {
  a: number;
  b: number;
  timeA: number | null;
  timeB: number | null;
  winner: number | null;
  simulated: boolean;
  isPlayerHeat: boolean;
  label: string;
}

export interface BracketRoundView {
  key: string;
  name: string;
  current: boolean;
  heats: BracketHeatView[];
}

export interface BracketView {
  trucks: BracketTruckView[];
  rounds: BracketRoundView[];
  roundIdx: number;
  playerSlot: number;
  playerOut: boolean;
  outRound: number | null;
  champion: number | null;
  done: boolean;
  headline: string;
  sub: string;
  winnerText?: string;
  /** True only when the player won the final (the trophy + celebration). */
  playerWon?: boolean;
  /** Label for the overlay's primary button ("NEXT ROUND" / "RUN THE FINAL"). */
  nextLabel?: string;
}

export interface RaceHudHooks {
  onNextRound: () => void;
  onExit: () => void;
  onRematch: () => void;
}

export interface RaceHudApi {
  update(v: RaceHudView): void;
  banner(text: string, kind: 'win' | 'lose' | 'go' | 'info'): void;
  showBracket(b: BracketView | null): void;
  setVisible(v: boolean): void;
  /** The strip element (tests hit-test it). */
  el(): HTMLElement | null;
  bracketEl(): HTMLElement | null;
}

const CSS = `
/* ---------- racing HUD strip (replaces the freestyle panels while racing) ---------- */
body.mj-racing #title, body.mj-racing #chassis, body.mj-racing #scoreBadge { display: none !important; }
/* THE STRIP: ONE row + a 6 px progress bar, pinned to the top edge inside the safe area. Every
   item in the row is a driving readout — the second (9 px) line exists only while the truck is
   standing still (start-line staging / the finish), see .rh-idle. */
#${HUD_ID} {
  position: fixed; top: calc(88px + var(--safe-t, 0px));
  left: calc(12px + var(--safe-l, 0px)); right: calc(12px + var(--safe-r, 0px));
  z-index: 12; pointer-events: none; display: none;
  background: rgba(8,10,14,.60); border: 1px solid rgba(255,255,255,.12); border-radius: 12px;
  padding: 4px 8px 5px; backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
  font-variant-numeric: tabular-nums; color: #fff;
}
#${HUD_ID}.on { display: block; }
#${HUD_ID} .rhLine { display: flex; align-items: center; gap: 6px; min-width: 0; }
/* the start tree: three lamps, ONE lit at a time — a real Monster Jam tree is hold/red ->
   fire/amber -> staged/amber -> green, never a 3-2-1 (docs/MONSTER-JAM-RACING-RULES.md §1) */
#${HUD_ID} .rhTree { flex: 0 0 auto; display: inline-flex; gap: 2px; align-items: center; }
#${HUD_ID} .rhTree b { width: 6px; height: 6px; border-radius: 50%; background: rgba(255,255,255,.14); }
#${HUD_ID} .rhTree b.on { background: #ffb020; box-shadow: 0 0 7px rgba(255,176,32,.95); }
#${HUD_ID} .rhTree b.red { background: #ff3b30; box-shadow: 0 0 8px rgba(255,59,48,.95); }
#${HUD_ID} .rhTree b.foul { background: #ff2d20; box-shadow: 0 0 12px rgba(255,45,32,1); }
#${HUD_ID} .rhTree b.go { background: #39d353; box-shadow: 0 0 9px rgba(57,211,83,1); }
#${HUD_ID} .rhTree b.blink { animation: mjRaceBlink .42s steps(2, end) infinite; }
@keyframes mjRaceBlink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: .22; } }
/* THE POSITION READOUT: one pill, signed, green = you are ahead. It is the loudest thing in the
   row (14 px/900) because "am I ahead?" is the question a racing driver asks most. */
#${HUD_ID} .rhGap { flex: 0 0 auto; line-height: 1; font-size: 14px; font-weight: 900;
  letter-spacing: .4px; padding: 4px 7px; border-radius: 999px; white-space: nowrap;
  background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.14); }
#${HUD_ID} .rhGap.ahead { color: #5ee07f; border-color: rgba(52,199,89,.5); }
#${HUD_ID} .rhGap.behind { color: #ff7a70; border-color: rgba(255,69,58,.5); }
/* your clock: elapsed while the heat is on, the official time (green) once you cross */
#${HUD_ID} .rhTime { flex: 0 0 auto; line-height: 1; font-size: 17px; font-weight: 900;
  letter-spacing: .3px; }
#${HUD_ID} .rhTime.done { color: #5ee07f; }
/* the lap chip: only there when the layout actually has laps — a one-lap sprint has nothing to
   say, and the strip's height does not change either way */
#${HUD_ID} .rhLap { flex: 0 0 auto; font-size: 9.5px; font-weight: 800; letter-spacing: 1.2px;
  text-transform: uppercase; opacity: .62; white-space: nowrap; }
/* THE NEXT GATE — the one thing that must never be missing (he could not tell where to go
   racing). A gold chip on the right of the same row: the arrow rotated to the gate's bearing plus
   the gate's name and its distance. It ellipsises rather than wrapping onto a second line. */
#${HUD_ID} .rhHint { flex: 0 1 auto; min-width: 0; margin-left: auto; display: none;
  align-items: center; gap: 5px; padding: 3px 8px 3px 6px; border-radius: 999px;
  background: rgba(255,186,32,.20); border: 1px solid rgba(255,186,32,.52); }
#${HUD_ID} .rhHint.on { display: flex; }
#${HUD_ID} .rhArrow { flex: 0 0 auto; width: 16px; height: 16px; transform-origin: 50% 50%;
  transition: transform .12s linear; }
#${HUD_ID} .rhArrow svg { display: block; width: 16px; height: 16px; }
#${HUD_ID} .rhHintTxt { flex: 0 1 auto; min-width: 0; line-height: 1; font-size: 12px;
  font-weight: 900; letter-spacing: .7px; color: #ffe27a; white-space: nowrap; overflow: hidden;
  text-overflow: ellipsis; }
/* progress: a 6 px bar with one marker per truck (those two dots say "you 42 % / opp 38 %"
   without a second line of text under it) */
#${HUD_ID} .rhBar { position: relative; height: 6px; border-radius: 4px; margin-top: 4px;
  background: rgba(255,255,255,.16); border: 1px solid rgba(255,255,255,.20); overflow: visible; }
#${HUD_ID} .rhBar .rhFill { position: absolute; inset: 0 auto 0 0; width: 0%; border-radius: 4px;
  background: linear-gradient(90deg, rgba(255,212,0,.55), rgba(255,212,0,.16)); }
#${HUD_ID} .rhMark { position: absolute; top: 50%; width: 9px; height: 9px; border-radius: 50%;
  margin: -4.5px 0 0 -4.5px; border: 1.5px solid rgba(0,0,0,.6); transition: left .08s linear; }
#${HUD_ID} .rhMark.you { background: #ffd400; box-shadow: 0 0 7px rgba(255,212,0,.85); z-index: 2; }
#${HUD_ID} .rhMark.ai { background: #ff5b5b; box-shadow: 0 0 7px rgba(255,91,91,.85); z-index: 1; }
#${HUD_ID} .rhBar .rhFlag { position: absolute; right: -2px; top: -3px; width: 8px; height: 12px;
  border-left: 2px solid rgba(255,255,255,.75); }
/* STAGING / RESULT LINE: round · opponent · reaction time · penalties. Never on screen while the
   truck is moving — the strip is 45 px then and 59 px at the line. */
#${HUD_ID} .rhMeta { display: none; margin-top: 3px; font-size: 9px; font-weight: 800;
  letter-spacing: 1.2px; text-transform: uppercase; opacity: .66; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis; }
#${HUD_ID}.rh-idle .rhMeta { display: block; }

/* ---------- GO! + banner ---------- */
#${GO_ID} { position: fixed; left: 50%; top: 40%; transform: translate(-50%,-50%) scale(.9);
  z-index: 14; pointer-events: none; opacity: 0; font-size: clamp(56px, 16vw, 132px);
  font-weight: 900; letter-spacing: 4px; color: #39d353;
  text-shadow: 0 0 34px rgba(57,211,83,.85), 0 6px 26px rgba(0,0,0,.7); transition: opacity .12s; }
#${GO_ID}.on { opacity: 1; transform: translate(-50%,-50%) scale(1.04); }
#${BANNER_ID} { position: fixed; left: 50%; top: 44%; transform: translate(-50%,-50%);
  z-index: 15; pointer-events: none; text-align: center; opacity: 0;
  font-size: clamp(26px, 7vw, 54px); font-weight: 900; letter-spacing: 2px; line-height: 1.1;
  text-shadow: 0 4px 30px rgba(0,0,0,.85); }
#${BANNER_ID}.on { animation: mjRaceBanner 3.4s ease-out forwards; }
#${BANNER_ID}.win { color: #ffd400; }
#${BANNER_ID}.lose { color: #ff6b6b; }
#${BANNER_ID}.go { color: #39d353; }
#${BANNER_ID}.info { color: #fff; }
@keyframes mjRaceBanner {
  0% { opacity: 0; transform: translate(-50%,-50%) scale(.86); }
  10% { opacity: 1; transform: translate(-50%,-50%) scale(1); }
  78% { opacity: 1; }
  100% { opacity: 0; transform: translate(-50%,-50%) scale(1.02); }
}

/* ---------- bracket overlay ---------- */
#${BRACKET_ID} {
  position: fixed; inset: 0; z-index: 52; display: none; align-items: center; justify-content: center;
  padding: calc(14px + var(--safe-t, 0px)) calc(12px + var(--safe-r, 0px))
           calc(14px + var(--safe-b, 0px)) calc(12px + var(--safe-l, 0px));
  background: rgba(4,6,10,.78); backdrop-filter: blur(9px); -webkit-backdrop-filter: blur(9px);
}
#${BRACKET_ID}.on { display: flex; }
#${BRACKET_ID} .brCard {
  width: min(880px, 100%); max-height: 100%; display: flex; flex-direction: column; overflow: hidden;
  background: rgba(8,10,14,.94);
  border: 1px solid rgba(255,255,255,.12); border-radius: 18px;
  padding: 16px 14px 14px; box-shadow: 0 30px 90px rgba(0,0,0,.65); color: #fff;
  font-variant-numeric: tabular-nums;
}
/* the middle scrolls, the header and the button row stay put: on a phone the CTA is always on
   screen and never rides over a heat card */
#${BRACKET_ID} .brScroll { flex: 1 1 auto; min-height: 0; overflow-y: auto;
  -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
#${BRACKET_ID} .brBrand { font-size: 9px; letter-spacing: 4px; text-transform: uppercase; opacity: .5; }
#${BRACKET_ID} h2 { margin: 4px 0 2px; font-size: clamp(20px, 3vw, 30px); font-weight: 900;
  letter-spacing: 1px; }
#${BRACKET_ID} h2.win { color: #ffd400; }
#${BRACKET_ID} h2.out { color: #ff6b6b; }
#${BRACKET_ID} .brSub { font-size: 10px; letter-spacing: 2px; text-transform: uppercase;
  opacity: .6; margin-bottom: 10px; }
#${BRACKET_ID} .brGrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
#${BRACKET_ID} .brRound { min-width: 0; }
#${BRACKET_ID} .brRound h3 { margin: 0 0 5px; font-size: 9px; letter-spacing: 1.8px;
  text-transform: uppercase; opacity: .62; font-weight: 800; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis; }
#${BRACKET_ID} .brRound.cur h3 { opacity: 1; color: #ffd400; }
#${BRACKET_ID} .brHeat { border: 1px solid rgba(255,255,255,.10); border-radius: 10px;
  background: rgba(255,255,255,.04); padding: 5px 6px; margin-bottom: 6px; min-width: 0; }
#${BRACKET_ID} .brHeat.mine { border-color: rgba(255,212,0,.45);
  background: linear-gradient(90deg, rgba(255,212,0,.12), rgba(255,212,0,.02)); }
#${BRACKET_ID} .brHeat.pending { opacity: .5; }
#${BRACKET_ID} .brHeat .brHLabel { font-size: 8px; letter-spacing: 1.6px; text-transform: uppercase;
  opacity: .45; margin-bottom: 3px; }
#${BRACKET_ID} .brSide { display: flex; align-items: baseline; gap: 5px; padding: 2px 0;
  font-size: 10.5px; line-height: 1.25; min-width: 0; }
#${BRACKET_ID} .brSide .brNm { flex: 1 1 auto; min-width: 0; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
#${BRACKET_ID} .brSide .brTm { flex: 0 0 auto; font-size: 9.5px; opacity: .72; }
#${BRACKET_ID} .brSide.won .brNm { font-weight: 900; color: #5ee07f; }
#${BRACKET_ID} .brSide.won .brTm { opacity: .95; color: #5ee07f; }
#${BRACKET_ID} .brSide.lost .brNm { opacity: .45; text-decoration: line-through;
  text-decoration-color: rgba(255,255,255,.35); }
#${BRACKET_ID} .brSide.you .brNm { color: #ffd400; }
#${BRACKET_ID} .brSide.you.won .brNm { color: #ffd400; }
#${BRACKET_ID} .brSide .brTick { flex: 0 0 auto; font-size: 9px; opacity: .9; }
#${BRACKET_ID} .brSide .brSim { flex: 0 0 auto; font-size: 8px; opacity: .4; letter-spacing: .6px; }
#${BRACKET_ID} .brTrophy { display: flex; flex-direction: column; align-items: center; gap: 2px;
  margin: 4px 0 12px; padding: 10px; border-radius: 14px;
  background: radial-gradient(circle at 50% 0%, rgba(255,212,0,.22), rgba(255,212,0,0) 70%);
  border: 1px solid rgba(255,212,0,.35); }
#${BRACKET_ID} .brTrophy svg { width: 54px; height: 54px; filter: drop-shadow(0 0 14px rgba(255,212,0,.7)); }
#${BRACKET_ID} .brTrophy .brTName { font-size: 15px; font-weight: 900; letter-spacing: 1px; color: #ffd400; }
#${BRACKET_ID} .brTrophy .brTSub { font-size: 9px; letter-spacing: 2.4px; text-transform: uppercase;
  opacity: .7; }
#${BRACKET_ID} .brFoot { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap;
  flex: 0 0 auto; padding: 6px 0 2px;
  background: linear-gradient(180deg, rgba(8,10,14,0), rgba(8,10,14,.96) 42%); }
#${BRACKET_ID} .brBtn { flex: 1 1 auto; min-height: 46px; padding: 10px 12px; border-radius: 12px;
  border: 1px solid rgba(255,255,255,.18); background: rgba(255,255,255,.07); color: #fff;
  font: inherit; font-size: 11px; font-weight: 900; letter-spacing: 2px; text-transform: uppercase;
  cursor: pointer; }
#${BRACKET_ID} .brBtn.primary { background: linear-gradient(90deg,#ffd400,#ff8a00); color: #14110a;
  border-color: transparent; }
#${BRACKET_ID} .brBtn:hover { background: rgba(255,255,255,.14); }
#${BRACKET_ID} .brBtn.primary:hover { filter: brightness(1.06); }
#${BRACKET_ID} .brBtn[disabled] { opacity: .4; cursor: default; }
#${BRACKET_ID} .brNote { margin-top: 9px; font-size: 9px; letter-spacing: 1.6px; text-transform: uppercase;
  opacity: .42; line-height: 1.65; }
@media (max-width: 520px) {
  /* a phone in portrait: three bracket columns leave ~110 px each, so the time goes on its own
     line under the name — a truncated "Meg..." is useless, the truck's name is the information */
  #${BRACKET_ID} .brSide { flex-wrap: wrap; row-gap: 0; }
  #${BRACKET_ID} .brSide .brNm { flex: 1 1 100%; font-size: 11px; }
  #${BRACKET_ID} .brSide .brTm { flex: 1 1 auto; text-align: right; font-size: 9.5px; }
  #${BRACKET_ID} .brSide .brTick { display: none; }
  #${BRACKET_ID} .brSide.won .brNm::before { content: '✓ '; color: #5ee07f; }
  #${BRACKET_ID} .brSide.you.won .brNm::before { color: #ffd400; }
}
@media (orientation: landscape) and (max-height: 560px) {
  #${BRACKET_ID} .brCard { padding: 10px 12px 10px; }
  #${BRACKET_ID} h2 { font-size: 20px; margin: 2px 0 0; }
  #${BRACKET_ID} .brSub { margin-bottom: 6px; }
  #${BRACKET_ID} .brBtn { min-height: 44px; padding: 8px 10px; }
  #${BRACKET_ID} .brTrophy { flex-direction: row; gap: 10px; padding: 6px 10px; margin: 2px 0 8px; }
  #${BRACKET_ID} .brTrophy svg { width: 34px; height: 34px; }
  /* landscape phone: the clock owns the top centre, the steering pad the lower left and the
     pedals the right column — the strip fits in the band between them. It is the SAME one row as
     in portrait (y 88..133 at 844x390, x 214..100vw-140), clear of every control. */
  #${HUD_ID} { top: calc(88px + var(--safe-t, 0px)); padding: 4px 8px 5px;
    left: calc(214px + var(--safe-l, 0px)); right: calc(140px + var(--safe-r, 0px)); }
}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const st = document.createElement('style');
  st.id = STYLE_ID;
  st.textContent = CSS;
  document.head.appendChild(st);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, text?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** "CHECKPOINT 2" -> "CP 2" so the gate chip fits beside the clock on a 320 px screen. */
function shortGate(label: string): string {
  const s = (label || '').trim();
  if (/^checkpoint/i.test(s)) {
    const rest = s.replace(/^checkpoint\s*/i, '');
    return rest ? `CP ${rest}` : 'CP';
  }
  return s;
}

/** The direction hint's arrow: a navigation glyph, rotated from JS to point at the next gate. */
const ARROW_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true">
  <path d="M12 2.2 20.6 21.4 12 16.8 3.4 21.4z" fill="#ffc21a" stroke="#1a1408"
        stroke-width="1.4" stroke-linejoin="round"/>
</svg>`;

const TROPHY_SVG = `<svg viewBox="0 0 64 64" aria-hidden="true">
  <defs><linearGradient id="mjTrophyG" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fff3a8"/><stop offset=".5" stop-color="#ffd400"/>
    <stop offset="1" stop-color="#c98a00"/></linearGradient></defs>
  <path d="M18 8h28v14a14 14 0 0 1-28 0z" fill="url(#mjTrophyG)"/>
  <path d="M18 12h-7a9 9 0 0 0 9 9M46 12h7a9 9 0 0 1-9 9" fill="none" stroke="#ffd400" stroke-width="3"/>
  <rect x="28" y="36" width="8" height="12" fill="url(#mjTrophyG)"/>
  <rect x="19" y="48" width="26" height="7" rx="2" fill="url(#mjTrophyG)"/>
  <path d="M32 14l2.6 5.6 6.1.8-4.4 4.3 1.1 6-5.4-3-5.4 3 1.1-6-4.4-4.3 6.1-.8z" fill="#7a4a00" opacity=".55"/>
</svg>`;

export function createRaceHud(hooks: RaceHudHooks): RaceHudApi {
  if (typeof document === 'undefined') {
    return {
      update() { /* no DOM */ }, banner() { /* no DOM */ }, showBracket() { /* no DOM */ },
      setVisible() { /* no DOM */ }, el() { return null; }, bracketEl() { return null; },
    };
  }
  ensureStyle();

  // ---------- HUD strip: ONE row + a progress bar ----------
  const hud = el('div');
  hud.id = HUD_ID;
  const line = el('div', 'rhLine');
  const tree = el('span', 'rhTree');
  // THREE LAMPS, ONE LIT AT A TIME — the real tree (hold / fire / staged / green), never a 3-2-1
  const bulbs: HTMLElement[] = [];
  for (let i = 0; i < 3; i++) { const b = el('b'); tree.appendChild(b); bulbs.push(b); }
  const gapEl = el('span', 'rhGap', '+0.0s');
  gapEl.id = 'rhGap';
  const youTime = el('span', 'rhTime', '0.00');
  youTime.id = 'rhYouTime';
  const lapEl = el('span', 'rhLap', '');
  // ---- direction hint: arrow glyph + "CP 40 m" / "FINISH 34 m" ----
  const hint = el('span', 'rhHint');
  const hintArrow = el('span', 'rhArrow');
  hintArrow.innerHTML = ARROW_SVG;
  const hintTxt = el('span', 'rhHintTxt', '');
  hint.append(hintArrow, hintTxt);
  line.append(tree, gapEl, youTime, lapEl, hint);
  // progress: the fill plus one marker per truck
  const bar = el('div', 'rhBar');
  const fill = el('i', 'rhFill');
  const youMark = el('b', 'rhMark you');
  const aiMark = el('b', 'rhMark ai');
  const flag = el('span', 'rhFlag');
  bar.append(fill, youMark, aiMark, flag);
  // staging / result line (round · opponent · reaction · penalty) — only while NOT driving
  const metaEl = el('div', 'rhMeta', '');
  hud.append(line, bar, metaEl);
  document.body.appendChild(hud);

  // ---------- GO! + banner ----------
  const goEl = el('div');
  goEl.id = GO_ID;
  goEl.textContent = 'GO!';
  document.body.appendChild(goEl);
  const bannerEl = el('div');
  bannerEl.id = BANNER_ID;
  document.body.appendChild(bannerEl);
  let bannerT = 0;

  // ---------- bracket overlay ----------
  const overlay = el('div');
  overlay.id = BRACKET_ID;
  const card = el('div', 'brCard');
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  let bracketBtnNext: HTMLButtonElement | null = null;
  let bracketBtnRematch: HTMLButtonElement | null = null;

  function showBracket(b: BracketView | null): void {
    if (!b) { overlay.classList.remove('on'); card.innerHTML = ''; bracketBtnNext = null; return; }
    card.innerHTML = '';
    // header (fixed): brand, headline, who is next
    const head = el('div', 'brHead');
    const brand = el('div', 'brBrand', 'Monster Jam · Racing');
    head.appendChild(brand);
    const h2 = el('h2', b.done && b.champion === b.playerSlot ? 'win' : (b.playerOut ? 'out' : undefined));
    h2.id = 'brHeadline';
    h2.textContent = b.headline || 'BRACKET';
    head.appendChild(h2);
    const sub = el('div', 'brSub');
    sub.id = 'brSub';
    sub.textContent = b.sub || '';
    head.appendChild(sub);
    card.appendChild(head);
    // the middle scrolls (trophy + the three rounds + the note); the header and the CTA do not
    const scroll = el('div', 'brScroll');
    card.appendChild(scroll);

    // the trophy: the player won the final (or, when they are out, a plain line naming the
    // champion — no gold for somebody else's win)
    if (b.playerWon) {
      const tr = el('div', 'brTrophy');
      tr.innerHTML = TROPHY_SVG;
      tr.appendChild(el('div', 'brTName', b.trucks[b.playerSlot]?.name ?? 'WINNER'));
      tr.appendChild(el('div', 'brTSub', 'BRACKET CHAMPION'));
      scroll.appendChild(tr);
    }

    const grid = el('div', 'brGrid');
    grid.id = 'brGrid';
    for (const r of b.rounds) {
      const sec = el('section', 'brRound' + (r.current ? ' cur' : ''));
      sec.dataset.round = r.key;
      sec.appendChild(el('h3', undefined, r.name));
      for (const h of r.heats) {
        const pending = h.a < 0 || h.b < 0;
        const heatEl = el('div', 'brHeat' + (h.isPlayerHeat ? ' mine' : '') + (pending ? ' pending' : ''));
        heatEl.appendChild(el('div', 'brHLabel', h.label));
        const sides: Array<[number, number | null]> = [[h.a, h.timeA], [h.b, h.timeB]];
        for (let i = 0; i < 2; i++) {
          const slot = sides[i][0], time = sides[i][1];
          const t = slot >= 0 ? b.trucks[slot] : null;
          const won = h.winner !== null && h.winner === slot;
          const lost = h.winner !== null && h.winner !== slot;
          const sideEl = el('div', 'brSide' + (won ? ' won' : '') + (lost ? ' lost' : '') + (t?.isPlayer ? ' you' : ''));
          sideEl.dataset.slot = String(slot);
          sideEl.appendChild(el('span', 'brTick', won ? '✓' : ''));
          sideEl.appendChild(el('span', 'brNm', t ? t.name : '—'));
          if (h.simulated && time != null) sideEl.appendChild(el('span', 'brSim', 'sim'));
          sideEl.appendChild(el('span', 'brTm', time != null ? time.toFixed(2) : ''));
          heatEl.appendChild(sideEl);
        }
        sec.appendChild(heatEl);
      }
      grid.appendChild(sec);
    }
    scroll.appendChild(grid);

    const footRow = el('div', 'brFoot');
    const next = el('button', 'brBtn primary');
    next.id = 'brNext';
    next.type = 'button';
    next.textContent = b.done || b.playerOut
      ? 'BACK TO MENU'
      : (b.nextLabel || (b.roundIdx >= b.rounds.length - 1 ? 'RUN THE FINAL' : 'NEXT ROUND'));
    next.addEventListener('click', () => {
      if (b.done || b.playerOut) hooks.onExit(); else hooks.onNextRound();
    });
    bracketBtnNext = next;
    const rematch = el('button', 'brBtn');
    rematch.id = 'brRematch';
    rematch.type = 'button';
    rematch.textContent = 'NEW BRACKET';
    rematch.addEventListener('click', () => hooks.onRematch());
    bracketBtnRematch = rematch;
    const exit = el('button', 'brBtn');
    exit.id = 'brExit';
    exit.type = 'button';
    exit.textContent = 'EXIT';
    exit.addEventListener('click', () => hooks.onExit());
    footRow.append(next, rematch, exit);

    const note = el('div', 'brNote');
    note.textContent = '8 trucks · quarterfinals, semifinals, final. Your heats are driven on the track; the other heats are simulated from each truck\'s rating against your measured pace. The bracket is saved — a reload picks it up again.';
    scroll.appendChild(note);

    // the button row lives OUTSIDE the scroller: always on screen, never riding over a heat card
    card.appendChild(footRow);

    overlay.classList.add('on');
    try { scroll.scrollTop = 0; } catch { /* ignore */ }
  }

  function banner(text: string, kind: 'win' | 'lose' | 'go' | 'info'): void {
    bannerEl.className = kind;
    bannerEl.textContent = text;
    // restart the CSS animation
    bannerEl.classList.remove('on');
    void bannerEl.offsetWidth;
    bannerEl.classList.add('on');
    bannerT = performance.now();
  }

  function update(v: RaceHudView): void {
    if (!v.active) return;
    // ---- THE START TREE: ONE lamp lit at a time, and it shows a STATE, not a count ----
    // hold  = red    (nobody may fire)
    // fire  = amber  (start it up)
    // staged= amber, blinking (on the line)
    // green = green  (go — the only thing that starts the clock)
    // foul  = red, blinking (you left the line before the green: DISQUALIFIED)
    for (let i = 0; i < 3; i++) bulbs[i].className = '';
    if (v.startLight === 'hold') bulbs[0].className = 'red';
    else if (v.startLight === 'fire') bulbs[1].className = 'on';
    else if (v.startLight === 'staged') bulbs[1].className = 'on blink';
    else if (v.startLight === 'green') bulbs[2].className = 'go';
    else if (v.startLight === 'foul') bulbs[0].className = 'foul blink';
    else if (v.phase === 'racing' || v.phase === 'done') bulbs[2].className = 'go';

    // ---- the position readout: ONE signed pill (green = you are ahead) ----
    const gap = Math.abs(v.gapS);
    gapEl.textContent = (v.gapS >= 0 ? '+' : '-') + gap.toFixed(1) + 's';
    gapEl.className = 'rhGap' + (v.gapS >= 0 ? ' ahead' : ' behind');
    gapEl.title = `${v.gapS >= 0 ? 'Ahead of' : 'Behind'} ${v.oppName || 'opponent'}`;

    // ---- your clock: elapsed while the heat is on, the official time (green) once you cross ----
    if (v.playerTime != null) {
      youTime.textContent = v.playerTime.toFixed(2);
      youTime.className = 'rhTime done';
    } else {
      youTime.textContent = v.elapsed.toFixed(2);
      youTime.className = 'rhTime';
    }

    // ---- the lap chip: only when the layout actually has laps ----
    if (v.laps > 1) {
      lapEl.style.display = '';
      lapEl.textContent = `LAP ${Math.min(v.laps, v.playerLap + 1)}/${v.laps}`;
    } else {
      lapEl.style.display = 'none';
      lapEl.textContent = '';
    }

    // ---- progress: the fill plus both trucks' markers. These two dots replace the old
    //      "YOU 0 % / OPP 3 %" line — the same information, in the bar instead of under it ----
    const py = (v.playerFrac * 100).toFixed(1) + '%';
    const ay = (v.aiFrac * 100).toFixed(1) + '%';
    if (youMark.style.left !== py) youMark.style.left = py;
    if (aiMark.style.left !== ay) aiMark.style.left = ay;
    const pf = (v.gapS >= 0 ? v.playerFrac : Math.min(v.playerFrac, v.aiFrac)) * 100;
    fill.style.width = pf.toFixed(1) + '%';

    // ---- direction hint: the arrow turned to the gate's bearing + "<GATE> 40 m" ----
    const live = v.phase === 'racing' || v.phase === 'grid';
    const hasHint = live && !!v.hintLabel;
    hint.classList.toggle('on', hasHint);
    if (hasHint) {
      const d = Math.max(0, Math.round(v.hintDistM));
      hintTxt.textContent = `${shortGate(v.hintLabel)} ${d} m`;
      const deg = Number.isFinite(v.hintRelDeg) ? v.hintRelDeg : 0;
      hintArrow.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    }

    // ---- the staging / result line: round, opponent, reaction time, penalties. Hidden while the
    //      truck is moving (.rh-idle off), so the strip is ONE row for the whole heat ----
    hud.classList.toggle('rh-idle', v.phase !== 'racing');
    const bits: string[] = [];
    // "QUARTERFINALS" + "HEAT 4" is the round; racing.ts sometimes already prefixes the heat
    // label with the round name, so drop a repeat rather than printing it twice
    const rn = (v.roundName || '').trim();
    const hl = (v.heatLabel || '').trim();
    let round = hl || rn || 'RACE';
    if (rn && hl && !hl.toUpperCase().includes(rn.toUpperCase())) round = `${rn} · ${hl}`;
    bits.push(round);
    if (v.oppName) bits.push(`vs ${v.oppName}`);
    if (v.playerReact != null) {
      const holeshot = v.aiReact != null && v.playerReact - v.aiReact < -0.005;
      bits.push(`RT ${v.playerReact.toFixed(3)}${holeshot ? ' · HOLESHOT' : ''}`);
    }
    if (v.aiTime != null) bits.push(`opp ${v.aiTime.toFixed(2)}`);
    if (v.playerPenaltyS > 0) {
      bits.push(v.playerRawTime != null
        ? `${v.playerRawTime.toFixed(2)} +${v.playerPenaltyS.toFixed(0)}s PEN`
        : `+${v.playerPenaltyS.toFixed(0)}s PEN`);
    }
    metaEl.textContent = bits.join(' · ');

    // GO! flash (the tree's green, shown big for ~1.5 s)
    const goOn = v.goFlash > 0 && v.phase === 'racing';
    goEl.classList.toggle('on', goOn);
    // nothing in the banner's animation is time-driven from JS: CSS owns it
    void bannerT;
  }

  function setVisible(on: boolean): void {
    hud.classList.toggle('on', !!on);
    document.body.classList.toggle('mj-racing', !!on);
    if (!on) {
      goEl.classList.remove('on');
      overlay.classList.remove('on');
      bannerEl.classList.remove('on');
      // give the freestyle title back its own wording
      const lbl = document.querySelector('#clock .lbl') as HTMLElement | null;
      if (lbl && lbl.textContent === 'Race') lbl.textContent = 'Freestyle';
    } else {
      const lbl = document.querySelector('#clock .lbl') as HTMLElement | null;
      if (lbl && lbl.textContent !== 'Race') lbl.textContent = 'Race';
    }
  }

  return {
    update,
    banner,
    showBracket,
    setVisible,
    el: () => hud,
    bracketEl: () => overlay,
  };
}
