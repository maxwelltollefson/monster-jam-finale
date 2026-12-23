/**
 * MAIN-MENU CHROME (src/menuUi.ts)
 * -------------------------------------------------------------------------------------------
 * Everything on the menu that is NOT the start flow itself:
 *   - the career line in the hero (team + truck) and the CAREER tile's one-line status,
 *   - the GARAGE tile's "on the truck" line,
 *   - the EVENT DRIVERS disclosure summary (the four `input.name` fields stay in the DOM and
 *     stay what `src/ui.ts` / netplay read — this only writes the one-line preview),
 *   - the VENUES tile (proxies the track picker's own control) and the TUNING tile (opens the
 *     tuning panel through the same module main.ts loads lazily).
 *
 * Nothing here decides a mode, starts a run, or owns an id that another module binds: `ui.ts`
 * owns #modeEvent / #modePractice / #modeRace / #startBtn / #lbList / #menuTrack,
 * `careerUi.ts` binds #careerBtn, `garage.ts` binds #garageBtn and `main.ts` binds #multiBtn.
 * Every lookup is guarded, so a missing element (a boot without the career module, a probe that
 * removed the markup) can never throw.
 */
import { hasCareer, peek as careerPeek } from './career';
import { getSelectedTruckId, loadTruckCatalog, onTruckChange } from './trucks';

const $ = (id: string): HTMLElement | null =>
  (typeof document === 'undefined' ? null : document.getElementById(id));

/** Write only on change: these run on every menu open and every truck change. */
function setText(el: HTMLElement | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}

/** "Arena" / "Stadium" — the season tier, short enough for the tile's one line. */
function tierShort(tier: unknown): string {
  return tier === 'arena' ? 'Arena' : 'Stadium';
}

/** The hero's "your team" line: team + truck, or nothing at all when there is no career. */
function refreshTeam(): void {
  const row = $('menuTeam');
  const txt = $('menuTeamTxt');
  if (!row || !txt) return;
  let line = '';
  try {
    const s = careerPeek();
    if (s) {
      const p = s.player || ({} as any);
      const team = String(p.teamName || p.teamOrg || '').trim();
      const truck = String(p.truckName || '').trim();
      // the team, then the truck once they have one (a fresh career drives a plain body that has
      // no livery name yet — printing "blank body" in the hero read like placeholder data)
      line = truck ? `${team || 'Independent'} · ${truck}` : (team || 'Independent');
      if (s.event) line += ' · event in progress';
    }
  } catch { /* no career module in this build */ }
  row.hidden = line === '';
  if (line) setText(txt, line);
}

/** The CAREER tile: "Start a season" vs the season/tier a save is sitting on. */
function refreshCareer(): void {
  let text = 'Start a season';
  try {
    const s = careerPeek();
    if (s) text = `Season ${s.season} · ${tierShort(s.tier)}`;
    else if (hasCareer()) text = 'Resume season';
  } catch { /* ignore */ }
  setText($('careerSub'), text);
}

/** The GARAGE tile: the truck that is actually on the truck (`#garageLockedName`, set by
 *  src/garage.ts when it mounts and on every lock-in), else the catalogue's name for the stored
 *  selection. The catalogue is fetched once and cached for the session by src/trucks.ts. */
let catalogNames: Map<string, string> | null = null;
function refreshTruck(): void {
  let id = '';
  try { id = getSelectedTruckId(); } catch { /* ignore */ }
  let name = '';
  try {
    const raw = ($('garageLockedName')?.textContent || '').trim();
    if (raw && raw !== '—') name = raw;
  } catch { /* ignore */ }
  if (!name && catalogNames && id) name = catalogNames.get(id) || '';
  setText($('garageSub'), name || 'Pick a truck');
  if (!name && id && !catalogNames) {
    void loadTruckCatalog().then((list) => {
      catalogNames = new Map(list.map((t) => [t.id, t.name]));
      const hit = catalogNames.get(id);
      if (hit) setText($('garageSub'), hit);
    }).catch(() => null);
  }
}

/** The EVENT DRIVERS disclosure's preview: the names that will actually be used. */
function refreshDrivers(): void {
  const inputs = [...document.querySelectorAll<HTMLInputElement>('#menu input.name')];
  if (!inputs.length) return;
  const names = inputs.map((i) => i.value.trim()).filter((n) => n.length > 0);
  setText($('drvSum'), names.length ? names.join(' · ') : 'Driver 1 is you');
}

/** The VENUES tile: how many places are on disk, once the picker has indexed them. */
let venueCountTried = false;
function refreshVenueCount(): void {
  if (venueCountTried) return;
  const handle = (window as any).__TRACKS;
  if (!handle || typeof handle.venues !== 'function') return;
  venueCountTried = true;
  try {
    Promise.resolve(handle.venues()).then((rows: any[]) => {
      const n = Array.isArray(rows) ? rows.length : 0;
      if (n > 0) setText($('tracksSub'), `${n} venues`);
      else venueCountTried = false;
    }).catch(() => { venueCountTried = false; });
  } catch { venueCountTried = false; }
}

/** Refresh every summary line on the menu. Cheap, idempotent, safe to call any time. */
export function refreshMenuChrome(): void {
  refreshTeam();
  refreshCareer();
  refreshTruck();
  refreshDrivers();
  refreshVenueCount();
}

/** Open the venues (track) sheet through the picker's own control — it owns the overlay. */
export function openVenues(): void {
  const btn = $('mj-track-btn');
  if (btn) { btn.click(); return; }
  try { (window as any).__TRACKS?.open?.(); } catch { /* ignore */ }
}

/** Open the tuning panel. `main.ts` loads src/tuningUi.ts lazily through import.meta.glob, so
 *  this does the same: a build without that module simply does nothing. */
export async function openTuning(): Promise<void> {
  try {
    const mod: any = await import('./tuningUi');
    const fn = mod?.openTuningPanel ?? mod?.openPanel ?? mod?.open;
    if (typeof fn === 'function') { fn(); return; }
  } catch (e) { console.warn('[menu] tuning panel unavailable', e); }
  try { ($('mj-tune-tab') as HTMLElement | null)?.click(); } catch { /* ignore */ }
}

let installed = false;

/** Wire the menu chrome once (called from the Ui constructor). */
export function installMenuChrome(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  $('tracksTile')?.addEventListener('click', () => openVenues());
  $('tuneTile')?.addEventListener('click', () => { void openTuning(); });

  // the disclosure preview follows what is typed, and the fields are what `ui.start()` reads
  for (const inp of document.querySelectorAll<HTMLInputElement>('#menu input.name')) {
    inp.addEventListener('input', () => refreshDrivers());
  }

  // a new truck (garage lock-in, `__GARAGE.lock`, another tab) updates the GARAGE line
  try { onTruckChange(() => refreshTruck()); } catch { /* trucks module absent */ }

  refreshMenuChrome();
  // main.ts publishes `__TRACKS` after the first frame; one delayed pass picks the venue count up
  try { setTimeout(() => refreshMenuChrome(), 2500); } catch { /* ignore */ }
}
