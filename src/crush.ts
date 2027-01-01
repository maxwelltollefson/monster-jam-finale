import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';
import { CarCrusher, GlassBurst, CRUSH, heightFraction, isGlassMaterial, shardPoolSize } from './crushModels';
import { bootStage, keepAlive } from './bootProgress';
import { playerTruckBody } from './truck';

/** A drivable-over wreck model (downloaded car, bus, etc.) normalised to its own bounding box. */
export interface CarModel {
  scene: THREE.Object3D;
  len: number;   // along +Z after normalisation
  wid: number;   // along X
  hgt: number;   // along Y
}

export interface CrushCar {
  group: THREE.Group;
  body: any;
  crush: number;
  hx: number; hy: number; hz: number;
  flat: boolean;
  blob: THREE.Mesh;
  /** Terrain height under the wreck's footprint, refreshed every update (see setGroundY). */
  groundY: number;
  /** Progressive vertex deformation for this wreck (see crushModels.ts). */
  deformer: CarCrusher | null;
  /** Damage currently baked into the vertex data — lags `crush` by a frame or two. */
  deformed: number;
  /** Height of the wreck's top above its own footprint at the current damage, metres. */
  topY: number;
  /** Collider the wreck started with; the crush shrinks the box down from these. */
  baseHy: number; baseHx: number; baseHz: number;
  /** Glass shatter bookkeeping: fade clock (-1 = intact), materials owned by this wreck. */
  glassT: number;
  glassMats: THREE.Material[] | null;
  burst: GlassBurst | null;
  /** Mass this wreck keeps for life, kg (a~2.4 t sedan, ~11 t bus, ~12 t fire truck). */
  mass: number;
  /**
   * Seconds until this wreck may take another impact impulse (see HIT_COOLDOWN). One shove per
   * blow: the truck has to keep driving into it for another.
   */
  hitCool: number;
  /**
   * Penetration of the truck's footprint into this wreck's box this step, metres (0 = not
   * touching). Written by the contact test in stepCar; read by the crush rules.
   */
  depth: number;
  /**
   * True while the NEXT blow on this wreck counts as a fresh hit: the truck is not already pushing
   * it. Set back to true the moment the truck's footprint leaves the box.
   */
  fresh: boolean;
  /**
   * The body's own up-vector, as the world Y it points at: 1 = on its wheels, 0 = on its side,
   * -1 = on its lid. Refreshed every service pass; read by placeInner() to keep the mesh on the
   * collider's lowest face whichever way up the car ends.
   */
  upY: number;
}

/** One row of the perf/height report `Cars.stats()` hands back to the probes. */
export interface CrushStat {
  index: number; name: string; crush: number; deformed: number; flat: boolean;
  height: number; restHeight: number; ratio: number;
  verts: number; tris: number; glassBroken: boolean;
  lastMs: number; lastVerts: number; passes: number; hy: number;
  /** Mass the wreck actually carries right now, kg (must stay at its vehicle mass). */
  mass: number;
  /** True while the body is asleep in the physics world (nothing is moving it). */
  frozen: boolean;
}

export interface Cars {
  list: CrushCar[];
  /**
   * One wreck pass. `warp` gates the vertex-warp budget: main.ts passes false for the second and
   * later fixed sub-steps of the same frame, so the FRAME_VERTS budget is spent once per frame
   * (see the note in buildCars.update).
   */
  update(dt: number, truckPos: THREE.Vector3, speedMps: number, warp?: boolean): number;
  /**
   * Add more wrecks to this same set after it was built (used for the converted Cookies pack,
   * which only arrives once its manifest and GLBs have loaded). The new wrecks join the existing
   * update loop, so they inherit the crush physics, contact-shadow blobs and the flatten-at-0.55
   * plate swap without the caller having to update them separately.
   */
  register(layout: CarSpot[], models?: CarModel[], colorOffset?: number): CrushCar[];
  /**
   * Where the ground is, in world y, at any (x, z). The contact-shadow blobs sit on it, so a
   * wreck up on the 1.45 m Allegiant platform gets its shadow on the platform instead of 1.4 m
   * below it on the stadium floor. Without a callback the blobs assume a flat floor at y 0.
   * Arena/main passes `(x, z) => arena.dirt.heightAt(x, z)`, which already includes the ruts.
   */
  setGroundY(fn: GroundY | null): void;
  /**
   * Drive one wreck to a damage level directly (0..1) and bake the vertex data right now, skipping
   * the per-frame vertex budget. Used by the scripted crush checks to sample the damage -> height
   * curve, and handy for level loads.
   */
  setDamage(index: number, d: number): CrushStat | null;
  /** Per-wreck damage / height / cost report (for the probes and the headless checks). */
  stats(): CrushStat[];
  /**
   * NET WORLD SYNC — read one wreck's crush + world pose into `out` (reused, 8 numbers:
   * `[crush, x, y, z, qx, qy, qz, qw]`). Cheap enough to poll for every wreck a few times a
   * second: it reads the group, which `update()` already syncs from the body.
   */
  netRead(index: number, out: number[]): boolean;
  /**
   * NET WORLD SYNC — put one wreck where the OTHER device has it: the same crush (never less than
   * the local value, so a reordered snapshot cannot un-flatten a car) and the same world pose.
   * The damage goes through the same bake path setDamage() uses, so the vertices, the collider
   * and the glass all follow; the pose is the wreck's own Jolt body, deactivated so it stays put.
   */
  netApply(index: number, crush: number, x: number, y: number, z: number,
    qx: number, qy: number, qz: number, qw: number): boolean;
  /**
   * The live impact/crush numbers (see CrushTuning). Read-only for the game; the probes nudge it
   * to sweep the model without a reload.
   */
  tuning: CrushTuning;
  /**
   * Crush-side health report: exceptions the update guard swallowed (with the first message),
   * shard bursts in the air, glass materials mid-fade, and every non-finite vertex the warp
   * had to repair. All of these must stay at zero on a healthy run.
   */
  audit(): CrushAudit;
}

/** Health counters for the crush system — see Cars.audit(). */
export interface CrushAudit {
  /** Exceptions caught by the update / setDamage guards. */
  updateErrors: number;
  /** Text (and stack) of the first one, null while there were none. */
  firstError: string | null;
  /** Glass bursts alive right now, and the cap on concurrent bursts. */
  burstsLive: number; burstCap: number;
  /** Wreck meshes with glass currently fading out. */
  glassFading: number;
  /** Vertices the warp repaired because the result was non-finite (must be 0). */
  badVerts: number;
  /** Vertices that arrived non-finite in the source GLBs and were repaired at bake time. */
  badRest: number;
  /** Shard geometries parked in the reuse pool. */
  shardPool: number;
}

/** World y of the ground under a wreck at (x, z). */
export type GroundY = (x: number, z: number) => number;

/** Height the contact-shadow blob is held above the dirt, metres. */
const BLOB_LIFT = 0.02;

const CAR_LEN = 4.55, CAR_WID = 1.86, CAR_H = 1.24;

// ---------- crush-car physics: the wrecks are FREE bodies ----------
// A wreck is an ordinary dynamic 2.4 t sedan / 11 t bus / 12 t fire truck for its whole life: never
// kinematic, never velocity-clamped. The old "parked = kinematic + a velocity handbrake" model is
// gone, and the measurements below are why.
//
// THE ONE HARD CONSTRAINT: THE TRUCK CAN ONLY BE STOPPED BY SOMETHING BELOW ITS BELLY.
// The truck's tyres are suspension RAYS (no tyre bodies exist) and its lowest rigid box is the
// belly plane 1.00 m above the dirt, so a wreck collider taller than that is a WALL the solver
// answers by punting the truck. Measured, wreck forced free+dynamic, 12 mph flank hit, collider
// half-height set directly, 1/120 s steps:
//     half 0.05 (0.10 m tall) -> truck 12.0 -> 10.9 mph, no reversal, wreck 0.00 m
//     half 0.15 (0.30 m)       -> 12.0 -> 10.0,   wreck 0.01 m
//     half 0.20 (0.40 m)       -> 12.0 ->  9.6,   wreck 0.01 m
//     half 0.31 (0.62 m)       -> 12.0 ->  2.9,   wreck 0.57 m at 4.3 m/s
//     half 0.42 (0.84 m)       -> truck reversed to -12.3 mph, wreck punted 6.3 m/s
// RE-MEASURED WITH THE REACTION IMPULSE IN PLACE, because the user's "the tire goes through the car
// body when it is not crushed yet" invited the obvious fix: let the collider BE the car and put the
// tyre on its roof. It is worse than the slab. A wreck collider as tall as the car is no longer a
// bounce — the truck's belly catches the box's side and the truck SOMERSAULTS over it. Throttled
// climb onto an uncrushed 1.72 m sedan, throttle held 5 s, 1/120 s steps, collider top driven
// through baseHy (the same path refreshCollider uses):
//     top 1.72 m -> body up-vector ends at -0.96 (on its lid), min speed 0.04 mph, 4.4 s below upY 0.8
//     top 0.80 m -> upY 0.01, 4.4 s on its side
//     top 0.60 m -> upY -0.11 in 1 run of 3
//     top 0.40 m -> upY 0.99, 30 mph away  (this build)
// So the cap is right and the cap is not the thing to tune. What the user is seeing is the car not
// folding under the truck: the tyres ride the 0.40 m plate and the 1.6 m car stands there intact
// around them. The fix for THAT is the weight-crush below (SIT_*), which folds the car in ~0.4 s,
// plus the friction (CAR_FRICTION) that was letting the tyres spin instead of climbing off it.
//
// And the wreck is still NOT a speed bump: the tyre ray climbs over it, so the box itself feels
// NOTHING from a ray contact (a ray contact puts force on the truck only). That is why the last
// generation read as "cars are rocks": whatever mass a wreck
// had, no solver contact could ever move it — measured 25 mph flank hit: wreck moved 0.13-0.23 m
// while the truck rode over it. So the shove is applied here, in `impact()`: the wreck takes the
// plastic two-body share mTruck/(mTruck+mWreck) of the closing speed AND THE TRUCK IS HANDED THE
// EQUAL AND OPPOSITE IMPULSE ON THE SAME STEP, so the pair leaves the hit travelling at the same
// speed (mTruck/(mTruck+mWreck) v each — the plastic two-body result) and the wreck's momentum
// comes out of the truck's, not out of nowhere.
//
// The reaction is not a nicety — it is the whole of the user's "the cars seem to move as if they
// don't weigh much". Measured with the share only (20 mph coast-in, 8.0 m/s closing, 2.4 t sedan):
// the wreck took 5.54 m/s and the truck went 8.00 -> 7.96 m/s, so the hit created 31 % more
// momentum than the truck went in with and the truck felt nothing at all, which is what a
// weightless obstacle feels like. It also let the closing speed stay at 8 m/s, so the re-shove
// every HIT_COOLDOWN topped the wreck back up to the full share over and over: 4.8-5.3 m of slide
// on that hit against 2.0 m with the repeat switched off. Both are gone with the reaction (numbers
// in the block inside impact()).
//
// RETUNED: the truck paid the WHOLE plastic reaction (30.6 % of its speed per 2.4 t sedan, measured
// at every arrival speed from 10 to 47 mph) and the owner asked for the cars to cost him less. It
// now pays TUNE.hitReact (0.45) of it, scaled back up by the wreck's own mass so the heavy stuff is
// unchanged — see HIT_REACT / HIT_REACT_LIGHT / HIT_REACT_HEAVY.
const COL_HEIGHT_FRAC = 0.62;   // collider height = this fraction of the model height
const COL_HEIGHT_MAX = 0.40;    // ...capped BELOW the tyre's widest point and the 1.00 m belly (see above)
const CONVEX_RADIUS = 0.14;     // rounded edges -> the tyre rolls up the shoulder instead of biting in
// WRECK FRICTION IS TWO THINGS AT ONCE, because Jolt combines sqrt(tyre curve x body friction) for a
// wheel contact and sqrt(f1 x f2) for a body contact. Measured with the wreck's body friction swept
// (flat floor, 6 m/s shove + a throttled climb onto a wreck, `mu` = Jolt's own longitudinal lambda /
// suspension lambda at the tyre):
//   CAR_FRICTION   tyre mu on the wreck    wreck's own slide on the dirt
//      0.55        0.57-0.64 (0.74x dirt)  decel 8.0 m/s2, 2.33 m
//      0.80        0.63-0.75               decel 9.2 m/s2, 1.95 m
//      0.95        0.68-0.82 (0.97x dirt)  decel 10.1 m/s2, 1.79 m
// At 0.55 the tyres lit up at 4-5x slip the moment they were on a wreck ("the friction on the cars
// are too low"); 0.95 puts the tyre back on its dirt grip and costs the wreck 0.5 m of slide.
const CAR_FRICTION = 0.95;      // wreck-vs-dirt mu (and, through Jolt's sqrt combine, the tyre's mu on it)
const CAR_RESTITUTION = 0.0;    // a wreck contact must never add energy back
const CAR_LINEAR_DAMPING = 0.12;  // was 0.55: the dirt's friction stops a wreck, not the damper
const CAR_ANGULAR_DAMPING = 0.45; // was 1.10: a punted car has to be able to roll and tumble
// Masses. A real full-size sedan is ~1800 kg and a school bus 12000+ kg; the old 700 kg wreck was
// lighter than a quad bike, which is why the 5.4 t truck punted them across the yard.
const MASS_SEDAN = 2400;        // 4.4-6.4 m sedan / wagon (a 1964 Continental is ~2400 kg)
const MASS_VAN = 3800;          // 6.4-7.5 m full-size van / box van / stretch limo
const MASS_FIRETRUCK = 12000;   // 7.5-9.5 m fire truck / heavy truck
const MASS_BUS = 11000;         // >= 9.5 m school bus

// ---------- the impact model (how a hit moves and dents a wreck) ----------
const TRUCK_MASS = 5443;        // kg (TRUCK.mass): the wreck's share of a plastic hit is
                                // mTruck/(mTruck+mWreck), which is 0.694 for a 2.4 t sedan
const TRUCK_HALF_W = 1.91;      // m: the truck's tyre envelope half-width (track/2 + width/2)
const TRUCK_HALF_L = 2.60;      // m: nose tip ahead of the body origin
// Below this closing speed the truck is only rolling into the wreck: a parked car's brakes hold,
// nothing moves and nothing dents. Measured 5 mph nudge (hold-released approach): wreck 0.00 m,
// crush 0.00, no wake, truck 5.00 -> 4.86 mph. 5.4 mph (2.4 m/s) is where a hit starts.
const HIT_MIN = 2.4;            // m/s closing speed (5.4 mph)
const HIT_DEFICIT_MIN = 0.30;   // m/s of normal-speed deficit still owed before another impulse
const HIT_COOLDOWN = 0.18;      // s between impulses: one shove per blow, and a bulldozed wreck
                                // gets shoved again every 0.18 s while the truck keeps driving in
const HIT_SPIN = 0.22;          // rad/s of tip per m/s handed over (the low hit kicks the wheels
                                // out from under it, so the car rolls up and over)
