/**
 * Monster Jam freestyle judging — the real sport's model, driven entirely from physics.
 *
 * How the sport actually scores a freestyle run (Monster Jam / USHRA):
 *   - 3 to 5 judges, each scoring the run 1-10 (half points), summed (30-50 max). A judge who
 *     scores is scoring the whole run, not a single category; the criteria below are what the
 *     published judging guidelines tell them to weigh.
 *   - Criteria: amount of air and the height/length/verticality of the jumps; variety and number
 *     of tricks; difficulty of the tricks; use of the whole track and of EVERY obstacle
 *     (cars, buses, caravans, dirt jumps); speed/momentum through the run; donuts / cyclone
 *     donuts; saves (driving out of a rollover, two-wheel saves); combinations in one pass;
 *     hitting obstacles in reverse; the finish / a spectacular "wow" moment.
 *   - Also scored: using the full allotted time ("no stops — use the full time allotted").
 *   - Deductions: rollovers, dead time, reversing when not hitting an obstacle.
 *   - 2020+: a truck must complete 30 seconds to qualify for a score at all. Miss it and the run
 *     is worth nothing, however big the crash was.
 *
 * This module turns a physics trace into that model in three layers:
 *   1. RunTracker — a per-step state machine that recognises NAMED MOVES from the truck body
 *      (air time and rise, long jumps, full-rotation flips and barrel rolls integrated from the
 *      body orientation, wheelies / sky wheelies / slap wheelies / stoppies, moonwalks — the
 *      reverse wheelie on the front tyres — donuts and cyclones, weighted obstacle crushes,
 *      saves, criss-crosses, wall rides, combos, the finish).
 *   2. Criteria — six weighted sub-scores in 0..1 (Air, Variety, Difficulty, Use of Track, Saves,
 *      Finish) plus a cleanliness factor (dead time, time on the lid, rollover end).
 *   3. JudgeCards — three deterministic judge personas with their own weights, strictness and
 *      taste. Each judge's card is the sum of their six sub-score points, so on every card the
 *      sub-scores add up exactly to the /10 score, and the three cards add up exactly to /30.
 *
 * Pure logic, no DOM, no randomness: the same run always produces the same scorecard.
 */

// The 2-WHEEL SKILLS measurement (src/skills.ts) is the other half of the model this file
// judges: `scoreSkills` below turns a SkillTracker into the same scorecard shape as freestyle.
import { SKILL_TIME, SKILL_ATTEMPTS, SKILL_BARS, SkillTracker, maneuverName } from './skills';
import type { SkillSnapshot, SkillKey, SkillAttempt } from './skills';

export { SKILL_TIME, SKILL_ATTEMPTS };

// ---------------------------------------------------------------------- tune ---

/** Stadium freestyle clock (seconds) — the whole allotment is part of the score. */
export const EVENT_TIME = 120;
/** 2020+ rule: a truck must complete this many seconds to receive a score. */
export const QUALIFY_TIME = 30;
/** A big move inside the last N seconds is the finish the judges reward. */
export const FINISH_WINDOW = 10;

/**
 * Every threshold the move recognition uses, in one place — exported so the HUD, the scorecard
 * legend and the scripted checks all read the same numbers (`__MJ.judgingRule()`).
 */
export const TH = {
  // ---- air ----
  /** Take-off speed (m/s) below which a loss of contact is a hop, not a jump. */
  AIR_MIN_SPEED: 1.5,
  /** Flights shorter than this are noise, not moves. */
  AIR_MIN_TIME: 0.45,
  BIG_AIR_RISE: 2.0, BIG_AIR_TIME: 1.0,        // ~6.5 ft of air
  HUGE_AIR_RISE: 3.5, HUGE_AIR_TIME: 1.6,      // ~11.5 ft
  MONSTER_AIR_RISE: 5.0, MONSTER_AIR_TIME: 2.3, // ~16.5 ft (real trucks reach 30 ft)
  LONG_JUMP_DIST: 12, MEGA_JUMP_DIST: 22,
  NOSE_DIVE_PITCH: -0.45,                      // rad: nose more than 26 deg down at touchdown
  CLEAN_LAND_UP_Y: 0.85,                       // upright enough to "stick" a rotation
  // ---- flips (full 360 deg about a horizontal axis, integrated from the body) ----
  FLIP_MIN_AIR: 0.45,
  /**
   * Forgiveness on the integrated rotation: 0.35 rad = 20 deg. MEASURED: the air-pitch assist
   * caps the body's pitch rate at 4.0 rad/s (main.ts AIR_PITCH_RATE_CAP) over the 1.4-1.8 s of
   * air the Allegiant kicker gives, i.e. 320-412 deg — a real 360 that lands a few degrees short
   * of the full turn was being thrown away (the old 0.1 rad needed 354.3 deg). 340 deg is still
   * a backflip to any judge and still far past any wheelie (grounded) or nose-dive (< 90 deg).
   */
  FLIP_TOL: 0.35,
  /**
   * A rotation SPLIT by a brief touchdown (a tyre brushing the lip, a hop that lands and
   * re-launches) is still one rotation: a partial airborne rotation of at least this much
   * (0.9 rad = 52 deg) carries into the next flight if it starts inside FLIP_CARRY_WINDOW.
   */
  FLIP_CARRY_MIN: 0.9,
  FLIP_CARRY_WINDOW: 0.6,
  // ---- wheelies ----
  WHEELIE_PITCH: 0.12, WHEELIE_SPEED: 2, WHEELIE_MIN: 1.5,
  SKY_WHEELIE_PITCH: 1.05, SKY_WHEELIE_MIN: 0.6,
  SLAP_MIN: 0.35, SLAP_WINDOW: 0.9, SLAP_MIN_NEW: 0.3, SLAP_COOLDOWN: 3.0,
  STOPPIE_PITCH: -0.12, STOPPIE_MIN: 0.6,
  // ---- moonwalk: the REVERSE WHEELIE — balanced on the front tyres, nose down, backing up ----
  // Monster Jam's own glossary defines it under STOPPIE ("the truck noses onto its front wheels,
  // leaving the rear wheels in the air. Many drivers will put the truck in reverse and 'moonwalk'
  // it") and Road & Track calls Ryan Anderson's Syracuse moonwalk "a slow-motion wheelie while
  // driving in reverse". So the two things that make it a moonwalk and not a stoppie are: the
  // FRONT tyres are the only wheels on the dirt with the nose genuinely down, and the truck is
  // TRAVELLING BACKWARD (the signed forward speed, not |speedMph| — a brake-stop nose-dive reads
  // the same absolute speed and is a stoppie).
  /**
   * Nose-down angle (rad) that counts: ~8.6 deg nosed over. Measured on the live sim: reversing
   * STRAIGHT never gets past -0.093 rad (0.00 s held), while throwing the truck into a reverse
   * turn and letting it stand up on the nose holds 0.30 s at -0.15..-0.28 — so the pitch bar
   * alone separates the move from ordinary reversing.
   */
  MOONWALK_PITCH: -0.15,
  /** Backward speed (m/s) it has to be travelling: 2 m/s ≈ 4.5 mph the wrong way. */
  MOONWALK_REV: 2.0,
  /**
   * The balance has to be HELD this long before it banks — a bump through the nose is not a move.
   * Measured: the best deliberate reverse-turn balance holds ~0.30 s; straight reversing holds 0.
   */
  MOONWALK_MIN: 0.25,
  /** Held longer than this it pays a bonus (seconds of balance past MOONWALK_MIN -> points). */
  MOONWALK_BONUS_PER_S: 60, MOONWALK_BONUS_MAX: 20,
  /**
   * Still a truck, not a nose-stand crash: the body's up-vector floor (0.55 ≈ 57 deg of pitch).
   * Reversing fast into an obstacle digs the nose in and stands the truck on its bumper
   * (upY ~ 0.05) — that is a wreck, and the SAVE rule owns it, so the moonwalk stands down.
   */
  MOONWALK_UPRIGHT: 0.55,
  // ---- donuts / cyclones ----
  // WHAT THE SPORT SAYS (Monster Jam's own glossary): DONUT = "spinning a Monster Jam truck in
  // circles in one spot"; CYCLONE = "similar to a Donut, but done at a higher speed" (the press
  // kit's line is "a high-speed donut"). The Donut Competition is judged on "rotating the truck
  // as many times and as quickly as possible", so the two things a judge watches are ROTATIONS
  // and SPEED — which is exactly the pair below. A real truck does it on opposite lock (front
  // full lock, rear steer the other way) with the throttle pinned: in this game that is the
  // default input, because A/D drive the rear axle's own steer while A/D also steer the front
  // (src/inputs.ts), which is the counter-steer.
  //
  // MEASURED on Allegiant, 120 Hz, the real input path (__MJ.press('w')+press('a') and
  // stepAssisted), 4 s-12 s of held W+A from a standstill:
  //   yaw rate   p50 1.66-2.07 rad/s, p90 2.3-2.5, peak 3.34   (a lane change / slow turn: < 0.5)
  //   speed      p50 10.4-12.6 mph, p90 13.5-17.8, peak 19-21   (the truck SLIDES: total speed)
  //   rotation   2.02 turns in 8 s, 3.6 turns in 12 s
  // The old gate (|yaw| > 1.0 rad/s AND speed < 14 mph, 0.5 s gap) held only 12-49 % of a real
  // donut, so a 12 s spin was needed before ONE rotation banked and the player's report was
  // right; the same 14 mph ceiling also made a CYCLONE ("a donut at a higher speed")
  // unreachable, because any genuinely fast spin reads 15-21 mph and the gate shut.
  /**
   * THE PIVOT TEST. This replaced a bare yaw-rate gate, and it had to: a yaw rate cannot tell a
   * donut from a corner, because a corner IS a yaw rate. With DONUT_YAW 0.55 at anything under
   * 26 mph a 15 mph full-lock corner (1.26 rad/s) and a whole 18 mph lap of a 12 m circle (12.5
   * rad of yaw = 2 rotations) both read as a spin, and the judges called ordinary driving a donut.
   *
   * What actually separates them is the TURN RADIUS, r = speed / yawRate, and a truck that is
   * merely ROLLING has a hard floor on it: its own steering geometry, 5.32 m (wheelbase 3.048 m /
   * tan(lock 0.52 rad)) at ANY speed. A donut is the tyres SLIDING, inside that floor.
   *
   * MEASURED in the game (Allegiant, the real keyboard path W+A = 4WS full lock, 120 Hz, radius
   * taken only while |yawRate| > 0.5 and a tyre is down):
   *   donut 5 s    1.24 turns, mean yaw 1.55 rad/s at 13.6 mph, r p50 3.59 m, peak lean 11.3 deg
   *   donut 9 s    2.22 turns, mean yaw 1.55 rad/s at 14.0 mph, r p50 3.55 m, peak lean 11.4 deg
   *   donut 13 s   3.29 turns, mean yaw 1.59 rad/s at 13.8 mph, r p50 3.71 m, peak lean 11.4 deg
   *   fanned spin  1.77 turns, mean yaw 1.65 rad/s at 18.8 mph, r p50 3.94 m, peak lean 21.8 deg
   *   4WS full-lock CORNER at 10-16 mph: r p50 4.09-4.6 m, ACCREDITED ROTATION 0.25-0.38 turns
   *   18 mph lap of a 12 m circle: r 6-15 m, 0.12-0.27 turns; brake-stop r p50 2.3 m at 0.4 rad/s.
   * The radius does NOT separate a 4WS full-lock corner from a donut on this truck (they overlap
   * at 4.1-4.6 m) — what separates them is that the corner nets 0.38 of a turn and stops, while a
   * donut nets 1.2-3.3 TURNS in one direction. So the rungs below are the real test and the
   * radius is only "not a wide cornering arc": 5.6 m is above every measured donut sample and
   * 2.5x under the lap. (A first pass at 4.6 m threw away half a real donut's rotation and the
   * 5/9/13 s ladder stopped awarding — measured, and why it is 5.6.) The yaw gate is the spin itself (a real donut turns 1.8-2.0 rad/s); the speed floor
   * exists because r = v / yaw collapses to zero as v does (a 25 mph brake-stop read sub-metre
   * "radii" at 0.4-0.6 rad/s); and DONUT_BOX is the SPOT the glossary's "in circles in ONE SPOT"
   * asks for, measured as bounding travel from the spin's own centroid.
   */
  DONUT_YAW: 0.85,
  DONUT_RADIUS: 5.6,
  DONUT_MIN_SPEED: 4,
  /**
   * Total-speed ceiling (mph). It was 26, and that is a cliff under a real cyclone: the glossary
   * defines a cyclone as a donut at a HIGHER speed, and a 28.9 mph spin (record pace at 2.8 m)
   * scored zero because of this line. 35 covers that spin (30.8 mph at a 3 m radius) and the
   * radius gate plus the rotation ladder still throw a corner out — speed is not what excludes it.
   */
  DONUT_SPEED: 35,
  /** How far (m) the truck may stray from the centroid of its own spin before the run is dropped.
   *  The truck SLIDES outward while it spins, and on this driveline it slides a LOT: measured
   *  through the REAL input path (press('w')+press('a'), 120 Hz, damage off) a plain 10 s power
   *  donut walks ~50 m of path across a 21 x 23 m box. At 12 m the box was throwing the run away
   *  mid-rotation — the same runs accumulated 1.9-2.4 TURNS of signed yaw while only ONE rotation
   *  banked, which is exactly what kept double_/triple_ from ever firing. 20 m is still a leash
   *  against a runaway arc, and it is not what excludes a corner: a 4WS full-lock corner nets
   *  0.25-0.38 turns and the 5.6 m radius gate already keeps every cornering sample out. */
  DONUT_BOX: 20,
  /**
   * Mean speed INSIDE the rotation that makes it a cyclone rather than a donut (mph). MEASURED
   * through the real input path on Allegiant (12 runs, 22 banked rotations): speed no longer
   * SEPARATES the two. A plain held donut banks its rotations at 11.0-14.3 mph; the rotations in
   * which the truck is up on its side (18-29 deg of tilt, the real cyclone) ran 12.0-13.0 mph —
   * INSIDE the plain band — while the fastest rotation measured (16.3 mph, 2 s of entry speed
   * then full lock) leaned only 14.1 deg and stayed a donut. The old 12.5 mph sat inside the
   * plain band too: it credited a plain donut as a CYCLONE in 2 of 5 runs and refused a 29.2 deg
   * rotation at 12.02 mph. So this constant is now only a FLOOR — the rotation was actually
   * driven — and CYCLONE_LEAN is what decides. 12.0 is the slowest up-on-the-side rotation
   * measured.
   */
  CYCLONE_SPEED: 12.0,
  /**
   * THE LEAN (deg of body tilt inside the banked rotation): THIS is the cyclone/donut split, and
   * it is the sport's own picture — the truck up on the side. MEASURED peak tilt per rotation,
   * real input path: a plain power donut (W+A held from a standstill) 11.0-15.8 deg over 14
   * rotations; the rotations where the truck is genuinely up on the side 18.1-29.2 deg. The old
   * 15 sat INSIDE the plain band (two plain rotations read 15.14 and 15.76 deg, and 15 deg is
   * reachable without doing anything special). 17 is above every plain rotation measured and
   * under the lowest real cyclone measured (18.12).
   *
   * WHY THE LEAN ROUTE IS NOT DEAD (the `pivot` escalation in src/truck.ts gives up 85 % of the
   * roll damper and 40 % of the sway bars): measured, that cut is NOT what holds the truck at
   * 12 deg. With the cut removed entirely the same donut leans 10.2-13.1 deg (LOWER, not
   * higher); with the roll damper switched fully OFF at full pivot it leans 27-29 deg and rolls
   * the truck over in 2 of 3 runs. So there is no rollover-safe roll-damper setting that
   * separates a cyclone from a donut, and the gate has to be the thing that moves.
   */
  CYCLONE_LEAN: 17,
  /**
   * NOT A CREDIT ROUTE. It used to be an OR with CYCLONE_LEAN: mean yaw >= 2.6 banked a cyclone
   * with no lean at all. 2.6 rad/s is below a real fast donut (Guinness pace is 4.6), so an
   * 8°-lean trace at record pace scored dozens of cyclones. Lean is the separator — speed and
   * yaw overlap a donut and a cyclone on this truck. The constant stays so a probe can still
   * read the old number; the classifier does not.
   */
  CYCLONE_YAW: 2.6,
  /** Seconds the spin may drop out (a bump, a bounce) and still be the same spin. */
  DONUT_GAP: 0.75,
  /** upY floor: a two-wheel wall ride or a rollover is not a donut. */
  DONUT_UPRIGHT: 0.6,
  // ---- two wheels down on one side: wall ride ----
  TWO_WHEEL_MIN: 1.0, TWO_WHEEL_SPEED: 8,
  // ---- saves ----
  SAVE_TILT: 0.5,        // upY < cos 60 deg: tilted past 60 deg, a save is now on
  BIG_SAVE_TILT: 0.0,    // upY < 0: past 90 deg, a two-wheel save
  SAVE_MIN: 0.25,        // seconds of tilt before it can count as a save
  BIG_SAVE_MIN: 0.5,     // a two-wheel save has to be held, not a wobble through 90 deg
  SAVE_RECOVER: 0.85,    // upright again: the save is cashed in
  SAVE_MAX: 3.0,         // a scare that lasts longer than this is a crash, not a save
  POWER_OUT_SPEED: 2.0,  // m/s of speed gained while tilted = "power out"
  // ---- criss-cross / cross threading ----
  REVERSAL_ANGLE: 110, REVERSAL_SPEED: 6, REVERSAL_DWELL: 0.5,
  /** Sampling interval and depth of the direction history a reversal is measured against. */
  REVERSAL_SAMPLE: 0.05, REVERSAL_SAMPLES: 6,
  /** One reversal can only be counted this often (s). */
  REVERSAL_LOCK: 1.0,
  CRISS_CROSS_N: 3, CROSS_THREAD_N: 6,
  // ---- combos and the finish ----
  COMBO_WINDOW: 3.0, COMBO_MIN: 3, COMBO_MAX_PTS: 20,
  FINISH_BIG_PTS: 14,
  // ---- obstacle crushes ----
  CRUSH_COOLDOWN: 6.0,        // seconds before the same obstacle can score again
  PANCAKE_EVENTS: 4,          // crush increments it takes to flatten a wreck
  // ---- track coverage ----
  TRACK_HALF_X: 40, TRACK_HALF_Z: 64,   // arena bounds (public/assets/track/terrain.json)
  DEAD_SPEED: 2,
} as const;

