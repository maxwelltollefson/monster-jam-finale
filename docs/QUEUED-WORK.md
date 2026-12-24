# Queued work — Monster Jam: The Real Finale

Running list of fixes the user asked for that are NOT yet shipped. Update this file whenever
something is queued, in flight, or lands. "Shipped" = committed AND pushed to `master`.

Last updated: 2026-12-23 evening (after commit `e0b5ad2`, racing round 3).

## In flight (agents running)

- **Racing round 5.** NASHVILLE: keep the approved start side/direction but tighten the oval and MIRROR
  the ramp crossing so BOTH straights hit a ramp (today only one does). TACOMA: widen the oval a
  little so the line hits the OUTERMOST ramps in the MIDDLE of them, both straights. GLENDALE WF
  RACING: re-author so the trucks start on the hill, go down the hill to the very end, take the
  corner, then go over the two jumps to finish.
- **Atlanta 2025 RACE click does not load the race version.** Reproduce the venue RACE switch, find
  why `atlanta-2025`'s racing level is not reached (venue model / venueRaceBuild / the arm flag /
  the pill enable), fix at source, verify the click lands on the racing level with the pill armed
  and a real heat starts there, on Glendale WF, Sunrise 2026 and a WMT city too.
- **World Finals venue alternates by year.** First Finals year → `world-finals-25` for all three
  (skills falls back to its freestyle level — it has no skills level); second year → the `glendale-wf`
  trio (glendale-wf-custom-skills / -freestyle / -racing); alternate each year. Stable per Finals
  event and across save/reload; `trackFor(kind)` + the UI naming follow it.
- **Career track per competition** ✔ shipped `92ca190` — racing → racing level, freestyle → freestyle
  level, skills → skills level or freestyle when the venue has none; 9 page loads per event on
  Sunrise/World Finals, 7 on a WMT city.

## Earlier in-flight list (kept for reference) "In the career mode the tracks are not being switched out between
  racing and freestyle. If there is a skills track that should also be switched out. If not just use
  the freestyle track for the skills section." Today one level runs the whole event (the venue's
  race-capable level); it becomes per competition — racing → racing level, freestyle → freestyle
  level, skills → skills level when the venue has one else freestyle — with the reload-resume path
  extended so a mid-event switch lands back on the board ready for that competition (skip fs→fs).
  Owns career.ts, careerData.ts, careerUi.ts, main.ts career section.
- **Racing round 4 (user corrections, four tracks).** SUNRISE: oval approved, only the START/FINISH
  gate is wrong — it sits mid-corner, move it to the MIDDLE OF A STRAIGHT (lane 1 stays half a lap
  round = opposite straight). ALBUQUERQUE: same fix. NASHVILLE: direction is REVERSED — we are
  supposed to go over the ramps the other way; start ON the ramps, heading opposite to today.
  TACOMA: the circle must be MUCH BIGGER and the grid goes in the middle of the ramps on the
  reversed direction (an earlier outside loop dragged over the east ramp — re-measure with the
  reworked AI which now has its own rollover assist). All the approved rules still hold (closed oval,
  start==finish one gate, equal lanes, 2–3 laps, minR, clearance, flat grid relief ≤ 0.35 m, 0 AI
  respots, minUpY ≥ ~0.6). Same agent then authors `atlanta-2025-racing` + `glendale-wf-racing`
  layouts (their imports are in flight; index rows get `racing: false` until then).
- **Import ATL25Racing + GlendaleWFCustomFreestyle + GlendaleWFCustomRacing** (steered: import + QA
  only, no racing layouts, no edits to tools/build_race_lanes.py; re-read index.json before writing).
- **Racing AI follow-up** (resumed after the billing failure) — AI's own rollover/air assist
  instance, re-tune albuquerque/nashville/fargo, widen rating spread.
- **Skills: judge after the trick is complete.** "The two wheel skills judges too early on a truck.
  Let me complete the trick first before judging it." An attempt registers (HIT pip) mid-trick and
  closes 0.12 s (`WHEELIE_GAP`) after the fronts touch — a front-tyre kiss or a dip in the spin
  ends/splits the trick. Needs a completion hold (0.5–1.0 s back on all four, upright, settled)
  before judging, and the HUD must read IN PROGRESS until then. Cooldown (7f760e3) and the scoring
  model stay untouched.
- **Career: stay in career mode after an event** (resumed after the billing failure) + hide
  `#mj-tune-tab` over career screens.
- **Racing AI follow-up** (resumed after the billing failure) — AI's own rollover/air assist
  instance, re-tune albuquerque/nashville/fargo, widen rating spread.

## Queued — asked for, not started

-A. **Career must start in a blank grey truck** (in flight — agent adding four blank catalogue
   ids + grey skins + a trucks.ts override; parent still to wire the override into main.ts).
-A5. **Detroit racing + World Finals 25 racing layouts** — the track agent finished round 3 without
   them (out of session). Detroit: outside loop over the two jumps + opposite-side starts (see the
   round-3 report). WF25: grid in the stadium corners, one each side.
-A7. **Tacoma racing** — measured and reverted: an outside loop drags the line over the level's east
   ramp (1.74 m) → 2 respawns, upY min −0.104; needs the user's call (accept a third jump with a
   slow approach, or a ~161 m inner loop).
-A9. **Career 2-Wheel Skills tracks** — user: "I want all 3 tracks for the career option for two
   wheel skills." Only TWO skills layouts exist on disk (glendale-wf-custom-skills world-finals,
   sunrise-2026-skills arena); career currently runs skills on the venue's freestyle level for
   arenas. Ask which 3rd track is meant, or wire the career skills leg to use the skills layout
   wherever the venue has one (Sunrise → sunrise-2026-skills, Glendale WF → glendale-wf-custom-skills).

