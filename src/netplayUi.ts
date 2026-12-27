/**
 * src/netplayUi.ts — every pixel of multiplayer. Self-contained like src/raceHud.ts: it injects
 * its own <style> and its own DOM, so index.html only carries the menu's MULTIPLAYER button.
 *
 * Three surfaces:
 *   1. the LOBBY overlay — host (big pairing code) / join (code entry) / mode select / connection
 *      state / START MATCH, and the results cards (freestyle /30 side by side, race round + match
 *      winner) with REMATCH,
 *   2. the WATCH strip — the live spectator HUD while the other device runs ("WATCHING <PEER>",
 *      live /30, the clock, the move toasts, "your turn next"): a strip, never a full overlay, so
 *      the ghost truck stays visible,
 *   3. nothing at all while you are the one driving (the normal freestyle / race HUD is enough).
 *
 * Layout rules (learned on this project): 44 px minimum tap targets, everything padded with
 * var(--safe-*) so the iOS notch / home indicator are respected, the card scrolls inside a
 * min-height:0 flex column, z-index 56 (above the track picker 48, below the garage 60 — and the
 * lobby closes both when it opens).
 */
import type { NetSession, NetView, FsResultV, RoundWinner } from './netplay';
import { displayCode, CODE_LEN } from './netplay';
// the 2-WHEEL SKILLS move names, so the result card names the attempt the way the HUD ladder does
// (src/skills.ts imports nothing — no cycle)
import { SKILL_MANEUVERS } from './skills';

const STYLE_ID = 'mjNetCss';
const OVERLAY_ID = 'mjNet';
const WATCH_ID = 'mjNetWatch';
const TOAST_ID = 'mjNetToast';
const PILL_ID = 'mjNetPill';

export interface NetUiHooks {
  /** Close the garage / track picker when the lobby opens (they are fixed overlays too). */
  closeOtherOverlays(): void;
}

export interface NetUiApi {
  el(): HTMLElement | null;
  watchEl(): HTMLElement | null;
  /** Redraw from the session (called on every state change). */
  render(): void;
  /** Cheap per-frame-ish refresh of the live numbers (the watch strip's clock/score). */
  tick(): void;
  toast(text: string, kind?: string): void;
  isOpen(): boolean;
}

