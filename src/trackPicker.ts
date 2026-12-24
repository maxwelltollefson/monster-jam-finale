/**
 * src/trackPicker.ts — the venue picker overlay. Self-contained: it injects its own <style> and
 * DOM, so index.html and garage.ts stay untouched.
 *
 * It lists PLACES, not levels. `public/assets/tracks/index.json` holds physical levels and one
 * place is often two of them (Allegiant 2026 = `allegiant2026` freestyle + `allegiant-2026-racing`
 * racing); `buildVenues()` in src/tracks.ts groups them, so the sheet shows ONE row per place in
 * three groups — WORLD FINALS at the top, LARGE STADIUMS, SMALL ARENAS at the bottom — with what
 * the place offers under its name ('FREESTYLE · RACING · 80 × 130 m').
 *
 * WHICH LEVEL LOADS IS THE MODE'S DECISION, NEVER THE ROW'S:
 *   - picking a place stores it (`localStorage['mj-venue-id']`) and loads its FREESTYLE build;
 *   - pressing RACE on a place loads the level that place RACES ON (`venueRaceLevel` in
 *     src/tracks.ts): its own racing build when it is another level — `selectTrack` → reload —
 *     and the boot arms the RACE pill (`sessionStorage['mj-race-arm']`, consumed by main.ts once
 *     the index proves the level can race), so the player lands on the racing level with RACE
 *     armed and presses START;
 *   - a place that races where it stands (Las Vegas: one build, its own racing.json) needs no
 *     reload — the pill is simply armed here;
 *   - a place with no authored course anywhere keeps the old behaviour (RACE pill disabled).
 *
 * A LOCKED LAYOUT IS MODE-LOCKED IN FREE PLAY (`levelLockFor` in src/tracks.ts, applied by
 * src/ui.ts): an index row whose `mode` is 'racing' offers RACE and nothing else, one whose `mode`
 * is 'skills' offers no free-play mode at all — the menu disables the pills it cannot host, prints
 * why, and shows ONE switch back to the place's freestyle build (`#layoutSwitch`,
 * `switchToFreestyleLayout`: the same reload as the RACE arm, mirrored flag `mj-free-arm`). In this
 * sheet that way back is the row itself: it reads FREESTYLE (and now also 'race only' /
 * 'skills only') and picking a place always lands on its freestyle build. Career competitions are
 * never gated — the engine picks its own level per kind and starts it without the menu's pills.
 *
 *   window.__TRACKS = { list(), venues(), selected(), select(id), selectVenue(key), open(), close() }
 *
 * Styling follows index.html: dark glass panels, gold CTA, letter-spaced uppercase labels and the
 * iPhone safe-area insets.
 */
import {
  DEFAULT_TRACK_ID, LevelLock, TIER_LABEL, TIER_ORDER, TrackIndexRow, TrackTier, TrackVenue,
  armRaceOnNextBoot, buildVenues, clearFreeArm, clearRaceArm, levelLockFor, listTracks, loadTrackIndex,
  loadedLevelId, readTrackFailure, selectTrack, selectedTrackId, selectedVenueKey, setSelectedVenueKey,
  switchToFreestyleLayout, venueDefaultLevel, venueForTrack, venueRaceLevel,
} from './tracks';
import type { TrackFailure } from './tracks';

const STYLE_ID = 'mj-track-picker-style';
const BTN_ID = 'mj-track-btn';
const OVERLAY_ID = 'mj-track-overlay';

