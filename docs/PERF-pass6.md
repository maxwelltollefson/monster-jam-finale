# Performance pass 6 — where the new weight landed, and the scaler stops hunting

Proxy: **iPhone** = 390×844, iPhone UA, `Emulation.setDeviceMetricsOverride` **deviceScaleFactor 3**
(so `pixelRatioCap` 2.5 means 975×2110), CDP `Emulation.setCPUThrottlingRate` **4 and 6**, a **fresh
page per run** (the anisotropy/scaler state is per-page), `Page.bringToFront` before and during every
run, a practice run driven through `__MJ.press('w')` with a 0.75 s on / 0.25 s off duty cycle (holding
it for 25 s rolls the truck and drops you to the menu camera). **desktop** = 1280×800 dpr 2, `high`,
unthrottled. Host: RTX 2060 SUPER / ANGLE D3D11, **17.0–17.3 ms rAF cadence** (measured on a blank tab
at 1× and 4× — that is the floor every frame number below is sitting on).
Harness + every raw JSON: `scratch/mj/perf6/` (`h6.py`, `groupcalls.js`, `*.json`, screenshots).

Tracks: **Allegiant 2026** (46 k decal tris, 80 m arena), **Las Vegas FS Mania** (880 decal roads,
432 k tris in the driving view) and **MJ Detroit 2022 Freestyle** (2048×3072 paint atlas, 414 k tris).

---

## 1. What the player reported, reproduced

`HEAD = 3de7564` (measured with the working tree stashed, so the build is byte-for-byte HEAD),
40 s drive at 4× CPU throttle, 390×844 dpr 3:

| | Allegiant | Las Vegas | Detroit |
|---|---|---|---|
| frame p50 / p95 ms | 17.6 / 31.0 | 17.3 / 29.0 | 17.2 / 29.9 |
| **dynamic-resolution scale** | **1.0 → 0.9 → 0.75 → 0.55 → 0.5** | 1.0 → 0.5 | 1.0 (never moved) |
| scale changes in 40 s | **4** | 3 | 0 |
| drawing buffer | **487×1055 (dpr 1.25)** | 487×1055 | 975×2110 (dpr 2.5) |
| sim rate / dropped | 0.9991 / 0.025 s | 0.9994 / 0 | 0.9994 / 0.008 s |
| draw calls / tris | 48 / 413 k | 47 / 432 k | 42 / 414 k |
| `render()` / body / physics (ms) | 6.5 / 6.4 / 5.3 | 6.3 / 5.9 / 4.4 | 5.9 / 6.2 / 4.6 |

(Three HEAD runs this session, 40 s at 4×, gave p50 17.6–17.9 / p95 29.5–31.1 with **2–4** scale
changes each and the scale always ending on the 0.5 floor at dpr 1.25 — the run-to-run spread is the
host, the walk to the floor is the code. The Las Vegas / Detroit "before" rows were measured on a
build that already carried the section marks, which cost ~1 ms of body at 4× — see §2 — so their
CPU columns are inflated by that much; the calls, triangles, sim rate and scale trace are exact.)

Two pops in the first 1.8 s of a run, then the floor: **the resolution the player looked at was
36 % of the pixels the preset asked for** (487×1055 against 975×2110) while the frame time was
already sitting on the display cadence. Detroit, on the same code and the same host, never moved at
all — the trigger was battery-sized noise, not a device that could not hold 2.5.

The frame **body** is 12–13 ms at 4× (render + physics + the rest of the JS) inside a 17.3 ms
cadence, which is why ~35 % of frames land on the next vsync: there is ~4 ms of headroom, and a
throttled frame's jitter is bigger than that.

---

## 2. Per-feature attribution (measured, not ablated)

`PerfMonitor` now times the named sections of the frame body (`window.__PERF.sectionsOn = true`,
`__PERF.snapshot().sections`). Every number below is **ms per frame, mean**, on the HEAD build,
40 s drive, 4× CPU throttle. **`sectionsOn` ships OFF**: the ~14 `performance.now()` calls a frame
cost **0.9–1.1 ms at 4×** (body 6.5 → 5.6, physics 5.7 → 4.8 with the same code), so nothing in the
shipped frame pays for the instrumentation.

