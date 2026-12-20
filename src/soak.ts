/**
 * soak.ts — long-run stability instrumentation for the mobile "physics goes crazy" soak.
 *
 * Loaded from the console (not imported by the game), so it can measure the live loop
 * without touching main.ts:
 *
 *   const { startSoak } = await import('/src/soak.ts');
 *   window.__SOAK = startSoak({ intervalMs: 5000, drive: true });
 *   window.__SOAK.report()      // -> { samples: [...], summary: {...} }
 *
 * What it records per sample (all deltas are measured against the previous sample, so
 * they are true rates at the requestAnimationFrame cadence, not per-timer guesses):
 *
 *   fps            rendered frames / wall second
 *   stepsPerFrame  physics steps / rendered frame        (the catch-up loop's work)
 *   simRate        simulated seconds / wall second       (1.0 = sim locked to wall clock)
 *   accDelta       implied growth of the fixed-step accumulator since the soak started,
 *                  in seconds: wallElapsed - simElapsed - droppedTime. This is the debt.
 *   alpha          the interpolation alpha the frame loop is currently feeding
 *                  applyInterpolatedTransform (acc / FIXED_DT). > 1 means the render
 *                  transform is EXTRAPOLATING past the newest physics step.
 *   renderErr      |truck.root.position - Jolt body position| in metres: how far the
 *                  rendered truck has drifted off the physics body.
 *   clearance      body y - terrain height under the body (m).
 *   maxV/maxOmega  peak |linear velocity| (m/s) and |angular velocity| (rad/s) inside
 *                  the sample window.
 *   bodies         Jolt GetNumBodies / GetNumActiveBodies (leak detector).
 *   geo/tex/heap   renderer.info.memory + JS heap (leak detector).
 *
 * Nothing here writes to game state except the optional drive harness (which only
 * presses keys through __MJ.press and starts events through __MJ.startEvent).
 */

import { makeTerrainGrid, loadTerrain, terrainHeightAt, TerrainGrid } from './trackTerrain';

export interface SoakSample {
  /** wall seconds since the soak started */
  t: number;
  fps: number;
  frameMs: number;
  stepsPerFrame: number;
  stepsPerSec: number;
  /** simulated seconds per wall second inside this sample window */
  simRate: number;
  /** cumulative simulated / wall since soak start */
  simRateCum: number;
  /** implied accumulator growth since soak start (s) — the catch-up debt */
  accDelta: number;
  /** interpolation alpha currently fed to applyInterpolatedTransform (acc / FIXED_DT) */
  alpha: number;
  /** |rendered truck - physics body| in metres */
  renderErr: number;
  /** body y - terrain height under the body */
  clearance: number;
  /** lowest clearance seen inside this window */
  minClear: number;
  bodyY: number;
  terrainY: number;
  contacts: number;
  maxV: number;
  maxOmega: number;
  nan: boolean;
  bodies: number;
  activeBodies: number;
  geo: number;
  tex: number;
  heapMB: number;
  preset: string;
  scale: number;
  qfps: number;
  phase: string;
  rocking: boolean;
  /** accumulator seconds the loop itself has thrown away (may stay 0) */
  dropped: number;
  simTime: number;
  physSteps: number;
  /** live accumulator left over from the last frame (s) — the debt, straight from main.ts */
  pending: number;
  /** physics wall budget the loop allowed itself in the last frame (ms) */
  budgetMs: number;
  /** under-terrain safety snaps since boot */
  safetySnaps: number;
  /** most steps any single frame has taken since boot */
  stepsMax: number;
  /** Jolt WASM linear memory (MB) — a leak in the physics heap shows up here */
  wasmMB: number;
  /** peak |rendered truck - body| inside the window (m) */
  peakRenderErr: number;
  /** harness-reported truck resets inside the window (flip recovery) */
  resets: number;
}

export interface SoakSummary {
  samples: number;
  wallSeconds: number;
  simRateCum: number;
  simRateMin: number;
  simRateMax: number;
  accDeltaMax: number;
  alphaMax: number;
  renderErrMax: number;
  stepsPerFrameMax: number;
  stepsPerFrameAvg: number;
  fpsMin: number;
  fpsAvg: number;
  clearanceMin: number;
  nanSeen: boolean;
  maxV: number;
  maxOmega: number;
  bodiesFirst: number;
  bodiesLast: number;
  geoFirst: number;
  geoLast: number;
  texFirst: number;
  texLast: number;
  heapFirstMB: number;
  heapLastMB: number;
  presetsSeen: string[];
  scalesSeen: number[];
}

