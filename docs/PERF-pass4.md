# Performance pass 4 — make the iPhone render crisp (bank perf, then spend it on resolution)

Proxies: **iPhone** = 390×844 dpr 2, iPhone UA, CDP `Emulation.setCPUThrottlingRate` 4 (and 6);
**desktop** = 1280×800 dpr 2, `high` preset, unthrottled. Host: RTX 2060 SUPER / ANGLE D3D11.
Every number below is measured live through `window.__MJ` / `window.__PERF` on Allegiant 2026
freestyle, harness = 700 ms throttle-on / 450 ms off duty cycle, `Page.bringToFront` re-asserted
every second (see §6 for the measurement traps that produced wrong numbers here).

## 1. What was actually wrong with the picture

| | before (HEAD 6b2200b) | after |
|---|---|---|
| pixel ratio on the phone preset | **1.0** | **2.0** |
| drawing buffer (390×844 CSS px) | **390 × 844** | **780 × 1688** |
| device pixels per rendered pixel | 2 on the proxy, **3 on a dpr-3 iPhone** | 1 on the proxy, 1.5 on a dpr-3 iPhone |
| anti-aliasing | **none at all** (`antialias: false`, SMAA off, bloom off) | **MSAA 4×** (context, resolved in tile memory on iOS) |
| anisotropy cap on the ground | 4 (assets authored at 8/16 → a preset change capped them) | 8 |
| shadow box / cadence | 0.5 of the field / every 3rd frame | 0.35 / every 4th frame |

A 390 × 844 backing store with no anti-aliasing at all, upscaled 2–3× by the compositor, *is* the
"blocky like a PS2 game" look: hard stair-stepped silhouettes and a mushy dirt surface under a
native-resolution DOM HUD. Measured sharpness of the 3D area (Laplacian variance, same camera):
**190 → 692 (3.6×)** on the chase view and **187 → 831 (4.5×)** on the 3/4 view.

## 2. The lever that paid for all of it: three's transmission pass

`material.transmission > 0` on **any** material in the render list makes `WebGLRenderer` run
`renderTransmissionPass()` — it **re-renders every opaque object in the scene** into a private
render target (full viewport size, half-float, `samples: 4`) before the real pass starts.

Nine materials in the scene carried `transmission: 0.25`: the `glass` / `glass_window` panes of the
crush wrecks and a couple of parked props — `MeshPhysicalMaterial`, `transparent: true`,
`opacity: 0.55`, **`thickness: 0`**. With zero thickness there is no refraction offset; the effect
is a 25 % blend of a blurred copy of what is already drawn, on top of an already 55 % opaque alpha
blend, on a car window 20–80 m away behind a fence.

Measured at the spawn camera with the same instrument (`renderBufferDirect` counted per object):

| | draws | unique objects | triangles |
|---|---|---|---|
| before | **138** | 71 | 913 k |
| after `transmission = 0` | **75** | 71 | 468 k |

−46 % draw calls, −49 % triangles, and a full-resolution MSAA render target plus its pass off the
GPU for every frame in which a wreck's glass is in the frustum. **This is why it survived three
passes of profiling**: the driving-view `calls` counter never showed it (the wreck glass is
usually out of frustum mid-drive, so the driving p50 is identical before and after) — it only
appears when you count draws per *object* and notice every object submitted **twice**.

`killTransmission()` in `src/main.ts` (called from `refreshSceneOpt`, so it runs at boot, after
`arena.ready`, after the deferred wreck attach and after a re-skin) zeroes the flag on every
material and invalidates the program. Colours, opacity, roughness, metalness and side are
untouched — the glass renders as ordinary transparent glass. Screenshot A/B of the wreck cars:
`ab_wreckglass_3x.png` — the glass change is barely perceptible, the resolution change is not.

## 3. Every other win, with its measured effect

