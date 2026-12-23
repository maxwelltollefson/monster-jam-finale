# Performance pass 7 — the low-end Android tablet path

Proxy (the **harsh** profile the whole pass is measured on, the same one
`docs/reports/lowend` used): **1280×800, dpr 2, `Emulation.setDeviceMetricsOverride` mobile:true,
Android 13 SM-X200 (Galaxy Tab A8) UA**, CDP `Emulation.setCPUThrottlingRate` **8× and 10×**, one
**fresh page per run**, a **40 s** scripted drive (`__MJ.press('w')`, 0.90 s on / 0.25 s off duty
cycle + sine steering), tracks **allegiant2026** and **las-vegas-fs-mania**. Frame sections
(`__PERF.sectionsOn`) are off for every headline run and on for the two attribution runs.
Non-regression proxies: **iPhone** = 390×844 dpr 3, iPhone UA, 4× (0.75/0.25 duty, as pass 6) and
**desktop** = 1280×800 dpr 2, `high`, unthrottled, 16 s. Host: RTX 2060 SUPER / ANGLE D3D11,
17.0–17.3 ms rAF floor. Harness + every raw JSON: `scratch/mj/lowend/` (`hl.py`, `runner.py`,
`mj.py`, `p7_*.json`, `p7_summary.json`, `p7_*.png`). HEAD at the start: `283a0ac`.

---

## 1. What was wrong, in the report's own numbers

At 8× the tablet profile read **p50 41–97 ms, sim rate 0.30–0.68×, 10–29 s of a 40 s run never
simulated**. The frame was **CPU-submission bound**: `render()` 18–23 ms (49–54 %) + `jolt` 9–13.7 ms
(27–29 %) = 76–81 % of the frame's JS, while the device-class pick (`performance`) was already the
bottom rung (`ladder.changes = 0`), and the only thing that moved mid-run was the dynamic-resolution
scaler probing 1.0 → 0.9 → 1.0 (`dropState: futile`, 2 changes, 0 ms bought — a visible pop for
nothing).

This pass took the report's own top-3 and added the player-facing control that makes any of it
reachable:

| # | lever | where |
|---|---|---|
| 1 | **60 Hz physics step** on `performance`/Low, with every per-step constant in the vehicle model dt-scaled | `src/quality.ts` (`stepHz`), `src/main.ts` (`fixedDt`, `syncStepRate`), `src/truck.ts` (`setTruckStepDt`) |
| 2 | **wreck line-up welded to one mesh per wreck** (vertex colours, no new asset), shadow cadence verified at 1/4 | `src/crush.ts` (`mergeWreck`), `src/crushModels.ts` (exports `isGlassMaterial`) |
| 3 | **truck detail budget rung 2** (bolts, lens, lights, lexan, engine, reservoirs, links, shafts) + **the hub material weld** (the "rim/hub atlas" turned out not to need an atlas) | `src/main.ts` (`sceneOpt.truckFine`), `src/truckMerge.ts` (`batchWheels` weld classes) |
| 4 | **the futile resolution probe deleted** on `performance` (`scaleProbe: false`) | `src/quality.ts` |
| 5 | **GRAPHICS setting** — Auto / Low / Medium / High, persisted, forces the preset, overrides the device class and the ladder ceiling, shows the active preset | `src/quality.ts`, `src/tuningUi.ts` (SETTINGS block), `src/main.ts` |

---

## 2. The 60 Hz simulation (`stepHz`) — and the dt-scaling that keeps the truck the same

### 2.1 Why the step rate is the lever

The sim is one Jolt step per `FIXED_DT` = 1/120 s, so a 60 Hz frame owes **2** steps and a late
frame owes 3, 4, 5… `maxStepsPerFrame` is 4 on the phone/tablet presets, and at 8× the measured
`steps/frame` was **3.85–3.90 with the cap binding on 84–94 % of frames**: however late the frame
arrived, the sim advanced 4 × 1/120 = **33 ms of game time**, which is exactly why the sim ran at
0.40× real speed. One 1/60 s step is the *same* sim time as two 1/120 s steps, so the same 4-step
cap now covers a **67 ms** frame instead of a 33 ms one, and the step cap stops being the thing that
sets the game's speed.