const CSS = `
/* The TRACKS pill lives at the TOP of the screen, never in the pedal zone. On an iPhone the touch
   pedals own the bottom-right column (at 844x390 GAS is y 92..220 and BRAKE y 242..370, x 710..830)
   and the old bottom-right pill sat at y 332..376 across x 710..830 — i.e. on top of the bottom
   38 px of BRAKE, so a thumb reaching for the brake could hit TRACKS. Free top spots, measured
   with elementFromPoint at 390x844, 844x390 and 667x375 (safe-area vars simulated):
     portrait   under the HUD title, right of the #chassis panel:  x 160..378, y 126..170
                (126 = #title's worst-case bottom 125 with a 34-char truck + 25-char track name)
     landscape  the top row, left of #scoreBadge (98 px) and clear of #steerMode (y 44..84):
                y 12..56, right edge at 100vw - 124
     race       body.mj-racing hides #title/#chassis/#scoreBadge and lays the #mjRaceHud strip
                across the screen at y 92..191, so on a phone in portrait the pill moves up into
                the empty top-right corner beside the clock (118 px wide, label over name).
   min-height 44 px, padded by var(--safe-*), and it still shows the place name. */
#${BTN_ID} {
  position: fixed; z-index: 46; display: flex; align-items: center; gap: 8px; overflow: hidden;
  top: calc(126px + var(--safe-t, 0px)); right: calc(12px + var(--safe-r, 0px));
  max-width: min(218px, calc(100vw - 172px - var(--safe-l, 0px) - var(--safe-r, 0px)));
  min-height: 44px; padding: 8px 12px;
  background: rgba(8,10,14,.62); border: 1px solid rgba(255,255,255,.14); border-radius: 12px;
  color: #fff; font: inherit; font-size: 10px; font-weight: 800; letter-spacing: 3px;
  text-transform: uppercase; cursor: pointer; backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px); transition: border-color .15s, background .15s;
}
#${BTN_ID}:hover { background: rgba(255,255,255,.10); border-color: rgba(255,212,0,.45); }
#${BTN_ID} .mj-tr-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: #ffd400;
  box-shadow: 0 0 10px rgba(255,212,0,.8); }
#${BTN_ID} .mj-tr-txt { display: flex; align-items: center; gap: 8px; flex: 0 1 auto; min-width: 0; }
/* The label never shrinks: when the pill has to give up width it is the place name that
   ellipsises, never "TRACKS" (flex-shrink on both split the shortfall and the label lost half its
   letters on a 667 px landscape screen). */
#${BTN_ID} .mj-tr-lbl { flex: 0 0 auto; white-space: nowrap; }
#${BTN_ID} .mj-tr-cur { flex: 0 1 auto; min-width: 0; opacity: .55; letter-spacing: 1.6px;
  font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The clock is centred with left:50% and so ignores the side insets: a notch in landscape pulls
   the pill left by --safe-r, and the width cap has to follow or it runs over the clock. */
@media (orientation: landscape) {
  #${BTN_ID} {
    top: calc(12px + var(--safe-t, 0px)); right: calc(124px + var(--safe-r, 0px));
    max-width: min(230px, calc(50vw - 194px - var(--safe-r, 0px)));
    gap: 6px; padding: 8px 10px;
  }
  #${BTN_ID} .mj-tr-txt { gap: 6px; }
}
/* phone portrait in a race: the corner beside the clock is 126 px wide, so the pill stacks the
   label over the name to keep both inside it */
@media (orientation: portrait) and (max-width: 520px) {
  body.mj-racing #${BTN_ID} {
    top: calc(12px + var(--safe-t, 0px));
    max-width: calc(118px - var(--safe-r, 0px));
  }
  body.mj-racing #${BTN_ID} .mj-tr-txt { flex-direction: column; align-items: flex-start; gap: 1px; }
  body.mj-racing #${BTN_ID} .mj-tr-cur { max-width: 100%; font-size: 9px; letter-spacing: 1.2px; }
}

/* ---- the sheet ---------------------------------------------------------------------------- */
#${OVERLAY_ID} {
  position: fixed; inset: 0; z-index: 48; display: flex; align-items: center; justify-content: center;
  padding: calc(12px + var(--safe-t, 0px)) calc(12px + var(--safe-r, 0px))
           calc(12px + var(--safe-b, 0px)) calc(12px + var(--safe-l, 0px));
  background: rgba(4,6,10,.72); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
}
#${OVERLAY_ID}.mj-tr-hidden { display: none; }
/* The card is a flex column: the header (brand / title / close) and the import hint stay put and
   the GROUPED LIST is what scrolls, so a phone in landscape scrolls rows under a fixed title. */
#${OVERLAY_ID} .mj-tr-card {
  width: min(620px, 100%); max-height: 100%; display: flex; flex-direction: column; overflow: hidden;
  background: rgba(8,10,14,.9); border: 1px solid rgba(255,255,255,.12); border-radius: 18px;
  padding: 18px 18px 12px; box-shadow: 0 30px 90px rgba(0,0,0,.6); position: relative;
}
#${OVERLAY_ID} .mj-tr-brand { font-size: 10px; letter-spacing: 5px; text-transform: uppercase;
  opacity: .5; }
/* The title and the close button share one row, so the list can never scroll under the button
   (an absolutely-positioned close overlapped the first group header by 6 px at 844x390). */
#${OVERLAY_ID} .mj-tr-title { display: flex; align-items: center; gap: 12px; margin: 6px 0 2px; }
#${OVERLAY_ID} h2 { flex: 1 1 auto; min-width: 0; margin: 0; font-size: clamp(22px, 3vw, 30px);
  font-weight: 900; letter-spacing: 1px; }
#${OVERLAY_ID} .mj-tr-sub { font-size: 10px; letter-spacing: 2.2px; text-transform: uppercase;
  opacity: .55; }
/* 44 px (it was 34): every control in this sheet has to clear the same target minimum */
#${OVERLAY_ID} .mj-tr-close {
  flex: 0 0 auto; width: 44px; height: 44px; border-radius: 12px;
  border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.06); color: #fff;
  font: inherit; font-size: 18px; font-weight: 700; line-height: 1; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
}
#${OVERLAY_ID} .mj-tr-close:hover { background: rgba(255,255,255,.14); }
#${OVERLAY_ID} .mj-tr-list {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  margin-top: 6px; padding-right: 2px; overscroll-behavior: contain;
}

/* one group per tier, each with its own accent so which is which reads at a glance */
#${OVERLAY_ID} .mj-tr-group { --mj-tier: rgba(255,255,255,.62); }
#${OVERLAY_ID} .mj-tr-group + .mj-tr-group { margin-top: 8px; }
#${OVERLAY_ID} .mj-tr-group[data-tier="world-finals"] { --mj-tier: #ffd400; }
#${OVERLAY_ID} .mj-tr-group[data-tier="stadium"] { --mj-tier: #6cc7ff; }
#${OVERLAY_ID} .mj-tr-group[data-tier="arena"] { --mj-tier: #c79bff; }
#${OVERLAY_ID} .mj-tr-head {
  display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 8px 2px;
  margin: 0; background: none; border: 0; border-radius: 10px; color: var(--mj-tier); font: inherit;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
#${OVERLAY_ID} .mj-tr-head:hover { background: rgba(255,255,255,.04); }
#${OVERLAY_ID} .mj-tr-head-lbl { flex: 0 0 auto; font-size: 10px; font-weight: 900; letter-spacing: 3.4px;
  text-transform: uppercase; white-space: nowrap; }
#${OVERLAY_ID} .mj-tr-head-rule { flex: 1 1 auto; height: 1px;
  background: linear-gradient(90deg, var(--mj-tier), rgba(255,255,255,0)); opacity: .45; }
#${OVERLAY_ID} .mj-tr-head-n { flex: 0 0 auto; color: #fff; font-size: 9px; font-weight: 800;
  letter-spacing: 1.6px; opacity: .45; }
#${OVERLAY_ID} .mj-tr-head-chev { flex: 0 0 auto; width: 14px; text-align: center; color: #fff;
  font-size: 10px; opacity: .5; transition: transform .15s; }
#${OVERLAY_ID} .mj-tr-group.mj-tr-collapsed .mj-tr-head-chev { transform: rotate(-90deg); }
#${OVERLAY_ID} .mj-tr-group.mj-tr-collapsed .mj-tr-rows { display: none; }
#${OVERLAY_ID} .mj-tr-rows { display: flex; flex-direction: column; gap: 8px; padding: 2px 0 6px; }

#${OVERLAY_ID} .mj-tr-row {
  display: flex; align-items: center; gap: 12px; width: 100%; min-height: 44px; text-align: left;
  margin: 0; padding: 12px 14px; border-radius: 13px; border: 1px solid rgba(255,255,255,.10);
  background: rgba(255,255,255,.05); color: #fff; font: inherit; cursor: pointer;
  transition: background .15s, border-color .15s;
}
#${OVERLAY_ID} .mj-tr-row:hover { background: rgba(255,255,255,.10);
  border-color: rgba(255,212,0,.40); }
#${OVERLAY_ID} .mj-tr-row.mj-tr-on { border-color: rgba(255,212,0,.65);
  background: linear-gradient(90deg, rgba(255,212,0,.20), rgba(255,138,0,.08)); }
#${OVERLAY_ID} .mj-tr-main { min-width: 0; flex: 1 1 auto; }
#${OVERLAY_ID} .mj-tr-name { display: block; font-size: 15px; font-weight: 800;
  letter-spacing: .3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* what the place offers: the mode chips, then the dirt footprint */
#${OVERLAY_ID} .mj-tr-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 5px;
  margin-top: 5px; }
#${OVERLAY_ID} .mj-tr-sep { font-size: 9px; opacity: .28; }
#${OVERLAY_ID} .mj-tr-chip { display: inline-block; padding: 2px 7px; border-radius: 999px;
  border: 1px solid rgba(255,255,255,.18); background: rgba(255,255,255,.07); color: rgba(255,255,255,.82);
  font-size: 8.5px; font-weight: 800; letter-spacing: 1.6px; text-transform: uppercase;
  white-space: nowrap; }
#${OVERLAY_ID} .mj-tr-chip-only { color: rgba(255,255,255,.58); border-color: rgba(255,255,255,.12); }
#${OVERLAY_ID} .mj-tr-chip-bad { color: #ff9a9a; border-color: rgba(255,107,107,.45);
  background: rgba(255,107,107,.10); }
#${OVERLAY_ID} .mj-tr-size { font-size: 9px; font-weight: 700; letter-spacing: 1.8px;
  text-transform: uppercase; opacity: .45; white-space: nowrap; }
#${OVERLAY_ID} .mj-tr-go { flex: 0 0 auto; padding: 8px 13px; border-radius: 999px;
  font-size: 9px; font-weight: 900; letter-spacing: 2px; text-transform: uppercase;
  color: #14110a; background: rgba(255,255,255,.34); }
#${OVERLAY_ID} .mj-tr-row.mj-tr-on .mj-tr-go,
#${OVERLAY_ID} .mj-tr-row:hover .mj-tr-go { background: linear-gradient(90deg,#ffd400,#ff8a00); }
#${OVERLAY_ID} .mj-tr-empty { padding: 4px 4px 10px; font-size: 9px; letter-spacing: 2px;
  text-transform: uppercase; opacity: .35; }
#${OVERLAY_ID} .mj-tr-foot { flex: 0 0 auto; margin-top: 8px; font-size: 9px; letter-spacing: 2px;
  text-transform: uppercase; opacity: .4; line-height: 1.6; }
#${OVERLAY_ID} .mj-tr-err { font-size: 11px; color: #ff6b6b; letter-spacing: .5px;
  line-height: 1.6; }
@media (max-width: 430px) {
  #${OVERLAY_ID} .mj-tr-card { padding: 14px 12px 10px; }
  #${OVERLAY_ID} .mj-tr-name { font-size: 14px; }
  #${OVERLAY_ID} .mj-tr-chip { font-size: 8px; letter-spacing: 1.2px; padding: 2px 6px; }
  #${OVERLAY_ID} .mj-tr-row { padding: 11px 12px; gap: 10px; }
}
/* landscape phone: the sheet is ~366 px tall — spend it on rows, not on the import hint */
@media (orientation: landscape) and (max-height: 430px) {
  #${OVERLAY_ID} .mj-tr-card { padding: 10px 14px 10px; }
  #${OVERLAY_ID} .mj-tr-brand { display: none; }
  #${OVERLAY_ID} .mj-tr-title { margin: 0 0 2px; gap: 10px; }
  #${OVERLAY_ID} h2 { font-size: 17px; }
  #${OVERLAY_ID} .mj-tr-foot { display: none; }
  #${OVERLAY_ID} .mj-tr-list { margin-top: 2px; }
}
`;