// -------------------------------------------------------------------- types ---

export type MoveFamily = 'air' | 'flip' | 'wheelie' | 'donut' | 'obstacle' | 'save' | 'style' | 'finish';
/** Families that count toward the variety criterion (finish is scored separately). */
export const VARIETY_FAMILIES: MoveFamily[] = ['air', 'flip', 'wheelie', 'donut', 'obstacle', 'save', 'style'];

export interface MoveRecord {
  /** Catalogue id (see MOVES). */
  id: string;
  /** What the judges call it — 'Huge Air', 'Backflip', 'School Bus Crush'. */
  name: string;
  family: MoveFamily;
  /** Points this move is worth. */
  pts: number;
  /** Seconds on the clock when it was completed. */
  t: number;
  /** Physics that earned it — '4.1 m of air, 1.9 s hang time'. */
  detail: string;
  /** Difficulty multiplier for the DIFFICULTY criterion. */
  tier: number;
  /** True when the same move had already been done earlier in the run (worth less each time). */
  repeat?: boolean;
}

export interface MoveSpec {
  id: string; name: string; family: MoveFamily; pts: number; tier: number;
}

/**
 * The move table. Points are the raw "what happened" currency; the six criteria and the judge
 * cards are derived from it (see scoreRun), so this is the single place a move's worth lives.
 */
export const MOVES: Record<string, MoveSpec> = {
  // ---- air ----
  big_air:            { id: 'big_air',            name: 'Big Air',              family: 'air',      pts: 12, tier: 1.0 },
  huge_air:           { id: 'huge_air',           name: 'Huge Air',             family: 'air',      pts: 26, tier: 1.3 },
  monster_air:        { id: 'monster_air',        name: 'Monster Air',          family: 'air',      pts: 44, tier: 1.6 },
  long_jump:          { id: 'long_jump',          name: 'Long Jump',            family: 'air',      pts: 14, tier: 1.0 },
  mega_jump:          { id: 'mega_jump',          name: 'Mega Jump',            family: 'air',      pts: 30, tier: 1.4 },
  nose_dive:          { id: 'nose_dive',          name: 'Nose Dive',            family: 'air',      pts: 8,  tier: 0.9 },
  // ---- rotations ----
  backflip:           { id: 'backflip',           name: 'Backflip',             family: 'flip',     pts: 55, tier: 1.8 },
  double_backflip:    { id: 'double_backflip',    name: 'Double Backflip',      family: 'flip',     pts: 95, tier: 2.0 },
  front_flip:         { id: 'front_flip',         name: 'Front Flip',           family: 'flip',     pts: 60, tier: 1.9 },
  barrel_roll:        { id: 'barrel_roll',        name: 'Barrel Roll',          family: 'flip',     pts: 48, tier: 1.7 },
  double_barrel_roll: { id: 'double_barrel_roll', name: 'Double Barrel Roll',   family: 'flip',     pts: 86, tier: 1.9 },
  stuck_landing:      { id: 'stuck_landing',      name: 'Stuck the Landing',    family: 'style',    pts: 8,  tier: 1.0 },
  // ---- wheelies ----
  wheelie:            { id: 'wheelie',            name: 'Wheelie',              family: 'wheelie',  pts: 7,  tier: 0.9 },
  sky_wheelie:        { id: 'sky_wheelie',        name: 'Sky Wheelie',          family: 'wheelie',  pts: 18, tier: 1.2 },
  slap_wheelie:       { id: 'slap_wheelie',       name: 'Slap Wheelie',         family: 'wheelie',  pts: 11, tier: 1.1 },
  stoppie:            { id: 'stoppie',            name: 'Stoppie',              family: 'wheelie',  pts: 12, tier: 1.2 },
  // THE MOONWALK — a reverse wheelie: nosed onto the front tyres and backing up. Real drivers
  // call it one of the hardest technical moves there is (Cynthia Gauthier: "I will say the
  // moonwalk is tough for me. That's the one you stay on your front wheels and you go in
  // reverse"), so it is the top-paying non-rotation move in the table: above the backflip (55)
  // and the front flip (60), under only the double backflip (95). Tier 1.9 = elite difficulty.
  moonwalk:           { id: 'moonwalk',           name: 'Moonwalk',             family: 'wheelie',  pts: 70, tier: 1.9 },
  // ---- donuts / cyclones ----
  donut:              { id: 'donut',              name: 'Donut',                family: 'donut',    pts: 8,  tier: 0.7 },
  double_donut:       { id: 'double_donut',       name: 'Double Donut',         family: 'donut',    pts: 14, tier: 0.8 },
  triple_donut:       { id: 'triple_donut',       name: 'Triple Donut',         family: 'donut',    pts: 22, tier: 0.9 },
  cyclone:            { id: 'cyclone',            name: 'Cyclone',              family: 'donut',    pts: 12, tier: 1.0 },
  double_cyclone:     { id: 'double_cyclone',     name: 'Double Cyclone',       family: 'donut',    pts: 22, tier: 1.1 },
  triple_cyclone:     { id: 'triple_cyclone',     name: 'Triple Cyclone',       family: 'donut',    pts: 32, tier: 1.2 },
  // ---- obstacles (weighted by what got crushed) ----
  crush_car:          { id: 'crush_car',          name: 'Crush Car',            family: 'obstacle', pts: 6,  tier: 0.8 },
  crush_truck:        { id: 'crush_truck',        name: 'Crush Fire Truck',     family: 'obstacle', pts: 10, tier: 1.0 },
  crush_ramp:         { id: 'crush_ramp',         name: 'Ramp Hit',             family: 'obstacle', pts: 12, tier: 1.1 },
  crush_backflip_ramp:{ id: 'crush_backflip_ramp',name: 'Backflip Ramp Hit',    family: 'obstacle', pts: 14, tier: 1.2 },
  crush_trench:       { id: 'crush_trench',       name: 'Trench Box Hit',       family: 'obstacle', pts: 16, tier: 1.3 },
  crush_bus:          { id: 'crush_bus',          name: 'School Bus Crush',     family: 'obstacle', pts: 18, tier: 1.4 },
  pancake:            { id: 'pancake',            name: 'Pancake',              family: 'obstacle', pts: 12, tier: 1.2 },
  // ---- saves ----
  save:               { id: 'save',               name: 'Save',                 family: 'save',     pts: 12, tier: 1.3 },
  big_save:           { id: 'big_save',           name: 'Two-Wheel Save',       family: 'save',     pts: 20, tier: 1.6 },
  power_out:          { id: 'power_out',          name: 'Power Out',            family: 'save',     pts: 8,  tier: 1.2 },
  // ---- style / track use ----
  wall_ride:          { id: 'wall_ride',          name: 'Two-Wheel Ride',       family: 'style',    pts: 12, tier: 1.2 },
  criss_cross:        { id: 'criss_cross',        name: 'Criss-Cross',          family: 'style',    pts: 14, tier: 1.1 },
  cross_thread:       { id: 'cross_thread',       name: 'Cross Threading',      family: 'style',    pts: 26, tier: 1.3 },
  full_track:         { id: 'full_track',         name: 'Full-Track Sweep',     family: 'style',    pts: 18, tier: 1.1 },
  combo:              { id: 'combo',              name: 'Combo',                family: 'style',    pts: 10, tier: 1.0 },
  // ---- finish ----
  finish_hit:         { id: 'finish_hit',         name: 'Finish Hit',           family: 'finish',   pts: 20, tier: 1.4 },
  clean_finish:       { id: 'clean_finish',       name: 'Clean Finish',         family: 'finish',   pts: 10, tier: 1.0 },
  full_time:          { id: 'full_time',          name: 'Full Two Minutes',     family: 'finish',   pts: 12, tier: 1.0 },
};

// ----------------------------------------------------------------- obstacles ---
// Positions are the real Allegiant 2026 Freestyle layout (src/arena.ts car layout + the authored
// props). main.ts only hands us a crush COUNT, so the hit is typed by where the truck was when it
// happened — the same ordering the sport uses: car < truck < ramp < backflip ramp < trench < bus.

export type ObstacleKind = 'car' | 'firetruck' | 'bus' | 'ramp' | 'backflip_ramp' | 'trench';

export interface ObstacleSpot {
  kind: ObstacleKind;
  label: string;
  x: number; z: number;
  /** Hit radius (m) — generous, because the crush bodies are 2-5 m long. */
  r: number;
  /** Move awarded for hitting it. */
  move: string;
}

