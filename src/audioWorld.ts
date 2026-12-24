/**
 * World sound buffers: the stadium crowd, and the PA / stadium-noise stingers.
 *
 * THE CROWD IS A REAL RECORDING; THE SYNTHESIS BELOW IS ITS OFFLINE FALLBACK
 * -------------------------------------------------------------------------
 * The PA / tyre / suspension / crush sounds here are still generated in code (like the reverb
 * impulse in `audio.ts`), and that is right for them: they are short, deterministic and there is
 * no asset to fetch. The CROWD is not: a synthesised crowd (noise through gliding formants) never
 * stopped sounding like surf, so the six crowd roles — `CROWD_ROLES` below — are played from real
 * CC0 recordings in `public/audio/crowd/` (credits, licences and every measured number in
 * `public/audio/crowd/CREDITS.md` and `public/audio/NOTES.md`).
 *
 * The recipes in this file stay as the FALLBACK: `loadCrowdBank()` in `audioSamples.ts` never
 * throws, and every role it could not fetch or decode is still cooked here, so a missing asset or
 * a phone on a dead link can only cost the recording — never the crowd, and never silence.
 *
 * WHY BUFFERS AND NOT NODES
 * -------------------------
 * The obvious way to build a reacting crowd is a fan-out of permanent filter chains (murmur +
 * swell + gasp + roar + ohhh × bandpasses). That costs ~16 live AudioNodes on a graph that has to
 * stay near 50 on an iPhone, and its envelopes fight over the same AudioParams the moment two
 * reactions overlap (the "pumping" the brief warned about).
 *
 * Instead each sound is ONE mono AudioBuffer, INCLUDING its envelope and (in the synth fallback)
 * its formant movement and internal chorus. A reaction is then one `AudioBufferSourceNode` + one
 * `GainNode` — the same transient-voice shape the impact / exhaust-pop one-shots already use — and
 * the two loop beds (murmur, swell) are one source + one gain each. Total permanent cost: 4 nodes.
 *
 * HOW THE FALLBACK CROWD IS SYNTHESISED
 * -------------------------------------
 * A stadium crowd is not a noise swell. It is thousands of incoherent voices, each a buzzy source
 * through vowel formants, summed until the individual pitch is gone and only the formant REGION
 * survives. So: independent white-noise sources (one per band — that incoherence is what makes it
 * read as many voices rather than one hiss), each through a resonator, with the formant centres
 * GLIDING over time (that glide is the whole difference between "crowd noise" and "an audience
 * going ooooh"), plus a slow random amplitude babble at 1.5-5 Hz per band.
 *
 * PA stingers are the honest substitute for a synthesised announcer voice — see `NOTES.md`
 * ("the announcer") for the measurement that rejected the formant voice.
 */

/**
 * The crowd roles a real recording can supply. `audioSamples.loadCrowdBank()` fetches one file
 * per role from `public/audio/crowd/`; anything it cannot supply is baked here instead.
 *
 *   murmur   the ambient bed under a run (stadium ambience, loops)
 *   swell    the same crowd when it is interested — the bed the air-time swell brings up (loops)
 *   gasp     a collective gasp (a save, a big moment going wrong)
 *   ohhh     the deflated "ohhh" (the truck ends up on its lid)
 *   roar     the house coming off its seats, ~2.4 s
 *   roarBig  the biggest one, ~3.4 s — flips and monster air
 */
export type CrowdRole = 'murmur' | 'swell' | 'gasp' | 'ohhh' | 'roar' | 'roarBig';

/** Every role a recording can replace (the rest of `WorldBank` is always synthesised). */
export const CROWD_ROLES: CrowdRole[] = ['murmur', 'swell', 'gasp', 'ohhh', 'roar', 'roarBig'];

/** Smooth 0..1 random walk source (seeded, so every render is identical). */
function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 2147483648 - 1;          // -1..1
  };
}

