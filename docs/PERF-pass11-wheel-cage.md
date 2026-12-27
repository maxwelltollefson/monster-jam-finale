# Perf pass 11 — wheel shadow casters + Low-tier cage tube radial

Two gated wins, both implemented in `src/quality.ts`, `src/main.ts`, `src/chassisDetail.ts` only.

## A. `wheelShadow` — the batched hubs out of the shadow depth pass

Preset field `wheelShadow: boolean` (`high: true`, `balanced: false`, `performance: false`), read
through `QualityManager.wheelShadow` (`!== false`, so a partial `setPresetOverride` can never
silently stop the wheels casting) and applied in `main.ts applyDetailBudget()`: every mesh of the
live `wheelBatch` gets `castShadow` written from `sceneOpt.authoredCast` (recorded the first time
the batch is seen), and a real flip sets `castChanged` → `quality.forceShadowUpdate()`, so the
depth map is refilled instead of being left holding the last wheel-less map.

`wheelBatch`'s declaration had to be HOISTED next to `shadowCullR`: `applyDetailBudget()` runs at
boot, `syncWheelBatch()`'s old `let wheelBatch` was ~2500 lines later in the same `main()` scope,
i.e. in its temporal dead zone on the first call.

### Measured — iPhone proxy, 390x844 dpr 2, iPhone UA, `?q=balanced` pinned, WebSocket +
### serviceWorker stubbed, `renderer.info.autoReset = false` + `reset()` before every render,
### depth pass toggled with `shadowMap.needsUpdate` (delta = the shadow pass), one synchronous
### `js()` call so no rAF frame interleaves (camera 15,8,-12, truck at spawn)

| state | colour pass | full render | shadow pass |
|---|---|---|---|
| wheels casting (`wheelShadow: true`, = pre-change) | 71 / 464 140 | 122 / 817 527 | **51 / 353 387** |
| wheels not casting (live `balanced`) | 71 / 464 140 | 95 / 561 956 | **24 / 97 816** |
| step back down (`wheelShadow: false` again) | 71 / 464 140 | 119 / 701 051 | 48 / 236 911 |

- **A/B, same state (both measured after a preset step, wreck casters restored): 51 / 353 387 →
  48 / 236 911 = −3 calls / −116 476 triangles.**
- Live steady state (the game's own wreck distance cull active): the gate takes the depth pass
  from 27 calls / 214 292 tris to **24 calls / 97 816 tris — −3 calls, −116 476 tris, −54 %**.
- The sibling's **116 476** triangle figure reproduces **exactly**; the call saving is **3**, not
  2: the batch is three InstancedMeshes (`BM_CutFirestoneTire#inst`,
  `BM_AOPBeadlockedRim10L_Hardware#inst`, `BM_Gen1RockwellSpindle12Lug_Carrier#inst`).
- Colour pass identical in all three states (71 / 464 140) — a wheel is still drawn.
- Restore verified: after `setPresetOverride({ wheelShadow: true })` all three meshes read
  `castShadow === true` again and `shadowMap.needsUpdate === true` (the `forceShadowUpdate()`
  fired); the step back down returns them to `false`; `setPresetOverride(null)` leaves
  `featureState().wheelShadow === false`.
- `high` is untouched: the field is `true`, so the branch writes the authored flag back (no flip,
  no `castChanged`, no extra depth map).

## B. `tubeRadial` — the cage on the Low tier

`ChassisOptions.tubeRadial?: number` (default = the authored `TUBE_RADIAL` 8) plus a module default
`setChassisTubeRadial()` / `chassisTubeRadial()` in `src/chassisDetail.ts` — `src/truck.ts` (not
this pass's file) calls `buildChassisDetail(mats, {...})` with no radial argument, so `main.ts`
sets the default **once, before `createTruck()`**, from the preset it resolved:
`setChassisTubeRadial(quality.detailLod >= 2 ? 5 : null)`.

Inside the build, `TR` is the cage's radial count and `RS = TR / 8` scales every tube-like radial
count through `rad(base) = max(3, round(base * RS))` — cage runs, shock bodies, reservoir
canisters, link / driveshaft rods, polished shafts. With `TR = 8` `RS` is exactly 1 and
`rad(base) === base`, so the authored build is the same arithmetic, byte for byte.

**A preset step does NOT rebuild the cage** (the pass-5/6 rule: a step allocates nothing), so the
radial count is fixed at build time by the boot preset and can never change mid-drive.

### Measured (`userData.chassis.stats` + per-mesh triangles, 390x844 dpr 2)

| mesh | `?q=balanced` (radial 8) | `?q=performance` (radial 5) | Δ |
|---|---|---|---|
| chassis-frame (tube runs + brackets) | 6 244 | 4 228 | −2 016 |
| chassis-shocks (×8 instances) | 7 776 | 5 232 | −2 544 |
| chassis-links (×23 instances) | 2 576 | 1 610 | −966 |
| chassis-reservoirs (×4) | 800 | 528 | −272 |
| chassis-shafts (×10) | 160 | 100 | −60 |
| chassis-axles / engine / chrome / black / bottle | 1 472 / 272 / 2 204 / 1 036 / 48 | unchanged | 0 |
| **chassis detail total (10 draws)** | **22 588** | **16 730** | **−5 858 (−25.9 %)** |

The three tube-run groups the previous pass named (frame 6 244 + shocks 7 776 + links 2 576 =
16 596) go to 11 170: **−5 426**. The measured deltas match the analytic prediction (−2 016 /
−2 544 / −966) to the triangle, and the `balanced` counts are exactly the pre-change numbers.

### Look check

Frozen-frame pair with the UI overlay hidden, same 390x844 dpr 2 viewport
(`scratch/cage3d_performance_radial5.png` vs `scratch/cage3d_balanced_radial8.png`), judged with
vision: the Low-tier truck is complete — body, livery, open-cab roll cage, under-body truss,
shocks/links and all four wheels present and coherent; the 5-segment tubes read as round at
whole-truck scale (a 63.5 mm tube is a few pixels wide), no holes, no missing bars, no inverted
normals. Caveat: `__MJ.setCamera('free', …)` did not hold on this build (the camera rig overrides
it), so the pair is the same preset state from two slightly different orbit angles, not a
pixel-aligned A/B.

## What could NOT be verified here

- **Frame p50/p95 on a pile drive.** The harness page produced **0 recorded frames** in a 9 s
  window at CDP CPU throttle 4 (`__MJ.perf.snapshot()` came back with `n: 0` for every series,
  `last.frameMs` stale at 29.9 with `renderMs` 361.8) and the truck never moved from the spawn
  pad, so `__MJ.startEvent(['probe'], true)` + duty-cycled `KeyW` did not produce a drive in this
  session. The two runs are therefore NOT used as a frame-time comparison; the win is reported as
  the census delta (3 calls / 116 476 triangles out of the depth pass), not as milliseconds.
- **A desktop `high` run.** `high` keeps `wheelShadow: true` and `tubeRadial` 8; the pixel
  identity is arithmetic (`RS === 1`, `rad(base) === base`, no `castShadow` flip on any mesh) plus
  the tri counts matching the pre-change measurements, not a rendered comparison.
- **A `performance` frame-time run.** The Low tier's −5 426 tube triangles were measured as
  geometry, not as milliseconds.
- `npx tsc --noEmit -p tsconfig.json` at the end of this pass reports **8 errors, all in
  `src/shellDamage.ts`** (`Cannot find name 'tp'`), a sibling agent's in-flight file. Zero errors
  in `src/quality.ts`, `src/main.ts`, `src/chassisDetail.ts`.