export const OBSTACLES: ObstacleSpot[] = [
  // authored wreck row on the banks of the corner ramps
  { kind: 'car',           label: 'Crush Car',       x: -19.67, z: 7.49,  r: 5.5, move: 'crush_car' },
  { kind: 'car',           label: 'Crush Car',       x: 19.93,  z: 7.29,  r: 5.5, move: 'crush_car' },
  { kind: 'car',           label: 'Crush Car',       x: -20.12, z: 9.24,  r: 5.5, move: 'crush_car' },
  { kind: 'car',           label: 'Crush Car',       x: 20.23,  z: 9.16,  r: 5.5, move: 'crush_car' },
  // the yard south of the platform
  { kind: 'bus',           label: 'School Bus',      x: 7.0,    z: -23.0, r: 8.0, move: 'crush_bus' },
  { kind: 'firetruck',     label: 'Fire Truck',      x: -11.0,  z: -23.0, r: 7.0, move: 'crush_truck' },
  { kind: 'car',           label: 'Crush Car',       x: 2.0,    z: -30.0, r: 4.5, move: 'crush_car' },
  { kind: 'car',           label: 'Crush Car',       x: -25.0,  z: -29.0, r: 4.5, move: 'crush_car' },
  // authored MJTrackPropPack props
  { kind: 'backflip_ramp', label: 'Backflip Ramp',   x: 20.07,  z: 29.32, r: 7.0, move: 'crush_backflip_ramp' },
  { kind: 'ramp',          label: 'Ramp',            x: -23.41, z: -1.20, r: 7.0, move: 'crush_ramp' },
  { kind: 'trench',        label: 'Trench Box',      x: 0.0,    z: -53.38, r: 8.0, move: 'crush_trench' },
];

/** The nearest obstacle within its own radius, or null when the truck is in open dirt. */
export function obstacleAt(x: number, z: number): ObstacleSpot | null {
  let best: ObstacleSpot | null = null;
  let bestScore = Infinity;
  for (const o of OBSTACLES) {
    const d = Math.hypot(x - o.x, z - o.z) / o.r;
    if (d <= 1 && d < bestScore) { bestScore = d; best = o; }
  }
  return best;
}

/** Obstacle ordering the sport uses, lowest to highest — exported for the scorecard legend. */
export const OBSTACLE_ORDER: ObstacleKind[] = ['car', 'firetruck', 'ramp', 'backflip_ramp', 'trench', 'bus'];

// -------------------------------------------------------------- snapshot API ---

/** The subset of the game's `TruckSnapshot` the judges read (structurally compatible). */
export interface JudgeSnapshot {
  x: number; y: number; z: number;
  upY: number;
  pitch: number;
  yawRate: number;
  speedMph: number;
  /**
   * SIGNED speed along the truck's forward axis (m/s) — `TruckTelemetry.fwdMps`. `speedMph` is
   * an absolute value, so it cannot tell a forward stoppie from a moonwalk; this can. Optional:
   * a caller that does not pass it can never earn a moonwalk (no invented direction).
   */
  fwdMps?: number;
  yVel: number;
  contact: boolean[];
  grounded: boolean;
  angSpeed?: number;
}

// ------------------------------------------------------------- import note ---
// The 2-WHEEL SKILLS judges (below, `scoreSkills`) share this file with freestyle because they
// share the scorecard: same 3 judge cards, same 1-10 clamp, same "sub-scores add up to the card"
// arithmetic. Their measurement half lives in src/skills.ts (`SkillTracker`), whose five criteria
// are NOT the freestyle six — so nothing here changes what a freestyle run scores.

// ---------------------------------------------------------------- run stats ---

export interface RunStats {
  // ---- the original accumulators (kept: the HUD, the old scorecard and __MJ read them) ----
  clockUsed: number;
  airTime: number;        // current airtime
  airTotal: number;
  maxAir: number;
  airCount: number;
  wheelieTime: number;
  donuts: number;         // full 360s
  maxYawRate: number;
  bigHits: number;
  obstacleHits: number;
  saves: number;
  topSpeed: number;
  distance: number;
  varietyMask: number;    // bitfield of tricks performed
  flipTime: number;       // how long it has been upside-down
  // ---- detailed judging accumulators ----
  maxRise: number;        // highest rise above a take-off point (m)
  maxJump: number;        // longest horizontal distance covered in one flight (m)
  backflips: number;
  frontFlips: number;
  barrelRolls: number;
  skyWheelieTime: number;
  stoppieTime: number;
  moonwalkTime: number;   // seconds balanced on the front tyres while reversing
  twoWheelTime: number;   // seconds riding on two tyres on one side
  crissCross: number;     // direction reversals
  quadrants: number;      // bitfield: 4 track quadrants visited
  cells: number;          // bitfield: 3x3 track grid visited
  obstacleKinds: number;  // bitfield over OBSTACLE_ORDER
  bigSaves: number;       // saves from past 90 degrees
  combos: number;
  deadTime: number;       // seconds parked, not spinning or wheelieing
  timeMoving: number;     // seconds with real speed on the clock
  airSpeedSum: number; airSpeedN: number;   // momentum: mean speed while airborne
  hitSpeedSum: number; hitSpeedN: number;   // mean speed while crushing
  tailSpeedSum: number; tailSpeedN: number; // mean speed over the last FINISH_WINDOW seconds
  movePts: number;        // total of the move log
  difficultyPts: number;  // move points weighted by each move's difficulty tier
  bestMovePts: number;
  finishPts: number;      // move points banked inside the last FINISH_WINDOW seconds
  moves: MoveRecord[];    // the move log, in the order they landed
  endUpright: boolean;    // upright when the clock ran out
}

export function freshStats(): RunStats {
  return {
    clockUsed: 0, airTime: 0, airTotal: 0, maxAir: 0, airCount: 0, wheelieTime: 0,
    donuts: 0, maxYawRate: 0, bigHits: 0, obstacleHits: 0, saves: 0, topSpeed: 0,
    distance: 0, varietyMask: 0, flipTime: 0,
    maxRise: 0, maxJump: 0, backflips: 0, frontFlips: 0, barrelRolls: 0,
    skyWheelieTime: 0, stoppieTime: 0, moonwalkTime: 0, twoWheelTime: 0, crissCross: 0,
    quadrants: 0, cells: 0, obstacleKinds: 0, bigSaves: 0, combos: 0,
    deadTime: 0, timeMoving: 0,
    airSpeedSum: 0, airSpeedN: 0, hitSpeedSum: 0, hitSpeedN: 0,
    tailSpeedSum: 0, tailSpeedN: 0,
    movePts: 0, difficultyPts: 0, bestMovePts: 0, finishPts: 0,
    moves: [], endUpright: true,
  };
}

// trick bits (the legacy bitfield — kept so the HUD/checks that read varietyMask still work)
export const TRICK_WHEELIE = 1 << 0;
export const TRICK_DONUT = 1 << 1;
export const TRICK_BIG_AIR = 1 << 2;
export const TRICK_JUMP = 1 << 3;
export const TRICK_SAVE = 1 << 4;
export const TRICK_SPEED = 1 << 5;
export const TRICK_CRUSH = 1 << 6;
export const TRICK_FLIP = 1 << 7;
export const TRICK_COMBO = 1 << 8;

