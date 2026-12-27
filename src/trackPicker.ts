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
 * WHICH LEVEL LOADS IS THE MODE'S DECISION, NEVER THE ROW'S — AND THE ROW LOADS NOTHING AT ALL:
 *   - TAPPING A ROW only SELECTS the place: the sheet swaps to the place's panel (its dirt, the
 *     modes it offers and the level each one runs on) and writes nothing — no storage, no reload.
 *     BACK, the X, the backdrop, Escape and the phone's back gesture all return to the list (or the
 *     menu) with the game exactly as it was, so an accidental tap costs one tap to undo;
 *   - DRIVE on that panel is the only thing that loads a place's FREESTYLE build: it stores the
 *     place (`localStorage['mj-venue-id']`) and reloads onto `venueDefaultLevel(v)`;
 *   - RACE on that panel loads the level the place RACES ON (`venueRaceLevel` in src/tracks.ts):
 *     its own racing build when it is another level — `selectTrack` → reload — and the boot arms
 *     the RACE pill (`sessionStorage['mj-race-arm']`, consumed by main.ts once the index proves
 *     the level can race), so the player lands on the racing level with RACE armed and presses
 *     START; a place that races where it stands (Las Vegas: one build, its own racing.json) needs
 *     no reload — the pill is simply armed here; a place with no authored course anywhere shows
 *     'no race course on this place' and no RACE button.
 *   - the same RACE switch is also on the menu's RACE pill (`onRacePressed`), one tap.
 *
 * A LOCKED LAYOUT IS MODE-LOCKED IN FREE PLAY (`levelLockFor` in src/tracks.ts, applied by
 * src/ui.ts): an index row whose `mode` is 'racing' offers RACE and nothing else, one whose `mode`
 * is 'skills' offers no free-play mode at all — the menu disables the pills it cannot host, prints
 * why, and shows ONE switch back to the place's freestyle build (`#layoutSwitch`,
 * `switchToFreestyleLayout`: the same reload as the RACE arm, mirrored flag `mj-free-arm`). In this
 * sheet that way back is the row itself: it reads FREESTYLE (and now also 'race only' /
 * 'skills only') and DRIVE on a place always lands on its freestyle build. Career competitions are
 * never gated — the engine picks its own level per kind and starts it without the menu's pills.
 *
 * HISTORY (see the block above `SheetView`): one entry is pushed when the sheet opens, the place
 * step replaces its state, `popstate` closes or steps back, and every reload path clears the entry
 * first so the page that comes back is an ordinary page entry — a back press after a track switch
 * never re-enters the level or re-opens this sheet.
 *
 *   window.__TRACKS = { list(), venues(), selected(), select(id), selectVenue(key), preview(key),
 *                       view(), open(), close(), lock(), switchToFreestyle() }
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
import { blurbFor, type TrackBlurb } from './trackBlurbs';
import { trackPreview } from './trackPreview';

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
#${OVERLAY_ID} .mj-tr-list[hidden] { display: none; }

/* ---- THE PLACE PANEL -------------------------------------------------------------------------
   A row SELECTS a place, it never loads it: tapping a row swaps the list for this panel (or the
   phone's back gesture swaps it back), and only DRIVE / RACE here write anything. So an
   accidental tap costs a BACK, not a reload into the wrong venue. */
#${OVERLAY_ID} .mj-tr-back {
  flex: 0 0 auto; min-height: 44px; padding: 8px 14px; border-radius: 12px;
  border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.06); color: #fff;
  font: inherit; font-size: 10px; font-weight: 900; letter-spacing: 2.4px; text-transform: uppercase;
  cursor: pointer; display: flex; align-items: center; gap: 6px; -webkit-tap-highlight-color: transparent;
}
#${OVERLAY_ID} .mj-tr-back:hover { background: rgba(255,255,255,.14); }
#${OVERLAY_ID} .mj-tr-back[hidden] { display: none; }
#${OVERLAY_ID} .mj-tr-place {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  margin-top: 6px; padding-right: 2px; overscroll-behavior: contain;
  display: flex; flex-direction: column; gap: 10px;
}
#${OVERLAY_ID} .mj-tr-place[hidden] { display: none; }
#${OVERLAY_ID} .mj-tr-pmeta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 5px; }
#${OVERLAY_ID} .mj-tr-pmodes { display: flex; flex-direction: column; gap: 6px; }
#${OVERLAY_ID} .mj-tr-pmode {
  display: flex; align-items: baseline; gap: 10px; padding: 9px 12px; border-radius: 12px;
  border: 1px solid rgba(255,255,255,.08); background: rgba(255,255,255,.04);
}
#${OVERLAY_ID} .mj-tr-pmode.mj-tr-pmode-off { opacity: .5; }
#${OVERLAY_ID} .mj-tr-pmodeK { flex: 0 0 auto; min-width: 68px; font-size: 9px; font-weight: 900;
  letter-spacing: 2.2px; text-transform: uppercase; color: rgba(255,255,255,.75); }
