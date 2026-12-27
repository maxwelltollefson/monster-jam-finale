/**
 * Real-recording engine texture bank — the sample half of the hybrid engine.
 *
 * WHY THIS IS A TEXTURE LAYER, NOT THE NOTE
 * -----------------------------------------
 * Every permissively licensed monster-truck / big-block recording that could actually be
 * fetched from this machine is a FAR-FIELD capture: a phone or handheld recorder somewhere on
 * the venue, 10-300 m from the truck. Measured with a whitened harmonic comb and with YIN
 * (see tools notes in public/audio/CREDITS.md) those recordings give ONE dominant partial and
 * almost no harmonic comb, and the loudest thing in a burnout recording is 8-24 Hz of ground
 * rumble, not the engine. None of them can BE the engine note: you cannot pitch-track a note
 * that is not there, and shifting one partial across 1200->7000 rpm is exactly the "chipmunk"
 * smear that makes sample-based car audio sound worse than synthesis.
 *
 * What they do have is the thing the synthesiser cannot invent: real exhaust texture, real
 * cam-chop irregularity, real recorded airflow, real recording noise. So the split is:
 *
 *   - the AudioWorklet firing-order synth (engine-worklet.js) is the PITCH REFERENCE: it puts
 *     the firing line at exactly rpm/60*4 Hz, tracks rpm continuously, and owns the blower
 *     whine, the exhaust pops/crackle and the rev-limiter bounce;
 *   - this bank is the BODY: five bands of real big-block / monster-truck / supercharged V8
 *     exhaust, mapped across the rpm range and constant-power crossfaded between neighbours,
 *     with playbackRate = rpm / refRpm inside each band and level driven by throttle and load.
 *
 * Because the bands' `refRpm` is the rpm the recording was actually running at (measured), a
 * band at playbackRate 1.0 is a real V8 running at that rpm — and the crossfade keeps the
 * playbackRate within ~1.2x of 1.0 everywhere, which is what stops the formants from sliding.
 *
 * If the fetch or the decode fails for any reason, loadSampleBank() resolves to `{ bank: null }`
 * and the caller keeps the pure synthesiser — the game never loses its engine note.
 */

import { TRUCK } from './truck';
import { CROWD_ROLES, CrowdRole } from './audioWorld';

export interface SampleBandSpec {
  /** Band label (also the file stem: `band-<name>.wav`). */
  name: string;
  /** File name inside the samples directory. */
  file: string;
  /** rpm at which this band plays at playbackRate 1.0. */
  refRpm: number;
}

/**
 * The baked bank (public/audio/samples/bank.json is the source of truth at runtime; this is the
 * fallback copy for when the json cannot be fetched but the WAVs can).
 */
export const DEFAULT_BANDS: SampleBandSpec[] = [
  { name: 'idle', file: 'band-idle.wav', refRpm: 1200 },
  { name: 'low', file: 'band-low.wav', refRpm: 1800 },
  { name: 'mid', file: 'band-mid.wav', refRpm: 3030 },
  { name: 'high', file: 'band-high.wav', refRpm: 3465 },
  { name: 'redline', file: 'band-redline.wav', refRpm: 5200 },
];

/**
 * Cache-bust revision for `public/audio/samples/` — bump it whenever a band WAV or `bank.json` is
 * re-baked. `bank.json` is fetched `force-cache` and the service worker answers a cached WAV
 * offline, so without a new URL a returning player keeps the OLD recordings: the same reason the
 * worklet URL carries `WORKLET_REV`. Rev 2 = the de-throbbed band loops, rev 3 = the revert
 * back to the original recordings, rev 4 = the SEAM-ONLY wrap crossfade (low/mid/high/redline;
 * tone-neutral — no leveller, no EQ. See NOTES.md).
 */
export const SAMPLE_REV = 4;

/** playbackRate is clamped here so a band never has to stretch far past the recorded pitch. */
export const RATE_MIN = 0.72;
export const RATE_MAX = 1.46;
/** Time constant for every gain / rate move. 40 ms: fast enough to hear the throttle, slow
 *  enough that a frame-rate hitch cannot step a gain and click. */
const TC = 0.04;
/** Overall level of the texture layer relative to the synthesiser's exhaust body. */
const BANK_LEVEL = 0.62;

export interface SampleBankDebug {
  ready: boolean;
  bands: number;
  weight: number[];
  rate: number[];
  level: number;
}

