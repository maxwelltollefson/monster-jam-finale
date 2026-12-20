/*
 * Monster Jam · engine-worklet.js
 *
 * Firing-order combustion-pulse engine for the AudioWorklet thread.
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
 *   - Banks are summed through their own exhaust formant, then a tracking low-pass.
 *   - Stems: intake noise, exhaust rasp, blower whine, rev-limiter chop.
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
/** Rev limiter starts chopping here (the truck's Jolt engine redlines at 7000). */
const REDLINE_RPM = 7000;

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
  set(type, hz, q, sr) {
    const f = Math.min(Math.max(hz, 10), sr * 0.45);
    const w0 = TWO_PI * f / sr;
    const cs = Math.cos(w0);
    const sn = Math.sin(w0);
    const alpha = sn / (2 * Math.max(0.05, q));
    let b0, b1, b2, a0, a1, a2;
    if (type === 'lp') {
      b0 = (1 - cs) * 0.5; b1 = 1 - cs; b2 = (1 - cs) * 0.5;
    } else if (type === 'hp') {
      b0 = (1 + cs) * 0.5; b1 = -(1 + cs); b2 = (1 + cs) * 0.5;
    } else {
      b0 = alpha; b1 = 0; b2 = -alpha;
    }
    a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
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
    // envelope constants (per-sample multipliers)
    this.pulseDecay = Math.exp(-1 / (0.0092 * this.sr));
    this.clickDecay = Math.exp(-1 / (0.00045 * this.sr));
    this.freqSweep = Math.exp(-1 / (0.014 * this.sr));

    // ---- running state ----
    this.phase = 0;
    this.ev = 0;
    this.noise = new Rng(0x1234567);
    this.blowerPh = 0;
    this.blowerPh2 = 0;
    this.limCut = 1;
    this.limPh = 0;

    // ---- filters ----
    this.exhA = new Biquad();
    this.exhB = new Biquad();
    this.tone = new Biquad();
    this.tone2 = new Biquad();
    this.intBp = new Biquad();
    this.raspBp = new Biquad();
    this.screamBp = new Biquad();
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
    // exhaust: body formant sits a couple of orders above the firing frequency
    this.exhA.set('lp', 240 + 900 * rn, 0.8, sr);
    this.exhB.set('lp', 300 + 1250 * rn, 0.8, sr);
    this.tone.set('lp', 700 + 4200 * rn + 600 * thr, 0.9, sr);
    this.tone2.set('lp', 1400 + 6000 * rn, 0.7, sr);
    // high-pass just under the firing frequency: removes the sub-order 'woof' so the note
    // reads as the firing pulse train instead of a rumble
    this.hp.set('hp', Math.max(55, fireHz * 0.72), 0.9, sr);
    this.intBp.set('bp', 260 + 620 * rn, 0.9, sr);
    this.raspBp.set('bp', Math.min(9000, Math.max(220, fireHz * 3.4)), 1.8, sr);
    this.screamBp.set('bp', 2600 + 2200 * rn, 2.4, sr);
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

    const rpmArr = params.rpm;
    const thrArr = params.throttle;
    const loadArr = params.load;
    const rpm = rpmArr[0];
    const thr = thrArr[0];
    const load = loadArr[0];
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
    const pulseDecayNow = Math.exp(-1 / (decayTau * sr));
    const freqSweepNow = Math.exp(-1 / (sweepTau * sr));
    // Shortening the pulse thins the energy, so compensate the level with rpm.
    const pulseGain = 1 + 0.55 * rn;

    const pulseDecay = pulseDecayNow, clickDecay = this.clickDecay, freqSweep = freqSweepNow;
    const exhA = this.exhA, exhB = this.exhB, tone = this.tone, tone2 = this.tone2;
    const intBp = this.intBp, raspBp = this.raspBp, screamBp = this.screamBp, hp = this.hp;
    const noise = this.noise;

    // stem levels (per block, so no work per sample)
    const intakeAmp = 0.05 + 0.1 * thr * (0.35 + 0.65 * rn);
    const raspAmp = 0.03 + 0.1 * load * rn;
    const screamAmp = 0.09 * thr * Math.max(0, rn - 0.62) / 0.38;
    const blowerAmp = 0.012 + 0.075 * (0.25 + 0.75 * thr) * rn;
    const blowerHz = rpm / 60 * 31;                            // roots blower: ~31 lobes/rev
    const blowerInc = TWO_PI * blowerHz * invSr;
    const blowerInc2 = blowerInc * 2.01;
    // rev limiter: a hard chop at redline, on an audio-rate square so it clicks like a limiter
    const limiting = rpm > REDLINE_RPM * 0.965;

    let phase = this.phase;
    let ev = this.ev;
    let blPh = this.blowerPh;
    let blPh2 = this.blowerPh2;
    let limPh = this.limPh;

    for (let i = 0; i < len; i++) {
      // ---- crank ----
      phase += cyc * invSr;
      let guard = 0;
      while (guard++ < 8) {
        const nextP = phase >= 1 ? 1 : this.evPhase[ev + 1];
        if (phase < nextP) break;
        this.fire(ev, cyc, thr, pulseGain, pulseDecay);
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
      x = tone.run(x);
      x = hp.run(x);

      // ---- intake + exhaust rasp ----
      const w = noise.next();
      const int = intBp.run(w) * intakeAmp;
      const ras = raspBp.run(w) * raspAmp;
      const scr = screamBp.run(w) * screamAmp;

      // ---- blower whine (two partials) ----
      blPh += blowerInc;
      if (blPh > TWO_PI) blPh -= TWO_PI;
      blPh2 += blowerInc2;
      if (blPh2 > TWO_PI) blPh2 -= TWO_PI;
      const bl = (Math.sin(blPh) + 0.42 * Math.sin(blPh2)) * blowerAmp;

      let y = x + int + ras + scr + bl;

      // ---- rev limiter chop ----
      if (limiting) {
        limPh += 1;
        if (limPh > 24) limPh = 0;
        const cut = limPh < 13 ? 0.15 : 1;
        this.limCut += (cut - this.limCut) * 0.35;
        y *= this.limCut;
      } else if (this.limCut < 1) {
        this.limCut += (1 - this.limCut) * 0.1;
        y *= this.limCut;
      }

      y = tone2.run(y) * 0.55;
      if (y !== y) y = 0;                                     // NaN guard
      out[i] = y > 1 ? 1 : y < -1 ? -1 : y;
    }

    this.phase = phase;
    this.ev = ev;
    this.blowerPh = blPh;
    this.blowerPh2 = blPh2;
    this.limPh = limPh;
    return true;
  }
}

registerProcessor('mjm-engine', MJMEngineProcessor);
