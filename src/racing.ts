/**
 * src/racing.ts — Monster Jam style two-lane bracket RACE mode.
 *
 * WHAT IT IS
 *   Two physical `createTruck()` trucks on a two-lane course cut from the track's own
 *   `racing.json` (the player on lane 0, a computer-driven opponent on lane 1). A Monster Jam
 *   start (the existing 3-2-1 lights, both trucks held on the line), a finish line with a lane
 *   progress gate, and an 8-truck single-elimination bracket (QUARTERFINALS / SEMIFINALS /
 *   FINAL) whose other heats are simulated from each truck's rating against the player's own
 *   measured pace. The bracket lives in localStorage and survives a reload.
 *
 * WHAT OWNS WHAT
 *   - `raceHud.ts` owns every pixel (racing HUD, start tree, banners, bracket overlay).
 *   - `aiDriver.ts` owns the computer driver (pure pursuit + curvature throttle + stuck
 *     recovery) and the lane polyline maths.
 *   - This file owns the RULES: the layout, the grid, the clock, the finish plane, the bracket,
 *     persistence and the per-step integration with main.ts's fixed-step loop.
 *
 * MAIN.TS INTEGRATION (3 calls)
 *   race.preStep(dt)   — inside the fixed step, BEFORE ctx.jolt.Step(): drives the AI truck.
 *   race.postStep(dt)  — inside afterStep(), AFTER the step: clock, progress, finish, HUD.
 *   race.syncVisual(a) — once per rendered frame, after the player's interpolated transform.
 *
 * PHYSICS: both trucks are stepped by the SAME `ctx.jolt.Step(dt, 1)` call, so they share one
 * fixed-step loop and one another's collisions. The AI truck is built lazily (first race) and
 * parked out of the world when racing is not active, so freestyle/practice is exactly the
 * single-truck path it always was.
 */
import * as THREE from 'three';
import { PhysicsCtx } from './physics';
import { Materials } from './assets';
import { TrackDef, trackUrl, selectTrack } from './tracks';
import {
  createTruck, Truck, TruckTelemetry, TRUCK, readBodyTransform, latchPrevTransform, applyInterpolatedTransform,
  SPAWN_RIDE_DROP, uprightSpawnPose, truckUpY, upYOfQuat, footprintGroundY, UprightPose,
} from './truck';
import { Game } from './game';
import { createRolloverAssist, RolloverAssistInstance, RolloverAssistState } from './rolloverAssist';
import { AiDriver, AiTuning, AI_TUNING, Path2, buildPath, unrollPath, pointAt, projectOnPath, wrapPi, ratingPace } from './aiDriver';
import { createRaceHud, RaceHudApi, BracketView, RaceHudView, BracketTruckView } from './raceHud';
import { netRaceLane, netHeatLabel } from './netplay';
import { createRaceGuidance, RaceGuidanceApi, GuidancePlane } from './raceGuidance';
import {
  TruckDef, loadTruckCatalog, FALLBACK_TRUCKS, getSelectedTruckId, skinTargets,
  applyTruckSkin, loadTruckBodyInstance, disposeTruckBody, enginePlacementOf,
} from './trucks';
import { tryHeroBody, applyTruckBodyTo } from './heroModel';

// ------------------------------------------------------------------- constants ---

/** Persistence key for the bracket (bump the version to invalidate). */
export const BRACKET_KEY = 'mj-race-bracket-v1';
/** Laps' worth of the lane the truck must have covered before the finish plane counts. */
export const FINISH_PROGRESS_MIN = 0.90;
/** Longest a heat may run before both unfinished trucks are called DNF (s of race clock). */
export const HEAT_TIMEOUT = 150;
/** Grace (s of race clock) after the FIRST truck finishes: the other one is then called DNF.
 *  Without it a player who is stuck on a ramp sits in a heat that cannot end for 150 s. */
export const HEAT_GRACE = 25;
/** How long the FINISH banner stays up before the bracket overlay opens (s of sim time). */
export const FINISH_HOLD = 2.6;
/**
 * How far (m) SHORT of its own finish line a re-spotted AI is put back on its lane.
 *
 * `runners[1].s` SATURATES at `lane.length` as soon as the truck is past the end of its lane, and
 * both re-spot branches in `aiSafety()` teleport to `pointAt(lane.path, s)` — so a truck that has
 * run past its finish line is dropped EXACTLY ON the lane's finish point (`laneFinish()`). That is
 * the one place on the course where its time can no longer be earned: the finish test is a
 * CROSSING of the plane, and a truck placed on it never crosses it again. Measured on
 * houston-26-fall-racing: the lane's last waypoint is (36, 7.73), and a truck re-spotted there sat
 * on the line with `aiTime` null for the rest of the heat. Pull the re-spot back by this much so
 * it comes back ON its lane a truck-length before the line and drives over it like any other lap.
 */
export const AI_RESPOT_BEHIND_LINE = 4.0;
/** Grid: how far (m) the trucks are wound back from the start line. */
const GRID_SETBACK = 0.0;
/** How flat the dirt under a truck has to be for a grid slot to be usable (m of relief).
 *  0.35 m across the 4.7 x 3.8 m tyre envelope is 4 deg of tilt: upY 0.998, a truck that stands
 *  perfectly well on its wheels. The arena banks that break a start are 1.26-1.73 m. */
const GRID_FLAT_RELIEF = 0.35;
/** How far (m) along its own lane the grid searches for that flat spot. */
const GRID_FLAT_SEARCH_M = 20;
/** THE UPRIGHT FLOOR ON A SLOPE GRID (up-axis . world +Y). 0.75 is 41 deg of tilt: a truck sitting
 *  squarely on its wheels on a 20-25 deg bank reads 0.87-0.90, and one that has gone onto its side
 *  or its lid reads 0.00 to -1.00. It is a FLOOR FOR "ON ITS WHEELS", not a flatness test: a grid
 *  that is authored ON a bank (glendale-wf-racing: the 12.9 m east hill, 1.70 m of tyre-envelope
 *  relief under the grid, 0.874 / 0.861 at lights-out) cannot pass a flatness test and must not be
 *  asked to - see `gridSlot()` and `Race.gridSlope`. */
const UPRIGHT_SLOPE_MIN = 0.75;
/** Speed (m/s) the bracket's nominal pace assumes on this track, for simulation. */
const NOMINAL_SPEED = 12.5;
/**
 * AI top speed (m/s) before its rating / rubber band.
 *
 * IT WAS 15.0 — 33.6 mph — AND THAT WAS THE SINGLE BIGGEST REASON THE AI FELT BAD. The truck it
 * drives reaches 28.9 m/s (64.7 mph) on flat dirt in six seconds (measured: full throttle from
 * rest on Houston 26 Fall's 75 m straight, auto box, 0-6.4 m/s in 1 s, 6.4-12.0 in the next,
 * 12.0-16.6, 16.6-21.7, 21.7-26.4, 26.4-28.9, still creeping) and the player's truck is not capped
 * at all, so on any lane with a straight the old AI simply drove away from the start line at half
 * the speed the player could reach: measured against the lane's own theoretical best lap it was
 * 117-234 % of it, and more than half of that gap was the cap, not the driving (allegiant 18.95 s
 * against its own plan's 18.25 s but a 16.19 s theory). 26.0 m/s is 87 % of what the truck really
 * does, so the top rating (1.14) asks for 29.6 m/s — right at the truck's own limit — while the
 * floor rating (0.80) asks for 20.8 m/s, which still needs a clean launch to live with.
 */
const AI_BASE_SPEED = 26.0;
/** Rubber band: ±fraction of top speed per 10 m of gap, and its clamp. */
const BAND_PER_10M = 0.055;
const BAND_MIN = 0.93;
const BAND_MAX = 1.07;
/** The AI is re-spotted upright on its lane after this long inverted (s). */
const AI_RESpotAfter = 2.4;

// ------------------------------------------------------ THE START LIGHTS (real rules) ---
/**
 * THE START IS A TRAFFIC LIGHT, NOT A COUNTDOWN. There is no 3-2-1 anywhere in Monster Jam: Feld
 * Entertainment's Senior Manager of Lighting Operations, on the record —
 *
 *   "The first yellow light tells the drivers to start their engines, and a second yellow tells
 *    them they've reached the starting line ... Then, a green light signals the start of the race."
 *   (USITT / Visual Productions, the CueCore3 system Feld installed for Monster Jam)
 *
 * and Monster Jam's own event feeds name the same states at a dozen events, plus two more:
 *
 *   red    — "none of our drivers would be able to fire their engines"
 *   yellow — "fire your engines and head to the starting line"
 *   staged — "those two yellow lights, that means they're staged"
 *   green  — "we got the green light"
 *   purple / blank — re-stage
 *
 * So the tree here is HOLD (red, engines won't fire) -> FIRE (one yellow, start it up) ->
 * STAGED (two yellow, on the line) -> GREEN. One lamp at a time: a real tree shows a STATE, not a
 * count of how many bulbs are lit. docs/MONSTER-JAM-RACING-RULES.md §1.
 *
 * THE BUDGET: `hold + fire + staged` MUST stay under 4.0 s. `__RACE.finishForTest()` burns the
 * lights itself by stepping 420 physics steps (7.0 s at 60 Hz) while `phase === 'grid'` — a longer
 * sequence would time out there and report a lap that never started. 0.8 + 0.6 + 1.0 = 2.4 s.
 */
const LIGHT_HOLD_S = 0.8;
const LIGHT_FIRE_S = 0.6;
/** The 'staged' hold: how long both trucks sit on the line before the green. */
const LIGHT_STAGED_MIN_S = 0.5;
const LIGHT_STAGED_MAX_S = 1.5;
/**
 * RED LIGHT = DISQUALIFICATION, not a time penalty. Monster Jam publishes it in its own glossary:
 * "RED LIGHT: Leave the starting line before the light turns green, resulting in disqualification."
 * (monsterjam.com/monster-jam-lingo). The famous case is the 2019 World Finals final, where the
 * truck "rolled back slightly on the staging beam and was given a red-light".
 *
 * THE TRAP THIS THRESHOLD IS SIZED AGAINST: the trucks SETTLE onto their springs during the
 * lights. On a slope grid the docs measure 0.81-0.86 m of settle from the spawn pose in the first
 * 1.2 s, and then 0.013 m of drift over the rest of the countdown. So the baseline is taken from
 * the truck's own standing position during 'staged' (see `stagedBaseS`), never from the spawn pose,
 * and the trigger is 0.35 m of travel AFTER that — 0.37 s of a 5.2 m/s2 launch, which is a
 * deliberate jump of the start and not a twitch.
 */
const RED_LIGHT_TRAVEL_M = 0.35;
/** Below this speed (m/s) along the lane the truck is standing still, so the foul baseline re-bases. */
const STAGED_STILL_V = 1.2;

/** A truck's reaction time: the first frame after green where its `s` passes this (m). Reaction
 *  time = seconds from the green light to the first forward motion. That is the drag-racing
 *  definition and the only measurable one here; Monster Jam publishes none (the game SHOWS it and
 *  never judges it — the real clock starts at green and the RT is already inside the elapsed time). */
const REACT_EPS_M = 0.05;

/**
 * THE AI'S OWN REACTION TIME, so a red light is the player's own choice and not a free win.
 * `aiHoldS = clamp(AI_REACT_BASE + (1 - rating) * AI_REACT_SPREAD, 0.05, 0.45)` from the opponent's
 * bracket rating: a 1.14-rated truck leaves in ~0.14 s, a 0.88-rated one in ~0.21 s. Both sit
 * inside the plausible band for a human in a 12,000 lb truck on a foot brake (0.05-0.45 s, centre
 * 0.15-0.30) — [EST]: Monster Jam publishes no reaction time anywhere.
 *
 * THE AI NEVER RED-LIGHTS, deliberately: the real dominant foul is a truck rolling out of the
 * staging beam, not a human twitch, and an AI that randomly fouls out is an unfair free win.
 */
const AI_REACT_BASE = 0.18;
const AI_REACT_SPREAD = 0.30;

// ------------------------------------------------------ PENALTIES (5 seconds each) ---
/** THE MISSED-OBSTACLE PENALTY. Monster Jam's own rule book, quoted on its own broadcast feed:
 *  "in our rule book, those BKT tires have to go up those ramps into those two white lines ... he
 *  goes outside of the perimeter. Assess a 5-second penalty." FIVE seconds, per obstacle, per lap;
 *  it STACKS; it is added to the time AT THE FINISH; it is never a re-run and never a DQ.
 *  (The 1 s and +2 s penalties belong to the NR/CTPA and Bigfoot/Trigger King RADIO-CONTROL
 *  rulebooks and are deliberately not used here.) */
const RAMP_PENALTY_S = 5;
/**
 * THE OUT-OF-LANE PENALTY: 5 s, once per excursion ("Five-second penalty will be assessed on El
 * Toro Loco for getting out of the race lane"). This is the "driving around an obstacle" case the
 * game can actually judge — there is no turnpod prop in any of the 15 racing.json files.
 *
 * THE THRESHOLD IS `lane.width/2 + 2.0 m` ON A STRAIGHT (5.0 m on a 6 m lane), NOT `width/2`: the
 * shipped AI's measured deviation floor is 2.3-3.7 m (it accumulates inside corners at the plan's
 * own corner speed), so `width/2` would penalise the AI on every lap of every track. The 2 m
 * margin is [EST] and the number it has to satisfy is 0 fires on the 15-layout audit.
 *
 * ...AND IN A CORNER IT IS `halfWidth + 2.0 + SWING(R)` — see `buildTurnAllowance()` below. A
 * racing line is not the lane centreline: you run wide at the exit and you cut the apex on the
 * inside, and the tighter the corner the more of the lane you have to borrow outside it. One
 * constant therefore penalised a completely normal corner line, which is the user's report
 * ("you kinda have to go wide on them, or sometimes you can cut them a little short"). The
 * straight is unchanged.
 */
const OUT_OF_LANE_MARGIN_M = 2.0;
/** A penalty needs this long outside (s): a wheel over the line on a corner exit is not an offence. */
const OUT_OF_LANE_MIN_S = 0.5;
/** ...and the latch resets only after this long back inside (s). */
const OUT_OF_LANE_RESET_S = 1.0;
/**
 * Sampling of the precomputed turn allowance along the lane (m). The judge indexes this table by
 * `r.s` — a Float32Array read, no curvature maths and no allocation per step.
 */
const TURN_ALLOW_DS = 0.5;
/**
 * THE STEERING LOCK THE SWING IS DERIVED FROM, in metres: `wheelbase / tan(frontSteer)` =
 * 3.048 / tan(0.52) = 5.32 m. Everything in the swing comes from the truck's own geometry — there
 * is no tuned number in it. A bigger lock (smaller radius) buys LESS corner room, a longer truck
 * MORE, and that is the correct direction for both.
 */
const TURN_LOCK_RADIUS_M = TRUCK.wheelbase / Math.tan(TRUCK.frontSteer);

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const smoothstep01 = (x: number, lo: number, hi: number): number => {
  if (!(x > lo)) return 0;
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------- AI air assist ---
/**
 * THE AI'S AIR / ATTITUDE ASSIST — the same carry the HUMAN gets, on the AI truck.
 *
 * WHY IT EXISTS. The player's truck has had an air-pitch control (`applyAirPitch`) and the
 * rollover carry (`rolloverAssistStep`) since the start: `src/main.ts` hands it a body torque
 * about its own X axis so throttle lifts the nose and brake drops it, and `src/rolloverAssist.ts`
 * carries a roll that is already going over. NOTHING did that for the AI truck — `preStep` only
 * ever produced pedals (`forward/right/brake/handbrake`) and `applyAirPitch` is called on the
 * player's truck alone. On a stadium lap that does not matter (there is no air). On the 2026
 * arena ovals it is the whole race: the ramps are table-top slabs whose crests drop 0.5-1.0 m/m,
 * the front axle leaves the crest first and the rear axle's last push pitches the nose DOWN, so
 * an AI that cannot use the air lands nose-first on a descending face, endos and ends on its
 * lid — measured BEFORE this assist: upY -1.000 at the landing, and 1-8 re-spots per heat
 * (Nashville 8). A driver with a throttle does not do that: they stay on the gas, hold the nose
 * up, land rear-wheels-first and drive out. This is that.
 *
 * WHAT IT DOES, while the AI truck has NO wheel contact and is genuinely off the dirt:
 *   1. PITCH TO A LANDING ATTITUDE. It predicts where the truck will come down (three fixed
 *      point iterations of the ballistic fall onto `groundY`, so a ramp face or a bank is in the
 *      prediction, not just the ground under the truck), measures the SLOPE of the dirt there
 *      along the direction of travel, and asks for `slope * slopeGain + noseUpBias` of nose-up
 *      pitch, clamped: `minPitch` never lets the nose go below level, `maxPitch` stops it
 *      pointing at the sky. A PD loop on the pitch angle and the pitch RATE (the same quantity
 *      `applyAirPitch` drives: the spin about the body's own X axis) turns that into a torque in
 *      N·m using the chassis pitch inertia main.ts's AIR_PITCH_TORQUE is sized on.
 *   2. DAMP THE ROLL RATE. A pure damper about the body's forward axis (torque opposing the roll
 *      rate), so a truck that leaves a crest with a lean lands on four wheels instead of on a
 *      corner. It can only ever take energy out of the roll — it can never start one.
 *
 * WHAT IT IS NOT. It never touches a truck with a wheel on the ground (`pose.grounded`), it is
 * faded in over `armT` seconds so a bump-hop is not a jump, and it needs `minHeight` metres of
 * air under the chassis. It is a torque, not a teleport: the pedals, the engine, the grip and
 * the colliders are the AI truck's own, exactly as before. Nothing here is available to the
 * player's truck (main.ts keeps its own, human-driven version).
 */
export const AI_AIR_ASSIST = {
  enabled: true,
  /** s of continuous air before the assist starts (a wheel hop off a rut is not a jump). */
  armT: 0.08,
  /**
   * m the chassis origin must be above the dirt under it (TRUCK.originHeight is 1.39 m on its
   * wheels, ~0.95 m lying on its flank): a truck dragging itself along the dirt is never "in
   * the air", whatever its wheel rays say.
   */
  minHeight: 1.0,
  /**
   * Body up-axis y the assist stands down below: a truck that has ALREADY gone over is the
   * rollover carry's business (for the AI, the respot's), not this — nothing here may pick a
   * crashed truck up off its side. 0.5 was too strict: a truck standing on its tail with its
   * nose 75 deg up (upY 0.26) is NOT over — it is a wheelie the air control can still drop back
   * onto four wheels, and blocking it there is what let Albuquerque's centre mound put the AI on
   * its back. Below ~81 deg of tilt (upY 0.15) it is a flip and this stands down.
   */
  minUpY: 0.15,
  /** s the assist takes to fade in after arming. */
  fadeT: 0.12,
  /**
   * rad/s of nose-up pitch rate the loop may ask for. The player's own air control is capped at
   * AIR_PITCH_RATE_CAP 4.0 rad/s; the AI only ever needs to hold an attitude, not flip.
   */
  rateCap: 3.0,
  /** rad/s² of nose-up pitch acceleration per rad of attitude error, and per rad/s of rate. */
  pitchKp: 16.0,
  pitchKd: 6.0,
  /** rad/s² ceiling on that acceleration. */
  pitchAccelMax: 7.0,
  /** kg·m² — chassis pitch inertia (the figure main.ts's AIR_PITCH_TORQUE 22 kN·m is sized on). */
  pitchInertia: 6100,
  /** rad of nose-up bias over the landing slope: land rear-wheels-first, never nose-first. */
  noseUpBias: 0.15,
  /** fraction of the landing slope's pitch the nose is asked to follow (1 = pinned to the face). */
  slopeGain: 0.5,
  /** rad — the nose is never asked below this (level), nor above this (0.55 rad = 31 deg). */
  minPitch: -0.02,
  maxPitch: 0.55,
  /** m either side of the predicted touchdown the landing slope is measured over. */
  slopeSpan: 1.6,
  /**
   * ROLL: level the truck laterally and kill the roll rate. `rollKp` rad/s² of roll acceleration
   * per rad of roll angle, `rollKd` per rad/s of roll rate, `rollAccelMax` the ceiling. Measured
   * before it: a pure roll-rate damper still let the AI land at 55-60 deg of tilt off
   * Albuquerque's west mound (upY 0.49) and go over. A truck landing on a corner goes over; one
   * landing flat on four wheels does not.
   */
  rollKp: 16.0,
  rollKd: 7.0,
  rollAccelMax: 8.0,
  /** kg·m² — chassis roll inertia about its own forward axis (3.8 m wide, 1.4 m CG height). */
  rollInertia: 5200,
};

/** One step's worth of what the AI air assist did (probes read this). */
export interface AiAirInfo {
  /** True on a step where a torque actually went to Jolt. */
  active: boolean;
  /** s of continuous air. */
  airT: number;
  /** m the chassis origin is above the dirt under it. */
  height: number;
  /** rad, + = nose up, and its rate (rad/s). */
  pitch: number;
  pitchRate: number;
  /** rad the nose was asked for (the landing attitude) and the slope it was built from. */
  target: number;
  slope: number;
  /** N·m handed to Jolt about the body's lateral axis (pitch) and its forward axis (roll). */
  pitchTorque: number;
  rollTorque: number;
  /** s until touchdown, and how high the dirt it lands on is. */
  timeToLand: number;
  landY: number;
  /** How many steps the assist has fired since the last reset. */
  steps: number;
}

/** Live state of the AI air assist (module-scope, like rolloverAssist's `S`). */
const A = {
  airT: 0,
  fade: 0,
  pitch: 0,
  pitchRate: 0,
  target: 0,
  slope: 0,
  pitchTorque: 0,
  rollTorque: 0,
  height: 0,
  timeToLand: 0,
  landY: 0,
  active: false,
  steps: 0,
};

/** Zero every clock (a heat start, a re-spot, the probes between scenarios). */
export function resetAiAirAssist(): void {
  A.airT = 0;
  A.fade = 0;
  A.pitch = 0;
  A.pitchRate = 0;
  A.target = 0;
  A.slope = 0;
  A.pitchTorque = 0;
  A.rollTorque = 0;
  A.height = 0;
  A.timeToLand = 0;
  A.landY = 0;
  A.active = false;
  A.steps = 0;
}

/** What the assist is doing right now (a copy — safe to JSON it). */
export function aiAirAssistInfo(): AiAirInfo {
  return {
    active: A.active, airT: A.airT, height: A.height, pitch: A.pitch, pitchRate: A.pitchRate,
    target: A.target, slope: A.slope, pitchTorque: A.pitchTorque, rollTorque: A.rollTorque,
    timeToLand: A.timeToLand, landY: A.landY, steps: A.steps,
  };
}

/** Reused Jolt Vec3 (one WASM object for the whole session, like main.ts's air-pitch torque). */
let aiTorqueVec: any = null;

/**
 * One fixed step of the AI's air/attitude assist. Call it from `preStep`, right after
 * `ai.drive(...)` — the same place main.ts calls `applyAirPitch` for the player.
 *
 * @param dt      fixed step (s)
 * @param body    the AI truck's Jolt body (read + torque only)
 * @param grounded true when ANY wheel is in contact (the assist then does nothing at all)
 * @param groundY dirt height under a world x/z
 * @param Jolt    the Jolt module, for the reused Vec3
 */
export function aiAirAssistStep(
  dt: number,
  body: any,
  grounded: boolean,
  groundY: ((x: number, z: number) => number) | null,
  Jolt: any,
): void {
  A.active = false;
  A.pitchTorque = 0;
  A.rollTorque = 0;
  if (!AI_AIR_ASSIST.enabled || !(dt > 0) || !body || !Jolt || grounded) {
    // on the ground (or no body): the clock restarts, nothing else is touched
    A.airT = 0;
    A.fade = 0;
    return;
  }

  // ---- body frame, straight off the Jolt rotation (no allocations, no Three objects) ----
  const bq = body.GetRotation();
  const qx = bq.GetX(), qy = bq.GetY(), qz = bq.GetZ(), qw = bq.GetW();
  // the truck's own axes in world space (local +Z is the nose, +X the right flank, +Y up)
  const fx = 2 * (qx * qz + qw * qy);
  const fy = 2 * (qy * qz - qw * qx);
  const fz = 1 - 2 * (qx * qx + qy * qy);
  const xx = 1 - 2 * (qy * qy + qz * qz);
  const xy = 2 * (qx * qy + qw * qz);
  const xz = 2 * (qx * qz - qw * qy);
  const fLen = Math.hypot(fx, fy, fz);
  const xLen = Math.hypot(xx, xy, xz);
  if (!(fLen > 1e-6) || !(xLen > 1e-6)) return;      // a degenerate rotation: touch nothing
  const nfx = fx / fLen, nfy = fy / fLen, nfz = fz / fLen;
  const nxx = xx / xLen, nxy = xy / xLen, nxz = xz / xLen;

  const bp = body.GetPosition();
  const px = bp.GetX(), py = bp.GetY(), pz = bp.GetZ();
  const ground = groundY ? groundY(px, pz) : 0;
  A.height = py - ground;

  const lv = body.GetLinearVelocity();
  const vx = lv.GetX(), vy = lv.GetY(), vz = lv.GetZ();
  const av = body.GetAngularVelocity();
  const wx = av.GetX(), wy = av.GetY(), wz = av.GetZ();
  // nose-up pitch rate: a positive spin about the body's +X axis pushes the nose DOWN
  // (right-handed rotation about +X takes +Z towards -Y), so nose-up is -(w . X)
  A.pitchRate = -(wx * nxx + wy * nxy + wz * nxz);
  // pitch angle of the nose off the horizon (rad, + = nose up)
  A.pitch = Math.atan2(nfy, Math.hypot(nfx, nfz));

  // ---- is this actually a jump? (a wheel hop or a scrape is not) ----
  const upY = 1 - 2 * (qx * qx + qz * qz);
  if (A.height < AI_AIR_ASSIST.minHeight || upY < AI_AIR_ASSIST.minUpY) {
    A.airT = 0;
    A.fade = 0;
    return;
  }
  A.airT += dt;
  if (A.airT < AI_AIR_ASSIST.armT) return;
  A.fade = clamp(A.fade + dt / Math.max(1e-3, AI_AIR_ASSIST.fadeT), 0, 1);
  const fade = smoothstep01(A.fade, 0, 1);

  // ---- where will it come down, and what does the dirt there lean like? ----
  // Three fixed-point passes of the ballistic fall onto the ACTUAL dirt: the first guess is
  // this instant's ground, the next two walk the touchdown point out along the velocity and
  // re-solve, so a truck dropping onto a ramp face or a bank predicts that face.
  const G = 9.81;
  let tf = 0.35;
  let lx = px, lz = pz, ly = ground;
  for (let i = 0; i < 3; i++) {
    lx = px + vx * tf;
    lz = pz + vz * tf;
    ly = groundY ? groundY(lx, lz) : 0;
    const drop = py - ly;
    tf = clamp((vy + Math.sqrt(Math.max(0, vy * vy + 2 * G * Math.max(0, drop)))) / G, 0.05, 2.5);
  }
  A.timeToLand = tf;
  A.landY = ly;
  const vh = Math.hypot(vx, vz);
  let slope = 0;
  if (groundY && vh > 0.6) {
    const ux = vx / vh, uz = vz / vh;
    const d = AI_AIR_ASSIST.slopeSpan;
    const h1 = groundY(lx - ux * d, lz - uz * d);
    const h2 = groundY(lx + ux * d, lz + uz * d);
    slope = (h2 - h1) / (2 * d);
  }
  A.slope = slope;
  // the attitude to land on: follow the face a little, but never point the nose at the dirt
  const want = clamp(Math.atan(slope) * AI_AIR_ASSIST.slopeGain + AI_AIR_ASSIST.noseUpBias,
    AI_AIR_ASSIST.minPitch, AI_AIR_ASSIST.maxPitch);
  A.target = want;

  // ---- pitch: a PD loop on the attitude, in N·m ----
  const err = want - A.pitch;
  let accel = AI_AIR_ASSIST.pitchKp * err - AI_AIR_ASSIST.pitchKd * A.pitchRate;
  accel = clamp(accel, -AI_AIR_ASSIST.pitchAccelMax, AI_AIR_ASSIST.pitchAccelMax);
  // ...and never ask for a rate beyond rateCap: fade the command out as the rate arrives
  const noseUp = A.pitchRate;
  if (accel > 0) {
    const headroom = clamp(1 - noseUp / AI_AIR_ASSIST.rateCap, 0, 1);
    accel *= headroom;
  } else {
    const headroom = clamp(1 + noseUp / AI_AIR_ASSIST.rateCap, 0, 1);
    accel *= headroom;
  }
  // a positive accel is nose-UP, which is a NEGATIVE torque about the body's +X axis
  const tauPitch = -AI_AIR_ASSIST.pitchInertia * accel * fade;

  // ---- roll: level the truck laterally and kill the roll rate (a PD about the nose axis) ----
  const rollRate = wx * nfx + wy * nfy + wz * nfz;
  // the body's up axis in world space
  const bux = 2 * (qx * qy - qw * qz);
  const buy = 1 - 2 * (qx * qx + qz * qz);
  const buz = 2 * (qy * qz + qw * qx);
  // world-up projected perpendicular to the nose: the "wings level" reference for this attitude
  let lxr = -nfx * nfy, lyr = 1 - nfy * nfy, lzr = -nfz * nfy;
  const lrLen = Math.hypot(lxr, lyr, lzr);
  let tauRoll = 0;
  if (lrLen > 0.3) {
    lxr /= lrLen; lyr /= lrLen; lzr /= lrLen;
    // signed bank about the nose: sin = (F x L) . U, cos = L . U
    const sx = nfy * lzr - nfz * lyr;
    const sy = nfz * lxr - nfx * lzr;
    const sz = nfx * lyr - nfy * lxr;
    const roll = Math.atan2(sx * bux + sy * buy + sz * buz, lxr * bux + lyr * buy + lzr * buz);
    let rollAccel = -(AI_AIR_ASSIST.rollKp * roll + AI_AIR_ASSIST.rollKd * rollRate);
    rollAccel = clamp(rollAccel, -AI_AIR_ASSIST.rollAccelMax, AI_AIR_ASSIST.rollAccelMax);
    tauRoll = AI_AIR_ASSIST.rollInertia * rollAccel * fade;
  }

  // ---- hand it to Jolt (one reused Vec3, the same shape as main.ts's air pitch) ----
  const hasTorque = typeof body.AddTorque === 'function';
  const hasImpulse = typeof body.AddAngularImpulse === 'function';
  if (!hasTorque && !hasImpulse) return;
  if (!aiTorqueVec) aiTorqueVec = new Jolt.Vec3(0, 0, 0);
  const ax = nxx * tauPitch + nfx * tauRoll;
  const ay = nxy * tauPitch + nfy * tauRoll;
  const az = nxz * tauPitch + nfz * tauRoll;
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)) return;
  if (hasTorque) {
    aiTorqueVec.Set(ax, ay, az);
    body.AddTorque(aiTorqueVec);
  } else {
    aiTorqueVec.Set(ax * dt, ay * dt, az * dt);
    body.AddAngularImpulse(aiTorqueVec);
  }
  A.active = true;
  A.steps++;
  A.pitchTorque = tauPitch;
  A.rollTorque = tauRoll;
}

