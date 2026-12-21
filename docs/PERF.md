# Performance: what is left to fix (parent-side, in priority order)

`src/quality.ts` already handles the adaptive part at runtime: pixel-ratio cap, dynamic
resolution, shadow-map size, bloom/SMAA toggles + bloom target scale, `InstancedMesh.count`
scaling, texture anisotropy cap. This document lists what the adaptive system **cannot**
reach — the costs baked into the existing files.

Everything below is for the parent to apply. Numbers marked *(measured)* come from a live
probe of the dev build on `http://localhost:8777` via `window.__MJ`:

| metric | value *(measured)* |
|---|---|
| `renderer.info.render.calls` per frame (info.autoReset = false) | **1,118** |
| triangles per frame, main pass + shadow pass | **2,528,814** (≈1.16 M + ≈1.37 M) |
| scene meshes / shadow casters | 530 / **387** |
| distinct materials / shader programs / textures | 87 / 48 / **103** |
| lights in the scene | **7** (hemisphere, key dir, 4 floods, rim spot) |
| crowd InstancedMesh | **12,077 instances × 56 tris = 676 k tris** (58 % of the main pass), `frustumCulled = false` |
| dirt clods InstancedMesh | 420 × 20 tris |
| key shadow map | 4096², ortho ±34 / ±30, near 1 far 130 |
| post passes enabled | RenderPass → UnrealBloom(0.26/0.7/0.9) → OutputPass → SMAA |
| points submitted every frame | **2,800** (dust 1,400 + fireworks 1,400) |

The probe was headless software-GL, so only GPU-independent counts are used — no timings.
Note: `renderer.info.autoReset` is `true` by default, so the composer's final SMAA quad
resets the counters and `renderer.info.render.calls` reads `1`; set it to `false` and call
`renderer.info.reset()` once per frame before `render()` to profile.

---

## P0 — do these first (iPhone heat/frame budget)

1. **Crowd: cull it, then thin it.** `src/arena.ts :: buildStadium()` builds one
   `InstancedMesh` of ~12 k spectators with `inst.frustumCulled = false` → all 676 k
   triangles are vertex-processed every frame, including the two thirds of the bowl behind
   the chase camera. Split it into 4–8 per-quadrant `InstancedMesh`es (same geometry and
   material, one matrix block each), set `frustumCulled = true` and
   `geometry.boundingSphere` large enough per quadrant. Then wire it into
   `QualityManager.crowdInstances` (already supported: 0.6 / 0.35 → 7.2 k / 4.2 k).
   Also drop the crowd figure geometry from 56 → ~20 tris for the `balanced` preset.

2. **`src/ruts.ts :: flush()` recomputes the whole dirt grid every dirty frame.**
   `geo.computeVertexNormals()` walks all 151 × 91 = 13,741 vertices (27,000 triangles)
   and `posAttr.needsUpdate` / `colAttr.needsUpdate` / `normAttr.needsUpdate` re-upload
   three full buffers (~330 KB) even when one rut moved. Restrict the normal recompute to
   `[minI-1 … maxI+1] × [minJ-1 … maxJ+1]` and upload with
   `posAttr.addUpdateRange(offset, count)` + `posAttr.clearUpdateRanges()` (three r159+)
   per touched row. Cheapest big CPU win in the frame loop.

3. **`src/main.ts :: MAX_STEPS_PER_FRAME = 6` → `3`.** At `FIXED_DT = 1/120` a 60 fps frame
   needs 2 steps. The cap only triggers after a hitch, and then it runs 6 Jolt steps (each
   with a raycast-vehicle update) inside the frame that is already late, so the next frame
   is late too. 3 keeps the sim catch-up without the death spiral.

4. **`src/arena.ts :: createArena()` key light — `key.shadow.mapSize.set(4096, 4096)` →
   `2048` (desktop) / `1024` (iPhone), and shrink the ortho frustum.** `QualityManager`
   resizes the map at runtime, but the 4096² depth target (64 MB) is allocated before it
   gets a chance — pass `preset.shadowMapSize` in at construction instead. The shadow camera
   at `left/right ±34, top/bottom ±30` covers the whole bowl; nothing that casts a shadow
   is outside the dirt + apron, so `±32 / ±24` with `far 130 → 96` recovers the texel
   density you lose going to 2048.

