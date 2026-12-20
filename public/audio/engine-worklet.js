/*
 * Monster Jam · engine-worklet.js
 *
 * Firing-order combustion-pulse engine for the AudioWorklet thread: a supercharged big-block.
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
 *     exhaust mode, plus a broadband ignition click. Per-cylinder header delay, level and pitch
 *     variance are deterministic so no two cylinders are identical.
 *   - Banks are summed through their own exhaust formant, then an asymmetric (even-harmonic)
 *     overdrive, a low shelf -> "chest", and a crank-order sub under the firing note.
 *   - Stems: intake noise, exhaust rasp, crank-order sub, belt-driven supercharger whine.
 *   - Rev limiter: a soft fuel-cut bounce (see LIM_* below), NOT an audio-rate gate.
 *
 * Engine character: SUPERCHARGED (belt-driven roots/twin-screw), never turbocharged — there is
 * no spool, no lag and no turbine whistle anywhere in here. The blower is bolted to the crank by
 * a belt, so its whine is a pure multiple of engine rpm and starts on the same sample the
 * throttle does.
 *
 * Zero sample files, zero allocation in process(), bounded voices. Mono out; the page mixes it
 * with the rest of the game audio.
 *
 * MIT licensed — see CREDITS.md in this folder.
 */

const TWO_PI = Math.PI * 2;

/** Blown big-block V8, cross-plane crank. */
const ORDER = [1, 8, 4, 3, 6, 5, 7, 2];
const BANK_A = [1, 3, 5, 7];

/** Hard ceiling on simultaneously decaying pulses. */
const MAX_VOICES = 16;
/** Rev limiter starts cutting fuel here (the truck's Jolt engine redlines at 7000). */
const REDLINE_RPM = 7000;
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
/** Blower trim: measured so the whine peak sits ~-16 dB under the firing line at 4000 rpm. */
const BLOWER_TRIM = 0.075;