// ------------------------------------------------------------ AI rollover carry ---
/**
 * THE AI'S ROLLOVER CARRY — `src/rolloverAssist.ts`'s carry, on the AI truck.
 *
 * WHY IT EXISTS. `main.ts` calls `rolloverAssistStep(...)` for the PLAYER'S truck and there was
 * nothing of the kind on the AI: the module kept its whole phase machine in one module-scope
 * object, so it could only ever be driven for one body. `rolloverAssist.ts` is now an instance
 * factory (`createRolloverAssist()`) whose module-level exports are its default PLAYER instance —
 * same code, same numbers, main.ts untouched — and this is a SECOND instance, with the same
 * ROLLOVER_ASSIST tunables, driven from `Race.preStep` next to the air assist. It is the same
 * carry a human gets, with the same torque budget: nothing here adds grip, torque or a teleport.
 *
 * WHAT IT DOES FOR THE AI: a truck that trips on landing and rolls over IS NOT SAVED BY PEDALS —
 * the air assist only acts with no wheel contact, and once a wheel is down the driver's script
 * holds full throttle (which, by design, stands the carry down: see ROLLOVER_ASSIST.inputThresh
 * — a truck being rocked back onto its wheels by its driver is the driver's truck). So the AI
 * driver LIFTS when its truck is going over (aiDriver.ts `tumbleUpY`), and this carry finishes
 * the roll onto four wheels instead of leaving the truck on its lid waiting for the 2.4 s re-spot.
 */
const aiRollover: RolloverAssistInstance = createRolloverAssist();

/** Zero the AI's carry clocks (a heat start, a re-spot; the probes between scenarios). */
export function resetAiRollover(): void {
  aiRollover.reset();
}

/** What the AI's rollover carry is doing right now (a copy — safe to JSON it). */
export function aiRolloverInfo(): RolloverAssistState {
  return aiRollover.state();
}

/** The AI carry's tunables (the shared ROLLOVER_ASSIST object, live-readable). */
export function aiRolloverTunables(): typeof aiRollover.tunables {
  return aiRollover.tunables;
}

// ---------------------------------------------------------------- layout types ---

/**
 * THE AI'S OWN POSE, one read per fixed step (`poseOf`): position, heading, signed speed along the
 * heading, the body up-axis and — separately — the body's ROLL and PITCH. Roll is what the driver's
 * lean guard reads: upY is the cosine of the TOTAL tilt, so a truck climbing a 0.6 grade reads
 * upY 0.82 with no lean at all. Structurally an `AiPose` (aiDriver.ts), so it goes straight into
 * `AiDriver.update()`.
 */
export interface AiPoseSnap {
  x: number;
  z: number;
  yaw: number;
  speed: number;
  upY: number;
  roll: number;
  pitch: number;
  grounded: boolean;
}

export interface RaceLine { a: [number, number]; b: [number, number]; headingDeg: number; width: number; }

/**
 * ONE MANDATORY OBSTACLE of a lane: a ramp the lane's own racing line climbs, in the arc length
 * `s` the runtime already projects a truck onto (metres along ONE lap, from the lane start).
 *
 * WHY THIS EXISTS. Monster Jam's best-attested racing rule is that the BKT tyres have to go up the
 * ramp and into the two white lines: "if the drivers do not make it between those white lines with
 * both of their front tires, then they will receive a 5-second penalty" (Monster Jam's own feed,
 * Syracuse Oct 2026; the same sentence at a dozen events, docs/MONSTER-JAM-RACING-RULES.md §2).
 * It is FIVE SECONDS, it STACKS ("you could be assessed 10 seconds worth of penalties"), it is
 * added to the time AT THE FINISH, and it is never a re-run or a disqualification.
 *
 * `halfWidthM` is the half-width of the JUDGED face — the pair of painted lines. The real spacing
 * is not published, so the paint is modelled as the lane-wide face the lane itself declares
 * (`width / 2`, 3.0 m on 14 of the 15 layouts) and the judge requires BOTH FRONT TYRES inside it:
 * `|lat| + TRUCK.track/2 <= halfWidthM`. [EST, derived from the CONFIRMED rule]
 *
 * Written by `tools/build_race_lanes.py` (`lane_jump_rules`) from the lane's own terrain: the
 * 0.30 m/0.25 m walk the `verify.laneJumps` block already uses, re-expressed in arc length.
 */
export interface RaceJumpDef {
  /** Arc length (m) where the run of dirt above the threshold starts / ends. Judged at `s1`. */
  s0: number;
  s1: number;
  /** Arc length of the apex, and its height (m) above the layout's modal floor. */
  apexS?: number;
  apexM?: number;
  /** Half-width (m) of the judged face the two white lines are painted on. */
  halfWidthM?: number;
  /** What the dirt itself measures at the apex (m) — for the record, not judged. */
  faceM?: number;
  runM?: number;
  from?: [number, number];
  to?: [number, number];
  apexAt?: [number, number];
}

export interface RaceLaneDef {
  index: number;
  waypoints: Array<[number, number]>;
  /** [x, z, headingDeg] — heading 0 = +Z, 90 = +X (the engine's yaw convention). */
  start: [number, number, number];
  finish: [number, number];
  /**
   * The lane's own drivable width (m) — `racing.json` `lanes[].width`, 6.0 on fourteen of the
   * fifteen layouts and 7.17 on world-finals-25. Carried through `sanitizeLayout()` because the
   * out-of-lane rule and the ramp-line judge both measure against it (see OUT_OF_LANE_MARGIN_M).
   */
  width?: number;
  /**
   * THE MANDATORY OBSTACLES: every ramp this lane crosses, in arc length. Empty / absent means the
   * lane crosses no ramp (a flat sprint) and the 5-second rule is inert there for free.
   */
  jumps?: RaceJumpDef[];
  /**
   * Whether the lane is a closed loop (its own last waypoint lands back on the first). Left
   * undefined the runtime guesses from the gap between the ends; an authored lane states it,
   * because a one-lap sprint whose finish line sits ~10 m from its start line on the same
   * straight would otherwise be mistaken for a loop and get a closing segment past the line.
   */
  closed?: boolean;
}

export interface RaceLayout {
  id: string;
  lanes: RaceLaneDef[];
  startLine: RaceLine;
  finishLine: RaceLine;
  lapLength: number;
  laps: number;
  source: string;
  method: string;
  /** True when the layout was derived here because racing.json was missing/unreadable. */
  derived?: boolean;
  /**
   * THE SLOPE-GRID OPT-IN (racing.json contract): `grid: { slope: true }` or `gridSlopeOk: true` at
   * the layout level. It says "the grid is AUTHORED on a slope, keep it there": `gridSlot()` then
   * never walks the slot forward hunting for flat dirt (a bank start is the course, e.g.
   * glendale-wf-racing's 12.9 m east hill) and `assertUpright()` tests that the trucks are ON
   * THEIR WHEELS on the slope (upY >= UPRIGHT_SLOPE_MIN) instead of flat. A layout without the flag
   * whose authored slot has no flat candidate within the search is ALSO kept with no shift (there
   * is nowhere to move it to) and is treated as a slope grid too — so the rule works on the
   * layouts that exist today, flag or no flag.
   */
  gridSlopeOk?: boolean;
  /**
   * OPTIONAL PER-TRACK AI TUNING (racing.json `ai`): a multiplier on the rating-scaled lateral
   * budget the AI plans its corner speeds with (`cornerGScale`) plus two of the driver's own
   * jump-budget fields, for a lane whose ramps are not the shape the shipped defaults were
   * measured on. Absent = the stock tuning. Every number here was measured on that track.
   *
   *   cornerGScale  Houston 26 Fall 0.52 (its 11.5 m west hairpin carries the level's rim whoop),
   *                 World Finals 25 0.85, Albuquerque 0.80, Nashville 0.90 and Fargo 0.90 (both a
   *                 11 m corner the truck cannot hold at the stock 0.66 g: Fargo ran 5.3 m wide
   *                 and climbed a 3.18 m prop, Nashville 4.7 m wide).
   *   crestG        the gentle-crest speed cap's margin (`AiTuning.crestG`).
   *   maxJump       the longest flight the jump plan will aim for (`AiTuning.maxJump`).
   *                 atlanta-2025 is the one lane that asks for both: 354 m with three 1.1-1.4 m
   *                 MOUNDS (not table-tops), and at the shipped 0.50 / 5 m the plan arrives at each
   *                 one at 7.7 m/s, the truck hits the toe, wheelies 55 deg up the face and crawls
   *                 over the top at 3 m/s: 30.9 s. At 0.8 / 10 m it carries speed over them: 29.1 s.
   */
  ai?: { cornerGScale?: number; crestG?: number; maxJump?: number };
}

/** A finish/checkpoint plane in the XZ plane: through (px,pz), travel normal (nx,nz). */
interface Plane {
  px: number; pz: number;
  nx: number; nz: number;
  tx: number; tz: number;
  half: number;
}

/** One lane's runtime: its race-long polyline, finish plane and start pose. */
interface LaneRun {
  def: RaceLaneDef;
  /** The full race distance: the lap polyline, laps unrolled. */
  path: Path2;
  length: number;
  lapLength: number;
  laps: number;
  /** The shared finish line (across both lanes), or the lane's own when there is no shared one. */
  finish: Plane;
  /** The same line built from THIS lane's finish point and its own direction of travel. */
  finishOwn: Plane;
  checkpoints: Array<{ plane: Plane; s: number }>;
  start: { x: number; z: number; headingDeg: number };
  /** Whether this lane closes on itself (decided in buildLaneRuns, reused by the guidance). */
  closed: boolean;
  /**
   * THE MANDATORY OBSTACLES, resolved: each ramp's far edge `s1` (per lap) and the half-width of
   * the judged face. `s1` is what the judge waits for; `halfWidthM` already has the lane's own
   * width/2 filled in when the jump did not state one.
   */
  jumps: Array<{ s0: number; s1: number; halfWidthM: number; apexM: number }>;
  /**
   * The lane's drivable half-width (m): `def.width / 2`, 3.0 by default. The out-of-lane rule and
   * the ramp-line judge are both measured against it.
   */
  halfWidthM: number;
  /**
   * THE OUT-OF-LANE ALLOWANCE ALONG THIS LANE, precomputed once in `buildLaneRuns()` (see
   * `buildTurnAllowance`): `allow[i]` is the lateral offset (m from the centreline) a legal line
   * may hold at `s = i * TURN_ALLOW_DS`. On a straight it is `halfWidthM + OUT_OF_LANE_MARGIN_M`
   * (the shipped 5.0 m); in a corner it grows by the turn swing and never shrinks below the
   * straight value. The judge reads ONE element per step — no curvature maths, no allocation.
   */
  turnAllow: Float32Array;
  /** The straight-line threshold this lane's table starts from (m), and its maximum (m). Probes. */
  turnAllowBase: number;
  turnAllowMax: number;
}

const num = (v: any, d = 0): number => (Number.isFinite(Number(v)) ? Number(v) : d);

function parsePoint(p: any): [number, number] | null {
  if (!p) return null;
  if (Array.isArray(p)) {
    const x = num(p[0], NaN), z = num(p[1], NaN);
    return Number.isFinite(x) && Number.isFinite(z) ? [x, z] : null;
  }
  const x = num(p.x, NaN), z = num(p.z, NaN);
  return Number.isFinite(x) && Number.isFinite(z) ? [x, z] : null;
}

function headingOf(from: [number, number], to: [number, number]): number {
  return (Math.atan2(to[0] - from[0], to[1] - from[1]) * 180) / Math.PI;
}

/** Build a plane across the track at `pt`, perpendicular to `(tx,tz)` (the direction of travel). */
function makePlane(pt: [number, number], tx: number, tz: number, half: number): Plane {
  const L = Math.hypot(tx, tz) || 1;
  const nx = tx / L, nz = tz / L;
  return { px: pt[0], pz: pt[1], nx, nz, tx: -nz, tz: nx, half: Math.max(2, half) };
}

/** Signed distance to the plane along the direction of travel. */
function sideOf(p: Plane, x: number, z: number): number {
  return (x - p.px) * p.nx + (z - p.pz) * p.nz;
}
/** Lateral coordinate along the plane's segment. */
function latOf(p: Plane, x: number, z: number): number {
  return (x - p.px) * p.tx + (z - p.pz) * p.tz;
}

/**
 * Did the segment prev -> curr cross the plane? Returns the crossing point (or null). The test
 * is direction-checked: the truck must come from the negative side and end on the positive one
 * (along the plane's travel normal), which is what makes a loop's finish line one-way.
 */
function crossPlane(
  p: Plane, px: number, pz: number, cx: number, cz: number, margin = 2.5,
): { x: number; z: number } | null {
  const s0 = sideOf(p, px, pz);
  const s1 = sideOf(p, cx, cz);
  if (!(s0 < 0 && s1 >= 0)) return null;
  const t = s0 === s1 ? 0 : -s0 / (s1 - s0);
  const x = px + (cx - px) * clamp(t, 0, 1);
  const z = pz + (cz - pz) * clamp(t, 0, 1);
  const lat = latOf(p, x, z);
  if (Math.abs(lat) > p.half + margin) return null;
  return { x, z };
}

// ------------------------------------------------------------------ the layout ---

/** Bounds of a track's dirt from its terrain grid (min/max corners of the sample grid). */
function trackBounds(track: TrackDef | null): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const cellX = num(track?.cellX, 0.5) || 0.5;
  const cellZ = num(track?.cellZ, 0.5) || 0.5;
  const cols = Math.max(2, num(track?.cols, 161));
  const rows = Math.max(2, num(track?.rows, 261));
  const minX = num(track?.originX, -40);
  const minZ = num(track?.originZ, -64);
  return { minX, maxX: minX + (cols - 1) * cellX, minZ, maxZ: minZ + (rows - 1) * cellZ };
}

/**
 * The fallback layout: two straight lanes down the track's long axis, start at one end and
 * finish at the other. Only used when the track has no usable racing.json — it is a real
 * two-lane sprint, not a stub, so RACE works on any imported track.
 */
export function deriveLayout(id: string, track: TrackDef | null): RaceLayout {
  const b = trackBounds(track);
  const spanX = b.maxX - b.minX, spanZ = b.maxZ - b.minZ;
  const alongZ = spanZ >= spanX;
  const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
  const margin = 14;
  const halfSpan = (alongZ ? spanX : spanZ) * 0.5;
  const laneHalf = clamp(halfSpan * 0.32, 3, 7);          // lane centres sit ±laneHalf from the axis
  const runLen = Math.max(30, (alongZ ? spanZ : spanX) - margin * 2);
  const heading = alongZ ? 0 : 90;                        // 0 = +Z, 90 = +X
  const s0 = (alongZ ? b.minZ : b.minX) + margin;
  const wps = (off: number): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    for (let k = 0; k <= 4; k++) {
      const t = s0 + (runLen * k) / 4;
      out.push(alongZ ? [cx + off, t] : [t, cz + off]);
    }
    return out;
  };
  // lane 0 is the player's: left of the direction of travel
  const off0 = alongZ ? laneHalf : -laneHalf;
  const off1 = -off0;
  const p0 = alongZ ? cx + off0 : cx, q0 = alongZ ? cz : cz + off0;
  const p1 = alongZ ? cx + off1 : cx, q1 = alongZ ? cz : cz + off1;
  const end0: [number, number] = alongZ ? [cx + off0, s0 + runLen] : [s0 + runLen, cz + off0];
  const end1: [number, number] = alongZ ? [cx + off1, s0 + runLen] : [s0 + runLen, cz + off1];
  const start0: [number, number] = alongZ ? [cx + off0, s0] : [s0, cz + off0];
  const start1: [number, number] = alongZ ? [cx + off1, s0] : [s0, cz + off1];
  return {
    id,
    lanes: [
      { index: 0, waypoints: wps(off0), start: [p0, alongZ ? s0 : q0, heading], finish: end0 },
      { index: 1, waypoints: wps(off1), start: [p1, alongZ ? s0 : q1, heading], finish: end1 },
    ],
    startLine: { a: start0, b: start1, headingDeg: heading, width: laneHalf * 2 + 6 },
    finishLine: { a: end0, b: end1, headingDeg: heading, width: laneHalf * 2 + 6 },
    lapLength: runLen,
    laps: 1,
    source: 'derived',
    method: 'straight-sprint-long-axis',
    derived: true,
  };
}

/** Sanitise whatever racing.json holds. Returns null when it cannot be used at all. */
export function sanitizeLayout(raw: any, id: string): RaceLayout | null {
  if (!raw || typeof raw !== 'object') return null;
  const lanesRaw: any[] = Array.isArray(raw.lanes) ? raw.lanes : [];
  const lanes: RaceLaneDef[] = [];
  for (let i = 0; i < lanesRaw.length && lanes.length < 2; i++) {
    const l = lanesRaw[i];
    const wps: Array<[number, number]> = [];
    for (const p of (Array.isArray(l?.waypoints) ? l.waypoints : [])) {
      const q = parsePoint(p);
      if (!q) continue;
      const prev = wps[wps.length - 1];
      if (prev && Math.hypot(prev[0] - q[0], prev[1] - q[1]) < 0.05) continue;
      wps.push(q);
    }
    if (wps.length < 2) continue;
    // start: [x, z, headingDeg] (heading derived from the first segment when absent)
    const sp = parsePoint(l.start);
    const sx = sp ? sp[0] : wps[0][0];
    const sz = sp ? sp[1] : wps[0][1];
    let head = num(Array.isArray(l.start) ? l.start[2] : l.start?.headingDeg, NaN);
    if (!Number.isFinite(head)) {
      // first waypoint that is not the start itself
      let to = wps[1];
      for (const w of wps) { if (Math.hypot(w[0] - sx, w[1] - sz) > 1.5) { to = w; break; } }
      head = headingOf([sx, sz], to);
    }
    const fp = parsePoint(l.finish) ?? wps[wps.length - 1];
    // ---- THE LANE'S OWN MANDATORY OBSTACLES (`jumps`) AND ITS WIDTH, CARRIED THROUGH THE
    //      SANITISER. THE SANITISER TRAP: this function rebuilds every lane from a fixed field
    //      list, so a key that is only added to racing.json is silently DROPPED and the rule that
    //      reads it is inert while the file says otherwise. It has already cost this repo two
    //      passes (ai.cornerGScale, loadTrackIndex). Both fields are rebuilt here.
    const laneWidth = num(l?.width, NaN);
    const jumps: RaceJumpDef[] = [];
    for (const j of (Array.isArray(l?.jumps) ? l.jumps : [])) {
      const s1 = num(j?.s1, NaN);
      if (!Number.isFinite(s1) || s1 <= 0.05) continue;         // no far edge = nothing to judge
      const s0 = Math.max(0, num(j?.s0, 0));
      const hw = num(j?.halfWidthM, NaN);
      jumps.push({
        s0: Math.min(s0, s1),
        s1,
        ...(Number.isFinite(hw) && hw > 0.5 ? { halfWidthM: hw } : {}),
        ...(Number.isFinite(num(j?.apexS, NaN)) ? { apexS: num(j?.apexS, 0) } : {}),
        ...(Number.isFinite(num(j?.apexM, NaN)) ? { apexM: num(j?.apexM, 0) } : {}),
      });
    }
    lanes.push({
      index: num(l.index, lanes.length),
      waypoints: wps,
      start: [sx, sz, head],
      finish: [fp[0], fp[1]],
      // an authored lane states whether it closes; the runtime falls back to the end-gap guess
      ...(typeof l?.closed === 'boolean' ? { closed: l.closed } : {}),
      ...(Number.isFinite(laneWidth) && laneWidth > 2 ? { width: laneWidth } : {}),
      ...(jumps.length ? { jumps } : {}),
    });
  }
  if (lanes.length < 2) return null;
  // sort so lane 0 is the player's lane (index 0)
  lanes.sort((a, b) => a.index - b.index);
  const lane0 = lanes[0], lane1 = lanes[1];

  const sanitiseLine = (raw: any, fallbackAt: Array<[number, number]>, headingDeg: number, width: number): RaceLine => {
    const a = parsePoint(raw?.a), b = parsePoint(raw?.b);
    const aa = a ?? fallbackAt[0];
    const bb = b ?? fallbackAt[1];
    return {
      a: [aa[0], aa[1]],
      b: [bb[0], bb[1]],
      headingDeg: num(raw?.headingDeg, headingDeg),
      width: Math.max(4, num(raw?.width, width)),
    };
  };

  const lastDir = (lane: RaceLaneDef): number => {
    const n = lane.waypoints.length;
    return headingOf(lane.waypoints[n - 2], lane.waypoints[n - 1]);
  };
  const endHeading = lastDir(lane0);
  const startHeading = lane0.start[2];

  const startLine = sanitiseLine(raw.startLine, [lane0.start as any, lane1.start as any], startHeading, 12);
  const finishLine = sanitiseLine(raw.finishLine, [lane0.finish, lane1.finish], endHeading, 12);

  const lapPath = buildPath(lane0.waypoints, false);
  const lapLength = num(raw.lapLength, 0) > 1 ? num(raw.lapLength, 0) : lapPath.length;
  let laps = Math.round(num(raw.laps, 1));
  if (!(laps >= 1)) laps = 1;
  if (laps > 12) laps = 12;

  const aiRaw = raw.ai && typeof raw.ai === 'object' ? raw.ai : null;
  const aiScale = aiRaw ? num(aiRaw.cornerGScale, NaN) : NaN;
  const aiCrestG = aiRaw ? num(aiRaw.crestG, NaN) : NaN;
  const aiMaxJump = aiRaw ? num(aiRaw.maxJump, NaN) : NaN;
  return {
    id: String(raw.id || id),
    lanes,
    startLine,
    finishLine,
    // kept through sanitising: without this the per-track AI block was dropped here and the race
    // never saw it (measured: aiTune().driver.cornerG stayed 6.5 with the file saying 0.8)
    ...(Number.isFinite(aiScale) || Number.isFinite(aiCrestG) || Number.isFinite(aiMaxJump)
      ? {
        ai: {
          ...(Number.isFinite(aiScale) ? { cornerGScale: aiScale } : {}),
          ...(Number.isFinite(aiCrestG) ? { crestG: aiCrestG } : {}),
          ...(Number.isFinite(aiMaxJump) ? { maxJump: aiMaxJump } : {}),
        },
      }
      : {}),
    lapLength,
    laps,
    source: String(raw.source || 'racing.json'),
    method: String(raw.method || 'racing.json'),
    // THE SLOPE-GRID OPT-IN (see RaceLayout.gridSlopeOk): either spelling, at the layout level or
    // inside a `grid` block. Absent = the flat-start rule (walk to flat dirt, keep the authored
    // slot when there is none).
    ...(raw.gridSlopeOk === true || (raw.grid && typeof raw.grid === 'object' && (raw.grid.slope === true || raw.grid.slopeOk === true))
      ? { gridSlopeOk: true }
      : {}),
  };
}