const HIT_SPIN_MAX = 3.2;       // rad/s
// The tyre rides UP the wreck's flank, so the blow is not purely horizontal: it wedges the car up
// as well as along. Measured: a purely horizontal shove of 7.5 m/s dies 1.0 m from where it started
// (the box's leading edge stubs into the dirt, vy 1.1 m/s, and it stops), while the same shove with
// a lift component is off the ground and travels several metres. This is that lift, as a fraction
// of the horizontal share.
const HIT_LIFT = 0.22;          // vertical share of the impulse
const HIT_LIFT_MAX = 3.0;       // m/s of upward velocity at most
// HOW MUCH OF THE PLASTIC REACTION THE TRUCK ACTUALLY PAYS (TUNE.hitReact). The WRECK's share stays
// the exact two-body result — mTruck/(mTruck+mWreck) v = 0.694 v on a 2.4 t sedan, plus the lift and
// the roll — because that is what makes it POP and fly. The equal-and-opposite reaction on the truck
// is the MOST a collision can cost it, and it is more than a monster truck really loses: measured at
// hitReact 1, plowing ONE parked 2.4 t sedan took the truck from 32.3 to 22.5 mph (-30.6 % of its
// speed) at every arrival speed from 10 to 47 mph — the owner's "the cars slow you down too much".
// A monster truck pays less for three real reasons: it is 5.4 t and ON THE THROTTLE (a full-throttle
// pull puts 30-40 kN into the dirt at the contact patch = 5-7 kN*s inside the 0.18 s HIT_COOLDOWN
// window, 1.0-1.3 m/s of speed handed straight back), the ruined car is crushed DOWN under the
// truck's weight instead of being shoved sideways clear of it, and the tyres ride its flank rather
// than meeting it as a wall. So the truck pays `hitReact` of the plastic reaction and the wreck
// still takes all of it:
//   hitReact 1.00 -> the truck keeps 69.4 % of its speed per 2.4 t sedan (the old behaviour)
//   hitReact 0.45 -> 86.2 % per sedan; a 0.4 t plate of debris effectively nothing
// ...and the base reaction is then scaled back up by the WRECK'S OWN WEIGHT, so the heaviest
// obstacles are deliberately untouched: an 11 t school bus still costs 0.67 v (measured 33.7 ->
// 11.1 mph before, and the same after), a 12 t truck the same, the 3.8 t limo pays ~57 % of full.
// MOMENTUM, stated honestly: at hitReact 1 the pair conserves momentum (measured 65.6 -> 65.9 t*m/s,
// +0.6 %); at 0.45 the wreck leaves at the same 0.694 v while the truck keeps 0.306 v x 0.55 more,
// i.e. the PAIR carries +17 % momentum (measured below in the doc) — bounded, and of the same order
// as the drive impulse the throttle puts back during the blow, which is the external force the
// original one-sided model did not have. It also means the truck still arrives at the wreck faster
// than the wreck leaves, so the closing speed does not vanish: re-shoves stay possible, which is why
// the bulldozing loop has to be re-measured after any change here (HIT_COOLDOWN / HIT_DEFICIT_MIN).
const HIT_REACT = 0.45;         // share of the plastic reaction the truck pays for a light wreck
const HIT_REACT_LIGHT = 2400;   // kg: at or below this mass the base reaction applies in full
const HIT_REACT_HEAVY = 9000;   // kg: at or above this the truck pays the whole plastic reaction
// Measured, hold-released flank hits into a 2.4 t sedan (wreck 7, +X, 160 steps):
//   5 mph  -> crush 0.00, wreck 0.00 m
//   8 mph  -> crush 0.16, wreck 0.7 m
//   12 mph -> crush 0.24, wreck 1.0 m at 3.6 m/s, truck 12.0 -> 8.5 mph, no reversal
//   25 mph -> crush 0.50 + the fold below = flat, wreck 1.7 m at 7.4 m/s, truck 25.0 -> 15.9
const DENT_K = 0.065;           // crush per m/s of velocity handed to the wreck
const DENT_MAX = 0.55;          // most one impact can dent (a 25 mph hit + the fold below = flat)
// A wreck that has STARTED to fold folds quickly under the truck's weight; an intact one resists.
// This is the yield threshold that keeps a 12-15 mph shove at "a dent" (0.2-0.3) while a 20-30 mph
// hit ends as a flat plate, instead of both ending at the same crush.
const FOLD_AT = 0.38;           // crush at which the wreck starts to collapse under the truck
const FOLD_RATE = 0.95;         // crush per second while the truck's weight is on a folding wreck
// The truck landing ON a wreck (its own downward speed) is the big Monster Jam hit: it caves the
// car in far faster than shoving it sideways does.
const LAND_DV = 1.1;            // m/s of downward truck speed in one step = the truck is coming down
const LAND_K = 0.16;            // crush per m/s of landing speed
const LAND_MAX = 0.30;          // most one landing step can add
// THE TRUCK'S WEIGHT ON A WRECK CAVES IT IN — and this is what closes the user's "the tire goes
// through the car body when it is not crushed yet". The collider has to stay under the truck's
// 1.00 m belly (see the cap note at the top), so the tyres ride a 0.40 m plate whatever the car's
// height is: the only way the tyre is not left buried in an INTACT 1.6 m car is for the car to
// fold as soon as the truck's weight is on it. Measured, uncrushed 2.4 t sedan, throttle held from
// a standstill behind it: the tyres are on the wreck 1.25-1.60 s and the wreck's crush used to sit
// at 0.11-0.19 for the whole crossing (a 12 mph hit dented once, then nothing: DENT only fires on a
// FRESH blow and FOLD_AT needs 0.38), so the car stood there intact around the tyres and the truck
// spun at 4-5x slip for 1.5 s and rolled itself over in 1 run of 2. With the gate at 4.5 m/s and
// 1.2/s the wreck is flat (crush 0.55) 0.4 s after the tyres touch it: the same runs end with the
// truck UPRIGHT (body up-vector 0.99/0.93), 5-11 mph at the lowest and 34-37 mph away, and the mean
// penetration of the tyre into the car's body over a pass falls from 1.14 m to 0.35 m.
// "On it" is unchanged: the wreck's box is under the truck's body and the truck's origin is more
// than 1.55 m above the wreck's own footprint (it rides at 1.39 m on flat dirt, 1.79 m on a 0.40 m
// plate). Only the speed gate moved: 0.9 m/s (a truck that had stopped) -> 4.5 m/s (any truck whose
// tyres are on the car).
const SIT_SPEED = 4.5;          // m/s: above this the truck is flying over the wreck, not on it
const SIT_HEIGHT = 1.55;        // m of truck origin above the wreck's footprint
const SIT_RATE = 1.2;           // crush per second while the truck's tyres are on the wreck
// The truck is STANDING ON a wreck (its tyres are on the collider's top face) when its origin is a
// ride height (1.39 m) above the box's top face. Beside a wreck the origin is at boxTop + 1.39 - h,
// so the two are h apart and 1.20 m splits them for any box at least 0.25 m tall. Boxes flatter than
// that (a fully crushed wreck) are never treated as stood-on — a flat plate has to keep shoving the
// truck the way it always did.
const ON_TOP_RIDE = 1.20;
const ON_TOP_MIN_HY = 0.175;    // 0.35 m tall box: below this the height test cannot tell on/off
// ...and a wreck that is itself slammed (into the dirt, or into another wreck) takes damage too.
// Only a genuinely violent slam: the 3-7 m/s the wreck itself takes from the blow above is not a
// slam (that would dent the car twice for one hit — measured: a 12 mph shove read 0.55, i.e. flat,
// purely from this term). A car thrown into the dirt at the end of a 25 mph punt does count.
const SLAM_DV = 2.5;            // m/s of the wreck's own dv in one step
const SLAM_K = 0.004;           // crush per m/s of slam
const SLAM_MAX = 0.02;

/**
 * The live copy of the numbers above that the per-step code reads. Same values — this object only
 * exists so `Cars.tuning` can be nudged from the probes (`__MJ.arena.cars.tuning`) without a
 * reload, and so every one of these numbers is documented in a single place. Nothing in the game
 * writes to it.
 */
export interface CrushTuning {
  hitMin: number; hitDeficitMin: number; hitCooldown: number; hitSpin: number; hitSpinMax: number;
  hitLift: number; hitLiftMax: number; hitReact: number;
  dentK: number; dentMax: number; foldAt: number; foldRate: number;
  landDv: number; landK: number; landMax: number;
  sitSpeed: number; sitHeight: number; sitRate: number;
  slamDv: number; slamK: number; slamMax: number;
}
const TUNE: CrushTuning = {
  hitMin: HIT_MIN, hitDeficitMin: HIT_DEFICIT_MIN, hitCooldown: HIT_COOLDOWN,
  hitSpin: HIT_SPIN, hitSpinMax: HIT_SPIN_MAX, hitLift: HIT_LIFT, hitLiftMax: HIT_LIFT_MAX,
  hitReact: HIT_REACT,
  dentK: DENT_K, dentMax: DENT_MAX, foldAt: FOLD_AT, foldRate: FOLD_RATE,
  landDv: LAND_DV, landK: LAND_K, landMax: LAND_MAX,
  sitSpeed: SIT_SPEED, sitHeight: SIT_HEIGHT, sitRate: SIT_RATE,
  slamDv: SLAM_DV, slamK: SLAM_K, slamMax: SLAM_MAX,
};

// ---------- progressive crush tuning ----------
// The wreck's box height follows the roof collapse (crushModels.ts gives the fraction). The
// underside of the box stays put, so a crushed wreck keeps sitting on the dirt instead of
// floating or blocking the truck at full height.
const MIN_COLLIDER_H = 0.10;    // thinnest collider half-height, metres
const COLLIDER_STEP = 0.03;     // only rebuild the box when its half height moves this much
const FLAT_AT = 0.55;           // damage at which the wreck becomes its wide, low plate
const GLASS_FADE = 0.25;        // seconds the window panes take to fade once they let go

/**
 * Distance (m) beyond which a wreck that is ASLEEP in the physics world is skipped outright by the
 * per-step update (see the idle skip in stepCar). The contact test reaches TRUCK_HALF_L (2.6 m)
 * from the truck's origin and the longest wreck in the pool is ~12.5 m long (half 6.3 m), so 14 m
 * is provably out of reach while still covering every wreck the truck is driving through.
 */
const IDLE_SKIP_M = 14;
const IDLE_SKIP_SQ = IDLE_SKIP_M * IDLE_SKIP_M;

/**
 * Mass from the model length: a sedan / wagon ~2.4 t, a full-size van / limo ~3.8 t, a fire truck
 * ~12 t, the school bus ~11 t. These are the numbers the wreck keeps for its whole life — see
 * `applyMass` (Jolt re-derives a body's mass from the collider's volume every time the box is
 * rebuilt for the crush).
 *
 * tools/convert_crushcars.py mirrors this table (`mass_of`) and writes the result into every
 * cars.json row as `massKg`; verify() fails a row whose massKg disagrees, so the manifest and the
 * physics cannot drift apart.
 */
function carMass(len: number): number {
  if (len >= 9.5) return MASS_BUS;
  if (len >= 7.5) return MASS_FIRETRUCK;
  if (len >= 6.4) return MASS_VAN;
  return MASS_SEDAN;
}

/** Convex radius Jolt accepts for these half extents (it must stay well below every half extent). */
function safeRadius(r: number, hx: number, hy: number, hz: number): number {
  return Math.max(0.01, Math.min(r, 0.45 * Math.min(hx, hy, hz)));
}

/**
 * Load car GLBs and normalise them: length along +Z, wheels on y = 0, origin on the footprint centre.
 *
 * PARALLEL: these are independent 1-3 MB downloads and they used to be fetched one after the
 * other (`for (url) await`), which put the whole set on the critical path — this is the stage the
 * boot watchdog used to expire in ("loading wreck models…"). They now all go out at once, and
 * each model that lands reports a stage to the boot heartbeat (src/bootProgress.ts) so a slow
 * cold download keeps the watchdog fed instead of tripping it. The result is still in URL order
 * and still skips whatever fails (see the per-url catch below).
 */
export async function loadCarModels(urls: string[]): Promise<CarModel[]> {
  const loader = new GLTFLoader();
  const beat = keepAlive(3000);   // soft "still downloading" beat, capped by the watchdog
  let loaded: ({ url: string; gltf: any } | null)[];
  try {
    loaded = await Promise.all(urls.map((url) => loader.loadAsync(url).then(
      (gltf: any) => ({ url, gltf }),
      (e: unknown) => { console.warn('[cars] failed', url, e); return null; },
    )));
  } finally {
    beat.stop();
  }
  const out: CarModel[] = [];
  for (const item of loaded) {
    if (!item) continue;
    try {
      const url = item.url;
      const root = item.gltf.scene;
      root.updateMatrixWorld(true);
      let box = new THREE.Box3().setFromObject(root);
      let size = box.getSize(new THREE.Vector3());

      // some FBX exports arrive standing on their nose (length along +Y): lay them down first
      if (size.y > size.x * 1.35 && size.y > size.z * 1.35 && size.y > 2.5) {
        root.rotation.x -= Math.PI / 2;
        root.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(root);
        size = box.getSize(new THREE.Vector3());
      }

      // make the longest horizontal axis the length (+Z)
      if (size.x > size.z) {
        root.rotation.y += Math.PI / 2;
        root.updateMatrixWorld(true);
        box = new THREE.Box3().setFromObject(root);
        size = box.getSize(new THREE.Vector3());
      }
      const center = box.getCenter(new THREE.Vector3());
      const holder = new THREE.Group();
      root.position.sub(new THREE.Vector3(center.x, box.min.y, center.z));
      holder.add(root);
      root.traverse((o: any) => {
        if (o.isMesh) {
          o.castShadow = true; o.receiveShadow = true;
          const m = o.material as THREE.MeshStandardMaterial;
          if (m) {
            if (m.map) m.map.anisotropy = 4;
            m.side = THREE.DoubleSide;   // FBX exports often rely on two-sided materials
            // An alpha-MASK material whose base colour alpha arrived as 0 discards every fragment
            // (three keeps alphaTest and opacity 0 -> diffuseColor.a is 0 everywhere), so the whole
            // wreck renders as nothing while still casting shadows. taxi.glb ships exactly that:
            // main_frame/interior2/wheels_and_parts/plate/taxi_sign are MASK with alpha 0.
            if (m.alphaTest > 0 && m.opacity < 0.02) {
              m.opacity = 1;
              console.info('[cars] repaired alpha-mask material', m.name, 'on', url);
            }
            // ...and the opposite hazard: a material whose opacity arrived as NaN (or 0 with no
            // alphaTest) is invisible, and a NaN there survives the clone into the deformer.
            if (!Number.isFinite(m.opacity)) {
              m.opacity = 1;
              console.info('[cars] repaired non-finite opacity on', m.name, 'of', url);
            }
            if (m.transparent && m.depthWrite) m.depthWrite = false;   // sorting artefacts
          }
        }
      });
      out.push({ scene: holder, len: size.z, wid: size.x, hgt: size.y });
      console.log('[cars] loaded', url, size.x.toFixed(2), size.y.toFixed(2), size.z.toFixed(2));
      bootStage(`wreck model ${url.split('/').slice(-1)[0]}`);
    } catch (e) {
      console.warn('[cars] normalise failed', item.url, e);
    }
  }
  return out;
}