/** RBJ bandpass (constant peak gain) with movable coefficients. */
class Bp {
  private a1 = 0; private a2 = 0; private b0 = 0; private b2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(private sr: number) {}
  set(f: number, q: number): void {
    const w = (2 * Math.PI * Math.min(f, this.sr * 0.45)) / this.sr;
    const cw = Math.cos(w), sw = Math.sin(w);
    const alpha = sw / (2 * Math.max(0.1, q));
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * cw) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  run(x: number): number {
    const y = this.b0 * x + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

/** RBJ 2-pole low-pass — the body of a horn, the roll-off of a PA cabinet. */
class Lp {
  private a1 = 0; private a2 = 0; private b0 = 0; private b1 = 0; private b2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(private sr: number) {}
  set(f: number, q = 0.707): void {
    const w = (2 * Math.PI * Math.min(f, this.sr * 0.45)) / this.sr;
    const cw = Math.cos(w), sw = Math.sin(w);
    const alpha = sw / (2 * Math.max(0.1, q));
    const a0 = 1 + alpha;
    this.b0 = ((1 - cw) / 2) / a0;
    this.b1 = (1 - cw) / a0;
    this.b2 = ((1 - cw) / 2) / a0;
    this.a1 = (-2 * cw) / a0;
    this.a2 = (1 - alpha) / a0;
  }
  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

/**
 * Triggerless sine oscillator: the coupled form `s += k c; c -= k s` with `k = 2 sin(pi f / sr)`.
 * One multiply-add per sample instead of a `Math.sin` — a 26-partial stadium horn is 1.9 M sine
 * evaluations the naive way (112 ms of bake time) and ~4 ms this way. The coupled form's amplitude
 * error grows slowly, so it is renormalised every 4096 samples.
 */
class Osc {
  private s: number; private c: number; private k = 0; private n = 0;
  constructor(private sr: number, phase = 0) {
    this.s = Math.sin(phase);
    this.c = Math.cos(phase);
  }
  set(freq: number): void { this.k = 2 * Math.sin((Math.PI * freq) / this.sr); }
  run(): number {
    const s = this.s + this.k * this.c;
    const c = this.c - this.k * s;
    this.s = s; this.c = c;
    if ((++this.n & 4095) === 0) {
      const m = Math.hypot(s, c);
      if (m > 1e-6) { this.s /= m; this.c /= m; }
    }
    return s;
  }
}

/** Peak-normalise to 1.0 (the graph's gains own the absolute level). */
function normalise(buf: Float32Array, target = 1): Float32Array {
  let p = 0;
  for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > p) p = a; }
  if (p > 1e-9) {
    const k = target / p;
    for (let i = 0; i < buf.length; i++) buf[i] *= k;
  }
  return buf;
}

/**
 * FATTEN — the crowd's density, not just its peak.
 *
 * A baked reaction is peak-normalised, so how loud it actually is depends on how DENSE the
 * waveform is. The per-band babble that makes a crowd read as thousands of voices leaves the
 * buffer very peaky: measured, `roarBig` had a crest factor of 7.8 (peak 1.00, RMS 0.128) —
 * 18 dB from peak to RMS. A reaction played at a gain that keeps its peaks under the master
 * ceiling is then ~9 dB UNDER the engine bed in RMS: measured in the shipped mix, the backflip
 * reaction sat at -24.4 dBFS RMS against the engine's -15.1 dBFS and the whole mix moved by
 * +0.5 dB, i.e. it was masked (the player's "you can't really hear it").
 *
 * Rounding the peaks with a tanh and renormalising keeps the peak, the length, the formants and
 * the babble — it just removes the empty headroom between the peaks and the body of the sound,
 * which is what the ear hears. Drive is gentle (2.2) so the texture survives.
 */
function fatten(buf: Float32Array, drive = 2.2): Float32Array {
  for (let i = 0; i < buf.length; i++) buf[i] = Math.tanh(buf[i] * drive);
  return normalise(buf);
}

/** Equal-power wrap crossfade: turns a generated tail into a seamless loop. */
function loopable(buf: Float32Array, fadeSamples: number): Float32Array {
  const n = buf.length - fadeSamples;
  const out = new Float32Array(n);
  out.set(buf.subarray(0, n));
  for (let i = 0; i < fadeSamples; i++) {
    const t = i / fadeSamples;
    const a = Math.cos(t * Math.PI * 0.5);      // tail fading out
    const b = Math.sin(t * Math.PI * 0.5);      // head fading in
    out[i] = out[i] * b + buf[n + i] * a;
  }
  return out;
}

// ------------------------------------------------------------------ crowd ---

/** One resonator band of a crowd: independent noise, its own babble, a gliding formant. */
interface Band {
  f0: number;       // starting centre frequency, Hz
  f1: number;       // ending centre frequency, Hz
  q: number;
  gain: number;
  babble: number;   // 0..1 depth of the 1.5-5 Hz amplitude wander
  seed: number;
}

/**
 * Sum `bands` of incoherent noise-through-resonators. Each band's centre glides linearly from f0
 * to f1 over the buffer and its level wanders at a few Hz — no two bands move together, so the sum
 * never sounds like a single filtered hiss. That per-band babble is what makes forty thousand
 * people sound like people instead of like surf.
 */
function crowdBandsAM(len: number, sr: number, bands: Band[], dur: number): Float32Array {
  const out = new Float32Array(len);
  // Biquad state is kept in LOCALS inside the hot loop: reading and writing five fields on `this`
  // per sample (the readable `Bp.run()` shape) cost 3x the time of the whole run.
  for (const b of bands) {
    const nrng = makeRng(b.seed ^ 0x9e3779b9);
    // the noise source is an inline xorshift, not a closure: one call per sample over 840 k
    // samples was half the murmur's bake time
    let ns = (b.seed >>> 0) || 1;
    const rate = 1.1 + Math.abs(nrng()) * 3.4;         // babble rate, Hz
    const seg = Math.max(32, Math.round(sr / rate));
    let env = 1, envFrom = 1, envTo = 1, envPos = seg;
    let envStep = 0;
    let b0 = 0, b1 = 0, a1 = 0, a2 = 0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const gain = b.gain;
    for (let i = 0; i < len; i++) {
      if ((i & 63) === 0) {
        const t = i / len;
        const w = (2 * Math.PI * (b.f0 + (b.f1 - b.f0) * t)) / sr;
        const cw = Math.cos(w), sw = Math.sin(w);
        const alpha = sw / (2 * Math.max(0.1, b.q));
        const a0 = 1 + alpha;
        b0 = alpha / a0;
        b1 = 0;
        a1 = (-2 * cw) / a0;
        a2 = (1 - alpha) / a0;
      }
      if (--envPos <= 0) {
        envPos = seg + Math.round(nrng() * seg * 0.5);
        envFrom = env;
        envTo = 1 - b.babble + b.babble * (0.3 + 0.7 * (nrng() * 0.5 + 0.5));
        envStep = (envTo - envFrom) / envPos;
      }
      env += envStep;
      ns ^= ns << 13; ns >>>= 0;
      ns ^= ns >>> 17;
      ns ^= ns << 5; ns >>>= 0;
      const x = ns / 2147483648 - 1;
      // constant-peak bandpass with b1 = 0: y = b0(x - x2) - a1 y1 - a2 y2
      const y = b0 * (x - x2) - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x;
      y2 = y1; y1 = y;
      out[i] += y * gain * env;
    }
    void dur;
  }
  return out;
}

/**
 * The murmur bed: a quiet, stadium-sized wash. Formants sit where a big crowd's vowels sit
 * (250-750 Hz body, a little 900-1500 Hz "voices"), with NO top end — a distant crowd is a low
 * roar, everything above ~2 kHz is air absorption.
 */
export function bakeMurmur(sr: number, seconds = 6): Float32Array {
  const fade = Math.round(sr * 0.6);
  const len = Math.round(sr * seconds) + fade;
  const b = crowdBandsAM(len, sr, [
    { f0: 190, f1: 230, q: 0.55, gain: 1.00, babble: 0.55, seed: 0x1a2b3c4d },
    { f0: 300, f1: 340, q: 0.70, gain: 0.90, babble: 0.70, seed: 0x2b3c4d5e },
    { f0: 430, f1: 470, q: 0.90, gain: 0.80, babble: 0.80, seed: 0x3c4d5e6f },
    { f0: 620, f1: 560, q: 1.10, gain: 0.60, babble: 0.85, seed: 0x4d5e6f70 },
    { f0: 880, f1: 820, q: 1.30, gain: 0.42, babble: 0.90, seed: 0x5e6f7081 },
    { f0: 1250, f1: 1150, q: 1.60, gain: 0.24, babble: 0.90, seed: 0x6f708192 },
    { f0: 180, f1: 165, q: 0.40, gain: 0.65, babble: 0.35, seed: 0x708192a3 },
  ], seconds);
  const lp = new Lp(sr);
  lp.set(1900, 0.6);
  for (let i = 0; i < len; i++) b[i] = lp.run(b[i]);
  return normalise(loopable(b, fade));
}

/**
 * The "voices" bed: the same crowd when it is interested — brighter formants (500-2200 Hz), faster
 * babble. This is the layer the air-time swell brings up, so the swell changes the colour of the
 * crowd as well as its level (a crowd going "oooooh" is a formant shift, not a fader).
 */
export function bakeSwell(sr: number, seconds = 3): Float32Array {
  const fade = Math.round(sr * 0.45);
  const len = Math.round(sr * seconds) + fade;
  const b = crowdBandsAM(len, sr, [
    { f0: 430, f1: 620, q: 1.30, gain: 0.85, babble: 0.75, seed: 0x11a2b3c4 },
    { f0: 700, f1: 900, q: 1.60, gain: 0.95, babble: 0.85, seed: 0x22b3c4d5 },
    { f0: 1050, f1: 1400, q: 1.90, gain: 0.80, babble: 0.90, seed: 0x33c4d5e6 },
    { f0: 1650, f1: 2100, q: 2.20, gain: 0.50, babble: 0.90, seed: 0x44d5e6f7 },
    { f0: 240, f1: 280, q: 0.60, gain: 0.55, babble: 0.50, seed: 0x55e6f708 },
    { f0: 3100, f1: 2800, q: 2.60, gain: 0.22, babble: 0.95, seed: 0x66070819 },
  ], seconds);
  return normalise(loopable(b, fade));
}

/** A collective gasp: fast inhale-shaped rise, formants sweeping UP, tiny tail. */
export function bakeGasp(sr: number): Float32Array {
  const seconds = 1.05;
  const len = Math.round(sr * seconds);
  const b = crowdBandsAM(len, sr, [
    { f0: 480, f1: 830, q: 2.20, gain: 1.00, babble: 0.45, seed: 0x7a1b2c3d },
    { f0: 1150, f1: 1750, q: 2.60, gain: 0.72, babble: 0.55, seed: 0x8b2c3d4e },
    { f0: 2200, f1: 2700, q: 2.80, gain: 0.34, babble: 0.60, seed: 0x9c3d4e5f },
    { f0: 260, f1: 380, q: 1.00, gain: 0.45, babble: 0.40, seed: 0xad4e5f60 },
  ], seconds);
  // envelope: a gasp arrives quickly (85 ms) and dies inside a second; the "h" breath sits on the
  // front of it.
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const atk = 1 - Math.exp(-t / 0.045);
    const dec = Math.exp(-Math.max(0, t - 0.12) / 0.34);
    let e = atk * dec;
    if (t > 0.8) e *= Math.max(0, 1 - (t - 0.8) / 0.25);
    b[i] *= e;
  }
  return fatten(normalise(b));
}

