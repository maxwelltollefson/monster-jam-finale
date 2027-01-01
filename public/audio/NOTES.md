# Engine audio: research, camera mixes, and what was measured

> **WHAT IS IN THE SHIPPED FILES NOW (third multiplayer report).** The slow-gain leveller +
> de-boom EQ (`22eda07`) is still **REVERTED** — the player rejected the tone change. The
> **seam-only** 55 ms equal-power wrap crossfade (`ebb55af`'s bake, nothing else) is back in
> `band-low / band-mid / band-high / band-redline` as of this pass (`SAMPLE_REV` 4, `sw.js`
> `VERSION` v6) because it is the one bake that was measured tone-neutral and it is the only
> click the engine mix still had. `band-idle` is untouched (its loop point was already clean).
> Read §"The third 'the other player's engine' report" at the END of this file for the per-path
> click list, the attribution and the before/after numbers; the re-bake sections below stay as
> the record of what was tried and reverted.


This file is the working record for the **supercharger / engine level / camera-mode** pass on
`src/audio.ts`, `src/audioEngine.ts`, `src/audioSamples.ts` and `public/audio/engine-worklet.js`.
`CREDITS.md` holds provenance and licences (recordings, models, prior art); this file holds the
design reasoning and the numbers.

---

## 1. What good engine audio is, and what the open-source attempts do

### 1.1 The physics we are imitating

- **An engine is a pulse train, not an oscillator.** Combustion events are discrete, explosive
  pressure transients recurring at 10-133 Hz (600-8000 rpm on a four-stroke); the *harmonic*
  spectrum is a side effect of that periodicity. Doerfler & Wyse, *Physics-Informed Neural Engine
  Sound Modeling with Differentiable Pulse-Train Synthesis* (arXiv:2603.09391) builds the whole
  model from pulse shapes aligned to the firing pattern, propagated through recursive
  Karplus-Strong resonators standing in for the exhaust, and shows it beats a harmonic-plus-noise
  baseline by 21 % on harmonic reconstruction. That is the same shape this game's worklet uses:
  one synthesised pressure pulse per cylinder event at its real crank angle
  (`public/audio/engine-worklet.js`), then a pipe network.
- **The harshest one: the spectrum is engine orders plus noise.** Doerfler & Wyse,
  *Analysis-Driven Procedural Generation of an Engine Sound Dataset* (arXiv:2603.07584) frame
  engine sound as harmonic structure at **integer and half-integer multiples of crankshaft rpm**
  (half orders because a four-stroke fires every two revolutions) plus broadband noise. For a V8
  the firing line is `4 x rpm/60` = crank order 4, i.e. the 4th order. **This matters for
  measurement:** the supercharger mesh frequency (`0.4 x rpm`) is exactly **6 x the firing
  frequency** at every rpm, so it lands on the 6th firing harmonic — a band-energy "whine ratio"
  is contaminated by exhaust harmonics and cannot be trusted. The whine has to be isolated
  (render with and without it) to be measured.
- **Exhaust acoustics: absorptive for the top, reactive for the bottom.** Axces Acoustics,
  *Exhaust Silencers Explained* (axces.com/knowledge/exhaust-silencer-types-explained): absorptive
  elements (packing) dissipate broadband mid/high energy and are ineffective for deep firing tones
  (the packing would have to be impractically thick); reactive elements (chambers, resonators)
  reflect/tune the low-frequency tones. **The same split is the right model for a truck cabin** —
  a cab low-pass for the top end plus one or two resonant peaks for the bottom (see §3).
- **Gear mesh whine is a low-load, low-rpm problem.** Gear Solutions, *Optimizing Gear Macro and
  Microgeometry to Minimize Whine*: the audible whine on a crank gear train is "most noticeably
  at low idle; 700-1000 rpm while under low load". A roots/twin-screw blower is the same
  mechanism (helical rotor mesh) with the same character: **the whine is a load signal, not an
  rpm signal.** That is the basis for making it quieter at idle and light throttle and leaving it
  under load (§2).

### 1.2 The open-source implementations, and what is worth stealing

| source | what it does | what we took |
| --- | --- | --- |
| **rawcommit-dev/engine-sound-synth** (MIT, github.com/rawcommit-dev/engine-sound-synth) — the model this worklet is an independent re-implementation of | AudioClock firing-order pulses with per-cylinder header delays and bank detune; pulse = pitched body + short pressure front + negative tail; one waveguide (comb from pipe length/diameter) per bank; 4x oversampled tanh; one rpm knob driving a peaking EQ and the high-rpm scream; rev limiter; **and "the dirt around the tone"** | The pulse + comb structure was already here. **New:** the dirt list — alternator whine, injector ticking, timing-chain whir, fuel-pump hum, belt squeal, panel rattle, heat-shield ticks, driveline lash — is what makes an engine recognisable, and it is exactly what a cab hears and an exterior mic does not. The interior mechanical layer (§3) is built from it: valvetrain/timing-chain clatter, induction honk, driveline mesh, tyre grind. |
| **ange-yaghi/engine-sim** (MIT, github.com/ange-yaghi/engine-sim) | a real-time physical engine sim (pistons, valves, exhaust/suction nodes) that synthesises audio; user-facing trims for **convolution level, high-frequency gain, low/high-frequency noise**, simulation frequency | Confirms the mixer shape: a **separate convolution send** and an **HF gain** are the two knobs that read as "space" and "air" to a player. Both are now per-camera (`verbSend`, `shelfDb`). We keep the analytic pulse train instead of a rigid-body sim — the sim is far over this project's CPU budget on a phone. |
| **arXiv:2603.09391** (PTR, pulse-train-resonator) and **arXiv:2603.07584** (engine orders) | pulse train -> resonator bank; orders + noise; deceleration fuel cutoff as a first-class mode | Already implemented here as header/collector combs and the lift-off overrun crackle; the papers' framing is what the measurement in §2 and §4 leans on (whine = 6th order; isolate the blower by differencing). |
| **Audiokinetic / Wwise, "Engine Sound Modeling: From Sampling to Granular Synthesis"** (audiokinetic.com/en/blog/engine-sound-modeling-from-sampling-to-granular-synthesis-in-wwise) | two routes: pitched rpm loops with crossfades (sample approach) vs REV 2 granular synthesis from RAMP captures | Our five-band CC0 bank **is** the sample approach: `playbackRate = rpm / refRpm` inside a band, equal-power crossfade between neighbours. The article's warning is the banding/level-dip failure mode, which this project already tests with a 12 s rpm sweep (worst notch -5.3 dB). Granular is the next step if the band count is ever not enough. |
| **Axces Acoustics** exhaust silencer primer | absorptive (HF dissipation) vs reactive (LF reflection + tuned resonances) | The cabin chain: low-pass 6.6 kHz (absorptive) + peaking 118 Hz Q 1.1 +5 dB (reactive standing wave). |
| **Gear Solutions** gear-whine note | whine dominates at low rpm / low load | Blower whine made load-dependent: `(0.16 + 0.84 thr) x (0.26 + 0.74 rn) x (0.72 + 0.28 load)` instead of a pure rpm curve. |

### 1.3 Interior vs exterior: how film and games do it

From the same sources plus standard practice for vehicle audio in games and film:

| | exterior (chase / trackside / "free" camera) | interior (onboard, inside the cab) |
| --- | --- | --- |
| room | the stadium: long tail, discrete early reflections off the far stand, pre-delay before the diffuse field | almost nothing — you are inside the noise source, not inside the room |
| top end | bright (open headers crack; a high shelf lifts the crackle) | damped: absorptive cabin low-pass, glazing/trim absorb the top |
| low end | lean low-mids, the firing line carries | **boom**: a cabin standing-wave peak around 100-180 Hz, plus the driveline and the floor |
| machinery | masked by distance; you hear the *exhaust note* | the *engine* itself: valvetrain/timing chain, injector tick, induction honk, gearbox mesh, tyres through the floor pan |
| crackle | pops read as cracks — bright, resonant, reverbed | pops are duller and more mechanical (caged), a thump rather than a crack |
| level | reference | **louder** — the mic is a metre from a 1500 hp big-block |

That table is the specification for `CAM_MIX` in `src/audio.ts`.

---

## 2. Supercharger whine: dialled back, made load-dependent

The worklet's blower (belt-driven twin-screw, `whineHz = rpm/60 x 24 = 0.4 x rpm` -> 480 / 1600 /
2800 Hz at 1200 / 4000 / 7000 rpm, with 2x and 3x mesh partials, a half-order rotor growl and a
belt chirp on throttle stabs) had one flat trim:

```js
// before
const BLOWER_TRIM = 0.068;
const blowerAmp = BLOWER_TRIM * (0.22 + 0.78 * thr) * (0.30 + 0.70 * rn) * min(1, rpm/300);
// after  (public/audio/engine-worklet.js, WORKLET_REV 6)
const BLOWER_TRIM = 0.040;                                  // -4.6 dB
const blowerAmp = BLOWER_TRIM * (0.16 + 0.84 * thr) * (0.26 + 0.74 * rn) * (0.72 + 0.28 * load)
                  * min(1, rpm/300);
```

The `load` term is the new part: the blower only howls while it is pumping against manifold
pressure. On the native (iPhone over plain http) path the stock-node blower got the same shape
(`0.002 + 0.022 * (0.16 + 0.84 thr) * (0.26 + 0.74 rn) * (0.72 + 0.28 load)`, was
`0.006 + 0.04 * (0.3 + 0.7 thr) * rn`).

**How it was measured.** The band ratio alone is useless (§1.1: the whine sits on the 6th firing
harmonic), so the blower was isolated by rendering twice — once with the shipped worklet and once
with a copy whose `BLOWER_TRIM` is zeroed — and differencing the two renders. The mix, the
recording bank, the convolver and the camera chains are identical in both, so the difference *is*
the supercharger. Engine-only (world stems disconnected) so the comparison is like-for-like.

Blower RMS relative to the engine bus, before -> after:

| state | before | after | change |
| --- | --- | --- | --- |
| idle, 1200 rpm, 5 % throttle | -24.7 dB | **-35.1 dB** | **-10.3 dB** |
| 4000 rpm, 15 % throttle | -23.0 dB | **-29.5 dB** | **-6.4 dB** |
| 4000 rpm, 50 % throttle | -20.4 dB | **-25.0 dB** | **-4.7 dB** |
| 5500 rpm, 80 % throttle | -19.7 dB | **-23.2 dB** | **-3.5 dB** |
| 7000 rpm, 100 % throttle (limiter) | -18.3 dB | **-22.3 dB** | **-4.0 dB** |

Absolute blower level fell 1.9-7.6 dB at the same states even though the engine bus itself got
+2.4 dB louder. The shape is the point: **-10 dB at idle where it was most obvious, -4 dB at the
limiter where a blown truck should still be audible.** Share of total engine energy: 0.34 % ->
0.03 % at idle, 1.47 % -> 0.58 % at redline.

Spectral band ratios (energy in 0.85-1.15 x {480, 1600, 2800 Hz} and their 2x/3x partials over
total, the literal definition asked for) also moved down, but they are dominated by firing
harmonics — see the caveat in §1.1: idle -8.4 -> -6.9 dB is *not* a regression, it is the
exterior high-shelf and the extra stems in the band; the isolated numbers above are the ones to
read.

---

## 3. Camera modes: two insert chains, crossfaded

```
                       +-- ext (exterior: chase / free / trackside) --------------------
engMix --+-- camExtIn --+-- camShelf  (highshelf +3.6 dB @ 2.4 kHz) ------------------> engBus
         |              +-- camRefl   (37 ms) -> camReflGain (0.26) ------------------> engBus
         |
         +-- camOnbIn -- camCabinLp (lowpass 6.6 kHz, Q 0.8) --> camCabinRes
         |                (peaking +5 dB @ 118 Hz, Q 1.1) ---------------------------> engBus
         |
         +-- camMech (cabin machinery bus) --> camOnbIn

engBus --> master (0.85 x 0.5) --> soft-knee waveshaper (ceiling 0.97) --> destination
engBus --> verbIn (exterior 0.46 / interior 0.05) --> convolver (1.7 s bowl) --> master
```

- The **mix** is `CAM_MIX` in `src/audio.ts` — one table, two rows, each field a node parameter
  (`engine`, `shelfHz/Db`, `reflMs/Gain`, `verbSend`, `cabinLpHz/Q`, `cabinResHz/Q/Db`, `mech`,
  `popTrim`). `exterior`: engine 0.94, room send 0.46, shelf on, 37 ms reflection at 0.26.
  `interior`: engine **1.50** (= +4.1 dB over exterior), room send 0.05, cabin low-pass + 118 Hz
  resonance, mechanical layer in, crackle trim 0.55.
- **The mechanical layer** (interior only, `camMech`):
  - *valvetrain / timing-chain clatter* — noise band at 1.9 + 1.9 x rn kHz, Q 1.1, amplitude
    modulated at **crank rate** (rpm/60 Hz) by a sine LFO, so it ticks rather than hisses;
  - *induction honk* — noise band 150 + 420 x rn Hz, Q 1.15, throttle gated (the engine-bay side
    of a big-block is a huge airbox);
  - *driveline mesh* and *tyre/dirt rumble* — taps on the transmission and rumble stems the graph
    already had (`transGain`, `rumbleGain` -> `camMech`), **zero extra nodes**;
  - on the native path (iPhone) the existing intake / rasp stems are what get tapped, so that
    path needs no extra voices at all.
- **Crossfade**: `setCameraMode()` ramps `camExtIn`, `camOnbIn`, `camMech`, `camReflGain` and
  `verbIn` linearly over `CAM_XFADE` = 120 ms (`cancelAndHoldAtTime` + `linearRampToValueAtTime`),
  moves the EQ shapes with a ~40 ms `setTargetAtTime`, and ramps the worklet's `popGain` (0.55 in
  the cab: duller, more mechanical thumps). Nothing is rebuilt, nothing is allocated.
- **Where the mode comes from**: `__MJ.state().camMode`. `main.ts` already calls `audio.update()`
  every frame and already publishes `camMode`, so **no main.ts hook was needed** — `update()`
  polls the state at 4 Hz (`CAM_POLL_S`; `state()` allocates, so not per frame) and calls
  `setCameraMode()`. `audio.setCameraMode('onboard')` is public for anyone who wants it instant,
  and `__AUDIO__.camera()` reports `{ mix, mode }` for tests.
- **Master soft-knee**: the mix now peaks above 1.0 in the loudest state (onboard at the limiter
  is +4 dB of engine on top of a +5 dB cabin resonance), and the worklet's own soft knee only
  bounds the worklet — the bank, the stems, the reverb and the camera gains all sum after it. One
  `WaveShaperNode` on the master (knee 0.62, ceiling 0.97, 2x oversampling, prescale folded into
  the master gain) rounds the top 4 dB and is a straight wire below the knee.

---

## 4. Measured results

### 4.1 Engine level (task 2)

`ENGINE_MIX_BASE` 0.9 -> **1.16** (+2.2 dB on the whole engine bus). Measured on the shipped
graph, engine-only renders, idle/mid/redline RMS: **-29.54 -> -26.70 dBFS, -21.57 -> -19.66,
-16.74 -> -14.52** = **+2.8 / +1.9 / +2.2 dB**. With the world stems in the mix (the real game)
the exterior bus measures -26.6 / -19.6 / -14.5 dBFS.

Balance: the engine is the loudest element at every rpm by a wide margin — the mechanical layer
(interior only) is **-18.5 / -16.7 / -15.7 dB** under the cab mix at idle / mid / redline, and the
world stems (crowd, wind, tyres, transmission) sit 10-20 dB under the engine (they are what the
"stems:false" delta removes).

### 4.2 Per camera mode x state (task 5)

2 s offline renders of the shipped graph (`EngineAudio.prepareOffline` on an
`OfflineAudioContext`, `audio.update()` driven at 50 Hz suspend points, camera mode delivered
through `__MJ.state().camMode` so the poll path is what switches the mix). Measurement window
0.6-2.0 s (overrun/stab windows in the table notes).

| cell | RMS dBFS | peak | crest | centroid | bands % 30-160 / 160-500 / 500-2k / 2k-8k / 8k-16k |
| --- | --- | --- | --- | --- | --- |
| exterior idle (1200, 5 %) | -26.58 | 0.282 | 6.01 | 404 Hz | 64.6 / 23.6 / 7.0 / 4.3 / 0.5 |
| exterior mid (4000, 50 %) | -19.58 | 0.390 | 3.72 | 456 Hz | 3.9 / 77.8 / 16.2 / 2.1 / 0.0 |
| exterior redline (7000, 100 %) | -14.52 | 0.808 | 4.30 | 879 Hz | 3.9 / 55.0 / 30.4 / 10.6 / 0.1 |
| interior idle | -22.41 | 0.349 | 4.61 | 245 Hz | 71.9 / 21.2 / 4.4 / 2.4 / 0.0 |
| interior mid | -14.48 | 0.673 | 3.56 | 406 Hz | 6.6 / 79.6 / 12.0 / 1.8 / 0.0 |
| interior redline | -10.79 | 0.959 | 3.32 | 824 Hz | 3.2 / 57.5 / 29.7 / 9.7 / 0.0 |
| exterior overrun (5200 -> 5000 lifted, 1.1-2.6 s) | -20.10 | 0.419 | 4.24 | 590 Hz | 3.4 / 71.1 / 20.8 / 4.7 / 0.0 |
| exterior throttle stab (2400 -> 2600 WOT, 0.75-2.0 s) | -20.73 | 0.412 | 4.49 | 639 Hz | 21.3 / 51.0 / 22.0 / 5.0 / 0.7 |
| interior overrun | -15.99 | 0.678 | 4.27 | 593 Hz | 9.3 / 64.3 / 22.5 / 3.9 / 0.0 |
| interior throttle stab | -14.33 | 0.741 | 3.86 | 363 Hz | 36.6 / 48.9 / 12.0 / 2.4 / 0.0 |

**Interior is +4.2 / +5.1 / +3.7 dB over exterior at idle / mid / redline** (the +4 dB engine
lift plus the cabin resonance and the mechanical layer). The cab is brighter-lean in the 500-2k
band and boomier below 500 Hz — which is the intent.

- **Headroom**: max peak anywhere is **0.959** (interior at the limiter). The master soft-knee's
  ceiling is 0.97, so nothing can exceed it; exterior peaks at 0.808. Zero clipped samples, zero
  NaN, zero DC offset > 0.005 in every render.
- **Decay tail** (150 ms noise burst through the exact shipped camera chain + bowl impulse):
  exterior **-30 dB at 0.52 s**, -30.1 dB residual 250 ms after the burst; interior **-30 dB at
  0.16 s**, -44.8 dB residual. The exterior tail is 3x longer and 15 dB louder a quarter second
  after the truck has gone past.
- **Crossfade**: switching mid-render (chase -> onboard at t = 1.0 s), the largest sample-to-
  sample step inside the 120 ms fade is 0.075, against 0.072 for the same signal's own pop
  transients outside it, and the RMS walks monotonically -19.2 -> -16.3 -> -14.3 dB with no dip
  or overshoot. Same in the other direction (onboard -> chase). No click.
- **WAVs** (2 s, 48 kHz mono, in the scratch harness directory):
  `mode-exterior-{idle,mid,redline}.wav`, `mode-onboard-{idle,mid,redline}.wav`.

### 4.3 Node budget and fallbacks