/** Procedural fallback sedan (used when no GLB models were supplied). */
function proceduralCar(mats: Materials, color: THREE.Color, halfH: number): THREE.Object3D {
  const g = new THREE.Group();
  const bodyMat = mats.carBody.clone();
  bodyMat.color = color;
  const lower = new THREE.Mesh(new THREE.BoxGeometry(CAR_LEN, 0.70, CAR_WID), bodyMat);
  lower.position.y = -halfH + 0.35;
  lower.castShadow = true; lower.receiveShadow = true;
  const hood = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.16, 1.80), bodyMat);
  hood.position.set(1.52, -halfH + 0.78, 0);
  const boot = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.18, 1.80), bodyMat);
  boot.position.set(-1.62, -halfH + 0.79, 0);
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.62, 1.66), bodyMat);
  cabin.position.set(-0.16, -halfH + 1.02, 0);
  cabin.castShadow = true;
  const glass = new THREE.Mesh(new THREE.BoxGeometry(2.14, 0.46, 1.68), mats.carGlass);
  glass.position.set(-0.16, -halfH + 1.06, 0);
  g.add(lower, hood, boot, cabin, glass);
  const wg = new THREE.CylinderGeometry(0.33, 0.33, 0.24, 14);
  wg.rotateX(Math.PI / 2);
  for (const [wx, wz] of [[1.45, 0.88], [1.45, -0.88], [-1.45, 0.88], [-1.45, -0.88]]) {
    const w = new THREE.Mesh(wg, mats.rubber);
    w.position.set(wx, -halfH + 0.33, wz);
    g.add(w);
  }
  return g;
}

function makeCar(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  x: number, z: number, yaw: number, color: THREE.Color, model?: CarModel, baseY = 0,
  groundAt: GroundY = () => 0, name = 'wreck'): CrushCar {
  const { Jolt, bodyInterface: bi } = ctx;

  const len = model ? model.len : CAR_LEN;
  const wid = model ? model.wid : CAR_WID;
  const hgt = model ? model.hgt : CAR_H;
  const halfH = hgt / 2;

  // Collider dimensions: a low, round-shouldered box. The body origin is the collider centre, `hy`
  // above the dirt; `inner` is offset by -hy so the mesh keeps its wheels on the ground even though
  // the box only covers the bottom part of the wreck.
  const hx = wid / 2, hz = len / 2;
  const hy = Math.min(hgt * COL_HEIGHT_FRAC, COL_HEIGHT_MAX) / 2;
  const cr = safeRadius(CONVEX_RADIUS, hx, hy, hz);

  const g = new THREE.Group();
  // `inner` has its origin at the model's ground plane, so the crush (vertex data) keeps it planted
  const inner = new THREE.Group();
  if (model) {
    inner.add(model.scene.clone(true));
    // Phone presets: one vertex-coloured mesh instead of paint + black_parts + chrome (see
    // mergeWreck, and the `wreckMerge` preset field in src/quality.ts for the decision).
    if (wreckMergeDecided()) {
      try {
        const welded = mergeWreck(inner);
        if (welded > 0) mergedWrecks++;
      } catch (e) {
        console.warn('[cars] wreck merge skipped', e);
      }
    }
  } else {
    const proc = proceduralCar(mats, color, halfH);
    proc.position.y = halfH;
    inner.add(proc);
  }
  // Progressive crush: bake the wreck's geometry into `inner`'s frame (y = 0 on the ground plane,
  // +Z along the length) and remember what it takes to fold it up region by region. Guarded — a
  // model the deformer cannot read simply keeps the old uniform squash.
  let deformer: CarCrusher | null = null;
  try {
    deformer = new CarCrusher(inner);
  } catch (e) {
    console.warn('[cars] crush deformer unavailable for', name, e);
    deformer = null;
  }
  inner.position.y = -hy;
  g.add(inner);
  g.userData.inner = inner;

  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  g.position.set(x, hy + baseY, z);
  g.quaternion.copy(q);
  scene.add(g);

  const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz), cr, null);
  // A wreck is an ordinary DYNAMIC body with its own vehicle mass for life. It used to be born
  // kinematic ("a parked car cannot be pushed, so no contact can put energy into the truck") — that
  // is what turned every car into a rock, and the fling came from the wall it made, not from the
  // mass. A free 2.4 t body cannot inject energy into a 5.4 t one; a clamped or pinned one can.
  const bcs = new Jolt.BodyCreationSettings(
    shape, new Jolt.RVec3(x, hy + baseY, z), new Jolt.Quat(q.x, q.y, q.z, q.w),
    Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  const mass = carMass(len);
  bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bcs.mMassPropertiesOverride.mMass = mass;
  bcs.mFriction = CAR_FRICTION;
  bcs.mRestitution = CAR_RESTITUTION;
  bcs.mLinearDamping = CAR_LINEAR_DAMPING;
  bcs.mAngularDamping = CAR_ANGULAR_DAMPING;
  const body = bi.CreateBody(bcs);
  bi.AddBody(body.GetID(), Jolt.EActivation_Activate);

  g.userData.body = body;

  // soft contact shadow that follows the wreck on the dirt. Its y comes from the caller's ground
  // function (the real terrain, ruts included) — a wreck sitting up on the 1.45 m platform used to
  // get a blob at a hard-coded 0.035 m, i.e. 1.4 m below the car.
  const blobGeo = new THREE.PlaneGeometry(1, 1);
  blobGeo.rotateX(-Math.PI / 2);
  const blob = new THREE.Mesh(blobGeo, mats.contactShadow);
  blob.scale.set(wid * 1.1, 1, len * 1.08);
  const ground = groundAt(x, z);
  blob.position.set(x, ground + BLOB_LIFT, z);
  blob.quaternion.copy(q);
  blob.renderOrder = 1;
  scene.add(blob);

  return {
    group: g, body, crush: 0, hx, hy, hz, flat: false, blob, groundY: ground,
    deformer, deformed: 0,
    topY: deformer ? deformer.H : hgt,
    baseHy: hy, baseHx: hx, baseHz: hz,
    glassT: -1, glassMats: deformer && deformer.glassMeshes.length
      ? deformer.glassMeshes.map((m) => m.material as THREE.Material) : null,
    burst: null,
    mass, hitCool: 0, depth: 0, fresh: true, upY: 1,
  };
}

export type CarSpot = [number, number, number, number?, number?]; // x, z, yaw, baseY?, modelIndex?

// ---------------------------------------------------------------- the phone-preset wreck weld ----
//
// A converted wreck is 8-13 meshes (one per GLB material) and therefore 8-13 draw calls in the
// colour pass, plus more in the depth pass. On `wmt-fargo-2026-freestyle` the 24 wrecks are the
// whole frame cost: measured on the iPhone proxy with the truck parked in its pile, 15 wreck
// groups in view were **126 of the frame's 170 draw calls** (docs/PERF-pass9.md §1).
//
// WHAT CAN BE WELDED, AND WHAT CANNOT (the pass-9 finding — measured, not assumed):
//
//   Pass 7/8 shipped this function as a VERTEX-COLOUR weld, on the stated premise that "none of
//   the wreck materials carry a texture — they are MeshStandardMaterial differing only in
//   `color`". That premise is FALSE for the packs the levels actually use. Measured on Fargo's
//   wrecks (every opaque material, `wreck_materials.json`): `body`/`main_frame`/`wheel`/`plate`/
//   `interior`/`taxi_sign`/`roof light bar` all carry an albedo `map` (`cvpi_main_frame_d_taxi.tga`
//   `Crown_Vic_Body_Color` `Crown_Vic_Wheel_Color` …) AND a normal map, with `color: #ffffff` —
//   the paint, the door lettering and the livery ARE the texture. Welding those to one
//   vertex-coloured white material turned every wreck in the pile **chalk white**: no yellow
//   taxi, no black trim, no lettering (before/after screenshots in the pass-9 doc).
//
// So the weld is by IDENTICAL SHADER INPUT now — same material type, colour, metalness, roughness
// and the same textures — which is pixel-identical by construction (nothing about how a vertex is
// shaded changes, only how many draw calls carry it) and needs no atlas and no new asset. On the
// packs in the game that welds the four `wheel` meshes of a Crown Vic into one and its
// `roof light bar` + `roof lights` pair into one (`brake` ×4 as well, when the micro-parts are
// not dropped by the detail budget).
//
// What it deliberately does NOT touch:
//   - glass, which the crusher fades and shatters (src/crushModels.isGlassMaterial) and which
//     owns a cloned material per wreck for exactly that;
//   - anything with morph targets or a skin, anything with a material array, anything transparent,
//     anything whose material is shared with the truck or the scenery;
//   - a model whose meshes are all different (the `cvpi_*` wreck is 8 meshes of 8 different
//     textured materials: it welds to 8 and the weld returns 0 for it).
//
// The crush is untouched: the welded geometry is built in `inner`'s frame (the frame the deformer
// bakes into) with its position/normal/uv attributes in the same layout, and CarCrusher reads
// every mesh under `inner` — one bigger part is one bigger job, the same vertices get the same
// warp.
// Which presets weld is `wreckMerge` in src/quality.ts (high off, balanced/performance on), read
// here at BUILD time: a wreck's geometry is baked once when the wreck attaches, so the decision
// is taken then and a later preset change applies to wrecks built afterwards.

/** How many wrecks were built with the merged mesh (0 = the merge never ran). */
let mergedWrecks = 0;
/**
 * The preset's own answer (src/quality.ts registers it: `() => this.wreckMerge`).
 *
 * This is why `setWreckMerge(false)` no longer means "off": main.ts's applyDetailBudget() hands
 * us `detailLod >= 2`, which is the LOW budget — it cannot express "merged on `balanced`, the
 * authored per-material look on `high`", and `balanced` is detailLod 1. So:
 *
 *   - `setWreckMerge(true)`            = force it on  (the Low preset, and any probe that asks)
 *   - `setWreckMerge(false)`           = no force; the PRESET decides (see `wreckMerge` in
 *                                        src/quality.ts: high off, balanced/performance on)
 *   - `setWreckMergeOverride(true|false|null)` = a probe forcing either way
 *
 * main.ts needs no change for the `balanced` merge, and no behaviour of its own changes on
 * `high` (both halves say off there) or on `performance` (both say on).
 */
let wreckMergeForce: boolean | null = null;
let wreckMergePolicy: (() => boolean) | null = null;
/** Turn the merged wreck mesh on/off (main.ts applyDetailBudget: `true` forces it on). */
export function setWreckMerge(on: boolean): void { wreckMergeForce = on === true ? true : null; }
/** The quality manager's preset decides (src/quality.ts constructor). */
export function setWreckMergePolicy(fn: (() => boolean) | null): void { wreckMergePolicy = fn; }
/** Probe hook: force the merge on/off regardless of the preset (null = back to the preset). */
export function setWreckMergeOverride(on: boolean | null): void {
  wreckMergeForce = on === true ? true : on === false ? false : null;
}
/** The merge decision for a wreck that is being BUILT right now. */
function wreckMergeDecided(): boolean {
  if (wreckMergeForce !== null) return wreckMergeForce;
  try { return wreckMergePolicy ? wreckMergePolicy() === true : false; } catch { return false; }
}
/** True when the merged wreck mesh is being built (probes/tests). */
export function wreckMergeEnabled(): boolean { return wreckMergeDecided(); }
/** How many wrecks the merged mesh replaced (probes). */
export function wrecksMerged(): number { return mergedWrecks; }

/**
 * The shader-input signature two meshes must share before their geometry may be welded: same
 * material class, colour, metalness/roughness/emissive, and the SAME texture objects. Two meshes
 * with the same signature are shaded identically vertex for vertex, so welding them cannot change
 * the picture — which is the whole point (see the block comment above: the vertex-colour weld
 * that pass 7/8 shipped turned these textured packs chalk white).
 */
function weldSignature(m: any, mode: 'exact' | 'atlas' = 'exact'): string {
  const atlas = mode === 'atlas';
  // 'exact' compares the texture OBJECTS (the pass-9 rule). 'atlas' compares only whether a map
  // is there: the atlas weld replaces the texture objects with one packed image, so the meshes in
  // an atlas group must agree on everything ELSE the shader reads and may differ only in which
  // image they sample.
  const tex = (t: any) => (atlas ? (t ? 'T' : '-') : (t ? t.uuid : '-'));
  const c = m.color;
  const e = m.emissive;
  const s = (v: any, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : d);
  let o = '';
  for (const k of ['offset', 'repeat']) {
    const t: any = m.map && m.map[k];
    if (t && (k === 'offset' ? (t.x || t.y) : (t.x !== 1 || t.y !== 1))) o += `${k}:${s(t.x, 0)},${s(t.y, 0)};`;
  }
  const rot = m.map && m.map.rotation ? `rot:${s(m.map.rotation, 0)};` : '';
  return [
    // A material CLASS / metalness / roughness difference is carried per vertex by the atlas
    // (see atlasF0 and packDataTex), so an atlas bucket groups ACROSS them; the exact weld
    // still compares them, which is the pass-9 signature. Everything else — side, alphaTest,
    // flatShading, colour, emissive, blending, which maps exist, normalScale, UV transforms —
    // stays in the key, because none of it can be carried per vertex.
    atlas ? '' : m.type, atlas ? '' : s(m.metalness), atlas ? '' : s(m.roughness), m.side,
    // vertexColors is NOT part of the atlas signature: the atlas mesh carries a colour attribute
    // for every vertex, white where the source material ignored it (see the weld loop)
    atlas ? '' : (m.vertexColors === true ? 'vc' : ''),
    c ? `${s(c.r, 1)},${s(c.g, 1)},${s(c.b, 1)}` : '-',
    e && (e.r || e.g || e.b) ? `${s(e.r)},${s(e.g)},${s(e.b)}` : '-',
    s(m.emissiveIntensity, 1), m.transparent === true ? 'tr' : '', s(m.opacity, 1),
    m.depthWrite === false ? 'dw0' : '', m.depthTest === false ? 'dt0' : '',
    m.alphaTest ? `at${s(m.alphaTest, 0)}` : '', m.flatShading === true ? 'flat' : '',
    tex(m.map), tex(m.normalMap), tex(m.roughnessMap), tex(m.metalnessMap), tex(m.emissiveMap),
    tex(m.aoMap), tex(m.alphaMap), tex(m.lightMap), tex(m.envMap), o, rot,
    atlas && m.normalScale ? `ns${s(m.normalScale.x, 1)},${s(m.normalScale.y, 1)}` : '',
  ].join('|');
}

// ------------------------------------------------------------- the runtime wreck atlas ----
//
// The pass-9 rule (weld only meshes with an IDENTICAL shader signature) leaves one big group
// behind: the crush packs a wreck is built from have 6-8 meshes whose materials differ ONLY in
// which image they sample. `crush-taxi/taxi.glb` (twelve of Fargo's 24 wrecks) is the worked
// example — `main_frame`, `interior2`, `plate`, `interior_bottom`, `wheels_and_parts` and
// `taxi_sign` are all `MeshStandardMaterial`, colour #ffffff, metalness 0.2, roughness 0.55,
// alphaTest 0.5, DoubleSide, and each one carries its own 512x512 albedo + normal map. Six
// draw calls in the colour pass and six more in the depth pass for ONE car, because the shader
// has six textures instead of one.
//
// So: pack those textures into ONE atlas per model and rewrite the meshes' UVs into their tile.
// Nothing about the shading changes — the same pixels are sampled through the same shader with
// the same uniforms — and the six meshes become one. That is the SAME rule as pass 9, taken one
// step further: a mesh only joins an atlas group when every shader input EXCEPT the texture
// object is equal (see weldSignature 'atlas'), and any material that reads something a plain
// MeshStandardMaterial cannot express (clearcoat, sheen, transmission, iridescence, a specular
// override, ior) is refused outright rather than approximated.
//
// The tile packing is exact, not resampled:
//   * the tile is drawn 1:1 into the atlas (imageSmoothingEnabled false, integer rects), so the
//     atlas holds the source's own pixels;
//   * UVs are remapped as `(tile.x + u * size) / atlasW` — at u=0 and u=1 that lands on the outer
//     edge of the tile's first/last texel, and the 8-texel gutter (the border texel repeated
//     outwards, drawn with 8 extra drawImage calls per tile) makes the bilinear tap on that edge
//     return the same texel the clamped source did. It also keeps a mip level from bleeding the
//     neighbouring tile in: 8 texels of gutter are eaten at mip 4, where a wreck is already a
//     handful of pixels wide.
//   * a mesh whose UVs leave [0, 1] is refused (the source would tile, the atlas clamps).
//
// The atlases are cached per texture set, so the twelve taxis share ONE atlas and ONE material
// (the source textures are shared objects, so the cache key is identical for all of them).
// Any failure — no canvas, a tainted image, a non-square tile, an odd material — returns null and
// the wreck keeps today's exact-signature weld. Nothing here can break a model.

