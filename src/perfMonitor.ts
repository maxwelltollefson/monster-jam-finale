/**
 * PerfMonitor — frame-cost instrumentation for Monster Jam: the Real Finale.
 *
 * Nothing here changes what is rendered: it measures the existing frame loop and publishes the
 * numbers on `window.__PERF` so a probe (or the player, from the console) can verify them.
 *
 * What it records, per frame:
 *   frameMs    wall interval between two requestAnimationFrame ticks (the player-visible frame time)
 *   bodyMs     CPU time of the frame body: physics + sim bookkeeping + HUD + scene updates
 *   physicsMs  CPU time inside the fixed-step physics loop (the part that must never change)
 *   renderMs   CPU time inside render() — issuing the draw calls, not the GPU work
 *   hudMs      CPU time spent writing the DOM HUD (the number that is invisible in a GPU profile)
 *   gpuMs      GPU time for the frame, measured with gl.finish() — ONLY when `gpuProbe` is on,
 *              because a sync point every frame destroys the pipelining it is trying to measure.
 *              Sampled every `gpuEvery` frames instead (default 8) so the frame it lands on is
 *              biased but the average is usable for a CPU-bound vs GPU-bound verdict.
 *   calls/tris/points  renderer.info counters summed over the whole frame (autoReset = false,
 *              one reset per frame, so this includes every composer pass and the shadow pass).
 *   longFrames frames over LONG_FRAME_MS (shader-compile / texture-upload stalls at boot).
 *
 * The ring buffer is a fixed Float64Array per series: zero allocation per frame, so measuring
 * costs ~1 us and cannot show up in its own numbers.
 */

import type * as THREE from 'three';

export interface PerfSeries {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  last: number;
}

/**
 * The named sub-sections of the frame BODY. `bodyMs` is everything outside render() and physics;
 * these split it up so a regression can be attributed to the feature that caused it instead of
 * being hunted by disabling features one at a time. Every name is optional: a section that is
 * never marked reports 0. See `PerfMonitor.mark()`.
 */
export const PERF_SECTIONS = [
  'stepPre',      // stepPhysics before the Jolt step: inputs + telemetry + drive + assists
  'jolt',         // ctx.jolt.Step() — the physics solver itself (not ours to change)
  'afterStep',    // the whole post-step block (dirt stamps, crush, damage, rules) — sum of its parts
  'damage',       // src/damage.ts step (7 subsystems)
  'dirt',         // arena.dirt.stamp (the 4 tyre rut stamps per step)
  'crush',        // arena.cars.update (wreck pooling / crush triggers)
  'probe',        // physicsProbe.sample
  'race',         // src/racing.ts preStep/postStep/syncVisual
  'wheels',       // truck.updateWheels() incl. chassisDetail.update (axle rig, shocks, 4-links)
  'wheelGuard',   // src/wheelGuard.ts per-frame lift
  'dust',         // src/dust.ts pool update
  'camera',       // updateCamera
  'audio',        // audio.update + audio.setRun (the audio graph, world beds, crowd, PA)
  'netplay',      // netplay.tick (multiplayer pose out / ghost in / beacons)
  'scenery',      // wreck draw-distance cull + shadow-motion probe
  'syncWheels',   // hub instance matrices + AI/ghost visual sync
] as const;

/** name -> slot in the section accumulator (built once, so a mark() is a table lookup). */
const SECTION_INDEX: Record<string, number> = {};
for (let i = 0; i < PERF_SECTIONS.length; i++) SECTION_INDEX[PERF_SECTIONS[i]] = i;

export interface PerfSnapshot {
  /** Frames recorded since boot / since the last reset(). */
  frames: number;
  /** Seconds of wall clock covered by the ring buffer. */
  spanS: number;
  fps: number;
  frameMs: PerfSeries;
  bodyMs: PerfSeries;
  physicsMs: PerfSeries;
  renderMs: PerfSeries;
  hudMs: PerfSeries;
  gpuMs: PerfSeries;
  /** renderer.info totals over the whole frame (sum of every pass incl. shadows + post). */
  calls: PerfSeries;
  tris: PerfSeries;
  points: PerfSeries;
  /** Fixed 1/120 s physics steps per frame. */
  steps: PerfSeries;
  /** Last frame's raw counters. */
  last: {
    frameMs: number;
    bodyMs: number;
    physicsMs: number;
    renderMs: number;
    hudMs: number;
    gpuMs: number;
    calls: number;
    tris: number;
    points: number;
    programs: number;
    textures: number;
    geometries: number;
    steps: number;
  };
  /** Renderer memory / program state (not per frame). */
  mem: { geometries: number; textures: number; programs: number };
  /** Boot / stall visibility: frames over LONG_FRAME_MS, the worst one, and what the hitch
   *  frames were doing (steps, calls, physics/render split, preset). */
  stalls: {
    longFrames: number; worstMs: number; firstFrameMs: number;
    hitches: Array<Record<string, any>>;
  };
  /** Per-section p50s of the frame body (see PERF_SECTIONS). Anything unmarked reads 0. */
  sections: Record<string, PerfSeries>;
  /** How the GPU time is being sampled. */
  gpuProbe: boolean;
  gpuEvery: number;
  /** Anything the caller wants to publish (quality state, feature flags...). */
  extra: Record<string, any>;
}

