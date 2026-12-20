import * as THREE from 'three';

/**
 * Progressive crush damage for wreck models.
 *
 * A wreck is not shrunk as a whole: its vertex data is rewritten in place by a piecewise-affine
 * warp so the car folds up the way real iron does under a 5 t Monster Jam truck —
 *
 *   roof caves in onto the seats   (ROOF band, starts collapsing first)
 *   greenhouse pillars splay out   (GREEN band)
 *   beltline / deck folds down     (MID band)
 *   sills and quarters bulge out   (LOWER band)
 *   floor pan squashes             (UNDER band)
 *   hood + trunk panels tent up    (per-panel fold weight, hinged at the cowl / rear glass)
 *   front + rear ends accordion    (z shortening outside the cabin)
 *   wheels splay outward / flatten (lower corners, sheared about the contact patch)
 *
 * The warp is a pure function of (rest position, damage), so any damage value can be re-applied
 * and the result is deterministic — which is what makes the damage -> height curve testable.
 *
 * Everything stays ONE geometry per mesh (no extra draw calls, no chunks, no vertex splitting),
 * and the work is done on a vertex budget per call: `step(budget)` writes at most `budget`
 * vertices and resumes on the next call, so a 72k-vertex model can never blow a frame — the wreck
 * just finishes catching up a couple of frames later.
 */

// ---------------------------------------------------------------- tuning ----
export const CRUSH = {
  /** Rest-height bands, as a fraction of the car's height: under, lower, mid, green, roof. */
  bounds: [0, 0.14, 0.50, 0.68, 0.86, 1.0] as readonly number[],
  /** Where those band boundaries end up when the wreck is fully crushed (same units). */
  crushed: [0, 0.09, 0.185, 0.25, 0.295, 0.33] as readonly number[],
  /** [start, end] damage for each band's collapse ramp, bottom band first. */
  ramp: [[0.30, 1.00], [0.18, 0.98], [0.12, 0.92], [0.06, 0.90], [0.00, 0.80]] as readonly number[][],
  /** Hood / trunk panel fold-up: lift at full damage (fraction of height) and its ramp. */
  foldLift: 0.24,
  foldRamp: [0.08, 0.95] as readonly number[],
  /** How much of the front / rear overhang is accordioned away at full damage. */
  frontShorten: 0.30,
  rearShorten: 0.22,
  shortenRamp: [0.06, 0.95] as readonly number[],
  /** Side bulge at full damage (fraction of half width), peaking at mid height. */
  sideBulge: 0.13,
  bulgeRamp: [0.10, 0.95] as readonly number[],
  /** Wheel splay at full damage (radians of outward shear about the contact patch). */
  wheelLean: 0.46,
  leanRamp: [0.14, 0.90] as readonly number[],
  /** Wheels keep this much of their height instead of collapsing with the body around them. */
  wheelKeep: 0.6,
  /** How far the wheels are shoved outboard at full damage, fraction of the car width. */
  wheelPush: 0.07,
  /** Damage at which the glass lets go. */
  glassBreak: 0.26,
  /** Dent amplitude: how far the noise may move a collapsed panel's resting height, × height. */
  dent: 0.075,
} as const;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (t: number): number => t * t * (3 - 2 * t);
/** Eased 0..1 ramp of `d` over [a, b]. */
const rampAt = (d: number, a: number, b: number): number => smooth(clamp01((d - a) / (b - a)));

/** Number of rest-height bands (under, lower, mid, green, roof). */
const NREGION = 5;

/**
 * Height (fraction of the car height) that a vertex resting at `yNorm` folds down to at damage
 * `d`. Continuous and monotone in both arguments, and exactly the warp the vertex loop applies
 * (with the per-vertex dent jitter set to 1), so the collider and the mesh agree.
 */
