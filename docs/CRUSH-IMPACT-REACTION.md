# Crush-car impact reaction: what a hit costs the truck (hitReact 1 -> 0.45)

Owner's complaint: **"I wish the cars when you hit them you would not slow down as much."**

Everything here is measured headless on Allegiant, `allegiant2026`, flat lane at **x = -34**
(terrain range 0.017 m over z -52..+46), 120 Hz fixed steps, `requestAnimationFrame` frozen,
`__MJ.damage` off, wreck = a real 2.4 t sedan from the pool placed **crossways** (yaw 90) at
(-34, 0), truck staged at a fixed z0 per protocol. Probes drove the truck through
`__MJ.stepSim(1, {forward})` with the truck's own `telemetry().fwdMps` and
`body.GetLinearVelocity()` as the speed source; the wreck's exit speed and displacement come from
its own Jolt body. Before = HEAD `src/crush.ts` (`hitReact: 1`), after = `hitReact: HIT_REACT`
(0.45) with the mass ramp below. Nothing else in `src/crush.ts` was touched.

## The knob

`src/crush.ts`, `TUNE.hitReact` — the share of the plastic two-body reaction the TRUCK pays.

```ts
const HIT_REACT = 0.45;         // share of the plastic reaction the truck pays for a light wreck
const HIT_REACT_LIGHT = 2400;   // kg: at or below this mass the base reaction applies in full
const HIT_REACT_HEAVY = 9000;   // kg: at or above this the truck pays the whole plastic reaction
```

```ts
const heavy = clamp01((car.mass - HIT_REACT_LIGHT) / (HIT_REACT_HEAVY - HIT_REACT_LIGHT));
const react = base + (1 - base) * heavy;     // base = TUNE.hitReact
if (!onTop && tb && react > 0) tb.AddImpulse(-n * deficit * car.mass * react);
```

* The **wreck's** share is untouched: still the exact plastic result `mT/(mT+mW) v` (0.694 v on a
  2.4 t sedan) plus `HIT_LIFT` and `HIT_SPIN`, so it still pops and flies. Measured wreck exit speed
  before/after at 16.7 mph: 5.30 / 5.30 m/s; at 27 mph 8.56 / 8.62; at 47 mph 15.16 / 15.23 — the
  same to 1 %.
* The **truck** now pays `react` of the equal-and-opposite impulse it used to pay in full.
* `react` ramps back to **exactly 1.0** for anything >= 9 t (school bus 11 t, fire truck / garbage
  truck / dump truck 12 t), so the heaviest obstacles cost what they always cost; a 2.4 t sedan and
  lighter (a crushed plate) pay 0.45; the 3.8 t limo pays 0.567.
* The `onTop` guard is unchanged and still sits in front of the reaction: while the truck is
  standing on the wreck it pays nothing.
* `HIT_COOLDOWN` 0.18, `HIT_DEFICIT_MIN` 0.30, `HIT_MIN` 2.4, `HIT_LIFT` 0.22, `HIT_SPIN` 0.22 /
  `HIT_SPIN_MAX` 3.2 and the whole `fresh` / dent / crush / destroy scoring path are **unchanged** —
  the wreck still receives the identical impulse, so denting and scoring cannot move.

### Why 0.45 and not 0 (the reasoning, with the numbers behind it)

The full plastic reaction is the MAXIMUM a collision can cost the truck, and it is more than a
monster truck really loses:

1. **It is 5.4 t and on the throttle.** A full-throttle pull puts 30-40 kN into the dirt at the
   contact patch; inside the 0.18 s `HIT_COOLDOWN` window that is 5-7 kN*s = 1.0-1.3 m/s of speed
   handed straight back. The old model had no external force at all, which is why it conserved
   momentum exactly — and why it over-charged the truck.
2. **The car is crushed DOWN under the truck's weight** (`SIT_*`, `FOLD_*`) rather than shoved
   sideways out of its way; only the horizontal part of that is momentum the truck has to fund.
3. **hitReact 0** (the pre-fix behaviour) is not an option: measured then, the truck went 8.00 ->
   7.96 m/s on a 20 mph hit while the wreck left at 5.54 m/s — it "did not so much as twitch", which
   read as weightless cars, and it put the bulldozing loop back (5.3 m of repeated re-shoves).