| path | live nodes | note |
| --- | --- | --- |
| desktop, worklet + recording bank (live page, `__AUDIO__.debug().liveNodes`) | **50** | was 43; +7 camera chain, +1 cabin bus, +8 cabin voices, +1 soft-knee, -10 dead stems retired |
| desktop, worklet, no bank (offline harness) | 39 | the bank's 10 nodes |
| iPhone, native engine + bank (offline harness, `worklet: false`) | **54** | was 46: no cabin *voices* are built on that path — the intake/rasp taps are free |
| worst case: native engine, no bank, no worklet | 50 | renders audio, no NaN |
| desktop, worklet + bank (offline harness) | 49 | the live page counts one more (the worklet node is built by hand; see `takeOverWithWorklet`) |

The 10 retired nodes on the worklet path are the intake / exhaust-rasp / blower stems the worklet
renders itself: their sources are stopped and their gains disconnected the moment the worklet
takes over (`retireWorkletPathStems`), which is what pays for the camera chains and cabin layer.

Fallbacks, all re-checked on the shipped graph: `bank.json` 404 or a band that will not decode ->
`DEFAULT_BANDS` / partial bank (verified by pointing the loader at a wrong base path: "samples:
no bands decoded (band-redline.wav: Unable to decode audio data)", the synth keeps playing);
no `AudioWorklet` -> native engine + bank; both -> native engine alone. The iOS gesture gate
(`audioIOS.ts`) is untouched: no `AudioContext` exists until a real gesture
(`__AUDIO__.state() === 'none'`, `built: false` before the click; `running`,
`hardwareUnlocked: true`, `createdInGesture: true` after one). Live page boots with **zero**
console errors or warnings from the audio path.

The worklet URL is cache-busted with `WORKLET_REV` 6 (`?v=6`) so a returning player — and the
installed PWA, whose service worker is cache-first for assets — picks up the new blower curve
instead of the old one.

---

## 5. Reproducing this

The harness lives outside the repo (scratch), it is not shipped:

- `scratch/mj/audio3/after-harness.js` — offline renders of the *shipped* graph via
  `audio.prepareOffline(ctx)`; installs `window.__A` with `render`, `cell`, `tail`, `whineProm`,
  `workletOffUrl` (a copy of the worklet with `BLOWER_TRIM = 0`), `metrics` (RMS, peak, crest,
  centroid, band balance, firing-line dominance, whine-band ratio, A-weighted whine share).
- `scratch/mj/audio3/before-harness.js` + `before-metrics.json` — the pre-change engine bus
  (worklet + bank only) as the baseline.
- `scratch/mj/audio3/drive.py` — the page driver (navigates, injects, runs a job, polls).
- `scratch/mj/audio3/after-metrics.json`, `before-metrics.json` — every number quoted above.
- `scratch/mj/audio3/sink.py` — a tiny localhost HTTP sink the page POSTs WAVs/JSON to.

Two traps worth knowing if this is ever re-run:

1. **The probe page must not carry the Vite HMR client.** Any live edit to a `src/*.ts` file
   full-reloads the game page and kills a render in flight. `public/audio/_probe.html` (static,
   `<base href="/">`) is served verbatim; the harness loads `/src/*.ts` from it with a
   cache-busting query, because Chromium will otherwise hand back the previous module instance
   after an edit (symptom: measurements identical to the run before).
2. **A hidden tab freezes `requestAnimationFrame`.** `audio.update()` only runs from the frame
   loop, so the camera poll cannot be observed live without `Page.bringToFront` — the poll looked
   broken for exactly this reason while the page sat in the background.

---

# The world layer: tyres by surface, suspension, a reactive crowd, and the PA

`src/audioWorld.ts` (new) + `src/audio.ts` + two small hooks in `src/truck.ts` and `src/main.ts`.
Everything here is measured — the numbers below come from offline renders of the **shipped** graph
(OfflineAudioContext + `prepareOffline()`, driven at 60 Hz suspend points) and from live
`__AUDIO__.debug()` reads in the running game.

## 0. The shape of the change

| | before | after |
| --- | --- | --- |
| live graph nodes (worklet path) | 50 | **55** (+5: scrub hiss 2, murmur bed 2, swell bed 2, spray loop 2, old 3-node crowd removed) |
| transient nodes per reaction | 4 (filter chain) | **2** (one buffer source + one gain, disposed) |
| surfaces the tyres know about | none | dirt / hard collider / wreck metal, per wheel, 2 bits |
| crowd | one gain, one band | murmur bed + voices bed + 4 baked reactions (gasp, roar, roarBig, ohhh) |
| suspension | one 88 Hz thud + 2.5 kHz ping | clunk (2 variants) + rebound rattle (2 variants) + knock + creak |
| PA | none | air horn, long air horn, stadium horn, ding-dong chime, bell, mic squelch |

The single design decision that pays for all of it: **every sound is baked into one mono
AudioBuffer, including its envelope, formant glide and internal chorus** (`src/audioWorld.ts`).
A reaction is then a `BufferSource + Gain` — the same shape the exhaust pops already use — so
overlapping reactions sum instead of fighting over one AudioParam (the "no pumping" requirement)
and the graph grows by 5 nodes instead of ~30.

## 1. Tyre scrub and spray, keyed by surface

Per-wheel surface is read once per `telemetry()` call from data Jolt already has
(`src/truck.ts`, `surfaceOfWheel`): the wheel's contact body id, its motion type, and its shape
subtype. `0` = the height field (the dirt), `1` = any other static collider (a concrete pad, a
prop, a ramp sheet), `2` = a free body — a crush wreck. Packed 2 bits per wheel into one number
(`TruckTelemetry.surfaceMask`) so the per-frame telemetry adds **no garbage**: the per-wheel arrays
are already the only allocations there.

Two traps this walked into, both measured live:

- **`GetContactBodyID()` is not valid when `HasContact()` is false.** It returns index 8388607
  (`0x7fffff`, Jolt's invalid id) whose shape subtype reads 0 (Sphere). Only classify contacting
  wheels, or every airborne frame reads as "hard".
- **Jolt's own slip getters are dead in this binding.** `mLongitudinalSlip` / `mLateralSlip` read
  0.00 through a full-throttle launch (measured at 5 mph, 6 mph, 23 mph). A scrub/roar layer keyed
  off `TruckTelemetry.wheelSlip` would have been **silent in the game**. `slipMax` is now computed
  the way `damageSnapshot` already does (`|omega*R - v| / max(3, |v|)`, plus a lateral scrub
  ratio) as one scalar, and the audio keys off that. Measured live on a standing launch:
  `slipMax` 4.1 -> 6.0, `hissGain` 0.146 at 1821 Hz, `sprayGain` 0.116 at playbackRate 1.6.

The layer is one noise source fanned into three bands (rumble, surface hiss, and a baked spray
loop whose `playbackRate` follows road speed so the grain rate follows the tyre). The hiss band
**morphs** with the wheel surface weights instead of switching, so a wheel rolling from dirt onto
a wreck and off again does not click:

| state (engine muted) | hiss centre | hiss gain | spray | RMS | centroid |
| --- | --- | --- | --- | --- | --- |
| creep, 1 m/s, dirt | 1185 Hz | 0.040 | 0 | -43.1 dBFS | 1859 Hz |
| rolling, 12 m/s, dirt | 1150 Hz | 0.143 | 0 | -32.1 dBFS | 1948 Hz |
| wheelspin, dirt | 1850 Hz | 0.383 | 0.312 | **-25.0 dBFS** | 2734 Hz |
| wheelspin, hard collider | 3400 Hz | 0.501 | 0 | -23.4 dBFS | 3711 Hz |
| wheelspin, wreck metal | 2550 Hz | 0.603 | 0 | -22.0 dBFS | 3042 Hz |

Against the engine (idle -25.5, rolling 4000 rpm -19.3, wheelspin -14.0 dBFS) that puts rolling
hiss ~13 dB under the truck and a wheelspin roar ~11 dB under it — audible in a band
(1-4 kHz, 72 % of the hiss energy) where the engine has almost nothing (its energy is 200-500 Hz).
The spray exists only on loose dirt (`surfW[0]`) and only with slip, which is why a truck that
hooks up pays nothing for it (2 nodes, built on the first slip, not at boot).

**Crush crunch**: `main.ts` already had the crush count from `arena.cars.update()` for the judges;
it now also calls `audio.crush(n)`. One baked grain-train crunch per event ("sheet metal folding":
four resonators 260 / 640 / 1500 / 2900 Hz plus the weight thump), 58 % of its energy under 200 Hz
and 16 % in 1-2 kHz, peak 0.31 solo. Crushes inside 1.6 s accumulate a **chain counter** — a chain
of 2+ is what earns the PA horn.

## 2. Suspension: bottom-out clunks, knocks, creaks

The bottom stop is `TRUCK.suspMin` = 0.20 m = **7.874 in**, full droop 40.16 in; `suspIn[]` is
already in inches, so the audio reads travel and its derivative straight off the telemetry with no
new physics query (dt comes from the audio clock, clamped to 200 ms).

Measured live to set the thresholds rather than guessing them:

| state | compression velocity | suspension length |
| --- | --- | --- |
| at rest | 1.7 in/s | 21.7 in |
| driving over a crush car | up to 113 in/s | - |
| 12 m free drop onto the pad | peak **1074 in/s**, 20+ frames above 95 in/s | **5.86 in** (2.0 in PAST the stop) |

So: **45 in/s at the stop** (within 1.8 in of it) is a bottom-out; **150 in/s** mid-travel is a
harsh compression. A truck landing flat on all four stops fires ONE clunk — a global 0.11 s gate
staggers the rest into a double hit instead of a four-times-louder bang — and the knock never fires
within 0.25 s of a bottom-out (it is the same hit).

Baked voices: `clunk0/1` (92 Hz thud + a stiff 470-530 Hz wooden knuckle + a 1.1 kHz pad clack +
three high-Q frame partials), `rattle0/1` (5-7 metallic ticks 35-160 ms after the hit: the shocks
topping out), `knock` (dull, no ring), `creak` (stick-slip band 520-860 Hz chopped at 42 Hz).
Solo peaks: clunk 0.34, knock 0.11, creak 0.15 — a knock sits 10 dB under a clunk by design.
The creak is triggered from `impact()` above strength 0.42 and scheduled 0.18-0.32 s later, so the
frame groans as the load comes off, not as it goes on.

## 3. The crowd

Two looping beds (murmur: 7 incoherent noise bands through gliding resonators, 190-1250 Hz, no top
end — a distant crowd has nothing above 4 kHz; voices: the same when it is interested, 240-3100 Hz)
plus four baked one-shot reactions.

- **murmur bed alone** (rolling, no moves): -29.7 dBFS with `murmurGain` 0.051, centroid 1920 Hz
  including the tyre layer; the bed itself is ~-38.6 dBFS effective — a quiet wash 19 dB under the
  engine.
- **air time**: the swell layer comes up and the murmur bed rises with the hang time
  (`murmurGain` 0.051 -> 0.100, `swellGain` 0 -> 0.074; the two beds together go -29.7 -> -31.4
  dBFS in the harness, where the tyre layer is also in the mix).
- **gasp** 0.26-0.38 on a save, **roar** 0.13-0.34, **roarBig** 0.34-0.52 on a flip / big landing /
  crush chain, **ohhh** 0.42 on a rollover.

Events are keyed to the **judges' own move log** (`setRun(phase, stats, timer, rolloverReason)`,
called once a frame from `main.ts`): the log is read by LENGTH and new entries are dispatched by
family — `flip` -> air horn (+ long horn for a double) + roarBig, `air` tier >= 1.3 -> stadium horn
+ roar, lower air -> bell + roar, `save` -> gasp (+ air horn for a `big_save`), `obstacle` ->
roar, 2+ chained -> horn, `finish` -> chime + roar. Nothing is invented: a reaction can only fire
for a move the judges actually credited. The room also lifts a little for every credited move.

Envelopes are slow by construction: 4 `setTargetAtTime` calls a frame (murmur 0.42 s, swell 0.30 s,
murmur playbackRate 0.6 s) and the boost decays over ~3 s, so the bed never pumps.
**Gated on `runLive` (phase === 'running')**: measured in the menu — `crowdEvents 0, paCalls 0,
murmurGain 0`; over a countdown — silence until the green. The beds are baked and wired on the
first COUNTDOWN frame (the murmur buffer is the most expensive bake, 31 ms, and the countdown is
three seconds of the truck standing still).

Rollover vs clock: `game.rollover.reason` is the EndReason — literally `'clock'` or `'rollover'` —
so the test has to be a match, not a truthiness check. `!!reason` is true for `'clock'` too and
handed the time-up a deflated "ohhh" (caught live: `paCalls` did not move on a clock end). Now
`/roll|roof|side|lid|flank/i`: rollover -> ohhh and no PA; clock -> roarBig + chime. Verified live
on both.

## 4. The announcer: **rejected**, and the PA set that replaced it

The brief allowed a formant-synth voice if it sounded good and asked for an honest measurement if
it did not. It did not. The prototype (Node, `scratch/announcer_proto.ts`) is the best version this
project can synthesise with the tools it has: a jittered glottal pulse train through four
time-varying formant resonators (F1-F4 with real bandwidths), formant targets interpolated across
every phoneme boundary (coarticulation), hand-placed plosive and fricative bursts for
"BACK FLIP", 3.2 Hz syllable rhythm. Measured against the PA stingers on the same metrics:

| sound | energy in 2-8 kHz ("consonant") | envelope peak rate | formant peaks (loud frame) | vowel-frame formants |
| --- | --- | --- | --- | --- |
| formant announcer | **61.6 %** | 3.2 Hz | 3527 / 305 / 3363 / 2871 Hz | 727/586/1172 then 398/1289/258 |
| air horn | 4.3 % | 1.9 Hz | 387 / 762 / 1148 / 1523 Hz | - |
| stadium horn | 1.3 % | 1.1 Hz | 258 / 387 / 516 / 645 Hz | - |
| PA chime | 6.4 % | 1.2 Hz | 879 / 1172 / 1770 / 2660 Hz | - |
| PA squelch | 6.3 % | 9.7 Hz | 563 / 668 / 762 / 867 Hz | - |

Read the announcer row: the rhythm is right (3.2 Hz is speech), the first vowel lands on its target
(F1 727 / F2 1172 Hz ≈ an "ah"), and **62 % of its energy is noise the source does not control**
because every consonant is a broadband burst through a resonator. That is the acoustic signature of
a talk-box buzz, not speech: no voicing quality, formants that only hold for one segment, and every
word would need its own hand-authored formant track ("TIME'S UP", "TWO-WHEEL SAVE", "CLEAN
FINISH"...). The decisive point is the mix: the truck sits at -14 to -19 dBFS, so an announcer has
to be **intelligible over a blown big-block**, and a 4-resonator buzz is not. A bad robot voice is
worse than a great horn, so the voice was dropped and the PA is a stinger set:

- **air horn** (`airhorn` 0.66 s, `airhornLong` 1.15 s) — three detuned trumpets, 14 harmonics each,
  odd-heavy like a square wave, flare resonance at 1.25 kHz, pitch sagging 4.5 % as tank pressure
  drops. Peaks 381/771/1162/1553/1934 Hz, 55 % of energy 200-500 Hz.
- **stadium horn** — 130 Hz brass stack (38 partials), a one-pole low-pass that opens through the
  note (420 -> 2500 Hz), 1.5 s. 54 % under 200 Hz, 14 % 500-1k.
- **PA chime** — the arena ding-dong, two inharmonic bell notes (1175 -> 880 Hz), peaks
  879/1172/1768/2373 Hz.
- **bell** — one bright ping for small moves.
- **squelch** — mic key-up click, a 70 ms band-limited squawk and a key-down thud: it is what makes
  the horns read as *the announcer's desk* rather than a random beep (it plays 20 ms before a call).

PA calls are spaced by 1.35 s and priority-ordered (a double backflip may interrupt a bell, a bell
never interrupts a horn). All of it lands on `engBus`, so it goes through the generated stadium
impulse for free and is muffled with everything else in the onboard mix.

## 5. Verification numbers

Offline renders of the shipped graph: peak, RMS, clipped samples (>= 0.97) and spectrum.
**Nothing clips anywhere; the master knee ceiling is 0.97 and the worst peak is 0.9687.**

| scenario | peak | RMS | clips | notes |
| --- | --- | --- | --- | --- |
| engine only, idle | 0.3335 | -25.5 dBFS | 0 | unchanged baseline |
| engine only, 4000 rpm rolling | 0.5665 | -19.3 dBFS | 0 | unchanged baseline |
| stress: WOT wheelspin + double backflip + crush chain + big save + impact + backfire + scrub, **engine only** | 0.9049 | -14.5 dBFS | 0 | pre-world baseline, same inputs |
| the same **with the world layer** | **0.9567** | -13.5 dBFS | 0 | +0.05 peak, +1.0 dB RMS |
| onboard camera, world on | 0.9687 | -9.6 dBFS | 0 | rides the knee |
| onboard camera, **engine only** | 0.9681 | -10.3 dBFS | 0 | proves the interior peak is the engine's, not the new layer's |
| everything muted | 0.0098 | -75.9 dBFS | 0 | the 20 ms mute ramp only |
| damage: grind 0.85 / sputter 0.75 / 3+2 backfires | 0.6271 | -17.9 dBFS | 0 | damage audio unchanged |
| onboard vs chase, world on | 0.858 / 0.607 | -12.9 / -18.1 dBFS | 0 | interior +5.2 dB, mech 1 vs 0 |
| menu (phase 'menu') | - | - | 0 | `crowdEvents 0, paCalls 0, murmurGain 0` |

**CPU**: `audio.update()` 0.031 ms and `audio.setRun()` 0.0008 ms per frame on this host (600-call
loop, live graph, worklet + sample bank + world layer live) — 0.2 % of a 16.7 ms frame.
**Node count**: 55 persistent in the worklet path (was 50) = 59 on the native/iPhone path (was 54);
`debug().persistentNodes` reports the live total including the lazily built beds.
**Bake cost**: 123-141 ms for all 14 buffers if every sound is used, spread across the run as each
sound first plays; worst single buffer `murmur` 31 ms (at the countdown), `horn` 17 ms, `chime` 16 ms,
`airhorn` 11 ms, everything else <= 14 ms. All baked at 20 kHz (`crowdRate`), which is transparent
for this material (max partial 6 kHz) and halves the cost.

Live checks in the running game (0 console errors throughout): boot -> gesture unlock ->
`state: 'running'`, graph built, engine worklet + sample bank ok; a run's countdown silent, the
green light brings the murmur up; a launch from rest shows `slipMax` 6.0 with hiss and spray;
driving over the wreck row gives `crushes 2, chained 2, crowdEvents 2`; a 12 m drop fires clunk +
rattle + knock + creak; clock end -> roar + chime, rollover end -> ohhh and no PA; camera switches
`interior`/`exterior` with `mechGain` 1/0; the mute button still silences everything and persists.

## 6. What to listen for

1. Roll onto the dirt and the tyres hiss; brake and it stays. Crawl and it is a soft scrub, not
   silence.
2. Stand on the throttle from a stop: the rear tyres break into a **roar with a granular spray**
   that speeds up with the wheels, then thins out as they hook up.
3. Drive over a wreck: the hiss tightens and brightens (metal), and the **crunch** lands with the
   crush. Two wrecks inside a second and a half -> the stadium horn calls the chain.
4. Land flat from a jump: a hard **clunk**, then a metallic **rattle** as the shocks top out. Land
   from a big air and the frame **creaks** a beat later.
5. Take a hard landing that does not bottom out: a dull **knock**, clearly smaller than a clunk.
6. In the air: the crowd rises under the engine (two layers — murmur + voices).
7. Credit a big air: the stadium horn. A backflip: air horn, then a long one for a double.
8. Two-wheel save: the crowd **gasp** first, then the noise.
9. Land on the lid: the crowd **deflates** and no horn. Run the clock out: chime, roar, nothing
   deflated.
10. Menu and countdown: silence from the crowd and the PA.
11. Onboard camera: the tyres go dull and loud, the crowd and the PA go distant and small.

## 7. Re-running the measurements

The verification harness was a static page at `public/audio/harness.html` (deleted after the pass so
nothing test-shaped ships in the bundle). To rebuild it: a page with `<base href="/">`, no Vite HMR
client, that
`await import('/src/audio.ts?t=' + Date.now())`, builds `new EngineAudio()` per scenario,
`prepareOffline(ctx, { worklet, samples })` on an `OfflineAudioContext`, drives
`update()` + `setRun()` at `ctx.suspend()` points every 1/60 s, renders, and reports peak / RMS /
clip count / octave bands. Two things it needs that are easy to miss: an `engineOff` mode
(`E.engMix.disconnect()`) because the world layer is 10-20 dB under the engine and cannot be
measured in the full mix, and scenarios with the engine muted for every individual sound. The
batching trick matters too — a `js()` evaluation times out at 5 s, so fire a batch into
`window.__RES` and poll.

# The deeper, raspier engine, and a crowd that reacts by tier (playtest round)

Two pieces of playtest feedback: *"the crowd should cheer louder when you do a crazy trick — you
can't really hear it"* and *"the engine needs to be deeper and more raspy"*, measured against two
real Monster Jam captures (ref1 = a social-media re-encode, phone-mic HP + lossy; ref2 = a close
live capture of a truck on the dirt) with the same analysis code that measures the synth.

## 1. The references, and what they agree on

| | ref1 (loud 2 s, ~1170 rpm) | ref2 (loud 2 s, ~1095 rpm) | target |
| --- | --- | --- | --- |
| tilt 100-4000 Hz | -2.2 dB/oct | -5.4 (median -4.9) | **-3 .. -5** |
| 30-160 Hz share | 11.4 % | 43.7 % (median 17 %) | **30-50 % engine-dominant** |
| 1.28-2.56 kHz share | 45.0 % | 4.9 % (median 6.9 %) | **8-20 % at WOT** |
| envelope depth | 0.43 | 0.49 | **0.34-0.43** |
| envelope peaks | 52 / 95-105 Hz | 8.5-9.5 Hz + 30-40 Hz | both scales |
| crest | 5.3 | 4.1 | **4-5** |

They only disagree because of the recording path: ref1 is a phone re-encode (exaggerated 1-2.6 kHz,
nothing below 80 Hz), ref2 shows the real bottom (16 % of its energy in 30-80 Hz and 46 % in
80-160 Hz in the engine-dominant windows). So ref1's -1.9 dB/oct and 45 % are NOT the target; the
combined target is the third column, and the low end had to come from ref2.

## 2. What the engine was doing (synth alone, bodyGain 1)

| state | tilt | 30-160 Hz | 1.28-2.56 kHz | crest | env depth |
| --- | --- | --- | --- | --- | --- |
| idle 1200 | -10.0 | 86 % | 0.0 % | 2.95 | 0.43 |
| cruise 3000/35 % | -8.5 | 35.7 % | 0.3 % | 2.73 | 0.43 |
| WOT 6800 | -3.8 | **0.6 %** | 2.5 % | 2.91 | 0.69 |
| limiter 7400 | -5.6 | 2.1 % | 3.4 % | 3.28 | 0.94 |

Two hard faults behind "thin, not raspy":

- **`this.hp.set('hp', max(34, fireHz * 0.50))`** — a 2-pole high-pass at half the firing frequency.
  At the limiter that is 246 Hz on a 493 Hz note: the whole low end was gone above ~4500 rpm (0.6 %
  of the WOT energy below 160 Hz, against 43-64 % in the references).
- **The resonant pulse has no harmonics above h1.** The pulse is a damped sine (10.5 ms at idle),
  so its spectrum is a narrow band on the firing line; harmonics 3-6 were 30+ dB down, and three
  high-Q formant peaks cannot add what was not there. A real exhaust blowdown is a shock.

## 3. What changed in `engine-worklet.js` (WORKLET_REV 9)

- **Deep:** high-pass corner `fireHz * 0.50 -> max(30, fireHz * 0.13)`; chest shelf +4 -> +9 dB,
  corner 58 -> 113 Hz; crank-order sub keeps 60 % (was 28 %) and the 54 Hz per-firing thump 55 %
  (was 28 %) at the limiter; a **half-order (fireHz / 2)** oscillator (the V8's uneven bank pull, an
  octave under the note); a **low body rumble** (bandpass 70 -> 210 Hz, load-gated) filling the
  octave under the note where an order-based model has nothing (measured 1/3-oct at 6800 rpm:
  -38 dB at 79 Hz and -33 dB at 198 Hz before, against -10 / -14 dB in ref2).
- **Rasp:** a per-firing **shock impulse** (`SHOCK_LEVEL 0.62`, ~2.4 samples, flat past 4 kHz) into
  the bank sum, so the bank's own tanh clips it into a hard edge; ignition burst 0.072 -> 0.16 with
  decay 1.2 -> 0.8 ms; the rasp stem 0.03+0.1 -> 0.10+0.55 (load/rpm gated), Q 1.8 -> 1.25 and
  floored at 900 Hz so the idle has valve/header rasp; TURB_LEVEL 0.28 -> 0.9; bank lowpasses
  380+2400rn / 480+3000rn -> 1400+4000rn / 1700+5000rn and the tone lowpass 900+4200rn -> 1500+3600rn;
  the formant stack 1.0 / 0.68 / 0.42 at Q 3.6 / 5.2 / 7.0 -> **1.4 / 2.6 / 1.0 at Q 3.6 / 1.9 / 3.0**.
- **Roughness:** crank-rate **burble AM** (1x and 2x crank: 0.22 / 0.12, load-gated) on the exhaust
  body — 50 and 100 Hz at 3000 rpm, the reference's two modulation peaks — and the idle lope applied
  to the *body* as well as the pulse level (`LOPE_BODY 0.18`), because the new low material had
  diluted the 9.6 Hz lope.
- **Pulse length** `0.0105 - 0.0062rn -> 0.0070 - 0.0046rn` (7 ms idle -> 2.4 ms at the limiter): the
  firings stop overlapping into one continuous buzz, which is what lifts the crest.
- `EXH_TRIM` 0.62 -> 0.52 to hold the level (worklet WOT RMS -10.6 -> -10.5 dBFS, peak -1.3 -> -1.1,
  the limiter state 1.5 dB *quieter* than before).
- **Untouched on purpose:** the firing order/bank model, the pop/misfire RNG and scheduler, the
  limiter constants, the blower whine and its duck, `bodyGain`, the peer path. Verified identical:
  event counters bit-for-bit (idle 0 pops / 10 misfires in 8 s, stab 3, overrun 22, limiter 21 cuts
  + 3 lean in 4 s, WOT 4 lean), and the isolated blower whine (`render(BLOWER_TRIM 0.040) -
  render(BLOWER_TRIM 0)`) -46.1 -> -46.0 dBFS at 4000 rpm (-27.7 -> -26.5 dB under the engine).

## 4. Measured result — the synth, before -> after

| state | tilt | 30-160 Hz | 1.28-2.56 kHz | crest | env depth | 640-1280 Hz |
| --- | --- | --- | --- | --- | --- | --- |
| idle 1200 | -10.0 -> **-5.5** | 86 -> 85.6 % | 0.0 -> 2.1 % | 2.95 -> 3.67 | 0.43 -> 0.39 | 0.2 -> 3.3 % |
| cruise 3000 | -8.5 -> **-4.7** | 36 -> 41.5 % | 0.3 -> **5.0 %** | 2.73 -> 4.02 | 0.43 -> 0.52 | 3.0 -> 7.7 % |
| WOT 6800 | -3.8 -> **-2.2** | 0.6 -> **26.7 %** | 2.5 -> **6.2 %** | 2.91 -> 2.95 | 0.69 -> 0.59 | 15.9 -> 14.8 % |
| limiter 7400 | -5.6 -> **-3.6** | 2.1 -> **12.2 %** | 3.4 -> **9.2 %** | 3.28 -> 4.06 | 0.94 -> 0.93 | 17.8 -> 19.0 % |

Envelope modulation peaks after: **idle 9.8 Hz** (+ 40 / 60 Hz burble, 12.4 % of the modulation
energy in 6-16 Hz); **cruise 49.8 and 100.1 Hz** (15.1 % in 45-60, 29.9 % in 90-105); **WOT 45.9 /
56.6 / 113 Hz** (the crank pair). No state clips or NaNs; the firing line is still the dominant
partial (dominance 29.5 idle / 138 cruise / 3825 WOT).

## 5. Measured result — the shipped mix (`prepareOffline`, engine only, world muted)

| state | RMS before -> after | peak (dBFS) | crest | tilt | 30-160 Hz | 1.28-2.56 kHz |
| --- | --- | --- | --- | --- | --- | --- |
| idle | -27.2 -> -27.0 dBFS | -13.1 | 5.24 -> 4.96 | -4.5 -> -4.4 | 70 -> 67 % | 1.4 -> 2.7 % |
| cruise 3000 | -24.3 -> -24.0 | -11.1 | 3.68 -> 4.39 | -6.6 -> **-4.8** | 12.3 -> 19.9 % | 9.6 -> 11.9 % |
| WOT 4200 | -15.2 -> **-16.2** | -2.3 | 3.50 -> **4.95** | -6.0 -> **-4.6** | 3.0 -> **11.5 %** | 3.0 -> **5.8 %** |

With the recording bank live the engine is 1 dB quieter in RMS, every state's crest is 4.4-5.0 (was
3.5-5.2) and its tilt sits inside ref2's -3..-5. The WOT mix peak rose 0.61 -> 0.76 (the shock
transients are taller even though the RMS is lower) — that is what the master knee is for.

