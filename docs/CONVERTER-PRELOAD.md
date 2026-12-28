# CONVERTER PRELOAD (power-brake): hold brake + throttle, launch from the stall

Player request (verbatim): **"Also if you hold the brake and the gas at the same time it should
preload the converter for racing so you can get a good launch. Just like in real monster jam."**

This is the design pass only: **no file under `src/` was edited.** Every number below was measured
on HEAD `76bc3dc` (v1.1.238) through `__MJ.stepSim` on the flat lane, 120 Hz, 3 launches per line.
The implementation pass lands the code on top of these numbers and re-runs §7.

---

## 1. Drivetrain map (file:line, HEAD 76bc3dc)

### Engine (all in `src/truck.ts`)

| what | value | where |
|---|---|---|
| crank torque | `TRUCK.fMaxTorque` **1600 N·m** (1180 lb-ft) | truck.ts:204 |
| idle / limiter | `idleRPM` **1200**, `maxRPM` **7600** | truck.ts:205-206 |
| torque curve | `TORQUE_CURVE` 1.00 flat **2800-6000**, 0.95 @7000, 0.86 @7600; `torqueFraction(rpm)` reads it | truck.ts:669-712 |
| crank inertia | `ENGINE_INERTIA` **0.50 kg·m²** | truck.ts:391 |
| damping / overrun | `ENGINE_ANGULAR_DAMPING` 0.35 /s, `ENGINE_OVERRUN` **1.25 /s** | truck.ts:392-393 |
| throttle lead | `THROTTLE_LEAD` **2**, module-level `prevPedal` (shared by every truck!) | truck.ts:309, 311 |
| limiter | fuel cut `LIMITER_CUT_TIME` **0.10 s**, `LIMITER_HYSTERESIS` 40 rpm | truck.ts:652-653 |
| clutch fallback | `CLUTCH_STRENGTH` 55 N·m per rad/s | truck.ts:654 |

### Converter (a real fluid model, on throttle **and** off — both halves already exist)

- `CONVERTER_STALL_RPM` **3400**, `CONVERTER_TR0` **2.0**, `CONVERTER_COUPLE` **0.90**,
  `CONVERTER_TR_EXP` 1.35, `CONVERTER_CLUTCH_MAX` 400 — truck.ts:536-545.
- `CONVERTER_CAPACITY` is **derived**, not a knob: `C0 = fMaxTorque × torqueFraction(stall) / ω_stall²`
  = 1600 / 356.05² = **0.012621 N·m·s²** (truck.ts:712-715). K ≈ 85 rpm/√(N·m).
- ON-THROTTLE, truck.ts:5137-5214 (runs whenever the pedal is down and `|gearRatio| > 0.02`):
  `g(SR) = 1 − SR⁴` (SR > 1: `max(−1, −4(SR−1))`), `T_p = C0 ω_p² g`, `TR = 1 + (TR0−1)(1−SR/0.9)^1.35`,
  `T_t = TR·T_p`, and the crank ODE `I dω_p/dt = T_engine(rpm, cmd) − T_p` integrated and written
  with `SetCurrentRPM` (truck.ts:5191-5197). The TURBINE torque reaches the wheels by setting
  `mClutchStrength` to the fluid's secant `TR·C0·ω_p(1+SR²)(1+SR)` (truck.ts:5208-5213) — so Jolt
  still does the implicit solve against diffs/LSD/contacts.
- OFF-THROTTLE (a lift): `CONVERTER_LIFT_RPM` 2500, `CONVERTER_DECAY` 7.5 /s, `CONVERTER_DRAG_TORQUE`
  500 N·m, `CONVERTER_DRAG_WHEEL` 10000 N·m, `CONVERTER_COAST_TORQUE` 5, `CONVERTER_RISE` 12 —
  truck.ts:441-452, applied at truck.ts:5081-5136; the drag is a body force at the four contact
  patches (truck.ts:5427-5443) so it makes no yaw moment.
- **There is no clutch and no separate "store":** the crank speed is a solved equilibrium
  (`impellerRpm`, truck.ts:3757, re-read at truck.ts:5247 and reported by `telemetry().rpm`),
  `hubRpm` (truck.ts:5045-5049) is the turbine speed, `SR = hubRpm/impellerRpm` (truck.ts:5148).

### Gearing, brakes, mass

