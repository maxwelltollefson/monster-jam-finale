/**
 * Replay + spectator cameras (VR wave 2).
 *
 * Two small pose generators, both pure math: they read a truck pose and WRITE a camera pose
 * (world-space position + world-space look-at point + the vertical FOV the shot wants). Nothing
 * here touches the scene, the renderer or the camera object, so the flat camera applies the pose
 * itself (`applyCameraPose()` in main.ts) and a VR head can ride the exact same numbers later —
 * the pose is the whole contract, and there is nothing to un-parent.
 *
 *   ReplayCam — the REPLAY lens (three shots, cycled with the CAMERA key while a replay plays):
 *     'orbit'     the default: a hero orbit held in the REPLAYED truck's heading frame. The
 *                 azimuth is the truck's (low-passed) yaw plus a slowly drifting phase, so the
 *                 shot travels with the truck down the track — "watch your own jump from outside".
 *     'trackside' a FIXED world vantage point, anchored (by main.ts) beside the middle of the
 *                 footage and 13 m off the truck's line, 2.4 m up. It pans with the truck and its
 *                 lens widens as the truck travels away, like a broadcast camera at the fence.
 *     'chase'     the ORIGINAL replay shot, preserved bit-for-bit: a fixed 13.5 m radius orbit at
 *                 +3.6 m, 0.42 rad/s, looking 1.3 m above the truck. It is what the replay did
 *                 before this pass, kept so the old framing is one key press away.
 *
 *   DroneCam — the LIVE spectator camera (the 'drone' camera mode). A slow orbit around the truck
 *     at a chosen radius and height, seeded behind the truck's heading when it is switched on.
 *     It is a CAMERA: the truck is still driven by the player's inputs exactly as before.
 *
 * NO PER-FRAME ALLOCATION: every scratch (quaternion, vector, the pose itself) is allocated once
 * in the constructor; `sample()` / `update()` only write into it. `pose` is a stable object — keep
 * the reference and read its fields.
 */
import * as THREE from 'three';
import type { ReplayFrame } from './fx';