let rows: TrackIndexRow[] = [];
let venues: TrackVenue[] = [];
let overlay: HTMLDivElement | null = null;
let btn: HTMLButtonElement | null = null;
/** Group headers the player folded away (per page). */
const collapsed = new Set<TrackTier>();
let racePillHooked = false;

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

// ---------------------------------------------------------------- the venue model, live

function rebuild(): void { venues = buildVenues(rows); }

/** The level this page was actually built on (`__MJ.track.id`, else the stored choice). */
function loadedTrackId(): string {
  const active = TRACKS_HANDLE.active;
  return (typeof active === 'string' && active) ? active : loadedLevelId();
}

/** The layout lock in force for the loaded level (a racing/skills build is mode-locked). */
function currentLock(): LevelLock {
  return levelLockFor(loadedTrackId(), rows);
}

/** What the pill and the sheet call a level: its PLACE, never the "… Freestyle" level name. */
function venueLabel(id: string): string {
  const v = venueForTrack(venues, id);
  if (v) return v.name;
  const hit = rows.find((r) => r.id === id);
  return hit ? hit.name : id;
}

/** The place the player is on: the loaded level names it, the stored choice is the fallback. */
function currentVenue(): TrackVenue | null {
  const byTrack = venueForTrack(venues, loadedTrackId());
  if (byTrack) return byTrack;
  const stored = selectedVenueKey();
  return stored ? venues.find((v) => v.key === stored) ?? null : null;
}

