/**
 * src/stadium.ts - the venue every track gets: a BUILT building, generated from the track's data.
 *
 * What it is, in the order the eye reads it from the field: a concrete apron, a 1.55 m barrier wall
 * with four truck tunnels cut into it and a scrolling LED ribbon along its face, 26 rows of
 * concrete treads and risers with a nosing highlight and a mid-tier fascia carrying a second LED
 * band, eight stepped aisles with steel handrails, an upper deck of three more rows with a dark
 * back wall and a glowing suite band behind it, then (archetype dependent) a roof ring with
 * lattice trusses, a hanging videoboard and six floodlight rigs - or, for the open-air venues, a
 * parapet and four lattice light masts against the sky.
 *
 * DRAW CALLS ARE THE CURRENCY on the phone path (measured: ~0.16 ms per draw call), so the whole
 * structure is FOUR materials, not eleven:
 *
 *   concrete  apron is its own (it runs under the dirt and needs the polygon offset), then ONE
 *             vertex-coloured concrete mesh carries the wall, tunnels, every tread and riser, the
 *             fascia, the aisles, the upper deck and the back wall. It was wall + risers + seats +
 *             aisles + upper-deck = 5 draws.
 *   steel     one merged mesh: lattice trusses, chord rings, videoboard frame and hanger, handrails,
 *             floodlight rigs and lamp shades.
 *   glow      one vertex-coloured MeshBasicMaterial: suite band, canopy LED rings, soffit glow, the
 *             lamp faces and the tunnel exit signs.
 *   led       one ribbon mesh (both bands) with a per-venue scrolling texture.
 *
 * The crowd is src/crowd.ts: near rows as instanced actors that catch the arena's light, every row
 * above plus the upper deck as ONE instanced billboard mesh (2 tris each), and a reaction bus driven
 * off the same credited-move log the audio crowd uses. See that file.
 *
 * PER-VENUE VARIATION (the 42 track rows are 21 real buildings, and they should not look like 21
 * copies of one): the archetype, row count, seat colour, ribbon colour and ribbon TEXT all come
 * from a hash of the venue id plus the dirt footprint, so an arena is a low roofed bowl, a domed
 * stadium is a big roofed bowl and a college stadium is open to the sky with light masts. Nothing is
 * authored per track: no venue needs a new asset, and a new upload gets a plausible building the
 * moment its footprint is known.
 */
import * as THREE from 'three';
import { Materials } from './assets';
import { makeApronMaterial, TerrainBounds } from './trackTerrain';
import { floodLayout } from './trackPolish';
import {
  CrowdUniforms, makeCrowdUniforms, nearActorGeometry, nearActorMaterial, crowdAtlasTexture,
  impostorMaterial, buildImpostors, startCrowdVitals, NEAR_ACTOR_TRIS,
} from './crowd';

// ---------------------------------------------------------------- constants

/** Seating rows in the bowl (26 x 0.84 = 21.8 m of seating, as on Allegiant). */
export const STADIUM_ROWS = 26;
/** Height gained per row (m) and depth of a row (m): a 40.6 degree stand. */
export const STADIUM_RISE = 0.84;
export const STADIUM_RUN = 0.98;
/** Height of the first seat deck above the dirt edge (the barrier wall's top). */
export const STADIUM_WALL_Y = 1.55;
/** The barrier wall stands this far outside the bowl line, in front of the first row. */
const WALL_S = 0.2;
/** Where the wall's foot sits: below the apron so no gap can open under it (absolute y). */
const WALL_FOOT = -1.2;
/** How far outside the dirt bounds the bowl line sits, unless the track data says otherwise. */
export const STADIUM_MARGIN = 2.5;

/** Rows that get real 3D actors; everything above is impostors. */
const NEAR_ROWS = 9;
/** Spectator budget (instances, both halves). */
const CROWD_TARGET = 7000;
/** Angular sectors the near crowd is split into (one InstancedMesh each, frustum culled on its own). */
const CROWD_SECTORS = 8;
/** Tightest spectator spacing along a row (m); wider bowls are thinned to hit CROWD_TARGET. */
const CROWD_MIN_SPACING = 0.62;
/** Aisles that cut through the seating (and stay clear of spectators). */
const AISLES = 8;
/**
 * Half-width of an aisle, in metres along the wall. Stored as metres because a
 * parameter angle cannot name a few metres on a flat: the speed is singular there,
 * and `2.35 / ringSpeed` comes back as a 30–45 m grey stripe (an empty side).
 */
const AISLE_HALF_M = 2.35;
/** Vomitory mouth half-width (m). The old 0.09 rad window was ~45 m of the -x wall. */
const VOMITORY_HALF_M = 3.6;
/** Truck tunnels through the barrier wall, at these bowl angles (0 = +x side). */
const TUNNELS: number[] = [0, Math.PI / 2, Math.PI, Math.PI * 1.5];
const TUNNEL_HALF_W = 2.0;      // metres either side of the tunnel centre
const TUNNEL_TOP = 0.95;        // the opening's head height (absolute y)
const TUNNEL_DEPTH = 7.0;       // metres the opening runs back under the stand
/** Upper deck: extra rows above the main bowl, inside the same 9.6 m band the roof sits over. */
const UPPER_ROWS = 3;
const UPPER_RISE = 1.15;
const UPPER_RUN = 1.7;
/** Height of the mid-tier fascia face (a taller riser + a second LED band). */
const FASCIA_H = 1.15;
/** Depth of the walkway behind the fascia (the upper tier is set back by this much). */
const FASCIA_WALK = 0.9;
/** The roof / upper deck band above the top seat row. */
const ROOF_BAND = 9.6;

const ORDER_LADDER = [4, 6, 8, 12, 16, 20, 24, 32, 48, 64];

export type VenueArchetype = 'arena' | 'dome' | 'open-air';

export interface VenueStyle {
  id: string;
  archetype: VenueArchetype;
  /** Ribbon text (upper case). */
  name: string;
  rows: number;
  seat: number;
  concrete: number;
  ribbonA: number;
  ribbonB: number;
  suite: number;
  lamp: number;
  board: boolean;
  roof: boolean;
  /** Hash the variation came from (so the checks can print it). */
  hash: number;
}

export interface StadiumFit {
  cx: number;
  cz: number;
  a: number;
  b: number;
  n: number;
  margin: number;
}

export interface StadiumOpts {
  fit?: Partial<StadiumFit> | null;
  margin?: number;
  rows?: number;
  crowdTarget?: number;
  seed?: number;
  /** Venue identity: the id drives the per-venue variation, the name goes on the LED ribbon. */
  venueId?: string;
  venueName?: string;
  /** Force an archetype (Allegiant keeps the big roofed bowl it shipped with). */
  archetype?: VenueArchetype;
  /** Skip the reaction driver (headless probes that want a frozen crowd). */
  noVitals?: boolean;
}

export interface StadiumResult {
  fit: StadiumFit & {
    rows: number; seg: number; perimeter: number; yTop: number; sTop: number;
    /** The linear stand the CAMERA clears over: height of the first deck, rise and run per row. */
    rise: number; run: number; y0: number; camRows: number;
  };
  style: VenueStyle;
  crowdCount: number;
  crowdInstances: THREE.InstancedMesh[];
  crowdPerSector: number[];
  /** Impostor instances (one draw call for the whole upper bowl). */
  crowdFar: number;
  triangles: number;
  crowdTriangles: number;
  meshes: THREE.Mesh[];
  group: THREE.Group;
  /** The reaction bus: `state()` for the checks, `stop()` for a teardown. */
  vitals: { stop(): void; state(): unknown; tick(): void } | null;
}

// ---------------------------------------------------------------- per-venue style

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h | 0) || 1;
}

/**
 * The venue's own dressing, derived from its id (and its footprint, for the tier): a low roofed
 * arena, a big roofed stadium or an open-air college stadium, each with its own row count, seat
 * colour, LED palette and ribbon text. Deterministic, so a reload never changes the building.
 */
