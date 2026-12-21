# Performance pass 5 — kill the ladder-step stutter, then spend the freed budget on resolution

Proxy: **iPhone** = 390×844, iPhone UA, `Emulation.setDeviceMetricsOverride` **deviceScaleFactor 3**
(a real dpr-3 panel, so `pixelRatioCap` 2.0 / 2.25 / 2.5 / 2.75 / 3.0 all mean what they say; pass 4
could not test caps above 2.0 because the proxy itself was dpr 2), CDP
`Emulation.setCPUThrottlingRate` 4 and 6, driving a practice run through `__MJ.press('w')`.
**desktop** = 1280×800 dpr 2, `high` preset, unthrottled. Host: RTX 2060 SUPER / ANGLE D3D11.
Every number is measured live through `window.__MJ` / `window.__PERF` with the harness in
`scratch/mj/crisp2/` (`probe.js` hooks `texImage2D` / `texSubImage2D` / `bufferData` + records
wall-clock frame intervals; `scen_forced.js`, `scen_ladder.js`, `scen_sweep.js`, `scen_hold.js`).

## 1. The last stutter: the fps ladder's `balanced → performance` step

Pass 4 left one multi-second hole in the frame loop: when the fps ladder stepped the preset down,
the frame it landed on disposed and rebuilt the shadow map, rebuilt the terrain index buffer and
re-uploaded every texture whose anisotropy exceeded the new cap. Measured at 6× CPU throttle on a
fresh page (the honest "before", i.e. HEAD `5143af1`):

| | value |
|---|---|
| `applyPreset('performance')` synchronous cost | 14.2 ms (at 6×) |
| GL texture uploads inside the step window | **25 `texSubImage2D` calls, 4 256 ms of GL time** |
| buffer uploads | 1 `bufferData`, 124.8 kB (the rebuilt terrain index) + the shadow target |
| longest frame interval | **4 402 ms** |
| sim rate across the ±2.4 s step window | **0.147** (4.94 s wall, 0.255 s dropped) |
| ladder **on**, 40 s at 6× | sim rate **0.887**, dropped 0.646 s, longest frame **4 343 ms**, 1 change at t = 4.5 s |
| ladder **off** (same 40 s, `applyPreset('balanced')` = user-forced), 6× | sim rate **0.9895**, dropped 0.533 s, longest frame **117 ms** |

So: one ladder step at 6× threw away ~13 % of a 40 s run's sim time and stalled for four seconds.
Everything below is about making that step cost nothing while keeping every preset value intact.

### 1.1 The anisotropy pass no longer re-uploads anything (`quality.ts`)

The four seconds were **texture uploads**, not the shadow map or the terrain. three applies
`TEXTURE_MAX_ANISOTROPY_EXT` only inside `uploadTexture()`, and `anisotropy` is part of three's
texture **cache key** (`WebGLTextures.getTextureCacheKey`), so changing it on a live texture means a
brand-new GL texture and a full image upload — `texture.needsUpdate = true` was the only lever, and
the ladder pulled it on **26 textures** (cap 8 → 2). On the proxy that was 160 ms of GL time per
texture, 4.2 s in one frame.

The parameter is a sampler state write. `applyAnisotropy()` now:

- remembers each texture's **authored** anisotropy (`WeakMap`), so `want = min(authored, cap)` —
  the old pass was also a **one-way ratchet**: after one step to `performance` the dirt stayed at
  anisotropy 2 for the rest of the session whatever the ladder did afterwards. It now comes back to
  8 on the way up (verified: the dirt map's `getTexParameter(TEXTURE_MAX_ANISOTROPY_EXT)` reads
  **8 → 2 → 8** across `balanced → performance → balanced`).