export function crushedHeight(yNorm: number, d: number): number {
  const B = CRUSH.bounds, Y = CRUSH.crushed, R = CRUSH.ramp;
  const y = Math.max(0, Math.min(1, yNorm));
  for (let r = NREGION - 1; r >= 0; r--) {
    const lo = B[r], hi = B[r + 1];
    if (y >= lo || r === 0) {
      const slope = (Y[r + 1] - Y[r]) / (hi - lo);
      const k = 1 - slope;
      const floorN = k > 1e-6 ? (Y[r] - slope * lo) / k : lo;
      const s = rampAt(d, R[r][0], R[r][1]);
      const yc = Math.min(y, hi);
      return yc + s * k * (floorN - yc);
    }
  }
  return y;
}

/** Panel lift at damage `d`, as a fraction of the car height. */
export function foldLiftAt(d: number): number {
  return CRUSH.foldLift * rampAt(d, CRUSH.foldRamp[0], CRUSH.foldRamp[1]);
}

/** Fraction of the car's rest height still standing at damage `d` (the roof line). */
export function heightFraction(d: number): number {
  return crushedHeight(1, d);
}

// ---------------------------------------------------------------- parts ----

interface Part {
  mesh: THREE.Mesh;
  posAttr: THREE.BufferAttribute;
  nrmAttr: THREE.BufferAttribute | null;
  pos: Float32Array;
  nrm: Float32Array | null;
  rest: Float32Array;
  restN: Float32Array | null;
  /** vec4 per vertex: dent noise (-0.5..0.5), fold weight, fold slope (1/m), wheel lean weight. */
  pv: Float32Array;
  glass: boolean;
  dead: boolean;
  verts: number;
  tris: number;
}

interface Job {
  part: Part;
  region: number;
  zone: number;          // 0 cabin, 1 front, 2 rear
  side: number;          // -1 / 0 / +1
  idx: Int32Array;
  // per-pass coefficients
  kB: number; floorY: number;
  xB: number;
  zF: number; zH: number;
  foldAmp: number;
  leanS: number; leanPivot: number;
  /** How far the dent noise may move the panel's resting height, metres. */
  noiseAmp: number;
  /** Wheel jobs: share of the collapse the tyres keep, and their outboard shove in metres. */
  wheelKeep: number; wheelPush: number;
}

const GLASS_RE = /glass|window|windscreen|windshield/i;

function isGlassMaterial(m: THREE.Material | undefined | null): boolean {
  if (!m) return false;
  if (GLASS_RE.test(m.name || '')) return true;
  const t = (m as any).transmission;
  return typeof t === 'number' && t > 0.05;
}

/** Smooth 0..1 noise over the car's own coordinates: broad dents plus crease-scale ripples. */
function dentNoise(x: number, y: number, z: number, h: number): number {
  const u = x / h, v = z / h;
  return 0.5 + 0.5 * (0.40 * Math.sin(2.3 * u + 1.7 * Math.sin(1.3 * v + 0.4) + 0.9 * y / h)
    + 0.22 * Math.sin(3.7 * v + 1.1)
    + 0.24 * Math.sin(8.3 * v + 2.1 * u + 0.7)
    + 0.14 * Math.sin(13.7 * v + 4.6 * u + 1.9));
}

export class CarCrusher {
  readonly parts: Part[] = [];
  /** Rest height of the model (metres, ground at 0). */
  readonly H: number;
  readonly L: number;
  readonly W: number;
  readonly verts: number;
  readonly tris: number;
  /** Cabin hinge z (front cowl / rear glass) in model space. */
  readonly hinges: { front: number; rear: number };
  /** Model-space centres of each glass mesh, for the shard burst. */
  readonly glassCentres: THREE.Vector3[] = [];

  private jobs: Job[] = [];
  private cur = 0;
  private off = 0;
  private active = false;
  private passD = -1;
  private target = 0;
  private glassParts: Part[] = [];
  /** Damage the vertex data currently holds. */
  appliedD = -1;
  glassBroken = false;
  /** Cost of the last step() call (ms), the vertices it wrote, and the pass count. */
  lastMs = 0;
  lastVerts = 0;
  passes = 0;