5. **5 × 2k PBR sets ≈ 327 MB of texture memory.** `src/assets.ts :: loadSet()` always
   fetches `*_diff_2k.jpg` / `*_nor_gl_2k.jpg` / `*_arm_2k.jpg` (15 textures at 2048²,
   16 MB each + mips). Ship `_1k` variants and pick the suffix from the preset
   (`?q=`), and on `performance` skip `muddy_tracks` + `rubber_tiles` entirely (they never
   fill the screen). 1k → ~82 MB. This is the biggest iOS jetsam / boot-time risk, not just
   a bandwidth one.

6. **`src/main.ts :: new THREE.WebGLRenderer({ antialias: true })` → `antialias: false`.**
   `EffectComposer` allocates its buffers as `new WebGLRenderTarget(w, h, { type:
   HalfFloatType })` with **no `samples`**, so on the composer path the scene is never
   rendered into the multisampled backbuffer — SMAA is the only AA that does anything. MSAA
   on the default framebuffer costs a 4× multisampled canvas + a resolve per frame for
   nothing. (If you want to keep AA on the composer-null fallback, create the renderer with
   `antialias: false` and rely on `renderer.render(scene, camera)` … which then has no AA —
   an `FXAAPass` in the composer-null path is cheaper than 4× MSAA.)

7. **`src/arena.ts :: createArena()` props — 22 `GLTFLoader.load()` calls, 4 URLs repeated.**
   `place()` re-loads `prop-barricade/barricade.glb` 9×, `prop-cones/cones.glb` 5×,
   `old_tyre_1k.gltf` 4×, `concrete_road_barrier_02_1k.gltf` 3× — `THREE.Cache.enabled` is
   `false` by default, so each call re-parses the GLTF and uploads its own copy of the
   textures (this is why the probe reports 103 textures; ~60 of them are duplicates). Either
   set `THREE.Cache.enabled = true` once in `main.ts` (one line) or load each URL once and
   `clone()` it. 22 parses → 6.

## P1 — clear wins once P0 is in

8. **7 lights × 87 MeshStandard/MeshPhysical materials.** `src/arena.ts :: createArena()`:
   `new THREE.HemisphereLight(0x2b3b5c, 0x241a12, 0.36)`, the key `DirectionalLight`, four
   `new THREE.SpotLight(0xffe9c8, 1500, 80, 0.62, 0.75, 1.5)` floods, and the
   `new THREE.SpotLight(0x9db8ff, 700, 90, 0.7, 0.9, 1.6)` rim. Every extra light is a
   full BRDF + attenuation block in every lit fragment. Cut the floods from 4 → 2 (opposite
   corners, `intensity 1500 → 2200` to keep the exposure) or fold them into the hemisphere
   (`0.36 → 0.45`). Keep the key (it casts the shadow) and the rim (the only cool light).

9. **Bloom runs at full canvas resolution.** `src/main.ts` — `new UnrealBloomPass(new
   THREE.Vector2(vw, vh), 0.26, 0.7, 0.9)`: `UnrealBloomPass.setSize()` halves internally
   and then blurs 5 mip pairs, so the source size is the cost. Pass
   `new THREE.Vector2(vw * 0.5, vh * 0.5)` (or let `preset.bloomScale = 0.5` do it) and
   lower `strength` 0.26 → 0.18 to compensate for the smaller kernel footprint. 4× less
   bloom fill.

10. **Fireworks are allocated and drawn from boot.** `src/fx.ts :: Fireworks` allocates
    5 × 1,400 `Float32Array`s, a `BufferGeometry` and a `Points`, and `main.ts` constructs
    it at load (`const fireworks = new Fireworks(scene)`) — the probe shows
    `renderer.info.render.points = 2800` (dust 1,400 + fireworks 1,400) every frame although
    nothing fires until a run ends. Build the buffers lazily inside `burst()` (`ensure()`),
    and cap `MAX_P` at 700 on the `balanced` preset.

11. **Dust cap is unreachable.** `src/dust.ts :: MAX_PARTICLES = 1400` and
    `readonly max: number = MAX_PARTICLES`: the pool is seeded from the constant, so writing
    `dust.max` (which `QualityManager` does when the field exists) has no effect. Add
    `setCap(n)` — or make `spawn()` return early when `this.live.length >= this.cap` — with
    the ladder 1400 / 800 / 400. `QualityManager.applyDust()` calls `setCap(n)` if present,
    so no further wiring is needed.