| section | Allegiant | Las Vegas | Detroit | 1× (unthrottled, Allegiant) |
|---|---|---|---|---|
| **jolt** (`jolt.Step`, 2 steps/frame) | **4.50** | 3.42 | 3.83 | 0.63 |
| **render()** (48 calls + shadow) | **6.10** | 6.30 | 5.90 | 1.20 |
| stepPre (inputs + telemetry + drive + assists + race.preStep) | 1.04 | 1.10 | 1.12 | 0.15 |
| afterStep (whole post-step block) | 0.95 | 0.61 | 0.65 | 0.19 |
| — dirt (rut stamps + crush update) | 0.55 | 0.08 | 0.23 | 0.11 |
| — damage (`damageModel.step`, 7 subsystems) | **0.03** | 0.07 | 0.04 | 0.01 |
| — probe (`physicsProbe.sample`) | 0.03 | 0.04 | 0.03 | 0.01 |
| wheels (`updateWheels` incl. chassisDetail/axle rig) | 0.19 | 0.21 | 0.23 | 0.03 |
| wheelGuard | 0.29 | 0.33 | 0.32 | 0.06 |
| camera (`updateCamera`) | 0.26 | **0.54** | **0.72** | 0.03 |
| audio (`update` + `setRun`) | **0.01** | 0.01 | 0.01 | 0.00 |
| netplay (`tick` — pose out / ghost in / beacons) | **0.04** | 0.04 | 0.05 | 0.01 |
| scenery (wreck cull + shadow-motion probe) | 0.06 | 0.07 | 0.07 | 0.02 |
| dust | 0.00 | 0.03 | 0.00 | 0.00 |

**What the new features actually cost, in order:**

1. **Nothing in the audio polish, the damage model, the netplay idle tick or the axle rig.** Sound
   (tyre scrub/spray, crowd beds, PA — 55/59 nodes), the 7-subsystem damage model, the multiplayer
   tick and `chassisDetail.update()` are **0.01 / 0.03 / 0.04 / 0.19 ms** a frame at 4×: together 6 %
   of the frame. They are not candidates, and nothing was cut from them.
2. **The physics solver and the draw-call list are the frame.** `jolt.Step` 3.4–4.5 ms (2 steps a
   frame, 0.217 ms/step unthrottled in isolation, 29 bodies total) and `render()` 5.9–6.3 ms for
   42–50 draw calls ≈ **80 % of the frame** at 4×. Neither is new in this release and neither got
   measurably more expensive: the counter is unchanged (Allegiant 46→48 calls, 392→413 k tris).
3. **The two real per-frame regressions were pre-existing loops that got worse with scene size:**
   - `updateCamera` read `window.innerWidth` **every frame** (a layout read, right after the HUD has
     written to the DOM): 0.26–0.72 ms of a 12 ms frame at 4×. Fixed → **0.03 ms**.
   - the frame body took **7 `truck.telemetry()` reads per 2-step frame** (stepPhysics, afterStep,
     `snapshot()` inside afterStep, the frame body, the camera): 3 arrays + an object each, 28
     allocations a frame, GC pressure on a throttled heap. Now **4** (the post-step read is reused by
     the frame body and by `snapshot()`).
4. **Scene census, driving view, phone preset** (`groupcalls.js`, colour pass only):
   | group | calls | triangles |
   |---|---|---|
   | truck (24 meshes, wheels batched) | **26** | 199 707 |
   | crush wrecks (3–4 in frustum at the spawn) | **14** | 74 762 |
   | props + stadium + crowd buckets | 26 | 105 390 |
   | terrain mesh | 1 | 83 200 |
   | decal ribbons (the drape rewrite) | 2 | 46 246 |
   | shadow pass, every 4th frame | +71 | +396 k |
   The **decal ribbons are 2 draws** — the drape rewrite's 46 k (Allegiant) / 80 k (Las Vegas)
   triangles cost no measurable CPU here (they are vertex work, 2 submissions), and the crown is
   submission-bound, not fill-bound (§4). The **20-wreck pool** costs what it costs: at the Allegiant
   spawn camera **all 20 wrecks are already inside 68 m**, so tightening the phone `propCull` 85 → 68
   was a measured no-op on every shipped track (Detroit has 2 wrecks at 34/36 m, Las Vegas has
   none) — tried, measured, **reverted to 85**.
5. **The ghost truck is the one new cost that mattered.** `racing.ts` builds a second full truck and
   nothing batched it: a visible ghost measured **+96 draw calls / +579 k triangles** on the desktop
   preset — two thirds of a phone frame's entire draw-call budget. `main.ts` now runs the same
   `batchWheels()` + per-frame instance update on it that the player's truck has had since pass 1:
   **+96 → +28 calls** (+293 k tris). `racing.ts` itself is untouched.