/**
 * THE TURN ALLOWANCE — how far off the lane centreline a LEGAL line may be at each metre of a
 * lane, precomputed ONCE per heat in `buildLaneRuns()` and read by the judge as one array index.
 *
 * WHY A FUNCTION OF THE LANE AND NOT ONE CONSTANT. The user: "Give more leniency on the turns as
 * you kinda have to go wide on them, or sometimes you can cut them a little short." A racing line
 * through a corner is not the lane centreline — you run WIDE at the exit and you CUT the apex on
 * the inside — and the tighter the corner, the more of the lane you have to borrow outside it. A
 * constant threshold measured against the centreline therefore punishes a completely normal corner
 * line while being right on a straight.
 *
 *   allowance(s) = halfWidth + OUT_OF_LANE_MARGIN_M + swing(R(s))
 *   swing(R)     = min(halfWidth, halfWidth * Rv / R)      Rv = TURN_LOCK_RADIUS_M (5.32 m)
 *
 * WHERE THE SWING COMES FROM (derived, not tuned). Rv is the tightest arc the truck can hold:
 * `TRUCK.wheelbase / tan(TRUCK.frontSteer)` = 3.048 / tan(0.52 rad) = 5.32 m. A vehicle whose
 * achievable curvature is bounded by 1/Rv cannot follow a lane arc of radius R: the curvature
 * error (1/Rv - 1/R) integrates twice into lateral offset over the corner's arc length, and the
 * fraction of the lane half-width that has to be absorbed outside the lane to do it is
 * `halfWidth * Rv / R` — the whole half-width at the truck's own lock radius, half of it in a
 * corner twice the lock radius, none at all on a straight. The `min(halfWidth, ...)` cap stops a
 * curvature spike buying more than one lane half-width of room.
 *
 * WHAT IT WORKS OUT TO ON THE SHIPPED LANES (measured, all 15, worst corner each):
 *   R 8.5-8.9  (las-vegas, allegiant)  +1.80..1.89  -> allow 6.80-6.89 m
 *   R 9.3-9.9  (sunrise, albuquerque, wf25) +1.62..1.94 -> allow 6.62-7.53
 *   R 10.3-11.3 (detroit, fargo, houston, tacoma, nashville, indy, glendale) +1.35..1.56 -> 6.35-6.56
 *   R 11.9-15.8 (atlanta-2025, atlanta-2009) +1.01..1.35 -> 6.02-6.35
 *   straight (any |k| = 0) +0.00 -> 5.00 m — the shipped rule, unchanged.
 *
 * NO CLIFF: the curvature is the lane model's OWN stencil (a 4 m Menger over +-AI_TUNING.curvSpan,
 * then a moving average over +-AI_TUNING.curvSmooth, two passes), so the swing ramps in over
 * 6-10 m of arc before a corner rather than stepping, and the judge's 0.5 s hold is on top of it.
 * The curvature is the one the AI plans its corner speeds on, i.e. the corner the TRUCK is asked
 * to hold, computed from the same polyline `projectOnPath()` measures `lat` against.
 *
 * COST: n = length/0.5 samples (410 on a 204 m lane, 1 145 on indy's 572 m one), 4 Float64Arrays
 * allocated once per heat inside buildLaneRuns(). The per-step judge is one Float32Array read.
 */
function buildTurnAllowance(path: Path2, halfWidthM: number): { table: Float32Array; base: number; max: number } {
  const ds = TURN_ALLOW_DS;
  const base = halfWidthM + OUT_OF_LANE_MARGIN_M;
  const n = Math.max(3, Math.ceil(path.length / ds) + 1);
  const x = new Float64Array(n), z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = pointAt(path, Math.min(path.length, i * ds));
    x[i] = p.x; z[i] = p.z;
  }
  // Menger curvature over +-curvSpan, the same stencil and sign convention as the lane model
  // (left-positive; the judge only ever reads |k|).
  const span = Math.max(1, Math.round(AI_TUNING.curvSpan / ds));
  let k = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - span), b = Math.min(n - 1, i + span);
    const abx = x[i] - x[a], abz = z[i] - z[a];
    const bcx = x[b] - x[i], bcz = z[b] - z[i];
    const acx = x[b] - x[a], acz = z[b] - z[a];
    const den = Math.hypot(abx, abz) * Math.hypot(bcx, bcz) * Math.hypot(acx, acz);
    k[i] = den > 1e-6 ? (-2 * (abx * bcz - abz * bcx)) / den : 0;
  }
  const smooth = Math.max(1, Math.round(AI_TUNING.curvSmooth / ds));
  for (let pass = 0; pass < 2; pass++) {
    const acc = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0, cnt = 0;
      for (let j = Math.max(0, i - smooth); j <= Math.min(n - 1, i + smooth); j++) { sum += k[j]; cnt++; }
      acc[i] = sum / Math.max(1, cnt);
    }
    k = acc;
  }
  const kMax = 1 / Math.max(1.0, AI_TUNING.minRadius);
  const table = new Float32Array(n);
  let max = base;
  for (let i = 0; i < n; i++) {
    const ak = Math.min(kMax, Math.abs(k[i]));
    // the swing: one lane half-width at the truck's own lock radius, proportionally less in a
    // faster corner, nothing on a straight
    const swing = Math.min(halfWidthM, halfWidthM * TURN_LOCK_RADIUS_M * ak);
    const v = base + swing;
    table[i] = v;
    if (v > max) max = v;
  }
  return { table, base, max };
}

/** Turn a layout into the runtime lane structures (paths, finish planes, checkpoints). */
export function buildLaneRuns(layout: RaceLayout): LaneRun[] {
  const runs: LaneRun[] = [];
  const finishLineDir = (() => {
    const h = (layout.finishLine.headingDeg * Math.PI) / 180;
    return { tx: Math.sin(h), tz: Math.cos(h) };
  })();
  const sharedFinish: Plane = makePlane(
    [(layout.finishLine.a[0] + layout.finishLine.b[0]) / 2, (layout.finishLine.a[1] + layout.finishLine.b[1]) / 2],
    Math.sin((layout.finishLine.headingDeg * Math.PI) / 180),
    Math.cos((layout.finishLine.headingDeg * Math.PI) / 180),
    Math.max(3, layout.finishLine.width / 2),
  );
  for (const lane of layout.lanes) {
    // A lane that says whether it closes is believed. The geometric guess (the ends land on
    // each other) is only a fallback: an authored one-lap sprint finishes ~10 m from where it
    // starts on the same straight, and the guess would glue a closing segment past the finish
    // line - a lane that runs 10 m beyond the gate it just crossed.
    let closed = false;
    const first = lane.waypoints[0], last = lane.waypoints[lane.waypoints.length - 1];
    const lapPath = buildPath(lane.waypoints, false);
    const gap = Math.hypot(first[0] - last[0], first[1] - last[1]);
    closed = lane.closed ?? gap < Math.max(6, lapPath.length * 0.08);
    const base = closed ? buildPath(lane.waypoints, true) : lapPath;
    // laps: only a closed loop can be run more than once
    const laps = closed ? Math.max(1, layout.laps) : 1;
    const path = laps > 1 ? unrollPath(base, laps) : base;
    const lapLength = base.length || lapPath.length;
    // the finish plane: the shared finishLine when the layout gave one, else this lane's own
    const endTan = pointAt(path, path.length);
    const ownFinish = makePlane(lane.finish, endTan.tx, endTan.tz, Math.max(4, sharedFinish.half));
    const finish: Plane = layout.derived || !(layout.finishLine.width > 0)
      ? ownFinish
      : { ...sharedFinish, half: Math.max(sharedFinish.half, 4) };
    // two mid-lane checkpoints at 1/3 and 2/3 of the lane (recorded, and the HUD's split
    // points). A closed loop calls them lap splits; an OPEN start -> finish lane (the authored
    // one-lap sprints are open: the start line and the finish line are two different places on
    // the course) needs them as the course's intermediate gates, because the HUD's "NEXT:
    // CHECKPOINT", the beacon and the slim cyan posts all follow this one list - without them
    // an open layout would point at the FINISH for the whole 200 m.
    const checkpoints: Array<{ plane: Plane; s: number }> = [];
    if (lapLength > 24 && base.pts.length >= 3) {
      for (const frac of [1 / 3, 2 / 3]) {
        const s = lapLength * frac;
        const p = pointAt(base, s);
        checkpoints.push({ plane: makePlane([p.x, p.z], p.tx, p.tz, 8), s });
      }
    }
    // THE MANDATORY OBSTACLES + the lane's own half-width, resolved once per layout (not per
    // step): the judge in syncRunner reads only these numbers.
    const halfWidthM = (Number.isFinite(Number(lane.width)) && Number(lane.width) > 2
      ? Number(lane.width) : 6.0) / 2;
    // THE OUT-OF-LANE ALLOWANCE ALONG THE LANE, built once here (not per step): the judge reads
    // one Float32Array element. See buildTurnAllowance() for the derivation.
    const turn = buildTurnAllowance(path, halfWidthM);
    runs.push({
      def: lane,
      path,
      length: path.length,
      lapLength,
      laps,
      closed,
      finish,
      finishOwn: ownFinish,
      checkpoints,
      start: { x: lane.start[0], z: lane.start[1], headingDeg: lane.start[2] },
      halfWidthM,
      turnAllow: turn.table,
      turnAllowBase: turn.base,
      turnAllowMax: turn.max,
      jumps: (lane.jumps || [])
        .map((j) => ({
          s0: j.s0,
          s1: j.s1,
          // the judge's line: the jump's own face, else the lane's declared half-width
          halfWidthM: (Number.isFinite(Number(j.halfWidthM)) && Number(j.halfWidthM) > 0.5
            ? Number(j.halfWidthM)
            : (Number.isFinite(Number(lane.width)) && Number(lane.width) > 2 ? Number(lane.width) : 6.0) / 2),
          apexM: Number.isFinite(Number(j.apexM)) ? Number(j.apexM) : 0,
        }))
        .sort((a, b) => a.s1 - b.s1),
    });
  }
  void finishLineDir;
  return runs;
}

/** Fetch + sanitise a track's racing.json; null when it is missing or unusable. */
export async function loadRacingLayout(trackId: string): Promise<RaceLayout | null> {
  try {
    const res = await fetch(trackUrl(trackId, 'racing.json'), { cache: 'no-store' });
    if (!res.ok) return null;
    const raw = await res.json();
    return sanitizeLayout(raw, trackId);
  } catch {
    return null;
  }
}

const layoutCache = new Map<string, RaceLayout | null>();

/** The track's racing layout, or the derived fallback. Cached per track id. */
export async function resolveRacingLayout(trackId: string, track: TrackDef | null): Promise<RaceLayout> {
  if (layoutCache.has(trackId)) {
    const hit = layoutCache.get(trackId);
    if (hit) return hit;
    return deriveLayout(trackId, track);
  }
  const raw = await loadRacingLayout(trackId);
  layoutCache.set(trackId, raw);
  return raw ?? deriveLayout(trackId, track);
}

/** Does this track have a real racing.json? (the menu asks, to offer RACE) */
export async function hasRacingLayout(trackId: string): Promise<boolean> {
  if (layoutCache.has(trackId)) return !!layoutCache.get(trackId);
  const raw = await loadRacingLayout(trackId);
  layoutCache.set(trackId, raw);
  return !!raw;
}

// ------------------------------------------------------------------- the bracket ---

/**
 * What the net ghost's body swap did (src/netplay.ts streams the peer's truck id; racing.ts
 * applyGhostBody() puts that body on the second truck). `got` is the truck id that is ACTUALLY
 * mounted — it differs from `id` when the peer drives a truck this build has no catalog row for,
 * in which case the ghost keeps what it had and `note` says so.
 */
export interface GhostBodyResult {
  ok: boolean;
  /** The id the peer asked for. */
  id: string;
  /** The truck id now mounted on the ghost ('' = the procedural shell). */
  got: string;
  family: string;
  /** Livery files painted on, e.g. ['skin_megalodon.jpg']. */
  livery: string[];
  /** Cost of the swap, ms (one swap per change — never per pose packet). */
  ms: number;
  note: string;
}

export interface BracketTruck {
  id: string;
  name: string;
  driver: string;
  rating: number;
  isPlayer: boolean;
}

/**
 * What a CAREER heat reports (`Race.onCareerFinish`): the career engine only needs who won and the
 * player's measured time (`timeMs` is ms — `career.submitRaceRound(won, timeMs)`). A heat the
 * player never finished (rollover on the line, the 150 s timeout, the grace after the AI is home)
 * is reported with `timeMs: null` and `dnf: true`, which the career scores as a lost round.
 */
export interface CareerHeatResult {
  won: boolean;
  /** The player's heat time in SECONDS, or null when they did not finish. */
  timeMs: number | null;
  /** The AI's heat time in seconds, or null. */
  aiTimeMs: number | null;
  dnf: boolean;
}

export interface BracketHeat {
  a: number;                 // slot index in `trucks` (-1 = not decided yet)
  b: number;
  timeA: number | null;
  timeB: number | null;
  winner: number | null;
  /** True when this heat was simulated from the ratings rather than driven. */
  simulated: boolean;
}

export interface BracketRound {
  key: 'QF' | 'SF' | 'F';
  name: string;
  heats: BracketHeat[];
}

export interface BracketState {
  v: 1;
  trackId: string;
  trackName: string;
  lapLength: number;
  laps: number;
  distance: number;
  seed: number;
  trucks: BracketTruck[];
  rounds: BracketRound[];
  roundIdx: number;
  playerSlot: number;
  playerOut: boolean;
  outRound: number | null;
  champion: number | null;
  /** The player's measured pace for this track/distance (s), the anchor for every simulation. */
  basePace: number | null;
  createdAt: number;
  updatedAt: number;
  done: boolean;
}

const ROUND_NAMES: Array<{ key: 'QF' | 'SF' | 'F'; name: string; heats: number }> = [
  { key: 'QF', name: 'QUARTERFINALS', heats: 4 },
  { key: 'SF', name: 'SEMIFINALS', heats: 2 },
  { key: 'F', name: 'FINAL', heats: 1 },
];

/** Deterministic 32-bit hash of a string (the whole bracket is reproducible from names). */
function hash32(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
const hash01 = (s: string): number => (hash32(s) % 100000) / 100000;

/**
 * A truck's strength rating, 0.88..1.14, from its own name (stable across reloads).
 *
 * THE FLOOR WAS 0.80 AND THAT WAS A PUSHOVER (see AI_BASE_SPEED): at 0.80 a rival ran 20.8 m/s
 * against the 26.0 the base driver gets and 5.2 m/s2 of cornering against 6.5 — a rival a player
 * could beat at half throttle. The floor is now 0.88 (22.9 m/s, 5.72 m/s2) so the weakest truck in
 * the field still has to be driven round, and the ceiling stays 1.14 (29.6 m/s — the truck's own
 * measured 28.9 m/s flat-dirt limit, so the top rating cannot cheat). The spread is unchanged in
 * SHAPE (a 30 % range in top speed), it just no longer starts below what the truck can do.
 */
export function truckRating(id: string, name: string): number {
  const r = hash01(`${id}|${name}|rating`);
  return +(0.88 + 0.26 * r).toFixed(4);
}

/** Small deterministic race-to-race variation (±1.5 %) so simulated heats are not identical. */
function heatJitter(truckId: string, round: number, heat: number): number {
  const r = hash01(`${truckId}|r${round}|h${heat}|jitter`);
  return 1 + (r - 0.5) * 0.03;
}

/** Nominal time for a race distance (s) — used until the player has a measured pace. */
export function nominalPace(distance: number): number {
  return Math.max(4, distance / NOMINAL_SPEED);
}

export function newBracket(
  trackId: string, trackName: string, layout: RaceLayout, roster: TruckDef[], playerDef: TruckDef | null,
): BracketState {
  const distance = Math.max(10, layout.lapLength * Math.max(1, layout.laps));
  const seed = (hash32(trackId) % 100000) + 1;
  const playerId = playerDef?.id ?? getSelectedTruckId() ?? FALLBACK_TRUCKS[0].id;
  const playerName = playerDef?.name ?? 'Your Truck';
  const player: BracketTruck = {
    id: playerId, name: playerName, driver: playerDef?.driver || 'You',
    rating: 1, isPlayer: true,
  };
  // 7 other trucks, picked deterministically from the roster, best rating first so the seeds
  // mean something (the pick is stable for a given track + roster).
  const pool = (roster && roster.length ? roster : FALLBACK_TRUCKS)
    .filter((d) => d && d.id && d.id !== playerId)
    .map((d) => ({ def: d, key: hash01(`${seed}|${d.id}`) }))
    .sort((a, b) => a.key - b.key)
    .slice(0, 7)
    .map((x) => x.def);
  const others: BracketTruck[] = pool.map((d) => ({
    id: d.id, name: d.name || d.id, driver: d.driver || '',
    rating: truckRating(d.id, d.name || d.id), isPlayer: false,
  }));
  const all = [player, ...others];
  // seed 1..8 by rating (the player's rating is 1.0, i.e. the measured pace itself)
  const seeded = all.slice().sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name));
  const order = [0, 7, 3, 4, 2, 5, 1, 6];   // 1v8, 4v5, 3v6, 2v7
  const trucks = order.map((i) => seeded[i]).filter(Boolean);
  while (trucks.length < 8) trucks.push(seeded[trucks.length] ?? player);
  const playerSlot = Math.max(0, trucks.findIndex((t) => t.isPlayer));

  const rounds: BracketRound[] = ROUND_NAMES.map((r, ri) => ({
    key: r.key, name: r.name,
    heats: Array.from({ length: r.heats }, () => ({
      a: ri === 0 ? 0 : -1, b: ri === 0 ? 1 : -1,
      timeA: null, timeB: null, winner: null, simulated: false,
    })),
  }));
  // quarterfinal pairings come from the seed order: heat k = trucks[2k] vs trucks[2k+1]
  for (let k = 0; k < 4; k++) {
    rounds[0].heats[k].a = k * 2;
    rounds[0].heats[k].b = k * 2 + 1;
  }
  const now = Date.now();
  return {
    v: 1, trackId, trackName, lapLength: layout.lapLength, laps: layout.laps, distance,
    seed, trucks, rounds, roundIdx: 0, playerSlot,
    playerOut: false, outRound: null, champion: null, basePace: null,
    createdAt: now, updatedAt: now, done: false,
  };
}

export function saveBracket(b: BracketState): void {
  try {
    b.updatedAt = Date.now();
    localStorage.setItem(BRACKET_KEY, JSON.stringify(b));
  } catch { /* private mode / quota */ }
}

export function loadBracket(trackId: string, distance: number): BracketState | null {
  try {
    const raw = localStorage.getItem(BRACKET_KEY);
    if (!raw) return null;
    const b = JSON.parse(raw) as BracketState;
    if (!b || b.v !== 1) return null;
    if (b.trackId !== trackId) return null;
    if (!Array.isArray(b.trucks) || b.trucks.length < 8) return null;
    if (!Array.isArray(b.rounds) || b.rounds.length !== 3) return null;
    if (Math.abs(num(b.distance, 0) - distance) > 1) return null;
    // a finished bracket is not resumed: the menu starts a fresh one
    if (b.done) return null;
    return b;
  } catch { return null; }
}

export function clearBracket(): void {
  try { localStorage.removeItem(BRACKET_KEY); } catch { /* ignore */ }
}

/** The player's heats index in a round, or -1 when the player is not in it. */
export function playerHeatIdx(b: BracketState, roundIdx: number): number {
  const r = b.rounds[roundIdx];
  if (!r) return -1;
  return r.heats.findIndex((h) => h.a === b.playerSlot || h.b === b.playerSlot);
}

/** The player's opponent slot in a round (-1 when unknown / the player is out). */
export function playerOpponentSlot(b: BracketState, roundIdx: number): number {
  const i = playerHeatIdx(b, roundIdx);
  if (i < 0) return -1;
  const h = b.rounds[roundIdx].heats[i];
  return h.a === b.playerSlot ? h.b : h.a;
}

/** Simulated heat time for a truck: the player's pace divided by its rating, with jitter. */
export function simHeatTime(b: BracketState, slot: number, roundIdx: number, heatIdx: number): number {
  const t = b.trucks[slot];
  if (!t) return Number.POSITIVE_INFINITY;
  const pace = b.basePace && b.basePace > 0 ? b.basePace : nominalPace(b.distance);
  // the player's rating is 1.0 by definition, so its own time is the pace itself
  const rating = t.isPlayer ? 1 : Math.max(0.5, t.rating);
  return (pace / rating) * heatJitter(t.id, roundIdx, heatIdx);
}

/** Decide one heat from two times (a null time is a DNF and loses; ties go to the player). */
function decideHeat(
  b: BracketState, heat: BracketHeat, timeA: number | null, timeB: number | null, simulated: boolean,
): void {
  heat.timeA = timeA; heat.timeB = timeB; heat.simulated = simulated;
  const A = b.trucks[heat.a], B = b.trucks[heat.b];
  if (timeA == null && timeB == null) {
    heat.winner = A?.isPlayer ? heat.a : (B?.isPlayer ? heat.b : heat.a);
    return;
  }
  if (timeA == null) { heat.winner = heat.b; return; }
  if (timeB == null) { heat.winner = heat.a; return; }
  if (timeA === timeB) { heat.winner = A?.isPlayer ? heat.a : (B?.isPlayer ? heat.b : heat.a); return; }
  heat.winner = timeA < timeB ? heat.a : heat.b;
}

/**
 * Simulate every heat of `roundIdx` that has no result yet (except `skipHeat`, the player's own
 * driven heat), then build the next round from the winners. Idempotent.
 */
export function resolveRound(b: BracketState, roundIdx: number, skipHeat = -1): void {
  const round = b.rounds[roundIdx];
  if (!round) return;
  for (let i = 0; i < round.heats.length; i++) {
    const h = round.heats[i];
    if (i === skipHeat) continue;
    if (h.winner !== null) continue;
    if (h.a < 0 || h.b < 0) continue;
    decideHeat(b, h, simHeatTime(b, h.a, roundIdx, i), simHeatTime(b, h.b, roundIdx, i), true);
  }
  // the player goes out when their heat is decided against them
  const pi = playerHeatIdx(b, roundIdx);
  if (pi >= 0 && round.heats[pi].winner !== null && round.heats[pi].winner !== b.playerSlot && !b.playerOut) {
    b.playerOut = true;
    b.outRound = roundIdx;
  }
}

/** Build round `roundIdx + 1` from the winners of `roundIdx`. */
export function advanceRound(b: BracketState, roundIdx: number): void {
  const round = b.rounds[roundIdx];
  const next = b.rounds[roundIdx + 1];
  if (!round || !next) return;
  const winners = round.heats.map((h) => h.winner);
  if (winners.some((w) => w === null || w < 0)) return;
  for (let i = 0; i < next.heats.length; i++) {
    const a = winners[i * 2], c = winners[i * 2 + 1];
    if (a === undefined || c === undefined || a < 0 || c < 0) continue;
    next.heats[i].a = a; next.heats[i].b = c;
    next.heats[i].timeA = null; next.heats[i].timeB = null;
    next.heats[i].winner = null; next.heats[i].simulated = false;
  }
}

/** The champion, when the final has been decided. */
export function bracketChampion(b: BracketState): number | null {
  const h = b.rounds[2]?.heats?.[0];
  return h && h.winner !== null ? h.winner : null;
}

/** Play out everything that is left (used once the player is out, and by skipToRound). */
export function playOutBracket(b: BracketState, fromRound: number): void {
  for (let r = Math.max(0, fromRound); r < b.rounds.length; r++) {
    resolveRound(b, r);
    if (r < b.rounds.length - 1) advanceRound(b, r);
  }
  b.champion = bracketChampion(b);
  b.done = b.champion !== null;
  b.roundIdx = b.rounds.length - 1;
}

// ---------------------------------------------------------------------- the race ---

export interface RaceHooks {
  scene: THREE.Scene;
  ctx: PhysicsCtx;
  mats: Materials;
  arena: any;
  track: TrackDef | null;
  trackId: string;
  player: Truck;
  game: Game;
  /** The live camera — the HUD's direction hint is taken relative to where it is looking. */
  camera?: THREE.Camera | null;
  /** Ground height (the dirt) under a world point. */
  groundY: (x: number, z: number) => number;
  /** main.ts's resetTruck path, aimed at a grid slot. */
  placePlayer: (x: number, z: number, headingDeg: number) => void;
  /** Back to the main menu (the bracket overlay's EXIT). */
  exitToMenu?: () => void;
  /** Cheer / fireworks on a win. */
  onWin?: () => void;
  onLose?: () => void;
  onHeatStart?: () => void;
}

export type RacePhase = 'idle' | 'grid' | 'racing' | 'done';

/**
 * THE START TREE'S STATES. `dark` = nothing armed / the heat is over; `foul` = the player left the
 * line before the green (a DISQUALIFICATION, and the tree shows it while the other truck still
 * gets its run). One lamp at a time, never a count.
 */
export type RaceStartLight = 'dark' | 'hold' | 'fire' | 'staged' | 'green' | 'foul';

/** One penalty accrued during a run, applied to the time at the finish (never a re-run). */
export interface RacePenalty {
  kind: 'missedRamp' | 'outOfLane';
  /** Arc length (m) where it happened, for the record. */
  s: number;
  /** Race clock (s) at the moment it was called. */
  at: number;
  /** Seconds added: 5, per Monster Jam's own rule book. */
  sec: number;
}

interface Runner {
  lane: number;
  s: number;
  frac: number;
  laps: number;
  px: number;
  pz: number;
  finished: boolean;
  time: number | null;
  checkpoints: boolean[];
  respots: number;
  maxSpeed: number;
  /** Reaction time (s): from the green light to the first forward motion. null = not measured. */
  react: number | null;
  /** Penalties accrued this run. Their sum is added to the time at the finish. */
  penalties: RacePenalty[];
  /** The same sum, cached (the finish block reads it once per heat, the HUD every 12 Hz). */
  penS: number;
  /** Per ramp: the lap index it was last judged on (-1 = not yet). One judgement per ramp per lap. */
  jumpLap: number[];
  /** Seconds the truck has been outside its lane, and the latch for one penalty per excursion. */
  offT: number;
  offBooked: boolean;
  offClearT: number;
  /** The worst (largest) lateral offset from its own lane centreline this run (m) — a probe. */
  maxLat: number;
}

const newRunner = (lane: number, checkpoints: number, jumps = 0): Runner => ({
  lane, s: 0, frac: 0, laps: 0, px: 0, pz: 0, finished: false, time: null,
  checkpoints: new Array(checkpoints).fill(false), respots: 0, maxSpeed: 0,
  react: null, penalties: [], penS: 0, jumpLap: new Array(jumps).fill(-1),
  offT: 0, offBooked: false, offClearT: 0, maxLat: 0,
});