## 6. The crowd: measured, then fixed

Isolated as `render(move) - render(no move)` in the shipped mix (engine 4200 rpm WOT, bed RMS
-15.1 dBFS, peak -1.6 dBFS at the time of that measurement):

| move (tier) | reaction RMS | reaction peak | mix RMS change |
| --- | --- | --- | --- |
| wheelie (0.9) | *nothing at all* (`crowdEvents 0`) | - | 0 dB |
| huge_air (1.3) | -24.1 dBFS | -7.9 | +0.4 dB |
| backflip (1.8) | -24.4 dBFS | -6.6 | +0.5 dB |
| double_backflip (2.0) | -21.3 dBFS | -5.3 | +1.1 dB |

Two causes:

1. **The buffers were too peaky.** `bakeRoar` peak-normalised with crest **7.8** (peak 1.00, RMS
   0.128) — 18 dB from peak to RMS, so any gain that kept the peak safe left nothing audible. Fixed
   with `fatten()` in `audioWorld.ts` (tanh drive 2.2, renormalise) on gasp / roar / roarBig / ohhh:
   roarBig crest 7.8 -> **4.38** (RMS 0.128 -> 0.228, +5.0 dB at the same peak), roar 3.96, gasp
   3.23, ohhh 3.84.
2. **The gains did not know what the move was.** `CROWD_TIERS` in `audio.ts` drives buffer, gain,
   room bump and engine duck off `MoveDef.tier` — the judges' own number, so the career and skills
   paths (same `setRun`, same move log) get it for free:

   | tier | buffer | gain | engine duck |
   | --- | --- | --- | --- |
   | >= 1.75 (back-, front flip, barrel roll) | roarBig | 0.82 | -5.1 dB |
   | >= 1.50 (monster air, big_save) | roarBig | 0.80 | -3.6 dB |
   | >= 1.20 (huge air, bus crush) | roar | 0.66 | -1.7 dB |
   | >= 0.90 (sky wheelie, ramp hit) | roar | 0.42 | none |
   | < 0.90 (donut, wheelie, crush car) | roar | 0.32 | none |

   A double flip gets a second wave (gasp, then a delayed roarBig at 0.52) on top.

The duck is `this.crowdDuck`, a multiplier on `engMix` (the node the limiter bounce already uses),
so it pulls the whole engine (synth + recordings) under the roar while the crowd voices sit on
`engBus`, downstream of it, and are never ducked themselves. It eases back with a 1.1 s constant and
is reset when a run goes green.

Measured after (same setup):

| move (tier) | reaction RMS | vs the engine bed | vs the **ducked** engine | mix RMS | mix peak | clips |
| --- | --- | --- | --- | --- | --- | --- |
| wheelie (0.9) | -19.4 dBFS | -3.2 dB | -3.2 dB | +1.6 dB | 0.876 | 0 |
| huge_air (1.3) | -15.6 | +0.7 dB | +2.5 dB | +2.9 dB | 0.921 | 0 |
| monster_air (1.6) | -14.4 | +1.9 dB | +5.2 dB | +3.5 dB | 0.934 | 0 |
| backflip (1.8) | -13.3 | **+2.9 dB** | **+7.6 dB** | **+4.0 dB** | 0.954 | 0 |
| double_backflip (2.0) | -11.2 | **+5.0 dB** | **+10.0 dB** | **+5.7 dB** | 0.969 | 0 |

Worst-case headroom: limiter (7400 rpm) + double backflip = mix RMS -9.8 dBFS, peak 0.967, **0
clipped samples** (the master WaveShaper ceiling is 0.97, so it rounds rather than clips). The
reaction's energy sits where the engine has almost none (640-2560 Hz: 34 % + 24 % of the reaction
against 10.9 % + 5.8 % of the engine), so at equal RMS it is far more audible than the numbers alone
suggest — and with the duck it is +7.6 dB over the engine in RMS.

## 7. Re-measuring (traps)

- **Synth spectra / roughness, no browser:** a Node harness that injects
  `AudioWorkletProcessor`/`registerProcessor`/`sampleRate`, drives `process()` 128 samples at a time
  with k-rate param arrays and writes raw float32 per state (~9 s for six states). Python side:
  `welch(8192)` -> the 8 band shares (30/80/160/320/640/1280/2560/5120 upwards); the tilt as the
  least-squares slope of 10log10(psd) against log2 f over 100-4000 Hz (**this definition reproduces
  ref1's -1.9 and ref2's -5.7** — an octave-band-energy slope does not); roughness as a Hilbert
  envelope decimated to 2 kHz -> depth std/mean and the modulation PSD.
- **`postStats()` numbers are live snapshots**, posted every 8 pops on the processor's own object —
  reading them out of a multi-state render mixes states together. Read `proc.stats` at the end of a
  FRESH processor per state.
- **The mix:** a static page at `public/audio/_probe.html` (`<base href="/">`, no Vite HMR),
  `EngineAudio.prepareOffline(ctx, {worklet, samples, workletUrl})` on an `OfflineAudioContext`,
  `update()` + `setRun()` driven at 20 ms suspend points with `stats.moves` appended at the moment of
  the trick. `workletUrl` lets one page render the old and the new module, which is how the
  before/after of the shipped graph was measured. Isolate layers with `engMix.disconnect()` (engine)
  and the `murmurGain` / `swellGain` disconnects (crowd), and difference two runs of the same keys
  to get one reaction on its own.

---

# Pass: the synthesised crowd is now a real crowd (CC0 recordings, synth kept as the fallback)

**The ask:** *"The crowd noise does not sound like real crowd cheer. Look for open source crowd
cheering noises you can put in there instead of what you made."*

The synthesis was not broken — it was *unconvincing*, and no parameter of it fixes that: noise
through gliding formants is a surf, not 20,000 people. Every crowd role is now a **real CC0
recording** from Freesound, decoded through the same sample path as the engine's recording bank, with
the old synth buffers kept as the **offline fallback** (the same contract as `bank.json` → the
synthesised engine). The tier table, the ducking, the delayed second wave, the PA stingers and the
countdown silence are untouched — and **re-measured**.

## 1. What shipped (bytes)

| file | role | source (Freesound, all **CC0 1.0**) | dur | rms dBFS | peak | crest | centroid | tilt |
|---|---|---|---|---|---|---|---|---|
| `crowd/murmur.mp3` | ambient bed, loops | *Millerntor Stadium Crowd Reaction General Ambience 01* — itmightgetloud (s/829454) | 8.955 s | −13.21 | 0.936 | 4.28 | 1115 Hz | −3.34 |
| `crowd/swell.mp3` | "interested crowd" bed, loops | *AF Crowd Cheer Clapping LOOP* — mglennsound (s/678542) | 5.941 s | −14.00 | 0.877 | 4.39 | 1297 Hz | +2.83 |
| `crowd/gasp.mp3` | collective gasp | *Crowd shock* — deleted_user_2104797 (s/324898) | 1.55 s | −16.52 | 0.939 | 6.29 | 873 Hz | −5.16 |
| `crowd/ohhh.mp3` | deflated "ohhh" | *crowd oh - - disappointed* — mrrap4food (s/619007) | 1.95 s | −15.11 | 0.940 | 5.35 | 797 Hz | −5.71 |
| `crowd/roar.mp3` | house off its seats | *Large Crowd Screaming and Whistling* — craigsmith (s/480725) | 2.45 s | −11.45 | 0.938 | 3.50 | 913 Hz | −5.09 |
| `crowd/roarBig.mp3` | the big one | same recording, its loudest sustained moment | 3.45 s | −11.70 | 0.925 | 3.56 | 772 Hz | −6.46 |

**Total 236,825 bytes (231 KB) + 7,126 bytes of `crowd.json`.** Beds: 22.05 kHz mono 64 kbps MP3;
reactions: 44.1 kHz mono 96 kbps. Provenance, cuts and every edit: `public/audio/crowd/CREDITS.md`.
All decoded in the game at **24 kHz** (`decodeAudioData` resamples to the decoding context's rate, and
`loadCrowdBank` hands it an `OfflineAudioContext(1, 1, 24000)`): 24 s of crowd is then 2.3 MB of
Float32 instead of 4.6 MB, and the browser band-limited resamples it at playback, exactly like the
synth buffers baked at `sr/2.4`.

## 2. How the levels were matched (this is the whole trick)

A peak-normalised real recording is far too *peaky* to be heard: the previous pass already found that
with `fatten()` for the synth (crest 7.8 → 4.4). The measure that matters is **active RMS** — the RMS
of the 50 ms frames within 10 dB of the loudest frame — because that is the part of the buffer the ear
hears over the engine. Whole-buffer RMS would be wrong: a real recording carries a longer, quieter
tail, so matching it would have made every reaction quieter.

| role | synth active RMS | decoded recording | trim (`crowd.json`) | limiter |
|---|---|---|---|---|
| murmur | 0.2300 | 0.2186 | ×1.052 (+0.44 dB) | soft limiter thr 0.40 |
| swell | 0.2100 | 0.1998 | ×1.051 (+0.43 dB) | soft limiter thr 0.26 |
| gasp | 0.4065 | 0.2393 | ×1.699 (+4.60 dB) | **none** |
| ohhh | 0.3558 | 0.2373 | ×1.499 (+3.52 dB) | **none** |
| roar | 0.3362 | 0.2784 | ×1.208 (+1.64 dB) | **none** |
| roarBig | 0.3157 | 0.2701 | ×1.169 (+1.36 dB) | **none** |

The four reactions are **not limited at all** — a real crowd keeps its own dynamics and the trim makes
up the level (the limiter is what a *baked* buffer needed). Only the two beds are soft-limited, and
there only as far as needed: they sit 11 dB under the engine, where a 1 dB change of crest is
inaudible and the ×1.05 trim keeps the bus peak exactly where it was. The trim is applied by
`crowdGain()` **only** to roles served by a recording; the synth fallback plays at the untrimmed
gains, which is why both paths measure the same.

## 3. Measured — the tier table, real recordings vs the synth they replaced

