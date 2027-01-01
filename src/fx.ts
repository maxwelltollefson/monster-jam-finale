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

export interface ReplayFrame {
  x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number;
  /**
   * THE BODY AT THIS INSTANT — the fibreglass shell's damage, so the replay shows the truck
   * cracking, holing and tearing off as it happened instead of standing there in its end-of-run
   * state for the whole replay (the owner: "the state of the body is the same throughout the run").
   *
   *   panels    — 8 bytes, one per panel in `PANEL_IDS` order, in the netplay wire's own packing:
   *               `stage * 16 + round(wear * 15)` (stage 0 intact · 1 cracked · 2 holed · 3 hanging
   *               · 4 gone; wear 0..1 in 1/15 steps). STAGE is a discrete event, so the bytes SNAP
   *               to the earlier frame exactly like `lost` — a stage is never half-interpolated.
   *   linkSteer — the 4-link's pull lever (rad) the chassis drawing reads: the rear housing's
   *               dog-track skew. The one mechanical damage lever the replay path actually draws.
   *   debris    — the torn-off pieces, 8 slots × 8 floats: [valid, x, y, z, qx, qy, qz, qw] in
   *               `PANEL_IDS` order. Sampled at `REPLAY_DEBRIS_HZ` and interpolated to this
   *               instant; `valid` is 1 only while that panel IS a loose piece at this instant, so
   *               a scrub back before the tear carries no piece at all.
   */
  panels: number[];
  linkSteer: number;
  debris: Float32Array;
  /**
   * THE RUNNING GEAR, per wheel in Jolt's order (0 FL, 1 FR, 2 RL, 3 RR):
   *   susp — suspension length (m, `Wheel.GetSuspensionLength`) → the drawn hub's local y is -susp
   *   steer — the live steer angle (rad, `Wheel.GetSteerAngle`) → all four wheels, so 4WS replays
   *   spin — the wheel's spin ANGLE (rad), INTEGRATED AT RECORD TIME
   * The three arrays are the SAME arrays on every call (filled by `read()`), so reading them costs
   * nothing; copy the numbers out, don't keep the arrays.
   */
  susp: number[];
  steer: number[];
  spin: number[];
  /** Bit i = wheel i had come off (the fallen-tyre / blown-hub layout). 0 = all four on. */
  lost: number;
  /**
   * THE SOUND OF THE MOMENT (the replay's audio is driven from the footage, so it follows what is
   * on screen instead of freezing at whatever the live engine was doing when the replay started):
   *   rpm      — the crank speed the footage had (TruckTelemetry.rpm, the converter's own state)
   *   throttle — the pedal it was under, 0..1
   * Road speed is NOT stored: it comes out of the recorded body displacement over the footage step
   * (and the wheel spin rates are in `spin`), so a scrubbed playhead carries its own speed.
   */
  rpm: number;
  throttle: number;
}

/**
 * What the recorder hands `Replay.push()` each fixed step — `Truck.ghostWheels()`' own
 * `GhostWheelPose` shape, so the object the recorder fills is the object playback applies:
 * `truck.netWheelOut(net)` → integrate `omega` into `spin` → `push(..., w)` → later
 * `truck.ghostWheels(w)`. One code path for recording, playback and the netplay ghost.
 */
export interface ReplayWheelInput {
  suspM: number[];
  steer: number[];
  spin: number[];
  wheelLost: number;
}

/**
 * FLOATS PER RECORDED FRAME: the body (7) + the running gear (13).
 *   0-2 x,y,z   3-6 quaternion   7-10 suspension (m)   11-14 steer (rad)
 *   15-18 spin angle (rad)   19 wheel-lost bitmask
 *
 * WHY SPIN IS STORED AS AN ANGLE, NOT A RATE. The record path integrates
 * `angle += omega * dt` on the FIXED physics step, so the number in the buffer is the wheel's
 * absolute rotation at that instant. Playback then writes it straight into
 * `Wheel.SetRotationAngle()` — a pure function of FOOTAGE TIME. That makes it correct in every
 * case this replay has to survive and a rate would break: slow motion (the angle comes from the
 * footage, so a 0.25x replay turns the wheels at 0.25x with no accumulator), scrubbing and
 * stepping (jump to any time, the wheel is right there — nothing to integrate from), the ring
 * buffer wrapping (an absolute angle has no start to lose), and a replay that starts in the
 * middle of the run. It is also what `netplay`'s ghost does with the peer's streamed omega.
 */