export class Race {
  layout: RaceLayout | null = null;
  lanes: LaneRun[] = [];
  bracket: BracketState | null = null;
  phase: RacePhase = 'idle';
  elapsed = 0;
  playerTime: number | null = null;
  aiTime: number | null = null;
  /** THE TIMES BEFORE THE PENALTIES: what the truck actually clocked, so the HUD can print the
   *  real call — "an 11.850, but he was assessed a 5-second penalty, which puts him at a 16.850".
   *  `playerTime` / `aiTime` are the OFFICIAL (penalised) times and are what decides the heat. */
  playerRawTime: number | null = null;
  aiRawTime: number | null = null;
  /** THE START TREE. `dark` until a heat is armed; green is the only thing that starts the clock. */
  startLight: RaceStartLight = 'dark';
  /** Seconds spent in the current tree state (the HUD blinks on it, and never prints a number). */
  startLightT = 0;
  /** Reaction times (s from green to first forward motion), null until measured. */
  playerReact: number | null = null;
  aiReact: number | null = null;
  winner: 'player' | 'ai' | null = null;
  /** True from the moment a bracket is active until the player leaves race mode. */
  active = false;
  heatLabel = '';
  roundName = '';
  goFlash = 0;
  // ---- NET RACE (src/netplay.ts): two humans, the second truck is a remote GHOST ----
  /** True while a net-play race round is on: no bracket, no AI driver, no simulated paces. */
  netMode = false;
  /** Round number of the current net match (1..3). */
  netRound = 0;
  /** performance.now() ms at which the 3-2-1 lights may start running (both devices agree). */
  netStartAt = 0;
  /** The other device's name (the racing HUD prints it where the AI's name goes). */
  netPeerName = '';
  /** The other device's finish time for this round (null = DNF / not reported). */
  netPeerTime: number | null = null;
  /** The other device's progress along its lane (0..1), fed from its pose stream. */
  netPeerFrac = 0;
  /** The peer's arc distance along its own lane (m) — the projection hint for the next pose. */
  netPeerS = 0;
  /**
   * THE LANE THE LOCAL TRUCK DRIVES THIS HEAT. 0 everywhere except a NET RACE, where the device's
   * role decides it (see netplay.netRaceLane): the HOST races lane 0 — the player's own grid slot
   * — and the GUEST lane 1, the slot the AI starts from in a single-player heat. That is what puts
   * the two humans on the TWO grid slots a normal race uses; both devices get the same answer for
   * who is where because it is a pure function of the role, and the peer's ghost is drawn on the
   * other lane (`mapPeerToLane1`), which is the lane the peer's own truck is really standing on.
   */
  private localLane: 0 | 1 = 0;
  /** The lane index the local truck is judged on. */
  private myLane(): number { return Math.min(this.localLane, Math.max(0, this.lanes.length - 1)); }
  /** The lane index the OTHER truck is on (the bracket AI, or the peer in a net race). */
  private oppLane(): number { return Math.min(1 - this.localLane, Math.max(0, this.lanes.length - 1)); }
  /** True once this heat's result has been reported to netplay (one report per round). */
  private netReported = false;
  /** netplay calls this with the local finish time, or null for a DNF / timeout. */
  onNetFinish: ((time: number | null) => void) | null = null;
  /**
   * CAREER (src/main.ts): one heat against the career engine's opponent, reported when it ends.
   * Set by main.ts's `runCompetition('racing')`, consumed once by `endHeat()`, cleared by
   * `stopCareerHeat()` — always null in single-player, so the menu's bracket is untouched.
   */
  onCareerFinish: ((r: CareerHeatResult) => void) | null = null;
  /** True when netplay owns the second truck's transform (the ghost is not ours to interpolate). */
  private externalGhost = false;

  /** Diagnostics for the headless checks. */
  diag = {
    steps: 0,
    aiSteps: 0,
    aiRespos: 0,
    aiMaxSpeed: 0,
    aiStuckLegs: 0,
    aiRollFires: 0,
    aiRollLast: null as any,
    playerChecked: 0,
    aiChecked: 0,
    bandLast: 1,
    heatStarts: 0,
    lastHeatEnd: null as any,
    endT: 0,
  };

  private hud: RaceHudApi;
  /** The on-track guidance (gates, lane ribbon, floating chevrons, next-gate beacon). */
  private guide: RaceGuidanceApi;
  /** True while the guidance is on screen (race mode only: never freestyle / practice). */
  private guideOn = false;
  /** performance.now() of the last guidance frame, so the update gets a real dt. */
  private guideNow = 0;
  private ai: Truck | null = null;
  private aiDriver: AiDriver | null = null;
  /**
   * PROBE HOOKS (`__RACE.aiTune`), never set by gameplay: `aiPaceOverride` pins the AI's top speed
   * (otherwise armHeat derives it from the bracket/career rating and the lane balance) and
   * `aiTuningOverride` merges over `AI_TUNING` for the next driver the heat builds. Two runs of the
   * same track are only comparable with the pace pinned, because the bracket draws a rating per
   * heat.
   */
  private aiPaceOverride: number | null = null;
  private aiTuningOverride: Partial<AiTuning> = {};
  private aiGuard: any = null;
  /** This step's AI telemetry (one read per step, shared by the pose, air assist and carry). */
  private aiTel: TruckTelemetry | null = null;
  /** How many times the AI's rollover carry has engaged (the log below tracks them). */
  private aiRollFires = 0;
  /** The last few engagements of the AI carry, with the attitude at the moment it fired. */
  private aiRollLog: any[] = [];
  private aiMark = { x: NaN, y: NaN, z: NaN, qx: NaN, qy: NaN, qz: NaN, qw: NaN };
  private aiLiveryId: string | null = null;
  /** The catalog row the AI / ghost truck is wearing — its own engine layout comes from it. */
  private aiDefId: string | null = null;
  /** The truck id the net ghost was last asked to wear (one body swap per change). */
  private ghostBodyId = '';
  /** What the ghost's last body swap actually did — see applyGhostBody(). */
  private ghostBodyStats: GhostBodyResult = { ok: false, id: '', got: '', family: '', livery: [], ms: 0, note: '' };
  private aiInvertedT = 0;
  private runners: [Runner, Runner] = [newRunner(0, 0), newRunner(1, 0)];
  // ---- THE START TREE (see the LIGHT_* constants): the machine's own clock and the reaction /
  //      red-light baselines it is measured against. All of it is reset in armHeat().
  /** Seconds into the tree sequence since the heat was armed. */
  private startSeqT = 0;
  /** How long this heat's 'staged' state holds (drawn per heat, LIGHT_STAGED_MIN_S..MAX_S). */
  private stagedHoldS = 1.0;
  /** Seconds the current state has been up (what `startLightT` reports). */
  private lightStateT = 0;
  /** Each runner's `s` at the instant of green: the baseline a reaction time is measured from. */
  private greenS: [number, number] = [0, 0];
  /** The player's standing `s` during 'staged' — the red-light baseline. Re-based while the truck
   *  is still (a truck settling onto its springs is not leaving the line), frozen the instant it
   *  really moves. */
  private stagedBaseS = 0;
  private stagedPrevS = 0;
  private stagedLocked = false;
  /** True once the player has left the line before the green: the run is disqualified. No pass is
   *  recorded (playerTime stays null) and the other truck still gets its own time. */
  private playerFoul = false;
  /** Race clock (s) when the red light was called. */
  private foulT = 0;
  /** How long the AI is held on the brakes after the green: its own reaction time (s). */
  private aiHoldS = AI_REACT_BASE;
  /** The player's / the AI's penalty total as the HUD last saw it, so a new penalty banners ONCE. */
  private penSeenP = 0;
  private penSeenA = 0;
  private catalog: TruckDef[] | null = null;
  private endT = 0;
  private bracketShown = false;
  private pendingStart = false;
  private aiBand = 1;
  private _q = new THREE.Quaternion();
  private _v = new THREE.Vector3();
  private _v2 = new THREE.Vector3();
  /** Own scratch for the HUD's direction hint (poseOf() reuses _v/_v2). */
  private _v3 = new THREE.Vector3();
  /** The AI truck's pose, sampled once per fixed step (preStep) and reused by postStep. */
  private aiPoseNow: AiPoseSnap | null = null;
  private hudT = 0;

  constructor(private h: RaceHooks) {
    this.hud = createRaceHud({
      onNextRound: () => { void this.nextRound(); },
      onExit: () => { this.exit(); },
      onRematch: () => { void this.startBracket({ fresh: true }); },
    });
    // Guidance: nothing is built here (freestyle allocates not one vertex). `buildGuidance()`
    // runs when a bracket starts, and the group stays hidden until a heat is live.
    this.guide = createRaceGuidance({ scene: this.h.scene, groundY: this.h.groundY });
  }

  // ------------------------------------------------------------------ public API ---

  /** Is a heat on the line / running (so main.ts should drive the AI)? */
  get live(): boolean { return this.active && (this.phase === 'grid' || this.phase === 'racing'); }
  get aiTruck(): Truck | null { return this.ai; }

  /**
   * The race clock as the big `#clock` should print it, or null when no race is on (main.ts's
   * updateHud shows the freestyle clock then). Two decimals under a minute, m:ss.s above it.
   */
  clockText(): string | null {
    if (!this.active) return null;
    const t = this.phase === 'done'
      ? (this.playerTime ?? this.aiTime ?? this.elapsed)
      : this.elapsed;
    const s = Math.max(0, t);
    if (s < 60) return s.toFixed(2);
    const m = Math.floor(s / 60);
    const rem = s - m * 60;
    return `${m}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`;
  }

  /** The AI truck's root, for main.ts's static-scene freeze exclusion. */
  get dynamicRoots(): THREE.Object3D[] {
    return this.ai ? [this.ai.root] : [];
  }

  /** Start (or resume) the bracket on this track. Builds the AI truck on first use. */
  async startBracket(opts: { fresh?: boolean } = {}): Promise<{ ok: boolean; layout: RaceLayout | null; error?: string }> {
    const trackId = this.h.trackId;
    try {
      this.layout = await resolveRacingLayout(trackId, this.h.track);
    } catch (e) {
      return { ok: false, layout: null, error: String(e) };
    }
    this.lanes = buildLaneRuns(this.layout);
    this.localLane = 0;                // a bracket heat is always the player's own lane
    this.buildGuidance();
    this.catalog = await this.loadCatalog();
    const distance = Math.max(10, this.layout.lapLength * Math.max(1, this.layout.laps));
    const saved = opts.fresh ? null : loadBracket(trackId, distance);
    if (saved) {
      this.bracket = saved;
      // a resumed bracket may have been left mid-round with the player's heat pending
      if (saved.roundIdx >= saved.rounds.length) saved.roundIdx = saved.rounds.length - 1;
    } else {
      const playerDef = this.playerDef();
      this.bracket = newBracket(trackId, this.trackName(), this.layout, this.catalog, playerDef);
      saveBracket(this.bracket);
    }
    // a solo bracket owns the second truck again (a net match may have left it as the ghost)
    this.netMode = false;
    this.externalGhost = false;
    this.active = true;
    this.h.game.raceMode = true;
    this.ensureAi();
    await this.startHeat();
    return { ok: true, layout: this.layout };
  }

  /** End race mode completely: park the AI truck, drop the HUD, let freestyle have the game back. */
  exit(): void {
    this.teardown();
    this.h.exitToMenu?.();
  }

  /**
   * The race's own state off and the AI truck parked, WITHOUT touching the menu — `exit()` is the
   * menu's way out (it also calls `exitToMenu`), `stopCareerHeat()` is the career's.
   */
  private teardown(): void {
    this.active = false;
    this.phase = 'idle';
    this.netMode = false;
    this.localLane = 0;
    this.externalGhost = false;
    this.netStartAt = 0;
    this.parkAi();
    this.guide.setVisible(false);
    this.guideOn = false;
    this.hud.setVisible(false);
    this.hud.showBracket(null);
    this.h.game.raceMode = false;
    if (this.h.game.phase === 'countdown' || this.h.game.phase === 'running') this.h.game.phase = 'menu';
  }

  // ------------------------------------------------------------------ CAREER heat ---

  /**
   * CAREER MODE (src/main.ts's `runCompetition('racing')`): ONE heat of this two-lane race, against
   * the opponent the career engine drew for the round. The career owns the bracket, the round and
   * the opponent, so nothing here builds a bracket of its own: `this.bracket` stays null, which is
   * also why a finished heat opens no bracket overlay, saves no bracket and resumes nothing.
   *
   * The AI truck wears the opponent's truck when the catalogue has that body (`mountOpponent()`,
   * the same body-swap path the net ghost uses); an id this build has no body for keeps the truck
   * that is already mounted and the heat is still run, labelled with the opponent's name.
   *
   * Resolves once both trucks are on the grid and the 3-2-1 is running — the result arrives
   * through `onCareerFinish` when the heat ends (a DNF or the timeout is `dnf: true`, a lost round).
   */
  async startCareerHeat(opts: {
    truckId?: string | null; name?: string; driver?: string; rating?: number;
    /** Banner label, e.g. 'QUARTERFINALS' (the career round the heat belongs to). */
    label?: string;
    /** The name on the HUD / in the game's `drivers` (the career team name). */
    driverName?: string;
  } = {}): Promise<{ ok: boolean; error?: string; layout?: RaceLayout | null }> {
    const trackId = this.h.trackId;
    let layout: RaceLayout | null = null;
    try {
      layout = await resolveRacingLayout(trackId, this.h.track);
    } catch (e) {
      return { ok: false, error: String(e), layout: null };
    }
    // a career heat is only ever run on an AUTHORED course: the derived sprint is not a race
    if (!layout || layout.method !== 'authored') {
      return { ok: false, error: `no authored racing course on ${trackId}`, layout: layout ?? null };
    }
    this.layout = layout;
    this.lanes = buildLaneRuns(layout);
    this.localLane = 0;                // a career heat is always the player's own lane
    this.buildGuidance();
    this.catalog = await this.loadCatalog();
    // the career engine owns the bracket: this heat has none of its own (see the header note)
    this.bracket = null;
    this.netMode = false;
    this.externalGhost = false;
    this.active = true;
    this.h.game.raceMode = true;
    this.ensureAi();
    // The career's rating is a 0..1 roster strength; the race AI is driven at 0.88..1.14 of the
    // base top speed, so the two scales are mapped onto each other here — a 0.33 arena rookie
    // drives at 0.96, a 0.94 stadium headliner at 1.14, i.e. inside the band the menu bracket seeds.
    const cr = Number.isFinite(opts.rating as number) ? Number(opts.rating) : 0.5;
    // the career's 0..1 strength onto the same scale the menu bracket seeds (see truckRating):
    // 0.86 at the bottom of the roster, 1.16 at the top — the old 0.78 floor was a pushover.
    const rating = clamp(0.86 + 0.30 * cr, 0.86, 1.3);
    const opp: BracketTruck = {
      id: String(opts.truckId || ''),
      name: String(opts.name || opts.driver || 'Opponent'),
      driver: String(opts.driver || ''),
      rating, isPlayer: false,
    };
    const label = String(opts.label || 'CAREER HEAT');
    await this.armHeat(opp, `${label} · ${opp.name}`, label, String(opts.driverName || 'You'));
    // armHeat clears the latch (the menu bracket wants its overlay): a career heat never opens it
    this.bracketShown = true;
    return { ok: true, layout };
  }

  /** Leave a career heat: race mode off, AI parked, HUD away, and the MENU stays shut — the career
   *  overlay owns the screen (`exit()` is the menu's own way out and would show it). */
  stopCareerHeat(): void {
    this.onCareerFinish = null;
    this.bracket = null;
    this.teardown();
  }

  /** Start the heat for the current bracket round (the player's heat). */
  async startHeat(): Promise<void> {
    const b = this.bracket;
    if (!b || !this.lanes.length) return;
    const round = b.rounds[b.roundIdx];
    this.roundName = round?.name ?? '';
    let heatIdx = playerHeatIdx(b, b.roundIdx);
    if (heatIdx < 0 || b.playerOut) {
      // the player is out (or the bracket is done): show the finished bracket, no heat
      playOutBracket(b, b.roundIdx);
      saveBracket(b);
      this.phase = 'done';
      this.showBracketNow();
      return;
    }
    if (round.heats[heatIdx].winner !== null) {
      // RESUMED MID-BRACKET (a reload after the round was raced): this round is already
      // decided, so roll on to the next one instead of re-running a heat that has a result.
      if (b.roundIdx < b.rounds.length - 1) {
        advanceRound(b, b.roundIdx);
        b.roundIdx++;
        saveBracket(b);
        return this.startHeat();
      }
      b.champion = bracketChampion(b);
      b.done = b.champion !== null;
      saveBracket(b);
      this.phase = 'done';
      this.showBracketNow();
      return;
    }
    const heat = round.heats[heatIdx];
    const oppSlot = heat.a === b.playerSlot ? heat.b : heat.a;
    const opp = b.trucks[oppSlot] ?? null;
    await this.armHeat(opp, `${round.name} · HEAT ${heatIdx + 1}`, round?.name ?? '', 'You');
  }

  /**
   * ARM ONE HEAT: the shared half of `startHeat()` (the menu bracket) and `startCareerHeat()` (one
   * heat for the career mode) — the clocks, the runners, the grid, the AI driver and its pace, the
   * start lights and the guidance. `opp` is who the AI truck is (its rating sets its top speed and
   * its body is mounted by `mountOpponent`); `driverName` is the name on the HUD.
   */
  private async armHeat(opp: BracketTruck | null, label: string, roundName: string, driverName: string): Promise<void> {
    this.localLane = 0;                // a bracket/career heat never leaves the player's own lane
    this.heatLabel = label;
    this.roundName = roundName;
    this.playerTime = null;
    this.aiTime = null;
    this.playerRawTime = null;
    this.aiRawTime = null;
    this.winner = null;
    this.elapsed = 0;
    this.endT = 0;
    this.bracketShown = false;
    this.goFlash = 0;
    this.aiInvertedT = 0;
    this.aiBand = 1;
    this.runners = [
      newRunner(0, this.lanes[0].checkpoints.length, this.lanes[0].jumps.length),
      newRunner(1, this.lanes[Math.min(1, this.lanes.length - 1)].checkpoints.length,
        this.lanes[Math.min(1, this.lanes.length - 1)].jumps.length),
    ];
    // ---- THE START TREE IS ARMED HERE: the first lamp is the RED ('hold': nobody may fire) ----
    this.startLight = 'hold';
    this.startSeqT = 0;
    this.lightStateT = 0;
    this.playerReact = null;
    this.aiReact = null;
    this.playerFoul = false;
    this.foulT = 0;
    this.stagedLocked = false;
    this.stagedBaseS = 0;
    this.stagedPrevS = 0;
    this.greenS = [0, 0];
    this.penSeenP = 0;
    this.penSeenA = 0;
    // How long both trucks sit STAGED before the green. Drawn per heat (0.5-1.5 s) so the tree is
    // not a metronome, and derived from the bracket's own seed rather than Math.random() because
    // the sim is deterministic and the docs' audits depend on that.
    {
      const b = this.bracket;
      const j = b ? hash01(`${b.seed}:tree:${b.roundIdx}:${playerHeatIdx(b, b.roundIdx)}`) : 0.5;
      this.stagedHoldS = LIGHT_STAGED_MIN_S + (LIGHT_STAGED_MAX_S - LIGHT_STAGED_MIN_S) * clamp(j, 0, 1);
    }
    // Build the AI truck BEFORE the grid pass: ensureAi() parks it (it is born invisible and
    // must not be a collider), and placeOnGrid() is what unparks, shows and teleports it onto
    // lane 1 - which it can only do to a truck that already exists.
    this.ensureAi();
    this.placeOnGrid();
    if (this.ai) {
      this.aiDriver?.reset();
      resetAiAirAssist();
      resetAiRollover();
      this.aiRollFires = 0;
      this.aiRollLog = [];
      this.diag.aiRollFires = 0;
      this.aiInvertedT = 0;
      await this.mountOpponent(opp);
    }
    // the body swap above puts a fresh shell on the AI truck: assert the SECOND truck again, after
    // the swap, so the invariant covers what the player sees on lane 1. Only the AI: this runs
    // after an await, and the player's truck is mid-settle on its springs at that instant (measured
    // 0.9818 = 11 deg on a flat grid, back to 0.998 by lights-out) — the player is asserted at
    // grid-arm and again at lights-out.
    this.assertUpright('grid-arm+opponent', 'ai');
    // the AI's pace comes from the bracket rating: a 1.14 truck really is quicker
    const rating = opp && !opp.isPlayer ? clamp(opp.rating, 0.7, 1.3) : 1;
    // ...AND SO DOES ITS REACTION TIME. The AI is held on the brakes for `aiHoldS` after the green:
    // a 1.14-rated truck leaves in ~0.14 s, a 0.88-rated one in ~0.21 s. Without this a red light
    // would be a FREE WIN — you would simply leave first every time. [EST] Monster Jam publishes
    // no reaction time; the band and the reasoning are on AI_REACT_BASE. The AI never red-lights.
    this.aiHoldS = clamp(AI_REACT_BASE + (1 - rating) * AI_REACT_SPREAD, 0.05, 0.45);
    // ...and from its lane's own length: the two lanes are planned independently around the
    // level's gates, so one can be a few percent shorter (World Finals 25: 151.5 m against the
    // player's 157.3 m). Equal pace over unequal distance is not a fair heat, so the AI's top
    // speed is scaled by its own lane length / the player's: 3.7 % shorter lane, 3.7 % slower.
    // What counts is what is LEFT of each lane: a grid that walked forward to flat dirt has
    // already covered the shift (see gridSlot).
    const aiLaneLen = Math.max(1, this.lanes[Math.min(1, this.lanes.length - 1)].length - this.gridShift[1]);
    const playerLaneLen = Math.max(1, (this.lanes[0]?.length ?? aiLaneLen) - this.gridShift[0]);
    const laneBalance = clamp(aiLaneLen / Math.max(1, playerLaneLen), 0.85, 1.15);
    // THE RATING -> PACE MAP (aiDriver.ts ratingPace): the rating scales the top speed AND the
    // cornering budget, so a 1.14 opponent corners at 89 % of the tyres' grip where a 0.80 one
    // corners at 63 % — the top end alone is capped by the truck's own engine (~32 mph) and could
    // not tell them apart. `laneBalance` still trims the top end for an unequal lane.
    const pace = ratingPace(rating, { speed: AI_BASE_SPEED, cornerG: AI_TUNING.cornerG });
    // PER-TRACK AI CORNER BUDGET (racing.json `ai.cornerGScale`, written by tools/build_race_lanes.py).
    // A lane can be legal and still be past what the truck can hold: Houston 26 Fall's 11.5 m
    // west hairpin has the level's own rim whoop sitting on the arc, and at the stock 0.66 g the
    // AI lands from it, understeers and slides 7 m across the infield before it rejoins. 0.8x
    // there holds the arc (worst deviation 2.8 m) and laps FASTER (16.0 s against 16.8 s) because
    // it stops scrubbing the slide. Absent or 1.0 = the old behaviour, every other track unchanged.
    const aiScaleRaw = Number((this.layout as any)?.ai?.cornerGScale);
    const aiScale = Number.isFinite(aiScaleRaw) ? clamp(aiScaleRaw, 0.3, 1.5) : 1;
    // ...AND PER-TRACK JUMP BUDGET (racing.json `ai.crestG` / `ai.maxJump`): the gentle-crest margin
    // and the longest flight the jump plan will aim for. Absent = the stock tuning.
    const aiCrestRaw = Number((this.layout as any)?.ai?.crestG);
    const aiJumpRaw = Number((this.layout as any)?.ai?.maxJump);
    const tuning: Partial<AiTuning> = {
      maxSpeed: this.aiPaceOverride ?? pace.maxSpeed * laneBalance,
      cornerG: pace.cornerG * aiScale,
      ...(Number.isFinite(aiCrestRaw) ? { crestG: clamp(aiCrestRaw, 0.1, 4) } : {}),
      ...(Number.isFinite(aiJumpRaw) ? { maxJump: clamp(aiJumpRaw, 1, 60) } : {}),
      ...this.aiTuningOverride,            // probe overrides win
    };
    this.aiDriver = new AiDriver(
      this.lanes[Math.min(1, this.lanes.length - 1)].path,
      tuning,
      // the dirt height under the lane: what lets the driver see the ramps and plan the jump
      (x, z) => this.h.groundY(x, z),
    );
    this.diag.heatStarts++;
    this.phase = 'grid';
    this.diag.endT = 0;
    // THE START TREE IS THIS CLASS'S OWN (see the LIGHT_* constants and postStep): the Game's
    // countdown machine is stood down for a race heat (`raceMode`, and `raceCountdown` stays false
    // so net race keeps its own synchronised 3 s countdown).
    this.h.game.raceMode = true;
    this.h.game.raceCountdown = false;
    this.h.game.beginEvent([driverName], false);
    this.hud.setVisible(true);
    this.hud.showBracket(null);
    // the guidance comes up with the lights, so the player can read the lane while they wait
    this.guideNow = 0;
    this.syncGuidance();
    this.h.onHeatStart?.();
  }

  /** The bracket overlay's NEXT — start the next round (or the next heat inside this round). */
  async nextRound(): Promise<void> {
    const b = this.bracket;
    if (!b) return;
    this.hud.showBracket(null);
    if (b.done || b.playerOut || b.champion !== null) {
      // nothing left for the player: finish the bracket view and stop
      this.phase = 'done';
      return;
    }
    // the current round is resolved: move on
    if (b.roundIdx < b.rounds.length - 1) {
      advanceRound(b, b.roundIdx);
      b.roundIdx++;
    }
    saveBracket(b);
    await this.startHeat();
  }

  /** `__RACE.skipToRound(n)`: simulate the player's way to round n, then start its heat. */
  async skipToRound(n: number, force = false): Promise<void> {
    const b = this.bracket;
    if (!b) return;
    const target = clamp(Math.round(n), 0, b.rounds.length - 1);
    b.playerOut = false;
    b.outRound = null;
    b.champion = null;
    b.done = false;
    // reset every round from 0 so the skip is repeatable
    for (let r = 0; r < b.rounds.length; r++) {
      for (const h of b.rounds[r].heats) {
        h.timeA = null; h.timeB = null; h.winner = null; h.simulated = false;
        if (r > 0) { h.a = -1; h.b = -1; }
      }
    }
    for (let r = 0; r < target; r++) {
      const pi = playerHeatIdx(b, r);
      if (pi >= 0) {
        const h = b.rounds[r].heats[pi];
        const oppSlot = h.a === b.playerSlot ? h.b : h.a;
        const oppTime = simHeatTime(b, oppSlot, r, pi);
        // the player's simulated run: their measured pace, or a hair quicker when forced
        let myTime = simHeatTime(b, b.playerSlot, r, pi);
        if (force && myTime >= oppTime) myTime = oppTime * 0.97;
        const isA = h.a === b.playerSlot;
        decideHeat(b, h, isA ? myTime : oppTime, isA ? oppTime : myTime, true);
        resolveRound(b, r, pi);
      } else {
        resolveRound(b, r);
      }
      if (r < b.rounds.length - 1) advanceRound(b, r);
      if (b.playerOut) { b.roundIdx = r; saveBracket(b); this.phase = 'done'; this.showBracketNow(); return; }
    }
    b.roundIdx = target;
    saveBracket(b);
    await this.startHeat();
  }

  /** Record the player's driven heat result and roll the round on. */
  finishHeat(playerTime: number | null, aiTime: number | null, simulated = false): void {
    const b = this.bracket;
    if (!b) return;
    const round = b.rounds[b.roundIdx];
    const heatIdx = playerHeatIdx(b, b.roundIdx);
    if (round && heatIdx >= 0) {
      const h = round.heats[heatIdx];
      const playerIsA = h.a === b.playerSlot;
      decideHeat(b, h, playerIsA ? playerTime : aiTime, playerIsA ? aiTime : playerTime, simulated);
      // the player's measured pace anchors EVERY simulated heat in the bracket, this round's
      // included — so the field is always "as fast as the player was", never a mix of scales
      if (playerTime != null && playerTime > 0) b.basePace = playerTime;
      resolveRound(b, b.roundIdx, heatIdx);
      if (b.roundIdx < b.rounds.length - 1) {
        // a round still short of results (the player's heat was the last one) advances now
        const allDecided = round.heats.every((h2) => h2.winner !== null || h2.a < 0);
        if (allDecided) advanceRound(b, b.roundIdx);
      }
      if (b.roundIdx === b.rounds.length - 1) {
        b.champion = bracketChampion(b);
        b.done = b.champion !== null;
      }
    }
    saveBracket(b);
  }