function refreshPill(): void {
  if (!btn) return;
  const id = loadedTrackId();
  const cur = btn.querySelector('.mj-tr-cur');
  if (cur) cur.textContent = venueLabel(id);
  const hit = rows.find((r) => r.id === id);
  btn.setAttribute('title', hit ? `Driving ${hit.name}` : 'Tracks');
}

/** What the place offers, as the chips under its name: FREESTYLE · RACING · SKILLS. */
function modeWords(v: TrackVenue): string[] {
  const w = ['Freestyle'];
  if (v.racing) w.push('Racing');
  if (v.skills) w.push('Skills');
  return w;
}

/** The dirt footprint of the place (its default build), e.g. '80 × 130 m'. */
function sizeText(v: TrackVenue): string {
  const def = venueDefaultLevel(v);
  const row = v.levels.find((r) => r.id === def) || v.levels.find((r) => r.bounds) || v.levels[0];
  const b = row?.bounds;
  if (!b) return '';
  const w = Math.round(Number(b.maxX) - Number(b.minX));
  const d = Math.round(Number(b.maxZ) - Number(b.minZ));
  if (!(w > 0 && d > 0)) return '';
  return `${w} × ${d} m`;
}

// ---------------------------------------------------------------- picking a place

/**
 * Load a place: remember it, then load its FREESTYLE build (`venueDefaultLevel`). The mode is the
 * pill's business — `onRacePressed` switches to the racing build when the player asks for RACE.
 */
