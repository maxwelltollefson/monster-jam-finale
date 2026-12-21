import {
  Game, RunResult, JudgeCard, MoveRecord,
  loadLeaderboard, endReasonText, QUALIFY_TIME, EVENT_TIME, FINISH_WINDOW,
} from './game';

const $ = (id: string) => document.getElementById(id) as HTMLElement | null;

export interface UiHooks {
  onStart: (drivers: string[], practice: boolean, race?: boolean) => void;
  onNext: () => void;
  onMenu: () => void;
  /** Touch camera-angle button: the same action the keyboard 'C' emits (chase <-> onboard). */
  onCamera?: () => void;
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
#scorecard .jcard { min-width: 0; padding: 9px 11px; border-radius: 12px; text-align: left; }
#scorecard .mjTop { display: flex; align-items: baseline; gap: 6px; }
#scorecard .jcard .jl { font-size: 10px; letter-spacing: 1.6px; opacity: .66; }
#scorecard .mjPersona { font-size: 10px; letter-spacing: 1px; opacity: .55; flex: 1; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
#scorecard .jcard .jn { font-size: 22px; font-weight: 900; font-variant-numeric: tabular-nums; }
#scorecard .mjCrit { display: grid; grid-template-columns: 1fr 1fr; gap: 1px 12px; margin-top: 5px; }
#scorecard .mjC { display: flex; justify-content: space-between; align-items: baseline; gap: 6px;
  font-size: 11.5px; line-height: 1.55; }