#${OVERLAY_ID} .mj-tr-pmodeV { flex: 1 1 auto; min-width: 0; font-size: 11px; font-weight: 700;
  letter-spacing: .3px; color: #fff; overflow-wrap: anywhere; }
#${OVERLAY_ID} .mj-tr-pmodeV em { display: block; font-style: normal; margin-top: 2px;
  font-size: 9px; letter-spacing: 1.4px; text-transform: uppercase; opacity: .45; }
#${OVERLAY_ID} .mj-tr-pacts { display: flex; flex-wrap: wrap; gap: 8px; }
#${OVERLAY_ID} .mj-tr-act {
  flex: 1 1 150px; min-width: 0; min-height: 50px; padding: 9px 16px; border-radius: 14px; border: 0;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  font: inherit; cursor: pointer; color: #14110a;
  background: linear-gradient(90deg,#ffd400,#ff8a00); -webkit-tap-highlight-color: transparent;
}
#${OVERLAY_ID} .mj-tr-act b { font-size: 13px; font-weight: 900; letter-spacing: 2.4px;
  text-transform: uppercase; }
#${OVERLAY_ID} .mj-tr-act i { font-style: normal; font-size: 8.5px; font-weight: 800;
  letter-spacing: 1.6px; text-transform: uppercase; opacity: .72; max-width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#${OVERLAY_ID} .mj-tr-act.mj-tr-actRace { background: rgba(255,255,255,.10); color: #fff;
  border: 1px solid rgba(255,212,0,.55); }
#${OVERLAY_ID} .mj-tr-act.mj-tr-actRace:hover { background: rgba(255,212,0,.18); }
#${OVERLAY_ID} .mj-tr-act:hover { filter: brightness(1.06); }
#${OVERLAY_ID} .mj-tr-act[hidden] { display: none; }
#${OVERLAY_ID} .mj-tr-pnote { font-size: 9px; letter-spacing: 1.8px; text-transform: uppercase;
  opacity: .45; line-height: 1.6; }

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
/* the place the panel last showed: still marked in the list when you come BACK to it */
#${OVERLAY_ID} .mj-tr-row.mj-tr-pick { border-color: rgba(255,255,255,.42);
  box-shadow: 0 0 0 1px rgba(255,255,255,.16) inset; }
/* ---- THE PREVIEW THUMBNAIL -------------------------------------------------------------------
   The picture is drawn by src/trackPreview.ts: ONE transparent WebGL canvas sits over this scroll
   list (pointer-events none, so touch scrolling is untouched) and every visible card's slice of
   it is rendered into the box below - the panel is the studio backdrop, the rounded frame stays
   visible around the rotating track. Nothing is fetched until a card is actually on screen. */
#${OVERLAY_ID} .mj-tr-thumb {
  flex: 0 0 auto; display: block; width: 92px; height: 69px; border-radius: 11px; overflow: hidden;
  border: 1px solid rgba(255,255,255,.10);
  background: radial-gradient(120% 100% at 50% 16%, #2b3646 0%, #131924 58%, #0a0d13 100%);
  box-shadow: inset 0 0 20px rgba(0,0,0,.55);
  position: relative;
}
#${OVERLAY_ID} .mj-tr-thumb[data-prev="loading"]::after {
  content: ''; position: absolute; left: 50%; top: 50%; width: 16px; height: 16px; margin: -8px 0 0 -8px;
  border-radius: 50%; border: 2px solid rgba(255,255,255,.16); border-top-color: rgba(255,212,0,.9);
  animation: mjTrSpin .8s linear infinite;
}
#${OVERLAY_ID} .mj-tr-thumb[data-prev="error"]::after {
  content: '—'; position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  font-size: 12px; opacity: .3;
}
@keyframes mjTrSpin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  #${OVERLAY_ID} .mj-tr-thumb[data-prev="loading"]::after { animation: none; }
}
#${OVERLAY_ID} .mj-tr-preview { pointer-events: none; }
#${OVERLAY_ID} .mj-tr-main { min-width: 0; flex: 1 1 auto; }
#${OVERLAY_ID} .mj-tr-name { display: block; font-size: 15px; font-weight: 800;
  letter-spacing: .3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* what the place offers: the mode chips, then the dirt footprint */
#${OVERLAY_ID} .mj-tr-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 5px;
  margin-top: 5px; }
/* WHERE THE PLACE IS: two or three short sentences from src/trackBlurbs.ts, clamped so a card can
   never grow tall enough to push the list (or the DRIVE / RACE actions) around. The full text is
   the node's title, so a desktop hover still reads all of it. */
