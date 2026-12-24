# Engine response: what a Monster Jam engine actually does on a throttle blip, and what this game does

Research + measurement only — no source file was edited for this document. Everything in the
"now" column was measured on the running dev build (`http://localhost:8777`, HEAD `dcb6790`) with
read-only probes; every number in the "target" column is traced to a source or to arithmetic that
is shown.

**Bottom line.** The crank is the wrong weight and the *pedal* is the wrong shape.

* The game's unloaded free-rev is **15,600 rpm/s** (idle → limiter in **0.43 s**), which is exactly
  the *Lexus LFA's* pickup speed — a 4.8 L road-car V10. A blown 540 that makes 1,600 N·m
  (1,180 lb-ft) with no flywheel should be **25,000-40,000 rpm/s**, i.e. **0.16-0.28 s** to the
  limiter. `ENGINE_INERTIA 0.90 kg m²` is roughly **1.6-2× a real truck's rotating mass**
  (derived 0.45-0.61); at **0.50** the same 1,600 N·m gives 28,900 rpm/s and **0.23 s**.
* The rev-DOWN is **not** slow: `CONVERTER_DECAY 7.5 /s` is a 0.13 s time constant and already
  **faster than a real closed-throttle blown big block can physically do** (derived 0.4-0.9 /s).
  It does not need to be faster.
* What actually reads as sluggish is the **input path**: `THROTTLE_RATE 4.6 /s` (0.22 s time
  constant) on the press and `THROTTLE_RELEASE_RATE 8.0 /s` (0.125 s) on the lift, plus
  `LAUNCH_RAMP_TIME 0.25 s` from a standstill. Measured live: a 300 ms key press puts the peak
  **246 ms AFTER the key is up**, a 120 ms stab only commands **20 % throttle** and peaks at
  **2,138 rpm**, and a 300 ms press is a **1.87 s** gesture in the automatic box (1.18 s in
  manual neutral) — against a real blip of 0.5-0.8 s.
* Limiter bounce and the audio are fine. `WORKLET_REV 8` has **no rpm smoothing at all**
  (k-rate AudioParam, read per 128-sample block ≈ 2.7 ms, fed once per frame), so the audio
  cannot be making a snappy engine sound sluggish.

---

## Part 1 — the real thing

Confidence tags used below: **[PUB]** published number with a source, **[DER]** derived here from
published numbers (arithmetic shown), **[EST]** estimate with stated assumptions,
**[UNVERIFIED]** cited but not independently confirmed.

### 1.1 What the engine is

| item | number | source |
|---|---|---|
| displacement | 540 cid (8.8 L) big-block Chevy; the class runs 540-575 cid (8.8-9.4 L) | [PUB] EngineBuilder Mag, "Mash the Throttle: Monster Trucks Engines…" (Feb 2020) — Monster Jam's fleet is "540 cid big block Chevy blown alcohol engines"; 2xmonstertrucks "What Engines do Monster Trucks Use?" (updated May 2026) — 540-575 ci |
| induction | belt-driven Roots 6-71 / 8-71 blower, ~25-30 psi; no turbo, no spool | [PUB] 2xmonstertrucks (blog, secondary); whichcar "Anatomy of a Monster Truck" — a Mid-South style Max-D truck runs an "8/71 supercharger" |
| fuel | methanol, ~3 gal/min at full power | [PUB] EngineBuilder Mag (Feb 2020) |
| power / torque | up to 1,500 hp (1,118 kW) at the crank; ≥1,100 lb-ft | [PUB] EngineBuilder Mag (Feb 2020) — 1,400-1,500 hp; 2xmonstertrucks — 1,400-1,500 hp, "at least 1,100 lb-ft"; whichcar — 1,118 kW |
| a real example | Bigfoot 18: Ford 572 ci, BDS 871 blower, Enderle injection, **dyno 1,580 hp @ 8,500 rpm and 1,250 lb-ft @ 4,200 rpm** | [PUB] MotorTrend "Anatomy of a Monster Truck" (article 129-1302, Dec 2012) |
| redline in service | "these motors are pushed to 8,000 RPM"; NHRA nitromethane cars get an ignition limiter that starts pulling timing over 8,000 rpm | [PUB] 2xmonstertrucks; Engine Builder Mag, "Top Fuel and Funny Car Engines" (Mar 30 2023) |
| transmission | 2-speed Powerglide (1.82 low, 1.00 direct), manual valve body | [PUB] MotorTrend Anatomy (Bigfoot 18: Abruzzi two-speed Powerglide) |
| converter | loose, **3,500 rpm flash stall** (Neal Chance) | [PUB] MotorTrend Anatomy (Bigfoot 18) |
| mass / tyres | 12,000 lb (5,443 kg), 66 in tyres, 645 lb each with wheel | [PUB] EngineBuilder Mag (Feb 2020) |
| driver's description of the rev | "you will hit the rev limiter **immediately** in first gear" | [PUB] whichcar, Dan Evans (Max-D crew chief) |

The single most important property for response is the **Roots blower + methanol**: boost is a
function of crank speed, not of time. There is no turbine to spool, and methanol's latent heat
keeps the charge dense. Torque is available on the same crank revolution the butterflies open —
so the *only* thing between the pedal and the rpm is **inertia**.

### 1.2 The governing equation

    J · dω/dt = T_engine(ω, throttle) − T_load(ω)          ω in rad/s, J in kg·m²
    rpm/s = (T / J) × 9.5493                               (the inertia-dyno constant: T = PM × rpm/s ÷ 9.551)

* **Unloaded (neutral / converter open / airborne with the wheels off the engine):** `T_load ≈ 0`,
  so `dω/dt = T_engine / J` — a straight torque-over-inertia number, which is what "pickup speed"
  means.
* **The converter decouples the crank.** A torque converter is a fluid coupling: the pump
  (bolted to the crank) only ever *absorbs* torque, `T_p ≈ C·ω_p²`, and the crank speed is the
  equilibrium between the engine's torque and that absorption. At zero road speed the pump is at
  stall and the crank flashes to the **flash stall** (3,400-3,500 rpm here), where the engine's
  torque equals the pump's absorption — it cannot free-rev past it while a gear is engaged,
  because the pump's drag grows as ω². A free-revving blip is therefore a blip with the
  driveline *decoupled* (neutral, or the truck in the air with the box out of gear, or a very
  loose converter slipping hard).
* **In gear, at speed:** the crank is tied to the wheel rpm through the fluid. The rise rate is
  then not an engine property at all — it is the truck's acceleration. (Measured below: +347 rpm
  in 0.3 s at 40 mph in 2nd. That is *correct* behaviour and a real truck does the same.)

### 1.3 How much rotating inertia (J) a blown 540 has