`QualityPreset.stepHz` is 120 on `high`/`balanced` and **60 on `performance`** (Low). `main.ts`
derives `fixedDt` from it in `syncStepRate()` (called from `applyDetailBudget()`, i.e. on boot and on
every preset change) and hands the same number to the vehicle model through
`setTruckStepDt()` in `src/truck.ts`.

### 2.2 Everything that is per-STEP rather than per-SECOND

`src/truck.ts` (`SUSP_STEP_DT` is now a module-level `let`, set by `setTruckStepDt`):

- the four suspension filter coefficients (`ALPHA_LEN`, `ALPHA_VEL`, `ALPHA_C_IN`, `ALPHA_C_OUT`) —
  recomputed from the live step on the first step after a change (`syncFilterAlphas`);
- the damper's shaft speed `(prevFiltLen − filtLen) / SUSP_STEP_DT`;
- the rev limiter's fuel-cut timer, the stall spin-down, the converter's rise/decay exponents, the
  crank ODE `I dω/dt = T_engine − T_pump`, the neutral overrun;
- **the throttle lead** — `THROTTLE_LEAD` was a *per-step* multiplier on the pedal's rise, so a
  1/60 s step got twice the rise for the same pedal speed (a 0.38 lead against the authored 0.19).
  **Found while verifying** (the 60 Hz launch was 13 % quicker than 120 Hz) and now normalised to a
  rate: `(THROTTLE_LEAD / 120) × rise-per-second`, which is bit-identical at 120 Hz.

`src/main.ts`:

- the accumulator loop, the interpolation alpha, `owedSteps` — all against `fixedDt`;
- **`CARRY_STEPS` became `CARRY_TIME_S`** (12 × 1/120 = 0.1 s): at 60 Hz a 12-*step* carry would
  have handed the next frame 200 ms of debt instead of 100 ms;
- the rut stamp's `dig` is scaled by `fixedDt / (1/120)` so the furrow is the same depth per second;
- the dust roost emits `puffPerWheel` puffs per contacting tyre per step (2 at 60 Hz), so the
  density per second is unchanged.

`src/damage.ts` needed **no** change: every wear term is `rate × dt`, every timer is dt-decremented,
every event is edge- or cooldown-gated **in seconds** (`gap[i] = cooldown`), and `damageSnap.dt`
already carries the live step (its own fallback `1/120` is only for a synthetic input).

### 2.3 Does 60 Hz change the truck? Measured, 120 Hz vs 60 Hz, same page, same world

The probe freezes rAF (`requestAnimationFrame = () => 0`) and drives through `__MJ.stepAssisted`
(the real input path) or `__MJ.stepSim` (a fixed pedal), switching only the GRAPHICS level so the
step rate is the single variable.

| test | 120 Hz (`balanced`) | 60 Hz (`performance`) | delta |
|---|---|---|---|
| 0-28 mph, WOT through the real input path (page A) | **1.817 s** | **1.900 s** | +4.6 % |
| 0-28 mph, same, page B (fresh boot, different wreck settle) | 1.967 s | 2.050 s | +4.2 % |
| pass-6 120 Hz reference (`__MJ.stepAssisted`, 4 contacts) | 2.00–2.10 s | — | — |
| fixed pedal 1.0, 3.0 s from rest (`stepSim`): speed / distance | 25.37 mph / 27.03 m | 25.78 mph / 25.81 m | +1.6 % / −4.5 % |
| …rpm at 3 s | 6975 | 6878 | −1.4 % |
| …1 s of full brake after that | **5.6 mph** | **5.6 mph** | 0 |
| limiter cuts over the same 6 s | 9 | 9 | 0 |
| over-rev time counted (`events.overrevS`) | 1.358 s | 1.200 s | −12 % (rpm path) |
| 2 m drop: first contact / min suspension | 0.617 s / 7.19 in | 0.583 s / 6.72 in | −34 ms / −6.5 % |
| 4 m drop: first contact / min suspension | 0.892 s / 7.31 in | 0.867 s / 6.75 in | −25 ms / −7.7 % |
| 2 m and 4 m drops: landed upright (`upY`) | 0.996 / 1.000 | 1.000 / 1.000 | both upright |
| damage, same fixed 6 s input: wear trans / engine | 0.0235 / 0.0156 | 0.0268 / 0.0152 | within run noise, `failed 0` |

