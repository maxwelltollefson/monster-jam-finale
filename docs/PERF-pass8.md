# Performance pass 8 — the crush-pile slow motion on the phone, and what the resolution does (not) buy

The report: **"On iPhone if I am running over a lot of cars like in Fargo the physics goes slow motion
until it gets caught up then it's back to regular speed."**

Proxy: **iPhone** — `Emulation.setDeviceMetricsOverride` **390×844, dpr 3, mobile:true**, iPhone 18.6
UA, `balanced` preset (the device-class pick), CDP `Emulation.setCPUThrottlingRate` **4× / 6× / 8×**,
one **fresh page per run**, **30 s** scripted drive. The scripted drive is the **pile pass**: the
truck is placed at the east end of Fargo's pile (`58, 8`) facing −X and driven at full throttle for
5.6 s, which crosses **15 of the 24 wrecked vehicles** in `wmt-fargo-2026-freestyle` (17
`CookiesCrushCars`, 7 `simple_traffic`), then placed again; the wrecks it flattened are un-crushed
one at a time (`arena.cars.setDamage(i, 0)`, staggered 1 per 250 ms) so the crush load stays on for
the whole window instead of being spent in the first 5 s. Sections (`__PERF.sectionsOn`) are **off**
for every headline run and **on** for the attribution runs. Harness + every raw JSON:
`scratch/mj/iphone-pile/` (`iph.py`, `sweep.py`, `reg.py`, `*.json`). HEAD at the start: `e336a9b`.

Non-regression proxies: **Allegiant 2026** (`allegiant2026`, the same proxy, driving on clean dirt),
**desktop** = 1280×800 dpr 2 unthrottled `high`, and **headless** `__MJ.stepSim` / `__MJ.stepAssisted`
with rAF frozen. Host: RTX 2060 SUPER / ANGLE D3D11, 17.0–17.3 ms rAF floor.

---

## 1. Reproduced, and where the sim time went

Two states have to be measured, because the ladder hides one of them:

- **as shipped** (`?q` absent): at 4× the fps ladder steps the iPhone down `balanced → performance`
  in the first ~14 s, which already puts the sim at 60 Hz — so at 4× the bug is mostly masked. At 6×
  and 8× it is not.
- **pinned at the iPhone preset** (`?q=balanced`, ladder out): the sim runs at 120 Hz throughout,
  which is what the player's iPhone is doing before the ladder has decided anything.

| Fargo pile, 30 s, **before** | 4× ship | 6× ship | 8× ship | 4× pinned | 6× pinned |
|---|---|---|---|---|---|
| **sim rate** | 0.9979 | **0.8741** | **0.6528** | **0.9526** | 0.8882 |
| **dropped sim s** | 0.034 | **3.757** | **10.352** | **1.423** | 2.169 |
| frame p50 / p95 ms | 20.6 / 37.9 | 63.0 / 108.4 | 92.6 / 154.5 | 25.4 / 47.1 | 51.4 / — |
| steps/frame mean | 1.70 | 3.55 | 3.85 | 3.16 | — |
| steps hist | 1:666 2:463 3:92 4:97 | 1:11 2:51 3:71 **4:333** | 2:10 3:25 **4:281** | 2:296 3:329 **4:468** | — |
| preset | performance | performance | performance | balanced | balanced |

**The 4-step cap is what sets the game's speed.** At 60 Hz (`performance`) 4 steps = **67 ms of sim
per frame**; at 120 Hz (`balanced`) it is **33 ms**. Every frame longer than that loses the
difference — that is the slow motion, and it ends exactly when the frames come back under the line
("until it gets caught up").

### 1.1 Where the step time went (sections on, ms per 1/120 s step, mean)

| | 4× pinned pile | 4× pinned **plain** | 6× ship pile | 8× ship pile |
|---|---|---|---|---|
| **jolt** (`jolt.Step`) | 2.95 | 2.65 | 8.65 | 15.37 |
| **crush** (`arena.cars.update`) | **0.89** | **0.65** | **3.73** | **5.31** |
| stepPre (inputs+drive+assists) | 1.23 | 1.11 | 2.33 | 5.70 |
| afterStep, rest of | 0.51 | 0.51 | 1.70 | 4.13 |
| dirt (4 rut stamps) | 0.05 | 0.06 | 0.13 | 0.32 |
| `render()`, ms per **frame** | 15.5 | 10.7 | 27.5 | 47.4 |