-0. **Career COPY between devices (pairing-code style) — COPY, not move.** "Generate a code, enter
   it on the new machine, it sends all my progress." The SOURCE device keeps its career untouched
   (nothing is deleted, cleared or marked transferred by sending) — the transfer is a one-way copy;
   you can send the same career again later for a further code. Reuse the multiplayer transport
   (`src/netplay.ts` speaks MQTT 3.1.1 over WebSocket to broker.emqx.io:8084 +
   broker.hivemq.com:8884, 6-char CODE_ALPHABET without I/O/0/1). Plan: host publishes the save
   (~9.5 kB JSON) as a RETAINED message on `mj/career/<CODE>` (both brokers) so the receiver can
   fetch it later, with a timestamp/TTL; receiver enters the code, sees a summary (team, season,
   tier, points, events played, titles), CONFIRMs "REPLACE THIS DEVICE'S CAREER" (the RECEIVER's
   existing save is the only one replaced), the save is written to `mj-career-v1` and the career UI
   reloads onto it; ack clears the retained topic. UI: a SEND CAREER control in the career hub/home
   + a RECEIVE CODE field on the career home (both phone sizes, 44 px targets, no clutter). Copy
   the wording: "SEND A COPY", "replaces the career on THIS device — your other device keeps
   theirs". Needs careerUi.ts + new src/careerSync.ts — held until the career-stay agent frees
   careerUi.ts/main.ts.

0. **Arena-level draw load (the real "choppy today" cause, measured).** Nothing in today's 7
   commits costs frames (HEAD vs pre-today `4d3fe7a`: 19.4 vs 18.8 ms p50 at 4× on Allegiant, same
   draws/tris/phys). What changed is the LEVEL: today's imported arenas are far heavier than the
   stadium — `wmt-fargo-2026-freestyle` menu camera 144 calls / 663k tris / 143 Jolt bodies (110
   prop colliders) vs Allegiant 69 calls / 490k / 29 bodies; the 24-wreck pile alone is 64 of 116
   draws. Driving 12 s at 4×: Fargo 26–33 ms p50 vs Allegiant 22; at 6× Fargo 61 ms, sim 0.486.
   Perf pass 8 has already improved it (Fargo 4× now 21.6 ms, sim 0.9985; 6× 46.2 ms, sim 0.9964).
   Next levers, in order: (a) ship the whole-wreck merge (`mergeWreck`) on the `balanced` preset —
   measured −33 calls (−37 % of the pile frame) but it changes the wreck metal look, so it wants a
   device screenshot check (`setWreckMerge(low2)` → `low` in main.ts); (b) distance-cull wreck
   groups beyond ~40 m (Fargo's pile sits 17 m from the spawn, so 24 wrecks are in the frustum);
   (c) audit the new levels' prop rigid bodies (Fargo 110 prop colliders vs Allegiant 3).
   Do NOT spend time on: career overlay, skills HUD, venue picker, parked bodies, upright checks,
   AI air assist — all measured ≈0 ms/frame. Resolution cap is not the lever (render flat 0.33–2.06
   Mpx; pre-raise build measured WORSE). Held until the career-stay agent frees main.ts.

1. **Racing layout is race-only.** On a `mode: 'racing'` level the freestyle/EVENT and PRACTICE
   modes must be disabled with an inline reason, RACE is the only mode, and a one-tap "SWITCH TO
   FREESTYLE LAYOUT" loads that venue's freestyle build (same reload as the RACE arm, other
   direction). A `mode: 'skills'` build is skills-only too. Career events keep their internal track
   resolution — must NOT be gated. Needs main.ts + trackPicker.ts + tracks.ts + ui.ts — held until
   the career-stay agent is done with main.ts.

## Shipped today (for reference)

- `955fa34` career HOW IT WORKS briefing (7 sections, live engine numbers, once per career).
- `1bf4c8c` perf pass 8 — crush-pile slow motion fixed (Fargo pile simRate 6× 0.874 → 0.976–0.999).
- `bf52699` main menu overhaul (research-led, 10 viewports, 0 overlaps).
- `e336a9b` ERASE CAREER DATA setting.
- `6ce5af3` flat-start arena ovals; `369de3e` real 2-Wheel Skills + upright spawn fix; `78eeafb`
  Fargo mirror layout; `98af294` arena ovals + AI air assist; `4d7ae53` 11 new arena levels;
  `96a669c` venue track picker.
- Racing AI rewrite is in the tree (uncommitted): faster on 8 of 11 layouts (tacoma 36.97 → 34.56,
  allegiant 21.13 → 19.67 …) but regressed the 3 jump-dense arenas — follow-up in flight.

## Known warts (reported, deliberately not changed yet)

- `las-vegas-fs-mania` racing: lane 1 is 1.23× longer than lane 0 (AI loses ~7 %). `sunrise` was
  fixed by the flat-start re-author.
- `wmt-albuquerque-2026-racing` AI: 0 respawns on 2 of 3 opponent draws, 1 on a 42 s draw (light
  stand 2.36 m off lane 1, flat run-in only 1.8 m).
- `sunrise-2026-racing` sits on the flat west apron and has no jumps (the level has none off the
  island).
- `wmt-fargo-2026-racing` and `wmt-nashville-2026-racing` have one flat straight each (measured
  prop geometry).
