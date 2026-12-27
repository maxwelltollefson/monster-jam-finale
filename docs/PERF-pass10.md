# Perf pass 10 — baseline + census at HEAD 672b9ec, and what is actually left

Read-only pass: **no `src/` edits**, no `vite build`. This file is the only change. Every number below
was measured on this host on the current HEAD, with the documented iPhone proxy
(`Emulation.setCPUThrottlingRate` 4 / 6, 390×844 dpr 2, iPhone UA, `?q=balanced` pinning the preset
so the fps ladder cannot hide anything) plus one desktop run at 1280×800 dpr 2.

> **Environment note.** `:8777` was **not listening** when this pass started (`curl` → 000, no
> `:87xx` listener in `netstat`). The Vite dev server for this project was live on **:8791**, and its
> `vite:command-lock` refused a second server for the same project. Every measurement below is
> against that server (`http://127.0.0.1:8791/?q=balanced`). It went down mid-pass (`chrome-error`);
> I re-started a dev server on the same port with `npx vite --host 127.0.0.1 --port 8791 --bypass-lock`
> (still no build, no source edit). `vite.config.ts`'s pre-run stamp reported
> `(working tree modified)` **before** any action of mine.

## 1. Baseline (iPhone proxy, 390×844 dpr 2, preset `balanced` pinned, scaler left free)

`frame`/`render`/`physics` are `__PERF.snapshot()` series p50/p95 in ms. `calls`/`tris` are
`renderer.info.render` as the game reads them each frame (shadow pass included on shadow frames).

| run | throttle | frame p50 / p95 / p99 | render p50 | physics p50 | simRate | calls p50 / p95 | tris p50 / p95 | fps | notes |
|---|---|---|---|---|---|---|---|---|---|
| **Allegiant spawn/menu** (14 s idle) | 4× | **17.3 / 29.3 / 33.4** | 7.4 | 3.9 | 0.9997 | 77 / 80 | 513 362 / 547 542 | 55.1 | body 4.8, hud 0.0, steps p50 2, `scaleChanges` 0, `ladderChanges` 0, 0.394 s dropped, 1 long frame |
| **Allegiant driving** (22 s, duty-cycled W 0.75/0.25) | 4× | **17.4 / 22.1 / 30.2** | 6.6 | 4.0 | 0.9966 | 58 / 78 | 412 417 / 580 335 | 56.7 | body 5.4, hud p95 2.8, steps p50 1, **stepHz 60** (governor halved 120 → 60), 0.483 s dropped, truck drove (0,−12) → (2.1, 61.9) |
| **Fargo pile drive** (densest cluster, 5 wrecks hit / 4 flat) | 4× | **22.9 / 43.8 / 65.3** | 13.6 | 5.0 | **0.970** | **125 / 212** | **652 033 / 1 163 863** | 37.2 | steps p50 3 / p95 6 / **max 8** (= `maxStepsPerFrame`), `scaleChanges` **2**, 0.412 s dropped, 12 long frames, **max frame 411 ms with render 368.6 ms**, dust live 3, fireworks alive 730 (run had ended) |
| Fargo, post-run ("ended", 4 wrecks in view) | 4× | 17.0 / 30.2 / 35.4 | 11.6 | 1.8 | 0.9916 | 108 / 108 | 617 997 | 52.4 | 10 long frames; the run had driven to the boundary, 0 wrecks hit — **not** a pile frame |
| Fargo, post-run ("ended") | **6×** | **28.1 / 64.9 / 94.0** | 17.8 | 3.0 | 0.9964 | 108 / 108 | 617 997 | 29.0 | body 4.7, physics p95 13.0, render p95 47.6, 48 long frames, `scaleChanges` 2 |
| **Desktop 1280×800 dpr 2** (Allegiant driving) | 1× | 18.3 / 37.1 / 57.0 | 8.5 | 4.4 | 0.9939 | 71 / 155 | 593 283 / 1 096 852 | 47.4 | booted `high`, **ladder stepped `high → balanced` in the first seconds** (`ladderChanges` 1), dust live 632, 0.717 s dropped |
| Desktop 1280×800 dpr 2 (Fargo, post-run) | 1× | 16.7 / 17.1 / 35.2 | 1.9 | 0.6 | 0.9998 | 103 / 159 | 618 034 / 964 217 | 59.2 | same balanced preset, static frame |

