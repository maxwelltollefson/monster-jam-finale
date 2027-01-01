/**
 * Replay + spectator cameras.
 *
 * Two small pose generators, both pure math: they read a truck pose and WRITE a camera pose
 * (world-space position + world-space look-at point + the vertical FOV the shot wants). Nothing
 * here touches the scene, the renderer or the camera object, so the flat camera applies the pose
 * itself (`applyCameraPose()` in main.ts) and a VR head can ride the exact same numbers later —
 * the pose is the whole contract, and there is nothing to un-parent. The only outside information
 * a shot needs is the DIRT HEIGHT under the lens, and that arrives as an injected function
 * (`groundProbe`) rather than a scene import: one number per fixed shot, no dependency.
 *
 *   ReplayCam — the REPLAY lens. EIGHT shots, cycled with the CAMERA key while a replay plays,
 *     or chosen frame by frame by the DIRECTOR (which cuts on a timer and on big-air / respawn
 *     events read out of the footage itself — see `auto`):
 *     'orbit'     a hero orbit held in the replayed truck's heading frame (r 10.5, +3.2 m, fov 58)
 *     'low'       a LOW HERO at wheel height, 4.8 m beside the truck's line: the truck drives
 *                 past the lens and the shot ends up looking up at it (fov 58→76 as it recedes)
 *     'trackside' the broadcast long lens: a fixed fence camera 13 m off the line, 2.4 m up, the
 *                 lens widening with distance (46→72 deg)
 *     'crane'     a JIB: it swings round and RISES 2 → 8 m above the truck as the truck goes up,
 *                 tightening 52 → 42 deg — the big-air shot
 *     'wide'      a WIDE ARENA establishing shot: 24 m out, 13 m up, slow arc, aiming between the
 *                 truck and the middle of the field so the stadium reads
 *     'wheel'     a TIGHT wheel/suspension shot: 3.6 m off the truck at hub height, fov 40, slow
 *                 drift round the corner
 *     'follow'    a low chase that pushes in during air — the slow-motion follow through the moment
 *     'chase'     the ORIGINAL replay shot, preserved bit-for-bit (r 13.5, +3.6 m, 0.42 rad/s)
 *
 *   DroneCam — the LIVE spectator camera (the 'drone' camera mode). A slow orbit around the truck
 *     at a chosen radius and height, seeded behind the truck's heading when it is switched on.
 *     It is a CAMERA: the truck is still driven by the player's inputs exactly as before.
 *
 * NO PER-FRAME ALLOCATION: every scratch (quaternion, vector, the pose itself) is allocated once
 * in the constructor; `sample()` / `update()` only write into it. `pose` is a stable object — keep
 * the reference and read its fields.
 *
 * SAFE PLACEMENT, every shot: the lens is floored at `groundProbe(x,z) + REPLAY_CAM_CLEAR` (never
 * inside the dirt — the probe is `terrainYAt` in main.ts, the same dirt height the physics runs
 * on), the fixed vantages (`low` / `trackside`) shove themselves out of the truck's way if the
 * truck ever drives at the lens, and no shot is placed inside a 3.2 m ball round the truck, so
 * none of them can clip through it.
 */
import * as THREE from 'three';
import type { ReplayEvent, ReplayFrame } from './fx';

/**
 * Every replay shot, in the order the CAMERA key cycles them. 'orbit' is the default when the
 * player takes over; the DIRECTOR opens a replay on 'wide' and mixes the rest.
 */
export type ReplayCamMode =
  'orbit' | 'low' | 'trackside' | 'crane' | 'wide' | 'wheel' | 'follow' | 'chase';
export const REPLAY_CAM_MODES: readonly ReplayCamMode[] = [
  'orbit', 'low', 'trackside', 'crane', 'wide', 'wheel', 'follow', 'chase',
];
/** Short label for the on-screen banner, per mode. */
export const REPLAY_CAM_LABEL: Record<ReplayCamMode, string> = {
  orbit: 'ORBIT', low: 'LOW', trackside: 'TRACKSIDE', crane: 'CRANE',
  wide: 'WIDE', wheel: 'WHEEL', follow: 'FOLLOW', chase: 'CHASE',
};

