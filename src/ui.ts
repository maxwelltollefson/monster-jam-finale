import { Game, RunResult, loadLeaderboard } from './game';

const $ = (id: string) => document.getElementById(id) as HTMLElement | null;

export interface UiHooks {
  onStart: (drivers: string[], practice: boolean) => void;
  onNext: () => void;
  onMenu: () => void;
}

export class Ui {
  private practice = false;
  private names: string[] = ['', '', '', ''];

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