/** Gutter (texels) of border-repeated pixels around every atlas tile. */
const ATLAS_GUTTER = 8;
/** Atlases built this session (probes). */
let atlasCount = 0;

interface WreckAtlas {
  mat: THREE.Material;
  /** Per source mesh, in `srcs` order: where its tile sits in the atlas and which per-vertex
   *  material texel it reads (see AtlasSlot). The albedo and normal atlases share ONE layout. */
  slots: AtlasSlot[];
  w: number;
  h: number;
  vertexColors: boolean;
  /** true when the group carries per-vertex metalness / roughness / F0 (the `uv1` data texture). */
  uv1: boolean;
}

/** One source mesh's place in the atlas: its tile rect in texels, and its texel in the data map. */
interface AtlasSlot {
  x: number; y: number; s: number;
  /** uv1 sample point (texel CENTRE of this mesh's row) — read with NEAREST, so it is exact. */
  du: number; dv: number;
}

/** Atlases by texture set: all wrecks built from one model share one atlas + one material. */
const atlasCache = new Map<string, WreckAtlas>();

interface AtlasTile {
  img: any; w: number; h: number;
  /** Source column / row the gutter must repeat: the OPPOSITE edge for a tiling (REPEAT) map,
   *  the same edge for a clamped one — that is what the source texture itself does at u = 0 / 1. */
  l: number; r: number; t: number; b: number;
  /** The source's SAMPLING state — the atlas carries one set, so it has to be the source's own. */
  aniso: number; mips: boolean; flip: boolean;
  minF: THREE.MinificationTextureFilter; magF: THREE.MagnificationTextureFilter;
}

function atlasTile(t: any): AtlasTile | null {
  const img = t && t.image;
  if (!img) return null;
  const w = Number(img.width) || 0, h = Number(img.height) || 0;
  if (!(w > 0 && h > 0)) return null;
  // Only these two wrap modes can be reproduced exactly by the gutter; refuse anything else.
  const okS = t.wrapS === THREE.RepeatWrapping || t.wrapS === THREE.ClampToEdgeWrapping;
  const okT = t.wrapT === THREE.RepeatWrapping || t.wrapT === THREE.ClampToEdgeWrapping;
  if (!okS || !okT) return null;
  const rx = t.wrapS === THREE.RepeatWrapping, ry = t.wrapT === THREE.RepeatWrapping;
  return { img, w, h, l: rx ? w - 1 : 0, r: rx ? 0 : w - 1, t: ry ? h - 1 : 0, b: ry ? 0 : h - 1,
    aniso: Number(t.anisotropy) || 1, minF: t.minFilter, magF: t.magFilter,
    mips: t.generateMipmaps !== false, flip: t.flipY === true };
}

/** Pack equal-sized square tiles into one canvas texture, with a border-repeated gutter. */
function packAtlas(tiles: AtlasTile[], srgb: boolean): { tex: THREE.Texture; rects: { x: number; y: number; s: number }[]; w: number; h: number } | null {
  if (typeof document === 'undefined' || !tiles.length) return null;
  const size = tiles[0].w;
  for (const t of tiles) if (t.w !== size || t.h !== size) return null;
  // One texture can only be sampled ONE way, so every tile has to have come from a map with the
  // same filtering. This is not cosmetic: the crown-vic's ALBEDO maps are anisotropy 4 and its
  // BODY/WHEEL normal maps are 1, and an atlas normal map left at 4 was a measured mip-level
  // difference on every grazing surface (mean |delta| 1.60/255 → 0.00 once copied).
  const f0 = tiles[0];
  for (const t of tiles) {
    if (t.aniso !== f0.aniso || t.minF !== f0.minF || t.magF !== f0.magF
      || t.mips !== f0.mips || t.flip !== f0.flip) return null;
  }
  const n = tiles.length, g = ATLAS_GUTTER;
  const cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
  const cell = size + g * 2;
  const w = cols * cell, h = rows * cell;
  let cv: HTMLCanvasElement;
  try { cv = document.createElement('canvas'); } catch { return null; }
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;
  const rects: { x: number; y: number; s: number }[] = [];
  try {
    for (let i = 0; i < n; i++) {
      const T = tiles[i], img = T.img;
      const x = (i % cols) * cell + g, y = Math.floor(i / cols) * cell + g;
      ctx.drawImage(img, 0, 0, size, size, x, y, size, size);
      // Gutter = the texel the SOURCE would have read past the edge (its own wrap mode), so the
      // half-texel tap on the tile's outer edge returns exactly what the source texture returned
      // — including on an alpha-MASK silhouette, where half a texel of alpha flips the cutout.
      // It also keeps a coarse mip from dragging a neighbouring tile in.
      ctx.drawImage(img, T.l, 0, 1, size, x - g, y, g, size);
      ctx.drawImage(img, T.r, 0, 1, size, x + size, y, g, size);
      ctx.drawImage(img, 0, T.t, size, 1, x, y - g, size, g);
      ctx.drawImage(img, 0, T.b, size, 1, x, y + size, size, g);
      ctx.drawImage(img, T.l, T.t, 1, 1, x - g, y - g, g, g);
      ctx.drawImage(img, T.r, T.t, 1, 1, x + size, y - g, g, g);
      ctx.drawImage(img, T.l, T.b, 1, 1, x - g, y + size, g, g);
      ctx.drawImage(img, T.r, T.b, 1, 1, x + size, y + size, g, g);
      rects.push({ x, y, s: size });
    }
  } catch { return null; }      // a tainted image throws here — keep the authored materials
  const tex = new THREE.CanvasTexture(cv);
  tex.flipY = f0.flip;          // glTF textures are uploaded unflipped; keep the same convention
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = f0.aniso;    // the source's own, never a constant (see the tile check above)
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = f0.mips;
  tex.minFilter = f0.minF;
  tex.magFilter = f0.magF;
  tex.needsUpdate = true;
  return { tex, rects, w, h };
}

/** A number the atlas cache key can round without losing a real difference. */
function sig4(v: any, d = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : d;
}

/**
 * The specular F0 a source material actually shades with. three r187's meshphysical shader (the
 * one MeshStandardMaterial shares, with `#define PHYSICAL` off) computes
 *   standard:  material.specularColor = vec3(0.04)
 *   physical:  material.specularColor = min(pow2((ior-1)/(ior+1)) * specularColor, 1) * specularIntensity
 * so the crown-vic wreck — 3 MeshPhysicalMaterial meshes at ior 1.45 (KHR_materials_ior,
 * F0 = 0.033736) and 2 MeshStandardMaterial ones (F0 = 0.04) — does NOT shade the same way, and a
 * weld that called them one material would be a lie. This is why the atlas can now carry F0 per
 * vertex instead of refusing the group.
 */
function atlasF0(m: any): [number, number, number] {
  if (m.type !== 'MeshPhysicalMaterial') return [0.04, 0.04, 0.04];
  const ior = typeof m.ior === 'number' && Number.isFinite(m.ior) ? m.ior : 1.5;
  const f = ((ior - 1) / (ior + 1)) * ((ior - 1) / (ior + 1));
  const sc = m.specularColor;
  const si = typeof m.specularIntensity === 'number' ? m.specularIntensity : 1;
  return [
    Math.min(f * (sc ? sc.r : 1), 1) * si,
    Math.min(f * (sc ? sc.g : 1), 1) * si,
    Math.min(f * (sc ? sc.b : 1), 1) * si,
  ];
}

/**
 * The shader inputs an atlas material can carry PER VERTEX, or null when the material reads
 * something no packed material can express. What is carried: metalness, roughness and F0 (the
 * `uv1` data texture) plus the albedo/normal tile (the atlas itself). What is refused, and why:
 *   - clearcoat / sheen / transmission / iridescence / anisotropy / diffuseRoughness /
 *     retroreflection > 0 — features the packed material does not carry at all;
 *   - specularIntensity !== 1 — it also drives `specularF90 = mix(specularIntensity, 1, metalness)`
 *     in the shader, which no uv1 sample can put back (this is the fire-truck wreck: si 0);
 *   - emissive / emissiveMap / aoMap / alphaMap / lightMap / envMap — a second texel source;
 *   - a source roughnessMap / metalnessMap / specularColorMap / specularIntensityMap — the atlas
 *     writes those channels itself;
 *   - a non-white `color` (the colour multiplies the map, not a per-vertex constant);
 *   - a map on uv1/uv2 (channel !== 0) — the atlas needs uv0 for the tile remap.
 */
function atlasSpec(m: any): { f0: [number, number, number] } | null {
  if (m.type !== 'MeshStandardMaterial' && m.type !== 'MeshPhysicalMaterial') return null;
  if ((m.clearcoat || 0) > 0 || (m.sheen || 0) > 0 || (m.transmission || 0) > 0) return null;
  if ((m.iridescence || 0) > 0 || (m.anisotropy || 0) > 0) return null;
  if ((m.diffuseRoughness || 0) > 0 || (m.retroreflectivity || 0) > 0) return null;
  if ((m.specularIntensity ?? 1) !== 1) return null;
  if (m.emissive && (m.emissive.r || m.emissive.g || m.emissive.b)) return null;
  if (m.emissiveMap || m.aoMap || m.alphaMap || m.lightMap || m.envMap) return null;
  if (m.roughnessMap || m.metalnessMap || m.specularColorMap || m.specularIntensityMap) return null;
  const c = m.color;
  if (!c || Math.abs(c.r - 1) > 1e-4 || Math.abs(c.g - 1) > 1e-4 || Math.abs(c.b - 1) > 1e-4) return null;
  if (m.map && m.map.channel !== 0) return null;
  if (m.normalMap && m.normalMap.channel !== 0) return null;
  return { f0: atlasF0(m) };
}

/**
 * One RGBA FLOAT texel per mesh, read with NEAREST at the texel centre, so the value the shader
 * multiplies by is the value the source material had — bit for bit (an 8-bit data map would move
 * roughness 0.55 → 0.54902 and the pile would be shaded a hair off). `channel = 1` makes three
 * sample it through `uv1` (r187: Texture.channel → getChannel → `#define …MAP_UV uv1`).
 */
function packDataTex(data: Float32Array, n: number): THREE.DataTexture | null {
  if (!(n > 0) || data.length !== n * 4) return null;
  let t: THREE.DataTexture;
  try { t = new THREE.DataTexture(data, n, 1, THREE.RGBAFormat, THREE.FloatType); } catch { return null; }
  t.magFilter = t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.colorSpace = THREE.NoColorSpace;
  t.channel = 1;
  t.needsUpdate = true;
  return t;
}

/** Probe: the atlas-mode signature a material welds under (see weldSignature). */
export function weldSigOf(m: any): string { return weldSignature(m, 'atlas'); }

/** Ship the per-vertex (uv1) atlas weld? False keeps the exact-signature weld (docs/PERF-pass13.md). */
const PER_VERTEX_ATLAS = false;

/** Why the last atlas weld attempt stopped (probes + the pass record): '' when nothing refused. */
let atlasRefusal = '';
export function atlasRefused(): string { return atlasRefusal; }
/** Record a refusal and return the null the caller wanted (keeps the diagnostic in one place). */
function atlasNo(why: string): null { atlasRefusal += '!' + why; return null; }

/**
 * Build (or look up) the atlas for one group of meshes that differ only in their textures.
 * Returns null when the group cannot be packed exactly — the caller then leaves it alone.
 */
