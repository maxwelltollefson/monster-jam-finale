# The donut LAUNCH: it is the arena mound under a bottomed-out corner, not the spring

Follows `docs/DONUT-ROLLOVER.md` (whose §7 left "the vertical launch survives" as the open item).
**`src/truck.ts` is byte-identical to HEAD (`caee020`) at the end of this pass** — both candidate
fixes were built, measured and rejected on the numbers (§5). `src/judging.ts` untouched.

---

## 1. Protocol

Allegiant (`allegiant2026`), 120 Hz, one page, rAF frozen, headless Chrome over CDP, own vite on
:8796, the owner's own input path: `__MJ.damage.setEnabled(false); __MJ.damage.reset()` →
`__MJ.startEvent(['freestyle'], true)` → `__MJ.place(-30, 2.7, -40, 0)` → 130 settle steps →
`__MJ.press('w')` + `press('a')` → `__MJ.stepAssisted(1)` × 1200 (10 s).

Per-step instrumentation of all four corners: raw ray length, filtered length, gas force
(`suspDiag.gas`, which **already contains** the bump stop), the bump stop's own force, the damper
force, the hard-stop impulse, the contact blend, the travel fraction, the shaft speed, the tyre's
own `GetSuspensionLambda()/dt`, **and `arena.dirt.heightAt()` at each contact patch** (the drawn
dirt under the tyre — the number that turned out to be the whole story).

## 2. Before (HEAD, 6 runs at the owner's spot)

| run | vy max | y max (off ground) | tilt max | pitch | roll | upY min | yaw p50 | bottom-out corner | turn |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 2.31 | 2.26 (0.87 m) | 19.1° | 18.7 | −12.1 | 0.945 | 2.17 | BR 0.134 m = 99 % | donut ×2 |
| 1 | 2.43 | 2.48 (1.09 m) | 20.7° | 19.1 | −20.3 | 0.936 | 1.99 | BR 0.137 m = 99 % | donut + double/triple_cyclone |
| 2 | 2.87 | 2.46 (1.07 m) | 19.5° | 18.9 | −18.8 | 0.943 | 2.19 | BR 0.134 m = 99 % | donut + double/triple_donut |
| 3 | **5.33** | **5.24 (3.85 m)** | **93.0°** | 85.5 | −22.2 | **−0.052** | 0.61 | BL 0.116 m = 102 % | cyclone ×1, **rolled** |
| 4 | 3.50 | 3.22 (1.83 m) | 30.2° | 29.9 | −12.6 | 0.864 | 1.18 | BL 0.138 m = 99 % | donut ×1 |
| 5 | 0.83 | 1.59 (0.20 m) | 12.4° | 12.1 | −1.5 | 0.977 | 1.77 | BR 0.165 m = 96 % | donut + double_donut |

**1 of 6 inverted (upY −0.05)**, and every run bottomed a corner at **96-102 % of the 30 in stroke**.
The launch reproduces exactly (the previous pass quoted vy 1.9-3.6 and up to 2-3.5 m; this spot
also produced one 5.3 m/s / 3.85 m run).

## 3. The mechanism, with numbers

### 3.1 The corner force is AT SPEC — it is not the thing to attack

The bottom-out corner holds **58-68 kN for 0.15 s** at 0.130-0.158 m of length. Split by the trace:
**gas 38 kN + the stop's own 30 kN**. The gas figure is the `SUSPENSION-RESEARCH.md` full-bump corner
force (36.29 kN) to the kN, and the stop is the modelled 30 kN — **the package is on spec, so
"too stiff" is not available**, and a cap on the force only moves the load onto the hard stop.

