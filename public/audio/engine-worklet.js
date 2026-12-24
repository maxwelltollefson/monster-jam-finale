/*
 * Monster Jam · engine-worklet.js
 *
 * Firing-order combustion-pulse engine for the AudioWorklet thread: a blown, cammed 1500 hp
 * big-block on open headers, idling and screaming inside a stadium.
 *
 * Model (the "one kick per cylinder firing" approach used by Forza/Turn-10 style car audio and
 * by the MIT-licensed https://github.com/rawcommit-dev/engine-sound-synth, which this file is an
 * independent re-implementation of — see CREDITS.md):
 *
 *   - The crank advances sample by sample at rpm/120 cycles/second (one 720° cycle = 4 strokes).
 *   - Each cylinder fires at its real crank phase in the firing order 1-8-4-3-6-5-7-2, into its
 *     own bank: bank A = 1,3,5,7, bank B = 2,4,6,8 -> the uneven A-B-B-A-B-A-A-B pattern that is
 *     the cross-plane V8 burble.
 *   - One firing = one pulse: a damped pressure wave with a fast downward pitch sweep, a second
 *     exhaust mode, plus a broadband ignition click. Every cylinder has its OWN charge, header
 *     length, pulse length and crack angle (cam overlap, uneven cylinder fill), so no two
 *     firings are identical — that unevenness is the race-cam chop.
 *   - Idle is unstable: a ~10-13 Hz sub-harmonic wobble (lope) drags both level and crank angle
 *     at low rpm, and cylinders occasionally FAIL to light (misfire dropouts) leaving unburnt
 *     charge that lights off in the header a few tens of ms later as a soft pop.
 *   - Event-driven exhaust pops/crackle: a small pool of transient voices, each a broadband
 *     burst (5-15 ms) through its own resonant bandpass (150-900 Hz) plus a sharp click and a
 *     low thump. They are triggered by EVENTS — throttle stab (1-3 pops), lift-off/overrun
 *     (irregular clusters that thin out with time, denser with rpm), the rev-limiter fuel cut
 *     (one bright pop per bounce), big throttle changes at high rpm, and the idle misfires.
 *     Inter-arrival times are exponential-ish; the RNG is seeded so renders are repeatable.
 *   - Timbre: three exhaust/header formant peaks that track the firing frequency (so the
 *     timbre moves with rpm, not just the pitch), asymmetric soft saturation (biased tanh +
 *     x^2 + x^3 -> even AND odd orders, i.e. snarl), a chest low shelf, a crank-order sub and
 *     a per-firing sub-bass thump (40-70 Hz).
 *   - Interior noise: intake growl band gated by throttle (fast attack), exhaust rasp,
 *     inter-pulse turbulence retriggered by every firing, and a touch of exhaust flutter at
 *     high rpm.
 *   - Pops are sent through a short in-worklet slap (27/53 ms) on top of the page's stadium
 *     convolver, so crackle lands in the bowl instead of sitting dry on top of it.
 *   - Rev limiter: a soft fuel-cut bounce (see LIM_* below), NOT an audio-rate gate.
 *
 *   - COMBUSTION NOISE: a firing is not a sine. Each one also carries a ~1.2 ms broadband roar
 *     of the charge burning, scaled by that cylinder's own fill and loudest off-idle — at high
 *     rpm the firings overlap into one continuous exhaust column and the pressure waves take
 *     over. Band-limited downstream by the bank lowpass and the formants.
 *   - EXHAUST PIPES: a header is a tube, not a wire. Each bank's pulse train runs through its
 *     own feedback comb with a damping pole in the loop — the pipe's reflection train, i.e. its
 *     impulse response in IIR form — with two different primary-tube round-trip times
 *     (2L/c, ~2.6 and ~2.9 ms, shortening as the gas heats up with rpm) so the two banks' comb
 *     notches do not line up. A third, longer comb (collector + tailpipe) and an allpass
 *     diffuser finish the pipe. That comb structure is what a cross-plane big-block burbles
 *     through; without it the note is just a pulse train with no tube around it.
 *
 * Engine character: SUPERCHARGED (belt-driven roots/twin-screw), never turbocharged — there is
 * no spool, no lag and no turbine whistle anywhere in here. The blower is bolted to the crank by
 * a belt, so its whine is a pure multiple of engine rpm and starts on the same sample the
 * throttle does; it ducks back while the exhaust is popping.
 *
 * Zero sample files, zero allocation in process(), bounded voices. Mono out; the page mixes it
 * with the rest of the game audio — and the page layers real CC0 big-block / monster-truck
 * recordings on top as an rpm-mapped texture bank (src/audioSamples.ts); the `bodyGain` param
 * lets it trim this synth's exhaust body while the recordings carry the texture, leaving the
 * blower whine, the pops and the limiter bounce at full level.
 *
 * MIT licensed — see CREDITS.md in this folder.
 */

const TWO_PI = Math.PI * 2;

/** Blown big-block V8, cross-plane crank. */
const ORDER = [1, 8, 4, 3, 6, 5, 7, 2];
/** Cylinders fed by bank A (the rest are bank B). */
const BANK_A = [1, 3, 5, 7];

/** Hard ceiling on simultaneously decaying firing pulses. */
const MAX_VOICES = 16;
/** Rev limiter starts cutting fuel here (matches TRUCK.maxRPM in src/truck.ts). */
const REDLINE_RPM = 7600;
/** Fuel cut engages just under redline, exactly where the old hard chop started. */
const LIMIT_ON_RPM = REDLINE_RPM * 0.965;

// --------------------------------------------------------------------- supercharger ---
// Belt-driven twin-screw blower (4-lobe rotors, 2 rotors -> 8 meshing events per rotor
// revolution), overdriven 3.0x off the crank (7.5" crank pulley : 2.5" blower pulley).
//
//   whineHz = rpm / 60 * lobes * pulleyRatio = rpm / 60 * 8 * 3.0 = rpm / 60 * 24
//
// i.e. 0.4 x rpm:  480 Hz @ 1200, 1600 Hz @ 4000, 2800 Hz @ 7000 rpm, with gear-mesh partials
// at 2x and 3x (5.6 kHz at redline) plus a half-order rotor-pass growl. No lag: a belt has no
// inertia state, so the pitch is a function of rpm and nothing else.
const BLOWER_ORDER = 24;
/**
 * Blower trim. Pulled back ~4.6 dB from the 0.068 that measured -16 dB under the firing line:
 * a twin-screw you can hear is right, a twin-screw that owns the 2-6 kHz band is not (at 7000
 * rpm the whine was over a fifth of ALL the energy above 2 kHz, and -16 dB of the A-weighted
 * mix). Now it is a tone you have to listen for unless the rotors are actually pumping.
 */
const BLOWER_TRIM = 0.040;
/** How far the blower drops back while the exhaust is popping (a pop owns the mix). */
const BLOWER_POP_DUCK = 0.5;
/** One pop ducks the blower for ~0.12 s. */
const POP_DUCK_TAU = 0.12;

// ------------------------------------------------------------------------ rev limiter ---
// A 1500 hp big-block on the chip does not clip its output at audio rate (that is a
// bitcrusher). The ignition box cuts fuel: a short gap of 60-90 ms, then fuel comes back, the
// crank picks up the charge and hits the chip again — a bounce at a few Hz, with a bright
// exhaust pop every time the fuel drops out.
const LIM_HZ = 5;               // bounce rate: ~10 cut events in 2 s
const LIM_CUT_FRAC = 0.45;      // 45 % of each 200 ms cycle is fuel-off -> 90 ms gaps
const LIM_CUT_GAIN = 0.21;      // what is left of the exhaust note while the injectors are off
const LIM_BLOWER_DUCK = 0.35;   // the blower keeps turning on the belt: it only ducks 35 %
const LIM_EDGE_S = 0.003;       // one-pole smoothing of the cut edge (~3 ms edge, click-free)
const LIM_PITCH_DIP = 0.012;    // the crank sags 1.2 % while the fuel is cut -> rpm bounce

// --------------------------------------------------------------------- idle instability ---
// A race cam with 250°+ of duration has terrible idle vacuum: the charge is uneven and the
// idle hunts. Two slow sub-harmonics (9.6 Hz and 13.1 Hz — beating against each other so the
// lope never repeats exactly) drag the firing level and the crank rate, and die out by ~3000 rpm.
const WOBBLE_HZ_A = 9.6;
const WOBBLE_HZ_B = 13.1;
const WOBBLE_RPM = 3600;        // the lope dies out above this (still lumpy off-idle)
const WOBBLE_LEVEL = 0.15;      // +-15 % firing level at idle
const WOBBLE_CRANK = 0.011;     // +-1.1 % crank rate -> lumpy pitch at idle
/** The same lope on the exhaust BODY (not just the pulse level): the column breathes at 9.6 Hz. */
const LOPE_BODY = 0.18;
/** Chance that a given firing fails to light at dead idle (the charge lights late as a pop). */
const MISFIRE_P = 0.030;