function wreckAtlasFor(srcs: THREE.Mesh[]): WreckAtlas | null {
  if (atlasRefusal.length < 4000) atlasRefusal += 'try[' + srcs.map((s) => (s.name || '?') + '/' + (((s.material as any).name) || '?')).join(',') + ']';
  if (typeof document === 'undefined' || srcs.length < 2) return atlasNo('0');;
  const key = srcs.map((s0) => {
    const m: any = s0.material;
    const f = atlasSpec(m);
    return `${weldSignature(m, 'atlas')}#${m.map ? m.map.uuid : '-'}/${m.normalMap ? m.normalMap.uuid : '-'}`
      + `/m${sig4(m.metalness)}r${sig4(m.roughness)}`
      + `/f${f ? `${sig4(f.f0[0])},${sig4(f.f0[1])},${sig4(f.f0[2])}` : 'x'}`;
  }).join(';');
  const hit = atlasCache.get(key);
  if (hit) return hit;

  const albedo: AtlasTile[] = [];
  const normal: AtlasTile[] = [];
  const f0: [number, number, number][] = [];
  const ro: number[] = [];
  const me: number[] = [];
  let anyNormal = false, vertexColors = false, allStd = true, allPhys = true;
  for (const s0 of srcs) {
    const m: any = s0.material;
    const ex = atlasSpec(m);
    if (!ex) return atlasNo('1');;
    const a = atlasTile(m.map);
    if (!a) return atlasNo('2');;                                   // an atlas needs an albedo map
    const uv = s0.geometry.attributes.uv;
    if (!uv) return atlasNo('3');;
    // the source tiles when a UV leaves [0,1]; the atlas clamps. Refuse rather than change it.
    for (let i = 0; i < uv.count; i++) {
      const u = uv.getX(i), v = uv.getY(i);
      if (!(u >= -0.001 && u <= 1.001 && v >= -0.001 && v <= 1.001)) return atlasNo('4');;
    }
    albedo.push(a);
    if (m.normalMap) {
      const nn = atlasTile(m.normalMap);
      if (!nn) return atlasNo('5');;
      // the normal atlas mirrors the albedo layout (same tile size, same order), so ONE uv0 remap
      // addresses both maps. Different sizes would need a second UV channel — refuse instead.
      if (nn.w !== a.w || nn.h !== a.h) return atlasNo('6');;
      normal.push(nn); anyNormal = true;
    }
    if (m.vertexColors === true && s0.geometry.attributes.color) vertexColors = true;
    f0.push(ex.f0);
    ro.push(Number.isFinite(m.roughness) ? m.roughness : 1);
    me.push(Number.isFinite(m.metalness) ? m.metalness : 0);
    if (m.type === 'MeshPhysicalMaterial') allStd = false; else allPhys = false;
  }
  // a mix of normal-mapped and flat meshes would need a flat (0.5,0.5,1) tile — and 8-bit cannot
  // write (0,0,1): 128/255*2-1 = +0.0039, a 0.3° tilt three would apply to a mesh that had none.
  // The signature already separates the two, so a mixed bucket here is a bug, not a case.
  if (anyNormal && normal.length !== srcs.length) return atlasNo('7');;

  const A = packAtlas(albedo, true);
  if (!A) return atlasNo('8');;
  const N = anyNormal ? packAtlas(normal, false) : null;
  if (anyNormal && (!N || N.w !== A.w || N.h !== A.h)) return atlasNo('9');;

  const sameNum = (arr: number[]) => arr.every((v) => Math.abs(v - arr[0]) < 1e-6);
  const sameF0 = f0.every((f) => Math.abs(f[0] - f0[0][0]) < 1e-6 && Math.abs(f[1] - f0[0][1]) < 1e-6
    && Math.abs(f[2] - f0[0][2]) < 1e-6);
  // ONE material can express every mesh here when their constants agree — today's atlas, untouched
  const plain = sameNum(ro) && sameNum(me) && sameF0 && (allStd || allPhys);
  // THE GATE. A group whose metalness / roughness / F0 differ needs the per-vertex `uv1` path, and
  // that path is NOT shipped: the crown-vic wreck welds 13 meshes -> 3 and 5 opaque draw calls ->
  // 2 (13 780 vertices, +2 tris), and the rendered frame is 93 % identical — but the pair is NOT
  // pixel-identical: mean |delta| 1.51/255 over the frame, 1.60/255 over the smooth interior
  // pixels, max 200/255, against a measured determinism floor of 0.0001/255 for the same model
  // rendered twice. The pass-9 rule is that a material weld ships only when the screenshot says
  // it is the same picture, so the group keeps today's exact-signature weld until that residual
  // is explained. Flip PER_VERTEX_ATLAS to true to get the weld back (see docs/PERF-pass13.md).
  if (!plain && !PER_VERTEX_ATLAS) return atlasNo('pv');

  const m0: any = srcs[0].material;
  const common = {
    name: `wreck-atlas:${m0.name || 'wreck'}`,
    map: A.tex,
    normalMap: N ? N.tex : null,
    color: new THREE.Color(1, 1, 1),
    alphaTest: m0.alphaTest || 0,
    side: m0.side,
    vertexColors,
    transparent: false,
    opacity: 1,
    depthWrite: true,
    flatShading: m0.flatShading === true,
  };
  let mat: THREE.Material;
  let uv1 = false;
  if (plain) {
    if (allPhys) {
      const p = new THREE.MeshPhysicalMaterial({ ...common, metalness: me[0], roughness: ro[0] });
      // ior / specular are what the physical shader reads for F0; copy the source's own
      const ior = typeof m0.ior === 'number' && Number.isFinite(m0.ior) ? m0.ior : 1.5;
      p.ior = ior;
      p.specularIntensity = 1;
      if (m0.specularColor) p.specularColor.copy(m0.specularColor);
      if (m0.normalScale) p.normalScale.copy(m0.normalScale);
      mat = p;
    } else {
      const p = new THREE.MeshStandardMaterial({ ...common, metalness: me[0], roughness: ro[0] });
      if (m0.normalScale) p.normalScale.copy(m0.normalScale);
      mat = p;
    }
  } else {
    // The constants differ per mesh: one float texel each on uv1 — G roughness, B metalness
    // (three's picks), and the F0 factor on a second map (specularColorMap reads .rgb, so it
    // cannot share the texel with roughness/metalness). The atlas is physical at ior 1.5, whose
    // pow2(ior) is exactly 0.04, so a MeshStandardMaterial mesh needs the factor 1.0 and the
    // ior-1.45 crown-vic meshes 0.033736/0.04 = 0.84340 — the F0 they were actually shading with.
    const n = srcs.length;
    const omr = new Float32Array(n * 4);
    const spc = new Float32Array(n * 4);
    let needSpec = false;
    for (let i = 0; i < n; i++) {
      omr[i * 4] = 1; omr[i * 4 + 1] = ro[i]; omr[i * 4 + 2] = me[i]; omr[i * 4 + 3] = 1;
      const f = f0[i];
      spc[i * 4] = f[0] / 0.04; spc[i * 4 + 1] = f[1] / 0.04; spc[i * 4 + 2] = f[2] / 0.04;
      spc[i * 4 + 3] = 1;
      if (Math.abs(spc[i * 4] - 1) > 1e-6 || Math.abs(spc[i * 4 + 1] - 1) > 1e-6) needSpec = true;
    }
    const omrTex = packDataTex(omr, n);
    if (!omrTex) return atlasNo('10');;
    const spcTex = needSpec ? packDataTex(spc, n) : null;
    if (needSpec && !spcTex) return atlasNo('11');;
    const p = new THREE.MeshPhysicalMaterial({
      ...common,
      roughnessMap: omrTex, metalnessMap: omrTex, specularColorMap: spcTex,
      roughness: 1, metalness: 1,
    });
    p.ior = 1.5; p.specularIntensity = 1; p.specularColor = new THREE.Color(1, 1, 1);
    if (m0.normalScale) p.normalScale.copy(m0.normalScale);
    mat = p;
    uv1 = true;
  }

  const slots: AtlasSlot[] = srcs.map((_s, i) => ({
    x: A.rects[i].x, y: A.rects[i].y, s: A.rects[i].s,
    du: uv1 ? (i + 0.5) / srcs.length : 0, dv: 0.5,
  }));
  const out: WreckAtlas = { mat, slots, w: A.w, h: A.h, vertexColors, uv1 };
  atlasCache.set(key, out);
  atlasCount++;
  return out;
}

/**
 * Weld the meshes under `inner` that are provably identical (see the block comment above).
 * Returns the number of draw calls it removed (0 = nothing welded, the model is left untouched).
 */
export function mergeWreck(inner: THREE.Object3D): number {
  if (!inner) return 0;
  atlasRefusal = '';
  inner.updateMatrixWorld(true);
  const inv = new THREE.Matrix4();
  try { inv.copy(inner.matrixWorld).invert(); } catch { return 0; }

  // ---- collect the weldable meshes (the bail rules are the pass-9 ones, unchanged) ----
  const weldable = weldableIn(inner);
  if (!weldable) return 0;

  const made = new Set<THREE.Mesh>();
  // pass 1 — the exact-signature weld (pass 9): same shader inputs INCLUDING the texture objects
  const removed = weldGroups(inner, inv, made, weldable, 'exact');
  // pass 2 — the atlas weld: same shader inputs EXCEPT the textures, which get packed into one
  // atlas — over EVERY mesh still standing, the pass-1 output included. That is the whole point:
  // an exact weld turns 4 wheels into ONE mesh whose material is still shared with... nothing
  // else, but which still differs from the body only by which image it samples, and the atlas is
  // the pass that folds those together. (Crown-vic: pass 1 welds 4 wheels -> 1 and 4 brakes -> 1,
  // and pass 2 then folds wheel+body into one atlas mesh and interior+roof+brake into another:
  // 13 meshes -> 3, 5 opaque draw calls -> 2.)
  const rest = weldableIn(inner);
  const atlased = rest ? weldGroups(inner, inv, new Set<THREE.Mesh>(), rest, 'atlas') : 0;
  if (atlased > 0) atlasedWrecks++;
  return removed + atlased;
}

/** Every mesh under `inner` the weld may touch, or null when a pass-9 bail rule fires. */
function weldableIn(inner: THREE.Object3D): THREE.Mesh[] | null {
  const weldable: THREE.Mesh[] = [];
  let bail = false;
  inner.traverse((o: any) => {
    if (bail || !o.isMesh || !o.geometry) return;
    if (o.isSkinnedMesh || o.isInstancedMesh) { bail = true; return; }
    const g: any = o.geometry;
    if (g.morphAttributes && Object.keys(g.morphAttributes).length) { bail = true; return; }
    if (Array.isArray(o.material) || !o.material) { bail = true; return; }
    const m: any = o.material;
    if (m.transparent === true || m.depthWrite === false) return;      // leave as authored
    if (isGlassMaterial(m)) return;                                    // the crusher owns glass
    if (!g.attributes || !g.attributes.position) { bail = true; return; }
    weldable.push(o as THREE.Mesh);
  });
  return bail ? null : weldable;
}

/** Meshes welded with the runtime atlas (probes; 0 = the atlas weld never ran). */
let atlasedWrecks = 0;
/** How many wreck models got a runtime atlas this session. */
export function wrecksAtlased(): number { return atlasedWrecks; }
/** How many atlases exist (one per wreck model, shared by every wreck built from it). */
export function wreckAtlasCount(): number { return atlasCount; }

/** Group `meshes` by their signature for one weld mode and weld every group of two or more. */
function weldGroups(inner: THREE.Object3D, inv: THREE.Matrix4, made: Set<THREE.Mesh>,
  meshes: THREE.Mesh[], mode: 'exact' | 'atlas'): number {
  const buckets = new Map<string, THREE.Mesh[]>();
  const matOf = new Map<string, THREE.Material>();
  for (const mesh of meshes) {
    const m: any = mesh.material;
    if (!m) continue;
    const sig = weldSignature(m, mode);
    const list = buckets.get(sig);
    if (list) list.push(mesh);
    else { buckets.set(sig, [mesh]); matOf.set(sig, m); }
  }
  let removed = 0;
  buckets.forEach((srcs, sig) => {
    const live = srcs.filter((s) => s.parent !== null);
    if (live.length < 2) return;
    let atlas: WreckAtlas | null = null;
    if (mode === 'atlas') {
      atlas = wreckAtlasFor(live);
      if (!atlas) return;                      // cannot be packed exactly: leave it as authored
    }
    removed += weldOne(inner, inv, live, atlas ? atlas.mat : matOf.get(sig) as THREE.Material, atlas, made);
  });
  return removed;
}