  /** Is the finish line of lane `i` behind the truck (used by the tests' placement helpers). */
  laneFinish(laneIdx: number): { x: number; z: number; headingDeg: number } {
    const lane = this.lanes[Math.min(laneIdx, this.lanes.length - 1)];
    const p = pointAt(lane.path, lane.length);
    return { x: p.x, z: p.z, headingDeg: (Math.atan2(p.tx, p.tz) * 180) / Math.PI };
  }

  /** Tests only: set the race clock (the headless scripted run fakes its own pace). */
  setElapsedForTest(seconds: number): void {
    this.elapsed = Math.max(0, Number(seconds) || 0);
  }

  /**
   * Put the opponent's livery on the AI truck. The AI truck is a full `createTruck()` instance,
   * so it arrives wearing the player's truck body; here it is re-skinned as the truck it is
   * racing against. Same family = a livery swap on the mounted body (instant); a different
   * family = that family's shared body, cloned from its cached prototype.
   */
  private async mountOpponent(def: BracketTruck | null): Promise<void> {
    const ai = this.ai;
    if (!ai || !def || def.isPlayer) return;
    const root = ai.root;
    const shell = root.getObjectByName('shellGroup') as THREE.Group | null;
    // createTruck() kicked a tryHeroBody() off; wait for it to settle before touching the body
    if (shell) { try { await tryHeroBody(root, shell); } catch { /* keep what is mounted */ } }
    const list = this.catalog && this.catalog.length ? this.catalog : FALLBACK_TRUCKS;
    const want = list.find((d) => d.id === def.id) ?? null;
    if (!want) return;
    // the truck that rows on lane 1 wears ITS OWN engine layout — the AI is a full createTruck()
    // instance and would otherwise run the player's garage pick (docs/ENGINE-LAYOUT-STALE.md)
    this.aiDefId = want.id;
    try { ai.applyEnginePlacement(enginePlacementOf(want)); } catch (e) { console.warn('[race] opponent layout', e); }
    try {
      const mounted = root.children.find((c) => c.name === 'heroBody') ?? null;
      if (mounted && skinFits(mounted, want)) {
        const applied = await applyTruckSkin(mounted, want);
        this.aiLiveryId = def.id;
        if (applied.length) return;
      }
      const inst = await loadTruckBodyInstance(want, {});
      if (!inst) return;
      const body = inst.root;
      body.name = 'heroBody';
      body.position.set(0, (TRUCK as any).bodyBottom - TRUCK.originHeight, 0);
      if (body.userData) (body.userData as any).mjDispose = inst.dispose;
      tuneBodyMaterials(body);
      if (mounted) {
        mounted.removeFromParent();
        disposeTruckBody(mounted);
      }
      root.add(body);
      if (shell) shell.visible = false;
      this.aiLiveryId = def.id;
    } catch (e) {
      console.warn('[race] could not put the opponent livery on the AI truck', e);
    }
  }
  /** Which livery the AI truck is wearing right now. */
  get aiLivery(): string | null { return this.aiLiveryId; }

  /**
   * PROBE HOOK (`__RACE.aiTune`): pin the AI's pace and/or retune its driver. The bracket draws a
   * rating per heat and the career maps its own strength onto that, so a before/after audit of the
   * same track is only comparable with the pace held still. `maxSpeed` pins the top speed (null
   * clears it: back to rating x lane balance); `tuning` merges over `AI_TUNING` for the NEXT heat
   * (null clears); the driver a live heat already built is rebuilt in place so a run in progress
   * picks the change up. Gameplay never calls this, and nothing here bypasses the truck's physics:
   * it only writes the two fields `armHeat()` reads.
   */
  aiTune(patch: { maxSpeed?: number | null; tuning?: Partial<AiTuning> | null } = {}): any {
    if (patch && 'maxSpeed' in patch) {
      const v = Number(patch.maxSpeed);
      this.aiPaceOverride = patch.maxSpeed === null || !Number.isFinite(v) ? null : clamp(v, 2, 40);
    }
    if (patch && 'tuning' in patch) {
      this.aiTuningOverride = patch.tuning && typeof patch.tuning === 'object' ? { ...patch.tuning } : {};
    }
    const lane = this.lanes[Math.min(1, this.lanes.length - 1)];
    if (lane && this.aiDriver) {
      const prev = this.aiDriver;
      const maxSpeed = this.aiPaceOverride ?? prev.tuning.maxSpeed;
      this.aiDriver = new AiDriver(
        lane.path,
        { ...prev.tuning, ...this.aiTuningOverride, maxSpeed },
        (x, z) => this.h.groundY(x, z),
      );
      this.aiDriver.seedSteer(prev.info.steer);
    }
    return {
      paceOverride: this.aiPaceOverride,
      tuningOverride: { ...this.aiTuningOverride },
      driver: this.aiDriver ? { ...this.aiDriver.tuning } : null,
    };
  }

  /** The dirt height under a world point — the sampler the AI's jump plan reads (`__RACE.groundY`). */
  groundYAt(x: number, z: number): number {
    return this.h.groundY(x, z);
  }

  /**
   * THE TURN ALLOWANCE THIS HEAT IS JUDGED AGAINST (`__RACE.allowance()`): per lane, the
   * straight-line threshold, the corner maximum, and the s ranges where the swing actually
   * raises the limit — plus `at(s)` to read the table the way the judge does. Probes only; the
   * judge reads `lane.turnAllow` directly.
   */
  allowanceReport(): any {
    return this.lanes.map((l, i) => {
      const t = l.turnAllow;
      const base = l.turnAllowBase;
      let maxAt = 0, maxV = -1;
      for (let k = 0; k < t.length; k++) if (t[k] > maxV) { maxV = t[k]; maxAt = k * TURN_ALLOW_DS; }
      // the s ranges where the swing is worth naming (>= 5 cm above the straight threshold)
      const runs: Array<{ s0: number; s1: number; max: number; atS: number }> = [];
      let start = -1, runMax = 0, runAt = 0;
      for (let k = 0; k <= t.length; k++) {
        const over = k < t.length && t[k] > base + 0.05;
        if (over) {
          if (start < 0) { start = k; runMax = 0; runAt = k * TURN_ALLOW_DS; }
          if (t[k] > runMax) { runMax = t[k]; runAt = k * TURN_ALLOW_DS; }
        } else if (start >= 0) {
          runs.push({ s0: +(start * TURN_ALLOW_DS).toFixed(2), s1: +((k - 1) * TURN_ALLOW_DS).toFixed(2),
            max: +runMax.toFixed(2), atS: +runAt.toFixed(2) });
          start = -1;
        }
      }
      return {
        lane: i, length: +l.length.toFixed(2), halfWidthM: l.halfWidthM,
        baseM: +base.toFixed(2), maxM: +maxV.toFixed(2), maxAtS: +maxAt.toFixed(2),
        samples: t.length, ds: TURN_ALLOW_DS,
        corners: runs,
        /** the whole table, rounded to cm — probes only, so a host can replay the judge offline */
        tableCm: Array.from(t, (v) => Math.round(v * 100)),
        at: (s: number): number => {
          const f = s / TURN_ALLOW_DS;
          const k = f <= 0 ? 0 : f >= t.length - 1 ? t.length - 1 : (f | 0);
          return +t[k].toFixed(3);
        },
      };
    });
  }

  /** The AI driver's measured lane + speed plan (`__RACE.aiProfile()`): probes and audits. */
  aiProfile(step = 2): any {
    return this.aiDriver ? this.aiDriver.profileInfo(step) : null;
  }

  /** A point at arc distance `s` on lane `i`, with the lane's heading there. */
  lanePoint(laneIdx: number, s: number): { x: number; z: number; headingDeg: number } {
    const lane = this.lanes[Math.min(laneIdx, this.lanes.length - 1)];
    const p = pointAt(lane.path, s);
    return { x: p.x, z: p.z, headingDeg: (Math.atan2(p.tx, p.tz) * 180) / Math.PI };
  }

  // ------------------------------------------------------------------ the step ---

  /**
   * THE OTHER TRUCK AS AN OBSTACLE for the AI's driver (see aiDriver.ts's AVOIDANCE note): its
   * world position and its signed forward speed. Two Jolt getters and no telemetry — this runs
   * every fixed step. null when there is no second truck (or its body is gone).
   */
  private opponentHint(): { x: number; z: number; speed: number } | null {
    const p = this.h.player;
    if (!p || !p.body) return null;
    try {
      const bp = p.body.GetPosition();
      const bq = p.body.GetRotation();
      const qx = bq.GetX(), qy = bq.GetY(), qz = bq.GetZ(), qw = bq.GetW();
      const fx = 2 * (qx * qz + qw * qy);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      const lv = p.body.GetLinearVelocity();
      const speed = fx * lv.GetX() + fz * lv.GetZ();
      return { x: bp.GetX(), z: bp.GetZ(), speed: Number.isFinite(speed) ? speed : 0 };
    } catch {
      return null;
    }
  }

  /** BEFORE ctx.jolt.Step(): drive the AI truck for this fixed step. */
  preStep(dt: number): void {
    const ai = this.ai;
    if (!ai) return;
    this.diag.steps++;
    // NET RACE: the second truck is another device's truck, drawn from its pose stream — nothing
    // here drives or simulates it (netplay writes its root transform once per frame).
    if (this.netMode) { ai.drive(0, 0, 1, 1); return; }
    if (!this.live) { ai.drive(0, 0, 1, 1); return; }
    latchPrevTransform(ai);
    if (this.phase === 'grid') {
      // held on the line with the player: brakes + handbrake, engine on the limiter
      ai.drive(0, 0, 1, 1);
      return;
    }
    // THE AI'S OWN REACTION TIME: the same hold carries `aiHoldS` past the green, so the player
    // cannot win every start by leaving first. The brake hold is already measured to hold the
    // truck to 0.046 m of drift, so this costs the AI nothing but the tenth of a second it is
    // meant to cost. (The AI never red-lights — see AI_REACT_BASE.)
    if (this.elapsed < this.aiHoldS) {
      ai.drive(0, 0, 1, 1);
      return;
    }
    // ONE telemetry read per step: the pose, the air assist and the rollover carry all read it
    try { this.aiTel = ai.telemetry(); } catch { this.aiTel = null; }
    const pose = this.poseOf(ai, this.aiTel);
    this.aiPoseNow = pose;
    // THE HEAT IS OVER — brake to a stop on the lane instead of driving off into the arena
    // furniture (the driver would otherwise follow the lane's last tangent for ever).
    //
    // There are TWO ways a heat ends and they are the same from here on:
    //   - the AI has crossed the line (aiTime !== null), or
    //   - the heat was CALLED while it was still out there: the player's time plus HEAT_GRACE,
    //     or HEAT_TIMEOUT, which lands in phase 'done' with aiTime still null (a DNF).
    // Both get the SAME posture: the AI truck brakes where it stands, on its own lane, and the
    // driver is never handed the pedals again. Nothing in the race may move that truck after the
    // flag — no re-spot (aiSafety() returns at its first line once a time is in and is not called
    // at all in 'done'), no snap to the finish point, and no grid until the round really advances.
    // The unfinished case is spelled out here because `syncRunner()` only runs while the heat is
    // LIVE: `runners[1].s` is frozen at the value it had when the heat ended, so a driver aiming
    // at `s + look` would be aiming at a stale point on the lane, and the result screen's aiFrac
    // would follow the truck away from the value the heat was scored on.
    if (this.aiTime !== null || this.phase === 'done') {
      const v = Math.abs(pose.speed);
      if (v > 1.2) ai.drive(0, 0, 1, 0);
      else ai.drive(0, 0, 1, 1);
      return;
    }
    const lane = this.lanes[Math.min(1, this.lanes.length - 1)];
    const r = this.runners[1];
    const out = this.aiDriver
      ? this.aiDriver.update(dt, pose, r.s, this.aiBand, this.opponentHint())
      : { forward: 0, right: 0, brake: 1, handbrake: 0 };
    ai.drive(out.forward, out.right, out.brake, out.handbrake);
    // THE AI'S AIR / ATTITUDE ASSIST (racing.ts, right where main.ts runs the player's
    // applyAirPitch): a truck with a wheel on the dirt is never touched; one that is off it
    // gets a torque about its own lateral axis holding the landing attitude and a roll damper.
    aiAirAssistStep(dt, ai.body, pose.grounded, this.h.groundY, this.h.ctx.Jolt);
    // ...AND THE AI'S OWN ROLLOVER CARRY (rolloverAssist.ts, the second instance — the player's
    // is driven from main.ts's stepPhysics). Same slot, same body data: a truck that trips on
    // landing and rolls over gets the same carry a human gets, and the driver having lifted off
    // the pedals (aiDriver.ts tumbleUpY) is what lets it work.
    aiRollover.step(dt, ai, this.aiTel, this.h.groundY, this.h.ctx.Jolt);
    this.noteAiRollover();
    this.diag.aiSteps++;
  }

  /**
   * Put a lamp up on the start tree. One lamp at a time: a real tree shows a STATE, never a count
   * of how many bulbs are lit, and the clock it drives is the seconds spent in this state.
   */
  private setStartLight(l: RaceStartLight): void {
    if (this.startLight === l) return;
    this.startLight = l;
    this.lightStateT = 0;
  }

  /**
   * THE RED LIGHT — leave the line before the green and the run is DISQUALIFIED.
   *
   * Monster Jam's own glossary: "RED LIGHT: Leave the starting line before the light turns green,
   * resulting in disqualification." Not a time penalty (that is the 5-second obstacle rule) and not
   * a re-run (re-runs belong to a production fault, like the Anaheim 2025 tree that failed to go
   * green). The 2019 World Finals final was decided by exactly this call.
   *
   * WHERE THE MEASUREMENT COMES FROM. `runners[0].s` is already computed on every grid frame
   * (syncRunner -> projectOnPath) — the player's arc length along its own lane, for free.
   *
   * THE TRAP, MEASURED. The naive test `s > 0` is WRONG and so is a naive "is it moving" test: the
   * truck SETTLES onto its springs, and on the slope grid `glendale-wf-racing` that settle is
   * 1.13 m FORWARD in the first 0.8 s at a peak of ~2.4 m/s — as fast as a gentle launch — after
   * which it is at rest to the millimetre. That is why the first cut of this function red-lit a
   * truck whose driver never touched anything. Two independent tests, so that neither the settle
   * nor a re-park can beat it:
   *
   *  (a) THE LINE. From 'staged' on (1.4 s in, after the settle has finished) the truck's standing
   *      position is LOCKED as the baseline, and never re-based again: 0.35 m of travel after that
   *      is a launch (RED_LIGHT_TRAVEL_M: 0.37 s of a 5.2 m/s2 launch). Locking late and never
   *      re-basing is what makes it immune to the settle — the settle is over before the lock.
   *  (b) THE SLOT. At ANY time before the green a truck may not be found more than its own grid
   *      slot's RELIEF + 0.35 m up the lane. The relief is the measured height range under the tyre
   *      envelope of that slot (glendale 1.697 m, flat grids 0.00-0.03 m) and it is the bound on
   *      how far a truck can settle into it (1.13 m measured there). This is also what closes the
   *      loophole in (a): floor it, stop 3 m up the lane before the lock, and the lock would
   *      happily record the new position as "the line" — but 3 m is not inside the slot.
   *
   * A truck that rolls BACKWARD is not judged: the grid is not a staging beam, and on a slope a
   * truck off the brakes rolls back by itself (which is the real Musawwir foul; recorded as a
   * deliberate difference, docs/MONSTER-JAM-RACING-RULES.md §A3).
   */
  private checkRedLight(dt: number): void {
    const r = this.runners[0];
    if (!r) return;
    const s = r.s;
    if (this.playerFoul) return;                                    // already called
    // ---- (b) THE SLOT: never further up the lane than the slot's own relief + 0.35 m ----
    const grid = this.gridSlots[0];
    if (grid) {
      const relief = Math.max(0, Number(grid.relief) || 0);
      if (s > this.gridShift[0] + relief + RED_LIGHT_TRAVEL_M) {
        this.redLight();
        return;
      }
    }
    // ---- (a) THE LINE: locked once the truck is standing still at or after 'staged' ----
    const dS = Math.abs(s - this.stagedPrevS);
    this.stagedPrevS = s;
    if (this.startSeqT < LIGHT_HOLD_S + LIGHT_FIRE_S) return;       // 'staged' starts the judge
    if (!this.stagedLocked) {
      // the first STILL frame in 'staged' is the line. A truck already moving never locks here —
      // (b) and the frame-to-frame growth of `s` catch it.
      if (dS <= STAGED_STILL_V * Math.max(dt, 1e-4)) {
        this.stagedLocked = true;
        this.stagedBaseS = s;
      }
      return;
    }
    if (s - this.stagedBaseS > RED_LIGHT_TRAVEL_M) this.redLight();
  }

  /** The foul itself: no pass is recorded, the other truck still gets its run. */
  private redLight(): void {
    if (this.playerFoul) return;
    this.playerFoul = true;
    this.foulT = this.elapsed;
    this.setStartLight('foul');
    const r = this.runners[0];
    // NO TIME IS RECORDED. `playerTime` stays null, which is the shape the whole rest of the race
    // is already built for: endHeat() gives the win to the other truck, decideHeat()'s
    // `timeA == null` path advances it with no bracket change at all, and the career hook reads
    // `dnf: true`. The truck may still drive its run out — the time is simply void.
    r.finished = false;
    r.time = null;
    this.playerTime = null;
    this.playerRawTime = null;
    const over = this.stagedLocked ? this.runners[0].s - this.stagedBaseS : this.runners[0].s - this.gridShift[0];
    console.info(`[race] RED LIGHT — the player left the line ${over.toFixed(2)} m before the green: DISQUALIFIED (no time recorded)`);
    this.hud.banner('RED LIGHT — DISQUALIFIED', 'lose');
  }

  /** AFTER the step (and after afterStep's reads): clock, progress, finish, HUD. */
  postStep(dt: number): void {
    if (!this.active || !this.lanes.length) return;
    if (this.netMode) { this.netPostStep(dt); return; }
    // the on-track guidance lives exactly as long as a heat is on the line / running
    this.syncGuidance();
    const player = this.h.player;
    const ai = this.ai;
    // ---- THE START TREE: hold -> fire -> staged -> GREEN. THE RACE OWNS THE GO NOW. -----------
    // It used to be the Game's 3-2-1 countdown that flipped this phase. That was wrong twice over:
    // Monster Jam runs a traffic light and has no countdown at all (see LIGHT_HOLD_S), and
    // `Game.update`'s countdown branch runs BEFORE its own `if (this.raceMode) return;`, so
    // raceMode never guarded it. The tree is this class's own machine now, and `game.phase` is set
    // to 'running' AT THE GREEN — that assignment is what opens the player's pedals (main.ts gates
    // `truck.drive` on `game.phase === 'running'`) and what makes main.ts's own lights-out upright
    // check run one step later, exactly as it did before.
    if (this.phase === 'grid') {
      this.startSeqT += dt;
      this.lightStateT += dt;
      const stagedAt = LIGHT_HOLD_S + LIGHT_FIRE_S;
      const greenAt = stagedAt + this.stagedHoldS;
      if (this.startSeqT >= greenAt) {
        // ---- GREEN: the only thing that starts the clock ----
        this.setStartLight('green');
        this.phase = 'racing';
        this.elapsed = 0;
        this.goFlash = 1.6;
        // each truck's `s` at the instant of green: the baseline its reaction time is measured from
        this.greenS = [this.runners[0].s, this.runners[1].s];
        this.h.game.phase = 'running';
        this.assertUpright('lights-out');
      } else {
        // The tree's current lamp. `foul` holds the RED lamp up until the green: the tree still
        // runs to its green (the other driver is entitled to the same start signal), it is the
        // offender whose run is already void.
        this.setStartLight(this.playerFoul ? 'foul'
          : (this.startSeqT >= stagedAt ? 'staged' : (this.startSeqT >= LIGHT_HOLD_S ? 'fire' : 'hold')));
        // keep the runners glued to the grid while everyone waits for the lights (and fall
        // through to the HUD update so the start tree lights up)
        this.syncRunner(0, false, dt);
        this.checkRedLight(dt);
        // the AI's DRAWN root has to follow its body while the lights are on too (it was frozen on
        // the teleport pose until GO, so a truck settling on its springs looked like a floating one)
        // ...AND ITS RUNNER HAS TO BE PROJECTED TOO. The reaction baseline at the green is each
        // truck's `s` AT THAT INSTANT (`greenS`), and without a grid-time projection the AI's is a
        // stale 0 — measured: the AI read a reaction of 0.008 s (its settle's few centimetres
        // crossing the 0.05 m epsilon on the first frame) on the two layouts whose grid sits on a
        // bank. detect is false here, so this is one projection and nothing else.
        if (ai) {
          readBodyTransform(ai);
          this.syncRunner(1, false, dt);
        }
      }
    }
    if (this.goFlash > 0) this.goFlash = Math.max(0, this.goFlash - dt);

    if (this.phase === 'racing') {
      this.elapsed += dt;
      this.syncRunner(0, true, dt);
      if (ai) {
        readBodyTransform(ai);
        this.syncRunner(1, true, dt);
        this.aiSafety(dt);
        this.updateBand();
      } else {
        // no AI truck (should not happen): the heat is the player's alone
        if (this.aiTime === null && this.playerTime !== null) this.aiTime = this.playerTime + 1;
      }
      // ---- REACTION TIME: seconds from the green light to the first forward motion ----
      // Measured, SHOWN, and never judged: the real clock starts at the green, so a good reaction
      // is already worth time on the board. Monster Jam publishes no reaction time at all, so this
      // is the drag-racing definition and nothing more (REACT_EPS_M of travel off the green
      // baseline). The AI's is its own hold (aiHoldS), which is what makes a red light a choice.
      if (this.playerReact === null && this.runners[0].s > this.greenS[0] + REACT_EPS_M) {
        this.playerReact = this.elapsed;
        this.runners[0].react = this.elapsed;
      }
      if (ai && this.aiReact === null && this.runners[1].s > this.greenS[1] + REACT_EPS_M) {
        this.aiReact = this.elapsed;
        this.runners[1].react = this.elapsed;
      }
      // ---- A PENALTY IS ANNOUNCED ONCE, like the officials call it ----
      {
        const p = this.runners[0].penS, a2 = this.runners[1].penS;
        if (p > this.penSeenP) {
          const k = this.runners[0].penalties[this.runners[0].penalties.length - 1];
          this.hud.banner(k?.kind === 'outOfLane' ? '5-SECOND PENALTY — OUT OF LANE' : '5-SECOND PENALTY — MISSED RAMP', 'info');
          this.penSeenP = p;
        } else if (a2 > this.penSeenA) {
          const k = this.runners[1].penalties[this.runners[1].penalties.length - 1];
          this.hud.banner(k?.kind === 'outOfLane' ? '5-SECOND PENALTY — OUT OF LANE' : '5-SECOND PENALTY — MISSED RAMP', 'info');
          this.penSeenA = a2;
        }
      }
      // ---- finish ----
      const pr = this.runners[0];
      if (this.elapsed >= HEAT_TIMEOUT) this.endHeat();
      else if (this.playerFoul) {
        // THE RED LIGHT DECIDED THIS HEAT. The player has no time and never will: the heat is over
        // the moment the other truck posts one (or after the grace clock, if it cannot finish) —
        // which is also what gives the bracket a real time for the AI rather than a null.
        if (this.aiTime !== null || this.elapsed - this.foulT >= HEAT_GRACE) this.endHeat();
      } else if (this.playerTime !== null && this.aiTime !== null) this.endHeat();
      else {
        // one truck is home and the other is not: give it HEAT_GRACE, then call it a DNF
        const first = this.playerTime !== null ? this.playerTime : this.aiTime;
        if (first !== null && this.elapsed - first >= HEAT_GRACE) this.endHeat();
      }
      void pr;
    } else if (this.phase === 'done') {
      // the player may keep driving; the AI parks itself
      this.endT += dt;
      if (!this.bracketShown && this.endT >= FINISH_HOLD) this.showBracketNow();
      if (ai) readBodyTransform(ai);
    }
    // ---- HUD (throttled: 12 Hz is plenty for numbers a human reads) ----
    this.hudT += dt;
    if (this.hudT >= 1 / 12) {
      this.hudT = 0;
      this.hud.update(this.view());
    }
  }

  /**
   * Build the on-track guidance for the layout that was just resolved: the start/finish gate
   * panels, the player's lane ribbon, the floating chevrons and the next-gate beacon. A few
   * hundred vertices, built once per bracket, visual only — nothing here has a collider, so
   * the truck drives straight through the gate. Hidden until a heat is live.
   */
  private buildGuidance(): void {
    // the ribbon, the chevrons and the gate panels are drawn on the lane the LOCAL truck drives:
    // lane 0 in a bracket/career heat, and lane 1 for a net-race GUEST (see localLane)
    const lane0 = this.lanes[this.myLane()] ?? this.lanes[0];
    const layout = this.layout;
    if (!lane0 || !layout) return;
    const lane1 = this.lanes[this.oppLane()] ?? this.lanes[Math.min(1, this.lanes.length - 1)];
    const fin = lane0.finish;
    // Which way does the truck actually arrive at the line? A layout's shared finishLine
    // carries its own heading, and on World Finals 25 that heading (270 deg) points the panel's
    // face AWAY from the lane's approach — the player would read FINISH in a mirror. The lane's
    // own last 8 m settle it: if the chord into the finish opposes the plane's normal, flip the
    // plane (the line is the same, the left/right and the text just come out the right way round).
    let fnx = fin.nx, fnz = fin.nz, ftx = fin.tx, ftz = fin.tz;
    {
      const endP = pointAt(lane0.path, lane0.length);
      const prevP = pointAt(lane0.path, Math.max(0, lane0.length - 8));
      const ax = endP.x - prevP.x, az = endP.z - prevP.z;
      if (ax * fnx + az * fnz < 0) { fnx = -fnx; fnz = -fnz; ftx = -ftx; ftz = -ftz; }
    }
    const finish: GuidancePlane = {
      x: fin.px, z: fin.pz, nx: fnx, nz: fnz, tx: ftx, tz: ftz,
      half: Math.max(4, fin.half),
    };
    // how far apart the two lanes are AT THE FINISH LINE, measured ALONG the finish line: the
    // panel is sized to cover both lanes plus a margin. NOT the two lanes' finish POINTS: on a
    // closed arena oval lane 1 starts (and so finishes) half a lap away on the OTHER SIDE of the
    // circuit (tools/build_race_lanes.py `grid`), and its own finish point would size the gate
    // for a 50 m panel. The candidate points are lane 1's own finish and every waypoint of it:
    // the one NEAREST the line is what the panel has to cover. On an open start -> finish layout
    // that is exactly lane 1's finish point, so the panel is unchanged there.
    let laneSpan = 0;
    if (lane1 && lane1 !== lane0) {
      let bx = lane1.def.finish[0], bz = lane1.def.finish[1];
      let best = Math.hypot(bx - finish.x, bz - finish.z);
      for (const p of lane1.path.pts) {
        const d = Math.hypot(p.x - finish.x, p.z - finish.z);
        if (d < best) { best = d; bx = p.x; bz = p.z; }
      }
      laneSpan = Math.abs((bx - finish.x) * finish.tx + (bz - finish.z) * finish.tz);
    }
    // the start line as a plane (heading 0 = +Z, 90 = +X, the engine's yaw convention)
    let start: GuidancePlane | null = null;
    const sl = layout.startLine;
    if (sl && sl.width > 0) {
      const h = (sl.headingDeg * Math.PI) / 180;
      let nx = Math.sin(h), nz = Math.cos(h);
      // ...same orientation guard as the finish line: face the lane's own direction of travel
      const p0 = pointAt(lane0.path, 0.5);
      const p1 = pointAt(lane0.path, 6);
      if ((p1.x - p0.x) * nx + (p1.z - p0.z) * nz < 0) { nx = -nx; nz = -nz; }
      start = {
        x: (sl.a[0] + sl.b[0]) / 2, z: (sl.a[1] + sl.b[1]) / 2,
        nx, nz, tx: -nz, tz: nx, half: Math.max(4, sl.width / 2),
      };
    }
    // the chevron lookahead wraps on ONE lap, not on the whole race — and only on a lane that
    // actually closes: an authored start -> finish lane is open, so its arrows must run out at
    // the finish line instead of wrapping round to the grid
    const closed = !!lane0.closed;
    this.guide.build({
      lanes: [{
        path: lane0.path, length: lane0.length, lapLength: lane0.lapLength,
        laps: lane0.laps, closed,
        // THE MANDATORY OBSTACLES go out to the overlay so the two WHITE LINES are painted where
        // the 5-second rule is judged: an invisible judged line reads as random.
        jumps: lane0.jumps,
        checkpoints: lane0.checkpoints.map((c) => ({
          s: c.s, x: c.plane.px, z: c.plane.pz,
          nx: c.plane.nx, nz: c.plane.nz, tx: c.plane.tx, tz: c.plane.tz,
        })),
      }],
      finish, start, laneSpan,
    });
    this.guideNow = 0;
    this.syncGuidance();
  }