// ------------------------------------------------------------------------ rev limiter ---
// A 1500 hp big-block on the chip does not clip its output at audio rate (that is a
// bitcrusher). The ignition box cuts fuel: a short gap of 60-90 ms, then fuel comes back, the
// crank picks up the charge and hits the chip again — a bounce at a few Hz, with a brighter
// exhaust pop every time the fuel drops out.
const LIM_HZ = 5;               // bounce rate: ~10 cut events in 2 s
const LIM_CUT_FRAC = 0.45;      // 45 % of each 200 ms cycle is fuel-off -> 90 ms gaps
const LIM_CUT_GAIN = 0.24;      // what is left of the exhaust note while the injectors are off
const LIM_BLOWER_DUCK = 0.35;   // the blower keeps turning on the belt: it only ducks 35 %
const LIM_EDGE_S = 0.003;       // one-pole smoothing of the cut edge (~9 ms rise, click-free)
const LIM_PITCH_DIP = 0.012;    // the crank sags 1.2 % while the fuel is cut -> rpm bounce
const LIM_POP_HZ = 2600;        // exhaust pop band base (scaled up with rpm in shapeFilters)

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
    if (type === 'ls') {
      // low shelf: the chest of a blown big-block lives down here
      const A = Math.pow(10, (gainDb || 0) / 40);
      const sq = 2 * Math.sqrt(A) * ((sn / 2) * Math.SQRT2);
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

class MJMEngineProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'rpm', defaultValue: 1200, minValue: 0, maxValue: 12000, automationRate: 'k-rate' },
      { name: 'throttle', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'load', defaultValue: 0.3, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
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
      this.evPhase[i] = i / n;                 // even-fire: 90° apart
      this.evBank[i] = aSet.has(ORDER[i]) ? 0 : 1;
    }
    this.evPhase[n] = 1;

    // Deterministic per-cylinder variance (header delay / level / pitch).
    const rnd = new Rng(0x9e3779b9);
    this.cDelay = new Float64Array(n);
    this.cAmp = new Float64Array(n);
    this.cPitch = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const isB = this.evBank[i] === 1;
      this.cDelay[i] = ((isB ? 0.0022 : 0) + rnd.unit() * 0.0018) * this.sr;
      this.cAmp[i] = 0.88 + rnd.unit() * 0.24;
      this.cPitch[i] = 0.985 + rnd.unit() * 0.03;
    }

    // ---- voice pool ----
    this.vPhase = new Float64Array(MAX_VOICES);
    this.vFreq = new Float64Array(MAX_VOICES);
    this.vAmp = new Float64Array(MAX_VOICES);
    this.vDecay = new Float64Array(MAX_VOICES);
    this.vClick = new Float64Array(MAX_VOICES);
    this.vDelay = new Float64Array(MAX_VOICES);
    this.vBank = new Int8Array(MAX_VOICES);
    this.vNext = 0;
    this.clickDecay = Math.exp(-1 / (0.00045 * this.sr));

    // ---- running state ----
    this.phase = 0;
    this.ev = 0;
    this.noise = new Rng(0x1234567);
    this.blowerPh = 0;          // mesh fundamental
    this.blowerPh2 = 0;         // 2nd gear-mesh partial
    this.blowerPh3 = 0;         // 3rd partial (also carries the belt chirp)
    this.blowerPhH = 0;         // half-order rotor-pass growl
    this.crankPh = 0;           // crank-order sub (chest)
    this.limPhase = 0;          // position inside the fuel-cut bounce
    this.limEnv = 1;            // 0..1 smoothed fuel-cut gain
    this.limWasCut = false;
    this.popEnv = 0;            // exhaust pop on each fuel cut
    this.popPh = 0;
    this.stabEnv = 0;           // belt chirp on a throttle stab
    this._lastThrIn = -1;

    // rev-limiter geometry (in samples)
    this.limPeriod = this.sr / LIM_HZ;
    this.limCutSamples = this.limPeriod * LIM_CUT_FRAC;

    // ---- filters ----
    this.exhA = new Biquad();
    this.exhB = new Biquad();
    this.chest = new Biquad();          // low shelf: crank-heavy bottom end
    this.tone = new Biquad();
    this.tone2 = new Biquad();
    this.intBp = new Biquad();
    this.raspBp = new Biquad();
    this.blMeshBp = new Biquad();       // mechanical gear-mesh noise under the whine
    this.popBp = new Biquad();          // bright exhaust pop on each fuel cut
    this.hp = new Biquad();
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
    // exhaust: body formant sits a couple of orders above the firing frequency
    this.exhA.set('lp', 240 + 900 * rn, 0.8, sr);
    this.exhB.set('lp', 300 + 1250 * rn, 0.8, sr);
    this.tone.set('lp', 700 + 3900 * rn + 600 * thr, 0.9, sr);
    this.tone2.set('lp', 1300 + 5600 * rn, 0.7, sr);
    // chest shelf: a fixed low corner (~55 Hz at idle) so it lifts the crank orders and the
    // sub without simply making the firing note louder at idle (firing line = 80 Hz there)
    this.chest.set('ls', 55 + 40 * rn, 0.7, sr, 4);
    // high-pass still strips the sub-woof, but no longer the crank orders: 0.55 x firing
    // = 2.2 x crank order, so the 2nd crank order (the chest at idle) survives
    this.hp.set('hp', Math.max(38, fireHz * 0.55), 0.9, sr);
    this.intBp.set('bp', 260 + 620 * rn, 0.9, sr);
    this.raspBp.set('bp', Math.min(9000, Math.max(220, fireHz * 3.4)), 1.8, sr);
    // blower: narrow band that rides the gear-mesh frequency (mechanical whine under load)
    this.blMeshBp.set('bp', Math.min(9000, Math.max(300, whineHz * 1.5)), 5.5, sr);
    // fuel-cut pop: brighter than the exhaust note, and brighter again with revs
    this.popBp.set('bp', LIM_POP_HZ + 1900 * rn, 1.2, sr);
  }

  /** Fire cylinder event `i`: schedule one decaying pressure pulse. */
  fire(i, cyc, thr, gain, decay) {
    const v = this.vNext;
    this.vNext = (v + 1) % MAX_VOICES;
    const fireHz = cyc * this.n;
    this.vPhase[v] = 0;
    this.vFreq[v] = fireHz * 1.06 * this.cPitch[i];
    this.vAmp[v] = this.cAmp[i] * (0.42 + 0.5 * thr) * gain;
    this.vDecay[v] = decay;
    this.vClick[v] = 0.25 + 0.55 * thr;
    this.vDelay[v] = this.cDelay[i];
    this.vBank[v] = this.evBank[i];
  }

  process(inputs, outputs, params) {
    const outCh = outputs[0];
    if (!outCh || outCh.length === 0) return true;
    const out = outCh[0];
    const len = out.length;

    const rpm = params.rpm[0];
    const thr = params.throttle[0];
    const load = params.load[0];
    this.shapeFilters(rpm, thr);

    const sr = this.sr;
    const invSr = this.invSr;
    const n = this.n;
    const cyc = rpm / 120;                                    // 720° cycles per second
    const rn = Math.min(1, rpm / REDLINE_RPM);
    const kV = MAX_VOICES;
    const vPhase = this.vPhase, vFreq = this.vFreq, vAmp = this.vAmp;
    const vDecay = this.vDecay, vClick = this.vClick, vDelay = this.vDelay, vBank = this.vBank;

    // Pulse length follows rpm. At 7000 rpm a cylinder fires every 2.1 ms, so a 9 ms pulse would
    // smear across four firings AND outlive the 16-voice pool (voice stealing = clicks). Real
    // exhaust pulses shorten and sharpen as the revs climb, which is also what makes the firing
    // order audible at the limiter instead of a wash. One exp per 128 samples.
    const decayTau = 0.0105 - 0.0062 * rn;                     // 10.5 ms idle -> 4.3 ms redline
    // The pulse's pitch glide must not drag its spectral peak below the firing frequency: if the
    // pulse energy lands on the 5th crank-cycle harmonic the note reads as a drone instead of the
    // firing order. Short glide (was 14 ms, a kick-drum dive) keeps the peak on the firing
    // fundamental and its octaves.
    const sweepTau = 0.045 - 0.010 * rn;
    const pulseDecay = Math.exp(-1 / (decayTau * sr));
    const freqSweep = Math.exp(-1 / (sweepTau * sr));
    // Shortening the pulse thins the energy, so compensate the level with rpm.
    const pulseGain = 1 + 0.55 * rn;

    const clickDecay = this.clickDecay;
    const exhA = this.exhA, exhB = this.exhB, chest = this.chest, tone = this.tone, tone2 = this.tone2;
    const intBp = this.intBp, raspBp = this.raspBp, blMeshBp = this.blMeshBp, popBp = this.popBp;
    const hp = this.hp;
    const noise = this.noise;

    // stem levels (per block, so no work per sample)
    const intakeAmp = 0.05 + 0.1 * thr * (0.35 + 0.65 * rn);
    const raspAmp = 0.03 + 0.1 * load * rn;
    // crank-order sub: the chest of the engine. Strongest at idle, where the exhaust note is
    // thinnest and the chest is all you hear, and it thins as the revs come up.
    const crankInc = TWO_PI * (rpm / 60) * invSr;
    // the sub is gated out below ~200 rpm: a frozen sine would be a DC offset, not a note
    const crankAmp = (0.026 + 0.010 * load) * (1 - 0.72 * rn) * Math.min(1, rpm / 200);
    // supercharger whine: rpm-locked, no spool. Quiet under the exhaust, louder as the blower is
    // driven harder (throttle) and with revs.
    const whineHz = (rpm / 60) * BLOWER_ORDER;
    const blInc = TWO_PI * whineHz * invSr;
    const blowerAmp = BLOWER_TRIM * (0.22 + 0.78 * thr) * (0.30 + 0.70 * rn)
      * Math.min(1, rpm / 300);          // same reason: no whine (or DC) from a stopped blower
    const blNoiseAmp = blowerAmp * (0.35 + 0.65 * load) * 0.8;

    // ---- rev limiter: soft fuel-cut bounce ----
    const limiting = rpm > LIMIT_ON_RPM;
    const limPeriod = this.limPeriod;
    const limCutSamples = this.limCutSamples;
    // Per-sample one-pole coefficient: bounds the edge to LIM_CUT_GAIN over ~9 ms, so the cut
    // can never produce a step (no click, no buzz — the old gate was a 1.9 kHz square wave).
    const limAlpha = 1 - Math.exp(-1 / (LIM_EDGE_S * sr));
    const popDecay = Math.exp(-1 / (0.016 * sr));
    const popHz = LIM_POP_HZ + 1900 * rn;
    const popInc = TWO_PI * popHz * 0.5 * invSr;
    const popAmp = 0.085 + 0.05 * rn;
    const stabDecay = Math.exp(-1 / (0.028 * sr));
    // a throttle stab arms the belt chirp (thr jumps by > 0.25 inside one block)
    const stab = this._lastThrIn >= 0 && thr - this._lastThrIn > 0.25;
    this._lastThrIn = thr;

    let phase = this.phase;
    let ev = this.ev;
    let blPh = this.blowerPh, blPh2 = this.blowerPh2, blPh3 = this.blowerPh3, blPhH = this.blowerPhH;
    let crankPh = this.crankPh;
    let limPhase = this.limPhase, limEnv = this.limEnv, limWasCut = this.limWasCut;
    let popEnv = this.popEnv, popPh = this.popPh;
    let stabEnv = stab ? 1 : this.stabEnv;
    const TANH_BIAS = 0.58;
    const BIAS_OUT = Math.tanh(TANH_BIAS);
    const EVEN_K = -0.30;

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

      // ---- crank ----
      // While the injectors are off the crank sags a little: that dip is what makes the limiter
      // read as rpm bouncing off the chip instead of a gate slamming shut.
      phase += cyc * invSr * (1 - LIM_PITCH_DIP * (1 - limEnv));
      const fuelOn = limEnv > 0.5;
      let guard = 0;
      while (guard++ < 8) {
        const nextP = phase >= 1 ? 1 : this.evPhase[ev + 1];
        if (phase < nextP) break;
        if (fuelOn) this.fire(ev, cyc, thr, pulseGain, pulseDecay);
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
        if (vBank[v] === 0) a += s; else b += s;
      }

      // ---- per-bank exhaust: overdrive, then the body formant ----
      a = exhA.run(Math.tanh(a * 1.25));
      b = exhB.run(Math.tanh(b * 1.25));
      let x = (a * 0.62 + b * 0.55) * (0.55 + 0.45 * load);

      // ---- asymmetric overdrive: even harmonics (the big-block bark) ----
      // A biased tanh generates the 2nd, 4th, 6th ... order far harder than a symmetric one,
      // which is what makes a blown V8 read as fat instead of square.
      x = (Math.tanh(x * 1.05 + TANH_BIAS) - BIAS_OUT) * 1.40;
      // squaring term: the other half of the even-harmonic recipe. A saturated pulse train is
      // odd-harmonic heavy, and x^2 puts the 2nd order (and the sum tones around it) back in;
      // the high-pass that follows removes the DC it makes.
      x += EVEN_K * x * x;
      x = chest.run(x);
      x = tone.run(x);
      x = hp.run(x);

      // ---- crank-order sub (chest) ----
      crankPh += crankInc;
      if (crankPh > TWO_PI) crankPh -= TWO_PI;
      x += (Math.sin(crankPh) + 0.42 * Math.sin(2 * crankPh + 0.7)) * crankAmp;

      // ---- intake + exhaust rasp ----
      const w = noise.next();
      const int = intBp.run(w) * intakeAmp;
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
      const bl = mesh * blowerAmp + blMeshBp.run(w) * blNoiseAmp;
      stabEnv *= stabDecay;
      if (stabEnv < 0.001) stabEnv = 0;

      // ---- combustion path: the fuel cut gates the engine, not the belt-driven blower ----
      let y = (x + int + ras) * limEnv + bl * (1 - LIM_BLOWER_DUCK * (1 - limEnv));

      // ---- fuel-cut pop: the unburnt charge in the pipes lights off ----
      if (cutOnset) { popEnv = 1; popPh = 0; }
      if (popEnv > 0.0004) {
        popPh += popInc;
        if (popPh > TWO_PI) popPh -= TWO_PI;
        popEnv *= popDecay;
        y += (popBp.run(w) * 1.7 + Math.sin(popPh) * 0.5) * popEnv * popAmp;
      } else {
        popEnv = 0;
      }

      y = tone2.run(y) * 0.50;
      if (y !== y) y = 0;                                     // NaN guard
      out[i] = y > 1 ? 1 : y < -1 ? -1 : y;
    }

    this.phase = phase;
    this.ev = ev;
    this.blowerPh = blPh;
    this.blowerPh2 = blPh2;
    this.blowerPh3 = blPh3;
    this.blowerPhH = blPhH;
    this.crankPh = crankPh;
    this.limPhase = limPhase;
    this.limEnv = limEnv;
    this.limWasCut = limWasCut;
    this.popEnv = popEnv;
    this.popPh = popPh;
    this.stabEnv = stabEnv;
    return true;
  }
}

registerProcessor('mjm-engine', MJMEngineProcessor);
