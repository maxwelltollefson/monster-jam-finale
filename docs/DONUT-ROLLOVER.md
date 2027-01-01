# The pinned donut rollover: what it actually is, and the tilt guard that fixes it

Follows `docs/CYCLONE-LADDER.md` (whose §7 left this as the biggest open donut complaint) and
`docs/AXLE-DIFF-MEASURED.md`. **Only `src/truck.ts` changed** (+77 lines, one block of constants,
one line in the `pivot` escalation, one new torque). `src/judging.ts` is untouched.

---

## 1. Protocol (the owner's own input path)

Allegiant (`allegiant2026`), 120 Hz, one page, rAF frozen, headless Chrome over CDP.
`__MJ.damage.setEnabled(false); __MJ.damage.reset()` → `__MJ.startEvent(['freestyle'], true)` →
`__MJ.place(-30, 2.7, -40, 0, 0, 0)` → 130 settle steps → `__MJ.press('w')` + `press('a')` →
`__MJ.stepAssisted(1)` × 1200 (10 s), sampled every 3 steps (40 Hz).

Each sample reads, from the live body: position, `upY`, total **tilt** `acos(upY)`, **pitch**
`asin(fy)` and **roll** `asin(ry)` separately, the roll rate about the body forward axis, the
pitch rate about the body right axis, yaw rate about the body up axis, `telemetry()`, the four
hub omegas, the four contact flags, `suspDiag.pivot`, `suspDiag.len[]`, and the per-corner
spring and bump-stop forces — plus a replica of the escalation's own six gate factors.

**Pitch vs roll is the measurement that had never been taken.** Every earlier pass reported
"roll" as one number; `acos(upY)` is the sum of the two, and on this truck they are not the same
event at all (§2).

## 2. What the rollover is: a NOSE-UP WHEELIE, not a lateral roll

Before (HEAD 4e94b26, 5 pinned 10 s runs, same spot):

| run | tilt max | tilt at 45° | yaw p50 | turns | path | rolled |
|---|---|---|---|---|---|---|
| 0 | 15.0° | — | 1.90 | 2.95 | 52.8 m | no (upY 0.966) |
| 1 | 93.1° | 7.03 s | 1.03 | 1.36 | 54.6 m | **yes** (upY −0.054) |
| 2 | 102.5° | 4.40 s | 0.90 | 1.19 | 68.0 m | **yes** (upY −0.216) |
| 3 | 104.9° | 5.20 s | 0.71 | 1.02 | 52.9 m | **yes** (upY −0.257) |
| 4 | 154.2° | 3.92 s | 0.67 | 0.86 | 32.6 m | **yes** (upY −0.900) |

**4 of 5 rolled** — the last pass's finding reproduces exactly. Then the decomposition:

| run | tilt | **pitch** | **roll** | at the moment the tilt passes 20° |
|---|---|---|---|---|
| 1 | 18.9° | 18.6° | −3.6° | |
| 2 | 21.2° | 21.1° | +2.0° | front pair already off the dirt |
| 3 | 24.5° | 24.1° | −4.4° | front-right off |
| 4 | 21.1° | 21.0° | +2.6° | both fronts off |

At 45° of tilt the pitch is 43° and the roll 4°. **In every rolled run the body's roll never
passes 7° while the roll rate peaks** — the truck is not leaning over sideways, it is standing
up on its rear tyres and going over backwards.

The chain, one traced run (t in s):

| t | what |
|---|---|
| 3.85 | tilt 8.9 / pitch 8.8, 4 wheels down, yaw 2.16, 16.2 mph, corner spring load 19 kN |
| 3.92 | the load piles onto ONE corner: 32 kN, travel 0.237 m — the bump stop is engaged |
| 3.97 | travel 0.177 m, 34 kN + 5 kN of bump stop, **pitch rate −97 °/s and climbing** |
| 4.00 | travel **0.135 m = 97 % of the stroke**, 57 kN + 21 kN of bump stop → pitch 18.9, vy 2.16 |
| 4.10 | front pair off the dirt, vy 2.77, pitch 28.0, pitch rate **−108 °/s** |
| 4.25 | **vy 4.55 m/s, y 2.56 m** → airborne at 35° of pitch, lands on its side at 97-155° |