function pickVenue(v: TrackVenue): void {
  const target = venueDefaultLevel(v);
  setSelectedVenueKey(v.key);
  // A fresh place pick always lands in freestyle: the RACE arm belongs to a RACE press, and the
  // free arm is only ever written by the one-tap switch off a locked layout.
  clearRaceArm();
  clearFreeArm();
  if (target && target !== loadedTrackId()) { selectTrack(target); return; }   // stores + reloads
  close();
}

/**
 * Pressing RACE must not be refused just because this page was built on the freestyle level.
 * The MODE decides the level: `venueRaceLevel()` names the level the place RACES on — its own
 * racing build when that build ships an authored course, else this level when it has one, else
 * nothing. When that answer is another level, switch to it and let the next boot arm the pill
 * (`armRaceOnNextBoot`). Nothing happens when this build races where it stands (Las Vegas) and
 * nothing happens on a place with no course at all — src/ui.ts keeps the pill disabled there.
 *
 * The switch is NOT skipped just because this build happens to ship a racing.json: Atlanta 2025's
 * freestyle build still carries the 150 m drag strip it was imported with, and that must never
 * beat the place's own 354 m racing course (`atlanta-2025-racing`).
 */
async function onRacePressed(): Promise<void> {
  const pill = document.getElementById('modeRace');
  if (pill && (pill.classList.contains('off') || pill.getAttribute('aria-disabled') === 'true')) return;
  if (!rows.length) {
    try { rows = await listTracks(); rebuild(); } catch { return; }
  }
  const loaded = loadedTrackId();
  const v = venueForTrack(venues, loaded);
  const target = venueRaceLevel(v, loaded);
  if (!v || !target || target === loaded) return;          // this build races where it stands
  console.info(`[tracks] RACE on ${v.name}: switching ${loaded} → ${target} (the place's racing build)`);
  setSelectedVenueKey(v.key);
  armRaceOnNextBoot();                                     // main.ts arms the pill on the reload
  selectTrack(target);                                     // stores mj-track-id + reloads the page
}