Two things fall out of that table:

1. **`arena.cars.update` was 0.65 ms of EVERY step with the truck 60 m away from the nearest wreck**
   — 24 wrecks × 120 steps/s = 2 880 full wreck services a second, each one 6+ Jolt embind reads
   (`GetPosition` / `GetRotation` / `GetLinearVelocity`), the SAT contact test, 4 matrix writes and a
   blob sync. 0.65 ms of a 1/120 s step is ~1.6 ms of every phone frame spent on wrecks the player is
   nowhere near, and it grows with the level's vehicle count (Fargo 24, Allegiant 24, WMT 7–18).
2. **The crush pile adds ~1.8–2.5 ms of Jolt per step** (2.65 → 2.95 at 4×; the pile leaves 4-8
   wreck bodies awake and in contact), and `render()` is **+5 ms/frame** on the pile (the wrecks in
   frustum: see §5).

### 1.2 Why the loop dropped the time (the pacing bug)

Per-frame accounting at 6× pinned (sections off), 476 frames in 30 s:

- **113 of 476 frames ran FEWER steps than their own wall-clock interval was worth** — e.g. a 58 ms
  frame that owed 4 steps ran **1** — and together they threw **2.85 s** of sim away.
- The cause: `budgetMs` is derived from `stepMsEma` (an EMA of the step cost, α 0.2) and the loop
  broke on `elapsed >= budgetMs`. Ploughing the pile has a **4.8 ms mean step cost and a 34.8 ms
  p95** (a crush contact spike), so the EMA-derived 24 ms budget stopped a frame after 1–2 of the 4
  steps it owed; the unaffordable rest then hit the `CARRY_TIME_S` clamp and became `droppedTime`.
- A second, smaller loss: at 120 Hz a frame runs 2 sub-steps and the crush **vertex-warp pass** ran
  on both, so the per-frame `FRAME_VERTS` budget was spent twice and the wreck geometry was marked
  dirty twice (one full re-upload of 14–18 k vertices per step).

---

## 2. The fixes (each with what it bought)

| # | fix | file | measured effect |
|---|---|---|---|
| 1 | **idle skip** — a wreck that is *asleep* in the physics world and > 14 m from the truck is skipped outright (1 `IsActive()` call instead of 6 embind reads + SAT + 4 matrix writes). A sleeping body's transform is frozen and the contact test reaches 2.6 m, so nothing is hidden. `car.fresh` is set true and `hitCool` decays on the skipped path so the next real blow is still a fresh dent | `src/crush.ts` | `crush` section **0.65 → 0.18 ms/step** with no wrecks near (**−72 %**); in the pile **0.89 → 0.59** at 4×, **3.73 → 2.10** at 6× (both with fix 2) |
| 2 | **the warp budget is per FRAME, not per step** — `Cars.update(dt, pos, speed, warp)` and main.ts passes `warp = false` on the second and later sub-steps of a frame; `CarCrusher.step()` marks **only the parts it actually wrote** dirty instead of every part of the wreck | `src/crush.ts`, `src/crushModels.ts`, `src/main.ts` | halves the warp passes and the geometry re-uploads at 120 Hz; crush look unchanged (same warp, §4) |
| 3 | **the steps a frame OWES always run** — the loop may only stop for the budget once `steps >= ceil(dt / fixedDt)`; the budget is now a *catch-up* budget. What still bounds it: the preset's `maxStepsPerFrame` and a new **`PHYSICS_SHARE_MAX = 0.5`** ceiling (physics may never be more than half of the frame's own interval — a share cannot lag like an EMA can) | `src/main.ts` | 6× as-shipped **0.874 → 0.905**; 8× **0.653 → 0.740**; the 113 short frames go to 0 |
| 4 | **`maxStepsPerFrame` 4 → 8** on `balanced` / `performance` (67 ms of sim per frame at 120 Hz, 133 ms at 60 Hz = the whole MAX_ACC backlog with room to spare). The share ceiling is the real guard now, not the count | `src/quality.ts` | 6× as-shipped **0.905 → 0.999**; 8× **0.740 → 0.863** |
| 5 | **the sim-rate governor** (`src/simBudget.ts`, new): when the achieved sim rate (sim seconds per wall second, over 0.25 s windows) is **< 0.965 for 0.45 s** it halves the step rate 120 → 60 Hz — a 1/60 s step costs the same as a 1/120 s one (measured 0.299 vs 0.281 ms/step unthrottled in the same pile state) and covers twice the sim time, so the same 4-step budget repays 67 ms of sim per frame instead of 33 ms. It climbs back to the preset's rate after **3 s** of sim rate ≥ 0.995 with physics ≤ 30 % of the frame (max 3 climbs, escalating back-off, stall frames ≥ 0.4 s are ignored, 2.5 s warm-up at boot and after a preset change) | `src/simBudget.ts`, `src/main.ts` | 4× pinned balanced **0.953 → 0.999**; **it does not fire at all** on a healthy run (Allegiant 4×: `drops 0`; desktop: `drops 0`) |
| 6 | **the `dirt` perf section was split** — `dirt` is now the 4 tyre stamps, `crush` is `arena.cars.update` (the section existed in `PERF_SECTIONS`, nothing marked it) | `src/main.ts` | attribution only — it is what found fix 1 |

