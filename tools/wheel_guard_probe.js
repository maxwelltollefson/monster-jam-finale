/**
 * Wheel-guard probe + measurement runner — runs INSIDE the page (injected via the devtools /
 * browser harness), like tools/rollover_probe.js. Nothing here ships to the game: it only reads
 * and pokes the __MJ debug handle.
 *
 *   window.__WG.visY(x, z)          dirt height as the mesh DRAWS it (base + ruts, mesh triangles)
 *   window.__WG.baseY(x, z)         the same, without the rut delta (what Jolt's height field is
 *                                   built from)
 *   window.__WG.wheelProbe(i, true) one wheel: rendered hub, exact lowest drawn point of the tyre
 *                                   (profile support function), dirt under the hub, Jolt's contact
 *   window.__WG.bodyProbe()         lowest corner of the truck's AABB vs the dirt under it
 *   window.__WRUN({ steps, pattern, hz, eps, autoReset, recover })
 *                                   drive N fixed steps and return the penetration statistics:
 *                                   per-wheel worst / share over `eps` / histogram, the worst
 *                                   event with its contact data, and the wheelGuard's counters
 *                                   (lift, active frames, deficits corrected)
 *
 * Measured with it (60 s slalom, 7200 steps, 7197 upright) — see src/wheelGuard.ts for the
 * before/after table: 66.8 mm worst / 22.0 % of steps before, 0.5 mm / 0.01 % after.
 */