Shipped graph (`prepareOffline`, worklet engine, bank on), engine at 4200 rpm WOT, 8 s renders, the
move credited at t = 2.0 s. **Reaction** = `render(move) − render(no move)` over 2.0–5.6 s with the
engine disconnected *and* `paSay` neutered, so it is the crowd alone. **Engine bed** = the same keys
with the world layer muted.

| move (tier) | reaction RMS, real | vs engine bed | reaction peak | reaction RMS, synth | vs engine bed | reaction peak |
|---|---|---|---|---|---|---|
| wheelie (0.9) | −20.41 dBFS | **−4.16 dB** | −7.65 | −20.46 | −4.22 | −8.01 |
| huge_air (1.3) | −16.93 | **−0.68 dB** | −3.70 | −16.61 | −0.37 | −4.15 |
| monster_air (1.6) | −14.26 | **+1.99 dB** | −2.65 | −13.95 | +2.29 | −2.60 |
| backflip (1.8) | −13.87 | **+2.38 dB** | −1.98 | −14.04 | +2.20 | −1.62 |
| double_backflip (2.0) | −11.80 | **+4.45 dB** | −0.34 | −12.07 | +4.17 | −0.19 |

Engine bed: **−16.25 dBFS** RMS (real) / −16.24 (synth) — the previous pass measured −16.2. Engine +
crowd beds (no move): −15.91 / −15.90. The bed alone, engine muted: **−27.08 dBFS** both ways, i.e.
10.8 dB under the engine bed — the crowd sits under the engine as a bed and the reactions go over it,
exactly as before. Every row of the table is within **0.32 dB** of the synth build.

Full mix, same renders (engine + crowd + PA), no clipping anywhere:

| move | window RMS | window peak | whole-render peak | clipped samples |
|---|---|---|---|---|
| wheelie | −14.68 | −0.85 | 0.9067 | 0 |
| huge_air | −13.25 | −0.89 | 0.9026 | 0 |
| monster_air | −11.99 | −0.47 | 0.9472 | 0 |
| backflip | −12.01 | −0.96 | 0.8959 | 0 |
| double_backflip | −10.59 | −0.38 | 0.9567 | 0 |

**Worst case (rev limiter at 7000 rpm + double backflip, three crowd voices at once): peak 0.9646,
0 clipped samples** — the synth build measures 0.9631 on the same render, so the swapped crowd moves
the worst-case peak by +0.0015. The master soft-knee ceiling is 0.97, so it still rounds rather than
clips.

## 4. The bed loops with no seam (measured on the decoded buffer)

`headDb`/`tailDb` = RMS of the first/last 20 ms against the body RMS; `wrapStep` = the sample step
across the loop point against the buffer's own 99th-percentile step.

| file | headDb | tailDb | wrapStep | p99Step | wrapVsP99 |
|---|---|---|---|---|---|
| `murmur.mp3` | +0.92 dB | +0.23 dB | 0.00339 | 0.20445 | **0.02** |
| `swell.mp3` | −0.31 dB | +0.81 dB | 0.03683 | 0.23046 | **0.16** |

