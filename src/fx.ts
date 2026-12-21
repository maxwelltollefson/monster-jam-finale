import * as THREE from 'three';

// ------------------------------------------------------------- fireworks ----

const MAX_P = 1400;

export class Fireworks {
  private geo: THREE.BufferGeometry;
  private pos: Float32Array;
  private col: Float32Array;
  private vel: Float32Array;
  private life: Float32Array;
  private maxLife: Float32Array;
  private cursor = 0;
  private mesh: THREE.Points;
  /**
   * Live sparks. Nothing fires until a run ENDS (main.ts bursts four shells from the scorecard),
   * but the old update() walked all 1,400 slots every frame and the Points was submitted to the
   * GPU every frame with `frustumCulled = false` — 1,400 vertex shader invocations per frame for
   * a buffer in which every particle sits at y = -999. The counter makes both free: no loop, and
   * the object is invisible (skipped by the renderer entirely) whenever the sky is empty.
   */
  private aliveCount = 0;

  constructor(scene: THREE.Scene) {
    this.pos = new Float32Array(MAX_P * 3);
    this.col = new Float32Array(MAX_P * 3);
    this.vel = new Float32Array(MAX_P * 3);
    this.life = new Float32Array(MAX_P);
    this.maxLife = new Float32Array(MAX_P);
    for (let i = 0; i < MAX_P; i++) this.pos[i * 3 + 1] = -999;

    this.geo = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(this.pos, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    const ca = new THREE.BufferAttribute(this.col, 3);
    ca.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', pa);
    this.geo.setAttribute('color', ca);

    const mat = new THREE.PointsMaterial({
      size: 0.38, sizeAttenuation: true, vertexColors: true,
      transparent: true, opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.mesh = new THREE.Points(this.geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.name = 'fireworks';
    this.mesh.visible = false;          // nothing has fired yet
    scene.add(this.mesh);
  }

  /** Sparks currently in the air (0 = nothing drawn, nothing integrated). */
  get alive(): number {
    return this.aliveCount;
  }

  burst(x: number, y: number, z: number, color: THREE.Color, count = 260, speed = 15) {
    for (let n = 0; n < count; n++) {
      const i = this.cursor;
      this.cursor = (this.cursor + 1) % MAX_P;
      if (this.life[i] <= 0) this.aliveCount++;      // a slot that was already burning is reused, not added
      this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      const sp = speed * (0.35 + Math.random() * 0.75);
      this.vel[i * 3] = Math.sin(phi) * Math.cos(theta) * sp;
      this.vel[i * 3 + 1] = Math.cos(phi) * sp * 0.85 + 3;
      this.vel[i * 3 + 2] = Math.sin(phi) * Math.sin(theta) * sp;
      const life = 1.0 + Math.random() * 1.1;
      this.life[i] = life;
      this.maxLife[i] = life;
      const jitter = 0.75 + Math.random() * 0.45;
      this.col[i * 3] = color.r * jitter;
      this.col[i * 3 + 1] = color.g * jitter;
      this.col[i * 3 + 2] = color.b * jitter;
    }
    if (this.aliveCount > 0 && !this.mesh.visible) this.mesh.visible = true;
    (this.geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  }

  update(dt: number) {
    if (this.aliveCount <= 0) {
      // idle: no loop over 1,400 slots, and the Points is not even submitted
      if (this.mesh.visible) this.mesh.visible = false;
      return;
    }
    const pos = this.pos, vel = this.vel, life = this.life, col = this.col;
    let any = false;
    for (let i = 0; i < MAX_P; i++) {
      if (life[i] <= 0) continue;
      any = true;
      life[i] -= dt;
      if (life[i] <= 0) {
        this.aliveCount--;
        pos[i * 3 + 1] = -999;
        col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = 0;
        continue;
      }
      vel[i * 3 + 1] -= 9.81 * dt * 0.55;
      vel[i * 3] *= 1 - 0.9 * dt;
      vel[i * 3 + 2] *= 1 - 0.9 * dt;
      pos[i * 3] += vel[i * 3] * dt;
      pos[i * 3 + 1] += vel[i * 3 + 1] * dt;
      pos[i * 3 + 2] += vel[i * 3 + 2] * dt;
      const f = life[i] / this.maxLife[i];
      col[i * 3] *= 0.2 + f * 0.8 + 0.02;
      col[i * 3 + 1] *= 0.2 + f * 0.8 + 0.02;
      col[i * 3 + 2] *= 0.2 + f * 0.8 + 0.02;
    }
    if (this.aliveCount <= 0) {
      this.aliveCount = 0;
      this.mesh.visible = false;
    }
    if (any) {
      (this.geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    }
  }
}

// ---------------------------------------------------------------- replay ----

export interface ReplayFrame { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number; }

export class Replay {
  private buf: Float32Array;
  private cap: number;
  private head = 0;
  private len = 0;
  private playPtr = 0;
  private playTime = 0;
  playing = false;

  constructor(seconds = 16, hz = 120) {
    this.cap = Math.round(seconds * hz);
    this.buf = new Float32Array(this.cap * 7);
  }

  push(x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number) {
    if (this.playing) return;
    const o = this.head * 7;
    this.buf[o] = x; this.buf[o + 1] = y; this.buf[o + 2] = z;
    this.buf[o + 3] = qx; this.buf[o + 4] = qy; this.buf[o + 5] = qz; this.buf[o + 6] = qw;
    this.head = (this.head + 1) % this.cap;
    this.len = Math.min(this.cap, this.len + 1);
  }

  get hasFootage() { return this.len > 60; }

  start(seconds = 12) {
    if (!this.hasFootage) return false;
    this.playing = true;
    this.playPtr = 0;
    this.playTime = 0;
    this.playFrames = Math.min(this.len - 1, Math.round(seconds * 120));
    return true;
  }

  private playFrames = 0;

  /** Advance playback and hand back the interpolated frame. */
  sample(dt: number, hz = 120): ReplayFrame | null {
    if (!this.playing) return null;
    this.playTime += dt;
    const idx = Math.floor(this.playTime * hz);
    if (idx >= this.playFrames) { this.playing = false; return null; }
    const start = (this.head - this.len + this.cap) % this.cap;
    const a = (start + Math.min(idx, this.len - 1)) % this.cap;
    const b = (start + Math.min(idx + 1, this.len - 1)) % this.cap;
    const f = this.playTime * hz - idx;
    const oa = a * 7, ob = b * 7;
    const lerp = (p: number) => this.buf[oa + p] + (this.buf[ob + p] - this.buf[oa + p]) * f;
    return {
      x: lerp(0), y: lerp(1), z: lerp(2),
      qx: lerp(3), qy: lerp(4), qz: lerp(5), qw: lerp(6),
    };
  }
}
