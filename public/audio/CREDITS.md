# Audio credits & licences

## Shipped in `public/audio/`

| file | what | licence |
|---|---|---|
| `engine-worklet.js` | AudioWorklet firing-order combustion-pulse engine — blown, cammed big-block: race-cam idle chop + misfires, event-driven exhaust pops/crackle, rpm-tracking header formants, soft bouncing fuel-cut rev limiter (mono, mixed by the page) | MIT (this project) |
| `samples/band-*.wav` | five looping rpm-band cuts of **real** big-block / monster-truck / supercharged V8 exhaust, 1.5–1.7 s each, mono 16-bit 44.1 kHz, 708 KB total | **CC0 1.0** (source recordings, see the table below) |
| `samples/bank.json` | the bank manifest: per-band `refRpm` (the rpm that band plays at playbackRate 1.0) + the measured loop/spectral stats the bake produced | MIT (this project) |
| `crowd/*.mp3` | six **real** crowd recordings — `murmur`, `swell` (the two looping beds), `gasp`, `ohhh`, `roar`, `roarBig` — mono MP3, 24 kHz-decoded, 279,143 bytes total | **CC0 1.0** (see `crowd/CREDITS.md`) |
| `crowd/crowd.json` | the crowd manifest: per-role file, level trim, and the measured RMS / crest / band / loop-seam stats | MIT (this project) |
| `crowd/CREDITS.md` | the crowd's provenance: author, source URL, licence, the exact cut and every edit per file | — |
| `CREDITS.md` | this file — provenance, licences, design notes | — |
| `NOTES.md` | research pass + camera-mix design + every measured number from the supercharger / engine-level / camera-mode pass | MIT (this project) |

The engine note is a **hybrid**: the synth above is the pitch reference, and the five band WAVs
are the body/texture layer. The **crowd is real recordings too** (`crowd/`, see the section at the
bottom of this file) with the synthesised crowd kept as the offline fallback. Everything else in the
game is synthesised at runtime. Both banks are CC0, so they carry **no attribution obligation** — the
credits below are given because the
sources deserve them, not because the licence demands them.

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

**Decision: hybrid — keep the procedural firing-order synth as the note, add CC0 real recordings
as a texture layer.** The synth is the only thing that follows rpm *continuously* (idle 1200 →
redline 7000, 6:1) and it stays the pitch reference; the recordings are what synthesis cannot
invent (real exhaust texture, real cam-chop irregularity, real recorded airflow). Cost: 5 WAVs,
708 KB, 10 audio nodes, zero attribution obligation.

## The band bank — real recordings, CC0

Every band in `samples/` is a **cut of a real recording**, not a rendered or synthesised file.
All four source recordings are **CC0 1.0 Universal (public domain dedication)** on Freesound;
the CC0 deed was read off each sound's own page when it was downloaded.

| band | refRpm | cut from | author | licence | source |
|---|---|---|---|---|---|
| `band-idle.wav` | 1200 | *Big Block V8 Rev.mp3* — Ford 460 big-block V8, steady idle | Henaway | CC0 1.0 | <https://freesound.org/people/Henaway/sounds/127980/> |
| `band-low.wav` | 1800 | *Open header V8 cars idling and revving* — big-cam V8 on open headers, held rev | holderall | CC0 1.0 | <https://freesound.org/people/holderall/sounds/432508/> |
| `band-mid.wav` | 3030 | *240622_02 Monster Truck* — real monster truck, ~3030 rpm | phonoflora | CC0 1.0 | <https://freesound.org/people/phonoflora/sounds/742781/> |
| `band-high.wav` | 3465 | *240622_02 Monster Truck* — same truck, ~3465 rpm (later window) | phonoflora | CC0 1.0 | <https://freesound.org/people/phonoflora/sounds/742781/> |
| `band-redline.wav` | 5200 | *V-8_HotRod_BurnoutRun_113_2015.wav* — supercharged V8 hot-rod, full load | Ears68 | CC0 1.0 | <https://freesound.org/people/Ears68/sounds/260445/> |

CC0 1.0 Universal: <https://creativecommons.org/publicdomain/zero/1.0/> — no attribution
required, no share-alike, commercial use permitted. Nothing else in the repo is under a
copyleft audio licence (the GPL-3.0 and CC-BY-SA options in the table above were rejected for
exactly that reason).