/**
 * The live bank: one looping AudioBufferSourceNode + one GainNode per band, straight into the
 * destination the caller gave us (the engine mix). 2 nodes per band = 10 nodes for five bands,
 * no allocation after construction. There is deliberately no extra bus gain: the layer's overall
 * level is folded into the per-band crossfade gains, so the bank costs exactly one node per
 * automation handle it needs and nothing more.
 */
export class SampleBank {
  readonly kind = 'samples' as const;
  readonly nodes: AudioNode[] = [];
  readonly bands: SampleBandSpec[];

  private srcs: AudioBufferSourceNode[] = [];
  private gains: GainNode[] = [];
  /** The decoded bands, kept so a SECOND bank can be built on them (see `cloneInto`). */
  private readonly buffers: AudioBuffer[];
  private weight: number[];
  private rate: number[];
  /** Overall trim, 0..1 (1 = the tuned BANK_LEVEL). */
  private trim = 1;
  private muted = false;
  private disposed = false;
  /** Log of each band's refRpm, for the crossfade. */
  private logRef: number[];

  constructor(ctx: BaseAudioContext, dest: AudioNode, bands: SampleBandSpec[], buffers: AudioBuffer[]) {
    this.bands = bands;
    this.buffers = buffers;
    this.weight = bands.map(() => 0);
    this.rate = bands.map(() => 1);
    this.logRef = bands.map((b) => Math.log(Math.max(1, b.refRpm)));

    const t = ctx.currentTime;
    for (let i = 0; i < bands.length; i++) {
      const src = ctx.createBufferSource();
      src.buffer = buffers[i];
      src.loop = true;
      src.playbackRate.value = 1;
      const g = ctx.createGain();
      g.gain.value = 0;
      src.connect(g);
      g.connect(dest);
      try { src.start(t, 0); } catch { /* a context that is not running yet starts later */ }
      this.srcs.push(src);
      this.gains.push(g);
      this.nodes.push(src, g);
    }
  }

  /**
   * Drive the bank. `rpm` picks the band pair and the playback rate, `throttle` / `load` the
   * level (a real exhaust is louder under load, and it opens up with throttle).
   */
  update(rpm: number, throttle: number, load: number): void {
    if (this.disposed) return;
    const ctx = this.srcs[0].context as BaseAudioContext;
    const t = ctx.currentTime;
    const r = rpm > 1 ? rpm : 1;
    const thr = throttle < 0 ? 0 : throttle > 1 ? 1 : throttle;
    const ld = load < 0 ? 0 : load > 1 ? 1 : load;
    const n = this.bands.length;
    const lr = Math.log(r);

    // ---- constant-power crossfade between the two bands that bracket this rpm ----
    for (let i = 0; i < n; i++) this.weight[i] = 0;
    if (lr <= this.logRef[0]) {
      this.weight[0] = 1;
    } else if (lr >= this.logRef[n - 1]) {
      this.weight[n - 1] = 1;
    } else {
      let lo = 0;
      for (let i = 0; i + 1 < n; i++) if (lr >= this.logRef[i] && lr <= this.logRef[i + 1]) { lo = i; break; }
      const span = this.logRef[lo + 1] - this.logRef[lo];
      const u = span > 1e-9 ? (lr - this.logRef[lo]) / span : 0;
      // equal-power: the two bands sum to constant power, so the level does not dip in the
      // middle of the crossfade (a linear crossfade would drop ~3 dB there — audible banding)
      this.weight[lo] = Math.cos((u * Math.PI) / 2);
      this.weight[lo + 1] = Math.sin((u * Math.PI) / 2);
    }

    // ---- per-band playback rate, clamped so nothing stretches into a chipmunk ----
    for (let i = 0; i < n; i++) {
      let rt = r / this.bands[i].refRpm;
      if (rt < RATE_MIN) rt = RATE_MIN; else if (rt > RATE_MAX) rt = RATE_MAX;
      this.rate[i] = rt;
    }

    // ---- level: the texture comes in with load and opens up with rpm ----
    // Deliberately quiet at idle: down there the synthesiser's firing line and its idle chop
    // are the engine note, and a loud recording just fights them (measured: the recordings' own
    // sub-200 Hz leakage raised the noise floor around an 80 Hz firing line and halved the
    // firing-line dominance). It opens up with revs and load, where the recording is what makes
    // the note sound like a real engine instead of a synth.
    const rn = Math.min(1, r / TRUCK.maxRPM);
    const want = this.muted ? 0 : this.trim * BANK_LEVEL * (0.16 + 0.44 * ld + 0.36 * rn);

    for (let i = 0; i < n; i++) {
      // the layer's overall level is folded into the crossfade gain, so a band at weight 1 is
      // exactly `want` and the two bracketing bands sum to `want` in power (cos^2 + sin^2 = 1)
      this.gains[i].gain.setTargetAtTime(this.weight[i] * want, t, TC);
      this.srcs[i].playbackRate.setTargetAtTime(this.rate[i], t, TC);
    }
  }

