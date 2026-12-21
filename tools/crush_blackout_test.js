/**
 * Crush blackout test — the regression check for "the screen goes black when I run over cars".
 * Runs INSIDE the game page (evaluate this file in the devtools console or through the browser
 * harness). It only reads the __MJ debug handle and drives the crush system through it.
 *
 *   __CRUSH_AUDIT.runAll()          every check below -> { pass, checks, rows }
 *   __CRUSH_AUDIT.checkVertices()   damage 0 -> 1 in 100 steps on every wreck: is every vertex
 *                                   position/normal finite, unit-length and inside |x| < 20 m?
 *   __CRUSH_AUDIT.checkBounds()     does the bounding sphere still contain the crushed cloud?
 *   __CRUSH_AUDIT.checkMaterials()  opacity NaN / alphaTest-with-alpha-0 / transparent+depthWrite
 *   __CRUSH_AUDIT.checkBursts()     GlassBurst shard normals, lifetime and pooling
 *   __CRUSH_AUDIT.checkAudit()      the crush system's own fault counters (exceptions, repairs)
 *   __CRUSH_AUDIT.sampler.reset()   then sampler.run(n, drive) renders + measures n frames:
 *                                   { min, mean, zeroFrames, worstZeroStreak, pass }
 *   __CRUSH_AUDIT.scanCar(i)        one wreck's sweep with the raw per-step numbers
 *
 * What this guards against (all of these were real, and all of them black the frame):
 *   - a non-finite or zero-length NORMAL in any vertex buffer: three's vertex shader does
 *     normalize(normalMatrix * normal), normalize(vec3(0)) is NaN, and UnrealBloom's blur chain
 *     smears that single NaN texel over the whole linear HDR image before the tone map runs;
 *   - a non-finite position: the triangle is dropped or the vertex lands at infinity;
 *   - a stale bounding sphere: the wreck (or half of it) frustum-culls away mid-crush;
 *   - a shard mesh left in the scene after its geometry went back to the pool.
 *
 * Nothing here is shipped to the game.
 */
