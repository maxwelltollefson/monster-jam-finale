# Audio credits & licences

## Shipped in `public/audio/`

| file | what | licence |
|---|---|---|
| `engine-worklet.js` | AudioWorklet firing-order combustion-pulse engine — supercharged big-block, soft bouncing fuel-cut rev limiter (mono, mixed by the page) | MIT (this project) |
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
  crank angle, per bank, with deterministic per-cylinder header delay / level / pitch variance,
  per-bank exhaust overdrive + formant, a biased (even-harmonic) overdrive, a chest low shelf, a
  crank-order sub, tracking low-pass and high-pass, intake noise, exhaust rasp, a belt-driven
  supercharger whine and a soft bouncing fuel-cut rev limiter. Used whenever `ctx.audioWorklet`
  exists (desktop, https, installed PWA).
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

## Rev limiter: a soft fuel-cut bounce, not a gate

The limit is a fuel cut on the audio clock, not amplitude chopping:

- 5 Hz bounce: 45 % of each 200 ms cycle is fuel-off, so the gaps are 90 ms
  (~10 cut events in 2 s at redline).
- The cut edge is a one-pole smoothed envelope (3 ms), so the gain can never step: the
  combustion path falls to 0.16 of its level and recovers. Injectors stop firing during the gap.
- The crank sags 1.2 % while the fuel is cut, so the note's pitch dips — that is what reads as
  rpm bouncing off the chip.
- Each cut fires a brighter exhaust pop (bandpass 2.6-4.5 kHz, 16 ms decay): the unburnt charge
  in the pipes lighting off.
- The belt-driven blower keeps turning through the cut (it only ducks 35 %), which is what makes
  the gap sound like a fuel cut instead of a gate slamming shut.

Around the engine (`src/audio.ts`): intake roar, exhaust rasp band, supercharger whine, per-gear
transmission whine, dirt/tyre rumble (speed + wheel slip + contact), air-time wind, crowd bed,
generated stadium impulse response (convolver), landing/crush impacts (dirt or metal), tyre scrub,
chassis bottom-out, and an **overrun crackle** layer — narrow high-Q noise pops gated on the audio
clock, armed by lifting off the throttle above ~2200 rpm, 45–140 ms apart and brighter with rpm —
which works on both engine backends because it lands on the engine bus. The stadium reverb impulse
is generated in code (decaying noise + early reflection taps); nothing is sampled.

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