export const REPLAY_FRAME_FLOATS = 22;

/**
 * BYTES PER RECORDED FRAME OF THE BODY'S DAMAGE STATE — a SECOND ring next to the float one,
 * indexed by the same slot, so the frame layout above is untouched.
 *
 *   0..7  one byte per panel (`stage * 16 + round(wear * 15)`, `PANEL_IDS` order) — the netplay
 *         wire's own packing (`peerPanelByte`), so the two paths agree by construction
 *   8     the 4-link's pull lever in rad, 1 mm-rad steps around 0 (its range is ±0.055 rad)
 *
 * 9 bytes/frame × 21 600 frames (180 s at 120 Hz) = 194 400 B = 0.19 MiB. The debris log below
 * adds 5.5 kB TOTAL (it is a per-piece log, not a per-frame one — see REPLAY_DEBRIS_SAMPLES).
 * Record cost per step: 9 byte writes, no allocation, no Jolt call.
 */
export const REPLAY_SHELL_BYTES = 9;
/** Loose debris pieces the log can hold: one per panel — a panel tears off at most once a run. */
export const REPLAY_DEBRIS_SLOTS = 8;
/**
 * Pose samples stored per torn-off piece, at `REPLAY_DEBRIS_HZ`.
 *
 * A piece is born at the truck, tumbles for ~1-2 s and then STOPS DEAD on the dirt — so it does
 * not need a per-frame pose forever, it needs a dense one while it moves and one at rest. 24
 * samples at 15 Hz = 1.6 s of tumble, then the last sample is held for good: 24 × 7 floats per
 * piece = 672 B, 5.4 kB for all eight.
 */
export const REPLAY_DEBRIS_SAMPLES = 24;
/** Sample rate of the debris log (Hz). The body's own ring stays at REPLAY_REC_HZ. */
export const REPLAY_DEBRIS_HZ = 15;
/** Header floats of one debris block: panel, key0, n, lastKey, settled, spare. */
const DBG_HEAD = 6;
const DBG_STRIDE = DBG_HEAD + REPLAY_DEBRIS_SAMPLES * 7;

/** The replay's slow-motion steps, cycled by the SLOW-MO key (1x → 0.5x → 0.25x → 1x). */
export const REPLAY_SPEEDS = [1, 0.5, 0.25] as const;

/**
 * HOW MUCH FOOTAGE THE RING HOLDS: 180 s at 120 Hz.
 *
 * The old buffer was 16 s — a Monster Jam freestyle run is 2:00 (`EVENT_TIME`), so eleven twelfths
 * of the run was already gone by the time the player could watch it. 180 s covers the whole timed
 * run plus the countdown and the roll-out, and because it is a RING the memory is bounded no
 * matter how long a practice session runs: past 3 minutes the oldest footage rolls off and the
 * last 3 minutes stay.
 *
 * Memory: 180 s x 120 Hz x 22 floats x 4 B = 1,900,800 B = 1.81 MiB — one Float32Array, allocated
 * once at boot and never resized (so there is no per-run allocation and no GC sawtooth). For
 * scale: the truck GLBs are 53.7 MB and the audio bank 5.3 MB, so this is 0.003 % of the asset
 * budget, and it is a single typed array the browser hands back as one mmap-size chunk.
 *
 * QUANTISING TO Int16 (like the netplay wire, which packs suspension to 16 bits) WAS CONSIDERED
 * AND REFUSED: it would save 0.8 MiB (1.65 → 0.83) at the cost of a second buffer, a scale/offset
 * per channel and a decode per frame inside the PLAYBACK hot path — and the wire needs the
 * quantisation because it is a network; this is memory in the same process. 1.65 MiB is 0.6 % of
 * what the phone already spends on a single truck GLB.
 *
 * PER-STEP RECORD COST: one `truck.netWheelOut()` (4x GetSuspensionLength + 4x GetSteerAngle +
 * 4x GetAngularVelocity, the same twelve Jolt getters netplay already calls 8x a second), 4
 * multiply-adds for the spin integration and 20 Float32Array writes. Measured in the report.
 */