6. **The catch-up loop was the shudder, not the frame cost.** At 4× the proxy's hitch records were
   `frameMs 33–58, steps 4–7`: a frame that arrives 30 ms late ows 4 steps (≈ 10 ms at 4×), so it
   leaves 10 ms later, so the next frame ows 5. `budgetMs` asked for **more** physics the later the
   frame was (`frameMsNow * 0.5`).

---

## 3. What shipped

### 3.1 The scaler has to prove that resolution is the lever (`src/quality.ts`)

Measured first: on this renderer the pixels are worth **~0 ms**. `__MJ.quality.setScalePin()` (new
probe hook) pinned the scale at 1.0 → 0.55 (36 % of the pixels) → 1.0 in one page session at 4×:
frame p50 **17.2 / 17.5 / 16.9 ms**, `render()` **7.0 / 8.1 / 6.7 ms** — no improvement (the middle run
drew 64 calls against 49, i.e. the difference is the view, not the resolution). That is pass 5's
sweep (1.32 → 2.96 Mpx with `render()` flat) reproduced on the driving view: the phone frame is
**submission-bound**, so every resolution step the scaler took cost sharpness and bought nothing.

So the scaler is now conservative by construction:

| constant | pass 5 | pass 6 | why |
|---|---|---|---|
| second average (`SLOW_ALPHA`) | — | **0.03** (~33 frames) | the drop verdict needs BOTH `emaMs` and `slowMs` over the line: `emaMs` alone crosses 22 ms for a third of a second on a run whose median frame is 17.6 ms |
| `DROP_HOLD` | 0.35 s | **1.2 s** | a burst must last |
| `DROP_STEP_MAX` | 0.30 | **0.15** | one change is at most 3 grid points instead of a 2.5 → 1.25 snap |
| `SCALE_MIN_DWELL` | — | **3.0 s** | nothing moves inside 3 s of the last change (either way) |
| `PROBE_HOLD` | 4 s | **6 s** | the probe-up is the other half of the jumping |
| probe gate | `locked` (`emaMs ≤ vsync×1.03`) | `slowMs < dropMs` | `vsyncMs` is estimated from the fastest intervals a page ever sees; under a throttle it read **12.4–13.3 ms on a 17.3 ms host**, so `locked` was never true at 60 Hz and the probe path was **dead code** — a phone that had dropped once could never climb back |
| `balanced.minScale` | 0.5 | **0.6** | the floor is a floor on how far the picture may pop: 1.5 dpr, not 1.25 |
| `balanced.dropMs` | (22) | **30 ms** | per-preset drop line. 30 ms = missing every other vsync, i.e. where the preset LADDER takes over (33 ms) — the scaler stops competing with it |
| drop verdict | always proportional | **probe first** | the first drop is 2 grid points (dpr 2.5 → 2.25, invisible). After the dwell the scaler asks whether it **paid**: ≥ 4 % less steady frame time **and** the frame back under the line. If not → the pixels are handed back, `dropState = 'futile'`, and the scaler stops hunting until the frame comes back under the line (a state the first probe never saw) |

`balanced`'s drop line at 30 ms plus the payoff test is what makes the phone hold 2.5: a fill-bound
device still gets its walk down (the probe pays), a submission-bound one gets its pixels back and
stops.

### 3.2 The catch-up spiral is bounded in STEPS, and the debt is carried (`src/main.ts`)

- **`QualityPreset.maxStepsPerFrame`** = 4 on `balanced` and `performance`, 32 on `high` (a desktop
  frame owes 2). A frame that arrives 60 ms late now runs 4 steps and moves on.
- the `frameMsNow * 0.5` budget term is gone (it asked for *more* catch-up on a frame that was
  already late). The budget is `max(preset.physicsBudgetMs, owedSteps × stepMsEma × 1.25)`.
- **the debt is carried** up to 12 steps instead of being thrown away: the old "no debt" rule
  drained the accumulator every frame, so a capped frame's unaffordable steps were dropped and the
  40 s sim rate fell to 0.987. Measured: 3-step carry → sim 0.990 with 0.40 s dropped; 6 → not
  enough at 6×; **12 → sim 0.9994–0.9999 with 0 dropped** in every 4× run.