| what | value | where |
|---|---|---|
| gearbox | `TRUCK.gearRatios` **[1.82, 1.00]** (Powerglide), `reverseRatio` 1.82 | truck.ts:227, 233 |
| final drive | `diffRatio` **21.82** (6.20 axle × 3.52 hub); `tuning.finalDrive` mirrors it | truck.ts:264, 876 |
| 1st-gear chain | 1.82 × 21.82 = **39.71 : 1**; r = 0.8382 m → **47.38 N of thrust per N·m of turbine torque** | — |
| mass | `TRUCK.mass` **5443 kg** (weight 53.4 kN) | truck.ts:103 |
| **brake, normal** | `BRAKE_TORQUE_WHEEL` **9000 N·m per wheel** (36 kN·m total) | truck.ts:1875, applied truck.ts:3582 |
| **brake, lock-up** | `BRAKE_TORQUE_LOCK` **20000 N·m per wheel**, gated on `brake > 0.5 && handbrake > 0.5` | truck.ts:1876, 5405-5413 |
| where the brake is applied | `controller.SetDriverInput(cmd, 1, brake, handbrake)` (truck.ts:5422); the per-wheel limit is the 3-state rewrite at truck.ts:5408-5413 | — |
| grip | effective μ **1.05 long** (Δ=12 % slip peak) → **56.1 kN** of thrust; the spinning plateau is **0.63 μ = 33.5 kN** (measured thrust at full throttle) | skill physics-tuning, re-confirmed below |
| front-engine trucks | `FRONT_ENGINE_CG_BIAS` 0.1731, trims +0.085 / −0.100 m → 53.2 % front static load | truck.ts:1450-1458 |

### Input path (`src/inputs.ts` → `src/main.ts` → `truck.drive`)

- keyboard/touch pedal targets: `w`/`arrowup` +1, `s`/`arrowdown` −1, `touchGas` = +1,
  `touchBrake` = **−1** (overrides) — **inputs.ts:312-317**. **`w`+`s` together cancel to 0.**
- pad: `fwd = readBindingValue(throttle) − readBindingValue(brakeReverse)` — a SINGLE signed axis
  (**inputs.ts:267**), and `gp.brake = 0` always (**inputs.ts:278**). `handbrake` is a separate
  button (inputs.ts:277).
- brake-vs-reverse: `fwdTarget < 0 && speed > REVERSE_ENGAGE_SPEED` → `forward = 0, brake = 1` for
  the 1.10 s `REVERSE_LOCK_TIME` window (**inputs.ts:344-365**).
- the two filters actually emitted: `this.throttle` (rise `THROTTLE_RATE` **12/s**, fall
  `THROTTLE_RELEASE_RATE` **25/s**) and `this.brakeVal` (`max(brake, hb)`, **8/s**) — inputs.ts:382-385,
  returned as `{forward, right, brake, handbrake, rearSteer}` (inputs.ts:402).
- live drive call: `truck.drive(riiCut ? 0 : assistedForward(...), inp.right, inp.brake, inp.handbrake)`
  — **main.ts:3189**; standing-start ramp `LAUNCH_RAMP_TIME` 0.08 s applies while `speed <
  LAUNCH_STANDSTILL_SPEED` (**main.ts:3076-3093**). Probe path: `__MJ.stepSim(n, input)` calls
  `truck.drive(inp.forward, inp.right, inp.brake, inp.handbrake)` directly — **main.ts:5888-5908**.
- **`truck.drive(forward, right, brake, handbrake)` already accepts a throttle AND a brake at the
  same time (truck.ts:2524). Nothing in `inputs.ts` ever emits both.**

---

## 2. The trap, measured (why this is not a 4-line change)

**Holding the brake with the throttle down today does nothing — the truck drives straight through
the brakes.** `__MJ.stepSim` from rest with `{forward:1, brake:1}` (mid-engine truck):

| t (s) | rpm | mph | dist (m) | slip |
|---|---|---|---|---|
| 0.1 | 2818 | 0.51 | 0.00 | 0.84 |
| 0.2 | 3334 | 1.67 | 0.04 | 1.51 |
| 0.4 | 3730 | 4.20 | 0.29 | 1.33 |
| 0.6 | 3958 | 6.86 | 0.78 | 1.19 |
| 1.0 | 4239 | 11.96 | 2.46 | 0.42 |
| 1.5 | 4496 | **18.19** | **5.89** | 0.02 |

Arithmetic that predicts it exactly:

- at stall SR = 0: `T_p = C0·ω² = 1600 N·m`, `TR = 2.0` → `T_t = 3200 N·m`
  → ×39.71 = **127.1 kN·m at the wheels** = **151.6 kN of thrust**.
- today's brake: 4 × 9000 = **36 kN·m** — 3.5× short. Even the lock-up brake (4 × 20000 = 80 kN·m)
  is 1.6× short.
- the tyres cannot help either: peak grip is 56.1 kN (= 47 kN·m at the wheels) and the *spinning
  plateau* is 33.5 kN — which is exactly the 0.55-0.63 g creep measured above.

**Required brake torque to hold a stalled converter: 127.1 / 4 = 31.8 kN·m per wheel.**