export function venueStyle(id: string, name: string, footprintArea: number, force?: VenueArchetype): VenueStyle {
  const hash = hashStr(id || 'venue');
  const r1 = (hash & 0xff) / 255;
  const r2 = ((hash >> 8) & 0xff) / 255;
  const r3 = ((hash >> 16) & 0xff) / 255;
  const big = footprintArea >= 11000;
  let archetype: VenueArchetype;
  if (force) archetype = force;
  else if (!big) archetype = 'arena';
  else archetype = r1 < 0.42 ? 'open-air' : 'dome';
  const rows = archetype === 'arena' ? 22 + Math.round(r2 * 4) : 24 + Math.round(r2 * 5);

  const seats = [0x1b2330, 0x241f2e, 0x1d2a2a, 0x2a1f24, 0x1c2438, 0x2b2b2b];
  const ribbons: [number, number][] = [
    [0x8a3cff, 0xff5ea8], [0x2f8bff, 0x39e6ff], [0xff8a2b, 0xffe05e], [0xff2f5e, 0xffd24a],
    [0x24e08a, 0x9cff5e], [0xff3cb4, 0x7a5cff],
  ];
  const lampp: number[] = [0xffd9a6, 0xfff0d0, 0xf3e4ff, 0xffe6c0];
  const rb = ribbons[(hash >> 4) % ribbons.length];
  const pretty = (name || id || 'MONSTER JAM').toUpperCase().replace(/[^A-Z0-9 '\-.]/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    id,
    archetype,
    name: pretty.slice(0, 22) || 'MONSTER JAM',
    rows,
    seat: seats[(hash >> 3) % seats.length],
    concrete: 0xffffff,
    ribbonA: rb[0], ribbonB: rb[1],
    suite: [0xd8a869, 0xb9c7ff, 0xe0d2a0, 0x9fd8c0][(hash >> 6) % 4],
    lamp: lampp[(hash >> 12) % lampp.length],
    board: archetype !== 'open-air',
    roof: archetype !== 'open-air',
    hash: hash ^ Math.round(r3 * 255),
  };
}

// ---------------------------------------------------------------- the fit

export function stadiumFit(bounds: TerrainBounds, margin = STADIUM_MARGIN): StadiumFit {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const hx = Math.max(6, (bounds.maxX - bounds.minX) / 2);
  const hz = Math.max(6, (bounds.maxZ - bounds.minZ) / 2);
  const a = hx + margin;
  const b = hz + margin;
  let n = ORDER_LADDER[ORDER_LADDER.length - 1];
  for (const cand of ORDER_LADDER) {
    if (Math.pow(hx / a, cand) + Math.pow(hz / b, cand) <= 1) { n = cand; break; }
  }
  return { cx, cz, a, b, n, margin };
}

function resolveFit(bounds: TerrainBounds, opts: StadiumOpts): StadiumFit {
  const margin = Number.isFinite(Number(opts.margin)) ? Number(opts.margin)
    : (opts.fit && Number.isFinite(Number((opts.fit as any).margin)) ? Number((opts.fit as any).margin) : STADIUM_MARGIN);
  const base = stadiumFit(bounds, Math.max(0.5, margin));
  const f = opts.fit;
  if (f && Number.isFinite(Number(f.a)) && Number.isFinite(Number(f.b)) && Number(f.a) > 1 && Number(f.b) > 1) {
    if (Number.isFinite(Number(f.cx))) base.cx = Number(f.cx);
    if (Number.isFinite(Number(f.cz))) base.cz = Number(f.cz);
    base.a = Number(f.a);
    base.b = Number(f.b);
    base.n = Number.isFinite(Number(f.n)) && Number(f.n) >= 2 ? Number(f.n) : base.n;
  }
  base.margin = margin;
  return base;
}

// ---------------------------------------------------------------- ring geometry

interface Ring {
  fit: StadiumFit;
  e: number;
  seg: number;
}

function ringPoint(r: Ring, t: number, s: number, y: number, out = new THREE.Vector3()): THREE.Vector3 {
  const c = Math.cos(t), sn = Math.sin(t);
  const px = Math.sign(c) * Math.pow(Math.abs(c), r.e) * (r.fit.a + s);
  const pz = Math.sign(sn) * Math.pow(Math.abs(sn), r.e) * (r.fit.b + s);
  return out.set(r.fit.cx + px, y, r.fit.cz + pz);
}

/** Metres of bowl line per radian at angle t, offset s. */
function ringSpeed(r: Ring, t: number, s: number): number {
  const d = 1e-3;
  const A = ringPoint(r, t - d, s, 0, new THREE.Vector3());
  const B = ringPoint(r, t + d, s, 0, new THREE.Vector3());
  return Math.max(1e-3, A.distanceTo(B) / (2 * d));
}

function ringPerimeter(r: Ring, s: number, samples = 180): number {
  let per = 0;
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  ringPoint(r, 0, s, 0, A);
  for (let i = 1; i <= samples; i++) {
    ringPoint(r, (i / samples) * Math.PI * 2, s, 0, B);
    per += A.distanceTo(B);
    A.copy(B);
  }
  return per;
}

interface RingLoop { x: Float64Array; z: Float64Array; cum: Float64Array; }

/** Project a local xz onto |x/A|^n + |z/B|^n = 1 (same curve as ringPoint). */
function onBowl(A: number, B: number, n: number, x: number, z: number): { x: number; z: number } {
  let X = x / A, Z = z / B;
  const h = Math.hypot(X, Z) || 1;
  X /= h; Z /= h;
  const p = Math.pow(Math.abs(X), n) + Math.pow(Math.abs(Z), n);
  const k = Math.pow(Math.max(p, 1e-30), -1 / n);
  return { x: k * X * A, z: k * Z * B };
}

/** Unit tangent, CCW, so +t walks the flats instead of jumping them. */
function bowlTangent(A: number, B: number, n: number, x: number, z: number): { x: number; z: number } {
  const ax = Math.abs(x / A), az = Math.abs(z / B);
  const gx = n * Math.pow(ax, n - 1) * Math.sign(x || 1) / A;
  const gz = az === 0 ? 0 : n * Math.pow(az, n - 1) * Math.sign(z) / B;
  let tx = -gz, tz = gx;
  const L = Math.hypot(tx, tz) || 1;
  return { x: tx / L, z: tz / L };
}

/**
 * World-xz polyline of one seating ring, cumulative metres in `cum`.
 * A uniform-t table cannot do this. On a boxy bowl (n ≥ 12, which is most
 * imported venues) |sin t|^(2/n) leaves the flat in the first fraction of a
 * degree, and even a 4096-sample table still dumps the side into one chord —
 * measured 6× the people per metre on the corners, and the middles of the
 * four walls nearly empty. Walking a short chord and projecting back on the
 * superellipse stays on the wall the whole way around.
 */
function walkRing(r: Ring, s: number, maxChord: number): RingLoop {
  const A = r.fit.a + s, B = r.fit.b + s, n = r.fit.n;
  const cx = r.fit.cx, cz = r.fit.cz;
  let x = A, z = 0;
  const xs: number[] = [cx + x], zs: number[] = [cz + z], cs: number[] = [0];
  let prev = 0, unwrapped = 0;
  for (let step = 0; step < 40000; step++) {
    const tan = bowlTangent(A, B, n, x, z);
    const nxt = onBowl(A, B, n, x + tan.x * maxChord, z + tan.z * maxChord);
    let ang = Math.atan2(nxt.z, nxt.x);
    let dAng = ang - prev;
    if (dAng < -Math.PI) dAng += Math.PI * 2;
    if (dAng > Math.PI) dAng -= Math.PI * 2;
    if (unwrapped > 1 && unwrapped + dAng >= Math.PI * 2 - 1e-3) break;
    const chord = Math.hypot(nxt.x - x, nxt.z - z);
    if (!(chord > 1e-6)) break;
    unwrapped += dAng;
    prev = ang;
    x = nxt.x; z = nxt.z;
    xs.push(cx + x); zs.push(cz + z); cs.push(cs[cs.length - 1] + chord);
  }
  const close = Math.hypot(xs[0] - (cx + x), zs[0] - (cz + z));
  xs.push(xs[0]); zs.push(zs[0]); cs.push(cs[cs.length - 1] + close);
  return { x: Float64Array.from(xs), z: Float64Array.from(zs), cum: Float64Array.from(cs) };
}

function pointOnRing(loop: RingLoop, dist: number, y: number, out: THREE.Vector3): THREE.Vector3 {
  const cum = loop.cum;
  const last = cum.length - 1;
  const per = cum[last] || 1;
  let d = dist % per;
  if (d < 0) d += per;
  let lo = 0, hi = last;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cum[mid] < d) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(1, Math.min(last, lo));
  const span = cum[i] - cum[i - 1] || 1;
  const u = Math.min(1, Math.max(0, (d - cum[i - 1]) / span));
  return out.set(
    loop.x[i - 1] + (loop.x[i] - loop.x[i - 1]) * u,
    y,
    loop.z[i - 1] + (loop.z[i] - loop.z[i - 1]) * u,
  );
}

/** A point `metres` along the wall from parameter t (positive = CCW). */
function alongBowl(r: Ring, t: number, s: number, y: number, metres: number, out: THREE.Vector3): THREE.Vector3 {
  ringPoint(r, t, s, y, out);
  const A = r.fit.a + s, B = r.fit.b + s, n = r.fit.n;
  const x0 = out.x - r.fit.cx, z0 = out.z - r.fit.cz;
  const tan = bowlTangent(A, B, n, x0, z0);
  const dir = metres < 0 ? -1 : 1;
  const hit = onBowl(A, B, n, x0 + tan.x * dir * Math.abs(metres), z0 + tan.z * dir * Math.abs(metres));
  return out.set(r.fit.cx + hit.x, y, r.fit.cz + hit.z);
}

/**
 * Slot i draws source (i * step) % n. QualityManager keeps a PREFIX of the instance
 * buffer (`count` / `instanceCount`), so the prefix has to already be a uniform
 * subsample or a phone fraction empties the tail of every bay.
 */
function spreadOrder(n: number): Int32Array {
  const order = new Int32Array(n);
  if (n <= 1) return order;
  let step = Math.round(n * 0.618033988749895) % n;
  if (step < 1) step = 1;
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  let guard = 0;
  while (gcd(step, n) !== 1 && guard++ < n + 2) step = step >= n - 1 ? 1 : step + 1;
  for (let i = 0; i < n; i++) order[i] = (i * step) % n;
  return order;
}

function takeSpread(src: number[], stride: number, order: Int32Array): number[] {
  const n = order.length;
  const out = new Array<number>(n * stride);
  for (let i = 0; i < n; i++) {
    const s = order[i] * stride;
    const d = i * stride;
    for (let k = 0; k < stride; k++) out[d + k] = src[s + k];
  }
  return out;
}