#${OVERLAY_ID} .mj-tr-blurb {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
  margin-top: 5px; font-size: 10px; line-height: 1.5; letter-spacing: .1px;
  color: rgba(255,255,255,.58);
}
#${OVERLAY_ID} .mj-tr-place .mj-tr-blurb { -webkit-line-clamp: 4; margin-top: 2px;
  font-size: 11px; line-height: 1.55; color: rgba(255,255,255,.66); }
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
  #${OVERLAY_ID} .mj-tr-thumb { width: 76px; height: 57px; border-radius: 9px; }
  #${OVERLAY_ID} .mj-tr-chip { font-size: 8px; letter-spacing: 1.2px; padding: 2px 6px; }
  #${OVERLAY_ID} .mj-tr-row { padding: 11px 12px; gap: 10px; }
  #${OVERLAY_ID} .mj-tr-back { padding: 8px 10px; gap: 5px; letter-spacing: 1.6px; }
  #${OVERLAY_ID} .mj-tr-pmode { padding: 8px 10px; gap: 8px; }
  #${OVERLAY_ID} .mj-tr-pmodeK { min-width: 60px; letter-spacing: 1.6px; }
  #${OVERLAY_ID} .mj-tr-pmodeV { font-size: 10.5px; }
}
/* landscape phone: the sheet is ~366 px tall — spend it on rows, not on the import hint */
@media (orientation: landscape) and (max-height: 430px) {
  #${OVERLAY_ID} .mj-tr-card { padding: 10px 14px 10px; }
  #${OVERLAY_ID} .mj-tr-brand { display: none; }
  #${OVERLAY_ID} .mj-tr-title { margin: 0 0 2px; gap: 10px; }
  #${OVERLAY_ID} h2 { font-size: 17px; }
  #${OVERLAY_ID} .mj-tr-foot { display: none; }
  #${OVERLAY_ID} .mj-tr-list { margin-top: 2px; }
  #${OVERLAY_ID} .mj-tr-thumb { width: 80px; height: 60px; border-radius: 9px; }
  #${OVERLAY_ID} .mj-tr-row { padding: 8px 12px; }
  #${OVERLAY_ID} .mj-tr-blurb { -webkit-line-clamp: 1; margin-top: 3px; font-size: 9.5px; }
  #${OVERLAY_ID} .mj-tr-place .mj-tr-blurb { -webkit-line-clamp: 2; }
  #${OVERLAY_ID} .mj-tr-place { margin-top: 2px; gap: 7px; }
  #${OVERLAY_ID} .mj-tr-pmode { padding: 6px 10px; }
  #${OVERLAY_ID} .mj-tr-act { min-height: 46px; padding: 7px 12px; }
}
`;

let rows: TrackIndexRow[] = [];
let venues: TrackVenue[] = [];
let overlay: HTMLDivElement | null = null;
let btn: HTMLButtonElement | null = null;
/** Group headers the player folded away (per page). */
const collapsed = new Set<TrackTier>();
let racePillHooked = false;

// ---------------------------------------------------------------- the sheet's two steps + history

/**
 * THE SHEET HAS TWO STEPS, AND ONLY THE SECOND ONE LOADS ANYTHING.
 *
 *   list  — the 12 places in their three groups. A row is a SELECT: it opens...
 *   place — that place's details (modes, what level each one runs on, the dirt) and the two real
 *           actions, DRIVE (its freestyle build) and RACE (its racing build). BACK returns to the
 *           list; nothing has been written to storage and nothing has loaded.
 *
 * THE PHONE'S BACK GESTURE IS THE SAME BACK. One history entry is pushed when the sheet opens and
 * the place step REPLACES that entry's state (it is the same step in the player's mind, and it
 * keeps exactly one entry to clean up when a real switch reloads the page). `popstate` is the only
 * thing that closes or steps back, so the hardware back, the in-sheet BACK control, the X, the
 * backdrop and Escape all take one code path:
 *
 *   open the sheet      pushState  { mjPicker: 1, v: null }        stack: [page, sheet]
 *   tap a place         replaceState { mjPicker: 1, v: '<key>' }   stack: [page, sheet]
 *   back from the place popstate → step to the list, RE-PUSH an entry (so the next back closes)
 *   back from the list  popstate → close, entry consumed           stack: [page]
 *   DRIVE / RACE        replaceState(null) → selectTrack → reload   stack: [page, page]
 *
 * WHY NOT A SECOND ENTRY FOR THE PLACE: with [page, list, place] the reload a real switch performs
 * left the `{ mjPicker }` LIST entry UNDER the new page, so the first back press after landing in
 * a level either re-opened this sheet over it or bounced the player straight back into the level
 * — the very report this fixes. With one entry there is nothing left to bounce to: after a switch
 * the entry is a plain page entry and a back press behaves like a back press on any other page.
 * The boot clears any `{ mjPicker }` state it finds (see `initTrackPicker`) for the same reason:
 * a reload that happened while the sheet was up must never re-open it on the next back.
 */
type SheetView = 'list' | 'place';

const PICKER_STATE_KEY = 'mjPicker';

let view: SheetView = 'list';
/** The place the panel is showing (null on the list step). */
let placeVenue: TrackVenue | null = null;
/** The place the panel LAST showed: its row stays marked in the list ("selected"). */
let previewKey = '';
/** True between `history.back()` and the popstate that answers it — a second pop would leave the game. */
let popPending = false;

/** Is the sheet on screen right now? (the DOM is the truth — other overlays hide it too) */
function sheetVisible(): boolean {
  return !!overlay && !overlay.classList.contains('mj-tr-hidden');
}

/** Our history entry, if the CURRENT entry is ours. */
function currentSheetState(): { mjPicker: number; v: string | null } | null {
  try {
    const st = history.state as any;
    return st && st[PICKER_STATE_KEY] ? st : null;
  } catch { return null; }
}

/** Take the sheet's history entry (replace: same step) or open one (push: a new step). */
function writeSheetState(key: string | null): void {
  if (typeof history === 'undefined') return;
  const state: Record<string, unknown> = { [PICKER_STATE_KEY]: 1, v: key };
  try {
    if (currentSheetState()) history.replaceState(state, '', location.href);
    else history.pushState(state, '', location.href);
  } catch { /* no History API (or a file:// page): the sheet still works, the back key leaves */ }
}

/**
 * Drop the sheet's entry, if the current entry IS ours. Called on every path that reloads the page
 * (DRIVE, RACE) so the reloaded page inherits a PLAIN history entry: a back press on the new page
 * can then never re-open this sheet over the level the player just asked for.
 */
function clearSheetState(): void {
  if (typeof history === 'undefined' || !currentSheetState()) return;
  try { history.replaceState(null, '', location.href); } catch { /* ignore */ }
}

/** Pop the sheet's entry (the popstate handler does the visible work). Never pops a foreign entry. */
function popSheetEntry(): void {
  if (typeof history === 'undefined' || popPending || !currentSheetState()) return;
  popPending = true;
  try { history.back(); } catch { popPending = false; }
  // A popstate always answers a back() that changed the entry; this only unsticks a browser that
  // swallowed it, so a second X tap can never pop the page itself.
  setTimeout(() => { popPending = false; }, 500);
}

// ---------------------------------------------------------------- switching, without a history trap

/**
 * A REAL SWITCH RELOADS THE PAGE (`selectTrack`), SO THE SHEET'S ENTRY IS COLLAPSED FIRST.
 *
 * Measured before this: with the entry left in place, the reloaded page sat on an identical-URL
 * entry and the player's first back press after landing on a level did NOTHING (a same-document
 * traversal that just ate the press) — the second one left the game. Popping our own entry first
 * (same-document, one frame, answered by the popstate handler below) leaves the reloaded page with
 * exactly the history it would have had if the sheet had never been opened: one back press leaves.
 *
 * The switch is a plain closure that runs once: on the popstate that answers the pop, or on the
 * fallback timer if a browser never answers it (the reload the player asked for must not hang).
 */
let pendingSwitch: (() => void) | null = null;
let pendingSwitchTimer = 0;

function switchAndReload(run: () => void): void {
  if (pendingSwitch) return;                       // a second tap while the pop is in flight
  if (typeof history === 'undefined' || popPending || !currentSheetState()) { run(); return; }
  pendingSwitch = run;
  popPending = true;
  try {
    history.back();
  } catch {
    pendingSwitch = null; popPending = false; run(); return;
  }
  pendingSwitchTimer = setTimeout(() => {
    const go = pendingSwitch;
    pendingSwitch = null; pendingSwitchTimer = 0; popPending = false;
    if (go) { console.warn('[tracks] the history pop never answered the switch — going anyway'); go(); }
  }, 300) as unknown as number;
}

/** Run a switch that the popstate just answered. Returns true when it did (and the rest is its). */
function runPendingSwitch(): boolean {
  const go = pendingSwitch;
  if (!go) return false;
  pendingSwitch = null;
  popPending = false;
  if (pendingSwitchTimer) { clearTimeout(pendingSwitchTimer); pendingSwitchTimer = 0; }
  go();
  return true;
}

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

/** The place's own line: where it is and what it is known for (src/trackBlurbs.ts). */
function blurbNode(v: TrackVenue, cls = 'mj-tr-blurb'): HTMLElement {
  const id = venueDefaultLevel(v) || v.levels[0]?.id || '';
  const b = blurbFor(id, v.name, sizeText(v));
  const node = el('span', cls, b.blurb);
  node.setAttribute('title', b.title ? `${b.title} — ${b.blurb}` : b.blurb);
  return node;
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

/** The level RACE loads for a place you are NOT on yet: the same answer the menu's pill gives. */
function raceTargetFor(v: TrackVenue): string {
  // `venueRaceLevel(v, <the level DRIVE would load>)`: its own racing build when that build ships
  // an authored course, else that level itself when IT races where it stands, else ''.
  return venueRaceLevel(v, venueDefaultLevel(v));
}

/** The level a mode loads on this place, for the panel's detail lines. */
function levelLabel(id: string): string {
  const row = rows.find((r) => r.id === id);
  return row ? row.name : id;
}

/**
 * DRIVE: load this place's FREESTYLE build (`venueDefaultLevel`). This is the ONLY place the
 * picker writes storage + reloads for a drive — the row tap that got here wrote nothing, so an
 * accidental tap has cost a BACK and nothing else.
 */
function pickVenue(v: TrackVenue): void {
  const target = venueDefaultLevel(v);
  const go = (): void => {
    setSelectedVenueKey(v.key);
    // A fresh place pick always lands in freestyle: the RACE arm belongs to a RACE press, and the
    // free arm is only ever written by the one-tap switch off a locked layout.
    clearRaceArm();
    clearFreeArm();
    if (target && target !== loadedTrackId()) {
      clearSheetState();                  // the reloaded page must inherit a PLAIN history entry
      selectTrack(target);                // stores mj-track-id + reloads
      return;
    }
    close();                              // already on it: nothing to load, just put the sheet away
  };
  if (target && target !== loadedTrackId()) { switchAndReload(go); return; }
  go();
}

/**
 * RACE: load the level this place RACES ON and let the next boot arm the RACE pill
 * (`armRaceOnNextBoot`, consumed by main.ts). Same switch the menu's RACE pill makes
 * (`onRacePressed`), available before you commit to driving — which is the whole point of the
 * panel: 'go back and choose racing instead' is one tap from the list.
 *
 * A place that races WHERE IT STANDS (its freestyle build ships the course — Las Vegas) needs no
 * reload: the pill is armed on this page. A place with no course anywhere has no RACE button.
 */
function raceVenue(v: TrackVenue): void {
  const target = raceTargetFor(v);
  if (!target) return;
  const loaded = loadedTrackId();
  setSelectedVenueKey(v.key);
  clearFreeArm();
  if (target === loaded) {
    // Already on the build that races: arm the pill here, no reload and no stale arm left behind.
    close();
    const pill = document.getElementById('modeRace');
    if (pill && !pill.classList.contains('off') && pill.getAttribute('aria-disabled') !== 'true') {
      pill.click();
      console.info(`[tracks] RACE on ${v.name}: armed on this build (${loaded})`);
    }
    return;
  }
  console.info(`[tracks] RACE on ${v.name}: switching ${loaded} → ${target} (the place's racing build)`);
  switchAndReload(() => {
    setSelectedVenueKey(v.key);
    armRaceOnNextBoot();                                    // main.ts arms the pill on the reload
    clearSheetState();                                      // never leave a sheet entry under the new page
    selectTrack(target);                                    // stores mj-track-id + reloads the page
  });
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
  switchAndReload(() => {
    setSelectedVenueKey(v.key);
    armRaceOnNextBoot();                                     // main.ts arms the pill on the reload
    clearSheetState();                                       // never leave a sheet entry under the new page
    selectTrack(target);                                     // stores mj-track-id + reloads the page
  });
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
  const picked = previewKey === v.key;
  const row = el('button', 'mj-tr-row' + (on ? ' mj-tr-on' : '') + (picked ? ' mj-tr-pick' : ''));
  row.setAttribute('type', 'button');
  row.setAttribute('data-venue', v.key);
  row.setAttribute('data-track-id', def);
  row.setAttribute('data-tier', v.tier);
  row.setAttribute('data-modes', modeWords(v).join(',').toLowerCase());
  if (on) row.setAttribute('aria-current', 'true');

  // The rotating preview panel: src/trackPreview.ts paints into this box (one shared canvas over
  // the whole list). It stays a dead placeholder if WebGL or the track's data is unavailable.
  const thumb = el('span', 'mj-tr-thumb');
  thumb.setAttribute('data-prev', 'idle');
  thumb.setAttribute('aria-hidden', 'true');
  row.appendChild(thumb);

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
  main.appendChild(blurbNode(v));            // where this place is, and what it is known for
  row.appendChild(main);

  const go = el('span', 'mj-tr-go', on ? (otherBuild ? 'Freestyle' : 'Driving') : 'Drive');
  row.appendChild(go);
  row.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // A ROW NEVER LOADS ANYTHING. It opens the place's panel (modes, what level each one runs on,
    // the dirt, DRIVE / RACE) and pushes nothing to storage — the tap that used to reload the page
    // straight into the wrong venue is now the tap that shows you what you are about to drive.
    openPlace(v);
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
  syncPreviewSlots();                        // the rotating previews follow the cards that exist
  syncPreviewActive();
}

