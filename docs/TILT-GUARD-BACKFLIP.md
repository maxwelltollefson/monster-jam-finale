# The tilt guard killed the backflip: the guard is now gated on the SPIN

Owner's report: **"Something with the updates causes the backflip to not work anymore. It used to
work just fine before."** The suspect was the donut tilt guard added in `caee020`
(`docs/DONUT-ROLLOVER.md`). It is the cause, and the measurement is a pitch rate at the lip.

**Only `src/truck.ts` changed** (+30 lines: five constants, one stored gate value, one line in the
guard's gate). `src/judging.ts` untouched, no tuning-slider change, no commit in this pass.

---

## 1. Why the guard could ever touch a backflip

`caee020` damps a torque about the HORIZONTAL axis of the body's angular velocity with the yaw
component removed — that axis carries **pitch as much as roll** — proportional to
`tiltLean = smoothBlend(acos(upY), 12, 22 deg)`, with `tGate` = the roll damper's upright x
loaded-wheel blend (0.35 flank floor, so **1.0 for any upright truck with wheels down**). A truck
climbing a backflip kicker is at 20-40 deg of **pitch** with its wheels loaded: `tiltLean` 1,
`tGate` 1, and `80000 x (pitch rate - 0.30)` saturates the 150 kN m cap. Against the 22 kN m
`AIR_PITCH_TORQUE` in `src/main.ts` that is 7x the assist, applied exactly where the rotation has
to be BUILT — the guard only releases once no wheel is loaded, i.e. once the truck is already
airborne, which is too late.

It was never a roll-only guard, and the donut it was built for is a **spin**: yaw 1.6-2.5 rad/s,
over-yaw 1.6-2.5x, driver at lock, `want` 0.4-0.9. A backflip approach is a **straight ramp
climb**.

## 2. Protocol

Allegiant (`allegiant2026`), 120 Hz, headless Chrome over CDP, own vite on :8797, rAF frozen. The
owner's own input path: `__MJ.damage.setEnabled(false); __MJ.damage.reset();` →
`__MJ.startEvent(['freestyle'], true)` → `__MJ.place(...)` → 130 settle steps → `__MJ.press('w')` →
`__MJ.stepAssisted(1)` x 1400, every step sampled (pitch, pitch rate about the body's right axis,
yaw rate, upY, the four contact flags, per-wheel bits, rpm, gear).

Line: **the arena's backflip kicker, `miniflip` at (20.07, 29.32), 1.80 m crest**, approached from
(20.07, 62.87) heading -Z (yaw 180, 33.5 m run-up — the arena's dirt ends at z 66, so the 45 m
run-up in `docs/BACKFLIP-RESEARCH.md` starts off the field and no longer reproduces). Full throttle
held through the flight. **40.3-42.1 mph at the lip, air 1.7-8.4 s, landing on the lid or a save.**

"Pitch rate at the lip" = the peak nose-up rate over the last 0.25 s of ground contact (the exact
last grounded step is noisy by ±60 deg/s; the window is stable). Sign: **- = nose up** (body +X
points right; the judges' own `pitchRot` is the positive-nose-up mirror of it).

The A/B is **interleaved on one page** (5 + 5) through a temporary `globalThis.__MJTILT_K` probe
hook, because a flip-ramp launch is bistable (`references/physics-tuning.md`) — the hook is removed
and `grep __MJTILT src/` is empty in the shipped tree.

## 3. The regression, measured

| guard | lip pitch rate (deg/s) | launch pitch | tiltLean / gate at the lip | guard torque asked for |
|---|---|---|---|---|
| **on** (HEAD, `caee020`) | **-126, -152, -157, -141, -184** — median **-152** | 24.8 / 26.5 / 26.7 / 25.1 / 19.8 deg — median **25.1** | 1.0 / 1.0 | 157-220 kN m (capped at 150) |
| **off** (`K = 0`) | **-144, -191, -214, -218, -216** — median **-214** | 39.3 / 29.9 / 34.5 / 34.5 / 33.8 deg — median **34.5** | 1.0 / 1.0 | — |

* **The guard cuts the pitch rate the truck can build on the ramp by 28 % (medians) and the launch
  pitch by 9.4 deg.** 5 of 5 guard-on runs sit below 5 of 5 guard-off runs in peak rate
  (-184 vs -191 at the worst/best boundary): clean separation, not an overlap.
* The guard's own gate was **1.0 through the whole launch** (`tiltLean` 0.91-1.0 in the lip window)
  and the replica of its torque reads 157-220 kN m against the 150 kN m cap — i.e. **saturated**.
* Rotation over the flight: 143-209 deg in both arms (the flight is dominated by the air-pitch
  assist once the truck is airborne, and the truck spends 8 s of most runs resting on its lid, which
  the judges count as "air"). **The lip is where the difference is.**
* `want` (the pivot escalation's demand) is **exactly 0** on this line and |yaw| through the lip
  window is **0.02-0.53 rad/s** (`yawAtLip` median 0.03) — the numbers the gate is built on.

No credited backflip is reachable on this ramp with the guard fully off either (the judges want
2*pi - 0.35 rad = 340 deg; `docs/BACKFLIP-RESEARCH.md` needs 31 mph at the lip and 2.6 s of air and
this line gives 1.7-2.1 s of real air), so the **credit** proof is on the line that is documented as
creditable — §5.

## 4. What changed (`src/truck.ts`)

The guard is no longer armed by tilt alone. Its gate is multiplied by a **spin blend** — the donut's
own three signals, all already computed in that scope:

```
tiltSpin = max( smoothBlend(|yawSigned|,        TILT_GUARD_SPIN_LO  0.60, HI 1.40 ),
                smoothBlend(want,                TILT_GUARD_PIVOT_LO 0.03, HI 0.25 ),
                smoothBlend(|lastInput.right|,   TILT_GUARD_LOCK_LO  0.40, HI 0.70 ) )
tGate   = (ROLL_DAMP_FLANK + (1 - ROLL_DAMP_FLANK) * side) * smoothBlend(loaded, 1, 2) * tiltSpin
```

* **line 2096-2101** the five constants (with the measurement block above them),
* **line 4598** `let tiltSpin = 0;` next to `tiltLean`,
* **line 4634-4640** `tiltLean` as before, then `tiltSpin` from the yaw rate, `want` and the driver's
  steering input — inside the same block that already computes `yawSigned` and `want`,
* **line 4833** the guard's gate gains `* tiltSpin`.

Everything else is untouched: `TILT_GUARD_LO/HI/RATE_LO/K/MAX`, the deadzone, the torque axis, the
150 kN m cap, `pivot = want * pivotS * (1 - tiltLean)`.

**Why three terms and not just the yaw rate.** A yaw-only gate was built and measured first: it
took the pinned 10 s donut battery to **2 of 12 rolled but with 7 of 12 runs dipping under upY 0.6**
because a donut's own yaw rate swings down to 0.67-1.0 rad/s between corners, and the gate was
muting the guard exactly there. `want` alone has the same hole (`PIVOT_YAW_LO` is 0.95). The
**steering input** is the term that makes the guard arithmetically identical to `caee020` in every
donut — a donut is a full-lock pivot, `lastInput.right` is ±1 the whole time (measured: right -0.83
to -1.00 through a 6 s pinned donut, `tiltSpin` 1.000 on every sample) — while a backflip run holds
throttle only, so `|right|` is 0 and `want` is 0.

**The `pivot` recede (`1 - tiltLean`) was checked and left alone**: `want` is 0 on the ramp climb,
so `pivot` is 0 with or without it.

## 5. Verification

### 5.1 The backflip, after the fix (same line, same protocol, n = 5)

| | guard on (HEAD) | guard off (K=0) | **fixed** |
|---|---|---|---|
| lip pitch rate, deg/s | -152 (median) | -214 | **-195** (mean -197.4 vs -197.2 off) |
| launch pitch, deg | 25.1 | 34.5 | **29.8** |
| `tiltSpin` at the lip | — | — | **0.000** (yaw 0.41-0.47, steer 0) |
| guard torque at the lip | 150 000 (capped) | — | **0 N m** |

The fixed arm is the guard-off distribution (mean lip rate -197.4 against -197.2; the median is 19
deg/s short of it, inside the run-to-run spread of the off arm itself, which spans -144 to -218).

### 5.2 A credited backflip — Glendale, the line `BACKFLIP-RESEARCH.md` calls creditable

`glendale-wf-freestyle`, the second container (75.13, -163.07) yaw 90, 80 m run-up, full throttle,
same live protocol, 4 attempts after 2 warm-ups:

**run 1: `backflip` credited — "387 deg back rotation off 7.1 m of air"**, 30.8 mph at the lip,
79.2 deg of launch pitch, pitch rate **-482 deg/s** at the lip, air 4.1 s, landed upY 0.041 and
recovered. (The other three runs of the battery reached the lip at 9.3 / 12.4 / 21.1 mph — the
approach over that mound is a coin flip, exactly as `BACKFLIP-RESEARCH.md` records — and credited
`monster_air` / `huge_air` / `big_air` / saves instead.)

### 5.3 Donut battery — the guard is bit-identical to `caee020` inside a donut

12 pinned 10 s donuts, live path (`press('w')+press('a')`, 1200 steps), Allegiant (-30, -40):
**6 of 12 rolled, tilt max 29.3-120.3 deg, yaw p50 0.29-1.67, turns 1.31-2.74, cyclone x7, donut x4.**

**Read that against the fact that the guard cannot have changed here**: `lastInput.right` is -1 for
the whole run, so the new lock term is 1.0, `tiltSpin` is 1.000 on every sample and the torque is
the same expression `caee020` shipped, term for term. The same battery run with the *weaker*
(yaw-only) gate an hour earlier on the same page scored **2 of 12 rolled, upY min 0.97/0.97/-0.02/
0.79/0.76/-0.09/0.97/-0.04/-0.12/-0.30/-0.23/-0.82** — i.e. two 12-run batteries of the same code
path differed 3x in rollover count. That is the mound lottery `docs/DONUT-LAUNCH.md` §8 recorded
(its own spot gave 1 of 6, 0 of 6, 1 of 6, 1 of 8 across passes), **not** a regression: the donut's
verdict is that the LAUNCH is the arena mound under a bottomed-out corner, and no tilt-guard number
touches it.

Where the donut is flat, the numbers are the documented ones to the decimal — 6 runs at (0, 29):

| | measured (fixed) | `DONUT-LAUNCH.md` §3.3 flat-dirt row |
|---|---|---|
| rolled | **0 of 6** | 0 of 3 |
| tilt max | 12.0-13.4 deg | 12.4-13.3 deg |
| yaw p50 | 1.56-1.87 rad/s | — (donut reading) |
| turns / 10 s | 2.78-3.09 | — |
| vy max | 0.68-1.11 m/s | 0.67-0.79 |
| credits | `donut` x6, `double_donut` x5 | donut + double_donut x3 |

`stepSim` + 4WS 10 s donut anchor (3 runs): upY min **0.971 / 0.977 / 0.977**, turns **3.15 / 3.16 /
3.25**, tilt 12.3-13.9 deg — documented anchor upY min 0.973, turns 3.25.

### 5.4 Non-regression battery (all after the change, damage off + reset per run)

| test | measured | documented baseline | verdict |
|---|---|---|---|
| 20 hard full-lock corners, live path, 16-28 mph | **0 tipped**, tilt median **12.73 deg**, max **13.21 deg**, upY min 0.985 | 0 tipped, median 12.70-12.75, max 28.4-31.1 | 0 tipped; the 28-31 deg max was the truck hopping a mound, not reproduced here |
| 20 four-metre drops, roll/pitch swept -21..+21 deg | **0 tipped**, upY min **0.872**, all end level (tilt <= 1.00 deg), min travel 0.108 m, peak corner 65 kN | 0 tipped, upY min 0.873 | identical |
| launch 0-8 m (stepSim, flat lane) | 1.492 / 1.508 / 1.608 s | 1.483-1.592 (pre-guard 1.467-1.617) | unchanged |
| launch 0-20 m | 2.475 / 2.492 / 2.592 s | 2.467-2.583 | unchanged |
| launch 0-28 mph | 2.042 / 2.075 / 2.175 s | 2.050-2.183 | unchanged |
| braking 20 -> 0 (live) | 1.225 / 1.233 s, 5.52 / 5.60 m | 1.250-1.283 s, 5.64-5.76 m | unchanged (marginally shorter) |
| top speed, flat lane | **62.9 mph** | 61.1 mph (lane-limited) | within the lane-limited spread |
| `npx tsc --noEmit -p tsconfig.json` | clean | — | |

The launch rows matter: the guard used to be armed through a launch wheelie too (launch pitch
15-19 deg > `TILT_GUARD_LO` 12), so the fix returns them to the pre-guard band rather than the
`caee020` band — and they land inside both.

## 6. Still open / what is not proven

* **Allegiant's `miniflip` still cannot produce a credited backflip** — with the guard off it
  delivers 143-209 deg against the judges' 340 deg bar. This pass restores the LAUNCH (pitch rate and
  launch pitch), not the ramp. The credited line in the game is Glendale's second container (and
  Fargo's), which is now credited again — 1 of 4 attempts, because the approach is bistable.
* **The donut battery's rollover rate is spot-limited and chaotic**: 2 of 12 and 6 of 12 for the
  same code path an hour apart, against 1 of 12 in `docs/DONUT-ROLLOVER.md` §5. The change is
  provably inert in a donut (`tiltSpin` 1.000, `right` -1), but **a fresh 12-run battery at the
  documented spot on a clean machine is the honest re-check** before quoting "1 in 12 or better".
  Nothing here shows the guard's donut job weakening — the numbers only show that 12 runs at
  (-30, -40) cannot resolve it.
* **A donut that is NOT at full lock** (a gamepad player at 50 % steer, or a cyclone on a bank) now
  gets the guard only through the |yaw| and `want` terms: below yaw 0.60 rad/s with the driver under
  0.40 lock, the guard is off. That is a real hole if such a spin can wheelie — untested.
* **A full-lock ramp climb** (someone steering hard up a kicker) still arms the guard at full
  strength and would still lose the launch pitch.
* One truck (the default roster truck), the stock driveline, Allegiant + Glendale only; no bank, rut
  or imported-track backflip, no per-truck `DRIVELINE_OVERRIDES` case.
* Harness: `%LOCALAPPDATA%/hermes/cache/scratch/mj/bf/` (`probe.js` `__BF.flip/corner/drop/launch/
  brake/topSpeed/donut/simDonut`, `drv.py`, `ab_flip2.json`, `fix_flip.json`, `donut_fix*.json`,
  `nonreg*.json`, `glendale_fix.json`).
