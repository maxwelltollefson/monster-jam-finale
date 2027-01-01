# Per-axle differentials: what was built and what it measured

The owner's ask, verbatim:

> "The donuts are still really bad and I think I know why. Many monster trucks will have the front
> be an unlocked axle and the back be locked. I think our simulation has all 4 locked so it's hard to
> do a donut and cyclone. Send out some agents and gather together what you need to put this into the
> game to make it super realistic."

The research side of that question is `docs/AXLE-DIFF-RESEARCH.md` (same repo, written in parallel by
a read-only agent). **This file is the measurement record for the code that landed**, and it is the
reason two of the shipped defaults differ from the owner's literal ask.

Everything below was measured headless on Allegiant (`allegiant2026`), 120 Hz, one page, rAF frozen
(`window.requestAnimationFrame = () => 0`), through `__MJ.stepSim` / `__MJ.truck.applyTuning` /
`__MJ.truck.controller.GetDifferentials()`. The damage model was **disabled and reset** for every
regression row — an earlier pass of this work was polluted by a truck whose transmission had worn to
`failed` (1.2) and whose wheels were at 0.48-0.77, and it read as a 10 % launch penalty that did not
exist.

---

## 1. What landed (`src/truck.ts`)

### 1.1 What Jolt can actually express

`VehicleDifferentialSettings::CalculateTorqueRatio` (Jolt 1.1.x source) starts from the fixed split
`(1 - mLeftRightSplit) / mLeftRightSplit` and, **only if `mLimitedSlipRatio < FLT_MAX`**, computes

```
alpha = min((omega_max / omega_min - 1) / (mLimitedSlipRatio - 1), 1)
```

and hands the **slower** wheel `base*(1-alpha) + alpha` and the faster wheel `base*(1-alpha)`. So:

| setting | Jolt value | behaviour |
|---|---|---|
| OPEN (unlocked) | `FLT_MAX` | the branch is skipped: a fixed **50/50 torque split at ANY hub speed difference**. Jolt's own header: "Set to FLT_MAX for an open differential". |
| LOCKED (spool) | `1.05` (`DIFF_SPOOL_RATIO`) | alpha = 1 past a 5 % hub difference → **all** the axle's torque to the slower wheel. As close to a spool as a torque-bias device gets; the airborne wheel is the fast one, so it gets nothing. |
| LIMITED SLIP | `1.05 … 8` | locked up to that speed ratio, letting go past it. |

**Nothing below 1.0 can be allowed.** `(mLimitedSlipRatio - 1)` is the divisor, and the failure is
worse than a NaN. Measured, setting both axles' `mLimitedSlipRatio` directly from a probe, 60 WOT
steps from a standstill:

| value | hub omegas (rad/s) after 60 steps | verdict |
|---|---|---|
| `1.0` exactly | `19.9, 20.4, 17.5, 15.6`, 6 mph | survives (Jolt's `min(NaN, 1)` returns 1) but trips Jolt's own `JPH_ASSERT(mLimitedSlipRatio > 1.0f)` in a debug build |
| `0.999999` | **`-27 692, +27 732, +29 165, -29 127`**, 4 mph | alpha goes **negative**, the fractions invert and **one wheel is driven backwards** — the axle fights itself at ±29 000 rad/s |
| `1.000001` / `1.02` (from that state) | ±23 000 / ±19 000 | the hubs never recover: `place()` zeroes the BODY's velocity, not the wheel omegas |

That is why `diffLimitedSlipRatio()` floors at `DIFF_SPOOL_RATIO` and the slider's own minimum is
1.05: the tuning cannot reach the pathological values.

### 1.2 The tuning fields

All in `TruckTuning` / `DEFAULT_TUNING` / `TUNING_LIMITS` (`src/truck.ts`), plain numbers like every
other key, with the house-style justification comment on each.

| key | unit | shipped | range | maps to |
|---|---|---|---|---|
| `diffFrontMode` | 0 open / 1 spool / 2 LSD | **2 (LSD)** | 0-2 | preset for the front pair |
| `diffRearMode` | same | **1 (LOCKED)** | 0-2 | preset for the rear pair |
| `diffFrontLsdRatio` | ratio (max/min hub speed) | **1.10** | 1.05-8 | `front.mLimitedSlipRatio` in LSD mode |
| `diffRearLsdRatio` | ratio | 1.60 | 1.05-8 | `rear.mLimitedSlipRatio` in LSD mode |
| `diffCentreLsdRatio` | ratio, **0 = fixed 50/50** | **1.40** (unchanged) | 0-8 | `ctrl.mDifferentialLimitedSlipRatio` |

`mLeftRightSplit` stays 0.5 on both axles and is not exposed (it is only the base split when
alpha = 0). `mEngineTorqueRatio` stays 0.5 / 0.5: **both axles are driven**.

Plus `DIFF_OPEN/DIFF_LOCKED/DIFF_LSD`, `DIFF_SPOOL_RATIO`, `DIFF_LSD_MIN/MAX`,
`diffLimitedSlipRatio(mode, ratio)`, `centreLimitedSlipRatio(ratio)`, and a per-truck override hook:

- `DRIVELINE_OVERRIDES: Record<truckId, {front, rear}>` — **empty at stock**. `public/assets/models/
  trucks/trucks.json` was checked: 53 rows, keys `id, name, driver, rank, family, familyName, body,
  bodyUrl, bodyPath, hash, skin, skinId, skinMapUrl, skinsByMaterial, enginePlacement, lengthM,
  tris, bytes, year, note` — **no driveline field**, and `src/trucks.ts` `toDef()` whitelists what
  it copies, so a catalog row could not reach the physics anyway. `drivelineOf(getSelectedTruckId())`
  is read at build time and applied **only when the id is in the table**, so a probe's or the
  panel's own `applyTuning` still stands. A truck that really runs spools both ends is one line:
  `{ front: DIFF_LOCKED, rear: DIFF_LOCKED }`.
- `applyTuning()` writes both axles' `mLimitedSlipRatio` and the centre ratio live, so `__MJ.truck.
  applyTuning({diffFrontMode: 0})` is a one-call A/B. **Not reachable from the tuning panel's
  sliders yet**: `src/tuning.ts` re-declares `TruckTuning` and its `TUNING_KEYS`/`TUNING_GROUPS`
  (a different agent's file), so it drops keys it does not know. The panel therefore shows the
  driveline in its SHOCKS readout (`#mj-tune-shocks`: "Driveline: front axle LIMITED SLIP — Jolt
  α=1 past 1.10:1; rear axle LOCKED (spool) — …" — verified rendered, 3 625 chars) and a slider row
  needs one line in `src/tuning.ts`.

### 1.3 Why the shipped front is a tight LSD and not an open diff

The owner's premise (front open / rear locked) was built first and then measured against its
alternatives — table in §3. An open front **lost** every donut metric and turned the front axle into
a one-wheel peel. `docs/AXLE-DIFF-RESEARCH.md` §1.2 independently reaches the same conclusion from
the sources (Clark planetary axles are locked both ends, the ZF APL-B765 pair is limited-slip both
ends; no Monster Jam truck is documented with an open front). `DIFF_OPEN` remains one tuning value
away and is the honest A/B of the premise.

---

## 2. Open vs locked: the lifted-wheel evidence

One wheel jacked up (its `mSuspensionMaxLength` set to 0.05 m from a probe, so the ray can never
reach the dirt — `wheel.GetSettings()` returns the LIVE settings object, and `applyTuning` rewrites
it, so the tuning has to be applied BEFORE the jack). 2 s at 30 % throttle, straight, from rest, on
the flat at (-30, -40). 3 repeats per value for the sweep. "λ" is the hub's own
`|GetLongitudinalLambda()|` — the drive impulse the tyre is actually delivering.

### 2.1 Front-left jacked, rear axle locked (the shipped rear)

| front setting | Jolt LSR | FL (airborne) hub ω | FR (grounded) hub ω | ratio | FR λ | speed at 2 s |
|---|---|---|---|---|---|---|
| **OPEN** | `FLT_MAX` | 33.9 | 6.3 | **5.3:1** | **32.9** | 9.65 m/s |
| LSD 8.0 | 8.0 | 28.3 | 8.3 | 3.4:1 | 43.4 | 10.65 |
| LSD 4.0 | 4.0 | 23.8 | 9.5 | 2.5:1 | 54.5 | 11.28 |
| LSD 1.3 (the old stock value) | 1.3 | 17.9 | 13.4 | 1.33:1 | 65.5 | 12.18 |
| **LOCKED (spool)** | 1.05 | 23.3 | 13.0 | 1.79:1 | 61.1 | 11.41 |

Ranked by the impulse the grounded tyre gets: **1.3 ≈ 1.05 > 4.0 > 8.0 > OPEN**. The open axle puts
half the front axle's torque into a wheel that is in the air.

### 2.2 Fine sweep, 3 repeats each (front-left jacked, LSD mode)

| LSR | measured hub ratio (mean of 3) | grounded-wheel λ (mean) | speed at 1.25 s |
|---|---|---|---|
| 1.05 | **1.20** | **63.9** | 7.39 |
| 1.10 | 1.23 | 63.6 | 7.38 |
| 1.20 | 1.31 | 64.7 | 7.45 |
| 1.30 | 1.38 | 64.4 | 7.42 |
| 1.50 | 1.49 | 64.3 | 7.45 |
| 1.80 | 1.65 | 62.9 | 7.41 |
| 2.50 | 1.92 | 60.3 | 7.37 |
| 4.00 | 2.38 | 54.6 | 7.27 |

The pair is held to within roughly `LSR` of each other, and **the drive transfer is already
saturated by 1.2-1.5**: going below ~1.2 buys nothing measurable, which is why `DIFF_SPOOL_RATIO`
= 1.05 is safe (and it is the only value that measurably fixes the hubs together, 1.20:1).
This is a torque-bias device, not a spool: a real spooled axle would read **1.00:1**.

### 2.3 Rear-left jacked (front LSD 1.10 in all three)

| rear setting | BL (airborne) | BR | ratio | BR λ | speed at 2 s |
|---|---|---|---|---|---|
| **LOCKED (spool)** | 13.7 | 12.5 | **1.09:1** | **163.1** | 9.97 m/s |
| LSD 1.3 | 15.5 | 12.2 | 1.27:1 | 170.3 | 10.10 |
| OPEN | 29.9 | 4.2 | **7.1:1** | **36.9** | **4.92 m/s** |

An open rear with a wheel in the air loses **half** the truck's speed (4.9 m/s against 10.0) — the
clearest single number in this file for "the rear must be locked".

---

## 3. The donut table

Protocol: 10 s, `{forward: 1, right: 1}`, **steer mode 4WS** (the player's A/D hold — the real game
donut is W+A, and `stepSim` bypasses `inputs.ts`, so the counter-steer has to come from the steer
mode), from a standstill on the flat at (-30, -40), damage model off and reset per run, 4 runs per
row. `__MJ_PIVOT_OFF` is a **probe-only** temporary gate in `updateSuspension()` that was reverted
before commit (`git diff` and `tsc` clean, the string does not exist in `src/`).

| config | yaw p50 (rad/s) | yaw p90 | turns / 10 s | peak roll (deg) | roll mean | upY min | pivot mean | front hub ratio | rear hub ratio | r_min (m) | cyclone credits |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **shipped: front LSD 1.10 / rear spool, centre 1.40, pivot ON** | **1.97** | 2.96 | **3.15** | **5.70** | 1.6 | 0.973 | 0.28 | **1.10:1** | 1.04:1 | **0.64-0.80** | 2 of 9 |
| front OPEN / rear spool, centre 1.40, pivot ON | 1.54 | 3.00 | 2.58 | 7.33 | 2.1 | 0.905 | 0.23 | 6.3-70:1 | 1.03-1.09 | 0.73-1.00 | 1 of 6 |
| the OLD driveline (both ends 1.3), pivot ON | 2.02 | 2.89 | 3.20 | 6.05 | — | 0.973 | 0.29 | 1.16:1 | 1.05:1 | 0.61-1.06 | 0 of 10 |
| front LSD 1.10 / rear spool, **pivot OFF** | 1.85 | 2.73 | 2.95 | 12.88 | — | 0.958 | 0 | 1.07-1.39 | 1.17-3.09 | 0.55-0.68 | 0 of 8 |
| front OPEN / rear spool, **pivot OFF** | 1.39 | 2.21 | 2.10 | **15.9** | — | 0.914 | 0 | 5.1-34:1 | 1.03-1.05 | 1.56-1.82 | 0 of 2 |
| OLD both 1.3, **pivot OFF** | 1.59 | 2.45 | 2.59 | 9.02 | — | 0.973 | 0 | 1.16:1 | 1.06:1 | 0.68-1.68 | 4 of 6 |

Runs over 45°: **0 of 4 in every row except the OPEN front with the escalation off — 1 of 4 rolled
to 75.8° and finished at upY 0.074.** (Earlier battery, 240-step protocol: 4 of 4 under 45° on the
shipped diffs, upY min 0.973.)

Per-wheel hub omegas in the shipped donut (rad/s): **FL 22.5 / FR 23.2 / BL 18.4 / BR 18.5** — the
front pair 1.12:1, the rear 1.04:1. The same donut on the **old** driveline: FL 20.5-22.6 / FR
23.4-25.0 (1.16:1) — i.e. **the old front axle was already differentiating as much as the new one**,
which is the measurement that kills "our sim has all four locked" as the cause. The real difference
is the OPEN front: **FL 7-9 / FR 43-46 (the unloaded front wheel lit up, a one-wheel peel)** and the
rotation-centre read (`pivotCentre2`, 900 steps: FL 4.72 m from the instantaneous centre, FR 5.96,
BL 2.78, BR 4.29; ω FL 12.3, FR 42.0) — a 3.4:1 split with the *further* wheel spinning.

**Cyclone** (the `src/judging.ts` ladder replicated in the probe: one full signed rotation while
grounded, `|yaw| > 0.85`, 4 ≤ speed < 26 mph, upY > 0.6, r ≤ 5.6 m, ≤ 12 m from the spin centroid,
0.75 s gap; CREDITED when the rotation's mean speed ≥ 12.5 mph **and** (peak lean ≥ 15° or mean yaw
≥ 2.0 rad/s)): reachable on every row that has the pivot escalation on — the shipped diffs credited
2 of 9 rotations (mean speed 12.3-12.8 mph, mean yaw 2.2-2.5 rad/s, lean 5-6.6°), the old driveline
0 of 10 (its rotations ran 9.1-12.6 mph). The gate that binds is **speed**, not yaw: the shipped
truck pivots at a mean 11.8-13.3 mph against the 12.5 mph gate.