// ------------------------------------------------------------------ helpers ---

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const fin = (v: number, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const round1 = (v: number): number => Math.round(v * 10) / 10;
const wrapPi = (a: number): number => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const popcount = (bits: number): number => {
  let n = 0, v = bits | 0;
  while (v) { v &= v - 1; n++; }
  return n;
};

/** Deterministic 0..1 hash — the judges' fixed personalities, never a per-run dice roll. */
function hash01(seedStr: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h << 13; h >>>= 0;
  h ^= h >> 17;
  h ^= h << 5; h >>>= 0;
  return (h >>> 0) / 4294967296;
}

// ------------------------------------------------------------- move tracking ---

interface AirSeg {
  t0: number; y0: number; x0: number; z0: number;
  peakY: number;
  pitchRot: number;      // signed rotation in the pitch plane (rad, + = nose-up = backflip)
  rollRot: number;       // rotation about the long axis (rad, absolute)
  /** Seconds of AIR that went into `pitchRot` — a carried rotation brings its own time. */
  rotT: number;
  speed0: number;
  valid: boolean;
}

interface SpinRun {
  /** Rotation accumulated IN the run's own direction (rad, never negative). */
  angle: number;
  /** Full turns already banked. */
  rot: number;
  /** Sum of speedMph over the time inside the gate, and the seconds it was held. */
  speedSum: number; t: number;
  /** +1 / -1 — the direction the truck is spinning; a slalom cancels instead of adding. */
  dir: number;
  /** Sum of |yawRate| * dt over the run, for the mean rate in the detail string. */
  yawSum: number;
  /** The SPOT: running centroid of the spin, its sample count and the worst offset from it. */
  cx: number; cz: number; sn: number; maxOff: number;
  /** THE ROTATION JUST BANKED — its own yaw / speed / lean accumulators (see TH.CYCLONE_*). */
  turnYawSum: number; turnSpeedSum: number; turnLeanSum: number; turnT: number; turnLeanPeak: number;
}
interface HoldRun { t: number; done: boolean; }

/**
 * The move recogniser. Feed it every physics step (`step`), every crush event (`noteCrush`) and
 * call `finish` when the run ends. It writes the whole detailed `RunStats`, move log included.
 */
export class RunTracker {
  stats: RunStats = freshStats();
  /** Event clock (s) the finish window is measured against. */
  eventTime = EVENT_TIME;

  // ---- per-step scratch ----
  private px = 0; private pz = 0; private py = 0;
  private havePrev = false;
  private prevThP = 0;      // previous pitch-plane angle
  private prevTilt = 0;
  private air: AirSeg | null = null;
  private wheelie: HoldRun | null = null;
  private wheelieDone = false;
  private lastWheelieDrop = -99;
  private lastSlapAt = -99;
  private wheelieGapT = 0;
  private stoppie: HoldRun | null = null;
  private moonwalk: HoldRun | null = null;
  private skyT = 0; private skyDone = false;
  private twoWheel: HoldRun | null = null;
  private twoWheelDone = false;
  private spin: SpinRun | null = null;
  private spinGapT = 0;
  /** Partial rotation carried across a brief touchdown (see TH.FLIP_CARRY_*). */
  private flipCarry = 0;
  private flipCarryAt = -99;
  /** Last body attitude, so an air segment still open at the flag can be closed honestly. */
  private lastPitch = 0; private lastUpY = 1;
  // saves
  private scareOn = false; private scareT = 0; private scarePeak = 1; private scareSpeed0 = 0;
  private scarePowerOut = false;
  // travel direction history (criss-cross): 50 ms samples, ~0.3 s deep
  private dirHX: number[] = []; private dirHZ: number[] = [];
  private dirSampleAt = -99; private dirT = -99;
  // obstacles
  private spotHit: Record<string, number> = {};
  private spotEvents: Record<string, number> = {};
  private spotCooked: Record<string, boolean> = {};
  // combos
  private recent: number[] = [];
  private comboLock = -99;
  /** How many times each move id has been awarded (diminishing returns on repeats). */
  private moveCount: Record<string, number> = {};
  // awards that only fire once
  private crissCrossGiven = false;
  private crossThreadGiven = false;
  private fullTrackGiven = false;
  private finishHitGiven = false;

  reset(eventTime = EVENT_TIME) {
    this.stats = freshStats();
    this.eventTime = eventTime;
    this.px = this.py = this.pz = 0;
    this.havePrev = false;
    this.prevThP = 0;
    this.prevTilt = 0;
    this.air = null;
    this.wheelie = null; this.wheelieDone = false; this.lastWheelieDrop = -99; this.lastSlapAt = -99; this.wheelieGapT = 0;
    this.stoppie = null;
    this.moonwalk = null;
    this.skyT = 0; this.skyDone = false;
    this.twoWheel = null; this.twoWheelDone = false;
    this.spin = null; this.spinGapT = 0;
    this.flipCarry = 0; this.flipCarryAt = -99;
    this.lastPitch = 0; this.lastUpY = 1;
    this.scareOn = false; this.scareT = 0; this.scarePeak = 1; this.scareSpeed0 = 0; this.scarePowerOut = false;
    this.dirHX = []; this.dirHZ = []; this.dirSampleAt = -99; this.dirT = -99;
    this.spotHit = {}; this.spotEvents = {}; this.spotCooked = {};
    this.recent = []; this.comboLock = -99;
    this.moveCount = {};
    this.crissCrossGiven = false; this.crossThreadGiven = false; this.fullTrackGiven = false; this.finishHitGiven = false;
  }

  // ---------------------------------------------------------------- scoring ---

  /**
   * Record a move: stamps the clock, banks the points, feeds the combo tracker and the finish.
   * Repeats of the SAME move are worth less every time it is done again (1, 0.67, 0.5, 0.4...):
   * the sport scores variety, so a fifth identical crush car is not worth a first — that is what
   * the judges mean by "number and variety of tricks".
   */
  private award(id: string, detail: string, ptsOverride?: number, allowCombo = true) {
    const spec = MOVES[id];
    if (!spec) return;
    const s = this.stats;
    const t = s.clockUsed;
    const repeats = this.moveCount[id] || 0;
    this.moveCount[id] = repeats + 1;
    const decay = Math.max(0.3, 1 / (1 + 0.5 * repeats));
    const base = ptsOverride === undefined ? spec.pts : ptsOverride;
    const pts = Math.max(1, Math.round(base * decay));
    const rec: MoveRecord = {
      id: spec.id, name: spec.name, family: spec.family, pts, t, detail, tier: spec.tier,
      repeat: repeats > 0,
    };
    s.moves.push(rec);
    s.movePts += pts;
    s.difficultyPts += pts * spec.tier;
    s.bestMovePts = Math.max(s.bestMovePts, pts);
    if (t >= this.eventTime - FINISH_WINDOW) {
      s.finishPts += pts;
      if (!this.finishHitGiven && pts >= TH.FINISH_BIG_PTS) {
        this.finishHitGiven = true;
        // re-enter with the combo disabled so the finish hit cannot combo off itself
        this.award('finish_hit', `${rec.name} with the clock inside ${FINISH_WINDOW} s`, undefined, false);
      }
    }
    if (!allowCombo) return;
    this.recent.push(t);
    this.recent = this.recent.filter((rt) => t - rt <= TH.COMBO_WINDOW);
    if (this.recent.length >= TH.COMBO_MIN && t > this.comboLock) {
      const n = this.recent.length;
      const pts2 = Math.min(TH.COMBO_MAX_PTS, 4 * (n - 1));
      this.comboLock = t + 1.5;
      s.combos++;
      this.stats.varietyMask |= TRICK_COMBO;
      this.award('combo', `${n} moves inside ${TH.COMBO_WINDOW.toFixed(0)} s`, pts2, false);
    }
  }

  // ------------------------------------------------------------------- step ---

  /**
   * The truck was moved, not driven: drop every open run so no move can be invented across a
   * teleport (`resetTruck`, `__MJ.place`, the under-terrain safety snap).
   */
  private discontinuity() {
    // A teleport does not un-do what the truck already did. A rotation that had gone all the way
    // round in the air BEFORE the teleport is a flip the judges saw (the rollover reset gate
    // teleports a truck that is on its lid — which is exactly how a backflip that lands on the
    // roof ends), so bank it instead of dropping it with the rest of the open state.
    if (this.air) {
      const seg = this.air;
      const dur = this.stats.clockUsed - seg.t0;
      const TAU = Math.PI * 2;
      this.air = null;
      if (seg.valid && dur >= TH.FLIP_MIN_AIR && Math.abs(seg.pitchRot) >= TAU - TH.FLIP_TOL) {
        this.landAir(seg, this.px, this.pz, this.py, this.lastPitch, this.lastUpY, 0, dur);
      }
    }
    this.air = null;
    this.flipCarry = 0; this.flipCarryAt = -99;
    this.wheelie = null; this.wheelieGapT = 0;
    this.stoppie = null;
    this.moonwalk = null;
    this.twoWheel = null;
    this.spin = null; this.spinGapT = 0;
    this.scareOn = false; this.scareT = 0; this.scarePeak = 1;
    this.skyT = 0;
    this.dirHX.length = 0; this.dirHZ.length = 0; this.dirT = -99; this.dirSampleAt = -99;
    this.prevThP = 0;
    this.prevTilt = 0;
    this.stats.airTime = 0;
  }

  step(dt: number, snap: JudgeSnapshot) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    const s = this.stats;
    const t0 = s.clockUsed;
    s.clockUsed = t0 + dt;
    const t = s.clockUsed;

    // ---- sanitised body state (a non-finite step is a still, upright truck) ----
    const x = fin(snap.x), y = fin(snap.y), z = fin(snap.z);
    const upY = Math.max(-1, Math.min(1, fin(snap.upY, 1)));
    const pitch = fin(snap.pitch);
    const yawRate = fin(snap.yawRate);
    const speedMph = Math.abs(fin(snap.speedMph));
    const yVel = fin(snap.yVel);
    const contact = snap.contact || [];
    const c0 = !!contact[0], c1 = !!contact[1], c2 = !!contact[2], c3 = !!contact[3];
    const grounded = !!snap.grounded || c0 || c1 || c2 || c3;
    const angSpeed = fin(snap.angSpeed ?? NaN, NaN);
    // remembered so an air segment still open at the flag / at a teleport can be closed honestly
    this.lastPitch = pitch; this.lastUpY = upY;

    // ---- travel, coverage, momentum ----
    const stepX = x - this.px, stepZ = z - this.pz;
    const teleport = this.havePrev && Math.hypot(stepX, stepZ) > 25;
    if (this.havePrev && !teleport) {
      const step = Math.hypot(stepX, stepZ);
      if (Number.isFinite(step) && step > 0) s.distance += step;
    }
    this.px = x; this.py = y; this.pz = z; this.havePrev = true;
    // a truck that jumped 25 m in one step was moved, not driven (resetTruck, the probe's place()):
    // whatever it was in the middle of is not a move, so drop the state instead of inventing one
    if (teleport) this.discontinuity();

    const halfX = TH.TRACK_HALF_X, halfZ = TH.TRACK_HALF_Z;
    const qx = x < 0 ? 0 : 1, qz = z < 0 ? 0 : 1;
    s.quadrants |= 1 << (qz * 2 + qx);
    const cx = Math.max(0, Math.min(2, Math.floor(((x + halfX) / (halfX * 2)) * 3)));
    const cz = Math.max(0, Math.min(2, Math.floor(((z + halfZ) / (halfZ * 2)) * 3)));
    s.cells |= 1 << (cz * 3 + cx);

    s.topSpeed = Math.max(s.topSpeed, speedMph);
    if (speedMph > 26) s.varietyMask |= TRICK_SPEED;
    if (speedMph > 5) s.timeMoving += dt;
    if (t >= this.eventTime - FINISH_WINDOW) { s.tailSpeedSum += speedMph; s.tailSpeedN++; }

    // ---- body orientation integration: pitch-plane angle and horizontal-axis spin ----
    // thP is exact over the whole range for a rotation about the lateral axis (atan2 of the
    // forward's vertical component and the up's vertical component), so a backflip reads as
    // 0 -> +pi -> 0 (unwrapped 0 -> 2pi) and a front flip the other way. A roll about the long
    // axis leaves thP at 0/pi and shows up as horizontal spin that thP does not account for,
    // which is how the two are told apart.
    const thP = Math.atan2(Math.sin(pitch), upY);
    const tilt = Math.acos(upY);
    const dThPraw = wrapPi(thP - this.prevThP);
    const dTilt = tilt - this.prevTilt;
    const spinRate = Number.isFinite(angSpeed)
      ? angSpeed
      : Math.abs(dThPraw) / dt + Math.abs(dTilt) / dt;
    const horiz = Math.sqrt(Math.max(0, spinRate * spinRate - Math.min(spinRate * spinRate, Math.abs(yawRate) * Math.abs(yawRate))));
    // a roll through 90 deg flips the atan2 branch (a pi jump in one step): not a real rotation
    const plausible = horiz * dt * 2.2 + 0.05;
    const dThP = Math.abs(dThPraw) <= plausible ? dThPraw : 0;
    this.prevThP = thP;
    this.prevTilt = tilt;

    // ---- air ----
    const airborne = !grounded;
    if (airborne) {
      if (!this.air) {
        const ok = speedMph * 0.44704 >= TH.AIR_MIN_SPEED;
        // a rotation split by a brief touchdown (a tyre brushing the lip) carries on into the
        // next flight: the truck is still turning the same way, so it is the same rotation
        const carry = t - this.flipCarryAt <= TH.FLIP_CARRY_WINDOW ? this.flipCarry : 0;
        this.flipCarry = 0; this.flipCarryAt = -99;
        this.air = {
          t0: t, y0: y, x0: x, z0: z, peakY: y,
          pitchRot: carry, rollRot: 0, rotT: carry !== 0 ? 1 : 0, speed0: speedMph, valid: ok,
        };
      }
      const seg = this.air;
      seg.peakY = Math.max(seg.peakY, y);
      seg.pitchRot += dThP;
      seg.rotT += dt;
      const usedPitch = Math.min(horiz, Math.abs(dThP) / dt);
      seg.rollRot += Math.max(0, horiz - usedPitch) * dt;
      if (speedMph > 2) {
        s.airTime += dt;
        s.airTotal += dt;
      }
      s.maxAir = Math.max(s.maxAir, s.airTime);
      s.airSpeedSum += speedMph; s.airSpeedN++;
    } else if (this.air) {
      const seg = this.air;
      this.air = null;
      this.landAir(seg, x, z, y, pitch, upY, yVel, this.stats.clockUsed - seg.t0);
      s.airTime = 0;
    } else {
      s.airTime = 0;
    }

    // ---- wheelies: front tyres off the dirt, rear planted ----
    const frontAir = !c0 && !c1;
    const rearDown = c2 || c3;
    const isWheelie = grounded && frontAir && rearDown && pitch > TH.WHEELIE_PITCH && speedMph > TH.WHEELIE_SPEED;
    if (isWheelie) {
      s.wheelieTime += dt;
      s.varietyMask |= TRICK_WHEELIE;
      if (!this.wheelie) {
        // a wheelie that pops straight back up after the front came down is a SLAP wheelie
        const slap = t - this.lastWheelieDrop <= TH.SLAP_WINDOW && !this.wheelieDone;
        this.wheelie = { t: 0, done: false };
        (this.wheelie as any).slap = slap;
      }
      this.wheelie.t += dt;
      this.wheelieGapT = 0;
      if (pitch > TH.SKY_WHEELIE_PITCH) {
        s.skyWheelieTime += dt;
        this.skyT += dt;
        if (this.skyT >= TH.SKY_WHEELIE_MIN && !this.skyDone) {
          this.skyDone = true;
          this.award('sky_wheelie', `${(pitch * 57.2958).toFixed(0)} deg up on the rear tyres`);
        }
      } else {
        this.skyT = 0;
      }
    } else {
      this.skyT = 0;
      if (this.wheelie) {
        this.wheelieGapT += dt;
        if (this.wheelieGapT > 0.12) {
          const dur = this.wheelie.t;
          const wasSlap = !!(this.wheelie as any).slap;
          this.wheelie = null;
          if (dur >= TH.SLAP_MIN) this.lastWheelieDrop = t;
          if (dur >= TH.WHEELIE_MIN) {
            const extra = Math.min(8, Math.max(0, dur - TH.WHEELIE_MIN) * 3);
            this.award('wheelie', `${dur.toFixed(1)} s on the rear tyres`, Math.round(MOVES.wheelie.pts + extra));
          }
          if (wasSlap && dur >= TH.SLAP_MIN_NEW && t - this.lastSlapAt >= TH.SLAP_COOLDOWN) {
            this.lastSlapAt = t;
            this.award('slap_wheelie', `front came down and slapped back up (${dur.toFixed(1)} s)`);
          }
        }
      }
      if (t - this.lastWheelieDrop > TH.SLAP_WINDOW) this.wheelieDone = false;
    }

    // ---- stoppies: nose on the front tyres, rear in the air ----
    // Signed forward speed (m/s): the ONLY field that can tell a nose-dive rolling forward (a
    // stoppie) from the same attitude travelling backward (a moonwalk, below).
    const fwdSigned = fin(snap.fwdMps ?? NaN, NaN);
    const reversing = Number.isFinite(fwdSigned) && fwdSigned <= -TH.MOONWALK_REV;
    const frontOnly = c0 && c1 && !c2 && !c3;
    const isStoppie = grounded && frontOnly && pitch < TH.STOPPIE_PITCH && speedMph > 1 && !reversing;
    if (isStoppie) {
      s.stoppieTime += dt;
      if (!this.stoppie) this.stoppie = { t: 0, done: false };
      this.stoppie.t += dt;
      if (this.stoppie.t >= TH.STOPPIE_MIN && !this.stoppie.done) {
        this.stoppie.done = true;
        this.award('stoppie', `${this.stoppie.t.toFixed(1)} s nosed onto the front tyres`);
      }
    } else {
      this.stoppie = null;
    }

    // ---- moonwalks: THE REVERSE WHEELIE — nosed onto the FRONT tyres, backing up ----
    // Monster Jam's own glossary files it under STOPPIE ("the truck noses onto its front wheels,
    // leaving the rear wheels in the air. Many drivers will put the truck in reverse and
    // 'moonwalk' it"); Road & Track on Ryan Anderson's Syracuse moonwalk: "a slow-motion wheelie
    // while driving in reverse". Reverse thrust is what noses the truck over (ground force at the
    // contact patch, behind and below the centre of mass), so the state is: the front tyres are
    // the ONLY wheels on the dirt, the nose is past TH.MOONWALK_PITCH, the body is still a truck
    // (upY >= TH.MOONWALK_UPRIGHT — a nose-stand wreck is a save, not a moonwalk) and the signed
    // forward speed says the truck is going BACKWARD. Held for TH.MOONWALK_MIN it banks; held
    // longer it pays a bonus, the way a long wheelie does. Driving forward in a nose-dive is the
    // stoppie above (isStoppie stands down while reversing), so the two never double-count.
    const isMoonwalk = grounded && frontOnly && reversing &&
      pitch < TH.MOONWALK_PITCH && upY >= TH.MOONWALK_UPRIGHT;
    if (isMoonwalk) {
      s.moonwalkTime += dt;
      if (!this.moonwalk) this.moonwalk = { t: 0, done: false };
      const mw = this.moonwalk as any;
      mw.t += dt;
      mw.deep = mw.deep === undefined ? pitch : Math.min(mw.deep, pitch);
      if (mw.t >= TH.MOONWALK_MIN && !this.moonwalk.done) {
        this.moonwalk.done = true;
        const extra = Math.min(TH.MOONWALK_BONUS_MAX, Math.max(0, mw.t - TH.MOONWALK_MIN) * TH.MOONWALK_BONUS_PER_S);
        this.award('moonwalk',
          `${mw.t.toFixed(1)} s balanced on the front tyres, backing up at ${(Math.abs(fwdSigned) * 2.23694).toFixed(0)} mph, nose ${(-mw.deep * 57.2958).toFixed(0)} deg down`,
          Math.round(MOVES.moonwalk.pts + extra));
      }
    } else {
      this.moonwalk = null;
    }

    // ---- two tyres down on one side: a two-wheel ride (wall ride / save) ----
    const sameSide = (c0 && c2 && !c1 && !c3) || (c1 && c3 && !c0 && !c2);
    const isTwoWheel = sameSide && speedMph > TH.TWO_WHEEL_SPEED && upY > 0.45 && upY < 0.97;
    if (isTwoWheel) {
      s.twoWheelTime += dt;
      if (!this.twoWheel) this.twoWheel = { t: 0, done: false };
      this.twoWheel.t += dt;
      if (this.twoWheel.t >= TH.TWO_WHEEL_MIN && !this.twoWheel.done) {
        this.twoWheel.done = true;
        this.award('wall_ride', `${this.twoWheel.t.toFixed(1)} s riding on two tyres at ${speedMph.toFixed(0)} mph`);
      }
    } else {
      if (this.twoWheel && !this.twoWheel.done && this.twoWheel.t >= TH.TWO_WHEEL_MIN * 0.7) {
        // ran out just short: no move, but the time still counts toward the SAVES criterion
      }
      this.twoWheel = null;
    }

    // ---- donuts and cyclones: the truck pivoting on its tyres in one spot ----
    // A DONUT is "spinning the truck in circles in one spot" and a CYCLONE is "similar, but done
    // at a higher speed" (Monster Jam's own glossary), so the gate is YAW RATE + SPEED and the
    // ladder is TURNS. Everything is measured off the body: no scripted animation.
    s.maxYawRate = Math.max(s.maxYawRate, Math.abs(yawRate));
    const yawMag = Math.abs(yawRate);
    // ---- THE PIVOT TEST (TH.DONUT_RADIUS): the truck has to be sliding on the spot, not tracking
    // a corner. Radius, a speed floor (r = v / yaw collapses as v does) and the spin itself.
    const vMps = speedMph * 0.44704;
    const turnR = yawMag > 1e-3 ? vMps / yawMag : Infinity;
    const leanDeg = tilt * 57.2958;
    const spinning = grounded && yawMag > TH.DONUT_YAW && speedMph >= TH.DONUT_MIN_SPEED
      && speedMph < TH.DONUT_SPEED && upY > TH.DONUT_UPRIGHT && turnR <= TH.DONUT_RADIUS;
    if (spinning) {
      const dir = yawRate > 0 ? 1 : -1;
      if (!this.spin) {
        this.spin = {
          angle: 0, rot: 0, speedSum: 0, t: 0, dir, yawSum: 0,
          cx: x, cz: z, sn: 1, maxOff: 0,
          turnYawSum: 0, turnSpeedSum: 0, turnLeanSum: 0, turnT: 0, turnLeanPeak: 0,
        };
      }
      const run = this.spin;
      if (run.dir === 0) run.dir = dir;
      // THE SPOT ("spinning in circles in ONE SPOT"): the centroid of the spin so far and how far
      // the truck has strayed from it. A donut stays on it; a slide or a wide arc walks away and
      // the run is dropped rather than banked.
      run.cx += (x - run.cx) / (run.sn + 1);
      run.cz += (z - run.cz) / (run.sn + 1);
      run.sn++;
      run.maxOff = Math.max(run.maxOff, Math.hypot(x - run.cx, z - run.cz));
      if (run.maxOff > TH.DONUT_BOX) {
        this.spin = null;
        this.spinGapT = 0;
      } else {
        // SIGNED rotation: a left-right slalom, a quick-turn and a flick all cancel out; only a
        // genuine 360 in one direction banks. (Integrating |yawRate| let a zig-zag add up to a
        // donut, which is the one thing the old gate could be farmed with.)
        const signed = dir === run.dir ? yawMag : -yawMag;
        run.angle = Math.max(0, run.angle + signed * dt);
        run.yawSum += yawMag * dt;
        run.speedSum += speedMph * dt;
        run.t += dt;
        run.turnYawSum += yawMag * dt;
        run.turnSpeedSum += speedMph * dt;
        run.turnLeanSum += leanDeg * dt;
        run.turnT += dt;
        run.turnLeanPeak = Math.max(run.turnLeanPeak, leanDeg);
        s.donuts = Math.max(0, s.donuts + (signed * dt) / (Math.PI * 2));
        if (s.donuts > 0.75) s.varietyMask |= TRICK_DONUT;
        const TAU = Math.PI * 2;
        while (run.angle >= TAU * (run.rot + 1)) {
          run.rot++;
          // THE RUNG IS DECIDED BY THE ROTATION THAT EARNED IT — mean yaw and mean speed over
          // THAT turn, and how far the body leaned in it. Not a whole-run average and not a
          // speed constant on its own.
          const meanSpeed = run.turnT > 0 ? run.turnSpeedSum / run.turnT : 0;
          const meanYaw = run.turnT > 0 ? run.turnYawSum / run.turnT : 0;
          const meanR = meanYaw > 1e-3 ? (meanSpeed * 0.44704) / meanYaw : Infinity;
          // Monster Jam's own split: a CYCLONE is "similar to a Donut, but done at a higher
          // speed" — and MEASURED, speed and yaw do NOT tell them apart (a plain donut already
          // yaws past 2.6, and the up-on-the-side rotations run at the same 12-13 mph). The LEAN
          // is the only split (TH.CYCLONE_LEAN). Yaw is not an OR route: that labelled an
          // 8°-lean record-pace donut as a cyclone. TH.CYCLONE_SPEED is only the floor that
          // says the rotation was driven.
          const cyc = meanSpeed >= TH.CYCLONE_SPEED
            && run.turnLeanPeak >= TH.CYCLONE_LEAN;
          const n = run.rot;
          let id = cyc ? 'cyclone' : 'donut';
          if (n === 2) id = cyc ? 'double_cyclone' : 'double_donut';
          else if (n >= 3) id = cyc ? 'triple_cyclone' : 'triple_donut';
          this.award(id, `${n} full rotation${n > 1 ? 's' : ''} at ${meanSpeed.toFixed(0)} mph, `
            + `${meanYaw.toFixed(1)} rad/s, ${meanR.toFixed(1)} m radius, leaning `
            + `${run.turnLeanPeak.toFixed(0)} deg, ${run.turnT.toFixed(1)} s`);
          run.turnYawSum = 0; run.turnSpeedSum = 0; run.turnLeanSum = 0;
          run.turnT = 0; run.turnLeanPeak = 0;
        }
        this.spinGapT = 0;
      }
    } else if (this.spin) {
      this.spinGapT += dt;
      if (this.spinGapT > TH.DONUT_GAP) this.spin = null;
    }

    // ---- saves: tilted past 60 deg ON ITS TYRES and driven back onto all fours ----
    // A truck rotating through the air (a backflip) is not a save, and a truck on its lid cannot
    // save itself: the scare only runs while at least one tyre is down.
    if (grounded && upY < TH.SAVE_TILT) {
      if (!this.scareOn) {
        this.scareOn = true; this.scareT = 0; this.scarePeak = upY;
        this.scareSpeed0 = speedMph; this.scarePowerOut = false;
      }
      this.scareT += dt;
      this.scarePeak = Math.min(this.scarePeak, upY);
      if (!this.scarePowerOut && speedMph >= this.scareSpeed0 + TH.POWER_OUT_SPEED) this.scarePowerOut = true;
      if (this.scareT > TH.SAVE_MAX) { this.scareOn = false; }   // that is a crash, not a save
    } else if (this.scareOn && grounded) {
      if (upY > TH.SAVE_RECOVER) {
        const big = this.scarePeak < TH.BIG_SAVE_TILT && this.scareT >= TH.BIG_SAVE_MIN;
        if (this.scareT >= TH.SAVE_MIN) {
          s.saves++;
          s.varietyMask |= TRICK_SAVE;
          if (big) {
            s.bigSaves++;
            this.award('big_save', `${(Math.acos(Math.max(-1, Math.min(1, this.scarePeak))) * 57.2958).toFixed(0)} deg over and back onto four tyres (${this.scareT.toFixed(1)} s)`);
          } else {
            this.award('save', `caught it at ${(Math.acos(Math.max(-1, Math.min(1, this.scarePeak))) * 57.2958).toFixed(0)} deg in ${this.scareT.toFixed(1)} s`);
          }
          if (this.scarePowerOut) this.award('power_out', `drove out of the tilt (+${TH.POWER_OUT_SPEED.toFixed(0)} m/s of throttle)`);
        }
        this.scareOn = false;
      }
    }

    // ---- travel direction: reversals (criss-cross / cross threading) ----
    // A reversal is the truck flipping which way it is travelling, not a wide arc or a donut:
    // the current travel direction is compared with the direction it held 0.3 s ago (a ring of
    // 50 ms samples), so a long corner or a spin never counts and a brake-and-back-up does.
    if (speedMph >= TH.REVERSAL_SPEED && !airborne) {
      const len = Math.hypot(stepX, stepZ);
      if (len > 1e-4) {
        const nx = stepX / len, nz = stepZ / len;
        if (t - this.dirSampleAt >= TH.REVERSAL_SAMPLE) {
          this.dirSampleAt = t;
          this.dirHX.push(nx); this.dirHZ.push(nz);
          while (this.dirHX.length > TH.REVERSAL_SAMPLES) { this.dirHX.shift(); this.dirHZ.shift(); }
          if (this.dirHX.length >= 4 && t - this.dirT >= TH.REVERSAL_LOCK) {
            const dot = nx * this.dirHX[0] + nz * this.dirHZ[0];
            if (dot < Math.cos((TH.REVERSAL_ANGLE * Math.PI) / 180)) {
              s.crissCross++;
              this.dirT = t;
              this.dirHX.length = 0; this.dirHZ.length = 0;   // re-seat on the new direction
              if (!this.crissCrossGiven && s.crissCross >= TH.CRISS_CROSS_N) {
                this.crissCrossGiven = true;
                this.award('criss_cross', `${s.crissCross} direction changes across the track`);
              }
              if (!this.crossThreadGiven && s.crissCross >= TH.CROSS_THREAD_N) {
                this.crossThreadGiven = true;
                this.award('cross_thread', `${s.crissCross} direction changes — crossing its own line`);
              }
            }
          }
        }
      }
    } else if (speedMph < TH.REVERSAL_SPEED) {
      this.dirHX.length = 0; this.dirHZ.length = 0;
    }

    // ---- dead time: parked, not spinning and not on the rear tyres ----
    if (grounded && speedMph < TH.DEAD_SPEED && !spinning && !isWheelie && !isStoppie && upY > 0.5) {
      s.deadTime += dt;
    }

    // ---- track sweep: every quadrant, most of the grid, several kinds of obstacle ----
    if (!this.fullTrackGiven) {
      const quads = popcount(s.quadrants), cells = popcount(s.cells), kinds = popcount(s.obstacleKinds);
      if (quads >= 4 && cells >= 6 && kinds >= 3) {
        this.fullTrackGiven = true;
        this.award('full_track', `4/4 quadrants, ${cells}/9 of the floor, ${kinds} obstacle types`);
      }
    }
  }

  /** A flight ended: work out what the truck just did with it. */
  private landAir(seg: AirSeg, x: number, z: number, y: number, pitch: number, upY: number, yVel: number, dur: number) {
    const s = this.stats;
    if (!seg.valid || dur < TH.AIR_MIN_TIME) return;
    // the air is the total vertical excursion: up over the take-off point, or the drop below it
    // (a 1.2 s flight off a bank is air even when the peak never rises above the lip)
    const rise = Math.max(0, seg.peakY - seg.y0);
    const drop = Math.max(0, seg.y0 - y);
    const air = Math.max(rise, drop);
    const dist = Math.hypot(x - seg.x0, z - seg.z0);
    s.maxRise = Math.max(s.maxRise, air);
    s.maxJump = Math.max(s.maxJump, dist);
    s.airCount++;
    s.varietyMask |= TRICK_JUMP;
    if (yVel < -5.5) { s.bigHits++; s.varietyMask |= TRICK_BIG_AIR; }

    // ---- height: the headline the judges read first ----
    const airTxt = `${air.toFixed(1)} m of air, ${dur.toFixed(1)} s hang time`;
    if (air >= TH.MONSTER_AIR_RISE || dur >= TH.MONSTER_AIR_TIME) {
      this.award('monster_air', airTxt);
      s.varietyMask |= TRICK_BIG_AIR;
    } else if (air >= TH.HUGE_AIR_RISE || dur >= TH.HUGE_AIR_TIME) {
      this.award('huge_air', airTxt);
      s.varietyMask |= TRICK_BIG_AIR;
    } else if (air >= TH.BIG_AIR_RISE || dur >= TH.BIG_AIR_TIME) {
      this.award('big_air', airTxt);
      s.varietyMask |= TRICK_BIG_AIR;
    }

    // ---- length ----
    if (dist >= TH.MEGA_JUMP_DIST) this.award('mega_jump', `${dist.toFixed(1)} m through the air`);
    else if (dist >= TH.LONG_JUMP_DIST) this.award('long_jump', `${dist.toFixed(1)} m through the air`);

    // ---- rotations: a full 360 about a horizontal axis, integrated from the body ----
    // FLIP_TOL: the body-integrated rotation is forgiving to a few degrees — a rotation that comes
    // up 5 deg short of a full turn off a ramp is a backflip, not a 355.
    const TAU = Math.PI * 2;
    const tol = TH.FLIP_TOL;
    let flipped = false;
    // rotT, not dur: a rotation carried across a brief touchdown brings its own air time with it
    if (seg.rotT >= TH.FLIP_MIN_AIR) {
      const backs = Math.floor((seg.pitchRot + tol) / TAU);
      const fronts = Math.floor((-seg.pitchRot + tol) / TAU);
      if (backs >= 2) {
        s.backflips += backs;
        this.award('double_backflip', `${backs} full back rotations (${(seg.pitchRot * 57.2958).toFixed(0)} deg)`);
        flipped = true;
      } else if (backs >= 1) {
        s.backflips++;
        this.award('backflip', `${(seg.pitchRot * 57.2958).toFixed(0)} deg back rotation off ${rise.toFixed(1)} m of air`);
        flipped = true;
      } else if (fronts >= 1) {
        s.frontFlips += fronts;
        this.award('front_flip', `${(seg.pitchRot * 57.2958).toFixed(0)} deg front rotation off ${rise.toFixed(1)} m of air`);
        flipped = true;
      }
      const rolls = Math.floor((seg.rollRot + tol) / TAU);
      if (rolls >= 2) {
        s.barrelRolls += rolls;
        this.award('double_barrel_roll', `${rolls} barrel rolls (${(seg.rollRot * 57.2958).toFixed(0)} deg of roll)`);
        flipped = true;
      } else if (rolls >= 1) {
        s.barrelRolls++;
        this.award('barrel_roll', `${(seg.rollRot * 57.2958).toFixed(0)} deg barrel roll`);
        flipped = true;
      }
      if (flipped) s.varietyMask |= TRICK_FLIP;
    }
    // A rotation that came up short is NOT thrown away: if the truck was genuinely turning in
    // the air (>= 52 deg of it) the remainder carries into the next flight, so a flip split by a
    // tyre brushing the lip — or by a hop that lands and re-launches — still banks as one flip.
    if (!flipped && seg.rotT >= TH.FLIP_MIN_AIR) {
      if (Math.abs(seg.pitchRot) >= TH.FLIP_CARRY_MIN) {
        this.flipCarry = seg.pitchRot;
        this.flipCarryAt = s.clockUsed;
      }
    }
    if (flipped && upY > TH.CLEAN_LAND_UP_Y) {
      this.award('stuck_landing', `rotation landed on all four tyres (up ${(upY * 100).toFixed(0)}%)`);
    }

    // ---- a deliberate nose-down landing ----
    if (dur > 0.5 && pitch < TH.NOSE_DIVE_PITCH && upY > TH.SAVE_TILT) {
      this.award('nose_dive', `landed ${Math.abs(pitch * 57.2958).toFixed(0)} deg nose-down`);
    }
  }

  /** A crush event from the arena: type it by where the truck was standing. */
  noteCrush(n: number, x: number, z: number, speedMph: number) {
    if (!(n > 0)) return;
    const s = this.stats;
    const t = s.clockUsed;
    s.obstacleHits += n;
    s.varietyMask |= TRICK_CRUSH;
    s.hitSpeedSum += Math.abs(fin(speedMph)); s.hitSpeedN++;
    const spot = obstacleAt(fin(x), fin(z));
    const key = spot ? `${spot.kind}@${spot.x},${spot.z}` : 'open';
    this.spotEvents[key] = (this.spotEvents[key] || 0) + n;
    if (spot) {
      const idx = OBSTACLE_ORDER.indexOf(spot.kind);
      if (idx >= 0) s.obstacleKinds |= 1 << idx;
      const lastHit = this.spotHit[key] ?? -99;
      if (t - lastHit >= TH.CRUSH_COOLDOWN) {
        this.spotHit[key] = t;
        // an obstacle hit at speed is worth more than one at a crawl
        const sp = Math.abs(fin(speedMph));
        const w = clamp01(0.4 + 0.6 * (sp / 22));
        const base = MOVES[spot.move] ? MOVES[spot.move].pts : 6;
        this.award(spot.move, `${spot.label} at ${sp.toFixed(0)} mph`, base * w);
      }
      // flattened: the wreck took enough hits to be a pancake
      if (!this.spotCooked[key] && this.spotEvents[key] >= TH.PANCAKE_EVENTS) {
        this.spotCooked[key] = true;
        this.award('pancake', `${spot.label} flattened flat`);
      }
    } else if (t - (this.spotHit.open ?? -99) >= TH.CRUSH_COOLDOWN) {
      this.spotHit.open = t;
      this.award('crush_car', `crushed a wreck at ${Math.abs(fin(speedMph)).toFixed(0)} mph`);
    }
  }

  /** Close the run: the finish moves the judges actually reward (and nothing after the flag). */
  finish(upright: boolean, onClock: boolean) {
    const s = this.stats;
    s.endUpright = !!upright;
    // A flight that is still OPEN at the flag is a flight the judges saw. landAir is only ever
    // reached from a GROUNDED step, so a truck that rotated in the air and then came down on its
    // lid — the classic backflip-into-a-rollover, and the way a backflip ends the run on the
    // rollover rule — banked NOTHING however big the rotation was. Close it here.
    if (this.air) {
      const seg = this.air;
      this.air = null;
      this.landAir(seg, this.px, this.pz, this.py, this.lastPitch, this.lastUpY, 0, s.clockUsed - seg.t0);
    }
    if (!onClock) return;
    if (s.clockUsed >= this.eventTime - 5) {
      this.award('full_time', `${s.clockUsed.toFixed(0)} s of the ${this.eventTime} s used`);
    }
    if (upright) this.award('clean_finish', 'still on all fours when the clock ran out');
  }
}