**Trades taken, stated plainly:**

- **60 Hz physics is a real change when the governor fires** (it only fires when the device is
  measurably failing to keep real time). Verified against the 120 Hz path in §4 and in
  `docs/PERF-pass7.md` §2.3: 0-28 mph 2.033 s @120 Hz vs 2.100 s @60 Hz (+3.3 %), 4 contacts in both.
- **The frame gets longer where the sim used to be dropped.** At 4× pinned the frame p50 went
  25.4 → 29.0 ms and at 8× 92.6 → 139.1 ms, because the loop now actually runs the steps those
  frames owe. That is the trade the report asked for (real time instead of slow motion); the
  `PHYSICS_SHARE_MAX` ceiling is what stops it running away — at 8× the sim holds 0.86 at 7.2
  steps/frame and the ceiling, not the device, is the bound.
- The crush **idle skip** assumes a sleeping body's transform is frozen (Jolt only writes it while
  awake) and that the contact test's 2.6 m reach is inside the 14 m skip radius — both hold, and
  the 24-wreck `audit()` stays clean (§4).

---

## 3. Before / after, Fargo pile, 30 s

### 3.1 As shipped (`?q` absent — the ladder decides)

| throttle | | sim rate | dropped s | frame p50 / p95 | render ms | steps/frame | preset |
|---|---|---|---|---|---|---|---|
| **4×** | before | 0.9979 | 0.034 | 20.6 / 37.9 | 13.4 | 1.70 | performance |
| | after | **0.9990** | **0.001** | 27.8 / 56.7 | 18.1 | 2.20 | performance |
| **6×** | before | 0.8741 | 3.757 | 63.0 / 108.4 | 33.8 | 3.55 | performance |
| | after | **0.9757** | **0.659** | 57.1 / 136.8 | 31.4 | 3.88 | performance |
| **8×** | before | 0.6528 | 10.352 | 92.6 / 154.5 | 44.4 | 3.85 | performance |
| | after | **0.8380** | **4.753** | 139.1 / 243.9 | 56.0 | 7.22 | performance |

### 3.2 Pinned at the iPhone preset (`?q=balanced`, 120 Hz)

| throttle | | sim rate | dropped s | frame p50 / p95 | steps/frame | 120→60 Hz drops | distance in 30 s |
|---|---|---|---|---|---|---|---|
| **4×** | before (sections on) | 0.9526 | 1.423 | 25.4 / 47.1 | 3.16 | — | 129.3 m |
| | after (sections on) | 0.9902 | 0.282 | 29.0 / 61.3 | 2.38 | 1 | 140.7 m |
| | after (sections off) | **0.9991** | **0** | 29.6 / 50.1 | 3.70 | **0** | **144.5 m** |
| **6×** | before | 0.8882 | 2.169 | 51.4 / — | — | — | — |
| | after | **0.9988** | **0** | 56.1 / 99.0 | 3.80 | 1 | 131.5 m |
| **8×** | after | 0.8049 | 5.751 | 147.0 / 246.3 | 7.38 | 1 | — |

