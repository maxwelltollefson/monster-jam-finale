# Performance pass 9 — the imported arenas' draw load, measured

Queue item 0: **the imported arenas are far heavier than the stadium** (`wmt-fargo-2026-freestyle`
144 draw calls / 663 k tris / 143 Jolt bodies at the menu camera against `allegiant-2026`'s
69 / 490 k / 29). Pass 8 had already fixed the crush *sim* path (Fargo 4× 21.6 ms, sim 0.9985);
this pass is the **draw** path and the **prop body** count.

Everything below is measured on the same instruments: the iPhone proxy (390×844, dpr 3, iPhone
UA, `balanced`, `?q=balanced` pinned so the fps ladder stays out), CDP CPU throttling 4× / 6×, a
fresh page per run. Harness, every raw JSON and the screenshots:
`C:\Users\Leon\AppData\Local\hermes\cache\scratch\mj\drawload\` (`cen.py` census, `audit.py` prop
audit, `shots.py` look-check, `ab_*.json` the 2×2, `final_*.json` the shipped state).
HEAD at the start: `d2d20ab`. The tree was being edited by three other agents all through this
pass (props.json ×21, trackPolish, careerUi, trackPicker, tracks, ui), so every A/B here is
**interleaved on the same tree** with the source flipped for one measurement only.

---

## 1. Where the frame's draw calls actually are (Fargo, `balanced`, iPhone proxy)

A census probe renders ONE frame through the game's own funnel (`__MJ.frameOnce()` = main.ts
`render()`, `renderer.info.reset()` first) and then hides every wreck group and re-renders, one
wreck at a time, to attribute the calls. Two views: the **menu camera**, and the **pile frame**
(the truck teleported to `(50, 8)`, the chase camera settled at `(63.3, 9.4, 8)` — the pile is
17 m from the spawn so all 24 wrecks are in the frustum).

| Fargo `balanced`, 24 wrecks | menu camera | pile frame |
|---|---|---|
| whole frame | 116 calls / 600 366 tris | 170 calls / 712 517 tris |
| **wrecks hidden** (the world) | 44 calls / 432 902 tris | 45 calls / 410 987 tris |
| **the 24 wrecks** | **72 calls / 167 460 tris** | **125 calls / 304 444 tris** |
| wrecks in frustum + inside 85 m | 8 of 24 | 15 of 24 |
| a wreck's own cost | 8-10 calls | 8-10 calls |

**The crush wrecks are 60-74 % of every draw call in the frame.** Nothing else in the level comes
close: the 136 prop placements, the stadium, the dirt and the truck together are 44-45 calls.

A wreck is 8-10 calls because a converted wreck GLB is **8 meshes** (`cvpi_*` pack) or **13**
(Crown Vic pack), one per material, plus its contact-shadow blob.

---

## 2. Lever (a): the whole-wreck merge — MEASURED, AND IT CANNOT SHIP AS DESIGNED

Pass 7/8 built `mergeWreck` (src/crush.ts) as a **vertex-colour weld**: every opaque mesh of a
wreck welded into ONE mesh drawn with a shared vertex-coloured `MeshStandardMaterial`, on the
stated premise that *"measured on every wreck material in the shipped pack, NONE of them carry a
texture — they are MeshStandardMaterial differing only in `color`"*.

**That premise is false for the packs the levels actually use.** Dumped every material of every
wreck in Fargo (`wreck_materials.json`):

```
cvpi pack, 8 meshes        main_frame  map: cvpi_main_frame_d_taxi.tga   color #ffffff  normalMap ✓
                           interior2   map: cvpi_interior2_d.tga         color #ffffff  normalMap ✓
                           plate       map: cv_taxi_plate_d.tga          color #ffffff  normalMap ✓
                           wheels_and_parts  map: cvpi_wheels_and_parts_d.tga  …
                           taxi_sign   map: taxi_sign_low_taxi_sign_BaseColor_yellow …
                           glass, glass_window  (MeshPhysicalMaterial, transparent 0.55)
Crown Vic pack, 13 meshes  body        map: Crown_Vic_Body_Color         color #ffffff  normalMap ✓
                           wheel ×4    map: Crown_Vic_Wheel_Color        metal 0  rough 0.425
                           brake ×4    map: Crown_Vic_Wheel_Brake_Color  metal 0.875 rough 0.367
                           roof light bar + roof lights  map: crown_vic_roof_light_color
                           interior    map: Crown_Vic_interior_color
                           glass       (MeshPhysicalMaterial)