function css(): string {
  return `
#${OVERLAY_ID} { position: fixed; inset: 0; z-index: 56; display: flex; align-items: stretch; justify-content: center;
  padding: calc(10px + var(--safe-t)) calc(10px + var(--safe-r)) calc(10px + var(--safe-b)) calc(10px + var(--safe-l));
  background: radial-gradient(1000px 620px at 70% 8%, rgba(0,180,255,.10), transparent 60%),
              radial-gradient(900px 620px at 12% 96%, rgba(123,44,255,.14), transparent 62%),
              linear-gradient(180deg, rgba(6,8,13,.975), rgba(3,4,8,.99)); }
#${OVERLAY_ID}.hidden { display: none; }
#${OVERLAY_ID} .nCard { width: min(560px, 100%); margin: auto; display: flex; flex-direction: column; gap: 10px;
  min-height: 0; max-height: 100%; }
#${OVERLAY_ID} .nHead { display: flex; align-items: flex-end; justify-content: space-between; gap: 10px; }
#${OVERLAY_ID} .nBrand { font-size: 10px; letter-spacing: 4px; opacity: .55; text-transform: uppercase; }
#${OVERLAY_ID} h1 { font-size: clamp(22px, 6vw, 30px); margin: 2px 0 0; letter-spacing: 1px; }
#${OVERLAY_ID} .nBody { display: flex; flex-direction: column; gap: 10px; min-height: 0; overflow-y: auto;
  -webkit-overflow-scrolling: touch; padding-bottom: 2px; }
#${OVERLAY_ID} .nStatus { font-size: 12px; letter-spacing: 1px; padding: 8px 12px; border-radius: 10px;
  background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12); }
#${OVERLAY_ID} .nStatus.ok { color: #7ef0a2; border-color: rgba(126,240,162,.35); }
#${OVERLAY_ID} .nStatus.warn { color: #ffd400; border-color: rgba(255,212,0,.35); }
#${OVERLAY_ID} .nStatus.bad { color: #ff7b7b; border-color: rgba(255,123,123,.4); }
#${OVERLAY_ID} .nHint { font-size: 11px; opacity: .6; letter-spacing: .5px; }
#${OVERLAY_ID} .nRow { display: flex; gap: 8px; flex-wrap: wrap; }
#${OVERLAY_ID} .nBtn { flex: 1 1 auto; min-height: 46px; padding: 12px 14px; border-radius: 12px; cursor: pointer;
  border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.08); color: #fff; font: inherit;
  font-size: 13px; font-weight: 800; letter-spacing: 1.5px; text-transform: uppercase; }
#${OVERLAY_ID} .nBtn:active { transform: translateY(1px); }
#${OVERLAY_ID} .nBtn.primary { border-color: transparent; background: linear-gradient(90deg,#00c2ff,#2a6bff); color: #04121a; }
#${OVERLAY_ID} .nBtn.gold { border-color: transparent; background: linear-gradient(90deg,#ffd400,#ff8a00); color: #14110a; }
#${OVERLAY_ID} .nBtn.ghost { flex: 0 0 auto; min-height: 40px; padding: 8px 12px; font-size: 11px; opacity: .8; }
#${OVERLAY_ID} .nBtn[disabled] { opacity: .4; cursor: default; }
#${OVERLAY_ID} .nBtn.on { border-color: transparent; background: linear-gradient(90deg,#7b2cff,#2a6bff); }
#${OVERLAY_ID} .nCode { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: clamp(40px, 15vw, 74px);
  font-weight: 900; letter-spacing: 6px; text-align: center; padding: 14px 8px; border-radius: 16px;
  background: rgba(0,194,255,.10); border: 1px dashed rgba(0,194,255,.5); color: #9be8ff; }
#${OVERLAY_ID} .nCodeLbl { font-size: 10px; letter-spacing: 3px; opacity: .6; text-transform: uppercase; text-align: center; }
#${OVERLAY_ID} .nInput { width: 100%; min-height: 58px; padding: 12px; border-radius: 14px; text-align: center;
  font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 30px; font-weight: 900; letter-spacing: 8px;
  text-transform: uppercase; background: rgba(255,255,255,.07); color: #fff; border: 1px solid rgba(255,255,255,.25); }
#${OVERLAY_ID} .nCard2 { display: flex; gap: 10px; }
#${OVERLAY_ID} .nSide { flex: 1 1 0; min-width: 0; padding: 12px; border-radius: 12px; background: rgba(255,255,255,.05);
  border: 1px solid rgba(255,255,255,.12); text-align: center; }
#${OVERLAY_ID} .nSide.win { border-color: rgba(255,212,0,.6); background: rgba(255,212,0,.10); }
#${OVERLAY_ID} .nSide .who { font-size: 10px; letter-spacing: 2px; opacity: .6; text-transform: uppercase;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${OVERLAY_ID} .nSide .pts { font-size: 34px; font-weight: 900; font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .nSide .pts span { font-size: 12px; opacity: .6; }
#${OVERLAY_ID} .nSide .judges { font-size: 11px; opacity: .7; font-variant-numeric: tabular-nums; }
#${OVERLAY_ID} .nSide .crit { font-size: 10px; letter-spacing: 1px; opacity: .8; margin-top: 3px;
  font-variant-numeric: tabular-nums; color: #9be8ff; }
#${OVERLAY_ID} .nSide .atts { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
#${OVERLAY_ID} .nSide .att { font-size: 10px; letter-spacing: .5px; opacity: .85; }
#${OVERLAY_ID} .nSide .att.miss { opacity: .5; }
#${OVERLAY_ID} .nSide .meta { font-size: 10px; opacity: .55; margin-top: 2px; }
#${OVERLAY_ID} .nBig { text-align: center; font-size: clamp(20px, 6vw, 28px); font-weight: 900; letter-spacing: 1px; }
#${OVERLAY_ID} .nMeta { font-size: 12px; opacity: .7; text-align: center; letter-spacing: .5px; }
#${OVERLAY_ID} .nTrack { font-size: 12px; letter-spacing: 1px; text-align: center; opacity: .85; }
#${OVERLAY_ID} .nPill { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 10px; letter-spacing: 2px;
  background: rgba(0,194,255,.16); border: 1px solid rgba(0,194,255,.4); color: #9be8ff; text-transform: uppercase; }
#${OVERLAY_ID} .nWarn { font-size: 12px; color: #ffd400; text-align: center; }

/* the strip spans the screen and hangs its two groups off the top and bottom edges, so it never
   sits on the truck the way a centred panel would */
#${WATCH_ID} { position: fixed; inset: 0; z-index: 24; pointer-events: none;
  display: flex; flex-direction: column; align-items: center; justify-content: space-between; gap: 6px;
  padding: calc(8px + var(--safe-t)) calc(8px + var(--safe-r)) calc(54px + var(--safe-b)) calc(8px + var(--safe-l)); }
#${WATCH_ID}.hidden { display: none; }
#${WATCH_ID} .wEnd { display: flex; flex-direction: column; align-items: center; gap: 6px; }
/* the watcher's own truck is parked: nothing of the driving HUD applies to it */
body.mj-net-watch #title, body.mj-net-watch #clock, body.mj-net-watch #scoreBadge,
body.mj-net-watch #drive, body.mj-net-watch #chassis, body.mj-net-watch #hint,
body.mj-net-watch #dmg, body.mj-net-watch #mj-track-btn, body.mj-net-watch #touch,
body.mj-net-watch #mjSkillHud, body.mj-net-watch #mjSkillCss { display: none !important; }
@media (orientation: landscape) and (max-height: 560px) {
  #${WATCH_ID} { padding-top: calc(64px + var(--safe-t)); }
  /* THREE modes (freestyle / skills / race) fit one line here: a second row cost 56 px and pushed
     the LEAVE ROOM button below the fold at 844x390 (measured: y 367..407 in a 390 px viewport,
     not hit-tested). Equal thirds, 44 px tall, 11 px labels — landscape only. */
  #${OVERLAY_ID} .nModes { flex-wrap: nowrap; }
  #${OVERLAY_ID} .nModes .nBtn { flex: 1 1 0; min-width: 0; min-height: 44px; padding: 8px 6px;
    font-size: 11px; letter-spacing: .5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
}
#${WATCH_ID} .wTop { display: flex; align-items: center; gap: 10px; padding: 6px 14px; border-radius: 999px;
  background: rgba(6,8,13,.72); border: 1px solid rgba(0,194,255,.45); }
#${WATCH_ID} .wHead { font-size: 12px; letter-spacing: 2px; font-weight: 800; color: #9be8ff; white-space: nowrap; }
#${WATCH_ID} .wHead b { color: #fff; }
#${WATCH_ID} .wClock { font-size: 15px; font-weight: 900; font-variant-numeric: tabular-nums; }
#${WATCH_ID} .wMid { display: flex; align-items: baseline; gap: 10px; padding: 4px 14px; border-radius: 12px;
  background: rgba(6,8,13,.72); border: 1px solid rgba(255,255,255,.16); }
#${WATCH_ID} .wScore { font-size: 26px; font-weight: 900; font-variant-numeric: tabular-nums; }
#${WATCH_ID} .wScore span { font-size: 10px; letter-spacing: 2px; opacity: .6; font-weight: 700; margin-left: 4px; }
#${WATCH_ID} .wSpd { font-size: 11px; opacity: .7; letter-spacing: 1px; }
#${WATCH_ID} .wMoves { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; max-width: 92vw; }
#${WATCH_ID} .wMove { font-size: 11px; letter-spacing: 1px; padding: 4px 10px; border-radius: 999px;
  background: rgba(255,212,0,.16); border: 1px solid rgba(255,212,0,.45); color: #ffe680; font-weight: 800;
  animation: mjNetMoveIn .18s ease-out; }
#${WATCH_ID} .wNext { font-size: 11px; letter-spacing: 2px; padding: 5px 12px; border-radius: 999px;
  background: rgba(123,44,255,.24); border: 1px solid rgba(123,44,255,.55); color: #d9c2ff; font-weight: 800; }
@keyframes mjNetMoveIn { from { opacity: 0; transform: translateY(-6px) scale(.94); } to { opacity: 1; transform: none; } }

#${PILL_ID} { position: fixed; left: calc(10px + var(--safe-l)); top: calc(10px + var(--safe-t)); z-index: 30;
  display: flex; align-items: stretch; gap: 0; border-radius: 999px; overflow: hidden;
  background: rgba(6,8,13,.74); border: 1px solid rgba(0,194,255,.5); backdrop-filter: blur(4px);
  font: inherit; }
#${PILL_ID}.hidden { display: none; }
#${PILL_ID} button { border: 0; background: none; color: #9be8ff; font: inherit; font-size: 11px;
  font-weight: 800; letter-spacing: 1.5px; padding: 9px 12px; min-height: 34px; cursor: pointer;
  text-transform: uppercase; }
#${PILL_ID} #nPillLeave { color: #ff9b9b; border-left: 1px solid rgba(255,255,255,.18); padding: 9px 11px; }
#${PILL_ID} button:active { background: rgba(255,255,255,.12); }
#${TOAST_ID} { position: fixed; left: 50%; top: calc(64px + var(--safe-t)); transform: translate(-50%, -8px);
  z-index: 58; padding: 8px 16px; border-radius: 999px; font-size: 12px; font-weight: 800; letter-spacing: 1.5px;
  background: rgba(6,8,13,.88); border: 1px solid rgba(255,255,255,.25); color: #fff; opacity: 0;
  transition: opacity .2s, transform .2s; pointer-events: none; }
#${TOAST_ID}.on { opacity: 1; transform: translate(-50%, 0); }

@media (orientation: landscape) and (max-height: 560px) {
  #${OVERLAY_ID} h1 { font-size: 20px; }
  #${OVERLAY_ID} .nCode { font-size: clamp(30px, 9vh, 54px); padding: 8px; }
  #${OVERLAY_ID} .nBtn { min-height: 44px; padding: 9px 12px; }
  #${OVERLAY_ID} .nInput { min-height: 46px; font-size: 22px; }
  #${WATCH_ID} .wScore { font-size: 20px; }
}
`;
}

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = css();
  document.head.appendChild(s);
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
));