/** A roar: the packed house coming off its seats. Slow-ish attack, long tail. */
export function bakeRoar(sr: number, seconds = 2.6): Float32Array {
  const len = Math.round(sr * seconds);
  const b = crowdBandsAM(len, sr, [
    { f0: 330, f1: 250, q: 0.75, gain: 1.00, babble: 0.55, seed: 0xbe5f6071 },
    { f0: 560, f1: 470, q: 1.00, gain: 0.95, babble: 0.70, seed: 0xcf607182 },
    { f0: 900, f1: 760, q: 1.30, gain: 0.85, babble: 0.85, seed: 0xd0718293 },
    { f0: 1450, f1: 1200, q: 1.60, gain: 0.62, babble: 0.90, seed: 0xe18293a4 },
    { f0: 2200, f1: 1900, q: 2.00, gain: 0.38, babble: 0.95, seed: 0xf293a4b5 },
    { f0: 3200, f1: 2900, q: 2.40, gain: 0.20, babble: 0.95, seed: 0x03a4b5c6 },
    { f0: 210, f1: 190, q: 0.45, gain: 0.70, babble: 0.40, seed: 0x14b5c6d7 },
  ], seconds);
  const atkT = 0.28, holdT = 0.42;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let e = 1 - Math.exp(-t / atkT);
    if (t > holdT) e *= Math.exp(-(t - holdT) / (seconds * 0.30));
    if (t > seconds - 0.35) e *= Math.max(0, (seconds - t) / 0.35);
    b[i] *= e;
  }
  return fatten(normalise(b));
}