**Tightest sustainable radius**: r_min (speed / yaw, taken while |yaw| > 0.5) 0.64-0.80 m on the
shipped diffs, 0.61-1.06 m on the old ones, 1.56-1.82 m with an open front — the open front makes
the truck run a **wider** circle, not a tighter one.

---

## 4. THE PIVOT QUESTION — is the escalation still carrying it?

**Yes, and it is doing most of the work. The new diff model does not replace it.**

- With the escalation ON, `pivot` reaches **1.00** in every single run (mean 0.23-0.34) on every
  config: the gates (yaw ≥ 0.95-2.10, over-yaw ≥ 1.35, slip ≥ 0.35 or β ≥ 26°, |steer| ≥ 0.55, 0.55 s
  hold) are all satisfied by a scripted full-lock power donut in this build, so it is fully on.
- Turning it OFF costs the donut **0.24 rad/s of yaw** (shipped: 1.97 → 1.85 p50), **0.2 turns**
  (3.15 → 2.95) and **2.2× the peak roll** (5.70 → 12.88°). Without the escalation the truck also
  stops banking rotations: **0 cyclone credits of 8** against 2 of 9 with it.
- The diff model is not inert — it is worth **+0.58 rad/s and +1.05 turns** over an open front with
  the escalation off (1.85/2.95 vs 1.39/2.10) and it removes the open front's 75.8° roll — but the
  escalation is what turns a pivot into a *leaning* cyclone.