**Resolution (this is the design's core):** raise the per-wheel brake torque **only inside the
power-brake state**, never globally. `BRAKE_TORQUE_WHEEL` 9000 is 0.77× the locked-wheel threshold
(11.75 kN·m/wheel = μ 1.05 × 13.35 kN corner × 0.8382 m) which is why today's 20.4 mph stop reads
`maxSlip` **1.00** — right on the lock edge; anything much above ~11.7 kN·m/wheel applied *while
rolling* is a four-wheel lock-up with no steering. The gated state (stationary, forward gear, both
pedals, engine alive) has no rolling case, so it can carry 3.5× that.

---

## 3. Baseline standing launch (throttle pinned from rest, no brake)

Flat lane **x = −34, heading +Z**, `__MJ.place(-34, 1.6, -50, 0)` + 90 idle steps, 120 Hz, 3 launches.
Distances are `z − z₀`; times are from the first throttled step.

| metric | mid-engine (Son-uva Digger, default) | front-engine (Max-D) |
|---|---|---|
| **0-8 m** | 1.592 / 1.550 / 1.550 s | 1.592 / 1.583 / 1.592 s |
| **0-20 m** | 2.550 / 2.450 / 2.450 s | 2.567 / 2.567 / 2.575 s |
| 0-28 mph | 2.083 / 1.867 / 1.875 s | 2.142 / 2.142 / 2.150 s |
| peak rpm | 7575-7580 (limiter) | 7561-7600 |
| peak slip | 3.54-3.60 | 3.33-3.46 |

Mid-engine trajectory (one run, every 0.1 s):

| t | 0.1 | 0.2 | 0.3 | 0.4 | 0.5 | 0.6 | 0.7 | 0.8 | 0.9 | 1.0 |
|---|---|---|---|---|---|---|---|---|---|---|
| rpm | 2823 | 3642 | 4669 | 5699 | 6649 | **7525** | 5929 | 6497 | 5438 | 3942 |
| mph | 1.70 | 3.00 | 4.22 | 5.65 | 7.21 | 8.72 | 10.18 | 11.56 | 12.92 | 14.48 |
| dist | 0.03 | 0.12 | 0.27 | 0.49 | 0.78 | 1.14 | 1.57 | 2.06 | 2.61 | 3.22 |
| slip | 0.61 | 1.77 | 2.60 | 2.67 | 2.95 | 2.74 | 2.96 | 2.05 | 1.73 | 1.02 |
| gear | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | **2** | 2 |

rpm at fixed times (mid): 0.05 s **2120**, 0.1 **2820**, 0.2 **3610**, 0.3 **4510**, 0.5 **6440**.

**Two facts that decide the whole design:**
1. The crank is at the 3400 flash by **0.16-0.18 s** already (3610 rpm at 0.2 s), so "the converter
   is not loaded yet" is worth at most that window.
2. From ~0.2 s the launch is **friction-plateau limited** (slip 2.6-3.0 → 33.5 kN of thrust, 0.63 g).
   Applying more torque cannot add thrust: it only spins the tyres harder. This is the same finding
   the tuning file records for the launch traction limiter, and §4 re-confirms it for the converter.

---

## 4. What the preload is actually worth (measured, before any code)

The intended state was emulated in the probe (nothing in `src/` touched): hold brake + throttle,
clamp the body's horizontal velocity AND the four wheel angular velocities (what an ideal hold brake
does: SR = 0), then release and launch. This is the **upper bound** for any implementation.

**Hold phase (mid-engine, brake + throttle, ideal hold):**

| t (s) | 0.1 | 0.2 | 0.3 | 0.4 | 0.5 | 0.6-0.8 |
|---|---|---|---|---|---|---|
| rpm | 2818 | 3309 | 3387 | 3398 | **3400** | **3400 flat** |
| hub (rad/s) | 0 | 0 | 0 | 0 | 0 | 0 |
| drift (m) | 0 | 0.01 | 0.01 | 0.02 | 0.02 | 0.04 |

The stall arrives at **0.2-0.3 s** and then holds **exactly 3400 rpm** (it is the model's own
equilibrium: `C0 = fMaxTorque·torqueFraction(3400)/ω_stall²`), with the turbine at zero speed and the
pump absorbing the engine's whole 1600 N·m. **No limiter interaction** (3400 ≪ 7600 − 40).

**Launch off the preload vs the plain launch (3 runs each, same staging):**