// ------------------------------------------------------------------ criteria ---

export type CriterionKey = 'air' | 'variety' | 'difficulty' | 'track' | 'saves' | 'finish' | 'rhythm';

export const CRITERIA: { key: CriterionKey; label: string; blurb: string }[] = [
  { key: 'air',        label: 'Air',          blurb: 'height, hang time and length of the jumps' },
  { key: 'variety',    label: 'Variety',      blurb: 'how many different tricks, in how many families' },
  { key: 'difficulty', label: 'Difficulty',   blurb: 'how hard the tricks were, not how many' },
  { key: 'track',      label: 'Use of Track', blurb: 'every quadrant, every obstacle, speed carried' },
  { key: 'saves',      label: 'Saves',        blurb: 'catching it when it went wrong' },
  { key: 'finish',     label: 'Finish',       blurb: 'the last ten seconds and the full clock' },
  { key: 'rhythm',     label: 'Rhythm',       blurb: 'a hit on a beat, not a pile of tricks and a wait' },
];

export interface JudgeProfile {
  n: number;
  persona: string;
  blurb: string;
  /**
   * The judge's voice — how their card reads against the criteria as scored. 1.00 is "the run
   * the criteria describe is the run they saw"; below 1 is a harder seat, above 1 a kinder one.
   * It is NOT a global discount on the sport: a judge whose strictness caps them below a 10 can
   * never award the run the sport says it was worth, and the card would be lying.
   */
  strict: number;
  /** Relative weight of each criterion; the six sum to exactly 10 (the judge's scale). */
  weights: Record<CriterionKey, number>;
  /** Per-criterion taste (a judge who loves air, a judge who loves saves). */
  taste: Record<CriterionKey, number>;
  /** How hard this judge punishes sloppy time (exponent on cleanliness). */
  slop: number;
}