(Be careful reading `suspDiag.gas`: it is the commanded shock force **gas + bump stop**, so the
corner's peak is 67 kN, not the 97 kN you get if you add `gas + bump` together. An earlier draft of
this pass's own analysis made that double-count and chased a phantom 125 kN·m.)

### 3.2 The launch is a MOUND

One traced run (HEAD), the corner that holds the peak spring force is BR; `dirt` is the drawn
ground under that tyre's contact patch:

| t | BR dirt | BR length (travel used) | gas | bump | vy |
|---|---|---|---|---|---|
| 4.200 | 0.07 m | 0.707 m (25 %) | 11.3 kN | 0 | 1.39 |
| 4.208 | **0.53** | 0.679 (28 %) | 11.3 | 0 | 1.37 |
| 4.267 | 0.55 | 0.468 (56 %) | 14.8 | 0 | 1.33 |
| 4.292 | **1.10** | 0.367 (69 %) | 17.7 | 0 | 1.33 |
| 4.342 | 1.10 | 0.175 (95 %) | 32.7 | 4.4 kN | 1.66 |
| 4.358 | **1.16** | **0.132 (100 %)** | 49.9 | 16.5 | 2.10 |
| 4.383 | 1.16 | 0.141 (99 %) | 61.7 | 25.2 | **2.38** |
| 4.450 | **1.53** | 0.211 (90 %) | 41.5 | 10.5 | 2.78 |
| 4.517 | 1.54 | 0.272 (82 %) | 26.9 | 1.0 | 2.67 |

The tyre rides up **1.46 m of drawn dirt in 0.24 s**; the suspension eats 0.575 m of its travel
(25 % → 100 %) in 0.15 s and then has **nothing left**, so the rest of the rise goes into the
chassis: vy 1.33 → 2.78 m/s, which is the terrain's own rate (≈5.8 m/s of ground speed × the
mound's grade). The front-right tyre's contact reads dirt 1.5 m for the whole window — the truck is
already half-way up the mound. **At the same instant the other three corners are only carrying
22-35 / 17-24 kN**, and the hard stop is not the driver here (`stop` 0-2 022 N·s, and its biggest
single-step kick is in §3.3).

### 3.3 The decisive A/B: the same donut on FLAT dirt does not launch

Same truck, same 10 s, same pinned W+A, same protocol — the only difference is where the truck is:

| | vy max | y max (off ground) | tilt max | upY min | corner bottom-out | credits |
|---|---|---|---|---|---|---|
| **flat dirt** (0, 29) ×3 | **0.72 / 0.67 / 0.79** | 1.77 / 1.73 / 1.76 (0.34-0.38 m) | 12.4 / 13.3 / 12.6° | 0.977 / 0.973 / 0.976 | 66 / 90 / 78 kN at 95 / 99 / 97 % | donut + double_donut ×3 |
| **the owner's spot** (−30, −40) ×8 | 0.83-3.83 | 1.59-3.61 (0.2-2.2 m) | 12.4-62° (1 rolled) | 0.47-0.98 | 66-96 kN at 96-102 % | donut / cyclone credits |

**The corner bottoms out just as hard on flat dirt (90 kN at 99 % travel) and the truck stays on the
ground.** The launch needs the mound. That is the answer to "what is the launch": a donut slides
20-50 m across the arena, and when a 1-1.5 m mound passes under a corner that is already at 80 % of
its travel (the donut's own rear-axle load transfer: **23-25 kN a rear corner against 13.96 kN
static = 1.67×**), the travel limit decides what happens — with 0.15 m of travel left, the rest of
the rise is the chassis' vertical velocity.

## 4. What this reframes

- The corner is not "bottoming out because it is too soft or too stiff"; **it has 0.15 m of travel
  left because 1.67× static load eats 80 % of a 30 in stroke that rests at 45 % from extension**
  (researched, measured 23.6 kN/m rear). Any spring-side retune trades one half of that against the
  other.
- The `pivot` escalation, the lateral μ and the tilt guard are all innocent, consistently with the
  last pass: the corner load is the same with the escalation off.
- The one remaining rollover (run 3, 3.85 m up) and the corner battery's 28-31° maximum are the same
  event. **See §6.**

## 5. Candidates built, measured and REJECTED (all reverted)

**(a) A hydraulic bottom-out damper on the COMPRESSION side** — the real Sway-A-Way stop is a
damper, so `F += 24 000 N per m/s × (s/s_max)²` on the same ramps, capped at 48 kN, added to the
existing damper force in `updateSuspension()`:

| | peak corner force | vy max | y max | upY min | inverted |
|---|---|---|---|---|---|
| HEAD | 67.7 kN (gas 38 + stop 30) | 0.83-5.33 | 1.59-5.24 | −0.052 | 1 of 6 |
| + compression damper | **117 kN** (gas 49 + stop 16 + **damper 52**) | 1.03-**5.43** | 1.92-4.78 | **−0.688** | **2 of 6** |

It is the wrong sign: during the compression an extra damper pushes the **same way the spring
does**, so it can only add to the force that jacks the chassis up. Rejected.

**(b) The same oil on the REBOUND side only (25 kN per m/s, cap 30 kN) + a compliant hard stop**
(`STOP_PEN` 0.004 → 0.018 m, `STOP_LEAD` 1 → 2 steps, which halves the single-step clamp impulse:
`allow` goes 0.48 → 1.08 m/s, against the 2.2-3.0 kN·s impulses measured at one corner = 0.41-0.56
m/s of peak vy):

| | vy max | y max | inverted (upY < 0) | tilt max |
|---|---|---|---|---|
| HEAD, 6 runs | 0.83-5.33 | 1.59-5.24 | 1 of 6 | 12.4-93° |
| rebound oil + compliant stop, 12 runs | 1.01-3.59 | 1.79-3.69 | **4 of 12** | 14.4-118° |

Lower peak vy and lower peak altitude, **more** runs going inverted. On 6 v 12 runs of a chaotic
event that is a wash (the two batteries disagreed with each other), and a wash does not justify new
constants on a researched bump stop. Reverted.

**Not built, rejected from the numbers:** a *force cap* (§3.1 — the load then sits on the hard
stop, which is a velocity clamp), a *progressive/earlier bump stop* (the corner's equilibrium travel
is where F(x) = 1.67× static; moving the engage point 80 % → 65 % buys 0.05 m of travel (measured
from the curve) and leaves the same 68 kN), a *travel limit* (the stroke is the researched 25/30 in
and already at the tuning maximum), *more rebound damping from the existing digressive law* (its
4.00× bottom-out zone is already there; the model is behaving as specified).

## 6. The corner battery's 31° maximum — answered, and it is the same launch

My own 20-corner battery on HEAD (live path, 16-28 mph entry, 130 steps of lock):

| | measured | documented (DONUT-ROLLOVER §6) |
|---|---|---|
| tipped | **0 of 20** | 0 of 20 |
| tilt median | **12.75°** | 12.70° |
| tilt max | **28.37°** (was 12.53° before the tilt guard) | 31.09° |
| tilt at peak of the worst two | **pitch 26.4 / 25.0, roll −9.7 / −7.5** | — |
| those two runs | **vy 3.02 / 4.24, y max 2.36 / 3.53 m** | — |

**The 20-31° maximum is PITCH, not roll, and those two runs are the truck hopping 1-2.4 m off a
mound** — the same event as §3, in a 1 s corner rather than a 10 s donut. The tilt guard is a pure
damper (it can only remove energy) and the escalation receding only removes lateral μ, so the guard
is not adding anything: **what rose is how often the truck gets thrown, and the throw is the launch
this pass is about.** The 17 of 20 that stay in the 12.0-13.3° band are the corner doing its job.

## 7. Non-regression battery (HEAD, measured on this page; nothing shipped, so before == after)

| test | measured |
|---|---|
| 20 hard full-lock corners, live path | **0 tipped**, tilt median 12.75°, max 28.37° (pitch, §6) |
| 20 four-metre drops, ±21° roll/pitch | **0 tipped**, upY min **0.777**, all 20 end level (0.5-1.2°); min length 0.105-0.134 m; peak corner force 53.9-65.4 kN |
| launch 0-8 m / 0-20 m / 0-28 mph (stepSim, flat lane) | 1.475-1.592 / 2.458-2.583 / 2.050-2.175 s |
| braking 20 → 0 (live) | 1.258-1.283 s, 5.64-5.77 m |
| top speed, flat lane | 61.1 mph |
| `stepSim` 4WS 10 s donut anchor | tilt 14.1° peak, upY min 0.970, 3.25 turns, vy max 0.95 |
| ramp jump, Allegiant miniflip ledge (x −8 → +X, pinned throttle) | airborne **0.14 s**, y max 2.97 m, upY min 0.759, lands upright (0.966) and drives on |
| `npx tsc --noEmit -p tsconfig.json` | clean |
| `git status` | clean — `src/truck.ts` reverted to `caee020` |

(The drops' upY min reads 0.777 here against the 0.873 in DONUT-ROLLOVER §6: this probe's drop
sweeps roll and pitch together from −21° to +21° in 2.2° steps and settles 420 steps; the earlier
pass's battery was staged differently. Same-page comparisons only.)

## 8. Still open / what would actually fix it

- **No physics change shipped.** The launch is not in the suspension's spring, stop or damping; it
  is the arena's mounds arriving under a corner that is already 80 % down its travel. The two things
  that would move the needle are both outside a suspension retune:
  1. **Take the rear corner's 1.67× load down** so it starts the mound with 0.3 m of travel instead
     of 0.15 m. The cleanest lever already in the file is the 4-link's **`linkAngleRear` anti-squat**
     (ships at 0°, 20° = 87 % anti-squat; `BACKFLIP-RESEARCH.md` measured the price on Glendale's
     kicker: mean air 1.800 → 1.505 s at 20°). It is a tuning key the owner already has a slider
     for, and setting a stock default on it changes every launch in the game — **that is the
     owner's call, not this pass's**.
  2. **Terrain**: the (−30, −40) donut area crosses 1.0-1.5 m mounds inside a 20-27 m box. A pinned
     donut on flat dirt is clean (vy 0.7, 0.35 m of hop, 12.4-13.3° of tilt, 0 rollovers, donut and
     double_donut credited) — that is the donut the owner is asking for.
- **The one remaining rollover is still a tumble after a launch** (run 3: 3.85 m up, then over).
  Fixing the launch is what fixes it; the guard is off in the air by design and the owner rejected
  air attitude control.
- **Not a confidence interval**: 6 + 12 + 8 runs of a chaotic event on one truck at two spots on one
  track, with the stock driveline (rear spool / front LSD 1.10 / centre 1.40). No donut on a bank,
  on an imported track, or with a per-truck `DRIVELINE_OVERRIDES` entry.
- **`suspDiag.gas` contains the bump stop** and `suspDiag.damper` is the total damper force; any
  probe that adds `gas + bump` double-counts (see §3.1). Worth fixing in the field's doc comment the
  next time the file is open.
- The harness for all of the above is in
  `%LOCALAPPDATA%/hermes/cache/scratch/mj/launch/` (`probe.js` per-step corner + terrain trace,
  `trace.js` dirt-under-the-contact, `an.py` stats, `s1.py` donut battery, `s2.py` full battery).