The 4× row is the result to read: the sectioned run is the apples-to-apples pair with the "before"
(sim **0.953 → 0.990**), and the headline sections-off run holds **0.9991 with zero dropped time and
the governor not even firing** — the crush-path fixes and the owed-steps pacing are enough at the
iPhone class. The distance column is the same scripted path over the same 30 s wall clock:
**129.3 → 144.5 m (+12 %)**, i.e. the truck covers more ground in the same real time because the sim
is no longer running behind.

### 3.3 Non-crush baseline (Allegiant 2026)

| | sim rate | dropped s | frame p50 / p95 | render ms | steps/frame | preset | 120→60 drops |
|---|---|---|---|---|---|---|---|
| iPhone proxy 4×, as shipped | 0.9993 → **0.9997** | 0 → 0 | 18.2 → 18.4 / 33.1 → 28.8 | 9.4 → 9.6 | 2.38 → 2.32 | balanced | **0** |
| desktop 1280×800 dpr 2, `high`, 1×, 16 s | 1.0006 | 0 | 16.8 / 18.0 | 2.6 | 1.86 | high | **0** |

44 draw calls / 413 k tris on Allegiant, 975×2110 at dpr 2.5 — unchanged. Fargo plain dirt (no
wrecks) at 4× pinned: sim **0.9838 → 0.9996**, dropped 0.461 → 0 s, and it stays at 120 Hz (the
governor never fires: `drops 0`).

---

## 4. Regression checks (headless, rAF frozen, `__MJ.stepAssisted` / `__MJ.stepSim`)

| check | result |
|---|---|
| **0-28 mph, WOT through the real input path, 120 Hz** (`balanced`) | **2.033 s**, contacts at 28 mph `[true,true,true,true]`, upY 0.980 |
| **0-28 mph, WOT, 60 Hz** (`performance`) | **2.100 s** (+3.3 %), 4 contacts, upY 0.982 — same shape as pass 7's 1.817 vs 1.900 |
| **crush damage → height curve** (`cars.setDamage(2, d)`) | 1.600 → 1.352 → 0.867 → 0.729 → 0.715 m at d 0 / 0.25 / 0.5 / 0.75 / 1 (ratio 1.00 / 0.85 / 0.54 / 0.46 / 0.45), `flat` from 0.75, mass 2400 kg throughout, `deformed` tracks `crush` exactly |
| **a real plough** (truck parked 7 m up-sun of wreck 5, 300 `stepSim` steps at full throttle) | crush **0.591**, deformed **0.591** (the warp followed), height **1.494 → 0.729 m**, flat, mass 2400 kg, wreck shoved 2.7 m, glass broken, truck upright 0.32 (it is on top of a flattened car) |
| **the idle skip does not hide a wreck** | 19 of 24 wrecks pristine **and asleep** (skipped), the 5 the truck had touched serviced; `audit()` → `updateErrors 0, badVerts 0, badRest 0, bursts 2/3, shardPool 1` |
| **arena-oval AI lap** (`sunrise-2026-racing`, real `__RACE.start()` heat, headless) | **22.90 s @120 Hz** and **22.95 s @60 Hz**, 0 respots, upY 0.99 — the documented 22.91 s baseline, unaffected by the step rate |
| `npx tsc --noEmit -p tsconfig.json` | clean |
| console errors / frame errors / camera resets / safety snaps | **0 / 0 / 0 / 0** in every run |
| audio | `AudioContext` constructions **0** in every run (never unlocked without a gesture) |

---

## 5. "Is anything recent making it choppy? Is it the resolution?" — measured

The suspect: `balanced.pixelRatioCap` **1.0 → 2.0** ("Crisp on iPhone") → **2.5**, i.e. **6.25× the
pixels** of the original, plus the 11 new levels' props and vehicles (Fargo: 136 prop placements +
24 vehicles).

**The A/B**: iPhone proxy, `balanced`, dynamic-resolution scaler **pinned at 1.0**
(`__MJ.quality.setScalePin(1)`), cap driven through the documented probe hook
(`__MJ.quality.setPresetOverride({pixelRatioCap: X})`), 22–24 s per run, fresh page per run.

### 5.1 Allegiant, plain driving — frame ms by cap

