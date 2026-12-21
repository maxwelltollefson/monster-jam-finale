/**
 * src/trackPicker.ts - the track picker overlay. Self-contained: it injects its own <style> and
 * DOM, so index.html and garage.ts stay untouched.
 *
 * It lists `public/assets/tracks/index.json` (name + import date + field size), remembers the
 * choice in localStorage under `mj-track-id` (src/tracks.ts owns that key) and reloads the page:
 * the arena, its terrain mesh, its Jolt height field, its paint and its prop colliders are all
 * built once at boot, so a reload is the honest way to switch track.
 *
 *   window.__TRACKS = { list(), selected(), select(id), open() }
 *
 * Styling follows index.html: dark glass panels, gold CTA, letter-spaced uppercase labels and the
 * iPhone safe-area insets.
 */
import {
  DEFAULT_TRACK_ID, TrackIndexRow, listTracks, loadTrackIndex, readTrackFailure, selectTrack,
  selectedTrackId,
} from './tracks';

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
   min-height 44 px, padded by var(--safe-*), and it still shows the track name. */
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
/* The label never shrinks: when the pill has to give up width it is the track name that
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

#${OVERLAY_ID} {
  position: fixed; inset: 0; z-index: 48; display: flex; align-items: center; justify-content: center;
  padding: calc(18px + var(--safe-t, 0px)) calc(14px + var(--safe-r, 0px))
           calc(18px + var(--safe-b, 0px)) calc(14px + var(--safe-l, 0px));
  background: rgba(4,6,10,.72); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
}
#${OVERLAY_ID}.mj-tr-hidden { display: none; }
#${OVERLAY_ID} .mj-tr-card {
  width: min(620px, 100%); max-height: 100%; overflow-y: auto; -webkit-overflow-scrolling: touch;
  background: rgba(8,10,14,.9); border: 1px solid rgba(255,255,255,.12); border-radius: 18px;
  padding: 20px 20px 16px; box-shadow: 0 30px 90px rgba(0,0,0,.6); position: relative;
}
#${OVERLAY_ID} .mj-tr-brand { font-size: 10px; letter-spacing: 5px; text-transform: uppercase;
  opacity: .5; }
#${OVERLAY_ID} h2 { margin: 6px 0 2px; font-size: clamp(22px, 3vw, 30px); font-weight: 900;
  letter-spacing: 1px; }
#${OVERLAY_ID} .mj-tr-sub { font-size: 10px; letter-spacing: 2.4px; text-transform: uppercase;
  opacity: .55; margin-bottom: 14px; }
#${OVERLAY_ID} .mj-tr-close {
  position: absolute; right: 12px; top: 12px; width: 34px; height: 34px; border-radius: 10px;
  border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.06); color: #fff;
  font: inherit; font-size: 16px; font-weight: 700; line-height: 1; cursor: pointer;
}
#${OVERLAY_ID} .mj-tr-close:hover { background: rgba(255,255,255,.14); }
#${OVERLAY_ID} .mj-tr-row {
  display: flex; align-items: center; gap: 12px; width: 100%; text-align: left; margin: 8px 0;
  padding: 13px 14px; border-radius: 13px; border: 1px solid rgba(255,255,255,.10);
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
#${OVERLAY_ID} .mj-tr-meta { display: block; margin-top: 3px; font-size: 9px;
  letter-spacing: 2.2px; text-transform: uppercase; opacity: .55; }
#${OVERLAY_ID} .mj-tr-go { flex: 0 0 auto; padding: 8px 13px; border-radius: 999px;
  font-size: 9px; font-weight: 900; letter-spacing: 2px; text-transform: uppercase;
  color: #14110a; background: rgba(255,255,255,.34); }
#${OVERLAY_ID} .mj-tr-row.mj-tr-on .mj-tr-go,
#${OVERLAY_ID} .mj-tr-row:hover .mj-tr-go { background: linear-gradient(90deg,#ffd400,#ff8a00); }
#${OVERLAY_ID} .mj-tr-foot { margin-top: 12px; font-size: 9px; letter-spacing: 2px;
  text-transform: uppercase; opacity: .4; line-height: 1.7; }
#${OVERLAY_ID} .mj-tr-err { font-size: 11px; color: #ff6b6b; letter-spacing: .5px;
  line-height: 1.6; }
`;

let rows: TrackIndexRow[] = [];
let overlay: HTMLDivElement | null = null;
let btn: HTMLButtonElement | null = null;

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

function trackLabel(id: string): string {
  const hit = rows.find((r) => r.id === id);
  return hit ? hit.name : id;
}

function metaLine(r: TrackIndexRow): string {
  const bits: string[] = [];
  if (r.date) bits.push(`imported ${r.date}`);
  const b = r.bounds;
  if (b && Number.isFinite(b.maxX - b.minX) && Number.isFinite(b.maxZ - b.minZ)) {
    bits.push(`${Math.round(b.maxX - b.minX)} x ${Math.round(b.maxZ - b.minZ)} m`);
  }
  if (r.source) bits.push(r.source);
  return bits.join(' · ') || r.id;
}

function render(): void {
  if (!overlay) return;
  const list = overlay.querySelector('.mj-tr-list');
  if (!list) return;
  list.textContent = '';
  const sel = selectedTrackId();
  if (!rows.length) {
    const err = el('div', 'mj-tr-err',
      'No tracks found in ./assets/tracks/index.json — run  python tools/import_track.py --auto');
    list.appendChild(err);
    return;
  }
  // A track that failed to build on the previous boot is labelled, so the list never invites the
  // player to walk into the same wall unknowingly (main.ts wrote the note before falling back).
  const failed = readTrackFailure();
  for (const r of rows) {
    const row = el('button', 'mj-tr-row' + (r.id === sel ? ' mj-tr-on' : ''));
    row.setAttribute('type', 'button');
    row.setAttribute('data-track-id', r.id);
    const main = el('span', 'mj-tr-main');
    main.appendChild(el('span', 'mj-tr-name', r.name));
    const meta = metaLine(r) + (failed && failed.id === r.id ? ' · failed to load last time' : '');
    main.appendChild(el('span', 'mj-tr-meta', meta));
    row.appendChild(main);
    const go = el('span', 'mj-tr-go', r.id === sel ? 'Driving' : 'Drive');
    row.appendChild(go);
    row.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (r.id === sel) { close(); return; }
      // Say what is happening before the reload: the arena is built from scratch on the next
      // page load, which is a visible wait on a phone.
      go.textContent = 'loading…';
      setTimeout(() => { selectTrack(r.id); }, 60);   // stores mj-track-id and reloads the page
    });
    list.appendChild(row);
  }
}

function build(): void {
  if (typeof document === 'undefined' || overlay) return;
  ensureStyle();

  btn = el('button');
  btn.id = BTN_ID;
  btn.setAttribute('type', 'button');
  btn.appendChild(el('span', 'mj-tr-dot'));
  // The label and the track name share one wrapper so the narrow top-corner variant (portrait,
  // race) can stack them under 118 px; `.mj-tr-cur` is still the node the refresh paths look up.
  const txt = el('span', 'mj-tr-txt');
  txt.appendChild(el('span', 'mj-tr-lbl', 'Tracks'));
  txt.appendChild(el('span', 'mj-tr-cur', trackLabel(selectedTrackId())));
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
  card.appendChild(el('h2', undefined, 'Select Track'));
  card.appendChild(el('div', 'mj-tr-sub', 'picked track loads on the next reload'));
  const closeBtn = el('button', 'mj-tr-close', '×');
  closeBtn.setAttribute('type', 'button');
  closeBtn.setAttribute('aria-label', 'Close track picker');
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); close(); });
  card.appendChild(closeBtn);
  card.appendChild(el('div', 'mj-tr-list'));
  card.appendChild(el('div', 'mj-tr-foot',
    'Add a level: drop the BeamNG zip in Downloads, run  python tools/import_track.py --auto, reload.'));
  overlay.appendChild(card);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay && !overlay.classList.contains('mj-tr-hidden')) close();
  });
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
  if (btn) {
    const cur = btn.querySelector('.mj-tr-cur');
    if (cur) cur.textContent = trackLabel(selectedTrackId());
  }
  render();
  if (overlay) overlay.classList.remove('mj-tr-hidden');
}

/** Boot hook: build the button and warm the track list. Safe to call more than once. */
export function initTrackPicker(): void {
  build();
  void loadTrackIndex()
    .then((r) => {
      rows = r;
      if (btn) {
        const cur = btn.querySelector('.mj-tr-cur');
        if (cur) cur.textContent = trackLabel(selectedTrackId());
      }
    })
    .catch(() => { /* the overlay shows the error itself when it is opened */ });
}

/** `window.__TRACKS` - the handle the probes and the console use. */
export const TRACKS_HANDLE = {
  /** Rows from assets/tracks/index.json (fetches them if the cache is cold). */
  async list(): Promise<TrackIndexRow[]> {
    if (!rows.length) rows = await listTracks();
    return rows.map((r) => ({ ...r }));
  },
  /** The track id this page loaded (localStorage `mj-track-id`, default allegiant2026). */
  selected(): string { return selectedTrackId(); },
  /** Store the choice and reload the page onto that track. */
  select(id: string): void {
    if (!id || id === selectedTrackId()) return;
    selectTrack(id);
  },
  /** Open the overlay. */
  open(): Promise<void> { return openTrackPicker(); },
  /** Close the overlay. */
  close(): void { close(); },
  /** Which track the running arena actually built (set by main.ts). */
  active: null as string | null,
  defaultId: DEFAULT_TRACK_ID,
};
