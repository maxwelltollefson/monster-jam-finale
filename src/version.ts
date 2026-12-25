/**
 * BUILD IDENTITY — which commit am I running, and is it still the latest one?
 *
 * WHY THIS FILE EXISTS
 * The game is a PWA served from GitHub Pages (and from the dev server on :8777, which is the
 * same app). A player on an installed iPhone PWA cannot tell what they have: a worker-cached
 * bundle, a stale HTTP cache and a fresh deploy all look identical on screen. So the build says
 * out loud what it is:
 *
 *   · WHERE THE NUMBERS COME FROM — never hand-typed. tools/stamp_version.mjs asks git and
 *     writes `src/version.generated.ts` (imported here) plus `public/version.json` (published
 *     next to the app). It runs from the npm predev / prebuild scripts AND from vite.config.ts
 *     before Vite reads the module graph, so every dev start and every Pages build carries the
 *     commit it was actually built from — there is nothing to remember to bump.
 *
 *   · WHERE IT IS SHOWN — a small non-interactive line at the bottom of the main menu
 *     (`v1.0.0 · a829623 · 24 Dec`, #menuVersion in index.html) and the full stamp in the
 *     settings/pause sheet (`Version 1.0.0 (a829623, built 2026-12-24 17:29)`), injected into
 *     the pause sheet's header so it is visible in both orientations — the sheet's own footer
 *     is hidden on a short landscape screen. Both are pointer-events:none: they can never eat a
 *     tap. Also on `window.__MJ.version` and `window.__VERSION__` for the headless checks.
 *
 *   · HOW "AM I ON THE LATEST?" IS ANSWERED — on boot (and when the app comes back to the
 *     foreground, and when the network returns) this fetches `version.json` from its own origin
 *     with `cache: 'no-store'` plus a cache-busting query. If the published `sha` differs from
 *     the running one, a small dismissible bar offers a one-tap reload. When they match there is
 *     no UI at all, and when the fetch fails (offline, no file, garbage) it fails in silence —
 *     a player must never see an error for a check they did not ask for.
 *     `public/sw.js` deliberately does NOT answer for `version.json` (see its fetch handler):
 *     a worker-cached copy would make this check permanently blind to a new deploy.
 */
import { VERSION_INFO } from './version.generated';

/** The stamp of the bundle that is running right now. */
export interface BuildVersion {
  /** package.json version — the human release number. */
  version: string;
  /** Full 40-char commit SHA. THE identity the update check compares. */
  sha: string;
  /** The same commit, 7 chars, as the UI prints it. */
  shaShort: string;
  /** The commit's own date, ISO 8601 with its offset (git log --format=%cI). */
  builtAt: string;
  /** git rev-list --count HEAD — monotonic commit count (or the CI run number on a shallow clone). */
  buildNumber: number;
  /** Tracked files modified in the working tree: a dev-server build, never a published one. */
  dirty: boolean;
}

/** What a published `version.json` says (the fields the running copy compares against). */
export interface PublishedVersion {
  version?: string;
  sha?: string;
  shaShort?: string;
  builtAt?: string;
  buildNumber?: number;
}

export const VERSION: BuildVersion = Object.freeze({
  version: String(VERSION_INFO.version || '0.0.0'),
  sha: String(VERSION_INFO.sha || 'dev'),
  shaShort: String(VERSION_INFO.shaShort || 'dev'),
  builtAt: String(VERSION_INFO.builtAt || ''),
  buildNumber: Number(VERSION_INFO.buildNumber || 0),
  dirty: (VERSION_INFO.dirty as unknown) === true,
});

// ---------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Split an ISO stamp into the wall-clock fields the COMMIT was made in (git's own local view).
 *  Read straight out of the string so the printout is identical on every machine — a player in
 *  another timezone must not be shown a different "built" time than the commit itself. */
function stampFields(iso: string): { y: string; mo: string; d: string; hh: string; mm: string; mon: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(iso || '');
  if (m) {
    const idx = Number(m[2]) - 1;
    return { y: m[1], mo: m[2], d: m[3], hh: m[4], mm: m[5], mon: MONTHS[idx] || m[2] };
  }
  const dt = new Date(iso || '');
  if (isNaN(dt.getTime())) return null;
  const p2 = (n: number) => String(n).padStart(2, '0');
  return {
    y: String(dt.getFullYear()), mo: p2(dt.getMonth() + 1), d: p2(dt.getDate()),
    hh: p2(dt.getHours()), mm: p2(dt.getMinutes()), mon: MONTHS[dt.getMonth()] || '',
  };
}