Nothing publishes a J for a monster-truck engine, so it is built up from published component
weights. Every term is `J = m · k²` with the radius of gyration `k`.

| part | mass | k (m) | J (kg·m²) | basis |
|---|---|---|---|---|
| crank (+ rods/piston reciprocating term) | ~36 kg crank | 0.095-0.105 | **0.19-0.25** | [DER] a 540 forged rotating assembly (crank + rods + pistons + rings + bearings) is **112 lb** — SCAT 1-42375BI product data (4.250 in stroke, 4.5 in bore); crank ~80 lb; reciprocating + rod terms add ≈0.02 |
| damper / crank hub | ~5 kg | 0.09 | **0.04** | [EST] |
| flexplate or light flywheel | 3-7 kg | 0.13 | **0.03-0.06** | [PUB] a McLeod 560300 aluminium SBC/BBC flywheel is **15 lb**; monster trucks run a converter, so usually a flexplate (lighter) |
| 8-71 / 10-71 blower rotors + drive | 15.4 kg rotor set | 0.05 | **0.05-0.09** (rotor J × drive ratio² 1.0-1.5² = ×1-2.25) | [PUB] The Blower Shop 8-71 race blower **85 lb**; CP Performance 10-71 billet rotor set **34 lb** |
| converter pump + front cover | 10-12 kg | 0.12 | **0.14-0.17** | [PUB]/[EST] Neal Chance billet converters are "up to 20 lb lighter than steel bolt-together converters"; the pump and cover rotate with the crank even when the turbine is stalled |
| **total** | | | **J ≈ 0.45-0.61** | [DER] |

Cross-checks on the same arithmetic:

* The only measured engine inertia found is for a 1.4 L diesel: **0.170 kg·m²** (Mrdja et al.,
  "A Method for Quick Estimation of Engine Moment Inertia", *Thermal Science* 2017, measured
  values table). Scaled to 8.8 L with blown-big-block parts, 0.45-0.6 is consistent.
* A motorsport forum rule of thumb puts "the crank/conrods/referred inertia of the pistons" at
  **~0.3 kg·m²** for a car engine (Autosport technical forum, drivetrain inertia thread) — for a
  4.5 in-bore big block, plus blower and converter, 0.5 is the right neighbourhood.

### 1.4 What that implies — the pickup-speed scale

`dω/dt = T/J`, with this game's own 1,600 N·m (1,180 lb-ft) as the blown-540 crank torque:

| J (kg·m²) | rpm/s at the 0.945 idle torque fraction | avg to the limiter (0.92) | 1,200 → 7,600 rpm |
|---|---|---|---|
| 0.35 | 41,300 | 40,200 | **0.16 s** |
| **0.45** | **32,100** | **31,200** | **0.21 s** |
| **0.50** | **28,900** | **28,100** | **0.23 s** |
| 0.55 | 26,300 | 25,600 | 0.25 s |
| 0.61 | 23,700 | 23,000 | 0.28 s |
| **0.90 (the game today)** | **16,043** (measured 15,624) | 14,700 (measured) | **0.43 s (measured 0.433)** |

That last row is the whole problem in one line: the game's crank is a 0.90 kg·m² flywheel, and
its measured free-rev (15,624 rpm/s; `TRUCK.fMaxTorque · curve / ENGINE_INERTIA · 9.5493 =
16,043`) matches the theoretical value, so the model is doing exactly what the constant says.

**Pickup speed of real engines — the published scale** (this is the comparison the target row
sits in):

| engine | pickup speed | time | source |
|---|---|---|---|
| McLaren F1, BMW S70/2 6.1 L V12 | ~10,000 rpm/s | — | [PUB] The Drive, Aug 11 2020 |
| Lexus LFA, Yamaha 4.8 L V10 | **15,000 rpm/s** | idle → 9,000 in **0.6 s** | [PUB] Road & Track, Dec 2 2021; CarBuzz, Nov 23 2021 |
| GMA T.50, Cosworth 3.9 L V12, 654 hp, 344 lb-ft | **28,400 rpm/s** | idle → 12,100 in **0.3 s** | [PUB] The Drive, Aug 11 2020 |
| Koenigsegg Jesko, 5.0 L twin-turbo V8, ~1,280-1,600 hp | **31,700 rpm/s average, peaks 46,000 rpm/s under load** | idle → 7,800 (neutral redline) in **213 ms** | [PUB] CarBuzz, Nov 23 2021; Road & Track, Dec 2 2021 |
| **this game, blown 540 as modelled today** | **15,600 rpm/s** | 1,200 → limiter in 0.433 s | measured, §2.3 |

Implied J for those engines, from the same `T/J` (this is the sanity check on §1.3):
`0.306` (LFA), `0.157` (T.50, "virtually no flywheel", titanium triple-plate clutch),
`0.449` (Jesko average) / `0.309` (Jesko at its 46,000 rpm/s peak) — Road & Track notes the
Jesko's "Lightspeed" gearbox uses the clutches to force the engine up in rpm. [DER]

Read that table again for what it says about the game: **at 1,600 N·m the game is already at the
LFA's pickup speed and 3.4× the T.50's torque, while carrying 6× the T.50's inertia.** A blown
540 does not belong next to an LFA; it belongs at or above the T.50/Jesko band.

**Loaded comparison (dyno sweeps).** A dynamometer sweep — the engine under load, accelerating
the absorber — is deliberately run at **300-500 rpm/s** ("accelerating a motor at 300 rpm per
second is common in the industry": MotorTrend, "How Dynos Work", Oct 2007; "300 rpm/second is
common": Hot Rod, "How to Read a Dyno Sheet"; "moderate acceleration rates, like 300-500 engine
RPM per [second]": Performance Trends FAQ). That is the opposite end of the scale: **an engine
accelerating its own crank does ~100× the rpm/s of an engine accelerating a dyno.** Both numbers
are in the target table because the game has both states.

**Top Fuel, for the top of the scale.** "When Millican stomps on the loud pedal, the engine goes
to 8,400 rpm and flow will shoot to 63 gpm within .3 second" — Hot Rod, "How 11,000-HP Top Fuel
Hemi Engines Continue To Redefine Extreme", Feb 10 2025. [PUB, quoted from the article's search
summary; the page body served to the extractor did not include the sentence]. Fuel flow, not
rpm, is the nitro engine's limit, so that 0.3 s is a floor, not a measurement of pickup speed.

### 1.5 The rev-DOWN — what the physics actually allows

Closed throttle, driveline open: `T_load =` pumping losses + ring/bearing friction + whatever the
blower is still being turned against. Estimate for a 9 L methanol engine at 7,000 rpm:

* blower drive: a Roots unit being spun at 7,000 rpm behind an overdrive absorbs on the order of
  150-300 hp-equivalent, i.e. **~200-300 N·m at the crank** — [EST] for a monster-truck 8-71, and
  the range is carried through the table below. (Anchors: an 8-71 race blower weighs 85 lb, source
  15; a Top Fuel blower is commonly claimed to eat "over 800 hp" of an 11,000 hp engine — Reddit
  r/cars discussion, [UNVERIFIED]; the monster-truck unit sits far below that.)
* pumping against closed butterflies: `ΔP · V_d / 2` per crank revolution ≈ 80 kPa × 8.85 L / 2
  ≈ 354 J/rev → **~56 N·m** at 7,000 rpm — [DER];
* friction: ~20-30 N·m — [EST].

So `T_brake ≈ 150-300 N·m` at 7,000 rpm, roughly proportional to ω (both pumping and blower drag
scale with speed), i.e. an **exponential decay with k = c/J**:

| T_brake @ 7,000 rpm | c (N·m per rad/s) | k at J = 0.45 | 7,600 → 1,200 would take |
|---|---|---|---|
| 150 N·m | 0.205 | 0.45 /s | **4.1 s** |
| 280 N·m | 0.382 | 0.85 /s | **2.2 s** |

[DER] That is the physical floor, and it is *slow* — real cars match: "with the clutch in it
takes almost a second to return to idle from 6k" (Bimmerforums, slow-to-drop-revs thread);
"after blipping the throttle, it takes around two secs to return to idle" (Triumph forum, Dec
2022); rev-hang is a *separate*, ECU-caused complaint (revhang.altervista.org).

**Therefore: the game's rev-down is already 5-15× faster than a real blown engine's** (7.5 /s vs
0.45-0.85 /s derived). What a real blip sounds like as it falls is: a fast first slice (the
engine dumps 30-40 % of its rpm in the first 0.2 s because the braking torque is proportional to
speed), then a long tail into idle, interrupted by the idle governor catching it — not a snap all
the way to idle. The game's exponential at 7.5 /s reproduces exactly that shape, faster.

### 1.6 The limiter

Real limiters are a hard cut with hysteresis: "cuts every cylinder at the limit, then waits for
rpm to drop by the hysteresis amount before firing again … simple and firm, but it bounces off
the limit" (Haltech aux RPM limiter, tunedbyshawn knowledge base, updated Sep 2026); "hard-cut
limiters activate at the set rpm and 'bounce' off of it if throttle is applied" (Wikipedia, Rev
limiter). A blip that climbs past the limit therefore reads as a **sawtooth**: cut → the crank
falls on its own braking torque → fuel returns at the hysteresis point → it climbs again. The
frequency is set by the cut time plus the recovery, and it is typically a handful of Hz — the
game's 4.6 Hz sawtooth (below) is in the right shape. What a blipper hears as "instant" is the
*arrival* at the limiter, not the bounce.

### 1.7 How long a real blip is

ECU blip tables — the closest thing to a published blip duration — are expressed in milliseconds:
"A value of 250 means a 250 ms blip" (Haltech Nexus *Throttle Blip Duration*, updated Sep 2026);
MaxxECU's throttle blip is a "blip time table" in seconds plus a throttle target, with a rev-match
limiter active during the blip (MaxxECU docs, *Throttle blip*). [PUB] So a **real blip is
100-300 ms of throttle**, and the audible event — up to peak, back to idle — is over inside
**~0.5-0.8 s**.

---

## TARGET TABLE (what the game should hit)

Two kinds of target are given: the **physical** figure (what the real engine does) and the
**game** figure (what the sim should produce so the gesture reads correctly). Where they differ,
the reason is stated.

| # | quantity | physical target | **game target** | why |
|---|---|---|---|---|
| T1 | unloaded pickup speed (idle → limiter) | 25,000-40,000 rpm/s, 0.16-0.28 s [DER §1.4, PUB scale §1.4] | **≈29,000 rpm/s → 0.23 s** (`ENGINE_INERTIA 0.50`, 1,600 N·m, idle torque fraction 0.945) | it must sit in the T.50/Jesko band, not the LFA's |
| T2 | rise rate, first 100 ms | torque-limited, ~29,000 rpm/s | **27,000-29,000 rpm/s** (measured now: 15,600) | same constant |
| T3 | rev-down time constant (throttle zero, driveline open) | 1.0-2.2 s (k 0.45-0.85 /s) [DER §1.5] | **0.13 s (k 7.5 /s) — KEEP** | already 5-15× faster than physical; a slow exponential tail is real, and slowing it further is the wrong direction |
| T4 | limiter → within 100 rpm of idle | — | **0.45-0.55 s** (measured 0.53) | keep |
| T5 | **finger up → the crank starts falling** | ≤ 0.05 s | **≤ 0.08 s** (measured 0.20-0.45 s) | the pedal filter is the bottleneck, not the engine |
| T6 | engine throttle command at 100 ms into a full-throttle press | ~1.0 (a real linkage opens in 50-100 ms) | **≥ 0.9** (measured 0.37 pedal / 0.49 with lead at 100 ms) | `THROTTLE_RATE` |
| T7 | engine throttle from a **120 ms stab** | ~1.0 at the end of the stab | **≥ 0.8** (measured 0.204 — 20 %) | `LAUNCH_RAMP_TIME` + `THROTTLE_RATE` |
| T8 | whole blip (120 ms stab): peak | flash to the stall 3,400 in gear, or the limiter in neutral | **≥ 3,400 in gear / ≥ 6,500 in neutral** (measured 2,138 in gear) | same two constants |
| T9 | whole blip duration, 300 ms press (down → back at idle) | 0.5-0.8 s | **≤ 1.0 s** (measured: 1.87 s in AUTO, 1.18 s in manual neutral) | T5 + T6 |
| T10 | in-gear rise, 20 mph 1st (converter coupled) | converter flash to the stall then coupled | **unchanged: limiter at ≤ 0.30 s** (measured 0.283) | already right |
| T11 | in-gear rise, 40 mph 2nd (coupled) | driveline-bound, ~1,000-1,500 rpm/s | **unchanged (measured 1,190 rpm/s)** | it is the truck's acceleration, not a bug |
| T12 | in-gear fall on a lift (20 mph 1st / 40 mph 2nd) | crank falls to the converter's coupling rpm | **unchanged: ~0.5 s to 2,500 rpm (measured 0.51 / 0.76)** | the loose-converter block is right |
| T13 | limiter bounce | hard cut + hysteresis, a few Hz | **6-9 Hz, amplitude ≤ 1,200 rpm** (measured 4.6 Hz / 1,090 rpm) | falls out of T1 for free; see §3.5 for the damage side |

---

## Part 2 — the game as it is