export const REPLAY_FOOTAGE_SEC = 180;
/** Frames per second the footage is recorded at (one push per fixed physics step). */
export const REPLAY_REC_HZ = 120;

/**
 * A thing that happened in the footage, detected from the footage ALONE (position + quaternion
 * history, no live game state — at replay time the live state is a frozen sim and a scorecard).
 * `t` is footage seconds from the START OF THE CURRENT REPLAY (0 = the first frame it will play).
 */
export type ReplayEventKind = 'air' | 'land' | 'fast' | 'stop' | 'reset';
export interface ReplayEvent {
  t: number;
  kind: ReplayEventKind;
  /** air: peak rise above the launch (m) · land: impact vertical speed (m/s) · fast: speed (m/s) */
  mag: number;
}

/** How many events one scan may keep (a 3-minute run measures 6-14; this is 6x headroom). */
const REPLAY_EVENT_MAX = 96;

export class Replay {
  private buf: Float32Array;
  /** THE BODY'S DAMAGE, a byte ring indexed by the SAME slot as `buf` (REPLAY_SHELL_BYTES/frame). */
  private sbuf: Uint8Array;
  /**
   * THE TORN-OFF PIECES: a per-PIECE log, not a per-frame one, because a piece is born once, tumbles
   * for ~1.5 s and then rests. Each block is
   *   [panel(0..7), key0, n, lastKey, settled, closed,  then n × (x,y,z,qx,qy,qz,qw)]
   * where `key` is `seq` of the frame the sample was taken on (see `frameKey`).
   */
  private dbg: Float32Array;
  private dbgN = 0;
  /** Frames pushed since `clear()`; the frame just pushed has key `seq - 1`. */
  private seq = 0;
  /** Ring slot `push()` just wrote, so `pushShell` / `pushDebris` land on the SAME frame. */
  private lastSlot = 0;
  private cap: number;
  private hz: number;
  private head = 0;
  private len = 0;
  private playPtr = 0;
  private playTime = 0;
  playing = false;
  /**
   * Playback time scale (1 / 0.5 / 0.25). It scales THIS CLASS ONLY: `sample()` advances the
   * playhead by `dt * slowmo`, so the live sim — which never goes through `sample()` — keeps
   * stepping at its own fixed rate. 1 = real time.
   */
  slowmo = 1;

  /**
   * The frame `sample()` / `sampleAt()` last filled, handed back as the same object every call so
   * the replay path allocates nothing (the caller consumes it immediately: the replayed truck's
   * pose and the camera pose are written from it in the same function).
   */
  private readonly out: ReplayFrame = {
    x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1,
    panels: [0, 0, 0, 0, 0, 0, 0, 0], linkSteer: 0, debris: new Float32Array(REPLAY_DEBRIS_SLOTS * 8),
    susp: [0, 0, 0, 0], steer: [0, 0, 0, 0], spin: [0, 0, 0, 0], lost: 0, rpm: 0, throttle: 0,
  };

  /**
   * Events detected from the footage at `start()` — the director's cue sheet. The array (and every
   * object in it) is allocated ONCE in the constructor and rewritten in place, so a scan costs no
   * garbage. Read `events[0 .. eventCount-1]`; entries past `eventCount` are stale.
   */
  readonly events: ReplayEvent[] = [];
  /** Valid entries in `events` (sorted by `t`). */
  eventCount = 0;

  constructor(seconds = REPLAY_FOOTAGE_SEC, hz = REPLAY_REC_HZ) {
    this.hz = hz;
    this.cap = Math.max(2, Math.round(seconds * hz));
    this.buf = new Float32Array(this.cap * REPLAY_FRAME_FLOATS);
    this.sbuf = new Uint8Array(this.cap * REPLAY_SHELL_BYTES);
    this.dbg = new Float32Array(REPLAY_DEBRIS_SLOTS * (DBG_HEAD + REPLAY_DEBRIS_SAMPLES * 7));
    for (let i = 0; i < REPLAY_EVENT_MAX; i++) this.events.push({ t: 0, kind: 'air', mag: 0 });
  }