/**
 * Three fixed judges. Real Monster Jam runs 3-5; the three here are a purist (harsh, technical),
 * a balanced seat-of-the-pants judge and a showman (generous, crowd-driven) — so the three cards
 * differ in a way that is stable across reloads and explainable on the scorecard.
 *
 * Strictness is centred on the criteria, not on the sport: THE BALANCED scores the run exactly
 * as the six criteria describe it, the purist docks it a point or so across the card and leans
 * on difficulty, the showman adds one and leans on the finish. That keeps the three voices about
 * a point apart on a great run (9.1 / 9.7 / 9.9 on the audit's win-worthy run) while letting ANY
 * of them award the 10 a genuinely perfect freestyle deserves. The old 0.90 / 0.955 / 1.01 put a
 * hard ceiling of 9.25 / 9.79 / 10.00 on the three cards, so even a flawless run could not total
 * 29 — the purist's card was mathematically incapable of the score he was meant to be able to
 * give, and that alone cost every good run a point and a half.
 */
export const JUDGES: JudgeProfile[] = [
  {
    n: 1,
    persona: 'THE PURIST',
    blurb: 'harsh on sloppy time, wants hard tricks',
    strict: 0.965,
    weights: { air: 2.2, variety: 1.3, difficulty: 2.5, track: 1.0, saves: 1.0, finish: 1.3, rhythm: 0.7 },
    taste: { air: 0.98, variety: 1.0, difficulty: 1.06, track: 0.98, saves: 1.0, finish: 0.96, rhythm: 0.96 },
    slop: 1.25,
  },
  {
    n: 2,
    persona: 'THE BALANCED',
    blurb: 'straight down the guidelines',
    strict: 1.0,
    weights: { air: 2.0, variety: 1.5, difficulty: 1.9, track: 1.1, saves: 0.9, finish: 1.6, rhythm: 1.0 },
    taste: { air: 1.0, variety: 1.0, difficulty: 1.0, track: 1.0, saves: 1.0, finish: 1.0, rhythm: 1.0 },
    slop: 1.0,
  },
  {
    n: 3,
    persona: 'THE SHOWMAN',
    blurb: 'scores the crowd, loves the finish',
    strict: 1.03,
    weights: { air: 1.6, variety: 1.6, difficulty: 1.3, track: 1.2, saves: 1.1, finish: 1.8, rhythm: 1.4 },
    taste: { air: 1.05, variety: 1.04, difficulty: 0.96, track: 1.02, saves: 1.04, finish: 1.08, rhythm: 1.08 },
    slop: 0.8,
  },
];

/** The fan vote (JudgesZone): the crowd scores the show — air, wow, the finish. */
const FAN_CARD: JudgeProfile = {
  n: 0,
  persona: 'THE FANS',
  blurb: 'the crowd vote',
  strict: 1.04,
  weights: { air: 2.0, variety: 1.4, difficulty: 1.5, track: 1.0, saves: 1.0, finish: 1.7, rhythm: 1.4 },
  taste: { air: 1.03, variety: 0.98, difficulty: 0.97, track: 0.99, saves: 1.02, finish: 1.06, rhythm: 1.06 },
  slop: 0.85,
};

export interface CriterionScore { key: CriterionKey; label: string; raw: number; }

/**
 * The BARS — the value of each physical measure that earns a criterion its full 1.0.
 *
 * These are the response curve. They were retuned against what THIS track and THIS tracker
 * actually produce (a recorded 2:00 drive peaks at 3.5 m of air, 1.6 s of hang time, 851 m
 * travelled, 26 move points on its best single trick), because the old bars were fantasy
 * numbers no run could reach: 5.0 m of rise, 2.3 s of hang, 55 points on one move (only a
 * first-time backflip), 2.5 rotations, 18 of the 40 catalogue moves, 40 finish points inside
 * ten seconds, 700 m of travel. Every one of those sat above the ceiling of a real winning
 * freestyle, so a genuinely great run could only ever score ~0.6-0.8 of every criterion — and
 * then the judge's strictness multiplied that down again. Result: a 2:00 run with 51 moves,
 * 14 saves and 19 crushed cars scored 21.8/30.
 *
 * The bars are the 1.0 mark, not the bar for a good score: a run at half a bar still gets
 * half the criterion, and the sport's top end (a win-worthy freestyle) now reaches the top.
 */
export const BARS = {
  // AIR
  airRise: 4.2, airHang: 2.2, airTotal: 26, airMoves: 8,
  // VARIETY
  famCount: 6, moveIds: 14, combos: 4,
  // DIFFICULTY — the tier-weighted work, the tricks actually unlocked, the hardest one, rotations
  diffPts: 900, distinctTier: 420, bestMove: 50, flips: 2,
  // USE OF TRACK
  airSpeed: 16, distance: 600,
  // SAVES
  saves: 2, bigSaves: 2, twoWheel: 2.5, hitSpeed: 15,
  // FINISH — the last ten seconds, the speed carried through them
  finishPts: 42, tailSpeed: 13,
} as const;