/** A camera pose: where the lens is, what it looks at, how wide it is. World space, metres/deg. */
export interface CamPose {
  /** World-space position of the lens. */
  readonly pos: THREE.Vector3;
  /** World-space point the lens looks at (`camera.lookAt(this)` on the flat path). */
  readonly look: THREE.Vector3;
  /** Vertical field of view the shot wants (deg). */
  fov: number;
}

// ---- shared geometry --------------------------------------------------------------------------
/**
 * Height (m) of the TRUCK'S ORIGIN above the dirt at ride height. The wheel hubs are 0.55 m below
 * it and the tyre radius is 0.838 m, so originHeight = 0.55 + 0.838 = 1.39 — the number main.ts
 * uses (`TRUCK.originHeight`) and the one the recorded footage is in. Shots that stand on the
 * ground derive it from a footage frame as `fr.y - RIDE_H`.
 */
const RIDE_H = 1.39;
/** Clearance (m) every shot keeps above the dirt under the lens. */
export const REPLAY_CAM_CLEAR = 0.45;
/** No shot is ever placed inside this radius (m) of the truck — clipping through it is impossible. */
const TRUCK_KEEPOUT = 3.2;

// ---- orbit (the default hero shot) -------------------------------------------------------------
/** Radius (m) the orbit holds off the replayed truck. */
const ORBIT_R = 10.5;
/** Height (m) above the truck's origin. */
const ORBIT_H = 3.2;
/** How fast the orbit drifts around the truck (rad/s, ~0.22 = one lap in 29 s). */
const ORBIT_RATE = 0.22;
/** Where the orbit starts, off the truck's NOSE (rad): 0.85 = a 3/4 front view. */
const ORBIT_SEED = 0.85;
/** Rate (1/s) the heading filter follows the truck's yaw. Low = steady through a barrel roll. */
const ORBIT_YAW_FOLLOW = 2.2;
/** Below this horizontal forward length the truck is on its nose/tail: hold the last heading. */
const ORBIT_YAW_MIN_FWD = 0.18;
/** Look-at height above the truck's origin (m) and the shot's lens. */
const ORBIT_LOOK_Y = 1.4;
const ORBIT_FOV = 58;

// ---- low (a hero angle at wheel height that the truck drives past) ------------------------------
/** How far off the truck's line the low camera stands (m) — 2.9 m clear of the widest tyre. */
const LOW_SIDE = 4.8;
/** Lens height above the DIRT at the anchor (m): wheel height. */
const LOW_H = 0.62;
/** What it aims at, above the truck's origin: just over the hub line, so wheels fill the frame. */
const LOW_LOOK_Y = 0.25;
const LOW_FOV_MIN = 58;
const LOW_FOV_MAX = 78;
const LOW_FOV_GAIN = 0.6;

// ---- trackside (a fixed fence camera) ----------------------------------------------------------
/** How far to the side of the truck's line the fixed camera stands (m). */
const TRACK_SIDE = 13.0;
/** Its height above the DIRT at the anchor point (m). */
const TRACK_H = 2.4;
/** Lens: a long-ish 46 deg at the anchor, widening with distance so the truck never shrinks out. */
const TRACK_FOV_MIN = 46;
const TRACK_FOV_MAX = 72;
const TRACK_FOV_GAIN = 0.55;
const TRACK_LOOK_Y = 1.3;

// ---- crane / jib (rises and swings through big air) --------------------------------------------
/** Radius (m) at rest and (m) added at full air. */
const CRANE_R = 9.6;
const CRANE_R_AIR = 3.4;
/** Height (m) above the truck's origin at rest, and (m) added at full air. */
const CRANE_H = 2.0;
const CRANE_H_AIR = 6.0;
/** How fast the jib swings round the truck (rad/s). */
const CRANE_RATE = 0.16;
/** Rise (m) above the truck's own slow trend that reads as "the truck is up there". */
const CRANE_AIR_REF = 3.0;
/** Lens: it TIGHTENS as it rises (a long lens on the apex). */
const CRANE_FOV = 52;
const CRANE_FOV_AIR = 10;
const CRANE_LOOK_Y = 1.0;
/** Time constant (s) of the slow height trend the air amount is measured against. */
const AIR_BAND_TAU = 1.5;