**Verdict: the truck is the same truck, within 2–5 %** on the linear metrics and **identical** on
the brake test and the limiter-cut count. The two honest caveats:

- the *peak* suspension compression reads 6–7 % shallower at 60 Hz, which is at least partly a
  sampling artefact (the peak is sampled half as often) and at most a real 1/60 s integration
  difference on a fast impact. Both drop heights land upright with the same ride height after.
- A 6 s drive **diverges** from the 120 Hz run (measured: `maxAir` 0.69 s vs 1.02 s, damage wear
  `rear` 0 vs 0.114) because the truck reaches a ramp lip a few cm apart and the two runs then hit
  different things (`cornerHits` 2 vs 0, `tailDowns` 2 vs 0). That is chaotic sensitivity, not a
  rate-dependent bug — the pure-launch metric moves ±15 % between *page loads at the same rate*, so
  only the fixed-input rows above are quotable.

Trade taken: 60 Hz on the Low preset only. `balanced` (the iPhone) and `high` (desktop) keep 120 Hz
so their measured numbers are untouched; the fix is one field per preset if a device needs it there.

---

## 3. The crush wrecks: one welded mesh per wreck (and the crush still works)

A converted wreck is 4 meshes in the colour pass (paint, black_parts, chrome, glass) and 4 more in
the depth pass; the 20-wreck Allegiant line-up cost **75 colour-pass draws** with the micro-parts
already hidden. **Measured on every wreck material in the shipped pack: none of them carry a
texture** — they are `MeshStandardMaterial` differing only in `color` (plus metalness/roughness),
all opaque, all `DoubleSide`. So no atlas is needed: **one mesh with vertex colours is the same
picture**.

`mergeWreck()` (`src/crush.ts`, on for `detailLod ≥ 2`, decided when the wreck is built) bakes
every non-glass, non-transparent mesh under `inner` into one `BufferGeometry` (position, normal,
UV, `color` = the source material's base colour) and draws it with one shared vertex-coloured
material. Glass is left alone because the crusher fades and shatters it
(`isGlassMaterial`, now exported from `src/crushModels.ts`).

| | before (LOD 1 budget, bits hidden) | after (LOD 2, merged) |
|---|---|---|
| 20 wrecks, colour-pass draws | **75** | **24** |
| per-wreck draws | 4,1,4,1,4,1,3,1,3,1,3,1,6,8,6,8,5,1,6,8 | 2,1,2,1,1,1,1,1,1,1,1,1,2,1,2,1,1,1,2,1 |
| wrecks actually merged | — | **14 of 20** (6 are single-material FPSCrushPack bodies: nothing to merge) |

**The crush is intact** (probe: place the truck 14 m short of wreck 0, 4 s of full throttle):
`crush` 0 → **0.556**, `deformed` (the vertex warp baked into the merged geometry) 0 → **0.556**,
the wreck moved **2.87 m**, `cars.audit()` → `updateErrors 0`, `badVerts 0`, `badRest 0`,
`frameErrors 0`. The deformer reads every mesh under `inner` and rewrites `position`/`normal` in
place, so one bigger part is one bigger job with the same vertices and the same warp.

---

## 4. The truck: detail rung 2 and the hub weld

### 4.1 The hub "atlas" question, answered with a signature comparison

Asked for: "a rim/hub material atlas if the materials can be welded host-side at load (report if
not)". **No atlas was needed.** A full material-signature comparison at runtime (every property,
textures by object identity) shows the 8 wheel materials are only **3 distinct GPU states**:

- `BM_CutFirestoneTire` (its own maps) — 1
- `BM_AOPBeadlockedRim10L_Hardware` / `_Barrel` / `_BeadRing` — **identical signature** (same four
  texture objects, metalness 1, roughness 1, DoubleSide) → 1
- `BM_Gen1RockwellSpindle12Lug` / `_Chrome` / `_Carrier` / `_Metallic` — **identical** → 1