function fmtClock(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(r < 10 && m === 0 ? 1 : 0)}`;
}

export function createNetUi(session: NetSession, hooks: NetUiHooks): NetUiApi {
  if (typeof document === 'undefined') {
    return {
      el: () => null, watchEl: () => null, render() {}, tick() {}, toast() {}, isOpen: () => false,
    };
  }
  ensureStyle();

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.className = 'hidden';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.innerHTML = `
    <div class="nCard">
      <div class="nHead">
        <div>
          <div class="nBrand">Monster Jam · two devices</div>
          <h1 id="nTitle">MULTIPLAYER</h1>
        </div>
        <button id="nClose" class="nBtn ghost" type="button" data-act="close">CLOSE</button>
      </div>
      <div class="nStatus" id="nStatus">not in a room</div>
      <div class="nBody" id="nBody"></div>
    </div>`;
  document.body.appendChild(overlay);

  const watch = document.createElement('div');
  watch.id = WATCH_ID;
  watch.className = 'hidden';
  watch.innerHTML = `
    <div class="wEnd">
      <div class="wTop"><div class="wHead" id="wPeer">WATCHING</div><div class="wClock" id="wClock">2:00</div></div>
      <div class="wMid"><div class="wScore" id="wScore">—<span>/30 LIVE</span></div><div class="wSpd" id="wSpd">0 mph</div></div>
    </div>
    <div class="wEnd">
      <div class="wMoves" id="wMoves"></div>
      <div class="wNext" id="wNext">YOUR TURN NEXT</div>
    </div>`;
  document.body.appendChild(watch);

  const toastEl = document.createElement('div');
  toastEl.id = TOAST_ID;
  document.body.appendChild(toastEl);
  // ---- the in-match pill: while a room is live and the lobby is closed, this is the ONLY way
  // back in (and the only LEAVE a net race has: the pause sheet is refused during a net match)
  const pill = document.createElement('div');
  pill.id = PILL_ID;
  pill.className = 'hidden';
  pill.innerHTML = `<button id="nPillOpen" type="button"></button>`
    + `<button id="nPillLeave" type="button" aria-label="leave the room">✕</button>`;
  document.body.appendChild(pill);
  pill.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement | null;
    const id = t && t.id;
    if (id === 'nPillLeave') { forceLobby = false; session.leave(); render(); }
    else if (id === 'nPillOpen') { session.open = true; forceLobby = true; render(); }
  });

  /**
   * What the player typed -> a pairing code. The code is SHOWN as MJ-XXXX, so half of them type
   * "MJ-XXXX" (and the field used to cut it at 4 characters, leaving "MJX" — a valid-looking code
   * for a room nobody is in).
   */
  function joinCodeOf(raw: string): string {
    return String(raw || '').trim().replace(/^mj[\s-]*/i, '');
  }
  const $ = (id: string) => document.getElementById(id) as HTMLElement | null;
  const bodyEl = () => $('nBody');
  const statusEl = () => $('nStatus');

  let lastBodyKey = '';
  let lastStatus = '';
  let toastT = 0;
  /** The player asked for the lobby (the pill) while a match was running: show it anyway. */
  let forceLobby = false;

  // ---- stable handlers (delegated: the body is rebuilt, the listeners are not) ----
  overlay.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement | null;
    const act = t && t.getAttribute ? t.getAttribute('data-act') : null;
    if (!act) return;
    ev.preventDefault();
    switch (act) {
      case 'host': session.host(); render(); break;
      case 'join': {
        const inp = $('nInput') as HTMLInputElement | null;
        const code = joinCodeOf(inp ? inp.value : '');
        if (session.join(code)) { lastBodyKey = ''; render(); }
        else { setStatus('enter the 4-character code', 'warn'); }
        break;
      }
      case 'codeCopy': {
        try { navigator.clipboard?.writeText(displayCode(session.code)); } catch { /* ignore */ }
        toast('code copied');
        break;
      }
      case 'modeFree': session.setMode('freestyle'); break;
      case 'modeSkills': session.setMode('skills'); break;
      case 'modeRace': session.setMode('race'); break;
      case 'start': session.startMatch(); break;
      case 'next': session.nextRound(); break;
      case 'rematch': session.rematch(); break;
      case 'leave': session.leave(); render(); break;
      case 'close': closeLobby(); break;
      default: break;
    }
  });
  /**
   * CLOSE / BACK / Escape out of the lobby. Always hides the overlay (that is what the player
   * asked for) and, if we were only announcing or hunting for a room, tears that down too — a
   * host who closed the screen must not leave a code advertising to nobody. A live PAIRED match
   * keeps its own LEAVE MATCH / CANCEL buttons (this must not silently leave a match in progress).
   */
  function closeLobby(): void {
    const v = session.view();
    session.open = false;
    forceLobby = false;
    try {
      if (v.state === 'hosting' || v.state === 'joining') session.leave();
    } catch { /* the overlay still closes even if the leave throws */ }
    lastBodyKey = '';
    render();
  }

  overlay.addEventListener('keydown', (ev) => {
    const e = ev as KeyboardEvent;
    if (e.key === 'Escape') { e.preventDefault(); closeLobby(); return; }
    if (e.key === 'Enter') {
      const t = e.target as HTMLElement | null;
      if (t && t.getAttribute && t.getAttribute('data-act') === 'joinInput') {
        e.preventDefault();
        const inp = t as unknown as HTMLInputElement;
        if (session.join(joinCodeOf(inp.value))) { lastBodyKey = ''; render(); }
        else setStatus('enter the 4-character code', 'warn');
      }
    }
  });

  function setStatus(text: string, kind: 'ok' | 'warn' | 'bad' | '' = ''): void {
    const key = text + '|' + kind;
    if (key === lastStatus) return;
    lastStatus = key;
    const el = statusEl();
    if (!el) return;
    el.textContent = text;
    el.className = 'nStatus' + (kind ? ' ' + kind : '');
  }

  function toast(text: string, kind = ''): void {
    toastEl.textContent = text;
    toastEl.className = 'on';
    toastEl.style.borderColor = kind === 'bad' || kind === 'lose' ? 'rgba(255,123,123,.6)' : kind === 'win' ? 'rgba(255,212,0,.6)' : '';
    toastT = performance.now();
  }

  // ---- the panels ----
  function statusKind(v: NetView): 'ok' | 'warn' | 'bad' | '' {
    // a protocol mismatch means the peer's truck cannot sync its wheels/suspension: show it red
    if (v.protoMismatch && v.state === 'paired') return 'bad';
    if (v.state === 'paired' && v.linkUp) return v.peerLost ? 'bad' : 'ok';
    if (v.state === 'hosting' || v.state === 'joining') return 'warn';
    return '';
  }

  /** The lobby body key: a change rebuilds the panels, a status-only change does not. */
  function bodyKey(v: NetView): string {
    return [v.state, v.phase, v.role, v.peerName, v.mode, v.trackId, v.peerLost ? 1 : 0, v.open ? 1 : 0,
      v.state === 'paired' ? `p${v.round}:${v.wins.host}:${v.wins.guest}:${v.canStart ? 1 : 0}` : ''].join('|');
  }

  function lobbyChoice(v: NetView): string {
    return `
      <div class="nRow">
        <button class="nBtn primary" data-act="host" type="button">HOST A MATCH</button>
        <button class="nBtn" data-act="joinOpen" type="button" disabled style="display:none">JOIN</button>
      </div>
      <div class="nHint">One device hosts and gets a 4-character pairing code; the other types it in.
        Same track, same code.</div>
      <div class="nRow"><button class="nBtn" data-act="joinPanel" type="button">JOIN WITH A CODE</button></div>
      <div class="nTrack">Track: <b>${esc(v.trackName || '—')}</b></div>`;
  }

  function joinPanel(v: NetView): string {
    return `
      <div class="nCodeLbl">enter your brother's code</div>
      <input id="nInput" class="nInput" data-act="joinInput" type="text" inputmode="text" autocomplete="off"
        autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="${CODE_LEN + 4}" placeholder="XXXX" />
      <div class="nRow"><button class="nBtn primary" data-act="join" type="button">JOIN MATCH</button></div>
      <div class="nHint">Host's screen shows the code as MJ-XXXX — type just the four characters.</div>`;
  }

  function hostPanel(v: NetView): string {
    return `
      <div class="nCodeLbl">your pairing code</div>
      <div class="nCode" id="nCode">${esc(displayCode(v.code))}</div>
      <div class="nRow">
        <button class="nBtn" data-act="codeCopy" type="button">COPY CODE</button>
        <button class="nBtn ghost" data-act="leave" type="button">CANCEL</button>
      </div>
      <div class="nHint">Tell your brother the four characters (MJ-${esc(v.code)}). Waiting for him to join…</div>`;
  }

  function pairedPanel(v: NetView): string {
    const iAmHost = v.role === 'host';
    const modeLocked = !iAmHost;
    const modeHint = v.mode === 'race'
      ? 'RACE: both trucks drive at once on the same course, 3-2-1 together. First to 2 rounds wins.'
      : v.mode === 'skills'
        ? 'SKILLS: TWO-WHEEL SKILLS — 1:00 and TWO attempts each (wheelie, sky wheelie, stoppie, bicycle or donut); one device runs while the other WATCHES live, then you swap. Highest /30 wins.'
        : 'FREESTYLE: one truck runs 2:00 while the other WATCHES live, then you swap. Best /30 wins.';
    return `
      <div class="nTrack"><span class="nPill">${esc(v.role || '')}</span> &nbsp; vs <b>${esc(v.peerName || 'PEER')}</b>
        &nbsp;<span class="nPill">${esc(displayCode(v.code))}</span></div>
      <div class="nTrack">Track: <b>${esc(v.trackName || '—')}</b>${iAmHost ? '' : ' (host\'s track)'}</div>
      <div class="nRow nModes">
        <button class="nBtn ${v.mode === 'freestyle' ? 'on' : ''}" data-act="modeFree" type="button" ${modeLocked ? 'disabled' : ''}>FREESTYLE</button>
        <button class="nBtn ${v.mode === 'skills' ? 'on' : ''}" data-act="modeSkills" type="button" ${modeLocked ? 'disabled' : ''} title="two-wheel skills: two attempts each, one device at a time">SKILLS · 2-WHEEL</button>
        <button class="nBtn ${v.mode === 'race' ? 'on' : ''}" data-act="modeRace" type="button" ${(modeLocked || v.raceOk === false) ? 'disabled' : ''} title="${v.raceOk === false ? 'no race course on this track' : ''}">RACE · BEST OF 3</button>
      </div>
      <div class="nHint">${modeHint}${modeLocked ? ' The host picks the mode.' : ''}</div>
      <div class="nRow">
        ${iAmHost
          ? `<button class="nBtn gold" data-act="start" type="button" ${v.canStart ? '' : 'disabled'}>START MATCH</button>`
          : `<button class="nBtn" type="button" disabled>WAITING FOR ${esc(v.peerName || 'HOST')}…</button>`}
      </div>
      <div class="nRow"><button class="nBtn ghost" data-act="leave" type="button">LEAVE ROOM</button></div>
      <div class="nHint">Tuning is per device (each truck runs its own tune), physics is not shared — only the
        ghost truck, the score and the clock cross the wire. ${v.rttMs ? `RTT ${v.rttMs} ms` : ''}</div>`;
  }

  function resultSide(label: string, r: FsResultV | null, win: boolean): string {
    if (!r) return `<div class="nSide"><div class="who">${esc(label)}</div><div class="pts">—</div></div>`;
    const judges = (r.cards || []).map((c) => Number(c.score).toFixed(1)).join(' · ');
    const meta = r.qualified
      ? `${r.clockUsed.toFixed(0)} s run${r.reason === 'rollover' ? ' · rolled over' : ''}${r.clockOk === false ? ' · ⚠ clock' : ''}`
      : (r.noScore || 'no score');
    // 2-WHEEL SKILLS (additive): the three criteria the skills judges read, and the two attempts
    // the tracker named — so the card says WHAT each driver did, not only the /30
    const pc = (v: number) => `${Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100)}%`;
    const crit = r.cr
      ? `<div class="crit">C ${pc(r.cr.creativity)} · S ${pc(r.cr.skill)} · E ${pc(r.cr.execution)}</div>`
      : '';
    const atts = (r.at && r.at.length)
      ? `<div class="atts">${r.at.map((a) => {
        const nm = SKILL_MANEUVERS.find((m) => m.kind === a.kind)?.short || (a.kind || '').toUpperCase() || 'MOVE';
        return `<div class="att ${a.landed ? 'ok' : 'miss'}">${a.landed ? '✓' : '✕'} ${a.n} · ${esc(nm)} <b>+${a.pts}</b></div>`;
      }).join('')}</div>`
      : '';
    return `
      <div class="nSide ${win ? 'win' : ''}">
        <div class="who">${esc(label)}</div>
        <div class="pts">${r.qualified ? r.total.toFixed(1) : '0.0'}<span>/30</span></div>
        <div class="judges">${judges || '—'}</div>
        ${crit}
        ${atts}
        <div class="meta">${esc(meta)}</div>
      </div>`;
  }

  function fsResultPanel(v: NetView): string {
    const f = v.fs;
    if (!f) return '';
    const iAmHost = v.role === 'host';
    const mine: RoundWinner = iAmHost ? 'host' : 'guest';
    const won = f.winner === mine;
    const head = f.winner === 'draw' ? 'DEAD HEAT' : won ? 'YOU WIN' : `${esc(v.peerName || 'PEER')} WINS`;
    return `
      <div class="nBig">${head}</div>
      <div class="nCard2">
        ${resultSide(`${v.myName || 'YOU'} (you)`, iAmHost ? f.host : f.guest, f.winner === mine)}
        ${resultSide(`${v.peerName || 'PEER'}`, iAmHost ? f.guest : f.host, f.winner !== mine && f.winner !== 'draw')}
      </div>
      <div class="nRow">
        <button class="nBtn gold" data-act="rematch" type="button" ${v.peerLost ? 'disabled' : ''}>REMATCH</button>
        <button class="nBtn ghost" data-act="leave" type="button">LEAVE</button>
      </div>
      ${v.peerLost ? '<div class="nWarn">peer disconnected — the rematch needs both trucks</div>' : ''}`;
  }

  function raceRoundPanel(v: NetView): string {
    const r = v.raceRound;
    if (!r) return '';
    const iAmHost = v.role === 'host';
    const mine: RoundWinner = iAmHost ? 'host' : 'guest';
    const head = r.winner === 'draw' ? `ROUND ${r.round} — DEAD HEAT` : r.winner === mine ? `ROUND ${r.round} — YOU WIN` : `ROUND ${r.round} — YOU LOSE`;
    const myT = iAmHost ? r.hostTime : r.guestTime;
    const peerT = iAmHost ? r.guestTime : r.hostTime;
    const fmt = (t: number | null) => (t == null ? 'DNF' : `${t.toFixed(2)} s`);
    return `
      <div class="nBig">${head}</div>
      <div class="nCard2">
        <div class="nSide ${r.winner === mine ? 'win' : ''}"><div class="who">you</div><div class="pts" style="font-size:26px">${fmt(myT)}</div></div>
        <div class="nSide ${r.winner !== mine && r.winner !== 'draw' ? 'win' : ''}"><div class="who">${esc(v.peerName || 'PEER')}</div><div class="pts" style="font-size:26px">${fmt(peerT)}</div></div>
      </div>
      <div class="nMeta">Rounds won — you ${iAmHost ? v.wins.host : v.wins.guest} · ${esc(v.peerName || 'PEER')} ${iAmHost ? v.wins.guest : v.wins.host}</div>
      <div class="nRow">
        ${iAmHost
          ? `<button class="nBtn gold" data-act="next" type="button" ${v.peerLost ? 'disabled' : ''}>NEXT ROUND</button>`
          : `<button class="nBtn" type="button" disabled>WAITING FOR ${esc(v.peerName || 'HOST')}…</button>`}
        <button class="nBtn ghost" data-act="leave" type="button">LEAVE</button>
      </div>`;
  }

  function raceOverPanel(v: NetView): string {
    const o = v.raceOver;
    if (!o) return '';
    const iAmHost = v.role === 'host';
    const mine: RoundWinner = iAmHost ? 'host' : 'guest';
    const won = o.winner === mine;
    return `
      <div class="nBig">${won ? 'YOU WIN THE MATCH' : `${esc(v.peerName || 'PEER')} WINS THE MATCH`}</div>
      <div class="nMeta">Rounds — you ${iAmHost ? o.wins.host : o.wins.guest} · ${esc(v.peerName || 'PEER')} ${iAmHost ? o.wins.guest : o.wins.host}</div>
      <div class="nRow">
        <button class="nBtn gold" data-act="rematch" type="button" ${v.peerLost ? 'disabled' : ''}>REMATCH</button>
        <button class="nBtn ghost" data-act="leave" type="button">LEAVE</button>
      </div>
      ${v.peerLost ? '<div class="nWarn">peer disconnected</div>' : ''}`;
  }

  function bodyHtml(v: NetView): string {
    // the flat "you are driving" states show no overlay at all — handled in render()
    if (v.state === 'closed') return lobbyChoice(v);
    if (v.state === 'hosting') return hostPanel(v);
    if (v.state === 'joining') return joinPanel(v) + `
      <div class="nRow"><button class="nBtn ghost" data-act="leave" type="button">CANCEL</button></div>
      <div class="nHint">Make sure the host device is on the HOST screen with the same code.</div>`;
    if (v.state === 'paired') {
      if (v.phase === 'fs-done') return fsResultPanel(v);
      if (v.phase === 'race-round') return raceRoundPanel(v);
      if (v.phase === 'race-over') return raceOverPanel(v);
      if (v.phase === 'lobby') return pairedPanel(v);
      // mid-match: a slim status card with a LEAVE escape
      return `
        <div class="nMeta">${v.phase === 'fs-run'
          ? (v.turn === v.role ? (v.mode === 'skills' ? 'YOUR SKILLS RUN — go!' : 'YOUR RUN — go!') : `WATCHING ${esc(v.peerName || 'PEER')}`)
          : v.phase === 'fs-watch' ? `WATCHING ${esc(v.peerName || 'PEER')}` : 'RACING'}</div>
        <div class="nRow"><button class="nBtn ghost" data-act="leave" type="button">LEAVE MATCH</button></div>`;
    }
    return '';
  }

  function render(): void {
    const v = session.view();
    // overlay visibility: open in the lobby / results, NEVER while you are driving or watching
    const driving = v.state === 'paired' && (v.phase === 'fs-run' || v.phase === 'race');
    const showOverlay = v.open && (!driving || forceLobby);
    overlay.classList.toggle('hidden', !showOverlay);
    if (showOverlay && v.open) hooks.closeOtherOverlays();

    const title = $('nTitle');
    if (title) {
      title.textContent = v.state === 'paired'
        ? (v.phase === 'fs-done' ? (v.mode === 'skills' ? 'SKILLS RESULT' : 'FREESTYLE RESULT') : v.phase === 'race-over' ? 'MATCH RESULT'
          : v.phase === 'race-round' ? `ROUND ${v.round}` : 'MULTIPLAYER')
        : v.state === 'hosting' ? 'HOSTING' : v.state === 'joining' ? 'JOINING' : 'MULTIPLAYER';
    }
    setStatus(v.status + (v.hint ? ` · ${v.hint}` : ''), statusKind(v));

    const key = bodyKey(v) + (v.state === 'closed' ? ':choice' : '');
    if (key !== lastBodyKey) {
      lastBodyKey = key;
      const b = bodyEl();
      if (b) {
        b.innerHTML = bodyHtml(v);
        if (v.state === 'closed' && lastOpenedJoin) {
          // the JOIN sub-panel was requested from the choice screen
        }
      }
      if (v.state === 'joining') {
        const inp = $('nInput') as HTMLInputElement | null;
        if (inp) { inp.value = v.code; inp.readOnly = true; }
      }
    }

    // ---- the watch strip ----
    // ---- the pill: a live room with the lobby closed ----
    const pillOn = v.state !== 'closed' && !showOverlay;
    pill.classList.toggle('hidden', !pillOn);
    if (pillOn) {
      const state = v.state === 'paired'
        ? (v.peerLost ? 'PEER LOST' : driving ? 'IN MATCH' : 'ROOM')
        : 'WAITING';
      const txt = `${displayCode(v.code)} · ${state}`;
      if (pill.dataset.v !== txt) {
        pill.dataset.v = txt;
        const b = $('nPillOpen');
        if (b) b.textContent = txt;
      }
    }
    const watching = v.state === 'paired' && v.phase === 'fs-watch';
    watch.classList.toggle('hidden', !watching);
    document.body.classList.toggle('mj-net-watch', watching);
    if (watching && v.watch) {
      const peer = $('wPeer');
      if (peer) peer.innerHTML = `WATCHING <b>${esc(v.watch.peer || 'PEER')}</b>`;
      tick();
    }
  }

  let lastOpenedJoin = false;

  function tick(): void {
    const v = session.view();
    if (v.state === 'paired' && v.phase === 'fs-watch' && v.watch) {
      const sc = $('wScore'), cl = $('wClock'), sp = $('wSpd'), mv = $('wMoves'), nx = $('wNext');
      if (sc) {
        const txt = v.watch.qualified ? v.watch.total.toFixed(1) : (v.watch.total > 0 ? v.watch.total.toFixed(1) : '—');
        if (sc.dataset.v !== txt) { sc.dataset.v = txt; sc.innerHTML = `${txt}<span>/30 LIVE</span>`; }
      }
      if (cl) {
        // the turn's clock: 2:00 in freestyle, 1:00 in the 2-WHEEL SKILLS section (watch.clockMax)
        const t = fmtClock(Math.max(0, (v.watch.clockMax || 120) - v.watch.clock));
        if (cl.dataset.v !== t) { cl.dataset.v = t; cl.textContent = t; }
      }
      if (sp) {
        const t = `${v.watch.speedMph.toFixed(0)} mph`;
        if (sp.dataset.v !== t) { sp.dataset.v = t; sp.textContent = t; }
      }
      if (mv) {
        const list = v.watch.moves.slice(-3).reverse();
        const key = list.map((m) => m.n + m.p).join(',');
        if (mv.dataset.v !== key) {
          mv.dataset.v = key;
          mv.innerHTML = list.map((m) => `<div class="wMove">${esc(m.n)} +${m.p}</div>`).join('');
        }
      }
      if (nx) {
        const t = v.peerLost ? 'PEER DISCONNECTED' : 'YOUR TURN NEXT';
        if (nx.dataset.v !== t) { nx.dataset.v = t; nx.textContent = t; }
      }
    }
    if (toastT && performance.now() - toastT > 2200) { toastT = 0; toastEl.className = ''; }
  }

  // the JOIN sub-panel toggle (choice screen -> code entry) lives outside the rebuild key
  overlay.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement | null;
    if (t && t.getAttribute && t.getAttribute('data-act') === 'joinPanel') {
      lastOpenedJoin = true;
      const b = bodyEl();
      if (b) {
        b.innerHTML = joinPanel(session.view()) + `
          <div class="nRow"><button class="nBtn ghost" data-act="closeJoin" type="button">BACK</button></div>`;
        const inp = $('nInput') as HTMLInputElement | null;
        if (inp) inp.focus();
      }
    } else if (t && t.getAttribute && t.getAttribute('data-act') === 'closeJoin') {
      lastOpenedJoin = false;
      lastBodyKey = '';
      render();
    }
  });

  return {
    el: () => overlay,
    watchEl: () => watch,
    render,
    tick,
    toast,
    isOpen: () => !overlay.classList.contains('hidden'),
  };
}