12. **HDRI / PMREM on mobile.** `src/assets.ts :: loadMaterials()` awaits
    `HDRLoader().loadAsync('…stadium_01_1k.hdr')` then `PMREMGenerator.fromEquirectangular`
    → `scene.environment`, with `scene.environmentIntensity = 0.55` and `envMapIntensity`
    3.0 on `chrome` and `paint`, 2.4 on `spring`, 2.2 on `glass`, 2.0 on `rim`. The
    cube-UV IBL lookup is the most expensive branch of `MeshPhysicalMaterial`. On
    `performance`, skip the HDRI entirely (`scene.environment = null`) and raise the
    hemisphere to 0.45; on `balanced`, halve those five values (3.0 → 1.5, 2.4 → 1.2,
    2.2 → 1.1, 2.0 → 1.0). `scene.background` is a canvas texture — keep it, it is cheap.

13. **387 of 530 meshes have `castShadow = true` → ~390 of the 1,118 draw calls and 1.37 M
    of the 2.53 M triangles are the shadow pass.** Trim the caster list: in
    `src/truck.ts :: createTruck()`, turn `castShadow` off for the sub-centimetre parts —
    the four `hood-pin`s, two `hood-hinge`s, four `light-pod` housings, the exhaust pipes
    and the axle shafts — and merge the static cage/rail/bar meshes per material; in
    `src/crush.ts :: buildCars()` do the same for the interior meshes of the 12 GLB wrecks.
    Every caster is drawn twice.

14. **`renderer.shadowMap.autoUpdate = false`** (`src/main.ts` renderer setup) with
    `renderer.shadowMap.needsUpdate = true` set only when the scene actually moved. In the
    menu phase the 4096² (or 2048²) map is re-rendered every frame for a completely static
    scene — flip `autoUpdate` off while `game.phase === 'menu'` and set `needsUpdate = true`
    when leaving it. Keep `PCFShadowMap`; do not switch to `PCFSoftShadowMap` (more taps).

## P2 — polish

15. **Bowl tessellation.** `src/arena.ts :: BOWL.seg = 112` is used for 26 `ringStrip` +
    26 `ringRiser` + 8 × 26 aisle strips. Cut to `72` and skip the aisle strips above row
    14 (those rows are >40 m away and sub-pixel). Also drop `frustumCulled = false` on the
    clod `InstancedMesh` in `src/ruts.ts` — 420 × 20 tris are always submitted.

## Boot: the watchdog is a heartbeat, not a stopwatch