- writes the parameter **directly** through three's own state cache:
  `renderer.state.bindTexture(target, properties.get(tex).__webglTexture, gl.TEXTURE0)` +
  `gl.texParameterf(target, ext.TEXTURE_MAX_ANISOTROPY_EXT, min(value, hwMax))`, and updates
  `properties.get(tex).__currentAnisotropy` so a later real upload does not think it is stale.
  `state.bindTexture` (not raw `gl.bindTexture`) is what keeps three's per-unit binding table
  truthful. three's own gate is mirrored: a texture that is not mipmapped with a linear min filter
  ignores anisotropy, so nothing is written *and nothing is re-uploaded* for it.
- keeps `texture.anisotropy` in sync, and in the fallback path (no GL object yet) only marks
  `needsUpdate` when the texture actually has an image. That also removes the **22**
  `Texture marked for update but no image data found` warnings every phone boot produced at HEAD
  (textures whose images were still downloading — they upload correctly later anyway).

Cost of the pass now: one `texParameterf` per texture (**41 writes** on the down-step, 42 on the
up-step, ~0.01 ms each), **0 uploads**.

### 1.2 Shadow maps are pre-allocated per size and swapped by reference (`quality.ts`, `main.ts`)

`applyShadows()` used to `dispose()` `shadow.map` and set it to `null` so three would rebuild the
depth target on the next render. Now every light keeps a **pool of depth targets keyed by edge
length** (`WeakMap<light, Map<size, WebGLRenderTarget>>`):

- `applyShadowSize()` puts the live target into the pool, sets `mapSize`, and then **re-points
  `shadow.map` at the pooled target** — three sees `map.width === mapSize` and never calls
  `setSize()`, so there is no dispose, no framebuffer rebuild and no depth-texture realloc on the
  frame of the step. Only a size that has never been seen falls back to the old path.
- the targets are built **once, behind the splash**, by `beginShadowWarm(size)` /
  `endShadowWarm(tok)` around an ordinary boot `render()`: begin parks the light on that size with
  `map = null`, the render lets three construct the target exactly as it would mid-run (same
  format, same compare function, same depth texture), end captures it into the pool and restores
  the light. `ladderShadowSizes()` decides which sizes to warm (the live preset's plus every
  preset the ladder can reach; a user-forced `?q=` warms only its own).

  *Why not call `renderer.shadowMap.render()` directly?* Because `currentRenderState` is a
  WebGLRenderer module-level that only `render()` sets — calling the shadow pass on its own throws
  `Cannot read properties of null (reading 'state')` **after** it has created and bound the new
  depth target, which leaves the renderer with a shadow map as its current render target
  (measured: `renderer.getRenderTarget()` stuck at 512×512 for the rest of the session, and every
  frozen-frame screenshot came back black). The begin/end pair around a real render is the same
  construction through three's supported path.

Boot cost: phone `sizes [1024, 512]` → **1** extra render, 11.4 ms; desktop `[4096, 512, 1024]`
→ **3** extra renders, 19.7 ms. Pool after boot: phone `[512, 1024]`, desktop
`[512, 1024, 2048, 4096]` (2048 is the size the light rig actually leaves live on the desktop).

### 1.3 Both terrain index variants are built once and swapped (`main.ts`)

`arena.dirt.setLod()` rebuilds the coarse index from scratch every call (a new `Uint32Array` plus a
GL buffer upload), and a preset step called it. `captureTerrainIndex()` now builds **both** index
buffers at boot — `setLod(1, true)` first (ruts.ts only pins its `fullIndex` when asked for stride 1
or forced), then `setLod(2)` to let ruts.ts build the coarse variant with its own winding/diagonal
rule, then `setLod(1)` to put the full one back — and `applyTerrainLod(stride)` is a pointer swap
(`geometry.setIndex`). Verified: index count **249 600 ↔ 62 400**, the same BufferAttribute objects
on the way down and back, no rebuild. The coarse buffer is also **drawn once by the boot warm-up
render**, so its GL buffer exists before any step (three creates a buffer on first draw).