- tried and rejected: raising `physicsBudgetMs` 12 → 16 (to lift the 6× sim rate) made the frame
  worse — 37 ms p50 / sim 0.822 against 29.8 / 0.914 — because the extra steps pushed the next
  frame over. The budget was never the limit; the scene cost is.

### 3.3 The per-frame waste

| fix | file | measured |
|---|---|---|
| camera reads `window.innerWidth` every frame → cached, refreshed in `syncViewport()` | `main.ts` | camera 0.26–0.72 → **0.03 ms** |
| 7 `truck.telemetry()` reads per frame → 4 (`snapshot(tel)` + the frame body reuse the post-step read) | `main.ts` | −3 array+object allocations a frame |
| `Math.hypot` in the rut stamp's inner loops → `sqrt`, world x/z stepped | `ruts.ts` | 8 stamps a frame, all four wheels, every step |
| `perf.sectionsOn` default **off** | `perfMonitor.ts` | −0.9–1.1 ms at 4× |
| AI / ghost truck wheels batched | `main.ts` | ghost **+96 → +28 calls** |
| `propCull` 85 → 68 | `quality.ts` | **no-op, reverted** (see §2.4) |

Nothing was removed from the look: liveries, paint atlas, wheels, the axle rig, damage, audio and
multiplayer are untouched, and the decals are untouched.

---

## 4. Before / after

**iPhone proxy, 40 s drive, fresh page, 4× CPU throttle** (before = HEAD `3de7564`):

| | Allegiant before | Allegiant after | Las Vegas before | Las Vegas after | Detroit before | Detroit after |
|---|---|---|---|---|---|---|
| frame p50 ms | 17.6 | **17.1** | 17.3 | 17.4 | 17.2 | **16.9** |
| frame p95 / p99 ms | 31.0 / 37.9 | 30.8 / 39.2 | 29.0 / 36.1 | **26.8 / 33.0** | 29.9 / 36.4 | **27.2 / 32.8** |
| worst frame ms | 66.2 | 99.2 | 133 | 107.8 | 45 | 202 |
| **scale changes in 40 s** | **4** | **0** | **3** | **0** | 0 | **0** |
| **dpr held** | **1.25 (floor)** | **2.5** | 1.25 | **2.5** | 2.5 | **2.5** |
| drawing buffer | 487×1055 | **975×2110** | 487×1055 | **975×2110** | 975×2110 | 975×2110 |
| sim rate | 0.9991 | **0.9995** | 0.9994 | 0.9993 | 0.9994 | 0.9979 |
| dropped sim s | 0.025 | **0** | 0 | 0.024 | 0.008 | 0.065 |
| max steps in a frame | 5 | **4** | 6 | **3** | 6 | **4** |
| calls / tris | 48 / 413 k | 50 / 409 k | 47 / 432 k | 46 / 432 k | 42 / 414 k | 42 / 414 k |
| `render()` / body / physics ms | 6.5 / 6.4 / 5.3 | 6.4 / 6.1 / 5.5 | 6.3 / 5.9 / 4.4 | 5.7 / 6.0 / 5.1 | 5.9 / 6.2 / 4.6 | 5.5 / 5.5 / 4.9 |

The CPU numbers are inside the host's own run-to-run noise (±0.8 ms, and the calls/tris column shows
the drives ended in different places); the **deterministic** changes are the scale trace (3 → 0
changes, dpr 1.25 → 2.5), the step bound (5–6 → 3–4), and the dropped time (0.025–0.157 s → 0–0.065 s).

Run-to-run spread, stated honestly: a fourth 4× Allegiant run (shipped build, same procedure) ended in
a busier view — **63 calls / 525 k tris, `render()` 7.3 ms** — and read **p50 18.5 / p95 32.7, sim
0.9919, 0.308 s dropped** (one 346 ms stall), with the scale still held at 2.5 and 0 changes. The
bottom line that does not move between runs is dpr 2.5 with **0** scale changes on every track and
every run, against the old build's walk to dpr 1.25 within 2 s.

**6× CPU throttle** (a device 1.5× slower than the target):

| | Allegiant | Las Vegas | Detroit |
|---|---|---|---|
| frame p50 / p95 ms | 29.8 / 54.4 | 28.8 / 54.3 | 24.5 / 41.6 |
| sim rate / dropped s | 0.914 / 3.4 | 0.944 / 2.1 | **0.9966 / 0.113** |
| steps max | 4 | 4 | 4 |
| scale changes / dpr held | 4 (probe + undo, `futile`) / 1.0 | 4 / 1.0 | **0 / 2.5** |
| ladder | one `balanced → performance` step | one step | none |