  /** What the guidance built and what it costs (draw calls / tris) — `__RACE.guidance()`. */
  guidanceStats() {
    return this.guide.stats();
  }

  /** The gate the player is driving for right now (tests + `__RACE.guidance()`). */
  nextGateNow() {
    return this.guide.nextGate(this.runners[0].s);
  }

  /** The guidance is on screen only while a heat is on the line or running. */
  private syncGuidance(): void {
    const on = this.live;
    if (on === this.guideOn) return;
    this.guideOn = on;
    this.guide.setVisible(on);
    if (on) this.guideNow = 0;
  }

  /** Once per rendered frame: animate the guidance. Skipped entirely when it is hidden. */
  private updateGuidance(): void {
    if (!this.guideOn) return;
    const now = performance.now();
    const dt = this.guideNow ? (now - this.guideNow) / 1000 : 0.016;
    this.guideNow = now;
    this.guide.update(dt, this.runners[0].s);
  }

  /** Once per rendered frame: interpolate + update the AI truck's wheels. */
  syncVisual(alpha: number): void {
    this.updateGuidance();
    // NET RACE / net freestyle: the second truck is the remote ghost and netplay positions it.
    if (this.externalGhost) return;
    const ai = this.ai;
    if (!ai || !ai.root.visible) return;
    applyInterpolatedTransform(ai, alpha);
    ai.updateWheels();
    if (this.aiGuard) {
      try { this.aiGuard.update(1 / 60); } catch { /* cosmetic only */ }
    }
  }

  /** Did anything that casts a shadow move? (main.ts's shadow-map reuse asks.) */
  castsMoved(): boolean {
    if (this.externalGhost) return false;      // netplay answers for the ghost's shadow
    const ai = this.ai;
    if (!ai || !ai.root.visible) return false;
    const p = ai.root.position, q = ai.root.quaternion;
    const m = this.aiMark;
    if (Math.abs(p.x - m.x) < 0.01 && Math.abs(p.y - m.y) < 0.01 && Math.abs(p.z - m.z) < 0.01
      && Math.abs(q.x - m.qx) < 0.002 && Math.abs(q.y - m.qy) < 0.002
      && Math.abs(q.z - m.qz) < 0.002 && Math.abs(q.w - m.qw) < 0.002) return false;
    m.x = p.x; m.y = p.y; m.z = p.z;
    m.qx = q.x; m.qy = q.y; m.qz = q.z; m.qw = q.w;
    return true;
  }

  // ------------------------------------------------------------------ net race ---
  // NET RACE (src/netplay.ts): BOTH trucks are human, on their own device, on the same track.
  // This side drives ITS OWN LANE exactly like a bracket heat (same grid slot, same guidance, same
  // finish plane) and the other device's truck is a GHOST drawn on the other lane — no collision,
  // no AI, no bracket. WHICH lane is this device's is netplay's `netRaceLane()`: the host takes
  // lane 0 (the regular player spot) and the guest lane 1 (the spot the AI starts from), so the
  // two humans start on the two DIFFERENT grid slots a single-player heat uses instead of both
  // straddling the player's own slot. The host decides every round; this class only reports its
  // own finish time.

  /** Start (or restart) one net round: grid on THIS device's lane, lights held until `startAt` (perf.now). */
  async startNetHeat(opts: { round: number; peerName: string; startAt?: number }): Promise<{ ok: boolean; error?: string }> {
    const trackId = this.h.trackId;
    try {
      this.layout = await resolveRacingLayout(trackId, this.h.track);
    } catch (e) {
      return { ok: false, error: String(e) };
    }
    this.lanes = buildLaneRuns(this.layout);
    // the lane comes FIRST: buildGuidance() draws the ribbon / chevrons / gates on the local lane
    this.localLane = netRaceLane();
    this.buildGuidance();
    this.bracket = null;
    this.active = true;
    this.netMode = true;
    this.netRound = Math.max(1, Math.round(opts.round) || 1);
    this.netPeerName = opts.peerName || 'PEER';
    this.netPeerTime = null;
    this.netPeerFrac = 0;
    this.netReported = false;
    this.netStartAt = opts.startAt ?? 0;
    this.roundName = 'NET RACE';
    // an N-player BRACKET heat says which heat it is; a 2-device duel keeps its best-of-3 label
    this.heatLabel = netHeatLabel() || `ROUND ${this.netRound} · BEST OF 3`;
    this.playerTime = null;
    this.aiTime = null;
    this.winner = null;
    this.elapsed = 0;
    this.endT = 0;
    this.goFlash = 0;
    this.bracketShown = true;          // never pop the bracket overlay in a net match
    this.aiInvertedT = 0;
    // ---- WHO IS ON WHICH GRID SLOT: host = lane 0 (the regular player spot), guest = lane 1
    // (the spot the AI starts from). Both devices derive it from the role, so both agree, and
    // each side's own truck stands on one of the two slots a single-player heat's trucks use.
    const mine = this.myLane(), theirs = this.oppLane();
    this.runners = [
      newRunner(mine, this.lanes[mine].checkpoints.length),
      newRunner(theirs, this.lanes[theirs].checkpoints.length),
    ];
    this.ensureAi();
    this.parkAi();                     // the second truck is the ghost: no physics, no AI driver
    this.externalGhost = true;
    // THE SAME TWO SLOTS A BRACKET HEAT USES (`gridSlotsForHeat`: both lanes at the same flat
    // offset along them), one each — so a net race's grid IS the single-player grid, not each
    // lane's own flat spot, which can differ by a metre along the lane.
    const pair = this.gridSlotsForHeat();
    const g0 = pair[mine] ?? this.gridSlot(mine);
    // BOTH slots are recorded, indexed by lane: ours is where our truck stands, the other is the
    // slot the peer's truck stands on (nothing here moves a body — the ghost is streamed).
    this.gridSlots = [];
    this.gridSlots[mine] = g0;
    this.gridSlots[theirs] = pair[theirs] ?? this.gridSlot(theirs);
    this.gridShift = [0, 0];
    this.gridShift[mine] = g0.s;
    this.noteGridSlope([g0]);
    this.h.placePlayer(g0.x, g0.z, g0.headingDeg);
    this.runners[0].px = g0.x;
    this.runners[0].pz = g0.z;
    this.runners[0].s = g0.s;
    this.assertUpright('net-grid-arm');
    this.phase = 'grid';
    this.h.game.raceMode = true;
    // NET RACE KEEPS THE GAME'S 3 s COUNTDOWN: the two devices hold it at 3.0 until their agreed
    // start instant and use the flip to 'running' as the starting gun (netPostStep). A single-player
    // heat does the opposite — it owns the traffic light itself (see Race.postStep).
    this.h.game.raceCountdown = true;
    this.h.game.beginEvent(['You'], false);
    this.hud.setVisible(true);
    this.hud.showBracket(null);
    this.guideNow = 0;
    this.syncGuidance();
    this.h.onHeatStart?.();
    return { ok: true };
  }

  /** Leave the net race (park the ghost, drop the race HUD, give freestyle the game back). */
  stopNetHeat(): void {
    if (!this.netMode) return;
    this.netMode = false;
    this.localLane = 0;
    this.externalGhost = false;
    this.netStartAt = 0;
    this.active = false;
    this.phase = 'idle';
    this.parkAi();
    this.guide.setVisible(false);
    this.guideOn = false;
    this.hud.setVisible(false);
    this.hud.showBracket(null);
    if (this.h.game.phase === 'countdown' || this.h.game.phase === 'running') this.h.game.phase = 'menu';
    this.h.game.raceMode = false;
    this.h.game.raceCountdown = false;
  }

  /**
   * The second truck, for netplay's ghost (built lazily the first time it is asked for).
   *
   * A PURE accessor on purpose: main.ts's shadow check asks for it every frame
   * (worldCastsMoved -> netplay.castsMoved -> hooks.ghostTruck), so claiming the truck here would
   * hand the AI's own visual to netplay for the whole session — which froze the AI truck on its
   * grid slot in a SINGLE-PLAYER bracket heat while its body raced the lane (measured: body at
   * z 61.5 with aiTime 8.23 s, drawn truck still at the grid — pre-existing since the hidden-ghost
   * fix started asking for the ghost at boot). Ownership is claimed where a net ghost actually
   * exists: claimGhost() for a freestyle watch, startNetHeat() for a net race.
   */
  ensureGhost(): Truck | null {
    // ensureAi() parks the truck, so the ghost is a pose-driven visual only: netplay writes
    // root.position / quaternion (applyGhost) and turns it visible, with no collider in the world.
    this.ensureAi();
    return this.ai;
  }

  /** Take the second truck for the net ghost (netplay is about to draw it): see ensureGhost(). */
  claimGhost(): Truck | null {
    const t = this.ensureGhost();
    this.externalGhost = true;
    return t;
  }

  /**
   * NET GHOST BODY: put the truck the OTHER device picked on the ghost (src/netplay.ts streams the
   * id in its handshake and on every change).
   *
   * The second truck is a real `createTruck()`, so it is born wearing the LOCAL garage's pick — on
   * the peer's screen their truck then showed up as somebody else's truck. This runs the game's own
   * body-swap path (heroModel applyTruckBodyTo -> trucks.ts applyTruckSkin): same body family = a
   * livery swap on the body already mounted (no geometry reload), different family = that family's
   * shared GLB cloned from its cached prototype (loaded on demand the first time), painted with the
   * peer truck's skin. Called ONCE per truck change, never per pose packet.
   *
   * An unknown id (a truck this build has no catalog row for) keeps the body that is on the ghost
   * and says so — never a blank truck.
   */
  async applyGhostBody(id: string): Promise<GhostBodyResult> {
    const want = String(id || '').trim().toLowerCase().slice(0, 32);
    if (!want || want === this.ghostBodyId) return { ...this.ghostBodyStats };
    const ai = this.ai;
    const root = ai ? ai.root : null;
    const shell = root ? (root.getObjectByName('shellGroup') as THREE.Group | null) : null;
    if (!root || !shell) {
      return { ok: false, id: want, got: '', family: '', livery: [], ms: 0, note: 'no ghost truck to dress' };
    }
    this.ghostBodyId = want;                 // one swap per change, even if it fails
    const t0 = performance.now();
    // a truck the catalog does not know must not turn into a blank truck: check first
    const list = this.catalog && this.catalog.length ? this.catalog : await this.loadCatalog();
    if (!this.catalog) this.catalog = list;
    const def = list.find((d) => d.id === want) ?? null;
    if (!def) {
      const cur = root.children.find((c) => c.name === 'heroBody') ?? null;
      const curId = String((cur?.userData as any)?.truckId || '') || 'the default truck';
      this.ghostBodyStats = {
        ok: false, id: want, got: curId, family: '', livery: [], ms: Math.round(performance.now() - t0),
        note: `unknown truck '${want}' — the ghost keeps ${curId}`,
      };
      console.info(`[race] ghost body: ${this.ghostBodyStats.note}`);
      return { ...this.ghostBodyStats };
    }
    let ok = false;
    try {
      ok = await applyTruckBodyTo(root, shell, want);
    } catch (e) {
      console.warn('[race] could not put the peer truck on the ghost', e);
    }
    // the ghost is the OTHER device's truck, so it runs the OTHER device's engine layout
    this.aiDefId = def.id;
    try { ai.applyEnginePlacement(enginePlacementOf(def)); } catch (e) { console.warn('[race] ghost layout', e); }
    // heroModel keeps ONE truck's state: hand it straight back to the player's truck, or a garage
    // pick would repaint the ghost instead of the truck being driven (same hand-back ensureAi does).
    try {
      const pShell = this.h.player.root.getObjectByName('shellGroup') as THREE.Group | null;
      if (pShell) void tryHeroBody(this.h.player.root, pShell);
    } catch { /* cosmetic only */ }
    const mounted = root.children.find((c) => c.name === 'heroBody') ?? null;
    const ud = (mounted?.userData ?? null) as any;
    const got = String(ud?.truckId || '') || (ok ? want : 'procedural');
    const skin = Array.isArray(ud?.mjSkin) ? (ud.mjSkin as string[]) : [];
    this.ghostBodyStats = {
      ok, id: want, got, family: String(ud?.family || ''),
      livery: skin.map((u) => String(u).split('/').pop() || ''),
      ms: Math.round(performance.now() - t0),
      note: ok ? '' : 'the peer truck has no usable body GLB — keeping the procedural shell',
    };
    console.info(
      `[race] ghost body -> ${got} (asked ${want}, family ${this.ghostBodyStats.family || '?'}, ` +
      `livery ${this.ghostBodyStats.livery.join(' + ') || 'baked'}) in ${this.ghostBodyStats.ms} ms`,
    );
    return { ...this.ghostBodyStats };
  }
  /** What the ghost is wearing right now (diagnostics). */
  get ghostBody(): GhostBodyResult { return { ...this.ghostBodyStats }; }

  /** Stop being the ghost's owner (netplay is done with it): back to a normal parked AI truck. */
  releaseGhost(): void {
    this.externalGhost = false;
    this.parkAi();
  }

  /**
   * Where a remote truck at (x,z) should be DRAWN: its slot on THE PEER'S LANE, projected by arc
   * length. (Named for lane 1 because that is what the host's peer — the guest — drives; the guest
   * projects the host's truck onto lane 0. See `localLane`.)
   */
  mapPeerToLane1(x: number, z: number): { x: number; z: number } | null {
    const lane = this.lanes[this.oppLane()] ?? this.lanes[0];
    if (!lane) return null;
    const s = projectOnPath(lane.path, x, z, this.netPeerS || lane.length / 2, lane.length + 10).s;
    const p = pointAt(lane.path, Math.max(0, Math.min(lane.length, s)));
    // ...and the peer's progress feeds the racing HUD's progress bar / gap (one projector, twice
    // the use: the ghost's slot on its lane IS the peer's distance down the course)
    this.netPeerS = s;
    this.netPeerFrac = lane.length > 0 ? clamp(s / lane.length, 0, 1) : 0;
    return { x: p.x, z: p.z };
  }

  /** The other device's progress along lane 1 (0..1) — the racing HUD's progress bar. */
  setNetPeerProgress(frac: number, time: number | null): void {
    this.netPeerFrac = clamp(Number(frac) || 0, 0, 1);
    if (time !== null && time !== undefined) { this.netPeerTime = time; this.aiTime = time; }
  }

  /**
   * The per-step net branch: the SAME lane maths as a bracket heat for lane 0 (progress,
   * checkpoints, the finish plane), the lights held until the agreed wall-clock start, and a
   * single report of this device's finish time to netplay.
   */
  private netPostStep(dt: number): void {
    this.syncGuidance();
    if (this.phase === 'grid') {
      // Hold the countdown until the agreed start so both devices GO at the same instant. The
      // Game's own countdown machine keeps ticking inside game.update(); putting it back to 3.0
      // every step is what holds the lights.
      if (this.netStartAt > 0 && performance.now() < this.netStartAt) {
        this.h.game.countdown = 3.0;
        if (this.h.game.phase === 'running') this.h.game.phase = 'countdown';
      }
      if (this.h.game.phase === 'running') {
        this.phase = 'racing';
        this.elapsed = 0;
        this.goFlash = 1.6;
        this.assertUpright('net-lights-out');
      } else {
        this.syncRunner(0, false, dt);
      }
    }
    if (this.goFlash > 0) this.goFlash = Math.max(0, this.goFlash - dt);
    if (this.phase === 'racing') {
      this.elapsed += dt;
      this.syncRunner(0, true, dt);
      if (!this.netReported) {
        if (this.playerTime !== null) {
          this.netReported = true;
          this.phase = 'done';
          this.endT = 0;
          this.winner = null;
          this.hud.banner(`FINISH — ${this.playerTime.toFixed(2)} s`, 'info');
          this.onNetFinish?.(this.playerTime);
        } else if (this.elapsed >= HEAT_TIMEOUT) {
          this.netReported = true;
          this.phase = 'done';
          this.endT = 0;
          this.hud.banner('NO TIME — DNF', 'lose');
          this.onNetFinish?.(null);
        }
      }
    }
    this.hudT += dt;
    if (this.hudT >= 1 / 12) {
      this.hudT = 0;
      this.hud.update(this.view());
    }
  }

  // ------------------------------------------------------------------ internals ---


  private trackName(): string {
    return this.h.track?.name || this.h.trackId;
  }

  private playerDef(): TruckDef | null {
    const id = getSelectedTruckId();
    const list = this.catalog && this.catalog.length ? this.catalog : FALLBACK_TRUCKS;
    return list.find((d) => d.id === id) ?? list[0] ?? null;
  }

  /**
   * The engine layout the AI / ghost truck should run: ITS OWN catalog row's, never the player's
   * garage pick (docs/ENGINE-LAYOUT-STALE.md). `'mid'` (the authored default) until the row it
   * wears is known — `mountOpponent()` / `applyGhostBody()` call `applyEnginePlacement()` on it.
   */
  private aiEnginePlacement(): 'front' | 'mid' {
    const list = this.catalog && this.catalog.length ? this.catalog : FALLBACK_TRUCKS;
    const row = this.aiDefId ? list.find((d) => d.id === this.aiDefId) ?? null : null;
    return enginePlacementOf(row);
  }

  private async loadCatalog(): Promise<TruckDef[]> {
    try {
      const list = await loadTruckCatalog();
      if (list && list.length) return list;
    } catch { /* fall through */ }
    return FALLBACK_TRUCKS.slice();
  }

  /** Build the second truck (once) and hand heroModel's singleton back to the player. */
  private ensureAi(): void {
    if (this.ai) return;
    // net freestyle builds the ghost before any race layout exists, so the lane may be absent
    const lane = this.lanes.length ? this.lanes[Math.min(1, this.lanes.length - 1)] : null;
    const spawn = lane
      ? { x: lane.start.x, y: this.h.groundY(lane.start.x, lane.start.z), z: lane.start.z }
      : undefined;
    try {
      // THE AI TRUCK WEARS ITS OWN LAYOUT: `createTruck()` defaults to the PLAYER's
      // `selectedEnginePlacement()`, which built the opponent a chassis that belonged to whatever
      // the garage was showing (an AI Max-D on a mid-engine chassis and a 47.6 % front split).
      // The row it wears is set by mountOpponent()/applyGhostBody(), so pass 'mid' here and let
      // them re-lay it the moment the truck's own def is known.
      this.ai = createTruck(
        this.h.scene, this.h.ctx, this.h.mats, undefined,
        { ...(spawn ? { spawn } : {}), enginePlacement: this.aiEnginePlacement() },
      );
    } catch (e) {
      console.warn('[race] could not build the AI truck — the heat will be a solo run', e);
      return;
    }
    const ai = this.ai;
    ai.root.name = 'AI truck';
    ai.root.visible = false;
    // A truck nobody can see must not be a collider. createTruck() leaves a live, ACTIVE dynamic
    // body (3.72 x 2.29 x 5.18 m, ~5.4 t) standing in the arena at traffic spawn SPAWN_FALLBACK
    // (0, -12) - the flat top of the Allegiant platform, which on an imported track is whatever
    // the level happens to have at (0, -12). netplay.castsMoved() asks for the ghost on the first
    // shadow pass of every boot (main.ts worldCastsMoved -> hooks.ghostTruck -> ensureGhost), so
    // that body existed from boot in freestyle too and the player drove into an invisible wall:
    // measured on mj-detroit-2022-freestyle the body sat at (0.1, 3.8, -12.5) on the flat dirt at
    // the foot of the central mound's south ramp and a full-throttle run at it stopped dead at
    // 0.0 mph and stayed there for 8 s, while the same run 8 m to the side climbed the ramp at
    // 35 mph. parkAi() moves the body to (0, -600, 0), kills its gravity and deactivates it, so a
    // hidden truck costs nothing and collides with nothing; placeOnGrid() (unparkAi + visible +
    // teleport) is what puts it back in the world for a heat.
    this.parkAi();
    this.applyTuning(ai);
    // heroModel keeps ONE truck's state (src/heroModel.ts): createTruck()'s tryHeroBody call
    // re-points it at the AI truck, which would send later garage picks to the wrong truck.
    // Hand it back to the player's truck — its own body is reloaded from the cached family
    // prototype, so this is a cheap, invisible re-clone.
    try {
      const shell = this.h.player.root.getObjectByName('shellGroup') as THREE.Group | null;
      if (shell) void tryHeroBody(this.h.player.root, shell);
    } catch { /* cosmetic only */ }
    // a wheel guard for the AI so its tyres do not hang into the dirt on a banked cell
    try {
      const mod = (window as any).__MJ;
      if (mod && typeof mod.createAiWheelGuard === 'function') this.aiGuard = mod.createAiWheelGuard(ai);
    } catch { /* cosmetic only */ }
  }