/** The physics -> criteria step. Every term is clamped to 0..1 and every term is observable. */
export function scoreCriteria(s: RunStats, eventTime = EVENT_TIME): {
  raw: Record<CriterionKey, number>;
  clean: number;
  detail: Record<CriterionKey, string>;
} {
  const moves = s.moves || [];
  const clock = Math.max(s.clockUsed, 1);
  const airMoves = moves.filter((m) => m.family === 'air').length;
  const famCount = new Set(moves.filter((m) => VARIETY_FAMILIES.indexOf(m.family) >= 0).map((m) => m.family)).size;
  const ids = new Set(moves.map((m) => m.id)).size;
  const flips = s.backflips + s.frontFlips + s.barrelRolls;
  const meanAirSpeed = s.airSpeedN > 0 ? s.airSpeedSum / s.airSpeedN : 0;
  const meanHitSpeed = s.hitSpeedN > 0 ? s.hitSpeedSum / s.hitSpeedN : 0;
  const tailSpeed = s.tailSpeedN > 0 ? s.tailSpeedSum / s.tailSpeedN : 0;

  // ---- AIR: how much air, how long, how far ----
  const air = clamp01(
    0.36 * clamp01(s.maxRise / BARS.airRise) +
    0.30 * clamp01(s.maxAir / BARS.airHang) +
    0.16 * clamp01(s.airTotal / BARS.airTotal) +
    0.18 * clamp01(airMoves / BARS.airMoves),
  );

  // ---- VARIETY: different tricks, not more of one ----
  const variety = clamp01(
    0.46 * clamp01(famCount / BARS.famCount) +
    0.32 * clamp01(ids / BARS.moveIds) +
    0.22 * clamp01((s.combos || 0) / BARS.combos),
  );

  // ---- DIFFICULTY: the tier-weighted points, the best single move, the rotations ----
  // `distinctTier` is the level of the tricks this run actually UNLOCKED — the best award for
  // each move id, weighted by its difficulty tier, summed over the ids. Volume cannot fake it:
  // sixty repeated jump-and-crush cycles score 49, a thirteen-move run that touches more of the
  // sheet scores 85, and a win-worthy run with the flips, the bus and the trench in it scores
  // 895. The old term summed every award (decay included), so farming one trick all run long
  // was "harder" than a varied one.
  const byId = new Map<string, MoveRecord>();
  for (const m of moves) {
    const prev = byId.get(m.id);
    if (!prev || m.pts > prev.pts) byId.set(m.id, m);
  }
  let distinctTier = 0;
  for (const m of byId.values()) distinctTier += m.pts * m.tier;
  const difficulty = clamp01(
    0.30 * clamp01(s.difficultyPts / BARS.diffPts) +
    0.30 * clamp01(distinctTier / BARS.distinctTier) +
    0.14 * clamp01(s.bestMovePts / BARS.bestMove) +
    0.26 * clamp01(flips / BARS.flips),
  );

  // ---- USE OF TRACK: quadrants, floor cells, obstacle types, speed carried ----
  const quads = popcount(s.quadrants), cells = popcount(s.cells), kinds = popcount(s.obstacleKinds);
  const track = clamp01(
    0.28 * clamp01(quads / 4) +
    0.18 * clamp01(cells / 9) +
    0.18 * clamp01(kinds / 5) +
    0.14 * clamp01(meanAirSpeed / BARS.airSpeed) +
    0.12 * clamp01(s.distance / BARS.distance) +
    0.10 * clamp01((s.timeMoving || 0) / clock),
  );

  // ---- SAVES: recoveries, big ones, two-wheel time, speed through the crushes ----
  const saves = clamp01(
    0.44 * clamp01((s.saves || 0) / BARS.saves) +
    0.24 * clamp01((s.bigSaves || 0) / BARS.bigSaves) +
    0.16 * clamp01((s.twoWheelTime || 0) / BARS.twoWheel) +
    0.16 * clamp01(meanHitSpeed / BARS.hitSpeed),
  );

  // ---- FINISH: the last ten seconds, the full clock, a clean stop ----
  const finish = clamp01(
    0.32 * clamp01(s.finishPts / BARS.finishPts) +
    0.20 * clamp01(s.clockUsed / eventTime) +
    0.16 * (s.endUpright ? 1 : 0) +
    0.16 * clamp01(tailSpeed / BARS.tailSpeed) +
    0.16 * clamp01((s.combos || 0) / BARS.combos),
  );

  // ---- cleanliness: dead time, time on the lid, and a rollover end are all deductions ----
  // The upside-down term counts 8 s of it as a full deduction: a deliberate backflip puts the
  // truck past 60 deg for a second or two and must not read as sloppy time (it used to take the
  // whole deduction at 2 s, so the best runs in the game paid for their own flips).
  const deadFrac = clamp01(s.deadTime / clock);
  const clean = clamp01(1 - 0.35 * deadFrac - 0.05 * clamp01(s.flipTime / 8) - (s.endUpright ? 0 : 0.08));

  // ---- RHYTHM: a hit on a beat, not a pile of tricks and a wait ----
  // Measured off the move log only (no new per-step state). A freestyle that lands a trick
  // every few seconds all the way to the flag scores; one that dumps everything in 20 s and
  // parks, or one long hold, does not. Gaps outside 2.5..9 s of the driver's own median are
  // off the beat. Needs 8 scoring moves before it can read as a run.
  const rh = scoreRhythm(moves, s.clockUsed);

  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const detail: Record<CriterionKey, string> = {
    air: `best air ${s.maxRise.toFixed(1)} m · ${s.maxAir.toFixed(1)} s hang · ${s.airTotal.toFixed(1)} s total · ${airMoves} air moves → ${pct(air)}`,
    variety: `${famCount}/${VARIETY_FAMILIES.length} move families · ${ids} different moves · ${s.combos} combos → ${pct(variety)}`,
    difficulty: `${Math.round(s.difficultyPts)} difficulty pts · ${Math.round(distinctTier)} from ${byId.size} different trick${byId.size === 1 ? '' : 's'} · best move ${Math.round(s.bestMovePts)} · ${flips} rotation${flips === 1 ? '' : 's'} → ${pct(difficulty)}`,
    track: `${quads}/4 quadrants · ${cells}/9 floor cells · ${kinds}/5 obstacle types · ${Math.round(s.distance)} m · ${meanAirSpeed.toFixed(0)} mph in the air → ${pct(track)}`,
    saves: `${s.saves} save${s.saves === 1 ? '' : 's'} (${s.bigSaves} past 90 deg) · ${s.twoWheelTime.toFixed(1)} s on two tyres · ${meanHitSpeed.toFixed(0)} mph through the obstacles → ${pct(saves)}`,
    finish: `${Math.round(s.finishPts)} pts in the last ${FINISH_WINDOW} s · ${s.clockUsed.toFixed(0)} s of ${eventTime} used · ${s.endUpright ? 'upright at the flag' : 'ended off its wheels'} → ${pct(finish)}`,
    rhythm: rh.line,
  };

  return { raw: { air, variety, difficulty, track, saves, finish, rhythm: rh.score }, clean, detail };
}

/**
 * Rhythm of a freestyle, from the move log alone.
 *
 * A real freestyle has a beat: a hit, a breath, a hit, all the way to the flag. The driver's
 * own median gap is the beat (so a slower, cleaner run is not punished for being slower). A
 * gap inside 2.5..9 s of that median is on the beat. The run also has to FILL the clock —
 * eight hits in the first 15 seconds and then nothing is not a rhythm, it is a burst.
 *
 * Below 8 scoring moves the criterion is 0. One long hold cannot manufacture a beat.
 */
export function scoreRhythm(
  moves: MoveRecord[],
  clockUsed: number,
): { score: number; onBeat: number; gaps: number; median: number; coverage: number; line: string } {
  const times = moves.map((m) => m.t).filter((t) => t >= 0 && t <= clockUsed + 0.05).sort((a, b) => a - b);
  const uniq: number[] = [];
  for (const t of times) {
    if (!uniq.length || t - uniq[uniq.length - 1] > 0.35) uniq.push(t);
  }
  const n = uniq.length;
  if (n < 8 || clockUsed < 20) {
    return {
      score: 0, onBeat: 0, gaps: Math.max(0, n - 1), median: 0, coverage: 0,
      line: `${n} hit${n === 1 ? '' : 's'} — not enough of a run to have a beat → 0%`,
    };
  }
  const gaps: number[] = [];
  for (let i = 1; i < n; i++) gaps.push(uniq[i] - uniq[i - 1]);
  const sorted = gaps.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const beat = Math.min(9, Math.max(2.5, median));
  let on = 0;
  for (const g of gaps) {
    const ratio = g / beat;
    if (ratio >= 0.45 && ratio <= 1.8) on++;
  }
  const onFrac = on / gaps.length;
  const span = uniq[n - 1] - uniq[0];
  const coverage = clamp01(span / Math.max(30, clockUsed * 0.72));
  const fill = clamp01(n / 16);
  const score = clamp01(0.62 * onFrac + 0.28 * coverage + 0.10 * fill);
  const line = `beat ${beat.toFixed(1)} s · ${on}/${gaps.length} gaps on it · hits across ${span.toFixed(0)} s of ${clockUsed.toFixed(0)} → ${Math.round(score * 100)}%`;
  return { score, onBeat: on, gaps: gaps.length, median: beat, coverage, line };
}

// --------------------------------------------------------------- judge cards ---

export interface CardCriterion {
  /** Criterion id — the freestyle keys (src/judging.ts) or the skills keys (src/skills.ts). */
  key: string;
  label: string;
  /** Points this judge gave the criterion. */
  pts: number;
  /** The most this judge could give the criterion (their weight). */
  max: number;
}

export interface JudgeCard {
  judge: number;
  persona: string;
  blurb: string;
  /** 0..10, one decimal. */
  score: number;
  criteria: CardCriterion[];
}

export interface Judgement {
  // ---- legacy shape (the old scorecard, the leaderboard and __MJ read these) ----
  judges: number[];
  categories: { technical: number; donut: number; wow: number };
  breakdown: { label: string; detail: string; pts: number }[];
  fan: number;
  total: number;
  qualified: boolean;
  // ---- the detailed scorecard ----
  cards: JudgeCard[];
  /** Criterion id -> 0..1. Freestyle's six keys, or the skills five (`SkillKey`). */
  criteria: Record<string, number>;
  criteriaDetail: Record<string, string>;
  clean: number;
  moves: MoveRecord[];
  movePts: number;
  clockUsed: number;
  eventTime: number;
  /** Why there is no score ('' when the run was scored). */
  noScore: string;
  /** Total in tenths — the integer the three cards actually add up to. */
  totalTenths: number;
  /** Which competition produced this card. Absent/'freestyle' = the 2:00 freestyle run. */
  mode?: 'freestyle' | 'skills';
}

/** An empty judgement (practice runs, or a run that never started). */
export function emptyJudgement(eventTime = EVENT_TIME, clockUsed = 0): Judgement {
  const criteria: Record<string, number> = { air: 0, variety: 0, difficulty: 0, track: 0, saves: 0, finish: 0 };
  return {
    judges: [0, 0, 0],
    categories: { technical: 0, donut: 0, wow: 0 },
    breakdown: [],
    fan: 0,
    total: 0,
    qualified: true,
    cards: [],
    criteria,
    criteriaDetail: { air: '', variety: '', difficulty: '', track: '', saves: '', finish: '' },
    clean: 1,
    moves: [],
    movePts: 0,
    clockUsed,
    eventTime,
    noScore: '',
    totalTenths: 0,
  };
}

/**
 * One judge's card: their six weighted sub-scores, in tenths, summing exactly to their /10.
 * `mood` is a fixed ±2.5% personality nudge (never a per-run random), and the 1-10 scale is a
 * real one: a completed run is never scored below 1.0 by any judge, and never above 10.0.
 */
function buildCard(
  profile: JudgeProfile,
  raw: Record<CriterionKey, number>,
  clean: number,
  mood: number,
): JudgeCard {
  const cleanF = Math.pow(Math.max(0, Math.min(1, clean)), profile.slop);
  // cleanliness hits the "how well did you use what you had" criteria hardest; variety and saves
  // stay where they are — a save is a save, however much dead time surrounded it.
  const apply: Record<CriterionKey, number> = {
    air: cleanF,
    variety: 0.55 + 0.45 * cleanF,
    difficulty: cleanF,
    track: 0.6 + 0.4 * cleanF,
    saves: 0.7 + 0.3 * cleanF,
    finish: cleanF,
    rhythm: 0.85 + 0.15 * cleanF,
  };

  let tenths: Record<CriterionKey, number> = {
    air: 0, variety: 0, difficulty: 0, track: 0, saves: 0, finish: 0, rhythm: 0,
  };
  let sumT = 0;
  for (const c of CRITERIA) {
    const v = clamp01(raw[c.key] * apply[c.key]) * profile.weights[c.key] * profile.strict * profile.taste[c.key] * mood;
    // a judge can never hand out more than their own weight for a criterion: the six maxes add up
    // to 10, so "Air 1.8 / 1.8" reads correctly on the card and the card can never exceed 10.0
    const maxT = Math.round(profile.weights[c.key] * 10);
    const tt = Math.min(maxT, Math.round(Math.max(0, v) * 10));
    tenths[c.key] = tt;
    sumT += tt;
  }

  // the 1-10 scale: a qualified run gets at least 1.0 from every judge, and nothing scores 10.0
  const MIN = 10, MAX = 100;
  if (sumT < MIN) {
    // pad the judge's biggest criterion so the sub-scores still add up to the card
    const keys = CRITERIA.map((c) => c.key);
    const richest = keys.reduce((a, b) => (tenths[b] > tenths[a] ? b : a), keys[0]);
    tenths[richest] += MIN - sumT;
    sumT = MIN;
  }
  if (sumT > MAX) {
    // scale down in tenths, largest first, until the card can be a 10.0 and no more
    const order = CRITERIA.map((c) => c.key).sort((a, b) => tenths[b] - tenths[a]);
    let over = sumT - MAX;
    for (let guard = 0; over > 0 && guard < 400; guard++) {
      const k = order[guard % order.length];
      if (tenths[k] > 0) { tenths[k]--; over--; sumT--; }
    }
  }

  const criteria: CardCriterion[] = CRITERIA.map((c) => ({
    key: c.key,
    label: c.label,
    pts: tenths[c.key] / 10,
    max: profile.weights[c.key],
  }));
  return {
    judge: profile.n,
    persona: profile.persona,
    blurb: profile.blurb,
    score: sumT / 10,
    criteria,
  };
}

/**
 * Turn a completed run into the judges' cards. Everything comes from what the truck actually did;
 * the only inputs are the run's stats (move log included), the driver's name and the end reason.
 */
export function scoreRun(
  driver: string,
  stats: RunStats,
  opts: { eventTime?: number; reason?: 'clock' | 'rollover' | string; practice?: boolean } = {},
): Judgement {
  const eventTime = opts.eventTime ?? EVENT_TIME;
  const reason = opts.reason ?? 'clock';
  const moves = (stats.moves || []).slice().sort((a, b) => a.t - b.t);
  const qualified = stats.clockUsed >= QUALIFY_TIME;

  const j = emptyJudgement(eventTime, stats.clockUsed);
  j.moves = moves;
  j.movePts = Math.round(stats.movePts || moves.reduce((a, m) => a + m.pts, 0));
  j.qualified = qualified;

  const { raw, clean, detail } = scoreCriteria(stats, eventTime);
  j.criteria = raw;
  j.criteriaDetail = detail;
  j.clean = round1(clean);

  // ---- the six criteria, as the judges' summary (legacy `breakdown` rows) ----
  j.breakdown = CRITERIA.map((c) => ({
    label: c.label,
    detail: detail[c.key],
    pts: Math.round(raw[c.key] * 100) / 10,
  }));

  // ---- the legacy category triple, mapped onto the new model ----
  j.categories = {
    technical: raw.difficulty,
    donut: clamp01(raw.variety * 0.6 + raw.track * 0.4),
    wow: clamp01(raw.air * 0.6 + raw.finish * 0.4),
  };

  // ---- no score: the 2020+ minimum-time rule ----
  if (!qualified) {
    j.judges = [0, 0, 0];
    j.cards = [];
    j.fan = 0;
    j.total = 0;
    j.totalTenths = 0;
    j.noScore = reason === 'rollover'
      ? `ended ${stats.clockUsed.toFixed(0)} s in — under the ${QUALIFY_TIME} s minimum`
      : `only ${stats.clockUsed.toFixed(0)} s of a ${eventTime} s run — under the ${QUALIFY_TIME} s minimum`;
    return j;
  }

  // ---- the three judges (and the fan vote) ----
  const seedBase = `${driver}|${Math.round(stats.clockUsed)}|${Math.round(stats.movePts)}`;
  const cards = JUDGES.map((p) => {
    const mood = 1 + (hash01(`${seedBase}|j${p.n}`) - 0.5) * 0.05;   // ±2.5%, deterministic
    return buildCard(p, raw, clean, mood);
  });
  const fanCard = buildCard(FAN_CARD, raw, clean, 1 + (hash01(`${seedBase}|fan`) - 0.5) * 0.04);

  j.cards = cards;
  j.judges = cards.map((c) => c.score);
  j.fan = fanCard.score;
  j.totalTenths = cards.reduce((a, c) => a + Math.round(c.score * 10), 0);
  j.total = j.totalTenths / 10;
  j.noScore = '';
  return j;
}