// ---------------------------------------------------------------- the rotating previews

/**
 * Hand the freshly built rows to the preview stage. It owns everything else: which cards are on
 * screen (IntersectionObserver), the fetch + decimation of their terrain, the meshes, the shared
 * renderer and the throttled loop. Called after every `render()`.
 */
function syncPreviewSlots(): void {
  if (!overlay) return;
  const slots: Array<{ id: string; row: HTMLElement; thumb: HTMLElement }> = [];
  const rowEls = overlay.querySelectorAll('.mj-tr-row');
  for (let i = 0; i < rowEls.length; i++) {
    const row = rowEls[i] as HTMLElement;
    const id = row.getAttribute('data-track-id') || '';
    const thumb = row.querySelector('.mj-tr-thumb') as HTMLElement | null;
    if (id && thumb) slots.push({ id, row, thumb });
  }
  trackPreview.setSlots(slots);
}

/**
 * The previews only run while the sheet is open AND showing the list step: this is the single
 * switch that starts the loop on open and stops it on the place panel / on close (battery).
 */
function syncPreviewActive(): void {
  const card = overlay?.querySelector('.mj-tr-card') as HTMLElement | null;
  const list = overlay?.querySelector('.mj-tr-list') as HTMLElement | null;
  if (!card || !list) return;
  if (view === 'list' && sheetVisible()) {
    trackPreview.mount(card, list);          // idempotent: builds nothing until the first open
    trackPreview.setActive(true);
    return;
  }
  trackPreview.setActive(false);
}