| # | change | file | before → after |
|---|---|---|---|
| 1 | **phone pixel ratio 1.0 → 2.0** — 4× the pixels, 2/3 of a dpr-3 panel's native. The dynamic scaler's floor (minScale 0.5) is still pr 1.0, i.e. the old resolution, so the ladder can never land worse than what shipped | `quality.ts` | buffer 390×844 → **780×1688**; frame p50 16.8 → 16.6, `render()` 8.1 → 7.8 ms at the time of the A/B (**fill rate was not the cost**) |
| 2 | **MSAA on the phones** — `antialias: deviceClass !== 'desktop'`. The phone renders straight to the canvas (no composer), so it had zero AA; the context's own multisampling costs no pass, no extra draw, and no extra fragment shading on a tile-based GPU. The desktop keeps SMAA and stays `antialias: false` | `main.ts` | jagged silhouettes → smooth; 0 extra draw calls |
| 3 | **wreck micro-parts** — a wreck is 8 meshes, of which four are 24 / 28 / 87 / 152 triangles (chrome trim, tail lamps, window tint, brake discs). Hidden below 200 tris on the low presets | `main.ts` | **8 draws → 4** per wreck (4 wrecks in view: 59 → 16) |
| 4 | **the truck's fine hardware** — `BM_Gen1RockwellSpindle12Lug_Metallic` is **93 696 triangles** (23 424 per hub, a quarter of the whole truck, one draw in the colour pass AND one in the depth pass) and the nitrous bottle is 48 triangles in a 17 cm sphere. Hidden on the low presets; every other wheel part (tire, rim, beadlock ring, spindle body, carrier, chrome) and the whole livery stay | `main.ts` | truck **29 draws / 293 k tris → 24 / 198 k** (−33 % triangles on the vehicle) |
| 5 | **mirror-pair materials welded** — `..._Lens_L`/`_Lens_R` (2 168 tris each) and `..._Lights_L`/`_Lights_R` (192 each) are identical in every field except their uuid. `weldMirrorMaterials()` re-points the second material at the first so `mergeStaticByMaterial` folds each pair into one draw. Only names ending in an L/R suffix with identical material signatures are considered, so a livery slot can never be touched | `truckMerge.ts`, `trucks.ts`, `main.ts` | **−2 draws** (4 336 + 384 tris in 2 draws instead of 4) |
| 6 | **Allegiant bowl roof merged** — roof deck + soffit (same `roofMat`), truss ring + videoboard frame + hanger (`trussMat`), the two canopy LED strips (`canopyLed`). All concentric, so the merge cannot lose a frustum cull | `arena.ts` | bowl roof **6 → 3 draws** |
| 7 | **static scene graph no longer walked** — `Object3D.matrixWorldAutoUpdate = false` on every frozen node that has no moving descendant (three only descends into a child when its flag is true) | `main.ts` | `updateMatrixWorld()` visits **754 → ~123** static nodes per frame |
| 8 | **shadow box 0.5 → 0.35, cadence 3 → 4** — 32×50 m instead of 46×72 m around the truck: the same 1024 px map at 1.4× the texel density and a third of the casters | `quality.ts` | shadow pass **139 → 21–24 draws**; `calls` p95 231 → 64 |
| 9 | **anisotropy cap 4 → 8** — the dirt / apron maps are authored at 8 (`trackTerrain.ts`), so the 4 cap was mushing the largest textured surface in frame at grazing angles on any preset change | `quality.ts` | ground texels keep their authored 8 |
| 10 | **dynamic resolution actually recovers** — three bugs: (a) `setScale` reset `cooldown`/`slowTime`/`pinnedTime` *before* its no-op check, so a phone at the floor re-armed the cooldown every frame and could never reach the raise path again; (b) the probe-up needed `emaMs < 14` or `locked` (≤ vsync × 1.03) — a 60 Hz phone sits at 16.7–18 ms, i.e. in the dead band, so one burst of hitch frames cost it the resolution for the rest of the session; the dead band now counts as half-rate quiet time (probe 8 s after the last rough patch); (c) the drop was a fixed 0.1 per step, so coming down from 2.0 took ~5 s — it is now proportional (22 ms → 0.11, 30 ms → 0.28, 33 ms+ → 0.30) | `quality.ts` | 40 s 4× run holds **scale 1.0 / dpr 2.0 for the whole run** (before: knocked to 0.8 and stuck) |
| 11 | **detail budget is idempotent** — it used to skip a list whose state had not changed, so parts collected *after* the first apply (the wheel batch creates new `#inst` meshes, the wrecks attach later) stayed visible; the 94 k-triangle lug set came back as an instanced draw that way. Now it always writes every flag and only asks for a fresh depth map on a real `castShadow` flip | `main.ts` | the hidden parts actually stay hidden after `batchWheels()` |
| 12 | `featureState()` publishes the live `pixelRatio` and `scale` | `quality.ts` | probes can read the real state |

### Rejected (measured, or judged not worth it)

- **`alpha: false` on the context.** three hardcodes `alpha: true` in the context attributes
  (`WebGLRendererParameters.alpha` never reaches `getContext`), so the canvas is always composited
  with an alpha channel. Nothing to win.
- **`terrainLod: 2` on the phone preset.** It is −62 k triangles (83 k → 21 k), and pass 3 measured
  the A/B at mean |Δ| 0.81 / 4.5 % of pixels over 2·255 — but it flattens the *dirt*, which is
  exactly the surface the user is asking to look better, and the frame is submission-bound, not
  vertex-bound. Left on `performance` only.