  /** Trim the whole layer (0..1 of full). */
  setLevel(v: number): void {
    this.trim = v < 0 ? 0 : v > 1 ? 1 : v;
  }

  /**
   * A SECOND bank over the SAME decoded buffers, on another destination — the netplay peer's
   * truck (see `EngineAudio.setPeer`).
   *
   * Why a copy and not a second synth voice: this bank is the engine's BODY (45-58 % of the
   * mix's RMS) and the peer voice was being given the synth body trim that only exists *because*
   * the recordings are there — measured 7.0 dB under your own truck with a spectral tilt 0.8
   * dB/oct darker and a 2-8 kHz share of 2.6 % against 6.5 %. Every band is already decoded and
   * in memory, so a copy is 5 looping `AudioBufferSource`s + 5 gains = 10 nodes, no fetch, no
   * decode, no extra RAM. Its loop position starts on its own (the sources are started here, not
   * shared), so the two trucks are not phase-locked to one another.
   */
  cloneInto(dest: AudioNode): SampleBank {
    const ctx = (this.srcs.length ? this.srcs[0].context : null) as BaseAudioContext | null;
    if (!ctx || !this.buffers.length) throw new Error('bank has no context / buffers to clone');
    return new SampleBank(ctx, dest, this.bands, this.buffers);
  }

  /** Silence / restore without disconnecting, so the graph stays intact. */
  mute(on: boolean): void {
    this.muted = on;
  }

  debug(): SampleBankDebug {
    return {
      ready: !this.disposed,
      bands: this.bands.length,
      weight: this.weight.slice(),
      rate: this.rate.slice(),
      level: this.trim * BANK_LEVEL,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of this.srcs) { try { s.stop(); } catch { /* ignore */ } }
    for (const n of this.nodes) { try { n.disconnect(); } catch { /* ignore */ } }
    this.nodes.length = 0;
    this.srcs = [];
    this.gains = [];
  }
}

export interface SampleBankLoad {
  bank: SampleBank | null;
  /** Human-readable outcome for the debug overlay / headless harness. */
  reason: string;
  /** How many band WAVs decoded. */
  decoded: number;
}

function decodeBuffer(ctx: BaseAudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (b: AudioBuffer) => { if (!settled) { settled = true; resolve(b); } };
    const bad = (e: any) => { if (!settled) { settled = true; reject(e); } };
    try {
      const p: any = ctx.decodeAudioData(data, ok, bad);
      if (p && typeof p.then === 'function') p.then(ok).catch(bad);
    } catch (e) { bad(e); }
  });
}

/**
 * Fetch + decode the bank and build the graph on `dest`.
 *
 * NEVER throws and NEVER rejects. Any failure — no network, 404, a host that does not serve
 * `public/`, a decode error, a context that refuses a buffer — resolves to `{ bank: null }` with
 * a reason, and the caller keeps the pure synthesiser. This is the path that has to work on a
 * phone over a flaky link, so it is the path with the fewest assumptions.
 *
 * @param baseUrl directory holding bank.json and the band WAVs (default `audio/samples/`)
 */