// ---------------------------------------------------------------- the two steps, the panel, HISTORY

/**
 * The sheet's view is a plain UI state: `list` or `place`. Nothing here writes storage, reloads or
 * touches history — `openPlace`, `close` and the popstate handler are what own those.
 */
function applyView(next: SheetView, key: string | null): void {
  view = next;
  const found = next === 'place' && key ? venues.find((v) => v.key === key) ?? null : null;
  placeVenue = found;
  if (next === 'place' && !found) view = 'list';       // unknown place: stay on the list
  const list = overlay?.querySelector('.mj-tr-list') as HTMLElement | null;
  const panel = overlay?.querySelector('.mj-tr-place') as HTMLElement | null;
  const back = overlay?.querySelector('.mj-tr-back') as HTMLElement | null;
  const h2 = overlay?.querySelector('h2') ?? null;
  const sub = overlay?.querySelector('.mj-tr-sub') ?? null;
  if (list) list.hidden = view !== 'list';
  if (panel) panel.hidden = view !== 'place';
  if (back) back.hidden = view !== 'place';
  syncPreviewActive();                       // the previews run on the list step only
  if (view === 'place' && placeVenue) {
    previewKey = placeVenue.key;
    if (h2) h2.textContent = placeVenue.name;
    const size = sizeText(placeVenue);
    if (sub) sub.textContent = `${TIER_LABEL[placeVenue.tier]}${size ? ` · ${size}` : ''}`;
    renderPlace(placeVenue);
    return;
  }
  if (h2) h2.textContent = 'Select Venue';
  if (sub) sub.textContent = 'tap a place to see its modes · nothing loads until you press DRIVE';
  if (rows.length) render();                          // mark the place the panel last showed
}

