# Axle differentials: what real monster trucks run, what Jolt can express, and what to build

The owner's ask, verbatim:

> "The donuts are still really bad and I think I know why. Many monster trucks will have the front be
> an unlocked axle and the back be locked. I think our simulation has all 4 locked so it's hard to do
> a donut and cyclone. Send out some agents and gather together what you need to put this into the
> game to make it super realistic."

**Short answer, up front, because it changes the work order:**

1. The owner is **right that the driveline is wrong** and right that a per-axle open/locked model
   should exist. He is **wrong about the direction of the physics**: a locked axle is what *makes* a
   monster truck donut, not what prevents it. Locking is the mechanism, not the obstacle (§1.4).
2. The owner is **wrong about the norm**: front-open / rear-spool is *not* the Monster Jam norm. The
   published trucks run **locked front and rear** (MotorTrend on Clark-axle Monster Jam trucks) or
   **limited-slip front and rear** (JCB Digatron, Bigfoot 18), with the rear spool as a *driver
   preference* inside the otherwise-limited-slip group (§1.2).
3. Our sim is **not actually "all four locked"** in Jolt's sense. Jolt's differential is a
   **torque-bias device with no speed constraint** (§2.3); the current `1.3` makes it a very tight
   LSD, not a spool, and it is only as locked as the torque flowing through it.
4. **The most likely actual blocker is the CENTRE diff, not the axles** — and it is provable from the
   upstream source, not a theory: `ctrl.mDifferentialLimitedSlipRatio = 1.4` redirects **all** the
   engine torque to the **slower axle**. In a power donut the rear is the lit (fast) axle, so the
   centre diff takes the drive *off the end that is spinning* and hands it to the front (§2.4, §5).
   That is the exact opposite of what a donut needs, and no per-axle open/locked model will fix it.
5. **While this was being written, a per-axle model LANDED in `src/truck.ts:1902-2000` /
   `3894-3919` on the owner's premise — front OPEN, rear LOCKED — and left the centre diff at 1.4**
   (§3.0). So the per-axle work largely exists; what is missing is (a) the centre-diff fix, (b) the
   measurement that says whether front-open was right, and (c) the no-regression sweep. Sections
   §3.0-3.1 mark the three deltas against the tree.
6. Two other candidates that must be measured before any driveline change is credited: the lateral
   μ cap (already documented as the roll blocker) and the **yaw-stability torque's `rGrip = μ g / v`
   clamp** at `YAW_STAB_V0 = 6` m/s, which is built from the *stock* μ 0.90 and does **not** follow
   the `pivot` escalation (§4.2 H5).

Recommended default for the roster (evidence in §1, mapping in §3): **front tight-LSD, rear
locked, centre open 50/50** — not front-open/rear-spool, and never a truly open front.

---

## 1. Real monster truck drivelines

### 1.1 What is actually in the axle

Every published Monster Jam-class truck uses a planetary-reduction heavy axle, not a passenger-car
diff:

- **Clark planetary axles** with dropout Ford 9-inch-style third members: MotorTrend's Monster Jam
  tour piece — *"Clark planetary axles at each end feature dropout Ford 9-inch-style third members
  with **locked differentials** and offer a gear reduction of 24:1. Both front and rear are steering
  axles."* (motorTrend, "Why Monster Jam Is America's Most Underrated Motorsports Series")