- **Do not remove the escalation in this pass** (it was not: the temporary gate is reverted). The
  numbers for the next pass: at the shipped diffs a scripted donut peaks at **5.7-6.6° of roll**
  where the earlier pass's numbers were "roll mean 15.6° / max 81.9° in the 1.5-2.0 rad/s band" —
  this protocol (4WS, 13 mph, r ≈ 2.9 m) simply does not reproduce that band, so **the escalation's
  roll budget should be re-measured on the protocol that produced the 15.6° figure before anyone
  touches `PIVOT_MU`.**

---

## 5. The centre diff: measured, and it stays at 1.40

`docs/AXLE-DIFF-RESEARCH.md` §3.0 calls this the highest-value line: at
`mDifferentialLimitedSlipRatio` 1.4 the centre diff sends **all** the engine torque to the slower
**axle** past a 40 % axle-speed difference, and the doc expects that to be taking the drive off the
lit rear in a donut. Measured (4 runs each, `SetDifferentialLimitedSlipRatio(FLT_MAX)` from the
probe):

| front / rear | centre | yaw p50 | turns | peak roll (4 runs) | upY min | r_min |
|---|---|---|---|---|---|---|
| OPEN / spool | **1.40** | **1.54** | **2.58** | 8.25 / 5.74 / 6.28 / 9.04 | 0.905 | 0.73-1.00 |
| OPEN / spool | 50/50 (FLT_MAX) | 1.27 | 2.08 | **36.8** / 7.19 / 10.5 / 25.0 | **0.643** | 1.57-2.15 |
| LSD 1.10 / spool | **1.40** | **1.97** | **3.15** | 5.16 / 5.68 / 5.92 / 6.02 | 0.973 | 0.64-0.80 |
| LSD 1.10 / spool | 50/50 (FLT_MAX) | 1.85 | 2.95 | 10.3 / 13.9 / 14.0 / 13.4 | 0.958 | 0.55-0.68 |