/** The one-line menu stamp: `v1.0.0 · a829623 · 24 Dec`. */
export function menuLine(): string {
  const f = stampFields(VERSION.builtAt);
  const parts = [`v${VERSION.version}`, VERSION.shaShort];
  if (f) parts.push(`${Number(f.d)} ${f.mon}`);
  return parts.join(' · ');
}

/** The full stamp for the settings/pause sheet: `Version 1.0.0 (a829623, built 2026-12-24 17:29)`. */
export function fullLine(): string {
  const f = stampFields(VERSION.builtAt);
  const built = f ? `${f.y}-${f.mo}-${f.d} ${f.hh}:${f.mm}` : 'unknown';
  return `Version ${VERSION.version} (${VERSION.shaShort}, built ${built})`;
}

// ---------------------------------------------------------------------------------------------
// Where it is shown
// ---------------------------------------------------------------------------------------------

const MENU_LINE_ID = 'menuVersion';
const PAUSE_LINE_ID = 'mj-pause-version';
const STYLE_ID = 'mj-ver-style';

function injectStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const st = document.createElement('style');
  st.id = STYLE_ID;
  st.textContent = `
/* the pause sheet's own version line: src/pauseUi.ts owns that sheet, so the line is injected
   into its header (never the footer — the footer is hidden on a short landscape screen) and
   styled from here, which keeps the sheet's module untouched. */
#mj-pause .pjVer { margin-top: 3px; font-size: 9.5px; letter-spacing: .09em; text-transform: none;
  opacity: .55; font-variant-numeric: tabular-nums; pointer-events: none;
  -webkit-user-select: none; user-select: none; overflow-wrap: anywhere; }
/* "UPDATE AVAILABLE" bar: fixed, quiet, dismissible, and lifted clear of the touch pedals while a
   run is live (the pedals own the bottom ~120 px on a coarse-pointer device).
   left/right + margin:auto (not left:50% + translateX) on purpose: a fixed box with only 'left'
   set is shrink-to-fit within the space to its right, so at 320 px it collapsed to half the
   screen and wrapped the sentence into a tall column. */
#mjUpdate { position: fixed; left: 0; right: 0; margin: 0 auto; bottom: calc(10px + var(--safe-b, 0px));
  z-index: 130; width: auto; max-width: min(460px, calc(100vw - 20px));
  display: flex; align-items: center; gap: 8px; box-sizing: border-box;
  padding: 8px 8px 8px 12px; border-radius: 12px;
  background: rgba(8, 10, 14, .97); border: 1px solid rgba(255, 212, 0, .55);
  box-shadow: 0 12px 34px rgba(0, 0, 0, .6); color: #f4f6fb;
  font: inherit; font-size: 10.5px; font-weight: 800; letter-spacing: 1.1px; text-transform: uppercase;
  -webkit-tap-highlight-color: transparent; animation: mjUpd .18s ease-out both; }
@keyframes mjUpd { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
#mjUpdate .ujTxt { min-width: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
#mjUpdate .ujTxt b { color: #ffd400; font-weight: 900; }
#mjUpdate button { font: inherit; cursor: pointer; -webkit-appearance: none; appearance: none; }
#mjUpdate .ujGo { flex: 0 0 auto; min-height: 36px; padding: 0 12px; border-radius: 9px; border: none;
  background: linear-gradient(90deg, #ffd400, #ff8a00); color: #14110a;
  font-size: 10.5px; font-weight: 900; letter-spacing: 1.4px; }
#mjUpdate .ujGo:active { filter: brightness(1.12); }
#mjUpdate .ujX { flex: 0 0 auto; width: 32px; min-height: 36px; border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, .22); background: rgba(255, 255, 255, .07); color: inherit;
  font-size: 12px; line-height: 1; }
/* While the bar is up it says MORE than the menu's one-liner ("you are on X, latest is Y"), and on
   a phone it is parked across the bottom of the panel where that line lives — so the line steps
   aside instead of peeking out half-covered behind the bar. It is back the moment the bar goes. */
body.mj-update-on .mjVer { opacity: 0; }
@media (hover: none) and (pointer: coarse) { #mjUpdate { bottom: calc(128px + var(--safe-b, 0px)); } }
body.mj-menu-open #mjUpdate { bottom: calc(10px + var(--safe-b, 0px)); }
`;
  document.head.appendChild(st);
}