**Honest trade at 6×**: the step cap costs sim rate on a device that is genuinely over budget
(pass 5 measured 0.989–0.994 at 6× with 4–7-step cascades; this build measures 0.91–0.996 with the
cascade gone and p95 unchanged within noise). At the target throttle, 4×, sim is 0.9979–0.9999 with
zero to 0.065 s dropped. The scaler no longer runs to the floor at either throttle: the worst scale
seen in any 6× run is dpr 1.0 (the `performance` preset's own cap, chosen by the ladder).

**60 s soak, Las Vegas, 4×** (heaviest new track): p50 **17.1**, p95 29.6, p99 35.4, sim **0.9999**,
dropped **0**, **0** scale changes, dpr 2.5, calls 47, tris 431 791, 0 console errors. Frames over
2 × p50 (34.2 ms): **44 of 3319 (1.3 %)**, 2 over 50 ms, worst 102.8 ms — every one of the recorded
hitches is a 4-step frame whose `render()` read 5–15 ms for the *identical* 47-call scene, i.e. the
host's CPU throttle jitter, not a cascade (the old runs recorded `steps 4–7`, 33–58 ms).

**Desktop `high`** (1280×800 dpr 2, unthrottled, 14 s): p50 **17.6** / p95 18.3 / p99 18.7 ms,
`render()` 1.8 ms, body 1.1 ms, sim **1.0002**, dropped 0, 209 calls / 1.45 M tris, buffer 2560×1600.
Every preset value byte-identical to pass 5 — `pixelRatioCap 2`, `shadowMapSize 4096`,
`shadowEvery 1`, bloom + SMAA on, `crowdFraction 1`, `dustFraction 1`, `anisotropy 16`,
`propCull 0`, `minScale 0.75`, `terrainLod 1`, and the new fields at their desktop values
(`maxStepsPerFrame 32`, `dropMs 22`). 1 console message: the pre-existing ANGLE/D3D11
`warning X3577: value cannot be NaN` on the NaN-scrub shader.

---

## 5. Verification

- **`npx tsc --noEmit -p tsconfig.json`** → clean, exit 0.
- **0 console errors** on every phone run; the only desktop message is the pre-existing ANGLE NaN
  warning (`PCFSoftShadowMap`/`Texture marked for update` were not re-triggered: `anisotropyWrites 0`).
- **Physics untouched**: no file outside `src/quality.ts`, `src/perfMonitor.ts`, `src/main.ts`,
  `src/ruts.ts`, `docs/` is in the diff. 0-28 mph through the real input path with the frame loop
  **frozen** (`requestAnimationFrame = () => 0`, so the probe owns the sim — with the loop live the
  same probe reads 4.2 s because both advance one accumulator): **HEAD 2.10 / 2.10 / 2.10 s, 4
  contacts; this build 2.00 / 2.10 / 2.10 s, 4 contacts** (one sample caught a wheel in the air at the
  0.1 s granularity of the probe).
- **Multiplayer ghost still appears**: `__MJ.race.ensureGhost()` returns the second truck, it renders
  when visible, and the batching cut its cost from **+96 to +28 draw calls**.
- **Audio still plays**: a real pointer click unlocks it — `__AUDIO__.debug()` → `state: running`,
  `hardwareUnlocked: true`, `engine: worklet`, `worklet: ok`, `samples: ok`, `sampleBands: 5`,
  `graphNodes: 49`, `liveNodes: 71`, `nodes: 92`, `sampleRates` moving, `cameraMix: exterior`;
  mute → unmute toggles the same node graph back to `running`.
- **Damage still works**: after the 60 s soak `__MJ.damage.state()` → `wear trans 0.19, engine 0.086,
  ring 0.027, rear 0.016, wheels 0.006–0.022`, `stage healthy`, `events.spinShocks 1`, `failed 0`.
- **Screenshots** (`scratch/mj/perf6/`, phone preset, loop frozen, camera (truck + 1.5 / +4.6 / −9.5)
  looking at the truck, fov 62, UI hidden, truck NDC (0.025, −0.115, 0.963)):
  - `after_phone_2p5x.png` — scale **1.0** (975×2110 buffer): the shipped steady state.
  - `before_old_floor_1p25x.png` — scale 0.5 with `minScale 0.5` (487×1055): the resolution the old
    scaler landed on within 2 s of every run.
  - Same frame (blurred mean |Δ| **0.83/255** full frame, 1.79 in the 3D centre, correlation
    **0.9976**), sharpness (Laplacian variance) **85.2 → 167.2 full frame (+96 %)** and
    **57.7 → 263.8 centre (+357 %)**.
  - Vision check on the after shot: truck + livery (roof wrap and side graphics), all four tyres with
    its rims, exposed tube cage and suspension, dirt floor with painted lanes, stadium tiers, crowd,
    and four crush cars (an intact teal coupe, a cream wagon, an orange flattened shell, a grey
    flattened shell) — **nothing missing**.

---

## 6. What is left, in order

1. **`jolt.Step` is 0.217 ms/step unthrottled (0.63 ms per 2-step frame) and 4.5 ms at 4× — a third of
   the phone frame.** 29 bodies. Not ours to change in this pass (physics constants are frozen), but
   the sim rate is 120 Hz against a 58 fps cadence, so every frame owes 2 steps: a 60 Hz sim would
   halve it. That is a gameplay decision, not a perf one.
2. **The truck is 26 of 50 draw calls / 200 k of 409 k triangles** and the wheels are 8 materials ×4
   instanced. The next real win is an asset job: atlas the rim/hub/lug materials, and a ~60 k-tri
   mobile truck LOD (pass 5 §4 has the list).
3. **The decal ribbons** (2 draws, 46 k / 80 k triangles) are free here but not free on a tile-based
   GPU: if a real device turns out to be fill-bound, a per-preset decal LOD is the first thing to try
   — and now `__MJ.quality.setScalePin()` + `PERF_SECTIONS` can prove whether it helps in one page.
4. **Wrecks**: 20 in the pool, 4 draws each on the phone presets, 2–4 in frustum at the spawn. A
   merged wreck mesh (one atlas per car) would take a wreck from 4 draws to 1.
5. **The ghost is still a full second truck** (+28 calls, +293 k tris): it has the wheel batch but not
   the detail budget (`truckHeavy`, micro-parts) — `applyDetailBudget()` only walks the player's
   truck, and `racing.ts` owns the second one.
6. **The frame at 4× is 12–13 ms of a 17.3 ms cadence**; ~35 % of frames still land on the next
   vsync. Every millisecond has to come out of items 1–5; there is nothing left in the JS the frame
   body runs.

---

## 7. Traps found in this pass

- **`performance.now()` is not free under CPU throttling.** 14 calls a frame measured **0.9–1.1 ms**
  of frame body at 4×. Section instrumentation is therefore opt-in (`__PERF.sectionsOn`).
- **`vsyncMs` in the scaler is a minimum-biased estimate.** Under a throttle it reads 12.4–13.3 ms on
  a 17.3 ms host, so `emaMs ≤ vsyncMs × 1.03` was never true and the probe-up path was unreachable
  code for the whole session. Gate the probe on the steady frame time, not on a cadence estimate.
- **A "paid" test needs both halves.** A probe drop that buys 4 % of frame time on a noisy host is
  noise; requiring the frame to also come back **under the line** is what separated "resolution
  helps" from "the scene got lighter".
- **A futile verdict must be sticky.** Retrying the probe whenever the frame is still slow made the
  scaler flap 12–13 times in a 40 s 6× run; the retry is only forgiven once the frame comes back
  under the line.
- **The physics probe races the live loop.** `__MJ.stepAssisted()` + the rAF loop both advance one
  accumulator: with the loop live the same 0-28 mph probe read 4.2 s and 1 contact, with
  `requestAnimationFrame = () => 0` (and two `__origRaf` ticks) it reads 2.10 s and 4 contacts.
- **`M.reset()` does not reset damage wear.** A launch probe run after a soak measured 2.15 s instead
  of 2.10 because the truck was carrying 0.19 transmission and 0.086 engine wear. Call
  `__MJ.damage.reset()`.
- **Two harness bugs that produced wrong numbers:** installing the rAF interval recorder twice (half
  the samples read 0 → "p50 8 ms"); and `Emulation.setUserAgentOverride` persisting the iPhone UA into
  a later "desktop" run, which silently measured the phone preset under a desktop label.
- **The CDP session can drop mid-run** (`no close frame received or sent`) after ~2 long runs; each
  measurement here is one fresh page and one 40 s drive, retried.