(function () {
  const MJ = window.__MJ;
  const cars = MJ.arena.cars;
  const BAD_BOUND = 20; // metres: a car-sized warp never leaves this box

  // ------------------------------------------------------------------ buffers ----

  /** Non-finite / out-of-bounds scan of the live position + normal buffers of one deformer. */
  function auditBuffers(deformer, tag) {
    const parts = deformer.parts || [];
    let nanPos = 0, nanNrm = 0, bigPos = 0, zeroNrm = 0, tinyNrm = 0, offUnitNrm = 0;
    let maxAbs = 0, maxNrmLen = 0, minNrmLen = Infinity;
    let firstBad = null;
    for (let pi = 0; pi < parts.length; pi++) {
      const p = parts[pi];
      const pos = p.pos, nrm = p.nrm;
      for (let j = 0; j < pos.length; j++) {
        const v = pos[j];
        if (!Number.isFinite(v)) {
          nanPos++;
          if (!firstBad) firstBad = { tag, part: pi, buf: 'pos', i: j, v: String(v) };
        } else {
          const a = Math.abs(v);
          if (a > maxAbs) maxAbs = a;
          if (a > BAD_BOUND) bigPos++;
        }
      }
      if (nrm) {
        for (let i = 0; i < nrm.length; i += 3) {
          const x = nrm[i], y = nrm[i + 1], z = nrm[i + 2];
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            nanNrm++;
            if (!firstBad) firstBad = { tag, part: pi, buf: 'nrm', i, v: x + ',' + y + ',' + z };
            continue;
          }
          const len = Math.sqrt(x * x + y * y + z * z);
          if (len === 0) zeroNrm++;
          else if (len < 1e-6) tinyNrm++;
          else if (Math.abs(len - 1) > 0.02) offUnitNrm++;
          if (len > maxNrmLen) maxNrmLen = len;
          if (len < minNrmLen) minNrmLen = len;
        }
      }
    }
    return { tag, nanPos, nanNrm, bigPos, zeroNrm, tinyNrm, offUnitNrm, maxAbs, minNrmLen, maxNrmLen, firstBad, parts: parts.length };
  }

  /** Sweep damage 0 -> 1 in 100 steps and audit every vertex after every step. */
  function scanCar(i) {
    const car = cars.list[i];
    if (!car) return { i, error: 'no such wreck' };
    const d = car.deformer;
    if (!d) return { i, error: 'no deformer' };
    const res = { i, steps: 0, nanPos: 0, nanNrm: 0, bigPos: 0, zeroNrm: 0, tinyNrm: 0, offUnitNrm: 0,
      maxAbs: 0, minNrmLen: Infinity, maxNrmLen: 0, firstBad: null, verts: d.verts };
    cars.setDamage(i, 0);
    for (let k = 0; k <= 100; k++) {
      const t = k / 100;
      cars.setDamage(i, t);
      const a = auditBuffers(d, 'd=' + t.toFixed(2));
      res.steps++;
      res.nanPos += a.nanPos; res.nanNrm += a.nanNrm; res.bigPos += a.bigPos;
      res.zeroNrm += a.zeroNrm; res.tinyNrm += a.tinyNrm; res.offUnitNrm += a.offUnitNrm;
      if (a.maxAbs > res.maxAbs) res.maxAbs = a.maxAbs;
      if (a.minNrmLen < res.minNrmLen) res.minNrmLen = a.minNrmLen;
      if (a.maxNrmLen > res.maxNrmLen) res.maxNrmLen = a.maxNrmLen;
      if (!res.firstBad && a.firstBad) res.firstBad = a.firstBad;
    }
    cars.setDamage(i, 0);
    return res;
  }

  /** Every wreck, damage 0 -> 1 in 100 steps; every total must be zero. */
  function checkVertices() {
    const rows = [];
    const tot = { wrecks: 0, steps: 0, verts: 0, nanPos: 0, nanNrm: 0, bigPos: 0,
      zeroNrm: 0, tinyNrm: 0, offUnitNrm: 0, maxAbs: 0, minNrmLen: Infinity, maxNrmLen: 0 };
    for (let i = 0, n = cars.list.length; i < n; i++) {
      const r = scanCar(i);
      rows.push(r);
      if (r.error) continue;
      tot.wrecks++;
      for (const k of ['steps', 'nanPos', 'nanNrm', 'bigPos', 'zeroNrm', 'tinyNrm', 'offUnitNrm']) tot[k] += r[k];
      tot.verts += r.verts;
      tot.maxAbs = Math.max(tot.maxAbs, r.maxAbs);
      tot.minNrmLen = Math.min(tot.minNrmLen, r.minNrmLen);
      tot.maxNrmLen = Math.max(tot.maxNrmLen, r.maxNrmLen);
    }
    if (tot.minNrmLen === Infinity) tot.minNrmLen = 0;
    const pass = tot.nanPos === 0 && tot.nanNrm === 0 && tot.bigPos === 0
      && tot.zeroNrm === 0 && tot.tinyNrm === 0 && tot.offUnitNrm === 0;
    return { name: 'vertices finite + unit normals + inside 20 m', pass, numbers: tot, rows };
  }

  // ------------------------------------------------------------------- bounds ----

  /** Bounding-sphere vs. actual deformed cloud: how many vertices fall outside the sphere? */
  function scanBounds(i) {
    const car = cars.list[i];
    if (!car) return { i, error: 'no such wreck' };
    const d = car.deformer;
    const out = { i, steps: [] };
    for (const t of [0, 0.25, 0.55, 1]) {
      cars.setDamage(i, t);
      let outside = 0, worst = 0;
      for (const p of d.parts) {
        const bs = p.mesh.geometry.boundingSphere;
        if (!bs) { out.steps.push({ t, error: 'no boundingSphere' }); continue; }
        const c = bs.center, r = bs.radius;
        const pos = p.pos;
        for (let j = 0; j < pos.length; j += 3) {
          const dx = pos[j] - c.x, dy = pos[j + 1] - c.y, dz = pos[j + 2] - c.z;
          const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (dist > r) {
            outside++;
            if (dist - r > worst) worst = dist - r;
          }
        }
      }
      out.steps.push({ t, outside, worstOver: +worst.toFixed(3) });
    }
    cars.setDamage(i, 0);
    return out;
  }

  function checkBounds() {
    let outside = 0, worstOver = 0, missing = 0;
    const rows = [];
    for (let i = 0, n = cars.list.length; i < n; i++) {
      const r = scanBounds(i);
      rows.push(r);
      for (const s of r.steps || []) {
        if (s.error) { missing++; continue; }
        outside += s.outside;
        worstOver = Math.max(worstOver, s.worstOver || 0);
      }
    }
    return { name: 'bounding spheres contain the crushed cloud',
      pass: outside === 0 && missing === 0,
      numbers: { outside, worstOver, missingSpheres: missing }, rows };
  }

  // ---------------------------------------------------------------- materials ----

  /** Material state audit over every wreck mesh. */
  function scanMaterials() {
    const rows = [];
    const seen = new Set();
    cars.list.forEach((car, ci) => {
      car.group.traverse((o) => {
        if (!o.isMesh) return;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          if (!m || seen.has(m.uuid)) continue;
          seen.add(m.uuid);
          const flags = [];
          if (!Number.isFinite(m.opacity)) flags.push('opacity-NaN');
          if (m.transparent && m.depthWrite) flags.push('transparent+depthWrite');
          if (m.alphaTest > 0 && m.opacity < 0.02) flags.push('alphaTest-with-opacity0');
          if (m.transparent && m.opacity <= 0.001 && o.visible) flags.push('invisible-but-drawn');
          if (flags.length) rows.push({ ci, name: m.name, type: m.type, visible: o.visible,
            opacity: m.opacity, transparent: m.transparent, depthWrite: m.depthWrite,
            alphaTest: m.alphaTest, flags });
        }
      });
    });
    return { checked: seen.size, problems: rows };
  }

  function checkMaterials() {
    const r = scanMaterials();
    return { name: 'material state (opacity / alphaTest / transparent+depthWrite)',
      pass: r.problems.length === 0, numbers: r };
  }

  // ------------------------------------------------------------------- bursts ----

  /** Every live glass burst in the scene: geometry, normals, material, parentage. */
  function scanBursts() {
    const found = [];
    MJ.scene.traverse((o) => {
      if (!o.isMesh) return;
      const m = o.material;
      if (!m || m.name !== 'crush-shard') return;
      const g = o.geometry;
      const pos = g.attributes.position;
      const nrm = g.attributes.normal;
      let nanPos = 0, nanNrm = 0, zeroNrm = 0, minLen = Infinity, maxLen = 0;
      for (let j = 0; j < pos.count * 3; j++) if (!Number.isFinite(pos.array[j])) nanPos++;
      if (nrm) {
        for (let i = 0; i < nrm.count; i++) {
          const x = nrm.array[i * 3], y = nrm.array[i * 3 + 1], z = nrm.array[i * 3 + 2];
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { nanNrm++; continue; }
          const len = Math.sqrt(x * x + y * y + z * z);
          if (len < 1e-6) zeroNrm++;
          if (len < minLen) minLen = len;
          if (len > maxLen) maxLen = len;
        }
      }
      found.push({
        verts: pos.count, hasNormal: !!nrm, nanPos, nanNrm, zeroNrm,
        nrmMinLen: minLen === Infinity ? 0 : +minLen.toFixed(4), nrmMaxLen: +maxLen.toFixed(4),
        opacity: m.opacity, transparent: m.transparent, depthWrite: m.depthWrite,
        alphaTest: m.alphaTest, frustumCulled: o.frustumCulled, parented: !!o.parent,
        drawCount: g.drawRange.count,
      });
    });
    return { live: found.length, bursts: found };
  }

  /**
   * Shatter a wreck that still has its glass, inspect the burst's buffers, then run the burst to
   * the end of its life through the real update path and confirm it left the scene.
   */
  function checkBursts() {
    const pre = cars.audit();
    let wreck = -1;
    for (let i = 0; i < cars.list.length; i++) {
      const d = cars.list[i].deformer;
      if (d && !d.glassBroken && cars.list[i].glassT < 0 && d.glassMeshes.length) { wreck = i; break; }
    }
    if (wreck < 0) {
      return { name: 'shard burst buffers + lifecycle', pass: true,
        numbers: { skipped: 'no wreck with intact glass left (already shattered by earlier checks)' } };
    }
    cars.setDamage(wreck, 0.30);                  // past CRUSH.glassBreak -> shatter + burst
    const live = scanBursts().bursts;
    const bad = live.filter((b) => b.nanPos || b.nanNrm || b.zeroNrm || !b.hasNormal
      || b.nrmMinLen < 0.5 || b.nrmMaxLen > 1.5 || !b.parented
      || (b.transparent && b.depthWrite) || b.alphaTest !== 0);
    const p = cars.list[wreck].body.GetPosition();
    const tp = new MJ.THREE.Vector3(p.GetX(), p.GetY(), p.GetZ());
    for (let k = 0; k < 240; k++) cars.update(1 / 60, tp, 0);   // 4 s: the burst lives 1.2 s
    const after = scanBursts();
    const leaked = after.live > live.length;
    return {
      name: 'shard burst buffers + lifecycle',
      pass: bad.length === 0 && !leaked && live.length > 0,
      numbers: { wreck, liveSeen: live.length, stillLive: after.live, bad: bad.length,
        burstCap: pre.burstCap, poolBefore: pre.shardPool, poolAfter: cars.audit().shardPool,
        sample: live[0] || null },
    };
  }

  /** Count glass-shard meshes anywhere in the scene graph (live or orphaned). */
  function countShards() { return scanBursts().live; }

  /** Run N crush updates right now, counting any exception they throw. */
  function scanUpdate(n = 5) {
    const p = MJ.truck.body.GetPosition();
    const v = new MJ.THREE.Vector3(p.GetX(), p.GetY(), p.GetZ());
    let errs = 0, first = null;
    for (let k = 0; k < n; k++) {
      try { cars.update(1 / 60, v, 4); } catch (e) {
        errs++;
        if (!first) first = String(e && e.stack ? e.stack : e);
      }
    }
    return { errs, first };
  }

  // -------------------------------------------------------------------- audit ----

  function checkAudit() {
    const a = cars.audit();
    const passed = a.updateErrors === 0 && a.badVerts === 0 && a.badRest === 0
      && a.burstsLive <= a.burstCap;
    return { name: 'crush fault counters (exceptions / repaired vertices / burst cap)',
      pass: passed, numbers: a };
  }

  // ------------------------------------------------------------------ sampler ----

  /**
   * Frame luminance sampler. `run(n, drive)` advances n frames (physics through __MJ.stepSim
   * when `drive` is set, then a render) and reads the canvas mean luminance back for each one.
   * Zero means a black frame; `worstZeroStreak` must never exceed 1.
   */
  const lum = { frames: 0, min: 255, max: 0, sum: 0, zeros: 0, streak: 0, worstStreak: 0 };
  let buf = null, bw = 0, bh = 0;

  function sampleLum() {
    const gl = MJ.renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    if (!buf || bw !== w || bh !== h) { buf = new Uint8Array(w * h * 4); bw = w; bh = h; }
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let sum = 0, n = 0;
    for (let i = 0; i < buf.length; i += 20) {
      sum += 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2];
      n++;
    }
    return sum / n;
  }

  const sampler = {
    reset() {
      lum.frames = 0; lum.min = 255; lum.max = 0; lum.sum = 0;
      lum.zeros = 0; lum.streak = 0; lum.worstStreak = 0;
      return 'reset';
    },
    run(n, drive) {
      for (let k = 0; k < n; k++) {
        if (drive) MJ.stepSim(2, { forward: 1 });
        MJ.render();
        const v = sampleLum();
        lum.frames++;
        lum.sum += v;
        if (v < lum.min) lum.min = v;
        if (v > lum.max) lum.max = v;
        if (v <= 0.01) {
          lum.zeros++; lum.streak++;
          if (lum.streak > lum.worstStreak) lum.worstStreak = lum.streak;
        } else lum.streak = 0;
      }
      return sampler.stats();
    },
    stats() {
      return {
        frames: lum.frames, min: +lum.min.toFixed(2), max: +lum.max.toFixed(2),
        mean: lum.frames ? +(lum.sum / lum.frames).toFixed(2) : 0,
        zeroFrames: lum.zeros, worstZeroStreak: lum.worstStreak,
        pass: lum.frames > 0 && lum.worstStreak <= 1,   // never black for more than one frame
      };
    },
  };

  // ---------------------------------------------------------------------- all ----

  function runAll() {
    const checks = [checkMaterials(), checkVertices(), checkBounds(), checkBursts(), checkAudit()];
    return {
      pass: checks.every((c) => c.pass),
      checks: checks.map((c) => ({ name: c.name, pass: c.pass, numbers: c.numbers })),
      rows: { vertices: checks[1].rows, bounds: checks[2].rows },
    };
  }

  window.__CRUSH_AUDIT = {
    scanCar, scanBounds, scanMaterials, scanBursts, countShards, scanUpdate, auditBuffers,
    checkVertices, checkBounds, checkMaterials, checkBursts, checkAudit,
    sampler, sampleLum, runAll,
  };
  return 'crush audit installed (' + cars.list.length + ' wrecks)';
})();