#scorecard .mjC .k { opacity: .66; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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

  // chassis panel element cache (filled on first setChassis call)
  private chCached = false;
  private chBars: (HTMLElement | null)[] = [null, null, null, null];
  private chDots: (HTMLElement | null)[] = [null, null, null, null];
  private chArt: HTMLElement | null = null;
  private chStuck: HTMLElement | null = null;
  private chBottom: HTMLElement | null = null;
  private chBottomUntil = 0;

  // mechanical-damage indicator cache (filled on first setDamage call)
  private dmgCached = false;
  private dmgEl: HTMLElement | null = null;
  private dmgPips: (HTMLElement | null)[] = [];
  /** Last stage class written per pip, so a HUD tick that changed nothing writes nothing. */
  private dmgLastStage: number[] = [-1, -1, -1, -1, -1, -1, -1, -1, -1, -1];
  private dmgOn = false;

  // scorecard element cache
  private scCached = false;
  private scSplit: HTMLElement | null = null;
  private scBadge: HTMLElement | null = null;
  private scMovesEl: HTMLElement | null = null;
  private scMovePts: HTMLElement | null = null;

  constructor(private hooks: UiHooks) {
    ensureScorecardCss();
    $('modeEvent')?.addEventListener('click', () => this.setMode(false));
    $('modePractice')?.addEventListener('click', () => this.setMode(true));
    $('modeRace')?.addEventListener('click', () => this.setMode(false, true));
    $('startBtn')?.addEventListener('click', () => this.start());
    $('scNext')?.addEventListener('click', () => { this.hideScorecard(); this.hooks.onNext(); });
    $('scMenu')?.addEventListener('click', () => { this.hideScorecard(); this.hooks.onMenu(); });
    this.bindCamButton();
    this.restoreNames();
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
   */
  private setMode(practice: boolean, race = false) {
    this.practice = practice && !race;
    this.race = !!race;
    $('modeEvent')?.classList.toggle('on', !this.practice && !this.race);
    $('modePractice')?.classList.toggle('on', this.practice);
    $('modeRace')?.classList.toggle('on', this.race);
    // the driver-name boxes belong to the 4-driver EVENT; practice and race drive one truck
    const names = $('names');
    if (names) names.style.opacity = (this.practice || this.race) ? '0.35' : '1';
    const start = $('startBtn');
    if (start) start.textContent = this.race ? 'START RACE' : 'START FREESTYLE';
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
  }

  private start() {
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input.name')];
    const names = inputs.map((i) => i.value.trim()).filter((n) => n.length > 0);
    if (names.length === 0) names.push('Driver 1');
    this.names = inputs.map((i) => i.value.trim());
    try { localStorage.setItem('mj-names', JSON.stringify(this.names)); } catch { /* ignore */ }
    this.showMenu(false);
    this.hooks.onStart(names, this.practice, this.race);
  }

  /** True while the menu's RACE pill is the selected mode (the probes read this). */
  get raceSelected(): boolean { return this.race; }
  get practiceSelected(): boolean { return this.practice; }

  showMenu(show: boolean) {
    const m = $('menu');
    if (!m) return;
    m.classList.toggle('hidden', !show);
    if (show) this.renderLeaderboard();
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
    head.appendChild(el('span', undefined, 'Move log'));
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

    // ---- judge cards: each judge's six sub-scores, summing exactly to their /10 ----
    const judgesEl = $('scJudges');
    if (judgesEl) {
      judgesEl.innerHTML = '';
      if (scored) {
        for (const c of j.cards) judgesEl.appendChild(judgeCardEl(c));
      } else if (!practice) {
        const d = el('div', 'mjEmpty');
        d.id = 'scNoScore';
        d.textContent = `No score — ${j.noScore || 'the run did not qualify'}. A truck has to complete ${QUALIFY_TIME} s to be judged (Monster Jam 2020+ rule).`;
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
        this.scBadge.textContent = j.qualified
          ? `Qualified · ${r.stats.clockUsed.toFixed(0)} s of ${Math.round(EVENT_TIME / 60)}:00`
          : `Not qualified · under ${QUALIFY_TIME} s`;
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
        ? `${moves.length} moves · ${Math.round(j.movePts || r.stats.movePts)} pts`
        : '';
      if (!moves.length) {
        this.scMovesEl.appendChild(el('div', 'mjEmpty', 'Nothing the judges could score — no air, no obstacles, no rotations.'));
      } else {
        for (const m of moves) this.scMovesEl.appendChild(moveRowEl(m));
      }
    }

    const next = $('scNext');
    if (next) next.textContent = isLast ? 'FINISH EVENT' : 'NEXT DRIVER';
  }

  hideScorecard() {
    $('scorecard')?.classList.add('hidden');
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
        bar.style.width = (frac * 100).toFixed(1) + '%';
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
   * Mechanical-damage indicator (src/damage.ts): ten tiny pips — engine, transmission, ring &
   * pinion, rear axle, the four wheels, the two tie rods. The panel is hidden while every
   * subsystem is healthy, so a clean truck shows nothing at all. Stage → colour: worn amber,
   * critical orange, failed red (pulsing). Safe to call every HUD tick with a partial object.
   */
  setDamage(d: { enabled?: boolean; worst?: number; stages?: number[] }) {
    if (!this.dmgCached) {
      this.dmgEl = $('dmg');
      const wrap = $('dmgPips');
      this.dmgPips = [];
      if (wrap) {
        const kids = wrap.children;
        for (let i = 0; i < kids.length; i++) this.dmgPips.push(kids[i] as HTMLElement);
      }
      this.dmgCached = true;
    }
    const stages = (d && d.stages) || [];
    const worst = Number(d && d.worst) || 0;
    const show = !!(d && d.enabled) && worst >= 0.30;
    if (this.dmgEl && show !== this.dmgOn) {
      this.dmgOn = show;
      this.dmgEl.classList.toggle('on', show);
    }
    if (!show) {
      // reset the cache so the next appearance repaints every pip
      for (let i = 0; i < this.dmgLastStage.length; i++) this.dmgLastStage[i] = -1;
      return;
    }
    for (let i = 0; i < this.dmgPips.length && i < 10; i++) {
      const st = stages[i] | 0;
      if (st === this.dmgLastStage[i]) continue;
      this.dmgLastStage[i] = st;
      const el = this.dmgPips[i];
      if (!el) continue;
      el.classList.toggle('worn', st === 1);
      el.classList.toggle('critical', st === 2);
      el.classList.toggle('failed', st === 3);
    }
  }

  renderLeaderboard() {
    const list = $('lbList');
    if (!list) return;
    const entries = loadLeaderboard();
    list.innerHTML = entries.length
      ? entries.map((e) => `<li><span>${e.name}</span><b>${e.total.toFixed(1)}</b></li>`).join('')
      : `<li class="empty">no scores yet — run a freestyle</li>`;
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