// ---- wide (arena establishing shot) -----------------------------------------------------------
/** Radius (m), height (m) above the dirt and arc rate (rad/s) of the establishing shot. */
const WIDE_R = 24.0;
const WIDE_H = 13.0;
const WIDE_RATE = 0.06;
const WIDE_FOV = 58;
/** How much of the aim point is pulled off the truck toward the field (0 = straight at the truck). */
const WIDE_LOOK_MIX = 0.3;

// ---- wheel (tight wheel / suspension shot) ----------------------------------------------------
const WHEEL_R = 3.6;
/** Lens height (m) relative to the truck's origin: below it, down at the hub line. */
const WHEEL_DY = -0.20;
/** Aim (m) relative to the truck's origin: the hub line. */
const WHEEL_LOOK_Y = -0.45;
const WHEEL_RATE = 0.12;
const WHEEL_FOV = 40;

// ---- follow (slow-motion follow through the big moment) ---------------------------------------
const FOLLOW_R = 7.6;
const FOLLOW_R_AIR = -2.0;
const FOLLOW_H = 2.4;
const FOLLOW_H_AIR = 0.8;
const FOLLOW_RATE = 0.10;
/** Aim point is pushed this far (m) AHEAD of the truck, so the truck sits low in the frame. */
const FOLLOW_LEAD = 1.6;
const FOLLOW_LOOK_Y = 1.1;
const FOLLOW_FOV = 42;

// ---- chase (the ORIGINAL replay shot — the numbers the replay used before this pass) -----------
const CHASE_R = 13.5;
const CHASE_H = 3.6;
const CHASE_RATE = 0.42;
const CHASE_LOOK_Y = 1.3;
const CHASE_FOV = 62;

// ---- director ---------------------------------------------------------------------------------
/** The shot a replay OPENS on (an establishing wide before the first cut). */
const OPEN_SHOT: ReplayCamMode = 'wide';
/** How long the opening shot holds before the first cut (footage seconds). */
const OPEN_HOLD = 2.8;
/** Cut length: short and long ends of the window the director picks from, and the event cut. */
const SHOT_HOLD_MIN = 3.4;
const SHOT_HOLD_MAX = 5.2;
/** How long the jib is held once a big air has been cut to (footage seconds). */
const CRANE_HOLD = 3.2;
/** Shortest a shot may live before an event is allowed to cut away from it. */
const MIN_DWELL = 1.7;
/** A big air is allowed to cut in sooner than any other event — the moment is the whole point. */
const AIR_MIN_DWELL = 0.9;
/**
 * How far ahead the director reads its cue sheet: a timer cut inside this window is HELD so the
 * jib cut for the big air right after it can land. Without it a cut 0.9 s before a launch made the
 * air cut miss its dwell and the jump went by in the wrong shot — which is what the first
 * measured run did.
 */
const AIR_LOOKAHEAD = 1.6;
/** No cuts in the last N seconds of the footage — the last shot plays out. */
const TAIL_HOLD = 1.6;
/** A rise (m) this big makes an air event worth a cut to the jib. */
const AIR_CUT_MAG = 1.1;
/** The order the director walks when it cuts on its own timer. */
const ROTATION: ReplayCamMode[] = ['orbit', 'low', 'trackside', 'follow', 'wide', 'wheel', 'chase', 'crane'];

// ---- drone (the live spectator camera) ---------------------------------------------------------
/** Defaults; `__MJ.drone.tune()` can retune them live. */
const DRONE_R = 17.0;
const DRONE_H = 8.6;
const DRONE_RATE = 0.055;
const DRONE_LOOK_Y = 1.5;
const DRONE_FOV = 60;
/**
 * Offset damping rate (1/s) — the smoothness of the orbit. It damps the OFFSET from the truck, not
 * the camera's world position: a first-order lag on the position itself leaves the drone a fixed
 * time constant behind the truck, so at 30 mph it would sit 8 m further back than at rest and the
 * truck would shrink out of frame. Damping the offset keeps the framing (17 m / 8.6 m) exactly
 * where it was chosen while the azimuth still eases round.
 */
const DRONE_OFFSET_FOLLOW = 2.3;
/** Clearance (m) the drone holds above the stands floor. */
const DRONE_FLOOR_CLEAR = 1.5;

/** Wrap an angle into (-PI, PI]. */
function wrapPi(a: number): number {
  const t = (a + Math.PI) % (Math.PI * 2);
  return (t < 0 ? t + Math.PI * 2 : t) - Math.PI;
}

