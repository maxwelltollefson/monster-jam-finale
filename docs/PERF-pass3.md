# Performance pass 3 — deep profile, hitch removal, draw-call / state-change cuts

Proxies: **iPhone** = 390×844 dpr 2, iPhone UA, CDP `Emulation.setCPUThrottlingRate` 4;
**Android** = 412×915 dpr 2.625, Chrome Android UA, 4× throttle; **desktop** = 1280×800 dpr 2,
`high` preset, unthrottled. Host: RTX 2060 SUPER / ANGLE D3D11, 60 Hz-class display.

Everything below is measured live through `window.__MJ` / `window.__PERF` (the new
`__PERF.snapshot()` now also reports `steps` and `stalls.hitches` — a context record for every
frame over 33 ms: body/physics/render split, steps, calls, tris, preset, dpr).

## 1. The measurement floor (read this first)

| probe | result |
|---|---|
| Empty scene (every scene child `visible=false`, HUD hidden), 4× throttle, iPhone proxy | **frame p50 17.4 ms** (body 6.6 + physics 5.4 + render 1.8 ms of CPU) |
| Desktop `high`, 410 calls / 2.43 M tris, 1280×800 dpr 2 | frame **p50 17.2 / p95 18.2 ms** |

`requestAnimationFrame` itself is quantised at ~17.2–17.4 ms on this host: 58 fps *is* the
cadence, not a missed frame. **"p50 ≤ 10 ms" is not reachable here** — an empty scene cannot go
below 17.4 ms at 4× throttle. The only real targets are (a) get the frame **body** under one
vsync so every tick lands, and (b) kill the frames that take two or more vsyncs (p95/p99).

## 2. Where a gameplay frame went (ablation ladder, iPhone proxy, 4× throttle, frozen preset)

`A→H` each hides one more group; `render` is CPU submission time.

| step | frame p50 | p95 | body | render | physics | calls | tris |
|---|---|---|---|---|---|---|---|
| A full frame (balanced, dpr 1.0) | 18.1 | 34.6 | 4.7 | 8.7 | 3.8 | 87 | 777 k |
| B HUD hidden | 17.6 | 26.1 | 4.7 | 7.9 | 4.0 | 89 | 777 k |
| C + truck hidden | 17.5 | 19.4 | 6.8 | 4.4 | 5.7 | 38 | 207 k |
| D + shadows off | 17.4 | 18.8 | 6.7 | 3.7 | 5.7 | 22 | 181 k |
| E + crowd hidden | 17.4 | 18.7 | 6.9 | 3.9 | 5.7 | 20 | 133 k |
| F + terrain/decals hidden | 17.4 | 18.6 | 6.8 | 3.9 | 5.6 | 17 | 29 k |
| G + dust/fireworks hidden | 17.4 | 18.6 | 6.6 | 3.4 | 5.5 | 16 | 29 k |
| H whole scene hidden | **17.4** | 18.4 | 6.6 | 1.8 | 5.4 | 1 | 0 |

Notes: the truck is 30 of the ~52 gameplay draw calls and 293 k of the 474 k triangles; the
shadow pass adds 27 calls / 289 k tris on a shadow frame. `body`/`physics` *rise* as the scene
gets cheaper — the catch-up loop spends whatever budget the (shorter) frame allows, which is why
capping the budget matters (see §3).

## 3. What changed (ranked by measured effect)