### 2.1 Where the model lives

`src/truck.ts`:

| constant | line | value | what it does |
|---|---|---|---|
| `TRUCK.fMaxTorque` | 203 | 1600 N·m | crank torque at 100 % |
| `TRUCK.idleRPM` / `maxRPM` | 204-205 | 1200 / 7600 | also Jolt's `mMinRPM` / `mMaxRPM` (the idle is a hard clamp) |
| `THROTTLE_LEAD` | 301 | 5 | `cmd = pedal + (5/120)·d(pedal)/dt` while the pedal rises |
| `ENGINE_INERTIA` | 369 | 0.90 kg·m² | **the free-rev rate**: `dω/dt = T/J` |
| `ENGINE_ANGULAR_DAMPING` | 370 | 0.35 /s | always-on parasitic drag (Jolt's damping) |
| `ENGINE_OVERRUN` | 371 | 1.25 /s | closed-throttle spin-down with the driveline open (limiter cuts, neutral) |
| `CONVERTER_LIFT_RPM` | 419 | 2500 rpm | the rpm a lift falls to while the wheels turn faster |
| `CONVERTER_DECAY` | 420 | 7.5 /s | **the rev-down** (also used in neutral, where the target is idle) |
| `CONVERTER_STALL_RPM` | 514 | 3400 rpm | flash stall at WOT; `CONVERTER_CAPACITY` (line 643) self-derives from it |
| `LIMITER_CUT_TIME` / `LIMITER_HYSTERESIS` | 583-584 | 0.10 s / 40 rpm | fuel-cut sawtooth |
| crank ODE | 4615 | — | `nextRpm = rpm + (T_engine − T_pump)·9.5493·dt / ENGINE_INERTIA` — in gear, on throttle |
| lifted branch | 4551 | — | `target + (rpm − target)·exp(−7.5·dt)` |
| overrun branch | 4652 | — | `rpm − 1.25·rpm·dt` while the driveline is open and `cmd < 0.02` |
| limiter | 4454-4461 | — | arms at `maxRPM − 40`, cuts `cmd` for 0.10 s |

`src/inputs.ts` (the pedal): `THROTTLE_RATE` 4.6 /s (line 28), `THROTTLE_RELEASE_RATE` 8.0 /s
(line 30), the filter itself at 297-299: `throttle += (forward − throttle)·min(1, dt·rate)`.
`src/main.ts` (live path only): `LAUNCH_RAMP_TIME 0.25 s` (line 309) with
`LAUNCH_STANDSTILL_SPEED 0.6 m/s` (310), applied in `assistedForward()` (2695-2712) — from a
standstill, `fwd *= min(1, launchT / 0.25)`.

Audio chain: `__MJ.state()`/telemetry `rpm` is `engine.GetCurrentRPM()` (truck.ts:4143) →
`audio.update(tel.rpm, …)` once per frame (main.ts:3698) → `this.pRpm.value = r`
(`src/audioEngine.ts:444-452`) → worklet param `rpm` declared `automationRate: 'k-rate'`
(`public/audio/engine-worklet.js:305`), read once per 128-sample block at line 634. There is
**no rpm filter anywhere in that chain**: total lag is one frame (16.7 ms) plus one render quantum
(~2.7 ms at 48 kHz). The only smoothing is in the recording-texture layer
(`src/audioSamples.ts`: `const TC = 0.04`, line 61 — a 40 ms `setTargetAtTime` on the crossfade
gains and playback rates, which is a layer under the synth, not the pitch reference).
`WORKLET_REV = 8` (`src/audioEngine.ts:480`).

### 2.2 How it was measured

Probe scripts and raw traces: `C:\Users\Leon\AppData\Local\hermes\cache\scratch\mj\engine-response\`
(`harness1..4.js`, `res1..res4.json`, `res5_live.json`, `res6_live_stab120.json`,
`res7_live_neutral300.json`, summary in `probe-metrics.json`).

* **Physics-only**: `__MJ.stepSim(1, input)` one 1/120 s step at a time, `telemetry()` read every
  step (`rpm`, `speedMph`, `gear`, `limiterCut`, `GetCurrentRatio()`). `stepSim` bypasses
  `inputs.ts` entirely, so the pedal arrives as a **step**: these traces isolate the engine,
  converter, limiter and idle governor.
* **The unloaded free-rev needs the manual gearbox.** In the automatic box, a standstill blip
  grabs 1st (Jolt's box downshifts into 1st as soon as the pedal is down and the box is in
  neutral) and the converter then loads the crank — see §2.3. Manual + neutral (synthetic
  `keydown` `g` then `n`: `src/shift.ts` writes `transmission.Set(0, …)`, ratio 0) is the only
  state where the crank is genuinely free, and it is reachable by the player (keys `G`, `N`).
* **Live path**: an event started with `__MJ.startEvent(['YOU'], true)`, then real synthetic
  `keydown`/`keyup` on `w` at page-clock timestamps with a rAF sampler recording
  `__MJ.state()` every frame (60 Hz). The page was muted (`localStorage['mj-mute-v1']='1'`) and
  the audio graph was never unlocked.

### 2.3 Measured — target vs now

Every "now" number is a measurement on HEAD `dcb6790` in the working tree of this session.
(That tree carried another agent's in-flight edits to `src/truck.ts` / `tuning.ts` / `tuningUi.ts`;
`git diff` over `src/truck.ts` touches none of `ENGINE_INERTIA`, `ENGINE_OVERRUN`,
`ENGINE_ANGULAR_DAMPING`, `CONVERTER_*`, `THROTTLE_LEAD`, `LIMITER_*`, `fMaxTorque`, `idleRPM`,
`maxRPM`, `impellerRpm`, `torqueFraction`, `pumpTorque`, `limiterCut` or `prevPedal`, so the
engine path measured here is HEAD's. The engine's own settings were also read back from the
live Jolt handle: `mMaxTorque 1600, mMinRPM 1200, mMaxRPM 7600, mInertia 0.90,
mAngularDamping 0.35`.)

| # | quantity | **now** | target | delta | reason |
|---|---|---|---|---|---|
| T1 | unloaded idle → limiter (manual neutral, stepSim) | **0.433 s** | 0.23 s | **1.9× too slow** | `ENGINE_INERTIA 0.90` |
| T2 | unloaded rise rate, first 50/100/200/300 ms | **15,624 / 15,631 / 15,691 / 15,532 rpm/s** | ~28,000 | **1.8× low** | same; the measured rate equals `1600·0.945/0.90·9.5493 = 16,043` so the ODE is exactly torque/J |
| T3 | rev-down time constant, driveline open | **7.5 /s (τ 0.133 s)** | keep | ok | `CONVERTER_DECAY`; already faster than physical |
| T4 | limiter-held → within 100 rpm of idle | **0.533 s**; 1,201 rpm at 1.11 s (blip peak) / 0.93 s (from the held limiter) | 0.45-0.55 s | ok | exponential tail |
| T5 | finger up → rpm starts falling (live, manual neutral, 300 ms press) | **peak 199 ms AFTER keyup** (peak 7,584 at 799 ms, keyup at 600 ms); rpm still rising at +0.2 s (7,427) | ≤ 80 ms | **2.5× too slow** | `THROTTLE_RELEASE_RATE 8.0 /s` → the pedal takes 0.45 s to reach the 0.02 deadzone (analytic: `ln(0.749/0.02)/8 = 0.453 s`) |
| T6 | engine throttle 100 ms into a press (analytic, inputs.ts law) | **pedal 0.369, cmd 0.490** (0.205 / 0.358 at 50 ms; 0.601 / 0.678 at 200 ms) | ≥ 0.9 | **2× too slow** | `THROTTLE_RATE 4.6 /s` (τ 0.22 s) |
| T7 | **120 ms stab** — throttle commanded at the end of the stab | **0.204** (pedal 0.424 × launch ramp 0.48) | ≥ 0.8 | **4× too low** | `LAUNCH_RAMP_TIME 0.25 s` × `THROTTLE_RATE` |
| T8 | 120 ms stab, live, AUTO from a standstill | **peak 2,138 rpm** (rises 147 ms after the keyup, back under 1,300 rpm 0.51 s later) | ≥ 3,400 (stall flash) | **1.6× low** | T7 |
| T8b | 300 ms press, live, AUTO from a standstill | **peak 4,560 rpm**, 246 ms after keyup, **1.87 s** total | realistic for a truck left in gear (it flashes to the stall) but the gesture should be ~0.8 s | — | 1st is engaged by the box, the converter loads the crank: physics-only flash is 1,200 → 3,615 in 0.29 s (measured, `blip` in res1) |
| T8c | 300 ms press, live, **manual neutral** | **peak 7,584 rpm**, 199 ms after keyup, **1.18 s** total, avg 14,744 rpm/s | peak ≈ limiter in ~0.23 s, gesture ≤ 0.8 s | **rise 1.8× slow; tail 2× long** | T1 + T5 |
| T9 | 40 mph 2nd, physical blip (stepSim) | **+347 rpm in 0.3 s = 1,190 rpm/s** | unchanged | ok | driveline-bound |
| T10 | 20 mph 1st, physical blip (stepSim) | **6,002 → 7,562 rpm, limiter cut at 0.283 s**; avg 4,602 rpm/s; fall first 50 ms −27,854 rpm/s, to 2,600 in 0.51 s | unchanged | ok | converter flash + lift |
| T11 | flat-lane 20 mph 1st / 40 mph 2nd steady rpm | 6,002 / 5,268 rpm (wheel-derived 4,048 / 4,448 → 17-18 % slip) | — | — | converter on throttle |
| T12 | limiter bounce, neutral, WOT held 5 s | **4.60 Hz**, period **0.204 s**, **6,510 ↔ 7,600 rpm** (1,090 rpm), 23 cuts | 6-9 Hz | will move on its own with T1 | 0.10 s cut + 0.10 s recovery |
| T13 | idle | **exactly 1,200 rpm**, min = max over 0.5 s | — | — | Jolt's `mMinRPM` clamp, not a governor |
| T14 | audio rpm lag | **≤ 1 frame + 2.7 ms, no filter**; texture layer TC 0.04 s | — | **not a bottleneck** | §2.1 |
| T15 | engine settings actually in the box | `mMaxTorque 1600, mMinRPM 1200, mMaxRPM 7600, mInertia 0.90, mAngularDamping 0.35` | — | — | read from `controller.GetEngine()` |

Traces that carry the argument (rpm, 1/120 s steps unless noted):

* Neutral free-rev: `1200, 1333.7, 1463.6, 1593.4, 1722.8, …` → 3,615 at 0.29 s, 5,860 at 0.30 s,
  limiter armed at step 52 (0.433 s).
* Neutral rev-down after the blip: `5460, 5201.9, 4959.4, 4731.6, 4517.7, 4316.7, 4127.8, …` —
  every step is `exp(−7.5/120)`, i.e. exactly `CONVERTER_DECAY`. 1,300 rpm at 0.51 s, 1,201 at
  1.11 s.
* AUTO standstill blip: `1200, 1316.1, 1428.7, …` with gear **1** from the first step — 1,200 →
  3,615 in 0.29 s (8,280 rpm/s average, 12,822 rpm/s in the first 50 ms, falling as the pump's
  `C·ω²` takes over: equilibrium is the 3,400 stall).
* Live manual-neutral pit rev: `… 366 ms 1295 → 416 1843 → 466 2621 → 517 3416 → 566 4199 →
  616 4969 → 666 5725 → 716 6464 → 766 7163 → 799 7584 (peak, limiter) → 866 6975 → 1016 6656 →
  1066 5448 → 1166 3207 → 1316 1852 → 1549 1300`.

### 2.4 The bottleneck, ranked

1. **The pedal filter (`THROTTLE_RATE 4.6 /s`, `THROTTLE_RELEASE_RATE 8.0 /s`, the 0.02
   deadzone).** It costs 2× on the rise and 2.5× on the release, and it is a *perceptual*
   double-hit: the engine keeps being *driven* for 0.2-0.45 s after the finger lifts, so the
   "down" never starts when the player expects it. `THROTTLE_LEAD 5` only compensates the rise,
   and only partially (cmd 0.49 vs pedal 0.37 at 100 ms).
2. **`LAUNCH_RAMP_TIME 0.25 s` from a standstill (live path only).** A 120 ms stab commands 20 %
   throttle because the ramp is still at 0.48 when the stab ends. This is the whole
   "it doesn't blip" complaint at a standstill, and it is invisible to `stepSim` probes.
3. **`ENGINE_INERTIA 0.90`.** Genuinely ~1.8× too heavy for a blown 540: the free-rev is at the
   LFA's pickup speed. This is the "up" half of the request and the one number that moves the
   physics rather than the input.
4. **The automatic box grabbing 1st at a standstill.** Not a bug — a truck left in gear flashes
   to the stall — but it means the default standstill blip peaks at the stall (3,400-4,600 rpm),
   not at the limiter. The limiter blip the user is listening for in Monster Jam footage is a
   *neutral* rev (in this game: `G` then `N`), or a rev in the air.
5. **The limiter, the idle governor, the converter and the audio are NOT bottlenecks.** 4.6 Hz /
   1,090 rpm is a believable hard-cut sawtooth and it moves to ~6.3 Hz for free when the inertia
   drops; the idle is a hard 1,200 clamp so there is no governor lag at all; the converter's
   numbers (stall 3,400, TR 2.0, `C0` 0.01263, lift 2,500) produce the right in-gear behaviour;
   the audio reads rpm with no filter.

---

## Part 3 — implementation plan

Nothing here was applied. Ordered by measured effect, smallest risk first. All of it is in two
constants blocks plus two constants in other files; no model shape has to change to hit T1-T9.

### 3.1 `ENGINE_INERTIA 0.90 → 0.50` (src/truck.ts:369)

`kg m² — crank + blower + converter pump`. At 1,600 N·m this gives 28,900 rpm/s at the idle
torque fraction and **0.23 s** idle → limiter (target T1/T2). Derived J for the real assembly is
0.45-0.61 (§1.3), so 0.50 is mid-range: pick 0.45 if the blip should match the T.50 (0.21 s),
0.55 if the 0-28 launch needs the flywheel.

* **What it touches**: `dω/dt` in the converter ODE (line 4615) *and* Jolt's own free-rev in
  neutral (Jolt integrates `T/mInertia` and we only read it back). Both scale as 1/J, so both
  hit T1/T2.
* **What must be re-measured after** (the constant is dual-use — its comment records that at
  0.22 the driveline spun the wheels to the limiter while the truck was at 4 mph and the truck
  could not put torque into the ground; that was the *clutch-locked* model, but the launch must
  still be re-checked): 0-28 mph (now 1.91-1.96 s), 0-45 (3.68-3.73 s), 5 s speed (54.7-55.0
  mph), the 1→2 shift (34.9-35.2 mph), limiter hits per launch (now 3), and the limiter clip
  through the 20-32 mph band (now 5,870-7,600 rpm sawing, 3 clips per launch). If the launch goes
  away, put the flywheel back into a *separate* constant instead of raising `ENGINE_INERTIA` —
  see 3.4.
* **Do not** scale `ENGINE_OVERRUN` or `CONVERTER_DECAY` with J. They are written as **rates**
  (1/s), not torques, so halving J leaves the rev-down and the limiter cut amplitude exactly
  where they are. That is what we want (T3/T4): the fall is already faster than physical, and it
  keeps the limiter saw at 1,090 rpm.

### 3.2 The pedal: `THROTTLE_RATE 4.6 → 12`, `THROTTLE_RELEASE_RATE 8.0 → 25`, `THROTTLE_LEAD 5 → 2` (src/inputs.ts:28/30, src/truck.ts:301)

* Rise τ 0.22 s → **0.083 s**: throttle 0.70 at 100 ms (T6). Release τ 0.125 s → **0.04 s**:
  from a 300 ms press the pedal is inside the 0.02 deadzone **0.11 s** after the key (was
  0.45 s) — the crank starts falling ~3-5 frames after the finger lifts (T5).
* `THROTTLE_LEAD` must come down with them: the lead is `(LEAD/120)·d(pedal)/dt`, so at
  `THROTTLE_RATE 12` a 0.3 pedal press would be led by `(5/120)·12·0.7 = 0.35` → `cmd 0.65` from
  a 30 % pedal. At `LEAD 2` the same press leads by 0.14 (the same margin the comment says 5
  gives today). If the lead is left at 5, part-throttle driving becomes full throttle — check
  the part-throttle numbers the comment quotes (10 mph 2nd: 30 % → ~1,980 rpm, 60 % → 2,710,
  80 % → 3,160 rpm) after the change.
* Keep a ramp at all (don't go to a step): the keyboard is digital and a step pedal is what
  `THROTTLE_LEAD 25` once was, which "put the engine on the limiter the instant the pedal was
  touched" — with J 0.50 and a converter flash that is now the *desired* behaviour, but a
  10-80 ms ramp keeps keyboard chatter and the tuning panel's part-throttle tests sane.

### 3.3 `LAUNCH_RAMP_TIME 0.25 → 0.08` (src/main.ts:309)

A 120 ms stab then reaches `k = 0.94` at the end of the stab instead of 0.48 → throttle commanded
0.204 → **0.40**; combined with 3.2, `pedal(120 ms) = 0.76`, so a 120 ms stab commands ~0.71
throttle (T7/T8). The ramp still does its job (it exists for tyre hook-up on a standing start,
`main.ts:2695-2712`), just over 5 frames instead of 15.

* **Risk**: the ramp is the launch-traction assist. Re-measure 0-28 / 0-45 with it at 0.08: if
  the tyres light up, either split it (see 3.4) or use 0.12.
* **Alternative if the launch must stay**: gate the ramp on *launch intent* rather than on being
  stationary — e.g. hold the ramp while `game.phase === 'running'` and the driver's pedal has
  been down for more than 0.12 s (i.e. ramp only a *held* press, and release the ramp instantly
  when the pedal comes up; that is already what `assist.launchDone` does on release, but the
  already-applied ramp on the first 0.12 s cannot be undone). The clean version is to make the
  ramp a *pedal-rate limiter on the drive torque* only, not on the engine throttle — that is the
  one option that costs code, so prefer the constant change first.

### 3.4 Optional, only if §3.1 hurts the launch: split the inertia

Give the crank two roles explicitly, both in `src/truck.ts`:

* `ENGINE_INERTIA` (0.50) — the **free-rev / converter ODE** inertia, i.e. everything the engine
  spins up on its own (crank, blower, damper, converter pump).
* `FLYWHEEL_INERTIA` (the discarded 0.40) — added only to the *coupling* terms (the
  `mClutchStrength` slip and the `CONVERTER_DRAG_TORQUE` path) where the flywheel's real job is to
  stop the driveline flinging the crank around. Same physics, two knobs, no cross-talk.

This is what the note at line 329-334 was really describing; write it as such in the comment.

### 3.5 Limiter + damage: one calibration to move

`LIMITER_CUT_TIME` (0.10 s) and `LIMITER_HYSTERESIS` (40 rpm) stay. The cut's spin-down is
`ENGINE_OVERRUN 1.25 /s` + Jolt damping 0.35 /s = 1.55 /s effective, which is what gives the
measured 1,090 rpm amplitude — **a rate, so it does not change with J** (T12 stays 1,090 rpm).
The *recovery* halves with the inertia (6,510 → 7,560 takes ~0.06 s instead of ~0.10 s), so the
bounce goes **4.6 Hz → ~6.3 Hz** on its own — inside the 6-9 Hz target.

**The consequence that must not be missed**: `src/damage.ts:714-716` counts a limiter *hit* on
every rising edge of `limiterCut` and charges `hitWear: 0.0014` per hit, calibrated at
"7 hits + 1 s of over-rev per 2 s of pinned throttle" (damage.ts:119). A 4.6 → 6.3 Hz bounce is
**1.37× the hits per second of limiter**. Either

* scale `hitWear` by the frequency ratio (0.0014 → **0.0010**), or
* lengthen `LIMITER_CUT_TIME` to **0.16 s** so the period stays ~0.20 s (4.9 Hz) — but that
  deepens the saw to ~1,800 rpm, which is less like a real limiter.

Recommend the first (a 3-character change in damage.ts, and it keeps the saw at 1,090 rpm). The
alternative — leaving both alone — makes every pinned-throttle second cost 37 % more engine
wear, which is a silent balance change.

### 3.6 What has to stay exactly as it is

* **The converter.** `CONVERTER_STALL_RPM 3400`, `TR 2.0`, `COUPLE 0.90`, `C0` self-derived from
  the stall (line 643), `CONVERTER_LIFT_RPM 2500`, `CONVERTER_DECAY 7.5`,
  `CONVERTER_DRAG_TORQUE 500` / `CONVERTER_DRAG_WHEEL 10000`, `CONVERTER_COAST_TORQUE 5`,
  `CONVERTER_RISE 12`. The measured in-gear numbers (T10/T11) are already the target; the loose
  converter is the mechanism the whole "revs move freely when you lift" request rests on.
* **The torque curve and 1,600 N·m.** The curve's idle fraction 0.945 and its 0.86 at the limiter
  are what make "0.23 s" come out; changing either changes the target.
* **The limiter's fuel-cut mechanism** (not a pin) and `LIMITER_HYSTERESIS 40`.
* **The road-speed shift schedule** (`UP_1_2_MPH 35`, `DOWN_2_1_MPH 20`, `DOWN_1_N_MPH 3`) and the
  per-step rewrite of `mShiftUpRPM` / `mShiftDownRPM`, which exist because the flash rpm is not
  the road speed.
* **`ENGINE_OVERRUN` / `CONVERTER_DECAY` as rates** — do not convert them to torques "for
  physicality"; that would speed the rev-down 2× with the inertia change and take the limiter
  saw to ~2,000 rpm.
* **The audio chain** — nothing to change. rpm reaches the worklet unfiltered; `WORKLET_REV` only
  needs bumping if `public/audio/engine-worklet.js` itself is edited (it is not part of this).

### 3.7 Verification — the blip probe with numbers

Re-run the same probes; a pass is:

| check | how | pass |
|---|---|---|
| V1 unloaded pickup | manual (`G`) + neutral (`N`), `stepSim(1,{forward:1})` 60 steps at 120 Hz from idle, `telemetry().rpm` | **≥ 27,000 rpm/s in the first 50 ms**; limiter armed at **≤ 0.26 s** |
| V2 rev-down unchanged | then `stepSim(1,{})` 200 steps | per-step ratio still `exp(−7.5/120)`; within 100 rpm of idle in 0.45-0.55 s; 1,201 rpm at ~1.1 s |
| V3 limiter bounce | WOT held 5 s in neutral | **6-9 Hz**, amplitude ≤ 1,200 rpm, ≥ 25 cuts |
| V4 live stab | live loop, standstill, 120 ms `w` keydown/keyup, rAF sampler | peak **≥ 3,400 rpm**; peak no more than **~60 ms after the keyup**; back under 1,300 rpm within 0.7 s |
| V5 live 300 ms press in manual neutral | as §2.2 | peak ≈ limiter (**7,400-7,600**) inside 0.35 s of the keydown; total gesture **≤ 1.0 s** |
| V6 in-gear unchanged | AUTO, WOT to 20 mph in 1st, 0.3 s blip; same at 40 mph in 2nd | 20 mph: limiter cut at 0.28-0.30 s, fall to 2,600 rpm in ~0.5 s; 40 mph: **+350 rpm in 0.3 s** (1,100-1,300 rpm/s) |
| V7 launch regression | flat lane, 120 Hz, live input path, 4 launches | 0-28 **1.9-2.0 s**, 0-45 **3.6-3.8 s**, 5 s **54-55 mph**, 1→2 at **34.9-35.5 mph**, 3 limiter clips per launch |
| V8 damage calibration | pin the throttle at the limiter for 2 s, read `__MJ.damage.state()` | hits per 2 s × `hitWear` matches the "7 hits + 1 s over-rev" budget (i.e. the wear per limiter-second is unchanged from HEAD) |
| V9 part throttle | 10 mph in 2nd, 30/60/80 % pedal via `forward = target/6` (the note in the skill's probe hygiene) | ~1,980 / 2,710 / 3,160 rpm — i.e. `THROTTLE_LEAD 2` did not turn part throttle into full throttle |
| V10 audio sanity | `__AUDIO__.debug()` after a blip | `worklet: 'ok'`; no new pops/limiter events from the shorter cut (the worklet's limiter is its own audio-clock model) |

---

## Sources (with dates)

Monster truck hardware
1. EngineBuilder Magazine, "Mash the Throttle: Monster Trucks Engines & How They're Breaking the
   Laws of Physics" (Feb 2020), https://www.enginebuildermag.com/2020/02/monster-jam-monster-trucks-and-their-engines/
   — 540 cid big-block Chevy blown alcohol, up to 1,500 hp, methanol 3 gal/min, 12,000 lb, 66 in
   tyres 645 lb each.
2. MotorTrend, "Anatomy of a Monster Truck" (issue 129-1302, Dec 2012),
   https://www.motortrend.com/features/129-1302-anatomy-of-a-monster-truck — Bigfoot 18: Ford
   572 ci, BDS 871 blower, 1,580 hp @ 8,500 rpm, 1,250 lb-ft @ 4,200 rpm, Abruzzi two-speed
   Powerglide, Neal Chance converter 3,500 rpm stall, 16.192:1 final.
3. whichcar.com.au, "Anatomy of a Monster Truck: the 1118kW beasts…" (date not printed on the
   page), https://www.whichcar.com.au/news/anatomy-of-a-monster-truck-the-1118kw-beasts-you-pilot-peering-through-the-firewall
   — 540 ci (8.8 L), 8/71 supercharger, 1,118 kW; Dan Evans: "you will hit the rev limiter
   immediately in first gear … our top speed is 120-130 km/h, but it is instantaneous"; 27-30
   hours per engine.
4. 2xmonstertrucks.com, "The Roar of the Beast: What Engines do Monster Trucks Use?" (updated
   May 2026) — 540-575 ci (8.8-9.4 L), 1,400-1,500 hp, ≥1,100 lb-ft, 6-71/8-71 Roots blower
   25-30 psi, "pushed to 8,000 RPM". Secondary/blog.
5. EngineLabs, "Celebrate 4/26 Hemi Day With Record-setting Monster Truck Engine" — Raminator's
   supercharged 565 ci Hemi. https://www.enginelabs.com/news/celebrate-426-hemi-day-with-record-setting-monster-truck-engine/
6. Autocar, "Dig this: We drive (and fly) mad 1300bhp JCB monster truck" — 8.8-litre (540 cu in)
   methanol drag motor, ~1,320 bhp.
7. vehiclecodex.com, "What engine do monster trucks use?" — 540 Chevy, 6-71/8-71 Roots,
   1,400-1,500 hp, ~1,100 lb-ft. Secondary.

Pickup speed / rotating inertia
8. Road & Track (Máté Petrány), "How Koenigsegg Built the Fastest-Revving Engine in Production
   Car History" (Dec 2, 2021) — defines "engine pickup speed" as the rate an *unloaded* engine
   gains rpm; LFA 9,000 rpm from idle in 0.6 s = 15,000 rpm/s; Jesko 31,700 rpm/s average, peaks
   46,000 rpm/s; GMA T.50 28,400 rpm/s, 0.3 s.
   https://www.roadandtrack.com/car-culture/a38412736/koenigsegg-jesko-v8-fastest-revving-engine/
9. The Drive (Máté Petrány), "How the Gordon Murray T.50's V12 Can Hit Its 12,100 RPM Redline In
   Just .3 Seconds" (Aug 11, 2020) — 12,100 rpm from idle in 0.3 s = 28,400 rpm/s; McLaren F1
   S70/2 ≈10,000 rpm/s; low-inertia triple-plate clutch "with virtually no flywheel to speak of";
   "with its clutch engaged, the T.50 comes with an equally rapid, nearly instantaneous decay".
   https://www.thedrive.com/news/35622/how-the-gma-t-50s-cosworth-v12-can-hit-its-12100-rpm-redline-in-just-3-seconds
10. CarBuzz (Sebastian Cenizo), "The Koenigsegg Jesko Has The World's Fastest Revving Production
    Engine" (Nov 23, 2021) — idle → 7,800 rpm (neutral redline) in 213 ms = 31,700 rpm/s average;
    peaks 46,000 rpm/s under load; in-gear redline 8,500.
    https://carbuzz.com/news/the-koenigsegg-jesko-has-the-worlds-fastest-revving-production-engine/
11. HotCars (Rahul Kapoor), "The World's Craziest V12 Engine Capable Of 28,400 Revs Per Second"
    (May 21, 2025) — the T.50 figure restated.
12. Mrdja et al., "A Method for Quick Estimation of Engine Moment Inertia", Thermal Science
    (2017), https://thermalscience.vinca.rs/pdfs/papers-2017/TSCI170915224M.pdf — measured
    moment of inertia 0.170 kg·m² for a 1.4 L PSA DV4TD diesel.
13. Autosport technical forum, "Drivetrain inertia" — "WAG is about 0.3 kg m^2 for the
    crank/conrods/referred inertia of the pistons".
    https://forums.autosport.com/topic/72996-drivetrain-inertia/

Component weights (for J)
14. SCAT Crankshafts, "Chevy 454 – 540 Forged Rotating Assembly 1-42375BI" — complete assembly
    112 lb, crank stroke 4.250 in, bore 4.5 in. https://www.scatcrankshafts.com/product/1-42375bi/
15. The Blower Shop, "Roots Style 8-71 Blower – Race – High-Helix Billet Rotors" — 85 lb.
    https://theblowershop.com/shop/superchargers/blowers/race/8-71-blower-race-high-helix-billet-rotors-retro-front-discharge-2027/
16. CP Performance, rotors and gears — "10-71 Billet Rotor Set H.A. (Alcohol) … Weight: 34 lbs".
    https://www.cpperformance.com/c-2446-rotors-and-gears.aspx
17. McLeod 560300 aluminium flywheel, SBC/BBC 153-tooth, 15 lb (retailer listing).
18. Neal Chance billet racing torque converters — "up to 20 lbs lighter than steel bolt together
    converters". https://www.paulslivaperformance.com/products/neal-chance-full-billet-racing-torque-converters

Dyno rated acceleration, limiter, blips
19. MotorTrend, "Learn About Dyno Testing — How Dynos Work" (0710ch, Oct 2007) — "accelerating a
    motor at 300 rpm per second is common in the industry".
20. Hot Rod, "How to Read a Dyno Sheet" — "300 rpm/second is common".
21. Performance Trends FAQ — "use moderate acceleration rates, like 300-500 engine RPM per
    [second]". https://www.performancetrends.com/faq.htm
22. Haltech / Tuned by Shawn knowledge base, "Aux RPM Limiter" (cut types; hard cut = cut every
    cylinder at the limit, then wait for the hysteresis drop — "bounces off the limit") and
    "Throttle Blip Duration" (updated Sep 2026) — "a value of 250 means a 250 ms blip".
    https://www.tunedbyshawn.com/pages/haltech-kb/auxiliary-rpm-limiter ,
    https://www.tunedbyshawn.com/pages/haltech-kb/throttle-blip-duration
23. MaxxECU documentation, "Throttle blip" — blip time table in seconds, throttle target,
    rev-match limiter during the blip. https://www.maxxecu.com/webhelp/settings-motorsport-throttle_blip.html
24. Wikipedia, "Rev limiter" — hard-cut limiters "bounce" off the limit.
25. Hot Rod, "How 11,000-HP Top Fuel Hemi Engines Continue To Redefine Extreme" (Feb 10, 2025) —
    "the engine goes to 8,400 rpm and flow will shoot to 63 gpm within .3 second" (quoted from the
    article's summary; the served page body did not contain the sentence — [UNVERIFIED] as
    presented here).
26. Engine Builder Magazine, "Top Fuel and Funny Car Engines" (Mar 30, 2023) — NHRA ignition
    limiter "starts to take some timing out" over 8,000 rpm; 4.500 in stroke / 4.187 in bore,
    496 cid.
27. Bimmerforums, "Slow to drop revs" — "with the clutch in it takes almost a second to return to
    idle from 6k"; The Triumph Forum, "Two Seconds To Return To Idle" (Dec 1, 2022) — anecdotal
    real-world rev-down times. [EST-grade evidence, used only to corroborate §1.5]

Game code referenced (read-only, HEAD `dcb6790`): `src/truck.ts` (§2.1 table for lines),
`src/inputs.ts:28,30,297-299`, `src/main.ts:309-310,2695-2712,2793,3698,5029-5049`,
`src/damage.ts:119,714-716`, `src/audioEngine.ts:444-452,480`,
`public/audio/engine-worklet.js:305,634`, `src/audioSamples.ts:61`, `src/shift.ts:58,132,174-180`.
