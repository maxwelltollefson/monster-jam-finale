import * as THREE from 'three';

/**
 * Dirt roost / wheel dust.
 *
 * A single THREE.Points with a fixed-size pool. PointsMaterial cannot vary size per
 * particle, so this uses a tiny ShaderMaterial with three attributes:
 *   position : world position (dead particles are parked at y = -9999)
 *   aSize    : particle diameter in metres (converted to pixels in the vertex shader)
 *   aAlpha   : 0..1 life fade
 * Billing is CPU-side and sparse: only live slots are integrated, and the GPU buffers
 * are re-uploaded only on frames where something actually moved. Nothing here allocates
 * once the constructor has run.
 *
 * Tuning intent: the suspension now works through a lot of travel, so dust has to sell
 * it. Plumes are bigger and live ~1.8x longer, and damping is split into a weak linear
 * term (dust keeps drifting) plus a speed-dependent term (only the fast initial jet is
 * killed). That leaves the cloud hanging over the arena instead of vanishing.
 */

/** Pool capacity. 1400 slots is ~120 KB of typed arrays — cheap, and big landings stop clipping. */
const MAX_PARTICLES = 1400;
/** Parked particles are shoved far below the arena so they clip instead of drawing. */
const PARK_Y = -9999;
/** Resolution of the remaining-life histogram setCap() uses to pick which puffs to retire. */
const RETIRE_BUCKETS = 32;
/** Reference height used until setViewport() tells us the real one. */
const DEFAULT_HEIGHT = 1080;

// ------------------------------- tuning -------------------------------

/** Multiplies the `life` argument handed to emit(). */
const LIFE_SCALE = 1.75;
/** Absolute ceiling for one particle's life, seconds. */
const MAX_LIFE = 5;
/** Multiplies the `size` argument handed to emit(). Kept small so a puff is dirt, not a fog bank. */
const SIZE_SCALE = 0.62;
/** Hard bounds on a particle's birth diameter, metres. */
const MIN_SIZE = 0.08;
const MAX_SIZE = 1.15;
/** Constant velocity damping, s^-1. Deliberately low so old dust keeps drifting. */
const DRAG_LIN = 0.85;
/**
 * Speed-dependent damping, 1/m. Bites on a fast jet and barely touches slow dust, so a
 * roost decelerates hard then hangs. Swept against the old exp(-1.7dt) behaviour: 0.9
 * cost 40% of the plume height, 0.3 keeps the reach and still brakes the jet.
 */
const DRAG_QUAD = 0.3;
/** Downward pull, m/s^2. Dirt falls and lands; it does not hang as a cloud. */
const GRAVITY = 11;
/** Extra horizontal damping once a particle is lying on the floor, s^-1. */
const GROUND_DRAG = 3.4;
/** Dust stops falling a couple of centimetres above the surface it sampled. */
const GROUND_Y = 0.02;
/** Dirt brown (the roost). Tyre-pop smoke uses SMOKE_* so one pool can do both. */
const DIRT_R = 0.553, DIRT_G = 0.353, DIRT_B = 0.196;
/** Grey-white tyre smoke. Same draw call as the dirt — a per-particle colour, not a second material. */
const SMOKE_R = 0.86, SMOKE_G = 0.86, SMOKE_B = 0.84;
/** Slice of a particle's life spent fading in. */
const FADE_IN = 0.08;
/** Diameter multiplier at birth, and how much it grows across the particle's life. */
const SIZE_BIRTH = 0.8;
const SIZE_GROW = 0.28;

// ---- donut / cyclone smoke ring (emitSpinRing) ----
/** Yaw rate (rad/s) below which the ring stands down — the same bar the judges use for a spin. */
const SPIN_YAW_MIN = 0.55;
/** Radius (m) of the ring the four tyre corners cut: half the truck's track/wheelbase diagonal. */
const SPIN_RING_R = 1.95;

const VERT = /* glsl */ `
  attribute float aSize;
  attribute float aAlpha;
  attribute vec3 aColor;
  uniform float uPixelsPerMeter;
  varying float vAlpha;
  varying vec3 vColor;

  void main() {
    vAlpha = aAlpha;
    vColor = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    // world-space diameter -> screen pixels at this depth (big puffs near the camera
    // need more than the old 512 px ceiling)
    float dist = max(0.25, -mv.z);
    gl_PointSize = clamp(aSize * uPixelsPerMeter / dist, 1.0, 640.0);
  }
`;

