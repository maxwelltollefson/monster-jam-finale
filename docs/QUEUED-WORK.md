# Queued work — Monster Jam: The Real Finale

Running list of fixes the user asked for that are NOT yet shipped. Update this file whenever
something is queued, in flight, or lands. "Shipped" = committed AND pushed to `master`.

Last updated: 2026-12-23 (after commit `955fa34`, career HOW IT WORKS briefing).

## In flight (agents running)

- **Career: stay in career mode after an event** (+ hide the tuning edge tab `#mj-tune-tab` while the
  career overlay is open — its z 118 sits over the career overlay's 57 and clips the home input and
  the hub calendar rows). Owns careerUi.ts / main.ts career parts / tuningUi.ts.
- **2-Wheel Skills: attempt cooldown** — after an attempt is judged the tracker must NOT re-arm
  immediately; the truck has to be back on all four wheels, settled and driving clean for a beat
  (1.5–2.5 s) before attempt 2 can count, so an accidental bump/hop after landing or a ramp
  nose-kick cannot burn or score the second trick. Same after a failed attempt. Scoring model
  untouched. Owns skills.ts / game.ts / ui.ts / index.html.
- **Racing AI follow-up** — give the AI truck its own rollover/air assist instance (refactor
  rolloverAssist.ts to an instance, player exports identical), then re-tune the three jump-dense
  arena ovals (albuquerque 45.8 s vs 28.8 before, nashville 43.3 vs 40.2, fargo bistable 22.5/28)
  back to at least the pre-rewrite times with 0 respots and minUpY >= ~0.6; widen the rating spread.
- **Chop bisect** (read-only) — measure HEAD vs pre-today commit `4d3fe7a` to name which change made
  it choppy "today". Perf pass 8 already measured: the resolution cap is NOT the cause (render flat
  0.33 → 2.06 Mpx); draw calls are (Allegiant 44 calls vs Fargo pile 113–164; the 7 in-view wreck
  groups are 49 of 88 calls).

## Queued — asked for, not started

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