- **ZF APL-B765** (Bigfoot 18 and Bigfoot 11/14/15/19 — stadiumsupertrucks.com spec sheets "AXLES: ZF
  with Internal Planetaries"). MotorTrend's "Anatomy of a Monster Truck" lists, for **both** front and
  rear: *"ZF model APL-B765, ZF 2-inch-diameter double-cardan axleshafts, **ZF limited-slip
  differential**, 2.37:1 center differential ratio, 6.4:1 planetary ratio, 16.192:1 final ratio"*.
  That is the pair the game's own comment already quotes at `src/truck.ts:236-264`.
- **Rockwell F106 housings** with a welded planetary end (Popular Mechanics, Bigfoot) and the
  Mittler Bros. housings with ZF internals: *"the axle's total reduction is 16.5-to-1; the planetary
  reduction is 6.3-to-1; the rear end ... reduction is 2.6-to-1"* (thefabricator.com).
- ZF's own parts catalogue for the APL B765 shows a **"LIMITED SLIP DIFFERENTIAL (ZF)"** assembly as
  a stocked sub-assembly (spare-parts catalogues for APL-B765 / Liebherr A 902): *"RATIO TOTAL:
  I=20,36, PLANETARY DRIVE: I=6,40, BEVELGEAR SET: I=3,18"* with a distinct differential group. So
  the ZF axle family ships an LSD, and its bias ratio / ramp is **not published** in any of these
  sources (honest gap, §6).
- **Front/rear ratio stagger is deliberate**: Edmunds' Grave Digger teardown, quoted in
  `src/truck.ts:236-243` — *"Low axle ratios (in the neighborhood of 6:1) ... The rest is up to the
  planetary gear assemblies at the end of each axle housing ... they further reduce the drive by
  3.52:1"* and **"they also quote the front axle a shade taller, 6.14 vs 6.20, to keep the two ends
  from fighting"**. That is a real, published, ~1 % front/rear stagger. It matters to Jolt — see
  §2.5.

### 1.2 What is in the differential: the four configurations that exist in the wild

| Source | Front | Rear | Note |
|---|---|---|---|
| MotorTrend, Monster Jam tour (Clark planetary, Ford 9-inch thirds) | **locked** | **locked** | "third members with locked differentials"; 24:1 |
| Big Squid RC, on the full-size trucks: *"Many of the top freestylers that you see on the Monster Jam circuit are running **both axles completely locked**. This means that there is never any 'unloading' of the diffs and all tires spin evenly."* | **locked** | **locked** | also: "Locking just one axle, either front or rear, is also fairly common" |
| Autocar, JCB Digatron road test: *"The Digatron runs **mechanical limited-slip differentials front and rear**: one of the few mechanical differences between trucks is that **some drivers like to run a spool (locked) rear differential, but England prefers a slipper.**"* | LSD | LSD (spool on request) | the clearest statement of what varies truck to truck |
| MotorTrend, "Anatomy of a Monster Truck" (Bigfoot 18) | **ZF LSD** | **ZF LSD** | 2.37 centre × 6.4 planetary = 16.192:1 |

**Verdict on the owner's premise, part 1 (is front-open / rear-spool the norm?): no.**

- **Locked/locked is the best-sourced competitive configuration**, twice over (MotorTrend on Monster
  Jam's own trucks; Big Squid on the top freestylers, which is exactly the group this game is about).
- **LSD/LSD is the other well-sourced configuration** (JCB Digatron; Bigfoot 18).
- **Spool rear + slipper front is a documented *variation*** (Autocar), not the norm.
- **A genuinely OPEN front axle: I found no source placing one in a Monster Jam truck.** What I found
  on the open side are scale/RC sources and a street-truck convention:
  - Axial SMT10 Grave Digger (1/10 scale) ships **open** planetary diffs — *"so the Grave Digger could
    turn tight stadium freestyle doughnuts on grass and tarmac without flipping onto its lid at every
    corner"* — i.e. open is a **scale-model** fix for the flip, not a full-size practice.
  - RC forums: *"open diffs suck"* / *"as soon as a tire unloads on a particular axle, ALL of the
    torque goes to that tire, which is the tire with the least traction, and the tire with the most
    traction just sit there doing nothing"* — the standard argument against an open axle on a truck
    that lifts wheels for a living.

**The open-diff traction argument applies to this truck specifically.** The sim already documents the
front end going light and airborne constantly: *"the truck arrives at the kicker at 55-60 mph in a
PERMANENT WHEELIE ... front wheels at full droop with no contact"* and the kicker front-lift share
measured at **0.446** (physics-tuning.md). An open front sends 100 % of the front axle's torque to
whichever front wheel is off the ground — so an open front is a **traction loss on a wheelie**, which
is the one thing this truck does more than anything else. That is the concrete reason not to ship
the owner's literal request as the default.

### 1.3 What a Detroit locker / limited slip is in this application

For completeness, since the ask names them — and each has a distinct behaviour worth knowing:

- **Spool** (a.k.a. full spool / welded diff): *"A spool is a simplistic, one-piece unit ... connects
  the two axles directly to the ring gear. There is no differentiation side to side, so a vehicle
  equipped with a spool will bark tires in turns."* (Wikipedia, "Locking differential"). It is the
  strongest lock and stresses everything: *"putting high stress on all affected driveline
  components."*
- **Locking differential / "Detroit Locker"**: a spool that **unlocks** in a corner of its own accord
  when coasting and locks under torque — *"the locker differential can be viewed as a spool that can
  be 'unlocked' in the corners"* (streetmusclemag.com, "Road Racing Differentials"), and *"the
  full-locking capability ... automatically turns the Detroit Locker differential into a spool when
  engaged"* (MotorTrend, "Locker Vs. Limited-Slip"). **This is the closest mechanical thing to what
  Jolt's differential actually does** (§2.3): it locks under torque and opens off it.
- **Limited slip** (clutch-pack or viscous): *"map into a value ... 0 when the wheels are turning at an
  equal rate and 1 when the wheels are turning at [the] ratio"* — a **progressive** torque bias. Real
  clutch LSDs have a published bias ratio and a separate coast ramp; ZF's APL-B765 LSD spec is not
  public.
- **"Unloading"** is the term of art for the open-diff failure: with no bias, the moment one tyre
  lifts, that axle's drive disappears.

### 1.4 The physics question the owner gets backwards: does a locked axle make donuts EASIER?

**It makes them EASIER. A locked axle is the mechanism that produces a monster-truck donut.** The
three independent consequences, all sourced:

1. **The inside tyre is forced to slip.** *"If a solid connection is made between the two rear tires
   (like a spool), the inside tire must slip or spin in order to accommodate the greater distance the
   outside tire must travel."* (streetmusclemag.com). In a donut the axle is locked, so both wheels
   turn at the same rate; the outside wheel needs the *higher* ω for its longer arc. Both are held at
   one ω, so the inner one is over-driven relative to its path (positive slip, driving) and the outer
   one is under-driven (negative slip, dragging). Neither can roll. **The tyres light up, which is
   what a donut is.**
2. **The resulting longitudinal forces are a yaw couple in the direction of the turn.** The
   over-driven inner tyre pushes forward at a small radius from the turn centre; the dragged outer
   tyre resists at a large radius. Two opposite longitudinal forces at different lateral offsets
   *are* a yaw moment, and it points the way the truck is already turning. Nothing else in the truck
   does this. An open axle produces none of it, because there is no force to make.
3. **The documented handling signature of a spool is exactly this** — *"Because both rear tires are
   splined together, a spool-equipped car will induce dramatic understeer on corner entry.
   Conversely, on corner exit, a spool will tend to make the car **oversteer quite heavily**."* A
   donut/cyclone is the limiting case of corner exit: sustained power-on oversteer.

The corollary, stated so no one misreads it: a spool's *low-speed* cost is a **wider turning radius**
(*"You will get more traction, but your turning radius will be widened with a spool compared to a
diff"*, RC forums; *"vehicles with locked differentials just don't take very tight turns"*, Axial) —
that is the *front* axle's problem, not the rear's. **Which is why the split matters**: a locked
front pushes wide, a locked rear rotates. That is a real, sourced distinction and it is the one
useful piece of the owner's instinct.

**So: if the sim's donuts are bad, "all four locked" is the wrong diagnosis.** Locked axles are what
the fastest trucks in the sport run, and physically they promote the manoeuvre. Whatever is limiting
our donut is either (a) something the driveline is doing wrong *other than locking* — see the centre
diff in §2.4 — or (b) not the driveline at all — see §5.

---

## 2. Jolt's model, exactly

Vendored package: `node_modules/jolt-physics` **1.1.2** (`package.json`), a build of
**JoltPhysics.js** (the emscripten bindings; `dist/jolt-physics.wasm.js` header:
"SPDX-FileCopyrightText: 2022-2024 Jorrit Rouwe ... This is Web Assembly version of Jolt Physics, see
https://github.com/jrouwe/JoltPhysics.js"). **The Jolt library revision baked into the wasm is not
recorded anywhere in this repo** — honest gap, §6. The semantics below are read from the upstream
C++ on `master`; `CalculateTorqueRatio` has been structurally unchanged for years, and §2.7 gives a
black-box probe that verifies it against *our* wasm in one run.

### 2.1 The per-axle differential: `CalculateTorqueRatio`, verbatim

`Jolt/Physics/Vehicle/VehicleDifferential.cpp` (upstream master), the whole function:

```cpp
void VehicleDifferentialSettings::CalculateTorqueRatio(float inLeftAngularVelocity, float inRightAngularVelocity, float &outLeftTorqueFraction, float &outRightTorqueFraction) const
{
	// Start with the default torque ratio
	outLeftTorqueFraction = 1.0f - mLeftRightSplit;
	outRightTorqueFraction = mLeftRightSplit;

	if (mLimitedSlipRatio < FLT_MAX)
	{
		JPH_ASSERT(mLimitedSlipRatio > 1.0f);

		// This is a limited slip differential, adjust torque ratios according to wheel speeds
		float omega_l = max(1.0e-3f, abs(inLeftAngularVelocity)); // prevent div by zero by setting a minimum velocity and ignoring that the wheels may be rotating in different directions
		float omega_r = max(1.0e-3f, abs(inRightAngularVelocity));
		float omega_min = min(omega_l, omega_r);
		float omega_max = max(omega_l, omega_r);

		// Map into a value that is 0 when the wheels are turning at an equal rate and 1 when the wheels are turning at mLimitedSlipRotationRatio
		float alpha = min((omega_max / omega_min - 1.0f) / (mLimitedSlipRatio - 1.0f), 1.0f);
		JPH_ASSERT(alpha >= 0.0f);
		float one_min_alpha = 1.0f - alpha;

		if (omega_l < omega_r)
		{
			// Redirect more power to the left wheel
			outLeftTorqueFraction = outLeftTorqueFraction * one_min_alpha + alpha;
			outRightTorqueFraction = outRightTorqueFraction * one_min_alpha;
		}
		else
		{
			// Redirect more power to the right wheel
			outLeftTorqueFraction = outLeftTorqueFraction * one_min_alpha;
			outRightTorqueFraction = outRightTorqueFraction * one_min_alpha + alpha;
		}
	}

	// Assert the values add up to 1
	JPH_ASSERT(abs(outLeftTorqueFraction + outRightTorqueFraction - 1.0f) < 1.0e-6f);
}
```

The header's own doc comments (`VehicleDifferential.h`) are the specification of the fields:

| field | upstream doc | default |
|---|---|---|
| `mLeftWheel`, `mRightWheel` | "Index (in mWheels) that represents the left/right wheel of this differential (can be -1 to indicate no wheel)" | −1 |
| `mDifferentialRatio` | "Ratio between rotation speed of gear box and wheels" | 3.42 |
| `mLeftRightSplit` | "**Defines how the engine torque is split across the left and right wheel (0 = left, 0.5 = center, 1 = right)**" | 0.5 |
| `mLimitedSlipRatio` | "**Ratio max / min wheel speed. When this ratio is exceeded, all torque gets distributed to the slowest moving wheel.** This allows implementing a limited slip differential. **Set to FLT_MAX for an open differential. Value should be > 1.**" | 1.4 |
| `mEngineTorqueRatio` | "**How much of the engine's torque is applied to this differential (0 = none, 1 = full), make sure the sum of all differentials is 1.**" | 1.0 |

**Read the field's doc sentence carefully, because it is the whole model: "all torque gets
distributed to the slowest moving wheel."** Everything below follows from it.

### 2.2 What the numbers do — the alpha table

`alpha = min((ω_max/ω_min − 1) / (LSR − 1), 1)`, then the slowed wheel gets
`0.5·(1−alpha) + alpha` of that axle's torque and the faster wheel gets `0.5·(1−alpha)`.

| `mLimitedSlipRatio` | α @ ratio 1.05 | 1.15 | 1.30 | 2.00 | 4.00 | slow-wheel fraction at α | behaviour |
|---|---|---|---|---|---|---|---|
| **FLT_MAX** (`3.4028234663852886e38`) | — | — | — | — | — | 0.50 / 0.50 | **OPEN.** The `if (mLimitedSlipRatio < FLT_MAX)` branch is skipped entirely; split is `mLeftRightSplit` and nothing else. This is the *only* exact "open". |
| **1e6** | ~5e-8 | ~1.5e-7 | 3e-7 | 1e-6 | 3e-6 | 0.500 | Practically open, but **not** the open path. Worst case: one wheel stopped (ω_min clamped to 1e-3) and the other at 20 rad/s → ratio 20000 → α = 0.02, a 2 % bias. Use FLT_MAX for open, not a big number. |
| **4.0** | 0.017 | 0.05 | 0.10 | 0.333 | **1.00** | 0.50 → 1.00 | A real, loose LSD. Full lock only at a 4:1 speed split. α 0.10 at a 30 % split. |
| **1.3** (what we ship) | 0.167 | 0.50 | **1.00** | 1.00 | 1.00 | **1.00 from a 30 % split** | A very tight LSD. Any real corner on this truck splits the axle's wheels by far more than 30 % (the inner/outer path radius difference at 30° of lock is ~30-40 % on a 2.72 m track), so **in every turn α is pinned at 1: 100 % of the axle's torque to the slower wheel and 0 % to the faster one.** |
| **1.02** | **1.00** | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 from a 2 % split | As locked as the model can get without the NaN above. |
| **1.0 exactly** | **NaN** | NaN | NaN | NaN | NaN | — | **BROKEN — do not use.** `mLimitedSlipRatio − 1` is 0 → `(ratio−1)/0`. If the two ω differ at all → `+inf`, `min(inf, 1)` = 1 (fine). If they are *bitwise equal* → `0/0` = **NaN**, and `std::min(NaN, 1.0f)` returns NaN (`1.0 < NaN` is false), so α = NaN → `outLeft`/`outRight` = NaN → the torque fraction on wheels is NaN. The guarding `JPH_ASSERT(mLimitedSlipRatio > 1.0f)` is a **debug-only assert** and does not exist in a release wasm. |

**Floor the field above 1.0 in the UI and in the setter.** `1.0` is the one value that can NaN a wheel
torque, and there is no upside to it: the floor is only a speed *deadband*, not a lock strength. The
landed `DIFF_SPOOL_RATIO = 1.05` (`src/truck.ts:1948`) is safe and is fine — a 5 % deadband instead of
2 % widens the window before full transfer, it does not weaken the lock. What is not fine is `1.0`.

### 2.3 Is a rigid spool expressible in Jolt? **No.** What it can do instead, and the artefact.

**Finding: `VehicleDifferentialSettings` has no speed constraint anywhere.** Look at how the two
fractions are consumed in `Jolt/Physics/Vehicle/WheeledVehicleController.cpp`:

```cpp
// Collect driven wheels
float transmission_ratio = mTransmission.GetCurrentRatio();
for (const DrivenDifferential &dd : driven_differentials)
{
	VehicleDifferentialSettings d = *dd.mDifferential;
	WheelWV *wl = ...; WheelWV *wr = ...;
	float clutch_to_wheel_ratio = transmission_ratio * d.mDifferentialRatio;
	if (wl != nullptr && wr != nullptr)
	{
		float ratio_l, ratio_r;
		d.CalculateTorqueRatio(wl->GetAngularVelocity(), wr->GetAngularVelocity(), ratio_l, ratio_r);
		driven_wheels.push_back({ wl, clutch_to_wheel_ratio, dd.mClutchToDifferentialTorqueRatio * ratio_l, 0.0f });
		driven_wheels.push_back({ wr, clutch_to_wheel_ratio, dd.mClutchToDifferentialTorqueRatio * ratio_r, 0.0f });
	}
	...
}
```

`mClutchToWheelTorqueRatio` (that product) becomes **`F(i)`, the fraction of the clutch torque applied
to wheel i**, in the implicit solve documented in the file's own comment block:

```
tc(t):=S*(we(t)-sum(R(j)*ww(j,t),j,1,N)/N)          // the torque at the clutch
tw(i,t):=TW(i)+R(i)*F(i)*tc(t)                     // the torque at wheel i
```

**Three consequences, all of them load-bearing:**

1. **There is no kinematic relation between ω_left and ω_right. Ever.** The differential can only
   decide *who gets the torque*. The wheel speeds are decided by the wheel inertias and the contact
   patches. A rigid spool is `ω_L = ω_R` as a hard constraint, and Jolt has no such thing in this
   class.
2. **Jolt's differential is torque-proportional — it is only as locked as the torque flowing through
   it.** `F(i)` multiplies `tc(t)`, the clutch torque. **With the clutch open (coasting, neutral,
   throttle off, or a shift) `tc ≈ 0`, so `tw(i) = TW(i) + 0` and the axle is completely, exactly
   open regardless of `mLimitedSlipRatio`.** A real spool couples the wheels even off throttle. This
   is a behaviour *difference*, not a numerical one, and it is the single biggest fidelity gap in the
   model.
3. **A tight `mLimitedSlipRatio` self-equalises by chattering, not by constraint.** With LSR 1.02,
   the instant one wheel is 2 % slower it gets 100 % of the torque, accelerates, crosses the other
   wheel's speed, and the torque flips to the other one. The observable behaviour is
   "both wheels are kept within ~2 % of each other *while torque is flowing*" — which is why the RC
   analogy holds: **it behaves like a Detroit Locker, not like a spool** (§1.3). That is the closest
   approximation, and I would ship it, because the artefact (no off-throttle coupling) is smaller
   than the artefact of the alternatives.

**The alternatives, and why not (all checked against the binding):**

- **`VehicleAntiRollBar` is not a driveline lock and must not be abused as one.** In
  `VehicleConstraint.cpp:290-308` the bar is driven by the left/right **suspension length**
  difference: `lw->mAntiRollBarForce = force; rw->mAntiRollBarForce = -force;`, and it is consumed as
  a suspension spring correction (`c -= w->mAntiRollBarForce / stiffness;`, :521). It has no access
  to wheel ω. It is already carrying the researched 60-400 kN·m/rad sway bars.
- **A true spool in game code IS possible in this binding** — the base `Wheel` class exposes
  `GetAngularVelocity()` and `SetAngularVelocity(inVel)` (`types.d.ts:3985-3986`), and the game
  already reads hub ω every step (`hubRpm` in `drive()`). So `ω_L ← ω_R ← mean(ω_L, ω_R)` per step is
  reachable. **Do not reach for it first.** It writes wheel speed directly, which injects or destroys
  angular momentum at the contact patch every step — the same class of write the momentum audit in
  physics-tuning.md ruled out for the crush-car pass — and the game's own `pivot`/yaw model is
  already sensitive to direct writes. If the torque-bias version measures badly, escalate to the
  direct write *second*, and A/B the retained-speed metric (physics-tuning.md: 34.9 → 37.7 % /
  25.6 → 27.8 % / 5.0 → 10.5 % at +0.1/+0.3/+1.0 s after a glancing clip) to prove it did not
  reintroduce the momentum bug.

### 2.4 The centre diff: `mDifferentialLimitedSlipRatio` — **the likely real bug**

`WheeledVehicleController.cpp`, the axle-to-axle redistribution:

```cpp
	if (mDifferentialLimitedSlipRatio < FLT_MAX					// Limited slip differential needs to be turned on
		&& differential_omega_max > differential_omega_min)		// There needs to be a velocity difference
	{
		float sum_factor = 0.0f;
		for (DrivenDifferential &d : driven_differentials)
		{
			// Differential with max velocity gets factor 0, differential with min velocity 1
			d.mTempTorqueFactor = (differential_omega_max - d.mAngularVelocity) / (differential_omega_max - differential_omega_min);
			sum_factor += d.mTempTorqueFactor;
		}
		for (DrivenDifferential &d : driven_differentials)
			d.mTempTorqueFactor /= sum_factor;

		differential_omega_min = max(1.0e-3f, differential_omega_min);
		differential_omega_max = max(1.0e-3f, differential_omega_max);

		float alpha = min((differential_omega_max / differential_omega_min - 1.0f) / (mDifferentialLimitedSlipRatio - 1.0f), 1.0f);
		float one_min_alpha = 1.0f - alpha;

		for (DrivenDifferential &d : driven_differentials)
			d.mClutchToDifferentialTorqueRatio = one_min_alpha * d.mClutchToDifferentialTorqueRatio + alpha * d.mTempTorqueFactor;
	}
```

It is **the same alpha formula, one level up, on the two axles' average wheel speeds** (times
`mDifferentialRatio`):

```cpp
	avg_omega = abs(avg_omega * d.mDifferentialRatio / float(avg_omega_denom));
```

**Now trace what our `ctrl.mDifferentialLimitedSlipRatio = 1.4` does during a power donut.** The rear
tyres are lit up (that is the donut); the front tyres, at full lock and near rolling, are far
slower. So `differential_omega_max` = the **rear** axle, `differential_omega_min` = the **front**.
The rear's `mTempTorqueFactor` = 0, the front's = 1, and with a speed split above 1.4:1 (easily true
— a lit rear runs 2-3× road speed) `alpha = 1`. Therefore:

```
front mClutchToDifferentialTorqueRatio → 1.0
rear  mClutchToDifferentialTorqueRatio → 0.0
```

**All of the engine torque leaves the lit rear axle and goes to the front.** The truck stops driving
the end that is spinning. This is the *same* mechanism the game's own comment at
`src/truck.ts:5481-5492` recorded for the converter drag ("alpha = 1, i.e. ALL of it, as soon as the
two wheels differ by 30 %") — one level up, on the axles, and never noticed. It is the exact
inverse of what a donut needs and no amount of front/rear axle tuning will compensate while it is
on.

**This is now the single outstanding bug in the driveline, and the landed comment states the
opposite.** `src/truck.ts:3917-3919` reads *"The CENTRE diff is untouched: 50/50 torque to the two
axles and its own limited slip at 1.4, i.e. both axles are driven. Only the per-axle units above are
the truck's hardware."* The 50/50 is true **only while the two axles turn at the same average
speed.** With `alpha = 1` — which a 1.4:1 axle-speed split triggers — the slow axle's torque fraction
is `1.0` and the fast axle's is `0.0`. Nothing in the per-axle code changes that, and the per-axle
`mEngineTorqueRatio = 0.5` values are *only the base split that the alpha blend overwrites*. Measure
it (H1) before believing either reading.

**And a real monster truck has no LSD in the centre at all.** The transfer case is a **quick-change
drop box at 1:1** (`src/truck.ts:247-250`, from MotorTrend: *"two-speed Powerglide into a quick-
change transfer drop box"*). A drop box with no centre differential is, in torque terms, a **fixed
50/50 split with no speed bias** — which is precisely **`mDifferentialLimitedSlipRatio = FLT_MAX`
plus `mEngineTorqueRatio = 0.5 / 0.5`**. That is both more realistic *and* removes the bug. It is the
single highest-value line in this whole document.

**Disclose the artefact**: a real spooled transfer case also forces the two prop shafts to the same
speed, so a real truck **cannot** spin the rear wheels alone — the fronts must light up too. Jolt
with `FLT_MAX` can have the rear lit while the front rolls, so the sim will be *more* donut-friendly
than the truck. That is the price of not coupling the axles kinematically; state it, do not hide it.
Same class of artefact as §2.3, same escalation path if it measures badly.

### 2.5 Two field-level traps

- **`mEngineTorqueRatio` must sum to 1.0 across all differentials.** Upstream asserts it
  (`JPH_ASSERT(driven_differentials.empty() || abs(sum_torque_factors - 1.0f) < 1.0e-6f)`). In a
  release build a sum of 0.8 silently delivers 80 % of the engine torque and the launch numbers move
  with no explanation. Front 0.5 + rear 0.5 is correct (50/50, matching the transfer drop box).
- **The two `mDifferentialRatio` values must stay EQUAL, or the centre diff sees a phantom speed
  difference forever.** `avg_omega` is multiplied by that differential's own `mDifferentialRatio`
  before the min/max. If the implementer adds the real front/rear stagger (Edmunds: 6.14 front vs
  6.20 rear, ~1 % taller front), then with a centre LSD of 1.4 the permanent bias is
  `(6.20/6.14 − 1)/(1.4 − 1) = 0.0244` → torque fractions **0.512 front / 0.488 rear** instead of
  0.500/0.500. With the centre at `FLT_MAX` (recommended) the stagger is free. If a centre LSD is
  ever wanted, the stagger must be compensated, not just added.

### 2.6 Other knobs the implementer should know they already touch

- **`mAntiRollBars`** — *not* a driveline device (§2.3). Two bars exist (front/rear), driving
  `tuning.antiRollFront/Rear` through `swayDiffFromKnmRad`, inside the researched 60-400 kN·m/rad
  band. Leave them.
- **`mTransmission`** — the clutch is what makes any of this matter (§2.3 finding 2): the diff's lock
  is proportional to `tc(t)`, and `drive()` already rewrites `mClutchStrength` to the converter's
  secant coefficient every step and holds `CONVERTER_COAST_TORQUE` while coasting. **So on a lift the
  axle is currently fully open regardless of `mLimitedSlipRatio`** — worth knowing before attributing
  any coasting behaviour to the diffs.
- **`mEngine.mMaxTorque`** — already rewritten per step in `drive()` from
  `TRUCK.fMaxTorque * tuning.engineTorqueScale * power`. Nothing to change.
- **`mDifferentials` ordering** — irrelevant to the maths: min/max and the normalised
  `mTempTorqueFactor` are order-independent. Two entries (front pair, rear pair) is right; a third
  "centre" entry does not exist in Jolt's model — the centre is `mDifferentialLimitedSlipRatio` plus
  the `mEngineTorqueRatio` fractions, full stop.
- **`Wheel.HasContact()` / a `-1` wheel index** — `mLeftWheel = -1` means "no wheel" and the whole
  axle's torque goes to the surviving wheel (`else if (wr != nullptr)` branch). Not needed here; the
  truck always has four.

### 2.7 The verification probe (one run, no source access needed)

Because the wasm's Jolt revision is unrecorded, prove the semantics against *our* binary before
building on them:

1. Set `front.mLimitedSlipRatio = 3.4028234663852886e38` (FLT_MAX) and drive a full-lock circle.
   **Expected if the wasm matches upstream: the front's two hub ω diverge freely** (an open diff —
   the inside wheel spins up, the outside just rolls). Set it back to 1.3 and the two front hubs
   should track each other within a few percent under power. That one A/B confirms the whole alpha
   mechanism in our build.
2. Set `ctrl.mDifferentialLimitedSlipRatio = Infinity` and repeat the donut, logging all four hub ω
   from `constraint.GetWheel(i).GetAngularVelocity()`. **Expected: the rear hub ω rises and the rear
   longitudinal λ rises** (it keeps its torque). Compute the axle torque fractions in the probe from
   the quoted formula — the binding does **not** expose `mClutchToDifferentialTorqueRatio`
   (`ArrayVehicleDifferentialSettings.at(i)` returns only the 6 settings) — and check the prediction
   `rear fraction → 0` with the current 1.4.
3. Confirm the NaN hazard is not reachable: set `mLimitedSlipRatio = 1.0`, drive in a straight line,
   and check the wheel torques / body velocity stay finite. Expect NaN. **This is a test, not a
   configuration** — never ship 1.0.

---

## 3. The model to build

### 3.0 STATUS — the per-axle model has ALREADY LANDED, on the owner's premise, and one half of it is wrong

While this research was being written, a per-axle differential model was committed to
`src/truck.ts:1902-2000` (the `DIFFERENTIALS (per axle)` block) and `src/truck.ts:3894-3919`. What is
in the tree now:

- `DIFF_OPEN = 0`, `DIFF_LOCKED = 1`, `DIFF_LSD = 2`; `DIFF_SPOOL_RATIO = 1.05`;
  `DIFF_LSD_MIN/MAX = 1.05 / 8`; `JOLT_FLT_MAX`.
- `diffLimitedSlipRatio(mode, lsdRatio)` — one reader for the build and for `applyTuning()`.
- Tuning keys `diffFrontMode` **default `DIFF_OPEN`**, `diffRearMode` **default `DIFF_LOCKED`**,
  `diffFrontLsdRatio` / `diffRearLsdRatio` default 1.6.
- `DRIVELINE_OVERRIDES` (empty) + `drivelineOf(truckId)` for per-truck overrides.
- A new `docs/AXLE-DIFF-MEASURED.md` is referenced from the code block at `:1934-1935` and **does not
  exist in `docs/` yet** — the measurements that put the numbers where they are are not on disk.

**This doc's job is now to be the evidence the landed code is checked against. Three deltas, in order
of importance:**

1. **`ctrl.mDifferentialLimitedSlipRatio` is STILL 1.4, and the landed comment says it is neutral:
   *"The CENTRE diff is untouched: 50/50 torque to the two axles and its own limited slip at 1.4, i.e.
   both axles are driven."* That is not what the upstream source does.** It is 50/50 only while the two
   axles turn at the same average speed. The moment they differ by more than 1.4:1 — which is the
   definition of a power donut, a lit rear — the centre LSD sends **all** the engine torque to the
   **slower** axle, i.e. the front, and **none** to the rear (§2.4). `src/truck.ts:3919` is a
   one-line change to `JOLT_FLT_MAX` and it is the first experiment in this document (H1).
2. **The front-open default is the owner's premise, not the sourced practice** (§1.2): no Monster Jam
   truck is documented as running an open front, and an open front gives away front drive exactly
   when this truck is on its nose wheelie. It is a *default and a slider*, not a lock, so the cost of
   leaving it is low — **but it must be falsified or confirmed by H2, not assumed.** The comment at
   `src/truck.ts:1907-1913` states as fact that *"a locked front axle DRAGS both fronts at one speed,
   so one of them has to scrub sideways and the axle fights the rotation"*. The first clause is right
   and the conclusion does not follow: a locked *rear* does the same thing and is the mechanism that
   *produces* the rotation (§1.4). A locked front's documented cost is steering feel and turning
   radius, not the donut.
3. **`DIFF_SPOOL_RATIO = 1.05` is safe and defensible** — it avoids the `1.0` NaN (§2.2) and a 5 %
   deadband instead of 2 % only widens the speed window before full transfer, it does not weaken the
   lock. No change needed. (The slider tops out at `DIFF_LSD_MAX = 8` while the clamp inside
   `diffLimitedSlipRatio` is 64; harmless, but the two should agree.)

### 3.1 The fields (landed names; the centre-diff keys do NOT exist yet)

`src/tuning.ts`'s flat-key pattern, every key with a real unit and stock **inside** the range.

| key | type | unit | landed default | range | maps to |
|---|---|---|---|---|---|
| `diffFrontMode` | 0 open / 1 spool / 2 LSD | — | **0 (OPEN)** | 0–2 | preset for the front pair |
| `diffRearMode` | same | — | **1 (LOCKED)** | 0–2 | preset for the rear pair |
| `diffFrontLsdRatio` | number | ratio (max/min hub speed) | 1.6 | 1.05–8 | `front.mLimitedSlipRatio` when mode = 2 |
| `diffRearLsdRatio` | number | ratio | 1.6 | 1.05–8 | `rear.mLimitedSlipRatio` when mode = 2 |
| **`diffCentreMode`** | **NEW — not in the tree** | — | **`'spool'`** | spool / lsd | `'spool'` → `ctrl.mDifferentialLimitedSlipRatio = JOLT_FLT_MAX`; `'lsd'` → `diffCentreLsdRatio` |
| **`diffCentreLsdRatio`** | **NEW — not in the tree** | ratio | **1.40** (today's value) | 1.05–8 | `ctrl.mDifferentialLimitedSlipRatio` when mode is lsd |
| `diffFrontTorqueSplit` | optional | fraction | 0.50 | 0.30–0.70 | `front.mEngineTorqueRatio`; **rear is `1 − this`** (the sum must be 1.0, §2.5) |

`mLeftRightSplit` stays **0.5** and is **not** exposed — it is only the base split used when alpha = 0,
and a left/right torque bias on a symmetric axle is not a thing any driveline has.

**What I would change in the landed defaults, on this evidence** (all three are one-line and all three
are falsifiable in the H-series probe):

| axle | landed | recommended | why |
|---|---|---|---|
| centre | `1.4` (LSD, "untouched") | **`JOLT_FLT_MAX`** (50/50, no bias) — **one line, do this first** | §2.4: the 1.4 takes the drive off the lit rear axle in a donut. A real truck has a 1:1 drop box — a spooled centre. **This is the highest-value line in the document.** |
| front | `DIFF_OPEN` (0) | **`DIFF_LSD` (2) @ 1.10** | §1.2: no Monster Jam truck runs an open front; an open front drops front drive on every wheelie (kicker front-lift share 0.446). Keep `DIFF_OPEN` available as the slider's low end and the direct A/B of the premise. |
| rear | `DIFF_LOCKED` (1) | **keep** | §1.2/§1.4 — this one matches the sources and the physics. |

### 3.2 Preset → Jolt mapping (the whole table)

| mode | `mLimitedSlipRatio` | what it does |
|---|---|---|
| `'open'` (= landed `DIFF_OPEN` 0) | `3.4028234663852886e38` (**FLT_MAX**, landed `JOLT_FLT_MAX`) | branch skipped; 50/50 torque always; **equal torque to both wheels the moment it drives — 100 % of the axle's torque to the lifted wheel** |
| `'locked'` (= landed `DIFF_LOCKED` 1) | **`1.05`** (landed `DIFF_SPOOL_RATIO`) | α = 1 from a 2 % wheel-speed split: 100 % of the axle's torque to the slower wheel at all times; behaves like a Detroit locker, opens fully when the clutch is free (§2.3) |
| `'lsd'` (= landed `DIFF_LSD` 2) | slider, landed default **1.6**, range 1.05–8 | partial bias; at the landed 1.6: α = 0.17 at a 10 % split, 0.5 at 30 %, 1.0 at 60 % — a genuine progressive LSD; at 1.10 it is α 0.5 at 5 % and pinned at 1 from 10 % up |

Note for the UI: `DIFF_LOCKED` and `diffFrontLsdRatio = 1.05` are the same axle. Keep the enum anyway —
"LOCKED" is the word the driver knows and the word the sources use.

### 3.3 The roster default: **front tight-LSD, rear locked, centre spool** — and why not the owner's

> The tree currently ships **front OPEN / rear LOCKED / centre LSD 1.4**. The table below is what the
> sources and the physics support. The two disagreeing rows are marked in §3.1; take them to the probe
> as H1 and H2, not as an argument.

| axle | default | source |
|---|---|---|
| **front** | **`'lsd'` @ 1.10** (a tight clutch-type LSD) | Bigfoot 18: *"ZF limited-slip differential"*, front **and** rear (MotorTrend); JCB Digatron: *"mechanical limited-slip differentials front and rear"* (Autocar) |
| **rear** | **`'locked'`** | MotorTrend: Monster Jam third members with *"locked differentials"*; Big Squid: *"both axles completely locked"*; Autocar: *"some drivers like to run a spool (locked) rear differential"* |
| **centre** | **`'spool'` (= `FLT_MAX`, 50/50)** | the transfer case is a **1:1 quick-change drop box** (MotorTrend), and §2.4 shows the 1.4 LSD is actively stealing torque from the lit axle |

**Why front-LSD and not front-open (the correction to the owner):**

- No source puts an open front in a Monster Jam truck (§1.2). The open-front advice I found is
  scale-model and street-truck.
- **An open front is a traction loss on a wheelie**, and this truck is airborne at the front
  constantly: the kicker front-lift share measures **0.446** and the launch *"fronts airborne 85 % of
  the first 2 s"* at one grip state (physics-tuning.md). Open diff → 100 % of the front axle's torque
  to the airborne wheel → the front drives nothing exactly when it is unloaded, and the airborne
  wheel spins up to ~2× the other (the classic open-diff runaway). That will show up as a launch and
  a kicker regression, not a donut improvement.
- What the owner is *actually* responding to (a truck that will not rotate) is a **rear** problem and
  is **not** caused by the axles being locked (§1.4, §2.4).

**Why front-LSD rather than front-locked**: the one sourced cost of a locked *front* is steering —
*"Front locker makes steering difficult"* (MotorTrend, "Locker Vs. Limited-Slip"); *"a spool will
induce dramatic understeer on corner entry"* (streetmusclemag). A tight LSD gives up almost none of
the traction and keeps some differentiation. Real Monster Jam trucks that run both axles locked also
run **4-wheel steering** (MotorTrend: *"Both front and rear are steering axles"*; the sim has 4WS via
`setSteerMode` with `TRUCK.rearSteer = 0.42`), which is how they live with it. Offer locked-front as
a per-truck option (§3.5), not as the roster default.

**Why the centre is a spool**: §2.4. It is both the faithful model (1:1 drop box) and the fix for the
torque-steal bug. **Do this one first, alone, and measure** — it is one line and it may be the whole
donut story.

### 3.4 What an open front WOULD do to steering, and the lifted-wheel case (answered, for the option)

Since the field must exist, record what selecting `'open'` buys and costs:

- **Lifted/turning wheel**: an open diff delivers **equal torque to both wheels** (Wikipedia: *"An
  open differential always provides the same torque to each wheel"*), and the *torque* is limited by
  the wheel with the least grip — so the axle's drive falls to whatever the unloaded wheel can take.
  That is ~0 for an airborne wheel. **The truck loses front drive in a hard turn and in every wheelie.**
  Realistic (every open-diff truck does this) and undesirable (no Monster Jam truck runs one).
- **Steering**: an open front is the *only* configuration that lets the two front wheels find their own
  speeds freely, so the steering is lightest and the turning radius tightest. This is the genuine
  benefit and it is why the *scale* trucks use it.
- **Predicted sim effect, to verify**: donut yaw rate barely changes (the front is not the end
  producing the yaw couple), while the launch and the kicker lines get worse. **That is the
  falsifiable prediction that tests the owner's premise directly** — if `'open'` front does NOT
  improve the donut, "all four locked" was never the problem.

### 3.5 Per-truck overrides — yes, and `trucks.json` has no field for it today

**`public/assets/models/trucks/trucks.json` carries no driveline data.** Full key union across all 53
entries (read from the file): `body, bodyPath, bodyUrl, bytes, driver, enginePlacement, family,
familyName, hash, id, lengthM, name, note, rank, skin, skinBytes, skinId, skinMapUrl,
skinsByMaterial, tris, year`. No `diff`, `axle`, `spool`, `lock`, `driveline` or `finalDrive` key
exists; a grep for those terms finds nothing.

**What landed instead**, and it is a reasonable first cut: a code table in `src/truck.ts:1987-2000`
(`DRIVELINE_OVERRIDES: Record<string, {front, rear}>`, currently empty) read at build time through
`drivelineOf(getSelectedTruckId())`, with the stated intent (*":1973-1978"*) that it becomes the
fallback when the catalog grows a `driveline` field. Two notes on that: (a) it carries `front` /
`rear` only, so **it cannot override the centre diff** — which is the one that needs a per-truck
story least (no truck has a centre LSD) but should still carry the field for symmetry; (b) the
landed comment says *"every truck in the 25-truck roster is the same FELD-style monster truck
driveline"*, but `trucks.json` has **53** rows and the sources say the split is a *driver preference*
(*"one of the few mechanical differences between trucks"*, Autocar), so an empty override table is a
placeholder, not a finding.

**Proposal** — an optional per-truck block, absent = the roster default of §3.3, so the pack's 53
trucks need no edit:

```json
"driveline": { "front": "locked", "rear": "locked", "centre": "spool" }
```

with `front`/`rear` ∈ `open|lsd|locked` (optional `frontLsdRatio`/`rearLsdRatio`) and `centre` ∈
`spool|lsd`. **This is the right design because the source says the split is a driver preference, not
a class rule**: *"one of the few mechanical differences between trucks is that some drivers like to
run a spool (locked) rear differential, but England prefers a slipper"* (Autocar) and *"Locking just
one axle, either front or rear, is also fairly common"* (Big Squid). A garage/pit slider backed by a
per-truck default is faithful to that; hard-coding one setting for all 53 trucks is not.

Also note `enginePlacement` is already per-truck and the chassis rebuild path exists
(`applyEnginePlacement()` in physics-tuning.md) — a driveline change needs **no** rebuild, only a
rewrite of the constraint settings, so it can be a live slider.

---

## 4. What this must NOT regress — the baselines

Read these off the live truck before touching anything, and re-read them after. **Two warnings about
stale numbers first**, because they will waste a pass:

- **The μ figures "1.45 long / 1.26 lat" and "skidpad 1.16 g" are from superseded grip states and are
  NOT the current baseline.** `physics-tuning.md` itself records that the old ladder was stale:
  *"THE 'mu 2.03 / 1.764' IN THIS FILE'S EARLIER GRIP LADDER WAS A STALE COMMENT, NOT A
  MEASUREMENT"*. **The current numbers are `DIRT_MU_LONG = 1.05`, `DIRT_MU_LAT = 0.90`,
  `DIRT_BODY_FRICTION = 1.0` at `src/truck.ts:1192-1195`**, and the ground truth is the wheel's own
  impulse ratio: `|GetLongitudinalLambda()| / |GetLateralLambda()|` over `GetSuspensionLambda()`. A
  steady circle is recorded as 15 mph / steer 0.5 = **0.51 g** with 0.8° mean roll. The tip threshold
  is `(track/2)/CG = 1.357/1.271` = **1.069 g**, and the tyres give 0.90 g, so **the tyres run out
  first** — any number above 1.07 g is not a cornering force.
- **0-28 mph is noisy** (moves 1.87-2.08 s run to run on the same tree, and 1.98-2.18 s across
  sessions). `CONVERTER-PRELOAD.md:444-446` is explicit: *"0-28 mph moves 1.87-2.08 s run to run on
  the same tree ... quote 0-8 m and 0-20 m only — never quote 0-28 mph as the win."* Use 0-8 m /
  0-20 m as the discriminator and 3+ repeats.

### 4.1 The table

| metric | current baseline | where |
|---|---|---|
| effective μ | **1.05 long / 0.90 lat** (from the wheel's own λ ratio, every run) | `src/truck.ts:1192-1193`; physics-tuning.md |
| **0-8 m** (flat lane x = −34, 120 Hz, 3 launches) | **1.550-1.592 s** mid-engine · **1.583-1.592 s** front-engine | CONVERTER-PRELOAD.md §3 |
| **0-20 m** | **2.450-2.550 s** mid · **2.567-2.575 s** front | CONVERTER-PRELOAD.md §3 |
| 0-28 mph | 1.867-2.083 s mid · 2.142-2.150 s front (noisy — see above) | CONVERTER-PRELOAD.md §3 |
| peak launch slip | 3.33-3.60; limiter first hit ~0.6 s | CONVERTER-PRELOAD.md §3 |
| **braking 20 → 0** | **20.4 mph → 0 in 1.38 s / 5.95 m**, peak slip 1.00 | physics-tuning.md, preload section |
| top speed | analytic **68.4 mph** at the 7600 limiter in 2nd; measured 60.0-65.7 lane-limited | physics-tuning.md |
| **donut, pre-escalation** | 4 scripted 10 s donuts: **never exceeded 1.19 rad/s or 5.6 deg of roll** | physics-tuning.md, donut block |
| **donut, with `pivot`** | roll **mean 15.6 deg, max 81.9 deg** in the 1.5-2.0 rad/s band; inner/outer load 10.4/18.1 kN; 3 of 4 runs past 45 deg; 2 of 4 fully over (up·y −0.42, −0.60); `pivot` 0.36-0.45 during the tip | physics-tuning.md |
| **20 hard full-lock corners** (16-28 mph) | **0 tipped, max roll 4.44 deg** (vs 4.23 before the escalation) | physics-tuning.md |
| **20 big-air landings** | **0 tipped** | physics-tuning.md |
| 20 harsh free drops | `pivot` exactly 0 in all 20 (the escalation is inert) | physics-tuning.md |
| launch 0-28 with `pivot` logged | **2.18-2.23 s with `pivot` exactly 0** | physics-tuning.md |
| flank rest 120° / 150° | unchanged | physics-tuning.md |
| mid-corner lift (no spin) | up·y **0.994-0.999**, slip ≤ 0.15-0.43 | physics-tuning.md |
| reverse 0-20 mph | 1.33-1.54 s | physics-tuning.md |
| low-speed yaw, decel | slip pulse at 30/35/40 mph: 65 → **2.5°**, 86.8 → **1.9°**, 87.4 → **4.7°**; full-lock slalom peaks **9.9°** and tracks straight | physics-tuning.md (yaw-stab + the engine-brake relocation) |
| yaw stability, 30 mph, 2 rad/s kick, no steering | back under 0.5 rad/s in **0.12 s**, 9° of heading, 17.9 mph left after 2 s coast; **with the assist OFF: 84° and a spin-out at 3.9 mph** | physics-tuning.md, YAW_STAB block |
| momentum after a glancing clip | speed retained at +0.1 / +0.3 / +1.0 s: **37.7 % / 27.8 % / 10.5 %** | physics-tuning.md |
| AI laps (pace pinned: `aiTune({maxSpeed: 15.0, tuning: {cornerG, aLatSteerCap}})`, ≥4 heats) | allegiant-2026-racing **18.36 s ×4 clean**; wmt-fargo-2026-racing **20.78-21.52 s, 5/5 clean** | physics-tuning.md |

### 4.2 Hypotheses, in the order to test them

**H1 (the one that matters): the centre diff is stealing the donut.** With everything else
unchanged, set `ctrl.mDifferentialLimitedSlipRatio = FLT_MAX` only, and re-run the scripted donut.
Log all four hub ω (`constraint.GetWheel(i).GetAngularVelocity()`) plus each wheel's longitudinal λ
and the recomputed axle torque fractions. **Prediction from the source:** with 1.4 the rear's torque
fraction is ~0 whenever the rear is lit (rear axle average ω > 1.4 × front's); with FLT_MAX it is
0.5. **Discriminator: the rear's hub ω and longitudinal λ both rise; the donut yaw rate rises.** If
it does not, the driveline was never the donut blocker and H2/H3 are the wrong place to look — go to
H5 before spending anything on the axles.

**H2: a genuinely open front does NOT help the donut and costs the launch.** Set the front to
`'open'` (FLT_MAX), keep the rear locked. **Prediction:** donut yaw rate within noise; launch 0-8 m
and 0-20 m get *worse*; the airborne front wheel spins up to ~2× the loaded one in a wheelie (log
both front hub ω during a 5 s launch and during the kicker run-up). **This is the direct test of the
owner's premise** — if it holds, the premise is falsified with our own truck and not just with a web
citation.

**H3: a locked rear raises the inside rear's slip and the yaw moment.** Rear `'locked'` (1.02) vs
`'lsd'` 1.10 vs `'open'`. **Prediction from §1.4:** rear inside/outside longitudinal slip diverge
(the inside over-driven, the outside dragged) and the donut yaw rate rises monotonically as the rear
tightens. Report the **pair of per-wheel λ values**, not a global yaw number — the couple is the
mechanism and it is measurable.

**H4: does the `pivot` escalation become redundant, or double-count?** This is the question the ask
frames and it has to be answered with an A/B, not an opinion:

- The escalation (`src/truck.ts:1846-1900`, `PIVOT_*`) raises the **lateral μ** by up to
  `1 + PIVOT_MU 0.75` = ×1.75 (0.90 → 1.58 g, past the 1.069 g tip threshold) and fades the roll
  damper by `PIVOT_ROLL_DAMP_FADE 0.85` and the sway bars by `PIVOT_SWAY_FADE 0.40`, gated on yaw
  0.95→2.10 rad/s **and** over-yaw 1.35→2.10 (|r| / `v·tanδ/L`) **and** lit-up tyres (slip
  0.35→0.95) or body slip (26→55°) **and** |steer| 0.55→0.95 **and** ≥3 wheels down **and**
  up·y 0.34→0.72, **held 0.55 s**.
- **The escalation is a ROLL fix, and the driveline cannot substitute for it.** Its own block records
  why: with μ 0.90 against a 1.069 g tip threshold, *"the truck could never lean past a few degrees
  at ANY yaw rate"* — measured, the body lean **plateaued at 8.86-8.9 deg across the 1.5-2.0 and
  2.0-3.0 rad/s bands**. A driveline that raises the yaw rate does not raise the lateral μ, so the
  roll plateau stays. **Expect the escalation to remain necessary for the tip/cyclone, and expect it
  to be needed MORE often if H1/H3 raise the yaw rate into its gate** — that is a double-count risk in
  the yaw gate (the escalation's own yaw/slip gates are satisfied by the same manoeuvre the driveline
  just made easier), not in the roll physics.
- **A/B protocol**: interleave the two configs (escalation on / off) on ONE page, ≥4 runs each, and
  **log `pivot` in every probe row** (the escalation's own note: *"Expose `pivot` in every probe row"*).
  Report roll mean/max, the tip count of 4, and the 20-corner sweep for each. The escalation is not
  redundant if the 4-run tip count collapses to 0 without it **and** the roll mean drops out of the
  15.6 deg band.
- **Do not delete `pivot` on the strength of a yaw-rate improvement.** Its no-regression sweep (§4.1
  last four rows) exists because *"a tip-able truck becomes a truck that tips in traffic"*.

**H5 (the other candidate, and it is cheaper to test than the driveline): the yaw-stability torque
caps the donut above 13.4 mph.** `applyYawStability()` (`src/truck.ts:4234-4266`) commands a yaw rate

```
rKin   = v · tan(δ) / wheelbase          δ = the front steer angle, wheelbase 3.048 m, frontSteer 0.52 rad
rGrip  = μ · g / v                       μ = tuning.surfaceGrip · YAW_STAB_MU · √gripScale(...), YAW_STAB_MU = DIRT_MU_LAT = 0.90
rTarget = clamp(rKin, ±rGrip) ;  torque = −clamp((yawRate − rTarget) · 26000, ±45000) · blend(v; 6→12 m/s)
```

Numbers at stock μ 0.90 (computed from those constants, `tan(0.52) = 0.5693`):

| v (m/s) | mph | rKin | rGrip = 8.829/v | rTarget | note |
|---|---|---|---|---|---|
| 6.0 | 13.4 | 1.121 | 1.471 | **1.121** | `YAW_STAB_V0` — the damper starts |
| 7.0 | 15.7 | 1.307 | 1.261 | **1.261** | the crossover (v = 6.875 m/s, r = 1.284) |
| 8.0 | 17.9 | 1.494 | **1.104** | **1.104** | above here the target FALLS with speed |
| 10.0 | 22.4 | 1.868 | **0.883** | **0.883** | |
| 12.0 | 26.8 | 2.241 | **0.736** | **0.736** | full strength (`YAW_STAB_V1`) |

Against a yaw inertia of 6,599 kg·m², a donut at 1.5 rad/s and 8 m/s is 0.40 rad/s over target →
**10,400 N·m → 1.6 rad/s² of yaw deceleration**; the 45 kN·m cap is reached at 1.73 rad/s of error.
Two things to check in the probe, and they are the cheapest experiments in this document:

- **The damper's μ does not follow the `pivot` escalation.** `muG` in `applyYawStability()` is read
  from `tuning.surfaceGrip * YAW_STAB_MU * √gripScale(...)` — the *stock* 0.90 — while the escalation
  writes its ×1.75 into the wheel friction curves (`pivotMulW` / `dl.grip`). **So even with the
  escalation at full (tyres good for 1.58 g), the damper still holds the yaw rate to 0.90·g/v.**
  That is a stale-μ inconsistency of exactly the class physics-tuning.md already flags (*"a grip
  change that leaves a stale mu in an assist is a silent inconsistency"* — `YAW_STAB_MU` was fixed
  once for this reason, and the `pivot` path was not).
- **The donut's speed band decides which world you are in.** Below 6 m/s (13.4 mph) the damper is off
  entirely and a donut is unrestricted; above 15.4 mph the target *falls* with speed. So **every
  donut probe must state its entry/steady speed and log `yawRate` against `rTarget` side by side.**
  The record has *both* "1.19 rad/s" (a 10 s scripted donut) and "1.5-2.0 / 2.0-3.0 rad/s bands" (the
  roll sweep) — those are not the same manoeuvre and must not be quoted as if they were.

**H6: the full no-regression sweep, run last, on the final settings.** Every row of §4.1, on the flat
lane x = −34 with the staging the existing docs use, 3+ repeats per config, configs interleaved on
one page where an A/B is claimed. Plus the AI audit at **both** tracks (a rearward CG trimmed a launch
wheelie once before; the AI's `cornerG` budget is a measured number, not a constant).

### 4.3 Probe traps that will cost a pass if they are forgotten

From physics-tuning.md, all of them paid for already:

- **`v · yawRate / g` is NOT the lateral acceleration.** `v·r` reached 1.42 g while the CG's own
  horizontal acceleration was 0.79 g. Take μ from the wheel's λ ratio (`|long λ| / |lat λ|` over
  `|susp λ|`) — it can never exceed `√(curve × dirtFriction)`.
- **`state().speedMph` is the full 3-D velocity**, so a wheelie inflates it. Use
  `truck.telemetry().fwdMps`. This matters *more* for a donut probe than anything else.
- **`press('w')` + `stepSim` does NOT drive the truck** — `stepSim` supplies its own inputs. Press the
  key, loop `stepAssisted(4)`, wait for `state().phase === 'running'`, read `truck.telemetry().gear`.
- **`inputs.throttle` is stateful across probes.** A live-path probe that starts with the pedal at 1
  measures a step input. `clearKeys(); recLive(120)` first.
- **`THROTTLE_LEAD` reads a module-level `prevPedal` shared by every truck**, so in a `stepSim` probe
  the pedal is boosted every step (`cmd = min(1, 6 × pedal)`). Any part-throttle donut probe must use
  `pedal = target / 6` or expect full throttle.
- **`WheelWV.get_mLongitudinalSlip` is not in this binding.** Only the three `*Lambda` getters are.
  Read slip from the wheel's own reported angular velocity against the contact-patch speed.
- **Interleave the configs on ONE page** and repeat ≥4 per line: launch outcomes are bistable
  (interleaved vs batch runs once flipped a sign per line). And a ramp/kicker run before a launch
  drags the launch control from 1.92 s to 1.62 s — keep the donut and launch probes in separate calls.
- **`applyTuning()` re-primes the shocks**, so the first launch after a tuning write reads ~0.15 s
  fast (1.70 vs 1.87 s). Warm up before reading.

---

## 5. Verdict on the owner's premise

**He is right that there is a bug and right that it is in the driveline model. He is wrong about
which part, and wrong about the direction.**

| his claim | verdict | evidence |
|---|---|---|
| "many monster trucks have the front unlocked and the back locked" | **partly true, not the norm.** The best-sourced Monster Jam configuration is **locked/locked** (MotorTrend: *"locked differentials"*; Big Squid: *"both axles completely locked"*). The other well-sourced one is **LSD/LSD** (Autocar JCB Digatron; MotorTrend Bigfoot 18 — *"ZF limited-slip differential"* front and rear). Rear-spool with a slipper front is a **driver preference** inside the second group (Autocar). **No source puts a truly open front in a Monster Jam truck.** | §1.2 |
| "our simulation has all 4 locked" | **not in Jolt's sense.** Jolt's differential is a **torque-bias device, no speed constraint**; LSR 1.3 pins α at 1 in every real turn (100 % of the axle's torque to the slower wheel) but **does not tie the wheels together**, and it is **exactly open whenever the clutch torque is zero**. It behaves like a Detroit locker, not a spool. | §2.1, §2.3 |
| "all four locked … makes it hard to do a donut" | **backwards for the axles.** A locked axle is the mechanism that *makes* a monster-truck donut: it forces the inside tyre to slip (*"the inside tire must slip or spin in order to accommodate the greater distance the outside tire must travel"*) and the resulting force pair is a yaw couple in the turn's direction; the sourced handling signature is entry understeer / **exit oversteer** (*"on corner exit, a spool will tend to make the car oversteer quite heavily"*). The locked_front's real cost is **steering and turning radius**, not the donut. | §1.4 |
| (implied) the axles are why the donut is bad | **the strongest candidate is the CENTRE diff.** `ctrl.mDifferentialLimitedSlipRatio = 1.4` uses the same alpha formula one level up and **"all torque gets distributed to the slowest moving wheel"** — in a power donut the *rear is the fast axle*, so the centre diff sends **100 % of the engine torque to the front and 0 % to the lit rear**. Provable from the upstream source; one line to test; nothing else will compensate while it is on. A real truck has a 1:1 drop box (a spooled centre), i.e. `FLT_MAX` + 50/50. | §2.4, H1 |
| the code now ships his premise (front OPEN / rear LOCKED) and the comment asserts *"a locked front axle DRAGS both fronts at one speed, so one of them has to scrub sideways and the axle fights the rotation"* | **first clause right, conclusion wrong — and it left the actual bug in place.** A locked rear does exactly the same dragging and it is the mechanism that *produces* the rotation. The centre diff is still 1.4 and still takes the drive off the lit rear. | §2.4, §3.0 |
| (implied) the donut is a driveline problem at all | **two non-driveline candidates rank ahead of any axle tuning**: the lateral μ cap (already documented: lean *plateaued* at 8.86-8.9 deg across the 1.5-2.0 and 2.0-3.0 rad/s bands at μ 0.90 vs a 1.069 g tip threshold) and the **yaw-stability torque's `rGrip = 0.90·g/v` clamp** above `YAW_STAB_V0 = 6` m/s, whose μ is the *stock* value and does not follow the `pivot` escalation. | §4.2 H5 |

**Work order I would hand the implementer:** (1) H1 — centre to `FLT_MAX`, measure the donut, one
line. (2) H5 — log `yawRate` vs `rTarget` in the same probe, and check whether the donut's speed band
is above 13.4 mph; if it is, the damper's stale μ is the next fix and it is not a driveline fix.
(3) H2/H3 — add the per-axle fields and falsify the premise on our own truck (front open vs LSD vs
locked, rear open vs LSD vs locked, both with the centre already fixed). (4) H4 — the `pivot` A/B.
(5) H6 — the whole no-regression table.

---

## 6. Sources, and what I could not find

**Read from the repo (verified this pass):**

- `src/truck.ts:1902-2000` — the `DIFFERENTIALS (per axle)` block landed during this pass:
  `DIFF_OPEN/LOCKED/LSD`, `DIFF_SPOOL_RATIO 1.05`, `DIFF_LSD_MIN/MAX 1.05/8`,
  `diffLimitedSlipRatio()`, `DRIVELINE_OVERRIDES` / `drivelineOf()`, and the comment at `:1915-1932`
  that independently reaches the same reading of `CalculateTorqueRatio` as §2.1-2.3 (including the
  `1.0` NaN). Its `:1903-1913` preamble states the owner's premise as fact — see §3.0.
- `src/truck.ts:3894-3919` — the two differentials, both `mLeftRightSplit 0.5 / mLimitedSlipRatio 1.3
  / mEngineTorqueRatio 0.5`, and `ctrl.mDifferentialLimitedSlipRatio = 1.4`.
- `src/truck.ts:5481-5492` — the existing comment that already records "Jolt redirects LSD torque to
  the SLOWER wheel with alpha = min((omega_max/omega_min − 1)/(mLimitedSlipRatio − 1), 1)", and the
  measured consequence (rear-left hub 21.9 → 4.2 rad/s, yaw 0.03 → 1.28 rad/s with the wheels
  straight) when that redirected torque was the converter drag.
- `src/truck.ts:243-264` — the published driveline numbers (Edmunds 6.20 × 3.52 = 21.82, the
  6.14-vs-6.20 front stagger, MotorTrend's Clark axles / Ford 9-inch thirds, Bigfoot 18's ZF
  APL-B765 2.37 × 6.4 = 16.192).
- `src/truck.ts:1192-1195` — `DIRT_MU_LONG 1.05`, `DIRT_MU_LAT 0.90`, `DIRT_BODY_FRICTION 1.0`.
- `src/truck.ts:1846-1900` — the `PIVOT_*` block and its full gate list.
- `src/truck.ts:1317-1322`, `4234-4266` — `YAW_STAB_*` and `applyYawStability()`.
- `src/truck.ts:101-102, 163-164, 204-206, 227, 264` — `wheelbase 3.048`, `track 2.7178`,
  `frontSteer 0.52`, `rearSteer 0.42`, `fMaxTorque 1600`, `maxRPM 7600`, `gearRatios [1.82, 1.0]`,
  `diffRatio 21.82`.
- `node_modules/jolt-physics/dist/types.d.ts` — the 6 `VehicleDifferentialSettings` fields and their
  exact names; `VehicleControllerSettings.mDifferentials` / `.mDifferentialLimitedSlipRatio`;
  `VehicleAntiRollBar`; `Wheel.GetAngularVelocity()` / `SetAngularVelocity()` (:3984-3985);
  `ArrayVehicleDifferentialSettings.at()`. Package version 1.1.2.
- `public/assets/models/trucks/trucks.json` — 53 entries, full key union, **no driveline field**.
- `docs/CONVERTER-PRELOAD.md` §3 — the standing-launch baseline table.
- `docs/MONSTER-JAM-RACING-RULES.md:199` — the only driveline mention in the rules doc ("the driveline
  is 21.8:1"); nothing about differentials.
- `C:\Users\Leon\AppData\Local\hermes\skills\monster-jam-finale\references\physics-tuning.md` — the
  measured baselines in §4, and the donut / `pivot` / yaw-stab blocks.

**Read from upstream Jolt (`github.com/jrouwe/JoltPhysics`, `master`):**

- `Jolt/Physics/Vehicle/VehicleDifferential.cpp` — `CalculateTorqueRatio` (quoted whole, §2.1).
- `Jolt/Physics/Vehicle/VehicleDifferential.h` — the field documentation (quoted, §2.1).
- `Jolt/Physics/Vehicle/WheeledVehicleController.cpp` — the centre-diff LSD block and the
  axle-speed average (quoted, §2.4); the `driven_wheels` collection and the `tw(i,t)` solve comment
  (quoted, §2.3).
- `Jolt/Physics/Vehicle/VehicleConstraint.cpp:290-308, 521` — the anti-roll bar acts on suspension
  length, not wheel speed.

**Read from the web:**

- MotorTrend, "Why Monster Jam Is America's Most Underrated Motorsports Series. No, Really." — Clark
  planetary axles, Ford 9-inch thirds, *"locked differentials"*, 24:1, both axles steering.
- MotorTrend, "Anatomy of a Monster Truck" (Bigfoot 18) — ZF APL-B765, *"ZF limited-slip
  differential"* front and rear, 2.37:1 centre, 6.4:1 planetary, 16.192:1 final.
- MotorTrend, "Locker Vs. Limited-Slip" — *"Front locker makes steering difficult"*; the Detroit Locker
  *"automatically turns ... into a spool when engaged"*.
- Autocar, "We drive (and fly) mad 1300bhp JCB monster truck" — *"mechanical limited-slip
  differentials front and rear ... some drivers like to run a spool (locked) rear differential, but
  England prefers a slipper"*; *"permanent four-wheel drive"*, brakes on the prop shafts.
- Big Squid RC, "Monster Truck Madness #3 — Lock & Load" — *"Many of the top freestylers ... are
  running both axles completely locked"*; *"Locking just one axle, either front or rear, is also
  fairly common"*.
- streetmusclemag.com, "Road Racing Differentials" — the inside-tyre-must-slip statement, and *"a
  spool-equipped car will induce dramatic understeer on corner entry. Conversely, on corner exit, a
  spool will tend to make the car oversteer quite heavily."*
- Wikipedia, "Locking differential" — spool definition, *"forces both wheels to turn at the same
  speed"*, *"An open differential always provides the same torque to each wheel"*, *"bark tires in
  turns"*.
- traxxas / RC forums — the turning-radius and inside-slip statements for a spool, and the
  open-diff "torque to the wheel with the least traction" failure. (Scale-model sources; used only
  for the mechanism, never as Monster Jam evidence.)
- thefabricator.com, "The anatomy of a monster truck" — ZF internals, 16.5:1 / 6.3:1 / 2.6:1.
- Popular Mechanics, "Crushing Cars for Fun and Profit" — Rockwell F106 housings, planetary ends.
- stadiumsupertrucks.com BIGFOOT spec sheets — ZF axles with internal planetaries.
- ZF / Liebherr spare-parts catalogues for the APL-B765 — a "LIMITED SLIP DIFFERENTIAL (ZF)"
  sub-assembly exists, planetary 6.40, bevel set 3.18.

**What I could NOT find — say this to the owner rather than papering over it:**

1. **No published bias ratio, ramp or breakaway torque for the ZF APL-B765 limited-slip
   differential.** The catalogue confirms the part exists; no spec is public. So the *shape* of a real
   truck's LSD curve is unknown and `diffFrontLsdRatio` is a sim tuning number, not a researched one.
2. **No source anywhere placing a genuinely open front differential in a Monster Jam truck.** If one
   runs it, it is not documented. Everything open-side is 1/10 scale or street.
3. **The Jolt library revision inside the vendored wasm is unrecorded** in this repo (`package.json`
   pins the emscripten binding 1.1.2, not the JoltPhysics commit). The semantics in §2 are read from
   upstream `master`; §2.7 is the black-box check against *our* binary and should be run before the
   build, not after.
4. **Nobody has ever A/B'd `mLimitedSlipRatio` in this repo's donut probe** — the only record is the
   *rejection* of LSD 4.0 as a yaw fix ("rejected by measurement: ... LSD 4.0"), measured years of
   grip-state ago on the un-escalated truck. There is no measurement of the diffs at their current
   1.3, and **no measurement of the centre diff at all** — which is why H1 is the first experiment.
5. **`docs/AXLE-DIFF-MEASURED.md` does not exist.** `src/truck.ts:1934-1935` points the reader at it
   for *"the tables"* that chose `DIFF_SPOOL_RATIO` and the front-open/rear-locked default. Until it
   is written, the landed numbers have no measurement behind them on disk — and this doc's H1/H2
   predict that two of them will not survive the measurement.
6. **No measurement of any donut yaw rate below 6 m/s** (where the yaw damper is off) is in the
   record. Every donut number on file is entangled with `applyYawStability()` unless the speed is
   stated, and none of them states a speed.