`batchWheels()` now groups hub meshes by that signature instead of by material identity and merges
the class's geometries (`mergeGeometries`) before instancing: **8 instanced draws → 3** on every
preset, pixel-identical (the materials *are* the same state), and the 5-draw saving is per pass, so
also in the depth pass.

Two traps this created, both fixed:
- the class is named after the *first* material, so the name-based detail budget hid the whole rim
  or the whole hub (`userData.weldParts` + `budgetOwned()` now refuse to collect a weld class);
- the detail budget must run **before** `batchWheels` or a part the preset wanted hidden gets
  welded into the hub's single draw (measured: hub class 28 878 tris × 4 = **115 512** instead of
  5 454 × 4 = **21 816**).

### 4.2 The Low detail budget (`sceneOpt.truckFine`, `detailLod 2`)

Hidden in the colour pass **and** the depth pass (so the saving is double): `BM_Bolts#merged`
6 630 tris, `..._Lens_R#merged` 4 336, `..._Lights_R#merged` 384, `LexanPanel_1/2` 764 + 112,
`chassis-engine` 212, `chassis-reservoirs` 200×4, `chassis-links` 112×4, `chassis-shafts` 16×4 —
plus pass 4/6's rung-1 set (the 94 k-triangle 12-lug set, the nitrous bottle, the sub-7 cm parts,
the small/cage casters).

| truck, colour pass | `high` (LOD 0) | Low (LOD 2, after) |
|---|---|---|
| meshes / draw calls | **26** | **11** |
| triangles (instances counted) | **287 943** | **182 857** |
| casters (depth pass) | — | **6** draws / 164 241 tris |

What stays: body and livery, fibreglass liner, tube frame, chrome, black parts, mounts, the
chassisDetail cage (still per-frame), the tyre, the rim barrel + beadlock ring + lug hardware, the
spindle + hub chrome + carrier. The truck is still the truck — screenshots `p7_low_truck.png`,
`p7_low_wheel34.png`, `p7_low_driving.png`: four tyres with metal rims on their axles, the livery
and the skull wrap, the tube cage and the shocks; **nothing missing that was not deliberately
hidden** (no headlight lenses, no lexan panes, no bolts — all three are the hidden set).

---

## 5. The scaler probe is gone on `performance`

`QualityPreset.scaleProbe` = **false** on `performance`. The scaler's drop-probe and everything
behind it are skipped: measured this pass on the harsh profile, **`scale_changes` 0** (was **2** —
1.0 → 0.9 → 1.0, two pops and a restore, `dropState` `probing → futile`), the picture stays at
1280×800 for the whole run, and `dropState` never leaves `idle`. On `balanced`/`high` the probe is
unchanged (the phone run still reads 0 scale changes because it never crosses its 30 ms line).

---

## 6. The GRAPHICS setting (SETTINGS panel, persisted)

`Auto / Low / Medium / High` in the same SETTINGS block as MECHANICAL DAMAGE
(`src/tuningUi.ts`), stored in `localStorage['mj-graphics-v1']`, applied by
`src/quality.ts` + `src/main.ts`.

**Precedence**: `?q=` (an explicit URL request, what the probes use) > the GRAPHICS setting > the
device class. The ladder still runs *above* the setting: the choice becomes the ladder's **ceiling**,
so a player who forced High on a tablet can still be stepped down, and a player who forced Low can
never be promoted out of it (Low is the bottom rung — the ladder is fully pinned).

| setting | preset | pixelRatioCap | step rate | shadow cadence | detail rung | ladder ceiling |
|---|---|---|---|---|---|---|
| **Auto** | device class (`desktop`→high, `iphone`→balanced, `mobile`→performance) | as preset | as preset | as preset | as preset | device class's own |
| **Low** | `performance` | 1 | **60 Hz** | 1/4 | 2 | `performance` |
| **Medium** | `balanced` | 2.5 | 120 Hz | 1/4 | 1 | `balanced` |
| **High** | `high` | 2 | 120 Hz | 1/1 | 0 | `high` |

Verified live (`__MJ.graphics()` after each `setGraphics`, then after reloads):