| metric | mid plain | mid preload | Δ | front plain | front preload | Δ |
|---|---|---|---|---|---|---|
| 0-8 m | 1.550-1.592 | **1.517 / 1.517 / 1.517** | **−2.1 % … −4.7 %** | 1.583-1.592 | **1.500 / 1.525 / 1.525** | **−4.2 % … −5.8 %** |
| 0-20 m | 2.450-2.550 | 2.500 / 2.500 / 2.500 | 0 … +2 % (in noise) | 2.567-2.575 | 2.458 / 2.508 / 2.517 | −2.1 % … −4.2 % |
| 0-28 mph | 1.867-2.083 | 2.067-2.075 | none | 2.142-2.150 | 1.992-2.100 | −1 … −7 % (noisy) |
| peak slip | 3.54-3.60 | 3.59-3.69 | same | 3.33-3.46 | 2.95-2.98 | same |
| limiter | 0.6 s | 0.6 s (7466 @ 0.6 s) | same | 0.6 s | 0.6 s | same |
| crank @ release | 1200 | **3400** | — | 1200 | **3400** | — |

**Metering the release makes it WORSE** (the "short ramp" instinct, measured). Same preload, then the
turbine torque (`mClutchStrength × slip`) capped for the first `capSecs` of the launch, front truck,
one harness for all rows (this loop replays `drive()` + `Step` by hand so the cap lands between them —
its control is 1.483 s, ~0.03 s quicker than `stepSim` because it skips `afterStep`):

| release | 0-8 m | 0-20 m | 0-28 mph | peak slip |
|---|---|---|---|---|
| **no cap (control)** | **1.483** | **2.392** | **1.817** | 3.05 |
| cap 2000 N·m for 0.8 s | 1.558 | 2.500 | 1.975 | 3.01 |
| cap 1600 N·m for 0.8 s | 1.542 | 2.467 | 1.942 | 2.90 |
| cap 1200 N·m for 0.8 s | 1.583 | 2.500 | 1.967 | 2.65 |
| cap 1200 N·m for 0.35 s | 1.650 | 2.633 | 2.192 | 2.39 |

Every cap loses time; the tyres are already on the plateau, so less torque is less thrust.
**Conclusion: release the brake in ONE step. Do not build a release ramp into the physics.** (The
"does not read as a rocket" requirement is satisfied by the physics itself: 151.6 kN of stall thrust
against 56.1 kN of grip can only light the tyres, and slip 3.6 is the same as the plain launch.)

### 3. (b) What the converter "stores" — answered with numbers

Nothing has to be added. The store is already in the model and it is small:

- **Turbine torque available at the release:** `TR0 × T_p = 2.0 × 1600 = 3200 N·m` from the first
  millisecond (vs **398.7 N·m** at idle: 199.3 N·m of pump absorption × TR 2.0). Thrust 151.6 kN vs
  **18.9 kN** at idle. That is the whole "preload" effect.
- **Crank rotational KE:** `½·I·ω²` = ½ × 0.50 × 356.05² = **31.7 kJ** at 3400 vs **3.95 kJ** at 1200
  → +27.7 kJ. For scale the truck's own KE at 10 m/s is 272 kJ, and it can only be spent through the
  tyres, which are already saturated — that is why the measured 0-8 m gain is only 0.03-0.09 s.
- **A torque-multiplication boost above TR0 is not offered.** It is non-physical (a real unit cannot
  exceed its stall ratio) *and* it would measure as nothing: thrust is grip-limited, and §4's cap
  table shows the same lever's sign in this sim. `TR0 = 2.0` already sits inside the 1.8-2.2 band.

### TARGETS the implementation pass must hit

| target | number |
|---|---|
| crank held in the stall | **3400 ± 30 rpm**, flat, from **0.30 s** to the release (assert at 0.3/0.6/1.0 s) |
| truck stationary while held | **|Δz| ≤ 0.05 m** over 1.2 s (today: 5.89 m in 1.5 s) |
| wheel slip while held | **≤ 0.05** (wheels locked, no dust, no wheelspin) |
| **0-8 m** | mid **1.46-1.53 s**, front **1.49-1.53 s** — i.e. **≥ 3 % better** than the baseline in §3 |
| 0-20 m | mid **≤ 2.52 s**, front **≤ 2.52 s** (≥ 1 %, do not chase more) |
| peak slip on release | **≥ 3.0** (the launch must still read as a launch) |
| peak torque multiplication | **TR0 2.0** at SR = 0, i.e. `T_t = 3200 N·m`, thrust **151.6 kN** |
| brake torque while held | **≥ 31.8 kN·m/wheel**; ship **`PRELOAD_BRAKE_TORQUE` 36000** (13 % solver headroom) |
| normal braking | **unchanged**: 20.4 mph → 0 in **1.32 s / 6.25 m**, 0.69 g, `maxSlip` ≤ 1.05 |

**Say this in the report to the player, not a bigger number: the preload is worth ~0.05 s on 0-8 m.**
"Far harder" is not deliverable through the converter in this sim — the launch is friction-plateau
limited. What the player *will* get is the hold itself (a stationary truck, the tach pinned at 3400,
the blower loaded, the squat) and a release that lights all four tyres.

---

## 5. The design