/** The pill's own listener (src/ui.ts) is registered first, so RACE is already armed here. */
function wireRacePill(): void {
  if (racePillHooked || typeof document === 'undefined') return;
  const pill = document.getElementById('modeRace');
  if (!pill) return;
  racePillHooked = true;
  pill.addEventListener('click', () => { void onRacePressed(); });
}

// ---------------------------------------------------------------- rendering

function venueRow(v: TrackVenue, cur: TrackVenue | null, failed: TrackFailure | null): HTMLElement {
  const on = !!cur && cur.key === v.key;
  const def = venueDefaultLevel(v);
  /** On ANOTHER of this place's builds (its racing/skills build after a RACE press)? */
  const otherBuild = on && loadedTrackId() !== def;
  const row = el('button', 'mj-tr-row' + (on ? ' mj-tr-on' : ''));
  row.setAttribute('type', 'button');
  row.setAttribute('data-venue', v.key);
  row.setAttribute('data-track-id', def);
  row.setAttribute('data-tier', v.tier);
  row.setAttribute('data-modes', modeWords(v).join(',').toLowerCase());
  if (on) row.setAttribute('aria-current', 'true');

  const main = el('span', 'mj-tr-main');
  main.appendChild(el('span', 'mj-tr-name', v.name));
  const meta = el('span', 'mj-tr-meta');
  const words = modeWords(v);
  const items: HTMLElement[] = [];
  if (words.length === 1) {
    items.push(el('span', 'mj-tr-chip mj-tr-chip-only', `${words[0]} only`));
  } else {
    for (const w of words) items.push(el('span', 'mj-tr-chip', w));
  }
  const size = sizeText(v);
  if (size) items.push(el('span', 'mj-tr-size', size));
  // ON A LOCKED BUILD (this page was built on the place's racing or skills layout): the row says
  // so, because the mode pills on the menu are locked with it and the way back is this row —
  // picking a place always lands in its freestyle build (see `pickVenue`).
  const hereLock = otherBuild ? levelLockFor(loadedTrackId(), rows) : null;
  if (hereLock?.locked) {
    row.setAttribute('data-lock', hereLock.mode);
    items.push(el('span', 'mj-tr-chip mj-tr-chip-only',
      hereLock.mode === 'racing' ? 'race only' : 'skills only'));
  } else {
    row.setAttribute('data-lock', '');
  }
  // A level that failed to build on the previous boot is named, so the list never invites the
  // player to walk into the same wall unknowingly (main.ts wrote the note before falling back).
  if (failed && v.levels.some((r) => r.id === failed.id)) {
    items.push(el('span', 'mj-tr-chip mj-tr-chip-bad', 'failed to load last time'));
  }
  // '·' between the items, so the line reads FREESTYLE · RACING · 80 × 130 m in the DOM too
  items.forEach((node, i) => {
    if (i) meta.appendChild(el('span', 'mj-tr-sep', '·'));
    meta.appendChild(node);
  });
  main.appendChild(meta);
  row.appendChild(main);

  const go = el('span', 'mj-tr-go', on ? (otherBuild ? 'Freestyle' : 'Driving') : 'Drive');
  row.appendChild(go);
  row.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // Already on the build this place loads by default (its freestyle build): nothing to do. On
    // ANOTHER of its builds — its racing build after a RACE press — the row still loads the PLACE,
    // and picking a place always lands in freestyle (that is the way back from RACE).
    if (on && !otherBuild) { close(); return; }
    // Say what is happening before the reload: the arena is built from scratch on the next page
    // load, which is a visible wait on a phone.
    go.textContent = 'loading…';
    setTimeout(() => { pickVenue(v); }, 60);
  });
  return row;
}