export async function loadSampleBank(
  ctx: BaseAudioContext,
  dest: AudioNode,
  baseUrl?: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<SampleBankLoad> {
  let dir = baseUrl;
  if (!dir) {
    try { dir = new URL('audio/samples/', document.baseURI).href; } catch { dir = 'audio/samples/'; }
  }
  if (!dir.endsWith('/')) dir += '/';

  try {
    // 1. the manifest (optional: the baked defaults are the fallback)
    let bands: SampleBandSpec[] = DEFAULT_BANDS;
    try {
      const r = await fetch(dir + 'bank.json?v=' + SAMPLE_REV, { cache: 'force-cache' });
      if (r.ok) {
        const j: any = await r.json();
        if (j && Array.isArray(j.bands) && j.bands.length) {
          const parsed: SampleBandSpec[] = [];
          for (const b of j.bands) {
            if (b && typeof b.file === 'string' && typeof b.refRpm === 'number' && b.refRpm > 0) {
              parsed.push({ name: String(b.name || b.file), file: b.file, refRpm: b.refRpm });
            }
          }
          if (parsed.length) bands = parsed;
        }
      }
    } catch { /* fall back to DEFAULT_BANDS */ }

    // 2. the WAVs
    const buffers: AudioBuffer[] = [];
    const specs: SampleBandSpec[] = [];
    let lastErr = '';
    for (const b of bands) {
      try {
        const res = await fetch(dir + b.file + '?v=' + SAMPLE_REV);
        if (!res.ok) { lastErr = `${b.file}: HTTP ${res.status}`; continue; }
        const raw = await res.arrayBuffer();
        if (!raw || raw.byteLength < 64) { lastErr = `${b.file}: empty`; continue; }
        const buf = await decodeBuffer(ctx, raw);
        if (!buf || buf.length < 512) { lastErr = `${b.file}: decoded too short`; continue; }
        buffers.push(buf);
        specs.push(b);
        if (onProgress) onProgress(buffers.length, bands.length);
      } catch (e: any) {
        lastErr = `${b.file}: ${e?.message || e}`;
      }
    }

    // 3. a bank with fewer than two bands cannot crossfade; one band still works for the
    //    reference rpm, below that fall back to the synthesiser
    if (buffers.length === 0) return { bank: null, reason: 'no bands decoded' + (lastErr ? ' (' + lastErr + ')' : ''), decoded: 0 };

    const bank = new SampleBank(ctx, dest, specs, buffers);
    return {
      bank,
      reason: buffers.length === bands.length ? 'ok' : `partial: ${buffers.length}/${bands.length}${lastErr ? ' (' + lastErr + ')' : ''}`,
      decoded: buffers.length,
    };
  } catch (e: any) {
    return { bank: null, reason: 'load failed: ' + (e?.message || e), decoded: 0 };
  }
}

// ------------------------------------------------------------------ crowd recordings ---

/**
 * The CROWD bank: six real CC0 crowd recordings, one per `CrowdRole`.
 *
 * This is the same shape as the engine's bank above — fetch, `decodeAudioData`, never throw — but
 * the contract is deliberately weaker, because the crowd has a working fallback: `audioWorld.ts`
 * still synthesises every one of these six sounds, so a role that cannot be fetched or decoded is
 * simply left out of `buffers` and the caller bakes that role instead. Nothing here can make the
 * game silent or the crowd absent; the worst case is the old synthesised crowd for one role.
 *
 * The files are small on purpose: this ships as a PWA and a phone downloads it. Beds are 22.05 kHz
 * mono MP3 (a stadium crowd has nothing above ~4 kHz; half rate halves the file AND the decoded
 * AudioBuffer it keeps in RAM), the four reactions are 44.1 kHz mono MP3. Total ~237 KB.
 */
export interface CrowdSampleSpec {
  role: CrowdRole;
  /** File name inside the crowd directory. */
  file: string;
  /**
   * Level trim the bake measured so this recording is as loud in the mix as the synthesised
   * buffer it replaces (1 = as baked). Audible-loudness matching, not peak matching — see
   * `public/audio/crowd/CREDITS.md`.
   */
  gain: number;
}

/** The shipped set (source of truth at runtime is `public/audio/crowd/crowd.json`). */
export const DEFAULT_CROWD: CrowdSampleSpec[] = [
  { role: 'murmur', file: 'murmur.mp3', gain: 1.052 },
  { role: 'swell', file: 'swell.mp3', gain: 1.051 },
  { role: 'gasp', file: 'gasp.mp3', gain: 1.699 },
  { role: 'ohhh', file: 'ohhh.mp3', gain: 1.499 },
  { role: 'roar', file: 'roar.mp3', gain: 1.208 },
  { role: 'roarBig', file: 'roarBig.mp3', gain: 1.169 },
];

export interface CrowdBankLoad {
  /** Decoded recordings, keyed by role. Missing role = fall back to the synth bake for it. */
  buffers: { [role: string]: AudioBuffer };
  /** Per-role level trim (1 = as baked). */
  trim: { [role: string]: number };
  /** Human-readable outcome for the debug overlay / headless harness. */
  reason: string;
  /** How many roles decoded. */
  decoded: number;
  /** Bytes of audio fetched (for the download-cost report). */
  bytes: number;
}

function isCrowdRole(v: any): v is CrowdRole {
  return typeof v === 'string' && (CROWD_ROLES as string[]).indexOf(v) >= 0;
}

/**
 * Fetch + decode the crowd recordings. NEVER throws, NEVER rejects.
 *
 * `crowd.json` is optional (DEFAULT_CROWD is the fallback list, exactly like bank.json for the
 * engine bands), and each role is independent: a 404 or a decode error on one file costs that one
 * role, which the caller then bakes.
 *
 * @param baseUrl directory holding crowd.json and the MP3s (default `audio/crowd/`)
 */
export async function loadCrowdBank(
  ctx: BaseAudioContext,
  baseUrl?: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<CrowdBankLoad> {
  const empty = (reason: string, bytes = 0): CrowdBankLoad => ({
    buffers: {}, trim: {}, reason, decoded: 0, bytes,
  });
  let dir = baseUrl;
  if (!dir) {
    try { dir = new URL('audio/crowd/', document.baseURI).href; } catch { dir = 'audio/crowd/'; }
  }
  if (!dir.endsWith('/')) dir += '/';

  try {
    // 1. the manifest (optional: DEFAULT_CROWD is the fallback list)
    let specs: CrowdSampleSpec[] = DEFAULT_CROWD;
    try {
      const r = await fetch(dir + 'crowd.json', { cache: 'force-cache' });
      if (r.ok) {
        const j: any = await r.json();
        if (j && Array.isArray(j.roles) && j.roles.length) {
          const parsed: CrowdSampleSpec[] = [];
          for (const e of j.roles) {
            if (e && isCrowdRole(e.role) && typeof e.file === 'string' && e.file) {
              const g = typeof e.gain === 'number' && e.gain > 0 && e.gain < 8 ? e.gain : 1;
              parsed.push({ role: e.role, file: e.file, gain: g });
            }
          }
          if (parsed.length) specs = parsed;
        }
      }
    } catch { /* fall back to DEFAULT_CROWD */ }

    // 2. the recordings, one at a time — a phone on a slow link gets the beds first
    // Decode at a reduced rate when the caller's context is higher: the crowd has nothing above
    // ~4 kHz, `decodeAudioData` resamples to the DECODING context's rate, and a 24 kHz buffer is
    // half the RAM of a 48 kHz one (24 s of crowd = 2.3 MB instead of 4.6 MB). The browser
    // band-limited resamples it on playback, exactly like the synth buffers baked at sr/2.4.
    let decodeCtx: BaseAudioContext = ctx;
    try {
      if (ctx.sampleRate > 24000 && typeof OfflineAudioContext !== 'undefined') {
        decodeCtx = new OfflineAudioContext(1, 1, 24000);
      }
    } catch { decodeCtx = ctx; }
    const buffers: { [role: string]: AudioBuffer } = {};
    const trim: { [role: string]: number } = {};
    let bytes = 0;
    let lastErr = '';

    /**
     * Fetch + decode one file. `decodeAudioData` DETACHES the ArrayBuffer it is handed, so the
     * size has to be read first and a retry has to re-fetch; if the reduced-rate decode context
     * turns out not to work here, this drops back to the caller's context for every later file.
     */
    const fetchDecode = async (spec: CrowdSampleSpec): Promise<{ buf: AudioBuffer; size: number }> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetch(dir + spec.file);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const raw = await res.arrayBuffer();
        if (!raw || raw.byteLength < 64) throw new Error('empty');
        const size = raw.byteLength;
        try {
          return { buf: await decodeBuffer(decodeCtx, raw), size };
        } catch (e) {
          if (decodeCtx === ctx || attempt > 0) throw e;
          decodeCtx = ctx;                 // the low-rate context does not work here
        }
      }
      throw new Error('decode failed');
    };

    for (const s of specs) {
      try {
        const { buf, size } = await fetchDecode(s);
        if (!buf || buf.length < 256) { lastErr = `${s.file}: decoded too short`; continue; }
        buffers[s.role] = buf;
        trim[s.role] = s.gain;
        bytes += size;
        if (onProgress) onProgress(Object.keys(buffers).length, specs.length);
      } catch (e: any) {
        lastErr = `${s.file}: ${e?.message || e}`;
      }
    }

    const n = Object.keys(buffers).length;
    if (n === 0) {
      return empty('no crowd recordings decoded' + (lastErr ? ' (' + lastErr + ')' : ''));
    }
    return {
      buffers,
      trim,
      reason: n === specs.length ? 'ok' : `partial: ${n}/${specs.length}${lastErr ? ' (' + lastErr + ')' : ''}`,
      decoded: n,
      bytes,
    };
  } catch (e: any) {
    return empty('load failed: ' + (e?.message || e));
  }
}