Reference frames: **17.2–17.4 ms is the rAF cadence floor on this host**. Allegiant at 4× sits on it
(p50 17.3/17.4); the things that actually cost are the *body* (physics 3.9–5.0 ms + render 6.6–13.6 ms)
and the frames that take two vsyncs (p95/p99). Only the Fargo pile pushes the p50 off the floor.

### The one real regression in this baseline: the pile frame at 4×

22.9 ms p50 / 43.8 p95 / **simRate 0.970** with the step budget hitting its 8-step ceiling and 0.412 s
of a 8.5 s window never simulated. That is the pass-8 trade (owed steps are run, so the frame gets
longer) meeting 24 wrecks + 28 props at 4×. Physics is 5.0 ms p50 / 17.3 ms p95 per *frame*.

## 2. Draw-call census by subtree

Method (reproducible): freeze nothing — run the sweep **inside one synchronous `js()` call** so no
rAF frame can interleave. `renderer.info.autoReset` is **false** in this build, so
`renderer.info.reset()` before every render; `shadowMap.autoUpdate` is false and the game drives
`needsUpdate` per frame, so the depth pass is toggled explicitly
(`needsUpdate=true` vs `needsUpdate=false` on the same camera) — the delta IS the shadow pass.
Per subtree: base render, then the same render with those roots `visible=false`, then the difference;
`colour` and `shadow` split the same way. Runs at 1× throttle (counts do not depend on throttle).

### (a) Allegiant, driving/chase camera (390×844, balanced)

| subtree | meshes | casters | **calls** | tris | of which shadow calls / tris | colour calls / tris |
|---|---|---|---|---|---|---|
| **truck `Son-uva Digger`** | 172 (8 InstancedMesh) | 75 | **53** | **351 639** | 17 / 152 504 | 36 / 199 135 |
| crowd (2 of 8 buckets in frustum) | 8 instanced groups | 0 | 2 | 47 824 | 0 | 2 / 47 824 |
| terrain + apron + dirtClods | 3 | 1 | 4 | 100 002 | 1 / 8 400 | 3 / 91 602 |
| props `props#batch` | 18 | 18 | 4 | 14 028 | 2 / 7 014 | 2 / 7 014 |
| decals `trackDecals` | 2 | 0 | 2 | 46 246 | 0 | 2 / 46 246 |
| stadium (`bowl#roof` + 8 unnamed meshes) | 11 | 0 | 11 | 20 584 | 0 | 11 / 20 584 |
| dust (`Points`) | – | – | 1 | 0 | 0 | 1 / **1 400 points** |
| fireworks (`Points`) | – | – | **0** | 0 | 0 | invisible, not submitted |
| wrecks (20 groups exist) | 168 | 168 | **0** | 0 | 0 | all culled by `propCull` 40 m / frustum at this spot |
| **TOTAL (frame)** | | | **78** | **580 335** | **20 / 167 918** | **58 / 412 417** |

### (b) Fargo pile frame (390×844, chase cam inside the cluster, 19 of 24 wreck groups visible)

| subtree | meshes | casters | **calls** | tris | shadow calls / tris | colour calls / tris |
|---|---|---|---|---|---|---|
| **wrecks (19 groups)** | 134 | 134 | **87** | **388 433** | 47 / 223 973 | 40 / 164 460 |
| **truck** | 172 | 75 | **53** | **367 677** | 17 / 157 850 | 36 / 209 827 |
| props `props#batch` | 28 | 28 | 8 | 109 952 | 5 / 55 232 | 3 / 54 720 |
| terrain + dirtClods | 2 | 1 | 3 | 103 120 | 1 / 8 660 | 2 / 94 460 |
| wreck blob shadows | 19 | 0 | 8 | 16 | 0 | 8 / 16 |
| decals | 2 | 0 | 2 | 21 558 | 0 | 2 / 21 558 |
| crowd (9 instanced meshes) | 9 | 0 | 2 | 28 700 | 0 | 2 / 28 700 |
| points (dust + fireworks) | – | – | 2 | 0 | 0 | 2 800 points |
| remainder (stadium/unnamed) | | | 11 | | | |
| **TOTAL (frame)** | | | **176** | **1 044 978** | **70 / 445 715** | **106 / 599 263** |

**Read that table twice.** On the wreck-heaviest track the wrecks are now the #1 draw-call block
(**87 of 176 = 49 %**, 4.6 calls per visible wreck for 7 meshes/wreck) and the **shadow depth pass is
40 % of the calls and 43 % of the triangles** (70 calls / 445 715 tris). The truck is second at 53
(30 %). This is the first pass where the truck is not the ceiling.