// ------------------------------------------------------------------ exhaust pop layer ---
// Pops are EVENTS, not a metronome: a stub of pool voices, each one transient burst through
// its own resonant bandpass at 150-900 Hz, plus a sharp click, plus a low thump on the big ones.
const MAX_POPS = 6;
/** Master trim for the whole pop layer (calibrated so a pop peaks ~0.3 and the bus never clips). */
const POP_LEVEL = 0.22;
/** Pop kinds. */
const POP_LEAN = 0;             // generic lean pop (high-rpm throttle change, WOT crackle)
const POP_OVERRUN = 1;          // overrun cluster after a lift-off
const POP_STAB = 2;             // throttle stab
const POP_LIMIT = 3;            // rev-limiter fuel cut (brighter, longer, thumpier)
const POP_MISFIRE = 4;          // unburnt charge from an idle misfire (duller, softer)
/** Short slap on the pop layer only: the crack bounces off the bowl before the page's verb. */
const POP_SLAP1_S = 0.027;
const POP_SLAP2_S = 0.053;
const POP_SLAP1_G = 0.14;
const POP_SLAP2_G = 0.07;
/** Inter-pulse turbulence, exhaust flutter. */
const TURB_LEVEL = 0.9;
const FLUTTER_DEPTH = 0.075;
/**
 * Exhaust rasp stem: broadband exhaust/valve hiss through a bandpass that tracks the firing line
 * at 3.4x (1.68 kHz at 6800 rpm — the reference's harshness band). The old level (0.03 + 0.1,
 * i.e. -20 dB under the exhaust body) was measured as ~1 % of the mix; both references put real
 * energy up here (ref2 ~4-5 %, ref1 ~45 %), so it is load- and rpm-gated instead of a whisper.
 */
const RASP_BASE = 0.10;
const RASP_LOAD = 0.55;

// ------------------------------------------------------------------------ exhaust pipes ---
// A header is a PIPE, not a wire. Each firing launches a pressure wave down it; the wave
// reflects off the collector, comes back, reflects again — an exponentially decaying train of
// echoes. That is a feedback comb filter, and its impulse response IS the pipe's impulse
// response (the IIR form of it: a reflection train that dies away). Two banks with two
// different primary-tube lengths = two combs whose notches do not line up, which is where the
// cross-plane burble's comb texture comes from.
//
// Round-trip time = 2L / c. A 0.75 m primary at ~560 m/s (exhaust gas at 700 °C) is 2.7 ms,
// so the comb peaks land ~370 Hz apart — right across the firing line. Delay shortens as rpm
// climbs because hotter gas carries the wave faster.
const HEADER_A_MS = 2.60;
const HEADER_B_MS = 2.92;
const HEADER_FB = 0.44;
const HEADER_TEMP_K = 0.18;       // delay shortens by this fraction from idle to redline
const COLLECTOR_MS = 4.60;        // collector + tailpipe: the longer, looser comb
const COLLECTOR_FB = 0.30;
const DIFFUSER_MS = 1.35;         // allpass: smears the reflection train so it reads as a pipe
const PIPE_TRIM = 1.28;           // comb peak gain is 1/(1-fb); this trims the level back

// ------------------------------------------------------------------ combustion noise ---
// A firing is not a sine. It is a resonant pressure wave (the swept sine, below) PLUS the
// broadband roar of the charge actually burning, a 2-4 ms noise burst that dies with the
// cylinder's own decay. The burst is band-limited downstream by the bank lowpass and the
// formants, so a raw decaying noise term is the whole model.
//
// Level raised from 0.072 (measured: 3.6x the old level moved the 1.3-2.6 kHz band share by
// +0.2 % at WOT — the burst was inaudible next to the resonant pulse) and the decay shortened
// from 1.2 ms to 0.8 ms so what it adds lands in the 1-3 kHz harshness band, not in the body.
const BURST_LEVEL = 0.16;
const BURST_TAU_S = 0.0008;       // ~0.8 ms charge-roar decay (per-cylinder scaled)

// ------------------------------------------------------------------- shock / pulse edge ---
// THE RASPY BIT. A real exhaust blowdown is a SHOCK: the pressure front crosses the valve in
// tens of microseconds (the reference clip, a real blown V8 on open headers, puts 45 % of its
// energy in 1.28-2.56 kHz — harmonics 16-33 of its 78 Hz firing line), not a quarter sine.
// The resonant pulse below rises over half a period (0.5 ms at 4000 rpm), so on its own its
// spectrum is a narrow band around the firing line and harmonics 3-6 are 30+ dB down.
//
// Each firing therefore also launches a one-sided shock impulse (an exponential that decays in
// ~2.5 samples at 48 kHz, i.e. flat to ~4 kHz). It enters the bank sum BEFORE the tanh, so the
// bank's own saturation clips it into a hard edge — odd harmonics all the way up — and the
// bank lowpass then decides where the top comes off. That is the harsh edge of the reference,
// and because it is launched by every firing it also carries the firing-rate roughness instead
// of being a constant hiss.
const SHOCK_LEVEL = 0.62;         // shock energy per firing, relative to the resonant pulse
const SHOCK_TAU_S = 0.00005;      // ~2.4 samples at 48 kHz -> flat past 4 kHz
const SHOCK_RPM_DROP = 0.30;      // shock weakens a little at rpm (the gas is hotter, the column denser)

// ------------------------------------------------------------------------ burble / growl ---
// The cross-plane V8's uneven bank pattern (A-B-B-A-B-A-A-B) makes the exhaust column
// PULSATE at crank rate: the two banks do not fire evenly, so the whole column swells and falls
// once and twice per crank revolution. That amplitude modulation is the "growl" a big-cam V8 has
// and a straight-8 does not — it is AM on the exhaust body, not a static harmonic.
//
// Measured on the reference clip: the envelope's modulation spectrum peaks at ~52 Hz and
// ~95-105 Hz with an envelope depth (std/mean) of 0.43. Crank rate is 50 Hz at 3000 rpm and
// 100 Hz at 6000, so crank-locked AM (1x and 2x) lands exactly on those two peaks at cruise.
const BURBLE_1X = 0.22;           // depth at 1x crank rate
const BURBLE_2X = 0.12;           // depth at 2x crank rate
const BURBLE_LOAD = 0.45;         // how much of the burble is load-gated (0 = none, 1 = all)

// -------------------------------------------------------------------------- body / weight ---
// The low end. Below the firing line a big-block still has: the crank orders (1x/2x), the
// per-firing sub thump, and the low orders of the exhaust column itself. How much of each
// survives at rpm is a lever: the old settings killed them by the limiter (measured: 1.6 % of
// the WOT energy was below 160 Hz), which is the "thin at speed" the deeper tone is fixing.
const CRANK_SUB_RPM = 0.40;       // crank-order sub keeps 60 % of its idle level at the limiter
const THUMP_RPM = 0.45;           // per-firing sub thump keeps 55 %
const CHEST_SHELF_DB = 9.0;       // low shelf on the exhaust body (was 4.0)
const HALF_LEVEL = 0.030;         // half-order (fireHz / 2) oscillator level at full load/rpm
/**
 * Low body rumble: the broadband 70-210 Hz weight a real truck has under its note (engine bay,
 * headers, chassis, the air moving). This is what fills the octave BELOW the firing line at rpm,
 * where an order-based model has nothing (measured 1/3-oct at 6800 rpm: -38 dB at 79 Hz and
 * -33 dB at 198 Hz, against -10 / -14 dB in the close-capture reference, which is the difference
 * between "a note" and "a truck"). It is AM'd by the crank-rate burble like the rest of the body.
 */
const RUMBLE_LEVEL = 0.42;
const RUMBLE_Q = 0.55;

class Rng {
  constructor(seed) {
    this.s = (seed >>> 0) || 1;
  }
  /** white noise in -1..1 */
  next() {
    let x = this.s;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    this.s = x;
    return x / 2147483648 - 1;
  }
  /** 0..1 */
  unit() {
    return (this.next() + 1) * 0.5;
  }
}