  /** Park the AI truck out of the world (no collider in the arena, no draws). */
  private parkAi(): void {
    const ai = this.ai;
    if (!ai) return;
    ai.root.visible = false;
    try {
      const Jolt = this.h.ctx.Jolt;
      const bi = this.h.ctx.bodyInterface;
      const id = ai.body.GetID();
      const pos = new Jolt.RVec3(0, -600, 0);
      // Jolt 1.1.2's Body has NEITHER SetGravityFactor NOR SetIsActive - both are on the
      // bodyInterface. Guarding `ai.body.SetGravityFactor` with typeof therefore skipped them
      // silently and the "parked" ghost was a live dynamic body in free fall for the whole
      // session (measured y -7536 m at 183 m/s five minutes in). The interface calls below are
      // the ones that exist: gravity 0, deactivated, at rest.
      if (typeof bi.SetGravityFactor === 'function') bi.SetGravityFactor(id, 0);
      if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, Jolt.Quat.prototype.sIdentity(), Jolt.EActivation_Activate);
      else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, Jolt.Quat.prototype.sIdentity(), Jolt.EActivation_Activate); }
      ai.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      ai.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
      if (typeof ai.body.SetGravityFactor === 'function') ai.body.SetGravityFactor(0);
      if (typeof bi.DeactivateBody === 'function') bi.DeactivateBody(id);
      else if (typeof ai.body.SetIsActive === 'function') ai.body.SetIsActive(false);
    } catch (e) {
      console.warn('[race] could not park the AI truck', e);
    }
  }

  /** Put the AI truck back on its grid slot (undo parkAi). */
  private unparkAi(): void {
    const ai = this.ai;
    if (!ai) return;
    try {
      const Jolt = this.h.ctx.Jolt;
      const bi = this.h.ctx.bodyInterface;
      const id = ai.body.GetID();
      if (typeof bi.SetGravityFactor === 'function') bi.SetGravityFactor(id, 1);
      if (typeof ai.body.SetGravityFactor === 'function') ai.body.SetGravityFactor(1);
      if (typeof bi.ActivateBody === 'function') bi.ActivateBody(id);
      else if (typeof ai.body.SetIsActive === 'function') ai.body.SetIsActive(true);
      ai.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      ai.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
    } catch { /* ignore */ }
  }

  private applyTuning(truck: Truck): void {
    // the AI truck runs whatever tune the game is running (same truck, same class)
    try {
      const mod = (window as any).__MJ;
      const tune = mod && typeof mod.tuning === 'function' ? mod.tuning() : null;
      if (tune && typeof (truck as any).applyTuning === 'function') (truck as any).applyTuning(tune);
    } catch { /* the stock tune is fine */ }
  }

  /** Put both trucks on their grid slots, facing the lane headings. */
  private placeOnGrid(): void {
    this.unparkAi();
    const [g0, g1] = this.gridSlotsForHeat();
    this.gridSlots = [g0, g1];
    // lane 0: the player's truck, through main.ts's resetTruck path
    this.h.placePlayer(g0.x, g0.z, g0.headingDeg);
    this.runners[0].px = g0.x;
    this.runners[0].pz = g0.z;
    this.runners[0].s = g0.s;
    this.gridShift[0] = g0.s;
    const ai = this.ai;
    if (ai) {
      ai.root.visible = true;
      this.teleport(ai, g1.x, g1.z, g1.headingDeg);
      this.runners[1].px = g1.x;
      this.runners[1].pz = g1.z;
      this.runners[1].s = g1.s;
    }
    this.gridShift[1] = g1.s;
    this.noteGridSlope([g0, g1]);
    void GRID_SETBACK;
    this.assertUpright('grid-arm');
  }

  /**
   * WHERE THE GRID ACTUALLY IS for lane `i`.
   *
   * The authored slot is the answer whenever the dirt under a truck there is FLAT - which is the
   * case on 8 of the 11 racing layouts, so their grids are untouched. On the three arena layouts
   * whose start slot sits on the island bank / a mound / the height-map rim (sunrise-2026-racing
   * lane 0: 1.45 m of relief under one footprint, wmt-tacoma-2026-racing both lanes: 1.73 / 1.26 m,
   * wmt-albuquerque-2026-racing lane 1: 1.32 m) a truck cannot stand on its wheels there AT ALL:
   * measured 25-42 deg of roll on the grid, upY 0.72-0.97 through the countdown, and 0.47 on
   * albuquerque's lane 1 once it dropped onto the bank - a truck one nudge from going over at the
   * start line. So the grid walks forward ALONG ITS OWN LANE (never off it) to the first slot
   * whose footprint is flat, up to GRID_FLAT_SEARCH_M. Both lanes take the SAME offset wherever
   * that spot is flat on both (see gridSlotsForHeat) and `armHeat()` balances the AI's pace on what
   * is LEFT of each lane, so the heat stays fair.
   */
  private gridSlot(i: number): { x: number; z: number; headingDeg: number; s: number; relief: number; shifted: boolean } {
    const lane = this.lanes[Math.min(i, this.lanes.length - 1)];
    const x0 = lane.start.x, z0 = lane.start.z, h0 = lane.start.headingDeg;
    const r0 = footprintGroundY(x0, z0, h0, this.h.groundY).relief;
    if (r0 <= GRID_FLAT_RELIEF) return { x: x0, z: z0, headingDeg: h0, s: 0, relief: +r0.toFixed(3), shifted: false };
    // THE SLOPE-GRID OPT-IN (see RaceLayout.gridSlopeOk): the layout says the grid IS on a slope, so
    // the authored slot is kept as authored — no walk, no shift. glendale-wf-racing's start is 10 m
    // up the 12.9 m east bank by design; walking it forward would move the start line down the hill.
    if (this.layout?.gridSlopeOk) return { x: x0, z: z0, headingDeg: h0, s: 0, relief: +r0.toFixed(3), shifted: false };
    const fwd = this.gridSlotAt(i, 1);
    if (fwd) return fwd;
    // no flat spot on this lane: stay on the authored slot (the wheels still start ABOVE the dirt,
    // see ensureUpright). That IS the authored slot by definition — there is nowhere flatter to
    // move it to — so the heat counts as a slope grid and the upright invariant tests the hull
    // (upY >= UPRIGHT_SLOPE_MIN), not flatness. Reported as `slope` on `uprightReport()`.
    return { x: x0, z: z0, headingDeg: h0, s: 0, relief: +r0.toFixed(3), shifted: false };
  }

  /** The lane's own flat slot at `from` metres or later along it, or null when there is none. */
  private gridSlotAt(i: number, from: number): { x: number; z: number; headingDeg: number; s: number; relief: number; shifted: boolean } | null {
    const lane = this.lanes[Math.min(i, this.lanes.length - 1)];
    for (let d = Math.max(1, Math.round(from)); d <= GRID_FLAT_SEARCH_M; d += 1) {
      const s = Math.min(lane.length, d);
      const p = pointAt(lane.path, s);
      const hd = (Math.atan2(p.tx, p.tz) * 180) / Math.PI;
      const r = footprintGroundY(p.x, p.z, hd, this.h.groundY).relief;
      if (r <= GRID_FLAT_RELIEF) {
        return { x: p.x, z: p.z, headingDeg: hd, s, relief: +r.toFixed(3), shifted: true };
      }
      if (s >= lane.length) break;
    }
    return null;
  }

  /**
   * Both grid slots at the SAME offset along their lanes where that is possible: a heat whose two
   * trucks start 7 m and 12 m into their lanes is not the same race twice. Each lane's own flat
   * spot is the fallback when the common offset is not flat on it.
   */
  private gridSlotsForHeat(): [ReturnType<Race['gridSlot']>, ReturnType<Race['gridSlot']>] {
    const a0 = this.gridSlot(0), a1 = this.gridSlot(1);
    const common = Math.max(a0.s, a1.s);
    if (common > 0 && (a0.s !== common || a1.s !== common)) {
      const b0 = this.gridSlotAt(0, common) ?? a0;
      const b1 = this.gridSlotAt(1, common) ?? a1;
      if (Math.abs(b0.s - b1.s) < 0.5) return [b0, b1];
      // the common offset is not flat on one of the two lanes: keep each lane's own flat slot
      return [a0.s >= a1.s ? b0 : a0, a1.s >= a0.s ? b1 : a1];
    }
    return [a0, a1];
  }

  // ---------------------------------------------------------------- GRID INVARIANT ---
  // One placement path, one definition of upright. `ensureUpright()` writes a FULL pose - position
  // on the ground under the WHOLE truck plus a yaw-only quaternion (pitch/roll exactly 0, so the
  // truck's own up is world +Y), zero velocity, body awake - so a rollover, a parked pose or a
  // leftover from the previous heat can never survive onto a start line. `assertUpright()` is the
  // tripwire: it measures the two bodies at the grid and at lights-out and shouts when either one
  // is not standing on its wheels.

  /** Put `truck` on the grid at (x,z) facing `headingDeg`, upright and at rest. Returns its upY. */
  private ensureUpright(truck: Truck, x: number, z: number, headingDeg: number): number {
    const Jolt = this.h.ctx.Jolt;
    const bi = this.h.ctx.bodyInterface;
    const id = truck.body.GetID();
    // the dirt under the truck's whole footprint, not one point: the arena grids sit next to banks
    // and the height-map rim, and a single sample buried the downhill-side tyres 1.3-1.7 m deep
    const pose: UprightPose = uprightSpawnPose(
      x, z, headingDeg, this.h.groundY,
      Math.max(TRUCK.originHeight + SPAWN_RIDE_DROP, this.spawnClearance()),
    );
    const jq = new Jolt.Quat(pose.q.x, pose.q.y, pose.q.z, pose.q.w);
    const pos = new Jolt.RVec3(pose.x, pose.y, pose.z);
    try {
      if (typeof bi.SetGravityFactor === 'function') bi.SetGravityFactor(id, 1);
      if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, jq, Jolt.EActivation_Activate);
      else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, jq, Jolt.EActivation_Activate); }
      if (bi.ActivateBody) bi.ActivateBody(id);
      truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
    } catch (e) {
      console.warn('[race] upright placement failed', e);
    }
    readBodyTransform(truck);
    latchPrevTransform(truck);
    truck.root.position.copy(truck.currPos);
    truck.root.quaternion.copy(truck.currQuat);
    truck.root.visible = true;
    latchPrevTransform(truck);
    this.gridPose = { x: pose.x, y: +pose.y.toFixed(3), z: pose.z, headingDeg, relief: +pose.relief.toFixed(3), groundY: +pose.groundY.toFixed(3) };
    return truckUpY(truck);
  }

  /** The upY floor a start line has to clear (0.99 = inside 8 deg of vertical). */
  static readonly UPRIGHT_MIN = 0.99;
  /** The upY floor on a SLOPE grid (0.75 = 41 deg of tilt: on its wheels, not on its side). */
  static readonly UPRIGHT_SLOPE_MIN = UPRIGHT_SLOPE_MIN;
  /** True when this heat's grid is a slope grid: the authored slot is kept with more relief than
   *  GRID_FLAT_RELIEF, or the layout opted in (`gridSlopeOk`). Then `assertUpright` tests the HULL
   *  (on its wheels, upY >= UPRIGHT_SLOPE_MIN) instead of flatness. Set from the slots actually
   *  placed, so it can never disagree with where the trucks are standing. */
  private gridSlope = false;
  /** Mark the heat's grid as a slope grid from the slots that were just placed. */
  private noteGridSlope(slots: Array<{ relief: number }>): void {
    this.gridSlope = this.layout?.gridSlopeOk === true || slots.some((g) => g.relief > GRID_FLAT_RELIEF);
  }
  /** The last grid invariant reading (also `state().upright`). */
  private uprightLast: {
    where: string; ok: boolean; min: number; slope: boolean;
    playerUpY: number | null; aiUpY: number | null; ghost: boolean;
    grid: { x: number; y: number; z: number; headingDeg: number; relief: number; groundY: number } | null;
  } | null = null;
  private uprightLog: Array<{ where: string; ok: boolean; playerUpY: number | null; aiUpY: number | null }> = [];
  private gridPose: { x: number; y: number; z: number; headingDeg: number; relief: number; groundY: number } | null = null;
  /** How far (m) along its lane each grid slot had to move to find flat dirt (0 = authored slot). */
  private gridShift: [number, number] = [0, 0];
  /** The two grid slots the last heat was actually placed at (also `state().lanes[].grid`). */
  private gridSlots: Array<{ x: number; z: number; headingDeg: number; s: number; relief: number; shifted: boolean }> = [];

  /**
   * The tripwire: are both trucks standing on their wheels? Called at every grid arm and at
   * lights-out; anything under the floor is logged as a warning and kept in `uprightLog` /
   * `state().upright` so a regression shows up in a probe instead of in a player's race.
   *
   * THE FLOOR DEPENDS ON THE GRID, because "upright" is not "flat": on a flat grid the floor is
   * `UPRIGHT_MIN` (0.99, inside 8 deg of vertical); on a SLOPE grid — one the layout authored on a
   * bank, or one whose authored slot had no flat candidate to walk to — it is
   * `UPRIGHT_SLOPE_MIN` (0.75, 41 deg), which is the difference between a truck sitting on the
   * slope on its wheels (glendale-wf-racing: 0.874 player / 0.861 AI at lights-out, on the 0.35
   * grade of the 12.9 m east bank) and a truck that has gone over (upY 0.00 to -1.00). A flipped
   * truck therefore still fails, on every grid.
   */
  private assertUpright(where: string, only: 'ai' | 'all' = 'all'): boolean {
    const slope = this.gridSlope;
    const m = slope ? Race.UPRIGHT_SLOPE_MIN : Race.UPRIGHT_MIN;
    const playerUpY = only === 'ai' ? null : truckUpY(this.h.player);
    // the second truck: its body for a bracket/career heat, the DRAWN ghost for a net race (the
    // ghost's body is parked out of the world and netplay poses its root from the peer's stream)
    const ai = this.ai;
    const ghost = this.externalGhost;
    let aiUpY: number | null = null;
    if (ai && ai.root.visible) {
      aiUpY = ghost
        ? upYOfQuat({ x: ai.root.quaternion.x, y: ai.root.quaternion.y, z: ai.root.quaternion.z, w: ai.root.quaternion.w })
        : truckUpY(ai);
    }
    const ok = (playerUpY === null || playerUpY >= m) && (aiUpY === null || aiUpY >= m);
    const rec = {
      where, ok,
      playerUpY: playerUpY === null ? null : +playerUpY.toFixed(4),
      aiUpY: aiUpY === null ? null : +aiUpY.toFixed(4),
    };
    this.uprightLog.push(rec);
    if (this.uprightLog.length > 12) this.uprightLog.shift();
    this.uprightLast = { ...rec, min: m, slope, ghost, grid: this.gridPose };
    if (!ok) {
      console.warn(
        `[race] NOT UPRIGHT at ${where}: player upY ${rec.playerUpY}, ${ghost ? 'ghost' : 'truck'} upY ${rec.aiUpY} ` +
        `(floor ${m}${slope ? ' on a slope grid' : ''}; grid ${JSON.stringify(this.gridPose)})`,
      );
    }
    return ok;
  }

  /** The grid invariant's state for the probes: the last reading, the tail of the log, the floor. */
  uprightReport() {
    return {
      min: this.gridSlope ? Race.UPRIGHT_SLOPE_MIN : Race.UPRIGHT_MIN,
      /** 0.99 on a flat grid, 0.75 on a slope grid (see assertUpright). */
      flatMin: Race.UPRIGHT_MIN,
      slopeMin: Race.UPRIGHT_SLOPE_MIN,
      /** True when this heat's grid is a slope grid. */
      slope: this.gridSlope,
      last: this.uprightLast ? { ...this.uprightLast } : null,
      log: this.uprightLog.map((r) => ({ ...r })),
      grid: this.gridPose ? { ...this.gridPose } : null,
      playerUpY: +truckUpY(this.h.player).toFixed(4),
      aiUpY: this.ai ? +truckUpY(this.ai).toFixed(4) : null,
    };
  }

  /** Teleport a truck onto the ground at (x,z) facing headingDeg, at rest and UPRIGHT. */
  private teleport(truck: Truck, x: number, z: number, headingDeg: number): void {
    this.ensureUpright(truck, x, z, headingDeg);
  }

  /** Same clearance rule main.ts's resetTruck uses (a drooped tyre out of the dirt). */
  private spawnClearance(): number {
    let tune: any = null;
    try {
      const mod = (window as any).__MJ;
      tune = mod && typeof mod.tuning === 'function' ? mod.tuning() : null;
    } catch { tune = null; }
    const travel = tune && typeof tune.travel === 'number' ? tune.travel : (TRUCK.suspMax - TRUCK.suspMin);
    const psiF = tune && typeof tune.tirePressureFront === 'number' ? tune.tirePressureFront : 8;
    const psiR = tune && typeof tune.tirePressureRear === 'number' ? tune.tirePressureRear : 8;
    const radius = TRUCK.wheelRadius * (1 + (Math.max(psiF, psiR) - 8) * 0.004);
    return TRUCK.suspMin + Math.max(0, travel) + radius + 0.03;
  }

  /** The truck's pose from its Jolt body (the same frame main.ts's snapshot reads). */
  private poseOf(truck: Truck, tel?: TruckTelemetry | null): AiPoseSnap {
    const bp = truck.body.GetPosition();
    const bq = truck.body.GetRotation();
    const q = this._q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    const f = this._v.set(0, 0, 1).applyQuaternion(q);
    const up = this._v2.set(0, 1, 0).applyQuaternion(q);
    const lv = truck.body.GetLinearVelocity();
    // signed speed along the heading, straight from the body (no telemetry arrays): the AI
    // driver only needs the sign, and the grounded flag below
    const speed = f.x * lv.GetX() + f.z * lv.GetZ();
    let grounded = false;
    if (tel) grounded = tel.contact.some((c: boolean) => c);
    else { try { grounded = truck.telemetry().contact.some((c: boolean) => c); } catch { grounded = true; } }
    // ROLL vs PITCH, separately: upY is the cosine of the TOTAL tilt, so a truck climbing a 0.6
    // grade ramp face reads upY 0.82 while it is flat, and the AI's lean guard cannot be built on
    // it (it would lift the throttle on every ramp). Roll is the angle of the body's up-axis off
    // the vertical plane through the forward axis: the truck's horizontal LEFT is
    // worldUp x forward, and the level up in that plane is forward x left.
    const flat = Math.hypot(f.x, f.z);
    const lx = flat > 1e-6 ? f.z / flat : 1, lz = flat > 1e-6 ? -f.x / flat : 0;
    const nvx = f.y * lz, nvy = f.z * lx - f.x * lz, nvz = -f.y * lx;   // forward x left
    const nvLen = Math.hypot(nvx, nvy, nvz) || 1;
    const roll = Math.atan2(up.x * lx + up.z * lz,
      (up.x * nvx + up.y * nvy + up.z * nvz) / nvLen);
    const pitch = Math.asin(clamp(f.y, -1, 1));
    return {
      x: bp.GetX(), z: bp.GetZ(),
      yaw: Math.atan2(f.x, f.z),
      speed: Number.isFinite(speed) ? speed : 0,
      upY: up.y,
      roll: Number.isFinite(roll) ? roll : 0,
      pitch: Number.isFinite(pitch) ? pitch : 0,
      grounded,
    };
  }

  /**
   * Record one engagement of the AI's rollover carry: WHICH landing (its arc distance on the lane),
   * the attitude the instant it fired, and how much roll it arrived with. Cheap (one state read
   * per step, nothing while the carry has not fired) and it is what makes "the assist actually
   * fires on the AI's landings" a measurement instead of a hope.
   */
  private noteAiRollover(): void {
    const st = aiRollover.state();
    if (st.fires === this.aiRollFires) return;
    this.aiRollFires = st.fires;
    const pose = this.aiPoseNow;
    const rec = {
      t: +this.elapsed.toFixed(2),
      s: pose ? +this.runners[1].s.toFixed(1) : null,
      x: pose ? +pose.x.toFixed(1) : null,
      z: pose ? +pose.z.toFixed(1) : null,
      upY: pose ? +pose.upY.toFixed(3) : null,
      speed: pose ? +pose.speed.toFixed(2) : null,
      tilt: +st.tilt.toFixed(1),
      dir: st.dir,
      side_from: st.side_from,
      momentum: +st.momentum.toFixed(2),
      momentumScale: +st.momentumScale.toFixed(3),
      gain: +st.gain.toFixed(3),
    };
    this.aiRollLog.push(rec);
    if (this.aiRollLog.length > 16) this.aiRollLog.shift();
    this.diag.aiRollFires = st.fires;
    this.diag.aiRollLast = rec;
  }

  /** The AI carry's engagements and totals, for the probes (`__RACE.rollover().log`). */
  rolloverReport() {
    return {
      fires: aiRolloverInfo().fires,
      impulse: Math.round(aiRolloverInfo().impulse),
      state: aiRolloverInfo(),
      log: this.aiRollLog.map((r) => ({ ...r })),
    };
  }

  /**
   * THE ARC DISTANCE A RE-SPOTTED AI COMES BACK AT: its own progress, never ON the finish point.
   *
   * `runners[1].s` saturates at the lane's length once the truck is past the END of its lane, and
   * both re-spot branches used to teleport to `pointAt(lane.path, s)` — i.e. exactly onto
   * `laneFinish()`, where the finish plane can never be crossed again (the test is a CROSSING,
   * not a position). Pull it back to at most AI_RESPOT_BEHIND_LINE short of the line, so the truck
   * lands on its lane and has to drive the last few metres to earn its time like any other lap.
   * Everywhere else on the lane this is exactly `runners[1].s` — nothing changes.
   */
  private respotS(laneLength: number): number {
    return Math.min(this.runners[1].s, Math.max(0, laneLength - AI_RESPOT_BEHIND_LINE));
  }

  /** Under-terrain safety net + upside-down re-spot for the AI truck. */
  private aiSafety(dt: number): void {
    const ai = this.ai;
    if (!ai) return;
    const bp = ai.body.GetPosition();
    const x = bp.GetX(), y = bp.GetY(), z = bp.GetZ();
    const ground = this.h.groundY(x, z);
    // THE AI IS HOME: the heat is decided and everything it does after the flag is cosmetic. It
    // brakes to a stop on whatever slope it finished on (measured on Tacoma: a slow roll onto
    // its flank 1.4 s after the flag) — counting that as a respot reports a crash in a heat the
    // driver had already finished. No respot, no counter, no teleport once its time is in.
    if (this.aiTime !== null) {
      const donePose = this.aiPoseNow ?? this.poseOf(ai);
      const doneSpeed = Math.abs(donePose.speed);
      if (doneSpeed > this.diag.aiMaxSpeed) this.diag.aiMaxSpeed = doneSpeed;
      if (doneSpeed > this.runners[1].maxSpeed) this.runners[1].maxSpeed = doneSpeed;
      return;
    }
    if (!Number.isFinite(y) || y < ground - 0.6 || y < -8) {
      // fell through / out of the world: back onto its lane at its current progress
      const lane = this.lanes[Math.min(1, this.lanes.length - 1)];
      const p = pointAt(lane.path, this.respotS(lane.length));
      const head = (Math.atan2(p.tx, p.tz) * 180) / Math.PI;
      this.teleport(ai, p.x, p.z, head);
      this.runners[1].respots++;
      this.diag.aiRespos++;
      this.aiInvertedT = 0;
      return;
    }
    const pose = this.aiPoseNow ?? this.poseOf(ai);
    if (pose.upY < 0.25) {
      this.aiInvertedT += dt;
      if (this.aiInvertedT >= AI_RESpotAfter) {
        const lane = this.lanes[Math.min(1, this.lanes.length - 1)];
        const p = pointAt(lane.path, this.respotS(lane.length));
        const head = (Math.atan2(p.tx, p.tz) * 180) / Math.PI;
        this.teleport(ai, p.x, p.z, head);
        this.aiDriver?.reset();
        this.aiDriver?.seedSteer(0);
        resetAiAirAssist();
        resetAiRollover();
        this.runners[1].respots++;
        this.diag.aiRespos++;
        this.aiInvertedT = 0;
      }
    } else {
      this.aiInvertedT = 0;
    }
    const speed = Math.abs(pose.speed);
    if (speed > this.diag.aiMaxSpeed) this.diag.aiMaxSpeed = speed;
    if (speed > this.runners[1].maxSpeed) this.runners[1].maxSpeed = speed;
  }

  /** The rubber band: a few percent of the AI's top speed, from the gap to the player. */
  private updateBand(): void {
    const gap = this.runners[0].s - this.runners[1].s;      // + = the player is ahead
    let band = 1 + clamp(gap / 10, -3, 3) * BAND_PER_10M;
    if (this.runners[1].finished) band = BAND_MIN;
    band = clamp(band, BAND_MIN, BAND_MAX);
    this.aiBand = band;
    this.diag.bandLast = band;
  }

  /** Project one truck onto its lane, counting checkpoints and the finish plane. */
  private syncRunner(which: 0 | 1, detect: boolean, dt: number): void {
    const r = this.runners[which];
    const lane = this.lanes[Math.min(r.lane, this.lanes.length - 1)];
    const truck = which === 0 ? this.h.player : this.ai;
    if (!truck) return;
    const p = truck.currPos;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) return;
    const proj = projectOnPath(lane.path, p.x, p.z, r.s, 45);
    // a fresh runner (grid) starts where the truck is
    if (r.s === 0 && r.frac === 0 && Math.hypot(p.x - r.px, p.z - r.pz) < 30) r.s = proj.s;
    else r.s = proj.s;
    r.frac = lane.length > 0 ? clamp(r.s / lane.length, 0, 1) : 0;
    r.laps = lane.lapLength > 0 ? Math.min(lane.laps, Math.floor(r.s / lane.lapLength)) : 0;
    if (detect) {
      // THE LATERAL OFFSET (m) from the lane's own centreline: projectOnPath's `dist` IS the
      // perpendicular distance to the lane, already computed — no extra geometry, no allocation.
      const lat = proj.dist;
      if (lat > r.maxLat) r.maxLat = lat;
      // mid-lane checkpoints (loops): recorded, and the ≥90 % progress gate is what really
      // guards the finish line
      for (let i = 0; i < lane.checkpoints.length; i++) {
        if (r.checkpoints[i]) continue;
        const cp = lane.checkpoints[i];
        if (crossPlane(cp.plane, r.px, r.pz, p.x, p.z, 12)) r.checkpoints[i] = true;
      }
      // ---- THE MANDATORY OBSTACLES: 5 SECONDS PER RAMP MISSED, on BOTH FRONT TYRES ----
      // Judged ONCE per ramp per lap, and at the ramp's FAR EDGE (`s1`): a truck that clips the
      // toe and slides off the side is caught, and so is one that lands past the ramp and drives
      // on. This runs BEFORE the finish test so a ramp whose s1 is the lane end (the finish line
      // IS a ramp in Monster Jam) is already in `r.penalties` when the time is written.
      //
      // THE JUDGE IS THE TWO FRONT TYRES, NOT THE TRUCK'S CENTRE and NOT all four wheels: "they
      // have to keep both of their front tires in between those lines" (Monster Jam's own feed,
      // quoting its own rule book). The wheel line is TRUCK.track / 2 = 1.3589 m, the same +-half
      // track the lane audits already use, so the test is |lat| + halfTrack <= halfWidthM.
      //
      // NOTHING IS JUDGED AFTER THE RUN IS DECIDED: a truck that has crossed its line keeps
      // coasting past the end of the lane, where the projection clamps and its offset from the
      // centreline grows without limit. Measured before this guard: a clean player lap finished on
      // a raw 3.267 s + 10 s of ramps and then booked a THIRD 5 s for coasting, so the HUD read
      // "3.27 +15" under an official 13.27. Same for a red-lit run, which has no time to add to.
      if (!r.finished && r.time === null && !(which === 0 && this.playerFoul)) {
        for (let i = 0; i < lane.jumps.length; i++) {
          const j = lane.jumps[i];
          // per LAP, explicitly: `jumpLap[i]` is the last lap it was judged on, so the same ramp is
          // judged once on each lap of a 2-lap oval. Walking the laps (1-2 of them) rather than
          // deriving the lap from `r.s` is what catches a ramp whose far edge sits ON the lap
          // boundary — nashville's second ramp ends 0.02 m before it, and a 15 m/s truck steps
          // 0.125 m a frame, so deriving the lap from `r.s` would skip that ramp on lap 1.
          for (let k = 0; k < lane.laps; k++) {
            if (r.jumpLap[i] >= k) continue;                   // already judged on this lap
            const at = k * lane.lapLength + j.s1;
            if (r.s < at) break;                               // not reached yet this lap
            r.jumpLap[i] = k;
            if (lat + TRUCK.track / 2 > j.halfWidthM) {
              r.penalties.push({ kind: 'missedRamp', s: at, at: this.elapsed, sec: RAMP_PENALTY_S });
              r.penS += RAMP_PENALTY_S;
              if (which === 0) {
                console.info(`[race] 5-SECOND PENALTY — missed ramp at s ${at.toFixed(1)}: ${lat.toFixed(2)} m off the centreline, face half-width ${j.halfWidthM.toFixed(2)} m`);
              }
            }
            break;
          }
        }
        // ---- OUT OF THE RACE LANE: 5 SECONDS, once per excursion ----
        // "Five-second penalty will be assessed on El Toro Loco for getting out of the race lane."
        // THE THRESHOLD FOLLOWS THE CORNER: `lane.turnAllow` is the precomputed allowance along
        // this lane (see buildTurnAllowance) — `width/2 + 2 m` on a straight (5.0 m on a 6 m lane)
        // growing by the turn swing to 6.0-7.5 m in the corners, because a racing line runs wide
        // at the exit and cuts the apex on the inside and the tighter the corner the more of the
        // lane it has to borrow. It has to hold for OUT_OF_LANE_MIN_S, and the latch only re-arms
        // after OUT_OF_LANE_RESET_S back inside — the same hysteresis shape as the AI's AVOIDANCE.
        // ONE array read: no curvature maths, no allocation, nothing per step.
        const fAllow = r.s / TURN_ALLOW_DS;
        const iAllow = fAllow <= 0 ? 0
          : fAllow >= lane.turnAllow.length - 1 ? lane.turnAllow.length - 1
          : (fAllow | 0);
        const limit = lane.turnAllow[iAllow];
        if (lat > limit) {
          r.offT += dt;
          r.offClearT = 0;
          if (!r.offBooked && r.offT >= OUT_OF_LANE_MIN_S) {
            r.offBooked = true;
            r.penalties.push({ kind: 'outOfLane', s: r.s, at: this.elapsed, sec: RAMP_PENALTY_S });
            r.penS += RAMP_PENALTY_S;
          }
        } else {
          r.offT = 0;
          if (r.offBooked) {
            r.offClearT += dt;
            if (r.offClearT >= OUT_OF_LANE_RESET_S) { r.offBooked = false; r.offClearT = 0; }
          }
        }
      }
      // the finish plane: direction-checked segment test + the lane progress gate. BOTH the
      // shared finish line (across both lanes) and this lane's own finish point count — a
      // layout's shared line can be drawn either way round, and the lane's own end is
      // unambiguous, so a truck that has driven its lane always gets its time.
      // A RED-LIT PLAYER NEVER GETS A TIME: `playerTime` stays null for the rest of the heat.
      if (!r.finished && r.time === null && !(which === 0 && this.playerFoul)) {
        const hit = crossPlane(lane.finish, r.px, r.pz, p.x, p.z) || crossPlane(lane.finishOwn, r.px, r.pz, p.x, p.z);
        const gate = lane.length * FINISH_PROGRESS_MIN;
        if (hit) {
          if (r.s >= gate) {
            r.finished = true;
            // THE RAW TIME AND THE OFFICIAL TIME ARE DIFFERENT NUMBERS NOW. Penalties accrue
            // during the run and are ADDED AT THE FINISH — Monster Jam announces it as a
            // sentence ("an 11.850, but he was assessed a 5-second penalty, which puts him at a
            // 16.850") — so `r.time` keeps the raw clock, and the PENALISED time is what
            // endHeat()/decideHeat() compare. That is the whole of "the winner is the lower
            // penalised time": no change to either function was needed.
            r.time = this.elapsed;
            const official = r.time + r.penS;
            if (which === 0) { this.playerRawTime = r.time; this.playerTime = official; this.diag.playerChecked++; }
            else { this.aiRawTime = r.time; this.aiTime = official; this.diag.aiChecked++; }
          }
        }
      }
    }
    r.px = p.x; r.pz = p.z;
  }

  /** Both trucks are done (or the heat timed out): score it and roll the bracket on. */
  private endHeat(): void {
    if (this.phase === 'done') return;
    const pt = this.playerTime, at = this.aiTime;
    this.winner = pt != null && (at == null || pt <= at) ? 'player' : 'ai';
    this.phase = 'done';
    this.endT = 0;
    this.finishHeat(pt, at, false);
    const b = this.bracket;
    this.diag.lastHeatEnd = {
      playerTime: pt, aiTime: at, winner: this.winner, round: this.roundName, heat: this.heatLabel,
      playerOut: b?.playerOut ?? null, champion: b?.champion ?? null,
      aiSpeedMax: this.runners[1].maxSpeed, aiRespos: this.runners[1].respots,
      aiCheckpoints: this.runners[1].checkpoints.slice(), playerCheckpoints: this.runners[0].checkpoints.slice(),
      playerFrac: this.runners[0].frac, aiFrac: this.runners[1].frac,
      /** the rule book's own numbers for this heat: raw times, penalties, the foul, reaction */
      playerRawTime: this.playerRawTime, aiRawTime: this.aiRawTime,
      playerPenaltyS: this.runners[0].penS, aiPenaltyS: this.runners[1].penS,
      playerPenalties: this.runners[0].penalties.map((q) => ({ ...q })),
      aiPenalties: this.runners[1].penalties.map((q) => ({ ...q })),
      playerFoul: this.playerFoul, playerReact: this.playerReact, aiReact: this.aiReact,
    };
    this.hud.banner(
      pt == null && at == null ? 'NO TIME' : this.winner === 'player' ? 'FINISH — YOU WIN' : 'FINISH — YOU LOSE',
      this.winner === 'player' ? 'win' : 'lose',
    );
    if (this.winner === 'player') this.h.onWin?.(); else this.h.onLose?.();
    // CAREER: a career heat is reported once, to the hook that started it. A DNF (no time for the
    // player) is `dnf: true` — the career scores that as a lost round.
    const careerReport = this.onCareerFinish;
    if (careerReport) {
      this.onCareerFinish = null;
      try { careerReport({ won: this.winner === 'player', timeMs: pt, aiTimeMs: at, dnf: pt == null }); }
      catch (e) { console.warn('[race] career heat report failed', e); }
    }
  }

  /** Open the bracket overlay (once the FINISH banner has had its moment). */
  private showBracketNow(): void {
    if (this.bracketShown) return;
    this.bracketShown = true;
    const b = this.bracket;
    if (!b) return;
    // the player went out before the final: play the rest out so the bracket shows a champion
    if (b.playerOut && b.champion === null) {
      playOutBracket(b, b.roundIdx);
      saveBracket(b);
    }
    this.hud.showBracket(this.bracketView());
  }

  /** The bracket overlay's data: 8 trucks, three rounds, who advanced and with what time. */
  bracketView(): BracketView {
    const b = this.bracket;
    if (!b) return { trucks: [], rounds: [], roundIdx: 0, playerSlot: -1, playerOut: false, outRound: null, champion: null, done: false, headline: '', sub: '' };
    const trucks: BracketTruckView[] = b.trucks.map((t, i) => ({
      slot: i, name: t.name, driver: t.driver, rating: t.rating, isPlayer: t.isPlayer,
    }));
    // which round the player races (or waits for) NEXT: once their heat in the current round is
    // decided the bracket has already rolled on, so the "next opponent" is the following round's
    const pi = playerHeatIdx(b, b.roundIdx);
    const decidedHere = pi >= 0 && b.rounds[b.roundIdx]?.heats?.[pi]?.winner !== null;
    const upcoming = decidedHere && b.roundIdx < b.rounds.length - 1 ? b.roundIdx + 1 : b.roundIdx;
    const rounds = b.rounds.map((r, ri) => ({
      key: r.key, name: r.name, current: ri === upcoming && !b.done && !b.playerOut,
      heats: r.heats.map((h, hi) => ({
        a: h.a, b: h.b, timeA: h.timeA, timeB: h.timeB, winner: h.winner,
        simulated: h.simulated, isPlayerHeat: h.a === b.playerSlot || h.b === b.playerSlot,
        label: `HEAT ${hi + 1}`,
      })),
    }));
    const nextOpp = b.playerOut || b.done ? -1 : playerOpponentSlot(b, upcoming);
    const champ = b.champion;
    const champName = b.trucks[champ ?? 0]?.name ?? '—';
    const outName = (b.rounds[b.outRound ?? b.roundIdx]?.name ?? 'quarterfinals').toUpperCase();
    let headline = b.rounds[b.roundIdx]?.name ?? '';
    let sub = nextOpp >= 0 ? `NEXT: ${b.trucks[nextOpp]?.name ?? '—'}` : '';
    if (b.done && champ === b.playerSlot) {
      headline = 'WINNER';
      sub = 'BRACKET CHAMPION';
    } else if (b.done) {
      // the bracket is over: say where the player went out and who took it
      headline = b.playerOut ? `OUT IN THE ${outName}` : `${champName} WINS`;
      sub = `${champName} takes the bracket`;
    } else if (b.playerOut) {
      headline = 'ELIMINATED';
      sub = `you went out in the ${outName.toLowerCase()}`;
    } else if (decidedHere) {
      // the player's heat is in the book: show the round they are waiting on
      headline = decidedHere && b.roundIdx < b.rounds.length - 1
        ? `${b.rounds[b.roundIdx].name} · THROUGH`
        : `${b.rounds[b.roundIdx].name} · DONE`;
      sub = nextOpp >= 0
        ? `NEXT: ${b.trucks[nextOpp]?.name ?? '—'} IN THE ${(b.rounds[upcoming]?.name ?? '').toUpperCase()}`
        : '';
    }
    return {
      trucks, rounds, roundIdx: b.roundIdx, playerSlot: b.playerSlot,
      playerOut: b.playerOut, outRound: b.outRound, champion: champ,
      done: b.done, headline, sub,
      winnerText: b.done && champ === b.playerSlot ? (b.trucks[champ]?.name ?? '') : '',
      playerWon: !!(b.done && champ === b.playerSlot),
      nextLabel: upcoming >= b.rounds.length - 1 ? 'RUN THE FINAL' : 'NEXT ROUND',
    };
  }

  /** The live HUD's data. */
  view(): RaceHudView {
    const b = this.bracket;
    const pr = this.runners[0], ar = this.runners[1];
    const l0 = this.lanes[this.myLane()] ?? this.lanes[0];
    const l1 = this.lanes[this.oppLane()] ?? this.lanes[Math.min(1, this.lanes.length - 1)];
    const oppSlot = b && !b.playerOut ? playerOpponentSlot(b, b.roundIdx) : -1;
    const oppName = oppSlot >= 0 ? (b?.trucks[oppSlot]?.name ?? 'Opponent') : 'Opponent';
    // gap in seconds. Before anyone finishes it is the distance between them over the leader's
    // speed; once a truck has its time in the book it is the clock: the player's margin over the
    // opponent (positive = the player is ahead / was faster).
    const gapM = pr.s - ar.s;
    const speed = Math.max(6, Math.abs(this.poseOf(this.h.player).speed));
    let gapS = gapM / speed;
    if (this.playerTime != null && this.aiTime != null) {
      gapS = this.aiTime - this.playerTime;
    } else if (this.playerTime != null) {
      gapS = Math.max(0.1, this.elapsed - this.playerTime);
    } else if (this.aiTime != null) {
      gapS = -Math.max(0.1, this.elapsed - this.aiTime);
    }
    const names = this.h.game.drivers;
    // ---- the direction hint: the next gate, how far along the lane it is, and which way it
    //      lies relative to where the camera is looking (positive = to the driver's right) ----
    const gate = this.guide.nextGate(pr.s);
    let hintRelDeg = 0;
    const cam = this.h.camera;
    if (cam) {
      cam.getWorldDirection(this._v3);
      const fl = Math.hypot(this._v3.x, this._v3.z);
      if (fl > 1e-4) {
        const fx = this._v3.x / fl, fz = this._v3.z / fl;
        const dx = gate.x - cam.position.x, dz = gate.z - cam.position.z;
        const dl = Math.hypot(dx, dz);
        if (dl > 1e-3) {
          const dot = (dx * fx + dz * fz) / dl;
          // the camera's right in the XZ plane is (-fz, fx): forward x up
          const cross = (dx * -fz + dz * fx) / dl;
          hintRelDeg = (Math.atan2(cross, dot) * 180) / Math.PI;
        }
      }
    }
    return {
      active: this.active,
      hintLabel: gate.label,
      hintDistM: gate.aheadM,
      hintRelDeg,
      phase: this.phase,
      // DEPRECATED and always 0: the race start is a light sequence, not a countdown. The field
      // stays so a probe that reads `.countdown` still compiles and gets a harmless zero.
      countdown: 0,
      startLight: this.startLight,
      startLightT: this.lightStateT,
      playerReact: this.playerReact,
      aiReact: this.aiReact,
      playerPenaltyS: pr.penS,
      aiPenaltyS: ar.penS,
      playerRawTime: this.playerRawTime,
      aiRawTime: this.aiRawTime,
      goFlash: this.goFlash,
      roundName: this.roundName,
      heatLabel: this.heatLabel,
      trackName: this.trackName(),
      playerName: 'YOU',
      playerTruck: this.netMode
        ? (names[0] ?? 'You')
        : (b?.trucks[b.playerSlot]?.name ?? (names[0] ?? 'You')),
      // NET RACE: the opponent is the other device, not a bracket truck
      oppName: this.netMode ? (this.netPeerName || 'PEER') : oppName,
      elapsed: this.elapsed,
      playerTime: this.playerTime,
      aiTime: this.netMode ? this.netPeerTime : this.aiTime,
      playerFrac: l0 ? clamp(pr.s / l0.length, 0, 1) : 0,
      aiFrac: this.netMode ? this.netPeerFrac : (l1 ? clamp(ar.s / l1.length, 0, 1) : 0),
      playerLap: pr.laps, aiLap: ar.laps,
      laps: l0 ? l0.laps : 1,
      lapLength: l0 ? l0.lapLength : 0,
      gapS,
      gapLeader: gapM >= 0 ? 'player' : 'ai',
      winner: this.winner,
      finished: this.phase === 'done',
      aiSpeedMph: ar.maxSpeed * 2.23694,
    };
  }

  /** Everything the headless checks read (also `__RACE.state()`). */
  state() {
    const b = this.bracket;
    const lane0 = this.lanes[0] ?? null;
    const lane1 = this.lanes[1] ?? null;
    const aiPose = this.ai ? this.poseOf(this.ai) : null;
    const pp = this.poseOf(this.h.player);
    return {
      active: this.active, phase: this.phase,
      trackId: this.h.trackId, layout: this.layout ? {
        id: this.layout.id, method: this.layout.method, derived: !!this.layout.derived,
        lapLength: this.layout.lapLength, laps: this.layout.laps,
        lanes: this.layout.lanes.length,
        start: this.layout.lanes.map((l) => l.start.map((v) => +v.toFixed(2))),
        finish: this.layout.lanes.map((l) => l.finish.map((v) => +v.toFixed(2))),
      } : null,
      lanes: this.lanes.map((l, i) => ({
        length: +l.length.toFixed(2), lapLength: +l.lapLength.toFixed(2), laps: l.laps,
        start: { x: +l.start.x.toFixed(2), z: +l.start.z.toFixed(2), headingDeg: +l.start.headingDeg.toFixed(2) },
        /** where the truck is ACTUALLY placed: the authored slot, or the flat spot it walked to */
        grid: this.gridSlots[i]
          ? { x: +this.gridSlots[i].x.toFixed(2), z: +this.gridSlots[i].z.toFixed(2),
              headingDeg: +this.gridSlots[i].headingDeg.toFixed(2), shiftM: +this.gridSlots[i].s.toFixed(2),
              relief: this.gridSlots[i].relief, shifted: this.gridSlots[i].shifted }
          : null,
        checkpoints: l.checkpoints.length,
        /** THE MANDATORY OBSTACLES this lane is judged on (arc length per lap, + the line width) */
        jumps: l.jumps.map((j) => ({ s0: j.s0, s1: j.s1, halfWidthM: j.halfWidthM, apexM: j.apexM })),
        halfWidthM: l.halfWidthM,
        /** THE OUT-OF-LANE ALLOWANCE this lane is judged against: straight value and corner max */
        turnAllowM: { base: +l.turnAllowBase.toFixed(2), max: +l.turnAllowMax.toFixed(2), ds: TURN_ALLOW_DS },
      })),
      round: this.roundName, heat: this.heatLabel,
      net: this.netMode ? {
        round: this.netRound, peerName: this.netPeerName, peerTime: this.netPeerTime,
        peerFrac: +this.netPeerFrac.toFixed(3), reported: this.netReported,
        startAt: this.netStartAt, ghostOwnedExternally: this.externalGhost,
        /** which lane the LOCAL truck races and which one the peer is drawn on */
        localLane: this.myLane(), peerLane: this.oppLane(),
      } : null,
      /** The peer truck's body on the ghost (net only): what was asked for and what is mounted. */
      ghostBody: this.ghostBodyId ? { ...this.ghostBodyStats } : null,
      elapsed: +this.elapsed.toFixed(3),
      playerTime: this.playerTime, aiTime: this.aiTime, winner: this.winner,
      /** THE TIMES BEFORE THE PENALTIES (the HUD prints "11.85 +5 = 16.85"). */
      playerRawTime: this.playerRawTime, aiRawTime: this.aiRawTime,
      /** THE START TREE: the lamp, how long it has been up, the foul flag, and the AI's own hold. */
      startLight: this.startLight,
      startLightT: +this.lightStateT.toFixed(3),
      startSeqT: +this.startSeqT.toFixed(3),
      stagedHoldS: +this.stagedHoldS.toFixed(3),
      aiHoldS: +this.aiHoldS.toFixed(3),
      playerFoul: this.playerFoul,
      playerReact: this.playerReact, aiReact: this.aiReact,
      player: {
        x: +pp.x.toFixed(3), z: +pp.z.toFixed(3), yawDeg: +((pp.yaw * 180) / Math.PI).toFixed(2),
        speedMps: +pp.speed.toFixed(2), s: +this.runners[0].s.toFixed(2), frac: +this.runners[0].frac.toFixed(3),
        /** the player's own up-vector dot with world +Y: 1 upright, negative on its roof */
        upY: +pp.upY.toFixed(3),
        laps: this.runners[0].laps, finished: this.runners[0].finished,
        checkpoints: this.runners[0].checkpoints.slice(), respots: this.runners[0].respots,
        /** reaction time (s from green), the penalties booked, their sum, and the worst offset */
        react: this.runners[0].react,
        penalties: this.runners[0].penalties.map((q) => ({ ...q })),
        penaltyS: this.runners[0].penS,
        maxLatM: +this.runners[0].maxLat.toFixed(2),
      },
      ai: aiPose ? {
        x: +aiPose.x.toFixed(3), z: +aiPose.z.toFixed(3), yawDeg: +((aiPose.yaw * 180) / Math.PI).toFixed(2),
        speedMps: +aiPose.speed.toFixed(2), upY: +aiPose.upY.toFixed(3), grounded: aiPose.grounded,
        /** body ROLL (deg, + = leaning left) and PITCH (deg, + = nose up): upY is total tilt */
        rollDeg: +((aiPose.roll * 180) / Math.PI).toFixed(1),
        pitchDeg: +((aiPose.pitch * 180) / Math.PI).toFixed(1),
        s: +this.runners[1].s.toFixed(2), frac: +this.runners[1].frac.toFixed(3),
        laps: this.runners[1].laps, finished: this.runners[1].finished, time: this.runners[1].time,
        maxSpeedMps: +this.runners[1].maxSpeed.toFixed(2), maxSpeedMph: +(this.runners[1].maxSpeed * 2.23694).toFixed(1),
        checkpoints: this.runners[1].checkpoints.slice(), respots: this.runners[1].respots,
        react: this.runners[1].react,
        penalties: this.runners[1].penalties.map((q) => ({ ...q })),
        penaltyS: this.runners[1].penS,
        maxLatM: +this.runners[1].maxLat.toFixed(2),
        driver: this.aiDriver ? { ...this.aiDriver.info } : null,
        /** The AI's air/attitude assist: pitch, the attitude it is holding, the torques. */
        air: aiAirAssistInfo(),
        /** The AI's rollover carry (its own instance of src/rolloverAssist.ts). */
        rollover: aiRolloverInfo(),
        rolloverLog: this.aiRollLog.map((r) => ({ ...r })),
        band: +this.aiBand.toFixed(3),
      } : null,
      band: +this.aiBand.toFixed(3),
      /** THE GRID INVARIANT: both trucks' upY at the last grid arm / lights-out (floor 0.99). */
      upright: this.uprightReport(),
      diag: { ...this.diag, lastHeatEnd: this.diag.lastHeatEnd },
      bracket: b ? {
        roundIdx: b.roundIdx, playerSlot: b.playerSlot, playerOut: b.playerOut, outRound: b.outRound,
        champion: b.champion, done: b.done, basePace: b.basePace,
        trucks: b.trucks.map((t) => `${t.name}(${t.rating}${t.isPlayer ? ',you' : ''})`),
        rounds: b.rounds.map((r) => r.heats.map((h) => ({
          a: h.a, b: h.b, tA: h.timeA, tB: h.timeB, w: h.winner, sim: h.simulated,
        }))),
      } : null,
    };
  }

  /** Switch track (reloads the page: the arena is built once at boot). */
  switchTrack(trackId: string): boolean {
    if (!trackId || trackId === this.h.trackId) return false;
    selectTrack(trackId);
    return true;
  }
}

