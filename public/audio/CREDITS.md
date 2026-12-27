# Audio credits & licences

## Shipped in `public/audio/`

| file | what | licence |
|---|---|---|
| `engine-worklet.js` | AudioWorklet firing-order combustion-pulse engine — blown, cammed big-block: race-cam idle chop + misfires, event-driven exhaust pops/crackle, rpm-tracking header formants, soft bouncing fuel-cut rev limiter (mono, mixed by the page) | MIT (this project) |
| `CREDITS.md` | this file | — |

**No audio sample files are shipped.** Every sound in the game is synthesised at runtime, so
there is no attribution requirement and no payload to download.

## Engine-audio options evaluated (deep dive)

| # | project | licence | how it plugs in | realism | verdict |
|---|---|---|---|---|---|
| 1 | [rawcommit-dev/engine-sound-synth](https://github.com/rawcommit-dev/engine-sound-synth) | **MIT** | Web Audio + AudioWorklet, no build step; firing-order/bank/per-cylinder-variance model, also exports seamless RPM loops | high — the reference for this model | **adopted as the model**; `engine-worklet.js` + `src/audioEngine.ts` are an independent re-implementation |
| 2 | [Antonio-R1/engine-sound-generator](https://github.com/Antonio-R1/engine-sound-generator) | **MIT** | AudioWorklet + a WASM module (C++), three.js-oriented listener; physically-informed waveguide (Baldan et al., SIVE 2015) | high, but heavier: extra WASM asset, build step, repo unmaintained | rejected — a second binary to ship for a timbre the pulse model already reaches |
| 3 | [ange-yaghi/engine-sim](https://github.com/ange-yaghi/engine-sim) | **MIT** | desktop C++/Qt app doing a real combustion simulation; not a web library, only usable offline to bake loops | very high (it simulates the engine) | rejected at runtime — baked loops cannot follow rpm continuously the way the live synth does |
| 4 | [geoffmyers/engine-sound-lab](https://github.com/geoffmyers/engine-sound-lab) | **GPL-3.0-or-later** | Web Audio, 70 real-vehicle presets, full drivetrain sim | very high | **rejected on licence** — copyleft would apply to the whole bundle |
| 5 | [Sonniss GDC Game Audio Bundle](https://gdc.sonniss.com/) | royalty-free, no attribution | download + decode to `AudioBuffer`s | real recordings | rejected — 7–27 GB archives, far past a ≤ 2 MB audio budget; a fixed recording can't track 1200→7000 rpm |
| 6 | Freesound CC0 recordings (e.g. `holderall/432508`, `wikusv/232272`, `overmedium/651534`) | **CC0** | fetch → decode → granular / multi-layer playback | good, but they are "idle and rev" clips, not steady-state loops | rejected — download needs a freesound account/API token, and pitch-shifting one rev clip across 6:1 rpm smears badly |
| 7 | [OpenGameArt "racing car engine sound loops"](https://opengameart.org/content/racing-car-engine-sound-loops) | **CC0** | 6 WAV loops, 55–76 KB each, directly downloadable | low — cut from one 4-cylinder start-up clip, "pitch adjusted", a different pitch per file | rejected on quality: no big-block character, no rpm continuity |
| 8 | [OpenGameArt "Generic V8 Engine Sound"](https://opengameart.org/content/generic-v8-engine-sound) | **CC-BY-SA 4.0** | 300 KB zip, accel + decel WAVs | medium | **rejected on licence** — share-alike propagates to anything mixed with it; one-shot accel/decel clips can't hold a steady rpm |

**Decision: keep the procedural firing-order synth, ship no samples.** It is the only option that
follows rpm *continuously* (idle 1200 → redline 7000, 6:1), needs no download, carries no
attribution obligation, and costs 19 KB.

## `engine-worklet.js` — firing-order combustion-pulse engine

Independent implementation of the "one pulse per cylinder firing, on the audio clock" model
used by racing games (the Forza / Turn-10 approach: pulse train in firing order → per-bank
exhaust → waveshape → EQ → noise stems).

Modelled on, and credited to:

- **engine-sound-synth** — https://github.com/rawcommit-dev/engine-sound-synth — **MIT**
  © RawCommit. The firing-order / bank / per-cylinder-variance / exhaust-waveguide parameter
  model and the "pulse = kick drum played very fast" framing come from this project. No source
  code is copied: `engine-worklet.js` is a smaller, self-contained re-implementation written for
  this game (single file, no imports, no preset blob).

## The two engine backends (`src/audioEngine.ts`)

- **`WorkletEngine`** — `public/audio/engine-worklet.js`. One pressure pulse per firing at its real
  crank angle, per bank, with deterministic per-cylinder charge strength / header delay /
  blowdown length / crank-angle variance (the race-cam chop), an unstable idle (9.6 + 13.1 Hz
  lope, misfire dropouts), three exhaust formant peaks that track the firing line, an asymmetric
  overdrive (even + odd orders), a chest low shelf, a crank-order sub, a per-firing sub-bass
  thump, tracking low-pass and high-pass, throttle-gated intake growl, inter-pulse turbulence,
  high-rpm exhaust flutter, a belt-driven supercharger whine, a soft bouncing fuel-cut rev
  limiter and the event-driven **exhaust pop / crackle layer** described below. Used whenever
  `ctx.audioWorklet` exists (desktop, https, installed PWA).
- **`NativeEngine`** — stock nodes only: two `OscillatorNode`s carrying `PeriodicWave`s whose
  partials are the Fourier series of each bank's real pulse train (160 partials, built at first
  unlock) into a tanh waveshaper, a tracking low-pass, a chest low shelf and a peaking EQ. 11
  nodes, no per-frame allocation. **This is what an iPhone gets over plain
  `http://<lan-ip>:8777`**, because `BaseAudioContext.audioWorklet` is secure-context only.

## Supercharged, not turbocharged

There is no turbo anywhere in the audio: no spool, no lag, no turbine whistle (the old
high-rpm "scream" noise band that ramped in above 0.62 of redline is gone). The engine is
belt-driven blown, so the whine is a pure function of crankshaft rpm:

    whineHz = rpm / 60 * lobes * pulleyRatio = rpm / 60 * 8 * 3.0 = rpm / 60 * 24 = 0.4 * rpm

(4-lobe twin-screw rotors, 2 rotors = 8 mesh events per rotor revolution, overdriven 3.0x off the
crank — 7.5" crank pulley : 2.5" blower pulley). That is 480 Hz at the 1200 rpm idle, 1600 Hz at
4000, 2800 Hz at 7000, with gear-mesh partials at 2x (5.6 kHz at redline) and 3x, a half-order
rotor-pass growl and a narrow noise band riding the mesh frequency for the mechanical edge. It
is mixed low: measured -16 dB under the firing line at 4000 rpm. A throttle stab arms a short
belt "chirp" (the 3rd partial jumps for ~30 ms) — an amplitude emphasis, not a pitch ramp, so
the pitch itself always follows rpm on the same sample.

## Exhaust pops / crackle: events, not a metronome

A pop is a pool voice (max 6 concurrent): a 5-15 ms broadband burst through its own resonant
bandpass (150-900 Hz, Q set by the decay), a 0.25-0.7 ms click, and a 52-78 Hz thump on the
big ones. Pops are fired by EVENTS, never on a fixed rate:

| event | pops | spacing |
|---|---|---|
| throttle stab (throttle jumps > 0.25) | 1-3 (+1 above half revs) | 16-58 ms, irregular |
| lift-off above 2000 rpm (overrun) | clusters of 1-4, window 0.45-2.2 s, thinning out | 11-45 ms inside a cluster, gaps growing with the overrun age |
| rev-limiter fuel cut | 1 per bounce (bright: 1.5-3.8 kHz, 1.6 kHz+ click, thump) | one per 200 ms bounce |
| idle misfire (a charge that failed to light) | 1, dull 150-670 Hz "pfft" | 10-45 ms after the misfire |
| big throttle change above 4200 rpm | 1 | 4-34 ms |
| high-rpm, part-to-full throttle | sparse lean pops, ~1/s at the limiter | 5-35 ms |

Inter-arrival times come from a seeded RNG (`0x51ed270b`) so a render is bit-identical every
run. Pops land on the engine bus, so they get the page's stadium convolver (0.34 send) plus a
short in-worklet 27/53 ms slap; a pop ducks the blower 50 % for ~0.12 s so the crackle owns the
mix. The worklet's `popGain` param trims the whole layer (0 = off) without changing the engine
note — the headless harness renders the pop layer ALONE as `render(popGain=1) - render(popGain=0)`.

Measured (48 kHz offline render, 3.3 s windows): idle 1.5 pops/s, 4000 rpm part throttle
0.6/s, overrun after a lift-off 7.5/s (peak 0.44), throttle stab 6.7/s in the first 0.6 s (peak
0.41), 7000 rpm on the limiter 7.8/s (16 limiter pops + 2 lean). Pop-layer peak stays under the
0.72 soft-knee, so nothing clips.

## Idle: a lumpy race cam, not a sine

- Every cylinder has its own charge strength (0.58-1.44), blowdown length (0.84-1.18), header
  temperature and crank angle (+-20 deg at idle), so no two firings are identical.
- A 9.6 Hz + 13.1 Hz sub-harmonic lope drags both the firing level (+-15 %) and the crank rate
  (+-1.1 %). It is full strength at the 1200 rpm idle and dies out by 3600 rpm.
- Cylinders occasionally fail to light (~3 % of firings at idle): a weak cough, then the
  unburnt charge lights in the header 10-45 ms later as a soft pop.

Result: idle crest factor 2.1 -> 6.0, spectral centroid 82 -> 159 Hz, pop peak 0.26.

## Rev limiter: a soft fuel-cut bounce, not a gate

The limit is a fuel cut on the audio clock, not amplitude chopping:

- 5 Hz bounce: 45 % of each 200 ms cycle is fuel-off, so the gaps are 90 ms
  (~10 cut events in 2 s at redline).
- The cut edge is a one-pole smoothed envelope (3 ms), so the gain can never step: the
  combustion path falls to 0.16 of its level and recovers. Injectors stop firing during the gap.
- The crank sags 1.2 % while the fuel is cut, so the note's pitch dips — that is what reads as
  rpm bouncing off the chip.
- Each cut fires a pop through the pop pool (resonant bandpass 1.5-3.8 kHz, click + thump):
  the unburnt charge in the pipes lighting off.
- The belt-driven blower keeps turning through the cut (it only ducks 35 %), which is what makes
  the gap sound like a fuel cut instead of a gate slamming shut.

Around the engine (`src/audio.ts`): intake roar, exhaust rasp band, supercharger whine, per-gear
transmission whine, dirt/tyre rumble (speed + wheel slip + contact), air-time wind, crowd bed,
generated stadium impulse response (convolver at a 0.34 engine send, so the crackle lands in the
bowl), landing/crush impacts (dirt or metal), tyre scrub and chassis bottom-out. On the **native
path** (`NativeEngine`, i.e. an iPhone over plain `http://<lan-ip>:8777`) the same event model is
built from one-shot nodes on the audio clock — a throttle-stab bark (1-3 cracks) and an overrun
crackle whose exponential-ish gaps (25-130 ms) tighten with rpm, armed by lifting off above
2200 rpm. The stadium reverb impulse is generated in code (decaying noise + early reflection
taps); nothing is sampled.

## iOS / Safari notes (why the audio was silent on iPhone)

The `AudioContext` is **never constructed at boot**. `src/audioIOS.ts` creates it lazily inside the
first real user gesture (`touchend` / `pointerup` / `click` / `keydown`, capture phase on
`document`), plays a 64-frame buffer of silence in that same handler to open the hardware output
path, and only then lets `audio.ts` build the graph — a context constructed before a gesture stays
`'suspended'` for the life of the page on iOS, no matter how often `resume()` is called later.
`navigator.audioSession.type = 'playback'` (Safari 17+) is set when available so the hardware
ring/silent switch does not mute Web Audio. `visibilitychange`, `focus` and `pageshow` re-check and
resume; iOS's non-standard `'interrupted'` state (call, Siri, mute switch) is repaired on the next
gesture. A small non-blocking **TAP TO ENABLE SOUND** pill is shown while `state !== 'running'`
and fades out once a gesture has unlocked the context.