/**
 * A ROW TAP: show this place's modes. NOTHING IS WRITTEN AND NOTHING LOADS — the accidental tap
 * that used to reload the page straight into the wrong venue now just shows what it would load.
 */
function openPlace(v: TrackVenue): void {
  build();
  if (overlay) overlay.classList.remove('mj-tr-hidden');
  writeSheetState(v.key);                              // replaceState: the same history step
  applyView('place', v.key);
  console.info(`[tracks] ${v.name}: modes shown — nothing loaded, nothing stored`);
}

/** The panel's detail line for one mode: its name and the level it runs on. */
function modeLine(mode: string, name: string, id: string, off = false): HTMLElement {
  const row = el('div', 'mj-tr-pmode' + (off ? ' mj-tr-pmode-off' : ''));
  row.setAttribute('data-mode', mode);
  row.appendChild(el('span', 'mj-tr-pmodeK', name));
  const val = el('span', 'mj-tr-pmodeV', id ? levelLabel(id) : 'no race course on this place');
  if (id) val.appendChild(el('em', undefined, id));
  row.appendChild(val);
  return row;
}

function renderPlace(v: TrackVenue): void {
  const panel = overlay?.querySelector('.mj-tr-place') as HTMLElement | null;
  if (!panel) return;
  panel.textContent = '';
  const here = loadedTrackId();
  const cur = currentVenue();
  const isCurrent = !!cur && cur.key === v.key;
  const def = venueDefaultLevel(v);
  const onDefault = isCurrent && here === def;          // already driving this place as it stands
  const race = raceTargetFor(v);
  const failed = readTrackFailure();
  panel.setAttribute('data-venue', v.key);
  panel.setAttribute('data-freestyle', def);
  panel.setAttribute('data-race', race);

  // the same chips the row carries: modes, dirt footprint, lock, a previous failure
  const meta = el('div', 'mj-tr-pmeta');
  const words = modeWords(v);
  const items: HTMLElement[] = [];
  if (words.length === 1) items.push(el('span', 'mj-tr-chip mj-tr-chip-only', `${words[0]} only`));
  else for (const w of words) items.push(el('span', 'mj-tr-chip', w));
  const size = sizeText(v);
  if (size) items.push(el('span', 'mj-tr-size', size));
  const lock = isCurrent ? levelLockFor(here, rows) : null;
  if (lock?.locked) {
    items.push(el('span', 'mj-tr-chip mj-tr-chip-only',
      lock.mode === 'racing' ? 'race only' : 'skills only'));
  }
  if (failed && v.levels.some((r) => r.id === failed.id)) {
    items.push(el('span', 'mj-tr-chip mj-tr-chip-bad', 'failed to load last time'));
  }
  items.forEach((n, i) => {
    if (i) meta.appendChild(el('span', 'mj-tr-sep', '·'));
    meta.appendChild(n);
  });
  panel.appendChild(meta);

  // WHAT EACH MODE RUNS ON — the question the list could not answer
  const modes = el('div', 'mj-tr-pmodes');
  modes.appendChild(modeLine('freestyle', 'Freestyle', def));
  modes.appendChild(modeLine('race', 'Race', race, !race));
  if (v.skills) modes.appendChild(modeLine('skills', 'Skills', v.skills));
  panel.appendChild(modes);
  panel.appendChild(blurbNode(v));           // the place's own line, above the actions

  // THE TWO REAL ACTIONS (44-50 px): DRIVE loads the freestyle build, RACE the racing one
  const acts = el('div', 'mj-tr-pacts');
  const drive = el('button', 'mj-tr-act') as HTMLButtonElement;
  drive.id = 'mjPlaceDrive';
  drive.setAttribute('type', 'button');
  drive.appendChild(el('b', undefined, onDefault ? 'Driving' : 'Drive'));
  drive.appendChild(el('i', undefined, onDefault ? 'back to the menu' : `freestyle · ${def}`));
  drive.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    pickVenue(v);                                     // stores + reloads (or just closes)
  });
  acts.appendChild(drive);
  if (race) {
    const rb = el('button', 'mj-tr-act mj-tr-actRace') as HTMLButtonElement;
    rb.id = 'mjPlaceRace';
    rb.setAttribute('type', 'button');
    rb.appendChild(el('b', undefined, 'Race'));
    rb.appendChild(el('i', undefined, race === here ? 'arm race on this build' : race));
    rb.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      raceVenue(v);                                   // arms + reloads onto the racing build
    });
    acts.appendChild(rb);
  }
  panel.appendChild(acts);

  panel.appendChild(el('div', 'mj-tr-pnote', onDefault
    ? 'You are driving this place already — RACE arms its racing build, BACK keeps you here.'
    : 'Nothing has changed yet — BACK keeps you where you are, DRIVE or RACE loads the level.'));
}

