/**
 * The sim-rate governor: how fast the fixed step should run so the simulation always keeps REAL
 * TIME on the device it is running on.
 *
 * THE BUG THIS EXISTS FOR: the loop is a fixed-timestep accumulator. When a frame takes too long
 * the accumulator cannot repay its debt inside `QualityPreset.maxStepsPerFrame` steps, the debt is
 * carried and then dropped, and the world runs in SLOW MOTION until the frame times come back down
 * (the iPhone report: "if I am running over a lot of cars like in Fargo the physics goes slow
 * motion until it gets caught up"). Measured on the iPhone proxy at 6x CPU throttle ploughing
 * Fargo's crush pile with the sim at 120 Hz: steps/frame pinned on the 4-step cap for 71 % of
 * frames, sim rate 0.87, 3.8 s of the 30 s run never simulated (docs/PERF-pass8.md).
 *
 * WHAT IT DOES: the fixed step rate is a per-preset constant (`QualityPreset.stepHz`), and a 1/60 s
 * step costs the same as a 1/120 s step — Jolt's step is dominated by the contact solve, not by the
 * dt (measured 0.299 vs 0.281 ms/step unthrottled in the same pile state). So halving the rate
 * HALVES the physics cost per second of game time AND doubles the sim time a 4-step cap can
 * repay: 4 x 1/60 = 67 ms of sim per frame instead of 33 ms. This governor drops to the slower
 * rate exactly when the sim is measurably failing to keep real time, and climbs back up when it
 * is comfortably keeping it again — so a device that can hold 120 Hz keeps it, and nothing about
 * the desktop or a healthy phone changes.
 *
 * It is a pure state machine: numbers in (this frame's wall time, the sim time it stepped, the
 * physics share of the frame), a rate out. No DOM, no three, no timers, so it can be exercised
 * from node.
 */

export interface SimBudgetCfg {
  /** Slowest rate the governor may pick (Hz). 60. */
  minHz: number;
  /** Fastest rate the governor may pick (Hz) — the preset's own rate; setMaxHz() writes it. */
  maxHz: number;
  /** Sim rate (sim time / wall time) under which the device counts as falling behind. */
  dropRate: number;
  /** Seconds of sustained shortfall before the rate drops. */
  dropHoldS: number;
  /** Sim rate at or above which the device counts as comfortably keeping real time. */
  raiseRate: number;
  /** Seconds of sustained surplus before the rate climbs back. */
  raiseHoldS: number;
  /** Minimum seconds between two changes, either way. */
  minDwellS: number;
  /** Averaging window (s): the verdict is taken on the sim rate over this much wall clock. */
  windowS: number;
  /** How many times the rate may climb back before it stops trying (a device that keeps failing
   *  to hold the fast rate is not asked again for a while). */
  maxRaises: number;
  /** Seconds to skip at boot / after a preset change (shader compile, texture upload hitches). */
  warmupS: number;
  /** Physics share of the frame (0..1) the fast rate requires — a frame that is already spending
   *  most of itself on physics has no business asking physics to do more. */
  raiseShare: number;
  /** A frame interval at or above this (s) is a STALL (asset attach, GC, tab switch) and is not
   *  evidence about the sim rate — it is skipped, not counted against the device. */
  stallS: number;
}

const DEFAULTS: SimBudgetCfg = {
  minHz: 60,
  maxHz: 120,
  dropRate: 0.965,
  dropHoldS: 0.45,
  raiseRate: 0.995,
  raiseHoldS: 3.0,
  minDwellS: 1.5,
  windowS: 0.25,
  maxRaises: 3,
  warmupS: 2.5,
  raiseShare: 0.30,
  stallS: 0.4,
};

export interface SimBudgetState {
  hz: number;
  maxHz: number;
  /** Last measured sim rate (sim seconds per wall second) over the averaging window. */
  rate: number;
  drops: number;
  raises: number;
  /** True while the current rate is the SLOW one the governor chose (not the preset's own). */
  throttled: boolean;
  /** Seconds of shortfall / surplus accumulated toward the next decision. */
  slowS: number;
  fastS: number;
}

export class SimBudget {
  readonly cfg: SimBudgetCfg;
  /** The rate the loop should step at right now (Hz). */
  hz: number;
  /** Fired when `hz` changes (main.ts applies it to the loop and the vehicle model). */
  onChange: ((hz: number) => void) | null = null;

  private maxHz: number;
  private winWall = 0;
  private winSim = 0;
  private slowS = 0;
  private fastS = 0;
  private dwellS = 0;
  private warmS: number;
  private rate = 1;
  private share = 0;
  private drops = 0;
  private raises = 0;
  private failedRaises = 0;
  /** Seconds left of a self-imposed "do not try again" window after a raise failed. */
  private backoffS = 0;

  constructor(cfg: Partial<SimBudgetCfg> = {}) {
    this.cfg = { ...DEFAULTS, ...cfg };
    this.maxHz = this.cfg.maxHz;
    this.hz = this.maxHz;
    this.warmS = this.cfg.warmupS;
  }