| cap | buffer | Mpx | **4×** p50 / p95 | render p50 | **6×** p50 / p95 | render p50 | sim rate (4× / 6×) |
|---|---|---|---|---|---|---|---|
| **2.5** (shipped) | 975×2110 | 2.06 | 20.3 / 38.8 · 19.0 / 34.4 | 9.8 · 10.3 | 29.6 / 60.0 | 14.8 | 1.000 / 0.9945 |
| 2.0 | 780×1688 | 1.32 | 18.2 / 35.4 | 7.8 | 39.7 / 112.5 † | 18.5 † | 1.0003 / 0.9848 |
| 1.5 | 585×1266 | 0.74 | 19.3 / 44.6 | 8.7 | — | — | 0.9960 / — |
| 1.0 | 390×844 | 0.33 | 18.9 / 36.3 | 9.2 | 30.5 / 82.0 | **14.5** | 0.9987 / 0.9763 |

† that 2.0 run landed on a loaded host (`physics_p50` 9.1 ms against 5.6 ms in the others) — it is
an outlier, not a cap effect; the interleaved 4× reps put 2.5 at 20.3 / 19.0 and 2.0 at 18.2.

### 5.2 Fargo car-pile run — frame ms by cap

| cap | **4×** p50 / p95 | render p50 | calls p50 | sim rate | **6×** p50 / p95 | render p50 | calls p50 | sim rate |
|---|---|---|---|---|---|---|---|---|
| **2.5** (shipped) | 27.7 / 57.4 | 19.3 | 113 | 0.9847 | 62.7 / 148.6 | 28.7 | 127 | 0.9639 |
| 2.0 | 28.8 / 71.3 | 19.3 | 163 | 0.9962 | — | — | — | — |
| 1.5 | 29.4 / 59.3 | 19.3 | 162 | 0.9989 | — | — | — | — |
| 1.0 | 33.9 / 62.6 | 20.0 | 164 | 0.9990 | 60.1 / 116.2 | 32.4 | 143 | 0.9957 |

### 5.3 What the numbers say

1. **The pixel-ratio cap is not what costs the frame on this instrument.** From **0.33 Mpx to
   2.06 Mpx** (6.25×) `render()` p50 is **flat**: 14.8 vs 14.5 ms at 6×, 8.7–10.3 ms at 4× (no
   monotonic trend; the spread is host noise), and the frame p50 does not move either — 1.0 is *not*
   faster than 2.5 (at 6× on the pile it is 60.1 vs 62.7, p95 116 vs 149, i.e. inside the noise of
   a shared host, and at 4× on the pile cap 1.0 is the *slowest* of the four at 33.9 ms because that
   run happened to be behind on the sim). This reproduces passes 5 and 6 on a different workload:
   the frame is **CPU submission bound** (~0.16 ms per draw call at 4×), not fill bound.
2. **The draw calls are what changed.** Same proxy, same cap 2.5, same throttle 4×:
   Allegiant — **44 calls**, 413 k tris, `render()` 9.8 ms; Fargo pile — **113–164 calls**, 579–716 k
   tris, `render()` 19–20 ms. **+70–120 calls, +5–10 ms of every frame**, from the level's 136 prop
   placements and 24 vehicles. That is the "choppy" on the new arenas.
3. **A census of the pile itself** (iPhone preset, truck parked in the pile at 45.6 / 8.4, one
   frame, `renderer.info` reset before each render): **88 draw calls** with the wrecks visible,
   **39** with the 7 in-view wreck groups hidden — **the wrecks are 49 of the 88 calls (56 %)** and
   139 k of the 494 k triangles. A wreck is still 4 materials × its GLB's meshes on `balanced`.
   - Forcing the whole-wreck merge (`setWreckMerge`) on takes that same frame to **55 calls, the
     wrecks down to 16 (−33 calls, −37 % of the frame)**, at +26 k triangles (a merged mesh has one
     bounding sphere and is never frustum-culled again) and one shared metal/roughness instead of
     separate paint / black-trim / chrome responses. **Measured, NOT shipped**: it is a material
     change to the iPhone look and could not be checked against a screenshot on this instrument
     (the ticket asked not to degrade the crush look). One line in `src/main.ts`
     (`setWreckMerge(low2)` → `low`) when someone can compare the two looks on a device — that is
     the single biggest remaining lever on the new levels.