function toggleGroup(tier: TrackTier, group: HTMLElement, head: HTMLElement, count: number): void {
  if (!count) return;                   // nothing to fold away in an empty group
  if (collapsed.has(tier)) collapsed.delete(tier); else collapsed.add(tier);
  const shut = collapsed.has(tier);
  group.classList.toggle('mj-tr-collapsed', shut);
  head.setAttribute('aria-expanded', shut ? 'false' : 'true');
}

function render(): void {
  if (!overlay) return;
  const list = overlay.querySelector('.mj-tr-list');
  if (!list) return;
  list.textContent = '';
  if (!rows.length) {
    list.appendChild(el('div', 'mj-tr-err',
      'No tracks found in ./assets/tracks/index.json — run  python tools/import_track.py --auto'));
    return;
  }
  const failed = readTrackFailure();
  const cur = currentVenue();
  for (const tier of TIER_ORDER) {
    const inTier = venues.filter((v) => v.tier === tier);
    const group = el('section', 'mj-tr-group' + (collapsed.has(tier) ? ' mj-tr-collapsed' : ''));
    group.setAttribute('data-tier', tier);
    const head = el('button', 'mj-tr-head');
    head.setAttribute('type', 'button');
    head.setAttribute('data-tier', tier);
    head.setAttribute('aria-expanded', collapsed.has(tier) ? 'false' : 'true');
    head.appendChild(el('span', 'mj-tr-head-lbl', TIER_LABEL[tier]));
    head.appendChild(el('span', 'mj-tr-head-rule'));
    head.appendChild(el('span', 'mj-tr-head-n', inTier.length ? String(inTier.length) : '—'));
    head.appendChild(el('span', 'mj-tr-head-chev', '▾'));
    head.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleGroup(tier, group, head, inTier.length);
    });
    group.appendChild(head);

    const rowsEl = el('div', 'mj-tr-rows');
    if (!inTier.length) {
      rowsEl.appendChild(el('div', 'mj-tr-empty',
        tier === 'arena' ? 'no arena levels uploaded yet — import one' : 'nothing in this group yet'));
    }
    for (const v of inTier) rowsEl.appendChild(venueRow(v, cur, failed));
    group.appendChild(rowsEl);
    list.appendChild(group);
  }
}

function build(): void {
  if (typeof document === 'undefined' || overlay) return;
  ensureStyle();

  btn = el('button');
  btn.id = BTN_ID;
  btn.setAttribute('type', 'button');
  btn.appendChild(el('span', 'mj-tr-dot'));
  // The label and the place name share one wrapper so the narrow top-corner variant (portrait,
  // race) can stack them under 118 px; `.mj-tr-cur` is still the node the refresh paths look up.
  const txt = el('span', 'mj-tr-txt');
  txt.appendChild(el('span', 'mj-tr-lbl', 'Tracks'));
  txt.appendChild(el('span', 'mj-tr-cur', venueLabel(loadedTrackId())));
  btn.appendChild(txt);
  // NOT `open()`: a bare `open()` is the global `window.open`, so the button opened a new BLANK
  // TAB instead of the picker — the "the tracks button ... just opens a blank page" report.
  btn.addEventListener('click', () => { void openTrackPicker(); });
  document.body.appendChild(btn);

  overlay = el('div') as HTMLDivElement;
  overlay.id = OVERLAY_ID;
  overlay.className = 'mj-tr-hidden';
  const card = el('div', 'mj-tr-card');
  card.appendChild(el('div', 'mj-tr-brand', 'Monster Jam · The Real Finale'));
  const title = el('div', 'mj-tr-title');
  title.appendChild(el('h2', undefined, 'Select Venue'));
  const closeBtn = el('button', 'mj-tr-close', '×');
  closeBtn.setAttribute('type', 'button');
  closeBtn.setAttribute('aria-label', 'Close venue picker');
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); close(); });
  title.appendChild(closeBtn);
  card.appendChild(title);
  card.appendChild(el('div', 'mj-tr-sub', 'one row per place · the mode picks the layout'));
  card.appendChild(el('div', 'mj-tr-list'));
  card.appendChild(el('div', 'mj-tr-foot',
    'Add a level: drop the BeamNG zip in Downloads, run  python tools/import_track.py --auto, reload.'));
  overlay.appendChild(card);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay && !overlay.classList.contains('mj-tr-hidden')) close();
  });
  wireRacePill();
}

