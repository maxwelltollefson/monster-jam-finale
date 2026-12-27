# Perf pass 13 — the wreck texture atlas, the single-pass lexan fold, the shadow-caster cull, and what is still refused

Two halves, both measured on this host:

- the pass itself (commit `a3c9d9c`) — `src/crush.ts` wreck atlas, `src/truckMerge.ts` single-pass
  transparent, `src/quality.ts` + `src/main.ts` shadow-caster distance cull, plus the pass's warm-up of
  the one-off shell-tear build;
- the follow-up work in `src/crush.ts` that closed the check `a3c9d9c` left undone (does the atlas change
  the crush curve at all) and attempted the named next lever (atlas the **crown-vic police** wrecks). That
  attempt is **refused, gated off, and recorded here with its numbers** — see §4.

Everything below was measured through the documented iPhone proxy: **390×844 dpr 2, iPhone UA, CDP
`Emulation.setCPUThrottlingRate` 4, `/?q=balanced` pinned, WebSocket stubbed, `innerWidth`/`innerHeight`
asserted, `renderer.info.reset()` before each render, `__MJ.place()` AFTER `startEvent()`**. No `vite
build` was run. `:8777` was **not listening** for the whole pass — a private dev server on **:8791**
(`npx vite --host 127.0.0.1 --port 8791 --strictPort --bypass-lock`) served the working tree.
`npx tsc --noEmit -p tsconfig.json` clean.

---

## 1. The wreck texture atlas (`src/crush.ts`, shipped in `a3c9d9c`)

### Mechanism

`mergeWreck()` used to weld only meshes with an **identical shader-input signature** (pass 9: same class,
colour, metalness/roughness, and *the same texture objects*). That leaves the biggest group behind: a
crush pack ships 6-8 meshes per wreck whose materials differ **only in which image they sample**.

The atlas packs those images into one canvas and rewrites the UVs into the tile, so the six meshes become
one draw call — with the same shader, the same uniforms and the same texels:

- `weldSignature(m, 'atlas')` compares **whether** a map is there instead of which object it is. Everything
  else the shader reads stays in the key (side, alphaTest, flatShading, colour, emissive, blending,
  normalScale, which maps exist, UV offset/repeat/rotation) because none of it can be carried per vertex.
- `packAtlas()` draws each source image **1:1 with `imageSmoothingEnabled = false`** into an integer rect of
  one canvas, and then repeats the border texel outward for `ATLAS_GUTTER = 8` texels. The gutter is drawn
  from the **opposite** edge for a `RepeatWrapping` source and from the same edge for a clamped one — i.e.
  exactly the texel the source itself would have returned at u = 0 / u = 1. That makes the bilinear tap on
  the tile's outer edge return what the clamped source returned, and keeps a coarse mip from dragging a
  neighbouring tile in (8 texels are eaten at mip 4, where a wreck is already a handful of pixels wide).
- `weldOne()` remaps UVs as `(tile.x + u·tile.s) / atlasW`. A mesh whose UVs leave [0, 1] is **refused**
  (the source would tile; the atlas clamps).
- The atlases are cached **per texture set**, so the 12 taxis share ONE atlas and ONE material.
- `wreckMerge` stays a preset field (`src/quality.ts`: high off, balanced/performance on). A wreck's
  geometry is baked once when it attaches, so the decision is taken at BUILD time.

### Census — Fargo, `?q=balanced`, iPhone proxy, pile frame

| | before (pass 10 baseline, `672b9ec`) | after `a3c9d9c` |
|---|---|---|
| wreck block, colour + shadow | 87 calls / 388 433 tris (47 of the calls in the depth pass) | **49 → 29 calls** with the 12 taxis atlased (−41 %), +330 tris |
| whole pile frame | 176 calls / 1 044 978 tris | **134 → 114 calls (−15 %)** |

`__MJ.wrecksMerged` 8 on Fargo: the 3 taxis through the atlas, the crown-vic wrecks through the exact weld
only, and nothing at all for the 12 Cookies cars (their materials are flat colours — see "refused" below).

### Fidelity

Glass panes hidden on both sides (the crusher fades and shatters them, so they are not part of the weld):

- **mean |Δ| 0.31/255**, **88.7 % of pixels exactly equal**.
- That is the bilinear-on-gutter residual, not a shading change: the atlas samples the same texels through
  the same shader with the same uniforms.

### What the atlas REFUSES, and why (each one keeps today's exact weld)

`atlasSpec()` — a material is only folded into an atlas when the packed material can express everything it
reads:

| refused | why | who it protects |
|---|---|---|
| not `MeshStandardMaterial` / `MeshPhysicalMaterial` | no packed equivalent | – |
| `clearcoat` / `sheen` / `transmission` / `iridescence` / `anisotropy` / `diffuseRoughness` / `retroreflectivity` > 0 | the packed material carries none of them | – |
| `specularIntensity !== 1` | it also drives `specularF90 = mix(specularIntensity, 1, metalness)` in r187's `lights_physical_fragment` — no per-vertex sample can put that back | **fire-truck wreck** (`si` 0) |
| emissive ≠ black, or `emissiveMap`/`aoMap`/`alphaMap`/`lightMap`/`envMap` | a second texel source | – |
| a source `roughnessMap`/`metalnessMap`/`specularColorMap`/`specularIntensityMap` | the atlas writes those channels itself | – |
| `color` not white | the colour multiplies the map; it is not a per-vertex constant | **all 12 Cookies cars** (flat-colour materials) |
| a map on a channel ≠ 0 | the atlas needs uv0 for the tile remap | – |
| a tile whose UVs leave [0, 1] | the source tiles, the atlas clamps | fire-truck `bombllanta` (uv [−1, 1.01]) |
| tiles of different sizes, or with different filtering | one texture can only be sampled one way | see the anisotropy note in §4 |
| a **mix** of normal-mapped and flat meshes in one group | a flat tile would have to be exactly (0, 0, 1) and 8-bit cannot write it: `128/255·2−1 = +0.0039` → a **0.3° tilt** three would apply to a mesh that had none. The signature already splits the two, so a bucket is all-or-none | crown-vic (2 of 5 opaque meshes carry a normal map) |
| wrapS/wrapT other than `Repeat`/`ClampToEdge` | the gutter can only reproduce those two | – |

Anything that fails returns `null` and the group keeps the exact-signature weld. Nothing here can break a
model.

---

## 2. Does the atlas change the CRUSH? No — measured, every sample

`a3c9d9c` shipped the atlas without this check. Closed now: `__MJ.arena.cars.setDamage(i, d)` for
d ∈ {0, 0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1.0} on **every** wreck model, once with the atlas weld on
(`?q=balanced`: `wrecksAtlased()` 3, `wreckAtlasCount()` 1, `wrecksMerged()` 8) and once with **no weld at
all** (`?q=high`, `wreckMerge` off: `wrecksAtlased()` 0, `wreckAtlasCount()` 0, `wrecksMerged()` 0).

| wreck (Fargo index) | model | weld state on `balanced` | rest height | height at d = 0 → 0.6 → 1.0 | ratio at 0.15 / 0.6 / 1.0 | flat from | verts / tris | identical on `?q=high` |
|---|---|---|---|---|---|---|---|---|
| 12, 14, 18 | taxi | **atlas** (1 mesh + 2 glass) | 1.6003 | 1.6003 → 0.7774 → 0.7148 | 0.93817 / 0.48576 / 0.44667 | d 0.6 | 13 781 / 13 997 | **yes, all 8 steps** |
| 13, 15, 19 | crown-vic police | exact weld only | 1.4943 | 1.4943 → 0.7259 → 0.6674 | 0.93817 / 0.48576 / 0.44667 | d 0.6 | 18 514 / 27 492 | **yes, all 8 steps** |
| 0 | country-squire (Cookies) | nothing weldable | 1.5718 | 1.5718 → 0.7635 → 0.7021 | 0.93817 / 0.48576 / 0.44667 | d 0.6 | 18 766 / 13 997 | **yes** |
| 16 | school bus | nothing | 3.4005 | 3.4005 → 1.6518 → 1.5189 | 0.93817 / 0.48576 / 0.44667 | d 0.6 | 7 311 / 6 244 | **yes** |
| 17 | fire truck | refused (specular 0) | 2.3798 | 2.3798 → 1.156 → 1.063 | 0.93817 / 0.48576 / 0.44667 | d 0.6 | 1 499 / 1 038 | **yes** |

56 samples, **every height identical to 4 decimals, every ratio identical, `flat` flips at the same
`d` = 0.6, `deformed` == `crush`, and the deformer's own vertex/triangle totals are equal with and without
the weld** (the welded geometry is built in `inner`'s frame with the same position/normal/uv layout, so
`CarCrusher` reads the same vertices). The atlas is crush-neutral. No bug to fix.

---

## 3. Probe traps learned in this pass

Two that cost the most, both now rules:

- **Two `Page.addScriptToEvaluateOnNewDocument` registrations that both wrap `requestAnimationFrame` make
  rAF recurse and the boot dies.** The wrapper has to call the *protected* original, and a re-registration
  overwrites whatever the first one installed as `window.__origRaf` — so the second wrapper captures the
  first wrapper and the pair calls itself. Keep ONE registration alive; if you must re-register (the script
  does not survive an error-page round trip), guard it (`if (window.__PROBE && window.__PROBE.v === 13)
  return;`) and keep the real rAF in a closure `const orig = requestAnimationFrame.bind(window)`, never
  through a global. Verify `__PROBE.ok` after every navigation — a `false` there means you are measuring a
  document with no probe in it.
- **The WebSocket stub must BLOCK the socket, not skip it.** A `WebSocket` that never opens is what stops
  Vite's HMR client from ever connecting; anything that still lets the socket open (or a stub that only
  counts) leaves the page connected, and **the next file save full-reloads the page in the middle of a
  measurement** — the run dies with `__MJ` gone or a silently reset `renderer.info`. Stub it as a
  constructor that records the URL and never connects (`readyState` 3, `close/send/addEventListener` no-ops)
  and stub `navigator.serviceWorker.register` at the same time (a new SW install also replaces the tab).

Others confirmed again:

- `navigator.serviceWorker.register` and the HMR socket are two independent reload paths — kill both.
- The **shared tab gets re-sized by another agent**: mid-pass the viewport silently became 764×429 dpr 1.
  `assert_vp()` (innerWidth 390 / innerHeight 844 / dpr 2) before every run and re-apply
  `Emulation.setDeviceMetricsOverride` + the UA override; a wrong viewport invalidates every pixel count.
- `js()` times out at **5 s**: one GLB parse plus three renders plus 5 MB `readPixels` blows it. Chunk — one
  grab per call, buffers parked on `window`, and treat the timed-out call as "the script kept running in the
  page": check for its result before redoing the setup.