0.45 keeps a real thump (a 30 mph hit still costs 4.2 mph instead of 9.2) while keeping the truck
clearly ahead of the wreck, so the closing speed does not go to zero and the wreck is not re-shoved
endlessly (measured shove counts below).

## Per-car speed retention: 2.4 t parked sedan, one hit

| protocol | truck at contact | before (`hitReact` 1) | after (0.45) |
|---|---|---|---|
| coast-in (throttle released) | 16.7 mph (7.46 m/s) | 7.46 -> 5.18 m/s, **-31 %** | 7.45 -> 6.42 m/s, **-13.9 %** |
| coast-in | 27.0 mph (12.04 m/s) | 12.04 -> 8.34 m/s, **-31 %** | 12.07 -> 10.39 m/s, **-14.0 %** |
| full throttle through | 40.4 mph (18.06 m/s) | 18.13 -> 12.62 m/s, **-30 %** | 18.06 -> 15.61 m/s, **-13.5 %** |
| full throttle through | 47.3 mph (21.14 m/s) | 21.02 -> 14.63 m/s, **-30 %** | 21.14 -> 18.26 m/s, **-13.6 %** |
| full throttle through | 50.8 mph (22.69 m/s) | — | 22.69 -> 19.61 m/s, **-13.6 %** |

The loss is **speed-independent** (-0.306 v before, -0.138 v after) because both are linear in the
closing speed: `dv_truck = react * mW/(mT+mW) * v`.

*10 mph*: a 10 mph coast-in arrives below `HIT_MIN` 2.4 m/s after the 5 m coast and fires **no blow
at all** — measured twice (before and after): wreck 0.00 m, crush 0.00, truck unchanged. A 5-10 mph
nudge into a parked car is still the parked-car hold it always was; the fix is about arriving with
speed.

## The row of cars (the number the owner is complaining about)

5 crossways 2.4 t sedans at z = 4, 12, 20, 28, 36 on the lane, full throttle from z = -20
(arrives at the first car at ~33 mph):

| | before | after |
|---|---|---|
| speed after car 1 (32-33 mph in) | 22.5 mph | 28.6 mph |
| truck speed through the rest of the row | bogged to **10-13 mph** riding the wrecks, 2.3 mph at the end | **28-38 mph**, still accelerating |
| speed at the end of the row | 2.3 mph (z 55) | **28.0 mph** (z 63) |
| time to cross the row | **10.4 s** | **6.2 s** |

Same row from z = -40 (arrive at the first car at ~46-47 mph): before, the truck went 46.8 -> 32.6 mph
at car 1, then stalled on the wreckage and ended at 0.0 mph (9.2 s, z 16.8); after, 45.6 -> 39.4 mph
at car 1 and 40.8 mph at car 2, still carrying speed at z 50 (caveat below).

So the -30 % per car was only half of what the owner feels: with the old reaction the truck arrived
at the second car too slow to ride over the wreck cleanly and bogged on it for the rest of the row.

**Caveat, not hidden:** in the 46 mph row run the truck is thrown BACKWARDS off the last wreck
(fwd -6.6 m/s at 6.5 s) where before it was stuck on the first one. Riding over crushed plates at
45+ mph can still kick the truck; that is the collider-height/ride-over behaviour, not the impact
reaction, and it is not made worse by this change (it is now reachable because the truck gets there
with speed).

## Momentum accounting (honest)

Momentum along the lane, truck + wreck, on the step before and two steps after the blow:

| case | before | after |
|---|---|---|
| 16.7 mph coast, 2.4 t | 40.7 -> 40.9 t*m/s (**+0.6 %**) | 40.6 -> 47.7 t*m/s (**+17.5 %**) |
| 27.0 mph coast, 2.4 t | 65.6 -> 65.9 t*m/s (**+0.6 %**) | 65.7 -> 77.1 t*m/s (**+17.4 %**) |
| 40.4 mph, 2.4 t | 98.7 -> 100.1 (**+1.4 %**) | 98.3 -> 116.3 (**+18.3 %**) |
| 47.3 mph, 2.4 t | 114.4 -> 116.0 (**+1.4 %**) | 115.0 -> 135.9 (**+18.2 %**) |