  /** Footage the ring can hold, in seconds. */
  get capacitySec(): number { return this.cap / this.hz; }
  /** Bytes the footage buffer occupies (the whole cost of the recording, body damage included). */
  get bytes(): number { return this.buf.byteLength + this.sbuf.byteLength + this.dbg.byteLength; }
  /** Frames recorded right now (0 after `clear()`). */
  get frames(): number { return this.len; }

  /**
   * Throw the footage away. Called at the start of every run (main.ts's push site watches
   * `game.phase`), so the buffer holds exactly THIS run: "watch your run" plays the run, not the
   * run plus the test drive before it, and a 2-minute run cannot have its opening rolled off by
   * something that happened in the menu.
   */
  clear(): void {
    this.head = 0;
    this.len = 0;
    this.seq = 0;
    this.dbgN = 0;
    this.lastSlot = 0;
    this.playPtr = 0;
    this.playTime = 0;
    this.eventCount = 0;
    this.playing = false;
  }

  /**
   * RECORD THE BODY'S DAMAGE for the frame just pushed. Call it immediately after `push()` for the
   * same fixed step: it writes into the slot `push()` just used (`lastSlot`), so the byte ring can
   * never drift out of step with the float one.
   *
   * `panels` = 8 bytes, `PANEL_IDS` order (`src/shellDamage.ts shellPanelBytes()` fills it without
   * allocating); `linkSteer` = the 4-link's pull lever in rad. Cost: 9 byte writes.
   */
  pushShell(panels: ArrayLike<number>, linkSteer: number): void {
    if (this.playing) return;
    const s = this.sbuf, o = this.lastSlot * REPLAY_SHELL_BYTES;
    for (let i = 0; i < 8; i++) {
      const b = Number(panels[i]);
      s[o + i] = b > 0 && b < 256 ? b | 0 : 0;
    }
    const ls = Number.isFinite(linkSteer) ? linkSteer : 0;
    s[o + 8] = Math.max(0, Math.min(255, Math.round(128 + ls * 1000)));
  }

  /**
   * RECORD ONE LOOSE DEBRIS PIECE for the frame just pushed. `slot` is the piece's own panel index
   * (0..7 — the piece IS its panel), `settled` says it has come to rest, which stops the sampling:
   * a piece at rest is stored once and never again, so a run where the roof tears off costs 24
   * pose writes and then nothing.
   */
  pushDebris(slot: number, x: number, y: number, z: number,
    qx: number, qy: number, qz: number, qw: number, settled: boolean): void {
    if (this.playing) return;
    const si = slot | 0;
    if (si < 0 || si >= REPLAY_DEBRIS_SLOTS) return;
    const d = this.dbg;
    let b = -1;
    for (let i = 0; i < this.dbgN; i++) if (d[i * DBG_STRIDE] === si) { b = i * DBG_STRIDE; break; }
    const key = this.seq - 1;
    if (b < 0) {                                   // a piece's first sighting: open a block
      if (this.dbgN >= REPLAY_DEBRIS_SLOTS) return;
      b = this.dbgN * DBG_STRIDE;
      d[b] = si; d[b + 1] = key; d[b + 2] = 0; d[b + 3] = -1e9; d[b + 4] = 0;
      this.dbgN++;
    }
    if (d[b + 4] > 0) return;                      // already at rest: nothing left to record
    const n = d[b + 2] | 0;
    const step = Math.max(1, Math.round(this.hz / REPLAY_DEBRIS_HZ));
    // sample on the cadence, plus the FIRST and the LAST pose (birth and rest) unconditionally
    const due = n === 0 || settled || (key - d[b + 3]) >= step;
    if (!due) return;
    if (n >= REPLAY_DEBRIS_SAMPLES) { d[b + 5] = 1; return; }   // log full: hold the last pose
    const o = b + DBG_HEAD + n * 7;
    d[o] = x; d[o + 1] = y; d[o + 2] = z;
    d[o + 3] = qx; d[o + 4] = qy; d[o + 5] = qz; d[o + 6] = qw;
    d[b + 2] = n + 1;
    d[b + 3] = key;
    // `settled` is the piece's OWN state and is recorded as such — the log running out
    // (REPLAY_DEBRIS_SAMPLES) is NOT the same thing and goes in the separate `closed` slot, or a
    // piece that was still tumbling when the log filled would read as resting on the dirt.
    if (settled) { d[b + 4] = 1; d[b + 5] = 1; }
  }