**The point of no return** is t ≈ 4.00: tilt 20.2° (pitch 18.9, roll −6.9), yaw 2.33 rad/s and
falling, 15.4 mph, `pivot` 0.86 (it had ramped 0.02 → 0.94 in the 0.12 s before), hub omegas
FL 19.7 / FR 19.0 / BL 12.8 / BR 13.2 rad/s — the front pair turning 1.5× the rear because they
are in the air. After that nothing can recover it: `vy` 2.2 → 4.5 m/s and 2 m of altitude.

**The catapult is the rear corner.** The corner that bottoms out is a REAR one, 1.59 m behind
the CG, so its 78 kN is **~125 kN·m of nose-up torque** on a 6 305 kg·m² pitch inertia. The
truck's only roll clamp (the roll damper, 24 kN·m per rad/s, **capped at 18 kN·m**) acts about
the FORWARD axis, saturates in one step and never touches pitch. There is no pitch damper.

## 3. The `pivot` escalation is NOT the cause — measured

A temporary probe gate (`if (globalThis.__MJPIVOT_OFF) pivot = 0`, removed — `grep __MJPIVOT_OFF
src/` = 0) forced the escalation off for a whole run. **Interleaved on one page, 6 runs each:**

| | rolled | tilt max per run | max corner spring load |
|---|---|---|---|
| shipped escalation | 3 of 6 | 37.6 / 97 / 13.7 / 109.9 / 12.7 / 104.6 | 62.4-68.1 kN |
| escalation **off** (`pivot` ≡ 0) | **5 of 6** | 116 / 129 / 118 / 178 / 133 / 11.0 | 63.2-64.8 kN |

The corner load is the same either way (62-68 vs 63-65 kN) because in a pinned donut the truck
is **sliding** (body slip 30-60°), so the lateral force is set by the sliding friction and not by
the lateral-μ boost. **No lateral-mu number can be the fix**, and the 0.90 → 1.58 g vs the
1.069 g tip threshold is a red herring for this failure: the tilt that kills the truck is pitch,
and the load that launches it is there with the boost off.

## 4. What changed (`src/truck.ts`)

**`TILT_GUARD_LO` 12 / `TILT_GUARD_HI` 22 / `TILT_GUARD_RATE_LO` 0.30 / `TILT_GUARD_K` 80 000 /
`TILT_GUARD_MAX` 150 000** (line 2072, with the measurement block above them).

1. **The escalation recedes as the body leans** (line 4608/4612):
   `tiltLean = smoothBlend(tiltDeg, 12, 22)`, `pivot = want * pivotS * (1 - tiltLean)`.
   `pivotS` (the 0.55 s hold timer) is untouched, so the escalation resumes the moment the truck
   is back under 12° — the rut wall may START a lean, it may not keep winding one that is
   already carrying the CG outboard. This fades the lateral-μ boost, the roll-damper cut and the
   sway-bar cut together, because all three are driven by `pivot`.
2. **A tilt guard damper** (line 4799, right after the roll damper): a torque about the
   horizontal axis of the body's angular velocity —

   `torque = -K · tiltLean · gate · (|ω_h| - 0.30) · ω_h/|ω_h|`, capped at 150 kN·m

   where `ω_h = ω - (ω·up)·up` (the **yaw component is removed, so the spin is untouched**), and
   `gate` is the roll damper's own gate: the upright blend × the loaded-wheel blend. It is
   therefore **off in the air, on the flank and at rest** — the rollover assist and the
   backflip air-pitch model are untouched.

Why a deadzone: the runaway is 1.9 rad/s (100-110 °/s) while a cyclone lean builds at
0.3-0.5 rad/s, so subtracting 0.30 rad/s leaves a sustained lean almost alone and kills the
flip outright. Why a damper and not a spring: a restoring spring strong enough to stop a
125 kN·m catapult also raises the roll stiffness ~3× and would drop the dy stable lean to
~7° — it would delete the cyclone. A damper changes the transient, not the equilibrium.