- **Lowering `crowdFraction` below 0.22.** The crowd is 4–6 draws; cutting the head count trades a
  visible part of the look for triangles a phone GPU at 1.3 Mpx does not need.
- **More truck parts** (lexan windows, the fibreglass inner liner, chassis engine/shafts). Each is
  1 draw, and each is a visible look change. The brief says the liveries and the truck's look stay.
- **MSAA on the desktop.** It already runs SMAA (3 passes) and the desktop is at 17.3 ms p95
  unthrottled; enabling MSAA there would be a second AA on top of SMAA.
- **`desynchronized: true`.** Low-latency canvas presentation can tear/flicker on iOS; not worth it
  for a game that is already vsync-locked.

### Not the transmission pass: the 6× ladder step — FIXED in pass 5

At 6× CPU throttle the phone preset's frame p50 is 27–29 ms, which trips the fps ladder
(`LADDER_DROP_MS 33` for 1 s) and steps `balanced → performance`. That step was a stall of its own:
it disposed and reallocated the shadow map, rebuilt the terrain index and re-uploaded every
texture whose anisotropy exceeds the new cap (83 textures, 33 of them above 2). Measured at 6×:
**sim rate 0.985 with the ladder disabled** vs **0.73–0.76 in the two runs where the ladder fired**
(one 2–4 s hole, `MAX_ACC` throws the sim away by design). This is pre-existing behaviour — pass 3
documented a preset change as "a hitch of its own" — and it only bites a device already slow enough
to trip the ladder, but it is the one remaining multi-second stall in the frame loop.

**Pass 5 (`docs/PERF-pass5.md`) removed it**: the anisotropy cap is written as a GL sampler
parameter instead of re-uploading the image, the shadow depth targets are pre-allocated per size
and swapped by reference, both terrain index buffers are built once at boot, and the ladder no
longer takes a verdict off the boot. Measured at 6×: forced step 0 GL uploads and a 4 402 ms worst
frame → 88 ms; sim rate across the step 0.147 → 0.9965; ladder-on 40 s run 0.887 → 0.9947 against
0.9895 for the ladder-off control. The phone `pixelRatioCap` also went 2.0 → 2.5 in the same pass.

## 4. Before / after (iPhone proxy, 4× throttle, driving, final build)

| metric | before | after |
|---|---|---|
| pixel ratio / buffer | 1.0 / 390×844 | **2.0 / 780×1688** |
| frame p50 | 16.6–16.8 ms | **16.4–16.7 ms** |
| frame p95 / p99 | 25.0–29.3 / 30–36 ms | **22.8–27.8 / 28.8–36.7 ms** |
| frame body p50 (physics + JS) | 3.5–4.1 ms | 3.8–4.7 ms |
| `render()` p50 | 7.7–8.1 ms | **6.3–6.8 ms** |
| draw calls p50 / p95 | 79–80 / 231 | **48 / 64** |
| triangles p50 / p95 | 558 k / 1.11 M | **387 k / 571 k** |
| colour pass at the spawn camera | 173 draws / 1.10 M tris | **75 / 468 k** |
| sim rate | 0.968–0.954 (same harness) | **0.978–1.001** (steady state 1.00) |
| dropped time (`MAX_ACC`) | 0.34–0.74 s | 0.26–0.30 s |

Desktop `high`, 1280×800 dpr 2, unthrottled driving: **p50 16.7 / p95 17.3 / p99 17.6 ms, calls p50
67, tris p50 652 k, sim rate 1.0001, 2560×1600 buffer, SMAA on, `antialias: false`, shadow map
4096 every frame, anisotropy 16, bloom on** — every preset value byte-identical to before (pass 3
measured p50 17.2 / p95 18.2 on the same box), and the only changes that reach the desktop are
submission-only (mirror weld, bowl roof merge, transmission pass removed, static graph freeze).

## 5. What still keeps it from looking desktop-crisp

Honest list, in order of how much each matters:

1. **A 390 px-wide screen.** Everything is composed for a phone-sized viewport; the desktop
   preset renders 2560×1600, the phone 780×1688. At 2/3 of a dpr-3 panel's native pixels the 3D is
   now *a little* soft rather than blocky. Native (pr 3.0 = 1170×2532, 2.96 Mpx) is not enabled by
   default because it cannot be measured here — this box's GPU is an RTX 2060 SUPER, so the proxy
   cannot tell an iPhone GPU's fill cost from zero. The `balanced` cap of 2.0 is a *safe* value,
   not a measured maximum for an A19.