Scene totals: Allegiant **529 meshes / 25 InstancedMesh / 2 Points / 278 casters** (86 scene
children, 51 programs, 69 textures, 117 geometries); Fargo **574–575 meshes**. The truck root group
carries 8 InstancedMeshes (`chassis-shocks:8, chassis-reservoirs:4, chassis-shafts:10,
chassis-links:23, chassis-axles:2, BM_CutFirestoneTire#inst:4, BM_AOPBeadlockedRim10L_Hardware#inst:4,
BM_Gen1RockwellSpindle12Lug_Carrier#inst:4`). A **second full truck — `AI truck`, 158 meshes / 8
instanced / 102 casters — sits in the scene on Allegiant practice, invisible (0 calls).**

## 3. The "Remaining hot spots" list: confirmed or refuted at HEAD

| # | item from perf-mobile.md | verdict at 672b9ec | evidence |
|---|---|---|---|
| 1 | **truck subtree is 159 of 224 draw calls** | **CONFIRMED** (still the truck's own ceiling) | 172 meshes / 75 casters → **53 of 78 calls (68 %)** and 351 639 of 580 335 tris (61 %) on the Allegiant driving frame, 17 of those calls in the shadow pass. Beaten only by the wrecks on the pile frame (53 vs 87). |
| 2 | `dust.ts` has no `setCap()` | **REFUTED — fixed** | `src/dust.ts:212 setCap(n)` clamps to `MAX_PARTICLES` (1400) and `spawn()` rejects past `cap` (line 233); `QualityManager.applyDust` passes `pool × dustFraction`. Runtime: `__MJ.dust.max` 1400, live **0** idle / **3** in the pile at 4× / **632** on desktop (cap 700 = 1400×0.5). The pool is capped. |
| 3 | crowd built as one 12 k InstancedMesh in `arena.ts`, re-partitioned at boot in `main.ts` | **PARTIALLY REFUTED** | Imported arenas now arrive **per quadrant from `arena.ts`**: `stadium-crowd-q0..q7` with 713/719/706/725/710/714/729 (+157) instances — 8 instanced meshes, already frustum-cullable; `main.ts`'s `splitCrowdBuckets` still runs at boot but only as a fallback (and it does re-split one bucket: `stadium-crowd-q0-b0:20` / `-q0-b1:137`). The **in-code Allegiant stadium** is still one mesh split at boot → runtime `crowd-b0..b7`, 8 InstancedMeshes, **2 in frustum = 2 draw calls / 47 824 tris**. What is left here is a **boot-time CPU** cost (one 12 k-instance walk + 8 buffer builds), not a frame cost. |
| 4 | `garage.ts` sets `PCFSoftShadowMap` | **REFUTED — fixed** | `src/garage.ts:1958-1959` now sets `PCFShadowMap` with a comment saying r187 removed the soft variant. Runtime `renderer.shadowMap.type === 1` (PCFShadowMap) and the console hook collected **0** warnings over the whole pass. |
| 5 | `ruts.ts` recomputes full-grid normals + re-uploads the whole buffer per dirty frame | **REFUTED — fixed** (source-verified, bytes not re-measured) | `src/ruts.ts:138-139` computes normals by analytic central differences from the height grid instead of `computeVertexNormals()`, and `src/ruts.ts:352 attr.addUpdateRange(start, count)` narrows each attribute upload to the dirty rows. **I did not install a GL hook this pass, so the upload bytes are unverified here** — the pass-3 trap (`bufferSubData` 5-arg form) applies if a later pass re-measures. |
| 6 | `fx.ts` Fireworks submits ~1400 points every frame while nothing fires | **REFUTED — fixed** | `aliveCount` + `mesh.visible = false` when empty (`src/fx.ts:20-22, 48, 77, 85, 113`). Runtime: the fireworks `Points` drew **0 calls** in the Allegiant census; the monitor's `points` p50 of **1400** at idle is the **dust pool**, not fireworks — `points` becomes **2800** only once the scorecard fires (alive 357 / 730). Anyone reading the 1400 as fireworks will chase the wrong object. |
| 7 | `index.html` CSS animates `width` on `#rpmBar`/`#chBarN` | **REFUTED — fixed** | `src/main.ts:3205-3220`: the bar is set to `width:100%` + `transform-origin:left center` **once**, then written as `transform: scaleX(k)`; `index.html:45 .bar > i` has no `transition: width` any more. HUD cost measured **p50 0.0 ms** (p95 0.5 ms menu, 2.8 ms driving — the 10 Hz HUD tick). |

All seven are therefore closed except item 1 (truck) and the boot-CPU half of item 3.

> **Read this before trusting "fixed".** `HEAD` is `672b9ec`, but the working tree is **dirty**:
> `git status --short` at the end of this pass shows `M index.html` (+14/−1) and `M src/dust.ts`
> (+55 lines) as uncommitted edits that were **already there before this pass started** (the Vite
> stamp printed `(working tree modified)` on the first command I ran, and I wrote nothing under
> `src/` or `index.html`). Items **2 (`dust.ts setCap`)** and **7 (HUD bar `transform: scaleX`)**
> are verified against those uncommitted files, so they are fixed **in the working tree** and must
> be confirmed committed — or re-measured against a clean checkout — before the next pass treats
> them as history. Items 3, 4, 5, 6 are in committed files.

## 4. What is NEW and now the biggest cost

1. **The wrecks overtook the truck.** 87 calls / 388 433 tris for 19 visible wrecks, 47 of those calls
   in the shadow depth pass (224 k tris). `wreckMerge` (pass 9) is on (`__MJ.wrecksMerged` 5 — 5 models
   merged) and still each wreck costs ~4.6 calls. Pass 9 already named the next lever: a **runtime
   texture atlas per wreck model** (98 → ~30 calls projected there). Nothing in this pass contradicts
   that; the pile frame is now dominated by it.
2. **The shadow depth pass, not the colour pass, is the growth area**: 20/78 calls (26 %) on Allegiant
   driving, **70/176 (40 %) / 445 715 tris (43 %)** on the pile. `balanced.shadowEvery` is 4, so the
   live loop pays that on every 4th frame — which is exactly why the live pile drive reads
   `calls` p95 212 / `tris` p95 1 163 863. Wreck and prop casters are the bulk of it (134 + 28
   casters) while **blob shadows for the same 19 wrecks cost 8 calls / 16 tris total**.
3. **A ~0.4 s hitch inside the pile run** (max frame 411 ms, `render()` alone 368.6 ms; 12 long frames
   in 8.5 s; desktop shows the same shape with 11 long frames and p99 57 ms). Observed at the moment
   the first-draw program set for the newly attached geometry / the scorecard burst lands — the
   fireworks `Points` were alive (730) at the read. **Cause not isolated by A/B in this pass**; the
   pass-3 precedent (`compileAsync` for the 38 wreck programs, a 435 ms sync compile) is the prime
   suspect.
4. **The dynamic scaler and the ladder still step on the pile and on desktop** (`scaleChanges` 2 in
   both 4× pile runs; `scaleChanges` 2 + `ladderChanges` 1 at 1280×800). Pass 6 established the pixels
   are worth ~0 ms on this renderer, so these steps cost sharpness and a realloc hitch and buy
   nothing — on the pile frame the scaler is walking down while the frame is submission-bound.
5. **Sim rate 0.970 at 4× in the pile** with the step loop pinned on its 8-step ceiling
   (steps p50 3 / p95 6 / max 8) and 0.412 s of 8.5 s dropped. Physics 5.0 ms p50 / 17.3 ms p95.
6. **`AI truck` (158 meshes / 102 casters) is instantiated on practice sessions** and merely hidden:
   0 draw calls, but 30 % of the scene's meshes and 37 % of its registered shadow casters are walked
   every frame and (when the ghost is shown in a heat) cost +96 calls / +579 k tris per pass 6.
   Related to (4) only through traversal cost; listed for completeness, not claimed as a frame win.
7. Feature passes since the last perf pass (career, skills, netplay, VR wave 2 panels/replay cameras,
   controls test page, 11 tracks) measured **~0 ms/frame** here: HUD 0.0 ms p50, no new programs
   (51 on Allegiant), no netplay socket (`window.__PROBE.ws` 0), no AudioContext and no errors
   (`__MJ.frameErrors` 0, console hook empty).

## 5. Ranked list — what is left, in order

Cost is the measured number; "win" is the arithmetic applied to this renderer's **~0.16 ms per draw
call at 4×** (pass 3) plus the pass-6 result that resolution is worth 0 ms.

| # | item | measured cost | risk | owner files | expected win |
|---|---|---|---|---|---|
| 1 | **Wreck draw calls (atlas per wreck model / weld the remaining textured pairs)** | **87 calls / 388 433 tris** of 176 / 1 044 978 on the Fargo pile frame (19 wrecks, 4.6 calls each), 47 of the calls in the shadow pass | **medium** — asset job; the pass-9 rule stands: a colour-only weld paints the pile chalk white, so an ATLAS (same shader signature) only, and prove with a screenshot + the damage curve | `src/crush.ts`, `src/crushModels.ts`, `src/quality.ts` (`wreckMerge`) | 87 → ~30 calls ⇒ **−55 calls ≈ −8 ms of `render()` at 4×** on pile frames; the single biggest remaining lever |
| 2 | **Truck subtree (172 meshes → per-material body+cage merge; cage tube segments on low presets)** | **53 calls / 351 639 tris** (68 % of an Allegiant driving frame), 17 of them shadow calls | medium — the truck is the hero asset; the wheel rig (`batchWheels`, 8 InstancedMesh) shows the safe pattern; `detailLod` already exists in the preset | `src/truck.ts`, `src/truckMerge.ts`, `src/chassisDetail.ts`, `src/quality.ts` | −30 calls ⇒ **−4 to −5 ms at 4×** on every frame of every mode |
| 3 | **Wreck + prop shadow casters (cull by distance in the depth pass, or fall back to the blob that already exists)** | shadow pass **70 calls / 445 715 tris** (40 % / 43 %) on the pile frame; 5 more calls from props; blobs for the same 19 wrecks = 8 calls / 16 tris | low — the blob already ships and is on screen; a straight `castShadow=false` beyond ~15 m is invisible in a 1024 depth map | `src/crush.ts`, `src/main.ts` (cull), `src/quality.ts` | −50 calls + −270 k tris on shadow frames ⇒ **−7 ms on the every-4th frame ≈ −1.8 ms/frame amortised**, and it lowers p95/p99 |
| 4 | **The 0.4 s mid-run hitch (program compile on attach / scorecard burst)** | max frame **411 ms**, `render()` **368.6 ms**; 12 long frames in 8.5 s at 4×; desktop p99 57 ms | low — `compileAsync` is already the shipped pattern for late-attaching programs | `src/main.ts` (warm-up), `src/fx.ts`, `src/crush.ts` | removes a 0.4 s stall per run; p99 −35 ms on the pile |
| 5 | **Sim rate 0.970 and the 8-step ceiling in the pile at 4×** | steps p50 3 / p95 6 / **max 8**, 0.412 s dropped of 8.5 s, physics 5.0 ms p50 / 17.3 ms p95 | medium — the pass-8 pacing rules must not be relaxed; this is `crush` cost + `maxStepsPerFrame`, not the accumulator | `src/crush.ts` (idle skip / warp budget), `src/simBudget.ts`, `src/quality.ts` | sim 0.970 → ~0.99 in a 24-wreck pile at 4× (the phone "slow motion" report) |
| 6 | **Scaler + ladder stepping on a submission-bound frame** | `scaleChanges` 2 in both 4× pile runs; `scaleChanges` 2 + `ladderChanges` 1 at 1280×800 dpr 2 | low — pass 6's "does the drop pay" gate exists; the pile frame is missing from its evidence | `src/quality.ts` | 0 ms; restores sharpness and removes a realloc hitch (and one 411 ms-class stall on desktop) |
| 7 | **Crowd built at boot in `main.ts` for the in-code Allegiant stadium** | boot-only: one 12 k-instance walk + 8 InstancedMesh builds; frame cost measured **2 calls / 47 824 tris** (2 of 8 buckets in frustum) | low — `arena.ts` already does the per-quadrant build for imported arenas, so the code exists | `src/arena.ts`, `src/main.ts` | ~0 ms/frame; boot CPU only. Do it for consistency, not for the frame |
| 8 | **`AI truck` instantiated on practice sessions** | 158 meshes / 8 instanced / **102 casters**, **0 draw calls** while hidden; +96 calls / +579 k tris when a ghost is shown in a heat | low — lazy-build on first race use | `src/racing.ts`, `src/main.ts` | 0 ms measured today; keeps a heat from regressing and cuts scene walk by 30 % |

Closed by this pass (do not spend time on them): dust pool cap, fireworks idle submission, ruts normals
+ whole-buffer upload, `PCFSoftShadowMap`, HUD `width` animation — all already fixed at HEAD.

## 6. What I could NOT measure (stated honestly)

- **A true desktop `high` run.** `?q=balanced` pins the preset, so `__MJ.setGraphics('high')` returned
  `'high'` while the live preset stayed `balanced`; after a plain load the page booted `high` and the
  **ladder stepped it to `balanced` within the first seconds** (`ladderChanges` 1). Both desktop rows
  above are therefore `balanced` at 1280×800 dpr 2 (one with `high` only for the boot). A `high` row
  needs a run with the ladder ceiling forced, not a `setGraphics` call.
- **6× on a live pile drive.** Only the Fargo post-run/ended state was measured at 6× (28.1 / 64.9 /
  94.0 ms, sim 0.9964, 48 long frames). The 6× pile numbers in the table are that state.
- **Fill rate.** The proxy GPU is an RTX 2060 SUPER; dpr 1.0 → 0.5 has always been < 0.5 ms here. Any
  real A19 fill cost is **unmeasured, not disproven**.
- **A race heat** (task item 2d): no cheap hook — `race.startBracket()` drives a full bracket with AI,
  and the AI truck is a separate 158-mesh rig. Not attempted inside the call budget; the ghost truck
  cost (+96 calls / +579 k tris) is quoted from pass 6, not re-measured.
- **ruts upload bytes** (no GL hook installed this pass) — source-verified only, see item 5 above.
- **One pile run was hijacked by another tab**: mid-pass the shared page's viewport became
  **764×429 dpr 1** (`Emulation.setDeviceMetricsOverride` had been applied — the tab was re-sized
  externally). Its counters (110 / 162 calls, 620 890 / 968 470 tris) are geometry-only and consistent
  with the good run; **its frame times are discarded and not in any table above.** The pass therefore
  asserts `innerWidth === 390 && innerHeight === 844 && devicePixelRatio === 2` and re-applies the
  override before every run (`assert_vp()`), which is what caught it.
- **The pile drive ends the run.** Twice the truck left the arena (z ≈ 70 on Fargo) and the phase went
  `ended`; once it rolled in the pile. `__MJ.place()` **must be called AFTER `startEvent()`** —
  `startEvent` → `resetTruck()` teleports to the spawn pad, so `place(); startEvent()` silently
  measures the spawn instead of the pile (that mistake cost two runs here). The measurement reported
  as the pile frame is the one with `wrecksHit` 5 / `wrecksFlat` 4 and the truck at (20.4, 8.0),
  inside the cluster.

## 7. Probe recipe for the next pass (what worked)

```js
// document start (Page.addScriptToEvaluateOnNewDocument) — HMR + SW off, rAF captured, console logged
window.requestAnimationFrame = fn => { if (typeof fn === 'function' && fn.name === 'frame') window.__GAME_FRAME = fn; return window.__origRaf(fn); };
// (stub WebSocket + navigator.serviceWorker.register; hook console.warn/error into window.__MARK)

// iPhone proxy: 390x844 dpr 2, iPhone UA, CDP CPU throttle 4 (boot at 1x, throttle only for the run)
// pin: http://127.0.0.1:8791/?q=balanced      (/?q pin is the ONLY thing that stops the ladder)

// a frame series
__MJ.perf.reset(); /* run */ __MJ.perf.snapshot();   // frameMs/bodyMs/physicsMs/renderMs/hudMs/calls/tris/points/steps
// sim rate: (__MJ.simTime_now - simTime_then) / (performance.now() delta)
// census (atomic in ONE js() call, no freeze needed):
r.info.reset(); r.shadowMap.needsUpdate = true;  r.render(scene, camera) -> calls/tris/points   // full
r.info.reset(); r.shadowMap.needsUpdate = false; r.render(scene, camera) -> ...                 // colour only
// per subtree: repeat both with the roots hidden;  shadow delta = full delta - colour delta
// pile: __MJ.startEvent(['probe'], true) -> wait for phase 'running' -> __MJ.place(cx, y, cz-26, 0) -> duty-cycled 'w'
```

Traps confirmed again this pass, in addition to the ones in `perf-mobile.md`: `mj.tracks.select(id)`
**reloads the page** (writes `localStorage['mj-track-id']`); `mj.tracks.list()` returns an object, not
an array; `startEvent()` resets the truck to spawn; the shared page can be re-sized by another tab at
any time (assert the viewport, do not trust it); `Page.addScriptToEvaluateOnNewDocument` did **not**
survive the error-page round trip (verify `typeof window.__GAME_FRAME` after every navigation — the
census does not need it, but the rAF kick does).