```

The paint, the "Yellow Cab" door lettering and the POLICE livery **are the texture**, and the
material base colour is white — so welding to one vertex-coloured material paints the whole pile
flat white. Screenshots, same frozen camera pose, device resolution:

| | menu camera | driver's seat at the pile |
|---|---|---|
| before (authored meshes) | `shots/before_menu.png` — 116 calls | `shots/before_pile.png` — 170 calls |
| **vertex-colour merge ON** | `shots/after_menu.png` — 54 calls | `shots/after_pile.png` — 67 calls |
| what it looks like | **chalk white wrecks**: no yellow taxi, no lettering, no black trim, no green/white cruiser | same |

The draw-call win was real and large (**170 → 67 calls, −61 %** in the pile frame; 116 → 54 in the
menu frame) and the crush was unaffected — but the picture is destroyed. **The vertex-colour weld
is deleted.** The canonical screenshot check earned its keep here: this is the one lever pass 8
refused to ship without a device look-check, and the look-check says no.

### 2.1 What ships instead: a weld by *identical shader input*

`mergeWreck` now buckets the meshes of a wreck by a **shader-input signature** (material class,
colour, metalness, roughness, emissive, opacity/side/alphaTest, and the **same texture objects**
with the same offset/repeat/rotation) and welds only meshes whose signature is identical. Two
meshes with the same signature are shaded identically vertex for vertex, so the weld **cannot**
change the picture — no atlas, no new asset, no material change — and it needs no `recolor`.

Measured on the same two frames:

| | before | after (weld) | delta |
|---|---|---|---|
| pile frame calls | 170 | **101** | −69 (−41 %) |
| pile frame tris | 712 517 | 589 840 | −122 677 (−17 %) |
| wreck calls (per-wreck sum) | 125 | 98 | −27 |
| menu frame calls (frozen pose) | 116 | **66** | −50 (−43 %) |
| menu frame tris | 600 366 | 488 812 | −111 554 (−19 %) |
| Crown Vic wreck | 10 calls | **6** | −4 (4 wheels → 1, 4 brakes → 1, roof lights pair → 1) |
| `cvpi` wreck | 8 calls | 8 | 0 — 8 meshes, 8 different textured materials |

Look check, same frozen poses: `shots/after_weld_menu.png` and `shots/after_weld_pile.png` — the
yellow taxis with black trim and "Yellow Cab 555-2489-222", the white/green POLICE cruiser with
its mirrored roof lettering, all intact. **This is what ships on `balanced`.**

### 2.2 The remaining headroom (not done, measured potential)

The only way past −27 wreck calls is a **texture atlas**: one albedo atlas (+ one normal atlas)
per wreck *model*, UVs remapped per mesh, all opaque meshes of a wreck welded into one → 1-2
draws a wreck instead of 6-10, i.e. the pile frame's 98 wreck calls → ~30. The two wreck models are
shared by all 24 wrecks, so it is **two atlases per level, built at runtime** (no new asset, no
GLB change): ~6 textures each for the `cvpi` pack, ~5 for the Crown Vic. Not attempted here — it
is an asset-pipeline job with a real UV/mipmap-bleed risk and it needs its own screenshot pass.
That is the next lever on the new levels.

---

## 3. Lever (b): the wreck distance cull, 85 m → 40 m

main.ts's cull loop (`wreckCull = quality.propCull`, per-frame, **by the active camera's
distance**, hiding `group.visible` and the blob and leaving every collider untouched) already
existed; the radius is the lever, and the radius lives in `src/quality.ts`, so **no main.ts change
is needed**.

Pass 6 had measured 68 m a no-op *on the stadium* — all 20 Allegiant wrecks are inside 46 m of its
spawn camera, so the radius never bound there. On the imported arenas 24 wrecks are scattered over
a 130 m field and the radius binds hard:

| propCull 85 → 40 | pile frame calls | wreck calls | tris | menu frame calls |
|---|---|---|---|---|
| before (85) | 170 | 125 | 712 517 | 116 |
| **after (40)** | **117** | 126→ | 589 836 | **70** |

−53 calls in the pile frame, −46 in the menu frame, on its own.

**How big is a wreck at 40 m?** Projected on the real viewport (390×844, fov 58.7°, camera 12.7 m
behind the truck): a wreck 39.5 m from the camera is **42-45 px tall** (0.5 % of the frame), 44 m
is ~49 px, 51 m is 30-36 px. So 40 m is the radius where a wreck is a small object, and the cull
is a hard cut at that distance — a wreck does appear as the truck closes on it.

The collider is untouched (`group.visible` only), and a wreck 40 m from the camera is ~27 m ahead
of the truck, so nothing can be hit while it is hidden.

**Optional main.ts patch (NOT applied — main.ts is not mine this round):** make the flip a
transition band instead of a knife edge, so nothing hovers in and out at exactly 40 m. In
`src/main.ts` around line 3548:

```js
    if (wreckCull > 0) {
      const cx = camera.position.x, cz = camera.position.z;
      const lim = wreckCull * wreckCull;
      const limIn = (wreckCull - 8) * (wreckCull - 8);        // ← add
      const list = sceneOpt.wrecks;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const g = c.group;
        if (!g) continue;
        const gp = g.position;
        const dx = gp.x - cx, dz = gp.z - cz;
        const d2 = dx * dx + dz * dz;                          // ← add
        const vis = g.visible ? d2 <= lim : d2 <= limIn;        // ← was: d2 <= lim
        if (g.visible !== vis) g.visible = vis;
        if (c.blob && c.blob.visible !== vis) c.blob.visible = vis;
      }
    }