```
boot(auto)                 performance  cap 1   60Hz shadowEvery 4 shadow 512   bloom - smaa -  buf 1280x800
setGraphics(low)           performance  cap 1   60Hz shadowEvery 4 detailLod 2 ceiling performance
setGraphics(medium)        balanced     cap 2.5 120Hz shadowEvery 4 detailLod 1 ceiling balanced  buf 2560x1600
setGraphics(high)          high         cap 2   120Hz shadowEvery 1 detailLod 0 ceiling high      bloom+smaa on, shadow 4096
setGraphics(auto)          performance  cap 1   60Hz (device default again)
tablet  + stored 'medium'  -> balanced  (cap 2.5, 120 Hz)
desktop + stored 'medium'  -> balanced  (the setting overrides the device class: desktop default is high)
tablet  + stored 'auto'    -> performance      desktop + stored 'auto' -> high
?q=high with stored 'low'  -> high, userForced true, stored stays 'low'
```

The panel row (screenshot `p7_settings_graphics.png`): four buttons with the live one highlighted
and a line under them — **"Active preset: performance — max 1x pixels · 60 Hz physics ·
shadows 1/4"** — refreshed from `featureState()` every 750 ms while the panel is open, so a ladder
step is visible. `window.__TUNING_UI.setGraphics / graphics / graphicsNow` and
`__MJ.setGraphics / graphics()` are the probe hooks.

---

## 7. Before / after on the harsh profile

### 7.1 Headline (fresh page, 40 s drive, sections off)

| | 8× Allegiant before | 8× Allegiant **after** | 10× Allegiant before | 10× Allegiant **after** | 8× Las Vegas before | 8× Las Vegas **after** |
|---|---|---|---|---|---|---|
| frame p50 ms | 47.7 | **39.1** | 79.0 | **62.1** | 35.0 | **30.8** |
| fps @p50 | 21.0 | **25.6** | 12.7 | **16.1** | 28.6 | **32.5** |
| frame p95 / p99 / worst ms | 94.4 / 114.5 / 158.7 | **85.2** / 127.4 / 677 | 137.3 / 169.3 / 280.1 | **123.1** / 182.5 / 282.1 | 59.8 / 72.0 / 182.7 | 75.3 / 107.7 / 297.7 |
| frames > 33 ms / > 50 ms | 99.7 % / 44.0 % | **64.6 %** / 28.9 % | 99.4 % / 89.9 % | 99.7 % / **81.2 %** | 59.5 % / 12.8 % | **43.6 %** / 17.4 % |
| **sim rate** | **0.5899** | **0.9587** | **0.3758** | **0.8698** | **0.8497** | **0.9830** |
| **dropped sim s (of 40)** | **16.36** | **1.43** | **24.98** | **5.09** | **5.88** | **0.57** |
| steps/frame mean | 3.86 (of 1/120) | **2.59 (of 1/60)** | 3.81 | 3.65 | 3.88 | 2.20 |
| frames at the 4-step cap | 90 % | **28 %** | 89 % | 74 % | 94 % | **17 %** |
| body / render / physics p50 ms | 15.2 / 17.7 / 13.1 | **10.0 / 12.5 / 7.9** | 21.5 / 42.1 / 17.8 | 22.0 / **20.3** / 18.7 | 9.7 / 14.8 / 7.9 | **8.5 / 13.0 / 6.1** |
| draw calls p50 (p95) | 47 (65) | **32 (43)** | 136 (223) | **44 (85)** | 50 (78) | **38 (69)** |
| triangles p50 | 327 181 | 310 499 | 696 628 | **478 376** | 362 549 | 353 455 |
| scale changes / `dropState` | 2 / probing→futile | **0 / idle** | 2 / probing→futile | **0 / idle** | 2 | **0** |
| preset · cap · step · dpr | performance · 1 · 120 Hz · 1 | performance · 1 · **60 Hz** · 1 | performance · 1 · 120 Hz | performance · 1 · **60 Hz** | performance · 1 · 120 Hz | performance · 1 · **60 Hz** |
| buffer | 1280×800 | 1280×800 | 1280×800 | 1280×800 | 1280×800 | 1280×800 |
| max air time / top speed | 0.58 s / 41.4 mph | **1.18 s** / 32.2 mph | 2.33 s / 31.8 mph | 0.07 s / **51.6 mph** | 2.17 s / 41.7 mph | 2.97 s / 33.2 mph |
| console errors / frame errors | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