/**
 * The phone's back key, the swipe-back gesture, the in-sheet BACK control, the X, the backdrop and
 * Escape all end up here (see the history note at the top of this file). `e.state` is our own entry
 * when we are stepping FORWARD into the sheet, and not ours when we are stepping back out of it.
 */
function onPopState(e: PopStateEvent): void {
  popPending = false;
  if (runPendingSwitch()) return;                       // a DRIVE / RACE waiting for its pop
  const st = (e.state ?? null) as any;
  if (st && st[PICKER_STATE_KEY]) {
    // Forward into the sheet's entry (or a restored one): show the step it remembers.
    if (overlay) overlay.classList.remove('mj-tr-hidden');
    applyView(st.v ? 'place' : 'list', typeof st.v === 'string' ? st.v : null);
    return;
  }
  if (sheetVisible() && view === 'place') {
    // Back out of the place panel: land on the list and RE-PUSH an entry, so the NEXT back press
    // closes the sheet instead of leaving the game.
    applyView('list', null);
    writeSheetState(null);
    return;
  }
  hardClose();                                          // back out of the list: the sheet is away
}

/** Put the sheet away without touching history (the popstate handler, and the inside of `close`). */
function hardClose(): void {
  view = 'list';
  placeVenue = null;
  previewKey = '';                                       // the "selected" ring is for one open sheet only
  if (overlay) overlay.classList.add('mj-tr-hidden');
  // The rotations stop here and every preview mesh, material and the shared renderer are disposed:
  // a closed sheet must cost no frames and no GPU memory while the player is driving.
  trackPreview.setActive(false);
  trackPreview.release();
}