/** Transposed direct-form-II biquad with RBJ cookbook coefficients. */
class Biquad {
  constructor() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0;
    this.z1 = 0; this.z2 = 0;
  }
  set(type, hz, q, sr, gainDb) {
    const f = Math.min(Math.max(hz, 10), sr * 0.45);
    const w0 = TWO_PI * f / sr;
    const cs = Math.cos(w0);
    const sn = Math.sin(w0);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'ls' || type === 'pk') {
      const A = Math.pow(10, (gainDb || 0) / 40);
      const sq = 2 * Math.sqrt(A) * ((sn / 2) * (type === 'ls' ? Math.SQRT2 : 1 / Math.max(0.05, q)));
      b0 = A * ((A + 1) - (A - 1) * cs + sq);
      b1 = 2 * A * ((A - 1) - (A + 1) * cs);
      b2 = A * ((A + 1) - (A - 1) * cs - sq);
      a0 = (A + 1) + (A - 1) * cs + sq;
      a1 = -2 * ((A - 1) + (A + 1) * cs);
      a2 = (A + 1) + (A - 1) * cs - sq;
    } else {
      const alpha = sn / (2 * Math.max(0.05, q));
      if (type === 'lp') {
        b0 = (1 - cs) * 0.5; b1 = 1 - cs; b2 = (1 - cs) * 0.5;
      } else if (type === 'hp') {
        b0 = (1 + cs) * 0.5; b1 = -(1 + cs); b2 = (1 + cs) * 0.5;
      } else {
        b0 = alpha; b1 = 0; b2 = -alpha;
      }
      a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
    this.a1 = a1 / a0; this.a2 = a2 / a0;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

/**
 * Feedback comb with a damping pole in the loop — an exhaust pipe's reflection train.
 *
 * y[n] = x[n] + fb * lp(y[n-D])  is the impulse response of a tube: every round trip comes
 * back a little quieter and a little duller (the gas and the wall absorb the top end), which
 * is what puts the comb notches on the note.
 */
class Comb {
  constructor(sr, maxMs) {
    let n = 1;
    const want = Math.ceil((sr * maxMs) / 1000) + 4;
    while (n < want) n <<= 1;
    this.buf = new Float32Array(n);
    this.mask = n - 1;
    this.idx = 0;
    this.delay = 64;
    this.fb = 0.4;
    this.damp = 0.34;      // one-pole lp inside the loop: hf dies faster than lf
    this.state = 0;
  }
  set(delaySamples, fb) {
    const d = Math.round(delaySamples);
    this.delay = d < 1 ? 1 : d > this.mask - 1 ? this.mask - 1 : d;
    this.fb = fb;
  }
  run(x) {
    const r = this.buf[(this.idx - this.delay) & this.mask];
    this.state += (r - this.state) * this.damp;
    const y = x + this.state * this.fb;
    this.buf[this.idx] = y;
    this.idx = (this.idx + 1) & this.mask;
    return y;
  }
  reset() {
    this.buf.fill(0);
    this.idx = 0;
    this.state = 0;
  }
}

/** Schroeder allpass: diffuses the reflection train without colouring the level. */
class Allpass {
  constructor(sr, maxMs) {
    let n = 1;
    const want = Math.ceil((sr * maxMs) / 1000) + 4;
    while (n < want) n <<= 1;
    this.buf = new Float32Array(n);
    this.mask = n - 1;
    this.idx = 0;
    this.delay = 32;
    this.g = 0.5;
  }
  set(delaySamples, g) {
    const d = Math.round(delaySamples);
    this.delay = d < 1 ? 1 : d > this.mask - 1 ? this.mask - 1 : d;
    this.g = g;
  }
  run(x) {
    const d = this.buf[(this.idx - this.delay) & this.mask];
    const v = x + d * this.g;
    this.buf[this.idx] = v;
    this.idx = (this.idx + 1) & this.mask;
    return d - v * this.g;
  }
}

class MJMEngineProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'rpm', defaultValue: 1200, minValue: 0, maxValue: 12000, automationRate: 'k-rate' },
      { name: 'throttle', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'load', defaultValue: 0.3, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      // Pop/crackle layer trim (1 = on). Lets the page duck crackle and lets the headless
      // harness render the pop layer on its own (render(1) - render(0) = pops only).
      { name: 'popGain', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      // Synthesised-exhaust-body trim (1 = full). The page's hybrid engine turns this down
      // when the real-recording sample bank is live and carrying the exhaust texture, and
      // turns it back to 1 if the samples fail to load. The blower whine, the pops and the
      // rev limiter are NOT behind this gain: they stay regardless.
      { name: 'bodyGain', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.sr = sampleRate;
    this.invSr = 1 / sampleRate;

    const n = ORDER.length;
    this.n = n;
    const aSet = new Set(BANK_A);
    this.evPhase = new Float64Array(n + 1);
    this.evBank = new Int8Array(n);
    for (let i = 0; i < n; i++) {
      this.evPhase[i] = i / n;                 // even-fire: 90° apart (jittered per cylinder below)
      this.evBank[i] = aSet.has(ORDER[i]) ? 0 : 1;
    }
    this.evPhase[n] = 1;

    // Deterministic per-cylinder character — this is the cam chop. Real uneven cylinder fill
    // on a big-cam engine: some holes make a strong pull, some barely light, and none of them
    // fire at exactly 90° after the last one.
    const rnd = new Rng(0x9e3779b9);
    this.cDelay = new Float64Array(n);         // header length -> propagation delay (samples)
    this.cAmp = new Float64Array(n);           // charge strength -> pulse level
    this.cPitch = new Float64Array(n);         // header temperature / blowdown pitch
    this.cDecay = new Float64Array(n);         // how long the pressure wave lasts
    for (let i = 0; i < n; i++) {
      const isB = this.evBank[i] === 1;
      this.cDelay[i] = ((isB ? 0.0022 : 0) + rnd.unit() * 0.0018) * this.sr;
      this.cAmp[i] = 0.58 + rnd.unit() * 0.86;          // 0.58 .. 1.44  (was a tame 0.88 .. 1.12)
      this.cPitch[i] = 0.972 + rnd.unit() * 0.058;
      this.cDecay[i] = 0.84 + rnd.unit() * 0.34;
      // crank-angle jitter: a cammed cylinder lights a few degrees early or late. Keeping it in
      // cycle fractions means it scales with rpm (constant crank degrees, not constant ms).
      if (i > 0) this.evPhase[i] = i / n + (rnd.unit() - 0.5) * 0.055;   // +-0.0275 cycle = +-20°
    }

    // ---- firing-pulse voice pool ----
    this.vPhase = new Float64Array(MAX_VOICES);
    this.vFreq = new Float64Array(MAX_VOICES);
    this.vAmp = new Float64Array(MAX_VOICES);
    this.vDecay = new Float64Array(MAX_VOICES);
    this.vClick = new Float64Array(MAX_VOICES);
    this.vDelay = new Float64Array(MAX_VOICES);
    this.vBank = new Int8Array(MAX_VOICES);
    // Combustion-chamber noise burst per firing: a firing is a resonant pressure wave AND the
    // broadband roar of the charge burning. One extra envelope per voice, no filter (the bank
    // lowpass and the formants band-limit it downstream).
    this.vBurst = new Float64Array(MAX_VOICES);
    this.vBurstDec = new Float64Array(MAX_VOICES);
    // Shock front per firing (see SHOCK_LEVEL): one decaying impulse, no oscillator.
    this.vEdge = new Float64Array(MAX_VOICES);
    this.vEdgeDec = new Float64Array(MAX_VOICES);
    this.vNext = 0;
    this.clickDecay = Math.exp(-1 / (0.00045 * this.sr));
    this.burstDecay = Math.exp(-1 / (BURST_TAU_S * this.sr));
    this.edgeDecay = Math.exp(-1 / (SHOCK_TAU_S * this.sr));

    // ---- pop voice pool ----
    this.pA = new Float64Array(MAX_POPS);       // resonator 2r·cos(w)
    this.pR2 = new Float64Array(MAX_POPS);      // r²
    this.pDrv = new Float64Array(MAX_POPS);     // resonator drive (normalised to (1-r))
    this.pRAmp = new Float64Array(MAX_POPS);    // resonant ring level
    this.pY1 = new Float64Array(MAX_POPS);
    this.pY2 = new Float64Array(MAX_POPS);
    this.pBAmp = new Float64Array(MAX_POPS);    // broadband burst level
    this.pBEnv = new Float64Array(MAX_POPS);
    this.pBDec = new Float64Array(MAX_POPS);
    this.pCAmp = new Float64Array(MAX_POPS);    // click level
    this.pCEnv = new Float64Array(MAX_POPS);
    this.pCDec = new Float64Array(MAX_POPS);
    this.pTAmp = new Float64Array(MAX_POPS);    // low thump level
    this.pTPh = new Float64Array(MAX_POPS);
    this.pTInc = new Float64Array(MAX_POPS);
    this.pTEnv = new Float64Array(MAX_POPS);
    this.pTDec = new Float64Array(MAX_POPS);
    this.pLive = new Int32Array(MAX_POPS);      // samples of life left
    this.popNext = 0;
    /** Short slap for the pop layer only (power-of-two ring buffer, no allocation). */
    this.slapN = 4096;
    this.slapMask = this.slapN - 1;
    this.slapBuf = new Float32Array(this.slapN);
    this.slapIdx = 0;
    this.slap1 = Math.round(POP_SLAP1_S * this.sr);
    this.slap2 = Math.round(POP_SLAP2_S * this.sr);

    // ---- running state ----
    this.phase = 0;
    this.ev = 0;
    this.noise = new Rng(0x1234567);
    this.popNoise = new Rng(0x5bd1e995);
    this.popRng = new Rng(0x51ed270b);          // pop scheduler — deterministic per session
    this.misfRng = new Rng(0x2f6e2b1);
    this.blowerPh = 0;          // mesh fundamental
    this.blowerPh2 = 0;         // 2nd gear-mesh partial
    this.blowerPh3 = 0;         // 3rd partial (also carries the belt chirp)
    this.blowerPhH = 0;         // half-order rotor-pass growl
    this.crankPh = 0;           // crank-order sub (chest)
    this.halfPh = 0;            // half-order (fireHz / 2) lump: the V8's uneven bank pull
    this.thumpPh = 0;           // per-firing sub-bass thump carrier (40-70 Hz)
    this.thumpEnv = 0;
    this.puffEnv = 0;           // inter-pulse turbulence envelope
    this.wobPhA = 0;            // idle lope sub-harmonics
    this.wobPhB = 0;
    this.flutPh = 0;            // exhaust flutter
    this.limPhase = 0;          // position inside the fuel-cut bounce
    this.limEnv = 1;            // 0..1 smoothed fuel-cut gain
    this.limWasCut = false;
    this.popDuck = 0;           // blower duck while a pop is ringing
    this.stabEnv = 0;           // belt chirp on a throttle stab
    // pop scheduler
    this.popCd = -1;            // samples until the next pop (-1 = nothing armed)
    this.popKind = POP_LEAN;
    this.popAmp = 1;
    this.clusterLeft = 0;
    this.overrunS = 0;
    this.overrunS0 = 1;
    this.stabLock = 0;          // refractory counters (samples)
    this.overrunLock = 0;
    this.lastThrBlock = -1;
    this.thrGate = 0;           // intake growl gate (fast attack, slow release)

    /** Event counters, read by the headless harness / dev console. Never used for audio. */
    this.stats = {
      pop: 0, misfire: 0, limitPop: 0, stabPop: 0, overrunPop: 0, misfirePop: 0, leanPop: 0,
    };
    if (typeof globalThis !== 'undefined') {
      try { globalThis.__MJM_STATS = this.stats; } catch (e) { /* ignore */ }
    }

    // rev-limiter geometry (in samples)
    this.limPeriod = this.sr / LIM_HZ;
    this.limCutSamples = this.limPeriod * LIM_CUT_FRAC;

    // ---- filters ----
    this.exhA = new Biquad();
    this.exhB = new Biquad();
    this.chest = new Biquad();          // low shelf: crank-heavy bottom end
    this.tone = new Biquad();
    this.tone2 = new Biquad();
    this.hp = new Biquad();
    this.intBp = new Biquad();          // intake roar / hiss
    this.growlBp = new Biquad();        // intake growl (throttle-gated, low and throaty)
    this.bodyBp = new Biquad();         // low body rumble under the note (deeper)
    this.raspBp = new Biquad();         // exhaust rasp
    this.turbBp = new Biquad();         // inter-pulse air/exhaust turbulence
    this.blMeshBp = new Biquad();       // mechanical gear-mesh noise under the whine
    this.form1 = new Biquad();          // header/exhaust formant peaks (track the firing line)
    this.form2 = new Biquad();
    this.form3 = new Biquad();
    this.popLp = new Biquad();          // tames the fizz on the pop click
    this.popLp.set('lp', 7000, 0.7, this.sr);
    // ---- exhaust pipe network ----
    // One reflection comb per bank (two different primary lengths), then the collector/tailpipe
    // comb and an allpass diffuser. See the HEADER_*/COLLECTOR_* comments above.
    this.headerA = new Comb(this.sr, 12);
    this.headerB = new Comb(this.sr, 12);
    this.collector = new Comb(this.sr, 16);
    this.diffuser = new Allpass(this.sr, 8);
    this.pipeReady = false;
    this._lastRpm = -1;
    this._lastThr = -1;
    this.shapeFilters(1200, 0);
  }

  /** Filter coefficients follow rpm/throttle; only recomputed when they actually move. */
  shapeFilters(rpm, thr) {
    if (Math.abs(rpm - this._lastRpm) < 8 && Math.abs(thr - this._lastThr) < 0.02) return;
    this._lastRpm = rpm;
    this._lastThr = thr;
    const sr = this.sr;
    const rn = Math.min(1, rpm / REDLINE_RPM);
    const fireHz = rpm / 60 * 4;                       // V8 firing frequency
    const whineHz = (rpm / 60) * BLOWER_ORDER;         // 0.4 * rpm, rpm-locked
    // exhaust body: two bank lowpasses, opened up so the formants below can do the shaping
    this.exhA.set('lp', 1400 + 4000 * rn, 0.7, sr);
    this.exhB.set('lp', 1700 + 5000 * rn, 0.7, sr);
    this.tone.set('lp', 1500 + 3600 * rn + 900 * thr, 0.9, sr);
    this.tone2.set('lp', 1800 + 7800 * rn, 0.7, sr);
    // chest shelf: low corner that starts at 58 Hz at idle and climbs to 113 Hz at the limiter, so
    // it lifts the crank orders and the sub without simply making the firing note louder at idle
    // (firing line = 80 Hz there). Raised from +4 dB: the close-capture reference (ref2) carries
    // 16 % of its energy in 30-80 Hz and 46 % in 80-160 Hz in its engine-dominant windows, i.e.
    // the bottom is the loudest thing in the room, not a hint under the note.
    this.chest.set('ls', 58 + 55 * rn, 0.7, sr, CHEST_SHELF_DB);
    // high-pass strips the sub-woof and any DC from the biased saturation, but NOT the crank
    // orders and not the bottom of the firing note: the old corner was fireHz * 0.50, which at
    // the limiter is 246 Hz — a 2-pole 246 Hz high-pass on a note whose fundamental is 493 Hz,
    // i.e. the entire low end gone above ~4500 rpm (measured: 1.6 % of the WOT energy below
    // 160 Hz, against 43-64 % in the reference).
    this.hp.set('hp', Math.max(30, fireHz * 0.13), 0.9, sr);
    this.intBp.set('bp', 300 + 700 * rn, 0.9, sr);
    // low body rumble: 70 Hz at idle creeping up to ~210 Hz at the limiter, so it always sits
    // under the firing line and grows into the low-mid as the note climbs
    this.bodyBp.set('bp', 70 + 140 * rn, RUMBLE_Q, sr);
    // intake growl: low, throaty, throttled — sits near the firing line
    this.growlBp.set('bp', Math.min(1400, Math.max(95, 120 + 0.55 * fireHz)), 2.3, sr);
    // exhaust rasp: a wider band than the old Q 1.8 (the harshness in the references is a broad
    // 1-3 kHz roar, not a tone), and floored at 900 Hz so the idle has header/valve rasp too
    // instead of the band sliding down to 272 Hz with the firing line
    this.raspBp.set('bp', Math.min(9000, Math.max(900, fireHz * 3.4)), 1.25, sr);
    this.turbBp.set('bp', Math.min(6000, Math.max(240, 480 + 2.2 * fireHz)), 1.1, sr);
    // header / exhaust formants. They TRACK the firing line, but with an additive term so the
    // ratio drifts as rpm climbs (3.5x at idle -> 1.8x at the limiter): the timbre changes with
    // rpm instead of the whole sound just being transposed.
    const f1 = Math.min(2600, 160 + 1.5 * fireHz);
    const f2 = Math.min(5200, 340 + 3.2 * fireHz);
    const f3 = Math.min(8200, 900 + 6.0 * fireHz);
    this.form1.set('bp', f1, 3.6, sr);
    this.form2.set('bp', f2, 1.9, sr);
    this.form3.set('bp', f3, 3.0, sr);
    // blower: narrow band that rides the gear-mesh frequency (mechanical whine under load)
    this.blMeshBp.set('bp', Math.min(9000, Math.max(300, whineHz * 1.5)), 5.5, sr);
    // exhaust pipe network: round-trip time = 2L/c, and c rises as the gas gets hotter, so the
    // combs shorten with rpm (the note's comb notches slide up with the firing line)
    const hot = 1 - HEADER_TEMP_K * rn;
    this.headerA.set((HEADER_A_MS * 0.001 * sr) * hot, HEADER_FB);
    this.headerB.set((HEADER_B_MS * 0.001 * sr) * hot, HEADER_FB);
    this.collector.set((COLLECTOR_MS * 0.001 * sr) * hot, COLLECTOR_FB);
    this.diffuser.set((DIFFUSER_MS * 0.001 * sr), 0.5);
    this.pipeReady = true;
  }

  /** Fire cylinder event `i`: schedule one decaying pressure pulse. */
  fire(i, cyc, thr, gain, decayTau, spread) {
    const v = this.vNext;
    this.vNext = (v + 1) % MAX_VOICES;
    const fireHz = cyc * this.n;
    // Cam chop: each hole's charge strength, widest at idle and tightening with revs.
    const chop = 1 + (this.cAmp[i] - 1) * spread;
    this.vPhase[v] = 0;
    this.vFreq[v] = fireHz * 1.06 * this.cPitch[i];
    this.vAmp[v] = chop * (0.42 + 0.5 * thr) * gain;
    this.vDecay[v] = Math.exp(-1 / (decayTau * this.cDecay[i] * this.sr));
    this.vClick[v] = 0.26 + 0.82 * thr;
    this.vDelay[v] = this.cDelay[i];
    this.vBank[v] = this.evBank[i];
    // the charge burning: a 2-3 ms broadband roar, scaled by this cylinder's own fill, and
    // strongest on a light throttle (at WOT the exhaust note swamps it, as in a real engine)
    this.vBurst[v] = BURST_LEVEL * chop * (0.34 + 0.66 * (1 - 0.55 * thr)) * gain * this.burstRpm;
    this.vBurstDec[v] = Math.pow(this.burstDecay, this.cDecay[i]);
    // the shock front of this blowdown: a hard edge, the source of the rasp
    this.vEdge[v] = SHOCK_LEVEL * chop * (1.10 + 0.20 * thr) * gain * this.shockRpm;
    this.vEdgeDec[v] = Math.pow(this.edgeDecay, this.cDecay[i]);
  }

  /**
   * Rare counter packet to the page (every 8 pops) so `window.__AUDIO__.debug()` can report
   * live pop / misfire rates without ever touching the audio thread. Never per sample.
   */
  postStats() {
    const port = this.port;
    if (!port || typeof port.postMessage !== 'function') return;
    const s = this.stats;
    port.postMessage({
      type: 'stats', pop: s.pop, misfire: s.misfire, limitPop: s.limitPop,
      stabPop: s.stabPop, overrunPop: s.overrunPop, misfirePop: s.misfirePop, leanPop: s.leanPop,
    });
  }

  /**
   * Fire one exhaust pop. No allocation: parameters go straight into a pool slot.
   * @param kind POP_* kind
   * @param ampScale 0..~1.6 level multiplier
   * @param rn rpm / redline (0..1)
   */
  firePop(kind, ampScale, rn) {
    const sr = this.sr;
    const rnd = this.popRng;
    // free slot if there is one, else round-robin steal
    let v = this.popNext;
    for (let k = 0; k < MAX_POPS; k++) {
      const c = (v + k) % MAX_POPS;
      if (this.pLive[c] <= 0) { v = c; break; }
    }
    this.popNext = (v + 1) % MAX_POPS;

    let hz, tau, burstTau, clickTau, thump;
    if (kind === POP_LIMIT) {
      // fuel cut: the charge in the pipes lights off — bright, hard crack
      hz = 1500 + rnd.unit() * 2300;
      tau = 0.009 + rnd.unit() * 0.009;
      burstTau = 0.006 + rnd.unit() * 0.006;
      clickTau = 0.00030 + rnd.unit() * 0.00025;
      thump = 1;
    } else if (kind === POP_MISFIRE) {
      // late charge from a dropped firing: dull "pfft" in the header
      hz = 150 + rnd.unit() * 520;
      tau = 0.008 + rnd.unit() * 0.010;
      burstTau = 0.006 + rnd.unit() * 0.008;
      clickTau = 0.00045 + rnd.unit() * 0.0004;
      thump = rnd.unit() < 0.35 ? 1 : 0;
    } else {
      // overrun / stab / lean pops: 150-900 Hz resonance, 5-15 ms burst
      hz = 150 + 750 * (0.30 * rn + 0.70 * rnd.unit());
      tau = 0.005 + rnd.unit() * 0.010;
      burstTau = 0.004 + rnd.unit() * 0.007;
      clickTau = 0.00024 + rnd.unit() * 0.0004;
      thump = (kind === POP_STAB ? 0.8 : 0.5) * rnd.unit() > 0.45 ? 1 : 0;
    }
    if (hz > sr * 0.42) hz = sr * 0.42;

    const r = Math.exp(-1 / (tau * sr));
    const w = TWO_PI * hz * this.invSr;
    const amp = POP_LEVEL * ampScale * (0.55 + 0.45 * rnd.unit());

    this.pA[v] = 2 * r * Math.cos(w);
    this.pR2[v] = r * r;
    this.pY1[v] = 0;
    this.pY2[v] = 0;
    this.pDrv[v] = (1 - r) * 1.7;                 // resonator peak gain ~ unity
    this.pRAmp[v] = amp;
    this.pBAmp[v] = amp * (0.75 + 0.45 * rnd.unit());
    this.pBEnv[v] = 1;
    this.pBDec[v] = Math.exp(-1 / (burstTau * sr));
    this.pCAmp[v] = amp * (0.9 + 0.7 * rnd.unit());
    this.pCEnv[v] = 1;
    this.pCDec[v] = Math.exp(-1 / (clickTau * sr));
    if (thump) {
      this.pTAmp[v] = amp * (kind === POP_LIMIT ? 1.15 : 0.7);
      this.pTPh[v] = 0;
      this.pTInc[v] = TWO_PI * (52 + rnd.unit() * 26) * this.invSr;
      this.pTEnv[v] = 1;
      this.pTDec[v] = Math.exp(-1 / ((0.011 + rnd.unit() * 0.010) * sr));
    } else {
      this.pTAmp[v] = 0;
    }
    const life = Math.max(tau, burstTau, 0.012) * 7;
    this.pLive[v] = Math.ceil(life * sr);
    // a pop owns the mix for a moment: the blower sits back under it
    this.popDuck = 1;
  }

  process(inputs, outputs, params) {
    const outCh = outputs[0];
    if (!outCh || outCh.length === 0) return true;
    const out = outCh[0];
    const len = out.length;

    const rpm = params.rpm[0];
    const thr = params.throttle[0];
    const load = params.load[0];
    const popGain = params.popGain ? params.popGain[0] : 1;
    const bodyGain = params.bodyGain ? params.bodyGain[0] : 1;
    this.shapeFilters(rpm, thr);

    const sr = this.sr;
    const invSr = this.invSr;
    const n = this.n;
    const cyc = rpm / 120;                                    // 720° cycles per second
    const rn = Math.min(1, rpm / REDLINE_RPM);
    const kV = MAX_VOICES;
    const vPhase = this.vPhase, vFreq = this.vFreq, vAmp = this.vAmp;
    const vDecay = this.vDecay, vClick = this.vClick, vDelay = this.vDelay, vBank = this.vBank;
    const vBurst = this.vBurst, vBurstDec = this.vBurstDec;
    const vEdge = this.vEdge, vEdgeDec = this.vEdgeDec;
    const noise = this.noise;
    const popNoise = this.popNoise;
    const stats = this.stats;

    // ---- idle lope: full strength at idle, gone by WOBBLE_RPM ----
    let wobAmt = (WOBBLE_RPM - rpm) / (WOBBLE_RPM - 1200);
    if (wobAmt > 1) wobAmt = 1;
    if (wobAmt < 0) wobAmt = 0;
    const misfireProb = MISFIRE_P * wobAmt;
    // charge roar is the idle/part-throttle sound; at high rpm the firings overlap into a
    // continuous exhaust column and the roar is a much smaller part of it
    this.burstRpm = 1 - 0.45 * rn;
    // ... and the shock front of each blowdown weakens a little with rpm (see SHOCK_*)
    this.shockRpm = 1 - SHOCK_RPM_DROP * rn;
    const wobIncA = TWO_PI * WOBBLE_HZ_A * invSr;
    const wobIncB = TWO_PI * WOBBLE_HZ_B * invSr;
    // cam chop spread: widest at idle, tightens with revs but never evens out
    const chopSpread = 0.70 + 0.60 * (1 - rn);

    // ---- event-driven pop arming (once per block) ----
    let popCd = this.popCd, popKind = this.popKind, popAmp = this.popAmp;
    let clusterLeft = this.clusterLeft, overrunS = this.overrunS, overrunS0 = this.overrunS0;
    let stabEnv = this.stabEnv;
    const lastThrBlock = this.lastThrBlock;
    const dThr = lastThrBlock < 0 ? 0 : thr - lastThrBlock;
    this.lastThrBlock = thr;
    if (this.stabLock > 0) this.stabLock -= len;
    if (this.overrunLock > 0) this.overrunLock -= len;
    const popRng = this.popRng;

    if (dThr > 0.25 && this.stabLock <= 0) {
      // throttle stab: the accelerator pump squirts, the pipes bark 1-3 times
      this.stabLock = Math.round(0.16 * sr);
      popKind = POP_STAB;
      popAmp = 1.05 + 0.50 * popRng.unit() + 0.30 * rn;
      clusterLeft = 1 + ((popRng.unit() * 2.99) | 0);
      if (rn > 0.5) clusterLeft += 1;
      popCd = Math.ceil((0.006 + popRng.unit() * 0.016) * sr);
      stabEnv = 1;                                        // belt chirp
    } else if (dThr < -0.28 && rpm > 2000 && this.overrunLock <= 0) {
      // lift-off: raw fuel hits the hot header. Dense irregular clusters that thin out.
      this.overrunLock = Math.round(0.18 * sr);
      overrunS0 = Math.max(1, Math.round((0.55 + 1.10 * (-dThr)) * (0.60 + 0.80 * rn) * sr));
      overrunS = overrunS0;
      popKind = POP_OVERRUN;
      popAmp = 0.60 + 0.50 * popRng.unit();
      clusterLeft = 1 + ((popRng.unit() * 3) | 0);
      popCd = Math.ceil((0.008 + popRng.unit() * 0.035) * sr);
    }
    // a big throttle change at high rpm cracks out of the pipes
    if (popCd < 0 && (dThr > 0.5 || dThr < -0.5) && rpm > 4200) {
      popKind = POP_LEAN;
      popAmp = 0.85 + 0.35 * popRng.unit();
      clusterLeft = 0;
      popCd = Math.ceil((0.004 + popRng.unit() * 0.030) * sr);
    }
    // high-rpm, part-to-full throttle: sparse lean pops (irregular, never a metronome)
    if (popCd < 0 && rpm > 3200 && thr > 0.45 && popRng.unit() < 0.0032 * rn * thr) {
      popKind = POP_LEAN;
      popAmp = 0.40 + 0.50 * popRng.unit();
      clusterLeft = 0;
      popCd = Math.ceil((0.005 + popRng.unit() * 0.030) * sr);
    }
    if (thr > 0.35) overrunS = 0;               // pedal back in: overrun is over
    if (overrunS > 0 && (rpm < 1400 || thr > 0.35)) overrunS = 0;

    // ---- stem levels (per block, so no work per sample) ----
    const intakeAmp = 0.035 + 0.085 * thr * (0.35 + 0.65 * rn);
    const growlAmp = 0.11 * (0.35 + 0.65 * rn);            // multiplied by the throttle gate below
    const raspAmp = RASP_BASE + RASP_LOAD * load * rn;
    const turbAmp = TURB_LEVEL * (0.020 + 0.045 * load) * (0.45 + 0.55 * rn);
    const crankInc = TWO_PI * (rpm / 60) * invSr;
    const crankAmp = (0.030 + 0.012 * load) * (1 - CRANK_SUB_RPM * rn) * Math.min(1, rpm / 200);
    // half-order (fireHz / 2) weight: grows with load and only really speaks above idle, so the
    // idle's own lope stays the thing you hear down there
    const halfAmp = (HALF_LEVEL + 0.6 * HALF_LEVEL * load) * (0.25 + 0.75 * rn);
    // per-firing sub-bass thump: the chest hit of each cylinder. Thins out at the limiter so it
    // never becomes a drone under the firing line.
    const thumpBaseHz = 54;
    const thumpInc = TWO_PI * thumpBaseHz * invSr;
    const thumpDec = Math.exp(-1 / (0.016 * sr));
    const thumpAmp = (0.070 + 0.030 * load) * (1 - THUMP_RPM * rn) * Math.min(1, rpm / 400);
    // burble depth: the column pulsation is a function of LOAD as much as rpm — a closed throttle
    // has no column to speak of (see BURBLE_*)
    const burbAmp = (1 - BURBLE_LOAD) + BURBLE_LOAD * load;
    // low body rumble level: load-gated (it is the charge/column, not a constant room tone) and
    // it grows in towards the top of the rev range where the note has left the low octaves
    const rumbleAmp = RUMBLE_LEVEL * (0.40 + 0.60 * load) * (0.45 + 0.55 * rn);
    const puffDec = Math.exp(-1 / (0.008 * sr));
    // supercharger whine: rpm-locked, no spool. A blown engine's whine is a function of LOAD as
    // much as rpm — the rotors only howl when they are pumping against manifold pressure, so at
    // idle and on a light throttle it is barely there and the exhaust owns the mix (measured:
    // -10 dB at 1200 rpm idle, -6 dB part throttle, -4.6 dB at the limiter, all relative to the
    // pre-dial-back blower).
    const whineHz = (rpm / 60) * BLOWER_ORDER;
    const blInc = TWO_PI * whineHz * invSr;
    const blowerAmp = BLOWER_TRIM * (0.16 + 0.84 * thr) * (0.26 + 0.74 * rn) * (0.72 + 0.28 * load)
      * Math.min(1, rpm / 300);
    const blNoiseAmp = blowerAmp * (0.35 + 0.65 * load) * 0.8;

    // ---- rev limiter geometry ----
    const limiting = rpm > LIMIT_ON_RPM;
    const limPeriod = this.limPeriod;
    const limCutSamples = this.limCutSamples;
    const limAlpha = 1 - Math.exp(-1 / (LIM_EDGE_S * sr));
    const stabDecay = Math.exp(-1 / (0.028 * sr));
    const popDuckDec = Math.exp(-1 / (POP_DUCK_TAU * sr));
    // exhaust flutter: only above ~half the rev range
    const flutDepth = FLUTTER_DEPTH * (rn > 0.45 ? (rn - 0.45) / 0.55 : 0);
    const flutInc = TWO_PI * (26 + 22 * rn) * invSr;

    // pulse length follows rpm (and gets SHORTER at the top than it used to: 4.3 ms -> 2.4 ms
    // at the limiter, which is what turns the overlapping column back into distinct blows and
    // lifts the crest factor off the knee)
    const decayTau = 0.0070 - 0.0046 * rn;                     // 7 ms idle -> 2.4 ms redline
    const sweepTau = 0.045 - 0.010 * rn;
    const freqSweep = Math.exp(-1 / (sweepTau * sr));
    const pulseGain = 1 + 0.55 * rn;

    const clickDecay = this.clickDecay;
    const exhA = this.exhA, exhB = this.exhB, chest = this.chest, tone = this.tone, tone2 = this.tone2;
    const intBp = this.intBp, growlBp = this.growlBp, raspBp = this.raspBp, turbBp = this.turbBp;
    const bodyBp = this.bodyBp;
    const blMeshBp = this.blMeshBp, popLp = this.popLp;
    const form1 = this.form1, form2 = this.form2, form3 = this.form3;
    const headerA = this.headerA, headerB = this.headerB;
    const collector = this.collector, diffuser = this.diffuser;
    const hp = this.hp;

    // pop pool aliases
    const kP = MAX_POPS;
    const pA = this.pA, pR2 = this.pR2, pDrv = this.pDrv, pRAmp = this.pRAmp;
    const pY1 = this.pY1, pY2 = this.pY2;
    const pBAmp = this.pBAmp, pBEnv = this.pBEnv, pBDec = this.pBDec;
    const pCAmp = this.pCAmp, pCEnv = this.pCEnv, pCDec = this.pCDec;
    const pTAmp = this.pTAmp, pTPh = this.pTPh, pTInc = this.pTInc, pTEnv = this.pTEnv, pTDec = this.pTDec;
    const pLive = this.pLive;
    const slapBuf = this.slapBuf, slapMask = this.slapMask, slap1 = this.slap1, slap2 = this.slap2;

    let phase = this.phase;
    let ev = this.ev;
    let blPh = this.blowerPh, blPh2 = this.blowerPh2, blPh3 = this.blowerPh3, blPhH = this.blowerPhH;
    let crankPh = this.crankPh;
    let halfPh = this.halfPh;
    let thumpPh = this.thumpPh, thumpEnv = this.thumpEnv, puffEnv = this.puffEnv;
    let wobPhA = this.wobPhA, wobPhB = this.wobPhB;
    let flutPh = this.flutPh;
    let limPhase = this.limPhase, limEnv = this.limEnv, limWasCut = this.limWasCut;
    let popDuck = this.popDuck;
    let thrGate = this.thrGate;
    let slapIdx = this.slapIdx;

    const TANH_BIAS = 0.62;
    const BIAS_OUT = Math.tanh(TANH_BIAS);
    const OUT_GAIN = 1.30;
    const EVEN_K = -0.32;
    const ODD_K = 0.06;
    // Formant stack. Gains raised from 1.0 / 0.68 / 0.42 and the top two bands widened (Q 5.2 ->
    // 1.9, 7.0 -> 3.0): the old three high-Q peaks did not survive measurement — the 1.28-2.56 kHz
    // band held 2.5 % of the WOT energy against 4-45 % in the two references, and a narrow peak
    // on a narrowband source adds almost nothing. As a broad boost on the header/link band it
    // is what carries the harshness.
    const FORM1_G = 1.4, FORM2_G = 2.6, FORM3_G = 1.0;
    const EXH_TRIM = 0.52;

    for (let i = 0; i < len; i++) {
      // ---- rev limiter envelope (first: the crank advance and the injectors need it) ----
      let limTarget = 1;
      let cutOnset = false;
      if (limiting) {
        limPhase += 1;
        if (limPhase >= limPeriod) limPhase -= limPeriod;
        const inCut = limPhase < limCutSamples;
        limTarget = inCut ? LIM_CUT_GAIN : 1;
        if (inCut && !limWasCut) cutOnset = true;
        limWasCut = inCut;
      } else if (limWasCut) {
        limWasCut = false;
      }
      limEnv += (limTarget - limEnv) * limAlpha;
      // one noise sample per frame, drawn up front so every stem (and the low body rumble, which
      // is filtered before the burble AM) reads the same source
      const w = noise.next();

      // ---- idle lope (sub-harmonic wobble of level and crank rate) ----
      wobPhA += wobIncA; if (wobPhA > TWO_PI) wobPhA -= TWO_PI;
      wobPhB += wobIncB; if (wobPhB > TWO_PI) wobPhB -= TWO_PI;
      let wob = 0;
      if (wobAmt > 0) {
        wob = (Math.sin(wobPhA) * 0.68 + Math.sin(wobPhB) * 0.52) * wobAmt;
      }

      // ---- crank ----
      // While the injectors are off the crank sags a little: that dip is what makes the limiter
      // read as rpm bouncing off the chip instead of a gate slamming shut. The idle lope adds
      // its own slow hunt on top.
      phase += cyc * invSr * (1 - LIM_PITCH_DIP * (1 - limEnv)) * (1 + WOBBLE_CRANK * wob);
      const fuelOn = limEnv > 0.5;
      const pulseLevel = pulseGain * (1 + WOBBLE_LEVEL * wob);
      let guard = 0;
      while (guard++ < 8) {
        const nextP = phase >= 1 ? 1 : this.evPhase[ev + 1];
        if (phase < nextP) break;
        if (fuelOn) {
          if (misfireProb > 0 && this.misfRng.unit() < misfireProb) {
            // the charge does not light: just a weak cough. NO exhaust pop here — the misfire pop
            // read as someone hitting a PVC pipe with a flip-flop at idle (player feedback), so the
            // idle keeps its rev-up / rev-down hunt (WOBBLE_HZ_A/B) and nothing else.
            stats.misfire++;
            this.fire(ev, cyc, thr, pulseLevel * 0.16, decayTau, chopSpread);
          } else {
            this.fire(ev, cyc, thr, pulseLevel, decayTau, chopSpread);
          }
          puffEnv = 1;                                    // turbulence + thump retrigger
          thumpEnv = 1;
        }
        ev++;
        if (ev >= n) { ev = 0; phase -= 1; }
      }

      // ---- pulse bank sums ----
      let a = 0, b = 0;
      for (let v = 0; v < kV; v++) {
        let amp = vAmp[v];
        if (amp <= 0) continue;
        if (vDelay[v] > 0) { vDelay[v] -= 1; continue; }
        vFreq[v] *= freqSweep;
        let ph = vPhase[v] + TWO_PI * vFreq[v] * invSr;
        if (ph > TWO_PI) ph -= TWO_PI;
        vPhase[v] = ph;
        amp *= vDecay[v];
        vAmp[v] = amp;
        let s = Math.sin(ph) * amp;
        if (vClick[v] > 0.0008) {
          vClick[v] *= clickDecay;
          s += noise.next() * vClick[v];
        }
        // combustion-chamber roar: decays with this cylinder's own blowdown
        let bst = vBurst[v];
        if (bst > 0.0006) {
          bst *= vBurstDec[v];
          vBurst[v] = bst;
          s += noise.next() * bst;
        }
        // shock front: a hard edge, flat to ~4 kHz (the rasp; see SHOCK_LEVEL)
        let edg = vEdge[v];
        if (edg > 0.002) {
          vEdge[v] = edg * vEdgeDec[v];
          s += edg;
        }
        if (vBank[v] === 0) a += s; else b += s;
      }

      // ---- per-bank exhaust: overdrive, then the bank's own body ----
      a = exhA.run(Math.tanh(a * 1.25));
      b = exhB.run(Math.tanh(b * 1.25));
      // ---- the primary pipes: each bank reflects off its collector ----
      a = headerA.run(a);
      b = headerB.run(b);
      let x = (a * 0.62 + b * 0.55) * (0.55 + 0.45 * load) * PIPE_TRIM;

      // ---- header / exhaust formants: three resonant peaks riding the firing line ----
      x += form1.run(x) * FORM1_G + form2.run(x) * FORM2_G + form3.run(x) * FORM3_G;

      // ---- collector + tailpipe, then the diffuser ----
      // The comb's output already IS direct + reflection train, so it is replaced, not blended:
      // summing a dry copy back in just comb-filters the note against its own delayed self and
      // takes 12 dB off the level.
      x = diffuser.run(collector.run(x));

      // ---- asymmetric soft saturation: even AND odd orders (the big-block snarl) ----
      // A biased tanh generates the 2nd, 4th, 6th ... order far harder than a symmetric one,
      // which is what makes a blown V8 read as fat instead of square; the x^2 term puts the even
      // sum tones back, and a touch of x^3 adds the odd bite on top.
      x = (Math.tanh(x * 1.30 + TANH_BIAS) - BIAS_OUT) * OUT_GAIN;
      x += EVEN_K * x * x + ODD_K * x * x * x;
      x *= EXH_TRIM;
      x = chest.run(x);
      x = tone.run(x);
      x = hp.run(x);

      // ---- exhaust flutter at high rpm: the column goes rough near the limiter ----
      if (flutDepth > 0) {
        flutPh += flutInc;
        if (flutPh > TWO_PI) flutPh -= TWO_PI;
        x *= 1 + flutDepth * Math.sin(flutPh);
      }

      // ---- crank-order sub (chest) ----
      crankPh += crankInc;
      if (crankPh > TWO_PI) crankPh -= TWO_PI;
      // ---- the idle lope on the body, then the low body rumble (the weight under the note) ----
      // The lope drags the whole column, not just the resonant pulse level (which is set in
      // fire()): applied here, before the rumble and the crank subs are summed, so the body
      // breathes at 9.6 / 13.1 Hz while the subs under it hold. The close-capture reference shows
      // exactly this: its idle envelope peaks at 8.5-9.5 Hz with a 30-40 Hz burble on top.
      if (wobAmt > 0) x *= 1 + LOPE_BODY * wob;
      // the broadband weight under the note (see RUMBLE_LEVEL)
      x += bodyBp.run(w) * rumbleAmp;
      // ---- burble: the exhaust column pulsates at crank rate (1x and 2x) ----
      // The cross-plane banks do not fire evenly, so the whole column swells and falls once and
      // twice per crank revolution. That AM is the growl; see BURBLE_*. Measured on the
      // reference clip: envelope modulation peaks at ~52 Hz and ~95-105 Hz, depth 0.43.
      x *= 1 + burbAmp * (BURBLE_1X * Math.sin(crankPh) + BURBLE_2X * Math.sin(2 * crankPh + 0.7));
      x += (Math.sin(crankPh) + 0.42 * Math.sin(2 * crankPh + 0.7)) * crankAmp;
      // ---- half-order (fireHz / 2): the lower order under the note ----
      // A cross-plane V8's two banks do not pull evenly, and the 4-stroke cycle puts a strong
      // component at half the firing rate — an octave below the note, not a sub-harmonic drone.
      // This is the "weight" of the reference: ref2 puts 46 % of its energy in 80-160 Hz and
      // 16 % in 30-80 Hz, i.e. an octave BELOW its 73 Hz firing line is the loudest region.
      halfPh += crankInc * 2;
      if (halfPh > TWO_PI) halfPh -= TWO_PI;
      x += (Math.sin(halfPh) + 0.30 * Math.sin(2 * halfPh + 1.1)) * halfAmp;

      // ---- per-firing sub-bass thump (40-70 Hz): the hit of every combustion event ----
      thumpPh += thumpInc * (1 + 0.16 * wob);
      if (thumpPh > TWO_PI) thumpPh -= TWO_PI;
      thumpEnv *= thumpDec;
      if (thumpEnv > 0.0005) x += Math.sin(thumpPh) * thumpEnv * thumpAmp;

      // ---- intake growl (throttle-gated, fast attack) + hiss + exhaust rasp ----
      thrGate += (thr - thrGate) * (thr > thrGate ? 0.0125 : 0.0022);
      const int = intBp.run(w) * intakeAmp + growlBp.run(w) * growlAmp * thrGate;

      // ---- inter-pulse air/exhaust turbulence ----
      puffEnv *= puffDec;
      const turb = turbBp.run(w) * turbAmp * (0.30 + 0.70 * puffEnv);
      const ras = raspBp.run(w) * raspAmp;

      // ---- supercharger: belt-driven mesh whine + mechanical mesh noise ----
      blPh += blInc;
      if (blPh > TWO_PI) blPh -= TWO_PI;
      blPh2 += blInc + blInc;
      while (blPh2 > TWO_PI) blPh2 -= TWO_PI;
      blPh3 += blInc * 3;
      while (blPh3 > TWO_PI) blPh3 -= TWO_PI;
      blPhH += blInc * 0.5;
      if (blPhH > TWO_PI) blPhH -= TWO_PI;
      const mesh = Math.sin(blPh) + 0.34 * Math.sin(blPh2) + (0.14 + 0.85 * stabEnv) * Math.sin(blPh3)
        + 0.10 * Math.sin(blPhH);
      // the blower sits further back while the exhaust is popping
      const bl = (mesh * blowerAmp + blMeshBp.run(w) * blNoiseAmp) * (1 - BLOWER_POP_DUCK * popDuck);
      stabEnv *= stabDecay;
      if (stabEnv < 0.001) stabEnv = 0;
      popDuck *= popDuckDec;

      // ---- combustion path: the fuel cut gates the engine, not the belt-driven blower ----
      // bodyGain trims the synthesised exhaust body (the page turns it down while the real
      // recording bank is carrying the texture); the blower, the pops and the limiter bounce
      // are outside it and stay at full level.
      let y = (x + int + ras + turb) * limEnv * bodyGain + bl * (1 - LIM_BLOWER_DUCK * (1 - limEnv));
      y = tone2.run(y) * 0.50;

      // ---- pop / crackle layer: event-driven transient voices ----
      // The rev limiter's cut is itself an event: the unburnt charge in the pipes lights off,
      // so every fuel cut gets a bright crack.
      if (cutOnset) {
        this.firePop(POP_LIMIT, 0.95 + 0.45 * rn, rn);
        stats.pop++;
        stats.limitPop++;
        if ((stats.pop & 7) === 0) this.postStats();
      }

      // scheduler: count down (in samples) to the next pop the events armed
      if (popCd >= 0) {
        popCd--;
        if (popCd <= 0) {
          popCd = -1;
          // NOTE: the pop is always *generated*; popGain only trims what leaves the worklet, so
          // the RNG / scheduler stay identical whether the layer is muted or not (that is what
          // lets the harness render the pop layer alone as render(popGain=1) - render(popGain=0)).
          this.firePop(popKind, popAmp, rn);
          stats.pop++;
          if (popKind === POP_STAB) stats.stabPop++;
          else if (popKind === POP_OVERRUN) stats.overrunPop++;
          else if (popKind === POP_MISFIRE) stats.misfirePop++;
          else stats.leanPop++;
          if ((stats.pop & 7) === 0) this.postStats();
          // queue the next one
          if (popKind === POP_STAB && clusterLeft > 0) {
            clusterLeft--;
            popCd = Math.ceil((0.016 + popRng.unit() * 0.042) * sr);
            popAmp = 0.70 + 0.40 * popRng.unit();
          } else if (popKind === POP_OVERRUN && clusterLeft > 0) {
            clusterLeft--;
            popCd = Math.ceil((0.011 + popRng.unit() * 0.034) * sr);
            popAmp = 0.45 + 0.55 * popRng.unit();
          } else if (popKind === POP_OVERRUN && overrunS > 0) {
            // another cluster later; the gaps widen as the pipes cool off
            const dec = 1 + 2.2 * (1 - overrunS / overrunS0);
            popCd = Math.ceil((0.045 + popRng.unit() * 0.22) * dec * sr);
            clusterLeft = 1 + ((popRng.unit() * 3.99) | 0);
            popAmp = 0.50 + 0.50 * popRng.unit();
          }
        }
      }
      if (overrunS > 0) overrunS--;

      // render the live pop voices
      let popSum = 0;
      for (let v = 0; v < kP; v++) {
        if (pLive[v] <= 0) continue;
        pLive[v]--;
        const nz = popNoise.next();
        let s = 0;
        if (pCEnv[v] > 0.0006) {
          pCEnv[v] *= pCDec[v];
          s += nz * pCEnv[v] * pCAmp[v];
        }
        if (pBEnv[v] > 0.0006) {
          pBEnv[v] *= pBDec[v];
          s += nz * pBEnv[v] * pBAmp[v];
        }
        const ring = pA[v] * pY1[v] - pR2[v] * pY2[v] + nz * pDrv[v];
        pY2[v] = pY1[v];
        pY1[v] = ring;
        s += ring * pRAmp[v];
        if (pTAmp[v] > 0.0005) {
          pTPh[v] += pTInc[v];
          if (pTPh[v] > TWO_PI) pTPh[v] -= TWO_PI;
          pTEnv[v] *= pTDec[v];
          s += Math.sin(pTPh[v]) * pTEnv[v] * pTAmp[v];
        }
        popSum += s;
      }
      // short bowl slap, pop layer only (the page's convolver adds the long tail on top)
      {
        const d1 = slapBuf[(slapIdx - slap1) & slapMask];
        const d2 = slapBuf[(slapIdx - slap2) & slapMask];
        slapBuf[slapIdx] = popSum;
        slapIdx = (slapIdx + 1) & slapMask;
        const sl = popSum + POP_SLAP1_G * d1 + POP_SLAP2_G * d2;
        if (sl > 1e-7 || sl < -1e-7) {
          y += popLp.run(sl) * popGain;
        }
      }

      // ---- master: soft-knee so a pop can never clip the bus ----
      let mag = y < 0 ? -y : y;
      if (mag > 0.72) {
        const over = mag - 0.72;
        mag = 0.72 + 0.24 * (over / (over + 0.24));      // asymptote 0.96
        y = y < 0 ? -mag : mag;
      }
      if (y !== y) y = 0;                                 // NaN guard
      out[i] = y > 1 ? 1 : y < -1 ? -1 : y;
    }

    this.phase = phase;
    this.ev = ev;
    this.blowerPh = blPh;
    this.blowerPh2 = blPh2;
    this.blowerPh3 = blPh3;
    this.blowerPhH = blPhH;
    this.crankPh = crankPh;
    this.halfPh = halfPh;
    this.thumpPh = thumpPh;
    this.thumpEnv = thumpEnv;
    this.puffEnv = puffEnv;
    this.wobPhA = wobPhA;
    this.wobPhB = wobPhB;
    this.flutPh = flutPh;
    this.limPhase = limPhase;
    this.limEnv = limEnv;
    this.limWasCut = limWasCut;
    this.popDuck = popDuck;
    this.thrGate = thrGate;
    this.stabEnv = stabEnv;
    this.popCd = popCd;
    this.popKind = popKind;
    this.popAmp = popAmp;
    this.clusterLeft = clusterLeft;
    this.overrunS = overrunS;
    this.overrunS0 = overrunS0;
    this.slapIdx = slapIdx;
    return true;
  }
}

registerProcessor('mjm-engine', MJMEngineProcessor);