/** The deflated "ohhhh": formants gliding DOWN, level sagging, one long sigh. */
export function bakeOhhh(sr: number): Float32Array {
  const seconds = 1.9;
  const len = Math.round(sr * seconds);
  const b = crowdBandsAM(len, sr, [
    { f0: 700, f1: 380, q: 2.10, gain: 1.00, babble: 0.40, seed: 0x25c6d7e8 },
    { f0: 1150, f1: 640, q: 2.40, gain: 0.78, babble: 0.45, seed: 0x36d7e8f9 },
    { f0: 2400, f1: 1300, q: 2.60, gain: 0.30, babble: 0.50, seed: 0x47e8f90a },
    { f0: 320, f1: 200, q: 0.90, gain: 0.60, babble: 0.40, seed: 0x58f90a1b },
  ], seconds);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let e = 1 - Math.exp(-t / 0.10);
    e *= Math.exp(-Math.max(0, t - 0.22) / 0.62);
    if (t > seconds - 0.3) e *= Math.max(0, (seconds - t) / 0.3);
    b[i] *= e;
  }
  return fatten(normalise(b));
}

// ------------------------------------------------------------------ PA ---

/** One partial of a harmonic stack: Hz, amplitude, start phase. */
interface Partial { f: number; amp: number; phase: number; }

/**
 * Render a stack of sine partials into `out`, with the whole stack scaled by `scaleAt(t)` so a
 * horn can sag in pitch the way a real diaphragm does.
 *
 * The oscillator state lives in flat Float64Arrays indexed by the inner loop rather than in an
 * object per partial: the readable `osc.s += k*osc.c` shape over 1.7 M partial-samples measured
 * 35 ms for one air horn, the flat version ~6 ms.
 */
function harmonicStack(out: Float32Array, sr: number, parts: Partial[], scaleAt: (t: number) => number): void {
  const nP = parts.length;
  const S = new Float64Array(nP), C = new Float64Array(nP), K = new Float64Array(nP);
  for (let p = 0; p < nP; p++) { S[p] = Math.sin(parts[p].phase); C[p] = Math.cos(parts[p].phase); }
  const len = out.length;
  for (let i = 0; i < len; i++) {
    if ((i & 255) === 0) {
      const sc = scaleAt(i / sr);
      for (let p = 0; p < nP; p++) K[p] = 2 * Math.sin((Math.PI * parts[p].f * sc) / sr);
    }
    let s = 0;
    for (let p = 0; p < nP; p++) {
      const sp = S[p] + K[p] * C[p];
      C[p] -= K[p] * sp;
      S[p] = sp;
      s += sp * parts[p].amp;
    }
    out[i] += s;
  }
}

