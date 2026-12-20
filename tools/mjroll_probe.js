/**
 * Inverted-rollover probe — runs INSIDE the page (injected via the devtools/browser harness).
 *
 * Workflow that survives a flaky CDP daemon: schedule the work in a macrotask (setTimeout 0) so
 * the evaluate returns instantly, and POST each result to http://localhost:8790/log?tag=... so
 * the data still lands if the renderer blocks or the daemon gives up on the evaluate.
 *
 *   window.__ROLL.env()                  mass / inertia / spawn / ground heights
 *   window.__ROLL.pose(cfg)              teleport to an arbitrary attitude + velocity
 *   window.__ROLL.sample(extra)          read the live body back as plain numbers
 *   window.__ROLL.flop(cfg)              own step loop with a raw roll torque (torque tuning)
 *   window.__ROLL.runAssisted(cfg)       the real stepPhysics path (assist + run rules live)
 *   window.__ROLL.assist()               the rollover-assist module's live state (if loaded)
 *
 * Nothing here ships to the game: it only reads / pokes the __MJ debug handle.
 */
(function () {
  const DT = 1 / 120;

  function MJ() { return window.__MJ; }
  function waitFor(getter, timeoutMs) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      (function poll() {
        let v = null;
        try { v = getter(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (performance.now() - t0 > (timeoutMs || 60000)) return resolve(null);
        setTimeout(poll, 100);
      })();
    });
  }

  const V = { up: null, fwd: null, left: null, q: null };

  function T() { return MJ().THREE; }
  function J() { return MJ().ctx.Jolt; }
  function bi() { return MJ().ctx.bodyInterface; }
  function body() { return MJ().truck.body; }

  function groundY(x, z) {
    let h = 0;
    try { h = MJ().arena.dirt.heightAt(x, z); } catch (e) { h = 0; }
    return h > 0 ? h : 0;
  }

  /** yaw (world Y) -> roll (body Z) -> pitch (body X). rollDeg 180 = on the roof, nose forward. */
  function poseQuat(yawDeg, rollDeg, pitchDeg) {
    const T3 = T();
    const q = new T3.Quaternion().setFromAxisAngle(new T3.Vector3(0, 1, 0), (yawDeg || 0) * Math.PI / 180);
    if (pitchDeg) q.multiply(new T3.Quaternion().setFromAxisAngle(new T3.Vector3(1, 0, 0), pitchDeg * Math.PI / 180));
    if (rollDeg) q.multiply(new T3.Quaternion().setFromAxisAngle(new T3.Vector3(0, 0, 1), rollDeg * Math.PI / 180));
    return q;
  }

  /** Body frame read-back from the live Jolt body (allocation-free). */
  function readBody() {
    const T3 = T();
    if (!V.q) {
      V.q = new T3.Quaternion(); V.up = new T3.Vector3(); V.fwd = new T3.Vector3(); V.left = new T3.Vector3();
    }
    const b = body();
    const bq = b.GetRotation();
    V.q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    V.up.set(0, 1, 0).applyQuaternion(V.q);
    V.fwd.set(0, 0, 1).applyQuaternion(V.q);
    const av = b.GetAngularVelocity();
    const lv = b.GetLinearVelocity();
    const p = b.GetPosition();
    const fl = Math.hypot(V.fwd.x, V.fwd.z);
    if (fl > 1e-6) V.left.set(V.fwd.z / fl, 0, -V.fwd.x / fl);
    else V.left.set(1, 0, 0);
    return {
      up: V.up, fwd: V.fwd, left: V.left,
      ang: { x: av.GetX(), y: av.GetY(), z: av.GetZ() },
      lin: { x: lv.GetX(), y: lv.GetY(), z: lv.GetZ() },
      pos: { x: p.GetX(), y: p.GetY(), z: p.GetZ() },
    };
  }

  /** One telemetry sample as plain numbers. */
  function sample(extra) {
    const b = readBody();
    const up = b.up, fwd = b.fwd, left = b.left, ang = b.ang, lin = b.lin;
    const rollRate = ang.x * fwd.x + ang.y * fwd.y + ang.z * fwd.z;
    const angSpeed = Math.hypot(ang.x, ang.y, ang.z);
    const linSpeed = Math.hypot(lin.x, lin.y, lin.z);
    let wheelsDown = 0, contact = [false, false, false, false];
    try { contact = MJ().truck.telemetry().contact; } catch (e) {}
    for (const c of contact) if (c) wheelsDown++;
    const ground = groundY(b.pos.x, b.pos.z);
    const s = {
      upY: +up.y.toFixed(4),
      tilt: +(Math.acos(Math.max(-1, Math.min(1, up.y))) * 180 / Math.PI).toFixed(1),
      side: +(up.x * left.x + up.z * left.z).toFixed(4),   // + = up points to the truck's left
      rollRate: +rollRate.toFixed(3),
      angSpeed: +angSpeed.toFixed(3),
      linSpeed: +linSpeed.toFixed(3),
      wheelsDown,
      hAbove: +(b.pos.y - ground).toFixed(3),
      y: +b.pos.y.toFixed(3),
      x: +b.pos.x.toFixed(2),
      z: +b.pos.z.toFixed(2),
    };
    if (extra) Object.assign(s, extra);
    return s;
  }

  /** Shell-hull boxes from truck.ts (hx, hy, hz, cx, cy, cz) — the outermost part of the body. */
  const SHELL_BOXES = [
    [0.967, 0.744, 1.850, 0, 1.154, -0.500],
    [0.965, 0.440, 0.500, 0, 0.845, 1.850],
    [0.790, 0.375, 0.170, 0, 0.820, 2.420],
    [0.925, 0.505, 0.145, 0, 1.100, -2.445],
  ];

  /** Metres the lowest shell-hull corner sits BELOW the origin for a given attitude. */
  function lowestBelow(yawDeg, rollDeg, pitchDeg) {
    const T3 = T();
    const q = poseQuat(yawDeg, rollDeg, pitchDeg);
    const v = new T3.Vector3();
    let down = 0;
    for (const b of SHELL_BOXES) {
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
        v.set(b[3] + sx * b[0], b[4] + sy * b[1], b[5] + sz * b[2]).applyQuaternion(q);
        if (-v.y > down) down = -v.y;
      }
    }
    return down;
  }

  /** Teleport the truck: attitude + velocity. `clearance` = gap under the hull (default 0.10). */
  function pose(cfg) {
    cfg = cfg || {};
    const T3 = T();
    const x = cfg.x ?? 0, z = cfg.z ?? -12;
    const ground = groundY(x, z);
    const auto = lowestBelow(cfg.yawDeg ?? 0, cfg.rollDeg ?? 180, cfg.pitchDeg ?? 0)
      + (cfg.clearance ?? 0.10);
    const y = cfg.y ?? (ground + (cfg.height ?? auto));
    const q = poseQuat(cfg.yawDeg ?? 0, cfg.rollDeg ?? 180, cfg.pitchDeg ?? 0);
    const b = body();
    bi().SetPositionAndRotation(b.GetID(), new (J().RVec3)(x, y, z),
      new (J().Quat)(q.x, q.y, q.z, q.w), J().EActivation_Activate);
    const fwd = new T3.Vector3(0, 0, 1).applyQuaternion(q);
    const lv = new T3.Vector3(1, 0, 0).applyQuaternion(q);   // body +X = the truck's left
    const r = cfg.rollRate ?? 0;
    const pr = cfg.pitchRate ?? 0;  // rad/s about the body X axis (a front/back flip)
    const lat = cfg.latV ?? 0;      // m/s along body +X (left)
    const lon = cfg.lonV ?? 0;      // m/s along body +Z (nose)
    const vy = cfg.vy ?? 0;
    b.SetLinearVelocity(new (J().Vec3)(lv.x * lat + fwd.x * lon, vy, lv.z * lat + fwd.z * lon));
    b.SetAngularVelocity(new (J().Vec3)(
      lv.x * pr + fwd.x * r, lv.y * pr + fwd.y * r, lv.z * pr + fwd.z * r));
    return { placed: { x, y, z, ground, rollDeg: cfg.rollDeg ?? 180 } };
  }

  /** Make the game clock run so the assist layer and the run rules are live. */
  function startRun(practice) {
    MJ().startEvent(['probe'], practice !== false);
    const g = MJ().game;
    g.phase = 'running';
    g.countdown = 0;
    g.timer = 300;
    g.stats.clockUsed = 0;
    g.rollover.invertedT = 0;
    g.rollover.hangT = 0;
    g.rollover.scareT = 0;
    g.rollover.reason = '';
    return g.phase;
  }

  /** Own step loop: drive + Step + afterStep through __MJ.stepSim, with an optional roll torque. */
  function flop(cfg) {
    cfg = cfg || {};
    pose(cfg);
    const steps = cfg.steps ?? 360;
    const every = cfg.every ?? 12;
    const tq = cfg.tq ?? 0;
    const tqTime = cfg.tqTime ?? 2;
    const tqEnd = cfg.tqEnd ?? 0;        // extra: stop the torque once tiltFromInverted passes this
    const trace = [sample({ t: 0, tq: 0 })];
    let tv = null;
    for (let i = 1; i <= steps; i++) {
      const t = i * DT;
      let applied = 0;
      if (tq !== 0 && t <= tqTime) {
        const b = readBody();
        const tiltInv = Math.acos(Math.max(-1, Math.min(1, -b.up.y))) * 180 / Math.PI;
        if (!tqEnd || tiltInv < tqEnd) {
          if (!tv) tv = new (J().Vec3)(0, 0, 0);
          tv.Set(b.fwd.x * tq, b.fwd.y * tq, b.fwd.z * tq);
          body().AddTorque(tv);
          applied = tq;
        }
      }
      MJ().stepSim(1, {});
      if (i % every === 0) trace.push(sample({ t: +t.toFixed(3), tq: applied }));
    }
    return { cfg, trace };
  }

  /** The real physics path (stepPhysics): assist, run rules and all. */
  function runAssisted(cfg) {
    cfg = cfg || {};
    startRun();
    pose(cfg);
    const steps = cfg.steps ?? 360;
    const every = cfg.every ?? 12;
    const keys = cfg.keys || [];
    const trace = [];
    trace.push(sample({ t: 0, phase: MJ().game.phase }));
    for (let i = 1; i <= steps; i++) {
      for (const k of keys) MJ().inputs.keys.add(k);
      MJ().stepAssisted(1);
      if (i % every === 0) {
        const ro = MJ().game.rollover;
        trace.push(sample({
          t: +(i * DT).toFixed(3),
          phase: MJ().game.phase,
          invertedT: +ro.invertedT.toFixed(2),
          hangT: +ro.hangT.toFixed(2),
        }));
      }
    }
    for (const k of keys) MJ().inputs.keys.delete(k);
    return { cfg, trace, phase: MJ().game.phase, rollover: Object.assign({}, MJ().game.rollover) };
  }

  /** Live state of src/rolloverAssist.ts once main.ts imports it. */
  function assist() {
    const m = window.__ROLL_ASSIST;
    if (!m) return { loaded: false };
    return { loaded: true, state: JSON.parse(JSON.stringify(m.state ? m.state() : {})) };
  }

  /**
   * The rollover assist, driven directly from the probe's own step loop (so it can be tuned
   * before main.ts is wired up). Imports the real module so the module instance is the same one
   * main.ts will use.
   */
  async function assistRun(cfg) {
    cfg = cfg || {};
    const mod = await gameMod();
    mod.resetRolloverAssist();
    const M = MJ();
    pose(cfg);
    const steps = cfg.steps ?? 720;
    const every = cfg.every ?? 6;
    const trace = [];
    let upsideRun = 0, upsideMax = 0, onSideAt = -1, activeSteps = 0, firstActiveAt = -1;
    for (let i = 1; i <= steps; i++) {
      const t = i * DT;
      mod.rolloverAssistStep(DT, M.truck, M.truck.telemetry(), groundY, M.ctx.Jolt);
      M.stepSim(1, {});
      const s = sample({ t: +t.toFixed(3) });
      const st = mod.rolloverAssistState();
      if (st.active) { activeSteps++; if (firstActiveAt < 0) firstActiveAt = t; }
      if (Math.abs(s.upY) > 0.9) { upsideRun += DT; if (upsideRun > upsideMax) upsideMax = upsideRun; } else upsideRun = 0;
      if (onSideAt < 0 && Math.abs(s.upY) < 0.35) onSideAt = t;
      if (i % every === 0) {
        trace.push({ t: s.t, tilt: s.tilt, upY: s.upY, side: s.side, ang: s.angSpeed, lin: s.linSpeed,
          wd: s.wheelsDown, h: s.hAbove, x: s.x, z: s.z, ph: st.phase, act: st.active, tq: Math.round(st.torque), dir: st.dir });
      }
    }
    const st = mod.rolloverAssistState();
    return {
      cfg, trace, state: st, final: trace[trace.length - 1],
      upsideMax: +upsideMax.toFixed(2), onSideAt: +onSideAt.toFixed(2),
      activeSteps, firstActiveAt: +firstActiveAt.toFixed(2),
    };
  }

  /**
   * The exact rollover-assist module instance main.ts imported. Vite appends `?t=<stamp>` to the
   * import URL after a file edit, so a plain `import('/src/rolloverAssist.ts')` would hand back a
   * SECOND instance whose state never moves. Resolve the URL the page actually loaded instead.
   */
  async function gameMod() {
    let url = '/src/rolloverAssist.ts';
    try {
      const hit = performance.getEntriesByType('resource')
        .map((e) => e.name)
        .filter((n) => n.indexOf('/src/rolloverAssist.ts') >= 0);
      if (hit.length) url = hit[0];
    } catch (e) { /* keep the plain URL */ }
    return import(url);
  }

  /** Console error/warn recorder (for the zero-console-errors check). */
  function watchConsole() {
    if (window.__ROLL_ERRS) return window.__ROLL_ERRS;
    const errs = [];
    window.__ROLL_ERRS = errs;
    const oe = console.error, ow = console.warn;
    console.error = function () {
      errs.push('E:' + Array.prototype.map.call(arguments, String).join(' ').slice(0, 240));
      return oe.apply(console, arguments);
    };
    console.warn = function () {
      errs.push('W:' + Array.prototype.map.call(arguments, String).join(' ').slice(0, 240));
      return ow.apply(console, arguments);
    };
    window.addEventListener('error', (e) => errs.push('UNCAUGHT:' + String(e.message).slice(0, 240)));
    window.addEventListener('unhandledrejection', (e) => errs.push('REJECT:' + String(e.reason).slice(0, 240)));
    return errs;
  }

  function env() {
    const b = body();
    const mp = b.GetMotionProperties();
    const inv = mp.GetInverseInertiaDiagonal();
    const mass = 1 / mp.GetInverseMass();
    const sp = MJ().arena.spawn;
    return {
      mass: +mass.toFixed(1),
      inertia: [1 / inv.GetX(), 1 / inv.GetY(), 1 / inv.GetZ()].map((v) => +v.toFixed(1)),
      spawn: { x: sp.x, y: sp.y, z: sp.z },
      groundAtSpawn: +groundY(sp.x, sp.z).toFixed(3),
    };
  }

  window.__ROLL = {
    env, pose, sample, flop, runAssisted, startRun, groundY, readBody, poseQuat, lowestBelow, assistRun, gameMod,
    waitForMJ: (ms) => waitFor(() => window.__MJ, ms),
    waitForAssist: (ms) => waitFor(() => window.__ROLL_ASSIST, ms),
    watchConsole, assist, DT,
    state: () => MJ().state(),
  };
  return 'rollover probe installed';
})();