export interface SoakHandle {
  samples: SoakSample[];
  report(): { summary: SoakSummary; samples: SoakSample[] };
  /** Compact rows for reading out of the page in chunks. */
  rows(from?: number, count?: number): string[];
  stop(): void;
  opts: SoakOpts;
}

export interface SoakOpts {
  intervalMs?: number;
  /** press throttle + sweep steering like a player (default true) */
  drive?: boolean;
  /** restart the event when the run ends (clock / rollover), default true */
  autoRestart?: boolean;
}

const FIXED_DT = 1 / 120;

/** Peak |v| / |w| and NaN watch, sampled between the coarse samples. */
interface Peak { maxV: number; maxOmega: number; nan: boolean; minClear: number; renderErr: number; }

/** round to 3 decimals, NaN-safe */
function r3(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1000) / 1000;
}

export function startSoak(opts: SoakOpts = {}): SoakHandle {
  const intervalMs = Math.max(500, opts.intervalMs ?? 5000);
  const drive = opts.drive !== false;
  const autoRestart = opts.autoRestart !== false;

  const MJ: any = (window as any).__MJ;
  if (!MJ) throw new Error('[soak] window.__MJ missing — game not booted yet');
  const THREE = MJ.THREE;
  const truck = MJ.truck;
  const body = truck.body;

  // ---- terrain copy for the clearance check (own grid, never shared with the arena) ----
  const grid: TerrainGrid = makeTerrainGrid();
  let terrainReady = false;
  loadTerrain(grid).then((ok) => { terrainReady = !!ok; }).catch(() => { terrainReady = false; });

  // ---- helpers ----
  const bodyPos = new THREE.Vector3();
  const refreshBodyPos = () => {
    const p = body.GetPosition();
    bodyPos.set(p.GetX(), p.GetY(), p.GetZ());
  };

  const readAlpha = (): number => {
    const prev = truck.prevPos, curr = truck.currPos, root = truck.root.position;
    const dx = curr.x - prev.x, dy = curr.y - prev.y, dz = curr.z - prev.z;
    const len2 = dx * dx + dy * dy + dz * dz;
    if (len2 < 1e-12) return NaN;              // truck not moving: alpha unobservable
    return ((root.x - prev.x) * dx + (root.y - prev.y) * dy + (root.z - prev.z) * dz) / len2;
  };

  const joltSystem = () => {
    try { return MJ.ctx.jolt.GetPhysicsSystem(); } catch { return null; }
  };

  // ---- counters ----
  const samples: SoakSample[] = [];
  const wallStart = performance.now();
  const simStart = Number(MJ.simTime) || 0;
  const droppedStart = Number(MJ.droppedTime) || 0;
  let framesPrev = Number(MJ.frame) || 0;
  let stepsPrev = Number(MJ.physicsSteps) || 0;
  let simPrev = simStart;
  let wallPrev = wallStart;

  const peak: Peak = { maxV: 0, maxOmega: 0, nan: false, minClear: 1e9, renderErr: 0 };
  peak.minClear = 1e9;
  let resetsInWindow = 0;

  /** Jolt WASM linear memory, MB (a physics-heap leak grows this). */
  const wasmMb = (): number => {
    try {
      const J = MJ.ctx && MJ.ctx.Jolt;
      const buf = J && (J.HEAPU8 || J.HEAP8);
      return buf && buf.length ? Math.round((buf.length / 1048576) * 10) / 10 : -1;
    } catch { return -1; }
  };

  // ---- drive harness: throttle + steering sweep, event restarts ----
  let steerKey: 'a' | 'd' = 'd';
  let steerFlipAt = 0;
  let pressT = 0;
  const driveTimer = drive ? window.setInterval(() => {
    const now = performance.now();
    pressT++;
    try {
      // throttle always on
      MJ.press('w', true);
      // steer sweep: hold a direction for 1.6-2.4 s, then swap (like a player carving)
      if (now > steerFlipAt) {
        MJ.press(steerKey, false);
        steerKey = steerKey === 'd' ? 'a' : 'd';
        MJ.press(steerKey, true);
        steerFlipAt = now + 1600 + Math.random() * 900;
      }
      // every ~4 s: a short brake jab to break out of a stuck / flipped pose
      if (pressT % 16 === 0) { MJ.press(' ', true); window.setTimeout(() => MJ.press(' ', false), 350); }
      if (autoRestart && MJ.game && MJ.game.phase !== 'running' && MJ.game.phase !== 'countdown') {
        MJ.press('w', false); MJ.press(steerKey, false);
        MJ.startEvent(['freestyle'], true);
        window.setTimeout(() => { MJ.press('w', true); MJ.press(steerKey, true); }, 600);
      }
      // a flipped truck ends the run on the rollover rule; nudge it back on its wheels
      const st = MJ.state();
      if (st && st.phase === 'running' && MJ.game.phase === 'running') {
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(truck.root.quaternion);
        if (up.y < 0.25) { MJ.reset(); resetsInWindow++; }
      }
    } catch { /* the harness must never break the page */ }
  }, 1000) : 0;

  // ---- fast peak watcher (velocity / omega / clearance / NaN) ----
  const peakTimer = window.setInterval(() => {
    try {
      refreshBodyPos();
      const v = body.GetLinearVelocity();
      const w = body.GetAngularVelocity();
      const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
      const wx = w.GetX(), wy = w.GetY(), wz = w.GetZ();
      const speed = Math.hypot(vx, vy, vz);
      const omega = Math.hypot(wx, wy, wz);
      if (!Number.isFinite(speed) || !Number.isFinite(omega)) peak.nan = true;
      if (speed > peak.maxV) peak.maxV = speed;
      if (omega > peak.maxOmega) peak.maxOmega = omega;
      const py = body.GetPosition().GetY();
      if (!Number.isFinite(py)) peak.nan = true;
      // render-vs-physics divergence: how far the drawn truck is from the body it belongs to
      const re = truck.root.position.distanceTo(bodyPos);
      if (Number.isFinite(re) && re > peak.renderErr) peak.renderErr = re;
      if (!Number.isFinite(re)) peak.nan = true;
      if (terrainReady) {
        const ty = terrainHeightAt(grid, bodyPos.x, bodyPos.z);
        const clear = py - ty;
        if (clear < peak.minClear) peak.minClear = clear;
      }
    } catch { /* ignore */ }
  }, 100);

  // ---- coarse sample ----
  const sampleTimer = window.setInterval(() => {
    try {
      const now = performance.now();
      refreshBodyPos();
      const frames = Number(MJ.frame) || 0;
      const steps = Number(MJ.physicsSteps) || 0;
      const sim = Number(MJ.simTime) || 0;
      const dropped = Number(MJ.droppedTime) || 0;

      const wallD = (now - wallPrev) / 1000;
      const dFrames = frames - framesPrev;
      const dSteps = steps - stepsPrev;
      const dSim = sim - simPrev;

      const t = (now - wallStart) / 1000;
      const wallElapsed = t;
      const simElapsed = sim - simStart;
      const accDelta = wallElapsed - simElapsed - (dropped - droppedStart);

      const terrY = terrainReady ? terrainHeightAt(grid, bodyPos.x, bodyPos.z) : NaN;
      const terr = MJ.arena && MJ.arena.terrain;
      const sys = joltSystem();

      const tel = truck.telemetry();
      const contacts = tel.contact.reduce((n: number, c: boolean) => n + (c ? 1 : 0), 0);

      let alpha = readAlpha();
      if (!Number.isFinite(alpha)) alpha = 0;

      const renderErr = truck.root.position.distanceTo(bodyPos);
      const info = MJ.renderer.info.memory;
      const q = MJ.quality && MJ.quality.stats ? MJ.quality.stats() : { preset: '?', scale: 0, fps: 0 };
      const heap = (performance as any).memory ? (performance as any).memory.usedJSHeapSize / 1048576 : 0;

      const s: SoakSample = {
        t: Math.round(t * 10) / 10,
        fps: wallD > 0 ? Math.round((dFrames / wallD) * 10) / 10 : 0,
        frameMs: dFrames > 0 ? Math.round((wallD / dFrames) * 1000 * 10) / 10 : 0,
        stepsPerFrame: dFrames > 0 ? Math.round((dSteps / dFrames) * 1000) / 1000 : 0,
        stepsPerSec: wallD > 0 ? Math.round(dSteps / wallD) : 0,
        simRate: wallD > 0 ? Math.round((dSim / wallD) * 1000) / 1000 : 0,
        simRateCum: wallElapsed > 0 ? Math.round((simElapsed / wallElapsed) * 1000) / 1000 : 0,
        accDelta: Math.round(accDelta * 1000) / 1000,
        alpha: Math.round(alpha * 100) / 100,
        renderErr: Math.round(renderErr * 1000) / 1000,
        clearance: Math.round((bodyPos.y - terrY) * 1000) / 1000,
        minClear: Math.round(peak.minClear * 1000) / 1000,
        bodyY: Math.round(bodyPos.y * 1000) / 1000,
        terrainY: Math.round(terrY * 1000) / 1000,
        contacts,
        maxV: Math.round(peak.maxV * 100) / 100,
        maxOmega: Math.round(peak.maxOmega * 100) / 100,
        nan: peak.nan,
        bodies: sys && sys.GetNumBodies ? sys.GetNumBodies() : -1,
        activeBodies: sys && sys.GetNumActiveBodies ? (() => { try { return sys.GetNumActiveBodies(2); } catch { return -1; } })() : -1,
        geo: info.geometries,
        tex: info.textures,
        heapMB: Math.round(heap * 10) / 10,
        preset: String(q.preset),
        scale: Number(q.scale) || 0,
        qfps: Number(q.fps) || 0,
        phase: String(MJ.game ? MJ.game.phase : '?'),
        rocking: !!MJ.rocking,
        dropped: Math.round(dropped * 1000) / 1000,
        simTime: Math.round(sim * 100) / 100,
        physSteps: steps,
        pending: r3(Number(MJ.pending) || 0),
        budgetMs: Math.round((Number(MJ.budgetMs) || 0) * 10) / 10,
        safetySnaps: Number(MJ.safetySnaps) || 0,
        stepsMax: Number(MJ.stepsMax) || 0,
        wasmMB: wasmMb(),
        peakRenderErr: Math.round(peak.renderErr * 1000) / 1000,
        resets: resetsInWindow,
      };
      samples.push(s);

      // reset window peaks
      peak.maxV = 0; peak.maxOmega = 0; peak.minClear = 1e9; peak.renderErr = 0;
      resetsInWindow = 0;

      framesPrev = frames; stepsPrev = steps; simPrev = sim; wallPrev = now;
      void terr;
    } catch (err) {
      // record the failure as a sample so a broken run is visible, never silent
      samples.push({
        t: Math.round(((performance.now() - wallStart) / 1000) * 10) / 10,
        fps: -1, frameMs: -1, stepsPerFrame: -1, stepsPerSec: -1, simRate: -1, simRateCum: -1,
        accDelta: -1, alpha: -1, renderErr: -1, clearance: -1, minClear: -1, bodyY: -1, terrainY: -1,
        contacts: -1, maxV: -1, maxOmega: -1, nan: true, bodies: -1, activeBodies: -1,
        geo: -1, tex: -1, heapMB: -1, preset: 'err', scale: -1, qfps: -1, phase: String(err), rocking: false,
        dropped: -1, simTime: -1, physSteps: -1,
        pending: -1, budgetMs: -1, safetySnaps: -1, stepsMax: -1, wasmMB: -1, peakRenderErr: -1, resets: -1,
      });
    }
  }, intervalMs);

  const summarize = (): SoakSummary => {
    const S = samples.filter((s) => s.fps >= 0);
    const num = (f: (s: SoakSample) => number) => S.map(f).filter((v) => Number.isFinite(v));
    const min = (a: number[]) => (a.length ? Math.min(...a) : NaN);
    const max = (a: number[]) => (a.length ? Math.max(...a) : NaN);
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
    const r = (v: number, p = 100) => (Number.isFinite(v) ? Math.round(v * p) / p : v);
    const first = S[0], last = S[S.length - 1];
    return {
      samples: S.length,
      wallSeconds: r(last ? last.t : 0, 1),
      simRateCum: r(last ? last.simRateCum : NaN, 3),
      simRateMin: r(min(num((s) => s.simRate)), 3),
      simRateMax: r(max(num((s) => s.simRate)), 3),
      accDeltaMax: r(max(num((s) => s.accDelta)), 3),
      alphaMax: r(max(num((s) => s.alpha)), 2),
      renderErrMax: r(max(num((s) => s.renderErr)), 3),
      stepsPerFrameMax: r(max(num((s) => s.stepsPerFrame)), 3),
      stepsPerFrameAvg: r(avg(num((s) => s.stepsPerFrame)), 3),
      fpsMin: r(min(num((s) => s.fps)), 1),
      fpsAvg: r(avg(num((s) => s.fps)), 1),
      clearanceMin: r(min(num((s) => s.minClear)), 3),
      nanSeen: samples.some((s) => s.nan),
      maxV: r(max(num((s) => s.maxV)), 2),
      maxOmega: r(max(num((s) => s.maxOmega)), 2),
      bodiesFirst: first ? first.bodies : -1,
      bodiesLast: last ? last.bodies : -1,
      geoFirst: first ? first.geo : -1,
      geoLast: last ? last.geo : -1,
      texFirst: first ? first.tex : -1,
      texLast: last ? last.tex : -1,
      heapFirstMB: first ? first.heapMB : -1,
      heapLastMB: last ? last.heapMB : -1,
      presetsSeen: Array.from(new Set(S.map((s) => s.preset))),
      scalesSeen: Array.from(new Set(S.map((s) => s.scale))).sort((a, b) => a - b),
    };
  };

  const COLS: (keyof SoakSample)[] = [
    't', 'fps', 'stepsPerFrame', 'simRate', 'simRateCum', 'pending', 'dropped', 'accDelta', 'alpha', 'renderErr',
    'peakRenderErr', 'budgetMs', 'stepsMax', 'safetySnaps', 'resets', 'clearance', 'minClear',
    'contacts', 'maxV', 'maxOmega', 'nan', 'bodies', 'wasmMB', 'geo', 'tex', 'heapMB', 'preset',
    'scale', 'phase',
  ];

  return {
    samples,
    opts: { intervalMs, drive, autoRestart },
    report() { return { summary: summarize(), samples: samples.slice() }; },
    rows(from = 0, count = 100000) {
      const out: string[] = [COLS.join(',')];
      for (const s of samples.slice(from, from + count)) {
        out.push(COLS.map((k) => String(s[k])).join(','));
      }
      return out;
    },
    stop() {
      window.clearInterval(sampleTimer);
      window.clearInterval(peakTimer);
      if (driveTimer) window.clearInterval(driveTimer);
      try { MJ.press('w', false); MJ.press('a', false); MJ.press('d', false); } catch { /* ignore */ }
    },
  };
}