/**
 * Air horn — the sound of Monster Jam. A diaphragm horn is a near-square pressure wave at its own
 * resonance (~330-420 Hz for a truck air horn) with a stack of harmonics that the flare reinforces
 * around 1.25 kHz, a hard 10 ms attack, and a pitch fall as the pressure drops on release. Baked
 * as three slightly detuned trumpets (a real air horn IS a triple-trumpet, and that beating is
 * most of the character).
 */
export function bakeAirhorn(sr: number, seconds = 0.66, baseHz = 392): Float32Array {
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const parts: Partial[] = [];
  const detune = [1.0, 1.006, 1.013];
  for (let h = 0; h < detune.length; h++) {
    for (let k = 1; k <= 14; k++) {
      const fk = baseHz * detune[h] * k;
      if (fk > Math.min(9000, sr * 0.45)) break;
      const amp = ((k % 2 ? 1 : 0.72) / Math.pow(k, 0.86)) * (1 + 0.9 * Math.exp(-Math.pow((fk - 1250) / 700, 2)));
      parts.push({ f: fk, amp, phase: h * 0.7 + k * 0.13 });
    }
  }
  harmonicStack(out, sr, parts, (t) => 1 - 0.045 * t / seconds - 0.06 * Math.max(0, (t - (seconds - 0.12)) / 0.12));
  const lp = new Lp(sr);
  lp.set(5200, 0.7);
  const hp = new Bp(sr);
  hp.set(300, 0.9);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let e = 1 - Math.exp(-t / 0.010);                       // diaphragm crack
    e *= Math.exp(-Math.max(0, t - (seconds - 0.16)) / 0.055);
    if (t > seconds - 0.05) e *= Math.max(0, (seconds - t) / 0.05);
    out[i] = lp.run(out[i]) * e + hp.run(out[i]) * 0.15 * e;
  }
  return normalise(out);
}

/**
 * Stadium horn / PA "bwah": a low brass-ish honk (130 Hz) with a filter that opens as the note
 * builds — the arena's own PA horn. Longer and rounder than the air horn, so the two are
 * distinguishable at a glance (air horn = bright + short, stadium horn = dark + long).
 */
export function bakeStadiumHorn(sr: number): Float32Array {
  const seconds = 1.5;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const baseHz = 129.6;                                    // C3-ish
  const parts: Partial[] = [];
  for (let k = 1; k <= 38; k++) {
    const fk = baseHz * k;
    if (fk > Math.min(6000, sr * 0.45)) break;
    const amp = (1 / Math.pow(k, 1.02)) * (1 + 0.7 * Math.exp(-Math.pow((fk - 520) / 260, 2)));
    parts.push({ f: fk, amp, phase: k * 0.31 });
  }
  harmonicStack(out, sr, parts, (t) => 1 + 0.004 * Math.sin(2 * Math.PI * 5.2 * t));
  // the flare opening: a one-pole low-pass whose cutoff lifts through the note
  let y = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const cut = 420 + 2100 * (1 - Math.exp(-t / 0.16));
    const a = 1 - Math.exp((-2 * Math.PI * cut) / sr);
    y += (out[i] - y) * a;
    let e = 1 - Math.exp(-t / 0.075);
    e *= Math.exp(-Math.max(0, t - 0.75) / 0.30);
    if (t > seconds - 0.06) e *= Math.max(0, (seconds - t) / 0.06);
    out[i] = y * e;
  }
  return normalise(out);
}

/** PA chime: the two-note "ding-dong" every arena plays before an announcement. */
export function bakeChime(sr: number): Float32Array {
  const seconds = 1.7;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  // (freq, start, decay, gain) — bell partials are inharmonic, that is what makes it a bell
  const notes: Array<[number, number, number, number]> = [
    [1174.7, 0.00, 0.42, 1.00], [1174.7 * 2.02, 0.00, 0.30, 0.42], [1174.7 * 2.99, 0.00, 0.22, 0.22],
    [1174.7 * 4.13, 0.00, 0.14, 0.12],
    [880.0, 0.26, 0.60, 1.00], [880.0 * 2.01, 0.26, 0.40, 0.40], [880.0 * 3.02, 0.26, 0.28, 0.20],
    [880.0 * 4.07, 0.26, 0.18, 0.10],
  ];
  for (const [f, t0, dec, g] of notes) {
    const i0 = Math.round(t0 * sr);
    const o = new Osc(sr, 0);
    o.set(f);
    const decay = Math.exp(-1 / (dec * sr));
    let e = 0, attack = Math.exp(-1 / (0.003 * sr));
    let atk = 0;
    for (let i = i0; i < len; i++) {
      atk += (1 - atk) * (1 - attack);            // 3 ms rise
      e = i === i0 ? 1 : e * decay;
      out[i] += o.run() * g * atk * e;
    }
  }
  const lp = new Lp(sr);
  lp.set(7000, 0.7);
  for (let i = 0; i < len; i++) out[i] = lp.run(out[i]);
  return normalise(out);
}