### 5.1 State (new, `src/truck.ts`, beside the lock-up block at truck.ts:5405)

```
powerBrake = brake >= 0.5 && forward >= 0.5 && forward > 0
          && transmission.GetCurrentGear() > 0            // forward gear only, NOT reverse
          && |v| < PRELOAD_MAX_MPH * 0.447                // stationary (0.67 m/s)
          && !damage.stalled && damage.power > 0.2        // a dead engine cannot preload
          && truck === playerTruck                        // same identity gate as the manual box
```
`tHeld` accumulates while true, resets to 0 the step it goes false. `preload = clamp(tHeld / PRELOAD_BUILD_TIME, 0, 1)`.

| constant | value | why |
|---|---|---|
| `PRELOAD_MAX_MPH` | **1.5** | a rolling power-brake is measured to be a 22 mph cruise (§6) and must be excluded |
| `PRELOAD_DWELL` | **0.15 s** | a brush does not count — the state (and the brake raise) only engages after 0.15 s of continuous hold |
| `PRELOAD_BUILD_TIME` | **0.40 s** | full `preload` at 0.40 s; the crank is measured at 3398 rpm by 0.4 s |
| `PRELOAD_BRAKE_TORQUE` | **36000 N·m per wheel** | 1.13 × the 31.8 kN·m stall turbine torque per wheel |
| `PRELOAD_MAX_HOLD` | **1.2 s** | heat budget, see 5.4 |
| `PRELOAD_RELEASE_TIME` | **0** (one step) | §4: every cap metered torque loses 0.06-0.17 s on 0-8 m |

### 5.2 The hold torque (the whole mechanic)

Extend the existing 3-line state machine at truck.ts:5408-5413 to three states, and rewrite the
per-wheel limit whenever the state changes:

```
const lockBrakes  = brake > 0.5 && handbrake > 0.5;                  // unchanged
const preloadHold = !lockBrakes && powerBrake && tHeld >= PRELOAD_DWELL;
const brakeTorque = lockBrakes ? BRAKE_TORQUE_LOCK
                  : preloadHold ? PRELOAD_BRAKE_TORQUE
                  : BRAKE_TORQUE_WHEEL;
```
`brakesLocked` (truck.ts:3707) becomes a small enum or a second flag so the telemetry/readers keep
working (grep for readers: `brakesLocked` is a local; `wheelSettings[i].mMaxBrakeTorque` is the one
that matters).