(function () {
  const MJ = window.__MJ;
  if (!MJ) return { err: 'no __MJ' };
  const T = MJ.THREE;
  const geo = MJ.arena.dirt.mesh.geometry;
  const posA = geo.getAttribute('position');
  const idxA = geo.getIndex();
  const pos = posA.array;
  const idx = idxA.array;
  const count = posA.count;

  let cols = 0;
  for (let k = 1; k < count; k++) { if (pos[k * 3] <= pos[(k - 1) * 3] + 1e-6) { cols = k; break; } }
  const rows = count / cols;
  const ox = pos[0], oz = pos[2];
  const cellX = pos[3] - pos[0];
  const cellZ = pos[cols * 3 + 2] - pos[2];
  const NX = cols - 1, NZ = rows - 1;

  const base = new Float32Array(count * 3);
  for (let k = 0; k < count; k++) {
    base[k * 3] = pos[k * 3]; base[k * 3 + 1] = pos[k * 3 + 1]; base[k * 3 + 2] = pos[k * 3 + 2];
  }

  function triY(arr, ia, ib, ic, x, z) {
    const ax = arr[ia * 3], ay = arr[ia * 3 + 1], az = arr[ia * 3 + 2];
    const bx = arr[ib * 3], by = arr[ib * 3 + 1], bz = arr[ib * 3 + 2];
    const cx = arr[ic * 3], cy = arr[ic * 3 + 1], cz = arr[ic * 3 + 2];
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(d) < 1e-14) return NaN;
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const w = 1 - u - v;
    if (u < -1e-7 || v < -1e-7 || w < -1e-7) return NaN;
    return u * ay + v * by + w * cy;
  }

  function cellY(arr, x, z) {
    const fx = (x - ox) / cellX, fz = (z - oz) / cellZ;
    let i = Math.floor(fx), j = Math.floor(fz);
    if (i < 0) i = 0; else if (i > NX - 1) i = NX - 1;
    if (j < 0) j = 0; else if (j > NZ - 1) j = NZ - 1;
    const c = (j * NX + i) * 6;
    const a = triY(arr, idx[c], idx[c + 1], idx[c + 2], x, z);
    if (a === a) return a;
    const b = triY(arr, idx[c + 3], idx[c + 4], idx[c + 5], x, z);
    if (b === b) return b;
    return arr[(j * cols + i) * 3 + 1];
  }

  // ---- wheel solids: exact (x, r) profile hull about the hub X axis ----
  function hull2d(pts) {
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [];
    for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    const up = [];
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }

  MJ.truck.root.updateWorldMatrix(true, true);
  const wheels = [];
  const inv = new T.Matrix4(), rel = new T.Matrix4(), v = new T.Vector3();
  let rootInv = new T.Matrix4().copy(MJ.truck.root.matrixWorld).invert();
  const boxMin = [1e9, 1e9, 1e9], boxMax = [-1e9, -1e9, -1e9];
  for (let i = 0; i < 4; i++) {
    const g = MJ.truck.root.getObjectByName('wheel-' + i);
    inv.copy(g.matrixWorld).invert();
    const pts = [];
    let R = 0;
    g.traverse((o) => {
      if (!o.isMesh) return;
      o.updateWorldMatrix(true, false);
      rel.multiplyMatrices(inv, o.matrixWorld);
      const pa = o.geometry.getAttribute('position');
      for (let k = 0; k < pa.count; k++) {
        v.fromBufferAttribute(pa, k).applyMatrix4(rel);
        const r = Math.hypot(v.y, v.z);
        pts.push([+v.x.toFixed(4), +r.toFixed(4)]);
        if (r > R) R = r;
      }
    });
    // dedupe
    const seen = new Set();
    const uniq = [];
    for (const p of pts) { const key = p[0] + '|' + p[1]; if (!seen.has(key)) { seen.add(key); uniq.push(p); } }
    wheels.push({ g, R, hull: hull2d(uniq), rawPts: pts.length, hullPts: 0 });
  }
  // hull sizes
  for (const w of wheels) w.hullPts = w.hull.length;

  // body (shell) AABB in body space, excluding the wheels
  MJ.truck.root.traverse((o) => {
    if (!o.isMesh) return;
    let p = o;
    while (p && p !== MJ.truck.root) {
      if (p.name && p.name.indexOf('wheel-') === 0) return;    // skip wheels
      p = p.parent;
    }
    o.updateWorldMatrix(true, false);
    rel.multiplyMatrices(rootInv, o.matrixWorld);
    const pa = o.geometry.getAttribute('position');
    for (let k = 0; k < pa.count; k++) {
      v.fromBufferAttribute(pa, k).applyMatrix4(rel);
      for (const c of [0, 1, 2]) {
        const val = c === 0 ? v.x : c === 1 ? v.y : v.z;
        if (val < boxMin[c]) boxMin[c] = val;
        if (val > boxMax[c]) boxMax[c] = val;
      }
    }
  });
  const bodyCorners = [];
  for (const x of [boxMin[0], boxMax[0]]) for (const y of [boxMin[1], boxMax[1]]) for (const z of [boxMin[2], boxMax[2]]) bodyCorners.push([x, y, z]);

  const tmpQ = new T.Quaternion(), tmpAx = new T.Vector3();
  const tmpHub = new T.Vector3(), physHub = new T.Vector3(), tmpBP = new T.Vector3(), tmpBQ = new T.Quaternion();
  const tmpV = new T.Vector3();

  /** Exact lowest rendered point of wheel i, plus the visible surface under the hub. */
  function wheelProbe(i, wantContact) {
    // RENDERED hub: what the player actually sees (root transform, guard lift included) + the
    // hub's local transform as updateWheels wrote it. NOT truck.wheelWorlds, which is computed
    // before the guard runs and is therefore stale by the lift.
    const hub = tmpHub.copy(wheels[i].g.position).applyQuaternion(MJ.truck.root.quaternion).add(MJ.truck.root.position);
    // and the physics hub, straight off the body (for the before/after comparison)
    const bodyQ = MJ.truck.body.GetRotation(), bodyP = MJ.truck.body.GetPosition();
    tmpBQ.set(bodyQ.GetX(), bodyQ.GetY(), bodyQ.GetZ(), bodyQ.GetW());
    physHub.copy(wheels[i].g.position).applyQuaternion(tmpBQ).add(tmpBP.set(bodyP.GetX(), bodyP.GetY(), bodyP.GetZ()));
    const g = wheels[i].g;
    tmpQ.copy(MJ.truck.root.quaternion).multiply(g.quaternion);
    tmpAx.set(1, 0, 0).applyQuaternion(tmpQ);
    const ay = tmpAx.y;
    const perp = Math.sqrt(Math.max(0, 1 - ay * ay));
    let best = 1e9;
    const H = wheels[i].hull;
    for (let k = 0; k < H.length; k++) {
      const s = H[k][0] * ay - H[k][1] * perp;      // min over the profile of (x*ay - r*perp)
      if (s < best) best = s;
    }
    const bottom = hub.y + best;
    const surfV = cellY(pos, hub.x, hub.z);
    const out = {
      hub, ay, perp, bottom, surfV, surfB: cellY(base, hub.x, hub.z), penV: surfV - bottom,
      contact: false, suspM: 0, hardPoint: false, cp: null, cpSurfV: NaN,
    };
    if (wantContact) {
      const w = MJ.truck.constraint.GetWheel(i);
      out.contact = !!w.HasContact();
      out.suspM = w.GetSuspensionLength();
      out.hardPoint = out.contact && !!w.HasHitHardPoint();
      if (out.contact) {
        const cp = w.GetContactPosition();
        out.cp = [cp.GetX(), cp.GetY(), cp.GetZ()];
        out.cpSurfV = cellY(pos, out.cp[0], out.cp[2]);
      }
    }
    return out;
  }

  /** Lowest rendered point of the shell (AABB corners) vs the visible surface there. */
  function bodyProbe() {
    const q = MJ.truck.root.quaternion, p = MJ.truck.root.position;
    let worst = -9, at = null;
    for (const c of bodyCorners) {
      tmpV.set(c[0], c[1], c[2]).applyQuaternion(q).add(p);
      const d = cellY(pos, tmpV.x, tmpV.z) - tmpV.y;
      if (d > worst) { worst = d; at = [+tmpV.x.toFixed(2), +tmpV.y.toFixed(3), +tmpV.z.toFixed(2)]; }
    }
    return { pen: worst, at };
  }

  function bodyUpY() {
    const q = MJ.truck.root.quaternion;
    return 1 - 2 * (q.x * q.x + q.z * q.z);
  }

  const W = window.__WG = {
    cols, rows, NX, NZ, ox, oz, cellX, cellZ, count, base, pos, idx,
    wheelR: wheels.map((w) => w.R), wheels, bodyCorners, boxMin, boxMax,
    cellY, visY: (x, z) => cellY(pos, x, z), baseY: (x, z) => cellY(base, x, z),
    wheelProbe, bodyProbe, bodyUpY,
  };

  // ------------------------------------------------ measurement runner ----
  const DT = 1 / 120;

  function inputAt(cfg, t) {
    const pat = cfg.pattern || 'slalom';
    const fwd = cfg.forward == null ? 1 : cfg.forward;
    if (pat === 'straight') return { forward: fwd, right: 0, brake: 0, handbrake: 0 };
    if (pat === 'stop') return { forward: 0, right: 0, brake: 1, handbrake: 1 };
    if (pat === 'circle') return { forward: fwd, right: 1, brake: 0, handbrake: 0 };
    if (pat === 'reverse') return { forward: -fwd, right: 0, brake: 0, handbrake: 0 };
    const s = Math.sin(t * (cfg.hz || 0.42) * Math.PI * 2);
    return { forward: fwd, right: s > 0 ? 1 : -1, brake: 0, handbrake: 0 };
  }

  const newWheelAcc = () => ({
    maxPen: -1, maxStep: -1, maxAt: null, sumPen: 0,
    anySteps: 0, gt2: 0, gt5: 0, gt10: 0, gt25: 0,
    contact: 0, hardPoint: 0, grounded: 0, noContact: 0, bottomed: 0,
    cpOff: 0, cpOffMax: -9, cpOffSum: 0,
    colVsVisMax: -9, colVsVisMin: 9, colVsVisSum: 0, colN: 0,
  });

  window.__WRUN = function (cfg) {
    cfg = cfg || {};
    const eps = cfg.eps == null ? 0.0005 : cfg.eps;
    const acc = {
      cfg: { pattern: cfg.pattern || 'slalom', steps: cfg.steps || 7200, eps, autoReset: !!cfg.autoReset },
      steps: 0, anySteps: 0, penSteps: 0, worstPen: -1, worst: null,
      hist: new Array(14).fill(0),
      wheels: [0, 1, 2, 3].map(newWheelAcc),
      body: { maxPen: -1, steps: 0, gt2: 0, gt5: 0, gt10: 0, worst: null },
      resets: 0, rolledSteps: 0, uprightSteps: 0,
      air: 0,
      guard: { frames: 0, activeFrames: 0, wheelFrames: 0, shellFrames: 0, maxLift: 0, maxDlift: 0, maxDv: 0, sumLift: 0, liftAt: null },
      trace: [], events: [],
    };
    const steps = cfg.steps || 7200;
    const t0 = performance.now();
    const g0 = MJ.wheelGuard ? { ...MJ.wheelGuard.stats, wheelMax: MJ.wheelGuard.stats.wheelMax.slice() } : null;
    let prevLift = MJ.wheelGuard ? MJ.wheelGuard.lift : 0;
    for (let s = 0; s < steps; s++) {
      const t = s * DT;
      MJ.stepSim(1, inputAt(cfg, t));
      acc.steps++;
      if (MJ.wheelGuard) {
        const L = MJ.wheelGuard.lift;
        const d = L - prevLift;
        acc.guard.sumLift += L;
        if (Math.abs(d) > acc.guard.maxDlift) { acc.guard.maxDlift = Math.abs(d); acc.guard.maxDv = Math.abs(d) / DT; acc.guard.liftAt = { step: s, lift: +L.toFixed(4), dl: +d.toFixed(4) }; }
        prevLift = L;
      }
      const upY = bodyUpY();
      const upright = upY > 0.6;
      if (upright) acc.uprightSteps++; else acc.rolledSteps++;
      const wantContact = cfg.contact !== false;
      let any = false;
      for (let i = 0; i < 4; i++) {
        const p = wheelProbe(i, wantContact);
        const w = acc.wheels[i];
        const pen = p.penV;
        if (pen > w.maxPen) { w.maxPen = pen; w.maxStep = s; w.maxAt = [+p.hub.x.toFixed(2), +p.hub.y.toFixed(2), +p.hub.z.toFixed(2), +upY.toFixed(2)]; }
        w.sumPen += pen;
        if (pen > eps) {
          any = true;
          acc.penSteps++;
          w.anySteps++;
          if (pen > 0.002) w.gt2++;
          if (pen > 0.005) w.gt5++;
          if (pen > 0.010) w.gt10++;
          if (pen > 0.025) w.gt25++;
          if (!p.contact) w.noContact++;
          else if (p.hardPoint) w.bottomed++;
          else w.grounded++;
          if (p.cp) {
            const off = Math.hypot(p.cp[0] - p.hub.x, p.cp[2] - p.hub.z);
            w.cpOffSum += off; w.cpOff++;
            if (off > w.cpOffMax) w.cpOffMax = off;
          }
          const b = Math.min(acc.hist.length - 1, Math.floor(pen / 0.002));
          acc.hist[b]++;
          if (pen > acc.worstPen) {
            acc.worstPen = pen;
            acc.worst = {
              step: s, t: +t.toFixed(3), wheel: i, penMm: +(pen * 1000).toFixed(2),
              hub: [+p.hub.x.toFixed(2), +p.hub.y.toFixed(2), +p.hub.z.toFixed(2)],
              bottomY: +p.bottom.toFixed(4), surfV: +p.surfV.toFixed(4), surfB: +p.surfB.toFixed(4),
              rutMm: +((p.surfV - p.surfB) * 1000).toFixed(2), axleY: +p.ay.toFixed(3), upY: +upY.toFixed(2),
              contact: p.contact, hardPoint: p.hardPoint, suspIn: +(p.suspM / 0.0254).toFixed(2),
              cp: p.cp ? p.cp.map((z) => +z.toFixed(3)) : null,
              cpSurfV: p.cpSurfV === p.cpSurfV ? +p.cpSurfV.toFixed(4) : null,
              colVsVisMm: p.cpSurfV === p.cpSurfV ? +((p.cpSurfV - p.surfV) * 1000).toFixed(2) : null,
              mph: +MJ.truck.telemetry().speedMph.toFixed(1),
              vy: +MJ.truck.body.GetLinearVelocity().GetY().toFixed(2),
            };
          }
          if (cfg.events && acc.events.length < cfg.events) {
            acc.events.push({
              step: s, wheel: i, penMm: +(pen * 1000).toFixed(1), upY: +upY.toFixed(2),
              contact: p.contact, hard: p.hardPoint, suspIn: +(p.suspM / 0.0254).toFixed(1),
              rutMm: +((p.surfV - p.surfB) * 1000).toFixed(1),
              colVsVisMm: p.cpSurfV === p.cpSurfV ? +((p.cpSurfV - p.surfV) * 1000).toFixed(1) : null,
              mph: +MJ.truck.telemetry().speedMph.toFixed(1),
            });
          }
        }
        if (p.contact) {
          w.contact++;
          if (p.hardPoint) w.hardPoint++;
          if (p.cpSurfV === p.cpSurfV) {
            const d = p.cp[1] - p.cpSurfV;         // collider contact height - visible surface
            w.colVsVisSum += d; w.colN++;
            if (d > w.colVsVisMax) w.colVsVisMax = d;
            if (d < w.colVsVisMin) w.colVsVisMin = d;
          }
        } else if (upright) acc.air++;
      }
      if (any) acc.anySteps++;
      // body/shell probe
      const b = bodyProbe();
      acc.body.steps++;
      if (b.pen > acc.body.maxPen) { acc.body.maxPen = b.pen; acc.body.worst = { step: s, penMm: +(b.pen * 1000).toFixed(2), at: b.at, upY: +upY.toFixed(2) }; }
      if (b.pen > 0.002) acc.body.gt2++;
      if (b.pen > 0.005) acc.body.gt5++;
      if (b.pen > 0.010) acc.body.gt10++;
      if (cfg.traceEvery && s % cfg.traceEvery === 0) {
        const st = MJ.state();
        acc.trace.push([+t.toFixed(2), +st.pos.x.toFixed(2), +st.pos.y.toFixed(2), +st.pos.z.toFixed(2), +st.speedMph.toFixed(1), st.contact.filter(Boolean).length, +upY.toFixed(2)]);
      }
      // recover from a rollover so the 60 s keeps sampling real driving
      if (cfg.autoReset && upY < 0.6 && cfg.recover) {
        acc.resets++;
        MJ.reset();
        MJ.stepSim(45, { forward: 0, brake: 1, handbrake: 1 });
      }
    }
    acc.ms = Math.round(performance.now() - t0);
    for (const w of acc.wheels) {
      w.maxPenMm = +(w.maxPen * 1000).toFixed(3);
      w.meanPenMm = +(w.sumPen / acc.steps * 1000).toFixed(4);
      w.penFrac = +(w.anySteps / acc.steps).toFixed(4);
      w.cpOffMean = w.cpOff ? +(w.cpOffSum / w.cpOff).toFixed(3) : null;
      w.colVsVisMeanMm = w.colN ? +(w.colVsVisSum / w.colN * 1000).toFixed(2) : null;
      w.colVsVisMaxMm = +(w.colVsVisMax * 1000).toFixed(2);
      w.colVsVisMinMm = +(w.colVsVisMin * 1000).toFixed(2);
      delete w.sumPen; delete w.cpOffSum; delete w.colVsVisSum;
    }
    acc.body.maxPenMm = +(acc.body.maxPen * 1000).toFixed(2);
    acc.anyFrac = +(acc.anySteps / acc.steps).toFixed(4);
    acc.worstPenMm = +(acc.worstPen * 1000).toFixed(2);
    if (MJ.wheelGuard && g0) {
      const g = MJ.wheelGuard.stats;
      acc.guard.frames = g.frames - g0.frames;
      acc.guard.activeFrames = g.activeFrames - g0.activeFrames;
      acc.guard.wheelFrames = g.wheelFrames - g0.wheelFrames;
      acc.guard.shellFrames = g.shellFrames - g0.shellFrames;
      acc.guard.maxLift = +Math.max(0, g.maxLift).toFixed(4);
      acc.guard.meanLift = +(acc.guard.sumLift / acc.steps).toFixed(5);
      acc.guard.wheelMaxMm = g.wheelMax.map((v) => +(v * 1000).toFixed(2));
      acc.guard.shellMaxMm = +(g.shellMax * 1000).toFixed(2);
      acc.guard.maxDliftMm = +(acc.guard.maxDlift * 1000).toFixed(2);
      acc.guard.maxDv = +acc.guard.maxDv.toFixed(3);
      acc.guard.wheelMaxAt = g.wheelMaxAt.map((z) => +z.toFixed(2));
      acc.guard.shellMaxAt = g.shellMaxAt.map((z) => +z.toFixed(2));
    }
    return acc;
  };
  return { ok: true, wheelR: W.wheelR, hull: wheels.map((w) => [w.hullPts, w.rawPts]), bodyBox: { min: boxMin.map((z) => +z.toFixed(3)), max: boxMax.map((z) => +z.toFixed(3)) } };
})()