/** Every threshold and weight, for the scorecard legend and the scripted checks. */
export function judgingRule() {
  return {
    eventTime: EVENT_TIME, qualifyTime: QUALIFY_TIME, finishWindow: FINISH_WINDOW,
    thresholds: TH,
    bars: BARS,
    criteria: CRITERIA.map((c) => ({ key: c.key, label: c.label, blurb: c.blurb })),
    judges: JUDGES.map((p) => ({ n: p.n, persona: p.persona, blurb: p.blurb, strict: p.strict, weights: p.weights, taste: p.taste, slop: p.slop })),
    fan: { strict: FAN_CARD.strict, weights: FAN_CARD.weights },
    obstacles: OBSTACLE_ORDER,
    moves: Object.values(MOVES).map((m) => ({ id: m.id, name: m.name, family: m.family, pts: m.pts, tier: m.tier })),
  };
}

// ============================================================== 2-WHEEL SKILLS ===
//
// The Skills Challenge's judge card. Same machinery as freestyle — three judges, each scoring the
// section 1-10 with their own criterion weights that sum to exactly 10, their own strictness and
// taste, sub-scores that add up to the card and three cards that add up to /30 — but the criteria
// are the THREE the sport names for this event: CREATIVITY, SKILL and EXECUTION (an expert judge
// and the fans score the section equally on them).
//
// The section itself is TWO ATTEMPTS (src/skills.ts), and they MAY BE DIFFERENT MOVES — a wheelie
// then a donut, a nose wheelie then a sky wheelie, or the same one twice (user: "They can be two
// different maneuvers"). There is no picker and no pairing rule: each attempt is named for the
// move the tracker saw and judged on its own merits. Both attempts are the input, the best one
// carries most of SKILL and the second has to be there too, CREATIVITY reads the moves the driver
// went for plus the show inside them (and credits a genuinely different second move — variety IS
// worth something, it is not required), and EXECUTION reads whether the attempts landed or went
// over.
//
// The freestyle model above is NOT touched by any of this: `buildSkillCard` is its own function
// and `scoreSkills` never writes to a freestyle accumulator.

export type SkillCriterionKey = SkillKey;

export const SKILL_CRITERIA: { key: SkillKey; label: string; short: string; blurb: string }[] = [
  { key: 'creativity', label: 'Creativity', short: 'Creative', blurb: 'the maneuver chosen and the show put into it' },
  { key: 'skill',      label: 'Skill',      short: 'Skill',    blurb: 'two-wheel control: how long, how high, how clean the balance' },
  { key: 'execution',  label: 'Execution',  short: 'Exec',     blurb: 'did both attempts land, without going over' },
];

export interface SkillJudgeProfile {
  n: number;
  persona: string;
  blurb: string;
  /** Same voice as freestyle: THE PURIST 0.965 / THE BALANCED 1.00 / THE SHOWMAN 1.03. */
  strict: number;
  /** Relative weight of each criterion; the three sum to exactly 10 (the judge's scale). */
  weights: Record<SkillKey, number>;
  /** Per-criterion taste. */
  taste: Record<SkillKey, number>;
  /** How hard this judge punishes a sloppy section (the exponent on the clean factor). */
  slop: number;
}

/**
 * Three fixed skills judges — the same three seats as freestyle, with skills tastes:
 *   THE PURIST  (0.965) — the technical seat: the two-wheel control is the event, and a fall is a
 *                         tax on the card;
 *   THE BALANCED(1.000) — straight down the sport's guideline: creativity, skill and execution
 *                         weigh 3 / 4 / 3;
 *   THE SHOWMAN (1.030) — the crowd: the bigger maneuver and the show, the donut/cyclone route and
 *                         the step up between the two attempts.
 * The weights on each card sum to exactly 10, so the three sub-scores ARE the card.
 */
export const SKILL_JUDGES: SkillJudgeProfile[] = [
  {
    n: 1,
    persona: 'THE PURIST',
    blurb: 'the two-wheel control is the event, a fall is a tax',
    strict: 0.965,
    weights: { creativity: 2.4, skill: 4.6, execution: 3.0 },
    taste: { creativity: 0.97, skill: 1.04, execution: 1.04 },
    slop: 1.25,
  },
  {
    n: 2,
    persona: 'THE BALANCED',
    blurb: 'straight down the skills guidelines: creativity, skill, execution',
    strict: 1.0,
    weights: { creativity: 3.0, skill: 4.0, execution: 3.0 },
    taste: { creativity: 1.0, skill: 1.0, execution: 1.0 },
    slop: 1.0,
  },
  {
    n: 3,
    persona: 'THE SHOWMAN',
    blurb: 'scores the crowd: the bigger maneuver and the show',
    strict: 1.03,
    weights: { creativity: 4.3, skill: 3.2, execution: 2.5 },
    taste: { creativity: 1.05, skill: 0.97, execution: 0.96 },
    slop: 0.8,
  },
];

/** The skills fan vote (JudgesZone): the crowd scores the show — the same three criteria. */
const SKILL_FAN_CARD: SkillJudgeProfile = {
  n: 0,
  persona: 'THE FANS',
  blurb: 'the crowd vote',
  strict: 1.04,
  weights: { creativity: 4.2, skill: 3.3, execution: 2.5 },
  taste: { creativity: 1.04, skill: 0.98, execution: 0.97 },
  slop: 0.85,
};

/**
 * One skills judge's card: their three weighted sub-scores in tenths, summing exactly to their
 * /10 — the same arithmetic `buildCard` uses for freestyle (clean factor raised to the judge's
 * slop, per-criterion `apply`, 1-10 clamp, tenths that add up).
 */
function buildSkillCard(
  profile: SkillJudgeProfile,
  raw: Record<SkillKey, number>,
  clean: number,
  mood: number,
): JudgeCard {
  const cleanF = Math.pow(Math.max(0, Math.min(1, clean)), profile.slop);
  // cleanliness hits the criteria that are about USING what you had: a maneuver you chose and
  // pulled off is still that maneuver, so creativity keeps most of its value however sloppy the
  // section was around it, while execution is the criterion a fall is meant to cost.
  const apply: Record<SkillKey, number> = {
    creativity: 0.72 + 0.28 * cleanF,
    skill: 0.62 + 0.38 * cleanF,
    execution: cleanF,
  };

  const tenths: Record<SkillKey, number> = { creativity: 0, skill: 0, execution: 0 };
  let sumT = 0;
  for (const c of SKILL_CRITERIA) {
    const v = clamp01(raw[c.key] * apply[c.key]) * profile.weights[c.key] * profile.strict * profile.taste[c.key] * mood;
    const maxT = Math.round(profile.weights[c.key] * 10);
    const tt = Math.min(maxT, Math.round(Math.max(0, v) * 10));
    tenths[c.key] = tt;
    sumT += tt;
  }

  const MIN = 10, MAX = 100;
  if (sumT < MIN) {
    const keys = SKILL_CRITERIA.map((c) => c.key);
    const richest = keys.reduce((a, b) => (tenths[b] > tenths[a] ? b : a), keys[0]);
    tenths[richest] += MIN - sumT;
    sumT = MIN;
  }
  if (sumT > MAX) {
    const order = SKILL_CRITERIA.map((c) => c.key).sort((a, b) => tenths[b] - tenths[a]);
    let over = sumT - MAX;
    for (let guard = 0; over > 0 && guard < 400; guard++) {
      const k = order[guard % order.length];
      if (tenths[k] > 0) { tenths[k]--; over--; sumT--; }
    }
  }

  return {
    judge: profile.n,
    persona: profile.persona,
    blurb: profile.blurb,
    score: sumT / 10,
    // the card's criterion rows use the SHORT labels ('Creative', 'Skill', 'Exec'): three cards sit
    // side by side on a phone in landscape and the full names ellipsise in a 110 px column. The
    // breakdown rows (and the legend) carry the full names.
    criteria: SKILL_CRITERIA.map((c) => ({
      key: c.key as string,
      label: c.short,
      pts: tenths[c.key] / 10,
      max: profile.weights[c.key],
    })),
  };
}

/**
 * Judge a 2-Wheel Skills section: the SAME Judgement shape the freestyle scorecard renders, so the
 * one scorecard screen shows both. Everything comes from the SkillTracker's measurement
 * (src/skills.ts) — the two attempts, each named for the move the tracker saw (they may be
 * different moves); the only other inputs are the driver's name and why the section ended.
 *
 * A section with NO attempt at all (the truck never got up on two wheels, or only ever hopped
 * short of the gate) is unqualified and worth nothing: that is the sport's no-score / DNS path,
 * and the career scores it last. A section whose two attempts were burned but did not land is
 * still scored — low, at the judges' floor — because the driver did attempt the maneuver.
 */
export function scoreSkills(
  driver: string,
  tracker: SkillTracker,
  opts: { eventTime?: number; reason?: 'clock' | 'rollover' | string; practice?: boolean } = {},
): Judgement {
  const eventTime = opts.eventTime ?? SKILL_TIME;
  const reason = opts.reason ?? 'clock';
  const s = tracker.snapshot();
  const qualified = s.attemptsUsed >= 1;

  const j = emptyJudgement(eventTime, s.clockUsed);
  j.mode = 'skills';
  // the maneuver log, in the same MoveRecord shape the scorecard's log renders: one row per
  // attempt, named for the move the tracker SAW on that attempt (they may be different moves —
  // a wheelie then a donut is a legal section)
  const moveId: Record<string, string> = {
    wheelie: 'skill_wheelie', sky: 'skill_sky', nose: 'skill_nose', bicycle: 'skill_bicycle', donut: 'skill_donut',
  };
  const moveTier: Record<string, number> = {
    wheelie: 1.2, sky: 1.5, nose: 1.3, bicycle: 1.3, donut: 1.0,
  };
  const moves: MoveRecord[] = s.attempts.map((a: SkillAttempt) => ({
    id: moveId[a.kind] || 'skill_wheelie',
    name: `Attempt ${a.n} · ${maneuverName(a.kind)}${a.landed ? '' : a.fell ? ' (over)' : ' (cut off)'}`,
    family: (a.kind === 'donut' ? 'donut' : 'wheelie') as MoveFamily,
    pts: a.pts,
    t: a.t,
    detail: a.detail,
    tier: moveTier[a.kind] ?? 1.0,
    repeat: false,
  }));
  j.moves = moves;
  j.movePts = moves.reduce((a, m) => a + m.pts, 0);
  j.qualified = qualified;

  const { raw, clean, detail } = tracker.score(s);
  j.criteria = raw as unknown as Record<string, number>;
  j.criteriaDetail = detail as unknown as Record<string, string>;
  j.clean = round1(clean);

  j.breakdown = SKILL_CRITERIA.map((c) => ({
    label: c.label,
    detail: detail[c.key],
    pts: Math.round(raw[c.key] * 100) / 10,
  }));

  j.categories = {
    technical: clamp01(raw.skill),
    donut: clamp01(s.attempts.some((a) => a.kind === 'donut') ? raw.skill : 0),
    wow: clamp01(raw.creativity),
  };

  if (!qualified) {
    j.judges = [0, 0, 0];
    j.cards = [];
    j.fan = 0;
    j.total = 0;
    j.totalTenths = 0;
    j.noScore = reason === 'rollover'
      ? 'no two-wheel move was completed before the section ended'
      : `no two-wheel move was held long enough to count in the ${SKILL_ATTEMPTS} attempts the section allows`;
    return j;
  }

  const seedBase = `skills|${driver}|${s.attemptsUsed}|${Math.round(s.hits)}|`
    + s.attempts.map((a) => `${a.n}:${a.kind}:${Math.round(a.q * 100)}:${Math.round(a.dur * 100)}:${Math.round(a.score * 100)}`).join(',');
  const cards = SKILL_JUDGES.map((p) => {
    const mood = 1 + (hash01(`${seedBase}|j${p.n}`) - 0.5) * 0.05;
    return buildSkillCard(p, raw, clean, mood);
  });
  const fanCard = buildSkillCard(SKILL_FAN_CARD, raw, clean, 1 + (hash01(`${seedBase}|fan`) - 0.5) * 0.04);

  j.cards = cards;
  j.judges = cards.map((c) => c.score);
  j.fan = fanCard.score;
  j.totalTenths = cards.reduce((a, c) => a + Math.round(c.score * 10), 0);
  j.total = j.totalTenths / 10;
  j.noScore = '';
  return j;
}

/** Every skills threshold, weight and bar, for the scorecard legend and the scripted checks. */
export function skillsRule() {
  return {
    eventTime: SKILL_TIME,
    attempts: SKILL_ATTEMPTS,
    bars: SKILL_BARS,
    criteria: SKILL_CRITERIA.map((c) => ({ key: c.key, label: c.label, blurb: c.blurb })),
    judges: SKILL_JUDGES.map((p) => ({ n: p.n, persona: p.persona, blurb: p.blurb, strict: p.strict, weights: p.weights, taste: p.taste, slop: p.slop })),
    fan: { strict: SKILL_FAN_CARD.strict, weights: SKILL_FAN_CARD.weights },
  };
}