// ---------------------------------------------------------------- geometry builder

type RGB = [number, number, number];

/** Accumulates quads into one indexed BufferGeometry with per-vertex colour. */
class Builder {
  pos: number[] = [];
  nor: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  idx: number[] = [];

  /** 4 corners (CCW-ish) with a colour each; UVs from the given 2-component pairs. */
  quad(
    a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3,
    ca: RGB, cb: RGB, cc: RGB, cd: RGB,
    ua: number, va: number, ub: number, vb: number,
  ): void {
    const o = this.pos.length / 3;
    this.pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, d.x, d.y, d.z);
    this.col.push(ca[0], ca[1], ca[2], cb[0], cb[1], cb[2], cc[0], cc[1], cc[2], cd[0], cd[1], cd[2]);
    // flat normal from the first triangle's winding
    e1.subVectors(b, a); e2.subVectors(c, a); e1.cross(e2);
    if (e1.lengthSq() < 1e-12) { e1.subVectors(c, a); e2.subVectors(d, a); e1.cross(e2); }
    e1.normalize();
    for (let i = 0; i < 4; i++) this.nor.push(e1.x, e1.y, e1.z);
    // u along a->b, v along a->d
    this.uv.push(ua, va, ub, vb, ub, vb + 0.5, ua, va + 0.5);
    this.idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
  }

  tris(): number { return this.idx.length / 3; }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setIndex(this.idx.length > 65535 ? new THREE.Uint32BufferAttribute(this.idx, 1) : this.idx);
    g.computeBoundingSphere();
    return g;
  }
}
const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();

const V0 = new THREE.Vector3(), V1 = new THREE.Vector3(), V2 = new THREE.Vector3(), V3 = new THREE.Vector3();

/**
 * One band of the bowl: from (s0,y0) to (s1,y1), swept from angle t0 to t1 in `steps` segments,
 * with a colour at each edge (that is where the baked AO and the nosing highlight come from - no
 * extra triangles). `uvScale` is UV units per metre.
 */
function band(
  b: Builder, r: Ring, t0: number, t1: number, steps: number,
  s0: number, y0: number, s1: number, y1: number,
  cA: RGB, cB: RGB, uvScale = 0.15, uStart = 0, stripe = false,
): void {
  let run = 0;
  ringPoint(r, t0, s0, y0, V0);
  ringPoint(r, t0, s1, y1, V1);
  for (let i = 0; i < steps; i++) {
    const ta = t0 + (t1 - t0) * (i / steps);
    const tb = t0 + (t1 - t0) * ((i + 1) / steps);
    ringPoint(r, ta, s0, y0, V0);
    ringPoint(r, tb, s0, y0, V2);
    ringPoint(r, tb, s1, y1, V3);
    ringPoint(r, ta, s1, y1, V1);
    const seg = V0.distanceTo(V2);
    const k = stripe && (i & 1) ? 0.72 : 1;
    const ca: RGB = [cA[0] * k, cA[1] * k, cA[2] * k];
    const cb: RGB = [cB[0] * k, cB[1] * k, cB[2] * k];
    b.quad(V0, V2, V3, V1, ca, ca, cb, cb,
      (uStart + run) * uvScale, 0, (uStart + run + seg) * uvScale, (s1 - s0 + (y1 - y0)) * uvScale);
    run += seg;
  }
}

/** A flat quad given 4 corners and one colour. */
function flatQuad(
  b: Builder, a: THREE.Vector3, bb: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3,
  k: RGB, uvScale = 0.15,
): void {
  const w = a.distanceTo(bb), h = a.distanceTo(d);
  b.quad(a, bb, c, d, k, k, k, k, 0, 0, w * uvScale, h * uvScale);
}

/** An axis-aligned box in a local frame given by `m`, one colour. */
function boxAt(b: Builder, w: number, h: number, d: number, m: THREE.Matrix4, k: RGB): void {
  const g = new THREE.BoxGeometry(w, h, d);
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const uv = g.getAttribute('uv');
  const idx = g.index!;
  const o = b.pos.length / 3;
  for (let i = 0; i < pos.count; i++) {
    V0.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(m);
    b.pos.push(V0.x, V0.y, V0.z);
    V1.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i)).transformDirection(m);
    b.nor.push(V1.x, V1.y, V1.z);
    b.uv.push(uv.getX(i), uv.getY(i));
    b.col.push(k[0], k[1], k[2]);
  }
  for (let i = 0; i < idx.count; i++) b.idx.push(o + idx.getX(i));
  g.dispose();
}

// ---------------------------------------------------------------- LED ribbon texture

/**
 * The ribbon strip: a dark LED background with a scrolling colour wash, chevrons and the venue's
 * name. One 256 x 32 canvas, one tile every 6 m of ribbon, scrolled by the reaction driver's frame
 * hook (`offset.x`), so the ribbon is the cheapest venue identity in the building.
 */