**Why no body force is needed:** with the wheel locked, the clutch torque (engine → wheel) and the
brake torque (wheel → chassis, through the wheel's 1-DOF constraint) cancel *inside* the truck, so
the contact patch carries ~nothing and the truck does not move — exactly how a real power-brake
works. **Risk: this is the one assumption the probe could not test** (the probe clamped velocities
directly). If it creeps, the fallback is already in the file: an equal body force at the four
contact patches, `F = T_t × gearing / r = 3200 × 39.71 / 0.8382 = 151.6 kN` (per wheel 37.9 kN),
applied with the `coastDrag` pattern at truck.ts:5427-5443 (equal at all four → zero yaw moment).
Gate it identically.

### 5.3 Release

The step `powerBrake` goes false, `wheelSettings[i].mMaxBrakeTorque` returns to `BRAKE_TORQUE_WHEEL`
in the SAME step (before Jolt's solve), `tHeld = 0`. No ramp, no stored torque term.
`preload` (0..1) survives for **0.6 s** as `preloadHold` purely as a *presentation* signal (audio
load, HUD tach flash, dust burst) — it must not touch the physics.

### 5.4 Heat / fade (so it cannot be held forever, and it is not damage-free)

The pump absorbs the engine's whole 1600 N·m at 3400 rpm = **570 kW** of slip heat.
12 L ≈ 12 kg of fluid, cp ≈ 2 kJ/(kg·K) → **23.7 K/s**: +28 K in 1.2 s, **+95 K in 4 s**.

- Capacity fade past `PRELOAD_MAX_HOLD` 1.2 s: `C0_eff = C0 × (1 − 0.35 × clamp((tHeld − 1.2)/1.5, 0, 1))`.
  Less capacity = the stall speed rises (the crank climbs), and `preload` decays to 0.55 by 2.7 s so
  a long hold gives no extra launch. Implement it as a multiplier on `CONVERTER_CAPACITY` in the
  on-throttle block (truck.ts:5173) so nothing else in the model moves.
- Damage: add wear while `preloadHold` — budget **0.006/s into `trans`** (one launch of a 13-cycle
  run is ≈ 0.0107 of trans wear in the shipped model, so a 1.2 s hold ≈ 0.007 = one launch) and
  **0.002/s into `engine`**. Wire it where the other per-step wear lands in `src/damage.ts`
  (the `trans` block is damage.ts:111-131, its launch/slip rules at damage.ts:757-766). A 10 s
  continuous power-brake is then ~0.06 trans — 6 % of the box, visible on the HUD, not a failure.

### 5.5 The presentation (this is what the player actually buys)

- **Audio**: `audio.ts` computes its engine load as `load = 0.34 + 0.66 * thr` (audio.ts:2244) and
  drives the voice, the recording bank (`sampleBank.update(r, thr, load)`, audio.ts:2280) and the
  blower/rasp gains off `thr`, `load` and `r` (audio.ts:2305-2316). With the pedal at 1 and the crank
  pinned at 3400 the truck already sounds loaded — **no new asset is needed**. Optional: a hiss/heat
  layer keyed on `preload >= 0.9` (fluid churn).
- **Dust/ruts**: while held, slip ≈ 0 → no dust, no ruts, no wheelspin. Do not fake it; the squat
  (the axle reaction) is the visual. Netplay already streams `out.rpm` and `out.thr`
  (main.ts:2105-2106), so a watcher hears the held engine with no protocol change.
- **HUD**: the tach sits at 3400 — no code needed.

---

## 6. Interactions (every one of these is a rule, not a note)

| subsystem | rule | why / measurement |
|---|---|---|
| **stall & misfire** (`damage.stalled`, `damage.misfireGate`, `damage.rpmDip`, `damage.power`) | the state requires `!damage.stalled && damage.power > 0.2`; a stalled engine never raises the brake | truck.ts:5067-5075 already zeroes `cmd` when stalled, but the brake raise is outside that block and must be gated explicitly |
| **RII kill** (sibling's `src/rii.ts`) | main.ts:3189 already feeds `drive(riiCut ? 0 : ...)` so `forward` → 0 and the predicate falls; **also** require `damage.power > 0.2` (the kill goes through `damageModel.killed` → `effects.stalled`, damage.ts:537-609) and clear `tHeld`/`preload` within one step | a dead engine must not preload, and the RII re-fire must not be a launch trigger |
| **reverse** | `transmission.GetCurrentGear() > 0` — **not** `|ratio| > 0.02` (reverse is −1.82, which passes the converter's own gate at truck.ts:5137) | in R with both pedals the truck would otherwise lock its wheels at 36000 N·m/wheel |
| **4WS** | no change: a locked wheel cannot yaw, and `updateSteering` still writes the angles | assert on the probe: steered hold, |Δx| ≤ 0.1 m, yaw ≤ 2° |
| **AI drivers** | gate the brake raise on `truck === playerTruck` (the manual-box precedent, truck.ts:326, 5280). `aiDriver.ts:1547-1569` does produce `brake > 0` with `forward > 0` in its braking branch | an AI that touched 36000 N·m/wheel at 0.9 mph would lock up mid-race |
| **normal braking** | `BRAKE_TORQUE_WHEEL` 9000 stays the only value reachable with the throttle up or while rolling | measured: 20.4 mph → 0 in 1.32 s / 6.25 m / 0.69 g with `maxSlip` **1.00**; the lock threshold is 11.75 kN·m/wheel |
| **idle brake** (`IDLE_BRAKE_*`, truck.ts:282-286) | untouched: it requires `|forward| < 0.02`, which the preload never has | — |
| **shift schedule** (truck.ts:5257-5275) | nothing to change: `demand = |pedal|` = 1 while held, `wheelRpmNext` = 0, so `landRpm = flashRpm` 3400 ≥ floor — and the box cannot shift up while stationary anyway (measured: gear stays 1 through a 0.8 s hold) | — |
| **limiter** | 3400 rpm is 4200 below the arming point; the probe shows zero cuts during the hold | — |
| **`place()` / reset / damage rebuild** | reset `tHeld`, `preload` and the brake torque on `resetTruckTo` and on any `wheelSettings` rebuild | `place()` does not reset the transmission; a stale 36000 in `mMaxBrakeTorque` would be a locked parking brake forever |

---

## 7. Input rule (exact — `src/inputs.ts` must grow a second channel)

Today **no input path can produce a throttle and a brake at once**: `w`+`s` cancel to 0
(inputs.ts:312-313), `touchBrake` forces `fwdTarget = -1` (inputs.ts:315), the pad sums
throttle − brake into one axis (inputs.ts:267) with `gp.brake = 0` (inputs.ts:278). So:

```
bothPedals =
     (keys.has('w') || keys.has('arrowup')) && (keys.has('s') || keys.has('arrowdown'))   // keyboard
  || (touchGas && touchBrake)                                                             // touch dock
  || (padGas > 0.5 && padBrakeReverse > 0.5)                                              // pad: needs
        //  the two binding values read separately — inputs.ts:267 currently subtracts them
```
When `bothPedals` and `this.lastSpeed < PRELOAD_MAX_MPH * 0.447`:
- skip the brake-vs-reverse branch (inputs.ts:350) and never enter the 1.10 s `REVERSE_LOCK_TIME`
  window (today `s` alone turns into REVERSE the moment the truck is under 0.8 m/s — inputs.ts:362);
- emit `forward = +1` through the existing rising filter (`THROTTLE_RATE` 12/s → 0.70 at 100 ms,
  0.95 at 250 ms — the pedal is at full before the 0.15 s dwell is over) and `brake = 1` through the
  8/s `brakeVal` filter;
- everything else (reverse from standstill with `s` alone, brake-only stops, handbrake, `handbrake`
  as the touch BRAKE button) stays exactly as it is.

Note the live path is *better* than the probes: `LAUNCH_RAMP_TIME` 0.08 s (main.ts:3076-3093) is
already spent during the hold, and the pedal filter is already at 1, so the live release has no
pedal lag at all — the live gain should beat the stepSim numbers above. **Measure both paths**
(`__MJ.press` + `stepAssisted` as well as `stepSim`; `clearKeys(); recLive(120)` first, because
`inputs.throttle` is stateful).

What counts as "held": **0.15 s of continuous `brake ≥ 0.5` and `forward ≥ 0.5` at under 1.5 mph** —
a brush does not count, and the brake raise only engages at/after the dwell.

---

## 8. Test plan (numbers, both trucks, flat lane x = −34, heading +Z, 120 Hz, 3 repeats)

**A. No-regression guards (must be unchanged)**
1. Plain launch: 0-8 m **1.55-1.59 s** (mid) / **1.58-1.60 s** (front); 0-20 m **2.45-2.58 s**;
   0-28 mph **1.87-2.15 s**; peak slip **3.3-3.7**; limiter first hit ~**0.6 s**; crank @0.2 s
   **3610 ± 60**.
2. Braking, throttle up: 20.4 mph → 0 **1.32 s / 6.25 m / 0.69 g**, `maxSlip` **≤ 1.05**; 40.2 mph →
   **2.53 s / 22.8 m / 0.71 g**. (Any change here means the 36000 leaked out of the state.)
3. Standing-start idle 1200 flat; reverse 0-20 unchanged (~1.31-1.54 s); a race heat's AI lap
   unchanged; `maxSlip` during a normal stop never ≥ 1.15.

**B. The hold**
4. `{forward:1, brake:1}` from rest, 1.2 s: **|Δz| ≤ 0.05 m** (today 5.89 m in 1.5 s), crank
   **3400 ± 30** at 0.3/0.6/1.0 s, hub ω **0 ± 0.02**, `slipMax` **≤ 0.05**, gear stays **1**, zero
   limiter cuts.
5. Dwell: a **0.10 s** tap of both pedals must not hold — assert the truck is ≥ 0.15 m further on
   after 0.5 s and `mMaxBrakeTorque` never left 9000.
6. Release: 0-8 m **≤ 1.53 s** (mid) / **≤ 1.53 s** (front) = ≥ 3 % better than §3; 0-20 m ≤ 2.52 s;
   crank at release **3400 ± 50**; peak slip **≥ 3.0**; the next step's brake torque is back to 9000
   (assert by a 20 mph stop right after a hold: 1.32 s again).
7. A hold on a steered front axle: |Δx| ≤ 0.10 m, |yaw| ≤ 2°.

**C. Guards against the trap**
8. Rolling: from 20 mph with both pedals held 1.0 s the state must not fire — wheels not locked
   (`maxSlip` ≤ 0.5) and the truck settles at **~22 mph** (today's measured cruise behaviour).
9. Reverse (gear −1) with both pedals: the state must not fire, no 36000 anywhere.
10. RII: kill the ignition mid-hold (`__MJ.rii` / `damageModel.killed`) → the hold clears within one
    step, the crank falls, the brake returns to 9000, and the RII re-fire does not launch the truck.
11. Stalled engine (`__MJ.damage.forceWear('engine', 1)` to fail it) with both pedals: no hold, no
    preload, behaves as today.
12. AI: with a race running, the AI truck's preload flag stays 0 for a whole heat and its wheels
    never lock.

**D. Heat / damage**
13. 1.2 s hold: trans wear **+0.006 ± 0.002**, engine **+0.002 ± 0.001**, no failure, `preload` = 1.
14. Hold 3.0 s: capacity faded ≥ 30 % → the crank is **≥ 3700 rpm** by 2.7 s (fade raises the stall)
    and the following launch must be **no faster** than the 1.2 s case (assert 0-8 m not better by
    more than 0.01 s).
15. 10 s continuous hold: trans ≈ **0.06 ± 0.015**, engine ≈ 0.02, no failure.

**E. Probe hygiene (these cost a pass if forgotten)**
16. Re-inject the probe after every HMR reload — the sibling's edits reload the page and `__CVP`
    vanishes mid-run.
17. `stepSim` bypasses `inputs.ts`: the live-path assertions need `__MJ.press('w')` +
    `__MJ.press('s')` + `stepAssisted(n)` with `game.phase === 'running'` (in `ended`/`menu` the
    live path drives `(0, 0, 1, 1)`).
18. `THROTTLE_LEAD` reads a module-level `prevPedal` shared by every truck, and the AI truck is
    stepped with 0 throttle in the same step: **in `stepSim` the commanded throttle is ~6 × the
    pedal passed in** (truck.ts:311, 5017). Never read a part-throttle number off `stepSim`.
19. `place()` does not reset the transmission — settle with zero input (`stepSim(90, {})`), never
    `{brake:1, handbrake:1}` (that pushes the box into reverse).
20. Stay inside the lane: the flat lane runs z −57.6 → +20 (wreck at −25.1/−15.6, ramp at z ≈ +25).
    Start at z = −50; a 4 s run ends near z = −10.

---

## 9. Risks and traps

1. **The brake raise must be state-gated, not value-gated.** 36000 N·m/wheel is **3.1× the grip
   lock threshold** (11.75 kN·m) — reachable with the throttle up it is a four-wheel lock-up with no
   steering. Every exit path (brake < 0.5, pedal < 0.5, |v| > 1.5 mph, gear ≤ 0, stall, RII, reset,
   damage rebuild, `place()`) must drop it in the same step.
2. **The internal-reaction assumption is untested.** The probe held the truck by clamping velocities
   (an ideal brake). If Jolt's solver lets the crank's reaction through (the crank is *our* scalar,
   not a Jolt body, so the engine's own reaction torque is never applied to the chassis), the truck
   will creep at up to 1.05 g. First implementation step: raise the brake torque only, and check
   |Δz| ≤ 0.05 m. If it creeps, add the 151.6 kN contact-patch hold force (§5.2).
3. **Do not add a release ramp and do not add a torque multiplier.** Both are measured losers
   (§4): caps cost 0.06-0.17 s on 0-8 m; a multiplier above TR0 is unphysical and grip-limited anyway.
4. **Do not raise `BRAKE_TORQUE_WHEEL`.** 9000 already sits at `maxSlip` 1.00 on a 20 mph stop; the
   absolute ceiling before a straight-line lock is ~11.7 kN·m/wheel. If the player later asks for
   better brakes, that is a separate pass with its own lock-up and stability measurements.
5. **The input channel is the real work.** Both pedals at once is impossible today on every device;
   keyboard `w`+`s` cancels to zero and the touch BRAKE button *is* the reverse button
   (inputs.ts:315, 367-372). Verify on the touch dock that GAS + BRAKE does not re-arm the 1.10 s
   reverse lock.
6. **Over-rev is not the risk; heat is.** At the stall the crank sits 4200 rpm below the limiter with
   the pump absorbing 1600 N·m — 570 kW into 12 L of fluid, 23.7 K/s. That is why the fade and the
   wear exist, and why the hold must be capped at 1.2 s of full effect.
7. **Variance is real.** 0-28 mph moves 1.87-2.08 s run to run on the same tree. The preload's whole
   effect is 0.03-0.09 s on 0-8 m: A/B with **≥ 3 repeats, interleaved on one page**, and judge on
   0-8 m and 0-20 m only — never quote 0-28 mph as the win.
8. **The win is small and must be reported as such.** The measured ceiling with an ideal hold is
   −4.7 % (mid) / −5.8 % (front) on 0-8 m and −2…−4 % on 0-20 m. Anything the next pass claims
   beyond that is either noise or a second, non-physical change sneaking in.

---

## 10. Probe scripts used (scratch, not in the repo)

`C:\Users\Leon\AppData\Local\hermes\cache\scratch\cvp_probe{,2,3,4}.js` — injected into the page as
`window.__CVP` and driven over CDP against `http://127.0.0.1:8791/`:

- `__CVP.launch({secs})` — plain throttle-only standing launch (0-8 / 0-20 m, rpm trace, slip).
- `__CVP.hold({secs, handbrake})` — throttle + brake held as the game ships today (§2's trap table).
- `__CVP.preload({holdSecs, wheels})` — the ideal-hold emulation used for §4's targets.
- `__CVP.capped({capNm, capSecs})` — the delivered-torque cap experiment (the release ramp, rejected).
- `__CVP.brake({mph})` / `__CVP.rollbrake({mph})` — the braking reference and the rolling case.
- Truck switch for the front-engine measurements: `localStorage.setItem('mj-truck','maxd')` + reload
  (the layout is chosen at `createTruck()` from `selectedEnginePlacement()`, trucks.ts:727).