// ------------------------------------------------------- opponent livery plumbing ---

/**
 * Readability pass for a converted body (the same numbers heroModel's tuneHeroMaterials uses:
 * showroom metal/roughness under this light rig blows out to white). Duplicated here because
 * heroModel keeps its copy private and owns ONE truck; the opponent's body is mounted by this
 * module so the player's truck is never touched.
 */
function tuneBodyMaterials(body: THREE.Object3D): void {
  const seen = new Set<any>();
  const GLASS = /lexan|glass|window/i;
  const FIBRE = /fib(?:er|re)glass/i;
  body.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      const name = String(m.name ?? '');
      if (typeof m.roughness === 'number') m.roughness = Math.max(m.roughness, 0.55);
      if (typeof m.metalness === 'number') m.metalness = Math.min(m.metalness, 0.05);
      if (typeof m.envMapIntensity === 'number') m.envMapIntensity = 0.55;
      const flagged = m.userData ? m.userData.mjTwoSidedShell : undefined;
      const role = typeof flagged === 'string' ? flagged : (FIBRE.test(name) ? 'inner' : '');
      if (role === 'outer' || role === 'inner') {
        m.side = THREE.FrontSide;
        if (role === 'inner') { m.polygonOffset = true; m.polygonOffsetFactor = 1; m.polygonOffsetUnits = 2; }
      }
      if (GLASS.test(name) && !FIBRE.test(name)) {
        m.transparent = true; m.opacity = 0.35; m.roughness = 0.1; m.depthWrite = false;
        m.polygonOffset = true; m.polygonOffsetFactor = -1; m.polygonOffsetUnits = -2;
      }
      m.needsUpdate = true;
    }
  });
}

/** Do this truck's skin target material slots exist on that body? (family match test) */
function skinFits(body: THREE.Object3D, def: TruckDef): boolean {
  const names = new Set<string>();
  body.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
      if (m && m.name) names.add(String(m.name));
    }
  });
  const targets = skinTargets(def);
  if (!targets.length) return false;
  for (const [want] of targets) {
    if (want === '*') continue;                       // wildcard slot: any BM_Body_* material works
    if (!names.has(want)) return false;
  }
  return names.size > 0;
}

export interface RaceApi {
  start(trackId?: string): Promise<any>;
  state(): any;
  bracket(): any;
  skipToRound(n: number, force?: boolean): Promise<any>;
  finishForTest(seconds?: number): any;
  exit(): void;
  /** THE GRID INVARIANT: both trucks' upY at every grid arm / lights-out (floor 0.99). */
  upright(): any;
  rematch(): Promise<any>;
  clear(): void;
  layout(): any;
  /** The on-track guidance: what it built, how many draw calls it costs, and the next gate. */
  guidance(): any;
  /** The AI's air/attitude assist: its constants (optionally patched) and its live state. */
  airAssist(patch?: Record<string, number | boolean>): any;
  /**
   * The AI's rollover carry: its live state, the log of engagements, and (optionally) a patch of
   * ROLLOVER_ASSIST. NOTE the tunables are the SHARED object, so a patch here changes the
   * player's carry as well — a probe tool, never something gameplay calls.
   */
  rollover(patch?: Record<string, number | boolean>): any;
  /** PROBE HOOK: pin the AI's pace and/or retune its driver (see Race.aiTune). */
  aiTune(patch?: { maxSpeed?: number | null; tuning?: Partial<AiTuning> | null }): any;
  /** The dirt height under a world point (the sampler the AI's jump plan reads). */
  groundY(x: number, z: number): number;
  /** The AI driver's measured lane + speed plan: curvature, corner limits, plan, ramps. */
  aiProfile(step?: number): any;
  /**
   * THE TURN ALLOWANCE the out-of-lane rule is judged against this heat: per lane, the straight
   * threshold `halfWidth + 2 m`, the corner maximum, and the `s` ranges where the swing raises
   * the limit, plus `at(s)` to read the table the way the judge does.
   */
  allowance(): any[];
}

/** Wire the `__RACE` debug handle (main.ts calls this once at boot). */
export function installRaceHandle(race: Race, helpers: {
  stepSim: (n: number, input?: any) => any;
  place: (x: number, y: number, z: number, yawDeg?: number) => void;
  groundY: (x: number, z: number) => number;
}): RaceApi {
  const api: RaceApi = {
    /** Start (or resume) the bracket. A different trackId switches track (reloads). */
    async start(trackId?: string) {
      if (trackId && race.switchTrack(trackId)) return { reloading: true, trackId };
      const res = await race.startBracket();
      return { ok: res.ok, error: res.error, state: race.state() };
    },
    state() { return race.state(); },
    bracket() { return race.bracketView(); },
    async skipToRound(n: number, force = true) {
      await race.skipToRound(n, force);
      return race.state();
    },
    /**
     * Teleport the player along its own lane at `seconds` pace, then DRIVE it over the finish
     * line. The last stretch is deliberately not a teleport: on a closed loop the lane's final
     * waypoint IS the finish point, so a hop that lands exactly on it never crosses the plane
     * (asked at s > length, `pointAt` on a closed path clamps to the end) and the finish test
     * would never run — the helper would report a lap that never finished. Ten metres of real
     * throttle on the lane's own heading is the same segment test a driven heat uses.
     */
    finishForTest(seconds = 6) {
      const lane = race.lanes[0];
      if (!lane) return { ok: false, error: 'no lane' };
      const total = lane.length;
      const speed = total / Math.max(0.5, seconds);
      const stepS = Math.max(1.5, speed / 60);      // metres per scripted hop
      const RUN_IN = 10;                            // m of lane driven for real, at the line
      // the finish only counts while the heat is running: burn the start lights first
      for (let i = 0; i < 420 && race.phase === 'grid'; i++) {
        helpers.stepSim(1, { forward: 0, right: 0, brake: 1, handbrake: 1 });
      }
      // drive the polyline in hops (2 physics steps each), advancing the race clock the way a
      // real truck covering that distance would
      let s = 0;
      let t = 0;
      race.setElapsedForTest(0);
      while (s < total - RUN_IN) {
        const p = race.lanePoint(0, s);
        helpers.place(p.x, helpers.groundY(p.x, p.z) + 2.2, p.z, p.headingDeg);
        helpers.stepSim(2, { forward: 0, right: 0, brake: 0, handbrake: 0 });
        s += stepS;
        t += stepS / speed;
        race.setElapsedForTest(t);
      }
      // the run-in: on the lane, aimed at the finish line, on the throttle until the plane is
      // crossed. The heading is the CHORD from the run-in point to the lane's end, not the local
      // tangent there: 10 m before the line the lane can still be curving (World Finals 25 ends
      // in a 90 deg sweep, where the tangent at s = length - 10 points 60 deg off the line and a
      // truck held on it drives straight past the finish).
      const p0 = race.lanePoint(0, Math.max(0, total - RUN_IN));
      const pe = race.lanePoint(0, total);
      const chord = (Math.atan2(pe.x - p0.x, pe.z - p0.z) * 180) / Math.PI;
      helpers.place(p0.x, helpers.groundY(p0.x, p0.z) + 2.2, p0.z, chord);
      helpers.stepSim(3, { forward: 0, right: 0, brake: 1, handbrake: 1 });
      for (let k = 0; k < 40 && race.playerTime === null; k++) {
        helpers.stepSim(20, { forward: 1, right: 0, brake: 0, handbrake: 0 });
      }
      const crossed = race.playerTime !== null;
      return {
        ok: crossed, seconds: +race.elapsed.toFixed(2), crossed,
        state: race.state(),
      };
    },
    exit() { race.exit(); return race.state(); },
    /** THE GRID INVARIANT: both trucks' upY at every grid arm / lights-out since the last heat. */
    upright() { return race.uprightReport(); },
    async rematch() { await race.startBracket({ fresh: true }); return race.state(); },
    clear() { clearBracket(); return true; },
    layout() { return race.layout; },
    guidance() {
      return { ...race.guidanceStats(), next: race.nextGateNow(), view: race.view() };
    },
    airAssist(patch?: Record<string, number | boolean>) {
      if (patch && typeof patch === 'object') {
        for (const k of Object.keys(patch)) {
          if (k in AI_AIR_ASSIST) (AI_AIR_ASSIST as any)[k] = patch[k];
        }
      }
      return { tuning: { ...AI_AIR_ASSIST }, info: aiAirAssistInfo() };
    },
    rollover(patch?: Record<string, number | boolean>) {
      const T = aiRolloverTunables() as unknown as Record<string, number | boolean>;
      if (patch && typeof patch === 'object') {
        for (const k of Object.keys(patch)) if (k in T) T[k] = patch[k];
      }
      return { tuning: { ...aiRolloverTunables() }, ...race.rolloverReport() };
    },
    aiTune(patch?: { maxSpeed?: number | null; tuning?: Partial<AiTuning> | null }) {
      return race.aiTune(patch ?? {});
    },
    groundY(x: number, z: number) { return race.groundYAt(x, z); },
    aiProfile(step?: number) { return race.aiProfile(step ?? 2); },
    allowance() { return race.allowanceReport(); },
  };
  return api;
}