/** Weld one group of meshes into a single mesh (optionally through the atlas' UV remap). */
function weldOne(inner: THREE.Object3D, inv: THREE.Matrix4, srcs: THREE.Mesh[],
  mat: THREE.Material, atlas: WreckAtlas | null, made: Set<THREE.Mesh>): number {
  const m4 = new THREE.Matrix4();
  const n3 = new THREE.Matrix3();
  const v = new THREE.Vector3();
  // ---- size the welded buffers ----
  let nVert = 0, nIdx = 0;
  for (const mesh of srcs) {
    const g: any = mesh.geometry;
    nVert += g.attributes.position.count;
    nIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(nVert * 3);
  const nrm = new Float32Array(nVert * 3);
  const uv = new Float32Array(nVert * 2);
  // The atlas mesh reads one material for the whole group, so every vertex carries its own
  // colour: the source's COLOR_0 where the source material used vertex colours, WHITE where it
  // did not (multiplying by white is a no-op, so a mesh that ignored its colour attribute keeps
  // looking exactly as it did).
  const col = atlas && atlas.vertexColors ? new Float32Array(nVert * 3) : null;
  /** Per-vertex material texel (metalness / roughness / F0) — only when the atlas carries one. */
  const uv1 = atlas && atlas.uv1 ? new Float32Array(nVert * 2) : null;
  const idx = nVert > 65535 ? new Uint32Array(nIdx) : new Uint16Array(nIdx);

  let vo = 0, io = 0, ti = 0;
  let anyCast = false, anyRecv = false;
  for (const mesh of srcs) {
    const g: any = mesh.geometry;
    m4.multiplyMatrices(inv, mesh.matrixWorld);
    n3.getNormalMatrix(m4);
    const p = g.attributes.position;
    const nn = g.attributes.normal;
    const uu = g.attributes.uv;
    const tile = atlas ? atlas.slots[ti] : null;
    const useCol = col && (mesh.material as any).vertexColors === true ? g.attributes.color : null;
    for (let i = 0; i < p.count; i++) {
      const o3 = (vo + i) * 3;
      v.set(p.getX(i), p.getY(i), p.getZ(i)).applyMatrix4(m4);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) v.set(0, 0, 0);
      pos[o3] = v.x; pos[o3 + 1] = v.y; pos[o3 + 2] = v.z;
      if (nn) {
        v.set(nn.getX(i), nn.getY(i), nn.getZ(i)).applyMatrix3(n3);
        const len = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
        if (len > 1e-6 && Number.isFinite(len)) { nrm[o3] = v.x / len; nrm[o3 + 1] = v.y / len; nrm[o3 + 2] = v.z / len; }
        else { nrm[o3] = 0; nrm[o3 + 1] = 1; nrm[o3 + 2] = 0; }
      } else { nrm[o3] = 0; nrm[o3 + 1] = 1; nrm[o3 + 2] = 0; }
      const o2 = (vo + i) * 2;
      if (uu) {
        if (tile && atlas) {
          // into the tile: u=0/u=1 land on the outer edge of the tile's first/last texel, which
          // the border-repeated gutter makes identical to what the clamped source returned
          uv[o2] = (tile.x + uu.getX(i) * tile.s) / atlas.w;
          uv[o2 + 1] = (tile.y + uu.getY(i) * tile.s) / atlas.h;
        } else { uv[o2] = uu.getX(i); uv[o2 + 1] = uu.getY(i); }
      }
      if (uv1 && tile) { uv1[o2] = tile.du; uv1[o2 + 1] = tile.dv; }
      if (col) {
        if (useCol) { col[o3] = useCol.getX(i); col[o3 + 1] = useCol.getY(i); col[o3 + 2] = useCol.getZ(i); }
        else { col[o3] = 1; col[o3 + 1] = 1; col[o3 + 2] = 1; }
      }
    }
    const gi = g.index;
    if (gi) for (let k = 0; k < gi.count; k++) idx[io++] = vo + gi.getX(k);
    else for (let k = 0; k < p.count; k++) idx[io++] = vo + k;
    vo += p.count;
    ti++;
    if (mesh.castShadow) anyCast = true;
    if (mesh.receiveShadow) anyRecv = true;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  if (uv1) geo.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
  if (col) geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  // THE SOURCE MATERIAL (exact weld), unchanged: this is the same shader, the same textures and
  // the same uniforms the meshes drew with — only the number of draw calls changes. For an atlas
  // weld it is the packed material: the same pixels, the same uniforms, one sampler instead of N.
  const out = new THREE.Mesh(geo, mat);
  out.name = srcs[0].name || 'wreck-welded';
  out.castShadow = anyCast;
  out.receiveShadow = anyRecv;
  out.matrixAutoUpdate = false;
  out.matrix.identity();
  out.position.set(0, 0, 0);
  inner.add(out);
  made.add(out);

  // Drop the originals. Their GEOMETRY IS NOT DISPOSED: `model.scene.clone(true)` shares geometry
  // between every wreck built from the same GLB, so disposing here would pull the buffers out
  // from under the other 23 wrecks.
  //
  // A source mesh can be the PARENT of another mesh — glTF hierarchies nest them (the crown-vic's
  // `windows_glass` hangs under `CrownVicBody`) — and `remove()` takes the subtree with it, so a
  // weld that drops `CrownVicBody` silently deletes the window panes with it (the glass is the
  // one mesh this pass never welds; measured: 13 meshes → 2 instead of → 3). Re-parent every
  // surviving child to the dropped mesh's own parent first, keeping its world transform
  // (`attach()` does that with the matrices mergeWreck has just updated).
  const dropping = new Set<THREE.Object3D>(srcs);
  for (const mesh of srcs) {
    const p = mesh.parent;
    if (!p) continue;
    for (const c of mesh.children.slice()) if (!dropping.has(c)) p.attach(c);
  }
  for (const mesh of srcs) {
    const p = mesh.parent;
    if (p) p.remove(mesh);
  }
  return srcs.length - 1;
}

/**
 * THE ARENA'S LIVE WRECK SET (netplay's world sync reads and writes it).
 *
 * There is one arena per page and one buildCars() call for it, so a module-level handle is
 * enough for src/netplay.ts to reach the wrecks without threading a new hook through main.ts.
 */
let liveCarsRef: Cars | null = null;
/** The wreck set of the loaded arena, or null before it is built. */
export function liveCrush(): Cars | null { return liveCarsRef; }

export function buildCars(scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  layout: CarSpot[], models: CarModel[] = []): Cars {
  const { Jolt, bodyInterface: bi } = ctx;
  const colors = [0x8a1c1c, 0x1c3f8a, 0x2b2b2e, 0x7a7a80, 0x1f5a2a, 0x9a8f2a, 0x8a5a1c];
  // Ground under the wrecks: replaced by setGroundY() once the arena knows its terrain (arena/
  // main pass `dirt.heightAt`), and always read through this one binding so wrecks registered
  // later (the Cookies pack) and the per-frame blob update see the same function.
  let groundAt: GroundY = () => 0;
  const list: CrushCar[] = layout.map(([x, z, yaw, baseY = 0, mi], i) =>
    makeCar(scene, ctx, mats, x, z, yaw, new THREE.Color(colors[i % colors.length]),
      models.length ? models[mi !== undefined ? mi % models.length : i % models.length] : undefined,
      baseY, (gx, gz) => groundAt(gx, gz)));

  const prevVel = list.map(() => ({ x: 0, y: 0, z: 0 }));

  // ---- the truck's own motion, measured from consecutive steps (frame-rate independent) ----
  // update() is handed the truck's position once per fixed step, so the step's displacement IS
  // its contact velocity: direction + rate, no dependence on how many steps a frame ran.
  let driveX = 0, driveZ = 0, truckVy = 0;
  const lastTruck = new THREE.Vector3(0, 0, 0);
  let haveTruck = false;

  // Reusable scratch for the contact test (no per-step allocation).
  const HIT = { depth: 0, nx: 0, nz: 0, halfN: 0 };

  /**
   * Truck footprint vs wreck box in 2D (SAT over the four face normals). Both boxes are oriented
   * by their own yaw: the wreck's from its body rotation, the truck's from the direction it is
   * actually travelling (its heading while it moves, which is all a collision cares about).
   *
   * The old test was an axis-aligned overlap that used the truck's WIDTH along both axes
   * (`|lx| < hx + 1.91`), so on a flank hit it fired ~0.7 m late — by then the truck's nose was
   * already inside the wreck and the solver had answered with a wall. This returns the true minimum
   * translation axis and depth, so the impulse lands on the step the two boxes actually meet.
   */
  const contactTest = (car: CrushCar, px: number, pz: number, pYaw: number, tx: number, tz: number): void => {
    HIT.depth = 0; HIT.nx = 0; HIT.nz = 0; HIT.halfN = 0;
    if (!Number.isFinite(px) || !Number.isFinite(pz) || !Number.isFinite(tx) || !Number.isFinite(tz)) return;
    // wreck axes: length (uW) along its +Z, width (wW) along its +X
    const sy = Math.sin(pYaw), cy = Math.cos(pYaw);
    const uWx = sy, uWz = cy;                 // local +Z in world
    const wWx = cy, wWz = -sy;                // local +X in world
    // truck axes: forward (uT) and lateral (wT). With no travel direction yet, use +Z.
    let uTx = driveX, uTz = driveZ;
    if (!uTx && !uTz) { uTx = 0; uTz = 1; }
    const wTx = uTz, wTz = -uTx;
    const dx = px - tx, dz = pz - tz;
    let best = Infinity, bx = 0, bz = 0;
    for (let k = 0; k < 4; k++) {
      const ax = k === 0 ? uTx : k === 1 ? wTx : k === 2 ? uWx : wWx;
      const az = k === 0 ? uTz : k === 1 ? wTz : k === 2 ? uWz : wWz;
      const rT = Math.abs(ax * uTx + az * uTz) * TRUCK_HALF_L + Math.abs(ax * wTx + az * wTz) * TRUCK_HALF_W;
      const rW = Math.abs(ax * uWx + az * uWz) * car.hz + Math.abs(ax * wWx + az * wWz) * car.hx;
      const d = dx * ax + dz * az;
      const overlap = rT + rW - Math.abs(d);
      if (overlap <= 0) return;               // a separating axis exists -> no contact
      if (overlap < best) {
        best = overlap;
        const s = d >= 0 ? 1 : -1;            // normal points from the truck into the wreck
        bx = ax * s; bz = az * s;
      }
    }
    if (!(best < Infinity)) return;
    HIT.depth = best;
    HIT.nx = bx; HIT.nz = bz;
    // how far the wreck's box reaches from its centre towards the truck, along that normal
    HIT.halfN = Math.abs(bx * uWx + bz * uWz) * car.hz + Math.abs(bx * wWx + bz * wWz) * car.hx;
  };

  /**
   * Hand the wreck the momentum the truck's bump cannot pass on: the plastic two-body share of the
   * closing speed, applied as an impulse at the contact patch on the wreck's near face. This is the
   * only thing that moves a wreck at all — the tyre rays that carry the truck over a 0.40 m box put
   * no force on the box (see the note at the top of this file).
   *
   * The wreck ends up at mTruck/(mTruck+mWreck) x the closing speed, the exact two-body result, so
   * nothing is invented — and since the truck takes the equal and opposite impulse on the same step
   * it ends up at that same speed, which is what a plastic two-body hit does to both of them. The
   * lift (HIT_LIFT) and the roll (HIT_SPIN) are the tyre wedging up the flank; without them the
   * box's leading edge stubs into the dirt and dies inside a metre.
   * Returns the crush this blow is worth (0 when the truck is only rolling into it).
   */
  const impact = (car: CrushCar, vn: number, nx: number, nz: number, vx: number, vz: number,
    onTop: boolean): number => {
    if (!(vn > TUNE.hitMin) || car.hitCool > 0) return 0;
    const share = TRUCK_MASS / (TRUCK_MASS + Math.max(1, car.mass));
    const want = vn * share;                         // the wreck's plastic share of the closing speed
    const have = vx * nx + vz * nz;                  // ...what it already has along the normal
    const deficit = want - have;
    if (!(deficit > TUNE.hitDeficitMin)) return 0;
    const id = car.body.GetID();
    const bp = car.body.GetPosition();
    try {
      bi.ActivateBody(id);
      // The blow goes in at the contact patch on the near face, at the box's mid height so it
      // shoves rather than stubbing the car's nose into the dirt; the lift and the roll below are
      // what turn that into the pop-up-and-over a monster truck actually does.
      const cx = bp.GetX() - nx * Math.max(0.05, HIT.halfN - 0.05);
      const cz = bp.GetZ() - nz * Math.max(0.05, HIT.halfN - 0.05);
      const lift = Math.min(TUNE.hitLiftMax, deficit * TUNE.hitLift);
      car.body.AddImpulse(new Jolt.Vec3(nx * deficit * car.mass, lift * car.mass, nz * deficit * car.mass),
        new Jolt.RVec3(cx, bp.GetY(), cz));
      // ---- ...AND THE TRUCK PAYS FOR IT: the equal and opposite impulse ------------------------
      // Without this the collision MANUFACTURES the momentum the wreck leaves with. Measured, 20 mph
      // coast-in (8.0 m/s closing) on a 2.4 t sedan on the flat south floor: the truck went 8.00 ->
      // 7.96 m/s on the contact step while the wreck left with 5.54 m/s, i.e. 45.4 -> 59.4 t m/s,
      // +31 % momentum out of nothing — and the truck did not so much as twitch, which is exactly
      // what "the cars move as if they don't weigh much" is. With the reaction the truck drops to the
      // wreck's own speed, which is the plastic two-body result (both bodies leave at
      // mTruck/(mTruck+mWreck) v = 0.694 v) and the wreck is no longer flung ahead of the truck.
      //
      // It also fixes the BULLDOZING the share alone could not: with the truck still doing 8 m/s the
      // closing speed never fell, so the re-shove every HIT_COOLDOWN topped the wreck back up to
      // 0.694 v again and again — measured 4.8-5.3 m of slide against 2.0 m for the same hit with
      // the repeat disabled (hitCooldown 100). Now the truck and the wreck travel at the same speed
      // after a blow, the closing speed goes to zero, and another shove needs the truck to close the
      // gap again (which it does as the wreck's friction slows it — a real bulldozed car).
      //
      // Only the HORIZONTAL share is handed back. HIT_LIFT and HIT_SPIN are the tyre wedging up the
      // flank and tipping the car, not momentum the two bodies exchange. Applied through the truck's
      // centre of mass (Jolt's one-argument AddImpulse) so a hit costs speed, not a pitch kick.
      // `hitReact` is the probe knob (1 = the whole reaction, 0 = the old weightless behaviour).
      //
      // ...EXCEPT WHEN THE TRUCK IS STANDING ON THE WRECK. The contact test is 2D, so a truck whose
      // tyres are already up on the wreck's plate still "closes" on its near face at full speed and
      // gets the bumper blow's reaction every HIT_COOLDOWN — a phantom head-on hit with a car it is
      // sitting on. That is the user's "I often get stuck on top of them": measured on the 0.40 m
      // slab, a throttled crawl over a parked 2.4 t sedan fell from 7.4 to 4.6, then 3.6, then 2.0
      // mph in 0.18 s steps (HIT_COOLDOWN) with the tyres at 4-5x slip and the wreck stationary —
      // 1.5 s of that, and in 1 run of 2 the truck rolled itself onto its side. The WRECK is still
      // shoved exactly as before; only the truck's share is withheld while it is standing on it.
      const tb = playerTruckBody();
      const base = Number.isFinite(TUNE.hitReact) ? Math.max(0, Math.min(1, TUNE.hitReact)) : 1;
      // ...scaled back up by the wreck's OWN weight: a 2.4 t sedan or a plate of debris costs the
      // truck `hitReact` of the plastic reaction, a school bus / fire truck / loaded trailer costs
      // the whole thing (see HIT_REACT_LIGHT / HIT_REACT_HEAVY). The wreck's own share is untouched.
      const heavy = Math.max(0, Math.min(1,
        (Math.max(1, car.mass) - HIT_REACT_LIGHT) / (HIT_REACT_HEAVY - HIT_REACT_LIGHT)));
      const react = base + (1 - base) * heavy;
      if (!onTop && tb && react > 0 && typeof tb.AddImpulse === 'function') {
        bi.ActivateBody(tb.GetID());
        tb.AddImpulse(new Jolt.Vec3(-nx * deficit * car.mass * react, 0, -nz * deficit * car.mass * react));
      }
      // ...and a little more roll than the 0.2 m lever alone gives: a monster truck does not slide
      // a car aside, it pops it up. Axis horizontal and across the push, so the near side lifts.
      const av = car.body.GetAngularVelocity();
      const spin = Math.min(TUNE.hitSpinMax, deficit * TUNE.hitSpin);
      car.body.SetAngularVelocity(new Jolt.Vec3(av.GetX() - nz * spin, av.GetY(), av.GetZ() + nx * spin));
      car.hitCool = TUNE.hitCooldown;
    } catch (e) {
      noteError('impact ' + car.mass, e);
      return 0;
    }
    // Only a FRESH blow dents; the bulldozing that follows does not. Without this a 12 mph shove
    // dented once and then dented again every 0.18 s while the truck rode over it, and ended as
    // flat as a 25 mph hit. `fresh` is only spent once a blow actually lands, so a truck that eases
    // into a wreck at walking pace and then floors it still gets its one real dent.
    if (!car.fresh) return 0;
    car.fresh = false;
    return Math.min(TUNE.dentMax, deficit * TUNE.dentK);
  };


  const register: Cars['register'] = (layout, models = [], colorOffset = list.length) => {
    const added = layout.map(([x, z, yaw, baseY = 0, mi], i) =>
      makeCar(scene, ctx, mats, x, z, yaw,
        new THREE.Color(colors[(colorOffset + i) % colors.length]),
        models.length ? models[mi !== undefined ? mi % models.length : i % models.length] : undefined,
        baseY, (gx, gz) => groundAt(gx, gz)));
    list.push(...added);
    for (let i = 0; i < added.length; i++) prevVel.push({ x: 0, y: 0, z: 0 });
    return added;
  };

  const setGroundY: Cars['setGroundY'] = (fn) => {
    groundAt = typeof fn === 'function' ? fn : () => 0;
    // re-seat every blob that is already in the scene, so the first frame is right too
    for (const car of list) {
      const p = car.body.GetPosition();
      const x = p.GetX(), z = p.GetZ();
      car.groundY = groundAt(x, z);
      car.blob.position.set(x, car.groundY + BLOB_LIFT, z);
    }
  };

  // ---------- crush plumbing ----------
  // Vertex budget shared by every wreck each frame: deformers take turns and resume next frame, so
  // even a pile-up of 72k-vertex wrecks cannot blow the frame budget. Measured 21-41 ns/vertex on
  // this scene (18.8k-vertex Cookies wagon = 0.5-0.8 ms for a whole pass), so 9000 vertices keeps
  // the crush work at ~0.3 ms on any single frame.
  const FRAME_VERTS = 9000;
  // Hard cap on shard bursts in the air at once. A pile-up can shatter several wrecks in the
  // same frame; each burst is one more transparent draw call, and past three of them nobody can
  // tell them apart. Counted from the wrecks themselves so the counter can never drift.
  const MAX_BURSTS = 3;
  const liveBursts = (): number => {
    let n = 0;
    for (const c of list) if (c.burst) n++;
    return n;
  };
  /** Fault counters for audit(); the update loop never throws out into the render loop. */
  let updateErrors = 0;
  let firstError: string | null = null;
  const noteError = (where: string, e: unknown): void => {
    updateErrors++;
    const text = `${where}: ${e && (e as any).stack ? (e as any).stack : String(e)}`;
    if (!firstError) {
      firstError = text;
      console.error('[cars] crush fault (guarded, frame continues):', text);
    }
  };

  /**
   * Put the wreck's own mass back on it. Jolt recalculates a body's mass properties from the shape
   * on every `SetShape` (at its default unit density), so without this the same sedan measures
   * 782 kg when it is parked and ~9 200 kg the moment the crush box shrinks — the wreck literally
   * changed vehicle mid-run. ScaleToMass keeps the shape-derived inertia and rescales it to `mass`.
   */
  const applyMass = (car: CrushCar): void => {
    try {
      const mp = car.body.GetMotionProperties();
      if (mp && mp.ScaleToMass) mp.ScaleToMass(car.mass);
    } catch (e) {
      noteError('mass ' + car.mass, e);
    }
  };

  /**
   * Keep the wreck's MESH sitting on the COLLIDER'S lowest face whichever way up the body is.
   *
   * The collider is the 0.40 m slab at the car's FLOOR (see the note at the top of this file:
   * anything taller is a wall the truck gets punted by), while the model is drawn from its wheels
   * up — 1.2-1.4 m of car stands above the slab. Upright that gap is invisible. On its lid it is
   * not: the slab (so the floor pan) rests on the dirt and the ROOF hangs 1.2 m BELOW it, so a
   * flipped wreck is drawn buried to its axles. Measured on the flat west floor (lincoln-64 rolled
   * 180 deg, body origin settled 0.20 m above the dirt = exactly the slab's half height): the mesh's
   * own world bounds ran down to y -0.92 m against dirt at +0.07, i.e. the entire car under the
   * floor — the user's "if they flip over they go through the bottom floor". The BODY was never
   * through the terrain: tumbled at 9 rad/s the closest its origin ever came to the dirt under it
   * was 0.59 m, and the slab rests on the heightfield in any orientation. It was the mesh hanging
   * off the wrong side of the slab.
   *
   * So the mesh offset follows the body's up-vector `u`: `-hy` on its wheels (as before), `hy - h`
   * on its lid, linear in `u` between them — `h` is the mesh's own height above its wheels, which is
   * what the crush shrinks (`topY`), so a flattened wreck stays right too. Both RESTING poses are
   * then exact: wheels on the dirt upright, ROOF on the dirt inverted. `u` is one quaternion read
   * the service pass already has, and the whole thing is one float write: no bodies, no physics.
   */
  const placeInner = (car: CrushCar): void => {
    const inner = car.group.userData.inner as THREE.Group | undefined;
    if (!inner) return;
    const h = Math.max(car.topY, 2 * car.hy);                 // mesh height above its wheels
    const k = Math.max(0, Math.min(1, (1 - car.upY) * 0.5));  // 0 upright .. 1 on its lid
    inner.position.y = -car.hy + k * (2 * car.hy - h);
  };

  /**
   * Rebuild a wreck's box so its HEIGHT follows the roof collapse. The underside stays where it is
   * (the wreck sags from the top, not from the ground), so a flattened car neither floats over the
   * dirt nor stands there as a full-height wall the truck has to climb.
   */
  const refreshCollider = (car: CrushCar, c: number): void => {
    const frac = car.deformer ? heightFraction(c) : 1 - 0.58 * c;
    const nh = Math.max(MIN_COLLIDER_H, car.baseHy * frac);
    const flatNow = c >= FLAT_AT;
    const swapFlat = flatNow && !car.flat;
    if (!swapFlat && Math.abs(nh - car.hy) < COLLIDER_STEP) return;
    if (flatNow) car.flat = true;
    const fx = car.baseHx * (flatNow ? 1.12 : 1);
    const fz = car.baseHz * (flatNow ? 1.06 : 1);
    const cr = safeRadius(flatNow ? 0.10 : CONVEX_RADIUS, fx, nh, fz);
    const id = car.body.GetID();
    const cur = car.body.GetPosition();
    const bottom = cur.GetY() - car.hy;
    const shape = new Jolt.BoxShape(new Jolt.Vec3(fx, nh, fz), cr, null);
    bi.SetShape(id, shape, true, Jolt.EActivation_Activate);
    bi.SetPosition(id, new Jolt.RVec3(cur.GetX(), bottom + nh, cur.GetZ()), Jolt.EActivation_Activate);
    applyMass(car);              // SetShape just re-derived the mass from the new box volume
    car.hx = fx; car.hy = nh; car.hz = fz;
    placeInner(car);             // the mesh follows the new slab AND which way up the body is
  };

  /**
   * The glass lets go: fade the panes out and throw a burst of shards out of the greenhouse. Used
   * whether or not the model shipped a glass material — a wreck with painted-on windows still
   * sheds glass, it just has no pane to fade.
   */
  const shatter = (car: CrushCar, vx: number, vy: number, vz: number): void => {
    const d = car.deformer;
    // one shatter per wreck: car.glassT >= 0 means the panes are already letting go, so a second
    // call during the 0.25 s fade must not orphan the burst that is already in the air
    if (!d || d.glassBroken || car.glassT >= 0) return;
    if (!car.glassMats && d.glassMeshes.length) {
      car.glassMats = d.glassMeshes.map((m) => m.material as THREE.Material);
    }
    if (car.glassMats) {
      for (const m of car.glassMats) {
        const mm = m as THREE.MeshStandardMaterial;
        mm.transparent = true;
        mm.depthWrite = false;          // transparent + depthWrite sorts the panes against each other
        if (!(mm.opacity > 0)) mm.opacity = 1;    // never start a fade from 0 or NaN
      }
      car.glassT = 0;
      if (!d.glassMeshes.length) car.deformer?.killGlass();
    } else {
      d.killGlass();          // no pane to fade: the glass is gone the moment it breaks
    }
    if (car.burst) { car.burst.dispose(); car.burst = null; }
    if (liveBursts() >= MAX_BURSTS) return;
    // sample points where the glass was, in model space, then push them into the world
    const H = d.H, W = d.W, L = d.L;
    const centres = d.glassCentres.length ? d.glassCentres : [new THREE.Vector3(0, 0.78 * H, 0)];
    const mid = new THREE.Vector3();
    const origins: THREE.Vector3[] = [];
    for (const c of centres) {
      mid.add(c);
      for (let k = 0; k < 3; k++) {
        origins.push(new THREE.Vector3(
          c.x + (Math.random() - 0.5) * 0.45 * W,
          c.y + (Math.random() - 0.45) * 0.22 * H,
          c.z + (Math.random() - 0.5) * 0.35 * L,
        ));
      }
    }
    mid.multiplyScalar(1 / centres.length);
    const g = car.group;
    g.updateMatrixWorld(true);
    for (const p of origins) p.applyMatrix4(g.matrixWorld);
    mid.applyMatrix4(g.matrixWorld);
    // A wreck whose own transform went non-finite (a physics blow-up) would put NaN into the
    // shard positions; skip the burst instead of publishing it.
    if (!Number.isFinite(mid.x) || !Number.isFinite(mid.y) || !Number.isFinite(mid.z)) return;
    for (let i = origins.length - 1; i >= 0; i--) {
      const o = origins[i];
      if (!Number.isFinite(o.x) || !Number.isFinite(o.y) || !Number.isFinite(o.z)) origins.splice(i, 1);
    }
    if (!origins.length) return;
    const mat = (car.glassMats && car.glassMats[0]) || mats.carGlass;
    const burst = new GlassBurst(mat, origins, mid,
      new THREE.Vector3(vx * 0.5, vy * 0.4, vz * 0.5), car.groundY + 0.04);
    scene.add(burst.mesh);
    car.burst = burst;
  };

  /**
   * One wreck's slice of the update: sync the visual to the body, run its glass + shard burst,
   * and apply the truck's crush to it. Returns the number of crush events (0..1) it produced.
   * Wrapped by the caller in a try/catch so a single bad wreck can never take the frame down.
   */
  const stepCar = (car: CrushCar, i: number, dt: number, truckPos: THREE.Vector3, speedMps: number): number => {
    let events = 0;
    const pv = prevVel[i];

    // ---- THE IDLE SKIP: a wreck that is ASLEEP in the physics world and far from the truck
    // cannot have moved, cannot be touching the truck and cannot be crushing -------------------
    // A sleeping body's transform is frozen (Jolt only writes it while the body is awake) and the
    // contact test below reaches at most TRUCK_HALF_L (2.6 m) from the truck's own origin, so a
    // wreck further than IDLE_SKIP_M away is provably untouched this step. Everything below this
    // line costs 6+ Jolt embind reads (GetPosition / GetRotation / GetLinearVelocity — each one
    // allocates) plus the SAT test plus 4 matrix writes, and it was running for EVERY wreck on
    // EVERY fixed step: measured 24 wrecks x 120 steps/s = 2880 full wreck services a second on
    // Fargo, 0.65 ms of every 1/120 s step on the 4x-throttled iPhone proxy with the truck 60 m
    // away from the nearest wreck (docs/PERF-pass8.md). One `IsActive()` call is the whole price
    // of skipping it.
    // `car.group.position` is the cache: it is written from the body on every full service, and a
    // sleeping body's position is exactly what that write left behind.
    if (!car.burst && car.glassT < 0) {
      const gx = car.group.position.x - truckPos.x;
      const gz = car.group.position.z - truckPos.z;
      if (gx * gx + gz * gz > IDLE_SKIP_SQ && !car.body.IsActive()) {
        if (car.hitCool > 0) car.hitCool = Math.max(0, car.hitCool - dt);
        car.depth = 0;
        car.fresh = true;          // the truck has let go: the next real blow is a fresh hit
        return 0;
      }
    }

    // ---- the visual follows the body (a free body now: it can roll, tumble and fly) ----------
    const bp = car.body.GetPosition();
    const br = car.body.GetRotation();
    // the quaternion once, into locals: the group, the up-vector below and the shadow's yaw all
    // read it, and every one of these is a wasm boundary crossing
    const bx = br.GetX(), by = br.GetY(), bz = br.GetZ(), bw = br.GetW();
    car.group.position.set(bp.GetX(), bp.GetY(), bp.GetZ());
    car.group.quaternion.set(bx, by, bz, bw);
    // ...and the MESH goes on the collider's LOWEST face whichever way up the body is now: two
    // multiplies and one float write, no physics (see placeInner — a flipped wreck used to be drawn
    // a metre under the dirt).
    car.upY = 1 - 2 * (bx * bx + bz * bz);
    placeInner(car);
    // keep the contact shadow on the ground under the body, yaw-aligned. "Ground" is the real
    // terrain height at the wreck (terrainHeightAt via setGroundY), so a wreck on the platform
    // or halfway up a bank keeps its shadow under it instead of on the stadium floor.
    car.groundY = groundAt(bp.GetX(), bp.GetZ());
    car.blob.position.set(bp.GetX(), car.groundY + BLOB_LIFT, bp.GetZ());
    const qy = Math.atan2(2 * (bw * by + bx * bz), 1 - 2 * (by * by + bx * bx));
    car.blob.rotation.y = qy;
    // the contact patch shrinks a little as the wreck spreads out and flattens
    const spread = 1 - 0.10 * car.crush;
    car.blob.scale.set(car.baseHx * 2 * 1.1 * spread, 1, car.baseHz * 2 * 1.08 * spread);
    const v = car.body.GetLinearVelocity();
    const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
    const dvx = vx - pv.x, dvy = vy - pv.y, dvz = vz - pv.z;
    const dv = Math.hypot(dvx, dvy, dvz);
    pv.x = vx; pv.y = vy; pv.z = vz;

    // ---- glass + shard bursts keep running whatever the wreck is doing ----
    if (car.burst && !car.burst.update(dt)) {
      car.burst.dispose();
      car.burst = null;
    }
    if (car.glassT >= 0) {
      car.glassT += dt;
      const k = Math.min(1, Math.max(0, car.glassT / GLASS_FADE));
      // opacity is clamped: a NaN here (or a negative) has the same effect as the alpha-0 bug —
      // the panes either vanish early or poison the frame
      if (car.glassMats) for (const m of car.glassMats) (m as any).opacity = Math.max(0, Math.min(1, 1 - k));
      if (k >= 1) {
        if (car.glassMats) for (const m of car.glassMats) (m as any).opacity = 0;
        car.glassT = -1; car.glassMats = null; car.deformer?.killGlass();
      }
    }

    if (car.hitCool > 0) car.hitCool = Math.max(0, car.hitCool - dt);

    // ---- the contact: is the truck's footprint inside this wreck's box? ----------------------
    // Geometric and frame-rate free: the truck's own travel direction orients its footprint, the
    // wreck's rotation orients its box, and SAT gives the real penetration and normal. The old test
    // (an axis-aligned overlap using the truck's WIDTH on both axes) fired up to 0.7 m late, i.e.
    // after the truck's nose was already inside the wreck.
    contactTest(car, bp.GetX(), bp.GetZ(), qy, truckPos.x, truckPos.z);
    const depth = Math.abs(truckPos.y - bp.GetY()) < 3.2 ? HIT.depth : 0;
    car.depth = depth;
    if (depth <= 0) car.fresh = true;              // the truck has let go: the next blow is a hit

    // 1) THE BLOW: hand the wreck the momentum the 0.40 m bump cannot pass on (see impact()).
    //    This is the only thing that moves a wreck: the tyre rays that carry the truck over the
    //    collider put no force on it, which is why "heavy, planted" wrecks read as rocks.
    let add = 0;
    if (depth > 0) {
      const nx = HIT.nx, nz = HIT.nz;
      const vn = driveX * speedMps * nx + driveZ * speedMps * nz;      // closing speed on the normal
      // ...and the truck is standing ON this wreck (its tyres are on the box's top face) — the blow
      // still shoves the wreck, but the truck does not pay for it (see the note inside impact()).
      add = impact(car, vn, nx, nz, vx, vz,
        car.hy > ON_TOP_MIN_HY && truckPos.y > bp.GetY() + car.hy + ON_TOP_RIDE);
    }

    // 2) THE TRUCK'S WEIGHT on it. Two ways it lands:
    //    * the truck comes DOWN on the wreck (truckVy): this is the big Monster Jam hit, it caves
    //      the car in far faster than shoving it sideways does;
    //    * the truck is driving over a wreck that has already started to fold (FOLD_AT): an intact
    //      car resists, a kinked one collapses. That yield threshold is what keeps a 12 mph hit at
    //      "a dent" while a 25 mph hit ends as a flat plate.
    if (depth > 0) {
      if (truckVy < -TUNE.landDv) add = Math.max(add, Math.min(TUNE.landMax, -truckVy * TUNE.landK));
      if (car.crush >= TUNE.foldAt && speedMps > 0.6) add = Math.max(add, dt * TUNE.foldRate);
      // ...and a truck whose TYRES ARE ON THE WRECK caves it in under its own weight: this is what
      // makes a car fold under a monster truck instead of carrying it, and it is why the truck is
      // never stranded on an intact roof (see the numbers at SIT_SPEED).
      if (speedMps < TUNE.sitSpeed && truckPos.y - (bp.GetY() - car.hy) > TUNE.sitHeight) {
        add = Math.max(add, dt * TUNE.sitRate);
      }
    }

    // 3) A WRECK SLAMMED ABOUT (punted into the dirt or into another wreck) takes damage of its
    //    own. Gated on real speed as well as dv so a wreck settling onto the dirt at boot (dv of a
    //    few cm/s) can never dent itself, and on the truck being in the area so a wreck nobody has
    //    touched cannot pick up damage from an unrelated collision.
    const slamSpeed = Math.hypot(vx, vy, vz);
    if (slamSpeed > 1.5 && dv > TUNE.slamDv) {
      const ddx = bp.GetX() - truckPos.x, ddz = bp.GetZ() - truckPos.z;
      if (ddx * ddx + ddz * ddz < 16 * 16) add = Math.max(add, Math.min(TUNE.slamMax, dv * TUNE.slamK));
    }

    if (!(add > 0) || car.flat) return events;
    bi.ActivateBody(car.body.GetID());

    const before = car.crush;
    car.crush = Math.min(1, car.crush + add);
    if (Math.floor(car.crush / 0.25) > Math.floor(before / 0.25)) events++;
    const c = car.crush;

    if (car.deformer) {
      // progressive crumple: the vertex data follows the damage on the shared vertex budget
      car.deformer.setDamage(c);
      // ...and the windows go once the cabin starts to fold
      if (c >= CRUSH.glassBreak && !car.deformer.glassBroken) shatter(car, vx, vy, vz);
    } else {
      // no deformer (unreadable model): the old uniform squash is still better than nothing
      const inner = car.group.userData.inner as THREE.Group | undefined;
      const sy = 1 - 0.58 * c;
      if (inner) inner.scale.set(1 + 0.20 * c, sy, 1 + 0.16 * c);
      else car.group.scale.set(1 + 0.20 * c, sy, 1 + 0.16 * c);
    }
    refreshCollider(car, c);
    return events;
  };

  const update: Cars['update'] = (dt, truckPos, speedMps, warp = true) => {
    let events = 0;
    // The crush update runs inside the fixed-step loop: an exception escaping here would abort
    // the physics step and, through it, the whole rAF loop — i.e. a frozen or black frame. Every
    // wreck is therefore serviced under its own guard and counted, never thrown.
    try {
      const step = Number.isFinite(dt) ? dt : 0;
      // the truck's contact velocity for this step, from its own displacement since the last one
      if (step > 0) {
        if (haveTruck) {
          const dx = truckPos.x - lastTruck.x, dy = truckPos.y - lastTruck.y, dz = truckPos.z - lastTruck.z;
          const l = Math.hypot(dx, dz);
          if (l > 1e-5) { driveX = dx / l; driveZ = dz / l; }
          truckVy = dy / step;
        }
        lastTruck.copy(truckPos);
        haveTruck = true;
      }
      for (let i = 0; i < list.length; i++) {
        try {
          events += stepCar(list[i], i, step, truckPos, speedMps);
        } catch (e) {
          noteError('wreck ' + i, e);
          // drop this wreck's burst so a half-updated shard mesh cannot linger in the scene
          try { if (list[i].burst) { list[i].burst.dispose(); list[i].burst = null; } } catch { /* ignore */ }
        }
      }

      // ---- vertex budget pass: every pending wreck gets a slice, biggest first is not needed since
      //      the share is per wreck ------------------------------------------------------------------
      // ONCE PER FRAME, not once per step (`warp` is false on the second and later sub-steps of the
      // same frame). The budget is per frame, so this is where it belongs: at 120 Hz a frame runs
      // two steps and the old code spent the whole FRAME_VERTS budget TWICE, and — worse — each
      // pass marks the wreck's position/normal buffers dirty, so the renderer re-uploaded the whole
      // crushed geometry (14-18 k vertices x 24 bytes) once per STEP. Warping on the first step of
      // a frame keeps the damage the player sees at the same damage level (the visual can lag one
      // frame, the same lag the damage -> warp pipeline already had) for half the work.
      let pending = 0;
      if (warp) for (const car of list) if (car.deformer && car.deformer.pending) pending++;
      if (pending) {
        const share = Math.max(1200, Math.floor(FRAME_VERTS / pending));
        for (const car of list) {
          const d = car.deformer;
          if (!d || !d.pending) continue;
          try {
            d.step(share);
            car.deformed = d.damage;
            if (d.appliedD >= 0) car.topY = d.topAt(d.appliedD);
          } catch (e) {
            noteError('deform', e);
            d.cancelPending();          // stop retrying a wreck whose warp keeps failing
          }
        }
      }
    } catch (e) {
      noteError('update', e);
    }
    return events;
  };

  const statOf = (car: CrushCar, index: number): CrushStat => {
    const d = car.deformer;
    const rest = d ? d.H : car.baseHy * 2 / COL_HEIGHT_FRAC;
    const height = d ? d.bboxTopAt(car.deformed) : rest * (1 - 0.58 * car.crush);
    return {
      index, name: d ? 'deform' : 'plain',
      crush: car.crush, deformed: car.deformed, flat: car.flat,
      height, restHeight: rest, ratio: rest > 0 ? height / rest : 1,
      verts: d ? d.verts : 0, tris: d ? d.tris : 0,
      glassBroken: !!(d && d.glassBroken),
      lastMs: d ? d.lastMs : 0, lastVerts: d ? d.lastVerts : 0, passes: d ? d.passes : 0,
      hy: car.hy,
      mass: car.mass, frozen: !car.body.IsActive(),
    };
  };

  const setDamage: Cars['setDamage'] = (index, d0) => {
    const car = list[index];
    if (!car) return null;
    const c = Math.max(0, Math.min(1, Number.isFinite(d0) ? d0 : 0));
    car.crush = c;
    // un-flatten on the way back down so a scripted sweep can start from an intact wreck again
    if (c < FLAT_AT) car.flat = false;
    try {
      if (car.deformer) {
        car.deformer.flush(c);
        car.deformed = car.deformer.damage;
        car.topY = car.deformer.topAt(c);
        if (c >= CRUSH.glassBreak && !car.deformer.glassBroken) {
          const v = car.body.GetLinearVelocity();
          shatter(car, v.GetX(), v.GetY(), v.GetZ());
        }
      }
      refreshCollider(car, c);
    } catch (e) {
      noteError('setDamage ' + index, e);
    }
    return statOf(car, index);
  };

  const stats: Cars['stats'] = () => list.map((car, i) => statOf(car, i));

  const audit: Cars['audit'] = () => {
    let badVerts = 0, badRest = 0, glassFading = 0;
    for (const car of list) {
      const d = car.deformer;
      if (d) { badVerts += d.badVerts; badRest += d.badRest; }
      if (car.glassT >= 0) glassFading++;
    }
    return {
      updateErrors, firstError,
      burstsLive: liveBursts(), burstCap: MAX_BURSTS,
      glassFading, badVerts, badRest,
      shardPool: shardPoolSize(),
    };
  };

  // ---- NET WORLD SYNC (src/netplay.ts `ws/snap`) -----------------------------------------
  const netRead: Cars['netRead'] = (index, out) => {
    const car = list[index];
    if (!car) return false;
    out[0] = car.crush;
    const g = car.group;
    out[1] = g.position.x; out[2] = g.position.y; out[3] = g.position.z;
    out[4] = g.quaternion.x; out[5] = g.quaternion.y; out[6] = g.quaternion.z; out[7] = g.quaternion.w;
    return true;
  };

  const netApply: Cars['netApply'] = (index, crush, x, y, z, qx, qy, qz, qw) => {
    const car = list[index];
    if (!car) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    try {
      const c = Math.max(car.crush, Math.max(0, Math.min(1, Number.isFinite(crush) ? crush : 0)));
      if (c > car.crush + 1e-4) setDamage(index, c);
      else if (c >= FLAT_AT) car.flat = true;
      const id = car.body.GetID();
      const hasQ = Number.isFinite(qx) && Number.isFinite(qy) && Number.isFinite(qz) && Number.isFinite(qw)
        && (qx * qx + qy * qy + qz * qz + qw * qw) > 1e-6;
      const pos = new Jolt.RVec3(x, y, z);
      if (bi.SetPositionAndRotation) {
        const rot = hasQ ? new Jolt.Quat(qx, qy, qz, qw) : (Jolt.Quat.prototype.sIdentity() as any);
        bi.SetPositionAndRotation(id, pos, rot, Jolt.EActivation_Activate);
      } else {
        bi.SetPosition(id, pos, Jolt.EActivation_Activate);
        if (hasQ) bi.SetRotation(id, new Jolt.Quat(qx, qy, qz, qw), Jolt.EActivation_Activate);
      }
      car.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      car.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
      if (typeof bi.DeactivateBody === 'function') bi.DeactivateBody(id);
      // the cache the idle skip and the contact test read — the wreck is now where the peer's is
      car.group.position.set(x, y, z);
      if (hasQ) car.group.quaternion.set(qx, qy, qz, qw);
    } catch (e) {
      noteError('netApply ' + index, e);
      return false;
    }
    return true;
  };

  const built: Cars = { list, update, register, setGroundY, setDamage, stats, audit, netRead, netApply, tuning: TUNE };
  liveCarsRef = built;
  return built;
}

// ----------------------------------------------------------- converted crush-car pack ----
// One conversion (tools/convert_crushcars.py -> public/assets/models/cookies/cars.json + <id>.glb)
// of TWO packs: the Cookies "Realistic FPS Pack" vintage American iron (Lincoln 64, Fomoco 71,
// Impala 66, Monaco 72, Gran Torino 75, Country Squire 80 ...) and BeamNG's FPSCrushPack (Gavril
// Barstow / D-Series / Van, a Pessima stretch limo, a garbage truck and a dump truck). It may not
// exist yet, or may arrive half-written, so every step below is guarded: no manifest, no file or
// an empty list simply contributes nothing.

const COOKIE_BASE = './assets/models/cookies/';

/**
 * THE LINE-UP: which converted crush cars are placed on Allegiant, and in the order their GLBs
 * are requested. `COOKIE_SPOTS[i]`'s model index (the 5th element, `mi` in src/arena.ts) indexes
 * THIS list, so the two must be kept in step — the wreck count on the track is the number of
 * spots, not the number of rows in cars.json.
 *
 * The roster is 6 Cookies cars + 6 FPSCrushPack types, one silhouette each, 12 wrecks. Light cars
 * (2.4 t) appear once each; the 3.8 t limo once; the two 12 t heavies (garbage truck, dump truck)
 * one apiece, parked on the low floor at the edges of the field — heavier ones are rarer.
 *
 * The 28 kB-tri fomoco-71 (1.9 MB) is deliberately NOT in the pool: it was a third of the whole
 * wreck download for ONE wreck. The pool is 12 distinct cars (6.55 MB) against 6 copies of one
 * country squire (5.07 MB, the old `mi = 0` bug) — and 35 draw calls for 12 wrecks instead of 48
 * for 6, because every FPSCrushPack body is a single-material mesh. Every row of cars.json stays
 * loadable — add an id here (and its spot in arena.ts) to place it.
 */
export const COOKIE_POOL: readonly string[] = [
  'country-squire-80', 'barstow-73', 'gran-torino-75', 'd-series-79', 'impala-66', 'van-74',
  'lincoln-64', 'pessima-limo-90', 'monaco-72', 'garbage-truck', 'riviera-64', 'dump-truck',
];

/** One entry of the converted crush-car pack. */
export interface CookieCarSpec {
  id: string;
  file: string;
  name?: string;
  year?: number;
  lengthM?: number;
  /** Content hash of the GLB (`?v=<sha1-10>`): a re-exported model is a NEW url, so an installed
   *  PWA can never draw the previous bytes of the same file name (see public/sw.js). */
  v?: string;
}

/** `file` as shipped by the converter: a bare name, or a path already rooted at assets/models. */
function cookieUrl(file: string, v?: string): string {
  const f = file.replace(/^\.?\//, '');
  const url = f.startsWith('assets/') ? `./${f}`
    : (f.includes('/') ? `./assets/models/${f}` : COOKIE_BASE + f);
  return v ? `${url}?v=${v}` : url;
}

/**
 * Read cars.json whatever shape it landed in - a bare array, `{ cars: [...] }` or an id-keyed map -
 * and keep only entries with a usable id. The manifest may omit `file`, in which case `<id>.glb`
 * is the convention.
 */
function readCarManifest(json: any): CookieCarSpec[] {
  const out: CookieCarSpec[] = [];
  const seen = new Set<string>();
  const push = (key: string | undefined, e: any) => {
    if (typeof e === 'string') {
      if (!/\.[a-z0-9]+$/i.test(e)) return;                  // a version string, not a file name
      const id = key || e.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ id, file: e });
      return;
    }
    if (!e || typeof e !== 'object') return;
    const file = typeof e.file === 'string' && e.file ? e.file
      : (typeof e.body === 'string' && e.body ? e.body : undefined);
    const id = (typeof e.id === 'string' && e.id) || key
      || (file ? file.replace(/^.*\//, '').replace(/\.[^.]+$/, '') : '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id, file: file || `${id}.glb`,
      name: typeof e.name === 'string' ? e.name : undefined,
      year: typeof e.year === 'number' ? e.year : undefined,
      lengthM: typeof e.lengthM === 'number' ? e.lengthM : undefined,
      v: typeof e.v === 'string' && e.v ? e.v : undefined,
    });
  };
  if (Array.isArray(json)) json.forEach((e) => push(undefined, e));
  else if (json && typeof json === 'object') {
    for (const [k, v] of Object.entries(json)) {
      if (Array.isArray(v)) v.forEach((e) => push(undefined, e));
      else push(k, v);
    }
  }
  return out;
}