const FRAG = /* glsl */ `
  uniform sampler2D uMap;
  uniform float uOpacity;
  varying float vAlpha;
  varying vec3 vColor;

  void main() {
    vec4 t = texture2D(uMap, gl_PointCoord);
    float a = t.a * vAlpha * uOpacity;
    vec2 q = gl_PointCoord - vec2(0.5);
    float disc = smoothstep(0.50, 0.16, length(q));
    a *= disc;
    if (a < 0.004) discard;
    gl_FragColor = vec4(vColor * t.rgb, a);
  }
`;

/** The Dust the page constructed. truck.ts calls puffTirePop on a tyre pop — no main.ts hook. */
let boundDust: Dust | null = null;

/**
 * One smoke puff at a world point. Used when a tyre pops: truck.ts already runs every
 * physics step and calls this; dust.update() (main.ts) integrates it. No new draw call.
 * Returns how many particles the pool took (0 if dust is not constructed yet).
 */
export function puffTirePop(x: number, y: number, z: number): number {
  return boundDust ? boundDust.emitPop(x, y, z) : 0;
}

export class Dust {
  /** The Points object added to the scene. */
  readonly points: THREE.Points;
  /** Pool capacity. */
  readonly max: number = MAX_PARTICLES;

  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly sizeAttr: THREE.BufferAttribute;
  private readonly alphaAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;

  private readonly pos: Float32Array;
  private readonly siz: Float32Array;
  private readonly alp: Float32Array;
  private readonly vel: Float32Array;
  private readonly life: Float32Array;
  private readonly life0: Float32Array;
  private readonly size0: Float32Array;
  private readonly alpha0: Float32Array;
  /** Per-particle RGB. Dirt by default; a tyre pop writes grey so the puff reads as smoke. */
  private readonly col: Float32Array;
  /** Per-particle gravity multiplier, so the spray has some spread without anyone floating. */
  private readonly gravMul: Float32Array;
  /** 1 once a grain has landed on the dirt. */
  private readonly grounded: Uint8Array;
  private readonly scene: THREE.Scene;
  /** Live terrain positions (the dirt mesh). Null until the mesh exists. */
  private groundPos: Float32Array | null = null;
  private gCols = 0;
  private gRows = 0;
  private gX0 = 0;
  private gZ0 = 0;
  private gCellX = 1;
  private gCellZ = 1;

  /** Slot indices of live particles, and the stack of reusable slots. */
  private readonly live: number[] = [];
  private readonly free: number[] = [];
  private dirty = false;
  /**
   * Live-particle ceiling for the frame budget (QualityManager.applyDust → setCap).
   *
   * The pool below (`max`, MAX_PARTICLES slots) is the allocation; this is how much of it the
   * current preset is allowed to keep alive. On the phone presets the quality ladder asks for
   * 50 % / 35 % of the pool: every live particle is CPU work in update() AND three more
   * attribute uploads per frame, so half the pool is half the dust bill for a plume the 1x
   * render barely resolves. Before this existed `max` was readonly and the cap was a no-op, so
   * main.ts had to halve the update RATE instead (which it still does).
   */
  private cap = MAX_PARTICLES;
  /** Scratch histogram for setCap(), allocated once with the pool so a cap change allocates nothing. */
  private readonly retireHist = new Int32Array(RETIRE_BUCKETS);

  private vpHeight = DEFAULT_HEIGHT;
  private vpPixelRatio = 1;
  private lastPpm = -1;
  /** Round-robin cursor over the four tyre corners for emitSpinRing (no allocation). */
  private spinCorner = 0;