Both joins are *smoother* than 99 % of the recording's own sample steps, and the level either side of
the join is within 1 dB of the body — no click, no hole. The loop point was picked by searching ±60 ms
for the smallest adjacent-sample step (the first attempt, at a fixed point, had a wrap step 1.34× the
buffer's p99 — audible).

## 5. The fallback path (blocked over CDP, not simulated)

`Network.setBlockedURLs(['*audio/crowd*'])` on the live game tab (service worker unregistered and its
cache deleted first, so the files could not come from the cache), then a **trusted CDP click** to
unlock:

* `debug().crowdSamples` = `no crowd recordings decoded (roarBig.mp3: Failed to fetch)`,
  `crowdRoles` 0, `crowdBytes` 0;
* the engine is untouched (`worklet: ok`, `samples: ok`, 5 bands);
* the beds and a `roarBig` reaction are then **baked** (`worldBakeMs` 0 → 74 ms) and the voice plays
  (`worldSay` returned true, `worldVoices` 1);
* **0 console errors** (collector installed on `console.error`, `window.onerror` and
  `unhandledrejection`).

Live path with the assets present: `crowdSamples: 'ok'`, `crowdRoles: 6`, `crowdBytes: 236825`,
`worldBakeMs: 0` — no synthesis at all — the beds wire on the first countdown frame (crowdHits 0 → 2,
persistent nodes 49 → 53, +4 as before), and a reaction costs no bake (crowdHits → 4, `worldBakeMs`
still 0). **0 AudioContexts before a trusted gesture** (`built: false`, `nodes: 0`, `ctx: null`), and
0 console errors on a clean live load.

## 6. Traps found in this pass

* **`decodeAudioData` detaches the ArrayBuffer** it is given. Reading `raw.byteLength` *after* the
  decode returns **0** — the download-cost counter reported 0 bytes for every file until the size was
  captured before the decode.
* **An `AudioBufferSourceNode`'s buffer cannot be reassigned after `start()`** (it throws once set).
  So the two looping beds cannot be "given" the recording when it lands — `rebuildCrowdBed()` stops the
  old sources, disconnects the old gains and wires four new nodes (`retiredNodes += 4`, so `liveNodes`
  and the persistent count do not move).
* **A service worker serves the files you just blocked.** The SW is network-first for `.mp3` but falls
  back to its cache, so the 404 test only proves anything after the registration and the cache are
  dropped.
* **`Network.setBlockedURLs` applies to the target it was set on.** Setting it before opening a new
  tab leaves the block on the old tab; navigate the same tab instead.
* **Judging a recording by its title is a trap.** "Medium crowd cheering 02" (misjoc) and "AF Crowd
  Cheer Natural Ending" (mglennsound) are lovely recordings and still lost to a "Large Crowd Screaming
  and Whistling" take on the metric that matters here — how much active RMS a buffer can hold at peak
  0.985 after a *modest* limit (0.20–0.31 vs the 0.30–0.41 the synth buffers had). Scan windows for
  density, not for titles.
* **A real crowd has almost no low end.** Every candidate measured ≈0 % of its energy below 200 Hz
  (handheld mics + air absorption): the Millerntor ambience has 1.7 % in 160–320 Hz, the cheers 0.1 %.
  A low shelf (+6 dB @ 300 Hz reactions, +8 dB @ 250 Hz the murmur) is what gives them stadium weight;
  without it they read as a hissy phone recording next to an engine with 26 % of its energy below
  160 Hz.
* **The engine's −16.2 dBFS WOT bed is the reference, not the reaction buffer's peak.** Everything in
  §3 is reported as dB *against the engine bed* for that reason.

# The crowd fades in and out now (envelopes on the voices, a cross-fade on the beds)

Player feedback: *"Can you make it fade in and out instead of just playing the crowd noise clip so
it's more realistic."* Both halves of that were true and measurable: the six recordings are windows of
**continuous** crowd, so `roar` / `roarBig` were at full level on their **first sample** and simply
stopped at the end of the window — the graph had no envelope of its own, and the beds were two
independent faders (0.42 s / 0.30 s) rather than a cross-fade.

## 1. The envelope lives on the voice's own GainNode (no new node, no per-frame work)

`worldVoice()` in `src/audio.ts` already builds `BufferSource → Gain → engBus` per one-shot. The
shape is now scheduled on that same gain with **five AudioParam events at voice start**:

```
t+0             -> 0                (from digital silence: no first-sample step)
t+0.34*atk      -> 0.62 * peak      (the surge: most of the way up, fast)
t+atk           -> peak             (eases into the top instead of hitting it)
t+dur-rel       -> peak             (anchored: the hold, then the fall starts from the peak)
t+dur           -> peak * 0.004     (exponential release, -48 dB; 6 dB per 0.40 s)
t+dur+0.02      -> 0                (exact zero before the source stops)
```

`dur` is the buffer's own length in audio time (`buf.duration / playbackRate`), so the release always
ends on the clip's last sample whatever the +-6 % rate jitter does. Still **2 transient nodes** per
reaction, no per-frame allocation, and two overlapping reactions still never touch the same
AudioParam. `CROWD_VOICE_ENV` holds one row per role:

| role | the recording's OWN onset (t50 / t90) | atk | rel | what the envelope adds |
|---|---|---|---|---|
| gasp | 370 / 450 ms | 0.045 s | 0.55 s | the gasp already rises; this only kills the edge |
| ohhh | 200 / 290 ms | 0.080 s | 0.75 s | same — the sigh decays on its own |
| roar | **10 / 60 ms** | 0.220 s | 1.90 s | supplies the whole rise **and** a 1.9 s fall-away |
| roarBig | **0 / 250 ms** | 0.320 s | 1.90 s | same, slower, for the big one |

**Only the real recordings get it.** The synth buffers in `audioWorld.ts` are baked with their own
attack and decay (`bakeRoar` rises over 280 ms), so `worldVoice` checks `crowdReal[kind]` and leaves
the fallback exactly as it was measured (verified: the synth tier table is *identical* before and
after this change, §6).

## 2. The two roar clips were re-cut longer to pay for the envelope

An envelope takes energy out of a clip (the attack eats the start, the tail is below the peak) and the
tier table is tuned to the reaction's **RMS against the engine bed**, so the sustain has to be longer
by exactly what the shape removes. Same recording, same moment, longer window:

| file | cut | length | bytes | why |
|---|---|---|---|---|
| `roar.mp3` | 52.25-56.40 s | 2.45 -> **4.15 s** | 30,137 -> 50,512 | 0.22 s attack + 2.03 s sustain + 1.90 s release |
| `roarBig.mp3` | 59.75-65.05 s | 3.45 -> **5.30 s** | 42,362 -> 64,305 | 0.32 s attack + 3.08 s sustain + 1.90 s release |

The bake's own fade-out for those two drops to **60 ms** (a fade to a hard zero, no click) because the
release is the graph's now — a 750 ms bake fade on top of a 1.9 s envelope fade double-fades the tail.
Cost: the crowd audio goes 236,825 -> **279,143 bytes (273 KB)**, still one small part of the bundle.

**The length was chosen by density, not by ear** (`scratch/crowd/scan_windows.py`): the metric that has
to match is `window_rms(clip x envelope, 3.6 s) / active_rms(clip)` — i.e. the loudness the mix gets
*per unit of trim*, because `crowd.json`'s trim is `target active RMS / decoded active RMS`, so a
window whose loud part is less dense needs a bigger trim and lands in the master soft-knee, measuring
quieter than the model predicts. The shipped pair measures **0.8349 (roar) vs the old 0.8245** and
**0.9779 (roarBig) vs the old 0.9788**.

## 3. Measured: the envelope, before and after (dry, one-shot alone, 25 ms RMS frames)

`render(one voice) − render(no voice)`, engine + beds + reverb + tyre loops disconnected (the harness
cuts `verbIn` and the world loops, or the -36 dBFS bowl tail hides the end of a roar). `early` is the
level 25/50/100/200/300 ms after the onset against the level 400 ms in; `rel` is the level at
+0.25/+0.5/+1.0/+2.0 s **after the envelope peak**; `len30` is the last frame at -30 dB of the peak;
`head`/`tail` are the worst sample-to-sample step in the first/last 60 ms against the signal's own p99
step (the click test).

| role (gain) | | peak env | t50 / t90 | early: 25/50/100/200 ms | rel: +0.25/+0.5/+1.0/+2.0 s | len30 | head / tail step |
|---|---|---|---|---|---|---|---|
| **roar** (0.66) | before | -11.71 | 13 / 25 ms | -0.3 / +0.3 / +0.4 / +0.3 dB | -1.4 / -2.3 / clip gone | 2.45 s clip | 1.25x / 0.99x p99 |
| | after | -12.61 | 63 / 188 ms | -14.2 / -8.0 / -2.9 / -0.2 dB | -2.0 / -4.2 / -14.2 / -42.2 | 3.41 s | **0.38x / 0.01x** |
| **roarBig** (0.82) | before | -9.30 | 13 / 88 ms | -1.3 / -1.3 / -0.6 / -0.6 dB | clip gone at +0.25 s | 3.45 s clip | 1.00x / **1.31x** p99 |
| | after | -10.12 | 100 / 263 ms | -18.8 / -12.7 / -5.7 / -2.8 dB | -4.6 / -8.3 / -24.6 / -44.6 | 4.40 s | **0.28x / 0.02x** |
| **gasp** (0.42) | before | -13.38 | 213 / 225 ms | -31.4 / -30.2 / -26.6 / -6.8 dB | -3.7 / -11.6 / -32.6 | 1.25 s | 0.05x / 0.06x |
| | after | -13.38 | 213 / 225 ms | (the recording's own rise dominates) | -3.8 / -11.6 / -72.3 | 0.95 s | 0.05x / 0.05x |
| **ohhh** (0.42) | before | -15.50 | 50 / 138 ms | -10.8 / -5.7 / -4.4 / -0.8 dB | -0.9 / -2.2 / -13.4 | 1.39 s | 0.47x / 0.01x |
| | after | -15.50 | 50 / 138 ms | same | -0.9 / -2.2 / -20.2 | 1.24 s | 0.47x / 0.01x |

Read it as: the two roar clips used to arrive at full level inside **10-25 ms** with a step **1.0-1.25x
the signal's own p99** (a click) and to be *gone* 0.25-1.0 s after their loudest moment; they now rise
over 63-100 ms to 50 % and 188-263 ms to 90 %, hold, and fall **-2 / -4 / -14 / -42 dB** over two
seconds with the boundary step at **0.28-0.38x p99** at the start and **0.01-0.02x** at the end. The
gasp and the ohhh were already shaped by the recordings themselves (370 / 200 ms rises) — the envelope
there is only an edge guard, and their measured onsets are unchanged.

Per tier (same isolation, the tier's own buffer and gain — the numbers a player triggers):

| move | peak env | t50 / t90 | rel +0.25/+0.5/+1.0/+2.0 s | len30 | head / tail step |
|---|---|---|---|---|---|
| wheelie (roar 0.42) | -16.56 | 63 / 125 ms | -2.1 / -5.4 / -15.8 / -44.2 | 3.34 s | 0.38x / 0.01x |
| huge_air (roar 0.66) | -12.68 | 63 / 200 ms | -2.2 / -2.8 / -12.9 / -41.7 | 3.51 s | 0.40x / 0.01x |
| monster_air (roarBig 0.80) | -10.44 | 113 / 250 ms | -5.7 / -9.6 / -25.8 / -48.3 | 4.31 s | 0.28x / 0.02x |
| backflip (roarBig 0.82) | -10.21 | 100 / 250 ms | -3.3 / -5.5 / -19.4 / -45.6 | 4.66 s | 0.29x / 0.02x |
| double_backflip (3 voices) | -7.72 | 188 / 388 ms | -7.9 / -13.7 / -27.9 / -54.8 | 4.41 s | 0.24x / 0.03x |

## 4. The beds: one equal-power fader pair under one run gate

The two looping recordings are two views of the same room, so the pair is now computed as a **total
amplitude A and a cross-fade angle** — `murmur = A cos θ`, `swell = A sin θ`, so `murmur² + swell² = A²`
at every instant — and **one** time constant (`BED_MOVE_TC` 0.42 s, settles in 1.26 s) moves both. The
old shape smoothed the two gains separately (0.42 s and 0.30 s), which sums to a bump at every
transition instead of a cross-fade. The steady states are **unchanged**: at cruise θ = 0 and the murmur
plays at the same `0.120 * crowdTarget`; with the room up, the swell takes its share of the arc
(`0.135 * swellTarget`) exactly as before, so the tier table and the bed levels do not move.

The **run gate** (`bedRun`) is separate and linear in the gain: 0 in the menu, up over `BED_IN_S`
1.1 s when the run goes green, down over `BED_OUT_S` 1.8 s when the run ends or the menu returns. The
level targets are *not* gated by the run (and the end-of-run `crowdBump` is masked out of them) so the
fade keeps its shape instead of inheriting whatever the interest is doing when the clock runs out. A
page resume re-arms the gate (`restoreAfterShow`), so the crowd fades back in over 1.1 s after a pause
instead of only the master's 60 ms un-park.

Measured (murmur and swell rendered separately over one timeline: countdown 0-1.0 s, green at 1.0 s, a
backflip credited at 3.0 s, the run ended at 7.0 s; everything else muted, dBFS):

| t (s) | 0.0-0.8 | 1.0 | 1.2 | 1.4 | 1.6 | 1.8 | 2.0 | 2.8 | 3.0 | 3.2 | 3.4 | 3.6 | 4.2 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| murmur | **-180** | -61.7 | -50.2 | -43.8 | -40.6 | -38.9 | -37.8 | -38.4 | -36.9 | -34.9 | -33.4 | -33.0 | -35.0 |
| swell | **-180** | -88.7 | -69.2 | -59.1 | -57.9 | -56.8 | -56.1 | -72.3 | -56.4 | -43.9 | -41.8 | -41.8 | -36.9 |

| t (s) | 5.2 | 6.0 | 6.8 | 7.0 | 7.4 | 7.8 | 8.2 | 8.6 | 9.0 | 9.2 |
|---|---|---|---|---|---|---|---|---|---|---|
| murmur | -36.4 | -37.6 | -39.3 | -37.7 | -39.4 | -42.8 | -47.0 | -56.1 | -90.2 | **-180** |

* **countdown**: digital silence (-180 dBFS), no bed at all;
* **run start**: the murmur comes up from silence to its cruise level over ~1.0-1.1 s (a fade, not a
  step: -61.7 -> -37.8 dBFS);
* **murmur <-> swell**: the swell rises -72 -> -36.9 dBFS over 1.2 s as the room comes up and falls
  back -36.9 -> -69 dBFS over the next 1.6 s; the pair's power sum has no dip or bump (it is the power
  sum by construction) and the murmur's own level moves with the interest, not against it;
* **run end**: the whole crowd leaves over ~1.8 s (-37.7 -> -90 dBFS, silent at 9.2 s).

## 5. The tier table did not move (4 RNG seeds, same harness, like-for-like)

The reaction's own RNG (`playbackRate` jitter 0.94-1.06) moves a single run by +-0.3 dB, so both sides
of this comparison were measured with the **same seeded `Math.random`** and the after-state was
averaged over four seeds (12345 / 7 / 99 / 2026):

| move | reaction RMS vs engine bed, before | after (4-seed mean) | delta |
|---|---|---|---|
| wheelie | -3.66 dB | -3.93 dB | **-0.27** |
| huge_air | -0.04 dB | +0.20 dB | **+0.24** |
| monster_air | +2.80 dB | +2.74 dB | **-0.06** |
| backflip | +2.82 dB | +2.98 dB | **+0.16** |
| double_backflip | +4.73 dB | +4.81 dB | **+0.08** |

Engine bed **-16.25 dBFS** (unchanged), engine + crowd beds -15.90 (unchanged), the harness's
bed+tyre+wind window -27.06 (unchanged), **full-mix peaks 0.8778 / 0.9109 / 0.9505 / 0.9251 / 0.9571
with 0 clipped samples**, and the worst case (rev limiter + double backflip) **0.9675, 0 clipped** —
the master soft-knee ceiling is 0.97.

## 6. The synth fallback is the same path (measured, not assumed)

The envelope is applied **only** when `crowdReal[kind]` exists, so the synthesised buffers keep their
baked attack and decay. Proved by A/B against `git show 63bfb9b:src/audio.ts` swapped back in
temporarily, the crowd blocked over CDP (`*audio/crowd*`), same seed:

| move | pre-change audio.ts + synth | this build + synth |
|---|---|---|
| wheelie | -22.13 | **-22.13** |
| huge_air | -18.11 | **-18.11** |
| monster_air | -16.39 | **-16.39** |
| backflip | -15.90 | **-15.90** |
| double_backflip | -14.10 | **-14.10** |

...and the fallback still plays, with **0 console errors**: `crowdSamples` =
`no crowd recordings decoded (roarBig.mp3: Failed to fetch)`, the beds bake from the synth, and the
reaction keeps the synth's own shape (t50 100 ms, t90 288 ms, a -16 dB tail at +2 s).

## 7. Traps found in this pass

* **`crowdSamples: false` does NOT stop the crowd fetch.** `buildGraph()` fires `ensureCrowdSamples()`
  (fire-and-forget) on every graph build, and `prepareOffline`'s option only decides whether it
  **awaits** it — so a "synth" render can play the real recordings if the decode wins the race. The
  last pass's synth table was measured that way (its rows sit ~2 dB above the true synth path and the
  render reads `crowd:skipped`). **Block the URL (`Network.setBlockedURLs`) or pass a dead
  `crowdBaseUrl` to measure the fallback** — then the numbers repeat exactly.
* **The beds are not wired when `renderPlan`'s mute options run.** They are created on the first
  countdown frame, so `E.murmurGain.disconnect()` in a harness is a no-op unless the harness builds
  them first (`E.buildCrowdBed(ctx)`) — an "isolated bed" curve that silently measures the murmur.
* **The bed level is 8 dB below what the tier harness reports for "crowd alone".** That window is
  bed + tyre hiss + wind (-27.06 dBFS); the murmur by itself is **-35.0 dBFS**. Cut `verbIn` and the
  world loops in the harness when measuring the crowd, or the floor hides everything (the bowl's
  -36 dBFS tail swallowed the end of every roar).
* **An envelope costs energy, so an "unchanged level" needs a longer clip, not a bigger gain.** A
  makeup gain would raise the peak (the double backflip's one-shot already peaks at -0.19 dBFS); the
  sustain is what pays for the attack and the tail. Measure candidate lengths with the *trim's own*
  definition (`window_rms / active_rms`), not with dBFS.
* **Don't size the release from the clip's loudest frame.** A 25 ms RMS frame on noise moves +-1.5 dB,
  so the "peak" lands wherever the crowd happened to shout; the attack is the time to 50 %/90 % of the
  level 400 ms in, and the release is measured from the *designed* release start.

---

# Positional audio: the VR cockpit mix (src/audioSpatial.ts)

Everything above was a FLAT mix: every voice summed to a mono-ish bus and at most hard-panned by a
`StereoPanner`, with no `PannerNode` anywhere in `src/audio*.ts`. In a headset that put the engine,
the tyres, the crowd and every crushed car inside the player's head. This pass adds a real 3D mix: a
camera-driven `AudioListener`, HRTF `PannerNode` sources for the things that HAVE a place in the
world, a wide crowd ambience, and a VR cabin stage on everything outside the fibreglass body.

## 1. What was built (all of it in `src/audioSpatial.ts`, class `SpatialMix`)

```
                    +-- engineEq(lo/mid/hi) --+
camExtIn / camOnbIn / camCabinRes --> engineIn (HRTF, az 0 / el -40) -----------> engBus  (IN the cab)
engMix --> exhLp(420 Hz) --> exhGain --> exhaustIn (HRTF, az 176 / el -15) ---+
hissGain --> wheelEq --> 4 x wheelGain --> 4 x wheelPan (HRTF, +-62 / +-150) -+
murmur / swell / crowd voices --> crowdIn --> crowdTrim --> 4 x delay --> 4 x crowdPan (26 m ring)
crush voices --> 2-slot pool (equal-power, positioned at the wreck) ----------+
PA stingers / the peer truck ------------------------------------------------+---> engBus
                                                                              v
                                            outsideBus --> outsideShelf  (VR: -4.1 dB, -6 dB @2.5 kHz;
                                                                           flat: 1.0 and 0 dB = bit-exact)
```

* **The listener is the GAME CAMERA**, read once per frame from `__MJ.camera`'s world pose. Flat the
  camera is parentless so its position/quaternion ARE the world pose and the axes come straight out
  of the quaternion; in VR it is a child of the rig's yaw group and three has just written the
  headset pose into it, so `updateWorldMatrix(true, false)` composes rig x yaw x head and the
  listener is **head-tracked with no xr.ts hook and no main.ts line**.
* **Sources sit in the TRUCK's frame** (forward +Z, up +Y, LEFT +X; the eye is main.ts's
  `CAM_EYE_Y 1.63 / CAM_EYE_Z 0.80`): engine 1.22 m ahead of the eye and 1.01 m below it (a
  front-engine truck), exhaust 2.22 m behind the eye and 0.61 m below, the four tyres at Jolt's
  `truck.wheelWorlds` hubs dropped 0.52 m to the contact patch. They follow the truck's roll and
  pitch in the air.
* **The crush position comes from the crush system**, because `crush(count)` only carries a count:
  `__MJ.arena.cars.list`, deepest `depth > 0` first, then the most crushed, then the nearest wreck
  inside 6 m, else the truck. Claimed from a 2-slot PRE-ALLOCATED pool - a crush never builds a node.
* **The crowd is a ring, not a point**: four far panners 26 m out and 4.5 m up on the world axes,
  each fed through its own delay (0 / 5 / 11 / 17 ms) so the copies are decorrelated. World-anchored
  and centred on the listener, so turning the head moves the crowd and it never collapses to one
  speaker. Equal-power, not HRTF: a diffuse far field cannot be localised, and four HRTF kernels
  would cost 6 ms/audio-second for nothing.
* **The VR cabin stage**: `outsideBus` + `outsideShelf` carry everything outside the body - crowd,
  PA, the peer truck, the tyres, the exhaust tap, the crush wrecks. Flat they are unity and 0 dB
  (measured: a highshelf at 0 dB is BIT-EXACT transparent, max sample difference **0**); while
  `renderer.xr.isPresenting` is true they drop **4.1 dB** and shelve **-6 dB above 2.5 kHz**. VR also
  FORCES the interior engine mix (the flat `camMode` is ignored - the camera is your head), so the
  existing cabin low-pass (6.6 kHz) and the +5 dB @118 Hz standing wave come with it.
* **Detection costs one boolean read**: `__MJ.renderer.xr.isPresenting` on the 4 Hz poll that
  already read `camMode` from `__MJ.state()`. No new call site in main.ts, nothing added to xr.ts.
* **Switches / API**: `__AUDIO__.spatial({ vr, on, model, pose })` reports and drives it;
  `__AUDIO__.debug().spatial / spatialNodes / vr / spatialState / exhaustTap` is the read-out;
  `prepareOffline(ctx, { spatial: false })` builds the OLD flat graph for an A/B.
  `model: 'hrtf' | 'cab' | 'off'` is the phone ladder ('cab' = HRTF for the engine and the exhaust
  only, equal-power for the tyres, which is 4 of the 6 kernels).

## 2. Measured: the graph, the cost, the allocation

| | flat | positional | delta |
|---|---|---|---|
| persistent nodes (offline harness, full graph) | 50 | **82** | +32 (30 spatial + 2 exhaust tap) |
| of which panners | 0 | 12 (6 HRTF + 6 equal-power) | |
| 3 s of audio rendered, wall clock (min of 3) | 393.9 ms | 492.7 ms | **+3.3 % of one core** |
| `update()` per frame, in the suspend loop | 0.121-0.226 ms | 0.121-0.200 ms | within noise |
| the listener update ALONE (12 k calls) | - | **0.0168 ms/frame** | |
| nodes created in 100 further `update()` calls | - | **0** | |
| nodes created in 121 frames of a render | - | 2 (the pre-existing lazy dirt spray) | |

Panner cost measured on its own (OfflineAudioContext, 3 s renders): **HRTF 1.5 ms per audio-second
each (0.15 % of a core)**, equal-power 0.5 ms. The FIRST HRTF panner in a browser session costs a
one-off **~0.27 s** on the audio render thread (the HRIR database); it happens inside the unlock
gesture, where the mix is still silent, and never repeats.

**No allocation per frame**: the graph is built once in `buildGraph()`. Every per-frame value is a
scalar field or a reused typed array; `update()` writes 9 listener AudioParams and, at **15 Hz**, the
source positions and the 4 wheel gains. `createPanner` is in the node counter now, so
`debug().nodes / liveNodes / persistentNodes` include the whole spatial graph.

## 3. Measured: the geometry (azimuth / elevation / distance, listener at the cabin eye)

Listener at the driver's eye facing the truck's +Z - the VR / onboard case:

| source | azimuth | elevation | distance | distance gain |
|---|---|---|---|---|
| **engine** (front-engine: ahead and LOW) | **0.00 deg** | **-39.62 deg** | 1.584 m | 1.000 |
| **exhaust** (behind the cab) | **175.36 deg** | -15.32 deg | 2.309 m | 1.000 |
| tyre FL | **-61.95 deg** | -40.42 deg | 2.023 m | 1.000 |
| tyre FR | **+61.95 deg** | -40.42 deg | 2.023 m | 1.000 |
| tyre BL | -149.68 deg | -25.97 deg | 2.995 m | 1.000 |
| tyre BR | +149.68 deg | -25.97 deg | 2.995 m | 1.000 |
| crowd ring (4 panners) | -90 / 0 / +90 / 180 deg | +10 deg | 26 m | 0.769 |

Head-tracking proof: turn the head 40 deg LEFT and the engine reads **-40.01 deg**, the exhaust
135.35 deg, the crowd ring -130 / -40 / +50 / +140 deg. Turn 180 deg and the engine reads 180 deg,
the exhaust -4.64 deg. The same numbers come out of the LIVE game page after posing `__MJ.camera` at
the eye (`listener.source: 'camera'`, x/y/z identical to `camera.position`).

Chase camera (12.4 m back, 4.9 m up, looking at the truck): engine az 0.00 deg / el -15.88 deg /
15.04 m (gain 0.941), exhaust az +0.84 deg / 11.65 m (gain 1.0), tyres +-5.0 deg and +-6.3 deg at
14.7 / 11.9 m.

## 4. Measured: distance attenuation (the real panners, relative to d = 1 m)

| d | NEAR class (HRTF, ref 14, roll 0.85) | CROWD class (equal-power, ref 26, roll 0.65) |
|---|---|---|
| 2 m | 0.00 dB | 0.00 dB |
| 10 m | 0.00 dB | 0.00 dB |
| 30 m | **-5.90 dB** | -0.83 dB |
| 60 m | -11.58 dB | -5.34 dB |

Every number matches the inverse-distance formula to 0.01 dB. The NEAR class' refDistance is the
chase camera's distance from the truck (13.1 m) ON PURPOSE: that is what keeps the flat mix balance
identical while a wreck across the arena or the far stand still falls away. Inside 3 m - the whole
cab in VR - nothing attenuates.

## 5. Measured: the binaural cues (the numbers that say it is really spatial)

* **Left/right**: a source 45 deg LEFT is **10.16 dB louder in the left channel** (13.32 dB at 90
  deg, 0.00 dB dead ahead). Through the shipped graph with only the LEFT pair of wheels slipping the
  mix reads **+5.7 dB L/R**; flipping to the RIGHT pair reads **-3.1 dB** - and the flat graph reads
  0.03 dB either way (it cannot tell them apart at all).
* **Front/back**: the same source at 180 deg is **5.4 dB down** on one dead ahead (-10.18 vs
  -4.82 dB relative to dry) with the same level in both ears - the cue the exhaust tap exists for.

## 6. The HRTF kernel is NOT neutral - and it is not the same in both mixes

Chrome's HRTF panner is -5.0 dB on white noise overall, but the response is nothing like flat.
Measured per band against the dry signal, ONE HRTF panner at the engine's own position
(az 0, el -40, 1.6 m), neutral = 0 dB:

| band | 20-40 | 40-60 | 60-90 | 90-125 | 125-180 | 180-250 | 250-400 | 400-700 | 700-1.2k | 1.2-2k | 2-3.5k | 3.5-6k | 6-10k |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dB | **-7.9** | -4.3 | -0.9 | +1.2 | **+2.3** | +1.6 | -1.5 | -0.8 | -0.8 | -2.1 | -3.8 | **-7.8** | -5.6 |

Put the engine behind that kernel untouched and the rasp the synth was tuned for is gone (the 500-2k
share of the engine's energy roughly halves). So every HRTF path carries the inverse of the shape -
**and the correction is per camera mix**, because the two mixes put the engine in different places
(13-15 m and near the horizon vs 1.6 m and 40 deg down) and the kernel answers differently:

| mix | low shelf @70 Hz | mid peak @1.1 kHz | high shelf @900 Hz | engine trim | residual vs flat (30-160 / 160-500 / 500-2k / 2k-8k) | level |
|---|---|---|---|---|---|---|
| exterior (chase) | +3 dB | +4 dB | +4 dB | 0.813 | -0.33 / +0.46 / -1.02 / +0.52 dB | +0.15 dB |
| interior (onboard / VR) | +6 dB | 0 dB | +8 dB | 0.855 | +0.45 / -1.33 / +1.37 / +1.43 dB | +0.31 dB |

The trim multiplies the mix's OWN engine branch gain in `applyCamera`; the shelves are two biquads on
the engine path (`setEngineEq`, called on a camera change only).

## 7. The mix balance after the change (A/B, same renders, spatial on vs off)

| layer / camera | flat dBFS | positional dBFS | delta | per-band (30-160/160-500/500-2k/2k-8k) | peak |
|---|---|---|---|---|---|
| engine / chase | -14.39 | -14.24 | +0.15 | -0.33 / +0.46 / -1.02 / +0.52 | 0.918 / 0.868 |
| engine / onboard | -10.38 | -10.07 | +0.31 | +0.45 / -1.33 / +1.37 / +1.43 | 0.967 / 0.966 |
| tyres / chase | -26.06 | -25.61 | +0.45 | -0.64 / +4.06 / -0.73 / +0.64 | 0.359 / 0.385 |
| tyres / onboard | -18.85 | -20.06 | -1.21 | -0.69 / -1.12 / +0.81 / -1.14 | 0.503 / 0.428 |
| crowd / chase | -33.93 | -33.57 | +0.36 | -0.76 / +1.11 / -0.31 / +0.51 | 0.157 / 0.144 |
| **full mix / chase** | -14.17 | **-14.00** | **+0.17** | -0.35 / +0.45 / -0.98 / +0.70 | 0.922 / 0.871 |
| **full mix / onboard** | -9.93 | **-9.74** | **+0.19** | +0.59 / -1.18 / +1.05 / -0.20 | 0.968 / 0.968 |

So: **the full mix is within 0.2 dB in level and 1.2 dB per octave band in both camera mixes**, and
the peak is unchanged or lower. The VR cabin stage is the deliberate change: with a session
presenting the mix goes to the interior chain (+4.2 dB over exterior, measured -14.02 -> -9.84) and
everything outside the body drops 4.1 dB with -6 dB above 2.5 kHz.

`SPATIAL_CAL` (in `src/audioSpatial.ts`) holds every one of these numbers in one block; the offline
harness sweeps them by patching the live nodes between renders.

## 8. Traps found in this pass

* **Do not call `audio.update()` thousands of times on a FROZEN audio clock.** `setTargetAtTime` at
  the same `t` piles events into one timeline and the calls get quadratically slower (a 4000-call
  loop wedged the tab for minutes and read 0.586 ms/frame for a 0.03 ms function). Measure the
  per-frame cost inside a suspend loop (an advancing clock) or on a live context.
* **Vite serves `audio.ts`'s own `/src/audioSpatial.ts` instance** - importing the module with a
  `?t=` cache-buster from a harness hands back a DIFFERENT instance, so mutating its exported
  `SPATIAL_CAL` changes nothing. Patch the live nodes (`E.spatial.engineEqHi.gain.value`) or reach
  the object through the built graph (`E.spatial.cal`).
* **A half-initialised feature flag falls back to the deprecated `setPosition()`** and, because that
  still works, nothing sounds wrong - while a debug read that assumes the modern AudioParams then
  reports 0 for every position. Feature-detect once on a real node, and never read a position back
  out of the panner (keep the numbers you wrote).
* **The listener's world axes are not the truck's.** Web Audio's default listener faces -Z; the
  truck's forward is +Z. A harness that leaves the listener at its default has the truck's LEFT wheel
  reading +62 deg to the RIGHT (measured -6.35 dB L/R for a left-hand slip). Set the pose to the
  cabin eye facing the truck's forward before believing any azimuth.
* **An HRTF panner's gain depends on where the source is**, so one "make-up gain" cannot be right for
  both the chase camera and the cab: measure each mix separately (see section 6).
* **A 0 dB highshelf is bit-exact transparent** (verified: max sample difference 0 against a direct
  connection), which is what makes the VR cabin stage free in the flat game - no bypass switch, no
  reconnect click.


## The loop seam was clicking: the baked wrap crossfade was never in the WAVs

Report: "the audio still doesn't work for the engine, it's still cracking" AFTER the peer-feed slew
pass. Measured with an OfflineAudioContext render of the shipped graph (`prepareOffline`, 6 s
scripted rpm/throttle traces driven at 60 Hz through `ctx.suspend`); a click = a single-sample step
above 2.6x the signal's OWN local p99 step, flagged samples grouped at 6 ms.

* **Hypotheses that measured FALSE (none of them is the crackle):**
  - **The pop scheduler is not running hot.** 16 pops in 6 s of idle -> rev -> limiter -> lift-off
    (limitPop 0 because REDLINE_RPM is 7600 and the trace only reached 7000), and `limitPop` 20 in
    6 s of WOT on the limiter (4/s) - on the documented design rates. The biggest single-sample
    steps in the mix (0.40-0.45) are its bright limiter pop and the overrun clusters, and a
    worklet-only render (bank muted) reproduces them at the SAME times: by design.
  - **Band crossfade / gain stepping:** no click at any band boundary through a 900 -> 7600 -> 900
    sweep (5 clicks in 6 s, all worklet pops).
  - **Double `audio.update()`:** calling `update()` twice per frame on the same trace gives a
    bit-identical click list (the per-frame writes are idempotent), and main.ts has one call per
    branch (watch 4246 / local 4252).
  - **Sample rate:** 44.1 kHz WAVs into a 48 kHz context resample band-limited
    (`buf.sampleRate` = 48000 in the harness) - no aliasing product.
* **The real cause: the "55 ms equal-power wrap crossfade" the bank documents was not in the shipped
  WAVs.** Loop seam of the raw files - |x[0]-x[n-1]| against the buffer's own local p99 and its
  maximum internal adjacent-sample step:

  | band | wrap step | local p99 | wrap/p99 | vs internal max |
  |---|---|---|---|---|
  | idle | 0.0197 | 0.1214 | 0.16 | clean (its loop point had been searched) |
  | low | 0.3802 | 0.1124 | 3.38 | 1.51x |
  | mid | 0.1571 | 0.0421 | 3.74 | 2.80x |
  | high | 0.1141 | 0.0338 | 3.37 | 2.52x |
  | redline | 0.2515 | 0.0902 | 2.79 | 1.46x |

  `SampleBank` plays each band as a looping `AudioBufferSourceNode` over the whole buffer, so that
  seam sounds once per loop revolution (every 1.44-1.70 s, faster as playbackRate rises) - a click
  per second, per audible band, in EVERY state of the game including a local-only drive. The peer
  slews were correct; this layer had been clicking since the hybrid bank landed. The old acceptance
  bar ("worst sample step <= ~0.3") was set at the seam's own value, which is why it passed.
* **Fix (data only, `public/audio/samples/*.wav`):** bake the documented 55 ms equal-power wrap
  crossfade into the four bad bands - `L = n - 2425`, `y[i] = x[i]*sin(t) + x[i+L]*cos(t)` for
  `i < 2425` with `t = (i+0.5)/N * pi/2`, `y[i] = x[i]` beyond. The loop's last sample is then
  `x[L-1]` and its first `x[L]`: the wrap becomes a pair of ADJACENT SOURCE SAMPLES.
  band-idle is untouched (already 0.16x p99). `bank.json` `seconds` updated and `wrapFadeS: 0.055`
  recorded; the code reads only name/file/refRpm.
* **Before -> after (same seeded renders, same traces):**
  - bare looping source per band, rate 1, gain 0.5, 5.2 s: idle 3 seam clicks -> 3 (untouched);
    low 13 -> 11 (its body carries bright HF steps of its own - 197/s above 0.08 - that is the
    recording); **mid 3 -> 0, high 3 -> 0, redline 3 -> 0**. Max step mid 0.0808 -> 0.0398,
    high 0.0498 -> 0.0266, redline 0.1405 -> 0.0698.
  - `SampleBank` alone in the shipped graph (worklet off, native voice muted): drive trace
    5 -> 1 (the survivor is band-low's own transient at 0.9375 s); steady 4200 rpm 2 -> 0.
  - full mix, drive trace: 4 -> 4 (0.67/s) - unchanged, because those four ARE the worklet's
    designed pops; the max single-sample step fell 0.4824 -> 0.442. Pedal trace 6 -> 5.
  - **Tone unchanged**: band RMS 0.1600 -> 0.1600 / 0.1616 / 0.1618 / 0.1588, steady-state graph
    RMS 0.1181 -> 0.1185 (+0.03 dB), peak 0.9215 unchanged.
* Not verifiable without ears: real-time audio-thread underruns on the player's machine (an offline
  render cannot starve; 48 live nodes, under the ~50 budget, worklet ~7 % of one core). The seeded
  pop layer is untouched by this pass - if the player still hears crackle over a steady cruise, the
  next lever is `popGain` per camera mix, not the bank.
* The service worker is network-first for `.wav`, so an online player gets the new files on the next
  load; an OFFLINE player keeps the old cached WAVs until `public/sw.js` `VERSION` is bumped.

## "It sounds like compressed / streaming audio" — the band loops carried a 0.6 Hz throb

Player, right after the seam fix: *"It sounds like really compressed audio or like audio that is
streaming at low quality or something."* Every hypothesis was measured on the shipped graph
(`EngineAudio.prepareOffline`, 8 s trace idle 1200 -> 7000 rpm limiter -> lift-off at 60 Hz,
48 kHz, `spatial: false`, world/crowd stems disconnected) and on the shipped WAVs.

### Verdicts

| # | hypothesis | measured | verdict |
|---|---|---|---|
| 1 | the source recordings are low-bitrate / band-limited | **confirmed, not fixable here.** `bank.json` sources are `bb460_127980.mp3`, `openheader_432508.ogg`, `mt_742781.ogg`, `burnout_260445.mp3` — Freesound **preview** encodes (~128 kbps class). PSD re peak bin: mid/high **-86 dB @16 kHz -> -98 @18 kHz -> -117 @19 kHz**, idle -65 @16k -> -81 @17k: a hard codec brickwall. Worse, the *recordings* have no top octave to begin with: 99.9 % roll-off **idle 6.2 kHz, mid 3.1 kHz, high 3.1 kHz, redline 5.3 kHz, low 12.5 kHz**; mid/high put **71 % / 83 % of all energy in 160-320 Hz** (spectral flatness 0.068 / 0.079 = one dominant partial). | re-source required |
| 2 | dynamic range is squashed | **refuted.** Band crest peak/RMS: idle 19.5, low 13.2, mid 9.5, high 10.4, redline 14.4 dB; the rendered bank layer 17.2 dB; mix 15.5 dB (per state 10.9-13.9). A real freestyle clip measures crest **4-5**. Nothing in the chain compresses: RMS-normalise only (0.16), no limiter, and the master soft-knee (knee 0.62) is never reached by the bank (peak 0.49). | not the cause |
| 3 | the loop is short and phasey at the wrap | **confirmed + fixed.** Loop 1.44-1.70 s, fade 2425 samples = **3.35-3.81 %**. A phase-aligned wrap is impossible from this material: the best zero-lag correlation between head and tail over candidate loop lengths is only **0.26-0.52**. What *was* wrong is the **envelope**: every band replays a slow level signature once per revolution — 25 ms-frame p5..p95 **idle 11.7 dB, high 5.4, redline 5.4, low 5.0, mid 4.5**, and log-envelope modulation at the loop rate (0.59-0.69 Hz) **51.9 % / 21.9 / 19.9 / 13.1 / 9.3 %**. band-idle's cut lands on a rev *decay*: its envelope runs -6 -> 0 -> -15 dB across the 1.70 s. A sub-1 Hz throb on a 1.4 s period reads exactly like a low-bitrate loop. | fixed (data) |
| 4 | playbackRate stepping aliases | **refuted.** Chrome resamples an `AudioBufferSourceNode` linearly: measured error against an ideal band-limited resample at 1.46x is **-55.6 dB (mid), -55.5 (high), -46.1 (redline), -45.4 (idle), -32.0 (low — the only wideband band)**, at 0.8x -54..-34 dB. Shipped rate range 0.72-1.46, and the audible band is always within +-4 % of the nearest `refRpm`. | not the cause |
| 5 | the synth now dominates | **measured, not a defect.** Isolated by `A - B` (identical renders diff to **max 0.0, -132.6 dB** — the graph is bit-reproducible): bank **45.4 %** of mix RMS, synth 89.6 % (sqrt(0.454^2+0.896^2) = 1.00). Per state the bank sits 3-8 dB under the synth in RMS, and the mix tilt is on target in every state (-4.85 idle / -4.75 rev / -2.49 limiter / -5.18 lift-off against the documented -3..-5 dB/oct). | not the cause |

**What the numbers name:** the bank is a 1.4 s loop of a 3 kHz-band-limited lossy-preview
recording, and it replayed its own slow level envelope 0.6 times a second. Half of that is data
that cannot be improved (no signal above 3-5 kHz, brickwall at 16-19 kHz); the other half is a
bake defect and is now gone.

### The fix (rebake rev 2, data only, `public/audio/samples/*.wav`)

Circular operators (a loop: every filter wraps, so the seam stays continuous):

1. **slow-gain envelope leveller** — `gain = clamp(-0.9 * 20log10(rms_env / geometric mean), +-6 dB)`,
   `rms_env` from a 0.35 s Hann window, gain curve smoothed with a 0.20 s Hann (so the leveller can
   never itself modulate at audio rate);
2. **zero-phase de-boom EQ on mid + high only** — -3 dB @ 240 Hz (sigma 0.5 oct) + 2 dB @ 1.4 kHz
   (sigma 1 oct). Those two bands are 71 % / 83 % one 160-320 Hz partial; the cut moves energy back
   onto the *real* upper harmonics that are already there (mid 640-1280 Hz 10.9 %, 1280-2560 Hz
   10.4 %);
3. each band renormalised to its **shipped RMS** (0.16, idle 0.0939) — the layer level is unchanged.

Per band, before -> after:

| band | crest dB | env swing dB | loop-rate mod % | tilt dB/oct | seam level vs body dB | peak | wrap step / body p99 |
|---|---|---|---|---|---|---|---|
| idle | 19.53 -> 16.42 | **11.71 -> 5.36** | **51.9 -> 5.7** | -4.83 -> -4.95 | (no fade) | 0.890 -> 0.622 | 0.46 -> 0.44 |
| low | 13.16 -> 13.66 | 5.04 -> 4.03 | 9.3 -> 2.5 | -3.88 -> -3.88 | -1.59 -> -0.39 | 0.728 -> 0.771 | 0.07 -> 0.08 |
| mid | 9.45 -> **12.02** | 4.53 -> 2.57 | 21.9 -> 11.0 | -5.63 -> -5.25 | -0.90 -> -0.05 | 0.480 -> 0.639 | 0.19 -> 0.17 |
| high | 10.45 -> **12.47** | 5.38 -> 2.11 | 19.9 -> 2.7 | -5.90 -> -5.47 | -1.04 -> +1.64 | 0.539 -> 0.672 | 0.07 -> 0.08 |
| redline | 14.37 -> 13.74 | 5.38 -> 3.46 | 13.1 -> 3.2 | -4.35 -> -4.34 | +1.83 -> +1.14 | 0.830 -> 0.778 | 0.95 -> 0.88 |

mid octave shares 160-320 Hz **72.1 -> 44.9 %**, 640-1280 **10.9 -> 22.3 %**, 1280-2560
**10.4 -> 23.3 %**; high 160-320 **83.3 -> 63.4 %**, 640-1280 **7.7 -> 17.5 %**, 1280-2560
**5.0 -> 12.1 %**. Crest went UP on the three bands that were under 11 dB.

Rendered graph, same trace before -> after (engine only, world stems disconnected):

| | mix RMS dBFS | mix peak | mix tilt | mix centroid | idle-state bank env swing | limiter bank crest |
|---|---|---|---|---|---|---|
| before | -16.36 | 0.908 | -4.15 | 707 Hz | **11.27 dB** | 13.93 |
| after | -16.30 | 0.912 | -4.14 | 715 Hz | **4.22 dB** | 13.07 |

Per-state mix changes are inside noise: tilt -4.83 -> -4.85 (idle), -2.48 -> -2.49 (limiter),
-5.23 -> -5.18 (lift-off); centroid 218 -> 239 / 763 -> 768 / 665 -> 691 Hz. Bank layer envelope
swing: idle **11.27 -> 4.22**, rev 5.42 -> 3.62, limiter 4.80 -> 3.05 dB. Peak 0.912, 0 clipped —
headroom kept (the master knee ceiling is 0.97). Tone character unchanged by measurement; the
0.6 Hz throb is ~63 % down and the mid/high drone is gone.

### Traps found this pass

* **Isolating the bank layer needs the WORLD stems disconnected too.** `render(bank on) -
  render(bank trim 0)` with the world layer live measures the bank at **centroid 1247 Hz, 47.5 %**
  of the mix, because tyre hiss / wind / crowd are broadband and sit right in the top octave; with
  `hissGain / windGain / sprayGain / murmurGain / swellGain / rumbleGain / transGain / crowdGain`
  disconnected the bank is centroid 1097 Hz, 44.4 %. Disconnect first, then difference.
* **The graph is bit-reproducible** — two renders with the same options diff to max 0.0. Prove it
  before trusting any A - B layer isolation.
* **A `playbackRate` upshift brightens this material enormously** (redline at 1.46x: tilt -4.37 ->
  -2.36, centroid 812 -> 1185, 2560-5120 Hz share 3.7 % -> 11.1 %). So the bank is a 3 kHz drone at
  its own `refRpm` and bright at WOT *because of the rate*, not because of any HF in the recording.
  Judge the layer by state, never by one aggregate number.
* **Check the layer, not just the mix, for a periodic envelope.** The mix's own env swing at idle
  was 4.4 dB *before* the fix (it hides under the synth's lope) — the 11.7 dB throb was only
  visible in the isolated bank, and only after slicing by state.
* `loadSampleBank` now cache-busts (`SAMPLE_REV` in `src/audioSamples.ts`, `?v=` on `bank.json` and
  every band WAV): `bank.json` is fetched `force-cache` and the service worker answers a cached WAV
  offline, so a rebake without a new URL never reaches a returning player.

### What still cannot be fixed without new source audio

* **The top octave.** The material has nothing above 3-5 kHz (99.9 % roll-off) and the shipped
  files are transcoded from ~128 kbps previews with a brickwall at 16-19 kHz. A shelf was
  evaluated and **rejected on the measurement**: the mix already reads -2.49 dB/oct at the limiter
  and its 1-2.5 kHz / 2.5-5 kHz shares (8.2 % / 5.5 %) already match the reference clips, so a
  bank HF lift would push the WOT mix past the -3..-5 dB/oct target and just amplify codec noise
  (the 4-10 kHz region of mid/high is -58..-74 dB below the peak bin and noise-like, flatness 0.23).
* **The 1.44-1.70 s loop length.** Longer loops need more source: the loop is the whole shipped
  buffer. Re-cut 3-4 s (a whole number of firing periods, 60-80 ms equal-power wrap) from the
  **Freesound originals** of 127980 (Henaway, *Big Block V8 Rev*), 432508 (holderall, *Open header
  V8 cars idling and revving*), 742781 (phonoflora, *240622_02 Monster Truck*) and 260445 (Ears68,
  *V-8_HotRod_BurnoutRun_113*) — WAV/FLAC downloads, which need a Freesound login; the previews are
  what is shipped now. Best would be a lossless CC0 big-block recording with real content to
  10 kHz+ (a close-miked engine, not a far-field phone capture): then drop `band-mid` / `band-high`
  entirely and cut five bands from the one good source.
* **The beat/timbre at the band edges.** `RATE_MIN 0.72 / RATE_MAX 1.46` bends the recorded pitch up
  to +0.55 octave; more *recordings* (not more rate steps) is the only fix, because the bank's
  brightness swing with rate is a bandwidth problem, not an interpolation one (-32 dB worst case).

---

# The third "the other player's engine" report: the peer feed is clean, the loop seam is not

Player, third time: *"The multiplayer audio for the engine is still not fixed. The other audio
seems fine."* Two passes had already tried (the peer slew limiter, `a03c3d6`; and a band re-bake
the player then had reverted, `88817ab`). This pass rendered **all three engine paths side by side
before touching anything**, and the answer is in the table.

## 1. Method

Static probe page `public/audio/_probe.html` (`<base href="/">`, no Vite HMR client, deleted again
after the pass), `EngineAudio.prepareOffline(ctx, { worklet: true, samples: true, spatial: false,
crowdSamples: false, crowdBaseUrl: '/audio/__probe_none__/' })` on a 6 s `OfflineAudioContext`
(48 kHz), world stems disconnected (`murmurGain / swellGain / hissGain / sprayGain / rumbleGain /
windGain / transGain`), driven at 60 Hz through `ctx.suspend(t)` + `resume()`.

* **Click = a single-sample step above 2.6x the signal's own local p99 step** (p99 per 250 ms
  frame, taken as the max of the frame and its neighbours), flagged samples grouped at 6 ms, the
  largest step in each group reported. Detection runs on the max of both channels.
* **One ground-truth drive trace** (idle 1200 -> rev to 5100 -> high-rpm hold -> lift-off -> idle,
  6 s) is used raw for the LOCAL voice and through a **wire model** for the peer/watch voices: 15
  Hz packets, 32 rpm quantisation, 90-120 ms jittered arrival, every 7th packet 160 ms late,
  zero-order-hold play-out at 60 Hz. The wire hands the voice **928 rpm in one frame** (the local
  trace's worst frame is 79 rpm).
* **Isolation renders** per path: `sampleBank.mute(true)` = worklet alone, `voice.mute(true)` =
  bank alone, both = peer voice alone. Everything is seeded and bit-reproducible (the worklet-only
  render is identical to 3 decimals before and after the fix).

## 2. The click list, per path (before the fix)

| path | clicks | times (s) | what they are |
|---|---|---|---|
| **local voice** (`update()` at 60 Hz, full graph) | 2 | 1.013, 4.603 | band-low's **own recorded** pops (the seams sit under this bar in the full mix - the synth's pops raise the local p99) |
| ... worklet alone | 0 | - | - |
| ... bank alone | 4 | 1.013, 1.972, 3.496, 4.603 | **1.972 and 3.496 = redline's loop seam** (loop-phase model matches them to 1 ms and 4 ms); 1.013 and 4.603 = band-low's recorded pops |
| **peer voice** (`setPeer()`, wire stream, gain 0.55) | **0** | - | the slew limiter holds: **nothing clicks** |
| ... at a 2.0x bar | 1 (r 2.29) | 3.914 | same rate as the local worklet voice's own 1 at 2.0x |
| **watch feed** (`setPeerFeed(true)` + `update()`, wire) | 2 | 2.356, 4.656 | 2.356 = a worklet pop, 4.656 = a **bank loop seam** |
| ... worklet alone | 1 | 2.356 | worklet pop |
| ... bank alone | 4 | 1.243, 2.008, 3.532, 4.656 | loop seams + band-low's recorded pops |

**Attribution, airtight** (band alone, steady rpm so the seam has to land on an exact multiple of
the loop revolution; loop lengths `bank.json`: idle 1.7015, low 1.6985, mid 1.5999, high 1.4989,
redline 1.4992 s):

| render | clicks | times | verdict |
|---|---|---|---|
| bank @3030 (mid, rate 1.0, loop 1.600 s) | 3 | 1.603, 3.202, 4.802 = k x 1.600 | **seam** (r 4.15-4.31x local p99) |
| bank @5200 (redline, rate 1.0, loop 1.499 s) | 4 | 1.502, 3.001, 4.500, 5.999 = k x 1.499 | **seam** (r 4.28-4.30) |
| bank @1800 (low, rate 1.0, loop 1.699 s) | 9 | seam at 1.701, 3.4 **plus** 0.759, 1.572, 2.457, 3.27, 4.156, 4.969, 5.854 | 2 seams + 7 of the recording's own pops |
| worklet alone @4200 WOT | 3 | 0.093, 1.224, 3.956 | the synth's designed pops (**not** the bank - they do not move when the loop length changes) |

Loop phase in the drive trace was checked against the loop-phase model (rate = rpm/refRpm clamped
to 0.72..1.46, accumulated per band, seam where the phase crosses an integer, weighted by the
equal-power crossfade): the two clicks that vanish with the bake are redline's seam, the ones that
stay are band-low's recorded pops.

So on the shipped files: **the peer feed is not clicking** (the wire's 928 rpm/frame catch-up no
longer reaches the worklet as a step), and the only click class left in the engine mix is the
**hard loop seam** in the reverted band WAVs - which the player hears in every mode, including the
freestyle WATCH path where the other device's truck *is* the bank-supplied engine voice.
`band-low` also plays **two loud recorded pops per loop** (0.756 s and 1.569 s into the loop: 88 of
88 sample steps > 0.1 within +-2 ms, 44 > 0.2, 5 ms frames at -11.7..-18.6 dBFS) - that is the
open-header V8 recording's own crackle, not an edit point, and removing it would be a tone change.
It stays.

## 3. The fix: the seam-only wrap crossfade, and nothing else

`public/audio/samples/band-{low,mid,high,redline}.wav` re-baked with the documented 55 ms
equal-power wrap crossfade - **no leveller, no EQ, no re-normalise** (that bake is `22eda07`, still
reverted):

```
N = round(0.055 * sr) = 2425 samples,  L = n - N
y[i] = x[i]*sin(t) + x[i+L]*cos(t)   i < N,  t = (i+0.5)/N * pi/2
y[i] = x[i]                          N <= i < L
```

The loop's last sample is then `x[L-1]` and its first `x[L]`: the wrap becomes **a pair of adjacent
source samples**. `band-idle` untouched (wrap was already 0.23x its local p99). `bank.json`:
`seconds` / `rms` / `peak` re-measured and `wrapFadeS: 0.055` recorded. `SAMPLE_REV` 3 -> **4**,
`public/sw.js` `VERSION` v5 -> **v6** so a returning/offline player gets the new files.

Seam measurement, before -> after (|x[0] - x[n-1]| against the buffer's own local p99):

| band | wrap before | wrap after | wrap / local p99 before -> after | loop length |
|---|---|---|---|---|
| idle | 0.0197 | untouched | 0.23 -> 0.23 | 1.7015 s |
| low | 0.3802 | **0.0101** | 2.19 -> **0.06** | 1.6985 -> 1.6435 s |
| mid | 0.1571 | **0.0083** | 3.05 -> **0.16** | 1.5999 -> 1.5449 s |
| high | 0.1141 | **0.0023** | 2.88 -> **0.06** | 1.4989 -> 1.4439 s |
| redline | 0.2515 | **0.0655** | 3.16 -> **0.82** | 1.4992 -> 1.4442 s |

redline's 0.82 is the loop point sitting in the loudest part of that recording: the wrap is
literally two adjacent source samples there, i.e. as smooth as the recording itself (0.0655 against
a local p99 of 0.0685-0.0720 at the join).

**After the fix, same renders, same traces, same seeds:**

| path | before | after |
|---|---|---|
| local voice, full graph | 2 (1.013, 4.603 - band-low's recorded pops) | 2 (1.013, 4.454 - the same class) |
| ... worklet alone | 0 | 0 (identical numbers) |
| ... bank alone | 4 | 3 (1.013, 4.454, 5.103) - band-low's recorded pops only |
| **peer voice** (wire) | 0 | 0 |
| **watch feed**, full graph | 2 (2.356 pop, 4.656 seam) | **0** |
| ... worklet alone | 1 (pop) | 1 (same pop) |
| ... bank alone | 4 | 2 (1.243, 4.668 - band-low's pops, r 2.6) |
| bank @3030 (mid) | 3 seams | **0** |
| bank @5200 (redline) | 4 seams | **0** |
| bank @1800 (low) | 9 (2 seams + 7 recorded) | 7 (**0 seams** + 7 recorded) |
| bank @4200 (high+redline) | - | **0** |

## 4. Tone neutrality (per band, measured on the WAVs - no renders involved)

| band | RMS dB | crest dB | tilt dB/oct | worst octave-share delta |
|---|---|---|---|---|
| idle | -20.54 -> -20.54 | 19.53 -> 19.53 | -4.83 -> -4.83 | 0.0 pt (untouched) |
| low | -15.92 -> -15.92 | 13.16 -> 13.16 | -3.92 -> -3.88 | 0.4 pt |
| mid | -15.92 -> -15.83 (+0.09) | 9.82 -> 9.45 | -5.69 -> -5.63 | 1.7 pt |
| high | -15.92 -> -15.82 (+0.10) | 10.55 -> 10.45 | -5.84 -> -5.90 | 1.0 pt |
| redline | -15.92 -> -15.98 (-0.06) | 14.05 -> 14.37 | -4.38 -> -4.35 | 0.6 pt |

Band RMS 0.1600 -> 0.1600 / 0.1616 / 0.1618 / 0.1588, same as the reverted seam bake measured.
Peak: low and high identical (0.728 / 0.539), mid 0.4958 -> 0.4795, redline 0.8062 -> 0.8304 (the
blend of head and tail at one point in redline's 55 ms fade lands 0.26 dB higher).

Rendered graph, drive trace, engine only, world stems off:

| | RMS dBFS | peak | crest | tilt | bands 30-160 / 160-500 / 500-2k / 2k-8k |
|---|---|---|---|---|---|
| local, full, before | -18.30 | 0.8312 | 16.69 | -4.97 | 18.4 / 51.4 / 24.1 / 6.1 |
| local, full, after | -18.42 | 0.7587 | 16.02 | -4.90 | 19.6 / 50.2 / 24.0 / 6.3 |
| local, worklet alone (both) | -19.57 | 0.7581 | 17.16 | -4.88 | 22.4 / 53.7 / 19.4 / 4.5 |
| watch, full, before | -18.36 | 0.8712 | 17.16 | -4.88 | 20.0 / 50.8 / 23.2 / 6.1 |
| watch, full, after | -18.36 | 0.7919 | 16.34 | -4.85 | 20.5 / 50.8 / 22.4 / 6.2 |
| peer (both) | -25.72 | 0.366 | 16.99 | -5.72 | 26.9 / 52.3 / 18.3 / 2.5 |

The worklet layer is **bit-identical**; every movement is the deleted click transient (the mix peak
was the seam) - -0.12 dB RMS, -0.8 dB peak, tilt +0.07, octave shares within 1.2 points. No level
processing, no EQ, no re-normalise.

## 5. Left open, deliberately

* **The peer voice in a net RACE has no recording bank at all** (`buildPeerVoice` builds a second
  `mjm-engine` node and sets `bodyGain = SAMPLE_BODY_TRIM` 0.70, the value that exists *because*
  the recordings supply the body). Measured, wire-driven: -25.72 dBFS vs the local voice's -18.42,
  tilt -5.72 vs -4.90, 2-8 kHz share 2.5 % vs 6.3 %. It is a **tone** gap (a synth-only ghost where
  your own truck has the bank), not a click, and closing it means 10 more nodes (a second
  `SampleBank` over the buffers already in memory) plus a new peer timbre - the player's call, not
  this pass's. It is the remaining candidate for "the other player's truck sounds wrong".
* **band-low's own recorded pops** (2 per loop revolution, 0.29 / 0.20 sample steps, 3.5-4.2x its
  local p99): real exhaust crackle in the source recording, present at the same loop positions
  before and after. Removing them is a tone change.
* **Unhearable in a render:** real-time audio-thread underruns on the player's machine, and whether
  removing a 1-per-1.6 s click is what he still hears. Everything above is an offline render.

## 6. Traps

* **A dev server another agent owns can vanish mid-pass** (8792 answered, then was gone two calls
  later, and the harness page turned into a chrome error page - the symptom is
  `Cannot read properties of undefined (reading 'render')`). Check the port before every batch and
  run your own; Vite's `vite:command-lock` refuses a second dev server for the project unless you
  pass `--bypass-lock`, and the lock it finds may be a stale one on a port nothing is listening on.
* **A seam click is identified by MOVING with the loop length.** At steady rpm the seam lands on
  exact multiples of `seconds / playbackRate`; the clicks that stay put when the loop gets 55 ms
  shorter (a worklet pop at 1.224 s, band-low's recorded pops) are not the seam - isolate the voice
  (`voice.mute(true)`) before attributing anything.
* **The 2.6x-local-p99 bar hides a seam in the full mix** (the synth's pops raise the p99): the
  bank-only render needed 4-9 flags while the full mix showed 2. Judge the layer and the mix.

# The peer truck gets the same engine: its own bank copy, the exterior shelf, and the trim its route skipped

Closes the item the seam pass left open: **in a net RACE the other player's truck had no recording
bank** (`buildPeerVoice` built a bare `mjm-engine` node and set `bodyGain = SAMPLE_BODY_TRIM`
0.70, the trim that only exists *because* the recordings supply the body). That is a TONE gap, not
a click: the other truck read as a thin, dull ghost of your own.

## 1. Method

Same offline harness as the seam pass (static probe page in `public/audio/`, deleted again after
the pass; `prepareOffline(ctx, {worklet:true, samples:true, spatial:false, crowdSamples:false,
crowdBaseUrl:'/audio/__probe_none__/'})`, 6 s `OfflineAudioContext` at 48 kHz, world stems
disconnected, driven at 60 Hz through `ctx.suspend(t)` + `resume()`). One ground-truth drive
trace (idle 1200 -> rev to 5100 -> high-rpm hold -> lift-off -> idle) is used RAW for the local
voice and through the **wire model** for the peer (15 Hz packets, 32 rpm quantisation, 90-120 ms
jitter, every 7th packet 160 ms late, zero-order-hold play-out). The peer is rendered alone
(`E.engMix.disconnect()`), the local voice alone, the watch feed with `setPeerFeed(true)`.

Metrics: RMS dBFS, peak, crest, **tilt** (least squares of 10log10(psd) vs log2 f, 100-4000 Hz,
welch 8192 hann - the one definition that reproduced both reference clips), band energy shares
over 30-160 / 160-500 / 500-2k / 2-8k, and the 2.6x-local-p99 click metric of the seam pass.

## 2. The gap, measured before anything changed

| path | RMS dBFS | tilt | 30-160 / 160-500 / 500-2k / 2-8k | clicks (2.6x) | nodes |
|---|---|---|---|---|---|
| local voice, full graph | -18.61 | -4.58 | 20.3 / 47.2 / 26.0 / **6.5** | 9 | persistent 53 |
| watch feed (peer's engine IS the engine) | -18.39 | -4.65 | 19.1 / 46.6 / 28.2 / 6.2 | 3 | 53 |
| **peer voice @ gain 1.0** | **-20.41** | **-5.41** | 26.6 / 50.0 / 20.7 / **2.6** | 73 | 56 |
| **peer voice @ gain 0.55** (what main.ts asks for) | **-25.60** | -5.41 | 26.6 / 50.0 / 20.7 / 2.6 | 73 | 56 |
| ... worklet alone (`samples:false` local, for scale) | -16.67 | -4.58 | 23.4 / 49.5 / 22.6 / 4.5 | 79 | 53 |

Two separate defects, and the second one is not the bank:

* **the bank** (the body) is missing -> 2-8 kHz 2.6 % against 6.5 %, low band 26.6 % against 20.3 %.
* **the route** skips `engMix` (ENGINE_MIX_BASE 1.16) and the exterior camera branch
  (`CAM_MIX.exterior.engine` 0.94, `camShelf` +3.6 dB @2.4 kHz) = **1.0904 (+0.75 dB) and the
  whole high shelf**: 0.83 dB/oct of tilt. `camShelf` is what your own voice AND your own bank
  both pass through, so without a matching one the peer cannot have the same tilt whatever you do
  to its synth.
* the other 5.19 dB at gain 0.55 is `PEER_VOICE_TRIM` in main.ts - intended distance attenuation,
  not a defect.

Sanity: this harness reproduces the previous pass's numbers (-25.72 / -5.72 / 2.5 % then; -25.60 /
-5.41 / 2.6 % now) while its own local and watch figures sit within 0.2 dB of that pass's.

## 3. What shipped (option (a): a bank per peer, and only that)

* `SampleBank` keeps its decoded `buffers` and gains **`cloneInto(dest)`**: a second bank over the
  same in-memory buffers - no fetch, no decode, no extra RAM, **10 nodes** (5 looping
  `AudioBufferSource`s + 5 gains). Its sources are started in the clone, so the two trucks are not
  phase-locked.
* `EngineAudio.attachPeerBank()` builds it on the peer's own chain, lazily (the local bank can
  decode AFTER the peer voice exists), and re-pins the peer's `bodyGain` to `SAMPLE_BODY_TRIM` so
  both trucks are the same recipe: recordings for the body, synth as the pitch reference.
* `buildPeerVoice` now puts **one** `highshelf` on the peer chain, the exterior branch's own
  (`CAM_MIX.exterior.shelfHz/shelfDb`) - **+1 node** - and the peer's position gain carries
  `PEER_CHAIN_TRIM = ENGINE_MIX_BASE * CAM_MIX.exterior.engine` (1.0904, folded in: no node).
  `setPeer`'s `peerGainLevel` still reports the gain main.ts asked for.
* `clearPeer()` disposes the bank and the shelf and retires all of it; `peerNodes` is 14 (worklet)
  / 23 (native), `debug().peerBankBands` reports the bands in the peer's copy (0 = synth only,
  e.g. the bank failed to load - then both trucks are synth-only, which is the honest fallback).

Measured after, same traces, same seeds:

| path | RMS dBFS | tilt | 30-160 / 160-500 / 500-2k / 2-8k | clicks | nodes |
|---|---|---|---|---|---|
| local voice, full graph | -18.61 | -4.58 | 20.3 / 47.2 / 26.0 / 6.5 | 9 | 53 |
| **peer @ gain 1.0** | **-18.54** (+0.07 vs local) | **-4.61** | 22.5 / 46.1 / 25.4 / **5.9** | 3 | 67 |
| **peer @ gain 0.55** | -23.73 (5.12 dB under local = the trim) | -4.61 | same | 3 | 67 |
| ... peer worklet alone | -24.74 | -4.54 | 26.0 / 48.8 / 20.8 / 4.4 | 46 | 67 |
| ... peer bank alone | -30.55 | -4.35 | 11.1 / 37.1 / 39.9 / 11.9 | 1 | 67 |
| watch feed | -18.39 | -4.65 | 19.1 / 46.6 / 28.2 / 6.2 | 3 | 53 |
| **both trucks, gain 0.55** | -17.65 | -4.60 | 17.0 / 48.9 / 27.6 / 6.5 | 3 | 67, peak 0.9113, 0 clipped |

Peer vs local: **-0.07 dB** in level (was -1.80), **0.03 dB/oct** in tilt (was 0.83), 2-8 kHz share
5.9 % against 6.5 % (was 2.6 %). What is left is the drive, not the timbre: the peer is driven by
the wire stream, so its rev lands ~0.1-0.2 s late and it spends slightly more of the 6 s at low
rpm (30-160 Hz 22.5 % against 20.3 %). The peer is an OUTSIDE source, so it gets the exterior
balance; the interior camera mix (cabin low-pass, +5 dB @118 Hz, engine 1.50) stays your truck's
alone, and the VR cabin stage still attenuates the peer through `spatial.outsideIn`.

## 4. Clicks on the peer path: none new

Same metric, same trace, peer isolated at gain 0.55 (scale-invariant): **73 -> 3** flags. The three
that are left are the same class the local full graph shows (a worklet pop at 0.46 s, band-low's
recorded crackle at 4.568 s). The peer bank layer alone flags **1** in 6 s - band-low's own
recorded pop at 4.568 s, the same time the local bank-alone render flags it - and **no loop-seam
click** at any multiple of the band loop lengths, i.e. the seam fix holds on the peer's copy of the
bank too. The 73 -> 3 drop is the metric being relative to the layer's own p99 (the local voice
reads 79 worklet-alone against 9 with the bank for exactly the same reason); nothing about the
peer's own step sizes changed - `peer worklet alone` still shows 46 flags, at the same times.

## 5. Node budget and rematches

* **+14 persistent nodes** while a peer is audible on the worklet path (53 -> 67): **4** for the
  voice (the second `mjm-engine` node, its out gain, the new shelf, the position gain) + **10** for
  the bank copy. Native path (iOS over plain http): 11 for the second `NativeEngine` + the same
  shelf + position gain + the same 10 = **23**.
* **Nothing accumulates.** 8 s render, 1 s audible / 2.5 s silent per round, 2 full rounds:
  `persistentNodes` 49 -> 63 -> **49**, `liveNodes` 48 -> 62 -> **48**, `nodes` 69 -> 97 (+2 x 14),
  `retiredNodes` 21 -> 35 -> **49**. The voice is rebuilt once per round (it is disposed 2 s after
  the peer goes quiet) and every node it made is retired - the bank copy included.
* Audio-thread cost of the second bank on this desktop: **+27 ms per 6 s render** (720 ms with the
  bank against 693 ms with it muted) = 0.45 % of one core; the local bank's own cost measures the
  same order (753 vs 740 ms).

## 6. Left open / not verifiable offline

* **Two banks at the same rpm are only mostly decorrelated.** The clone starts its loops on its own
  (so it is not phase-locked to the local bank), but two trucks sitting at the same rpm still share
  a lot of spectrum: the combined render is +0.4 dB above a power sum. That reads as two engines
  beating, which is what two engines do; it also means the mix peak with both trucks is 0.9113
  (0 clipped, master knee at 0.97) against 0.7662 for the local voice alone.
* **Unhearable in a render:** whether the peer's own bank copy is now indistinguishable from your
  own truck on the player's speakers, and the real-time audio-thread headroom on the phone (the
  node count says 67 persistent in a net race, 23 of them the peer's, all freed when it leaves).



# The fourth "the other player's engine sounds bad": the 15 Hz corner in the wire trajectory (not level, not beating)

The third report left the peer voice level-matched (RMS -0.07 dB, tilt 0.03 dB/oct, 2-8 kHz 5.9 %
against 6.5 %) with its own bank copy, so the metrics every earlier pass used were **equal** and the
complaint stood. This pass rendered the same 6 s rev trace three ways (local / peer voice on a
modelled 15 Hz wire stream / the freestyle WATCH feed) and measured what RMS/tilt cannot see:
pitch-trajectory roughness from the AUDIO (phase vocoder on the firing line), the amplitude
modulation spectrum at 15 Hz, envelope modulation depth, pop rate from the isolated pop layer, and
spectral flux.

## 1. Verdict on each hypothesis (measured, not argued)

| # | hypothesis | verdict | the number |
|---|---|---|---|
| 1 | 15 Hz zero-order-hold staircase in the wire rpm is audible | **TRUE — but as a slope CORNER, not a step** | 15 Hz share of the envelope's modulation energy (13-17 Hz band, 0.5-40 Hz total): local **0.0207**, watch feed **0.0319**, peer voice **0.0417**. Pitch-trajectory residual (RMS of the tracked firing line after a 200 ms moving-average trend): local **18.75 Hz**, watch **28.68**, peer **34.55**. At a CONSTANT rpm the same renders read 18.37 / 17.31 Hz and 0.0239 / 0.0085 -> the defect exists only while the rpm is MOVING, i.e. it is the trajectory's shape. |
| 2 | two copies of the bank beating / combing | **FALSE** | 100 ms band power (500-2000 Hz) of the sum against the power sum of the two solo renders: mean **-0.07 dB**, p5/p95 **-0.45 / +0.37 dB** at equal gain, worst case **-0.55 dB** over 6 s; 3000 rpm vs 3400 rpm (a sweeping relative loop offset): mean **-0.05**, p5/p95 **-0.38 / +0.32**. Envelope correlation between the two banks **0.025**. The clone really is decorrelated from the original. |
| 3 | the bank's playbackRate stepping lands on the peer | **FALSE** | the bank's own playbackRate is a 40 ms `setTargetAtTime`; `steadyP2` (peer at constant rpm) reads 15 Hz AM share **0.0085** against the local truck's **0.0239** - cleaner than yours. |
| 4 | the pop/stab scheduler misfires on the wire throttle | **FALSE** | pop layer isolated by `render(popGain 1) - render(popGain 0)` (the RNG stream is identical either way): local **-47.45 dBFS, 1 pop in 6 s, 20 bursts**; peer **-47.77 dBFS, 1 pop, 19 bursts**. The 30 ms AudioParam glide already keeps every per-block throttle delta an order of magnitude under the `dThr > 0.25` stab trigger. |
| 5 | the peer voice is duplicated or sits in the wrong place | **duplication: NO. position: yes, and it is NOT fixed here** | main.ts's watch branch never calls `setPeer()` (no double voice) and a race's peer voice is one `mjm-engine` node. But the peer's route is `peerGain -> spatial.outsideIn`, which is a **plain GainNode** (`audioSpatial.ts` line 329: `this.outsideIn = this.outsideBus`) - the peer's engine has NO panner, while your own engine is HRTF-panned and gets its per-camera-mix compensation (low shelf + mid + high shelf + 0.813/0.855 trim). So in the shipped spatial graph (headphones / VR) the other truck's engine is dead centre, un-HRTF'd and un-compensated, and the -0.07 dB tone match the last pass measured was measured in a **flat** (`spatial:false`) render. Needs a position on the API - see 4. |

## 2. The fix: a second smoothing POLE on the peer feed (both multiplayer feeds)

The pose stream is interpolated between packets by netplay's play-out buffer, so the rpm the engine
is handed is piecewise LINEAR: continuous in value, with a slope corner at every packet (15/s) and at
every 32-rpm quantisation step. The worklet reads its params once per 128-sample block and advances
the crank at rpm/120, so a corner in the trajectory is a corner in the firing frequency - 15 Hz FM
plus AM sidebands.

* **One pole is not enough and more of one pole is not better.** `WorkletEngine`'s
  `setTargetAtTime(PEER_SMOOTH_TAU)` is 6 dB/oct: swept 30 -> 60 -> 90 -> 150 ms, the peer's 15 Hz AM
  share went 0.0417 -> **0.0261** -> 0.0242 -> 0.0307 and the pitch residual 34.55 -> 30.23 -> 30.16
  -> 28.71 Hz, i.e. past ~60 ms the lag only grows. Two cascaded poles at 30 ms each are 12 dB/oct:
  0.111 of the 15 Hz corner energy against 0.333 for the single pole, for the same ~60 ms group delay
  as one 60 ms pole.
* **`PEER_FEED_TAU = 0.03`, `EngineAudio.peerFeedSmooth(dt)`** - two cascaded one-poles on the
  slew-limited rpm/throttle, run in `setPeer()` (race) **and** in `update()`'s `peerFeed` branch
  (freestyle WATCH). The watch feed had **no smoothing at all**: it writes its params with `.value`
  (that is the local truck's tone, and it is not changed), so the 15 Hz piecewise-linear stream
  reached the worklet as a raw 60 Hz staircase. Both feeds prime the smoother states on their first
  frame instead of gliding from a stale state.
* Peer-only by construction: the local truck's feed never enters `peerFeedSmooth()`. Proven - the
  local render is **bit-identical** before and after (`-18.51 dBFS`, tilt `-4.56`, 15 Hz AM share
  `0.0207`, pitch residual `18.75 Hz`, shares `18.4/51.9/24.1/5.8`).

| metric (rev trace 1200 -> 5100 -> 1200, peer isolated, 6 s @ 48 kHz) | local | peer BEFORE | peer AFTER | watch BEFORE | watch AFTER |
|---|---|---|---|---|---|
| RMS dBFS | -18.51 | -18.97 | -19.02 | -18.58 | -18.65 |
| tilt dB/oct (100-4000 Hz) | -4.56 | -4.52 | -4.55 | -4.54 | -4.57 |
| band shares 30-160 / 160-500 / 500-2k / 2-8k | 18.4/51.9/24.1/5.8 | 21.9/42.9/29.3/6.2 | 21.6/42.9/29.8/6.2 | 17.7/45.7/30.6/6.1 | 18.0/45.9/30.0/6.2 |
| **15 Hz share of the AM spectrum** | **0.0207** | **0.0417** | **0.0197** | **0.0319** | **0.0303** |
| 15 Hz / 5-40 Hz modulation ratio | 0.0526 | 0.0926 | 0.0485 | 0.0817 | 0.0760 |
| pitch residual RMS (firing line, Hz) | 18.75 | 34.55 | 32.56 | 28.68 | 29.94 |
| pitch residual 15 Hz share | 0.0803 | 0.1206 | 0.1265 | 0.1131 | 0.0645 |
| pitch 15/30 Hz ratio | 0.660 | 1.364 | 1.359 | 1.533 | 1.128 |
| spectral flux mean / p95 | 0.2044/0.2709 | 0.2071/0.2760 | 0.2078/0.2771 | 0.2055/0.2693 | 0.2049/0.2757 |
| envelope depth per 0.25 s | 0.330 | 0.317 | 0.313 | 0.316 | 0.317 |
| pop layer (isolated) | -47.45 dBFS, 1 pop | -47.77, 1 pop | - | - | - |
| click metric (2.6x own p99) | 7 | 5 | 2 | - | - |
| cost | 0 nodes | - | 0 nodes, +30 ms on the note | - | 0 nodes, +30 ms |

Both multiplayer feeds now sit at or below the local truck's own 15 Hz modulation, the tone columns
did not move, and the constant-rpm renders are unchanged (`steadyP2` 15 Hz share 0.0085, pitch
17.31 Hz, before and after) - the smoother only acts on trajectories that are moving.

## 3. What cannot be judged offline

* Whether the 15 Hz line was what he actually heard. It is the only thing that measured different
  (level, tilt, band shares, pop layer, flux, beating and the bank were all equal), and it is now
  gone, but "sounds really bad" is a judgement no render can confirm. Two things a render cannot
  settle at all: the peer's note now trails its visible truck by ~30 ms more, and the peer voice is
  unpanned (below).
* The real wire is worse than the model in one way this harness could not reproduce: the modeller
  never starved its play-out buffer (0 held frames out of 360), because netplay's sender-clock filter
  re-times the knots and the delay slew (220 ms/s) absorbs the lateness. A starved buffer holds the
  last packet for a whole interval - a genuine ZOH step - and that is now the one remaining 15 Hz
  shape in the stream. It is a netplay change, not an audio one.

## 4. What still needs main.ts / netplay.ts (not edited here)

* **Position the peer voice (the real remaining multiplayer-only defect).** `setPeer(rpm, thr,
  gain)` takes a scalar attenuation and no position, so the peer's engine can only be routed to a
  gain -> `spatial.outsideIn`, dead centre. main.ts already has the ghost pose where it computes
  `peerDist`/`att` (`race.ensureGhost().root.position`), so the change is: an
  `audio.setPeerPose(x, y, z)` (or an optional 4th argument) called from the same frame hook, and a
  pooled HRTF panner on the peer chain in `audioSpatial.ts` with the same per-mix compensation your
  own engine gets. Until then, in the spatial mix the other truck is a centred, un-HRIR'd, slightly
  brighter double of your own engine - which is exactly what "a disjoint double" sounds like.
* **Starved packets.** netplay's `PoseBuffer.sample` holds the last packet when the play-out time
  passes it (`at >= last.t`) and when the span exceeds `POSE_MAX_SPAN_MS`. Both are ZOH steps in
  rpm; a span clamp that interpolates at a limited rate instead of holding would leave nothing for
  the audio to glaze over. No audio-side change can undo a held value.


# The other truck is a thing on the dirt now, and the wire has no hold left to step on

The fourth pass closed the 15 Hz corner and left two items it had measured and not fixed: the peer
voice was **dead centre, un-HRTF'd and un-compensated** (`peerGain -> spatial.outsideIn`, a plain
GainNode), and `PoseBuffer.sample` still **held** the newest packet when the play-out time had
passed it or the span was clamped — a zero-order hold in rpm that no audio-side filter can undo.

## 1. The peer engine is positional (pooled panner + the live mix's compensation)

* `SpatialMix.setPeerPose(x, y, z)` / `ensurePeerPanner()` (src/audioSpatial.ts) — **one pooled HRTF
  PannerNode** plus the same three biquads your own engine path carries (`SPATIAL_CAL.eq`: low
  shelf, mid peak, high shelf), built on the FIRST position and reused for the life of the graph
  (`clearPeer()` does not free it), into the OUTSIDE stage where the peer voice already went.
  Distance spec `SPATIAL_PEER = { ref: 200, roll: 0.85, max: 200 }`: **direction only** — main.ts
  already attenuates the peer with its own measured curve, and a second inverse rolloff would
  change the balance the level match was calibrated at. Position written on the 15 Hz source tick
  with the engine/exhaust/tyres, never per frame.
* `EngineAudio.setPeerPose(x, y, z)` (src/audio.ts) — called from main.ts's frame hook with the
  ghost root's world position (the truck you can SEE, already interpolated by the play-out
  buffer). It builds the pooled panner once, re-routes an already-built peer voice onto it, and
  multiplies the peer's position gain by `peerChainTrim()` = `PEER_CHAIN_TRIM` x the live camera
  mix's kernel trim (`SPATIAL_CAL.eq[kind].trim`) — the compensation your own engine's branch gets
  in `applyCamera`, which the peer skipped.
* **Matched exhaust tap** (+2 nodes): the local engine path's behind-the-cab tap measures **+0.44
  dB** in the spatial graph (`exhGain = 0` vs not, 6 s rev trace), a term the peer's route has no
  equivalent of. The peer gets the same 420 Hz low-passed copy into the same position gain
  (0.14 / (0.94 x 0.813) = 0.183 = the local tap/main ratio). Built only when the positional layer
  is live — flat there is no local tap to match.

**It pans** (offline, 48 kHz, peer isolated, `verbIn = 0`, listener at (0, 1.63, -8) facing +Z,
source 8 m away at the four sides; ILD = ch1 - ch0, ITD = cross-correlation peak):

| peer position | azimuth | ILD dB | ITD ms | xcorr | level dBFS |
|---|---|---|---|---|---|
| 56 deg right | 56.3 | **+3.11** | **-0.583** | 0.94 | -15.81 / -18.92 |
| 56 deg left | -56.3 | **-3.21** | **+0.563** | 0.93 | -16.38 / -19.59 |
| dead ahead | 0 | 0.00 | 0.000 | 1.00 | -17.76 / -17.76 |
| dead behind | 180 | 0.00 | 0.000 | 1.00 | -18.65 / -18.65 |

With the stadium reverb send live the same sweep reads 3.6 / -3.1 / 1.0 / 0.2 dB — the wet send is
stereo-wide and dilutes the dry cue, which is what the room does to a real source too. The ILD is
2-3 dB smaller than the 10-13 dB the layer's own white-noise check measured because an engine's
energy is at 100-500 Hz: at these frequencies the **ITD is the cue** (0.57 ms at 56 deg, close to
the 0.65 ms HRIR maximum), and the front/back pair is 0.89 dB down behind, not silent.

**The tone match holds with spatial ON** (prepareOffline, 6 s, 48 kHz, 60 Hz drive, world stems
disconnected, peer at the engine's own position so the kernel is the same, gain 1.0):

| graph | peer - local RMS | tilt delta | 2-8 kHz share (localhost / peer) | band shares |
|---|---|---|---|---|
| flat (`spatial:false`) | **-0.76 dB** | +0.21 dB/oct | 5.6 / 6.2 % | 17.6/52.9/23.9/5.6 vs 21/48/24.8/6.2 |
| **spatial ON (now)** | **-0.68 dB** | **+0.16 dB/oct** | 5.7 / 6.2 % | 15/60.3/19/5.7 vs 15.9/58.2/19.7/6.2 |

Before the matched tap the spatial graph read -1.33 dB / +0.31 dB/oct: the whole of the regression
was the local-only exhaust tap (-0.44 dB) plus -0.13 dB of kernel/EQ at a different elevation.
The residual -0.68 dB is the peer's 60 ms two-pole feed smoother lagging your own truck's drive —
it is the same in both graphs and it is the price of the 15 Hz corner fix.

**Node budget** (worklet path, `__AUDIO__.debug()`, one 6 s render with two net rounds — 0.2-1.2 s
audible, silent, 3.9-5.9 s audible again):

| t | nodes | liveNodes | persistentNodes | spatialNodes | peerNodes | panNodes | voice |
|---|---|---|---|---|---|---|---|
| 0.05 (panner built, no voice) | 105 | 84 | 85 | **34** | 0 | **4** | none |
| 0.5 / 1.15 / 2.2 | 121 | 100 | 101 | 34 | 16 | 4 | worklet |
| 3.8 (silent > 2 s -> clearPeer) | 121 | **84** | **85** | 34 | 0 | 4 | none |
| 4.3 / 5.8 (round 2) | 137 | 100 | 101 | 34 | 16 | 4 | worklet |

`spatialNodes` 30 -> **34** (+4, the pooled panner + its three biquads) and it stays 34 across both
rounds: the panner is built once and never again. `persistentNodes` returns to 85 between rounds
(peer voice + bank + tap = 16 nodes all given back), and the peer's RMS in the two rounds is
-19.24 / -18.91 dBFS against -62.1 dBFS in the silent gap. `createPanner` is already in
`COUNTED_FACTORIES`, so the panner and its biquads are in `debug().nodes` like everything else.

## 2. `PoseBuffer.sample` no longer holds

`POSE_CATCH_TAU_MS = 45` (0.67 of a packet interval). Three changes, one mechanism:

* past the newest packet the pose **keeps moving** at the rate the last two packets established,
  the offset saturating as `(1 - e^(-t/tau)) * tau / span` (`catchFrac`), so a truck that was
  mid-rev keeps its rev instead of freezing and then stepping a whole packet in one frame;
* a span longer than `POSE_MAX_SPAN_MS` (a stall, not jitter) replays at real speed for the clamped
  part and then **catches up past `b`** with the same saturating offset instead of holding on `b`;
* when the packets bracket the play-out time again, the difference between what was handed out
  last frame and what the brackets now say is carried as a **residual that decays** with the same
  time constant (`easeCatch`, 22 continuous fields, seeded so that frame repeats the previous
  value) — the ghost, and the engine note driven from it, eases onto the new anchor.

Wire model: 15 Hz packets, 32-rpm quantisation, 90-120 ms arrival jitter, every 7th packet N ms
late, 6 s of the rev trace played out at 60 Hz, per-frame second difference
`|rpm[i] - 2 rpm[i-1] + rpm[i-2]|` over the last 4 s:

| packet lateness | before: max d2 / rms d2 | after: max d2 / rms d2 | before: max d1 / rms d1 | after: max d1 / rms d1 |
|---|---|---|---|---|
| **160 ms** | **566.4 / 71.0 rpm** | **188.6 / 18.3 rpm** | 566.4 / 60.6 | 188.6 / 40.3 |
| 260 ms | 948.3 / 119.3 | 304.6 / 29.8 | 948.3 / 91.0 | 304.6 / 51.9 |
| 400 ms | 1496.9 / 213.1 | 474.2 / 51.8 | 1496.9 / 154.3 | 474.2 / 70.4 |

d2 rms is down **74 %** and the worst single frame **566 -> 189 rpm** (which the audio-side slew
limiter at 300 rpm/frame then covers completely; the old 566 was over it). The residual 188.6 is a
one-frame step that survives with zero jitter too (145.7) and grows with lateness — the sender-clock
offset filter in `push()` steps the knot timeline when a lower-latency path is discovered
(`off += (d - off) * 0.5`), which is a separate, deliberate behaviour and not a hold.

## 3. Still not judgeable without ears

* Whether a truck that pans is what he meant by "sounds bad". Every metric the last four passes
  matched is matched, and the two defects they named as remaining are now fixed and measured; the
  judgement of the result is not something a render can give.
* The peer now trails the ghost it belongs to by one more 15 Hz source tick (<= 66 ms) of position
  quantisation, exactly like your own engine already does behind the camera.
* Real-time audio-thread headroom on the phone with 4 more nodes (the panner + biquads) and 2 more
  while a peer is audible.

## 4. Traps

* **`prepareOffline` can only build ONE graph per page** (`if (this.built) return`). A second
  offline render on the same page silently renders silence, and its sample-bank connect fails with
  "cannot connect to an AudioNode belonging to a different audio context". Use one page load per
  render (results through localStorage), as the harness above does.
* **`setListenerPose` only STORES the pose.** The listener and the source positions reach Web Audio
  from `spatial.update()`, which `audio.update()` calls — a peer-only render that never calls
  `audio.update()` measures a source sitting on the listener's own origin (0 dB ILD, 0 ITD) and
  looks exactly like "the panner is not working".

# The replay's per-shot mix (the eight replay camera shots)

"Each camera angle should have unique audio based on where they are located". A replay shot is a
PLACE, so its sound is three things: **the listener is at the lens**, a **level balance**, and a
**tone + time shape**. `REPLAY_SHOT_MIX` in `src/audioSpatial.ts` is the single table;
`audio.setReplayShot(shot | null)` applies it ON A CUT and restores the live mix with `null`.

## How it is wired

* `main.ts` `pushReplayListener(mode)` runs every replayed frame: the 9 scalars of the shot's own
  camera pose (`replayCam.pose` position + forward, world up) go to
  `audio.setReplayListener(...)`. `SpatialMix.setListenerLock(true)` — set by
  `audio.setReplayShot` — makes `readCamera()` keep that pose instead of `__MJ.camera`, so the
  placement really is where the shot stands. Live, the listener goes straight back to the camera.
* `playReplayFrame` calls `audio.setReplayShot(replayCam.mode)` inside its shot-change branch (once
  per cut, never per frame), `startReplay` applies it at ramp 0 for the first frame, and BOTH
  `endReplay()` and the `!fr` ("footage ran out") branch of `playReplayFrame` call
  `audio.setReplayShot(null)` — a replay that ends on its own must not leave the profile stuck.
* The per-shot camera insert chain is chosen by `REPLAY_SHOT_MIX[mode].cabin`
  (`effectiveMix()`), so a shot can ask for the in-cab chain; VR still forces interior.

## The measured table (offline render, `prepareOffline`, native engine, 3600 rpm / 80 % / 12 m/s)

| shot | rms dBFS | engine branch | exhaust tap | wheel trim / shelf | crowd trim / delay | engine EQ lo/mid/hi dB | verb send | slap | outside |
|---|---|---|---|---|---|---|---|---|---|
| live (chase cam) | -16.26 | 0.764 | 0.140 | 1.00 / +5.0 | 0.700 / 0-17 ms | 3 / 4 / 4 | 0.460 | 37 ms / 0.26 | 1.00 / 0 dB |
| orbit | -16.63 | 0.741 | 0.140 | 1.10 / +5.0 | 0.735 / 2-19 ms | 4 / 4 / 3 | 0.414 | 41 ms / 0.27 | 1.00 / -1.0 |
| low | -14.07 | 0.596 | 0.087 | 2.80 / +10.0 | 0.385 / 12-29 ms | 9 / 3 / -11 | 0.345 | 52 ms / 0.31 | 1.05 / -1.5 |
| trackside | -16.98 | 0.550 | 0.112 | 0.85 / +5.0 | 1.400 / 8-25 ms | 4 / 5 / 0 | 0.667 | 68 ms / 0.49 | 1.12 / -3.0 |
| crane | -21.34 | 0.420 | 0.077 | 0.35 / +3.0 | 1.190 / 14-31 ms | 0 / 2 / -4 | 0.874 | 96 ms / 0.62 | 1.05 / -4.5 |
| wide | -26.26 | 0.321 | 0.056 | 0.22 / +2.0 | 1.680 / 20-37 ms | -1 / 1 / -6 | 1.012 | 110 ms / 0.68 | 1.10 / -5.5 |
| wheel | -14.46 | 0.474 | 0.063 | 3.60 / +12.0 | 0.245 / 16-33 ms | 11 / 2 / -16 | 0.276 | 58 ms / 0.34 | 1.05 / -2.5 |
| follow | -13.22 | 0.917 | 0.238 | 1.25 / +6.0 | 0.154 / 5-22 ms | 6 / 6 / 5 | 0.138 | 35 ms / 0.21 | 0.95 / -1.5 |
| chase | -12.85 | 1.009 | 0.294 | 1.15 / +6.0 | 0.070 / 6-23 ms | 7 / 6 / 5 | 0.064 | 30 ms / 0.14 | 0.90 / -2.0 |

13.4 dB of level spread and 20 dB+ of tilt spread across the eight; peaks 0.30-0.82 (the master
knee is 0.97), so nothing clips. The listener offsets that go with them (deliberate, documented in
`REPLAY_SHOT_MIX`): chase -1.40 m up, follow -0.90, wheel -0.35, low -0.25, everything else exactly
on the lens.

## Traps

* **Read a `DelayNode.delayTime` off a SILENT subgraph and the getter never refreshes.** In the
  live graph the four crowd delays read 0/5/11/17 ms for every shot until the crowd beds are
  actually running (`bedRun` 1, murmur/swell non-zero); with the chain carrying signal the same
  read gives 12/17/23/29 (low) and 20/25/31/37 (wide). The writes were always right — the offline
  render proved it — the READ is what lied. Force the beds up (`__AUDIO__.buildBeds()` +
  `setRun('running', …)` + a few `update()` calls) before believing a crowd-delay number.
* **A `setTargetAtTime` ramp is not visible in `.value` for ~2 time constants.** A per-shot table
  read 20 frames after a cut shows half-converged numbers (verb 0.564 for a 0.414 target); wait
  ~0.5 s of audio clock, or read the field (`wheelTrim`/`crowdTrim` are plain multipliers and are
  instant).
* **The replay's own audio needs BOTH the listener and a restore.** A profile left on is inaudible
  in a probe but obvious in play, and a replay that ends on its own never reaches `endReplay` —
  restore in `playReplayFrame`'s null branch too.