Opening the centre diff is **worse** in both front configurations: 15-20 % less yaw/turns and 2-4×
the peak roll. The reason is in the same data: in this truck's power donut the front pair's
**average** hub speed is the higher one (one front is lit — 43-46 rad/s against the rear's 22), so
the stock bias-to-the-slower-axle law feeds the **rear**, which is the axle that is driving. The
research doc's premise (rear = the fast axle, front = the slow one) is not what the sim's donut does.

So `diffCentreLsdRatio` ships at **1.40** (today's value) and the lever exists (`0` = fixed 50/50)
with this table in its comment. Re-test it if a future grip/CG change moves the donut's hub speeds
around.

---

## 6. Non-regression table (damage model OFF, same lane, same protocol)

Flat lane x = -34, heading +Z, from a standstill. 3 launches per row.

| metric | shipped (front LSD 1.10 / rear spool) | OLD (both 1.3) | verdict |
|---|---|---|---|
| 0-8 m | 1.467 / 1.567 / 1.617 s (mean 1.55) | 1.450 / 1.458 / 1.633 (mean 1.51) | equal within run-to-run noise (the docs' 1.525 s baseline is this) |
| 0-20 m | 2.417 / 2.542 / 2.592 s (mean 2.52) | 2.358 / 2.358 / 2.600 (mean 2.44) | +3 %, inside the spread |
| 0-28 mph | 2.025 / 2.175 / 2.142 s | 2.142 / 1.917 / 2.150 s | equal |
| speed at 4.67 s / 5 s | 59.2 / 60.0 / 60.0 mph, 5 s: 60.01 | 60.1 / 60.0 / 60.1, 5 s: 60.03 | top speed unchanged (2nd-gear limiter, lane-limited) |
| braking 20 → 0 | 1.308 / 1.342 s, 6.15 / 6.45 m | 1.267 / 1.350 s, 5.70 / 6.47 m | unchanged |
| full-lock WOT circle (skidpad) | **0.555 g at 13.6 mph, radius 6.82 m, roll 2.19°** | 0.297 g at 7.3 mph, radius 4.21 m, roll 4.23° | the locked front was scrubbing the speed away; the truck now carries a full-lock circle. Lateral μ (0.90) untouched. |
| 20 hard full-lock corners 16-28 mph | peak roll max **2.99°**, mean 2.69, **0 tipped**, max yaw 1.20 | max **4.40°**, mean 3.77, 0 tipped, max yaw 1.59 | the new diffs roll ~35 % LESS in traffic |
| 20 big-air landings (4 m free drops, 0-21° roll/pitch) | **0 tipped**, upY min 0.902, 4 wheels down at 3.5 s in all 20 | 0 tipped, upY min 0.902 | unchanged |
| straight under power, both fronts down | drift 0.058 / 0.135 m, max |yaw| 0.055 / 0.060 rad/s, 4 contacts | drift 0.042-0.140, max |yaw| 0.031-0.079 | the truck does not pull: the open/LSD front cannot yaw it |

**The launch numbers in an earlier pass of this work read 0-8 m 2.42 s vs 2.20 s and 0-28 4.67 s at
22.5 vs 26.9 mph — a 10 % straight-line penalty for the open front that DOES NOT EXIST.** That
battery ran with the damage model on: the truck came in with `trans` wear 1.2 (`failed`) and the
wheels at 0.48-0.77 (`critical`) after ~50 000 steps of donut abuse. With damage disabled and reset
per run the two drivelines are equal. **Any diff A/B in this repo has to set
`__MJ.damage.setEnabled(false); __MJ.damage.reset()` first.**

---

## 7. What could not be verified

- **The absolute numbers do not line up with the earlier pass's baselines**, so the A/B above is
  internal: stock μ 1.45/1.26 and skidpad 1.16 g, the 15.6°/81.9° donut roll band and the 1.5-2.1
  rad/s post-escalation band all came from other protocols (and older grip states). The donut here
  is a 4WS 13 mph pivot at r ≈ 2.9 m; it rolls 5.7-6.6° peak, not 15.6° mean.
- **The `press('w')+press('a')` live input path was not used** — `stepSim` + `setSteerMode('4WS')`
  reproduces the counter-steer but not `inputs.ts`'s pedal filter or the countdown/run-end machine.
  A real player donut through `stepAssisted` was not measured.
- **Only Allegiant**, one spot (x -30/-34, z -40 to -58), no ruts/ramps: no donut on a bank or off a
  jump, no cyclone on the fenced tracks.
- **A spool cannot be built from Jolt's LSD.** Every "LOCKED" row is a torque-bias approximation
  (hubs held to ~1.05-1.2:1, never 1.00). If the owner wants a real locked axle the follow-up is a
  per-step coupling torque between the two hubs (the same shape as the anti-squat / damper forces),
  not a Jolt setting.
- **The tuning panel has no diff sliders** — `src/tuning.ts` (another agent's file) does not carry
  the keys, so `TUNING_GROUPS` cannot render them. The keys are live through
  `__MJ.truck.applyTuning()`, the readout is in the panel, and the slider row is a one-line follow-up
  in that file.
- **The `pivot` escalation was measured through a temporary probe gate** that has been removed;
  the with/without numbers in §4 are from that gate, and the shipped build has no such flag.
- The `1.0` / `0.999999` division-by-zero table in §1.1 leaves the truck's hubs spinning at
  ±20-30 000 rad/s for the rest of the page session (they do NOT recover) — that is a probe hazard,
  and the reason the shipped floor exists.