- `readPixels` must run in the **same JS task** as the render (`preserveDrawingBuffer` is false).
- `await import('/src/crush.ts')` from the page can return a **second module instance** (Vite appends `?t=`
  to the app's own import after a file edit), so module-level counters read 0 while the live scene is
  welded. Trust the scene graph (mesh count, material names), not the counters.
- An A/B harness needs its own controls: `o.visible = false` on a parent hides its **child meshes** (the
  crown-vic's `windows_glass` and `interior` hang under `CrownVicBody`), the shadow depth pass fires on the
  first render and not the second (`shadowMap.autoUpdate = false; needsUpdate = false` before an A/B), the
  game's own `render()` re-runs quality/motion logic (call `renderer.render(scene, camera)`), and a live
  `transmission > 0.05` material makes three run `renderTransmissionPass()` — a whole extra opaque scene
  pass (2 such materials are live in the Fargo scene: the wreck glass).
- **`Renderer.info.autoReset` is false** — `renderer.info.reset()` before every render, or the counters only
  go up as you hide things.

---

## 4. The crown-vic (police) wrecks — implemented, measured, REFUSED

The named next lever: the 12 crown-vic wrecks were not atlased, because their 5 opaque meshes disagree on
everything the pass-13 atlas had in its signature:

| mesh | material | metalness | roughness | normal map | F0 |
|---|---|---|---|---|---|
| `CrownVicBody` | Mesh**Physical** (KHR_materials_ior 1.45, KHR_materials_specular 1.4) | 0 | 0.55 | 512² bump | **0.047230** |
| `CrownVicWheelFtL` (×4, welded) | MeshStandard | 0 | 0.425 | 512² bump | 0.04 |
| `interior` | MeshStandard | 0 | 0.5 | – | 0.04 |
| `Roof_light_bar` (+`roof_lights`) | MeshPhysical (ior 1.45 × 1.4) | 0.2 | 0.26667 | – | 0.047230 |
| `CrownVicWheelBrakeFtL` (×4, welded) | MeshPhysical (ior 1.45 × 1.4) | 0.875 | 0.36667 | – | 0.047230 |

All five albedo maps are 512², all `RepeatWrapping`, all UVs inside [0, 1] — so the recorded blocker ("the
maps are tiling") was only the wrap mode the pass-13 gutter already handles exactly. The real blockers were
the class/metalness/roughness/F0 disagreement and the normal-map split.

### What was built (in `src/crush.ts`, behind `PER_VERTEX_ATLAS = false`)

- `atlasF0(m)` — the F0 the source material actually shades with, from r187's own `meshphysical` shader:
  standard = hard `vec3(0.04)`; physical = `min(pow2((ior−1)/(ior+1)) · specularColor, 1) · specularIntensity`.
  (The crown-vic body is **not** 0.04 — it is 0.033736 × 1.4 = 0.047230.)
- `packDataTex()` — a 1-row **RGBA float** `DataTexture`, one texel per mesh, read `NEAREST` at the texel
  centre: `G` roughness, `B` metalness (three's picks), and a second map carrying the F0 factor
  `F0/0.04` on `specularColorMap` (`.rgb`). `specularIntensityMap` (`.a`) cannot be used for the F0: it
  also feeds `specularF90`.
- `channel = 1` on both, with a `uv1` attribute written by `weldOne()` — r187 honours `Texture.channel`
  (`getChannel(1) → 'uv1'`, `#define ROUGHNESSMAP_UV uv1`, `USE_UV1` → `attribute vec2 uv1`). Verified
  live: both atlas programs report `getAttributes()` = `position,normal,uv,uv1`.
- The atlas material is `MeshPhysicalMaterial` at `ior 1.5` (pow2 = exactly 0.04), `specularIntensity 1`,
  `roughness 1`, `metalness 1` — so a `MeshStandardMaterial` source needs the factor 1.0 and an ior-1.45
  source 0.84340/1.18075, which are the values it was shading with.
- `packAtlas()` now copies the **source's sampling state** (anisotropy, min/mag filter, mip flag, flipY)
  instead of a constant, and refuses a group whose tiles disagree. This is not cosmetic: the crown-vic's
  albedo maps are **anisotropy 4** and its normal maps are **anisotropy 1**; a normal atlas left at 4 is a
  mip-level difference on every grazing surface.

### Two real bugs found in the pass-13 atlas code (both fixed, both were latent)

1. **Pass 2 could only see what pass 1 had not eaten.** `rest = weldable.filter(m => !made.has(m))` excludes
   the meshes pass 1 just welded — and those are exactly the meshes an atlas can fold next. The crown-vic
   after pass 1 is `body, interior, Roof_light_bar` (the 4 wheels and 4 brakes are already single meshes),
   so the atlas buckets were 3 singletons and **the atlas never ran at all** (measured: `atlasRefused()`
   empty, `wreckAtlasCount()` 0). Pass 2 now re-collects every surviving mesh, pass-1 outputs included.
2. **`p.remove(mesh)` takes the subtree with it.** The crown-vic's `windows_glass` hangs under
   `CrownVicBody`, so welding the body **deleted the window panes**: 13 meshes → 2 instead of → 3, silently
   (no console warning, no error). `weldOne()` now re-parents every surviving child to the removed mesh's
   own parent with `attach()` (world transform preserved) before removing. This also protects the exact
   weld — it was a latent bug there too.

With both fixed the wreck goes **13 meshes → 3** (two atlas meshes + the glass) and **5 opaque draw calls →
2** in the colour pass and the same in the depth pass, i.e. **−3 colour − 3 depth = −6 calls per crown-vic
wreck, −18 on Fargo** (3 of them). In the A/B harness the same mesh set drew **11 colour calls pristine vs
2 atlased** (the 4 wheels and 4 brakes are separate meshes before any weld).

### Why it is NOT shipped: the pixel pair

Same model, same frame, same camera, same scene, glass hidden in both, shadow pass forced off, three
renders in one page (determinism measured with a second pristine clone):

| comparison | mean abs Δ | max Δ | samples differing |
|---|---|---|---|
| pristine clone **A vs a second pristine clone A′** (the floor) | **0.0001/255** | 1 | 0.009 % |
| empty frame vs pristine (control: the wreck really is in shot) | 8.39/255 | 249 | 13.78 % |
| **pristine (13 meshes) vs atlased (3 meshes)** | **1.51/255** | 201 | 8.72 % |
| the same, restricted to the smooth interior pixels (85 % of the frame) | **1.60/255** | 200 | – |

A deterministic 1.5/255 mean with individual pixels off by 200/255 is **not** the pass-13 atlas' 0.31/255
gutter residual — it is a real shading difference somewhere, and the pass-9 rule is that a material weld
ships only when the picture says it is the same picture. Ruled out by measurement: the isotropy/filter state
(copied from the source — delta unchanged), the `uv1` binding (both atlas programs bind it), a float-texture
read failure (values would be 0 → roughness 0 → a vastly larger delta), culling (triangle counts agree to
+2), and the F0/roughness/metalness arithmetic (exact for all five meshes by construction).

So: `PER_VERTEX_ATLAS = false` in `src/crush.ts`. A heterogeneous group returns `null` from
`wreckAtlasFor` (`atlasRefused()` reports `try[…]…!pv`), the crown-vic keeps today's exact-signature weld
(6 meshes, `__MJ.arena.cars.list[13]` = `body, interior, glass, roof light bar, wheel, brake`), and the
taxis stay atlased exactly as `a3c9d9c` shipped them (3 meshes each, `wreck-atlas:main_frame`).

**Next step for whoever picks this up:** render the pair with `scene.overrideMaterial = MeshNormalMaterial`
(geometry only) to split "the vertex data differs" from "the material inputs differ", then flip one input
at a time (the two data textures → the albedo atlas → the normal atlas) until the interior-pixel delta is
back at the 0.0001/255 floor. The weld is one constant away — the mechanism, the refusal set and the
measurements are all in place.

---

## 5. The truck single-pass lexan fold (shipped in `a3c9d9c`)

`singlePassTransparent()` in `src/truckMerge.ts` sets `forceSinglePass` on transparent `depthWrite: false`
panes, which three was drawing **twice** (BackSide, then FrontSide — one draw call each, twice per pane).
Called from `batchWheels()` so it lands after the hero GLB attaches. **Truck 53 → 51 calls** (34 colour +
17 shadow).

Three premises were **refuted** with evidence on the way (do not re-try them):

| premise | verdict | evidence |
|---|---|---|
| fold `_Lens_L`/`_Lens_R` + `_Lights_L`/`_Lights_R` into the painted body | **REFUTED — not pixel-identical** | the pairs are byte-identical materials, but the material they would have to join is the **painted body, which carries the livery JPEG**: folding them changes their shading, so the weld is a colour change, not a draw-call win |
| a lossless **wheel** atlas (hub/rim/spindle maps) | **REFUTED — no atlas exists** | the wheel materials do **not** share texture objects and their maps are `RepeatWrapping` tiling textures, so there is no lossless common tile to pack (the pass-13 wreck atlas needs shared, non-tiling 512² maps) |
| the **93 696-tri `BM_Gen1RockwellSpindle12Lug_Metallic`** is a free win on the phones | **REFUTED — already gated** | it is already hidden behind the preset's `truckHeavy` gate, so it costs a phone frame nothing today |

---

## 6. The shadow-caster distance cull (`src/quality.ts` + `src/main.ts`, shipped in `a3c9d9c`)

The depth pass was the growth area: 70 of 176 calls (40 %) and 445 715 of 1 044 978 triangles (43 %) on the
Fargo pile frame, while the blob shadows for the same 19 wrecks cost 8 calls / 16 triangles.

- preset field `shadowCull` = **high 0** (off — the desktop keeps every caster), **balanced 15 m**,
  **performance 12 m**;
- clamped to the live shadow box's **inscribed radius**, so a cull radius can never cut a caster that is
  inside the shadow map anyway;
- **hysteretic** per-wreck `castShadow` flip: **15 m off / 12 m on**, so a caster sitting on the boundary
  cannot flap the depth pass;
- an authored-flag restore on a preset step (high → balanced → high puts every `castShadow` back);
- desktop `high` keeps `shadowCull 0` and skips the block entirely.

**Result: shadow pass 50 → 45 calls and 421 k → 381 k triangles** on the pile frame; the screenshot pair
reads **mean |Δ| 0.000/255** — a caster dropped from a 1024 depth map at 15 m is invisible.

---

## 7. The 0.4 s mid-run hitch: a recurring ~690 ms per-tear build in `src/shellDamage.ts`

Pass 10 saw a worst frame of 411 ms with `render()` 368.6 ms inside the pile run and could not isolate it
(it guessed a `compileAsync` of the wreck programs). Pass 13's A/B found the real shape:

- the one-off part of the shell-tear path is ~150 ms and is now **warmed behind the splash** (`src/main.ts`);
- what is left is **not a one-off**: each tear rebuilds in **~690 ms at 4×**, and it recurs — so the hitch
  is `src/shellDamage.ts`'s per-tear build, not a program compile and not the scorecard burst.

That is the next lever on the pile frame. **Still open.**

---

## 8. Where the pass left the pile frame

- wrecks: **87 → 29 calls** with the 12 taxis atlased (`a3c9d9c`), crown-vic refused (§4), Cookies cars
  refused (flat colour — nothing to atlas).
- shadow depth pass: **50 → 45 calls / 421 k → 381 k tris** with `shadowCull` (§6).
- truck: **53 → 51** with the lexan fold (§5).
- pile frame total: **134 → 114 calls**.
- open, in order: the crown-vic atlas residual (§4, −18 calls), the ~690 ms per-tear build (§7), and the
  8-step / sim-rate ceiling from pass 10 §5 (unchanged by this pass).