/** A single bright bell ping — the small "something happened" stinger. */
export function bakeBell(sr: number): Float32Array {
  const seconds = 0.95;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const base = 1568;
  const parts: Array<[number, number, number]> = [
    [base, 0.30, 1.00], [base * 2.01, 0.22, 0.50], [base * 2.98, 0.16, 0.28], [base * 4.11, 0.10, 0.14],
  ];
  for (const [f, dec, g] of parts) {
    const o = new Osc(sr, 0);
    o.set(f);
    const decay = Math.exp(-1 / (dec * sr));
    const attack = Math.exp(-1 / (0.002 * sr));
    let e = 1, atk = 0;
    for (let i = 0; i < len; i++) {
      atk += (1 - atk) * (1 - attack);
      e = i === 0 ? 1 : e * decay;
      out[i] += o.run() * g * atk * e;
    }
  }
  return normalise(out);
}

/**
 * PA squelch: the microphone key-up click + a short band-limited squawk, then a key-down thud.
 * It is what makes a horn or a chime read as "the announcer's desk" rather than a random beep.
 */
export function bakeSquelch(sr: number): Float32Array {
  const seconds = 0.22;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const rng = makeRng(0x6badc0de);
  const bp = new Bp(sr);
  bp.set(1650, 2.2);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    // key click 0-18 ms, squawk 30-90 ms, key-down thud at 150 ms
    let e = 0, f = 1650;
    if (t < 0.018) e = Math.exp(-t / 0.004) * 0.7;
    else if (t >= 0.028 && t < 0.10) { e = Math.exp(-(t - 0.028) / 0.045) * 1.0; f = 1650; }
    if ((i & 63) === 0) bp.set(f, 2.2);
    let s = bp.run(rng()) * e;
    if (t >= 0.028 && t < 0.10) s += Math.sin(2 * Math.PI * 980 * t) * 0.35 * e;
    if (t >= 0.145) {
      const tt = t - 0.145;
      s += Math.sin(2 * Math.PI * 190 * tt) * 0.5 * (1 - Math.exp(-tt / 0.002)) * Math.exp(-tt / 0.02);
    }
    out[i] = s;
  }
  return normalise(out);
}

// ------------------------------------------------------------------ world/tyres ---

/**
 * Loose-dirt spray: the granular hiss a 66-inch tyre throws when it is spinning. Baked as a dense
 * train of random impulses through two resonators — each impulse rings for a few ms, which IS a
 * grain of thrown dirt — so `playbackRate` on the loop scales the grain rate with wheel speed and
 * the tyre's roosters follow the tyre.
 */
export function bakeSpray(sr: number, seconds = 2.4): Float32Array {
  const fade = Math.round(sr * 0.25);
  const len = Math.round(sr * seconds) + fade;
  const out = new Float32Array(len);
  const layers: Array<[number, number, number, number]> = [
    // centre Hz, Q, impulse density (per sample), gain — coarse clods + fine grit
    [1050, 0.90, 0.0035, 1.00],
    [2300, 1.20, 0.0090, 0.75],
    [4200, 1.50, 0.0120, 0.40],
  ];
  for (const [f, q, density, gain] of layers) {
    const bp = new Bp(sr);
    bp.set(f, q);
    const rng = makeRng(0x51a70000 + Math.round(f));
    for (let i = 0; i < len; i++) {
      const r = rng() * 0.5 + 0.5;
      const imp = r < density ? (rng() > 0 ? 1 : -1) * Math.pow(r / density, 2) : 0;
      out[i] += bp.run(imp) * gain;
    }
  }
  return normalise(loopable(out, fade));
}

/** One grain train: random impulses through a resonator bank — metal crunch, rubble, rattle. */
function grainTrain(
  out: Float32Array, sr: number, seed: number,
  bands: Array<[number, number, number]>, density: number,
): void {
  const rng = makeRng(seed);
  for (const [f, q, gain] of bands) {
    const bp = new Bp(sr);
    bp.set(f, q);
    for (let i = 0; i < out.length; i++) {
      const r = rng() * 0.5 + 0.5;
      const imp = r < density ? (rng() > 0 ? 1 : -1) : 0;
      out[i] += bp.run(imp) * gain;
    }
  }
}

