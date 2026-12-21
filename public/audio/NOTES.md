# Engine audio: research, camera mixes, and what was measured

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