/**
 * The REPLAY camera. One instance, owned by main.ts, driven by `sample()` once per replayed frame.
 */
export class ReplayCam {
  /** The shot in use. Survives across replays; the CAMERA key cycles it while playing. */
  mode: ReplayCamMode = 'orbit';
  /**
   * The DIRECTOR: while true the camera cuts between shots on its own — on a timer with a
   * deterministic breathing window, and on EVENTS read out of the footage (a big air cuts to the
   * jib and holds it through the landing, a respawn re-establishes wide). Pressing the CAMERA key
   * hands the camera to the player (`auto = false`); `setAuto(true)` hands it back to the
   * director, and every new replay starts with the director in charge.
   */
  auto = true;
  /** The pose `sample()` just wrote. Stable reference — never re-assigned. */
  readonly pose: CamPose = { pos: new THREE.Vector3(0, 6, -16), look: new THREE.Vector3(0, 2, -6), fov: ORBIT_FOV };

  /**
   * Dirt height under the lens, injected by main.ts (`(x, z) => terrainYAt(x, z)`). Every shot is
   * floored at `probe + REPLAY_CAM_CLEAR` so no lens can end up inside the dirt. Left null in a
   * headless test, where the anchor-derived ground is used instead.
   */
  groundProbe: ((x: number, z: number) => number) | null = null;

  /** The original chase orbit's angle: kept across replays, exactly like the old module counter. */
  private chaseAngle = 0;
  /** The hero orbit's own drift phase (rad). */
  private orbitPhase = ORBIT_SEED;
  /** Low-passed truck heading (rad, 0 = +Z) and whether it has been seeded yet. */
  private yawEma = 0;
  private yawSeeded = false;
  /** The fixed vantage points (world space) and whether they have been set yet. */
  private anchored = false;
  private anchorX = 0;
  private anchorY = 0;
  private anchorZ = 0;
  private lowX = 0;
  private lowY = 0;
  private lowZ = 0;
  private wideX = 0;
  private wideY = 0;
  private wideZ = 0;
  /** Ground height (m) at the anchor line — the reference the fixed shots stand on. */
  private anchorGround = 0;

  // ---- the shot clocks (each shot advances only its own) ---------------------------------------
  private cranePhase = 0;
  private widePhase = 0;
  private wheelPhase = 0;
  private followPhase = 0;
  /** Slow trend of the replayed truck's height (m) — the "is it in the air" baseline. */
  private ySlow = 0;
  private ySeeded = false;

  // ---- the director ----------------------------------------------------------------------------
  /** Footage seconds since this replay started (matches `Replay.t`). */
  private footT = 0;
  /** When the current shot started (footage seconds) and when the next timer cut is due. */
  private shotT = 0;
  private cutAt = OPEN_HOLD;
  /** Index into ROTATION and the cut counter (the counter phases the hold window). */
  private rotIdx = -1;
  private cutN = 0;
  /** The cue sheet for this replay (borrowed from Replay — read only, `evCount` valid entries). */
  private events: readonly ReplayEvent[] = [];
  private evCount = 0;
  private evIdx = 0;
  private duration = 0;

  // scratch — allocated once
  private readonly _q = new THREE.Quaternion();
  private readonly _f = new THREE.Vector3();

  /**
   * A replay is starting: re-seed the heading filter and the height trend, drop the fixed vantages
   * (main.ts re-anchors them from the middle of the footage), hand the camera back to the director
   * and open on the establishing shot. `events`/`evCount` are the footage's cue sheet
   * (`Replay.events` / `Replay.eventCount`), `duration` the footage seconds this replay plays for.
   */
  begin(events?: readonly ReplayEvent[], evCount = 0, duration = 0): void {
    this.yawSeeded = false;
    this.ySeeded = false;
    this.anchored = false;
    this.events = events || [];
    this.evCount = events ? Math.min(evCount, this.events.length) : 0;
    this.evIdx = 0;
    this.footT = 0;
    this.shotT = 0;
    this.cutN = 0;
    this.duration = duration;
    this.auto = true;
    this.mode = OPEN_SHOT;
    this.cutAt = OPEN_HOLD;
    this.rotIdx = -1;
    // every shot's drift gets its own starting phase so a replay does not always look identical
    this.cranePhase = 0.9;
    this.widePhase = 0;
    this.wheelPhase = 0.6;
    this.followPhase = 0;
  }