function ribbonTexture(style: VenueStyle): { tex: THREE.CanvasTexture; } {
  const W = 256, H = 32;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  const a = new THREE.Color(style.ribbonA);
  const bb = new THREE.Color(style.ribbonB);
  const hexA = `#${a.getHexString()}`;
  const hexB = `#${bb.getHexString()}`;
  if (c) {
    c.fillStyle = '#05060a';
    c.fillRect(0, 0, W, H);
    // ONE continuous colour wash across the tile (a chase of hard blocks read as hazard stripes at
    // 60 m, not as an LED board)
    const wash = c.createLinearGradient(0, 0, W, 0);
    wash.addColorStop(0, hexA);
    wash.addColorStop(0.5, hexB);
    wash.addColorStop(1, hexA);
    c.globalAlpha = 0.88;
    c.fillStyle = wash;
    c.fillRect(0, 1, W, H - 5);
    c.globalAlpha = 1;
    // a scanline texture so it reads as LEDs and not as paint
    c.fillStyle = 'rgba(0,0,0,0.30)';
    for (let y = 3; y < H - 5; y += 3) c.fillRect(0, y, W, 1);
    // the venue name, bright, centred on the tile
    c.fillStyle = '#ffffff';
    c.font = 'bold 16px sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(style.name, W / 2, H / 2);
    // a bright bottom rail so the strip reads as lit from any angle
    const rail = c.createLinearGradient(0, H - 5, 0, H);
    rail.addColorStop(0, hexB);
    rail.addColorStop(1, '#ffffff');
    c.fillStyle = rail;
    c.fillRect(0, H - 4, W, 4);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return { tex };
}

/** Centre-hung screen. Dark field, a wordmark and three score cards — not a blank white quad. */
function boardTexture(style: VenueStyle): THREE.CanvasTexture {
  const W = 1024, H = 512;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    g.fillStyle = '#070b14';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#ff2f6a';
    g.fillRect(0, 0, W, 16);
    g.fillRect(0, H - 16, W, 16);
    g.fillStyle = '#ffd24a';
    g.fillRect(0, 16, 12, H - 32);
    g.fillRect(W - 12, 16, 12, H - 32);
    g.fillStyle = 'rgba(255,255,255,0.045)';
    for (let y = 22; y < H - 20; y += 4) g.fillRect(14, y, W - 28, 1);
    g.fillStyle = '#ffffff';
    g.font = '900 86px Impact, Arial Black, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    g.fillText('MONSTER JAM', W / 2, 128);
    g.fillStyle = '#7af0ff';
    g.font = '700 36px Impact, Arial, sans-serif';
    g.fillText(style.name, W / 2, 186);
    const cards: [string, string, number][] = [['AIR', '9.2', 150], ['STYLE', '8.7', 512], ['SAVE', '9.5', 874]];
    for (const [lab, num, x] of cards) {
      g.fillStyle = '#101820';
      g.fillRect(x - 110, 240, 220, 190);
      g.fillStyle = '#ffd24a';
      g.font = '700 26px sans-serif';
      g.fillText(lab, x, 286);
      g.fillStyle = '#ffffff';
      g.font = '900 78px sans-serif';
      g.fillText(num, x, 390);
    }
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/** LED band: UVs are arc-length so the texture tiles at a constant metres-per-tile rate. */
const LED_TILE_M = 6;

// ---------------------------------------------------------------- build

export interface StadiumCtx {
  scene: THREE.Scene;
  mats: Materials;
}

export function buildStadium(ctx: StadiumCtx, bounds: TerrainBounds, opts: StadiumOpts = {}): StadiumResult {
  const { scene, mats } = ctx;
  const fit = resolveFit(bounds, opts);
  const area = (bounds.maxX - bounds.minX) * (bounds.maxZ - bounds.minZ);
  const style = venueStyle(opts.venueId || 'arena', opts.venueName || 'MONSTER JAM', area, opts.archetype);
  const rows = opts.rows ?? style.rows;

  // segment count from the bowl's own perimeter (Allegiant: 2.24 m per segment)
  const probe: Ring = { fit, e: 2 / fit.n, seg: 160 };
  const perimeter = ringPerimeter(probe, 0);
  const seg = Math.max(96, Math.min(256, Math.round(perimeter / 2.24)));
  const ring: Ring = { fit, e: 2 / fit.n, seg };

  // ---- the stand profile: a taller fascia at the mid tier, which sets the upper tier back -----
  const mid = Math.max(6, Math.round(rows * 0.52));
  const sRow: number[] = [], yRow: number[] = [];
  {
    let s = 0, y = STADIUM_WALL_Y;
    for (let r = 0; r < rows; r++) {
      sRow.push(s); yRow.push(y);
      s += STADIUM_RUN;
      y += r === mid ? STADIUM_RISE + FASCIA_H : STADIUM_RISE;
      if (r === mid) s += FASCIA_WALK;
    }
  }
  const sTop = sRow[rows - 1] + STADIUM_RUN;
  const yTop = yRow[rows - 1] + STADIUM_RISE;
  // the upper deck sits on top of the last row inside the same roof band
  const sUpper0 = sTop;
  const yUpper0 = yTop;
  const yBack = yUpper0 + UPPER_ROWS * UPPER_RISE;
  const roofY = yTop + ROOF_BAND;                               // soffit height
  const sUpperTop = sUpper0 + UPPER_ROWS * UPPER_RUN;

  const group = new THREE.Group();
  group.name = 'stadium';
  group.matrixAutoUpdate = false;
  const meshes: THREE.Mesh[] = [];
  let tris = 0;
  const addMesh = (
    geo: THREE.BufferGeometry, mat: THREE.Material, name: string, receive = false, cast = false,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.receiveShadow = receive;
    mesh.castShadow = cast;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    meshes.push(mesh);
    tris += geo.index ? geo.index.count / 3 : geo.getAttribute('position').count / 3;
    return mesh;
  };

  // ---- materials -----------------------------------------------------------------------------
  // one concrete material with vertex colours: the whole bowl in a single draw call
  const concreteMat = mats.riserConcrete.clone();
  concreteMat.name = 'venue-concrete';
  // The concrete colour photo washes every vertex colour back to one tan ring. Drop it. The
  // normal map stays, so the bowl still has grain, and the vertex colours below are the sections.
  concreteMat.map = null;
  concreteMat.color = new THREE.Color(0xffffff);
  concreteMat.vertexColors = true;
  concreteMat.roughness = 0.86;
  concreteMat.metalness = 0.04;
  concreteMat.side = THREE.DoubleSide;
  concreteMat.normalScale = new THREE.Vector2(0.85, 0.85);
  // one emissive material (vertex colours can exceed 1, which is what makes the lamps bloom)
  const glowMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, fog: true });

  // palette: LINEAR multipliers over the concrete map. The map's own mean is ~0.2 linear and the
  // bowl is lit by ONE key from above plus four weak floods, so an inner riser face sees maybe a
  // third of the key - the albedo has to be carried high or the whole stand reads black.
  const seatLin = new THREE.Color(style.seat);
  const seatMax = Math.max(1e-3, seatLin.r, seatLin.g, seatLin.b);
  const seatN: RGB = [seatLin.r / seatMax, seatLin.g / seatMax, seatLin.b / seatMax];
  const PAL = {
    tread: [0.26 * seatN[0] + 0.030, 0.26 * seatN[1] + 0.034, 0.26 * seatN[2] + 0.042] as RGB,
    nosing: [0.46, 0.48, 0.52] as RGB,
    riserTop: [0.58, 0.60, 0.64] as RGB,
    riserBot: [0.105, 0.110, 0.125] as RGB,
    wall: [0.44, 0.46, 0.50] as RGB,
    wallFoot: [0.105, 0.110, 0.125] as RGB,
    fascia: [0.34, 0.36, 0.40] as RGB,
    aisle: [0.74, 0.76, 0.80] as RGB,
    dark: [0.012, 0.012, 0.016] as RGB,
    back: [0.22, 0.24, 0.28] as RGB,
    steel: [0.74, 0.78, 0.84] as RGB,
  };

  // ---- apron ---------------------------------------------------------------------------------
  const apronOut = Math.ceil(sUpperTop + 27 + 8);
  const apronMat = makeApronMaterial(
    mats, Math.round((fit.a * 2 + apronOut * 2) / 6), Math.round((fit.b * 2 + apronOut * 2) / 6),
  );
  apronMat.polygonOffset = true;
  apronMat.polygonOffsetFactor = 3;
  apronMat.polygonOffsetUnits = 3;
  const apronGeo = new THREE.PlaneGeometry((fit.a + apronOut) * 2, (fit.b + apronOut) * 2);
  apronGeo.rotateX(-Math.PI / 2);
  apronGeo.translate(fit.cx, -0.02, fit.cz);
  addMesh(apronGeo, apronMat, 'stadium-apron', true);

  // ---- concrete: wall + tunnels + treads + risers + fascia + aisles + upper deck + back wall --
  const cb = new Builder();
  const ledB = new Builder();
  const steelB = new Builder();
  const glowB = new Builder();

  // tunnel spans (angles) and the per-segment mask for the wall
  const tunnels = TUNNELS.map((t) => {
    const half = TUNNEL_HALF_W / ringSpeed(ring, t, WALL_S);
    return { t, half };
  });
  const inTunnel = (t: number, pad = 0): boolean => {
    for (const tn of tunnels) {
      let d = Math.abs(((t - tn.t) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI);
      d = Math.abs(d);
      if (d < tn.half + pad) return true;
    }
    return false;
  };

  // the wall, split into arcs that skip the tunnel mouths (a mouth is an opening 0..TUNNEL_TOP)
  {
    const N = seg;
    const dt = (Math.PI * 2) / N;
    let i = 0;
    while (i < N) {
      const t0 = i * dt;
      if (!inTunnel(t0 + dt * 0.5)) {
        // gather the longest run of non-tunnel segments
        let j = i;
        while (j < N && !inTunnel((j + 0.5) * dt)) j++;
        band(cb, ring, i * dt, j * dt, j - i, WALL_S, WALL_FOOT, WALL_S, STADIUM_WALL_Y,
          PAL.wallFoot, PAL.wall, 0.2);
        i = j;
      } else {
        // tunnel mouth: a lintel above the opening, then the recess behind it
        const tn = tunnels.find((x) => {
          let d = Math.abs(((t0 + dt * 0.5 - x.t) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI);
          return d < x.half;
        })!;
        band(cb, ring, tn.t - tn.half, tn.t + tn.half, 4, WALL_S, TUNNEL_TOP, WALL_S, STADIUM_WALL_Y,
          PAL.wallFoot, PAL.wall, 0.2);
        // interior: ceiling, two side walls, a back wall - all near black
        const t0i = tn.t - tn.half, t1i = tn.t + tn.half;
        band(cb, ring, t0i, t1i, 4, WALL_S, TUNNEL_TOP, WALL_S + TUNNEL_DEPTH, TUNNEL_TOP,
          PAL.dark, PAL.dark, 0.2);
        band(cb, ring, t0i, t1i, 4, WALL_S + TUNNEL_DEPTH, WALL_FOOT, WALL_S + TUNNEL_DEPTH, TUNNEL_TOP,
          PAL.dark, PAL.dark, 0.2);
        for (const tt of [t0i, t1i]) {
          ringPoint(ring, tt, WALL_S, WALL_FOOT, V0);
          ringPoint(ring, tt, WALL_S, TUNNEL_TOP, V1);
          ringPoint(ring, tt, WALL_S + TUNNEL_DEPTH, TUNNEL_TOP, V2);
          ringPoint(ring, tt, WALL_S + TUNNEL_DEPTH, WALL_FOOT, V3);
          flatQuad(cb, V0, V1, V2, V3, PAL.dark, 0.2);
        }
        // an exit sign above the mouth
        ringPoint(ring, tn.t - tn.half * 0.7, WALL_S - 0.04, STADIUM_WALL_Y - 0.22, V0);
        ringPoint(ring, tn.t + tn.half * 0.7, WALL_S - 0.04, STADIUM_WALL_Y - 0.22, V1);
        ringPoint(ring, tn.t + tn.half * 0.7, WALL_S - 0.04, STADIUM_WALL_Y - 0.46, V2);
        ringPoint(ring, tn.t - tn.half * 0.7, WALL_S - 0.04, STADIUM_WALL_Y - 0.46, V3);
        flatQuad(glowB, V0, V1, V2, V3, [0.30, 1.9, 0.45]);
        i++;
        // skip the rest of this mouth's segments
        while (i < N && inTunnel((i + 0.5) * dt)) i++;
      }
    }
  }

  // the barrier LED ribbon, in two arcs that break at each tunnel mouth
  {
    const N = seg;
    const dt = (Math.PI * 2) / N;
    let run = 0;
    const y0 = STADIUM_WALL_Y - 1.05, y1 = STADIUM_WALL_Y - 0.15;
    for (let i = 0; i < N; i++) {
      const ta = i * dt, tb = (i + 1) * dt;
      ringPoint(ring, ta, WALL_S - 0.04, y0, V0);
      ringPoint(ring, tb, WALL_S - 0.04, y0, V2);
      const seg2 = V0.distanceTo(V2);
      if (!inTunnel(ta + dt * 0.5)) {
        ringPoint(ring, tb, WALL_S - 0.04, y1, V3);
        ringPoint(ring, ta, WALL_S - 0.04, y1, V1);
        const k: RGB = [2.4, 2.35, 2.5];
        ledB.quad(V0, V2, V3, V1, k, k, k, k,
          run / LED_TILE_M, 1, (run + seg2) / LED_TILE_M, 0);
      }
      run += seg2;
    }
  }

  // seats: eight coloured bays between the aisles, each bay striped so it is not one cloned ring.
  // The concrete colour map is off, so these vertex colours are the albedo.
  const SECT: RGB[] = [
    [0.28, 0.42, 0.70], [0.68, 0.22, 0.26], [0.22, 0.54, 0.32], [0.60, 0.44, 0.18],
    [0.44, 0.28, 0.62], [0.16, 0.50, 0.56], [0.62, 0.34, 0.16], [0.38, 0.40, 0.46],
  ];
  const liftC = (c: RGB, t: number): RGB => [
    c[0] + (0.84 - c[0]) * t, c[1] + (0.86 - c[1]) * t, c[2] + (0.90 - c[2]) * t,
  ];
  const aisleHalf = (t: number, s: number) => Math.min(0.13, 2.35 / Math.max(12, ringSpeed(ring, t, s)));
  for (let r = 0; r < rows; r++) {
    const y = yRow[r], s0 = sRow[r], s1 = s0 + STADIUM_RUN;
    const top = 1 - 0.16 * (r / rows);
    const h = (r === mid ? STADIUM_RISE + FASCIA_H : STADIUM_RISE);
    for (let a = 0; a < AISLES; a++) {
      const tL = (a / AISLES) * Math.PI * 2;
      const tR = ((a + 1) / AISLES) * Math.PI * 2;
      const t0 = tL + aisleHalf(tL, s0);
      const t1 = tR - aisleHalf(tR, s0);
      const span = Math.max(0.04, t1 - t0);
      const steps = Math.max(4, Math.round(seg * span / (Math.PI * 2)));
      const base = SECT[a % SECT.length];
      const tread: RGB = [base[0] * top, base[1] * top, base[2] * top];
      const nosing = liftC(tread, 0.55);
      // The riser is the face the wide camera actually sees. Colour the WHOLE face with the
      // section, darker at the foot, or the bowl collapses back into one grey ring.
      const riserBot: RGB = [tread[0] * 0.42, tread[1] * 0.42, tread[2] * 0.42];
      const rTop: RGB = r === mid ? PAL.fascia : tread;
      band(cb, ring, t0, t1, steps, s0, y, s1, y, nosing, tread, 0.15, 0, true);
      band(cb, ring, t0, t1, steps, s1, y, s1, y + h, riserBot, rTop, 0.15, 0, true);
    }
    if (r === mid) {
      // the walkway floor the upper tier is set back behind (without it there is a hole in the bowl)
      const yUp = yRow[mid + 1] ?? y + h;
      band(cb, ring, 0, Math.PI * 2, seg, s1, yUp, s1 + FASCIA_WALK, yUp, PAL.nosing, PAL.tread, 0.15);
      // the mid-tier fascia LED ribbon, sitting on the fascia face
      const N = seg, dt = (Math.PI * 2) / N;
      let run = 0;
      for (let i = 0; i < N; i++) {
        const ta = i * dt, tb = (i + 1) * dt;
        ringPoint(ring, ta, s1 - 0.05, y + 0.42, V0);
        ringPoint(ring, tb, s1 - 0.05, y + 0.42, V2);
        ringPoint(ring, tb, s1 - 0.05, y + 0.86, V3);
        ringPoint(ring, ta, s1 - 0.05, y + 0.86, V1);
        const seg2 = V0.distanceTo(V2);
        const k: RGB = [2.1, 2.05, 2.2];
        ledB.quad(V0, V2, V3, V1, k, k, k, k,
          (40 + run) / LED_TILE_M, 1, (40 + run + seg2) / LED_TILE_M, 0);
        run += seg2;
      }
    }
  }

  // aisles: ~4.7 m strips (AISLE_HALF_M each side) at the eight angles, handrail up the middle
  const aisleT = (a: number) => (a / AISLES) * Math.PI * 2;
  for (let a = 0; a < AISLES; a++) {
    const t = aisleT(a);
    for (let r = 0; r < rows; r++) {
      const y = yRow[r], s0 = sRow[r], s1 = s0 + STADIUM_RUN;
      const vom = a === 4 && r >= 1 && r <= 6;
      const stair: RGB = vom ? PAL.dark : PAL.aisle;
      alongBowl(ring, t, s0, y + 0.04, -AISLE_HALF_M, V0);
      alongBowl(ring, t, s0, y + 0.04, AISLE_HALF_M, V1);
      alongBowl(ring, t, s1, y + 0.04, AISLE_HALF_M, V2);
      alongBowl(ring, t, s1, y + 0.04, -AISLE_HALF_M, V3);
      flatQuad(cb, V0, V1, V2, V3, stair, 0.2);
      // the riser face of the aisle (so it reads as a stepped channel, not a floating ribbon)
      const h = (r === mid ? STADIUM_RISE + FASCIA_H : STADIUM_RISE);
      alongBowl(ring, t, s1, y + 0.04, -AISLE_HALF_M, V0);
      alongBowl(ring, t, s1, y + 0.04, AISLE_HALF_M, V1);
      alongBowl(ring, t, s1, y + h + 0.02, AISLE_HALF_M, V2);
      alongBowl(ring, t, s1, y + h + 0.02, -AISLE_HALF_M, V3);
      flatQuad(cb, V0, V1, V2, V3, stair, 0.2);
    }
    // handrail: a steel tube along the aisle line, 0.95 m above the tread
    for (let r = 0; r < mid; r++) {
      const y = yRow[r], s0 = sRow[r], s1 = s0 + STADIUM_RUN;
      ringPoint(ring, t, s0, y + 0.95, V0);
      ringPoint(ring, t, s0, y + 0.99, V1);
      ringPoint(ring, t, s1, y + STADIUM_RISE + 0.95, V3);
      ringPoint(ring, t, s1, y + STADIUM_RISE + 0.99, V2);
      flatQuad(steelB, V0, V1, V2, V3, PAL.steel, 0.2);
      // a post every other row
      if (r % 2 === 0) {
        ringPoint(ring, t, s1, y + 0.0, V0);
        ringPoint(ring, t, s1, y + 0.95, V1);
        V0.x += 0.06; V0.z += 0.06; V1.x += 0.06; V1.z += 0.06;
        V2.copy(V1); V3.copy(V0);
        flatQuad(steelB, V0, V1, V2, V3, PAL.steel, 0.2);
      }
    }
  }

  // Vomitory: aisle 4 (the -x side, dead centre of the wide camera) opens into a dark tunnel
  // through the lower rows instead of stopping at a painted stair.
  {
    const t = Math.PI;
    const sMouth = sRow[1];
    const sBack = sRow[6] + STADIUM_RUN + 6.5;
    const y0 = yRow[1];
    const y1 = yRow[6] + STADIUM_RISE;
    const halfM = VOMITORY_HALF_M;
    // back wall, ceiling, floor — metres along the flat, not a parameter window
    alongBowl(ring, t, sBack, y0, -halfM, V0);
    alongBowl(ring, t, sBack, y0, halfM, V1);
    alongBowl(ring, t, sBack, y1, halfM, V2);
    alongBowl(ring, t, sBack, y1, -halfM, V3);
    flatQuad(cb, V0, V1, V2, V3, PAL.dark, 0.2);
    alongBowl(ring, t, sMouth, y1, -halfM, V0);
    alongBowl(ring, t, sBack, y1, -halfM, V1);
    alongBowl(ring, t, sBack, y1, halfM, V2);
    alongBowl(ring, t, sMouth, y1, halfM, V3);
    flatQuad(cb, V0, V1, V2, V3, PAL.dark, 0.2);
    alongBowl(ring, t, sMouth, y0 - 0.2, -halfM, V0);
    alongBowl(ring, t, sBack, y0 - 0.2, -halfM, V1);
    alongBowl(ring, t, sBack, y0 - 0.2, halfM, V2);
    alongBowl(ring, t, sMouth, y0 - 0.2, halfM, V3);
    flatQuad(cb, V0, V1, V2, V3, PAL.dark, 0.2);
    for (const side of [-halfM, halfM]) {
      alongBowl(ring, t, sMouth, y0 - 0.2, side, V0);
      alongBowl(ring, t, sMouth, y1, side, V1);
      alongBowl(ring, t, sBack, y1, side, V2);
      alongBowl(ring, t, sBack, y0 - 0.2, side, V3);
      flatQuad(cb, V0, V1, V2, V3, PAL.dark, 0.2);
    }
    const sign = halfM * 0.86;
    alongBowl(ring, t, sMouth - 0.08, y1 - 0.05, -sign, V0);
    alongBowl(ring, t, sMouth - 0.08, y1 - 0.05, sign, V1);
    alongBowl(ring, t, sMouth - 0.08, y1 + 0.42, sign, V2);
    alongBowl(ring, t, sMouth - 0.08, y1 + 0.42, -sign, V3);
    flatQuad(glowB, V0, V1, V2, V3, [2.2, 1.15, 0.28]);
  }

  // upper deck: three shallow rows above the bowl, then the back wall of the building
  for (let u = 0; u < UPPER_ROWS; u++) {
    const s0 = sUpper0 + u * UPPER_RUN, s1 = s0 + UPPER_RUN;
    const y = yUpper0 + u * UPPER_RISE;
    const top = 0.72;
    band(cb, ring, 0, Math.PI * 2, seg, s0, y, s1, y,
      [PAL.nosing[0] * top, PAL.nosing[1] * top, PAL.nosing[2] * top],
      [PAL.tread[0] * top, PAL.tread[1] * top, PAL.tread[2] * top], 0.15);
    band(cb, ring, 0, Math.PI * 2, seg, s1, y, s1, y + UPPER_RISE,
      PAL.riserBot, [PAL.riserTop[0] * top, PAL.riserTop[1] * top, PAL.riserTop[2] * top], 0.15);
  }
  band(cb, ring, 0, Math.PI * 2, seg, sUpperTop, yBack, sUpperTop, roofY, PAL.wallFoot, PAL.back, 0.15);

  // suite band: a row of glowing suite windows between the upper deck and the roof, split into
  // mullioned boxes (one continuous bright band read as a green slab, not as suites)
  {
    const sc = new THREE.Color(style.suite);
    const k: RGB = [sc.r * 1.15 + 0.10, sc.g * 1.05 + 0.08, sc.b * 0.9 + 0.05];
    const N = 28;
    for (let i = 0; i < N; i++) {
      const t0 = (i / N) * Math.PI * 2 + 0.035, t1 = ((i + 1) / N) * Math.PI * 2 - 0.035;
      band(glowB, ring, t0, t1, 3, sUpperTop - 0.09, yBack + 1.25, sUpperTop - 0.09, yBack + 2.15, k, k, 0.02);
    }
  }

  // a brighter concrete cap on the back wall so the silhouette of the building is a line, not a fade
  band(cb, ring, 0, Math.PI * 2, seg, sUpperTop - 0.4, roofY - 0.35, sUpperTop, roofY, PAL.fascia, PAL.fascia, 0.15);

  // ---- roof (archetype dependent) -------------------------------------------------------------
  let roofDeck: THREE.BufferGeometry | null = null;
  let masts: THREE.Matrix4[] = [];
  if (style.roof) {
    const rb = new Builder();
    const out0 = sUpperTop, out1 = sUpperTop + 27;
    band(rb, ring, 0, Math.PI * 2, seg, out0, roofY, out1, roofY, [1, 1, 1], [1, 1, 1], 0.15);
    band(rb, ring, 0, Math.PI * 2, seg, out0, roofY + 1.4, out1, roofY + 1.4, [1, 1, 1], [1, 1, 1], 0.15);
    roofDeck = rb.build();
    // canopy LED rings under the roof edge (glow) + a soffit glow panel ring
    const warm = new THREE.Color(style.lamp);
    const k: RGB = [warm.r * 2.0, warm.g * 2.0, warm.b * 2.0];
    band(glowB, ring, 0, Math.PI * 2, seg, out0 + 0.4, roofY - 0.2, out0 + 0.4, roofY + 0.35, k, k, 0.02);
    band(glowB, ring, 0, Math.PI * 2, seg, out0 + 8, roofY - 0.15, out0 + 8, roofY + 0.25, k, k, 0.02);
    const soft: RGB = [0.72, 0.78, 0.92];
    const softOut: RGB = [0.28, 0.32, 0.42];
    band(glowB, ring, 0, Math.PI * 2, seg, out0 + 1.2, roofY - 0.12, out0 + 12, roofY - 0.12, soft, softOut, 0.02);
  } else {
    // open air: a parapet on the back wall and four lattice light masts at the corners
    band(cb, ring, 0, Math.PI * 2, seg, sUpperTop - 0.5, roofY, sUpperTop - 0.5, roofY + 1.1, PAL.wall, PAL.fascia, 0.15);
    for (const t of [Math.PI * 0.25, Math.PI * 0.75, Math.PI * 1.25, Math.PI * 1.75]) {
      const p = ringPoint(ring, t, sUpperTop + 2.5, roofY - 1.0, new THREE.Vector3());
      const m = new THREE.Matrix4();
      const top = new THREE.Vector3(p.x, roofY + 15, p.z);
      m.lookAt(top, new THREE.Vector3(fit.cx, 1, fit.cz), new THREE.Vector3(0, 1, 0));
      m.setPosition(top);
      masts.push(m);
    }
  }

  // ---- steel: lattice trusses, chord rings, videoboard frame, hanger, flood rigs --------------
  const m4 = new THREE.Matrix4();
  const upVec = new THREE.Vector3(0, 1, 0);
  const chA = new THREE.Vector3(), chB = new THREE.Vector3();
  /**
   * A lattice truss between two points: four chords and a zig-zag of diagonals. A real truss is a
   * lattice - one box reads as a plank. Cost: ~24 triangles a bay.
   */
  const latticeTruss = (b: Builder, a: THREE.Vector3, c: THREE.Vector3, w: number, bays: number, k: RGB) => {
    const dir = new THREE.Vector3().subVectors(c, a);
    const len = dir.length();
    if (len < 0.2) return;
    const fwd = dir.clone().normalize();
    const side = new THREE.Vector3().crossVectors(fwd, upVec);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize();
    const up = new THREE.Vector3().crossVectors(side, fwd).normalize();
    const corner = (t: number, sx: number, sy: number) => new THREE.Vector3()
      .copy(a).addScaledVector(fwd, t * len)
      .addScaledVector(side, sx * w * 0.5).addScaledVector(up, sy * w * 0.5);
    const corners: [number, number][] = [[1, 1], [1, -1], [-1, -1], [-1, 1]];
    const th = 0.075;
    for (const [sx, sy] of corners) {
      for (let i = 0; i < bays; i++) {
        const p0 = corner(i / bays, sx, sy), p1 = corner((i + 1) / bays, sx, sy);
        const mid = p0.clone().add(p1).multiplyScalar(0.5);
        m4.lookAt(p0, p1, upVec);
        m4.setPosition(mid);
        // a chord segment: a thin plate oriented along the truss
        const m2 = new THREE.Matrix4().copy(m4);
        boxAt(b, th * 2.2, th * 2.2, len / bays, m2, k);
      }
    }
    // diagonals: one zig-zag per face pair
    for (let i = 0; i < bays; i++) {
      const t0 = i / bays, t1 = (i + 1) / bays;
      const flip = i % 2 === 0;
      for (const sy of [1, -1]) {
        const p0 = corner(t0, flip ? 1 : -1, sy), p1 = corner(t1, flip ? -1 : 1, sy);
        const mid = p0.clone().add(p1).multiplyScalar(0.5);
        const along = new THREE.Vector3().subVectors(p1, p0);
        const l2 = along.length();
        m4.lookAt(p0, p1, upVec);
        m4.setPosition(mid);
        boxAt(b, th * 1.6, th * 1.6, l2, m4.clone(), [k[0] * 0.52, k[1] * 0.52, k[2] * 0.56]);
      }
      // the top/bottom faces get a vertical
      const p0 = corner(t0, 1, 1), p1 = corner(t0, 1, -1);
      const mid = p0.clone().add(p1).multiplyScalar(0.5);
      m4.lookAt(p0, p1, upVec);
      m4.setPosition(mid);
      boxAt(b, th * 1.4, th * 1.4, p0.distanceTo(p1), m4.clone(), [k[0] * 0.52, k[1] * 0.52, k[2] * 0.56]);
    }
  };

  // roof trusses between the soffit edge and the outer roof edge (16 of them)
  if (style.roof) {
    for (let i = 0; i < 16; i++) {
      const t = (i / 16) * Math.PI * 2;
      ringPoint(ring, t, sUpperTop + 1.5, roofY + 0.9, chA);
      ringPoint(ring, t, sUpperTop + 25, roofY + 0.9, chB);
      latticeTruss(steelB, chA, chB, 0.62, 6, PAL.steel);
    }
    // Four spokes from the board down into the bowl, so the wide camera (which looks below
    // the roof) still sees lattice, not just a ceiling.
    for (let i = 0; i < 4; i++) {
      const t = Math.PI / 4 + (i / 4) * Math.PI * 2;
      const hub = new THREE.Vector3(fit.cx, yTop + 6.6, fit.cz);
      ringPoint(ring, t, sRow[Math.min(rows - 1, mid)] + 1.2, yRow[Math.min(rows - 1, mid)] + 3.2, chB);
      latticeTruss(steelB, hub, chB, 0.48, 4, PAL.steel);
    }
    // three chord rings (a real roof ring is a truss too, so a chord pair with diagonals)
    for (const rr of [sUpperTop + 7, sUpperTop + 15, sUpperTop + 23]) {
      const N = Math.max(40, Math.round(seg * 0.45));
      for (let i = 0; i < N; i++) {
        const ta = (i / N) * Math.PI * 2, tb = ((i + 1) / N) * Math.PI * 2;
        ringPoint(ring, ta, rr, roofY + 0.9, chA);
        ringPoint(ring, tb, rr, roofY + 0.9, chB);
        const mid = chA.clone().add(chB).multiplyScalar(0.5);
        const d = new THREE.Vector3().subVectors(chB, chA);
        m4.lookAt(chA, chB, upVec);
        m4.setPosition(mid);
        boxAt(steelB, 0.2, 0.2, d.length(), m4.clone(), PAL.steel);
        m4.setPosition(mid.clone().setY(mid.y + 0.5));
        boxAt(steelB, 0.18, 0.18, d.length(), m4.clone(), PAL.steel);
        // the diagonal lace between the two chords
        const up0 = new THREE.Vector3(chA.x, chA.y + 0.5, chA.z);
        const up1 = new THREE.Vector3(chB.x, chB.y, chB.z);
        m4.lookAt(up0, up1, upVec);
        m4.setPosition(up0.clone().add(up1).multiplyScalar(0.5));
        boxAt(steelB, 0.11, 0.11, up0.distanceTo(up1), m4.clone(), PAL.steel);
      }
    }
  }

  // hanging videoboard (roofed arenas) or corner boards (open air)
  const board = Math.max(12, Math.min(30, 0.45 * Math.min(fit.a, fit.b)));
  const boardY = yTop + 6.2;
  let boardMesh: THREE.Mesh | null = null;
  if (style.board) {
    const faceH = board * 0.42;
    // Frame bands match the SCREEN (thin in x, wide in z). The old bands were a board-sized
    // slab in both axes and hid the face completely.
    boxAt(steelB, 1.2, 0.42, board * 1.04,
      new THREE.Matrix4().makeTranslation(fit.cx, boardY + faceH * 0.5 + 0.28, fit.cz), PAL.steel);
    boxAt(steelB, 1.2, 0.42, board * 1.04,
      new THREE.Matrix4().makeTranslation(fit.cx, boardY - faceH * 0.5 - 0.28, fit.cz), PAL.steel);
    const hanger = new THREE.Matrix4().makeTranslation(fit.cx, roofY + 1.2, fit.cz);
    boxAt(steelB, 0.7, Math.max(2, roofY - boardY), 0.7, hanger, PAL.steel);
    const rim: RGB = [2.6, 1.85, 0.45];
    const hz = board * 0.5;
    const fy0 = boardY - faceH * 0.5, fy1 = boardY + faceH * 0.5;
    for (const sx of [1, -1]) {
      const x = fit.cx + sx * 0.5;
      const z0 = fit.cz - hz, z1 = fit.cz + hz;
      flatQuad(glowB,
        new THREE.Vector3(x, fy1, z0), new THREE.Vector3(x, fy1 + 0.22, z0),
        new THREE.Vector3(x, fy1 + 0.22, z1), new THREE.Vector3(x, fy1, z1), rim);
      flatQuad(glowB,
        new THREE.Vector3(x, fy0 - 0.22, z0), new THREE.Vector3(x, fy0, z0),
        new THREE.Vector3(x, fy0, z1), new THREE.Vector3(x, fy0 - 0.22, z1), rim);
    }
    const face = new THREE.BoxGeometry(0.85, faceH, board);
    face.translate(fit.cx, boardY, fit.cz);
    const boardMat = new THREE.MeshBasicMaterial({
      map: boardTexture(style),
      color: 0xffffff,
      side: THREE.FrontSide,
      fog: false,
      toneMapped: true,
    });
    boardMesh = new THREE.Mesh(face, boardMat);
    boardMesh.name = 'stadium-board';
    boardMesh.matrixAutoUpdate = false;
    group.add(boardMesh);
    meshes.push(boardMesh);
    tris += face.index!.count / 3;
  }

  // floodlight banks where the four spot lights actually are (floodLayout) + two end banks
  const floods = floodLayout(bounds);
  const banks: [number, number][] = [
    [floods.spots[0][0], floods.spots[0][2]], [floods.spots[1][0], floods.spots[1][2]],
    [floods.spots[2][0], floods.spots[2][2]], [floods.spots[3][0], floods.spots[3][2]],
    [fit.cx, fit.cz - fit.b * 0.28], [fit.cx, fit.cz + fit.b * 0.28],
  ];
  const rigM = new THREE.Matrix4();
  const rigPos = new THREE.Vector3(), rigTarget = new THREE.Vector3(fit.cx, 1, fit.cz);
  const lampC = new THREE.Color(style.lamp);
  const lampRGB: RGB = [lampC.r * 5.0, lampC.g * 4.6, lampC.b * 4.0];
  for (const [bx, bz] of banks) {
    rigPos.set(bx, (style.roof ? roofY - 2.2 : yTop + 8.4), bz);
    rigM.lookAt(rigPos, rigTarget, upVec);
    rigM.setPosition(rigPos);
    boxAt(steelB, 10, 0.55, 0.55, rigM.clone(), PAL.steel);
    for (let c = 0; c < 4; c++) {
      const off = (c - 1.5) * 2.4;
      const lampM = new THREE.Matrix4().copy(rigM);
      lampM.multiply(new THREE.Matrix4().makeTranslation(off, -0.55, 0));
      // the lamp face (emissive, over 1.0 so the bloom catches it) and its steel hood
      boxAt(glowB, 1.9, 0.85, 0.35, new THREE.Matrix4().copy(lampM).multiply(new THREE.Matrix4().makeTranslation(0, -0.2, 0.4)), lampRGB);
      boxAt(steelB, 2.1, 0.5, 1.3, new THREE.Matrix4().copy(lampM).multiply(new THREE.Matrix4().makeTranslation(0, 0.1, 0)), PAL.steel);
    }
  }
  // open-air: a lamp bank on top of each mast
  for (const m of masts) {
    boxAt(steelB, 1.1, 14, 1.1, new THREE.Matrix4().copy(m).multiply(new THREE.Matrix4().makeTranslation(0, -7.5, 0)), PAL.steel);
    boxAt(steelB, 7.5, 0.6, 0.9, new THREE.Matrix4().copy(m).multiply(new THREE.Matrix4().makeTranslation(0, 0.2, 0)), PAL.steel);
    for (let i = 0; i < 6; i++) {
      const off = (i - 2.5) * 1.2;
      boxAt(glowB, 1.0, 0.7, 0.3,
        new THREE.Matrix4().copy(m).multiply(new THREE.Matrix4().makeTranslation(off, -0.5, 0.45)), lampRGB);
    }
  }

  // moving heads hanging off the roof ring: a yoke and a lens, glowing (all in the glow/steel meshes)
  if (style.roof) {
    for (let i = 0; i < 24; i++) {
      const t = (i / 24) * Math.PI * 2;
      ringPoint(ring, t, sUpperTop + 6, roofY - 0.6, chA);
      const lensM = new THREE.Matrix4().makeTranslation(chA.x, chA.y - 0.45, chA.z)
        .multiply(new THREE.Matrix4().makeRotationY(-t));
      boxAt(steelB, 0.34, 0.6, 0.34, new THREE.Matrix4().copy(lensM).multiply(new THREE.Matrix4().makeTranslation(0, 0.35, 0)), PAL.steel);
      boxAt(glowB, 0.3, 0.14, 0.3, lensM, [lampC.r * 2.6, lampC.g * 2.4, lampC.b * 2.1]);
    }
  }

  // ---- assemble the four structure meshes ----------------------------------------------------
  // Cloned, not new programs: a clone with the same feature set reuses the compiled program. The
  // roof's soffit faces DOWN (the key light comes from above), so it needs an emissive lift to
  // read as a roof from inside the bowl rather than as a black void.
  const roofMat = mats.roofMat.clone();
  roofMat.name = 'venue-roof';
  roofMat.emissive = new THREE.Color(0x1a232f);
  roofMat.emissiveIntensity = 1.7;
  const steelMat = mats.trussMat.clone();
  steelMat.name = 'venue-steel';
  steelMat.color = new THREE.Color(0xffffff);
  steelMat.vertexColors = true;
  steelMat.metalness = 0.82;
  steelMat.roughness = 0.34;
  steelMat.emissive = new THREE.Color(0x1c2430);
  steelMat.emissiveIntensity = 0.55;
  addMesh(cb.build(), concreteMat, 'stadium-concrete', true);
  addMesh(steelB.build(), steelMat, 'stadium-steel');
  addMesh(glowB.build(), glowMat, 'stadium-glow');
  if (roofDeck) addMesh(roofDeck, roofMat, 'stadium-roof');

  // the LED ribbon: one mesh, both bands, a per-venue scrolling texture
  const rib = ribbonTexture(style);
  const ledMat = new THREE.MeshBasicMaterial({
    map: rib.tex, vertexColors: true, side: THREE.DoubleSide, fog: true,
    color: 0xffffff, toneMapped: true,
  });
  addMesh(ledB.build(), ledMat, 'stadium-led');

  // ---- crowd ----------------------------------------------------------------------------------
  const uniforms: CrowdUniforms = makeCrowdUniforms();
  const nearMat = nearActorMaterial(mats.crowd3d, uniforms);
  const atlas = crowdAtlasTexture();
  const farMat = impostorMaterial(atlas, uniforms);
  const actorGeo = nearActorGeometry();

  const rnd = makeRng(opts.seed ?? 0x51ad1c);
  const shades = [0x3d78d4, 0xd24a52, 0x2f9a4e, 0xe0a84a, 0x8a52d4, 0x3ab4c4, 0xe07a32, 0xe4e0d8, 0xc45a78, 0x5a6474];
  // barely greyed: a heavy lerp turned the whole bowl into one drab texture
  const greyMix = new THREE.Color(0x6a7078);
  const shadeCols = shades.map((h) => new THREE.Color(h).lerp(greyMix, 0.1));
  const target = opts.crowdTarget ?? CROWD_TARGET;
  const P = new THREE.Vector3();
  const dummy = new THREE.Object3D();

  // spacing that lands the crowd on its instance budget instead of a per-metre density
  const perRow: number[] = [];
  let totalRowLen = 0;
  for (let row = 0; row < rows; row++) {
    const p = ringPerimeter(ring, sRow[row] + STADIUM_RUN * 0.54, 64);
    perRow.push(p);
    totalRowLen += p;
  }
  // the upper deck rows count too
  const upperRow: number[] = [];
  for (let u = 0; u < UPPER_ROWS; u++) {
    const p = ringPerimeter(ring, sUpper0 + u * UPPER_RUN + UPPER_RUN * 0.5, 48);
    upperRow.push(p);
    totalRowLen += p * 0.72;
  }
  const spacing = Math.max(CROWD_MIN_SPACING, totalRowLen / Math.max(1, target));

  const secMat: number[][] = [], secCol: number[][] = [], secReact: number[][] = [];
  for (let s = 0; s < CROWD_SECTORS; s++) { secMat.push([]); secCol.push([]); secReact.push([]); }
  const farOff: number[] = [], farData: number[] = [], farCol: number[] = [];
  const aislePts: THREE.Vector3[] = [];

  const seat = (row: number, y: number, sMid: number, per: number, near: boolean, sp: number): void => {
    // metres along the wall. A t-table still clumps the corners: the flat is one chord.
    const loop = walkRing(ring, sMid, 0.4);
    const arcPer = loop.cum[loop.cum.length - 1] || per;
    const count = Math.max(12, Math.floor(arcPer / sp));
    const stagger = (row & 1) * (arcPer / count) * 0.5;
    aislePts.length = 0;
    for (let a = 0; a < AISLES; a++) {
      aislePts.push(ringPoint(ring, (a / AISLES) * Math.PI * 2, sMid, y, new THREE.Vector3()));
    }
    const mouth = new THREE.Vector3();
    if (row >= 1 && row <= 6) ringPoint(ring, Math.PI, sMid, y, mouth);
    for (let i = 0; i < count; i++) {
      let d = ((i + 0.5) / count) * arcPer + stagger;
      d = d % arcPer;
      if (d < 0) d += arcPer;
      pointOnRing(loop, d, y, P);
      // the mouth only — 0.09 rad of t was the whole side the wide camera looks at
      if (row >= 1 && row <= 6 && Math.hypot(P.x - mouth.x, P.z - mouth.z) < VOMITORY_HALF_M) continue;
      const jitter = (rnd() - 0.5) * 0.3;
      const rx = P.x - fit.cx, rz = P.z - fit.cz;
      const rl = Math.hypot(rx, rz) || 1;
      P.x += (rx / rl) * jitter;
      P.z += (rz / rl) * jitter;
      let tt = Math.atan2(P.z - fit.cz, P.x - fit.cx);
      if (tt < 0) tt += Math.PI * 2;
      if (near) {
        let inAisle = false;
        for (const ap of aislePts) {
          if (Math.hypot(P.x - ap.x, P.z - ap.z) < 0.75) { inAisle = true; break; }
        }
        if (inAisle) continue;
      }
      if (rnd() < 0.09) continue;                              // some empty seats
      const shade = rnd();
      const c = shadeCols[(rnd() * shadeCols.length) | 0].clone();
      c.multiplyScalar((0.9 + rnd() * 0.35) * (1 - 0.1 * (row / Math.max(1, rows))));
      const scale = 1.0 + rnd() * 0.28;
      if (near) {
        dummy.position.copy(P);
        dummy.lookAt(fit.cx + (P.x - fit.cx) * 0.2, P.y + 1.1, fit.cz + (P.z - fit.cz) * 0.2);
        dummy.rotateY(Math.PI);
        dummy.scale.setScalar(scale);
        dummy.updateMatrix();
        let sec = Math.floor((tt / (Math.PI * 2)) * CROWD_SECTORS);
        if (sec >= CROWD_SECTORS) sec = CROWD_SECTORS - 1;
        if (sec < 0) sec = 0;
        const m = secMat[sec];
        for (let e = 0; e < 16; e++) m.push(dummy.matrix.elements[e]);
        secCol[sec].push(c.r, c.g, c.b);
        // phase, eagerness, bowl angle, light seed
        secReact[sec].push(rnd(), rnd(), tt, rnd());
      } else {
        farOff.push(P.x, P.y, P.z);
        farData.push(scale, shade, tt, rnd());
        farCol.push(c.r, c.g, c.b);
      }
    }
  };

  // near rows keep the 7000-instance spacing; every row above is a 2-triangle billboard, so it can
  // be packed twice as tight for 1/29th of the triangles - that is what makes the bowl look full.
  const farSp = Math.max(0.45, spacing * 0.5);
  for (let row = 0; row < rows; row++) {
    const near = row < NEAR_ROWS;
    seat(row, yRow[row], sRow[row] + STADIUM_RUN * 0.54, perRow[row], near, near ? spacing : farSp);
  }
  for (let u = 0; u < UPPER_ROWS; u++) {
    seat(rows + u, yUpper0 + u * UPPER_RISE, sUpper0 + u * UPPER_RUN + UPPER_RUN * 0.5, upperRow[u], false, farSp);
  }

  // prefix of each buffer is a uniform subsample, so crowdFraction thins without opening a gap
  for (let s = 0; s < CROWD_SECTORS; s++) {
    const n = secCol[s].length / 3;
    if (n <= 1) continue;
    const order = spreadOrder(n);
    secMat[s] = takeSpread(secMat[s], 16, order);
    secCol[s] = takeSpread(secCol[s], 3, order);
    secReact[s] = takeSpread(secReact[s], 4, order);
  }

  // ---- near crowd: one InstancedMesh per sector, frustum culled on its own sphere -----------
  const nearMeshes: THREE.InstancedMesh[] = [];
  const perSector: number[] = [];
  let nearCount = 0;
  for (let s = 0; s < CROWD_SECTORS; s++) {
    const n = secCol[s].length / 3;
    if (n <= 0) { perSector.push(0); continue; }
    // each sector needs its OWN aReact buffer, so each gets its own (small) geometry copy
    const geo = actorGeo.clone();
    geo.setAttribute('aReact', new THREE.InstancedBufferAttribute(new Float32Array(secReact[s]), 4));
    const inst = new THREE.InstancedMesh(geo, nearMat, n);
    inst.instanceMatrix.array.set(secMat[s]);
    inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(secCol[s]), 3);
    inst.instanceMatrix.needsUpdate = true;
    inst.castShadow = false;
    inst.receiveShadow = false;
    inst.matrixAutoUpdate = false;
    inst.frustumCulled = true;
    inst.name = `crowd-near-q${s}`;
    inst.computeBoundingSphere();
    group.add(inst);
    nearMeshes.push(inst);
    perSector.push(n);
    nearCount += n;
  }

  // ---- far crowd: ONE draw call for every row above NEAR_ROWS plus the upper deck ------------
  const farCount = farData.length / 4;
  let farOffA: number[] = farOff, farDataA: number[] = farData, farColA: number[] = farCol;
  if (farCount > 1) {
    const order = spreadOrder(farCount);
    farOffA = takeSpread(farOff, 3, order);
    farDataA = takeSpread(farData, 4, order);
    farColA = takeSpread(farCol, 3, order);
  }
  const farMesh = buildImpostors(
    {
      offsets: new Float32Array(farOffA),
      data: new Float32Array(farDataA),
      colors: new Float32Array(farColA),
    },
    farMat, 'crowd-far',
  );
  group.add(farMesh);
  meshes.push(farMesh);
  // Same list the near sectors are on, so crowdFraction thins the upper deck too.
  // It is a Mesh + InstancedBufferGeometry; quality.ts writes geometry.instanceCount.
  nearMeshes.push(farMesh as unknown as THREE.InstancedMesh);
  tris += farCount * 2;

  scene.add(group);

  // ---- reaction bus --------------------------------------------------------------------------
  let vitals: StadiumResult['vitals'] = null;
  if (!opts.noVitals) {
    vitals = startCrowdVitals(uniforms, {
      onFrame: (dt) => {
        rib.tex.offset.x = (rib.tex.offset.x + dt * 0.035) % 1;
      },
    });
    // probe handle: the reaction bus, the venue's dressing and the crowd counts (no main.ts change
    // needed). `__VENUE.kick(level)` forces a reaction so a screenshot can show the stand on its feet.
    const w: any = typeof window !== 'undefined' ? window : null;
    if (w) {
      w.__VENUE = {
        state: () => vitals!.state(),
        style,
        crowd: { near: nearCount, far: farCount, perSector },
        forceStand: (v: number) => { uniforms.uStand.value = Math.max(0, Math.min(1, v)); },
        forceWave: (t: number) => { uniforms.uWaveAmp.value = 0.85; uniforms.uWaveTheta.value = t; },
        forceFlash: (v: number) => { uniforms.uFlash.value = Math.max(0, Math.min(1, v)); },
        tick: () => vitals!.tick(),
      };
    }
  }

  return {
    fit: {
      ...fit, rows, seg, perimeter, yTop, sTop,
      rise: (yTop - STADIUM_WALL_Y) / Math.max(1, rows - 1),
      run: sTop / Math.max(1, rows),
      y0: STADIUM_WALL_Y,
      camRows: rows,
    },
    style,
    crowdCount: nearCount + farCount,
    crowdInstances: nearMeshes,
    crowdPerSector: perSector,
    crowdFar: farCount,
    triangles: tris,
    crowdTriangles: nearCount * NEAR_ACTOR_TRIS + farCount * 2,
    meshes,
    group,
    vitals,
  };
}

// ---------------------------------------------------------------- helpers

/** Deterministic RNG (the crowd must be identical after a reload). */
function makeRng(seed: number): () => number {
  let s = (seed | 0) || 0x2545f491;
  return () => {
    s = (s * 1664525 + 1013904223) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

/** Kept for the checks: how many triangles one near actor costs. */
export const STADIUM_ACTOR_TRIS = NEAR_ACTOR_TRIS;