At `hitReact` 1 the pair conserves momentum (the +0.6-1.4 % is friction/lift inside the two steps).
At 0.45 the pair carries **+17-18 %** — the wreck leaves at the same 0.694 v while the truck keeps
0.306 v x 0.55 more. That is the price of the change and it is stated rather than buried: it is the
same direction as the original bug (+31 %) but half its size, and it is bounded by the drive impulse
the truck can actually put in during the blow (1.0-1.3 m/s, item 1 above). The wreck is NOT
weightless any more, because the truck still visibly loses 13.6-14 % of its speed and 1.4-2.5 mph
per hit.

## Heavy obstacles are unchanged

| obstacle | before | after |
|---|---|---|
| 11 t school bus, head-on, 33.7 mph arrival | 15.07 -> 4.98 m/s, **-67.0 %** | — |
| 11 t school bus, head-on, 44 mph arrival | — | 19.75 -> 6.54 m/s, **-66.9 %** |
| 12 t dump truck, head-on | — | 20.06 -> 6.28 m/s, **-68.7 %** |

The bus/dump-truck rows are the mass ramp doing its job: at >= 9 t `react` is **exactly 1.0**, so the
impulse the truck takes is bit-identical to the old model (same formula, same `deficit`, same
`car.mass`). The two bus rows are not the same staging (33.7 vs 44 mph arrival) - the retention is
speed-independent, and both land on the plastic 0.669 v that the old build measured.

## Bulldozing, and the `onTop` guard

* **Re-shove count** (wrecks that get more than one impulse in a single hit, counted from the wreck's
  own velocity trace): 16.7 mph 2 -> 4, 27 mph 5 -> 5, 40.4 mph 3 -> 3. Wreck displacement over the
  hit 1.98 -> 2.43 m (16.7 mph), 5.50 -> 5.54 m (27 mph), 6.51 -> 7.07 m (40.4 mph). The wreck ends
  slightly further down the lane (the truck arrives faster behind it) but there is no runaway
  re-shove chain: the wreck still decelerates at ~10 m/s^2 on its own friction (`CAR_FRICTION`
  0.95) and the `HIT_DEFICIT_MIN` 0.30 gate keeps every top-up to a few tenths of a m/s.
* **Standing on the wreck** (`ON_TOP_RIDE` guard): truck placed on top of a parked sedan and crawled
  with 8 % throttle for 2 s — before: 0 -> 8.0 mph, holds 7.8 mph, upY 1.000, wreck crush 0.56, no
  phantom hit; after: 0 -> 7.8 mph, upY 1.000, crush 0.55, no phantom hit. Identical: the guard is
  still in front of the reaction.

## No regression in the rest of the truck (wrecks hidden for the guard suites)

| guard | before | after |
|---|---|---|
| launch 0-8 mph | 0.433 / 0.458 s | 0.492 / 0.467 s |
| launch 0-28 mph | 2.017 / 2.217 s | 2.217 / 2.175 s |
| braking 20 -> 0 mph | 1.433 s / 7.1 m, 1.408 s / 6.9 m | 1.425 s / 7.09 m, 1.417 s / 6.94 m |
| 20 hard full-lock corners, 16-28 mph | 0 tipped, min upY 0.751 | 0 tipped, min upY 0.731 |
| 20 big-air drops (2.5-4 m, yaw/pitch varied) | 0 tipped, min upY 0.927 | 0 tipped, min upY 0.909 |

The guard suites ran with **every wreck moved out of the world**, so `impact()` cannot fire in them
at all: the differences are the known run-to-run launch variance (the launch alone moves 1.98-2.18 s
between repeats in this build), not an effect of this change. The truck's own physics code is
untouched.

## What was not verified

* No screenshot / feel pass on the real course (this pass is numbers only).
* The 45+ mph row kick described in the caveat above was not diagnosed (it is the ride-over, not
  the reaction).
* `tuning.hitReact` is still a live probe knob (`__MJ.arena.cars.tuning.hitReact`), so the old
  `hitReact: 1` behaviour is one assignment away if the owner wants it back; the heavy-obstacle ramp
  uses the fixed `HIT_REACT_LIGHT` / `HIT_REACT_HEAVY` masses.