### How each band was baked

1. Decode the source, take a 1.5–1.7 s window at the timestamp recorded in `bank.json` (`at`).
2. **High-pass at 200 Hz** (2nd-order Butterworth). Below the firing line these are far-field
   handheld captures: what lives there is 8–24 Hz of ground rumble and inharmonic partials that
   are *not* harmonics of the firing line (measured: the 460 idle has a 151 Hz partial that is
   not a harmonic of its 80 Hz line; the burnout's strongest partial is 127 Hz of track rumble).
   It would fight the synth's fundamental, so it goes.
3. **Trim the loop length to a whole number of periods** of the strongest partial in 230–900 Hz,
   so the pulse train wraps in phase.
4. **55 ms equal-power wrap crossfade** (cosine/sine) across the loop point.
5. **RMS-normalise** every band to 0.16 (−15.9 dBFS), with a peak ceiling of 0.89.
6. Write mono 16-bit 44.1 kHz.
7. **Bake rev 2 — de-throb + de-boom** (both operators CIRCULAR, so the loop seam stays continuous):
   a slow-gain envelope leveller (`gain = clamp(-0.9·20log10(rms_env/geometric mean), ±6 dB)`, 0.35 s
   Hann rms window, 0.20 s gain smoothing) on all five bands, which removes the level signature the
   loop was replaying 0.6 times a second (mid 160–320 Hz share 72.1 % → 44.9 %), plus a **zero-phase
   EQ on `band-mid` and `band-high` only** (−3 dB @ 240 Hz, σ 0.5 oct; +2 dB @ 1.4 kHz, σ 1 oct) that
   takes those two bands off their single 160–320 Hz partial, then renormalise to the same RMS.
   Numbers and the before/after table: `NOTES.md` §"the band loops carried a 0.6 Hz throb".

### Known limitation of these sources (measured)

The four sources above were fetched as **Freesound preview encodes** (`bb460_127980.mp3`,
`openheader_432508.ogg`, `mt_742781.ogg`, `burnout_260445.mp3` in `bank.json`), which are lossy
(~128 kbps class): their spectra brickwall at **16–19 kHz** (PSD re peak bin: −86 dB @16 kHz →
−98 @18 kHz → −117 @19 kHz on mid/high). More importantly the recordings themselves are far-field
phone/handheld captures with **no top octave at all** — 99.9 % of the energy sits below 6.2 kHz
(idle), 3.1 kHz (mid), 3.1 kHz (high), 5.3 kHz (redline), 12.5 kHz (low). No EQ can restore what is
not recorded, so a brighter texture layer needs **new source material**: the Freesound *original*
WAV/FLAC downloads (a login is required; the previews are what ships) or, better, a lossless CC0
big-block recording with real content past 10 kHz — cut 3–4 s loops from it rather than these
1.4–1.7 s windows.

`refRpm` is the rpm the recording was actually running at, measured — so a band at playbackRate
1.0 **is** a real V8 at that rpm. The chain of `refRpm`s is 1200 / 1800 / 3030 / 3465 / 5200, and
the worst playbackRate any band is asked for across 1200–7000 rpm is √(next/this) ≤ 1.30 — the
formants never slide far enough to hear a pitch-shifted recording.

### Why the recordings are the BODY and not the note

These are far-field captures (a handheld recorder 10–300 m from the truck). Measured with a
whitened harmonic comb and with YIN, each gives **one** dominant partial and almost no harmonic
comb — there is no note to pitch-track, and stretching one partial across 6:1 rpm is exactly the
"chipmunk" smear that makes sample-based engine audio sound worse than synthesis. So:

- **the worklet synth is the pitch reference** — the firing line sits at exactly `rpm/60*4` Hz
  and tracks rpm continuously; it owns the blower whine, the exhaust pops and the rev limiter;
- **the bank is the body** — five bands mapped across the rpm range, equal-power crossfaded
  between neighbours (`cos²+sin²=1`, so the level does not dip ~3 dB in the middle of a fade —
  that dip is the "banding" you hear in a linear crossfade), `playbackRate = rpm / refRpm`
  clamped to 0.72–1.46, and the whole layer driven by load and rpm:

      layerGain = 0.62 * (0.16 + 0.44 * load + 0.36 * min(1, rpm/7000))

  Quiet at idle on purpose (the synth's race-cam chop is the idle note; a loud recording down
  there just muddies the 80 Hz firing line), opening up with revs and load.
- While the bank is live the synth's exhaust **body** is trimmed to 0.70 (`bodyGain` param of the
  worklet, or the two noise stems on the native path) so the two do not simply add into mush.
  The blower whine, the pops and the limiter bounce are *not* behind that trim.