  /**
   * Record one frame — the body pose plus, when `w` is handed in, the running gear (suspension
   * length, steer angle, spin angle, wheel-lost mask — see ReplayWheelInput). `w` omitted writes
   * NaN into the wheel channels, which playback treats as "leave the wheels where they are", so a
   * caller that has no wheel data cannot glue them to zero droop.
   */
  push(x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number, w?: ReplayWheelInput | null, rpm = NaN, throttle = NaN) {
    if (this.playing) return;
    const buf = this.buf, o = this.head * REPLAY_FRAME_FLOATS;
    this.lastSlot = this.head;
    this.seq++;
    buf[o] = x; buf[o + 1] = y; buf[o + 2] = z;
    buf[o + 3] = qx; buf[o + 4] = qy; buf[o + 5] = qz; buf[o + 6] = qw;
    if (w) {
      const sp = w.suspM, st = w.steer, sn = w.spin;
      buf[o + 7] = sp[0]; buf[o + 8] = sp[1]; buf[o + 9] = sp[2]; buf[o + 10] = sp[3];
      buf[o + 11] = st[0]; buf[o + 12] = st[1]; buf[o + 13] = st[2]; buf[o + 14] = st[3];
      buf[o + 15] = sn[0]; buf[o + 16] = sn[1]; buf[o + 17] = sn[2]; buf[o + 18] = sn[3];
      buf[o + 19] = w.wheelLost | 0;
    } else {
      for (let i = 0; i < 13; i++) buf[o + 7 + i] = NaN;
    }
    buf[o + 20] = rpm; buf[o + 21] = throttle;
    this.head = (this.head + 1) % this.cap;
    this.len = Math.min(this.cap, this.len + 1);
  }

  get hasFootage() { return this.len > 60; }

  /** Footage seconds this replay plays for (wall-clock seconds at 1x). 0 when nothing is queued. */
  get duration() { return this.playFrames / this.hz; }
  /** Footage seconds the playhead has reached (0 before start()). */
  get t() { return this.playTime; }

  /**
   * Set the playback speed: 1 / 0.5 / 0.25, or 0 = PAUSED (the transport's pause — the playhead
   * does not move, so the replayed truck, the wheels and the sound all hold exactly where they
   * are). Anything else is clamped to the nearest step.
   */
  setSlowmo(v: number): number {
    this.slowmo = v === 0 ? 0 : v === 0.25 ? 0.25 : v === 0.5 ? 0.5 : 1;
    return this.slowmo;
  }

  /** Step to the next playback speed (1x → 0.5x → 0.25x → 1x). Returns the new factor. */
  cycleSlowmo(): number {
    const i = REPLAY_SPEEDS.indexOf(this.slowmo as 1 | 0.5 | 0.25);
    return this.setSlowmo(REPLAY_SPEEDS[(i + 1) % REPLAY_SPEEDS.length]);
  }

  /**
   * Queue a replay. `seconds <= 0` (or more than the ring holds) plays THE WHOLE RECORDED RUN —
   * that is what the end-of-run WATCH REPLAY wants; a positive number is an instant replay of the
   * last N seconds (the 'V' key). Returns false when there is no footage to play.
   */
  start(seconds = 0) {
    if (!this.hasFootage) return false;
    this.playing = true;
    this.playPtr = 0;
    this.playTime = 0;
    const have = this.len - 1;
    this.playFrames = seconds > 0 ? Math.min(have, Math.round(seconds * this.hz)) : have;
    this.scanEvents();
    return true;
  }

  private playFrames = 0;