  /** Choose a shot by hand. Returns the mode actually set (anything unknown is ignored). */
  set(m: ReplayCamMode): ReplayCamMode {
    if (REPLAY_CAM_MODES.indexOf(m) >= 0) { this.mode = m; this.auto = false; }
    return this.mode;
  }

  /** Next shot in the cycle (the CAMERA key). Manual, so it also takes the camera off the director. */
  cycle(): ReplayCamMode {
    const i = REPLAY_CAM_MODES.indexOf(this.mode);
    this.mode = REPLAY_CAM_MODES[(i + 1) % REPLAY_CAM_MODES.length];
    this.auto = false;
    return this.mode;
  }

  /** Hand the camera back to the director (or take it away). Returns what `auto` now is. */
  setAuto(on: boolean): boolean {
    this.auto = !!on;
    if (this.auto) {
      // re-arm on the next cut window rather than mid-shot
      this.cutAt = this.footT + 1.4;
      this.shotT = this.footT - MIN_DWELL;
    }
    return this.auto;
  }

  /**
   * Anchor the fixed vantages to a pose — main.ts hands it the MIDDLE of the footage at replay
   * start so the fence / low / wide cameras stand where the action is rather than where the truck
   * started. All three are taken from the pose's own heading: the low camera `LOW_SIDE` metres off
   * the truck's line at wheel height, the fence camera `TRACK_SIDE` out at 2.4 m, and the wide
   * shot's ground point under the truck's own mid-run position.
   */
  anchorFrom(fr: ReplayFrame): void {
    const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, 0, true);
    const rx = Math.cos(yaw), rz = -Math.sin(yaw);          // the truck's right-hand side
    // the dirt under the anchor line: the footage frame's own height, corrected by the probe
    let ground = fr.y - RIDE_H;
    if (this.groundProbe) {
      const gp = this.groundProbe(fr.x, fr.z);
      if (isFinite(gp)) ground = Math.max(ground, gp);
    }
    this.anchorGround = ground;
    this.anchorX = fr.x + rx * TRACK_SIDE;
    this.anchorY = ground + TRACK_H;
    this.anchorZ = fr.z + rz * TRACK_SIDE;
    this.lowX = fr.x + rx * LOW_SIDE;
    this.lowY = ground + LOW_H;
    this.lowZ = fr.z + rz * LOW_SIDE;
    this.wideX = fr.x;
    this.wideY = ground;
    this.wideZ = fr.z;
    // the height trend starts at the anchor frame so the jib is not "in air" on frame one
    this.ySlow = fr.y;
    this.ySeeded = true;
    this.anchored = true;
  }

  /**
   * The truck's heading (rad, 0 = +Z) from a replayed quaternion.
   * `raw` true sets `yawEma` outright (the anchor wants the raw heading); otherwise it is
   * low-passed so the camera holds a steady heading through a flip. A truck standing on its nose
   * has no heading to read: the last one is held.
   */
  private headingOf(qx: number, qy: number, qz: number, qw: number, dt: number, raw: boolean): number {
    this._q.set(qx, qy, qz, qw).normalize();
    this._f.set(0, 0, 1).applyQuaternion(this._q);
    const hx = this._f.x, hz = this._f.z;
    const len = Math.hypot(hx, hz);
    const yaw = len < ORBIT_YAW_MIN_FWD ? this.yawEma : Math.atan2(hx, hz);
    if (raw) { this.yawEma = yaw; this.yawSeeded = true; return yaw; }
    if (!this.yawSeeded) { this.yawEma = yaw; this.yawSeeded = true; return yaw; }
    const k = dt > 0 ? 1 - Math.exp(-dt * ORBIT_YAW_FOLLOW) : 0;
    this.yawEma += wrapPi(yaw - this.yawEma) * k;
    return this.yawEma;
  }

  /** Dirt height under a point: through the probe when main.ts gave us one, else the anchor. */
  private groundAt(x: number, z: number): number {
    if (this.groundProbe) {
      const g = this.groundProbe(x, z);
      if (isFinite(g)) return g;
    }
    return this.anchorGround;
  }

  /**
   * Shove a fixed vantage point out of the truck's way. Only the XZ is touched (the lens height is
   * a deliberate choice); it only ever runs when the truck is inside TRUCK_KEEPOUT of the lens.
   */
  private keepOut(x: number, y: number, z: number): void {
    const p = this.pose.pos;
    let dx = p.x - x, dz = p.z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 >= TRUCK_KEEPOUT * TRUCK_KEEPOUT) return;
    const dy = p.y - y;
    if (dy > 5.5 || dy < -5.5) return;                      // far above / below: no clipping risk
    let d = Math.sqrt(d2);
    if (d < 1e-3) { dx = 1; dz = 0; d = 1; }
    const k = TRUCK_KEEPOUT / d;
    p.x = x + dx * k;
    p.z = z + dz * k;
  }

  // ------------------------------------------------------------------------------------------
  // THE DIRECTOR
  // ------------------------------------------------------------------------------------------

  /** Cut to a shot and start its clock. */
  private cutTo(m: ReplayCamMode): void {
    this.mode = m;
    this.shotT = this.footT;
    this.cutN++;
  }

  /** A deterministic breathing hold: 3.4 … 5.2 s, no randomness (golden-ratio phase). */
  private nextHold(): number {
    const f = (this.cutN * 0.6180339887) % 1;
    return SHOT_HOLD_MIN + f * (SHOT_HOLD_MAX - SHOT_HOLD_MIN);
  }

  /** The next shot in the rotation that is not the one already on screen. */
  private nextShot(): ReplayCamMode {
    const n = ROTATION.length;
    for (let k = 0; k < n; k++) {
      this.rotIdx = (this.rotIdx + 1) % n;
      if (ROTATION[this.rotIdx] !== this.mode) return ROTATION[this.rotIdx];
    }
    return this.mode;
  }

  /**
   * One step of the director. `dt` is the REPLAY's own step, so the cue sheet (which is in footage
   * seconds) stays in sync at 1x, 0.5x and 0.25x — a slow-motion replay cuts at the same moments
   * in the FOOTAGE, exactly like a real replay desk.
   */
  private direct(dt: number): void {
    if (dt > 0) this.footT += dt;
    if (!this.auto) { this.evIdx = this.evCount; return; }
    const t = this.footT;
    const last = this.duration > 0 ? this.duration - TAIL_HOLD : Infinity;
    // 1. event cuts — a big air takes the jib, a respawn re-establishes wide
    while (this.evIdx < this.evCount && this.events[this.evIdx].t <= t) {
      const e = this.events[this.evIdx++];
      const dwell = t - this.shotT;
      if (t > last) continue;
      if (e.kind === 'air' && e.mag >= AIR_CUT_MAG && dwell >= AIR_MIN_DWELL && this.mode !== 'crane') {
        this.cutTo('crane');
        this.cutAt = t + CRANE_HOLD;
      } else if (e.kind === 'reset' && dwell >= MIN_DWELL) {
        this.cutTo('wide');
        this.cutAt = t + 3.0;
      }
    }
    // 2. the timer — held whenever a big air is queued inside AIR_LOOKAHEAD, so the shot that
    //    would have been 0.4 s old when the truck launched never blocks the jib cut
    let airSoon = false;
    for (let i = this.evIdx; i < this.evCount; i++) {
      const e = this.events[i];
      if (e.t > t + AIR_LOOKAHEAD) break;
      if (e.kind === 'air' && e.mag >= AIR_CUT_MAG) { airSoon = true; break; }
    }
    if (t >= this.cutAt && t < last && !airSoon) {
      this.cutTo(this.nextShot());
      this.cutAt = t + this.nextHold();
    }
  }

  // ------------------------------------------------------------------------------------------
  // THE SHOTS
  // ------------------------------------------------------------------------------------------

  /**
   * Fill `pose` for a replayed truck pose. `dt` is the REPLAY's own time step (already scaled by
   * the slow-motion factor), so a 0.25x replay drifts, pans and cuts in slow motion too.
   * No allocation: writes `pose.pos`, `pose.look`, `pose.fov` in place.
   */
  sample(fr: ReplayFrame, dt: number): void {
    const p = this.pose;
    const x = fr.x, y = fr.y, z = fr.z;
    // the shots' own clocks — each shot advances only its own counter
    this.chaseAngle += dt * CHASE_RATE;
    this.orbitPhase += dt * ORBIT_RATE;
    this.cranePhase += dt * CRANE_RATE;
    this.widePhase += dt * WIDE_RATE;
    this.wheelPhase += dt * WHEEL_RATE;
    this.followPhase += dt * FOLLOW_RATE;

    // the height trend the air shots read (a slow EMA of the replayed truck's height)
    if (!this.ySeeded) { this.ySlow = y; this.ySeeded = true; }
    else if (dt > 0) this.ySlow += (y - this.ySlow) * (1 - Math.exp(-dt / AIR_BAND_TAU));
    let air = (y - this.ySlow) / CRANE_AIR_REF;
    if (air < 0) air = 0; else if (air > 1) air = 1;

    this.direct(dt);

    switch (this.mode) {
      case 'chase': {
        // ---- the ORIGINAL replay shot, unchanged: cos/sin on x/z, +3.6 m up, look +1.3 m ------
        p.pos.set(x + Math.cos(this.chaseAngle) * CHASE_R, y + CHASE_H, z + Math.sin(this.chaseAngle) * CHASE_R);
        p.look.set(x, y + CHASE_LOOK_Y, z);
        p.fov = CHASE_FOV;
        break;
      }
      case 'trackside': {
        // ---- the broadcast fence camera: fixed world vantage, pans, long lens widening --------
        if (!this.anchored) this.anchorFrom(fr);
        p.pos.set(this.anchorX, Math.max(this.anchorY, this.groundAt(this.anchorX, this.anchorZ) + TRACK_H), this.anchorZ);
        p.look.set(x, y + TRACK_LOOK_Y, z);
        const dx = x - p.pos.x, dy = y - p.pos.y, dz = z - p.pos.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        p.fov = Math.min(TRACK_FOV_MAX, TRACK_FOV_MIN + d * TRACK_FOV_GAIN);
        this.keepOut(x, y, z);
        break;
      }
      case 'low': {
        // ---- the LOW HERO: at wheel height beside the line, the truck drives past the lens -----
        if (!this.anchored) this.anchorFrom(fr);
        const ly = Math.max(this.lowY, this.groundAt(this.lowX, this.lowZ) + LOW_H);
        p.pos.set(this.lowX, ly, this.lowZ);
        p.look.set(x, y + LOW_LOOK_Y, z);
        const dx = x - this.lowX, dy = y + LOW_LOOK_Y - ly, dz = z - this.lowZ;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        p.fov = Math.min(LOW_FOV_MAX, LOW_FOV_MIN + d * LOW_FOV_GAIN);
        this.keepOut(x, y, z);
        break;
      }
      case 'crane': {
        // ---- the JIB: swings round and RISES with the truck, tightening as it goes ------------
        const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, dt, false);
        const az = yaw + Math.PI + this.cranePhase;
        const r = CRANE_R + CRANE_R_AIR * air;
        p.pos.set(x + Math.sin(az) * r, y + CRANE_H + CRANE_H_AIR * air, z + Math.cos(az) * r);
        p.look.set(x, y + CRANE_LOOK_Y, z);
        p.fov = CRANE_FOV - CRANE_FOV_AIR * air;
        break;
      }
      case 'wide': {
        // ---- the WIDE ARENA establishing shot: high, outside, slow arc, aimed past the truck --
        if (!this.anchored) this.anchorFrom(fr);
        const az = this.widePhase;
        p.pos.set(this.wideX + Math.sin(az) * WIDE_R, Math.max(this.wideY + WIDE_H, this.groundAt(this.wideX, this.wideZ) + WIDE_H), this.wideZ + Math.cos(az) * WIDE_R);
        // aim between the truck and the field it is driving on, so the stadium reads
        p.look.set(x + (this.wideX - x) * WIDE_LOOK_MIX, y + ORBIT_LOOK_Y + (this.wideY - y) * WIDE_LOOK_MIX, z + (this.wideZ - z) * WIDE_LOOK_MIX);
        p.fov = WIDE_FOV;
        break;
      }
      case 'wheel': {
        // ---- the TIGHT wheel shot: hub height, 3.6 m off, slow drift round the near corner ----
        const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, dt, false);
        const az = yaw + this.wheelPhase;
        p.pos.set(x + Math.sin(az) * WHEEL_R, y + WHEEL_DY, z + Math.cos(az) * WHEEL_R);
        p.look.set(x, y + WHEEL_LOOK_Y, z);
        p.fov = WHEEL_FOV;
        break;
      }
      case 'follow': {
        // ---- the FOLLOW: a low chase that pushes in through the air ---------------------------
        const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, dt, false);
        const az = yaw + Math.PI + this.followPhase;
        const r = FOLLOW_R + FOLLOW_R_AIR * air;
        const fx = Math.sin(yaw), fz = Math.cos(yaw);
        p.pos.set(x + Math.sin(az) * r, y + FOLLOW_H + FOLLOW_H_AIR * air, z + Math.cos(az) * r);
        p.look.set(x + fx * FOLLOW_LEAD, y + FOLLOW_LOOK_Y, z + fz * FOLLOW_LEAD);
        p.fov = FOLLOW_FOV;
        break;
      }
      default: {
        // ---- orbit: a hero orbit held in the truck's (low-passed) heading frame ----------------
        const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, dt, false);
        const az = yaw + this.orbitPhase;
        p.pos.set(x + Math.sin(az) * ORBIT_R, y + ORBIT_H, z + Math.cos(az) * ORBIT_R);
        p.look.set(x, y + ORBIT_LOOK_Y, z);
        p.fov = ORBIT_FOV;
        break;
      }
    }

    // ---- never inside the dirt (the one hard floor every shot obeys) --------------------------
    const floor = this.groundAt(p.pos.x, p.pos.z) + REPLAY_CAM_CLEAR;
    if (p.pos.y < floor) p.pos.y = floor;
  }
}