**Recorded as rejected (do not retry):** the same guard at `LO 16 / HI 22→32 / K 55 000 /
cap 90 000` — it engaged at tilt 16 with the pitch rate already at 97 °/s and **6 of 6 runs
still rolled** (roll max 22-89°, tilt 92-140°). The guard has to be at full strength by ~20°.

## 5. After (same live path, same spot, 6 runs)

| run | tilt max | pitch | roll | vy max | y max | yaw p50/p90 | turns | path | box | upY min | rolled |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 15.8° | 15.7 | 6.5 | 2.37 | 2.27 | 1.91 / 2.96 | 2.98 | 50.3 | 23×11 | 0.962 | no |
| 1 | 18.9° | 13.8 | 18.1 | 2.21 | 2.19 | 2.09 / 3.10 | 3.28 | 49.0 | 16×8 | 0.946 | no |
| 2 | 29.2° | 25.6 | 20.3 | 3.26 | 3.54 | 1.38 / 2.46 | 2.37 | 58.1 | 25×14 | 0.873 | no |
| 3 | 150.7° | 38.8 | −71.6 | 3.62 | 3.51 | 1.09 / 2.54 | 1.56 | 64.0 | 28×30 | −0.872 | **yes** |
| 4 | 31.0° | 30.7 | 18.6 | 2.14 | 2.86 | 1.11 / 2.75 | 1.81 | 79.8 | 25×30 | 0.857 | no |
| 5 | 35.6° | 35.5 | 22.6 | 1.88 | 3.34 | 1.25 / 2.83 | 2.01 | 56.2 | 18×17 | 0.813 | no |

**1 of 6 rolled (was 4 of 5)**, and the donut still rotates and still leans:
moves credited `donut` ×6, `double_donut` ×2, `triple_donut` ×1, **`cyclone` ×2**
(lean 17° at 12 mph / 2.3 rad/s, lean 20° at 13 mph / 2.2 rad/s). Tilt peaks 15.8-35.6° stay
inside the 18-29° "up on the side" band the owner wants and under the 45° he counts as over.

**A second, independent battery of 6 (same protocol, fresh page) rolled 0 of 6**: tilt max
11.8 / 12.7 / 13.3 / 13.6 / 19.8 / 33.5°, upY min 0.834-0.979, yaw p50 1.60-2.08 rad/s, turns
2.45-3.10 in 10 s, boxes 11×21-32×8, `donut` ×6, `double_donut` ×3. So **12 live runs after the
change: 11 upright, 1 over** (against 4 of 5 before). That battery also credited **two
`double_cyclone`s** — 2 full rotations leaning 33° at 14 mph / 2.7 rad/s, and 2 leaning 20° at
12 mph / 2.1 rad/s — which is the `n >= 2` cyclone rung `CYCLONE-LADDER.md` §7 recorded as
never once observed in ~45 live spins.

**The one that still goes over is a different event** — traced: at 4.60 s the truck is already
**2 m in the air** (y 3.51) at 18.5-20 mph, the fastest run of the six, with **1 wheel then 0
wheels in contact for 0.5 s**, rolling at 86-100 °/s. The guard is gated on loaded wheels, so it
is off there by design, and it would have to be off — adding air attitude control is exactly
what the owner rejected ("wayyy too much attitude control now in the air"). Fixing this one
needs the launch itself to stop, not a torque.

## 6. Non-regression battery (all after the change, damage model off + reset per run)