function close(): void {
  if (overlay) overlay.classList.add('mj-tr-hidden');
}

/** Open the picker (refreshing the list first). */
export async function openTrackPicker(): Promise<void> {
  build();
  // Show the sheet FIRST and fill it after: awaiting the index before showing the overlay is what
  // made the TRACKS button look like it did nothing when the fetch was slow (or never settled).
  if (overlay) overlay.classList.remove('mj-tr-hidden');
  const list = overlay?.querySelector('.mj-tr-list');
  if (list && !rows.length) {
    list.textContent = '';
    list.appendChild(el('div', 'mj-tr-meta', 'reading ./assets/tracks/index.json …'));
  }
  try {
    rows = await listTracks();
  } catch (e) {
    if (list) {
      list.textContent = '';
      list.appendChild(el('div', 'mj-tr-err', `Could not read the track list: ${e}`));
    }
    return;
  }
  rebuild();
  refreshPill();
  render();
  if (overlay) overlay.classList.remove('mj-tr-hidden');
}

/** Load a place by key: its freestyle build (the mode decides racing — see `pickVenue`). */
export function selectVenue(key: string): boolean {
  const v = venues.find((x) => x.key === key);
  if (!v) return false;
  pickVenue(v);
  return true;
}

/** Boot hook: build the button and warm the list. Safe to call more than once. */
export function initTrackPicker(): void {
  build();
  wireRacePill();
  void loadTrackIndex()
    .then((r) => { rows = r; rebuild(); refreshPill(); })
    .catch(() => { /* the overlay shows the error itself when it is opened */ });
}

/** `window.__TRACKS` — the handle the probes and the console use. */
export const TRACKS_HANDLE = {
  /** Rows from assets/tracks/index.json (fetches them if the cache is cold). */
  async list(): Promise<TrackIndexRow[]> {
    if (!rows.length) { rows = await listTracks(); rebuild(); }
    return rows.map((r) => ({ ...r }));
  },
  /** The places the picker shows, in display order (one per place, never one per level). */
  async venues(): Promise<Array<{
    key: string; name: string; tier: TrackTier;
    freestyle?: string; racing?: string; skills?: string; levels: string[];
  }>> {
    if (!rows.length) { rows = await listTracks(); rebuild(); }
    return venues.map((v) => ({
      key: v.key, name: v.name, tier: v.tier,
      freestyle: v.freestyle, racing: v.racing, skills: v.skills,
      levels: v.levels.map((r) => r.id),
    }));
  },
  /** The track id this page loaded (localStorage `mj-track-id`, default allegiant2026). */
  selected(): string { return selectedTrackId(); },
  /** The place the loaded level belongs to (its venue key), or null. */
  current(): string | null { return currentVenue()?.key ?? null; },
  /** Store the choice and reload the page onto that level. */
  select(id: string): void {
    if (!id || id === selectedTrackId()) return;
    const v = venueForTrack(venues, id);
    if (v) setSelectedVenueKey(v.key);
    selectTrack(id);
  },
  /** Store the place and reload onto its FREESTYLE build (RACE then switches builds itself). */
  selectVenue(key: string): boolean { return selectVenue(key); },
  /** Open the overlay. */
  open(): Promise<void> { return openTrackPicker(); },
  /** Close the overlay. */
  close(): void { close(); },
  /** What this layout can host in free play (a racing build is RACE-only, a skills build none). */
  async lock(): Promise<LevelLock> {
    if (!rows.length) { rows = await listTracks(); rebuild(); }
    return currentLock();
  },
  /** The one-tap switch: reload onto this place's FREESTYLE build (the free arm is set). */
  switchToFreestyle(): string { return switchToFreestyleLayout(currentLock()); },
  /** Which track the running arena actually built (set by main.ts). */
  active: null as string | null,
  defaultId: DEFAULT_TRACK_ID,
};
