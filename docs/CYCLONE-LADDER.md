# Cyclone calibration under the per-axle driveline (what was measured, what moved)

Follows `docs/AXLE-DIFF-MEASURED.md`. That pass proved the diffs were **not** the donut blocker
(the old front axle was already differentiating at 1.16:1, and the new diffs moved the donut
2.02 → 1.97 rad/s) and left the cyclone ladder crediting 2 of 9 rotations. This pass re-measured
the ladder **on the input path the owner actually uses** and re-calibrated `src/judging.ts`.
**`src/truck.ts` is byte-identical to HEAD** — nothing in the physics, the driveline or the
`pivot` escalation was touched.

---

## 1. Protocol

Allegiant (`allegiant2026`), 120 Hz, one page, rAF frozen, **the live input path**:
`__MJ.startEvent(['freestyle'], true)` (practice) → `__MJ.place(-30, 2.7, -40, 0)` →
`__MJ.press('w')` / `press('a')` → `__MJ.stepAssisted(1)` in a loop, sampled every 3 steps.
`__MJ.damage.setEnabled(false); __MJ.damage.reset()` before **every** run (the axle-diff pass's
10 % phantom penalty). `press('a')` is the A/D hold-to-engage counter-steer, so this is the
owner's W+A donut; `state().steerMode` still reads `FWD` while the rear axle is being counter-
steered (it is the HUD pill's mode, not the physics).

**The live path is NOT `stepSim`.** The same 10 s donut measures, on the same spot:

| path | yaw p50 | mph p50 | peak tilt | 10 s travel | rolled |
|---|---|---|---|---|---|
| `stepSim(1200, {forward:1, right:1})`, steer mode 4WS (the axle-diff protocol) | 2.07 | 11.5 | 22.6° | 12 × 13 m | **no** (upY 0.923) |
| `press('w')+press('a')` + `stepAssisted` (the owner's) | 1.44-1.71 | 12.2-12.8 | 11-90° | **21 × 23 m** (50 m of path) | **4 of 5** |
| the mirror `{right:-1}` in `stepSim` | 1.42 | 11.8 | 102° | 19 × 21 m | **yes** (upY −0.212) |

`inputs.ts` ramps the steer (and the throttle) instead of snapping them, so the live truck
arrives at full lock already rolling at 9-12 mph and slides out of its own spin — it walks
**50 m of path in 10 s** and, on flat dirt (dirt height 0.07-0.12 m under every rollover point),
goes onto its side in most pinned 10 s runs. **That is a pre-existing behaviour of the build, not
of this pass** — `src/truck.ts` is unchanged, so every roll number below is the state the diffs
landed in. It is reported here because it is the reason the ladder's own numbers are noisy.

---

## 2. What the truck actually does (22 banked rotations, live path)

| | mean speed (mph) | mean yaw (rad/s) | tilt peak (deg) | radius (m) |
|---|---|---|---|---|
| plain donut, W+A held 10 s | 11.0-14.3 | 1.67-2.53 | **11.0-15.8** | 2.2-3.4 |
| pulsed / feathered donut (no rollover, 6 of 6 upright) | 11.3-12.6 | 1.68-2.38 | 11.1-16.2 | 2.1-3.1 |
| entry speed then full lock (the "driven harder" spin) | 13.0-16.3 | 1.88-1.97 | 14.1-37.5 | 3.3-3.9 |
| **up on the side** (the truck tipping, 6 rotations) | **12.0-13.0** | 1.90-2.32 | **17.6-37.5** | 2.4-3.4 |

**Speed and yaw do NOT separate a cyclone from a donut on this truck.** The up-on-the-side
rotations run at the same 12-13 mph as a plain one, and the fastest rotation measured
(16.3 mph, 2 s of entry speed then lock) leaned 14.1° and stayed a donut. **Lean is the only
honest separator**, which is also the sport's own picture ("up on the side").

## 3. What moved (`src/judging.ts` `TH`)

| constant | before | after | why |
|---|---|---|---|
| `CYCLONE_SPEED` | 12.5 | **12.0** | it sat inside the plain band (11.0-14.3) → credited a plain donut as a CYCLONE in 2 of 5 runs, and refused a 29.2° rotation at 12.02 mph. Now a FLOOR (the rotation was driven) at the slowest up-on-the-side rotation measured. |
| `CYCLONE_LEAN` | 15 | **17** | 15 sat inside the plain band — two plain rotations read 15.14° and 15.76°, and 15° is reached without doing anything special. 17 is above every plain rotation (max 16.22°) and under the lowest real cyclone (17.64°). |
| `CYCLONE_YAW` | 2.0 | **2.6** | 2.0 sat inside the plain band (1.67-2.53) and handed the cyclone to a plain 2.06 / 2.19 rad/s rotation on its own. 2.6 is above every plain rotation measured. |
| `DONUT_BOX` | 12 m | **20 m** | at 12 m the box threw the run away mid-rotation: the same runs accumulated **1.9-2.4 turns** of signed yaw while only **one** rotation banked — which is what kept `double_`/`triple_` from ever firing. 20 m is still a leash, and a corner is excluded by `DONUT_RADIUS` 5.6 m + the 0.25-0.38 turn net, not by the box. |

`CYCLONE_LEAN` is now the discriminator and the comment block says so; the ladder's own detail
string already prints the lean, so the move log reads
`1 full rotation at 16 mph, 2.2 rad/s, 3.2 m radius, leaning 37 deg, 2.9 s`.

## 4. The pivot contradiction — measured

`PIVOT_ROLL_DAMP_FADE` 0.85 (roll damper × 0.15 at full pivot) and `PIVOT_SWAY_FADE` 0.40 were
A/B'd in one page session through a temporary probe gate (removed before commit; `grep pivotProbe
src/truck.ts` → 0). 3 pinned 10 s live donuts per row:

| roll fade | sway fade | tilt peak per run | upY min | rolled |
|---|---|---|---|---|
| **0.85 (shipped)** | 0.40 | 13.9 / 97.0 / 151.8 | 0.971 / −0.122 / −0.881 | 2 of 3 |
| 1.00 (damper fully OFF at pivot) | 0.40 | 161.6 / 171.2 / 19.9 | −0.949 / −0.988 / 0.940 | 2 of 3 |
| 0.50 | 0.40 | 96.1 / 91.5 / 99.9 | −0.107 / −0.025 / −0.171 | 3 of 3 |
| 0.00 (damper stays fully ON) | 0.40 | 102.7 / 11.2 / 26.4 | −0.219 / 0.981 / 0.896 | 1 of 3 |
| 0.85 | 0.00 (bars stay ON) | 164.2 / 138.8 / 106.6 | −0.962 / −0.752 / −0.285 | 3 of 3 |

Per-rotation tilt tells the cleaner story: fade 0.00 → 10.2-13.1°; fade 0.85 → 12.0-13.9°;
fade 1.00 → **27.2-29.1° in 2 of 3 runs**.

- **The roll-damper cut is NOT what kills the lean route.** Removing it entirely (fade 0) makes
  the truck lean *less* (10.2-13.1°), because the cut is one term inside a balance that is set by
  lateral grip. Cutting it further (fade 1.0) is what produces 27-29° — and 2 of 3 rollovers.
- **So there is no rollover-safe damper setting that separates a cyclone from a donut**, and the
  gate is the thing that has to give. Nothing was softened: the escalation is untouched, and the
  roll numbers above are identical before and after this pass (same `src/truck.ts`).

## 5. After (same live path, shipped constants)

| spin | credits | detail |
|---|---|---|
| pinned W+A, 10 s (3 runs) | `donut` ×3, one of them `donut`+`double_donut` | 13 mph / 2.0 rad/s / 11° ; 12.2 mph / 1.8 / 11.7° |
| pulsed/feathered donut (3 runs) | `donut`+`double_donut` ×3 | 11-12 mph / 1.7-2.4 rad/s / 11-16° |
| 18 s pulsed donut | `donut`+`double_donut`, 3.84 turns, tilt max 14.83°, **no rollover** | |
| entry speed then lock (3 runs) | `cyclone` ×1 (13.5 mph, 17.6°), `donut` ×1 | |
| 5 s entry + 17.5 s locked | **`cyclone` 16 mph / 2.2 rad/s / 37° lean, then `double_donut`** 13 mph / 16° | the 2nd rotation missed `double_cyclone` by 1.3° of lean |
| **cyclone credits across the plain-donut battery** | **0 of 6 runs** | before: 2 of 5 |

**False-positive sweep (live path, must be 0)** — 20 hard full-lock corners 16-21 mph, 8 straight
runs, 8 slaloms, 6 brake-stops: **0 donut / 0 cyclone credits**. (1 of the 8 slaloms put the truck
on its side — the repeated full-lock flick, not a credit.)

**Roll batteries** (tilt = total tilt `acos(upY)`, the number the judges read; the 3-4.4° in older
passes is pure roll):

- 20 hard full-lock corners: **0 tipped**, tilt median 12.34° / max 12.53°, entry 20.8 mph.
- 20 big-air landings (4 m free drops, ±21° roll/pitch): **0 tipped**, upY min 0.873, all 20
  ended on all four wheels upright.
- 4-6 × 10 s pinned donuts: the rollovers in §1 — pre-existing, unchanged by this pass.

## 6. Rhythm (v1.1.244) — undisturbed

`scoreRhythm(moves, clockUsed)` was not edited (`git diff src/judging.ts` touches only the four
`TH` constants and two comments). Re-measured in the live page through `import('/src/judging.ts')`:
steady 5 s beat over a 2:00 clock → **1.000** (22/22 gaps on it, "hits across 110 s of 120");
a slow even 9 s beat → **1.000**; a 5-hit burst then a park → **0** ("not enough of a run to have
a beat"); 5 hits → **0**; under a 20 s clock → **0**.

## 7. Still open

- `double_cyclone` / `triple_cyclone` share the `cyclone` predicate and the `n >= 2` rung is
  proven live (`double_donut` in 5 of the last 8 spins, and one run was 1.3° of lean from
  `double_cyclone`) — but **no multi-rotation cyclone was observed in ~45 live spins**, because
  the truck reaches 18-37° of lean only as it goes over, which ends the run.
- The live-path rollover in a pinned 10 s power donut (4 of 5) is the biggest remaining donut
  complaint and it is now the *physics*, not the recogniser: the live steer ramp arrives at full
  lock with 9-12 mph of speed and the truck slides 50 m. `stepSim` does not reproduce it (the
  same donut there never rolls), so any future work has to be measured through `press` /
  `stepAssisted`, never `stepSim`.
- Only Allegiant, one flat spot (`x -30`, `z -40`), no ruts or banks.