  /**
   * Walk the footage ONCE per replay start and pull the events the director cuts on out of it.
   * Pure function of the recorded positions: no live state, no randomness, same footage in = same
   * cue sheet out. Costs one strided pass (60 Hz over the footage, ~10 k iterations for a 3-minute
   * run = well under a millisecond) and allocates nothing (it rewrites the pre-allocated pool).
   *
   * The detectors, all from position alone:
   *   air    a sustained free fall — the second difference of y over ±0.12 s reads about −9.8 m/s²
   *          (a ramp crest reads it for ~0.1 s only, so a 0.35 s minimum separates the two). The
   *          event is stamped at the LAUNCH (what a director cuts on) and carries the peak rise.
   *   land   the end of that free fall, carrying the impact speed.
   *   fast   the truck is over 16 m/s (~36 mph) — "on the loud pedal".
   *   stop   under 1.5 m/s for over a second — the truck is parked / being re-spotted.
   *   reset  a >25 m jump between two frames — the R-key respawn (the shots have to re-anchor).
   */
  private scanEvents(): void {
    const buf = this.buf, cap = this.cap, hz = this.hz, ev = this.events;
    this.eventCount = 0;
    const total = this.playFrames;
    if (total < 24) return;
    const first = (this.head - this.len + cap) % cap;   // ring slot of footage frame 0

    const arm = Math.max(1, Math.round(hz * 0.06));     // ±0.06 s finite difference → velocity
    const wArm = Math.max(2, Math.round(hz * 0.12));    // ±0.12 s second difference → accel
    const stride = 2;                                   // scan at 60 Hz
    const AIR_A = -5.5;    // m/s²: free fall is −9.8, a ramp crest never holds it
    const AIR_MIN = 0.35;  // s of free fall before it counts as air
    const FAST = 16;       // m/s
    const SLOW = 1.5;      // m/s
    const JUMP = 25;       // m

    let count = 0;
    let airSlot = -1, airFrom = 0, airPeak = 0, airLow = 0;
    let slowFrom = -1, lastFast = -9, lastReset = -9;

    const put = (t: number, kind: ReplayEventKind, mag: number): number => {
      if (count >= REPLAY_EVENT_MAX) return -1;
      const e = ev[count];
      e.t = t; e.kind = kind; e.mag = mag;
      return count++;
    };

    for (let i = 0; i <= total; i += stride) {
      const o = ((first + i) % cap) * REPLAY_FRAME_FLOATS;
      const x = buf[o], y = buf[o + 1], z = buf[o + 2];
      const t = i / hz;

      // velocity over ±0.06 s
      const lo = i > arm ? i - arm : 0, hi = i + arm < total ? i + arm : total;
      const oa = ((first + lo) % cap) * REPLAY_FRAME_FLOATS, ob = ((first + hi) % cap) * REPLAY_FRAME_FLOATS;
      const dtA = (hi - lo) / hz;
      const sp = dtA > 0 ? Math.hypot(buf[ob] - buf[oa], buf[ob + 2] - buf[oa + 2]) / dtA : 0;
      const jump = dtA > 0 ? Math.hypot(buf[ob] - buf[oa], buf[ob + 1] - buf[oa + 1], buf[ob + 2] - buf[oa + 2]) / dtA : 0;

      // vertical acceleration over ±0.12 s
      const wlo = i > wArm ? i - wArm : 0, whi = i + wArm < total ? i + wArm : total;
      const hSpan = (whi - wlo) / hz;
      const o1 = ((first + wlo) % cap) * REPLAY_FRAME_FLOATS, o2 = ((first + whi) % cap) * REPLAY_FRAME_FLOATS;
      const aV = hSpan > 0 ? 4 * (buf[o1 + 1] + buf[o2 + 1] - 2 * y) / (hSpan * hSpan) : 0;

      // ---- air / land --------------------------------------------------------------
      if (aV < AIR_A) {
        if (airSlot < 0) {
          // stamp the LAUNCH (the free fall reads ~0.12 s after the wheels left)
          airFrom = Math.max(0, i - wArm);
          airPeak = y; airLow = y;
          airSlot = put(airFrom / hz, 'air', 0);
        }
        if (y > airPeak) airPeak = y;
        if (y < airLow) airLow = y;
        if (airSlot >= 0) ev[airSlot].mag = airPeak - airLow;   // rise, or drop height for a fall
      } else if (airSlot >= 0) {
        const dur = t - airFrom / hz;
        // a crest reads the free-fall acceleration for a tenth of a second only: not a jump
        if (airSlot >= 0) ev[airSlot].mag = dur < AIR_MIN ? 0 : airPeak - airLow;
        if (dur >= AIR_MIN) {
          // impact speed = the downward velocity at the end of the fall
          const vy = dtA > 0 ? (buf[ob + 1] - buf[oa + 1]) / dtA : 0;
          put(t, 'land', Math.abs(vy));
        }
        airSlot = -1;
      }

      // ---- fast / stop -------------------------------------------------------------
      if (sp > FAST && t - lastFast > 1.5) { put(t, 'fast', sp); lastFast = t; }
      if (sp < SLOW) {
        if (slowFrom < 0) slowFrom = i;
        else if (t - slowFrom / hz > 1.2) { put(slowFrom / hz + 0.6, 'stop', sp); slowFrom = -2; }
      } else slowFrom = -1;

      // ---- respawn (a teleport in the footage) -------------------------------------
      if (jump > JUMP && t - lastReset > 1.0) { put(t, 'reset', jump); lastReset = t; }
    }

    // in-place insertion sort by time (≤96 entries, once per replay — no allocation)
    for (let i = 1; i < count; i++) {
      const key = ev[i];
      let j = i - 1;
      while (j >= 0 && ev[j].t > key.t) { ev[j + 1] = ev[j]; j--; }
      ev[j + 1] = key;
    }
    this.eventCount = count;
  }