/**
 * The bottom-out clunk of a 15-inch-travel monster truck hitting its bump stops: a hard wooden /
 * metallic KNOCK (a low thud, a stiff 500 Hz knuckle, and the frame ringing) with the hollow body
 * resonance of a tube chassis under it. `variant` shifts the resonances and the decay so a run of
 * landings never machine-guns the same sample.
 */
export function bakeClunk(sr: number, variant = 0): Float32Array {
  const seconds = 0.34;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const v = variant * 1.7;
  const rng = makeRng(0x77000000 + variant * 977);

  // 1) the hard knuckle: a very short low thud (the axle meeting the bump stop)
  const thudHz = 92 + variant * 9;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const e = (1 - Math.exp(-t / 0.0012)) * Math.exp(-t / 0.028);
    out[i] += Math.sin(2 * Math.PI * thudHz * t * (1 - 0.35 * t / seconds)) * 0.60 * e;
    out[i] += Math.sin(2 * Math.PI * thudHz * 2.1 * t) * 0.30 * Math.exp(-t / 0.014);
  }
  // 2) the wooden knock: a stiff band around 480-620 Hz that decays in ~20 ms
  const wood = new Bp(sr);
  wood.set(470 + variant * 60 + 0.1 * v, 5.5);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    out[i] += wood.run(rng()) * 10.0 * (1 - Math.exp(-t / 0.0008)) * Math.exp(-t / 0.022);
  }
  // 2b) the clack: the bump-stop pad itself, a couple of ms of 1.1 kHz edge
  const clack = new Bp(sr);
  clack.set(1150 + variant * 140, 2.2);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    out[i] += clack.run(rng()) * 4.0 * (1 - Math.exp(-t / 0.0006)) * Math.exp(-t / 0.011);
  }
  // 3) the frame ringing: three high-Q metal partials excited by the hit
  grainTrain(out, sr, 0x88000000 + variant * 331, [
    [1650 + v * 90, 9.0, 0.85],
    [2540 + v * 140, 12.0, 0.55],
    [3500 + v * 220, 14.0, 0.30],
  ], 0.02);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    if (t > 0.05) out[i] *= Math.exp(-(t - 0.05) / 0.09) + 0.02;
  }
  return normalise(out);
}

/**
 * The secondary rattle on the rebound: the shocks topping out and the body settling, a scatter of
 * short metallic ticks 40-160 ms after the hit. Always played AFTER a clunk, quieter.
 */
export function bakeRattle(sr: number, variant = 0): Float32Array {
  const seconds = 0.55;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const rng = makeRng(0x99000000 + variant * 733);
  const ticks = 5 + variant % 3;
  for (let k = 0; k < ticks; k++) {
    const t0 = 0.035 + k * 0.045 + Math.abs(rng()) * 0.03;
    const i0 = Math.round(t0 * sr);
    const len2 = Math.round(0.05 * sr);
    const amp = (0.9 - k * 0.13) * (0.6 + Math.abs(rng()) * 0.4);
    const bp = new Bp(sr);
    bp.set(760 + Math.abs(rng()) * 1500, 7.5 + Math.abs(rng()) * 6);
    for (let i = 0; i < len2 && i0 + i < len; i++) {
      const t = i / sr;
      out[i0 + i] += bp.run(rng()) * amp * (1 - Math.exp(-t / 0.0006)) * Math.exp(-t / 0.011);
    }
  }
  return normalise(out);
}

/**
 * A harsh compression that does NOT reach the stop: a duller, shorter knock with no metal ring in
 * it — the noise a landing makes when the shocks are working but the truck is not bottoming out.
 */
export function bakeKnock(sr: number): Float32Array {
  const seconds = 0.2;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const rng = makeRng(0xab000000);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const e = (1 - Math.exp(-t / 0.002)) * Math.exp(-t / 0.032);
    out[i] += Math.sin(2 * Math.PI * (128 - 60 * t) * t) * 0.30 * e;
  }
  for (const [f, q, g] of [[320, 3.2, 3.4], [760, 2.4, 2.2]] as Array<[number, number, number]>) {
    const bp = new Bp(sr);
    bp.set(f, q);
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      out[i] += bp.run(rng()) * g * (1 - Math.exp(-t / 0.001)) * Math.exp(-t / 0.024);
    }
  }
  return normalise(out);
}

/**
 * Chassis creak on a heavy landing: a tube frame groaning as the load transfers. Stick-slip noise
 * in two narrow bands whose centre climbs slowly, chopped by a 30-60 Hz chatter — that chatter is
 * what separates a creak from a hiss.
 */
export function bakeCreak(sr: number): Float32Array {
  const seconds = 0.75;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  const rng = makeRng(0xcd000000);
  const a = new Bp(sr), b = new Bp(sr);
  let chatter = 0, chatterT = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    if ((i & 63) === 0) {
      const g = t / seconds;
      a.set(520 + 340 * g, 9);
      b.set(1180 + 520 * g, 12);
    }
    chatterT += 1 / sr * 42;
    chatter = Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * chatterT), 3);
    const x = rng();
    const e = (1 - Math.exp(-t / 0.05)) * Math.exp(-t / 0.30);
    out[i] = (a.run(x) * 1.0 + b.run(x) * 0.6) * e * (0.35 + 0.65 * chatter);
  }
  return normalise(out);
}