  constructor(ref: THREE.Object3D) {
    ref.updateMatrixWorld(true);
    const refInv = new THREE.Matrix4().copy(ref.matrixWorld).invert();
    const m = new THREE.Matrix4();
    const nm = new THREE.Matrix3();
    const v = new THREE.Vector3();
    const wn = new THREE.Vector3();
    const meshes: THREE.Mesh[] = [];
    ref.traverse((o: any) => {
      if (o.isMesh && o.geometry && o.geometry.attributes && o.geometry.attributes.position) meshes.push(o);
    });

    let verts = 0, tris = 0;
    for (const mesh of meshes) {
      // Every wreck needs its OWN geometry: three's clone() shares geometry and material between
      // clones, so two wrecks built from one model would otherwise fight over the same buffers
      // (and the second bake would warp data the first one already baked).
      mesh.geometry = mesh.geometry.clone();
      const geo = mesh.geometry as THREE.BufferGeometry;
      m.multiplyMatrices(refInv, mesh.matrixWorld);
      nm.getNormalMatrix(m);
      const pAttr = geo.attributes.position as THREE.BufferAttribute;
      const nAttr = (geo.attributes.normal as THREE.BufferAttribute) || null;
      const n = pAttr.count;
      // Bake into fresh non-interleaved float arrays: the warped data has to live in plain
      // position/normal buffers we can write to directly (GLTF interleaved accessors exist).
      const rest = new Float32Array(n * 3);
      const restN = nAttr ? new Float32Array(n * 3) : null;
      for (let i = 0; i < n; i++) {
        v.set(pAttr.getX(i), pAttr.getY(i), pAttr.getZ(i)).applyMatrix4(m);
        rest[i * 3] = v.x; rest[i * 3 + 1] = v.y; rest[i * 3 + 2] = v.z;
        if (restN && nAttr) {
          wn.set(nAttr.getX(i), nAttr.getY(i), nAttr.getZ(i)).applyMatrix3(nm);
          const len = wn.length() || 1;
          restN[i * 3] = wn.x / len; restN[i * 3 + 1] = wn.y / len; restN[i * 3 + 2] = wn.z / len;
        }
      }
      const pos = rest.slice();
      const nrm = restN ? restN.slice() : null;
      const posAttr = new THREE.BufferAttribute(pos, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('position', posAttr);
      let nrmAttr: THREE.BufferAttribute | null = null;
      if (nrm) {
        nrmAttr = new THREE.BufferAttribute(nrm, 3);
        nrmAttr.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute('normal', nrmAttr);
      }
      const index = geo.index;
      // The clone arrives with the SOURCE model's bounding volumes (loadCarModels ran
      // Box3.setFromObject over it), which no longer describe the baked geometry — a stale
      // sphere frustum-culls the wreck away as soon as the camera gets close. Recompute them.
      geo.boundingBox = null;
      geo.boundingSphere = null;
      geo.computeBoundingBox();
      geo.computeBoundingSphere();
      const part: Part = {
        mesh, posAttr, nrmAttr, pos, nrm, rest, restN,
        pv: new Float32Array(n * 4),
        glass: isGlassMaterial(mesh.material as THREE.Material),
        dead: false, verts: n, tris: index ? index.count / 3 : n / 3,
      };
      // Flatten this node: its geometry already lives in the reference frame, so identity is right.
      mesh.position.set(0, 0, 0); mesh.quaternion.identity(); mesh.scale.set(1, 1, 1);
      if (part.glass && part.mesh.material) {
        // own the glass material: shattering fades it, and the other wrecks built from the same
        // model (three clones share materials) must not fade with it
        part.mesh.material = (part.mesh.material as THREE.Material).clone();
      }
      this.parts.push(part);
      verts += n; tris += part.tris;
    }
    // ...and flatten whatever container nodes are left above the meshes
    ref.traverse((o: any) => {
      if (o !== ref && !o.isMesh) { o.position.set(0, 0, 0); o.quaternion.identity(); o.scale.set(1, 1, 1); }
    });

    // ---- global shape of the model, from the baked rest positions ----
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of this.parts) {
      const r = p.rest;
      for (let i = 0; i < r.length; i += 3) {
        const x = r[i], y = r[i + 1], z = r[i + 2];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
    }
    const H = Math.max(0.2, y1 - Math.min(0, y0));
    const L = Math.max(0.2, z1 - z0);
    const W = Math.max(0.2, x1 - x0);
    this.H = H; this.L = L; this.W = W;
    this.verts = verts; this.tris = tris;
    const halfW = W / 2, halfL = L / 2;

    // The tall middle of the model is the cabin: everything in front of it is the hood zone,
    // everything behind it the trunk zone.
    let cabZ0 = Infinity, cabZ1 = -Infinity;
    for (const p of this.parts) {
      const r = p.rest;
      for (let i = 0; i < r.length; i += 3) {
        if (r[i + 1] > 0.80 * H) {
          if (r[i + 2] < cabZ0) cabZ0 = r[i + 2];
          if (r[i + 2] > cabZ1) cabZ1 = r[i + 2];
        }
      }
    }
    if (!(cabZ1 > cabZ0)) { cabZ0 = -halfL * 0.3; cabZ1 = halfL * 0.3; }
    const cabPad = 0.02 * L;
    const zFront = cabZ1 + cabPad, zRear = cabZ0 - cabPad;
    const frontSpan = Math.max(0.05, z1 - zFront);
    const rearSpan = Math.max(0.05, zRear - z0);
    this.hinges = { front: zFront, rear: zRear };

    // ---- per-vertex warp parameters + deform buckets ----
    interface Bucket { part: Part; region: number; zone: number; side: number; list: number[] }
    const buckets = new Map<string, Bucket>();
    for (let pi = 0; pi < this.parts.length; pi++) {
      const p = this.parts[pi];
      const r = p.rest;
      const pv = p.pv;
      for (let i = 0; i < p.verts; i++) {
        const i3 = i * 3, i4 = i * 4;
        const x = r[i3], y = r[i3 + 1], z = r[i3 + 2];
        const yn = y / H;

        // dent noise: broad spatial sweep so a crushed panel is wavy, not perfectly flat
        const noise = dentNoise(x, y, z, H) - 0.5;      // -0.5 .. 0.5

        // hood / trunk panel fold: 0 at the hinge, peaking around 43 % of the panel, 0 at the tip
        let fold = 0, foldSlope = 0;
        const wy = clamp01((yn - 0.40) / 0.15);
        // only the panel itself lifts: a vertex whose rest normal points up (hood, trunk lid, fender
        // top) tents; the vertical faces of the grille / bumper stay down, so the nose does not curl
        // up off the ground
        const up = p.restN ? clamp01((p.restN[i3 + 1] - 0.15) / 0.5) : 1;
        if (wy > 0 && up > 0 && (z > zFront || z < zRear)) {
          const front = z > zFront;
          const span = front ? frontSpan : rearSpan;
          const t2 = (front ? (z - zFront) / frontSpan : (zRear - z) / rearSpan) * 1.15;
          if (t2 < 1) {
            const w = 4 * t2 * (1 - t2);
            const dw = 4 * (1 - 2 * t2) * 1.15;        // d(w)/dt
            fold = w * wy * up;
            foldSlope = (dw / span) * wy * up;
          }
        }

        // wheel splay weight: the four lower corners
        let lean = 0;
        if (yn < 0.34) {
          const wx = clamp01((Math.abs(x) - 0.52 * halfW) / (0.14 * halfW));
          const wz = clamp01((Math.abs(z) - 0.26 * halfL) / (0.12 * halfL));
          const wyy = clamp01((0.34 * H - y) / (0.12 * H));
          lean = wx * wz * wyy;
        }

        pv[i4] = noise; pv[i4 + 1] = fold; pv[i4 + 2] = foldSlope; pv[i4 + 3] = lean;

        let region = 0;
        for (let q = NREGION - 1; q >= 0; q--) {
          if (yn >= CRUSH.bounds[q]) { region = q; break; }
        }
        const zone = z > zFront ? 1 : (z < zRear ? 2 : 0);
        const side = lean > 0 ? (x < 0 ? -1 : 1) : 0;
        // the part index belongs in the key: a job writes into ONE mesh's buffers
        const key = `${pi}|${region}|${zone}|${side}`;
        let b = buckets.get(key);
        if (!b) { b = { part: p, region, zone, side, list: [] }; buckets.set(key, b); }
        b.list.push(i);
      }
    }
    // one job per bucket, roof band first so the cabin caves before the floor pan is touched
    const all = Array.from(buckets.values());
    all.sort((a, b) => (b.region - a.region) || (a.zone - b.zone) || (a.side - b.side)
      || (a.part.glass ? 1 : 0) - (b.part.glass ? 1 : 0));
    for (const b of all) {
      this.jobs.push({
        part: b.part, region: b.region, zone: b.zone, side: b.side,
        idx: Int32Array.from(b.list),
        kB: 0, floorY: 0, xB: 0, zF: 1, zH: 0, foldAmp: 0, leanS: 0, leanPivot: 0.05 * H,
        noiseAmp: 0, wheelKeep: 0, wheelPush: 0,
      });
    }
    for (const p of this.parts) {
      if (!p.glass) continue;
      let cx = 0, cy = 0, cz = 0;
      for (let i = 0; i < p.verts; i++) { cx += p.rest[i * 3]; cy += p.rest[i * 3 + 1]; cz += p.rest[i * 3 + 2]; }
      this.glassCentres.push(new THREE.Vector3(cx / p.verts, cy / p.verts, cz / p.verts));
      this.glassParts.push(p);
    }
  }

  get pending(): boolean { return this.active; }
  /** Damage the vertex data holds right now. */
  get damage(): number { return this.appliedD; }

  /** Ask for a new damage level; the vertex data catches up over the next step() calls. */
  setDamage(d: number): void {
    d = clamp01(d);
    if (Math.abs(d - this.target) < 1e-4) return;
    this.target = d;
    if (!this.active) this.beginPass(d);
  }

  /** Apply `d` right now, ignoring the vertex budget (scripted tests, level loads). */
  flush(d: number): void {
    d = clamp01(d);
    this.target = d;
    if (!this.active || Math.abs(d - this.passD) > 1e-4) this.beginPass(d);
    let guard = 0;
    while (this.active && guard++ < 128) this.step(1 << 24);
  }

  /** Write up to `budget` vertices toward the current damage. Returns vertices written. */
  step(budget: number): number {
    if (!this.active) return 0;
    const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const t0 = now();
    let left = budget, done = 0;
    while (left > 0 && this.cur < this.jobs.length) {
      const job = this.jobs[this.cur];
      if (job.part.dead) { this.cur++; this.off = 0; continue; }
      const n = job.idx.length;
      const end = Math.min(n, this.off + left);
      this.runJob(job, this.off, end);
      const took = end - this.off;
      left -= took; done += took;
      this.off = end;
      if (this.off >= n) { this.cur++; this.off = 0; }
    }
    if (done) {
      for (const p of this.parts) {
        if (p.dead) continue;
        p.posAttr.needsUpdate = true;
        if (p.nrmAttr) p.nrmAttr.needsUpdate = true;
      }
    }
    if (this.cur >= this.jobs.length) {
      this.passes++;
      this.appliedD = this.passD;
      if (Math.abs(this.target - this.passD) > 1e-4) this.beginPass(this.target);
      else this.active = false;
    }
    this.lastVerts = done;
    this.lastMs = now() - t0;
    return done;
  }

  /** Meshes carrying glass, for the shatter fade. */
  get glassMeshes(): THREE.Mesh[] { return this.glassParts.map((p) => p.mesh); }

  /** The windows are gone: hide them and skip their vertices from now on. */
  killGlass(): void {
    for (const p of this.glassParts) { p.dead = true; p.mesh.visible = false; }
    this.glassBroken = true;
  }

  /** Top of the deformed car (metres above the ground plane) at damage `d`, roof line. */
  topAt(d: number): number { return this.H * crushedHeight(1, d); }

  /** Top of the deformed car including the tented hood / trunk panels. */
  bboxTopAt(d: number): number {
    return Math.max(this.H * crushedHeight(1, d), this.H * crushedHeight(0.56, d) + foldLiftAt(d) * this.H);
  }

  // ------------------------------------------------------------- internals ----

  private beginPass(d: number): void {
    this.passD = d;
    this.cur = 0; this.off = 0;
    this.active = true;
    this.applyParams(d);
  }

  private applyParams(d: number): void {
    const B = CRUSH.bounds, Y = CRUSH.crushed, R = CRUSH.ramp;
    const H = this.H;
    const k: number[] = [], floor: number[] = [];
    for (let r = 0; r < NREGION; r++) {
      const lo = B[r], hi = B[r + 1];
      const slope = (Y[r + 1] - Y[r]) / (hi - lo);
      const kk = 1 - slope;
      const floorN = kk > 1e-6 ? (Y[r] - slope * lo) / kk : lo;
      k.push(kk); floor.push(floorN * H);
    }
    const sB = CRUSH.sideBulge * rampAt(d, CRUSH.bulgeRamp[0], CRUSH.bulgeRamp[1]);
    const short = rampAt(d, CRUSH.shortenRamp[0], CRUSH.shortenRamp[1]);
    const sF = 1 - CRUSH.frontShorten * short;
    const sR = 1 - CRUSH.rearShorten * short;
    const foldAmp = foldLiftAt(d) * H;
    const lean = Math.sin(CRUSH.wheelLean * rampAt(d, CRUSH.leanRamp[0], CRUSH.leanRamp[1]));
    const hinge = this.hinges;
    for (const job of this.jobs) {
      const r = job.region;
      const s = rampAt(d, R[r][0], R[r][1]);
      job.kB = s * k[r];
      job.floorY = floor[r];
      job.xB = sB;
      job.zF = job.zone === 1 ? sF : (job.zone === 2 ? sR : 1);
      job.zH = job.zone === 1 ? hinge.front : (job.zone === 2 ? hinge.rear : 0);
      job.foldAmp = job.zone === 0 ? 0 : foldAmp;
      job.leanS = job.side * lean;
      // dents: ±0.05 H of wavy panel height, scaled by how far this band has collapsed
      job.noiseAmp = CRUSH.dent * H * s;
      job.wheelKeep = CRUSH.wheelKeep;
      job.wheelPush = job.side * CRUSH.wheelPush * this.W * s;
    }
  }

  private runJob(job: Job, from: number, to: number): void {
    const part = job.part;
    const idx = job.idx;
    const rest = part.rest, restN = part.restN, pos = part.pos, nrm = part.nrm, pv = part.pv;
    const kB = job.kB, floorY = job.floorY, xB = job.xB, zF = job.zF, zH = job.zH;
    const foldAmp = job.foldAmp, leanS = job.leanS, pivot = job.leanPivot;
    const nAmp = job.noiseAmp, keep = job.wheelKeep, push = job.wheelPush;
    const invH = 1 / this.H;
    if (!nrm || !restN) {
      for (let q = from; q < to; q++) {
        const i3 = idx[q] * 3, i4 = idx[q] * 4;
        const ry = rest[i3 + 1];
        const n = pv[i4];
        const t = ry * invH;
        const gx = 1 + xB * (1 + 0.85 * n) * (4 * t * (1 - t));
        pos[i3] = rest[i3] * gx + leanS * pv[i4 + 3] * (ry - pivot);
        pos[i3 + 1] = ry + kB * (1 + 0.16 * n) * (floorY + nAmp * n - ry) + foldAmp * pv[i4 + 1];
        pos[i3 + 2] = zH + (rest[i3 + 2] - zH) * zF;
      }
      return;
    }
    if (leanS === 0) {
      for (let q = from; q < to; q++) {
        const vi = idx[q];
        const i3 = vi * 3, i4 = vi * 4;
        const ry = rest[i3 + 1];
        const n = pv[i4];
        const jit = 1 + 0.16 * n;
        const f = kB * jit;
        const t = ry * invH;
        const gx = 1 + xB * (1 + 0.85 * n) * (4 * t * (1 - t));
        pos[i3] = rest[i3] * gx;
        pos[i3 + 1] = ry + f * (floorY + nAmp * n - ry) + foldAmp * pv[i4 + 1];
        pos[i3 + 2] = zH + (rest[i3 + 2] - zH) * zF;
        // normals: inverse-transpose of the per-vertex diagonal, plus the fold's z->y shear
        const nx = restN[i3] / gx;
        const ny = restN[i3 + 1] / (1 - f);
        const nz = restN[i3 + 2] / zF - foldAmp * pv[i4 + 2] * ny;
        const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + 1e-12);
        nrm[i3] = nx * inv; nrm[i3 + 1] = ny * inv; nrm[i3 + 2] = nz * inv;
      }
    } else {
      for (let q = from; q < to; q++) {
        const vi = idx[q];
        const i3 = vi * 3, i4 = vi * 4;
        const ry = rest[i3 + 1];
        const n = pv[i4];
        const wl = pv[i4 + 3];
        const t = ry * invH;
        // wheels keep more of their height than the body around them, so a crushed car still has
        // tyres instead of a hidden smear, and they lean outboard past the bulged bodywork
        const f = kB * (1 + 0.16 * n) * (1 - keep * wl);
        const gx = 1 + xB * (1 + 0.85 * n) * (4 * t * (1 - t));
        const s = leanS * wl;
        pos[i3] = rest[i3] * gx + s * (ry - pivot) + push * wl;
        pos[i3 + 1] = ry + f * (floorY + nAmp * n - ry) + foldAmp * pv[i4 + 1];
        pos[i3 + 2] = zH + (rest[i3 + 2] - zH) * zF;
        const nx = restN[i3] / gx;
        const ny = restN[i3 + 1] / (1 - f) - s * nx;   // splay is an x-shift with height: a shear
        const nz = restN[i3 + 2] / zF - foldAmp * pv[i4 + 2] * ny;
        const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + 1e-12);
        nrm[i3] = nx * inv; nrm[i3 + 1] = ny * inv; nrm[i3 + 2] = nz * inv;
      }
    }
  }
}