The inline watchdog in `index.html` used to be one fixed 15 s timer from page parse ("if
`window.__MJ` has not appeared in 15 s, show the red 'the game did not start' banner with RETRY").
That is a race against the network, not a health check: a cold iPhone has ~105 MB of GLBs, 2k
textures, the Jolt wasm and its shader compiles to get through, and when that took 16 s the player
was told the game had not started — with "(last step: loading wreck models…)" — while the boot was
in fact still working. RETRY then worked, because by then the HTTP cache held everything.

What it does now (`index.html` watchdog + `src/bootProgress.ts`):

| rule | value | what it means |
|---|---|---|
| `STALL_MS` | 15 s | nothing has reported progress AND the main thread was idle → a real hang |
| `SOFT_CAP_MS` | 45 s | a soft beat ("a request is in flight") buys up to this much silence |
| `SOFT_FRESH_MS` | 8 s | a soft beat older than this is not "in flight" any more |
| `PREBOOT_MS` | 30 s | before the first heartbeat: the bundle + wasm are still arriving |
| `WALL_CAP` | 60 s touch/narrow, 30 s desktop | writes a "still loading — N s" note INTO the splash |
| `BUSY_GAP_MS` | 4 s | a watchdog tick that arrives this late means the main thread was busy: credited as work |

* Every `progress(pct, label)` in `main.ts` is a beat, and so is every finished asset:
  `installBootHeartbeat()` wraps three's `DefaultLoadingManager`, which every GLTFLoader /
  TextureLoader in the game reports to, so the clock resets once per finished texture or GLB
  without a single loader call site changed.
* `keepAlive(ms)` / `bootSoftBeat()` are the honest "one big request is in flight" beats (Jolt's
  wasm, the wreck GLBs). They cannot hide a hang: the 45 s ceiling still applies.
* The wall cap does **not** fail the boot — the splash keeps loading and just says how long it has
  been. Only a stall (or a thrown error, or a script that failed to load) shows the RETRY banner.
* A `fail()` now names the stage and how long it was quiet:
  `boot stalled: no progress for 15 s while at "settling the dirt…" (20 s since the page started,
  84 progress report(s)) — last steps: …`.

### Off the critical path

The crush wrecks, the Cookies pack and the track's paint layer are no longer awaited before the
first frame (`main.ts` → `attachDeferred()`, via `createArena(..., { deferWrecks, deferDecals })`):
the wreck GLBs start downloading at the top of `main()` so they overlap the whole boot, the arena
registers them through `arena.wrecks.register(models)` once the first frame is up, and the Cookies
pack + decals settle whenever their files do. `loadCarModels()` fetches its four GLBs in parallel
(it used to await them one after another) and `THREE.Cache.enabled` is set before any loader runs,
so nothing is fetched twice (measured: 134 resource entries, 0 duplicated urls).

Measured on the dev server, 390x844 dpr2 iPhone UA, cache disabled, 6x CPU throttle (cold):

| | before | after |
|---|---|---|
| menu up (`__MJBOOT.done`) | 27.0 s (and the 15 s watchdog banner had already fired at 15.7 s) | 20.9 s |
| banner | RED, "the game did not start (last step: rolling out Son-uva Digger…)" | none |
| longest inter-progress gap during the boot | n/a (fixed 15 s timer) | 1.4 s |
| crush wrecks on the field | before the menu (blocking) | 2.8 s after the menu |
| first frame (shader compile, after `done`) | — | +10.9 s main-thread block, credited as work |

Read the timeline from a live page: `__MJ.boot()` → `{ elapsedMs, stage, sinceStageMs, pending,
stages: [[ms, name], …], watchdog: { done, failed, stage, ticks, warned, lastError, … } }`.

### The beatless stretches (the "stopped making progress at loaded track…" report)

The heartbeat only ever fired at `itemEnd` — i.e. per FINISHED asset — so any long stretch that was
not finishing assets was silent, and the label left on screen was the last small file that landed.
That is what a phone showed as `boot stalled: no progress for 15 s while at "loaded track/…"`
(the shared `assets/models/track/*.glb` props finish early; the 3.1 MB body GLB, the prop GLBs and
the arena build come after them). Measured on the phone proxy, the stretches with no beat of their
own were:

| stretch | measured (6x throttle) | why it was silent |
|---|---|---|
| a big GLB streaming in | up to **24.7 s** of hard-beat silence (858 kB prop at 45 kB/s) | the manager beats on `itemEnd` only |
| the arena build (`arena.ready`) | 3-6 s, in chunks | terrain.json/props.json/GLB awaits + the collider and merge blocks report nothing |
| the shader warm-up | **4.8 s** (one synchronous block) | `renderer.compile()` + the first render beat nothing at all |

Fixes (no watchdog knob was loosened — `STALL_MS`/`SOFT_CAP_MS` are unchanged):

* `src/bootProgress.ts` hooks `THREE.FileLoader.prototype.load` and beats on each streamed chunk
  (soft, rate limited to 1/s, `bytes`/`lastByteAgoMs` in `__MJ.boot()`). A request that never sends
  a byte buys nothing, so a hung download still banners at 15 s.
* `src/main.ts` beats where the work is: `stadium built`, `field ready`, `shaders up (N programs,
  ms)`, `menu wired`, plus `watchFieldBuild()` — a 1 s watcher on the arena's OWN counters
  (`terrain.loaded`, `props.colliders`, `props.ready`, scene children) that beats only when one of
  them moves. There is a `yieldToUi()` (a macrotask, not rAF: rAF costs 0.5-1 s each on the
  throttled proxy) after the arena build, after the warm-up and before `progress(100)`.
* `index.html` adds one pre-module heartbeat: a capturing `load` listener on the entry `<script>`
  sends a soft beat when the bundle has landed, so a slow download of the code itself is no longer
  indistinguishable from a boot that never started (the 30 s pre-boot window stays the hard rule).
* Explicitly NOT done: no credit for "the ticks arrived late". Under a 6x CPU throttle the
  watchdog's own 500 ms poll lands every ~3.5 s while the thread is idle, so tick lateness cannot
  tell work from a hang — an accumulated-lateness credit let a fetch that never settles sit for 95 s
  without a banner. (Comment left in `watch()` so nobody re-adds it.)

Measured after, dev server, 390x844 dpr2 iPhone UA, cache + site data cleared, 6x CPU throttle:
menu up 16.4 s (was 17.8 s), banner never appears, **longest inter-beat gap 4.81 s** (the shader
warm-up, bracketed by beats on both sides; every other gap <= 1.34 s), 0 console errors,
23.2 MB counted through the byte beat. Forced hangs still fail loudly: a `props.json` fetch that
never settles banners at 17 s of quiet with the stage and the last steps, and RETRY recovers the
boot (verified: banner -> RETRY -> ready in 15.5 s warm, 6x throttle). A GLB trickling in at
45 kB/s for 28 s (24.7 s without a hard beat) no longer banners.