| # | change | file | before → after |
|---|---|---|---|
| 1 | **fps ladder may not promote a phone above its own default preset** (`LADDER_CEILING`). The ladder used to walk `performance → balanced → high` on every device, so an iPhone that recovered for 5 s promoted itself to the *desktop* preset (dpr 2 + bloom + SMAA + full-field shadows): 78 calls → **208 calls / 1.2 M tris**, p50 21.3 ms, then dropped again 10 s later — a self-inflicted hitch every dwell window | `quality.ts` | iPhone gameplay: p50 21.3 → 18.0, calls 208 → 54 |
| 2 | **physics catch-up budget is now derived from what the frame owes** (`stepMsEma`): `max(presetCap, ceil(dt/FIXED_DT)+1 steps × measured ms/step, 0.5 × frame)`, capped at 120 ms. A fixed 12 ms cap bound on ordinary 25–30 ms frames (a step costs 4–6 ms inside a heavy 4×-throttled frame) and threw away the third step's 8.3 ms of sim | `main.ts`, `quality.ts` (`physicsBudgetMs` 120 / 12 / 10) | sim rate 0.88–0.95 → **0.99–1.00**; a 34 ms hitch frame no longer burns 17 ms of physics |
| 3 | **shader warm-up behind the splash**: `renderer.compile(scene, camera)` + one throwaway render before the first frame; the wreck attach uses `compileAsync` (KHR_parallel_shader_compile) instead of a 435 ms blocking compile | `main.ts` | first drive: worst frame 1 468 ms → **204 ms**; 36 programs / 76 total compiled inside boot (`warmUp.ms` 2.82 s at 4×) |
| 4 | **static props merged per material** (`mergeStaticProps`), only where the material repeats ≥ 4× (a merged mesh loses its frustum culling — merging everything took the driving view from 750 k to 861 k tris) | `arena.ts` | 57 prop meshes → 4 merged groups, **38 draw calls saved**; menu camera 252 → ~174 calls |
| 5 | **chassis cage / shocks no longer cast shadows on the phone presets** (their shadow lands inside the body's own) + the detail-budget lists now restore from an authored-flag map (a step down→up used to lose the small-caster shadows for good) | `main.ts` | −4 depth-pass draws, −~60 k tris in the shadow pass |
| 6 | **terrain mesh LOD** (`setLod`, index stride 2 ⇒ a quarter of the triangles) on the *performance* tier only. Vertex buffer, heights, ruts and Jolt's height field are untouched — the collider is built from the same heights and never sees the index buffer | `ruts.ts`, `quality.ts` (`terrainLod`) | index 249 600 → 62 400; A/B pixel diff (performance preset, same frame): mean |Δ| 0.81, 4.5 % of pixels > 2/255, 1.1 % > 24/255 |
| 7 | **wreck draw distance** (`propCull` 85 m balanced / 70 m performance, 0 = never on desktop) — 14 wrecks are 8 draws each, 175 of the menu view's 252 calls | `main.ts`, `quality.ts` | menu view calls −175 when wrecks are out of range |
| 8 | **prop GLB fetch chain started at the top of `arena.ready`** (parallel with terrain.json / spawn search / wreck layout) instead of after them | `arena.ts` | cold boot 4×: **8 873 → 8 358 ms** *including* the 2.8 s shader warm-up that used to be charged to the first frame |
| 9 | `snapshot()` reuses one object (it ran once per physics step and allocated an object + a closure each time); `shadowEvery` 2 → 3 (performance 3 → 4) | `main.ts`, `quality.ts` | −~10 short-lived objects per frame |
| 10 | `__PERF`: per-frame `steps` series + `stalls.hitches` ring (last 12 frames > 33 ms with their body/physics/render split, steps, calls, tris, preset, dpr) | `perfMonitor.ts` | — |

### Measured after (iPhone proxy, 4× throttle, 24 s driving runs, 2 reps)

| metric | before (same harness today) | after |
|---|---|---|
| frame p50 | 18.9 ms | **17.8–18.2 ms** |
| frame p95 | 28.2 ms | 28.4–31.9 ms (unchanged within noise) |
| body / render / physics p50 | 4.5 / 10.9 / 3.7 ms | 4.3–4.6 / **7.7–8.8** / 3.4–3.8 ms |
| draw calls | 80 (p95 94) | **53–54** |
| triangles | 750 k | **419–481 k** |
| program switches / texture binds per frame | 43 / 81 | 36 / 74–77 |
| buffer uploads per frame | 64 kB (ruts dirty rows, ranged) | 58–69 kB |
| sim rate | 0.999 | **0.99–1.00** |

Android proxy (4×): p50 18.3 → 17.8–18.2 ms, calls 77 → 53–54, tris 761 k → 401–419 k,
sim 0.96 (one-off GC/link stall of 300–500 ms per session still costs up to 0.25 s of sim:
`MAX_ACC` throws it away by design).

Desktop `high` 1280×800 dpr 2: **p50 17.2 / p95 18.2 ms, 410 calls, 2.43 M tris, sim 0.995** —
unchanged; every lever above is either preset-gated (the values the `high` preset ships are
byte-identical) or submission-only (merging bakes the same triangles).

### Not achieved
**p95 ≤ 16.7 ms / zero frames > 33 ms is NOT met** at 4× throttle on this host. The frame body
is ~16 ms of CPU (physics 3.8, other JS 1.2, render 8.7, browser/vsync overhead ~2–4) against a
17.2 ms cadence: about 1 frame in 10 lands on the next vsync. Getting the p95 under the cadence
needs the body at ~10 ms, which means the truck's 28 draw objects at ~0.16 ms/call.

## 4. The honest ceiling — what "10× faster" would actually take

`10×` from 17.7 ms is **1.8 ms**, which is less than Jolt's own cost for one 1/120 s step
(0.153 ms at 1× × 2.24 steps = 0.34 ms) plus two draw calls. Not achievable at any visual
fidelity. The irreducible floor at 4× throttle on the iPhone proxy:

| irreducible | measured | notes |
|---|---|---|
| physics | 0.153 ms/step (1×) → **1.4 ms/frame** at 4× for 2.24 steps | Jolt only; `afterStep` (crush, telemetry, ruts, judging) adds ~1.2 ms at 4× |
| render submit | **~0.16 ms per draw call** at 4× (40 µs at 1×) | 53 calls ≈ 8.5 ms; state changes are ~half of it (36 program switches, 75 texture binds) |
| other JS | ~1.2 ms | camera, wheel guard, dust, HUD at 10 Hz, prop/wreck culling |
| browser + vsync | ~2–4 ms | not ours |

- **2×** (≈ 9 ms frame) is unreachable at 4× throttle: the physics + render floor is already
  ~13 ms. On a real iPhone the same code runs ~3–4× faster than this 4×-throttled proxy, so the
  proxy's 18 ms ≈ 5 ms on device — i.e. **the phone is already at 60 fps locked**, and what the
  user feels as "jitter" is the p95 tail (a 33 ms frame = one dropped vsync).
- **3×** at 4× throttle would need the draw calls at ~15 — the truck alone is 28 objects
  (7 body materials, 10 chassis detail, 8 wheel materials) and 293 k triangles. That is an
  **asset** job, not a code job: atlas the wheel/rim/hub/shaft/link materials into one or two
  materials (8 + 5 draws → 2), fold `Lens_R/L` / `Lights_R/L` into the painted-body material,
  and author a ~60 k-triangle mobile truck LOD.
- Fill rate is not the limit: dropping the render scale from 1.0 to 0.5 changes the frame time
  by < 0.5 ms (the adaptive scaler sits at 0.5–0.8 and the frame time is flat across it).

## 5. Where the remaining cost is, in order

1. **The truck: 28 draw objects / 293 k triangles** — merged per material already
   (`truckMerge.ts`); further reduction needs material atlasing (asset work).
2. **Shadow pass**: 27 calls / 289 k tris on a shadow frame, now every 3rd frame on the phone
   presets (every 4th on `performance`). `shadowFrustum 0.5` + follow already culls far casters.
3. **Crush wrecks**: 8 draws each, 14 of them (175 calls at the menu camera). Distance-culled
   past 85 m now; the merge is not possible while they deform.
4. **`afterStep`** (~1.2 ms/frame at 4×): `arena.cars.update` (0.46 ms), `telemetry()` ×2 per
   step (0.26 ms), rut stamps (0.08 ms).
5. One-off: a 300–500 ms GC/link stall once per session (the heap goes 464 → 285 MB after boot);
   it costs up to 0.25 s of sim via `MAX_ACC` on the Android proxy.

## 6. Verification

- `npx tsc --noEmit -p tsconfig.json` → no output, exit 0.
- Page boots with **zero console warnings/errors** (console hooked across the load).
- Physics untouched: 0–28 mph **2.100 s** through the real input path (`press` + `stepAssisted`),
  contacts `[true,true,true,true]`, sim rate 0.99–1.00 at 4× throttle. No physics, crush or
  truck-tuning file was edited.
- Screenshots: `scratch/mj/perf3/shots/{desktop_high,iphone_balanced,lod1,lod2}.png` — truck,
  chassis, dirt, stadium, crowd, props and paint all intact (vision-checked); the terrain LOD
  A/B diff is quoted in §3 #6.