### Fallback — the game never loses its engine note

`src/audioSamples.ts` `loadSampleBank()` never throws and never rejects: no network, a 404, a
host that does not serve `public/`, a decode error, a context that refuses a buffer — every one
of them resolves to `{ bank: null, reason }`. The caller then keeps the pure synthesiser and
leaves `bodyTrim` at 1. `bank.json` is optional (the band list is baked into the source as
`DEFAULT_BANDS`), a band that fails to decode is simply skipped (`partial: 4/5` still runs), and
only a bank with zero decoded bands disables the layer entirely.

### Measured: what the hybrid does to the numbers

48 kHz offline render in Chromium against the shipped `engine-worklet.js` + `audioSamples.ts`
(`bodyGain` 1.0 / no bank = **before**; `bodyGain` 0.70 + bank = **after**), 3 s windows, pops
measured by rendering the pop layer alone (`popGain=1` minus `popGain=0`) and counting bursts.

| state | rms before→after | crest before→after | centroid before→after | firing-line dominance before→after | pops/s (unchanged) |
|---|---|---|---|---|---|
| idle 1200 rpm | 0.0510 → 0.0440 | 5.22 → 5.89 | 158 → 275 Hz | 9.7 → 4.6 | 1.82 |
| mid 4000 rpm | 0.1334 → 0.1162 | 3.26 → 3.79 | 322 → 389 Hz | 29 → 79 | 0.45 |
| high 5500 rpm | 0.2278 → 0.1855 | 3.73 → 4.69 | 487 → 582 Hz | 262 → 53 | 0.91 |
| redline 7000 rpm | 0.2222 → 0.1866 | 3.85 → 4.90 | 600 → 744 Hz | 328 → 111 | 5.45 |
| overrun (lift from 5500) | 0.0779 → 0.0788 | 5.95 → 5.28 | 381 → 489 Hz | 0.7 → 1.5 | 2.69 |
| throttle stab from idle | 0.0959 → 0.0979 | 4.91 → 4.47 | 289 → 523 Hz | 1.8 → 5.0 | 1.29 |

Firing-line dominance is the spectral peak in ±3 bins of `rpm/60*4` Hz over the median of the
spectrum between f/2 and 2f (f/12 notch around the line excluded).

Two things to read out of that table:

- **The pop layer is untouched by the bank** — every pops/s figure is identical before and after,
  because the pops are generated inside the worklet and the bank never enters the pop path.
- **The firing line is still dominant but less lonely** (idle 9.7→4.6, high 262→53). That is the
  expected and accepted cost of the recordings: they put real broadband exhaust energy in the
  octave around the line, which raises the median the ratio is taken against. The line itself is
  unchanged (the synth owns it, at the same frequency and level) — the spectrum around it is
  simply no longer empty, which is what a real engine sounds like. At 4000 rpm dominance actually
  *improves* (29→79) because the `mid` band's recorded firing line lands on the synth's.

rpm sweep, 900 → 7000 → 900 rpm over 12 s (the banding / click test):

| | before (synth only) | after (hybrid) |
|---|---|---|
| worst level notch vs its own 0.6 s average | **−19.95 dB** | **−5.34 dB** |
| worst level bump | +4.23 dB | +2.40 dB |
| largest sample-to-sample step | 0.1832 | 0.1839 |
| largest step relative to local 5 ms peak | 0.399 | **0.295** |
| NaN / clipped samples | 0 / 0 | 0 / 0 |

The hybrid is *smoother* than the synth alone on the metric that matters: the −19.95 dB notch
happens in the rev-limiter fuel-cut gaps at the top of the sweep, and the recordings filling
those gaps is precisely the point of the layer. The worst relative step goes **down** (0.399 →
0.295), i.e. no click is introduced at a band boundary — the fade is 40 ms and the two bands are
never summed to more than constant power.