| test | measured | documented baseline | verdict |
|---|---|---|---|
| 20 hard full-lock corners, live path, 16-28 mph | **0 tipped**, tilt median 12.70°, max 31.09° (17 of 20 in 12.0-13.2°) | 0 tipped, median 12.34°, max 12.53° | 0 tipped; see §7 |
| 20 four-metre drops, ±21° roll/pitch | **0 tipped**, upY min **0.873**, all 20 end level (tilt 0.6-1.1°) | 0 tipped, upY min 0.873 | identical |
| launch 0-8 m (stepSim, flat lane) | 1.483 / 1.483 / 1.592 s | 1.467-1.617 s (mean 1.55) | unchanged |
| launch 0-20 m | 2.467 / 2.475 / 2.583 s | 2.417-2.592 s (mean 2.52) | unchanged |
| launch 0-28 mph | 2.050 / 2.067 / 2.183 s | 2.025-2.175 s | unchanged |
| braking 20 → 0 (live) | 1.250 / 1.275 s, 5.64 / 5.76 m | 1.308-1.350 s, 6.15-6.45 m | unchanged (marginally shorter) |
| top speed, flat lane | 61.1 mph | 60.0-60.4 mph (lane-limited) | unchanged |
| skidpad / full-lock WOT circle | the live path's own full-lock circle IS the donut: 2.4 rad/s mean at 13 mph, 2.4-2.9 m radius (judges' read) | 0.555 g at 13.6 mph, r 6.82 m (stepSim step-turn) | not comparable — see §7 |
| `stepSim` + 4WS 10 s donut (the axle-diff anchor) | upY min **0.973 / 0.973 / 0.977**, turns 2.72 / 3.10 / 2.80, peak tilt 12.2-13.4°, box 13×23-21×20 | upY min 0.973, turns 3.15 | unchanged |
| `tsc --noEmit -p tsconfig.json` | clean | — | |

## 7. Still open / not proven

- **The vertical launch survives.** Every pinned donut still gets thrown (vy 1.9-3.6 m/s, y up
  to 3.5 m) by the corner bottoming out at 97 % of its stroke and rebounding through the
  researched digressive valving. The guard stops the ROTATION, not the launch — and the one
  remaining rollover is precisely a tumbles that happens after that launch. Cutting the launch
  itself means touching `BUMP_STOP_FORCE` / the rebound curve, which `SUSPENSION-RESEARCH.md`
  pins; it was not touched here.
- **The corner battery's worst tilt rose** (12.53° → 31.09°, in 3 of the 20 runs, 0 tipped). The
  guard is a rate damper that starts at 12° of lean, so a corner that gets to 12° is now helped
  rather than stopped; it recovered in all 20, but the number moved and should be watched.
- **No skidpad / g number was re-measured on the axle-diff protocol** (their 0.555 g figure is a
  `stepSim` step-turn that no longer exists as a protocol here); the honest comparable rows are
  the `stepSim`+4WS anchor and the live-path donut above.
- **One truck, one spot, one track**: stock driveline (front LSD 1.10 / rear spool), Allegiant
  flat dirt at x −30 / z −40. No donut on a bank, on ruts, on an imported track, or with a
  per-truck `DRIVELINE_OVERRIDES` entry.
- **The `pivot`-off A/B is 6 + 6 runs on a chaotic event**: 3/6 vs 5/6 is directionally clear
  (the escalation cannot be the cause when turning it off makes it worse) but is not a
  confidence interval, and the 1-of-6 after must be read the same way.
- **No tuning-panel slider was added** for the guard, and none was changed. The five constants
  are package-level, not `TruckTuning` keys.
- **FOLLOW-UP (`docs/TILT-GUARD-BACKFLIP.md`): the guard as shipped here also damped a BACKFLIP.**
  `tilt` (acos(upY)) is pitch as much as roll and `tGate` was 1.0 for any upright truck with wheels
  down, so a truck climbing a kicker at 20-40 deg of pitch got the full 150 kN m cap (7x the 22 kN m
  air-pitch assist) exactly while the rotation was being built: measured on Allegiant's miniflip
  kicker, lip pitch rate **-152 deg/s and 25.1 deg of launch pitch against -214 deg/s and 34.5 deg
  with the guard held at K = 0**. The guard is now multiplied by a spin blend (`|yawSigned|`, `want`
  or the driver at lock) — off for a straight ramp climb, unchanged in a donut (the lock term is 1.0
  for the whole of a pinned donut, so this document's donut numbers stand).