2. **The dirt is a 1 k texture tiled every 4.5 m.** `dirt_color/normal/rough.jpg` are 1024². No
   amount of resolution hides a 1 k map across an 80×130 m field; sharpening the ground past this
   needs a 2 k/4 k dirt set or a detail map, i.e. an asset job.
3. **The crowd is 20-triangle boxes and the wrecks are low-poly GLBs.** They read as blocky
   confetti at any resolution because that is the mesh.
4. **No SMAA / temporal AA on the phone.** MSAA 4× fixes geometry edges (silhouettes, cage tubes,
   rims) but not *shading* aliasing — specular sparkle on metal and the dirt's texture shimmer are
   untouched by MSAA. SMAA would cost 3 fullscreen passes at 780×1688.
5. **MSAA 4× is the hardware's default sample count.** iOS Safari may pick 4 (measured on the
   proxy: `gl.getParameter(gl.SAMPLES) === 4`); there is no way to ask for more from WebGL.
6. **Bloom is off on the phone.** The desktop's soft highlight glow comes from UnrealBloom (5
   fullscreen passes); the phone has none, so bright highlights are harder-edged than on desktop.
7. **The hero body is 45 k triangles of panel + fibreglass liner** and the wheels are still 84 k
   after dropping the lug set. A ~60 k-triangle mobile truck LOD is still the single biggest
   remaining asset win (it would let `polygonBudget`-style cuts buy something else).

## 6. Measurement traps found in this pass

- **A `requestAnimationFrame` override that stops the loop does not stop the frame already
  queued.** `window.requestAnimationFrame = () => 0` and then setting the camera and calling
  `__MJ.render()` can be repainted by the still-pending game frame *after* your render — which is
  how a "fixed camera" screenshot came back with the chase camera and no truck in frame. Wait two
  `__origRaf` ticks after the override before composing the shot. Verified by comparing the
  camera position *after* the capture and the NDC projection of the truck.
- **A screenshot pair can look right and be misaligned.** Compare the Gaussian-blurred images: same
  frame → mean |Δ| < 3/255; a few degrees of camera drift → 20+. The first chase pair here was
  24/255 and had to be re-shot.
- **`renderer.info.render.calls` is not "draws in the colour pass".** A `transmission > 0`
  material silently doubles it; `r.info.reset()` + one `renderer.render()` with
  `shadowMap.enabled = false` still counts the transmission pass. Count `renderBufferDirect` per
  object id instead — `draws / unique objects` is the number that catches it (2.0 = something is
  rendering the scene twice).
- **`gl.drawElements`/`drawArrays` hooks miss instanced array draws** (`drawArraysInstanced`), so a
  GL-call census can come back short of `info.render.calls` on a scene with the crowd in it.

## 7. Verification

- `npx tsc --noEmit -p tsconfig.json` → clean, exit 0.
- Page boots with **zero** console warnings/errors (`console.error`/`console.warn` + `error` +
  `unhandledrejection` hooked across the load); `frameErrors` 0; `postNaNGuard` true.
- Physics untouched: `git diff --name-only` = `arena.ts main.ts quality.ts truckMerge.ts trucks.ts`
  only — no damage/physics/tracks/tuning/racing file. 0–28 mph through the real input path
  (`press` + `stepAssisted`, 3 reps): **2.033 / 2.050 / 2.050 s, contacts [true,true,true,true]**
  (pass 3: 2.100 s).
- iPhone proxy 4×: p50 16.4–16.7, p95 22.8–27.8, p99 28.8–36.7, max 30–42 ms, sim rate
  0.978–1.001, dpr 2.0 held, 48 calls, 387 k tris, scale 1.0 across a 40 s run.
- iPhone proxy 6×: sim rate 0.985 with the ladder off (dpr 1.0, the old resolution), 0.73–0.76 in
  runs where the ladder stepped the preset (§3, "Not the transmission pass").
- Desktop `high`: §4. Screenshot `desktop_high_after.png` — truck, wrecks, stadium, shadows, bloom
  and SMAA all intact.
- Screenshots (`C:\Users\Leon\AppData\Local\hermes\cache\scratch\mj\crisp\`):
  `before_dpr1_chase.png` / `after_dpr2_chase.png`, `before_dpr1_wide.png` / `after_dpr2_wide.png`
  (identical camera: fov 62 / 55, truck at (0, 3.37, −12), truck NDC (0.113, −0.249, 0.951) and
  (0.083, −0.120, 0.975) in both), plus the 2× crops `ab_chase_2x.png`, `ab_wide_2x.png` and
  `ab_wreckglass_3x.png`, and `desktop_high_after.png`.