  /** Interpolate the footage at a fractional frame and write it into `out` (no allocation). */
  private read(fIdx: number): ReplayFrame {
    const idx = Math.floor(fIdx);
    const f = fIdx - idx;
    const start = (this.head - this.len + this.cap) % this.cap;
    const a = (start + Math.min(idx, this.len - 1)) % this.cap;
    const b = (start + Math.min(idx + 1, this.len - 1)) % this.cap;
    const oa = a * REPLAY_FRAME_FLOATS, ob = b * REPLAY_FRAME_FLOATS, o = this.out, buf = this.buf;
    o.x = buf[oa] + (buf[ob] - buf[oa]) * f;
    o.y = buf[oa + 1] + (buf[ob + 1] - buf[oa + 1]) * f;
    o.z = buf[oa + 2] + (buf[ob + 2] - buf[oa + 2]) * f;
    o.qx = buf[oa + 3] + (buf[ob + 3] - buf[oa + 3]) * f;
    o.qy = buf[oa + 4] + (buf[ob + 4] - buf[oa + 4]) * f;
    o.qz = buf[oa + 5] + (buf[ob + 5] - buf[oa + 5]) * f;
    o.qw = buf[oa + 6] + (buf[ob + 6] - buf[oa + 6]) * f;
    // the running gear: 12 channels interpolated the same way (a NaN stays NaN = "hold")
    for (let k = 0; k < 4; k++) {
      const ps = oa + 7 + k, qs = ob + 7 + k;
      o.susp[k] = buf[ps] + (buf[qs] - buf[ps]) * f;
      const pt = oa + 11 + k, qt = ob + 11 + k;
      o.steer[k] = buf[pt] + (buf[qt] - buf[pt]) * f;
      const pn = oa + 15 + k, qn = ob + 15 + k;
      o.spin[k] = buf[pn] + (buf[qn] - buf[pn]) * f;
    }
    // the wheel-lost mask is a bitfield: it snaps to the earlier frame, never interpolates
    o.lost = buf[oa + 19] | 0;
    o.rpm = buf[oa + 20] + (buf[ob + 20] - buf[oa + 20]) * f;
    o.throttle = buf[oa + 21] + (buf[ob + 21] - buf[oa + 21]) * f;
    // ---- THE BODY: panel bytes + the 4-link lever, snapped to the earlier frame -------------
    // A stage crossing is an EVENT (setStage), so it lands whole on the frame it happened: a
    // panel is never half-cracked. Same rule as the wheel-lost mask.
    const so = a * REPLAY_SHELL_BYTES, sb = this.sbuf;
    for (let i = 0; i < 8; i++) o.panels[i] = sb[so + i];
    o.linkSteer = (sb[so + 8] - 128) / 1000;
    // ---- and the torn-off pieces, interpolated to this instant ------------------------------
    const dr = o.debris;
    for (let i = 0; i < REPLAY_DEBRIS_SLOTS; i++) dr[i * 8] = 0;
    if (this.dbgN > 0) {
      // the frame key of this instant: `seq` counts pushes, footage frame idx is `seq - len`
      // behind the newest, and a sample is stored against the key it was taken on
      const key = (this.seq - this.len) + idx;
      const d = this.dbg;
      const per = REPLAY_DEBRIS_HZ / this.hz;      // samples per recorded frame
      for (let i = 0; i < this.dbgN; i++) {
        const b = i * DBG_STRIDE;
        const n = d[b + 2] | 0;
        if (n <= 0) continue;
        const slot = d[b] | 0;
        // THE PIECE ONLY EXISTS ONCE THE PANEL HAS TORN OFF. The log holds every piece the run
        // ever made, so without this gate a scrub back to before the tear would still be handed a
        // pose — and the applier, whose job is to place the piece, would tear the panel off to get
        // one (measured: roof and hood reading `gone` at t=1 s in a run where they were pristine).
        // Stage 4 = gone is the recorded truth for "this panel IS a loose piece".
        if (Math.floor(o.panels[slot] / 16) < 4) continue;
        const si = Math.max(0, Math.min(n - 1, (key - d[b + 1]) * per));
        const i0 = Math.floor(si), i1 = i0 + 1 < n ? i0 + 1 : n - 1, w = si - i0;
        const p0 = b + DBG_HEAD + i0 * 7, p1 = b + DBG_HEAD + i1 * 7;
        const q = slot * 8;
        // "AT REST AT THIS INSTANT" is a per-INSTANT answer, not a per-piece one: the block's own
        // `settled` flag only says the piece came to rest EVENTUALLY, and sampling STOPS when it
        // does — so a piece is at rest exactly at its final sample. Reading the flag alone made a
        // piece read as resting while it was still in the air at half its fall.
        dr[q] = (d[b + 4] > 0 && si >= n - 1) ? 2 : 1;
        dr[q + 1] = d[p0] + (d[p1] - d[p0]) * w;
        dr[q + 2] = d[p0 + 1] + (d[p1 + 1] - d[p0 + 1]) * w;
        dr[q + 3] = d[p0 + 2] + (d[p1 + 2] - d[p0 + 2]) * w;
        dr[q + 4] = d[p0 + 3] + (d[p1 + 3] - d[p0 + 3]) * w;
        dr[q + 5] = d[p0 + 4] + (d[p1 + 4] - d[p0 + 4]) * w;
        dr[q + 6] = d[p0 + 5] + (d[p1 + 5] - d[p0 + 5]) * w;
        dr[q + 7] = d[p0 + 6] + (d[p1 + 6] - d[p0 + 6]) * w;
      }
    }
    return o;
  }

  /**
   * Advance playback and hand back the interpolated frame (the SAME object every call — read it,
   * don't keep it). The playhead moves at `dt * slowmo`.
   */
  sample(dt: number, hz = 120): ReplayFrame | null {
    if (!this.playing) return null;
    this.playTime += dt * this.slowmo;
    const fIdx = this.playTime * hz;
    if (Math.floor(fIdx) >= this.playFrames) { this.playing = false; return null; }
    return this.read(fIdx);
  }

  /**
   * Read the footage at an arbitrary time (footage seconds from the start of this replay) WITHOUT
   * moving the playhead. The replay camera anchors its fixed shots to a frame of the footage with
   * this. Returns the same shared frame object; null when there is no footage.
   */
  sampleAt(seconds: number, hz = 120): ReplayFrame | null {
    const total = this.playFrames > 0 ? this.playFrames : this.len - 1;
    if (total <= 0) return null;
    const fIdx = Math.max(0, Math.min(total, seconds * hz));
    return this.read(fIdx);
  }
}