  constructor(scene: THREE.Scene, sprite: THREE.Texture) {
    this.pos = new Float32Array(MAX_PARTICLES * 3);
    this.vel = new Float32Array(MAX_PARTICLES * 3);
    this.siz = new Float32Array(MAX_PARTICLES);
    this.alp = new Float32Array(MAX_PARTICLES);
    this.life = new Float32Array(MAX_PARTICLES);
    this.life0 = new Float32Array(MAX_PARTICLES);
    this.size0 = new Float32Array(MAX_PARTICLES);
    this.alpha0 = new Float32Array(MAX_PARTICLES);
    this.col = new Float32Array(MAX_PARTICLES * 3);
    this.gravMul = new Float32Array(MAX_PARTICLES);
    this.grounded = new Uint8Array(MAX_PARTICLES);
    this.scene = scene;

    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.pos[i * 3 + 1] = PARK_Y;
      this.col[i * 3] = DIRT_R;
      this.col[i * 3 + 1] = DIRT_G;
      this.col[i * 3 + 2] = DIRT_B;
      this.free.push(MAX_PARTICLES - 1 - i); // slot 0 is popped first
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.siz, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alp, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aColor', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1e5);
    this.geo = geo;
    this.posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
    this.sizeAttr = geo.getAttribute('aSize') as THREE.BufferAttribute;
    this.alphaAttr = geo.getAttribute('aAlpha') as THREE.BufferAttribute;
    this.colAttr = geo.getAttribute('aColor') as THREE.BufferAttribute;

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: sprite },
        uOpacity: { value: 0.78 },
        uPixelsPerMeter: { value: 900 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.NormalBlending,
      toneMapped: false,
    });
    this.mat = mat;

    const points = new THREE.Points(geo, mat);
    // particles move all over the arena; a stale bounding sphere would pop the whole cloud
    points.frustumCulled = false;
    points.matrixAutoUpdate = false;
    points.name = 'dust';
    this.points = points;
    scene.add(points);

    if (typeof window !== 'undefined') {
      this.vpHeight = window.innerHeight || DEFAULT_HEIGHT;
      this.vpPixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    }
    boundDust = this;
  }

  /** Tell the system how big the framebuffer is so point sizes stay in metres. */
  setViewport(heightCssPixels: number, pixelRatio: number) {
    this.vpHeight = Math.max(1, heightCssPixels);
    this.vpPixelRatio = Math.max(0.25, pixelRatio);
    this.lastPpm = -1; // force a uniform refresh next update
  }

  /** Number of particles currently alive. */
  get alive(): number {
    return this.live.length;
  }

  /** Live-particle ceiling the current preset is allowed to keep (see `cap`). */
  get capNow(): number {
    return this.cap;
  }

  /**
   * Set the live-particle ceiling (QualityManager.applyDust passes pool * dustFraction).
   * Lowering it retires the OLDEST excess immediately rather than waiting for them to expire, so
   * the saving starts on the frame the preset changes. Never raises above the pool.
   */
  setCap(n: number): void {
    const next = Math.max(0, Math.min(MAX_PARTICLES, Math.round(Number(n))));
    if (!Number.isFinite(next)) return;
    this.cap = next;
    const excess = this.live.length - next;
    if (excess <= 0) return;
    // Retire the oldest, never the newest. `live` is unordered (dead slots are swap-removed by
    // update()), so age is read off the particle itself: the smallest remaining share of its own
    // life IS the oldest. A particle 90 % through its life is already faded to almost nothing in
    // the shader (alpha tails off with the life fraction), so dropping it is invisible, while
    // dropping the newest would delete a fresh, fully opaque puff out of mid-air. One histogram
    // pass finds the cutoff, a second removes exactly `excess` slots; the histogram is allocated
    // with the pool, so this allocates nothing, and it only runs when a preset changes.
    const hist = this.retireHist;
    hist.fill(0);
    for (let k = 0; k < this.live.length; k++) hist[this.retireBucket(this.live[k])]++;
    let acc = 0;
    let cut = 0;
    while (cut < RETIRE_BUCKETS - 1 && acc + hist[cut] < excess) {
      acc += hist[cut];
      cut++;
    }
    let need = excess - acc;      // how many to take out of the cutoff bucket itself
    let k = 0;
    while (k < this.live.length) {
      const i = this.live[k];
      const b = this.retireBucket(i);
      if (b < cut || (b === cut && need > 0)) {
        if (b === cut) need--;
        this.park(i);
        this.free.push(i);
        this.live[k] = this.live[this.live.length - 1];
        this.live.pop();
        continue;                 // re-examine the slot we just swapped in
      }
      k++;
    }
    this.dirty = true;
    // Upload the parked slots NOW: a retired puff must not be drawn one more frame, and main.ts
    // only calls update() every other frame on the phone presets.
    this.flush();
  }

  /**
   * Spawn one particle. Silently dropped when the pool is full.
   * `size` is a diameter in metres and `life` is in seconds; both are multiplied by the
   * module tuning constants before they take effect. One call throws a small cluster so a
   * tyre reads as a volume of dirt, still inside this pool (the phone cap is the limit).
   */
  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, life: number): void {
    this.spawn(x, y, z, vx, vy, vz, size, life);
    if (this.live.length >= this.cap) return;
    const jx = (Math.random() - 0.5) * 0.28;
    const jz = (Math.random() - 0.5) * 0.28;
    this.spawn(
      x + jx, y + Math.random() * 0.06, z + jz,
      vx + (Math.random() - 0.5) * 1.6,
      vy * (0.55 + Math.random() * 0.5),
      vz + (Math.random() - 0.5) * 1.6,
      size * (0.42 + Math.random() * 0.22),
      life * (0.65 + Math.random() * 0.3),
    );
    if (this.live.length >= this.cap) return;
    this.spawn(
      x - jx * 0.7, y + Math.random() * 0.1, z - jz * 0.7,
      vx + (Math.random() - 0.5) * 1.8,
      vy * (0.7 + Math.random() * 0.45),
      vz + (Math.random() - 0.5) * 1.8,
      size * (0.35 + Math.random() * 0.2),
      life * (0.55 + Math.random() * 0.35),
    );
  }

  private spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, life: number, cr = DIRT_R, cg = DIRT_G, cb = DIRT_B): void {
    if (this.live.length >= this.cap) return;
    const i = this.free.pop();
    if (i === undefined) return;
    const p3 = i * 3;
    this.pos[p3] = x;
    this.pos[p3 + 1] = y;
    this.pos[p3 + 2] = z;
    this.vel[p3] = vx;
    this.vel[p3 + 1] = vy;
    this.vel[p3 + 2] = vz;

    const s = Math.min(MAX_SIZE, Math.max(MIN_SIZE, size * SIZE_SCALE));
    this.size0[i] = s;
    this.siz[i] = s * SIZE_BIRTH;

    const l = Math.min(MAX_LIFE, Math.max(0.05, life * LIFE_SCALE));
    this.life0[i] = l;
    this.life[i] = l;

    const dim = 1 / (1 + 0.35 * Math.max(0, s - 0.55));
    this.alpha0[i] = dim * (0.72 + Math.random() * 0.28);
    this.alp[i] = 0;
    this.col[i * 3] = cr;
    this.col[i * 3 + 1] = cg;
    this.col[i * 3 + 2] = cb;
    this.gravMul[i] = 0.88 + Math.random() * 0.28;
    this.grounded[i] = 0;
    this.live.push(i);
    this.dirty = true;
  }

  /**
   * Fire a fan-shaped burst of dust from (x, y, z) heading along the horizontal direction
   * (dirX, dirZ). `strength` is a 0..2 multiplier: ~0.4 a light scoot, 1 a hard roost,
   * 1.6 a bottom-out or a heavy landing.
   * Returns how many particles the pool accepted (0 when every slot is busy).
   */
  emitPlume(x: number, y: number, z: number, dirX: number, dirZ: number, strength = 1): number {
    const s = Math.max(0, Math.min(2, strength));

    let dx = dirX;
    let dz = dirZ;
    const len = Math.sqrt(dx * dx + dz * dz);
    if (len < 1e-4) {
      // degenerate heading: throw the plume somewhere rather than nowhere
      const a = Math.random() * Math.PI * 2;
      dx = Math.cos(a);
      dz = Math.sin(a);
    } else {
      dx /= len;
      dz /= len;
    }

    const before = this.live.length;
    const heading = Math.atan2(dz, dx);
    const count = Math.round(5 + 9 * s);
    const spread = 0.5 + 0.45 * s; // half-angle of the fan, radians
    const jet = 1.1 + 3.4 * s; // sideways punch
    const lift = 0.8 + 1.7 * s; // how high the plume climbs
    const jitter = 0.35 + 0.3 * s; // spawn radius around the given point

    for (let n = 0; n < count; n++) {
      const a = heading + (Math.random() * 2 - 1) * spread;
      const out = jet * (0.45 + Math.random() * 0.8);
      const r = Math.random() * jitter;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      this.emit(
        x + ca * r,
        y + Math.random() * 0.22,
        z + sa * r,
        ca * out,
        lift * (0.5 + Math.random() * 0.85),
        sa * out,
        (0.7 + 0.55 * s) * (0.8 + Math.random() * 0.65),
        (0.95 + 0.85 * s) * (0.8 + Math.random() * 0.5),
      );
    }
    return this.live.length - before;
  }

  /**
   * TYRE POP — one grey puff at the hub. A handful of particles, mostly upward, short-lived,
   * so it reads as the tyre letting go and not as a dirt roost. Same Points object as the
   * dirt (no second draw call). The truck calls this once, on the step the tyre pops.
   */
  emitPop(x: number, y: number, z: number): number {
    const before = this.live.length;
    for (let n = 0; n < 8; n++) {
      const a = Math.random() * Math.PI * 2;
      const out = 0.35 + Math.random() * 1.15;
      this.spawn(
        x + Math.cos(a) * 0.12,
        y + 0.15 + Math.random() * 0.2,
        z + Math.sin(a) * 0.12,
        Math.cos(a) * out,
        2.4 + Math.random() * 2.2,
        Math.sin(a) * out,
        1.05 + Math.random() * 0.55,
        0.42 + Math.random() * 0.28,
        SMOKE_R, SMOKE_G, SMOKE_B,
      );
    }
    return this.live.length - before;
  }

  /**
   * DONUT / CYCLONE SMOKE RING — the four tyres sweeping dirt as the truck pivots on the spot.
   *
   * Driven entirely by the physics the judges measure (the body's yaw rate and the tyre slip), no
   * scripted animation: each call throws a puff off ONE of the four tyre corners — the corners are
   * walked round-robin and placed from the body heading, so as the truck rotates the puffs trace
   * the ring the tyres are actually cutting, and each puff leaves the tyre TANGENTIALLY (the way
   * a sliding tyre throws dirt) with a little outward drift and almost no lift, which is what a
   * donut's ground-hugging smoke skirt looks like.
   *
   * Perf: at most `budget` particles per call, nothing allocated, and the ring stands down when
   * the pool is already 80 % full so a donut can never starve the landings and crush puffs that
   * the frame budget is really there for. Call it once per physics step while the truck is
   * spinning; it is a no-op (one compare) when it is not.
   */
  emitSpinRing(
    cx: number, cy: number, cz: number, fx: number, fz: number,
    yawRate: number, slip: number, speedMps: number, dt: number, budget = 2,
  ): number {
    const w = Math.abs(yawRate);
    if (!(w > SPIN_YAW_MIN) || !(dt > 0)) { this.spinCorner = 0; return 0; }
    if (this.live.length > this.cap * 0.8) return 0;      // leave the pool for landings / crushes
    // the heading is the body's own forward; the ring radius is the tyre track of the truck
    const head = Math.atan2(fx, fz);
    const spinSign = yawRate >= 0 ? 1 : -1;
    // how hard the tyres are throwing: the surface speed round the ring plus the measured slip
    const jet = Math.min(6.5, w * SPIN_RING_R * 0.55 + Math.min(2, Math.max(0, slip)) * 1.2 + speedMps * 0.05);
    if (!(jet > 0.4)) return 0;
    const before = this.live.length;
    // THE DIG: the ring has to BITE as the donut is fanned into a cyclone. `dig` is the measured
    // yaw rate above the spin gate, so a slow 1.0-1.5 rad/s donut still gets the two-puff skirt
    // while a 2.5-3.5 rad/s cyclone buys a third puff, bigger and longer-lived particles, and a
    // slightly tighter ring (the truck is pivoting harder, not drifting wider) — the visual
    // signal that the truck is digging in, driven by physics and not by a timer.
    const dig = Math.min(1, Math.max(0, (w - SPIN_YAW_MIN) / 1.6));
    const puffs = budget + (dig > 0.55 ? 1 : 0);
    // the tyre corners sit at +-45 deg off the heading on the ring
    const CORNERS = 4;
    for (let n = 0; n < puffs; n++) {
      const c = this.spinCorner;
      this.spinCorner = (this.spinCorner + 1) % CORNERS;
      const ang = head + (c % 2 === 0 ? 1 : -1) * Math.PI * 0.25 + (c < 2 ? 0 : Math.PI);
      const rx = Math.sin(ang), rz = Math.cos(ang);          // outward radial, unit
      const r = SPIN_RING_R * (1 - dig * 0.12) * (0.86 + Math.random() * 0.28);
      const tx = rz * spinSign, tz = -rx * spinSign;          // tangential, in the spin's sense
      const out = jet * (0.25 + Math.random() * 0.35);
      const tan = jet * (0.75 + Math.random() * 0.5);
      this.emit(
        cx + rx * r,
        cy + Math.random() * 0.25,
        cz + rz * r,
        rx * out + tx * tan,
        0.35 + Math.random() * 0.85 + jet * 0.06,             // ground-hugging: a donut is a skirt
        rz * out + tz * tan,
        (0.95 + Math.random() * 0.7) * (0.75 + Math.min(1, jet / 5) * 0.6) * (1 + dig * 0.45),
        (1.15 + Math.random() * 0.75) * (0.8 + Math.min(1, jet / 6) * 0.5) * (1 + dig * 0.35),
      );
    }
    return this.live.length - before;
  }

  /** Integrate every live particle and upload the changed buffers. */
  update(dt: number, camera: THREE.Camera): void {
    this.syncPointScale(camera);
    this.bindGround();
    const d = Math.min(Math.max(dt, 0), 0.1);
    if (d > 0 && this.live.length > 0) {
      const linDrag = Math.exp(-d * DRAG_LIN);
      const groundDrag = Math.exp(-d * GROUND_DRAG);
      const gravStep = GRAVITY * d;
      let k = 0;
      while (k < this.live.length) {
        const i = this.live[k];
        const l = this.life[i] - d;
        if (l <= 0) {
          this.park(i);
          this.live[k] = this.live[this.live.length - 1];
          this.live.pop();
          this.free.push(i);
          continue;
        }
        this.life[i] = l;
        const p3 = i * 3;
        let vx = this.vel[p3];
        let vy = this.vel[p3 + 1];
        let vz = this.vel[p3 + 2];

        const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
        const damp = linDrag / (1 + DRAG_QUAD * speed * d);
        vx *= damp;
        vy = vy * damp - gravStep * this.gravMul[i];
        vz *= damp;

        const px = this.pos[p3] + vx * d;
        let py = this.pos[p3 + 1] + vy * d;
        const pz = this.pos[p3 + 2] + vz * d;
        const floor = this.groundY(px, pz) + 0.02;
        if (py <= floor && vy <= 0.4) {
          py = floor;
          vy = 0;
          vx *= groundDrag;
          vz *= groundDrag;
          this.grounded[i] = 1;
        } else if (this.grounded[i] && py > floor + 0.12) {
          this.grounded[i] = 0;
        }
        this.vel[p3] = vx;
        this.vel[p3 + 1] = vy;
        this.vel[p3 + 2] = vz;
        this.pos[p3] = px;
        this.pos[p3 + 1] = py;
        this.pos[p3 + 2] = pz;

        const t = 1 - l / this.life0[i];
        const fadeIn = t < FADE_IN ? t / FADE_IN : 1;
        const fadeOut = 1 - t;
        this.alp[i] = this.alpha0[i] * fadeIn * fadeOut * (0.45 + 0.55 * fadeOut);
        const grow = this.size0[i] * (SIZE_BIRTH + SIZE_GROW * t);
        this.siz[i] = this.grounded[i] ? Math.min(grow, this.size0[i] * 0.55) : grow;
        k++;
      }
      this.dirty = true;
    }
    if (this.dirty) this.flush();
  }

  /** Kill every particle immediately. */
  clear(): void {
    for (let k = 0; k < this.live.length; k++) {
      const i = this.live[k];
      this.park(i);
      this.free.push(i);
    }
    this.live.length = 0;
    this.dirty = true;
    this.flush();
  }

  dispose(): void {
    this.geo.dispose();
    this.mat.dispose();
    if (this.points.parent) this.points.parent.remove(this.points);
  }

  // ---------- internals ----------

  /**
   * Bucket of a live particle's REMAINING life: 0 = about to expire (the oldest, and the least
   * visible — the shader has already faded it out), RETIRE_BUCKETS-1 = just spawned.
   */
  private retireBucket(i: number): number {
    const l0 = this.life0[i];
    const f = l0 > 0 ? this.life[i] / l0 : 0;
    const b = (f * RETIRE_BUCKETS) | 0;
    return b < 0 ? 0 : b >= RETIRE_BUCKETS ? RETIRE_BUCKETS - 1 : b;
  }

  private park(i: number): void {
    const p3 = i * 3;
    this.pos[p3] = 0;
    this.pos[p3 + 1] = PARK_Y;
    this.pos[p3 + 2] = 0;
    this.vel[p3] = 0;
    this.vel[p3 + 1] = 0;
    this.vel[p3 + 2] = 0;
    this.siz[i] = 0;
    this.alp[i] = 0;
    this.life[i] = 0;
    this.life0[i] = 0;
    this.gravMul[i] = 1;
    this.grounded[i] = 0;
  }

  private flush(): void {
    this.dirty = false;
    this.posAttr.needsUpdate = true;
    this.sizeAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
  }

  /** Sample the live dirt mesh. Nearest-cell bilinear, no allocation. */
  private bindGround(): void {
    if (this.groundPos) return;
    const mesh = this.scene.getObjectByName('terrain') as THREE.Mesh | undefined;
    const attr = mesh?.geometry?.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!attr || attr.count < 4) return;
    const p = attr.array as Float32Array;
    const n = attr.count;
    const z0 = p[2];
    let cols = 1;
    while (cols < n && Math.abs(p[cols * 3 + 2] - z0) < 1e-3) cols++;
    if (cols < 2 || n % cols !== 0) return;
    const cellX = p[3] - p[0];
    const cellZ = p[cols * 3 + 2] - z0;
    if (!(cellX > 1e-4) || !(cellZ > 1e-4)) return;
    this.groundPos = p;
    this.gCols = cols;
    this.gRows = n / cols;
    this.gX0 = p[0];
    this.gZ0 = z0;
    this.gCellX = cellX;
    this.gCellZ = cellZ;
  }

  private groundY(x: number, z: number): number {
    const p = this.groundPos;
    if (!p) return GROUND_Y;
    const fx = (x - this.gX0) / this.gCellX;
    const fz = (z - this.gZ0) / this.gCellZ;
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    if (i < 0 || j < 0 || i >= this.gCols - 1 || j >= this.gRows - 1) return GROUND_Y;
    const tx = fx - i;
    const tz = fz - j;
    const cols = this.gCols;
    const h = (ii: number, jj: number): number => p[(jj * cols + ii) * 3 + 1];
    const a = h(i, j) * (1 - tx) + h(i + 1, j) * tx;
    const b = h(i, j + 1) * (1 - tx) + h(i + 1, j + 1) * tx;
    return a * (1 - tz) + b * tz;
  }

  /** Keeps the metres -> pixels factor in step with camera FOV and framebuffer height. */
  private syncPointScale(camera: THREE.Camera): void {
    const cam = camera as THREE.PerspectiveCamera;
    const fov = typeof cam.fov === 'number' && cam.fov > 1 ? cam.fov : 60;
    const hPx = this.vpHeight * this.vpPixelRatio;
    const ppm = (hPx * 0.5) / Math.tan((fov * Math.PI) / 360);
    if (Math.abs(ppm - this.lastPpm) > 0.5) {
      this.lastPpm = ppm;
      this.mat.uniforms.uPixelsPerMeter.value = ppm;
    }
  }
}