Read that as: **the game now runs at 0.87–0.98× real time instead of 0.38–0.85×**, and the frame
that carries it is 4.7–17 ms faster than the one that was dropping the sim. `dropped sim` fell from
16–25 s to 1.4–5.1 s per 40 s. The `10×` frame is still 62 ms (16 fps) — see §10.

Two columns need a caveat: the 8× **worst** frame after is 677 ms and the 8× Las Vegas **p95** is
worse (75.3 vs 59.8) — both are the host (see §7.3). The truck's top speed and air time differ
between rows because the scripted drive is time-based and the runs reach different parts of the
field: the 10× before-run drops 25 s of sim and never gets past 31.8 mph, while the 10× after-run
finally reaches **51.6 mph** — the sim keeping up is exactly what lets the truck accelerate for
longer.

### 7.2 Where the frame went (`__PERF` sections, ms per frame, mean, 8× Allegiant, sections ON)

| section | before | after |
|---|---|---|
| **jolt** (`jolt.Step`) | **7.50** | **5.30** |
| stepPre (inputs + telemetry + drive + assists) | 2.47 | 2.18 |
| afterStep (post-step block) | 3.25 | **2.32** |
| — dirt (rut stamps) | 2.06 | 1.42 |
| — damage | 0.07 | 0.08 |
| — probe | 0.07 | 0.11 |
| wheels (`updateWheels` + chassisDetail) | 0.42 | 0.44 |
| wheelGuard | 0.58 | 0.70 |
| camera / netplay / scenery / syncWheels / audio / dust | 0.08 / 0.10 / 0.20 / 0.08 / 0.02 / 0.01 | 0.13 / 0.12 / 0.24 / 0.10 / 0.02 / 0.01 |
| **sections total** | **14.0** | **13.4** |
| sim advanced per frame | 32.3 ms (3.88 × 1/120) | **43.8 ms (2.63 × 1/60)** |
| **JS per second of sim** | **433 ms** | **306 ms (−29 %)** |

`render()` is timed outside the body: **17.7 → 12.5 ms p50** at 8× (16.0 → 12.3 with sections on),
**42.1 → 20.3 ms** at 10×. That is the truck/wreck work of §3–§4 plus the branch that now advances
more sim per frame.

### 7.3 Hitches

The character is unchanged — the 2–3× p50 frames are still 4-step frames — and the 200–677 ms
outliers are the **host's** throttle/GC stalls (the 677 ms frame at 8× carried a 39 ms body + a
24 ms render; the interval is not the game's).

Frames over **2× p50** went **up** in the new runs, and that is arithmetic rather than a regression:
8× Allegiant 4.5 % → **7.0 %**, 10× Allegiant 1.5 % → 4.3 %, 8× Las Vegas 1.4 % → 9.5 %. The p50
dropped 18–32 % while the tail did not move (it is the host stall), so a fixed "2× p50" line now
catches more frames. The absolute distribution is the honest column: frames over **33 ms** at
8× Allegiant 99.7 % → **64.6 %**, over 50 ms 44.0 % → **28.9 %**; 8× Las Vegas over 33 ms
59.5 % → **43.6 %**.

---

## 8. Not regressed: the phone preset and desktop `high`