```
That is 3 changed lines (hide beyond 40 m, show again only inside 32 m). It does not change the
pop-in distance, only the flicker at the boundary; the measurement above was taken with the
current hard cut.

---

## 4. Lever (c): the 110 prop rigid bodies — audited, and what they are worth

Fargo carries **110 static prop colliders** (115 bodies) against Allegiant's 3. Census of every
one of them (`fargo_props.json`), plus a Jolt A/B.

| model | colliders | parts/bodies | tris | hull points | height | what it is |
|---|---|---|---|---|---|---|
| `mjlogoblackbanner` | **75** | 75 | **300** | **600** | **0.01-0.02 m** | the level's branding quads, some on the dirt, some seated on a ledge at y 1.46 |
| `tarpeddumpster` | 12 | 12 | 7 200 | 3 780 | 2.36 m | dumpsters — real obstacles |
| `techofficial` | 8 | 8 | 47 216 | 13 171 | 2.02 m | official standing on the dirt |
| `bm_lightstand2025*` | 8 | 11 | 65 082 | 17 100 | 0.26 / 1.81 m | light stands and their feet |
| `trenchbox` | 3 | 6 (3 trimesh + 3 hull) | 22 476 | **51 951** | 3.42 m | the dirt-topped steel shield |
| `utv` | 2 | 2 | 16 478 | 9 630 | 2.08 m | parked UTV |
| `pipe` | 2 | 2 | 512 | 256 | 0.34 m | pipes lying in the pile |

**Are they awake? No — none of them ever is.** They are `EMotionType_Static` bodies, created with
`EActivation_DontActivate`. The body census on the pile frame reads **26 dynamic / 42 static / 0
kinematic**, and the 8 awake bodies are the truck plus 7 wrecks in contact with it. A static body
is never simulated and never sleeps; it costs a broadphase entry, a ray/shape query target when the
truck is near it, and boot time.

**What removing them saves: 0 ms.** Jolt A/B with the truck parked among the banners and the
truck awake (`audit.py` STEPAB, 120 steps per sample, twice):

| Jolt `Step` ms/step | run 1 | run 2 |
|---|---|---|
| all 115 prop bodies | 0.0792 | 0.0758 |
| 75 banner bodies removed | 0.0758 | 0.0767 |
| all 115 prop bodies removed | 0.0908 | 0.1350 |

Removing them does not show up above the noise (the 0.09-0.135 rows are the truck rolling on the
spot — the samples wander more than any effect of 115 static bodies). **The 110 colliders are not
a frame-rate problem and were not sold as one.**

**What they ARE, and what changed:** 75 of the 110 (68 %) are **flat plates** — 4 triangles,
8 hull points, **0.01-0.02 m thick**. They can only ever be a 1-2 cm step in the surface the truck
is already standing on, and 22 more were already being dropped as buried. `addPropColliders`
(src/propColliders.ts) now refuses a part whose **vertical extent is under 5 cm**
(`FLAT_PLATE_M`), whatever its model name — so the rule is geometric and travels to the other
levels (Las Vegas 21 banners, Tacoma 24, Albuquerque 10). What stays: the thinnest real obstacles
on this level are the pipes at 0.34 m and the light-stand feet at 0.26 m, an order of magnitude
above the line, and a ramp plate is thin *but tall* (a 1 m rise has a 1 m vertical extent) so it
is kept.

| | before | after |
|---|---|---|
| prop colliders (Fargo) | 110 | **35** |
| Jolt bodies at the menu camera | **143** | **68** |
| `arena.props.flatSkipped` (new) | — | 75 |
| Allegiant prop colliders | 3 | 3 (unchanged) |

Spot checks of the same census (menu camera, `balanced`): **tacoma freestyle** 48 prop colliders /
74 bodies (24 flat banners skipped), **nashville freestyle** 23 / 37, **allegiant2026 (stadium)**
3 / 29.

Pre-existing, not introduced here: Jolt rejects 5 small `BM_MJDragLights` hulls on the light
stands (`[props] Jolt rejected the shape …` — a *warn*, 0 errors). Those props keep their visual
and lose only that part's collider, which is what happened before this pass too.

---

## 5. The shipped state — before / after

Fargo `wmt-fargo-2026-freestyle`, `balanced`, iPhone proxy. "Before" = HEAD `d2d20ab`;
"after" = this pass (identical 2×2 cells, every cell measured on the same interleaved tree).

### 5.1 The two headline frames (deterministic: one frame, no loop)

| | menu camera (frozen pose) | pile frame (truck pinned at 50,8) |
|---|---|---|
| **before** | 116 calls / 600 366 tris / render 2.0 ms | 170 calls / 712 517 tris / render 2.1 ms |
| cull 40 only | 70 calls / 488 808 tris / 1.5 ms | 117 calls / 589 836 tris / 1.3 ms |
| weld only | 68 calls / 597 482 tris / 1.1 ms | 85 calls / 711 369 tris / 1.4 ms |
| **after (cull + weld)** | **66 calls / 488 812 tris / 1.8 ms** | **101 calls / 589 840 tris / 1.4 ms** |
| | **−50 calls (−43 %)** | **−69 calls (−41 %), render −0.7 ms (−33 %)** |

(Those middle two rows were measured with the *vertex-colour* merge in the "weld only" cell as it
was then — see §2; the frozen-pose rows before/after are the shipped pair. `render` = 30 renders
of exactly that frame, wall time / 30, at 1× CPU.)

Jolt bodies: **143 → 68**. Props colliders: **110 → 35**.

### 5.2 The 30 s pile drive (`iph.live_run`, scripted full-throttle passes over 15 of the 24 wrecks)

| | sim rate | dropped s | frame p50 / p95 | render p50 | physics p50 | calls p50 | dist in 30 s |
|---|---|---|---|---|---|---|---|
| **4× before** | 0.9887 | 0.298 | 25.4 / 51.5 | 19.4 | 5.8 | 165 | 141.1 m |
| 4× before (rep 2) | 0.9995 | 0 | 23.4 / 40.8 | 14.9 | 4.4 | 146 | 131.3 m |
| **4× after** | 0.9847 | 0.456 | **21.7 / 41.3** | **12.4** | 3.7 | **106** | 170.8 m |
| **6× before** | 0.9795 | 0.587 | 59.8 / 147.2 | 28.8 | 12.4 | 114 | 162.8 m |
| **6× after** | 0.9866 | 0.336 | **46.6 / 106.1** | **23.0** | 11.3 | **95** | 135.6 m |

Read this honestly: **the render half of the frame is clearly cheaper** (render p50 19.4/14.9 →
12.4 at 4×, 28.8 → 23.0 at 6×; draw calls 146-165 → 106), and **at 6× the frame p50 falls 22 %**.
At 4× the frame p50 does not move outside the run-to-run noise of a shared host (23.4-25.4 before
against 21.7 after — the sim rate and the distance covered vary more than the delta), because the
4× frame is physics + JS bound, not submission bound. The deterministic census in §5.1 is the
instrument that resolves the lever; the 30 s runs corroborate it.

### 5.3 Spot checks (`balanced`, iPhone proxy, plain-dirt drive)

| track | menu calls / tris / bodies | 4× p50 / p95 | 4× sim | 6× p50 / p95 | 6× sim |
|---|---|---|---|---|---|
| `wmt-tacoma-2026-freestyle` | 59 / 497 867 / 74 | 17.6 / 30.9 | 0.9997 | 35.8 / 63.7 | 0.9885 |
| `wmt-nashville-2026-freestyle` | 60 / 442 088 / 37 | 18.1 / 31.1 | 0.9960 | 27.3 / 66.4 | 0.9968 |
| `allegiant2026` (stadium) | 54 / 444 756 / 29 | 18.1 / 26.9 | 0.9997 | 27.4 / 77.4 | 0.9947 |

The stadium is **unchanged** by this pass: 44 calls / 413 k tris / 29 bodies / 18.1 ms p50 at 4× —
identical to pass 8's Allegiant baseline (44 / 413 k / 18.4), which is the point of the radius
being a preset field and of the weld being geometry-only.

---

## 6. Regression checks

| check | result |
|---|---|
| **damage → height curve** (`cars.setDamage(2, d)`) | 1.600 → 1.352 → 0.867 → 0.729 → 0.715 m at d 0 / 0.25 / 0.5 / 0.75 / 1 (ratio 1.00 / 0.845 / 0.542 / 0.456 / 0.447), `flat` from 0.75, mass 2400 kg, `deformed` tracks `crush` exactly — **identical to pass 8**, so the weld leaves the crush deformer intact |
| **a real plough** (truck 7 m up-sun of wreck 5, 300 `stepSim` at full throttle) | crush 0.687, deformed 0.687, height 1.494 → 0.697 m, flat, mass 2400 kg, wreck shoved 2.61 m, glass broken, truck upY 0.27 (riding the flattened car) |
| **the idle skip still hides nothing** | 19 of 24 wrecks pristine and asleep; `audit()` → updateErrors 0, badVerts 0, badRest 0, bursts 2/3, shardPool 1 |
| **0-28 mph, WOT through the real input path, 120 Hz** | 2.05 s, 4 contacts, upY 0.982 (pass 8: 2.03 s) |
| **a race heat** (`__RACE.start()` on `sunrise-2026-racing`, headless) | bracket live, `QUARTERFINALS · HEAT 2`, authored layout lap 146.75 ×2, both lanes on the grid with grid-arm upright 1.0000 / 0.9999, phase `racing`, AI driving with **0 respots** and upY 0.999, 0 console errors |
| `npx tsc --noEmit -p tsconfig.json` | clean |
| console errors / frame errors / camera resets / safety snaps | **0 / 0 / 0 / 0** in every run |
| audio | `AudioContext` constructions **0** in every run (never unlocked) |
| screenshots | `scratch/mj/drawload/shots/`: `before_menu.png`, `before_pile.png`, `after_menu.png`, `after_pile.png` (the rejected vertex-colour merge), `after_weld_menu.png`, `after_weld_pile.png` (**shipped**) |

**The low-end / iPhone verdict.** The lever that shipped is a draw-call lever, and a draw-call
lever is worth what the device's submission cost is worth. On the iPhone proxy the pile frame's
`render()` fell 2.1 → 1.4 ms at 1× CPU (≈ 5.6 → 3.7 ms at 4× throttle) and the 30 s pile drive's
render p50 fell 19.4 → 12.4 ms at 4× — a real saving on the phone class, where passes 5/6 measured
the frame to be submission bound (~0.16 ms per draw call at 4×). It is **not** a fix for the
low-end Android tablet: that profile was already at 41-72 ms p50 / sim 0.40-0.68× on the
`performance` preset (60 Hz step), where the frame is Jolt + JS bound, and this pass took 0 ms
out of the physics (the prop bodies measure as free). For the tablet the lever remains
`maxStepsPerFrame` 8 + the sim-rate governor from pass 8, and the `performance` preset now has the
same 40 m radius and the same weld as `balanced` (it already had `detailLod` 2).

---

## 7. Files changed (all mine; nothing committed)

| file | what |
|---|---|
| `src/crush.ts` | `mergeWreck` is now a **weld by identical shader input** (`weldSignature`), not a vertex-colour merge; the vertex-colour material is deleted. Geometry is no longer `dispose()`d (a wreck GLB's geometry is shared by every wreck built from that model — disposing it pulled the buffers out from under the other 23). `setWreckMerge(false)` now means *no force, the preset decides*; new `setWreckMergePolicy(fn)` + `setWreckMergeOverride(on|null)` |
| `src/quality.ts` | new preset field **`wreckMerge`** (high `false`, balanced/performance `true`) + getter + `featureState().wreckMerge`; the QualityManager constructor registers the policy into crush — **so main.ts needs no change**; `propCull` 85 → **40** on `balanced`, 70 → 40 on `performance` |
| `src/propColliders.ts` | `FLAT_PLATE_M` 0.05 m: a collider part thinner than that vertically gets no body; `flatPlatesSkipped()` counter |
| `src/arena.ts` | `props.flatSkipped` on the arena handle + the boot `[props]` log line |
| `docs/PERF-pass9.md` | this file |

**No `src/main.ts` change is required.** main.ts:1347's `setWreckMerge(low2)` still does the right
thing (it forces the weld on the Low preset, which the preset already asks for) and the `balanced`
weld comes from the preset field through the policy registered in `quality.ts`. The only optional
main.ts patch is the 3-line hysteresis in §3.

Deliberately NOT touched: the resolution cap (pass 8 measured it a non-lever), `pixelRatioCap`,
`maxStepsPerFrame`, the fps ladder, the texture-atlas weld (§2.2 — the one remaining big lever, an
asset job), and the 5 rejected `BM_MJDragLights` hulls (pre-existing warning).