/** Frames above this are a stall (shader compile, texture upload, GC, a preset change). */
const LONG_FRAME_MS = 50;
/** Frames above this get a context record (2 vsyncs at 60 Hz = a dropped frame). */
const HITCH_MS = 33;
/** How many hitch records to keep. */
const HITCH_RING = 12;
/** Ring size: 300 frames = 5 s at 60 fps, 14 s at 21 fps. */
const RING = 300;

class Series {
  private buf: Float64Array;
  private i = 0;
  private filled = 0;
  last = 0;

  constructor(n: number) {
    this.buf = new Float64Array(n);
  }

  push(v: number): void {
    this.last = v;
    this.buf[this.i] = v;
    this.i = (this.i + 1) % this.buf.length;
    if (this.filled < this.buf.length) this.filled++;
  }

  clear(): void {
    this.buf.fill(0);
    this.i = 0;
    this.filled = 0;
    this.last = 0;
  }

  stats(): PerfSeries {
    const n = this.filled;
    if (n === 0) return { n: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0, last: 0 };
    const cp = Array.prototype.slice.call(this.buf.subarray(0, n)) as number[];
    cp.sort((a, b) => a - b);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += cp[i];
    return {
      n,
      mean: round2(sum / n),
      p50: round2(cp[Math.min(n - 1, Math.floor(n * 0.5))]),
      p95: round2(cp[Math.min(n - 1, Math.floor(n * 0.95))]),
      p99: round2(cp[Math.min(n - 1, Math.floor(n * 0.99))]),
      max: round2(cp[n - 1]),
      last: round2(this.last),
    };
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export interface PerfMonitorOptions {
  renderer: THREE.WebGLRenderer;
  /** Extra state to publish under `__PERF.extra` (quality preset, scale, flags...). */
  extra?: () => Record<string, any>;
  /** Sample GPU time with gl.finish() every N frames (0 = off). Default 0. */
  gpuEvery?: number;
}

export class PerfMonitor {
  readonly renderer: THREE.WebGLRenderer;

  /** Frame intervals / body / physics / render / hud / gpu costs. */
  private frameS = new Series(RING);
  private bodyS = new Series(RING);
  private physicsS = new Series(RING);
  private renderS = new Series(RING);
  private hudS = new Series(RING);
  private gpuS = new Series(RING);
  private callsS = new Series(RING);
  private trisS = new Series(RING);
  private pointsS = new Series(RING);
  /** Fixed physics steps the frame body ran (the catch-up loop): the sim-rate's other half. */
  private stepsS = new Series(RING);

  private _frames = 0;
  private _spanS = 0;
  private longFrames = 0;
  private worstMs = 0;
  private firstFrameMs = 0;
  private lastRaw = {
    frameMs: 0, bodyMs: 0, physicsMs: 0, renderMs: 0, hudMs: 0, gpuMs: 0,
    calls: 0, tris: 0, points: 0, steps: 0,
    programs: 0, textures: 0, geometries: 0,
  };

  /** True while a gl.finish() sample is armed for this frame. */
  private gpuArmed = false;
  private gpuFrame = 0;
  _gpuEvery = 0;
  /**
   * Master switch for the section marks. OFF by default: measured on the 4x-throttled iPhone
   * proxy, the ~14 `performance.now()` calls per frame cost 0.9-1.1 ms of frame body (body
   * 6.5 ms with the marks on vs 5.6 ms off, physics 5.7 vs 4.8 — `performance.now()` is not the
   * 50 ns it looks like under CDP CPU throttling). Attribution runs switch it on with
   * `window.__PERF.sectionsOn = true`; nothing in the shipped frame pays for it.
   */
  sectionsOn = false;
  private extra?: () => Record<string, any>;

  /** Per-frame scratch (no allocation in the loop). */
  private tBody = 0;
  private tPhysics = 0;
  private tHud = 0;

  /** Named frame-body sections: one accumulator + one series each (see PERF_SECTIONS). */
  private secAcc: Float64Array;
  private secSeries: Record<string, Series> = {};

  /**
   * Context for the worst frames: a hitch is only actionable if you know what the frame was
   * doing. Every frame over `HITCH_MS` pushes one small record (a handful of numbers) into a
   * ring, so `__PERF.snapshot().stalls.worst` answers "was it a physics burst, a shader compile,
   * a shadow re-render or the renderer?" for the last 12 hitches. Nothing is allocated on a
   * normal frame.
   */
  private hitchRing: Array<Record<string, any>> = [];

  constructor(opts: PerfMonitorOptions) {
    this.renderer = opts.renderer;
    this.extra = opts.extra;
    this._gpuEvery = Math.max(0, Math.floor(opts.gpuEvery ?? 0));
    // One reset per frame, by us: the composer's final quad would otherwise wipe the counters
    // that the interesting passes (shadow map, scene, bloom mips, SMAA) just filled in.
    try { this.renderer.info.autoReset = false; } catch { /* ignore */ }
    this.secAcc = new Float64Array(PERF_SECTIONS.length);
    for (let i = 0; i < PERF_SECTIONS.length; i++) this.secSeries[PERF_SECTIONS[i]] = new Series(RING);
  }

  // ------------------------------------------------------------------ knob

  get gpuProbe(): boolean { return this._gpuEvery > 0; }
  set gpuProbe(on: boolean) { this._gpuEvery = on ? Math.max(1, this._gpuEvery || 8) : 0; }
  get gpuEvery(): number { return this._gpuEvery; }
  set gpuEvery(n: number) { this._gpuEvery = Math.max(0, Math.floor(n || 0)); }

  // ------------------------------------------------------------------ frame hooks

  /** Call once at the very top of the frame body, before any work (and before renderer.use). */
  begin(): void {
    try { this.renderer.info.reset(); } catch { /* ignore */ }
    this.tBody = now();
    this.tPhysics = 0;
    this.tHud = 0;
    this.secAcc.fill(0);
    this.gpuArmed = this._gpuEvery > 0 && (this.gpuFrame++ % this._gpuEvery) === 0;
  }

  /** Physics wall clock for this frame (ms) — the loop already measures it. */
  markPhysics(ms: number): void {
    this.tPhysics = ms;
  }

  /** HUD wall clock for this frame (ms). Adds up if called more than once. */
  markHud(ms: number): void {
    this.tHud += ms;
  }

  /**
   * Add wall clock (ms) to one of the named frame-body sections (see PERF_SECTIONS). Called any
   * number of times per frame, from anywhere inside the frame body — the accumulator is a typed
   * array slot, so this is a lookup plus an add and allocates nothing.
   */
  mark(name: string, ms: number): void {
    const i = SECTION_INDEX[name];
    if (i === undefined || !(ms > 0)) return;
    this.secAcc[i] += ms;
  }

  /** Call after render() returned. `gpuMs` comes from the gl.finish() probe when armed. */
  end(frameMs: number, renderMs: number, steps = 0): void {
    const bodyMs = now() - this.tBody - renderMs;   // render() is timed by the caller
    this._frames++;
    if (this._frames === 1) this.firstFrameMs = frameMs;
    if (frameMs > LONG_FRAME_MS) this.longFrames++;
    if (frameMs > this.worstMs) this.worstMs = frameMs;
    this._spanS += frameMs / 1000;

    this.frameS.push(frameMs);
    this.bodyS.push(Math.max(0, bodyMs));
    this.physicsS.push(this.tPhysics);
    this.renderS.push(renderMs);
    this.hudS.push(this.tHud);
    this.stepsS.push(steps);
    for (let i = 0; i < PERF_SECTIONS.length; i++) {
      this.secSeries[PERF_SECTIONS[i]].push(this.secAcc[i]);
    }

    const info: any = this.renderer.info || {};
    const r = info.render || {};
    const calls = num(r.calls, 0);
    const tris = num(r.triangles, 0);
    const points = num(r.points, 0);
    this.callsS.push(calls);
    this.trisS.push(tris);
    this.pointsS.push(points);

    if (frameMs > HITCH_MS) {
      const e: any = {
        at: Math.round(now() / 10) / 100,
        frameMs: round2(frameMs),
        bodyMs: round2(Math.max(0, bodyMs)),
        physicsMs: round2(this.tPhysics),
        renderMs: round2(renderMs),
        hudMs: round2(this.tHud),
        steps,
        calls,
        tris,
        programs: this.renderer.info && this.renderer.info.programs ? this.renderer.info.programs.length : 0,
      };
      const extra = this.extra ? safeExtra(this.extra) : null;
      if (extra) { e.preset = extra.preset; e.scale = extra.scale; e.dpr = extra.pixelRatio; }
      this.hitchRing.push(e);
      if (this.hitchRing.length > HITCH_RING) this.hitchRing.shift();
    }

    const lr = this.lastRaw;
    lr.frameMs = round2(frameMs);
    lr.bodyMs = round2(Math.max(0, bodyMs));
    lr.physicsMs = round2(this.tPhysics);
    lr.renderMs = round2(renderMs);
    lr.hudMs = round2(this.tHud);
    lr.calls = calls;
    lr.tris = tris;
    lr.points = points;
    lr.steps = steps;
  }

  /** GPU time sample from the caller's gl.finish() bracket (ms). */
  markGpu(ms: number): void {
    this.gpuS.push(ms);
    this.lastRaw.gpuMs = round2(ms);
  }

  /** True when the caller should bracket render() with gl.finish() this frame. */
  get sampleGpu(): boolean { return this.gpuArmed; }

  reset(): void {
    this._frames = 0;
    this._spanS = 0;
    this.longFrames = 0;
    this.worstMs = 0;
    this.frameS.clear(); this.bodyS.clear(); this.physicsS.clear(); this.renderS.clear();
    this.hudS.clear(); this.gpuS.clear();
    this.callsS.clear(); this.trisS.clear(); this.pointsS.clear();
    this.stepsS.clear();
    for (let i = 0; i < PERF_SECTIONS.length; i++) this.secSeries[PERF_SECTIONS[i]].clear();
    this.secAcc.fill(0);
    this.hitchRing.length = 0;
  }

  // ------------------------------------------------------------------ readout

  snapshot(): PerfSnapshot {
    const info: any = this.renderer.info || {};
    const mem = info.memory || {};
    const programs = Array.isArray(info.programs) ? info.programs.length : num(info.programs, 0);
    const f = this.frameS.stats();
    return {
      frames: this._frames,
      spanS: round2(this._spanS),
      fps: f.mean > 0 ? round2(1000 / f.mean) : 0,
      frameMs: f,
      bodyMs: this.bodyS.stats(),
      physicsMs: this.physicsS.stats(),
      renderMs: this.renderS.stats(),
      hudMs: this.hudS.stats(),
      gpuMs: this.gpuS.stats(),
      calls: this.callsS.stats(),
      tris: this.trisS.stats(),
      points: this.pointsS.stats(),
      steps: this.stepsS.stats(),
      last: {
        ...this.lastRaw,
        programs,
        textures: num(mem.textures, 0),
        geometries: num(mem.geometries, 0),
      },
      mem: {
        geometries: num(mem.geometries, 0),
        textures: num(mem.textures, 0),
        programs,
      },
      stalls: {
        longFrames: this.longFrames,
        worstMs: round2(this.worstMs),
        firstFrameMs: round2(this.firstFrameMs),
        hitches: this.hitchRing.slice(),
      },
      sections: this.sectionStats(),
      gpuProbe: this._gpuEvery > 0,
      gpuEvery: this._gpuEvery,
      extra: this.extra ? safeExtra(this.extra) : {},
    };
  }

  /** Per-section series stats, keyed by PERF_SECTIONS name. */
  sectionStats(): Record<string, PerfSeries> {
    const out: Record<string, PerfSeries> = {};
    for (let i = 0; i < PERF_SECTIONS.length; i++) {
      out[PERF_SECTIONS[i]] = this.secSeries[PERF_SECTIONS[i]].stats();
    }
    return out;
  }

  /** One-line summary for a console check. */
  summary(): string {
    const s = this.snapshot();
    return `perf: ${s.fps} fps | frame p50 ${s.frameMs.p50} p95 ${s.frameMs.p95} ms | ` +
      `body ${s.bodyMs.p50} + render ${s.renderMs.p50} + physics ${s.physicsMs.p50} ms | ` +
      `hud ${s.hudMs.p50} ms | calls ${s.calls.p50} tris ${Math.round(s.tris.p50 / 1000)}k`;
  }
}

function num(v: any, fallback: number): number {
  return typeof v === 'number' && isFinite(v) ? v : fallback;
}

function now(): number {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

function safeExtra(fn: () => Record<string, any>): Record<string, any> {
  try { return fn() || {}; } catch { return {}; }
}

/** Install `window.__PERF` (idempotent; returns the monitor). */
export function installPerfHandle(monitor: PerfMonitor, target?: any): PerfMonitor {
  const w: any = target || (typeof window !== 'undefined' ? window : null);
  if (!w) return monitor;
  w.__PERF = monitor;
  return monitor;
}