Isolating the bank by subtracting two renders of the *same* synth (bodyGain 0.70, with and
without the bank) shows how much of the mix the recordings are actually carrying:

| state | bank layer rms | bank centroid | bank share of mix rms |
|---|---|---|---|
| idle 1200 | 0.0199 | 498 Hz | 45 % |
| mid 4000 | 0.0672 | 507 Hz | 58 % |
| high 5500 | 0.0896 | 852 Hz | 48 % |
| redline 7000 | 0.0948 | 1089 Hz | 51 % |

### Node budget

The bank costs **10 nodes** (5 `AudioBufferSourceNode`s + 5 `GainNode`s — the layer's overall
level is folded into the crossfade gains, so there is no bus node). Measured in the live page
(`window.__AUDIO__.debug()`):

| path | live nodes | how measured |
|---|---|---|
| desktop / worklet + bank (what the player's desktop runs) | **50** | live page, `__AUDIO__.debug().liveNodes` |
| desktop / worklet, no bank (bank failed to load) | 39 | offline harness, `worklet: ok samples: skipped` |
| iPhone / native + bank (plain http over LAN) | **54** | offline harness, `worklet: skipped samples: ok` |
| worst case: native, no worklet and no bank | 50 | offline harness, both skipped — still plays, no NaN |

"Live" is every node the context has made minus the ones retired: the 11-node native engine the
worklet replaces, and on the worklet path the 10-node intake / exhaust-rasp / blower stem block
(the worklet renders those itself, so the sources are stopped and the connections dropped). Both
paths stay under 55. The camera-mode pass added the two insert chains (7 nodes), the cabin bus
(1), the cabin voices (8) and the master soft-knee (1) = +17, and paid for them with those 10
retired stems plus the 6 the bank already retired. Full accounting in `NOTES.md` §4.3.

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
rotor-pass growl and a narrow noise band riding the mesh frequency for the mechanical edge.

**Level (dialled back ~4-8 dB, load-dependent).** `BLOWER_TRIM` was 0.068, measuring -16 dB under
the firing line at 4000 rpm — but since the mesh frequency is exactly **6 x the firing
frequency** at every rpm it also sat on a firing harmonic, and in loudness terms it was only
-16 dB under the *whole A-weighted mix* at 4000-7000 rpm (over a fifth of everything above 2 kHz).
It is now 0.040 with a **load** term, because a roots/twin-screw only howls while it is pumping
against manifold pressure (the same low-load gear-whine behaviour a crank gear train shows):

    blowerAmp = 0.040 * (0.16 + 0.84 thr) * (0.26 + 0.74 rn) * (0.72 + 0.28 load) * min(1, rpm/300)

Measured by rendering with and without the blower and differencing (the band ratio is useless —
see `NOTES.md` §1.1): the blower is now **-10.3 dB** at the 1200 rpm idle (5 % throttle),
**-6.4 dB** at 4000 rpm / 15 % throttle, **-4.7 dB** at 4000 / 50 %, **-3.5 dB** at 5500 / 80 %
and **-4.0 dB** at the 7000 rpm limiter, all relative to the pre-change blower. Share of total
engine energy 0.34 % -> 0.03 % at idle, 1.47 % -> 0.58 % at redline. `WORKLET_REV` is now 6 so the
new curve cache-busts past a returning player's (and the PWA's) copy of the old worklet.

A throttle stab arms a short belt "chirp" (the 3rd partial jumps for ~30 ms) — an amplitude
emphasis, not a pitch ramp, so the pitch itself always follows rpm on the same sample.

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
run. Pops land on the engine bus, so they get the page's stadium convolver plus a
short in-worklet 27/53 ms slap; a pop ducks the blower 50 % for ~0.12 s so the crackle owns the
mix. The convolver send is now per camera (`NOTES.md` §3): 0.46 trackside, 0.05 in the cab, and
the worklet's `popGain` is trimmed to 0.55 in the cab so the crackle arrives as a duller thump.
The worklet's `popGain` param trims the whole layer (0 = off) without changing the engine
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
generated stadium impulse response (1.7 s bowl, exponential -2.7/s, discrete early taps at
31-103 ms, sent per camera — 0.46 trackside / 0.05 in the cab), landing/crush impacts (dirt or
metal), tyre scrub and chassis bottom-out. On the **native path** (`NativeEngine`, i.e. an iPhone
over plain `http://<lan-ip>:8777`) the same event model is built from one-shot nodes on the audio
clock — a throttle-stab bark (1-3 cracks) and an overrun crackle whose exponential-ish gaps
(25-130 ms) tighten with rpm, armed by lifting off above 2200 rpm. The stadium reverb impulse is
generated in code (decaying noise + early reflection taps); nothing is sampled.