/** The three replay shots. Order is the cycle order of the CAMERA key. */
export type ReplayCamMode = 'orbit' | 'trackside' | 'chase';
export const REPLAY_CAM_MODES: readonly ReplayCamMode[] = ['orbit', 'trackside', 'chase'];
/** Short label for the on-screen banner, per mode. */
export const REPLAY_CAM_LABEL: Record<ReplayCamMode, string> = {
  orbit: 'ORBIT', trackside: 'TRACKSIDE', chase: 'CHASE',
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

// ---- trackside (a fixed fence camera) ----------------------------------------------------------
/** How far to the side of the truck's line the fixed camera stands (m). */
const TRACK_SIDE = 13.0;
/** Its height above the truck's origin at the anchor point (m). */
const TRACK_H = 2.4;
/** Lens: a long-ish 46 deg at the anchor, widening with distance so the truck never shrinks out. */
const TRACK_FOV_MIN = 46;
const TRACK_FOV_MAX = 72;
const TRACK_FOV_GAIN = 0.55;
const TRACK_LOOK_Y = 1.3;

// ---- chase (the ORIGINAL replay shot — the numbers the replay used before this pass) -----------
const CHASE_R = 13.5;
const CHASE_H = 3.6;
const CHASE_RATE = 0.42;
const CHASE_LOOK_Y = 1.3;
const CHASE_FOV = 62;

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
  /** The shot in use. Survives across replays; main.ts's CAMERA key cycles it while playing. */
  mode: ReplayCamMode = 'orbit';
  /** The pose `sample()` just wrote. Stable reference — never re-assigned. */
  readonly pose: CamPose = { pos: new THREE.Vector3(0, 6, -16), look: new THREE.Vector3(0, 2, -6), fov: ORBIT_FOV };

  /** The original chase orbit's angle: kept across replays, exactly like the old module counter. */
  private chaseAngle = 0;
  /** The hero orbit's own drift phase (rad). */
  private orbitPhase = ORBIT_SEED;
  /** Low-passed truck heading (rad, 0 = +Z) and whether it has been seeded yet. */
  private yawEma = 0;
  private yawSeeded = false;
  /** The fixed trackside vantage point (world space) and whether it has been set yet. */
  private anchored = false;
  private anchorX = 0;
  private anchorY = 0;
  private anchorZ = 0;

  // scratch — allocated once
  private readonly _q = new THREE.Quaternion();
  private readonly _f = new THREE.Vector3();

  /** A replay is starting: re-seed the heading filter and drop the trackside anchor. */
  begin(): void {
    this.yawSeeded = false;
    this.anchored = false;
  }

  /** Choose a shot. Returns the mode actually set (anything unknown is ignored). */
  set(m: ReplayCamMode): ReplayCamMode {
    if (REPLAY_CAM_MODES.indexOf(m) >= 0) this.mode = m;
    return this.mode;
  }

  /** Next shot in the cycle (orbit → trackside → chase). Returns the new mode. */
  cycle(): ReplayCamMode {
    const i = REPLAY_CAM_MODES.indexOf(this.mode);
    return this.set(REPLAY_CAM_MODES[(i + 1) % REPLAY_CAM_MODES.length]);
  }

  /**
   * Anchor the trackside shot to a pose — main.ts hands it the MIDDLE of the footage at replay
   * start so the fence camera stands where the action is rather than where the truck started.
   * `right` is taken from the pose's own heading, `TRACK_SIDE` metres off the truck's line.
   */
  anchorFrom(fr: ReplayFrame): void {
    const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, 0, true);
    // right-hand side of the truck: Ry(yaw) applied to +X
    this.anchorX = fr.x + Math.cos(yaw) * TRACK_SIDE;
    this.anchorY = fr.y + TRACK_H;
    this.anchorZ = fr.z - Math.sin(yaw) * TRACK_SIDE;
    this.anchored = true;
  }

  /**
   * The truck's heading (rad, 0 = +Z) from a replayed quaternion.
   * `dt > 0` low-passes it into `yawEma` (the orbit holds a steady camera through a flip);
   * `dt === 0` with `seed` true sets `yawEma` outright (the trackside anchor wants the raw yaw).
   * A truck standing on its nose has no heading to read: the last one is held.
   */
  private headingOf(qx: number, qy: number, qz: number, qw: number, dt: number, raw: boolean): number {
    this._q.set(qx, qy, qz, qw);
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

  /**
   * Fill `pose` for a replayed truck pose. `dt` is the REPLAY's own time step (already scaled by
   * the slow-motion factor), so a 0.25x replay drifts and pans in slow motion too.
   * No allocation: writes `pose.pos`, `pose.look`, `pose.fov` in place.
   */
  sample(fr: ReplayFrame, dt: number): void {
    const p = this.pose;
    const x = fr.x, y = fr.y, z = fr.z;
    // the shot's own clock — every mode advances only its own counter
    this.chaseAngle += dt * CHASE_RATE;
    this.orbitPhase += dt * ORBIT_RATE;

    if (this.mode === 'chase') {
      // ---- the ORIGINAL replay shot, unchanged: cos/sin on x/z, +3.6 m up, look +1.3 m ----
      p.pos.set(x + Math.cos(this.chaseAngle) * CHASE_R, y + CHASE_H, z + Math.sin(this.chaseAngle) * CHASE_R);
      p.look.set(x, y + CHASE_LOOK_Y, z);
      p.fov = CHASE_FOV;
      return;
    }

    if (this.mode === 'trackside') {
      if (!this.anchored) this.anchorFrom(fr);
      p.pos.set(this.anchorX, this.anchorY, this.anchorZ);
      p.look.set(x, y + TRACK_LOOK_Y, z);
      // a broadcast lens: tighten at the anchor, widen as the truck travels away
      const dx = x - this.anchorX, dy = y - this.anchorY, dz = z - this.anchorZ;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      p.fov = Math.min(TRACK_FOV_MAX, TRACK_FOV_MIN + d * TRACK_FOV_GAIN);
      return;
    }

    // ---- orbit: a hero orbit held in the truck's (low-passed) heading frame ----
    const yaw = this.headingOf(fr.qx, fr.qy, fr.qz, fr.qw, dt, false);
    const az = yaw + this.orbitPhase;
    p.pos.set(x + Math.sin(az) * ORBIT_R, y + ORBIT_H, z + Math.cos(az) * ORBIT_R);
    p.look.set(x, y + ORBIT_LOOK_Y, z);
    p.fov = ORBIT_FOV;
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