/** Paint the menu's one-line stamp. Returns false when the element is not in the page. */
function paintMenu(): boolean {
  const el = document.getElementById(MENU_LINE_ID);
  if (!el) return false;
  const text = menuLine();
  if (el.textContent !== text) el.textContent = text;
  return true;
}

/** Paint the full stamp into the pause sheet's header, building the line the first time.
 *  Returns false while the sheet has not been mounted yet (src/pauseUi.ts builds it at boot). */
function paintPause(): boolean {
  const head = document.querySelector('#mj-pause .pjHead') as HTMLElement | null;
  if (!head) return false;
  let el = document.getElementById(PAUSE_LINE_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = PAUSE_LINE_ID;
    el.className = 'pjVer';
    el.setAttribute('role', 'note');
    const sub = document.getElementById('mj-pause-sub');
    if (sub && sub.parentElement === head) sub.insertAdjacentElement('afterend', el);
    else head.appendChild(el);
  }
  const text = fullLine();
  if (el.textContent !== text) el.textContent = text;
  return true;
}

/**
 * Show the stamp everywhere it belongs and publish it on `window.__VERSION__`. Idempotent.
 * Call it after the pause sheet exists (main.ts mounts it earlier in the same boot); if it does
 * not exist yet the line lands as soon as the sheet is appended to <body>.
 */
export function installVersionUi(): void {
  if (typeof document === 'undefined') return;
  injectStyle();
  paintMenu();
  if (!paintPause()) {
    try {
      // childList on <body> only (the pause sheet is appended there): a subtree observer would
      // fire on every HUD repaint. One-shot: it disconnects the moment the line is painted.
      const obs = new MutationObserver(() => { if (paintPause()) obs.disconnect(); });
      obs.observe(document.body, { childList: true });
    } catch { /* no MutationObserver: the menu line is still there */ }
  }
  publishGlobal();
}

function publishGlobal(): void {
  if (typeof window === 'undefined') return;
  try { (window as any).__VERSION__ = VERSION; } catch { /* frozen window, ignore */ }
}

// ---------------------------------------------------------------------------------------------
// "Am I on the latest?" — compare against the published version.json
// ---------------------------------------------------------------------------------------------

export interface UpdateCheck {
  /** Did the fetch land and parse? false = offline / missing file — never surfaced to a player. */
  ok: boolean;
  /** The URL that was asked (with its cache-busting query). */
  url: string;
  /** What the published build says, or null when the check could not read it. */
  latest: PublishedVersion | null;
  /** true only when the published sha is known, ours is known, and they differ. */
  updateAvailable: boolean;
}

const DEFAULT_CHECK: UpdateCheck = { ok: false, url: '', latest: null, updateAvailable: false };
const CHECK_MIN_GAP_MS = 60_000;
const BOOT_DELAY_MS = 1500;
const DISMISS_KEY = 'mj-update-dismissed';

let lastCheckAt = 0;
let lastResult: UpdateCheck = DEFAULT_CHECK;
let inFlight: Promise<UpdateCheck> | null = null;
const listeners = new Set<(c: UpdateCheck) => void>();

/** The published version.json on OUR origin, resolved against the deployed base path.
 *  Vite's base is './' so the Pages build lives under /monster-jam-finale/ — a root-absolute
 *  '/version.json' would 404 there. */
export function versionJsonUrl(): string {
  let base = './';
  try { base = (import.meta as any).env?.BASE_URL || './'; } catch { base = './'; }
  const rel = `${base.endsWith('/') ? base : base + '/'}version.json`;
  try { return new URL(rel, document.baseURI).href; } catch { return rel; }
}

/** Our own commit is real and the published one is a different real commit. */
function isNewer(latest: PublishedVersion | null): boolean {
  if (!latest || !latest.sha) return false;
  if (!VERSION.sha || VERSION.sha === 'dev') return false;   // an unstamped dev build has no rank
  return latest.sha !== VERSION.sha;
}

/**
 * Fetch the published stamp and compare. NEVER throws and NEVER logs: a failed check is not an
 * error a player should ever see — offline is a normal state for this app.
 */