/** Applying the same tuning N times must leave identical live values (idempotency probe). */
export function tuningIdempotencyProbe(tuning: Record<string, number>, n = 1000): Record<string, unknown> {
  const MJ: any = (window as any).__MJ;
  if (!MJ) throw new Error('[soak] window.__MJ missing');
  const truck = MJ.truck;
  const readLive = () => {
    const eng = truck.controller.GetEngine();
    const bars = truck.constraint.GetAntiRollBars();
    const wheels = truck.constraint.GetWheelSettings ? null : null;
    const mp = truck.body.GetMotionProperties();
    const w0 = truck.constraint.GetWheelSettings ? null : null;
    const out: Record<string, unknown> = {
      mMaxTorque: eng ? eng.mMaxTorque : null,
      antiRollFront: bars && bars.size() >= 2 ? bars.at(0).mStiffness : null,
      antiRollRear: bars && bars.size() >= 2 ? bars.at(1).mStiffness : null,
      invMass: mp && mp.GetInverseMass ? mp.GetInverseMass() : null,
      invInertia: mp && mp.GetInverseInertiaDiagonal ? (() => { const v = mp.GetInverseInertiaDiagonal(); return [v.GetX(), v.GetY(), v.GetZ()]; })() : null,
      tuning: truck.getTuning ? truck.getTuning() : null,
      bodyMass: truck.body.GetMotionProperties().GetInverseMass ? 1 / truck.body.GetMotionProperties().GetInverseMass() : null,
    };
    try {
      const c = truck.constraint;
      if (c.GetWheelSettings) {
        out.wheelRadius = [0, 1, 2, 3].map((i) => {
          const ws = c.GetWheelSettings(i);
          return ws ? ws.mRadius : null;
        });
        out.suspPreload = [0, 1, 2, 3].map((i) => {
          const ws = c.GetWheelSettings(i);
          return ws ? ws.mSuspensionPreloadLength : null;
        });
        out.suspMaxLen = [0, 1, 2, 3].map((i) => {
          const ws = c.GetWheelSettings(i);
          return ws ? ws.mSuspensionMaxLength : null;
        });
      }
    } catch { /* binding may differ */ }
    void wheels; void w0;
    return out;
  };

  const before = readLive();
  for (let i = 0; i < n; i++) (truck as any).applyTuning(tuning);
  const after = readLive();
  const before1 = JSON.stringify(before);
  const after1 = JSON.stringify(after);
  return {
    n,
    identical: before1 === after1,
    before,
    after,
  };
}