`src/ruts.ts` is untouched: it still owns the geometry rule (the winding + diagonal that matches
Jolt's height-field diagonal); main.ts just keeps the two BufferAttribute references.

### 1.4 Shader variants: measured, and they are the same programs

`renderer.info.programs` reads **49 → 49** across a `balanced → performance` step (both tiers are
shadows-on / bloom-off / SMAA-off, and no other preset field changes a material define), so there is
nothing to warm on the phones. `prewarmShaderVariants()` therefore compiles **only** when a
reachable tier differs from the live one in `shadowsEnabled` — the one field that rebuilds material
programs — and reports `compiled: 0, tiers: []` for every shipped preset pair. (An unconditional
`renderer.compile()` for the other tiers cost 46 ms of boot and **27 extra programs** on the phones,
because `compile()` walks the objects the detail budget has hidden and the frame never draws.)

### 1.5 Ladder hysteresis (`quality.ts`)

The step was firing off the **boot**, not off steady state: the ladder stepped `balanced →
performance` at t = 4.5 s, i.e. during the first frames / the deferred wreck attach / the GLB
program compiles — that is the run that measured sim rate 0.887 with the ladder on and 0.9895 with
it held out. Changes:

| constant | before | after | why |
|---|---|---|---|
| `LADDER_BOOT_QUIET` | — | **6 s** | no verdict at all until the page has been running 6 s; the boot is the slowest thing the page ever does |
| `LADDER_UP_HOLD` | 5 s | **8 s** | 5 s let a device that had just been stepped down for being slow climb back on its first quiet patch |
| `LADDER_FLAP_WINDOW` | 12 s | **25 s** | a step-up that comes back down within 25 s counts as flapping (12 s missed a device that took 13 s to remember it was slow) |
| `LADDER_MIN_DWELL` | 10 s | **15 s** | minimum time between any two ladder changes |
| `LADDER_UP_HOLD_MAX` | 60 s | **120 s** | ceiling on the back-off |
| `LADDER_MAX_FLAPS` | — | **2** | after two flaps the ladder stops trying to climb for the rest of the session (`ladderState().canStepUp` reports it) |

`ladderState()` also publishes `flaps` and `bootQuietLeftS` so a probe can see why nothing fired.

### 1.6 Before / after at 6× CPU throttle

| | before (HEAD) | after |
|---|---|---|
| forced step, GL texture uploads | 25 `texSubImage2D` / **4 256 ms** | **0** |
| forced step, buffer uploads | 1 `bufferData` / 124.8 kB (terrain index) | **0** |
| forced step, longest frame | **4 402 ms** | **88.6 ms** |
| forced step, sim rate in the ±2.4 s window | **0.147** | **0.9965** |
| forced step back up (`performance → balanced`) | sim 0.994, 0 uploads (ratchet: it never restored anisotropy) | sim **0.9988**, 0 uploads, anisotropy restored 2 → 8 |
| forced step, programs compiled | 0 | 0 |
| ladder **on**, 40 s at 6× | sim **0.887**, dropped 0.646 s, worst frame **4 343 ms** | sim **0.9947**, dropped 0.341 s, worst frame **288 ms** |
| the ladder's own step, worst frame ±1.5 s around it | 4 343 ms | **61 ms** |

The 40 s "after" run was taken on a much busier host than the baseline (steady p50 41.5 ms vs
26.9 ms), so 0.9947 is the conservative side of the number.

## 2. Where the resolution budget goes now: the pixel-ratio sweep

Pass 4 set the phone cap to 2.0 and noted that native 3.0 "cannot be measured here". With the
dpr-3 proxy it can. Sweep at `balanced`, driving, resolution scaler **pinned at 1.0** (so the cap is
what is measured, not the scaler moving underneath it), 12 s per cap in one page session so the
caps are compared under the same host load:

**4× CPU throttle**

| cap | drawing buffer | Mpx | frame p50 | p95 | `render()` p50 | body p50 | GPU p50 (gl.finish) | sim rate | dropped |
|---|---|---|---|---|---|---|---|---|---|
| 2.0 | 780×1688 | 1.32 | 16.8 | 23.9 | 5.9 | 4.8 | 5.9 | 0.9999 | 0 |
| 2.25 | 877×1899 | 1.67 | 16.8 | 28.9 | 6.1 | 4.7 | 6.5 | 1.0010 | 0 |
| 2.5 | 975×2110 | 2.06 | 16.9 | 25.2 | 5.8 | 4.9 | 6.2 | 0.9993 | 0 |
| 2.75 | 1072×2321 | 2.49 | 16.9 | 24.0 | 6.1 | 4.6 | 6.0 | 1.0001 | 0 |
| 3.0 | 1170×2532 | 2.96 | 16.8 | 24.1 | 5.8 | 4.9 | 5.9 | 1.0014 | 0 |

**6× CPU throttle**

| cap | frame p50 | p95 | `render()` p50 | body p50 | physics p50 | sim rate | dropped |
|---|---|---|---|---|---|---|---|
| 2.0 | 27.4 | 48.8 | 12.0 | 8.4 | 7.1 | 0.9930 | 0.092 |
| 2.25 | 28.6 | 50.6 | 12.1 | 9.0 | 7.7 | 0.9901 | 0.132 |
| 2.5 | 28.0 | 48.8 | 12.0 | 8.4 | 7.1 | 0.9893 | 0.125 |
| 2.75 | 25.7 | 48.9 | 11.8 | 7.9 | 6.7 | 0.9944 | 0.067 |
| 3.0 | 27.7 | 47.5 | 11.8 | 8.5 | 7.2 | 0.9943 | 0.075 |

**Nothing on this instrument scales with the cap.** From 1.32 Mpx to native 2.96 Mpx: `render()`
CPU 5.8–6.1 ms at 4× and 11.8–12.1 ms at 6×, GPU time 5.9–6.5 ms, frame p50 16.8–16.9 ms, sim
rate 0.999–1.001 with **zero** dropped time. The proxy's GPU (an RTX 2060 SUPER) is not fill-bound,
so the sweep can neither confirm nor rule out a fill cost on an A19 Pro — **native 3.0 is
unmeasured, not disproven.**

### The value shipped: `balanced.pixelRatioCap = 2.5`

- 975 × 2110 = **2.06 Mpx**, 5/6 of native, **+56 % pixels** over pass 4 (780 × 1688).
- It satisfies the acceptance bar on the numbers that exist: 4× sim rate 0.9993 with 0 dropped
  time and p50 16.9 ms; 6× p50 28.0 ms — inside run-to-run noise of cap 2.0 (27.4 ms) and lower
  than 2.25 (28.6).
- It is the highest cap that still leaves margin against the one cost that cannot be measured here:
  the dynamic scaler's floor (`minScale 0.5`) is **1.25**, still above the 1.0 that shipped before
  pass 4, so a phone that cannot hold 2.5 lands on something crisper than the old default and the
  ladder still has `performance` (cap 1.0) below it. At 3.0 the floor would be 1.5 and the frame
  would be paying 44 % more pixels than 2.5 for a cost this box cannot see.
- Going to native 3.0 on a real device is one line (`BALANCED.pixelRatioCap`) or
  `__MJ.quality.setPresetOverride({ pixelRatioCap: 3 })` — the probe hook added for this sweep.

### The dynamic scaler on this host, honestly

With the scaler active, a 35–45 s run at 4× walks the scale to its floor on **this** host at
**every** cap, including cap 2.0 and including HEAD with the pass-4 code (`minScale` 0.5, end dpr
1.0 at cap 2.0 / 1.25 at cap 2.5). Measured this session: HEAD cap 2.0 → whole-run p50 17.0, p95
31.5; this build cap 2.5 → p50 17.6, p95 35.4; both sim rate 0.997–1.000 with **0** dropped time.
The droop is the host (frames landing on 2 vsyncs — p95 ≈ 2 × p50 — which is `emaMs > 22`), not the
cap: pass 4's "holds dpr 2.0 for 40 s" was measured on a quieter box. What matters for the player is
that the **sim rate holds and nothing stalls**; the resolution the scaler lands on is still crisper
than pass 4's floor.

## 3. Verification

- `npx tsc --noEmit -p tsconfig.json` → clean, exit 0.
- **Phone boot: 0 errors**, and **0–12 warnings** depending on how far the texture downloads have
  got when the QualityManager is constructed. Every one of them is the pre-existing
  `Texture marked for update but no image data found`, and the source is `ownTexture()` in
  `src/trackTerrain.ts` (the dirt + apron material clones, up to 8 of them, marked while their
  JPEGs are still in flight). Under the same probe HEAD emits **22** — my anisotropy pass no longer
  contributes any (it skips a texture with no image, §1.1). The `ownTexture()` clones are
  deliberately left alone: a clone that is never marked pins `version` at 0 and the dirt would
  never upload at all. Desktop boot: 1 warning, 0 errors — the pre-existing ANGLE/D3D11 info-log
  `warning X3577: value cannot be NaN` on the NaN-scrub shader, identical at HEAD.
- **Physics untouched**: no file outside `src/quality.ts`, `src/main.ts`, `docs/` is in the diff.
  0–28 mph through the real input path (`__MJ.press('w')` + `stepAssisted`, 3 reps): **2.142 /
  2.050 / 2.033 s, contacts [4, 4, 4]** (pass 4: 2.033 / 2.050 / 2.050 s).
- **4× CPU throttle**, dpr-3 proxy, cap 2.5, driving with the ladder live: 20 s run → sim rate
  **1.0036**, dropped 0.075 s, one ladder step (taken while the host was loaded: frame p50 38.9 ms
  against 16.9 ms for the same preset in the §2 sweep); 45 s runs at 4× measured sim
  **0.9966–1.0001** with **0** dropped time at caps 2.0 and 2.5 (the resolution scaler walks to its
  floor on this host — see §2).
- **Desktop `high`** (1280×800 dpr 2, unthrottled driving, 12 s): **p50 16.7 / p95 17.6 / p99 18.5
  ms**, `render()` p50 3.1 ms, body 1.1 ms, sim rate **1.0001**, dropped 0, buffer 2560×1600, SMAA
  on, bloom on, `antialias: false`, shadow map 2048 live (preset 4096), anisotropy 16, crowd 1.0,
  dust 1.0, `propCull` 0 — every preset value byte-identical to pass 4 (p50 16.7 / p95 17.3 /
  p99 17.6). A/B on the same scenario with changes stashed: HEAD calls 328 / tris 1 715 k vs this
  build 227 / 1 305 k (the drive simply went somewhere else — `propCull 0` means the desktop draws
  the whole field), so nothing was hidden to buy a number.
- **Screenshots** (`scratch/mj/crisp2/`), same pose, loop frozen, camera fov 62 at (0.6, 5.6,
  −20.5) looking at (0, 2.4, −12), truck parked at (0, 3.37, −12), UI hidden:
  - `before_dpr20_chase.png` (cap 2.0, buffer 780×1688) and `after_dpr25_chase.png` (cap 2.5,
    buffer 975×2110) — 1170×2532 device pixels each. Alignment check: blurred mean |Δ| **0.40/255**
    full frame, 0.87 in the 3D centre, correlation **0.9997** (same frame, same camera).
  - Sharpness (Laplacian variance): full frame **51.5 → 80.5 (+56 %)**, centre 3D crop **161 →
    247 (+53 %)**, truck crop **192 → 290 (+51 %)** — pass 4's own metric, so it is comparable to
    its 190 → 692 for dpr 1 → 2.
  - `ab_chase_2x.png` (2× crops, top = 2.0, bottom = 2.5). Vision judgment: the 2.5 crop is
    sharper — tighter anti-aliased cage/tire edges, finer ground grain where the 2.0 crop shows
    chunky upscaled texels — "a subtle to modest improvement", **no artefacts** (no ringing, no
    moiré, no blocking).

## 4. What still keeps it from looking desktop-crisp

1. **2.5 is 5/6 of native, not native.** The remaining 1/6 is one constant, and it is the one
   number this box cannot measure (§2).
2. **The dirt is a 1 k texture tiled every 4.5 m.** Unchanged by resolution: the ground is the
   largest surface in frame and its texel density is the asset's, so past ~2.5 the dirt stops
   getting sharper and only the geometry edges do. A 2 k/4 k dirt set or a detail map is the next
   real win, and it is an asset job.
3. **The crowd is 20-triangle boxes and the wrecks are low-poly GLBs** — blocky at any dpr.
4. **No SMAA / temporal AA on the phone** (3 fullscreen passes): MSAA 4× fixes silhouettes but not
   specular sparkle or dirt shimmer.
5. **MSAA 4× is the hardware default sample count**; WebGL cannot ask for more.
6. **Bloom is off on the phone**, so highlights are harder-edged than on desktop.
7. **The hero body is 45 k triangles of panel + fibreglass liner** and the wheels ~84 k; a ~60 k
   mobile truck LOD is still the biggest remaining asset win.
8. **`performance` caps anisotropy at 2** (by design, for weak Android). It is now restored on the
   way back up (`balanced` 8), but a phone that has laddered down is on a softer ground until then.
9. **`propCull` / `terrainLod` are unchanged**: the ladder step is free now, but stepping down still
   trades the field's detail for headroom, and `performance` still draws the half-resolution dirt.

## 5. Measurement traps found in this pass

- **`requestAnimationFrame`'s timestamp argument is not wall clock.** It is the vsync time the frame
  was *scheduled* for, so a 4.4 s main-thread block reads as a tidy 33 ms cadence. Push
  `performance.now()` inside the callback instead — that is what turned "no frame over 2× p50" into
  the real 4 402 ms.
- **A forced step is not the first step.** The anisotropy re-upload only happens the first time the
  cap is lowered in a page's life: the second run in the same page measured **0** `texSubImage2D`
  for a `balanced → performance` step because the ladder had already capped the textures. Every
  "before" number here is from a **fresh page**.
- **three's `shadowMap.render()` cannot be called outside `renderer.render()`** — it throws
  `Cannot read properties of null (reading 'state')` after binding the target it just created, and
  the renderer then draws into a shadow map for the rest of the session (`getRenderTarget()` stuck
  at one size, frozen-frame screenshots black). Use `beginShadowWarm` / a real render /
  `endShadowWarm`.
- **`texture.anisotropy` is part of three's texture cache key**, not just a sampler parameter:
  `needsUpdate` on it is a full re-upload. Write the GL parameter through
  `renderer.state.bindTexture` + `gl.texParameterf` instead.
- **ruts.ts `setLod` captures `fullIndex` only when asked for stride 1 (or forced).** Calling
  `setLod(2)` first and `setLod(1)` after pins the **coarse** buffer as "full" — measured: index
  count 62 400 at every preset, i.e. the dirt silently dropped to a quarter of its triangles for the
  whole session. `setLod(1, true)` first.
- **A frozen-frame screenshot needs a render *and* the compositor.** With `preserveDrawingBuffer:
  false`, one `render()` followed by `Page.captureScreenshot` can capture a cleared buffer (a
  14 kB PNG); a `requestAnimationFrame` loop that re-applies the pose and calls `render()` every
  frame, left running for ~2 s before the capture, is reliable. Verify the pair numerically
  (blurred mean |Δ| < 1/255) before trusting any "before/after" claim.
- Another agent was committing to the same tree during this pass (HMR full reloads mid-run, host
  CPU contention). Run-to-run p50 varied by ±0.8 ms and the 40 s "after" run's steady p50 was 41.5
  ms against the baseline's 26.9; the sweep was therefore run as **interleaved caps in one page
  session**, and every GL-upload / allocation claim is a counter, not a timing.
