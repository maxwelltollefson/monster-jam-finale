import { Game, RunResult, loadLeaderboard } from './game';

const $ = (id: string) => document.getElementById(id) as HTMLElement | null;

export interface UiHooks {
  onStart: (drivers: string[], practice: boolean) => void;
  onNext: () => void;
  onMenu: () => void;
}

/** Per-frame chassis/suspension telemetry fed to the HUD by main.ts. */
export interface ChassisReadout {
  /** Suspension travel per wheel in inches, order FL, FR, BL, RR. */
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

export class Ui {
  private practice = false;
  private names: string[] = ['', '', '', ''];

  // chassis panel element cache (filled on first setChassis call)
  private chCached = false;
  private chBars: (HTMLElement | null)[] = [null, null, null, null];
  private chDots: (HTMLElement | null)[] = [null, null, null, null];
  private chArt: HTMLElement | null = null;
  private chStuck: HTMLElement | null = null;
  private chBottom: HTMLElement | null = null;
  private chBottomUntil = 0;

  constructor(private hooks: UiHooks) {
    $('modeEvent')?.addEventListener('click', () => this.setMode(false));
    $('modePractice')?.addEventListener('click', () => this.setMode(true));
    $('startBtn')?.addEventListener('click', () => this.start());
    $('scNext')?.addEventListener('click', () => { this.hideScorecard(); this.hooks.onNext(); });
    $('scMenu')?.addEventListener('click', () => { this.hideScorecard(); this.hooks.onMenu(); });
    this.restoreNames();
  }

  private setMode(practice: boolean) {
    this.practice = practice;
    $('modeEvent')?.classList.toggle('on', !practice);
    $('modePractice')?.classList.toggle('on', practice);
    const names = $('names');
    if (names) names.style.opacity = practice ? '0.35' : '1';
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
    this.hooks.onStart(names, this.practice);
  }

  showMenu(show: boolean) {
    const m = $('menu');
    if (!m) return;
    m.classList.toggle('hidden', !show);
    if (show) this.renderLeaderboard();
  }

  showScorecard(r: RunResult, isLast: boolean, practice: boolean) {
    const sc = $('scorecard');
    if (!sc) return;
    sc.classList.remove('hidden');
    const drv = $('scDriver'); if (drv) drv.textContent = r.driver;
    const reason = $('scReason');
    if (reason) {
      reason.textContent = practice
        ? 'PRACTICE RUN — no judges, no score'
        : r.reason === 'rollover'
          ? `RUN ENDED — ${r.stats.clockUsed >= 30 ? 'truck on its roof' : 'rolled over before the 30-second minimum'}`
          : 'TIME UP — 2:00 freestyle complete';
    }

    const judgesEl = $('scJudges');
    if (judgesEl) {
      judgesEl.innerHTML = '';
      if (!practice) {
        r.judgement.judges.forEach((j, i) => {
          const d = document.createElement('div');
          d.className = 'jcard';
          d.innerHTML = `<div class="jl">JUDGE ${i + 1}</div><div class="jn">${j.toFixed(1)}</div>`;
          judgesEl.appendChild(d);
        });
      }
    }

    const br = $('scBreak');
    if (br) {
      br.innerHTML = '';
      if (!practice) {
        if (!r.judgement.qualified) {
          br.innerHTML = `<div class="brow"><b>Not qualified.</b> A truck must complete 30 seconds to receive a score (Monster Jam 2020+ rule).</div>`;
        }
        for (const b of r.judgement.breakdown) {
          const d = document.createElement('div');
          d.className = 'brow';
          d.innerHTML = `<div><b>${b.label}</b> <span class="pts">${b.pts.toFixed(1)}</span></div><div class="det">${b.detail}</div>`;
          br.appendChild(d);
        }
      }
    }

    const total = $('scTotal');
    if (total) {
      total.innerHTML = practice ? '—' : `${(r.judgement.total).toFixed(1)} <span>/ 30</span>`;
    }
    const fan = $('scFan');
    if (fan) {
      fan.textContent = practice ? '' : `Fan vote average: ${r.judgement.fan.toFixed(1)} / 10`;
    }
    const next = $('scNext');
    if (next) next.textContent = isLast ? 'FINISH EVENT' : 'NEXT DRIVER';
  }

  hideScorecard() {
    $('scorecard')?.classList.add('hidden');
  }

  setCountdown(v: number) {
    const el = $('countdown');
    if (!el) return;
    if (v <= 0) { el.textContent = ''; el.classList.remove('show'); return; }
    const n = Math.ceil(v);
    el.textContent = n > 0 ? String(n) : 'GO';
    el.classList.add('show');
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

  renderLeaderboard() {
    const list = $('lbList');
    if (!list) return;
    const entries = loadLeaderboard();
    list.innerHTML = entries.length
      ? entries.map((e) => `<li><span>${e.name}</span><b>${e.total.toFixed(1)}</b></li>`).join('')
      : `<li class="empty">no scores yet — run a freestyle</li>`;
  }
}

export function bindGameUi(game: Game, ui: Ui) { return { game, ui }; }