## Camera mixes: exterior vs onboard (third-person / in-car)

The engine is mixed through one of two insert chains off `engMix`, crossfaded over 120 ms when the
camera moves — the mode is read from `__MJ.state().camMode` at 4 Hz inside `audio.update()`, so
`main.ts` needs no hook. `CAM_MIX` in `src/audio.ts` is the single table:

| | exterior (`chase` / `free`, trackside) | interior (`onboard`, in the cab) |
|---|---|---|
| engine level | x0.94 | **x1.50 (+4.1 dB)** |
| room send into the bowl convolver | **0.46** | 0.05 |
| top end | high shelf +3.6 dB @ 2.4 kHz | cabin low-pass 6.6 kHz (Q 0.8) |
| body | — | +5 dB standing-wave peak @ 118 Hz, Q 1.1 |
| early reflection | 37 ms tap at 0.26 (the slap off the far stand) | off |
| crackle (`popGain`) | 1.0 | 0.55 (duller, more mechanical) |
| machinery | — | valvetrain clatter (LFO at crank rate), induction honk, driveline mesh + tyre rumble taps |

Measured (shipped graph, offline): interior is +4.2 / +5.1 / +3.7 dB over exterior at idle / mid /
redline; the exterior tail is 3x longer (-30 dB at 0.52 s vs 0.16 s) and 15 dB louder 250 ms after
a burst; the crossfade adds no click (max sample step inside the fade 0.075 vs 0.072 for the
signal's own peaks); max peak anywhere 0.959 with a 0.97 master soft-knee ceiling; interior
mechanical layer sits -15.7 to -18.5 dB under the cab mix. Full tables, method and the research
behind each choice: `NOTES.md`.

## Prior art and research references (this pass)

- Doerfler & Wyse, *Physics-Informed Neural Engine Sound Modeling with Differentiable Pulse-Train
  Synthesis* — <https://arxiv.org/html/2603.09391v1> — pulse train + resonator exhaust, DCFO.
- Doerfler & Wyse, *Analysis-Driven Procedural Generation of an Engine Sound Dataset* —
  <https://arxiv.org/html/2603.07584v2> — engine orders (integer **and half** orders) + noise.
- Audiokinetic / Wwise, *Engine Sound Modeling: From Sampling to Granular Synthesis in Wwise* —
  <https://www.audiokinetic.com/en/blog/engine-sound-modeling-from-sampling-to-granular-synthesis-in-wwise/>
  — the sample-loop vs granular routes (this project uses the sample route: 5 rpm bands,
  equal-power crossfades).
- Axces Acoustics, *Exhaust Silencers Explained* —
  <https://axces.com/knowledge/exhaust-silencer-types-explained> — absorptive (HF) vs reactive
  (LF resonance) silencing, which is the model for the cabin EQ.
- Gear Solutions, *Optimizing Gear Macro and Microgeometry To Minimize Whine* —
  <https://gearsolutions.com/features/optimizing-gear-macro-and-microgeometry-to-minimize-whine-and-maximize-robustness-for-a-diesel-engine-application/>
  — gear whine is worst at low rpm and low load (why the blower whine is now load-dependent).
- No code or audio was taken from any of these; they are read-only references for the design, and
  the two MIT projects already credited above (`engine-sound-synth`, `engine-sim`) remain the only
  implementations this audio is modelled on.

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

## The crowd — real recordings, CC0 (`crowd/`)

The crowd used to be synthesised (independent noise sources × gliding formants per band, baked into
`AudioBuffer`s in `src/audioWorld.ts`). Played back, it never stopped sounding like surf rather than
people: the player's verdict was *"the crowd noise does not sound like real crowd cheer"*. Every
crowd sound in the game is now a **real recording of a real crowd**, and the synthesis is kept only
as the offline fallback.

The full provenance (author, source URL, the exact cut, every edit, the measured levels) is in
**`crowd/CREDITS.md`** — it travels with the audio. Summary:

| file | role | source | author | licence |
|---|---|---|---|---|
| `crowd/murmur.mp3` | ambient bed under a run (loops) | *CRWDReac-SOCCER_Millerntor Stadium Crowd Reaction General Ambience 01* (FC St. Pauli, 29,546 fans) | itmightgetloud | CC0 1.0 |
| `crowd/swell.mp3` | "the crowd is interested" bed (loops) | *AF Crowd Cheer Clapping LOOP* | mglennsound | CC0 1.0 |
| `crowd/gasp.mp3` | collective gasp | *Crowd shock* | deleted_user_2104797 | CC0 1.0 |
| `crowd/ohhh.mp3` | the deflated "ohhh" | *crowd `oh - - disappointed* | mrrap4food | CC0 1.0 |
| `crowd/roar.mp3` | the house off its seats, 4.15 s (the 1.9 s tail is the graph's envelope) | *R08-24-Large Crowd Screaming and Whistling* | craigsmith | CC0 1.0 |
| `crowd/roarBig.mp3` | the big one, 5.30 s (the 1.9 s tail is the graph's envelope) | *R08-24-Large Crowd Screaming and Whistling* (loudest sustained moment) | craigsmith | CC0 1.0 |

All six are Freesound sounds whose own sound page was read (licence line) when the file was
downloaded: **CC0 1.0 Universal** — no attribution required, no share-alike. Sources:
`freesound.org/s/829454`, `/s/678542`, `/s/324898`, `/s/619007`, `/s/480725`.

**Cost: 279,143 bytes (273 KB) of audio + 7 KB of manifest** — mono MP3, beds at 22.05 kHz / 64 kbps
(decoded at 24 kHz, so 24 s of crowd is ~2.3 MB of RAM instead of ~4.6 MB), the four reactions at
44.1 kHz / 96 kbps. Measured in the shipped graph, the whole change is **+0.3 dB** on the bed and
**0 clips**: every measured crowd-vs-engine relationship is unchanged (see `NOTES.md` §"The crowd is
a real recording now").

**What was done to each file** (details per file in `crowd/CREDITS.md`): a window cut from the source
recording, 2-pole high-pass at 100–110 Hz, a low shelf (+6 dB @ 300 Hz reactions, +7/+8 dB @ 250 Hz
beds) and a small +2 dB air shelf to give the phone recordings the stadium weight they lack, an
equal-power wrap crossfade for the two beds (loop point nudged to the smallest adjacent-sample step),
and for the beds a memoryless soft limiter to reach the synthesised buffer's active RMS. No pitch
shifting, no time stretching, no resynthesis, no layering of one crowd over another.

### How the crowd is wired (`src/audioSamples.ts`, `src/audio.ts`)

* `loadCrowdBank(ctx, baseUrl)` — the same fetch → `decodeAudioData` → never-throw shape as the
  engine's `loadSampleBank`, one file per role, `crowd.json` optional (a built-in `DEFAULT_CROWD` is
  the fallback list). Any role that cannot be fetched or decoded is simply left out.
* `audio.ts` starts the fetch when the graph is built (inside the unlock gesture) and awaits it in
  `prepareOffline`; `worldBuffer(kind)` hands out the recording when one exists and **bakes the
  synth buffer otherwise**, so a missing asset costs one sound, never the crowd and never silence.
  The two looping beds are rewired onto the recordings when they land (`rebuildCrowdBed`), because an
  `AudioBufferSourceNode`'s buffer cannot be reassigned after `start()`.
* The per-role **gain trim** in `crowd.json` (×1.05 to ×1.70) is applied by `crowdGain()` **only** to
  roles served by a real recording: the synth buffers are already normalised in `audioWorld.ts`, so
  the fallback path plays at the untrimmed gains.
* `debug()` reports `crowdSamples` (`'ok'` / `'partial: n/m'` / a reason), `crowdRoles`,
  `crowdBytes` and `crowdHits` (voices served by a recording instead of a bake).