  /**
   * The preset's own rate changed (a graphics/preset change, or boot). Clamps the current rate and
   * returns the rate to step at. A preset change also re-arms the warm-up: the first frames after
   * one reallocate the shadow map and recompile shaders and are not evidence about the sim.
   */
  setMaxHz(hz: number): number {
    // THE CEILING HERE IS THE CONFIG, NOT THE CURRENT maxHz. clampHz() clamps to `this.maxHz`,
    // which on this path is the value being REPLACED — so the rate could only ever be lowered:
    // once a 60 Hz preset had set maxHz = 60 (the Low/`performance` preset, or the VR tier that
    // src/xr.ts applies through setPresetOverride), switching back to a 120 Hz preset left
    // maxHz — and therefore the sim — at 60 Hz for the rest of the session. Measured live:
    // `__MJ.quality.setPresetOverride({ stepHz: 60 })` then `setPresetOverride(null)` left
    // `simBudget.state().maxHz` 60 while `quality.stepHz` read 120, and leaving VR kept the
    // desktop preset's simulation at 60 Hz.
    const want = Number.isFinite(hz) ? hz : this.cfg.maxHz;
    const v = Math.max(this.cfg.minHz, Math.min(this.cfg.maxHz, want));
    this.maxHz = v;
    this.warmS = Math.max(this.warmS, this.cfg.warmupS);
    this.winWall = 0; this.winSim = 0;
    this.slowS = 0; this.fastS = 0;
    this.failedRaises = 0;
    this.backoffS = 0;
    if (this.hz > v) this.set(v, false);
    else if (this.hz < v && this.drops === 0) this.set(v, false);
    return this.hz;
  }

  /**
   * Feed one frame. `wallS` is the frame interval, `simS` the sim time it actually stepped
   * (`steps * fixedDt`), `physicsShare` its measured physics cost as a fraction of the frame.
   * Returns the rate to use for the NEXT frame.
   */
  frame(wallS: number, simS: number, physicsShare: number, hitCap = false): number {
    if (!(wallS > 0) || !Number.isFinite(wallS)) return this.hz;
    // A stall frame (asset attach, a GC pause, a tab switch) says nothing about the device's steady
    // sim rate — the accumulator clamps MAX_ACC and drops the time on purpose. Counting it made the
    // governor drop the rate on the desktop at boot (measured: one 400 ms attach stall → sim rate
    // 0.96 for two windows → 60 Hz for 2 s). It is skipped, not counted.
    if (wallS >= this.cfg.stallS) { this.winWall = 0; this.winSim = 0; return this.hz; }
    this.dwellS += wallS;
    if (this.warmS > 0) { this.warmS -= wallS; return this.hz; }
    if (this.backoffS > 0) this.backoffS -= wallS;
    this.winWall += wallS;
    this.winSim += Number.isFinite(simS) && simS > 0 ? simS : 0;
    if (this.winWall < this.cfg.windowS) return this.hz;

    // ---- a verdict, on the sim rate over the whole window ----
    const rate = this.winSim / this.winWall;
    const wall = this.winWall;
    this.rate = rate;
    this.share = Number.isFinite(physicsShare) ? physicsShare : 0;
    this.winWall = 0; this.winSim = 0;

    const busy = this.hz > this.cfg.minHz;
    if (busy) {
      // falling behind: a step cap or a budget that cannot repay the frame's debt
      if (rate < this.cfg.dropRate || (hitCap && rate < 0.995)) {
        this.slowS += wall;
        this.fastS = 0;
      } else {
        this.slowS = 0;
      }
      if (this.slowS >= this.cfg.dropHoldS && this.dwellS >= this.cfg.minDwellS) {
        this.drops++;
        if (this.raises > 0) this.failedRaises++;
        this.set(this.cfg.minHz, true);
        return this.hz;
      }
    } else if (this.hz < this.maxHz) {
      // keeping real time with room to spare: give the fast rate back
      const canTry = this.raises < this.cfg.maxRaises && this.backoffS <= 0;
      if (rate >= this.cfg.raiseRate && this.share <= this.cfg.raiseShare) this.fastS += wall;
      else this.fastS = 0;
      if (canTry && this.fastS >= this.cfg.raiseHoldS && this.dwellS >= this.cfg.minDwellS) {
        this.raises++;
        this.set(this.maxHz, true);
        return this.hz;
      }
      if (!canTry) this.fastS = 0;
    }
    return this.hz;
  }

  state(): SimBudgetState {
    return {
      hz: this.hz, maxHz: this.maxHz, rate: +this.rate.toFixed(4),
      drops: this.drops, raises: this.raises, throttled: this.hz < this.maxHz,
      slowS: +this.slowS.toFixed(2), fastS: +this.fastS.toFixed(2),
    };
  }

  /** Slow down now (probe hook: `__MJ.simBudget.force(60)`); returns the rate now in use. */
  force(hz: number): number {
    const v = this.clampHz(hz);
    this.set(v, false);
    this.warmS = 0;
    return this.hz;
  }

  /** Back to a clean state at `hz` (a new run, or a probe reset). */
  reset(hz?: number): number {
    this.hz = this.clampHz(hz ?? this.maxHz);
    this.winWall = 0; this.winSim = 0;
    this.slowS = 0; this.fastS = 0; this.dwellS = 0;
    this.rate = 1; this.share = 0;
    this.drops = 0; this.raises = 0; this.failedRaises = 0; this.backoffS = 0;
    this.warmS = this.cfg.warmupS;
    return this.hz;
  }

  private clampHz(hz: number): number {
    const v = Number.isFinite(hz) ? hz : this.cfg.maxHz;
    return Math.max(this.cfg.minHz, Math.min(this.maxHz, v));
  }

  private set(hz: number, notify: boolean): void {
    const next = Math.round(hz);
    this.dwellS = 0;
    this.slowS = 0; this.fastS = 0;
    // a raise that lands and then drops again within the next few seconds is a flap: wait longer
    // before trying the fast rate again (bounded, so the device is never stuck at the slow rate
    // for ever if it genuinely recovers)
    if (notify && next > this.hz) this.backoffS = 0;
    if (notify && next < this.hz && this.raises > 0) this.backoffS = this.cfg.raiseHoldS * (1 + this.failedRaises);
    if (next === this.hz) return;
    this.hz = next;
    if (notify && this.onChange) { try { this.onChange(next); } catch { /* never break the loop */ } }
  }
}