// ------------------------------------------------------------- glass burst ----
// One mesh of ~20 shards, spawned where the windows were, thrown outward with gravity, alive for
// 1.2 s. Cheap (20 triangles) and one draw call at most, in world space so gravity stays down.

const shardMatCache = new WeakMap<THREE.Material, THREE.Material>();

export class GlassBurst {
  readonly mesh: THREE.Mesh;
  private pos: Float32Array;
  private centre: Float32Array;
  private spd: Float32Array;
  private off: Float32Array;
  private t = 0;
  private life = 1.2;
  private floorY: number;

  /**
   * @param mat      material to take the shard look from (cloned once, shared afterwards)
   * @param origins  world-space points where the glass was
   * @param middle   world-space centre of the burst (outward direction)
   * @param velocity world-space velocity of the wreck when the glass went
   * @param floorY   world y the shards settle on
   */
  constructor(mat: THREE.Material, origins: THREE.Vector3[], middle: THREE.Vector3,
    velocity: THREE.Vector3, floorY: number) {
    const n = Math.max(1, origins.length);
    this.centre = new Float32Array(n * 3);
    this.spd = new Float32Array(n * 3);
    this.off = new Float32Array(n * 9);
    this.pos = new Float32Array(n * 9);
    this.floorY = floorY;
    for (let i = 0; i < n; i++) {
      const o = origins[i] || middle;
      this.centre[i * 3] = o.x; this.centre[i * 3 + 1] = o.y; this.centre[i * 3 + 2] = o.z;
      const dx = (o.x - middle.x) * 1.6 + (Math.random() - 0.5) * 1.5;
      const dz = (o.z - middle.z) * 1.6 + (Math.random() - 0.5) * 1.5;
      this.spd[i * 3] = velocity.x * 0.4 + dx;
      this.spd[i * 3 + 1] = velocity.y * 0.3 + 0.7 + Math.random() * 1.5;
      this.spd[i * 3 + 2] = velocity.z * 0.4 + dz;
      const s = 0.03 + Math.random() * 0.045;
      const ax = (Math.random() - 0.5) * s, ay = (Math.random() - 0.5) * s, az = (Math.random() - 0.5) * s;
      const bx = (Math.random() - 0.5) * s, by = (Math.random() - 0.5) * s, bz = (Math.random() - 0.5) * s;
      const o9 = i * 9;
      this.off[o9] = -ax - bx; this.off[o9 + 1] = -ay - by; this.off[o9 + 2] = -az - bz;
      this.off[o9 + 3] = ax; this.off[o9 + 4] = ay; this.off[o9 + 5] = az;
      this.off[o9 + 6] = bx; this.off[o9 + 7] = by; this.off[o9 + 8] = bz;
    }
    const geo = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.pos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', attr);
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(this.pos.length), 3));
    let base = shardMatCache.get(mat) as THREE.MeshStandardMaterial | undefined;
    if (!base) {
      base = (mat as THREE.MeshStandardMaterial).clone();
      base.transparent = true;
      base.opacity = 0.72;
      base.depthWrite = false;
      base.side = THREE.DoubleSide;
      base.name = 'crush-shard';
      shardMatCache.set(mat, base);
    }
    // own copy per burst: the fade writes opacity, and two bursts in the air must not fight over it
    const own = base.clone();
    this.mesh = new THREE.Mesh(geo, own);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.write();
  }

  /** Returns false once the shards are spent. */
  update(dt: number): boolean {
    this.t += dt;
    if (this.t > this.life) return false;
    const c = this.centre, s = this.spd;
    for (let i = 0; i < c.length; i += 3) {
      s[i + 1] -= 9.81 * dt;
      c[i] += s[i] * dt; c[i + 1] += s[i + 1] * dt; c[i + 2] += s[i + 2] * dt;
      if (c[i + 1] < this.floorY) { c[i + 1] = this.floorY; s[i + 1] *= -0.25; s[i] *= 0.6; s[i + 2] *= 0.6; }
    }
    this.write();
    const k = 1 - this.t / this.life;
    (this.mesh.material as THREE.MeshStandardMaterial).opacity = 0.72 * (k < 0.35 ? k / 0.35 : 1);
    return true;
  }

  private write(): void {
    const c = this.centre, o = this.off, p = this.pos;
    for (let i = 0, n = c.length / 3; i < n; i++) {
      const c3 = i * 3, o9 = i * 9;
      const cx = c[c3], cy = c[c3 + 1], cz = c[c3 + 2];
      for (let k = 0; k < 9; k += 3) {
        p[o9 + k] = cx + o[o9 + k];
        p[o9 + k + 1] = cy + o[o9 + k + 1];
        p[o9 + k + 2] = cz + o[o9 + k + 2];
      }
    }
    (this.mesh.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    const m = this.mesh.material as THREE.Material | null;
    if (m) m.dispose();
    if (this.mesh.parent) this.mesh.parent.remove(this.mesh);
  }
}