/** The player closed the sheet (X / Escape / backdrop): hide it and consume the history entry. */
function close(): void {
  hardClose();
  popSheetEntry();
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
  // BACK: shown only on the place step. It is the same step the phone's back gesture takes.
  const backBtn = el('button', 'mj-tr-back', '‹ Back');
  backBtn.setAttribute('type', 'button');
  backBtn.setAttribute('aria-label', 'Back to the venue list');
  backBtn.hidden = true;
  backBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    stepBack();
  });
  title.appendChild(backBtn);
  title.appendChild(el('h2', undefined, 'Select Venue'));
  const closeBtn = el('button', 'mj-tr-close', '×');
  closeBtn.setAttribute('type', 'button');
  closeBtn.setAttribute('aria-label', 'Close venue picker');
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); close(); });
  title.appendChild(closeBtn);
  card.appendChild(title);
  card.appendChild(el('div', 'mj-tr-sub',
    'tap a place to see its modes · nothing loads until you press DRIVE'));
  card.appendChild(el('div', 'mj-tr-list'));
  const place = el('div', 'mj-tr-place') as HTMLDivElement;
  place.hidden = true;
  card.appendChild(place);
  card.appendChild(el('div', 'mj-tr-foot',
    'Add a level: drop the BeamNG zip in Downloads, run  python tools/import_track.py --auto, reload.'));
  overlay.appendChild(card);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.body.appendChild(overlay);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sheetVisible()) close();
  });
  try { window.addEventListener('popstate', onPopState); } catch { /* no window: no history */ }
  wireRacePill();
}

/**
 * The in-sheet BACK: one step back, exactly like the hardware back. From the place panel it lands
 * on the list with the history entry rewritten (no pop, so nothing is loaded and the next back
 * press still closes the sheet); from the list it closes the sheet and consumes its entry.
 */
function stepBack(): void {
  if (view === 'place') {
    applyView('list', null);
    writeSheetState(null);                               // replace: still ONE entry, now the list
    return;
  }
  close();
}

/** Open the picker (refreshing the list first). */
export async function openTrackPicker(): Promise<void> {
  build();
  // Show the sheet FIRST and fill it after: awaiting the index before showing the overlay is what
  // made the TRACKS button look like it did nothing when the fetch was slow (or never settled).
  if (overlay) overlay.classList.remove('mj-tr-hidden');
  // HISTORY — synchronously inside the player's tap, so the phone's back gesture has something to
  // pop: one entry for the sheet (replaced, never pushed twice, if it is already ours).
  writeSheetState(null);
  applyView('list', null);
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
  applyView(view, placeVenue ? placeVenue.key : null);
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
  // A RELOAD WHILE THE SHEET WAS UP (a real DRIVE / RACE switch, a refresh, an iOS tab restore)
  // must not leave `{ mjPicker }` on the entry this page inherited: the first back press would
  // then read as "step into the sheet" and re-open it over the level the player just chose. Every
  // switch already clears it before reloading (see `clearSheetState`); this is the belt for the
  // reloads that are not ours.
  if (currentSheetState()) {
    clearSheetState();
    console.info('[tracks] picker history state cleared after a reload — nothing to bounce back into');
  }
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
    clearSheetState();
    selectTrack(id);
  },
  /** Store the place and reload onto its FREESTYLE build (RACE then switches builds itself). */
  selectVenue(key: string): boolean { return selectVenue(key); },
  /** Open the overlay. */
  open(): Promise<void> { return openTrackPicker(); },
  /** Open the overlay on one place's panel — what a row tap does. Loads nothing, stores nothing. */
  async preview(key: string): Promise<boolean> {
    if (!rows.length) { rows = await listTracks(); rebuild(); }
    const v = venues.find((x) => x.key === key);
    if (!v) return false;
    if (overlay) overlay.classList.remove('mj-tr-hidden');
    openPlace(v);
    return true;
  },
  /** Which step the sheet is on ('list' | 'place'), and the place it is showing. */
  view(): { view: SheetView; venue: string | null; open: boolean } {
    return { view, venue: placeVenue ? placeVenue.key : null, open: sheetVisible() };
  },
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
  /**
   * Live counters for the rotating track previews (src/trackPreview.ts): frames, passes, draw
   * calls per pass, how many cards are on screen / ready / loading. All zero with the sheet shut.
   */
  previewState(): Record<string, unknown> {
    return { ...trackPreview.stats(), glCostMs: trackPreview.glCost() };
  },
  /** The venue copy a card shows for a level (src/trackBlurbs.ts); the fallback for an unknown id. */
  blurb(id: string): TrackBlurb {
    const row = rows.find((r) => r.id === id);
    const b = row?.bounds;
    const size = b
      ? `${Math.round(Number(b.maxX) - Number(b.minX))} × ${Math.round(Number(b.maxZ) - Number(b.minZ))} m`
      : '';
    return blurbFor(id, row?.name, size);
  },
};