/**
 * Guard against a mis-scaled export: a car that arrives 3x too big would be a wall across a lane,
 * one 3x too small would be invisible. The window is the real spread of the pack — 4.4 m for the
 * smallest car up to 12.5 m for a bus / trailer — so the 8.1 m dump truck and the 6.7 m limo keep
 * their true size (they are in the line-up) while a genuinely broken export is still rescaled.
 */
function fitCarLength(m: CarModel, minLen = 4.4, maxLen = 12.5): CarModel {
  if (!(m.len > 0.05) || (m.len >= minLen && m.len <= maxLen)) return m;
  const k = THREE.MathUtils.clamp(5.4 / m.len, 0.3, 3);
  m.scene.scale.multiplyScalar(k);
  return { scene: m.scene, len: m.len * k, wid: m.wid * k, hgt: m.hgt * k };
}

/**
 * Load the converted crush-car models for the line-up (COOKIE_POOL, in order), or up to `max` of
 * them. Guarded: a missing manifest/GLB contributes nothing. The GLBs go through loadCarModels(),
 * so they get the same length-on-+Z, wheels-on-y=0, footprint-centred, double-sided normalisation
 * as the taxi/police/bus/firetruck set.
 *
 * Manifest rows that are NOT in the pool are only loaded when a pool id is missing (a partial
 * conversion then degrades to a shorter line-up instead of a hole), so the download is exactly
 * the cars that get placed.
 */