/**
 * Driving over a crush car: sheet metal folding. A dense grain train across four bands (the low
 * body of the car, the door skins, the roof) plus the thump of the weight going onto it.
 */
export function bakeCrunch(sr: number): Float32Array {
  const seconds = 0.85;
  const len = Math.round(sr * seconds);
  const out = new Float32Array(len);
  grainTrain(out, sr, 0xef000000, [
    [260, 1.4, 0.35],
    [640, 2.0, 0.85],
    [1500, 3.0, 1.00],
    [2900, 4.0, 0.65],
    [4300, 5.0, 0.30],
  ], 0.03);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const e = (1 - Math.exp(-t / 0.004)) * Math.exp(-t / 0.22);
    out[i] *= e;
    out[i] += Math.sin(2 * Math.PI * (86 - 40 * t) * t) * 0.3 * (1 - Math.exp(-t / 0.003)) * Math.exp(-t / 0.10);
  }
  return normalise(out);
}

// ------------------------------------------------------------------ bank ---

export interface WorldBank {
  /** Loop beds (seamless). */
  murmur: Float32Array;
  swell: Float32Array;
  spray: Float32Array;
  /** Crowd reactions. */
  gasp: Float32Array;
  roar: Float32Array;
  roarBig: Float32Array;
  ohhh: Float32Array;
  /** PA / stadium stingers. */
  airhorn: Float32Array;
  airhornLong: Float32Array;
  horn: Float32Array;
  chime: Float32Array;
  bell: Float32Array;
  squelch: Float32Array;
  /** Suspension / chassis / crush one-shots. */
  clunk0: Float32Array;
  clunk1: Float32Array;
  rattle0: Float32Array;
  rattle1: Float32Array;
  knock: Float32Array;
  creak: Float32Array;
  crunch: Float32Array;
}

/**
 * Every sound's recipe, so a caller can bake ONE sound on demand instead of the whole bank.
 *
 * For the six `CROWD_ROLES` this is the FALLBACK path: `audio.ts` asks
 * `audioSamples.loadCrowdBank()` for a real recording first and only bakes here when that role
 * could not be fetched or decoded. Everything else (PA stingers, tyres, suspension, crush) is
 * always baked from here.
 */
export const WORLD_RECIPES: { [K in keyof WorldBank]: (sr: number) => Float32Array } = {
  murmur: (sr) => bakeMurmur(sr),
  swell: (sr) => bakeSwell(sr),
  spray: (sr) => bakeSpray(sr),
  gasp: (sr) => bakeGasp(sr),
  roar: (sr) => bakeRoar(sr),
  roarBig: (sr) => bakeRoar(sr, 3.4),
  ohhh: (sr) => bakeOhhh(sr),
  airhorn: (sr) => bakeAirhorn(sr, 0.66, 392),
  airhornLong: (sr) => bakeAirhorn(sr, 1.15, 370),
  horn: (sr) => bakeStadiumHorn(sr),
  chime: (sr) => bakeChime(sr),
  bell: (sr) => bakeBell(sr),
  squelch: (sr) => bakeSquelch(sr),
  clunk0: (sr) => bakeClunk(sr, 0),
  clunk1: (sr) => bakeClunk(sr, 1),
  rattle0: (sr) => bakeRattle(sr, 0),
  rattle1: (sr) => bakeRattle(sr, 1),
  knock: (sr) => bakeKnock(sr),
  creak: (sr) => bakeCreak(sr),
  crunch: (sr) => bakeCrunch(sr),
};

/**
 * The rate every world buffer is baked at: about half the context rate (~20 kHz on a 48 kHz
 * device). A packed stadium has nothing above 4 kHz (air absorption over 30-60 m), the loudest
 * horn partial is 6 kHz, and band-limited resampling keeps everything to ~9 kHz intact — so this
 * is transparent for the whole bank at half the bake cost and half the memory.
 */
export function crowdRate(sr: number): number {
  return Math.max(8000, Math.round(sr / 2.4));
}

/**
 * Bake the whole world bank at `sr`. Every buffer is baked at `crowdRate`, not the context rate: a
 * 20 kHz buffer played in a 48 kHz context is resampled with band-limited interpolation, so its
 * content survives intact up to ~9 kHz.
 */
export function buildWorldBank(sr: number): WorldBank {
  const r = crowdRate(sr);
  const out = {} as WorldBank;
  for (const k of Object.keys(WORLD_RECIPES) as Array<keyof WorldBank>) {
    out[k] = WORLD_RECIPES[k](r);
  }
  return out;
}