### 5.4 Recommendation (no default changed)

- **Do not lower `pixelRatioCap`**: the data shows no frame time to win on this instrument
  (0.33 → 2.06 Mpx flat) while it costs 6.25× the sharpness that the "Crisp on iPhone" pass was for.
  The one thing the sweep cannot rule out is a **real** fill cost on an A19 — the proxy's GPU is an
  RTX 2060 SUPER, so on-device fill/blend/tile-resolve cost is *unmeasured*, not disproven (pass 5
  said the same about native 3.0).
- **If a resolution control is wanted anyway**, the honest shape is a **SHARPNESS row inside the
  existing GRAPHICS panel** — `Low 1.0 / Standard 1.5 / Sharp 2.5` (a `sharpness` field next to
  `pixelRatioCap`, persisted like `mj-graphics-v1`) — with the copy saying what it buys. Do not
  make it the default: it is a quality slider, not a performance slider, on everything measured here.
- **The performance lever for Fargo-class levels is the draw-call count**: wreck merge on `balanced`
  (−37 % of the pile frame's calls, §5.3), and the truck/wreck material atlas that pass 3 and pass 6
  both flagged as the remaining asset job.

---

## 6. Traps worth keeping (this pass)

- **The fps ladder hides the 120 Hz bug.** Any measurement of the sim rate on a phone profile has to
  pin the preset (`?q=balanced`) or the ladder steps down to `performance`/60 Hz in the first ~14 s
  and the slow motion disappears. Both states are real and both are in §3.
- **`renderer.info.autoReset` is false in this build** (it accumulates the shadow pass and the post
  chain), so a draw-call census has to call `renderer.info.reset()` before each `render()` — reading
  `.calls` and then hiding objects and reading again gives numbers that only go up (measured 200 →
  239 → 334 while hiding things).
- **A shared host corrupts one-shot A/B.** The 6× cap-2.0 run above is a +10 ms p50 outlier with
  `physics_p50` 9.1 vs 5.6 ms — the whole run was slower, not the cap. Interleave reps and check
  `physics_p50`/`steps` before believing a delta.
- **Another agent saving files in the repo full-reloads the page every ~30 s** (Vite HMR) and kills
  a 30 s measurement halfway. Stubbing `window.WebSocket` from a
  `Page.addScriptToEvaluateOnNewDocument` script makes the page HMR-proof (single-player never opens
  a socket — `src/netplay.ts` only does, for MQTT) and it must be left registered, or the *reloaded*
  document reconnects.
- **`__MJ.audio` does not exist**; "audio never unlocked" is checked by wrapping `AudioContext` at
  document start and counting constructions (0 in every run).
- **The headless drive probe needs a run**: `stepPhysics` holds the brakes while `game.phase` is not
  `running`, so `__MJ.stepAssisted` with `press('w')` reads 0-28 mph = never until
  `startEvent(['probe'], true)` has taken the phase through the countdown.
- **`arena.cars.update` cannot be measured by calling it in a loop**: with no damage change its
  warp pass never runs, and it reports contact work only when the cached truck position actually
  moves — the pile cost (0.89 / 3.73 / 5.31 ms per step) only appears in the live loop with the
  sections on.

---

## 7. Files changed

| file | what |
|---|---|
| `src/simBudget.ts` | **new** — the sim-rate governor (pure state machine: wall/sim seconds in, step rate out) |
| `src/main.ts` | `applyStepRate()` (the one place the step length moves) + `syncStepRate()` through the governor; the owed-steps pacing rule, `PHYSICS_SHARE_MAX`, `crushWarp` per frame; the `crush` perf section; `__MJ.simBudget` probe handle; `setWreckMerge` note |
| `src/crush.ts` | the idle skip (`IDLE_SKIP_M` 14 m + `IsActive()`), the `warp` flag on `Cars.update` |
| `src/crushModels.ts` | `CarCrusher.step()` marks only the parts it wrote (`dirty` scratch list) |
| `src/quality.ts` | `maxStepsPerFrame` 4 → 8 on `balanced` and `performance`, with the measurements in the comments |
| `docs/PERF-pass8.md` | this file |

Left uncommitted, as asked. `npx tsc --noEmit -p tsconfig.json` clean, 0 console errors, audio never
unlocked.