export async function loadCookieCarModels(max = COOKIE_POOL.length): Promise<CarModel[]> {
  if (max <= 0) return [];
  let specs: CookieCarSpec[];
  try {
    const res = await fetch(`${COOKIE_BASE}cars.json`, { cache: 'no-cache' });
    if (!res.ok) return [];                                  // the conversion has not landed yet
    // a missing file comes back as 200 + index.html from the dev server's SPA fallback, so only
    // an actual JSON payload counts as the manifest.
    if (!(res.headers.get('content-type') || '').includes('json')) return [];
    specs = readCarManifest(await res.json());
  } catch (e) {
    console.warn('[cars] cookies manifest unavailable', e);
    return [];
  }
  if (!specs.length) return [];
  // pool order first (index i = COOKIE_SPOTS[i].mi), then whatever else the manifest carries
  const byId = new Map(specs.map((s) => [s.id, s] as const));
  const picks: CookieCarSpec[] = [];
  for (const id of COOKIE_POOL) {
    const s = byId.get(id);
    if (s) { picks.push(s); byId.delete(id); }
  }
  for (const s of byId.values()) {
    if (picks.length >= max) break;
    picks.push(s);
  }
  const chosen = picks.slice(0, max);
  const models = await loadCarModels(chosen.map((s) => cookieUrl(s.file, s.v)));
  return models.slice(0, max).map((m) => fitCarLength(m));
}

/**
 * Spread the converted wrecks through the crush-car layout. Each spot names its own model (the 5th
 * element of a CarSpot, `mi`), and the model list is COOKIE_POOL order, so the line-up is a fixed,
 * readable map: one wreck per spot, up to COOKIE_POOL.length of them. A partial pack degrades to
 * fewer wrecks, never to duplicates. Returns the added wrecks, or [] when the pack is unavailable.
 */
export async function addCookieCars(cars: Cars, layout: CarSpot[], maxModels = COOKIE_POOL.length): Promise<CrushCar[]> {
  if (!cars || !layout.length) return [];
  const models = await loadCookieCarModels(maxModels);
  if (!models.length) return [];
  const spots = layout.slice(0, Math.min(layout.length, maxModels));
  console.log('[cars] cookies pack:', models.length, 'model(s) ->', spots.length, 'wreck(s)',
    COOKIE_POOL.slice(0, models.length).join(','));
  return cars.register(spots, models);
}
