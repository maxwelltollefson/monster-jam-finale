# The replay's wheels: why they did not turn and came off the axle

Owner's report, verbatim: **"The tires do not turn in the replay and they disconnect from the axle."**
Fixed in `src/main.ts` `playReplayFrame()` (one call). Everything below is measured in a real
headless-Chrome CDP session against the dev server, `allegiant2026`, scripted run → replay.

## What the replay does

`Replay` records per fixed step: body x/y/z + quaternion, per-wheel suspension length (m), steer
angle (rad, all four), spin ANGLE (rad, integrated at record time) and a wheel-lost mask.
`playReplayFrame()` writes the body transform and then poses the running gear through
`truck.ghostWheels(pw)` — the path the netplay GHOST uses:

```
wheel.SetSteerAngle(steer); wheel.SetRotationAngle(spin);   // the four Jolt wheels
readHubs();                                                 // Jolt -> the four hub GROUPS
wheelGroups[i].position.y = -w.suspM[i];
poseChassisFromHubs(w.wheelLost | 0);                       // axles, shocks, 4-links, rams, detail
```

## The cause: the drawn tyre is NOT the hub group

`ghostWheels()` writes the four hub **groups** (`wheel-0..3`). Since the wheel-batching pass
(`src/truckMerge.ts batchWheels`) those groups carry **no drawn mesh**: the tyre, rim and spindle
are three `InstancedMesh`es parented to the truck root (`BM_CutFirestoneTire#inst`, 4 instances
each), their `instanceMatrix` written **only** by `wheelBatch.update()` — i.e. by main.ts
`syncWheelBatch()`, which the LIVE frame body calls (after `truck.updateWheels()`), and which the
replay frame **never reaches**: `stepFrame()` returns at

```js
if (replay.playing) { playReplayFrame(Math.min(dt, 0.05)); perf.end(...); return; }
```

lines before `syncWheelBatch()` in the same function. So the hub groups (and everything
`poseChassisFromHubs` draws off them — the axle rig, shocks, bypasses, 4-links, steering rams)
were posed from the footage while the four tyres stayed at the pose the last LIVE frame left them
in. Measured over one whole 6.2 s replay (370 frames at 60 Hz, 4 wheels):

| | recorded / hub group | drawn tyre (instanceMatrix) |
|---|---|---|
| accumulated spin | 9 386 / 9 377 / 8 179 / 8 172 deg | **0.00 / 0.00 / 0.00 / 0.00 deg** |
| per-frame spin error | 0.014 deg | **35.9 deg** |
| max distance to its own hub | – | **0.764 m** |

That is both halves of the report in one table: the tyre never rotates (0 deg of 9 386) and it
sits up to 0.76 m away from the hub the axle is drawn from — the "disconnect from the axle".

## Ruled out by the same measurement

- **Not a leftover live visual update stomping the pose.** `updateWheels()` runs only from the
  live frame body, which the replay branch returns before. The hub groups DO carry the recorded
  spin (`spinHubGroup` = 9 386 deg, per-frame error 0.014 deg).
- **Not the hub base offset / hierarchy.** `wheelGroups[i].position.y = -suspM` is exact on the
  hero truck too: `|hub.y + recorded suspM|` = **0.000000 m** over 370 frames, and the hub y range
  equals the recorded suspension range (0.2051…0.8388 front, 0.1327…0.8959 rear).
- **Not `readHubs()` / `poseChassisFromHubs()` reading frozen Jolt state.** The replay sets
  `SetSteerAngle` / `SetRotationAngle` before `readHubs()`, and `GetWheelLocalTransform` returns
  the steered, spinning wheel: hub yaw vs recorded steer **0.000 deg** over a run with steer
  ±29.8 deg front / ±24.1 deg rear.
- **Not the wrong truck instance.** `truck.root` is the hero truck and its body/hubs are what the
  probe read; the netplay/AI ghost is a different object with its own batch (`syncAiBatch`).

## The fix (`src/main.ts`, in `playReplayFrame`, right after `truck.ghostWheels(pw)`)

```js
syncWheelBatch();   // the same call the live frame body makes
```

It rewrites the four tyre/rim/spindle instance matrices from the hub transforms that were just
posed from the footage. Nothing else was added and no second visual path was introduced — it is
the ONE live call, made from the replay branch, on the batch the live path already built.

## Verification (post-fix, same protocol)

- drawn-tyre spin vs recorded spin, 370 frames: **9 385.72 / 9 377.15 / 8 179.09 / 8 171.95 deg on
  both sides, max per-frame error 0.000 deg**.
- drawn tyre vs its hub: **0.000000 m** (3D, all 370 frames).
- hub y vs recorded suspension: **0.000000 m**.
- suspension travel replayed: **0.634 m front / 0.763 m rear**, full droop (0.839 / 0.896 m) in the
  air down to 0.205 / 0.133 m on the landing.
- steer: recorded ±29.8 deg front, ±24.1 deg rear → hub yaw and drawn-tyre yaw follow with
  **0.000 deg**; the rigid hub→tyre offset (rotation + position) is constant to **0.03 deg /
  0.000000 m** across a whole steering replay.
- 0.25x slow motion: playhead advanced exactly 0.250 s over 60 frames at `dt` 1/60; the drawn tyre
  spun 54.50 / 55.31 / 52.62 / 53.74 deg over the next 40 frames against the same recorded spin,
  **max per-frame error 0.000 deg**.
- paused (`slowmo` 0): 10 frames moved the playhead 0.000 s and the instance matrices by 0.000000.
- scrubbed to `duration/2` (3.0875 s): rigid offset deviation 0.029 deg, hub y vs recorded
  suspension 0.000000 m, recorded spin 65.81 rad at that playhead.
- live truck unaffected: the added call is inside `if (replay.playing)`, which returns from
  `stepFrame()` before the live path. Measured: 574 live frames on the real rAF loop →
  drawn tyre vs hub **0.000000 m**, launch 0–8 m 1.635 s / 0–28 mph 2.184 s / 45.2 mph, suspension
  3.1–35.3 in, 199 airborne frames, 2 landings, `frameErrors` **0**; and an identical scripted
  launch before vs after the edit reads 9.3/13.6/20.3/26.0/27.6 mph against
  9.3/13.7/20.3/26.0/27.6 mph.
- `npx tsc --noEmit -p tsconfig.json` clean.

## The pitfall for the next probe

A probe that reads `wheelGroups[i]` (or `__MJ.replayWheels()`) measures the HUB GROUP, not what is
drawn. An earlier pass "verified the wheels" that way and reported 0.000 deg — while the tyres on
screen were frozen. **Anything that checks a drawn wheel must read the `*#inst` InstancedMesh's
`instanceMatrix`** (the tyre is `BM_CutFirestoneTire#inst`, 4 instances, truck-root space).