/**
 * The LIVE spectator camera ('drone' camera mode): a slow orbit around the truck at a chosen
 * radius and height. main.ts owns the mode switch; this only answers "where does the drone sit
 * this frame".
 */
export class DroneCam {
  /** The pose `update()` just wrote. Stable reference — never re-assigned. */
  readonly pose: CamPose = { pos: new THREE.Vector3(0, 12, -20), look: new THREE.Vector3(0, 2, 0), fov: DRONE_FOV };

  /** Orbit radius (m) off the truck, height (m) above it, drift rate (rad/s) — retunable live. */
  radius = DRONE_R;
  height = DRONE_H;
  rate = DRONE_RATE;

  private az = 0;
  /** The damped OFFSET from the truck (world axes) — see DRONE_OFFSET_FOLLOW. */
  private ox = 0; private oy = DRONE_H; private oz = -DRONE_R;

  /**
   * Engage: put the drone BEHIND the truck's heading and snap it there (no fly-in from wherever
   * the chase camera happened to be). `yaw` is the truck's heading in the same convention as
   * ReplayCam (rad, 0 = +Z); `floorY` is the stands floor at the drone's spot.
   */
  begin(tx: number, ty: number, tz: number, yaw: number, floorY: number): void {
    this.az = yaw + Math.PI;
    this.ox = Math.sin(this.az) * this.radius;
    this.oz = Math.cos(this.az) * this.radius;
    this.oy = this.height;
    let py = ty + this.oy;
    const floor = floorY + DRONE_FLOOR_CLEAR;
    if (py < floor) py = floor;
    this.pose.pos.set(tx + this.ox, py, tz + this.oz);
    this.pose.look.set(tx, ty + DRONE_LOOK_Y, tz);
  }

  /**
   * One frame of the drone. `dt` is the live frame's own delta (the drone is never slowed);
   * `floorY` keeps it out of the seating bowl. The look-at is the truck itself — no lag — so the
   * truck can never drift off the frame at speed.
   */
  update(dt: number, tx: number, ty: number, tz: number, floorY: number): void {
    this.az += dt * this.rate;
    const ix = Math.sin(this.az) * this.radius;
    const iz = Math.cos(this.az) * this.radius;
    const k = dt > 0 ? 1 - Math.exp(-dt * DRONE_OFFSET_FOLLOW) : 0;
    this.ox += (ix - this.ox) * k;
    this.oy += (this.height - this.oy) * k;
    this.oz += (iz - this.oz) * k;
    let py = ty + this.oy;
    const floor = floorY + DRONE_FLOOR_CLEAR;
    if (py < floor) py = floor;
    this.pose.pos.set(tx + this.ox, py, tz + this.oz);
    this.pose.look.set(tx, ty + DRONE_LOOK_Y, tz);
    this.pose.fov = DRONE_FOV;
  }
}
