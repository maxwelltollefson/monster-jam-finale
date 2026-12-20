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
 * are re-uploaded only on frames where something actually moved.
 */

const MAX_PARTICLES = 900;
/** Parked particles are shoved far below the arena so they clip instead of drawing. */
const PARK_Y = -9999;
/** Reference height used until setViewport() tells us the real one. */
const DEFAULT_HEIGHT = 1080;

const VERT = /* glsl */ `
  attribute float aSize;
  attribute float aAlpha;
  uniform float uPixelsPerMeter;
  varying float vAlpha;

  void main() {
    vAlpha = aAlpha;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    // world-space diameter -> screen pixels at this depth
    float dist = max(0.25, -mv.z);
    gl_PointSize = clamp(aSize * uPixelsPerMeter / dist, 1.0, 512.0);
  }
`;

const FRAG = /* glsl */ `
  uniform sampler2D uMap;
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vAlpha;

  void main() {
    vec4 t = texture2D(uMap, gl_PointCoord);
    float a = t.a * vAlpha * uOpacity;
    if (a < 0.004) discard;
    gl_FragColor = vec4(uColor * t.rgb, a);
  }
`;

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

  private readonly pos: Float32Array;
  private readonly siz: Float32Array;
  private readonly alp: Float32Array;
  private readonly vel: Float32Array;
  private readonly life: Float32Array;
  private readonly life0: Float32Array;
  private readonly size0: Float32Array;
  private readonly alpha0: Float32Array;

  /** Slot indices of live particles, and the stack of reusable slots. */
  private readonly live: number[] = [];
  private readonly free: number[] = [];
  private dirty = false;

  private vpHeight = DEFAULT_HEIGHT;
  private vpPixelRatio = 1;
  private lastPpm = -1;

  constructor(scene: THREE.Scene, sprite: THREE.Texture) {
    this.pos = new Float32Array(MAX_PARTICLES * 3);
    this.vel = new Float32Array(MAX_PARTICLES * 3);
    this.siz = new Float32Array(MAX_PARTICLES);
    this.alp = new Float32Array(MAX_PARTICLES);
    this.life = new Float32Array(MAX_PARTICLES);
    this.life0 = new Float32Array(MAX_PARTICLES);
    this.size0 = new Float32Array(MAX_PARTICLES);
    this.alpha0 = new Float32Array(MAX_PARTICLES);

    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.pos[i * 3 + 1] = PARK_Y;
      this.free.push(MAX_PARTICLES - 1 - i); // slot 0 is popped first
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.siz, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alp, 1).setUsage(THREE.DynamicDrawUsage));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1e5);
    this.geo = geo;
    this.posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
    this.sizeAttr = geo.getAttribute('aSize') as THREE.BufferAttribute;
    this.alphaAttr = geo.getAttribute('aAlpha') as THREE.BufferAttribute;

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: sprite },
        uColor: { value: new THREE.Color(0xd9c6a8) },
        uOpacity: { value: 0.55 },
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

  /** Spawn one particle. Silently dropped when the pool is full. */
  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, life: number): void {
    const i = this.free.pop();
    if (i === undefined) return;
    const p3 = i * 3;
    this.pos[p3] = x;
    this.pos[p3 + 1] = y;
    this.pos[p3 + 2] = z;
    this.vel[p3] = vx;
    this.vel[p3 + 1] = vy;
    this.vel[p3 + 2] = vz;
    const s = Math.max(0.05, size);
    this.size0[i] = s;
    this.siz[i] = s * 0.55; // starts tight, blooms outward
    const l = Math.max(0.05, life);
    this.life0[i] = l;
    this.life[i] = l;
    this.alpha0[i] = 0.6 + Math.random() * 0.4;
    this.alp[i] = 0;
    this.live.push(i);
    this.dirty = true;
  }

  /** Integrate every live particle and upload the changed buffers. */
  update(dt: number, camera: THREE.Camera): void {
    this.syncPointScale(camera);
    const d = Math.min(Math.max(dt, 0), 0.1);
    if (d > 0 && this.live.length > 0) {
      const drag = Math.exp(-d * 1.7);
      let k = 0;
      while (k < this.live.length) {
        const i = this.live[k];
        const l = this.life[i] - d;
        if (l <= 0) {
          this.park(i);
          this.live[k] = this.live[this.live.length - 1];
          this.live.pop();
          this.free.push(i);
          continue; // re-examine the slot we just swapped in
        }
        this.life[i] = l;
        const p3 = i * 3;
        const vx = this.vel[p3] * drag;
        const vy = this.vel[p3 + 1] * drag - 0.85 * d;
        const vz = this.vel[p3 + 2] * drag;
        this.vel[p3] = vx;
        this.vel[p3 + 1] = vy;
        this.vel[p3 + 2] = vz;

        let px = this.pos[p3] + vx * d;
        let py = this.pos[p3 + 1] + vy * d;
        let pz = this.pos[p3 + 2] + vz * d;
        if (py < 0.04) { // settle on the arena floor instead of sinking through it
          py = 0.04;
          this.vel[p3 + 1] = 0;
        }
        this.pos[p3] = px;
        this.pos[p3 + 1] = py;
        this.pos[p3 + 2] = pz;

        const t = 1 - l / this.life0[i]; // 0 -> 1 over the particle's life
        const fadeIn = t < 0.1 ? t / 0.1 : 1;
        const fadeOut = 1 - t;
        this.alp[i] = this.alpha0[i] * fadeIn * fadeOut * fadeOut;
        this.siz[i] = this.size0[i] * (0.55 + 1.05 * t); // expands as it thins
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
  }

  private flush(): void {
    this.dirty = false;
    this.posAttr.needsUpdate = true;
    this.sizeAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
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