**iPhone proxy, 40 s, 4× CPU throttle, fresh page, 0.75/0.25 duty** (three after-runs; the "before"
column is pass 6's shipped numbers on the same host and profile):

| | Allegiant pass 6 | after r1 | after r2 | after r3 |
|---|---|---|---|---|
| frame p50 ms | 17.1 | 18.5 | 17.7 | **17.3** |
| frame p95 / p99 | 30.8 / 39.2 | 34.3 / 44.8 | 29.8 / 37.0 | **29.1 / 35.2** |
| sim rate / dropped s | 0.9995 / 0 | 0.9993 / 0 | 0.9981 / 0.066 | **0.9998 / 0** |
| scale changes / dpr held | 0 / 2.5 | 0 / 2.5 | 0 / 2.5 | 0 / 2.5 |
| draw calls | 50 | 42 | 43 | 44 |
| triangles | 409 k | 391 k | 396 k | 399 k |
| `render()` / body / physics ms | 6.4 / 6.1 / 5.5 | 6.8 / 6.7 / 5.8 | 6.1 / 4.6 / 3.8 | 6.4 / 5.2 / 4.3 |
| steps mean (of 1/120) / max | — / 4 | 2.41 / 4 | 2.25 / 4 | 2.19 / 4 |

The band is the same (17.3–18.5 against 17.1 ± 0.8 run-to-run on this host) with **6–8 fewer draw
calls** — the hub weld and the wheel-batch reorder apply to every preset. The phone's step rate,
detail rung, shadow cadence and pixel-ratio cap are all **unchanged** (120 Hz, 1, 1/4, 2.5).

**Desktop `high`** (1280×800 dpr 2, unthrottled, 16 s): p50 **17.6** / p95 18.5 / p99 19.1 ms,
`render()` 1.4 ms, body 1.0 ms, physics 0.8 ms, sim **0.9974**, dropped 0.049 s, calls 70 p50
(207 p95 = the every-frame shadow pass), tris 680 k p50, buffer 2560×1600, dpr 2, steps mean 2.15
(max 3), 1 console message (the pre-existing ANGLE/D3D11 `X3577: value cannot be NaN`). Every
preset field at its pass-6 value: `pixelRatioCap 2`, `shadowMapSize 4096`, `shadowEvery 1`,
`detailLod 0`, bloom + SMAA on, `crowdFraction 1`, `propCull 0`, `steps 32`, `stepHz 120`. The p50
is the host's own vsync floor (17.0–17.3 ms) exactly as pass 6 measured.

---

## 9. Verification

- **`npx tsc --noEmit -p tsconfig.json`** → clean, exit 0.
- **0 console errors** and **0 frame errors** on all 9 tablet runs, all 3 phone runs and the desktop
  run (`__MJ.frameErrors` 0, `cameraResets` 0, `safetySnaps` 0 everywhere).
- **Physics A/B**: §2.3 — 0-28 mph 1.817 s (120 Hz) vs 1.900 s (60 Hz), brake identical (5.6 vs
  5.6 mph), limiter cuts identical (9 vs 9), drops land upright at both heights, damage `failed 0`.
- **Crush**: §3 — `crush`/`deformed` 0 → 0.556, wreck moved 2.87 m, `audit()` errors 0.
- **The sim really is at 60 Hz on Low**: `__MJ.stepHz` 60, `fixedDt` 0.016667, `steps/frame` mean
  2.2–2.6 (of 1/60) and `steps`, `simTime` advance at wall-clock rate (sim rate 0.87–0.98).
- **Audio untouched and still builds**: no audio file is in the diff. Unlocked with the master
  **muted** (the mute button first — `masterGain 0`, `aria-pressed true`): `debug()` → `state
  running`, `hardwareUnlocked true`, `engine worklet`, `worklet ok`, `samples ok`, `graphNodes 49`,
  `sampleRates` moving on 5 bands, `cameraMix exterior`. The session was left muted; nothing was
  audible at any point (the menu is silent).
- **GRAPHICS**: §6 — every level forces the right preset/cap/step/cadence/detail rung, persists
  across reloads, overrides the device class, loses to `?q=`, and the panel shows the active preset.
- **Files**: `src/quality.ts`, `src/main.ts`, `src/truck.ts`, `src/truckMerge.ts`, `src/crush.ts`,
  `src/crushModels.ts` (one export), `src/tuningUi.ts`, `docs/PERF-pass7.md`. `src/racing.ts`,
  `tools/build_race_lanes.py`, `public/assets/tracks/**`, `src/heroModel.ts`, `src/trucks.ts`,
  `src/dust.ts`, `src/ruts.ts`, `src/fx.ts`, `src/chassisDetail.ts`, `src/arena.ts`,
  `src/stadium.ts`, `src/trackTerrain.ts`, `src/trackDecals.ts` are **untouched** (the LOD work
  needed none of them). `index.html` needed no change: the SETTINGS block is the self-contained one
  `src/tuningUi.ts` builds.

---

## 10. What is still not fixed

1. **The physics floor is the wall now.** One 1/60 s step costs ~2× a 1/120 s step, so at 8× the
   `jolt` section is still 5.3 ms of a 39 ms frame and at 10× physics p50 is **18.7 ms of 62 ms**.
   Sim-time per wall-second is what it always was (~420 ms of CPU per sim-second at 8×); 60 Hz only
   stopped the step cap from *discarding* it. Nothing else in the frame is worth cutting (audio
   0.02 ms, netplay 0.12, damage 0.08, camera 0.13).
2. **`render()` is 12.5–20.3 ms for 32–44 calls** (0.3–0.5 ms per draw call at 8×) — now the largest
   single item. The next real cut is an **asset** job: a ~60 k-triangle truck LOD (the tyre alone is
   12 132 tris × 4 instances = 48 528) and fewer distinct materials in the scene. Nothing further
   can be hidden from the truck without deleting the silhouette.
3. **The 10× profile is 16 fps at real-time sim.** That is the honest verdict for a device that
   lands in the 10× bracket: the game now plays at the right speed, not at a smooth frame rate. At
   **8×** it is 25.6 fps p50 (32.5 on Las Vegas) with 0.96–0.98 sim — that is the playable band.
4. **Switching GRAPHICS Low → High mid-session does not restore the lug set / rim hardware**: they
   were welded or hidden when the wheels were batched and the wrecks were built, which is a
   build-time decision. A reload applies the new level cleanly. Same for the merged wrecks.
5. **The ghost / AI truck still has no detail budget** (`src/racing.ts` is another agent's file this
   pass): it gets the hub weld automatically through `batchWheels()`, but not `detailLod`.
6. **The wrecks keep one glass draw each** (up to 3 per wreck are hidden by the micro-part list). It
   could be folded into the vertex-colour mesh on Low, which would delete the glass shatter.
7. **CPU throttle only**: this harness cannot see a Mali-G52's fill/bandwidth cost. A real Tab A8
   adds GPU time on top of these numbers; the CPU-side verdict here is a lower bound on how bad it
   gets.

---

## 11. Traps found in this pass

- **A weld class is named after its FIRST material.** A name-based detail budget then hides the
  whole class: measured, the hub class was 115 512 triangles (28 878 × 4) instead of 21 816, and the
  rim class was hidden entirely in an earlier iteration. `userData.weldParts` + `budgetOwned()`.
- **Run the detail budget before the wheel batch.** `batchWheels()` only sees visible meshes, so a
  part the preset hides must be hidden first or it is welded in and can never be dropped again.
- **A `\b` written through the patch tool arrived as `\\b`** and silently broke two alternatives of
  a name regex (`_Lens_[LR]\b`), and `BM_LexanPanel` never matched the real mesh name
  (`BM_Body_1948WillysPanelVan_LexanPanel_1`). Use `(#| |$)`-style boundaries and check the pattern
  against a real census, not against the intent.
- **The throttle lead was a per-step rise** — invisible at 120 Hz, 2× at 60 Hz, and it made the
  60 Hz launch 13 % quicker. Any `prev − now` difference in the vehicle model is a rate, not a step.
- **`CARRY_STEPS` was a step count**: at 60 Hz it doubled the debt a frame could hand on. It is a
  time now.
- **The launch is limiter-chaotic.** A 0-28 mph WOT run reads 1.82–2.05 s across page loads at the
  *same* rate (±15 %); only fixed-input rows (fixed pedal, fixed brake, drops) are comparable
  between rates.
- **`__MJ.stepSim` does not advance `simClock`** (only `stepPhysics` does) — time a `stepSim` probe
  by step count × `fixedDt`, not by `simTime`.
- **`window.__TUNING_UI` does not exist until the panel is first opened** (`src/tuningUi.ts` is a
  lazy sibling import), so a probe has to call `__MJ.openTuning()` before reading the panel.
- **The mute button is a `pointerdown` handler**: `element.click()` does nothing. A CDP mouse
  press on the button's box mutes (verified `masterGain 0`).