export async function checkForUpdate(opts: { force?: boolean } = {}): Promise<UpdateCheck> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return DEFAULT_CHECK;
  if (inFlight) return inFlight;
  if (!opts.force && lastCheckAt > 0 && Date.now() - lastCheckAt < CHECK_MIN_GAP_MS) return lastResult;

  const url = versionJsonUrl();
  const bust = `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}`;
  inFlight = (async () => {
    let out: UpdateCheck = { ok: false, url: bust, latest: null, updateAvailable: false };
    try {
      // 'no-store' bypasses the HTTP cache; public/sw.js does not intercept this URL at all, so
      // nothing between the player and the server can answer with a build that is no longer there.
      const res = await fetch(bust, { cache: 'no-store', credentials: 'same-origin' });
      if (res && res.ok) {
        const txt = await res.text();
        const json = JSON.parse(txt) as PublishedVersion;
        if (json && typeof json === 'object') {
          out = { ok: true, url: bust, latest: json, updateAvailable: isNewer(json) };
        }
      }
    } catch { /* offline / 404 / HTML fallback page — silent by design */ }
    lastResult = out;
    lastCheckAt = Date.now();
    inFlight = null;
    for (const fn of listeners) { try { fn(out); } catch { /* ignore */ } }
    return out;
  })();
  return inFlight;
}

/** Subscribe to check results (main.ts / probes do not need this, the notice does). */
export function onVersionCheck(fn: (c: UpdateCheck) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- the notice -------------------------------------------------------------------------------

function dismissed(latest: PublishedVersion): boolean {
  try { return sessionStorage.getItem(DISMISS_KEY) === String(latest.sha || ''); } catch { return false; }
}

function hideNotice(): void {
  const el = document.getElementById('mjUpdate');
  if (el && el.parentElement) el.parentElement.removeChild(el);
  if (typeof document !== 'undefined') document.body.classList.remove('mj-update-on');
}

/** One tap: make the worker look for a new deploy, then reload into it. */
async function reloadToLatest(): Promise<void> {
  try {
    const nav: any = navigator;
    if (nav.serviceWorker && nav.serviceWorker.getRegistrations) {
      const regs = await nav.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r: any) => r.update().catch(() => null)));
    }
  } catch { /* no worker: a plain reload is still a network-first navigation */ }
  try { location.reload(); } catch { /* ignore */ }
}

/** Show / refresh / hide the "UPDATE AVAILABLE" bar for a check result. */
function renderNotice(c: UpdateCheck): void {
  if (typeof document === 'undefined') return;
  if (!c.updateAvailable || !c.latest) { hideNotice(); return; }
  const latest = c.latest;
  if (dismissed(latest)) { hideNotice(); return; }

  const head = `UPDATE AVAILABLE — you are on ${VERSION.shaShort}, latest is ${latest.shaShort || String(latest.sha).slice(0, 7)}`;
  let el = document.getElementById('mjUpdate');
  if (!el) {
    injectStyle();
    el = document.createElement('div');
    el.id = 'mjUpdate';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    const txt = document.createElement('span');
    txt.className = 'ujTxt';
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'ujGo';
    go.textContent = 'RELOAD';
    go.title = 'Load the newer build';
    go.addEventListener('click', () => { void reloadToLatest(); });
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ujX';
    x.textContent = '✕';
    x.setAttribute('aria-label', 'Dismiss the update notice');
    x.addEventListener('click', () => {
      try { sessionStorage.setItem(DISMISS_KEY, String(latest.sha || '')); } catch { /* private mode */ }
      hideNotice();
    });
    el.append(txt, go, x);
    document.body.appendChild(el);
  }
  document.body.classList.add('mj-update-on');
  const txt = el.querySelector('.ujTxt');
  if (txt) txt.textContent = head;
}

// The notice follows every check, including the ones triggered from `__MJ.versionCheck()`.
onVersionCheck(renderNotice);

/**
 * Boot hook (main.ts): paint the stamps, then start the three quiet moments that re-ask the
 * question — a beat after boot, whenever the app comes back to the foreground (a resumed PWA
 * can sit on a week-old build), and when the network returns.
 */
export function initVersion(): void {
  installVersionUi();
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  try {
    const later = (ms: number, fn: () => void) => { try { setTimeout(fn, ms); } catch { fn(); } };
    later(BOOT_DELAY_MS, () => { void checkForUpdate(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void checkForUpdate();
    });
    window.addEventListener('online', () => { void checkForUpdate({ force: true }); });
  } catch { /* no timers: the boot check is the only thing lost */ }
}

// `window.__VERSION__` is available from the moment this module is evaluated (before main.ts has
// finished booting), so a probe never has to wait for the menu.
publishGlobal();
