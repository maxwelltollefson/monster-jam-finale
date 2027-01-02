import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LAYER_MOVING, PhysicsCtx } from './physics';
import { Materials } from './assets';
import { tryHeroBody } from './heroModel';
import { buildChassisDetail, type EnginePlacement } from './chassisDetail';
import { selectedEnginePlacement, selectedTruckName, getSelectedTruckId } from './trucks';
import type { TruckDamageHooks, DamageInput } from './damage';
import { puffTirePop } from './dust';
import { shiftAdoptGear, shiftGear, shiftIsManual, shiftNoteShifting, shiftNoteSpeed } from './shift';

// ══════════════════════════════════════════════════════════════════════════════════════════════
// MONSTER-TRUCK SUSPENSION — 1:1 WITH A REAL MONSTER JAM TRUCK
//
// `docs/SUSPENSION-RESEARCH.md` is the spec (72 KB of sourced numbers, §6 is the per-corner
// parameter table); this block and the GAS SHOCK block below are its implementation. What a real
// truck has, in one paragraph: EIGHT nitrogen-charged bypass shocks, two per corner, and NO COIL
// SPRINGS — the gas charge IS the spring and the shim stacks are the damper. The spring acts on
// the SHAFT cross-section (the weight hangs on two shock shafts, not on the bore), the ride sits
// at 45 % of the stroke measured from full extension (more bump than droop), the front stroke is
// 25 in and the rear 30 in, the damper is position-sensitive (multi-tube bypass: 1.00x to 65 % of
// travel, 1.78x to 85 %, 4.0x after that) as well as speed-digressive (knee 0.254 m/s, 1.57:1
// rebound bias), a hydraulic bump stop takes over the last 4 in front / 6 in rear, the top-out is
// a hard strap with the gas still pushing 8.25 kN, and a torsion sway bar is MANDATORY because the
// springs are that soft.
//
// The numbers, and where each one comes from (PUB = published, DER = derived from PUB, EST = the
// research's estimate, with the arithmetic shown there):
//   shafts            2 x 1.875 in dia (2 shocks/corner) -> A_c 3.562e-3 m2      EST (fits the PUB 250-450 psi band)
//   weight split      FRONT 47.7 % / REAR 52.3 % — a MID-ENGINED truck              DER (component inventory,
//                     (blown 540 at 68 % of the wheelbase, driver central,                  see the block above
//                     radiator + fuel cell in the rear basket)                           axleShareFront())
//   corner load       12,737 N front / 13,963 N rear — NOT 4 x 13,350 N             DER (split x 53,400 N)
//   charge            320 psi front / 351 psi rear at full extension, 519 / 558     DER, inside the PUB 250-450 band
//                     at ride, 1,410 / 1,516 at full bump
//   gas volume        3.40 L/corner front, 4.08 L rear (1.5x the swept volume)      DER
//   gas exponent      1.35 (nitrogen, polytropic)                                   PUB-ish
//   corner force      7.87 / 8.63 kN full droop, 12.74 / 13.96 at ride,             DER (2.72x bump/ride)
//                     34.7 / 37.9 kN full bump
//   wheel rate        25.8 kN/m front / 23.6 kN/m rear at ride                      DER (the researched 27.0/22.5
//                     scaled by the corner load, exactly as the research asks)
//   stroke            25 in (0.635 m) front / 30 in (0.762 m) rear                 PUB (Bigfoot 18)
//   ride position     0.45 of the stroke from full extension                       EST, bracketed by 2 PUB rules
//   ride frequency    0.862 Hz front / 0.771 Hz rear on the 880 / 1,005 kg         DER
//                     sprung corners (was 0.852 / 0.778 on the 50/50 943 kg corner)
//   damper            digressive, knee 0.254 m/s (King's 10 in/s), h 0.30,         EST/PUB
//                     c_low 3,537 N s/m compression / 5,556 rebound (1.57:1)
//   bypass zones      1.00x 0-65 %, 1.78x 65-85 %, 4.00x 85-100 % (piston only)    PUB extents (ICON) + EST factors
//                     rebound: 4.00x in the last 15 % into droop ("top-out zone") PUB mechanism
//   adjusters         24 clicks per tube (4 clicks x 6 turns), 0.60-1.56x          PUB count, EST span
//                     rebound clicker 0.75-1.25x (King: "as much as 25 %"),       PUB
//                     compression clicker 20 positions 0.80-1.20x                  PUB count, EST span
//   bump stop         hydraulic, engages 84 % front / 80 % rear, 30 kN over       PUB travel, EST rate
//                     the last 4 in / 6 in, F = F_max (s/s_max)^2
//   top-out           hard strap, the gas still pushing 7.87 / 8.63 kN             DER
//   sway bar          front 12,000 N/m = 88.6 kN m/rad, rear 9,600 = 70.9           PUB (bars 1.25-2.0 in,
//                     (the researched range is 90-160 / 70-110 kN m/rad)           "nearly all modern day
//                                                                                    Monster Trucks")
//
// WHAT IS STILL NOT PUBLISHED (marked UNVERIFIED in the research): any monster-truck shock's bore,
// shaft, oil or gas volume; any dyno table (lbf at in/s) for one — the damper above is a modelled
// curve anchored on the published knee and on standard damping-ratio practice, not a measurement;
// the front/rear weight split (UNV — the 47.7 / 52.3 above is DERIVED from a component inventory,
// not quoted); link lengths. See the report in scratch/mj/susp1to1 for the as-implemented vs
// researched table.
// ══════════════════════════════════════════════════════════════════════════════════════════════

/** Suspension geometry of one axle. Everything is derived from the stroke and the ride fraction. */
export interface AxleGeometry {
  /** Total travel, m. front 0.635 (25 in) / rear 0.762 (30 in). */
  stroke: number;
  /** Ride position as a fraction of the stroke measured from FULL EXTENSION (0.45). */
  rideFrac: number;
  /** Design suspension length at ride height — the same on both axles (the truck sits level). */
  rideLen: number;
  /** Bump stop length limit (Jolt `mSuspensionMinLength`), m. */
  suspMin: number;
  /** Full droop / limiting strap (Jolt `mSuspensionMaxLength`), m. */
  suspMax: number;
}

/** The design ride length: the frame sits `wheelRadius + rideLen` above the dirt (1.39 m). */
export const SUSP_RIDE_LEN = 0.553;
/** Ride sits ABOVE mid-travel: 45 % of the stroke from full extension, i.e. 55 % of it is bump. */
export const SUSP_RIDE_FRAC = 0.45;
/** Published travel: 25 in front, 30 in rear (Bigfoot 18, Motor Trend 1 Feb 2013); 30 in is the class max. */
export const SUSP_STROKE_FRONT = 0.635;
export const SUSP_STROKE_REAR = 0.762;

function axleGeomFor(stroke: number): AxleGeometry {
  const suspMax = SUSP_RIDE_LEN + SUSP_RIDE_FRAC * stroke;
  return { stroke, rideFrac: SUSP_RIDE_FRAC, rideLen: SUSP_RIDE_LEN, suspMax, suspMin: suspMax - stroke };
}
export const SUSP_AXLE_FRONT: AxleGeometry = axleGeomFor(SUSP_STROKE_FRONT);
export const SUSP_AXLE_REAR: AxleGeometry = axleGeomFor(SUSP_STROKE_REAR);

/** Real Son-uva Digger figures (see SPEC): 66x43 tires, 12,000 lb, 4-link, blown methanol big block. */
export const TRUCK = {
  wheelRadius: 0.8382,   // 66 in
  wheelWidth: 1.0922,    // 43 in
  wheelbase: 3.048,      // 10 ft
  track: 2.7178,         // centre-to-centre (12.5 ft overall - 43 in tire)
  mass: 5443,            // 12,000 lb
  wheelMass: 360,        // 800 lb tire+wheel each
  originHeight: 1.39,    // suspension attach plane above ground at ride height
  // PER-AXLE TRAVEL, AS PUBLISHED. The front is the short end (25 in / 0.635 m), the rear the long
  // one (30 in / 0.762 m = the class maximum) — "Wheeltravel is 25 inches front and 30 inches
  // rear" (Motor Trend, Bigfoot 18, 1 Feb 2013); PEI's Toxic/Illuminator publish the same split
  // (26"/30"). Both axles ride at the SAME length (0.553 m) because the truck sits level on four
  // 66 in tyres; what differs is the stroke around that point, which is why the limits are
  // asymmetric: the ride sits ABOVE mid-travel, at 45 % of the stroke from full extension (see
  // SUSP_RIDE_FRAC and the geometry block above).
  //   front  suspMax 0.83875  suspMin 0.20375   (25 in = 0.635 m of travel; 11.25 in droop, 13.75 bump)
  //   rear   suspMax 0.8959   suspMin 0.1339    (30 in = 0.762 m of travel; 13.5 in droop, 16.5 bump)
  // `suspMin` / `suspMax` below are the REAR pair — the deepest and the longest — so the values the
  // rest of the game reads for "how far can a wheel go" are the widest legal envelope; the wheels
  // themselves carry their own axle's limits (createTruck / applyTuning write them per wheel).
  suspMin: SUSP_AXLE_REAR.suspMin,      // 0.1339 m — the rear bump stop
  suspMax: SUSP_AXLE_REAR.suspMax,      // 0.8959 m — the rear limiting strap
  suspMinFront: SUSP_AXLE_FRONT.suspMin,
  suspMaxFront: SUSP_AXLE_FRONT.suspMax,
  suspMinRear: SUSP_AXLE_REAR.suspMin,
  suspMaxRear: SUSP_AXLE_REAR.suspMax,
  suspRide: SUSP_RIDE_LEN,              // 0.553 m — the length both axles rest at (1.39 m frame)
  // NO COIL SPRINGS. A monster truck rides on eight nitrogen-charged bypass shocks, two per corner:
  // the gas charge IS the spring (and the ride-height adjuster), the valving is the damper.
  // `suspPreload` is Jolt's own reference lever (`mSuspensionPreloadLength`) — the model hands Jolt
  // a SECANT stiffness every step, so this is the length over which that secant is taken at full
  // droop; it is not a preload and nothing depends on its value except that it must stay small and
  // fixed (see the GAS SHOCK block).
  suspPreload: 0.05,     // m: Jolt's secant lever at full droop (not a preload, not tuned)
  // RIDE FREQUENCY — the PHYSICAL one now, on the real 943 kg sprung corner (5443/4 minus the
  // 418 kg of tyre, wheel and half an axle). The old numbers (1.09 Hz) were a Hz on Jolt's
  // 575.7 kg *effective* mass, which is a property of the old spring mode, not of the truck; on the
  // real sprung corner the researched wheel rates (27.0 / 22.5 kN/m) are 0.852 / 0.778 Hz — below a
  // family car, which is exactly why these trucks lean and why the sway bars are mandatory.
  // WITH THE MID-ENGINE SPLIT the corner masses are 1,298 kg front / 1,423 kg rear (18 kg a corner
  // apiece) and the rates follow the load, so the two ends land at 0.862 / 0.771 Hz — the same
  // springs, ~1 % further apart because the 418 kg of unsprung mass per corner does not shrink.
  suspFrequency: 0.862,          // Hz — front (25.8 kN/m at ride on 880.4 kg sprung), see suspensionModel()
  suspFrequencyFront: 0.862,
  suspFrequencyRear: 0.771,      // Hz — rear (23.6 kN/m on 1,005.4 kg sprung)
  // VALVING: two real damping ratios, against the researched critical damping for the corner
  // (c_crit = 2 sqrt(k_ride x 943 kg) = 10,103 N s/m front). 0.35 compression / 0.55 rebound is
  // the research's pick inside the published bands (0.3-0.4 for filtering bumps, 0.5-1.0 for body
  // control); the 1.57:1 rebound bias is what stops a coil-less truck packing up.
  suspDampingRatio: 0.45,        // base = mean of the two (what the panel reports, legacy saves)
  suspCompressionDamping: 0.35,  // zeta_comp -> c_low 3,536 N s/m front
  suspReboundDamping: 0.55,      // zeta_reb  -> c_low 5,556 N s/m front (1.57:1)
  // SWAY BARS — REAL, MANDATORY, AND NOW SOURCED. "Nearly all modern day Monster Trucks utilize
  // Sway Bars to control body roll ... one drawback inherent in all nitrogen sprung suspension
  // systems is their lack of Body Roll control" (Garza, Overkill Racing, 2001); Bigfoot 18 runs
  // "Sway-A-Way 2-inch-diameter antisway bars, Bigfoot 4x4-designed link arms" (Motor Trend 2013),
  // bars are 1-1/4 to 1-3/4 in (Garza) on long adjustable lever arms, worth 60-400 kN m/rad. The
  // research's number for this sim: front 90-160 kN m/rad, rear 70-110, i.e.
  //   K_roll = K_diff x track^2  ->  antiRollFront 12,186-21,667 N/m, rear 9,478-14,893 N/m.
  // 12,000 / 9,600 (88.6 / 70.9 kN m/rad) sit at the soft end of that and are kept: they are what
  // the skidpad/rollover numbers were tuned against (measured 27 mph full lock: peak roll 2.62 deg
  // / steady 1.58 deg). The sliders now reach the researched top of the range (22,000 front /
  // 15,000 rear) instead of stopping at the old 12,000.
  antiRollFront: 12000,  // N/m of left-right length difference = 88.6 kN m/rad (range 90-160)
  antiRollRear: 9600,    // = 70.9 kN m/rad (range 70-110)
  frontSteer: 0.52,      // rad (~30 deg) — the FULL-LOCK angle, trimmed by speed (see steerSpeedScale)
  rearSteer: 0.42,       // rad (~24 deg) when 4WS is engaged (also trimmed by speed)
  // ENGINE TORQUE: 1050 N·m at the crank, NOT 1900. The number is set by the tires, not by the
  // engine: 1st gear is 2.46 x 18.65 = 45.88:1, and the tire's usable grip is sqrt(2.32 x 0.20) =
  // 0.68 μ against the 0.20 friction of the dirt body, i.e. 36.4 kN of thrust = 665 N·m at the
  // crank. At 1900 N·m the driveline put 104 kN (1.9 g) through a surface that can only give
  // 0.68 g, so the tires spun to the limiter at 0.33 s and the engine sat at 7000 rpm for the
  // whole of 1st and 2nd while the truck crawled — the "instant rev limiter, slow decay, wheels
  // barely move" report. 1050 N·m x 45.88:1 = 57 kN against 36.4 kN of grip: the tires light and
  // hook, and the engine NEVER reaches the limiter on a standing start (measured: no limiter event
  // in 5 s, rpm tracking the wheel speed to 1.5-2.6 %), because the crank's inertia (0.90 kg m²)
  // plus that torque can only spin the driveline up as fast as the truck actually accelerates
  // (a 940 N·m crank torque in 1st is the tipping point: above it the excess goes into wheelspin).
  // If the terrain body's friction is ever raised off the Jolt default 0.20 (arena.ts /
  // trackTerrain.ts set no mFriction), this number scales up with it.
  //
  // 1280 -> 1500 N·m ("the truck does not have enough grunt down low; it is a blown 540 big
  // block"): 1106 lb-ft, the blown-540 neighbourhood, and the curve below is reshaped to match
  // (see TORQUE_CURVE — near-peak torque from 1800 rpm, flat 1.00 from 2800 to 5200).
  // Measured on the flat lane at (32,-52) heading +Z, 120 Hz, dead stop then full throttle:
  //   crank N·m   1200  1800  2500  4000  5500  7000
  //   1280        1197  1258  1280  1280  1220  1024
  //   1500        1418  1425  1471  1500  1444  1200
  //   0-28 mph    2.16 -> 1.99 s      0-45 mph  4.42 -> 3.54 s      5 s speed 48.3 -> 55.6 mph
  //   0-28 with the throttle-only path (inputs.ts pedal + standing-start ramp) 2.16 -> 2.05 s
  //   0-45 is where the extra torque still buys something: 3rd gear is torque-limited (28 kN of
  //   thrust against 41 kN of grip), the launch is not.
  // 0-28 IS AT THE TIRE LIMIT: applying +15 % / +30 % torque through the tuning panel leaves it
  // at 1.97 / 1.99 s while 0-45 keeps falling (3.53 -> 3.25 -> 3.25 s) and the 5 s speed climbs
  // 55.6 -> 58.5 -> 61.1 mph. A traction limiter was built and measured out (see the note at the
  // bottom of the ENGINE block); the next lever for the launch is the TYRE GRIP (DIRT_MU_*), not the crank.
  //
  // 1500 -> 1600 N·m AND THE REDLINE 7000 -> 7600 ("make the engine a real 540ci blown methanol
  // monster-truck engine: ~1,180 lb-ft and ~1,500 hp"): 1600 N·m = 1180 lb-ft at the crank, and
  // the curve now holds peak torque to 6000 rpm instead of sagging from 5200, so the POWER is
  // 1,348 hp at 6000 / 1,424 at 6500 / 1,494 at 7000 / 1,500 at 7500 (hp = lb-ft x rpm / 5252).
  // The old curve peaked at 1,179 hp because it sagged to 0.80 by the limiter — 1,500 hp at
  // 7,000 rpm needs 1,520 N·m THERE, i.e. a curve that is still 0.95 of peak at 7,000.
  // Real reference: the blown methanol 540s in Monster Jam are quoted at ~1,500 hp; Bigfoot 18's
  // is dyno'd at 1,580 hp @ 8,500 rpm and 1,250 lb-ft @ 4,200 rpm. 1,500 hp flat 7,000-7,500 with
  // 1,180 lb-ft is that engine.
  fMaxTorque: 1600,      // N·m (1180 lb-ft at the crank; the axle x hub reduction is in diffRatio)
  idleRPM: 1200,
  maxRPM: 7600,          // rpm — the limiter. Peak power 7,500 (curve below), fuel-cut bounce ~5 Hz
  // TWO GEARS — A POWERGLIDE. Real Monster Jam trucks run a 2-speed Powerglide (1.8x low, 1.00
  // direct, no third), not a 3-speed: "there should only be 2 gears in the transmission since
  // real monster trucks use power glide transmissions". It was [2.46, 1.46, 1.0]; the 1.46 was
  // doing the work between 25 and 41 mph, so the low gear and the final drive are re-picked
  // together with it gone: 1st is 1.82 (a Powerglide low gear) and the diff goes 18.65 -> 21.7
  // (4.34 x the same 5.0 planetary hubs). 1.00 in 2nd is the SAME top gear the truck has always
  // had (the old 3rd), so the top gear's ratio is untouched — the diff carries the lost 1.46.
  // Measured on the flat lane (x -34, z +20 -> -50, clear of props) heading -Z, 120 Hz, live input
  // path, 4 launches (the 3-speed numbers are the same harness on the same lane):
  //   0-28 mph  1.91-1.96 s   (3-speed 1.98-2.06: the 1->2 shift and its 0.13 s of dead time no
  //                            longer fall inside the 0-28 window — the shift is now at 32 mph)
  //   0-45 mph  3.68-3.73 s   (3-speed 3.56-3.60: 33-45 mph is done at 21.7:1 instead of 27.2:1)
  //   5 s       54.7-55.0 mph, top 61.7 mph (rev limiter bound: 2nd's limiter road speed is 63.3)
  //   1->2      31.9-33.0 mph (Jolt will not shift up while a tyre is slipping, and 1st spins the
  //                            tyres to the limiter, so the change lands where the truck catches
  //                            the wheels: 32 mph, 6500 rpm — the powerband, limiter not parked on)
  //   reverse   0-20 mph 1.35 s (forward 0-20 live 1.32-1.35 s: parity kept)
  // WHY NOT 0-45 = 3.55 s: with 2nd = 1.00 the 33-45 mph band can only be sped up by a shorter
  // diff, and the diff is what sets the top speed (limiter road speed 1374/diff mph). diff 22.0
  // gives 0-45 3.62-3.68 s but the top drops to 60.1-60.9 mph; 21.7 buys both.
  gearRatios: [1.82, 1.0],
  // REVERSE STILL MATCHES FORWARD: reverse is 1.82, the same ratio as 1st, exactly as it was 2.46
  // when 1st was 2.46 ("the reverse should be the same speed as forward" — measured 0-20 mph
  // 1.35 s reverse against 1.32-1.35 s forward). Jolt's transmission asks for the ratio unsigned
  // (see the push site), so this stays a positive magnitude. A big-block Powerglide's reverse IS
  // its low gear (1.82), so this is the real ratio too, not a parity fudge.
  reverseRatio: 1.82,
  // FINAL DRIVE, 1:1 WITH A REAL MONSTER TRUCK: 6.20 axle x 3.52 planetary hubs = 21.82:1.
  // The published numbers, in order of how concrete they are:
  //   * Edmunds' teardown of Grave Digger: "drive reduction between the custom-built transfer
  //     case ... and the wheels is in the neighborhood of 21.8:1. Low axle ratios (in the
  //     neighborhood of 6:1) accomplish most of the job. The rest is up to the planetary gear
  //     assemblies at the end of each axle housing ... they further reduce the drive by 3.52:1"
  //     — 6.20 x 3.52 = 21.82 (they also quote the front axle a shade taller, 6.14 vs 6.20, to
  //     keep the two ends from fighting; one diff ratio here, 6.20).
  //   * MotorTrend's Monster Jam tour piece: two-speed Powerglide into a quick-change transfer
  //     drop box, Clark planetary axles with Ford 9-inch third members, "a gear reduction of
  //     24:1". Bigfoot 18 (MotorTrend's anatomy): ZF APL-B765 axles, 2.37:1 centre diff x 6.4:1
  //     planetary = 16.192:1 final with its drop box — a 20,000 lb exhibition truck, not a
  //     Monster Jam racer.
  //   * The transfer/reverser behind the Powerglide is 1:1 (it is there to drop the driveline and
  //     flip rotation, and the quick-change sets are 1:1 unless a team gears for a short track),
  //     so transmission x axle x hub is the whole chain.
  // IT WAS 21.7 = 4.34 x 5.00: that total was already at the real 21.8, but neither factor was a
  // real ratio — 4.34 is not an axle gearset anybody sells and no monster-truck hub is 5.00:1.
  // The total is now the published pair, which costs nothing: 21.82 against 21.7 is 0.55 %.
  //
  // THE ARITHMETIC (66 in tyre, circumference pi x 66 = 207.35 in = 5.2666 m, r = 0.8382 m):
  //   rpm = mph x final x gear x 336 / 66 in  ->  1st (1.82): 202.4 rpm/mph, 2nd (1.00): 111.2
  //   and at the 7600 rpm limiter:  2nd = 68.4 mph,  1st = 37.6 mph
  //   20 mph = 2,224 rpm (2nd) / 4,048 rpm (1st)      30 mph = 3,336 / 6,072
  //   40 mph = 4,448 (2nd)      50 mph = 5,560      60 mph = 6,672
  // i.e. 2nd's limiter road speed is 68.4 mph — the ~70 mph a Monster Jam truck is quoted at,
  // and the 24:1 of MotorTrend's Clark-axle trucks only reaches 62.2 mph at 7,600 (it needs the
  // 8,500 rpm those big blocks turn to see 70). Rejected on that arithmetic: 24.0 (top 62.2 mph,
  // 9 % less top end for a truck whose engine now makes peak power at 7,500), 22.8 = 4.56 x 5.0
  // and 16.192 (92 mph — Bigfoot's exhibition gearing, not a racing truck's).
  diffRatio: 21.82,      // 6.20 axle x 3.52 Clark planetary hubs (was 21.7 = 4.34 x 5.00)
  bodyWidth: 1.60,       // fibreglass shell is narrower than the track so tires clear it
  bodyBottom: 1.80,      // rocker height above ground
  roofHeight: 3.20,
};

// ------------------------------------------------------------- idle brake ----
// A monster truck parked on a grade with nobody on the pedals must not creep away on its own:
// the arena has real sculpted terrain now (ramps, banks, the 1.45 m platform), so "spawned on the
// flat, brakes off" is not guaranteed anywhere. The idle brake is a small floor under the brake
// input, applied inside drive() — so it covers every caller (live steps, the rocking assist and
// the headless __MJ.stepSim probe, which bypasses main.ts's input plumbing).
//
// It is deliberately NOT a handling change: it only exists while |forward| is ~0 AND the truck is
// already crawling (< IDLE_BRAKE_SPEED), so a truck pushed at 5 mph (2.24 m/s) rolls exactly as
// freely as before, and the brake torque it adds is 8 % of the 9000 N·m wheel brake — enough to
// hold the truck on a ~4 degree grade, nowhere near a driver's brake.
/** Fraction of the wheel brake torque (mMaxBrakeTorque 9000 N·m) held when nobody is on the pedals. */
const IDLE_BRAKE_INPUT = 0.08;
/** m/s: above this the idle brake is off, so a rolling truck is never held back. */
const IDLE_BRAKE_SPEED = 1.0;
/** |forward| below this counts as "no throttle" (the input smoothing never quite reaches 0). */
const IDLE_BRAKE_PEDAL = 0.02;

// ------------------------------------------------------------ throttle lead ----
// The pedal reaches the truck already smoothed by inputs.ts (THROTTLE_RATE 3.4/s — a 0.29 s time
// constant, so 0.25 s into a stabbed throttle only ~0.57 of it has arrived). That lag is what makes
// the engine feel like it has to spool. `drive()` leads the command instead of rewriting the pedal:
// while the pedal is rising, the throttle handed to the engine is `pedal + THROTTLE_LEAD × rise`,
// so a blower engine goes to full throttle with the foot. At a held pedal the rise is 0 and the
// command is exactly the pedal. THIS WAS 25, WHICH MADE THE PEDAL A STEP INPUT (full throttle in
// 0.03 s) — with a 0.22 kg m^2 crank that is what put the engine on the limiter the instant the
// pedal was touched. 10 keeps the pedal ahead of inputs.ts's smoothing (~2.5x faster) without
// being a step; the crank's own inertia (ENGINE_INERTIA) now does the rest. Set to 0 for the
// stock (laggy) pedal. 3 -> 5 with the inputs.ts ramp (THROTTLE_RATE 3.4 -> 4.6, THROTTLE_RELEASE
// 8.0): the driver asked for "a little bit more instant ... rev up quicker and rev down quicker".
// 5 leads a stabbed pedal by ~0.14 (3 led by ~0.09) without ever reaching cmd = 1 on a part-throttle
// press, which is what the old 10/25 did.
//
// 5 -> 2 WITH THE LOOSE CRANK (docs/ENGINE-RESPONSE-RESEARCH.md, the engine-response pass). The
// lead and the crank inertia are one system: the lead exists only to keep the command ahead of
// inputs.ts's own smoothing (THROTTLE_RATE 12/s now, so 0.25 s into a stabbed pedal ~0.95 of it
// has already arrived), and with the crank at 0.50 kg m^2 the engine no longer needs to be led as
// hard. Measured: 2 leads the 12/s pedal by ~0.13 at a full-throttle stab and never overshoots to
// cmd = 1 at a part-throttle press. Set to 0 for the stock (laggy) pedal.
const THROTTLE_LEAD = 2;
/** Last pedal value drive() saw, for the lead above. One driven truck, one value. */
let prevPedal = 0;

// ------------------------------------------------------------------ manual gearbox ----
/**
 * WHICH TRUCK THE MANUAL GEARBOX BELONGS TO (src/shift.ts owns the setting and the gear).
 *
 * The player's truck is the one main.ts builds at boot (`createTruck(...)` — racing.ts builds the
 * AI truck much later, when a race starts), so the FIRST truck created is the driver's and the
 * manual gearbox is applied to that one only. The AI truck keeps the automatic box whatever the
 * setting says: `drive()` checks `truck === playerTruck` before it touches the transmission.
 *
 * If main.ts ever wants to say so explicitly instead of relying on the creation order, the one
 * line it needs is `setPlayerTruck(truck)` (same as the boot call below) in place of the
 * auto-registration in createTruck().
 */
let playerTruck: Truck | null = null;
/** Point the manual gearbox at a specific truck (defaults to the first one built). */
export function setPlayerTruck(t: Truck | null): void { playerTruck = t; }
/**
 * The player's truck RIGID BODY, or null before the first createTruck() builds it.
 *
 * src/crush.ts reads this to hand a wreck's share of a hit BACK to the truck as an equal and
 * opposite impulse (impact() there): a 2.4 t wreck the truck has just shoved to 0.69 v has to cost
 * the truck the momentum it handed over, or the wreck reads as weightless. One reader, and read
 * only on the steps a blow actually lands, so it costs nothing per frame.
 */
export function playerTruckBody(): any { return playerTruck ? playerTruck.body : null; }

// ------------------------------------------------------------------ engine ----
//
// THE ENGINE IS A ROTATING ASSEMBLY, NOT A NUMBER. Jolt's VehicleEngine is one scalar (rpm) with
// three parameters, and the driveline is a viscous clutch (torque = mClutchStrength * (engine
// omega - wheel omega at the clutch)) solved implicitly against the wheels every step. Everything
// below is about keeping the crank's rpm tied to the driveline instead of free-revving:
//
//   mInertia 0.22 -> 0.90 -> 0.50 kg m^2. At 0.22 the crank accelerated at 72 600 rpm/s: from idle
//   to the 7000 rpm limiter in 0.07 s (measured in neutral), which is the "instantly goes to rev
//   limiter as soon as I touch it" report. 0.90 gave ~11 000-15 600 rpm/s (0.44-0.61 s to the
//   limiter) — believable, but a real blown methanol 540 free-revs at 28 000-35 000 rpm/s (idle ->
//   limiter in 0.20-0.25 s; docs/ENGINE-RESPONSE-RESEARCH.md). At 0.50 the sim measures
//   28 590-28 977 rpm/s and idle -> limiter 0.242 s with a 6.0 Hz limiter bounce, and a live 300 ms
//   neutral press reaches 7 600 rpm at 250 ms — BEFORE the keyup. It is still a flywheel: the
//   driveline cannot spin the wheels to the limiter while the truck is crawling. The spin-down is
//   NOT affected by this number: ENGINE_OVERRUN and CONVERTER_DECAY are rates (1/s) and the overrun
//   term scales with J and is divided by J again in the same ODE (measured per-step fall k = 7.50
//   and limiter -> 1 300 rpm = 0.542 s at BOTH inertias).
//
//   mAngularDamping 0.30 -> 0.35. Jolt's damping is the only thing that brings the rpm down when
//   the clutch is open, and at 0.30 the crank coasted down with a 5.8 s time constant — "takes a
//   long time to come down". 0.35 alone would still be ~5 s, so the real spin-down comes from the
//   LOOSE TORQUE CONVERTER block below (a driver's lift) and ENGINE_OVERRUN (engine braking /
//   pumping losses, which act only while the driveline is open, e.g. a rev-limiter fuel cut); 0.35
//   is just the parasitic drag that is always there (it is ~141 N m at 7000 rpm).
//
//   mClutchStrength 30 -> 55: the locked-clutch slip is torque/S, so 1050 N m / 55 = 19 rad/s =
//   ~185 rpm instead of 270: the rpm tracks wheel speed to within 2-4 % under power (measured).
//
//   torque curve: X IS A FRACTION OF mMaxRPM (VehicleEngine::GetTorque evaluates the curve at
//   mCurrentRPM / mMaxRPM). The points used to be RPM numbers (900, 1500, 2200 ...), all of them
//   past the end of a 0..1 curve, and LinearCurve::GetValue clamps to the first point — so the
//   engine made a flat 88 % of peak torque at every rpm from idle to the limiter, with no falloff
//   at the top to hold it back. They are now divided by TRUCK.maxRPM.
//
//   rev limiter: a fuel cut (LIMITER_CUT) in drive(), not just Jolt's hard rpm clamp — the engine
//   bounces off TRUCK.maxRPM (7600) instead of sitting pinned on it, which is also what the
//   audio's limiter and any rpm-driven effect wants to see.
//
//   A LAUNCH TRACTION LIMITER WAS BUILT AND MEASURED OUT — don't rebuild it without new numbers.
//   With 1500 N·m the crank can put 82 kN of thrust through 1st gear against ~41 kN of grip, so a
//   slip-feedback throttle cap (feedforward = mu_eff x weight x tire radius / gear ratio, trimmed
//   on the measured slip of the wheels on the ground) looks like the obvious fix. It was tried
//   both ways round (proportional 0.35 floor, and the feedforward cap with an integral trim) and
//   every version made the launch SLOWER: 0-28 mph 2.16 -> 3.06 s at a 0.54 cap. The reason is in
//   Jolt's own numbers, measured live: thrust is monotonic in the pedal — 13.5 / 19.1 / 26.4 /
//   32.6 / 33.5 kN at 0.3 / 0.5 / 0.7 / 0.9 / 1.0 throttle in 1st — so cutting the pedal only
//   takes thrust away. At full throttle the tires sit on the clamp of the longitudinal friction
//   curve's tail (0.66 mu of their 0.78 mu peak) and that is the most thrust this surface gives.
//   A rear-biased centre diff (35/65 and 25/75 through mEngineTorqueRatio) was measured too:
//   0-28 2.041 / 2.129 s against 2.041 s at the stock 50/50 (Jolt's own mDifferentialLimitedSlip
//   Ratio 1.4 already sends the torque to the slower axle), so the split stays stock.
const ENGINE_INERTIA = 0.50;            // kg m² — crank + blower + flywheel (see the note above)
const ENGINE_ANGULAR_DAMPING = 0.35;    // 1/s — parasitic drag, always on
const ENGINE_OVERRUN = 1.25;            // 1/s — closed-throttle spin-down with the clutch open

// ------------------------------------------------- loose torque converter ----
// "the torque converter on these trucks is very loose, so it allows the engine RPM to move up and
// down a lot more freely. when I let off the gas, the engine RPM should go down fairly quickly.
// Right now it keeps the RPM up high and I can't slow down very fast when I let off the gas."
//
// Jolt's VehicleTransmission is a VISCOUS COUPLING (torque = mClutchStrength x slip, 55 N m per
// rad/s) and nothing else, and the auto box keeps it engaged at zero throttle — so the crank is
// bolted to the wheels the moment the driver lifts. Measured before this block: lifting at 40 mph
// in 3rd, rpm sat at the wheel-derived 3600 and fell 4202 -> 3048 in 2.75 s ONLY because the truck
// was still moving (2.9 mph/s of coast-down, 1.3 m/s²); free-revving at the limiter and lifting
// dropped 6687 -> 3904 in 2.4 s (0.23/s) because the wheels were turning with it.
//
// A loose converter is the opposite: the crank DECOUPLES. Three numbers do that here —
//
//   CONVERTER_LIFT_RPM: the rpm the crank falls to while the wheels are still turning faster
//   than that. This is the stall speed of the converter, and it is why the engine can drop below
//   the wheel-derived rpm (which is exactly what the user is asking for: 40 mph in 3rd is 3681
//   wheel rpm, and lifting must take the crank to ~2500 anyway). Below the stall the converter is
//   coupled again, so the target follows the wheels down (min(stall, wheel rpm)) and never goes
//   under the idle floor.
//
//   CONVERTER_DECAY: the 1/s rate the crank spins down at toward that target once the pedal is
//   released (5/s -> 7000 to 2500 in 0.62 s; NOW 7.5/s -> 0.43 s, because the driver asked for it
//   "a little bit more instant ... rev down quicker" after the release ramp in inputs.ts had already
//   taken 0.55 s out of the live lift: free-rev airborne 6691 -> 2520 in 0.43 s against 0.58 s, lift
//   at 46 mph 4751 -> 3584/2950/2537 at 0.1/0.2/0.4 s against 3878/3266/2666, and the live lift from
//   1st-gear redline reaching 2900 rpm in 0.78 s against 1.32 s). 9/s was measured as the strong end
//   — 0.4 s after a live lift the crank was at 4683 rpm against 6456 at 7.5/s — and rejected as more
//   than "a little bit". This is a property of the crank's own inertia and pumping losses, NOT of
//   the driveline: it is written straight into Jolt's rpm every step (SetCurrentRPM) instead of
//   coming out of the clutch, because a clutch strong enough to hold the rpm at the wheels cannot
//   also let it fall.
//
//   CONVERTER_DRAG_TORQUE: the cap on the slip torque the converter drags the crank (and through
//   it the wheels) with, N m at the crank. 500 N m is a big block's closed-throttle pumping loss
//   plus the converter's own drag, and through the box it is 2.0 m/s² in 3rd and 5.0 in 1st on the
//   5443 kg truck — which is why CONVERTER_DRAG_WHEEL is there: 45.88:1 in 1st turns a sane crank
//   torque into 23 kN m at the wheels, so the drag is also capped wheel-side and every gear lands
//   at the same ~0.21 g of engine braking (about a third of the 0.60 g the brakes give, and 1st
//   gear cannot become a brake). Measured: lifting at 40 mph sheds 40 -> 30 mph in 2.1 s against
//   3.1 s before, 40 -> 20 in 3.9 s against ~7.7 s.
//   THE DRAG IS A FORCE AT THE FOUR CONTACT PATCHES NOW, NOT CLUTCH TORQUE — see the long note in
//   drive(). Routed through the clutch it went through Jolt's limited slip, which sends clutch
//   torque to the SLOWER wheel, and in a slide that put the whole 10 kN m of engine braking on one
//   wheel: a yaw moment that spun the truck on a lift ("when I slow down my rear wheels just lose
//   all traction and I rotate like crazy"). The magnitude is the same, the yaw moment is zero.
const CONVERTER_LIFT_RPM = 2500;        // rpm — closed-throttle: the rpm the crank falls to on a LIFT
const CONVERTER_DECAY = 7.5;            // 1/s — closed-throttle spin-down toward the stall
const CONVERTER_DRAG_TORQUE = 500;      // N m at the crank — cap on the closed-throttle slip torque
const CONVERTER_DRAG_WHEEL = 10000;     // N m at the wheels — the gearing may not multiply past this
/** N m — the most torque the clutch may pass while the pedal is up. The engine braking is a body
 *  force at the contact patches now (see the drive() note), so the box must transmit ~nothing —
 *  and it has to be a TORQUE cap, not a clutch-strength cap: at a 40 mph coast the crank and the
 *  hubs differ by 120 rad/s, so even 3 N m/rad/s of clutch strength pushes 360 N m into the crank
 *  and parks the rpm 330 rpm above the stall (measured: the lift hung at 2 830 rpm for 0.5 s). */
const CONVERTER_COAST_TORQUE = 5;
/** 1/s — how fast the wheels drag the crank back UP to the wheel rpm below the stall. */
const CONVERTER_RISE = 12;

// ================================================== THE CONVERTER, ON THROTTLE ==================
// Everything above is the OFF-throttle half (a lift: the crank spins down and the wheels feel the
// slip drag). This block is the other half — the one the driver actually feels: a real monster-jam
// torque converter under power.
//
// THE COMPLAINT: "the torque converter I don't think is loose enough. In second gear when I am
// going slow it bogs down and only reaches like 2k rpm. The torque converter on a monster truck is
// much looser so that I can still work just fine in second gear at lower speeds."
// Measured BEFORE, 2nd gear (1.00) in the flat lane, WOT stabbed after braking to the speed:
//   road mph   6    10    15    20    25    30    40    50
//   rpm @0.2s 1495 1820 2206 2597 3105 4103 4993 5859
//   rpm @1.0s 2343 2701 3101 3672 4044 4691 5595 6350
// i.e. the crank is BOLTED to the wheels (Jolt's mClutchStrength 55 N m per rad/s of slip), so at
// 10 mph the engine is dragged to 1 820 rpm and at 15 mph to 2 206 rpm — the exact bog reported.
//
// WHAT A MONSTER-JAM CONVERTER IS. These trucks run a 10-11 in aftermarket unit behind a blown
// 540/572 big block; the stall (flash stall) of the loose units they race is 3 000-4 000 rpm, some
// 4 500. Three curves define one, and the industry-standard names are used here:
//
//   SPEED RATIO   SR = turbine rpm / impeller rpm     0 at stall, 1 at coupling
//   TORQUE RATIO  TR = turbine torque / pump torque   ~2.0 at stall, 1.0 at the coupling point
//   CAPACITY      K (rpm per sqrt(torque)), i.e. the pump absorbs T_p = (w_p / K)^2 = C(SR) w_p^2
//                 K is at its minimum at stall and dives as SR -> the coupling point (where the
//                 fluid stops transmitting and the unit is hydraulically locked).
//
// The two halves that matter for feel: (1) the pump only ABSORBS torque, it does not decide the
// crank speed — the crank speed is the equilibrium between the engine's own torque curve and the
// pump's absorption, which is why a floored throttle flashes to the stall speed and holds there
// while the truck pulls (the faster it goes the less slip, so SR rises and the revs climb into
// coupling); (2) the turbine gets TR x the pump's torque, which is FREE torque off the stator —
// that multiplication, not the stall alone, is what makes a loose converter launch a 5.4 t truck.
//
// THE MODEL (bounded, per step, no allocation; the crank's ODE is integrated here and written into
// Jolt with SetCurrentRPM, and the TURBINE torque is fed to the wheels through Jolt's own clutch by
// setting mClutchStrength to the fluid's secant coefficient — so Jolt still does the implicit
// solve against the wheels, and the LSD/diff/contact path is untouched):
//
//   g(SR)  = 1 - SR^4                   capacity fraction: 1 at stall -> 0 at SR 1 (coupling)
//   T_p    = C0 * w_p^2 * g(SR)         N m absorbed by the pump  (w_p in rad/s)
//   TR     = 1 + (TR0 - 1)(1 - SR/SRc)^1.35    SRc = 0.90 = the coupling point
//   T_t    = TR * T_p                   N m into the gearbox (= the wheels' torque, x gearing)
//   I d(w_p)/dt = T_engine(w_p, throttle) - T_p       (I = ENGINE_INERTIA 0.90 kg m^2)
//   mClutchStrength = TR * C0 * w_p * (1 + SR^2)(1 + SR)   -- the SAME law, differentiated: T_t
//   == strength * (w_p - w_t) exactly, so the wheels see T_t and there is no singularity at SR = 1.
//
// C0 is not a free number: it is fixed by the FLASH STALL, which is the one converter spec a
// racer quotes. At SR = 0, WOT, the equilibrium is T_engine(stall) = C0 w_stall^2, so
// CONVERTER_CAPACITY = T_engine(CONVERTER_STALL_RPM) / w_stall^2 and the stall speed is the knob.
// (3400 rpm behind 1600 N·m => C0 = 0.01263 N m s^2 = K 85 rpm/sqrt(N m) = 99 rpm/sqrt(lb ft), the
// capacity factor of a real loose 10 in unit behind a big block: a small-block street converter is
// ~110-130 rpm/sqrt(lb ft), and a monster truck's high-torque engine is what puts the stall up at
// 3400 with that capacity. It self-derives — the 1500 N·m tune was 0.01184 = K 88 rpm/sqrt(N m) —
// because TORQUE_CURVE is still 1.00 at the 3400 stall rpm, so the equilibrium stays exactly at
// the stall the constant names.)
// THE STALL ITSELF STAYS 3400: Bigfoot 18 runs a Neal Chance converter with a 3,500 rpm stall
// behind its 1,580 hp blown big block, i.e. the 3,400-3,800 band; 3400 keeps 1st gear's flash
// under the 37.6 mph limiter road speed and (measured before the 1600 N·m tune) 3500 was equal to
// it inside the noise.
//
// WHAT THE MODEL MEASURED, flat lane, 120 Hz, WOT stabbed in 2nd after braking to the speed
// (rpm at 0.2 / 0.5 / 1.0 s; the BEFORE column is the same probe with the clutch locked):
//   road mph      6        10       15       20       25       30       40       50
//   BEFORE   1495/1633/2343   1820/2075/2701   2206/2562/3101   2597/2863/3672
//            3105/3454/4044   4103/4481/4691   4993/5374/5595   5859/6228/6350
//   AFTER    2936/3434/4162   2984/3555/4025   3109/3725/4111   3287/3964/4557
//            3742/4331/4813   4429/4939/5321   5373/5818/6034   6146/6564/6745
// i.e. the crank flashes to the 3400 stall and holds it while the truck is slow, then climbs into
// coupling: at 50 mph the crank is 6745 against 6146 of wheel rpm (9 % slip), and the 10 mph ->
// 30 mph pull in 2nd went 1.93 -> 1.60 s. Part throttle flashes lower, as it must (measured at
// 10 mph in 2nd: 30 % of pedal -> ~1980 rpm, 60 % -> 2710, 80 % -> 3160, where BEFORE those were
// 1360 / 1460 / 1660 — locked to the wheels).
//
// WHAT IT DOES AT THE EDGES:
//   * the turbine OVERRUNNING the pump (a wheelspin that has outrun the engine, a coast with the
//     throttle still down, an upshift) is the SR > 1 branch of g(SR) — see the drive() note: the
//     fluid then drags the crank UP and puts a negative torque into the box (engine braking
//     through the converter), and both are bounded by the fluid's capacity at that speed;
//   * neutral has no turbine, so the branch is skipped: the turbine free-spins with the pump, the
//     converter carries almost nothing and the crank is Jolt's to free-rev into the limiter;
//   * the limiter is unchanged (a fuel cut) and the crank's spin-down during one is its own
//     pumping loss (ENGINE_OVERRUN, the same rate the neutral path uses) plus the pump: measured
//     5.6 cuts a second and 7000 -> 6162 -> 7000 in the air (6.4 / 7000-6748 with the clutch).
const CONVERTER_STALL_RPM = 3400;       // rpm — flash stall at FULL throttle (SR = 0, equilibrium)
const CONVERTER_TR0 = 2.0;              // torque ratio at stall (turbine / pump) — 1.8-2.5 is the band
const CONVERTER_COUPLE = 0.90;          // SR where the stator stops multiplying: TR = 1 above it
const CONVERTER_TR_EXP = 1.35;          // shape of the TR fall (2.0 / 1.73 / 1.46 / 1.23 @ SR 0/.2/.4/.6)
/** rpm <-> rad/s (exactly 30/pi and pi/30: no allocation, constant folded). */
const RAD_PER_RPM = Math.PI / 30;
const RPM_PER_RAD_PER_S = 30 / Math.PI;
/** N m per rad/s. Jolt's clutch is 55 and the fluid's own secant coefficient is 22-32, so this is
 *  only a guard rail (a NaN or a divide-by-zero can never reach the transmission). */
const CONVERTER_CLUTCH_MAX = 400;

/** mShiftDownRPM: the auto box's REVERSE downshift point, in rpm at the crank. Named here because
 *  the loose converter has to rewrite it every step — see the shift-threshold note in drive(). */
const SHIFT_DOWN_RPM = 3000;
/**
 * THE FORWARD DOWN SHIFT SCHEDULE IS WRITTEN IN ROAD SPEED, NOT RPM.
 *
 * Jolt's box downshifts when `engineRpm < mShiftDownRPM` (VehicleTransmission::Update) and only
 * ever to 1st while the pedal is down — to neutral when it is not. With a 2-speed Powerglide that
 * rpm rule is useless for deciding when 1st is wanted: in 2nd (1.00) 3000 rpm is 31 mph, and
 * 1st-to-neutral at 3000 rpm is 17 mph. So drive() rewrites mShiftDownRPM every step from the
 * ROAD speed instead — the same per-step rewrite the loose converter already needed:
 *   allow the downshift  -> mShiftDownRPM above any rpm
 *   forbid it            -> mShiftDownRPM below any rpm
 * which makes the box's test mean exactly "the truck is (not) below X mph".
 *
 * "make it so that it doesn't go into first gear unless you are basically almost stopped": 1st is
 * for a standing start and a crawl only. 2->1 happens under DOWN_2_1_MPH, and the box only frees
 * the driveline (1->N) under DOWN_1_N_MPH, so the truck drives around in 2nd and drops to 1st
 * only at walking pace. Reverse keeps the old 3000 rpm rule (see drive()).
 */
const DOWN_2_1_MPH = 20.0;              // mph — 2nd -> 1st may never happen above this (player:
                                        // "switch to first gear under 20 mph"). Since the shift point
                                        // became the driver's (see the block below) this is the CAP on
                                        // the 2 -> 1 gate rather than the gate itself: the crank also
                                        // has to have fallen out of the band, which under 20 mph it
                                        // does at 11.4 mph on a closed throttle and never at full
                                        // throttle (the flash holds it at 3,400 rpm).
const DOWN_1_N_MPH = 3.0;               // mph — 1st -> neutral: basically stopped
/**
 * THE 1 <-> 2 SHIFT POINT IS THE DRIVER'S, NOT A ROAD-SPEED GATE ANY MORE.
 *
 * It was UP_1_2_MPH (35 -> 32.5 -> 30 mph) — a road-speed gate with the research in
 * docs/SHIFT-POINT-RESEARCH.md behind it. A road-speed gate cannot be what a driver does, because
 * in THIS truck the tach and the road speed are two different numbers: the loose converter flashes
 * the crank to the 3,400 rpm stall and 1st gear's 39.7:1 turns that into a wheelspin, so a
 * full-throttle launch has the crank at 5,700-7,600 rpm — sawing the 7,600 limiter — while the
 * truck is still doing 10-25 mph, and the 30 mph gate then keeps 1st until the tyres hook up.
 * Measured before this change (fresh truck, flat dirt lane at x -34 from z -56 heading +Z, 120 Hz,
 * full throttle from a dead stop through the real input path):
 *   0-30 2.17 s   0-45 3.67 s   0-60 5.10 s
 *   crank within 150 rpm of the limiter: 0.20 s, in 5 separate bounces; 1st held to 31.9 mph
 *   the change landed at 31.9 mph / crank 6,980, 2nd caught at 4,400 rpm
 *   a 15 % - pedal pull-away held 1st to 30.8 mph with the crank waiting at 7,400-7,560 rpm
 *   a steady 22-25 mph cruise never left 1st at all (1st at 5,000-6,700 rpm, limiter clipping)
 *
 * WHAT A DRIVER DOES, IN THREE LINES (this is the whole schedule):
 *   1. he changes up when there is nothing left in the gear — just under the limiter, never parked
 *      on it, so the fuel cut does not fire again and again;
 *   2. he changes up EARLY when he is not asking for acceleration (light pedal, a gear for
 *      cruising — "click high gear" in the pits, research §4);
 *   3. he refuses a change that would leave the engine below the torque band, and if he is in 2nd
 *      with the crank fallen under it and he puts his foot down, he takes 1st back.
 *
 * THE RULE. One number — the driver's foot — moves both thresholds, and the tach decides:
 *   demand  = |pedal|                                    0 = coasting, 1 = flat out
 *   d       = clamp((demand - LIGHT) / (POWER - LIGHT), 0, 1)      how hard he is asking
 *   upRpm   = UP_LIGHT + (UP_POWER - UP_LIGHT) * d       the rpm the tach has to show to go up
 *   floor   = FLOOR_LIGHT + (FLOOR_POWER - FLOOR_LIGHT) * d       the rpm 2nd may land at
 *   landRpm = max(what the wheels turn in 2nd at this road speed, the converter flash at this
 *               pedal)                                   where the crank would land after the change
 *   1 -> 2   when   crank >= upRpm   AND   landRpm >= floor
 *   2 -> 1   when   crank <  upRpm * KICK_HYST / 1.82   AND   road speed < DOWN_2_1_MPH
 * The two thresholds are the SAME rpm expressed in the gear the box is in (1st turns 1.82x 2nd), so
 * the box cannot hunt: it goes up at 1.82 / KICK_HYST = 2.5x the rpm it comes back down at. No
 * timer, no new raycast, no allocation — arithmetic on the roadRpm / rpm / pedal the step already
 * has, so drive() costs what it did.
 *
 * WHY THOSE NUMBERS (all measured on the live sim):
 *   7,150 rpm = 94 % of the 7,600 limiter and 70 rpm under the 7,220 rpm power peak the curve
 *     actually makes (Jolt's normalised curve read back point by point: 1,600 N m flat 3,040-5,320
 *     rpm, 1,498 hp at 7,220, 1,469 hp at the 7,600 limiter). Real trucks change AT the limiter
 *     (research §3); the 450 rpm of headroom is what stops the 0.10 s fuel cut firing first at
 *     120 Hz.
 *   3,200 rpm = 15.8 mph in 1st: 1,215 hp there, and 2nd catches at 1,757 rpm / 1,516 N m (95 % of
 *     peak torque) — still pulling, which is why a short shift is not a bog.
 *   3,000 rpm is the bottom of the flat 1,600 N m plateau; 1,550 is just above the 1,200 idle
 *     (the curve is 0.945 there). The converter flash is added to landRpm before the test:
 *     measured part-throttle flash 1,980 / 2,710 / 3,160 rpm at 30 / 60 / 80 % pedal, 3,400 at
 *     100 %.
 *   KICK_HYST 0.72 puts the 2 -> 1 threshold 28 % below the 1 -> 2 one: a change costs
 *     GEAR_SWITCH_TIME + CLUTCH_RELEASE_TIME = 0.13 s of dead time, so the box needs the crank to
 *     fall a long way before it goes back down.
 */
const SHIFT_PEDAL_LIGHT = 0.25;         // |pedal| at/below which he is not asking for acceleration
const SHIFT_PEDAL_POWER = 0.75;         // |pedal| at/above which he is asking for everything
const SHIFT_UP_LIGHT_RPM = 3200;        // rpm — 1 -> 2 when he is not asking (the short shift)
const SHIFT_UP_POWER_RPM = 7150;        // rpm — 1 -> 2 when he is (just under the 7,600 limiter)
const SHIFT_FLOOR_LIGHT_RPM = 1550;     // rpm — 2nd may land this low on a light foot
const SHIFT_FLOOR_POWER_RPM = 3000;     // rpm — ...and this low with his foot down
const SHIFT_KICK_HYST = 0.72;           // the 2 -> 1 threshold as a fraction of the 1 -> 2 one
/** The next gear must be able to keep the engine alive on the wheels alone: its turbine rpm at
 *  this road speed may not be under the idle. Without it a launch at part throttle shifted at
 *  3 mph — the crank was at 3,600 rpm on the CONVERTER FLASH while the truck had barely moved —
 *  which is the one thing a driver would never do ("the truck isn't even rolling yet"). */
const SHIFT_MIN_TURBINE_RPM = TRUCK.idleRPM;
/** 1st gear over 2nd: the rpm step one 1 <-> 2 change makes (1.82 on this Powerglide). */
const SHIFT_GEAR_STEP = TRUCK.gearRatios[0] / TRUCK.gearRatios[1];
/** mShiftUpRPM values the schedule writes (below every rpm = shift allowed, above = blocked). */
const UP_ALLOW_RPM = -1;
const UP_BLOCK_RPM = 1e6;
/** The box's own up shift point, kept for neutral / reverse (nothing to shift up into either way). */
const SHIFT_UP_RPM = 5400;
/** mShiftDownRPM values the schedule above writes (above/below every possible engine rpm). */
const DOWN_ALLOW_RPM = 1e6;
const DOWN_BLOCK_RPM = -1;
const LIMITER_CUT_TIME = 0.10;          // s of fuel cut at the limiter (~5 Hz bounce)
const LIMITER_HYSTERESIS = 40;          // rpm below mMaxRPM the limiter re-arms at
/**
 * A HELD SPIN sits in the powerband instead of sawing the fuel cut.
 *
 * The 0.10 s cut is right when the crank is unloaded: a neutral free-rev, and the top of
 * 2nd, where the cut drops only the crank and it bounces off 7600. It is wrong in a donut.
 * There the converter is still absorbing engine torque when the cut fires, so 0.10 s of
 * zero fuel dumps the crank 2000-3000 rpm (the wheels fall with it, the yaw goes with the
 * wheels). Measured on the current truck the cut often never arms at all, because the box
 * has already banged 2nd and the crank lives at 4000-6800 — under the 7220 rpm power peak.
 *
 * `spinShape` (full lock, full throttle, under ~31 mph, in gear) does three things, and a
 * straight launch does none of them (the wheel is centred):
 *   1. ease the fuel from 6800 rpm up so the crank holds against the shear near the power
 *      peak, with a short cut that re-arms at 7100 if it still kisses 7600 — never a 0.10 s
 *      dump, and never full torque parked on the clamp;
 *   2. refuse the 1→2 bang, so the spin stays in the gear that multiplies torque;
 *   3. kick back to 1st if the bang already happened before the lock ramped in.
 */
const SPIN_SOFT_LO = 6800;              // rpm — start easing fuel (power peak is 7220)
const SPIN_SOFT_FLOOR = 0.12;           // throttle fraction left at the top of the soft band
const SPIN_REARM_RPM = 7100;            // a spin's backstop cut releases here, not after 0.10 s
const SPIN_SHAPE_MPS = 14;              // m/s (~31 mph) — above this it is not a donut
const SPIN_KICK_RPM = 6500;             // in 2nd, below this the spin takes 1st back
const CLUTCH_STRENGTH = 55;             // N m per rad/s of clutch slip at full engagement
// Both are SHORTER since the 1500 N·m tune: a shift is dead time in the middle of the 0-28 and
// 0-45 runs (the 1->2 change happens at ~24-25 mph, right inside the 0-28 window), and 0.14 s of
// zero torque plus a 0.10 s clutch ramp was a tenth of the whole run. 0.07 + 0.06 leaves the
// engine free for 0.07 s; at the 0.90 kg m² crank's 14 300 rpm/s that is ~1000 rpm of run-away
// from the 5400 rpm shift point, still under the limiter (measured: one limiter sample in a 5 s
// launch, same as before the change; 0-45 3.91 -> 3.54 s, 0-28 2.04 -> 1.99 s).
const GEAR_SWITCH_TIME = 0.07;          // s with zero clutch torque on a shift (was 0.14, 0.26 before)
const CLUTCH_RELEASE_TIME = 0.06;       // s for the clutch to come back in after a shift (was 0.10, 0.18 before)
/**
 * Normalized torque curve: [rpm, fraction of mMaxRPM -> torque fraction of mMaxTorque].
 *
 * BLOWN 540, NOT A TURBO MOTOR. The old curve was 0.90 at 900 rpm and did not reach 1.00 until
 * 2200 (0.86 at zero), i.e. a 29 % hole under the powerband; a roots-blown big block makes its
 * torque almost flat from just off idle. Now: 0.945 at the 1200 rpm idle, 0.95 by 1820 rpm (0.26
 * of maxRPM), 1.00 flat from 2800 to 6000, then 0.95 at 7000, 0.89 at 7500 and 0.86 at the 7600
 * limiter so the redline is still a soft ceiling. X is rpm / mMaxRPM — Jolt clamps anything past
 * the end of the curve, and the numbers are rpm here only because the loop divides by maxRPM.
 *
 * THE TOP END IS WHERE THIS CURVE CHANGED: it used to fall to 0.90 at 5200 and 0.80 at the 7000
 * limiter, which capped the engine at 1,179 hp however much torque it made. A 540ci blown methanol
 * Monster Jam engine is ~1,500 hp, and hp = lb-ft x rpm / 5252 says 1,500 hp at 7,000 rpm needs
 * 1,121 lb-ft THERE — 0.95 of the 1,180 lb-ft peak. With 1600 N·m (1,180 lb-ft) and this curve:
 *   rpm    1200  1700  2200  2700  3200  3700  4200  4700  5200  5700  6200  6700  7200  7500  7600
 *   lb-ft  1115  1120  1135  1173  1180  1180  1180  1180  1180  1180  1168  1139  1093  1050  1015
 *   hp      255   363   475   603   719   831   944  1056  1168  1281  1379  1453  1498  1500  1469
 * i.e. 1,494 hp at 7,000 and 1,500 hp at 7,500 — a flat 1,500 hp plateau from 7,000 to the 7,600
 * limiter, and 1,348 hp at 6,000. The curve reaches the limiter at 0.86 rather than 0.80 so the
 * limiter still bites (the fuel cut, not a torque cliff, is the ceiling).
 */
const TORQUE_CURVE: [number, number][] = [
  [0, 0.90], [1200, 0.945], [1820, 0.95], [2100, 0.955], [2800, 1.00], [6000, 1.00],
  [7000, 0.95], [7500, 0.89], [7600, 0.86],
];

/**
 * Torque fraction of mMaxTorque at an rpm — the SAME curve Jolt's VehicleEngine reads
 * (`mNormalizedTorque` is evaluated at rpm/mMaxRPM), so the crank's ODE and the engine agree.
 * Piecewise linear over TORQUE_CURVE's 8 points: O(1), no allocation.
 */
function torqueFraction(rpm: number): number {
  const c = TORQUE_CURVE;
  if (rpm <= c[0][0]) return c[0][1];
  for (let i = 1; i < c.length; i++) {
    if (rpm <= c[i][0]) {
      const r0 = c[i - 1][0], v0 = c[i - 1][1], r1 = c[i][0], v1 = c[i][1];
      return v0 + (v1 - v0) * ((rpm - r0) / (r1 - r0));
    }
  }
  return c[c.length - 1][1];
}

/**
 * N m per (rad/s)^2 — the pump's capacity, DERIVED from the flash stall (see above):
 * T_p(SR 0) = C0 w^2 = the engine's own torque at the stall rpm. With the 1600 N·m tune and the
 * blown-540 curve (1.00 through 2800-6000, so still 1.00 at the 3400 rpm stall) that is
 * 1600 / (355.9 rad/s)^2 = 0.01263 — it self-derives, no new constant to remember.
 */
const CONVERTER_CAPACITY = (() => {
  const w = CONVERTER_STALL_RPM * Math.PI / 30;
  return (TRUCK.fMaxTorque * torqueFraction(CONVERTER_STALL_RPM)) / (w * w);
})();

// ----------------------------------------------------------------- tuning ----
//
// LIVE TUNING CONTRACT. A tuning UI keeps a TruckTuning, pushes it into the running truck with
// `truck.applyTuning(t)` and reads it back with `truck.getTuning()`. Ranges come from
// `tuningLimits()`, anything a slider hands over is clamped by `sanitizeTuning()` (NaN and
// missing fields included), and DEFAULT_TUNING is exactly the truck this file has always built.
//
// Every field is live — none of them needs the body, the constraint or the wheels rebuilt.
// Measured on this exact Jolt build in a headless probe (VehicleConstraint already created):
//   spring rate   1.09 -> 1.60 Hz      frame 1.416 -> 1.680 m above ground
//   preload       +0.12 m              frame 1.416 -> 1.537 m
//   travel        0.82 -> 0.52 m       frame 1.416 -> 1.115 m
//   tire radius   +2.4 % (14 psi)      frame 1.416 -> 1.437 m
//   grip curve    peak x 0.10          4 s launch 32.0 -> 18.2 mph (wheels spin up)
//   anti-roll     6200 -> 0            one-wheel 0.5 m step articulation 0.824 -> 0.846 m
//   mMaxTorque    1650 -> 3300 N·m     4 s launch 32.0 -> 46.8 mph
//   final drive   18.65 -> 9.0         4 s launch 32.1 mph in 2nd -> 27.4 mph in 1st
//   mass          x1.25 / x0.80        invMass 1.837e-4 -> 1.470e-4 / 2.297e-4, 4 s launch
//                                      28.7 / 35.3 mph, ride height unchanged (Jolt derives the
//                                      spring rate from the local effective mass)
//   CG offset     -0.14 -> +0.10       full-lock corner roll 6.97 -> 9.81 deg

// ------------------------------------------------- DIFFERENTIALS (per axle) ----
//
// WHAT THE REAL TRUCK RUNS. Two axles, two diffs, and they are NOT the same unit: "many monster
// trucks will have the front be an unlocked axle and the back be locked". The REAR is a SPOOL —
// the two rear hubs are bolted to one shaft and turn at the same speed whatever the dirt under
// either tyre is doing, which is why a monster truck drives off with a rear tyre in the air and
// why the throttle carries a donut round. The FRONT is an OPEN (unlocked) diff — the two front
// wheels are free to turn at different speeds, so in a tight turn the inside front rolls at the
// radius it is actually travelling while the outside front rolls the long way round. That is the
// mechanism a power-pivot needs: a locked front axle DRAGS both fronts at one speed, so one of
// them has to scrub sideways and the axle fights the rotation. Until now this file ran BOTH ends
// at mLimitedSlipRatio 1.3, which Jolt treats as a spool past a 30 % speed difference (see
// below) — so the game had a locked front axle and the donuts were as bad as the owner said.
//
// WHAT JOLT CAN EXPRESS. VehicleDifferentialSettings::CalculateTorqueRatio (1.1.x source) starts
// from the fixed split (1 - mLeftRightSplit) / mLeftRightSplit and, if mLimitedSlipRatio < FLT_MAX,
// computes
//     alpha = min((omega_max / omega_min - 1) / (mLimitedSlipRatio - 1), 1)
// and hands the SLOWER wheel base*(1-alpha) + alpha and the FASTER wheel base*(1-alpha). So:
//   - mLimitedSlipRatio = FLT_MAX -> the whole branch is skipped: a fixed 50/50 torque split at
//     ANY wheel speed difference. That IS Jolt's OPEN differential (its own header says "set to
//     FLT_MAX for an open differential"), and it is the front axle's setting now.
//   - mLimitedSlipRatio just over 1 -> alpha = 1 as soon as the two hubs differ by that fraction:
//     ALL of the axle's torque goes to the slower wheel and none to the faster one. That is as
//     close to a SPOOL as Jolt gets (it is a torque transfer, not a rigid shaft, so the pair is
//     not kinematically bolted — but the airborne wheel is the FAST one, so it gets nothing and
//     the torque goes to the tyre that is on the dirt). This is the rear axle's setting.
//   - in between = a real LIMITED SLIP: locked up to that speed ratio, letting go past it.
// 1.0 EXACTLY IS NOT A SETTING: (mLimitedSlipRatio - 1) is the divisor, so at exactly 1.0 a pair
// of turning hubs divides 0/0 -> alpha = NaN -> both torque fractions NaN, and Jolt's own
// JPH_ASSERT requires the value to be > 1. The spool setting is therefore FLOORED at
// DIFF_SPOOL_RATIO, and nothing in the tuning can write a value below it.
//
// THE MEASUREMENT (Allegiant, 120 Hz, headless, `__MJ.truck.applyTuning` + `stepSim`, hub omega in
// rad/s) that put the numbers where they are: [see docs/AXLE-DIFF-MEASURED.md for the tables].
const JOLT_FLT_MAX = 3.4028234663852886e38;
/** Tuning value: the axle's diff is OPEN — the two hubs are free to differ (Jolt: FLT_MAX). */
export const DIFF_OPEN = 0;
/** Tuning value: the axle's diff is LOCKED — a spool (Jolt: alpha = 1 at DIFF_SPOOL_RATIO). */
export const DIFF_LOCKED = 1;
/** Tuning value: a LIMITED SLIP at diff*LsdRatio (Jolt: alpha = 1 at that speed ratio). */
export const DIFF_LSD = 2;
/**
 * THE SPOOL SETTING, in Jolt's own unit (max/min hub speed ratio): past a 5 % difference the whole
 * axle's torque goes to the slower wheel. Floored here, never 1.0 — see the division by zero
 * above. A smaller number is not "more locked" in Jolt, it is only a smaller speed deadband.
 */
export const DIFF_SPOOL_RATIO = 1.05;
/** The LIMITED SLIP RATIO slider's range, Jolt's unit (1.05 = a spool, 8 = barely a diff). */
export const DIFF_LSD_MIN = 1.05;
export const DIFF_LSD_MAX = 8;

/**
 * The number to write into one Jolt VehicleDifferentialSettings.mLimitedSlipRatio, from the
 * tuning's (mode, ratio) pair. One reader for the build and for applyTuning(), so a live tuning
 * change and the truck that is built can never disagree about what "locked" means.
 */
export function diffLimitedSlipRatio(mode: number, lsdRatio: number): number {
  const m = Number.isFinite(mode) ? Math.round(mode) : DIFF_OPEN;
  if (m === DIFF_LOCKED) return DIFF_SPOOL_RATIO;      // spool: full transfer past 5 %
  if (m !== DIFF_LSD) return JOLT_FLT_MAX;             // 0 (and anything unknown) = open
  const r = Number.isFinite(lsdRatio) ? lsdRatio : 1.6;
  // Never below the spool floor (the (LSR - 1) divisor) and never past the slider's own top end
  // (DIFF_LSD_MAX), so the panel and this clamp cannot disagree about where an open diff starts.
  return Math.max(DIFF_SPOOL_RATIO, Math.min(DIFF_LSD_MAX, r));
}

/**
 * THE CENTRE DIFFERENTIAL (the transfer case / drop box), in Jolt's own
 * mDifferentialLimitedSlipRatio unit: the ratio between the two AXLES' average hub speeds past
 * which the whole engine torque goes to the SLOWER axle. 0 or less = no bias at all (written as
 * Jolt's FLT_MAX, which skips the branch: a fixed 50/50 split to both axles whatever they are
 * doing — the closest Jolt gets to a spooled drop box), anything else = that ratio, floored at
 * DIFF_SPOOL_RATIO for the same division-by-zero reason as the axles.
 */
export function centreLimitedSlipRatio(ratio: number): number {
  const r = Number.isFinite(ratio) ? ratio : 1.4;
  if (r <= 0) return JOLT_FLT_MAX;
  return Math.max(DIFF_SPOOL_RATIO, Math.min(DIFF_LSD_MAX, r));
}

/**
 * PER-TRUCK DRIVELINE OVERRIDES — the hook for a truck that does NOT run the stock front-open /
 * rear-locked driveline (e.g. one the owner tells us runs SPOOLS front and rear: `{ front:
 * DIFF_LOCKED, rear: DIFF_LOCKED }`, or an LSD on the rear: `{ front: DIFF_OPEN, rear: DIFF_LSD }`).
 *
 * WHY A CODE TABLE AND NOT A CATALOG FIELD. The truck defs (`public/assets/models/trucks/
 * trucks.json` — checked, 53 rows, keys: id, name, driver, rank, family, body, skin, skinId,
 * skinMapUrl, skinsByMaterial, enginePlacement, lengthM, tris, bytes, year, note) carry NO
 * driveline field, and `src/trucks.ts` `toDef()` whitelists what it
 * copies, so a catalog row could not reach the physics even if one had it. The engine layout got
 * its catalog field (`enginePlacement`) and this is the same kind of fact, so when the catalog
 * grows a `driveline` field this table becomes its fallback — for now the table IS the data.
 *
 * DEFAULT (the whole roster): FRONT OPEN, REAR LOCKED — every truck in the 25-truck roster is the
 * same FELD-style monster truck driveline and the owner's own description of it. An entry here is
 * read at BUILD time from the truck the garage is wearing (`getSelectedTruckId()`), and only when
 * the id is in the table: no entry means the tuning's own diffFrontMode/diffRearMode stand, which
 * is what a probe or the panel just wrote. `applyTuning()` can still move either axle live on any
 * truck — this is the default, not a lock.
 */
export const DRIVELINE_OVERRIDES: Record<string, { front: number; rear: number }> = {
  // (empty: no truck in the roster is documented as running anything but 0 front / 1 rear)
};

/** The driveline the given truck id runs, or null when it runs the stock 0 / 1 (see above). */
export function drivelineOf(truckId: string | null | undefined): { front: number; rear: number } | null {
  if (!truckId) return null;
  const o = DRIVELINE_OVERRIDES[truckId];
  if (!o) return null;
  return {
    front: Number.isFinite(o.front) ? Math.max(DIFF_OPEN, Math.min(DIFF_LSD, Math.round(o.front))) : DIFF_OPEN,
    rear: Number.isFinite(o.rear) ? Math.max(DIFF_OPEN, Math.min(DIFF_LSD, Math.round(o.rear))) : DIFF_LOCKED,
  };
}

export interface TruckTuning {
  /**
   * SPRING RATE AT RIDE, kN/m — the effective wheel rate the gas spring gives at the ride point.
   * This is the knob a real shock tuner quotes (lb/in in the trade), and on a coil-less truck it
   * is set by the GAS VOLUME: k_ride = n W / (S (k_vol - r)), so a lower number is a bigger gas
   * volume ("adding oil", Fox) and a more linear spring. 27.0 kN/m front / 22.5 kN/m rear is the
   * researched shock at the published corner load and stroke.
   */
  springRateFront: number;
  springRateRear: number;
  /** Damping RATIOS (of critical, on the sprung corner): the base and the two real valvings. */
  damping: number;
  compressionDamping: number;
  reboundDamping: number;
  /** Sway bar TORSIONAL stiffness, kN·m/rad (K_diff = K_roll / track²). 88.6 / 70.9 = stock. */
  antiRollFront: number;
  antiRollRear: number;
  /** m of ride height asked for: a trim on the nitrogen charge, -0.13..+0.17 (the PUB band). */
  rideHeight: number;
  /** m of usable travel on the REAR axle; the front is 25/30 of it. 0.762 = 30 in. */
  travel: number;
  tirePressureFront: number;
  tirePressureRear: number;
  engineTorqueScale: number;
  finalDrive: number;
  /**
   * THE AXLE'S OWN DIFFERENTIAL, as the truck is built: 0 = OPEN (unlocked — the two hubs are free
   * to turn at different speeds and the axle always splits its torque 50/50, which is Jolt's
   * mLimitedSlipRatio = FLT_MAX), 1 = LOCKED (a SPOOL — past a 5 % speed difference every bit of
   * the axle's torque goes to the slower wheel, which is as locked as Jolt's model gets), 2 =
   * LIMITED SLIP at the ratio below. A real Monster Jam truck is 0 FRONT / 1 REAR: the front axle
   * is unlocked so the inside front can roll slower than the outside one in a donut, the rear is a
   * spool so the throttle carries the truck round. Read the DIFFERENTIALS block for what each one
   * is inside Jolt and for the measurement that put them there.
   */
  diffFrontMode: number;
  diffRearMode: number;
  /**
   * The LIMITED SLIP RATIO, in Jolt's own unit — the max/min hub speed ratio at which the axle is
   * fully locked (alpha = 1, all of its torque to the slower wheel). Only read when that axle's
   * mode is 2; a clutch-pack / Torsen LSD is 1.6-3.0 here (2.0 = locked while the two hubs are
   * within 2:1 of each other). 1.05 is the floor and behaves as a spool (DIFF_SPOOL_RATIO); 1.0 is
   * refused because Jolt divides by (mLimitedSlipRatio - 1).
   */
  diffFrontLsdRatio: number;
  diffRearLsdRatio: number;
  /**
   * THE CENTRE DIFFERENTIAL — the transfer case — in Jolt's own unit
   * (mDifferentialLimitedSlipRatio): the ratio between the two AXLES' average hub speeds past which
   * the whole engine torque goes to the SLOWER axle. **0 = no bias at all** (Jolt FLT_MAX: a fixed
   * 50/50 split to both axles at any speed, the closest thing Jolt has to a spooled drop box, and
   * what docs/AXLE-DIFF-RESEARCH.md recommends). MEASURED at 0: the donut gets WORSE, not better —
   * yaw p50 1.54 -> 1.27 rad/s, turns 2.58 -> 2.08, peak roll 7.3 -> 19.9 deg with a 36.8 deg run,
   * because in this truck's power donut the FRONT pair's average hub speed is the higher one (one
   * front is lit), so the stock bias feeds the REAR — the axle that is driving. Stock stays 1.40.
   */
  diffCentreLsdRatio: number;
  cgOffset: number;
  /**
   * LONGITUDINAL CG THE ENGINE LAYOUT ADDS, m — NOT a slider and not player-visible: it is written
   * at build time from the truck's own `enginePlacement` (0 for a mid engine, +0.1731 for a
   * front one, see the FRONT-ENGINE WEIGHT SPLIT block). Everything that splits the static weight
   * reads `cgZ + cgBiasZ` through effectiveCgZ(), so the springs, the charges, the critical
   * damping and the reported corner loads all follow the layout the way they follow the slider.
   */
  cgBiasZ?: number;
  /**
   * LONGITUDINAL CG, m in body space (+ = forward, - = toward the tail). This is what splits the
   * static weight between the axles: front share = 0.5 + cgZ / wheelbase. It is the mid-engine
   * key — the blown 540 sits at 68 % of the wheelbase, so the stock truck is 47.7 / 52.3.
   */
  cgZ: number;
  /**
   * 4-LINK LINK ANGLE, degrees in side view: how steeply the bars rise from the axle to the frame
   * cradle. This is the anti-squat / anti-dive lever and it is the one a team actually turns —
   * FELD's Grave Digger walk-round: "You've got little bolts right here that you can change the
   * top and bottom four link where you can raise and lower the pinion on the rear end to give a
   * better traction / less traction." See the LINK_ANTISQUAT block for the model and the numbers.
   */
  linkAngleFront: number;
  linkAngleRear: number;
  /**
   * TYRE GRIP ON THIS SURFACE — the tyre/dirt friction coefficient the tyres are scaled to, 1.00 =
   * the stock loose dry dirt (μ 1.05 longitudinal / 0.90 lateral on the ground). 0.6 = wet clay /
   * slick, 1.25 = hard packed dirt. See the TYRE GRIP block for what the two axes are worth.
   */
  surfaceGrip: number;
  massScale: number;
  // ---- the shocks themselves: the four adjusters a real bypass shock has ---------------------
  /** Nitrogen charge, psi at full extension. 336 = stock; the PUBLISHED band is 250–450. */
  gasChargeFront: number;
  gasChargeRear: number;
  /** Per-corner ride-height trim, m — a charge offset on that ONE corner (corner weighting). */
  rideTrimFL: number;
  rideTrimFR: number;
  rideTrimBL: number;
  rideTrimBR: number;
  /** Bypass tube clickers: 0–24 clicks (4 clicks x 6 turns) — 0.60x–1.56x, 10 = nominal. */
  bypassCompShort: number;   // the SHORT compression tube — the ride zone, 0–65 % of travel
  bypassCompLong: number;    // the LONG compression tube — the transition, 65–85 %
  bypassRebound: number;     // the rebound tube (all of the rebound side; the end zones scale with it)
  /** Compression clicker, 0–20 positions (King) — scales the piston valving in EVERY zone. */
  compClicker: number;
  /** Rebound clicker, 0–25 % (King: "as much as 25 %") — scales the rebound force. */
  reboundClicker: number;
  /** Where the bypass tubes stop: % of travel the short tube reaches, and the long one. */
  zone1EndPct: number;
  zone2EndPct: number;
  /** % of travel at each END that has no bypass open (top-out and bottom-out end zones). */
  zoneTopPct: number;
  /** The damping multiplier in each zone, relative to the ride zone (1.78 / 4.00 / 4.00). */
  zoneTransMult: number;
  zoneBumpMult: number;
  zoneTopMult: number;
  /** Hydraulic bump stop: where it ENGAGES, % of travel, and what it is worth at full bump. */
  bumpEngageFrontPct: number;
  bumpEngageRearPct: number;
  bumpForceFrontKn: number;
  bumpForceRearKn: number;
}

/**
 * Stock truck — the numbers createTruck has always used, so `applyTuning(DEFAULT_TUNING)`
 * (or no tuning at all) leaves the handling exactly as it was.
 *
 * `cgOffset` measures against the RIDE-BOX compound's own centre of mass (y +0.158 in body space),
 * not against the shell-inclusive collider: the body ends up with COM = RIDE_COM + (0, cgOffset, 0),
 * so the number means the same thing it always did and the shell hull cannot drag it up.
 * Verified live on this build: cgOffset -0.20 -> body.GetCenterOfMassPosition().y - body pos = -0.042,
 * cgOffset -0.30 -> -0.142 (exactly 0.100 m per 0.100 m asked for; nothing is clamped).
 *
 * -0.28 is the anti-flip setting. Measured on the flat 27 mph skidpad: CG 1.362 -> 1.282 m above the
 * dirt, static rollover threshold (track/2)/CG 0.998 -> 1.060 g, peak roll 4.68 -> 3.69 deg, and the
 * roll moment drops 8 %. It is deliberately inside the -0.30 slider limit so the panel can still
 * take the last 2 cm. A HORIZONTAL move does not change it: the mid-engine kit moved every
 * component within the same frame band, so the CG height (1.271 m above the dirt, measured) and
 * this key are unchanged by it.
 *
 * `damping`, `compressionDamping` and `reboundDamping`: the truck runs coil-less nitrogen shocks
 * with separate compression and rebound tubes, so the valving is two numbers. `damping` is kept as
 * the base (the average of the two, 0.34 here, and the value an old saved tuning that only knows
 * about `damping` seeds both sides with) — see sanitizeTuning.
 *
 * THE SPRING RATES AND CHARGES ARE THE MID-ENGINE TRUCK'S. The stock truck is 47.7 % front /
 * 52.3 % rear (see the inventory above the axleShareFront() block), so the front corner holds
 * 12.74 kN instead of 13.35 and the rear 13.96 kN. The research's own rule for a split
 * ("scale every force and rate on that axle by the actual corner load — k_ride is linear in it")
 * then gives, at the same 1.5x gas volume and the same 25/30 in strokes:
 *    rate  front 27.005 x 12736.8/13350 = 25.79 -> 25.8 kN/m ; rear 22.504 x 13963.2/13350 = 23.56 -> 23.6
 *    charge front 335.8 x 12736.8/13350 = 320.4 -> 320 psi ; rear 335.8 x 13963.2/13350 = 351.2 -> 351
 * The shock HARDWARE is the same shock as before (same shafts, same 1.5x gas volume): the rate
 * follows the load because on a coil-less truck the rate IS the gas volume and the corner load.
 * The ride frequencies follow: 0.8616 Hz front / 0.7711 Hz rear on the sprung corners (880.4 /
 * 1005.4 kg) against 0.8517 / 0.7775 on the 50/50 942.75 kg corner — the 418 kg of tyre and axle
 * per corner does not shrink with the load, so the split widens the two ends by ~1 %.
 */
export const DEFAULT_TUNING: TruckTuning = {
  springRateFront: 25.8,                         // kN/m at ride — 27.005 x the 0.954 front load share
  springRateRear: 23.6,                          // kN/m — 22.504 x the 1.046 rear load share
  damping: TRUCK.suspDampingRatio,               // 0.45 (the mean of the two below)
  compressionDamping: TRUCK.suspCompressionDamping, // 0.35 -> c_low 3,537 N s/m
  reboundDamping: TRUCK.suspReboundDamping,      // 0.55 -> c_low 5,556 N s/m (1.57:1 bias)
  antiRollFront: +(TRUCK.antiRollFront * TRUCK.track * TRUCK.track / 1000).toFixed(1), // 88.6 kN m/rad
  antiRollRear: +(TRUCK.antiRollRear * TRUCK.track * TRUCK.track / 1000).toFixed(1),   // 70.9 kN m/rad
  rideHeight: 0,
  travel: SUSP_STROKE_REAR,                      // 0.762 m = 30 in on the rear (front = 25 in)
  tirePressureFront: 8,
  tirePressureRear: 8,
  engineTorqueScale: 1,
  finalDrive: TRUCK.diffRatio,                   // 21.82
  // THE DRIVELINE. The owner's ask was an UNLOCKED front axle and a LOCKED rear, and the rear spool
  // is what ships — but the front is a TIGHT LIMITED SLIP (1.10), not an open diff, because that is
  // what the two independent measurements say: docs/AXLE-DIFF-RESEARCH.md §1.2 has no Monster Jam
  // truck running an open front (Clark planetary axles are locked both ends, the ZF pair is
  // limited-slip both ends), and the A/B in docs/AXLE-DIFF-MEASURED.md puts a 10 s full-lock 4WS
  // power donut at yaw p50 1.97 / 3.15 turns / peak roll 5.7 deg on LSD 1.10, against 1.54 / 2.58 /
  // 7.3 deg on OPEN and 1.39 / 2.1 / 15.9 deg on no diff at all (both ends 1.3), with the open
  // front's front hubs splitting 6-70:1 (a one-wheel peel) against 1.09-1.12:1 here. DIFF_OPEN is
  // still one tuning value away (`applyTuning({diffFrontMode: 0})`) and is measured in that doc.
  diffFrontMode: DIFF_LSD,                       // tight limited-slip front axle
  diffRearMode: DIFF_LOCKED,                     // rear spool
  diffFrontLsdRatio: 1.10,                       // Jolt: alpha = 1 past a 10 % front hub difference
  diffRearLsdRatio: 1.60,                        // only read when the rear mode is 2
  diffCentreLsdRatio: 1.40,                      // stock: bias to the slower axle past 40 % (0 = 50/50)
  cgOffset: -0.28,                               // 1.271 m CG height, 1.06 g static rollover threshold
  cgZ: -0.07,                                    // 47.7 % front / 52.3 % rear (inventory: -0.066)
  cgBiasZ: 0,                                    // + 0.173 when the truck is a FRONT-engine one
  // 4-link bars: 0 deg = the 0 %-anti-squat model every air number in this repo was measured on.
  // The sim's own layout (axle centre 0.838 m up to the frame cradle at 1.393 m over the 1.524 m
  // half-wheelbase) implies 0.555 / 1.524 = 0.364 -> 20 deg, worth AS = tan(20) x L / h_cg = 87 %.
  // MEASURED on the Glendale flip ramps, 4 interleaved repeats per line over 5 lines, same page:
  //   bar angle 0 deg  -> mean air 1.800 s, 15/20 multi-second flights
  //   bar angle 20 deg -> mean air 1.505 s, 14/20
  //   bar angle 40 deg -> mean air 1.557 s, 14/20
  // i.e. the honest geometry TAKES LAUNCH PITCH AWAY (anti-squat is anti-nose-up by definition).
  // The bar angle is UNVERIFIED in the research and it is the team's own lever, so it ships at 0
  // (the verified air) and is dialable: see LINK_ANTISQUAT.
  linkAngleFront: 0,
  linkAngleRear: 0,
  // TYRE GRIP ON THE DIRT: the real coefficient, not a curve multiplier. 1.00 = loose dry dirt,
  // μ 1.05 longitudinal / 0.90 lateral on the ground (see the TYRE GRIP block for how the two
  // curves get there and where 1.05 / 0.90 come from).
  surfaceGrip: 1,
  massScale: 1,
  gasChargeFront: 320,                           // psi at full extension (PUB band 250-450)
  gasChargeRear: 351,
  rideTrimFL: 0, rideTrimFR: 0, rideTrimBL: 0, rideTrimBR: 0,
  bypassCompShort: 10,                           // the 24-click adjuster's nominal position (1.00x)
  bypassCompLong: 10,
  bypassRebound: 10,
  compClicker: 10,                               // 20 positions, 10 = nominal (1.00x)
  reboundClicker: 0,                             // 0-25 % of extra rebound (0 = the nominal 1.00x)
  zone1EndPct: 65,                               // ICON: the short compression tube to 65 % of travel
  zone2EndPct: 85,                               // ICON: the long tube to 85 %
  zoneTopPct: 15,                                // Fox: no bypass open in the last 15 % at either end
  zoneTransMult: 1.78,
  zoneBumpMult: 4.00,
  zoneTopMult: 4.00,
  bumpEngageFrontPct: 84,                        // Sway-A-Way 4 in stop on a 25 in stroke
  bumpEngageRearPct: 80,                         // 6 in stop on a 30 in stroke
  bumpForceFrontKn: 30,
  bumpForceRearKn: 30,
};

/** Slider contract for one tuning value. */
export interface TuningLimit {
  min: number;
  max: number;
  step: number;
  unit: string;
  label: string;
}

const TUNING_LIMITS: Record<keyof TruckTuning, TuningLimit> = {
  // Not a slider: the engine layout's CG bias (src/truck.ts FRONT-ENGINE WEIGHT SPLIT). It lives
  // in this table so sanitizeTuning() clamps it like every other number, and it is kept OUT of
  // tuning.ts's TUNING_GROUPS so no control is ever rendered for it.
  cgBiasZ: { min: -0.5, max: 0.5, step: 0.01, unit: 'm', label: 'Engine layout CG bias' },
  springRateFront: { min: 5, max: 60, step: 0.1, unit: 'kN/m', label: 'Spring rate at ride — front' },
  springRateRear: { min: 5, max: 60, step: 0.1, unit: 'kN/m', label: 'Spring rate at ride — rear' },
  damping: { min: 0.15, max: 0.9, step: 0.01, unit: 'ratio', label: 'Damping (base)' },
  compressionDamping: { min: 0.05, max: 0.9, step: 0.01, unit: 'ratio', label: 'Compression damping' },
  reboundDamping: { min: 0.05, max: 0.9, step: 0.01, unit: 'ratio', label: 'Rebound damping' },
  antiRollFront: { min: 0, max: 400, step: 0.1, unit: 'kN·m/rad', label: 'Sway bar — front' },
  antiRollRear: { min: 0, max: 300, step: 0.1, unit: 'kN·m/rad', label: 'Sway bar — rear' },
  rideHeight: { min: -0.13, max: 0.17, step: 0.005, unit: 'm', label: 'Ride height (charge trim)' },
  travel: { min: 0.45, max: 0.762, step: 0.002, unit: 'm', label: 'Rear travel (front = 25/30)' },
  tirePressureFront: { min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — front' },
  tirePressureRear: { min: 6, max: 14, step: 0.5, unit: 'psi', label: 'Tire pressure — rear' },
  engineTorqueScale: { min: 0.6, max: 1.4, step: 0.01, unit: 'x', label: 'Engine torque' },
  finalDrive: { min: 12, max: 24, step: 0.05, unit: ':1', label: 'Final drive' },
  // The two diff modes are sliders so a panel row can render them at all (0 / 1 / 2, step 1) —
  // the DIFFERENTIALS block says what each one is inside Jolt.
  diffFrontMode: { min: 0, max: 2, step: 1, unit: '', label: 'Differential — front (0 open / 1 spool / 2 LSD)' },
  diffRearMode: { min: 0, max: 2, step: 1, unit: '', label: 'Differential — rear (0 open / 1 spool / 2 LSD)' },
  diffFrontLsdRatio: { min: DIFF_LSD_MIN, max: DIFF_LSD_MAX, step: 0.05, unit: ':1', label: 'Limited-slip ratio — front' },
  diffRearLsdRatio: { min: DIFF_LSD_MIN, max: DIFF_LSD_MAX, step: 0.05, unit: ':1', label: 'Limited-slip ratio — rear' },
  diffCentreLsdRatio: { min: 0, max: DIFF_LSD_MAX, step: 0.05, unit: ':1', label: 'Centre diff ratio (0 = fixed 50/50)' },
  cgOffset: { min: -0.30, max: 0.10, step: 0.01, unit: 'm', label: 'CG offset' },
  cgZ: { min: -0.50, max: 0.50, step: 0.01, unit: 'm', label: 'CG fore / aft (- = rearward)' },
  linkAngleFront: { min: 0, max: 60, step: 0.5, unit: 'deg', label: '4-link angle (anti-dive) — front' },
  linkAngleRear: { min: 0, max: 60, step: 0.5, unit: 'deg', label: '4-link angle (anti-squat) — rear' },
  massScale: { min: 0.8, max: 1.25, step: 0.01, unit: 'x', label: 'Mass' },
  surfaceGrip: { min: 0.5, max: 1.3, step: 0.01, unit: 'μ', label: 'Tyre grip on dirt (surface)' },
  gasChargeFront: { min: 150, max: 500, step: 1, unit: 'psi', label: 'Nitrogen charge — front' },
  gasChargeRear: { min: 150, max: 500, step: 1, unit: 'psi', label: 'Nitrogen charge — rear' },
  rideTrimFL: { min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim FL' },
  rideTrimFR: { min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim FR' },
  rideTrimBL: { min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim BL' },
  rideTrimBR: { min: -0.05, max: 0.05, step: 0.005, unit: 'm', label: 'Corner trim BR' },
  bypassCompShort: { min: 0, max: 24, step: 1, unit: 'clicks', label: 'Bypass short tube (comp)' },
  bypassCompLong: { min: 0, max: 24, step: 1, unit: 'clicks', label: 'Bypass long tube (comp)' },
  bypassRebound: { min: 0, max: 24, step: 1, unit: 'clicks', label: 'Bypass rebound tube' },
  compClicker: { min: 0, max: 20, step: 1, unit: 'pos', label: 'Compression clicker' },
  reboundClicker: { min: 0, max: 25, step: 1, unit: '%', label: 'Rebound clicker' },
  zone1EndPct: { min: 30, max: 90, step: 1, unit: '%', label: 'Short tube ends at' },
  zone2EndPct: { min: 45, max: 98, step: 1, unit: '%', label: 'Long tube ends at' },
  zoneTopPct: { min: 5, max: 40, step: 1, unit: '%', label: 'End zones (top-out) span' },
  zoneTransMult: { min: 1, max: 3, step: 0.01, unit: 'x', label: 'Transition damping' },
  zoneBumpMult: { min: 1.5, max: 8, step: 0.01, unit: 'x', label: 'Bottom-out damping' },
  zoneTopMult: { min: 1, max: 8, step: 0.01, unit: 'x', label: 'Top-out damping' },
  bumpEngageFrontPct: { min: 60, max: 95, step: 1, unit: '%', label: 'Bump stop engages (front)' },
  bumpEngageRearPct: { min: 55, max: 95, step: 1, unit: '%', label: 'Bump stop engages (rear)' },
  bumpForceFrontKn: { min: 3, max: 80, step: 0.5, unit: 'kN', label: 'Bump stop force (front)' },
  bumpForceRearKn: { min: 3, max: 80, step: 0.5, unit: 'kN', label: 'Bump stop force (rear)' },
};

/** Min/max/step for every tuning value, plus the unit and a label a UI can print. Fresh copies,
 *  so a caller that mutates the table cannot corrupt the limits the truck enforces. */
export function tuningLimits(): Record<keyof TruckTuning, { min: number; max: number; step: number; unit: string; label: string }> {
  const out = {} as Record<keyof TruckTuning, { min: number; max: number; step: number; unit: string; label: string }>;
  for (const key of Object.keys(TUNING_LIMITS) as (keyof TruckTuning)[]) out[key] = { ...TUNING_LIMITS[key] };
  return out;
}

/**
 * Clamp a partial tuning to `tuningLimits()`, fill in what is missing from DEFAULT_TUNING and
 * drop anything that is not a finite number (NaN, null, undefined, strings).
 *
 * VALVING COMPATIBILITY. The shock valving is two numbers — `compressionDamping` and
 * `reboundDamping` — with `damping` kept as the base. A tuning saved before the split only
 * carries `damping`: both sides then take that value, so an old save loads with exactly the
 * damping it was saved with (a symmetric shock at that ratio). A tuning that carries the two
 * sides but no `damping` gets `damping` = their average, so code that still reads the single
 * number (the audio / HUD path, an old preset) keeps getting a sensible value.
 */
export function sanitizeTuning(t: Partial<TruckTuning>): TruckTuning {
  const out: TruckTuning = { ...DEFAULT_TUNING };
  if (!t || typeof t !== 'object') return out;
  const raw = t as Record<string, unknown>;
  const finite = (key: keyof TruckTuning): boolean => {
    const v = raw[key as string];
    return typeof v === 'number' && Number.isFinite(v as number);
  };
  const hasBase = finite('damping');
  for (const key of Object.keys(TUNING_LIMITS) as (keyof TruckTuning)[]) {
    const v = raw[key as string];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;   // keep the default
    const lim = TUNING_LIMITS[key];
    out[key] = v < lim.min ? lim.min : v > lim.max ? lim.max : v;
  }
  // legacy / base handling (see the doc comment)
  if (hasBase && !finite('compressionDamping')) out.compressionDamping = out.damping;
  if (hasBase && !finite('reboundDamping')) out.reboundDamping = out.damping;
  if (!hasBase && (finite('compressionDamping') || finite('reboundDamping'))) {
    out.damping = (out.compressionDamping + out.reboundDamping) * 0.5;
  }
  return out;
}

/**
 * Base tire grip curves, before tire pressure scales them. These are the numbers the truck has
 * always run on and must stay the source of truth: `writeFrictionCurve` rewrites the Jolt curves
 * from here every time, so repeated tuning never compounds onto itself.
 *
 * LONGITUDINAL (x = slip ratio |ωR - v| / |v|) — PEAK THEN FALL OFF, WHICH IT DID NOT DO BEFORE.
 * It used to be [0, 1.25] [0.06, 1.45] [0.15, 1.40] [0.50, 1.12] [1.20, 1.05]: peak at 6 % slip,
 * still 97 % of it at 15 %, and 72 % at the clamp the truck launches on (Jolt clamps at the last
 * point and a standing start has slip → ∞). Because Jolt combines tyre and dirt by SQRT,
 * 0.72 of the peak in CURVE units is 0.85 of it in μ — a wheel spinning at 300 % of road speed
 * still put 85 % of peak μ on the ground, so there was no such thing as losing traction.
 *
 * Measured on the old shape (`scratch/mj/curvetune/slip*.js`, 120 Hz, WOT from the pad): the
 * realized |longitudinal λ| / suspension λ sat at 1.02-1.05 = 97-100 % of peak μ for the WHOLE
 * launch, and 0-28 mph came out at 1.25-1.32 s against the 1.9-2.5 s a real 5.4 t monster truck
 * takes (0.58-0.71 g average against a 1.05 g peak — a real launch is a wheelspin-limited event,
 * this one was not). The ENGINE was not the problem: 0-28 at surfaceGrip 0.70 was 1.93 s and at
 * 1.30 it was 2.2-2.65 s, i.e. the launch tracks the TYRE, not the torque curve.
 *
 * ONE MORE THING THE OLD CURVE HID: Jolt evaluates this curve on the CONTACT PATCH velocity, and
 * while the truck wheelies the patch moves forward relative to the body (pitch rate x CG height),
 * which cancels most of the slip the wheel is spinning at. So the first ~0.3 s of every launch
 * rides the peak whatever the shape is — it is the FALL-OFF and the TAIL that decide the rest.
 * That is why the lever is the shape and not μ: the peak (6 % slip, 1.45) is still there, it is
 * just no longer where the launch lives.
 *
 * THE SHAPE NOW: peak at 12 % slip — a 66 in BKT on loose dry dirt peaks late — then it decays
 * like a real tyre past its peak: μ 0.755 at 0 slip, 1.05 at 12 %, 0.687 at 22 %, 0.617 at 40 %,
 * 0.578 at 80 %, 0.565 at 170 % — AND THEN THE DIG-IN TAIL, 0.84 from 300 % slip out (Jolt clamps
 * at the last point, so a wheel spinning at v = 0 reads the 0.84 plateau).
 *
 * WHY THE TAIL IS DEEP AND LATE — measured, not guessed (`scratch/mj/curvetune2/`, 120 Hz,
 * slipMap(): the launch recorded against the CONTACT-PATCH slip the curve is actually evaluated on,
 * μ read back as the wheel's own |longitudinal Λ| / |suspension Λ|):
 *   a moving launch rides slip 0.6-2.5 for 72 % of its wheel-samples (slip < 0.08 11 %,
 *   0.08-0.18 11 %, 0.18-0.31 3 %, 0.31-0.6 11 %, 0.6-1.2 28 %, > 1.2 37 %), so the PLATEAU IS THE
 *   LAUNCH FRICTION. Plateau μ at a 80 % breakpoint, 5 launches each, same page: 0.40 → 2.43 s,
 *   0.565 → 1.93 s, 0.65 → 1.59, 0.72 → 1.44, 0.78 → 1.47, 0.84 → 1.49-1.53. A 0.84 plateau at
 *   80 % slip CANNOT hold 0-28 in the 1.9-2.5 s window, and the shoulder is not the lever: at
 *   plateau 0.84, deepening the 22/40 % shoulder from μ 0.687/0.617 to 0.40/0.32 bought only
 *   1.53 → 1.62 s (the wheel runs through the dip and sits on the plateau).
 *   A STANDSTILL is different: v ≈ 0, the slip goes to infinity and the curve's LAST POINT is what
 *   the tyre reads. That is the only place the tail is used — so raising it costs nothing at the
 *   launch provided it starts past the slip a moving launch reaches: breakpoint 220 % → 0-28
 *   1.87 s, 260 % → 1.86 s, 300 % → 1.91 s (control, 0.565 plateau everywhere: 1.92-1.93 s).
 * MEASURED on the shipped curve (5 launches): 0-28 1.86-1.96 s (mean 1.91), 1→2 2.57-2.60 s,
 * part throttle 20/30/50/80 % 37.5/39.4/38.7/38.2 mph (flat past 30 % = the converter), front-droop
 * share over the first 2 s 0.57-0.68. Dead-stop grade: tan⁻¹(0.84) = 40.0° (was 29.4° at the 0.565
 * plateau; the pre-reshape curve's 0.894 tail was 41.8°). The two curves are one shape: this pass
 * only moved WHERE the tail starts and how deep it is, never the peak, the shoulder or the lateral
 * curve — and the last pass's warning stands: the arena's own ramp faces are 50° (measured on
 * Glendale A/B: 2.13 m in 3 m) and were never startable from a standstill at any of these tails.
 * WHAT THE TAIL BUYS (interleaved on one page against the 0.565 control): Glendale A45 multi-second
 * 15-16/20 → 18/20 (mean air 1.95 → 2.42 s, 300°+ runs 4-6 → 4-7), B70 1.41 → 1.71 s mean with
 * backflip credits 2/20 → 3/12 and 300°+ flights 3/20 → 5/12. NOT recovered: Allegiant's miniflip
 * is 1.59 s (the control measured 1.26-1.70 across three batches — that line is dominated by
 * run-to-run variance) against the 1.83-1.88 s the PRE-reshape curve gave it.
 * THE BUG THIS COST A SWEEP TO FIND: the AI lap on wmt-fargo-2026-racing is the acid test for
 * WHERE the tail starts, not how deep it is — at a 220 % breakpoint the AI's approach to the ramp
 * at s ≈ 80 m gains enough bite to be knocked 30 m back down the lane and it laps 23-31 s (one
 * heat never finished); at 260 %+ it laps 20.78-21.52 s clean, 0 respots, 2/2 checkpoints, all
 * five heats. Any future change here has to re-run that audit.
 * Lateral (x is in DEGREES — WheelWV feeds RadiansToDegrees(lateral slip angle) in): the old
 * 0.14/0.55/1.20 points were effectively radians, so the tire peaked at 0.14° and sat on a flat
 * 0.80 everywhere real, i.e. it understeered and then washed out. Peak 1.26 at 5°, still 1.12 at
 * 15°, 0.92 at 35°.
 *
 * THE SHAPE IS ALL THAT LIVES HERE. What these two curves are WORTH is set by DIRT_MU_LONG /
 * DIRT_MU_LAT (the μ the tyre actually gets on the dirt, stock 1.05 long / 0.90 lat) through
 * `surfaceFrictionScale()` — see the TYRE GRIP block below, which is also where the "μ 2.03 /
 * 1.764" that used to be quoted from this comment came from and why it is not the tyre's grip
 * (those were CURVE values from the era when the dirt body carried Jolt's default 0.20 friction).
 * The historical sweep that settled the shape: ×1.10 / ×1.30 / ×1.40 / ×1.50 of the old points, at
 * which the full-lock skidpad made 0.87 / 1.09 / 1.20 / 1.16 g and ×1.50 two-wheeled through it
 * (35° of roll against 4-6°), the ramp climb from a standstill gained 1.00 / 2.00 / 2.32 / 2.07 m
 * and the full-lock donut carried 10.6 / 17.2 / 15.8 / 20.8 mph — more grip hooks the truck up
 * and drives it round the circle instead of spinning on the spot, and ×1.40 was the peak of that
 * old sweep, flat through every rollover test.
 */
const FRICTION_LONGITUDINAL_ORIGINAL: [number, number][] = [
  [0.00, 0.75], [0.12, 1.45], [0.22, 0.62], [0.40, 0.50], [0.80, 0.44], [1.70, 0.42],
  [3.00, 0.928], [6.00, 0.928],
];
/**
 * LATERAL FRICTION vs slip angle (degrees) — the base curve (surfaceFrictionScale(surfaceGrip) and
 * gripScale(psi) decide what actually lands on the tyres). The 5 deg peak is the grip limit; the
 * 15/35/60 deg tail is what a sliding tyre still gives.
 *
 * THE TAIL FALLS OFF NOW — IT USED TO SIT AT 73 % OF THE PEAK ALL THE WAY OUT.
 * "if I spun around, say I was going really fast, jumped over a jump but my rear right tire hit
 * another obstacle, it would spin me around and then I wouldn't continue going forward like I was,
 * so the momentum completely stopped instead of actually continuing to go forward like it would in
 * real life." Measured on the Glendale A trench box (a corner clip at 30 mph, 120 Hz): the clip
 * itself spins the truck to 4-6 rad/s and the truck is then at 60-90 deg of SLIP, where the old
 * curve (flat 0.92/1.26 = 73 % of peak from 35 deg out, Jolt clamps at the last point) still gave
 * 0.45-0.63 g of sideways drag and scrubbed the remaining 18 mph to a stop in 1.2 s.
 *
 * A real tyre's force falls to ~40-55 % of its peak at 45-90 deg of slip, so the truck slides
 * instead of stopping. Peak and breakaway are UNTOUCHED (1.05 / 1.26 at 0 / 5 deg): every steady
 * cornering number — peak lateral g, the full-lock skidpad's roll, the slalom — lives on the 5-8
 * deg part of this curve and does not move. Only a tyre that is already past its peak and sliding
 * sideways is different:
 *   old tail  15 deg 1.12 (89 %), 35 deg 0.92 (73 %)  [flat from there]
 *   new tail  15 deg 1.02 (81 %), 35 deg 0.66 (52 %), 60 deg 0.55 (44 %)  [flat from there]
 */
const FRICTION_LATERAL_ORIGINAL: [number, number][] = [
  [0.0, 1.05], [5.0, 1.26], [15.0, 1.02], [35.0, 0.66], [60.0, 0.55],
];

/**
 * TYRE GRIP ON THE DIRT — the real friction coefficient, per axis, in μ.
 *
 * WHAT THE TRUCK ACTUALLY GETS (measured, probe scratch/mj/grip/gripfacts2.js, 120 Hz, flat lane,
 * WOT launch): the tyre's longitudinal impulse over its load impulse peaks at **μ 0.78** and the
 * lateral one at **μ 0.609**. That is the coefficient on the ground — the number a real truck's
 * traction would be quoted as. The old comment here claimed "μ 2.03 long / 1.764 lat (GRIP x 1.40)";
 * those were CURVE values from the era when the dirt body still carried Jolt's default 0.20 friction
 * (`trackTerrain.ts` now sets it to 1.0, which is why GRIP_SCALE came down to 0.42 in the first
 * place). The tyre has not delivered μ 2.0 at any point since; corrected here so the next pass does
 * not measure it again.
 *
 * HOW A CURVE VALUE BECOMES A μ: Jolt's default combine is sqrt(tyre curve x body friction)
 * (`VehicleConstraint`'s combined friction), and the dirt carries 1.0, so **μ on the ground =
 * sqrt(curve)** and the curve peak must be the SQUARE of the μ wanted. The two curves above stay
 * the SHAPE — breakaway at 6 % slip / 5 deg, the post-peak fall-off, the flat tail a standing start
 * launches on — and these two numbers decide what that shape is worth.
 *
 * THE REAL NUMBERS for a 1.68 m (66 in) monster-truck tyre on loose dry dirt — the surface the
 * tracks are (a 66x43x25 BKT at 8 psi in soft dirt, 5.4 t on four of them): the tyre digs in and
 * shears the soil, so it sits at or just past the soil's own shear limit, well under the 1.2-1.4 of
 * a tyre on asphalt.
 *   longitudinal peak μ ~1.0-1.1   (drive: the soil gives way under the tread)
 *   lateral      peak μ ~0.85-0.95  (the same soil at a 5-8 deg slip angle, a little less)
 * Stock is the middle of both bands: 1.05 longitudinal, 0.90 lateral.
 *
 * WHAT THAT REPLACED: GRIP_SCALE 0.42 with GRIP_LAT_SCALE 0.70 on the lateral curves only, i.e.
 * 0.609 / 0.370 AT THE CURVE = 0.78 / 0.61 on the ground. The truck was under-gripped against its
 * own surface by a third. Both axis targets are now the REAL numbers and the player-facing lever is
 * the `surfaceGrip` tuning key (0.50-1.30, stock 1.00 = loose dry dirt), which multiplies both.
 */
const DIRT_MU_LONG = 1.05;
const DIRT_MU_LAT = 0.90;
/** The friction the dirt collider itself carries (src/trackTerrain.ts: bcs.mFriction = 1.0). */
const DIRT_BODY_FRICTION = 1.0;
/** Tire pressure the two curves above were tuned at. */
const TIRE_REFERENCE_PSI = 8;

/**
 * The curve scale that puts `mu` (a tyre/dirt friction coefficient — the `surfaceGrip` tuning key,
 * 1.00 = the stock loose dry dirt) on the GROUND for one axis.
 *
 *   μ on the ground = mu x DIRT_MU_AXIS          (what the truck can pull in g)
 *   curve peak      = μ² / DIRT_BODY_FRICTION    (Jolt's sqrt combine, inverted)
 *
 * Applied to the y-values of the base curves only, so the breakaway points, the post-peak fall-off
 * and the standing-start tail all keep their shape at every setting.
 */
function surfaceFrictionScale(mu: number, longAxis: boolean): number {
  const want = Math.max(0.05, Number.isFinite(mu) ? mu : 1) * (longAxis ? DIRT_MU_LONG : DIRT_MU_LAT);
  const peak = longAxis ? FRICTION_LONGITUDINAL_ORIGINAL[1][1] : FRICTION_LATERAL_ORIGINAL[1][1];
  return (want * want) / (peak * DIRT_BODY_FRICTION);
}

/**
 * Grip multiplier for a tire pressure: 0.02 of peak grip per psi, so 6 psi bites and 14 psi
 * slides. The slope is the requested `1.10 - 0.02 * (psi - 8)`, divided by its own value at
 * 8 psi so the stock pressure stays exactly 1.0x — otherwise every tire would get a phantom
 * 10 % more grip at the default setting and the handling that was tuned on this truck would
 * be gone.
 */
function gripScale(psi: number): number {
  return (1.10 - 0.02 * (psi - TIRE_REFERENCE_PSI)) / 1.10;
}

/** Rolling radius for a tire pressure: 0.4 % of radius per psi about the 8 psi default. */
function tireRadius(psi: number): number {
  return TRUCK.wheelRadius * (1 + (psi - TIRE_REFERENCE_PSI) * 0.004);
}

/** Rewrite a Jolt LinearCurve from the base points, scaled. Clear() first: no accumulation. */
function writeFrictionCurve(curve: any, points: [number, number][], scale: number): void {
  curve.Clear();
  for (const [x, y] of points) curve.AddPoint(x, y * scale);
}

// ----------------------------------------------------- speed-sensitive steering ----
//
// A 30 deg (0.52 rad) full-lock angle on a 3.05 m wheelbase asks the front tires for a 5.3 m turn
// radius; at 45 mph that is 2.6 g of lateral demand against the 0.90 g the tyres can actually give,
// so they are 6x past their 5 deg lateral peak and the truck simply scrubs its sidewalls. Worse, the
// lock arriving at full rate is a step of lateral force, and the roll that follows overshoots.
//
// So the lock is trimmed with speed, the way a speed-sensitive steering rack does it: 100 % of the
// lock below STEER_FULL_LOCK_SPEED (the donut, the rocks, the garage and every low-speed manoeuvre
// live there and are unchanged), fading linearly to STEER_MIN_SCALE at STEER_FADE_SPEED.
// Jolt's WheeledVehicleController reads WheelSettingsWV::mMaxSteerAngle every step, so
// updateSuspension() writes it there, per wheel, from a base angle that setSteerMode() owns.
// Measured lock actually delivered (front axle, full steer input, steady): 29.79 deg at 10 and
// 21 mph, 28.91 at 28 mph, 27.46 at 32 mph, 26.32 at 35 mph, 24.01 at 42 mph.
const STEER_FULL_LOCK_SPEED = 11.2;   // m/s (25 mph) — full lock is untouched below this
const STEER_FADE_SPEED = 25.0;        // m/s (56 mph) — the scale reaches STEER_MIN_SCALE here
const STEER_MIN_SCALE = 0.65;         // lock multiplier at and above STEER_FADE_SPEED

/** Steering-lock multiplier for a road speed (see the block above). Exported for the probes. */
export function steerSpeedScale(speedMps: number): number {
  if (!(speedMps > STEER_FULL_LOCK_SPEED)) return 1;          // also covers NaN
  const t = Math.min(1, (speedMps - STEER_FULL_LOCK_SPEED) / (STEER_FADE_SPEED - STEER_FULL_LOCK_SPEED));
  return 1 - (1 - STEER_MIN_SCALE) * t;
}

// ---------------------------------------------------------- yaw stability ----
//
// THE ANTI-SPIN RULE: the truck may not rotate faster than its tyres can hold.
//
// "When I get down to a certain speed it's like my rear wheels just loose all traction and I rotate
// like crazy. It just feels a little bit unnatural." Measured on the flat lane (lift at N mph, steer
// 0.4-0.9 s then straight, 120 Hz): stable straight ahead, stable with the steering held — and then
// the yaw rate ACCELERATED with the wheels straight (0.43 -> 0.8 -> 1.15 -> 1.58 -> 2.07 rad/s)
// at 30 / 35 / 40 / 45 mph, body slip angle to 85 deg. The band is 30-45 mph and it is not a gear
// change: the same thing happens on the 3-speed box.
//
// WHY, in measured numbers: the yaw inertia about the vertical is only 6 800 kg m^2 (a 20 kN m
// torque about the body's up axis gives 2.94 rad/s^2), so 11 kN m of yaw moment is enough to spin
// the truck. With yaw rate r and body slip angle beta the rear axle's slip angle is beta + r*b/v
// and the front's beta - r*a/v (a = b = the 1.52 m half-wheelbase), so at r = 1.5 rad/s, beta = 23
// deg, v = 14 m/s the front is at 14 deg and the rear at 32 deg. BOTH are past the 5 deg friction
// peak, and the rear is deeper into the falling tail of the curve — plus a coast moves the load off
// it (0.2 g of engine braking = 4.5 kN off a 26.7 kN axle). Front and rear then make nearly the
// same side force, their moments about the CG cancel, and nothing damps the rotation: the truck
// spins. With the throttle ON the load transfer goes the other way and the same manoeuvre is
// stable — which is exactly the driver's report ("with the gas on the body is pretty neutral...
// the problem is when I slow down").
//
// The cure that keeps the rollover margin: DON'T MOVE THE GRIP, GOVERN THE ROTATION. The yaw rate
// the driver is asking for is the kinematic one, r = v tan(delta) / wheelbase, and it can never
// exceed what the tyres can hold, mu g / v. When the truck yaws faster than that the extra
// rotation is a slide, not a turn, and a torque about the body's up axis takes it back out.
//
// IT WAS 26 kN m PER RAD/S, CAPPED AT 45 kN m, AND THAT WAS A FAKE INVISIBLE HAND. Measured on the
// live truck: 30 mph straight line, a 2 rad/s yaw kick on the body, no steering. Time for the yaw
// rate to fall under 0.5 rad/s: 0.12 s. Heading change: 9 deg. Speed left after 2 s of coasting:
// 17.9 mph. With the assist OFF the same kick turns the truck 84 deg and it spins out at 3.9 mph.
// So the torque was cancelling an impact-induced spin in about a quarter of a second — the driver's
// report: "when the truck hits an obstacle and flips it around in the yaw direction it's just able
// to stop on a dime". Against 6 278 kg m^2 of yaw inertia the old gain is 4.1 rad/s^2 of correction,
// i.e. 0.24 s to erase a whole rad/s of yaw — a truck does not do that, its tyres do.
//
// IT IS 26 kN m PER RAD/S, CAPPED AT 45 kN m — THE ORIGINAL GAIN, RESTORED. It was cut to 9,000 /
// 16,000 on the theory that it was killing impact spins; the driver has since said the opposite
// ("I think the spinning was fine previously ... the main issue that I had was if I spun around
// say I was going really fast jumped over a jump but my rear right tire hit another obstacle it
// would spin me around and then I wouldn't continue going forward like I was"), so the gain goes
// back to what it was and the LOST TRANSLATION is chased separately (see the momentum block in
// applyTractionForces / the report).
//
// Measured at this gain, 30 mph straight line, a 2 rad/s yaw kick on the body, no steering: the
// yaw rate is back under 0.5 rad/s in 0.12 s, 9 deg of heading, 17.9 mph left after 2 s of
// coasting. With the assist OFF the same kick turns the truck 84 deg and it spins out at 3.9 mph.
// Against 6 305 kg m^2 of pitch / 6 597 of yaw inertia the gain is 4.1 rad/s^2 of correction. The
// assist is a TORQUE ONLY — it never touches the linear velocity (see the block that applies it):
// it cannot be what stops the truck going forwards.
//   - below 6 m/s (13 mph) there is no assist at all: donuts, pivots and the garage are untouched
//   - it fades in to full strength by 12 m/s (27 mph)
//   - it needs 2+ wheels on the ground and an upright body, so nothing acts in the air or on a flank
//   - it never adds or removes lateral force, so the skidpad's roll angle is unchanged
const YAW_STAB_K = 26000;        // N·m per rad/s of excess yaw rate
const YAW_STAB_MAX = 45000;      // N·m cap
const YAW_STAB_V0 = 6;           // m/s — no assist below this
const YAW_STAB_V1 = 12;          // m/s — full strength from here
/** Lateral μ the tyres can hold at the stock setting: μ 0.90 on the loose dirt (see TYRE GRIP). */
const YAW_STAB_MU = DIRT_MU_LAT;

// ------------------------------------------------ a held donut stays a pivot ----
//
// A full-lock full-throttle spin in 1st does not lack rpm. Measured on the flat patch
// (x -5, z -35, live press('w')+press('a'), 120 Hz): gear stays 1 and the crank sits
// at 7000-7300, but the truck lunges. Yaw spikes (3.3 rad/s at 6 mph) and then dies
// as speed runs out to 16-22 mph and body slip goes to ~90°. At 15 mph, 2 rad/s
// already wants ~1.4 g and the tyres do not have it, so speed and yaw fall together.
// The sustainable pocket is the tight one: ~6 mph, where 2 rad/s is inside the
// lateral grip. A damper that only trimmed yaw above 2.6 was measured to make the
// median worse — this one never removes yaw. It only bleeds the run-out and, once
// the truck is back in that pocket, adds yaw it is short of.
//
// Straight line is untouched (|right| must be past 0.65). Airborne is untouched
// (two wheels down). The tilt guard still owns a nose-up donut wheelie — but
// only the SLOW one. A pinned pedal is allowed to climb, and past ~12-15 mph
// the hold lets go so a real cyclone can roll onto its side and over.
const SPIN_PIVOT_V = 2.6;           // m/s (~5.8 mph) — the slow-donut pocket
const SPIN_PIVOT_DRAG_K = 160000;  // N per m/s over the pocket (1st still pushes ~40-50 kN on the sliding tail)
const SPIN_PIVOT_DRAG_MAX = 75000; // N — applied at the ground, so it does not leave a nose-up couple
const SPIN_PIVOT_YAW = 2.40;       // rad/s the hold aims at, only while speed is in the pocket and the body is not rolling
const SPIN_PIVOT_YAW_K = 100000;    // N·m per rad/s short of that aim — 24 kN·m settled a 0.68 pedal at 1.4 rad/s
const SPIN_PIVOT_YAW_MAX = 140000; // N·m — fills the pocket up to the aim without a speed leash
// A pinned donut past the release speed. Sliding μ on this dirt sits under the
// static tip threshold (~1.0 g), so the inside tyres never unload on their own.
// This roll moment is only that gap, about the forward axis, and it fades once
// the body has left upright so gravity finishes the roll. A moderate pedal
// never reaches this speed, and a centred wheel never enters applySpinPivot.
const SPIN_ROLL_V0 = 5.8;          // m/s (~13 mph)
const SPIN_ROLL_V1 = 7.2;          // m/s (~16 mph) — full roll moment
const SPIN_ROLL_TQ = 52000;        // N·m
const SPIN_ROLL_PEDAL = 0.88;      // pinned, not a held moderate donut
// A moderate pedal is dragged back into the pocket. A pinned pedal keeps only
// a fraction of that drag, so speed can climb instead of sitting at 6 mph
// forever — that pin is why a fast donut could not unload the inside tyres.
const SPIN_PIVOT_PEDAL_HOLD = 0.72; // full drag at or below this pedal
const SPIN_PIVOT_PEDAL_PIN = 0.96;  // pinned — drag down to SPIN_PIVOT_PIN_DRAG
const SPIN_PIVOT_PIN_DRAG = 0.10;   // fraction of the bleed left when the driver is flat out
const SPIN_PIVOT_RELEASE_LO = 5.4;  // m/s (~12 mph) — remaining drag starts to let go
const SPIN_PIVOT_RELEASE_HI = 6.7;  // m/s (~15 mph) — the hold is gone
const SPIN_PIVOT_ROLL_OFF = 0.30;   // rad of body roll — stop the yaw add once a roll is underway

// ------------------------------------------------------------- gas shocks ----
//
// The truck has NO COIL SPRINGS. Like a real monster truck it rides on EIGHT nitrogen-charged
// bypass shocks, two per corner: the gas charge IS the spring, and the valving is the damper.
// Jolt's WheelSettingsWV only offers a linear spring — `F = k * (maxLength + preload - length)`
// with one k and one damping coefficient — so the true character is produced by rewriting those
// numbers every physics step from the wheel's live travel and shaft speed (`updateSuspension`,
// called from drive(), which main.ts runs once per fixed physics step):
//
//   GAS SPRING   F(x) = P0 * A_c * (V0 / (V0 - A_c x))^n
//                x   = compression in from FULL EXTENSION (x = suspMax - length)
//                A_c = the SHAFT cross-section of BOTH shocks on the corner (2 x 2.761 in² =
//                      3.562e-3 m²) — "the truck's weight is actually supported by the diameter of
//                      the shock shafts ... the volume of the reservoir dictates the spring curve"
//                      (Garza, Overkill Racing). The old model pushed on a 4.5 in BORE (1.03e-2 m²),
//                      which implied 188 psi of charge — outside the 250-450 psi FELD publish.
//                V0  = gas volume at full extension = k_vol * A_c * stroke (k_vol 1.5)
//                P0  = charge pressure at full extension (336 psi stock, PUB band 250-450)
//                Fed to Jolt as the SECANT stiffness k = F(L) / (maxLength + preload - L), so the
//                force Jolt applies at the current length is exactly F(L). Because x is re-read
//                every step the spring Jolt solves is the gas curve, not a straight line:
//                8.25 kN at full droop, 13.36 at ride, 36.37 at full bump (2.72x), with a tangent
//                rate of 11.7 / 27.0 / 154.7 kN/m (front) — see suspensionModel().
//
//   THE RIDE RATE IS NOT A FREE PARAMETER. k_ride = n W / (S (k_vol - r)) — it depends only on the
//                corner load, the stroke, the gas-volume ratio and where in the stroke the truck
//                sits. That is why the panel's Hz knob is a GAS-VOLUME knob (like adding or
//                removing oil) and the ride-height knob is the CHARGE, exactly as Fox's own
//                instruction has it: "Add or subtract pressure to get the correct ride height."
//
//   DIGRESSIVE VALVING  a bypass shock has a knee: high damping at low shaft speed (body control),
//                then a much flatter force/velocity slope once the tube is bypassing. The knee is
//                King's 10 in/s = 0.254 m/s; the high-speed slope is 0.30 of the low-speed one.
//
//   POSITION SENSITIVE  the whole point of a multi-tube bypass shock, and the thing the old model
//                did not have at all. "Typically more bypass units are active close to ride
//                height, reducing damping for that area. As the shock is compressed or extended
//                from ride height, less units are active until you reach the end zones where none
//                are active" (Fox Bypass Shock Technical Manual). ICON's published extents give the
//                zone marks: compression tube 1 (short) "effective to 65 % of travel", tube 2
//                (long) "effective to 85 %" — so 1.00x in the ride zone, 1.78x in the transition,
//                and piston-valving-only (~4.0x) in the last 15 %. Rebound is the same story
//                mirrored: the top-out zone (the last 15 % into droop) has no bypass open, 4.0x.
//
//   ASYMMETRIC  compression and rebound are separate tubes on a real shock, so the coefficient
//                comes from `compressionDamping` while the wheel is going up and `reboundDamping`
//                while it is coming down — and the researched pair is 1.57:1 (0.35 / 0.55 of
//                critical). (The user-visible contract: `damping` stays as the base, both sides
//                default to it, and the two keys are the real valving — see sanitizeTuning.)

/** Shaft Ø of one shock: 1.875 in — two of them per corner is the researched gas area. */
const SHOCK_SHAFT_DIA = 0.047625;      // m (1.875 in)
/** Shocks per corner (FELD: "eight total shocks per truck", "two shocks per corner"). */
const SHOCKS_PER_CORNER = 2;
/** The area the nitrogen pushes on, per corner: 2 shaft cross-sections = 3.562e-3 m². */
const GAS_SHAFT_AREA = SHOCKS_PER_CORNER * Math.PI * 0.25 * SHOCK_SHAFT_DIA * SHOCK_SHAFT_DIA;
/** Nitrogen polytropic exponent during a fast compression (adiabatic-ish). */
const GAS_EXPONENT = 1.35;
/** Gas volume at full extension as a multiple of the swept volume (research: use 1.3-1.7). */
const GAS_KVOL_STOCK = 1.5;
/** A 50/50 corner load — 12,000 lb over four tires (13,349.7 N). The datum for everything below. */
const SUSP_STATIC_CORNER_LOAD = 13350; // N
/** The whole truck's static load, 4 x 13,350 = 53,400 N (5,443 kg x 9.81 = 53,396 N). */
const SUSP_TOTAL_LOAD = 4 * SUSP_STATIC_CORNER_LOAD;
/** Real corner mass (5443 / 4) and the unsprung part of it (tyre+wheel 293 PUB + half an axle 125). */
const SUSP_CORNER_MASS = 5443 / 4;     // 1360.75 kg
const SUSP_UNSPRUNG_MASS = 418;        // kg
/** What the springs and dampers actually have to hold and damp: the SPRUNG corner, 942.75 kg. */
const SUSP_SPRUNG_MASS = SUSP_CORNER_MASS - SUSP_UNSPRUNG_MASS;
/** Gravity the static load model is built on (Jolt's own -9.81) — kg <-> N for one corner. */
const SUSP_GRAVITY = 9.81;
/** Half the wheelbase: the four wheel mounts sit at z = ±HALF_BASE in body space (1.524 m). */
const SUSP_HALF_BASE = TRUCK.wheelbase * 0.5;
/**
 * The ride-box compound's own centre of mass in body space, y (measured 0.158 on this build). The
 * CG keys are offsets against THAT, so the CG height above the dirt is originHeight + this + cgOffset
 * (1.39 + 0.158 - 0.28 = 1.268 m designed; measured 1.263 with the truck settled on its tyres).
 */
const SUSP_RIDE_BOX_COM_Y = 0.1579;

// ══════════════════════════ THE MID-ENGINE WEIGHT SPLIT (and why it is not 50/50) ═══════════════
//
// THE ENGINE IS NO LONGER OVER THE FRONT AXLE. `src/chassisDetail.ts` builds a blown 540 big block
// at 67.5 % of the wheelbase (body z = -0.56: behind the cab, ahead of the rear axle), the
// transmission in front of it at 52 %, the transfer case in the belly at 45 %, the driver central-
// high, and the radiator + fuel cell in the rear basket at 88-98 %. The four corner loads were
// still the constant 13,350 N each, i.e. a 50/50 truck — the mass model had not followed the
// hardware. This is that.
//
// THE RESEARCH MARKS THE SPLIT "UNVERIFIED" (docs/SUSPENSION-RESEARCH.md §6: "front / rear weight
// split — assumed 50/50; not published — UNV. If the real truck is rear-biased, scale every force
// and rate on that axle by the actual corner load (k_ride is linear in it)"). So it is DERIVED
// here from a component inventory rather than quoted, and the inventory is in the report:
//
//   item                                        kg    body z (m)   frac of the 3.048 m wheelbase
//   blown 540 (iron block, alloy heads, 8-71     450     -0.56      68.4 %   EST: bare iron BBC
//     blower + hat + scoop, headers, pump)                             block 136 kg, dressed long
//                                                                      block ~320, blower+intake ~70,
//                                                                      headers ~30, accessories ~25
//   Powerglide 2-speed + converter + fluid        95     -0.05      51.7 %   EST (box 59 + converter
//                                                                              20 + 12 L of fluid 11)
//   transfer case + yokes                         60     +0.14      45.4 %   EST
//   fuel cell + 50 L of methanol + cradle         80     -1.16      88.1 %   EST (methanol 0.79 kg/L)
//   radiator + coolant + fan + shroud             45     -1.45      97.6 %   EST
//   battery + cables                              30     +0.56      31.6 %   EST (~25 kg battery)
//   driver + seat + belts                        110     +0.30      40.2 %   EST (90 kg driver)
//   axles (2 x 250) + the four 360 kg wheels    1940   z = ±1.524    0 / 100 %  PUB-ish, and they are
//                                                                SYMMETRIC, so they bias nothing
//   tube frame + cage + body shell + 4-link +   2633    evenly        50 %
//      shafts + plumbing (the remainder)
//   -------------------------------------------------------------------------------------------------
//   total                                       5443
//
//   moment about mid-wheelbase from the seven located items = +117 kg·wheelbase
//   -> CG 117 / 5443 = 0.0215 of the wheelbase BEHIND the midpoint = 52.15 % from the front axle
//   -> FRONT 47.85 % / REAR 52.15 %   (cgZ = -0.066 m; the slider grid is 10 mm -> stock -0.07 m,
//      which is front 47.70 / rear 52.30 and is what the model runs)
//
// For scale: the same inventory with the engine back over the front axle (z = +0.61) puts the CG at
// 47.6 % (52.4 / 47.6 FRONT biased). So the move is worth ~5 points of weight distribution — the
// two layouts straddle 50/50, which is what a 5.4 t truck with a 450 kg engine moves by.
//
// The CG HEIGHT does not move: every component that moved went horizontally, inside the same frame
// band, so `cgOffset` stays -0.28 (CG 1.271 m above the dirt). What does move is the pitch/yaw
// inertia, because the reference point it is measured about moves (see referenceInverseInertia).
//
// ══════════════ THE FRONT-ENGINE WEIGHT SPLIT (chassisDetail's `enginePlacement: 'front'`) ══════
//
// The Willman pack builds TWO of the roster's trucks with the engine in the nose (Hot Wheels on
// the 2002 F-250, Monster Patrol on the 1993 Silverado: "front engine in the pack"), and the kit
// now draws that layout — a cosmetic move would be a lie, because the engine is 450 kg at the
// wrong end of the truck. The SAME component inventory, re-run with every part where the front
// layout actually puts it:
//
//   item                                   kg    mid z (m)   front z (m)
//   blown 540 (blown big block, headers)   450     -0.56        +1.08     chassisDetail EZ
//   Powerglide 2-speed + converter         95     -0.05        +0.57     EZ - 0.51 (behind it)
//   transfer case + yokes                  60     +0.14        +0.14     unchanged: in the belly
//   fuel cell + 50 L of methanol           80     -1.16        -1.16     unchanged: in the bed
//   radiator + coolant + fan + shroud      45     -1.45        +1.78     RADIATOR_Z_FRONT
//   battery + cables                       30     +0.56        +0.56     unchanged
//   driver + seat + belts                 110     +0.30        +0.30     unchanged: behind the motor
//   axles + 4 wheels                     1940     z = +-1.524, symmetric -> biases nothing
//   tube frame + cage + shell + plumbing 2633     evenly at 50 % -> biases nothing
//   -------------------------------------------------------------------------------------------------
//   moment about mid-wheelbase  mid:   -252.0 - 4.75 + 8.40 - 92.80 - 65.25 + 16.80 + 33.00 = -356.60
//                               front: +486.0 + 54.15 + 8.40 - 92.80 + 80.10 + 16.80 + 33.00 = +585.65
//   CG  mid:   -356.60 / 5443 = -0.0655 m -> 47.85 % front / 52.15 % rear  (the slider's -0.07 = 47.70)
//       front: +585.65 / 5443 = +0.1076 m -> 53.53 % front / 46.47 % rear
//   THE MOVE IS +0.1731 m OF CG, i.e. +5.68 POINTS OF STATIC WEIGHT onto the front axle.
//
// So the front-engine truck is NOT the mid truck with its engine drawn somewhere else: its corner
// loads, spring rates, gas charges and critical damping all follow the split, through the same
// DERIVED path the mid engine's split uses (k_ride is linear in the corner load, the research's
// own rule). With the slider at stock the front truck runs 53.4 % front (14.25 kN a front corner,
// 12.45 kN a rear against 12.74 / 13.96) — and the player's `cgZ` slider still works on top of it,
// as an offset, exactly as before.

/**
 * FRONT AXLE'S SHARE of the static weight, from the longitudinal CG: take moments about the rear
 * contact patch, F_front x wheelbase = W x (halfBase + cgZ). Rearward CG (cgZ < 0) -> less front.
 */
export const FRONT_ENGINE_CG_BIAS = 0.1731;
/**
 * How far a FRONT-engine truck's corners have to move to sit level at its own (heavier-front)
 * split: the front rises 0.085 m, the rear comes down 0.100 m — the measured static error of the
 * mid-split charge calibration on the front layout. Applied in axleShock() as a length, gated on
 * cgBiasZ (the layout flag), so it can neither compound nor touch a mid-engine truck.
 */
export const FRONT_ENGINE_TRIM_FRONT = 0.085;
export const FRONT_ENGINE_TRIM_REAR = -0.100;

export function axleShareFront(cgZ: number): number {
  const z = Number.isFinite(cgZ) ? Math.max(-0.9 * SUSP_HALF_BASE, Math.min(0.9 * SUSP_HALF_BASE, cgZ)) : 0;
  return 0.5 + z / (2 * SUSP_HALF_BASE);
}

/**
 * THE LONGITUDINAL CG THAT ACTUALLY SPLITS THE TRUCK: the player's `cgZ` slider plus the bias the
 * engine layout adds (0 for the mid engine, +0.1731 for the front one). One reader for the whole
 * file, so the springs, the charges, the critical damping and the reported corner loads cannot
 * disagree about where the weight is.
 */
export function effectiveCgZ(t: TruckTuning): number {
  const bias = typeof t.cgBiasZ === 'number' && Number.isFinite(t.cgBiasZ) ? t.cgBiasZ : 0;
  return (Number.isFinite(t.cgZ) ? t.cgZ : 0) + bias;
}

/** Static corner load (N) on ONE corner of an axle. `front` picks the axle, `t` the mass scale. */
export function staticCornerLoad(front: boolean, t: TruckTuning): number {
  const f = axleShareFront(effectiveCgZ(t));
  const scale = Number.isFinite(t.massScale) && t.massScale > 0 ? t.massScale : 1;
  return SUSP_TOTAL_LOAD * scale * (front ? f : 1 - f) * 0.5;
}

/** The corner mass (kg) that load corresponds to — what the spring has to hold, tyre included. */
export function staticCornerMass(front: boolean, t: TruckTuning): number {
  return staticCornerLoad(front, t) / SUSP_GRAVITY;
}

/** The SPRUNG part of that corner: what the rate's ride frequency is measured on. */
export function staticSprungMass(front: boolean, t: TruckTuning): number {
  const scale = Number.isFinite(t.massScale) && t.massScale > 0 ? t.massScale : 1;
  return Math.max(120, staticCornerMass(front, t) - SUSP_UNSPRUNG_MASS * scale);
}
/** Bypass knee: 10 in/s of shaft speed — where a real shock's "low speed" ends (King). */
const DAMPER_KNEE = 0.254;             // m/s
/**
 * Force/velocity slope after the knee, as a fraction of the low-speed slope. 0.30 = an archetypal
 * race-shock dyno shape (20x the speed for 3.7x the force); the old model ran 0.50, i.e. it was
 * LESS digressive than a real bypass shock.
 */
const DAMPER_HIGH_SLOPE = 0.30;
/** Shaft speed the per-step fit will not go past (a teleport or a snapped suspension). */
const DAMPER_VMAX = 7.0;               // m/s (the research's clamp; 5-15 m/s on a big hit is real)
/**
 * Hard ceiling on one shock's force (N). The research's number: 40 kN — "above that the bump stop
 * is the limiter" — and it is also the numeric guard the old model had at 30 kN. 4 x 40 kN is
 * three times the truck's weight, so it can never bite in normal driving.
 */
const DAMPER_FORCE_CAP = 40000;        // N

// ---- position-sensitive bypass zones (see the block comment above) ------------------------------
/** Compression tube 1 (short) is effective to 65 % of travel: the ride zone, 1.00x. */
const ZONE_RIDE_END = 0.65;
/** Compression tube 2 (long) is effective to 85 %: the transition, 1.78x. */
const ZONE_TRANS_END = 0.85;
/** The last 15 % of travel — and the last 15 % into droop — have no bypass open at all. */
const ZONE_TOP_FRAC = 0.15;
/** Damping in the transition (one compression tube left) relative to the ride zone. */
const ZONE_MULT_TRANS = 1.78;
/** Damping with NO bypass open (piston valving only) relative to the ride zone. */
const ZONE_MULT_BUMP = 4.00;
/** ... and the same factor for the top-out zone on the rebound side. */
const ZONE_MULT_TOP = 4.00;
/**
 * The bypass valve does not open instantaneously: it is a port uncovered by the piston, worth a
 * few mm of piston travel. The zone multiplier therefore blends across this band (metres of
 * wheel travel, the same at both ends and both directions) instead of stepping — a step in the
 * commanded force at a zone mark is exactly the sort of thing that throws this truck (see the
 * load-blending block below). 8 mm is what a bypass port is worth; the plateaus the probe reads
 * (1.00 / 1.78 / 4.00 at 50 / 75 / 92 % of travel) are untouched by it.
 */
const ZONE_BAND_M = 0.008;
/** A bypass tube adjuster's span: 0.60x to 1.56x around the nominal, 24 clicks (4 x 6 turns). */
const TUBE_CLICK_SPAN = 0.04;          // x per click, 10 clicks = nominal 1.00x
const TUBE_CLICK_NOMINAL = 10;
/** King's rebound clicker: "could effect the dampening factor by as much as 25 %" (0-25 %). */
const REBOUND_CLICKER_SPAN = 0.25;
/** King's compression adjuster, 20 positions — the +/-20 % span is EST (the count is PUB). */
const COMP_CLICKER_SPAN = 0.20;

// ---- the hydraulic bump stop (Sway-A-Way, "four-inch-travel front, six-inch-travel rear") ----
/** The last 4 in (front) of travel is the bump stop: 84 % of a 25 in stroke. */
const BUMP_STOP_TRAVEL_FRONT = 0.1016; // m (4 in)
/** The last 6 in (rear): 80 % of a 30 in stroke. */
const BUMP_STOP_TRAVEL_REAR = 0.1524;   // m (6 in)
/** What the stop is worth at the end of its travel: 30 kN a corner on top of the gas spring. */
const BUMP_STOP_FORCE = 30000;          // N
/** Numeric guard past the end of the stop's travel (it is quadratic, so it can keep rising). */
const BUMP_STOP_CAP = 300000;           // N

// ---- the hard stop (bump-stop bottom) ----------------------------------------------------------
/**
 * THE TRAVEL IS BOUNDED AT THE BOTTOM. The old model had nothing there but the 220 kN asymptote of
 * a curve called "solid rubber", so a 4 m drop went 51 mm PAST the stop (measured).
 *
 * THE TOP END (THE LIMITING STRAP) IS NOT CLAMPED HERE, AND THAT IS DELIBERATE. It was, and it
 * killed the launch: measured on the Glendale A kicker (75 m run-up, the docs/BACKFLIP-RESEARCH.md
 * line) the truck went from 3/3 flights of 1.4-1.9 s to 0/5, and switching the strap clamp off (and
 * NOTHING else) brought it straight back to 5/5 flights of 1.2-2.3 s and 165-468 deg of rotation.
 * The reason is the model, not the truck: Jolt's wheel has NO unsprung mass, so "the shaft may not
 * extend past maxLen" can only be enforced by holding the BODY down — i.e. by tying the chassis to
 * the ground through the tyre. That is what a rigid tie does, but a real limiting strap does not:
 * its tension is the weight of the wheel and axle (4.1 kN), and when the chassis rises the wheel
 * simply comes off the ground with it. Jolt already enforces the droop limit exactly (`mSuspensionMax
 * Length` — the ray can never extend past it), and the researched strap's own job — carrying the
 * 8.25 kN of nitrogen force still pushing at full droop — is in the gas law (it replaced the old
 * model's fade-to-zero top-out ramp). With the clamp gone the launch is back, and a truck pitched
 * nose-up in the air hangs its front wheels at full droop as it should.
 *
 * The bottom stop is a velocity-level clamp applied as an impulse on the body at the contact point:
 * when the shaft is about to run out of travel, the body's closing speed ALONG THE SHOCK AXIS is
 * limited to what the remaining travel allows over STOP_LEAD steps. It is exact — the impulse is
 * divided by the effective mass of the body at that contact point (invMass + the local inverse
 * inertia about the lever arm), so a single-corner hit pivots the truck and a four-corner landing
 * stops it flat, with no invented numbers. It is gated by the SAME sideSpringBlend and
 * loadPathBlend as the spring, so a truck on its flank (buried wheels, sideways ray) gets nothing.
 *
 * STOP_PEN is the compliance left in the stop: the wheel may arrive at suspMin - STOP_PEN with zero
 * speed and no further. 4 mm is 0.16 in — compare the 51 mm the old model overshot by.
 *
 * THE IMPULSE IS APPLIED WITH AddImpulse, ONE CORNER AT A TIME, so each corner sees the body
 * velocity the PREVIOUS corners left behind (a Gauss-Seidel solve). With a force instead, four
 * wheels landing flat would each remove the whole closing speed on their own and the truck would
 * be kicked 3x as hard as it should be.
 */
const STOP_PEN = 0.004;                 // m of allowed penetration
const STOP_LEAD = 1;                    // steps of travel the wheel may still have
const STOP_WINDOW = 0.04;               // m above/below a limit where the clamp is armed (floor)
/** Cap on one step's stop impulse (N s): a 1.4 t corner at 4.7 m/s. Never reached in a landing. */
const STOP_IMPULSE_CAP = 20000;         // N s (a 1.4 t corner at 14.7 m/s — a numeric guard)
/** Gauss-Seidel passes over the four corners (a flat landing is one coupled system). */
const STOP_PASSES = 6;
/** Fallback inverse mass if Jolt will not give it (1 / 5,443 kg). */
const SUSP_BODY_INV_MASS = 1 / 5443;

// ---------------------------------------------------- the 4-link's ANTI-SQUAT ----
//
// THE GAP THIS CLOSES. Jolt's wheel is a ray with a drive torque on it, so the ONLY drive force
// the chassis ever sees is the tyre thrust, applied at the contact patch. That is the textbook
// 0 %-anti-squat (leaf-spring) case: the frame takes the whole nose-up moment F x h_CG from every
// driven axle. A 4-link truck does not work that way.
//
// With the upper and lower bars equal-length and parallel in side view (Garza 2001: "equal length
// links ... as long as they are vertically parallel to each other"), the axle housing cannot rotate
// about its own centre and the side-view instant centre is at INFINITY along the bar. The bars
// therefore react the axle's drive torque as a couple AND carry a vertical force on the frame:
//
//     F_v = F_long x tan(theta)          theta = the bar angle, rising from axle to cradle
//
// which is the classic trailing-arm anti-squat. Its size against the nose-up moment is the number
// the trade quotes,  AS % = tan(theta) x wheelbase / h_CG x 100,  and at the stock 20 deg bar
// (axle centre 0.838 m up to the cradle at 1.393 m over the 1.524 m half-wheelbase) it is 87 %.
// With a 50/50 torque split 100 % of the nose-up moment is cancelled at 39.8 deg of bar.
//
// SIGN. The frame is pushed forward by both axles and the vertical reaction follows the bar line:
// rear axle UP (the cradle is forward and above the axle) and front axle DOWN (the cradle is aft
// and above). Both are nose-down, which is exactly what "anti-squat" and "anti-dive" mean — the
// truck squats less and lifts its nose less under drive. MEASURED on the Glendale ramps (defaults
// elsewhere, 4 interleaved repeats per line over the 5 lines, same page): bar angle 0 deg -> mean
// air 1.800 s / 15 of 20 multi-second; 20 deg -> 1.505 s / 14 of 20; 40 deg -> 1.557 s / 14 of 20.
// So this term is a REAL hole in the model and it is the team's lever (FELD 2007: the link bolts
// "raise and lower the pinion ... to give a better traction / less traction"), but it is NOT what
// gives the launch its wheelie: it takes pitch away, which is why it ships at 0 deg and the air
// numbers were all measured at 0 % anti-squat. Dial it up for traction, not for flips.
//
// WHERE THE FORCE COMES FROM. `Wheel.GetLongitudinalLambda()` is the impulse the tyre actually
// delivered this step (measured on this build: sum of the four lambdas 320 N s against m x dv
// 305 N s, i.e. lambda / dt = 38.5 kN of thrust), so the term is driven by the traction the truck
// really has, not by the engine's torque: a spinning wheel that cannot put its power down has
// almost no lambda and almost no anti-squat, which is right.
//
// WHAT IT IS NOT: no new energy, no new state. Two force adds on the body, gated by the same
// `side` and load-path blends and the axle's contact blend as every other shock force, so a truck
// on its flank (buried rays reading 0 m) gets nothing.
const LINK_AS_FORCE_CAP = 60000;        // N per axle — a numeric guard on a one-step lambda spike
const DEG = Math.PI / 180;

// ------------------------------------------------- suspension load blending ----
//
// THE SHOCKS LOAD AND UNLOAD PROGRESSIVELY. Every quantity the per-step fit uses is a continuous
// function of the body's up-axis, of the wheel's contact and of a low-passed travel. There is no
// regime switch left anywhere in here, because a switch IS a force step, and a force step is
// exactly what a truck on its side cannot absorb:
//
//   THE ON-SIDE GUARD WAS A STEP. `upY > 0.30` cut the stiffness to 0.15 x the ride rate, zeroed
//   the damper and zeroed the anti-roll bars. Measured on a truck placed at 92 deg of roll and
//   left alone (120 Hz, dev-server probe): as the chassis rocked across upY = 0.30 the two buried
//   wheels went 4.05 -> 42.4 kN/m of stiffness and 4.3 -> 45.4 kN of force in ONE step — 94 % of
//   the total suspension force in 8.3 ms — and the truck was thrown 5.2 m into the air at
//   8.4 rad/s of roll. That is the "it flops all around / glitches out when I am on my side"
//   report. The load now blends from the flank value to the full gas force across
//   SIDE_UP_LO..SIDE_UP_HI (0.15..0.45) with a smoothstep, so the same rock takes ~0.15 s and the
//   truck rolls up onto its wheels instead of being flung at them.
//
//   THE LENGTH IS LOW-PASSED. The spring force and the shaft speed read a filtered travel, never
//   the raw ray. The ray is not trustworthy at low speed: with the body on its flank the wheel
//   mounts sit 0.2-0.4 m UNDER the dirt, so the ray reports 0 m one step and full droop (1.02 m)
//   the next, which pumped the secant stiffness and spiked the damper at the 6 m/s clamp every
//   other step. Two stages: SUSP_LEN_TAU on the length, SUSP_VEL_TAU on its derivative.
//
//   THE CONTACT IS A BLEND. `HasContact()` used to be an if/else around the whole shock, so the
//   force and the damper appeared and vanished in a step. Each wheel now carries a contact state
//   that ramps in over CONTACT_TAU_IN on touchdown and out over CONTACT_TAU_OUT on lift-off.
//
//   THE END STOPS RAMP. The top-out: the gas force fades in over the last DROOP_RAMP_FRAC of the
//   stroke from full droop, so there is no step off the droop stop and the secant stiffness can
//   no longer blow up there (it was F / lever with the 0.05 m preload lever = 130 kN/m at full
//   droop). The bump stop: the length the gas law sees is soft-clamped at suspMin, so the force
//   approaches its 36.9 kN asymptote instead of clipping flat, and a progressive rubber stop
//   (zero slope at its entry, saturating at BUMP_FORCE) adds on top — the 3 m drop used to reach
//   0.174 m of travel, i.e. through the 0.20 m stop.
/** Body up-axis over which the shocks blend from the flank load to the full gas load. */
const SIDE_UP_LO = 0.15;
const SIDE_UP_HI = 0.45;
/**
 * LOAD PATH: a shock can only hold the chassis up along the direction the ground pushes, so the
 * force is scaled by |shock axis . contact normal| — the smoothstep band below. With the truck
 * upright this is 1 (and on a bank it is 1 even though the up-axis is not vertical, because the
 * normal tilts with the surface); with the truck on its flank the ray is horizontal and the
 * normal vertical, so it goes to 0.
 *
 * WHY IT IS NEEDED ON TOP OF THE UP-AXIS BLEND. Measured at 92 deg of roll on the start pad: the
 * two low wheels report `HasContact() = true, GetSuspensionLength() = 0.000 m,
 * HasHitHardPoint() = true` with a VERTICAL contact normal — the tire is not compressed, its mount
 * is 0.4 m inside the dirt, and the ray is cast sideways from down there. The gas law reads that
 * as a shock at full bump: 36.9 kN of gas force plus the bump stop, per wheel, shoved sideways
 * along the ray. Even spread over the up-axis blend that is 99 kN of sideways shove and it threw
 * the truck 6.1 m into the air at 8.9 rad/s (measured; with the spring forced to zero the same
 * pose only rolls over gently at 2.8 rad/s and 0.34 m/s of vertical speed). The alignment gate
 * says the physical half of that: a shock lying on its side carries nothing.
 *
 * (The residual 2.8 rad/s roll-up is Jolt's own hard-point impulse on the buried tire, which is
 * the wheel-cast geometry rather than the suspension — see the note in the flank-rest report.)
 */
const LOAD_PATH_LO = 0.50;
const LOAD_PATH_HI = 0.85;
/** Fraction of the ride rate the shocks still carry with the truck lying on its flank. */
const FLANK_SPRING_FRAC = 0.15;
/** s — low-pass time constant on the suspension length (the spring reads this travel). */
const SUSP_LEN_TAU = 0.018;
/** s — second stage: the low-pass on the shaft speed the damper reads. */
const SUSP_VEL_TAU = 0.025;
/** s — contact blend: how fast the shock loads on touchdown and lets go after lift-off. */
const CONTACT_TAU_IN = 0.010;
const CONTACT_TAU_OUT = 0.030;
/** N/m — runaway guard on the secant stiffness (50 kN over a 0.05 m lever is 1 MN/m). */
const K_SECANT_MAX = 1.5e6;

// The old end-stop constants are GONE with the model that needed them, and each for a reason:
//   DROOP_RAMP_FRAC (0.15 of the stroke fading the gas force to zero) — a real truck's top-out is
//     a limiting strap with the gas STILL PUSHING 8.25 kN a corner, not a spring going slack. The
//     contact blend (CONTACT_TAU_OUT) already takes the force to zero in the air, which is the one
//     place a slack spring mattered.
//   BUMP_SOFT (0.03 m soft length clamp at suspMin) — it existed so the gas law's asymptote could
//     not clip flat. The gas law is now evaluated at the true length and the hard stop (STOP_PEN
//     above, 6 mm) keeps the wheel from running away past it, so there is nothing to soft-clamp.
//   BUMP_ZONE / BUMP_FORCE (0.08 m, 14 kN tanh-ish) — replaced by the researched HYDRAULIC stop:
//     4 in front / 6 in rear, 30 kN, F = F_max (s/s_max)^2 (see BUMP_STOP_* above).
//   BUMP_DEEP_FORCE (220 kN "solid rubber") — the hard stop is a real velocity-level constraint
//     now; a 220 kN asymptote let a 4 m drop travel 51 mm past the stop.

// ------------------------------------------------- ZERO STIFFNESS IS A RIGID STRUT ----
// THIS IS THE "LAUNCH AND CORKSCREW" BUG. Jolt's ESpringMode_StiffnessAndDamping does NOT
// interpret a zero stiffness as "no force". VehicleConstraint::InitializeVelocityConstraints
// copies our numbers straight through (stiffness = settings->mSuspensionSpring.mStiffness,
// damping = ...) and hands them to AxisConstraintPart::CalculateConstraintPropertiesWithStiffnessAndDamping,
// which does:
//     if (inStiffness > 0.0f || inDamping > 0.0f)   ->  soft spring, impulse = force x dt
//     else                                          ->  mEffectiveMass = 1/inv_effective_mass
//                                                       (a HARD velocity constraint, bias 0,
//                                                        impulse limit FLT_MAX)
// (AxisConstraintPart.h: "Turns to a hard limit when inSpringSettings has stiffness /
//  frequency = 0".) A hard constraint there means: the suspension can never compress, and the
// whole approach velocity at that tyre contact point is cancelled in ONE step, whatever force
// the rest of the truck is under.
//
// Every blend in this file deliberately fades the gas force to ZERO — the top-out ramp
// (suspensionForceAt returns 0 at full droop), the contact blend (CONTACT_TAU_OUT), and the
// load-path blend (a shock lying on its side carries nothing, LOAD_PATH_LO). So the wheels that
// this file says are carrying NOTHING were the ones Jolt turned into infinitely rigid struts -
// exactly the wheels whose contact normal is far from the body's up axis (a steep ramp face, a
// bank, a prop's side, a crush car, a wheelie's rear wheel, a truck on its flank). Measured on a
// 220-episode suite (wheelies, nose-dives, crests, obstacle sides, wreck hits): single-step
// d(vy) up to 33 m/s and d(omega) up to 30 rad/s, always on a wheel whose commanded force was
// 0-600 N -- 6-180 kN s of impulse out of a step where this file asked for nothing. Reproduced
// standalone (place the truck pitched 24.4 deg nose-down at 12.4 m/s on the platform ramp,
// 0.54 m clear of the dirt, no hard point, no chassis contact): step 1 gives d(vy) +15.1 m/s and
// d(omega) +25.0 rad/s with the front shocks commanding 19.6 kN / 20.1 kN and wheels 2-3 at zero.
// (The flank rest is untouched by this: a truck placed at 92 deg still settles at 89.5 deg with
// peak |omega| 0.42 rad/s and 0.03 m/s of vertical speed, before and after.)
//
// THE FIX: never hand Jolt a stiffness of zero. The soft path is chosen on `stiffness > 0`, and
// the impulse it produces is dt^2 k / (1 + inv_eff dt^2 k) x bias -> 0 as k -> 0, so a 1 N/m
// floor costs nothing (measured: the residual force on a blended-out wheel is < 2 N) while
// keeping the wheel a spring with no force instead of a rigid leg. Nothing else changes: the gas
// law, the bump stop, the damper, the anti-roll bars, the load-path and flank blends and every
// handling number are untouched.
const SUSP_STIFFNESS_FLOOR = 1.0;      // N/m — keeps Jolt on its SOFT suspension path (see above)

// ---------------------------------------------------------------- roll damper ----
//
// WHY THIS EXISTS. Jolt's anti-roll bars are undamped impulses (impulse = length difference x
// stiffness x dt) and the digressive shock valving deliberately gives up most of its force slope
// above the 0.35 m/s bypass knee — which is exactly where the roll mode lives (a 20 deg/s roll at
// 1.36 m half-track is 0.47 m/s of shaft speed). Measured on the flat 27 mph full-lock skidpad, the
// body rolled 4.68 deg on the way in and settled at 2.14 deg: a 2.2x overshoot. A roll angle is
// what tips a truck — at 8 deg the CG has already moved 0.18 m outboard, which cuts the static
// (track/2)/CG threshold from 1.06 g to 0.91 g — and the overshoot is what the player feels as
// "it wants to flip over".
//
// So the roll mode gets its own damper: a torque about the body's forward axis opposed to the roll
// rate, applied the same way the shock forces are (an explicit per-step force on the body, not a
// Jolt field).
//
// SIZED AGAINST THE ROLL INERTIA, NOT THE PITCH ONE. The old note here claimed 1/0.0001522 =
// 6570 kg m2 — that is `invInertiaDiagonal.x`, the PITCH axis. Jolt's diagonal is
// [1.5221e-4, 1.5928e-4, 5.2242e-4] = pitch 6,570 / yaw 6,278 / ROLL 1,914 kg m2, and the roll
// inertia measured in free air (50 kN m for one 1/120 s step) is 1,916 kg m2. Against THAT:
//   K_roll = the springs (2 x 27.0 + 2 x 22.5 kN/m at half track) + the bars = 342 kN m/rad
//   c_crit = 2 sqrt(K_roll x I_roll) = 51,216 N m per rad/s
//   24,000 N m per rad/s = zeta 0.47 on the roll mode
// and the cap (18 kN m) bites at 18000/24000 = 0.75 rad/s = 43 deg/s, above every hard corner
// measured on this truck (22-32 deg/s peak), so in a corner the damper is linear and only
// saturates in a bounce or a flip — which is what it is for.
//
// It is CAPPED so a landing cannot turn it into a spike, and GATED to the upright, two-wheels-down
// case so it never fights an airborne attitude change, the rollover assist, or a truck on its
// flank.
//
// MEASURED, one change at a time on the same flat 27 mph full-lock skidpad (3 s, 0.45 throttle):
//   stock (no damper, CG -0.20, bars 9800/6600)   peak roll 4.68 deg, steady 2.14, roll rate 23.5 deg/s
//   + this damper alone                           peak roll 2.96 deg, steady 2.04, roll rate 11.2
//   + damper and CG -0.28                         peak roll 3.01 deg, steady 1.83, roll rate 12.4
//   + damper and bars 12000/9600                  peak roll 3.06 deg, steady 1.82, roll rate 12.2
//   + all three (what ships)                      peak roll 2.62 deg, steady 1.58, roll rate 10.9
// It is the biggest single lever on the transient — which is the part that actually tips the truck.
// Airborne check: 3 m up with a 0.6 rad/s roll kick, contacts 0/4, roll runs on at 30 deg/s (the
// gate holds). Parked on a 0.6 m ledge it sits 1.1 deg flatter than before (articulation intact).
const ROLL_DAMPING = 24000;            // N m per rad/s of body roll rate
const ROLL_DAMP_MAX_TORQUE = 18000;    // N m — cap on one step's roll torque
/**
 * Fraction of the roll damper that stays on with the truck on its flank (the rest fades in with
 * the upright blend). A roll off the flank is exactly the roll mode this damper exists for: with
 * it fully gated off, the truck rolled up from 92-120 deg at 4.4-4.9 rad/s and hopped 0.2 m off
 * its own springs; a damped roll arrives on its wheels instead of bouncing onto them. It is a
 * damper — it can only ever remove energy — and 18 kN m is ten times less than the rollover
 * assist's settle damper, so a driver rocking the truck back up still owns the rock.
 */
const ROLL_DAMP_FLANK = 0.35;

// ---------------------------------------------- donut -> cyclone (pivot) ----
//
// "The real monster truck starts going faster and faster in a circle and then the truck starts to
// tip on one side and can even flip over if it goes too fast."
//
// WHY IT COULD NOT HAPPEN BEFORE. A donut's roll is set by ONE number: the lateral force the tyres
// can make, because in a steady state every overturning moment on this truck is m x a_lat x h. The
// measured lateral mu on the dirt is 0.90 (see TYRE GRIP), so a_lat can never pass 0.90 g — and
// the tip threshold is (track/2)/CG = 1.357/1.271 = 1.07 g. So no matter how fast the truck spun it
// could never reach a tipping load transfer: measured, the body lean PLATEAUS (8.86 deg at 1.5-2.0
// rad/s, 8.9 at 2.0-3.0) and the roll does not grow with the yaw rate at all. The roll damper
// (ROLL_DAMPING, capped at 18 kN m) and the two sway bars sit on top of that and flatten the
// transient further.
//
// WHAT A REAL FAST DONUT DOES. Those tyres are not cornering at 5 deg of slip; they are lit up at
// 40-90 deg and they are shearing a rut. A rut has WALLS — the outer tyres dig into the trench
// they are cutting and hold far more lateral force than flat dirt does, which is exactly why a
// truck in a fast donut goes over instead of sliding away. So the escalation is modelled where it
// physically is: the LATERAL mu of the tyres while the truck is HOLDING a sustained power-pivot,
// with the roll clamp (a damper and two sway bars — neither of which a real truck has in that
// state) fading out of the way as it builds.
//
// WHY IT CANNOT LEAK INTO ORDINARY DRIVING. `pivot` needs ALL of:
//   - a real yaw rate (1.20 -> 2.90 rad/s). A 20 mph full-lock corner is ~1.5 rad/s, so this one
//     alone is NOT the gate,
//   - the steering at lock (0.55 -> 0.95 of the driver's input),
//   - the tyres LIT UP (>35 -> 95 % slip) OR the body sliding sideways (>26 -> 55 deg of slip
//     angle). A gripping corner has both near zero, and this is the gate that excludes
//     cornering, the 0-28 launch (no steer, no yaw), a landing (no contact, then no yaw) and every
//     straight-line manoeuvre,
//   - 3+ wheels on the ground and the body still upright-ish (the blend holds down to ~70 deg of
//     roll, so the escalation can carry the truck over instead of switching off at 25 deg),
//   - HELD for PIVOT_SUSTAIN (0.55 s). A transient tail-slide, a flick or a bounce is shorter.
// Anything less and `pivot` is 0: the truck is bit-identical to what it was. The rollover assist
// is untouched — it still owns every landed flip.
const PIVOT_YAW_LO = 0.95;            // rad/s — the spin has to BE a spin (measured: a
// full-lock power donut in this build runs 1.4-1.9 rad/s, a 20 mph full-lock CORNER ~1.5, so
// this gate alone is not the discriminator — the lit-up-tyre gate below is)
const PIVOT_YAW_HI = 2.10;            // rad/s — full escalation
const PIVOT_SLIP_LO = 0.35;           // tyre slip ratio — lit up
const PIVOT_SLIP_HI = 0.95;
const PIVOT_BETA_LO = 26;             // deg of body slip angle — sliding sideways
const PIVOT_BETA_HI = 55;
const PIVOT_OVER_LO = 1.35;           // yaw rate / the kinematic rate the steered wheelbase
// could produce (v tan(delta) / wheelbase): a hard corner is 0.8-1.15, a pivot 1.6-2.5
const PIVOT_OVER_HI = 2.10;
const PIVOT_STEER_LO = 0.55;          // |steer| input — the driver is at lock
const PIVOT_STEER_HI = 0.95;
const PIVOT_UP_LO = 0.34;             // body up-axis — still on at ~70 deg of roll
const PIVOT_UP_HI = 0.72;
const PIVOT_SUSTAIN = 0.55;           // s of held pivot before it is fully on
const PIVOT_RELEASE = 2.0;            // 1/s — how fast it lets go when the pivot breaks
const PIVOT_MU = 0.75;                // lateral mu multiplier at full pivot: 0.90 -> 1.58 g
const PIVOT_ROLL_DAMP_FADE = 0.85;    // the roll damper's share that goes away at full pivot
const PIVOT_SWAY_FADE = 0.40;         // ... and the sway bars'
// ---------------------------------------------- the TILT GUARD (donut -> not over) ----
//
// MEASURED, ON THE OWNER'S OWN INPUT PATH (`press('w')+press('a')` + stepAssisted, 120 Hz,
// Allegiant x -30 / z -40, damage off + reset per run, 10 s pinned full-lock power donut):
// a pinned donut rolls the truck over in 4 of 5 runs — and the escalation above is NOT what
// does it. Forcing `pivot` to exactly 0 for the whole run (a probe gate, removed) still rolled
// 5 of 6; the corner load at the bottom-out is 62-68 kN with the escalation ON and 63-65 kN with
// it OFF, because the truck is SLIDING (beta 30-60 deg) and the lateral force is set by the
// sliding friction, not by the boost. So no lateral-mu number can be the fix.
//
// WHAT THE ROLLOVER ACTUALLY IS (traced at 40 Hz: tilt, pitch, roll, roll rate, pitch rate, per
// corner spring/bump force, suspension length, contact flags): it is a NOSE-UP WHEELIE, not a
// lateral roll. In all 4 rolled runs the body's ROLL never passes 7 deg while the roll rate
// peaks, and the tilt is 85-90 % PITCH — 20 deg of tilt is 19 of pitch, 45 deg is 43 of pitch.
// The chain, and the numbers, from one traced run (t in s):
//   3.85  tilt 8.9 / pitch 8.8, 4 wheels down, yaw 2.16, 16.2 mph, corner spring load 19 kN
//   3.92  the load piles onto ONE corner: 32 kN, travel 0.237 m (bump stop engaged)
//   3.97  travel 0.177 m, 34 kN + 5 kN of bump stop, pitch rate -97 deg/s and climbing
//   4.00  travel 0.135 m (97 % of the stroke), 57 kN + 21 kN of bump stop -> pitch 18.9, vy 2.16
//   4.10  front pair off the dirt, vy 2.77, pitch 28.0, pitch rate -108 deg/s
//   4.25  vy 4.55, tilt 34.8, y 2.56 m -> airborne, and it lands on its side at 97-155 deg.
// The corner that bottoms out is a REAR one, 1.59 m behind the CG, so its 80 kN is ~125 kN m of
// nose-up torque about a 6 305 kg m2 pitch inertia: the bottom-out IS the catapult. Nothing in
// the truck resists it — the roll damper only acts about the FORWARD axis (it saturates at its
// 18 kN m cap and never touches pitch) and there is no pitch damper at all. Sizing checks: the
// measured net nose-up torque at the critical step is 66 kN m and the roll damper's 18 kN m cap
// is 4 % of the 450 kN m a bottomed-out corner can make.
//
// THE FIX, in two halves, both gated on how far the body has ALREADY leaned:
//   1. the escalation recedes as the truck leans (`pivot` x (1 - tiltLean)) — the rut wall is
//      there to START a lean, never to keep winding one that is already past the point where the
//      CG is walking outboard (the static tip threshold falls from 1.069 g to ~0.98 g at 5 deg
//      of body roll, and 1.58 g of lateral mu past that is not a cornering force any more);
//   2. a TILT GUARD damper: a torque about the horizontal axis of the body's angular velocity
//      (yaw removed, so the spin is untouched) that grows with the lean and with the rate ABOVE
//      a deadzone. A deadzone is what makes it selective: the runaway is 1.9 rad/s while a
//      cyclone lean builds at 0.3-0.5 rad/s, so a sustained lean keeps working while the flip
//      is killed outright.
const TILT_GUARD_LO = 12;             // deg of body tilt where the guard starts
const TILT_GUARD_HI = 22;             // ... and where it is at full strength
const TILT_GUARD_RATE_LO = 0.30;      // rad/s of tilt rate the guard leaves alone (17 deg/s)
const TILT_GUARD_K = 80000;           // N m per rad/s of tilt rate above the deadzone
const TILT_GUARD_MAX = 150000;        // N m — against a measured 66 kN m net nose-up torque
// --- ... AND IT IS GATED ON THE SPIN (docs/TILT-GUARD-BACKFLIP.md) -------------------------
// The tilt guard damps about the HORIZONTAL axis of the body's angular velocity with the yaw
// component removed — that axis is PITCH as much as roll — and `tilt` (acos(upY)) is pitch as
// much as roll too, so as shipped it was at FULL strength on any truck past 12 deg of tilt with
// its wheels loaded. A truck climbing a backflip kicker is exactly that truck: measured on
// Allegiant's miniflip kicker (20.07, 29.32, 1.80 m crest, full throttle, live path, 120 Hz,
// n = 5 each way, interleaved on one page): the guard's own gate read 1.0 and it asked for
// 157-220 kN m (the 150 kN m cap, 7x the 22 kN m air-pitch assist of src/main.ts) through the
// whole launch, and the truck left the lip at **-152 deg/s of pitch rate and 25.1 deg of pitch
// against -214 deg/s and 34.5 deg with the guard held at K = 0**. It can only engage while the
// wheels are loaded, which is where the rotation has to be BUILT — by the time the truck is
// airborne the guard is off by design, so it silently deleted the backflip.
// The wheelie it exists to kill is a DONUT event, and the donut is SPINNING: yaw 1.6-2.5 rad/s,
// over-yaw 1.6-2.5x, the driver at lock, `want` (the escalation's own demand) 0.4-0.9. The
// backflip approach is a straight ramp climb: |yaw| 0.02-0.53 rad/s through the lip window and
// `want` exactly 0. So the guard's gate is multiplied by a spin blend — |yawSigned| OR `want` OR
// the driver's steering input (a donut is a full-lock pivot, so the guard is at exactly the
// strength caee020 shipped in every donut run) — and it is off for a truck driving straight at a
// ramp, at full strength for the spin.
const TILT_GUARD_SPIN_LO = 0.60;      // rad/s of yaw rate where the guard starts to engage
const TILT_GUARD_SPIN_HI = 1.40;      // ... and where it is at full strength
const TILT_GUARD_PIVOT_LO = 0.03;     // pivot demand that also arms it (the donut's own signal)
const TILT_GUARD_PIVOT_HI = 0.25;
const TILT_GUARD_LOCK_LO = 0.40;      // |steer input| that arms it: a donut is a full-lock pivot
const TILT_GUARD_LOCK_HI = 0.70;
// A fast, pinned donut is allowed to roll. The guard cannot cheaply split a
// developing roll from the old nose-up wheelie (both lower upY), so the stand-
// down is the speed: above ~12-15 mph with the pedal pinned the damper lets
// go, and a roll that is already leading pitch stands it down even sooner.
// A moderate pedal — the slow donut — keeps the full guard, which is what
// stops that donut pitching onto its nose. A straight run never arms the
// guard (tiltSpin is 0), so a backflip approach is unchanged.
const TILT_GUARD_FAST_V0 = 5.4;       // m/s (~12 mph)
const TILT_GUARD_FAST_V1 = 6.7;       // m/s (~15 mph) — guard fully stood down
const TILT_GUARD_FAST_PEDAL = 0.85;   // only a pinned pedal loses the guard to speed
// ------------------------------------------------------------- wheel brakes ----
//
// 9000 N·m a wheel is 10.7 kN at the 0.8382 m tire radius — right ON the grip limit, so the wheels
// never actually lock: measured from 27.7 mph through the real input path, a full brake application
// left the tire surface speed at 0.57-1.10x road speed (rolling, not sliding) and decelerated at
// 0.54 g. A lock-up input therefore raises the torque to 20000 N·m (23.9 kN a wheel, 2.7x the grip
// torque of 8.7 kN·m): the same test then locks the rear pair in 0.33 s and all four by 0.67 s and
// decelerates at 0.80 g. Which input asks for a lock is drive()'s business: brake AND handbrake
// together, which is exactly what the reverse throw in inputs.ts sends, so nothing else in the game
// changes behaviour (a brake pedal on its own is still the 9000 N·m brake it always was).
const BRAKE_TORQUE_WHEEL = 9000;       // N m — normal braking (unchanged)
const BRAKE_TORQUE_LOCK = 20000;       // N m — lock-up (wheels slide)

// ═══════════════════ THE POWER-BRAKE (converter preload) — docs/CONVERTER-PRELOAD.md ═══════════════
// The player: "if you hold the brake and the gas at the same time it should preload the converter
// for racing so you can get a good launch. Just like in real monster jam."
//
// WHAT THE MODEL ALREADY HAS, and why this is only a BRAKE raise: at the stall the converter's
// turbine torque is TR0 x T_p = 2.0 x 1600 = 3200 N·m, and 1st gear's 1.82 x 21.82 = 39.71:1 turns
// that into 127 kN·m at the wheels = 151.6 kN of thrust. The 9000 N·m brake (4 x = 36 kN·m) is 3.5x
// short of holding it, so today the truck simply drives through the brakes (measured: 18.2 mph and
// 5.9 m in 1.5 s of brake + throttle). Raising the per-wheel brake torque to 36000 while — and ONLY
// while — the truck is stationary on both pedals in a forward gear holds the wheels locked, so the
// crank settles on the converter's own stall equilibrium at 3400 rpm with the pump absorbing the
// engine's whole 1600 N·m. That is the whole mechanic: no stored-energy term, no torque multiplier
// (both measured as losers or unphysical — §4 of the doc), and the release is ONE step.
//
// 36000 N·m/wheel is 3.1x the grip lock threshold (11.75 kN·m), which is why it must be STATE gated
// and never a brake-pedal value: a rolling truck with this brake is a four-wheel lock-up with no
// steering. Every exit path (brake < 0.5, pedal < 0.5, speed > 1.5 mph, gear <= 0, stall, RII cut,
// reset) must drop it in the SAME step.
const PRELOAD_MAX_MPH = 1.5;          // mph — a rolling power-brake is a 22 mph cruise, not a hold
const PRELOAD_MAX_MPS = PRELOAD_MAX_MPH * 0.44704;
/**
 * Hysteresis EXIT speed: an ENGAGED hold survives this (entry stays at PRELOAD_MAX_MPH). Measured
 * through the real input path — the pedal filters let `w`+`s` from a stand reach 2.3 mph before
 * the brake has built, so the 1.5 mph entry gate alone dropped the state in its own first 0.2 s and
 * the hold never armed on keyboard or touch. src/inputs.ts carries the same pair of gates.
 */
const PRELOAD_EXIT_MPH = 3.0;
const PRELOAD_EXIT_MPS = PRELOAD_EXIT_MPH * 0.44704;
const PRELOAD_DWELL = 0.15;           // s of continuous hold before the brake raise engages
const PRELOAD_BUILD_TIME = 0.40;      // s to the full stall (measured: 3398 rpm at 0.4 s)
const PRELOAD_BRAKE_TORQUE = 90000;   // N m per wheel — MEASURED (see the note below); the doc's 36000 creeps
const PRELOAD_MAX_HOLD = 1.2;         // s of full effect before the fluid starts to fade
const PRELOAD_FADE_TIME = 1.5;        // s over which the capacity falls PRELOAD_FADE_MAX of the way
const PRELOAD_FADE_MAX = 0.35;        // 570 kW into 12 L of fluid = 23.7 K/s: +28 K by 1.2 s, +95 K by 4 s
const PRELOAD_ECHO_TIME = 0.6;        // s the `preload` signal survives a release (presentation only)
const PRELOAD_WEAR_TRANS = 0.006;     // wear/s into `trans` while held (one launch = 0.0107, so 1.2 s = one launch)
const PRELOAD_WEAR_ENGINE = 0.002;    // wear/s into `engine` while held
// WHY 90000 AND NOT THE DOC'S 36000 — measured on the flat lane, x -34 / heading +Z, 120 Hz,
// `__MJ.stepSim(1, {forward:1, brake:1})` from a dead stop (mid-engine truck):
//   36000/wheel  wheels turn at 1.5 rad/s under the hold, the truck rolls 0.176 m in 1.2 s and its
//                speed crosses the 1.5 mph gate at ~1.0 s — the state then DROPS and the truck
//                launches, which is the one failure mode this feature must never have. The doc's
//                arithmetic ("36000 is 1.13x the 31.8 kN·m stall turbine torque per wheel") does
//                not hold in Jolt's wheel solve: the brake has to absorb more than the turbine
//                torque to keep the wheel actually stopped.
//   90000/wheel  wheels locked (hub omega exactly 0 from 0.2 s), slip 0.042 falling to 0.005,
//                crank 3400 flat, roll 0.064 m over 1.2 s (the 0.15 s dwell rolls 0.026 m of that
//                before the brake raises — see the PRELOAD_DWELL note), and the state never drops.
//   150000/wheel identical to 90000 (roll 0.063 m), so the brake is no longer the limit there.
// The doc's requirement is ">= 31.8 kN·m/wheel"; 90000 is that number corrected by measurement.
// It is safe to be this big ONLY because the state is stationary-by-construction (see powerBrake in
// drive()): 90000 is 7.7x the grip lock threshold (11.75 kN·m/wheel), which while rolling would be
// a four-wheel lock-up with no steering.
/**
 * The length of ONE fixed physics step — `drive()` is called once per step, and the frame loop
 * steps at 1/120 s everywhere except the Low preset, which steps at 1/60 s (see
 * `QualityPreset.stepHz`). Every per-step constant below is written as a RATE per second and
 * multiplied by this, so the same truck is driven at either rate: the engine's crank ODE, the
 * stall/overrun/converter decays, the limiter's fuel-cut timer and the suspension filter
 * coefficients all come out the same per second of game time.
 *
 * `setTruckStepDt()` is the one place that changes it; the alphas are recomputed on the next
 * step (not at the call) so a truck that is mid-frame cannot see a mix of the two.
 */
let SUSP_STEP_DT = 1 / 120;
/** Set the fixed step length (1/120 or 1/60). Returns the value in use. */
export function setTruckStepDt(dt: number): number {
  const v = Number.isFinite(dt) && dt > 0 ? Math.min(0.02, Math.max(0.002, dt)) : 1 / 120;
  SUSP_STEP_DT = v;
  return v;
}
/** The step length the vehicle model is currently integrating at (s). */
export function truckStepDt(): number { return SUSP_STEP_DT; }

// ═════════════════ the gas spring, the bypass damper, the two hard stops ═════════════════════════
//
// Everything below is a pure function of the tuning + a suspension length (or a shaft speed), so
// the same code drives the physics, the tuning panel's readout and the probes.

/**
 * Smoothstep over [lo, hi] — the one shape every suspension blend uses (0 at or below `lo`, 1 at
 * or above `hi`, zero slope at both ends, so a blend never introduces a corner of its own).
 */
export function smoothBlend(x: number, lo: number, hi: number): number {
  if (!(x > lo)) return 0;                 // also catches NaN
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
}

/**
 * How much of the truck's weight is on its shocks, from the body up-axis: 0 with the truck lying
 * on its flank (it rests on its shell, and the shock mounts are under the dirt), 1 upright.
 * Replaces the old binary `upY > 0.30` guard (see the suspension-blending block above).
 */
export function sideSpringBlend(upY: number): number {
  return smoothBlend(upY, SIDE_UP_LO, SIDE_UP_HI);
}

/**
 * How much of a shock's push can hold the chassis up: |shock axis . contact normal| — 1 with the
 * wheel squarely under the truck (and still 1 on a bank, where the normal tilts with the truck),
 * 0 with the truck lying on its flank and the ray cast sideways into the dirt. See LOAD_PATH_LO.
 */
export function loadPathBlend(axisDotNormal: number): number {
  return smoothBlend(Math.abs(axisDotNormal), LOAD_PATH_LO, LOAD_PATH_HI);
}

/** One corner's shock package: two nitrogen bypass shocks, sized from the tuning. */
export interface AxleShock {
  front: boolean;
  geom: AxleGeometry;
  /** Gas area of BOTH shocks on the corner (shaft cross-section), m². */
  gasArea: number;
  /** Gas volume at full extension, m³, and the ratio gas volume / swept volume. */
  gasVolExt: number;
  kVol: number;
  /** Charge pressure at full extension, Pa and psi. */
  chargePa: number;
  chargePsi: number;
  /** Corner force at full extension / the design ride length / full bump, N. */
  fExtN: number; fRideN: number; fBumpN: number;
  /** Gas pressure at the same three points, Pa. */
  pExtPa: number; pRidePa: number; pBumpPa: number;
  /** Tangent wheel rate at the same three points, N/m. */
  kExtNm: number; kRideNm: number; kBumpNm: number;
  /** The physical ride frequency at the DESIGN ride point (the rate the geometry was sized for). */
  rideHz: number;
  /** This axle's static corner load (N), the corner mass (kg) and the sprung part of it (kg). */
  cornerLoadN: number; cornerMassKg: number; sprungKg: number;
  /** Where the truck ACTUALLY rests with this charge (m of length) and what it is worth there. */
  staticLenM: number; staticRateNm: number; staticHz: number;
  /** How far that is from the designed ride length, m (+ = the truck sits higher than stock). */
  staticLiftM: number;
  /** Low-speed damping coefficient per side, N s/m (2 shocks summed). */
  cLowComp: number; cLowReb: number;
  /** Critical damping for the sprung corner at this rate, N s/m. */
  cCrit: number;
  /** Hydraulic bump stop: the length it engages at, its travel and its end force. */
  bumpEngageLen: number; bumpTravel: number; bumpForce: number;
}

/** The four shock adjusters, as multipliers (see TUBE_CLICK_* / *_CLICKER_SPAN). */
export interface ValveSet {
  /** Short compression tube — the ride zone (0-65 % of travel). */
  m1: number;
  /** Long compression tube — the transition (65-85 %). */
  m2: number;
  /** The rebound tube (all of the rebound side, the end zones scale with it). */
  mRebTube: number;
  /** King's compression clicker — the piston valving, in EVERY zone. */
  mCompClick: number;
  /** King's rebound clicker — up to 25 % on the rebound side. */
  mRebClick: number;
  /** Zone marks, as fractions of the stroke from full extension (0.65 / 0.85 / 0.15). */
  rideEnd: number;
  transEnd: number;
  topFrac: number;
  /** Zone multipliers relative to the ride zone (1.78 / 4.00 / 4.00). */
  multTrans: number;
  multBump: number;
  multTop: number;
}

/**
 * The gas-volume ratio (V0 / swept) that makes `rateNm` the wheel rate at the ride point.
 * k_ride = n W / (S (k_vol - r))  ->  k_vol = r + n W / (S k_ride) — the research's own relation,
 * which is why the ride RATE is not a free parameter on a coil-less truck: at a given stroke and
 * corner load it is set by how much gas there is.
 */
export function gasKVol(rateNm: number, stroke: number, load: number): number {
  const k = Math.max(500, rateNm);
  const kv = SUSP_RIDE_FRAC + GAS_EXPONENT * load / (Math.max(0.05, stroke) * k);
  // The gas volume has to leave room for the swept volume at full bump: kVol > rideFrac.
  return Math.min(6, Math.max(SUSP_RIDE_FRAC + 0.08, kv));
}

/** The ride frequency (Hz) a wheel rate gives on the sprung corner — what the panel reports. */
export function rideHzOf(rateNm: number, massScale = 1, sprungKg = SUSP_SPRUNG_MASS): number {
  const m = Math.max(50, (Number.isFinite(sprungKg) ? sprungKg : SUSP_SPRUNG_MASS) * Math.max(0.05, massScale));
  return Math.sqrt(Math.max(1, rateNm) / m) / (2 * Math.PI);
}

/**
 * Sway-bar stiffness: the tuning is in kN·m/rad (what a bar is specced in), Jolt's anti-roll bar
 * takes N/m of left-right length difference. One is the other over the track: K_roll = K_diff t².
 */
export function swayDiffFromKnmRad(knmRad: number): number {
  const t = TRUCK.track;
  return Math.max(0, knmRad) * 1000 / (t * t);
}
/** ... and back: the roll stiffness a Jolt anti-roll bar stiffness is worth, kN·m/rad. */
export function swayKnmRadFromDiff(nm: number): number {
  const t = TRUCK.track;
  return Math.max(0, nm) * t * t / 1000;
}

/** Gas pressure (Pa) at a compression `x` in from full extension. */
function gasPressureAt(ax: { chargePa: number; gasVolExt: number }, x: number): number {
  const swept = GAS_SHAFT_AREA * x;
  const v = Math.max(0.04 * ax.gasVolExt, ax.gasVolExt - swept);
  return ax.chargePa * Math.pow(ax.gasVolExt / v, GAS_EXPONENT);
}

/** Gas spring force (N) at suspension length `lenM`, for one axle's shock package. */
export function gasSpringForce(lenM: number, ax: AxleShock): number {
  if (!Number.isFinite(lenM)) return 0;
  const x = Math.max(0, ax.geom.suspMax - lenM);
  const f = gasPressureAt(ax, x) * ax.gasArea;
  return Number.isFinite(f) ? f : 0;
}

/**
 * The hydraulic bump stop (Sway-A-Way, "four-inch-travel front, six-inch-travel rear"): a
 * nitrogen-charged cylinder on the chassis that the axle hits. Zero force at its engage point
 * (84 % of the front stroke, 80 % of the rear), rising as (s/s_max)² to BUMP_STOP_FORCE at the
 * end of its travel — secant 294 kN/m over the 4 in, terminal slope 590 kN/m.
 */
export function bumpStopForce(lenM: number, ax: AxleShock): number {
  if (!Number.isFinite(lenM)) return 0;
  const s = ax.bumpEngageLen - lenM;
  if (!(s > 0)) return 0;
  const p = s / ax.bumpTravel;
  const f = ax.bumpForce * p * p;
  return f > BUMP_STOP_CAP ? BUMP_STOP_CAP : f;
}

/**
 * The spring force (N) one corner pushes with at suspension length `lenM`: the gas law on the
 * shaft area, plus the hydraulic bump stop.
 *
 * THERE IS NO TOP-OUT FADE ANY MORE. The old model multiplied the gas force by a smoothstep over
 * the last 15 % of the stroke so it went to zero at full droop; a real truck's droop is stopped by
 * a LIMITING STRAP with the gas still pushing 8.25 kN a corner (and that 8.25 kN is what makes the
 * wheel drop back down quickly enough to be there for the landing). What kept the old fade
 * necessary — a spring that kept pushing with the truck in the air — is handled by the contact
 * blend in updateSuspension(): a wheel with no contact has its whole shock load faded to zero over
 * CONTACT_TAU_OUT (30 ms), which is the one place a slack spring mattered.
 */
export function suspensionForceAt(lenM: number, ax: AxleShock): number {
  const f = gasSpringForce(lenM, ax) + bumpStopForce(lenM, ax);
  return Number.isFinite(f) ? f : 0;
}

/** The four adjusters of the tuning, as multipliers. */
export function valveSet(t: TruckTuning): ValveSet {
  const tube = (clicks: number) => 1 + (clicks - TUBE_CLICK_NOMINAL) * TUBE_CLICK_SPAN;
  let z1 = Math.min(0.95, Math.max(0.20, t.zone1EndPct / 100));
  let z2 = Math.min(0.99, Math.max(0.30, t.zone2EndPct / 100));
  if (z2 < z1 + 0.02) z2 = Math.min(0.99, z1 + 0.02);      // the long tube must end after the short one
  return {
    m1: tube(t.bypassCompShort),
    m2: tube(t.bypassCompLong),
    mRebTube: tube(t.bypassRebound),
    mCompClick: 1 + (t.compClicker / 20 - 0.5) * 2 * COMP_CLICKER_SPAN,
    mRebClick: 1 + (t.reboundClicker / 25) * REBOUND_CLICKER_SPAN,
    rideEnd: z1,
    transEnd: z2,
    topFrac: Math.min(0.45, Math.max(0.02, t.zoneTopPct / 100)),
    multTrans: Math.max(1, t.zoneTransMult),
    multBump: Math.max(1, t.zoneBumpMult),
    multTop: Math.max(1, t.zoneTopMult),
  };
}

/** Travel used, as a fraction of the stroke, from FULL EXTENSION (0 = drooped, 1 = full bump). */
export function travelFrac(lenM: number, ax: AxleShock): number {
  return (ax.geom.suspMax - lenM) / ax.geom.stroke;
}

/**
 * COMPRESSION zone multiplier at a suspension length — the position sensitivity of a multi-tube
 * bypass shock, in the makers' own words: "Typically more bypass units are active close to ride
 * height, reducing damping for that area. As the shock is compressed ... less units are active
 * until you reach the end zones where none are active" (Fox Bypass Shock Technical Manual).
 *   ride zone  0-65 %   both compression tubes open        1.00x  (the short tube's clicker)
 *   transition 65-85 %  the long tube only                 1.78x  (the long tube's clicker)
 *   bottom-out 85-100 % NO bypass — piston valving only    4.00x  (the compression clicker only)
 */
export function compZoneMult(lenM: number, ax: AxleShock, v: ValveSet): number {
  const frac = travelFrac(lenM, ax);
  const b = ZONE_BAND_M / ax.geom.stroke;
  const s1 = smoothBlend(frac, v.rideEnd - b * 0.5, v.rideEnd + b * 0.5);
  const s2 = smoothBlend(frac, v.transEnd - b * 0.5, v.transEnd + b * 0.5);
  const ride = v.m1;
  const mid = v.m2 * v.multTrans;
  const m = ride + (mid - ride) * s1;
  return (m + (v.multBump - m) * s2) * v.mCompClick;
}

/**
 * REBOUND zone multiplier — the END ZONES. Fox's manual: "Typically more bypass units are active
 * close to ride height, reducing damping for that area. As the shock is compressed OR EXTENDED
 * from ride height, less units are active until you reach the end zones where none are active.
 * The end zone regions are known as the top-out and bottom-out zones, and only the piston valving
 * is active in these sections of the travel."
 *
 * That is a bypass TUBE's geometry talking: the tube can only conduct while the piston is between
 * its two ports, so a rebound tube is dead once the piston is past them — at the top of the stroke
 * (the top-out zone, the last 15 % into droop) AND at the bottom of it (the bottom-out zone, the
 * same 15 % the compression tubes have closed by). Both are ZONE_MULT_TOP x the ride zone.
 *
 * The bottom-out half matters as much as the top-out half: it is what takes the spring's stored
 * energy back OUT of a landed truck instead of letting the chassis throw itself into the air.
 */
export function rebZoneMult(lenM: number, ax: AxleShock, v: ValveSet): number {
  const frac = travelFrac(lenM, ax);
  const b = ZONE_BAND_M / ax.geom.stroke;
  const sTop = smoothBlend(frac, v.topFrac - b * 0.5, v.topFrac + b * 0.5);        // 0 in the top-out zone
  const sBot = smoothBlend(frac, v.transEnd - b * 0.5, v.transEnd + b * 0.5);      // 1 in the bottom-out zone
  const mid = v.multTop + (1 - v.multTop) * sTop;                                  // multTop -> 1.00
  const m = mid + (v.multTop - mid) * sBot;                                        // ... and back at the bottom
  return m * v.mRebTube * v.mRebClick;
}

/**
 * The digressive force law itself: F = c_low v below the knee, then DAMPER_HIGH_SLOPE x c_low
 * above it. `cLow` is the axle's low-speed coefficient for the side in question.
 */
export function damperLaw(shaftMps: number, cLow: number): number {
  const a = Math.min(Math.abs(shaftMps), DAMPER_VMAX);
  if (!(a > 1.0e-4)) return 0;
  const c = Math.max(0, cLow);
  const f = a <= DAMPER_KNEE
    ? c * a
    : c * DAMPER_KNEE + DAMPER_HIGH_SLOPE * c * (a - DAMPER_KNEE);
  return Number.isFinite(f) ? Math.min(f, DAMPER_FORCE_CAP) : 0;
}

/** The secant coefficient F(v)/v of that law (what the model surface reports). */
export function damperCoeff(shaftMps: number, cLow: number): number {
  const a = Math.min(Math.abs(shaftMps), DAMPER_VMAX);
  if (a <= 1.0e-4) return Math.max(0, cLow);
  return damperLaw(a, cLow) / a;
}

/** Build one axle's shock package from the tuning. `trimM` is that corner's ride-height trim. */
export function axleShock(front: boolean, t: TruckTuning, trimM = 0): AxleShock {
  // THE CORNER LOAD IS PER AXLE NOW (see the mid-engine block above): 12.74 kN a corner at the
  // front, 13.96 kN at the rear on the stock 47.7 / 52.3 truck, instead of 4 x 13.35 kN. It is the
  // one number the whole shock package hangs off — the gas volume that makes the rate, the charge
  // that holds the ride height and the critical damping are all linear in it.
  const load = staticCornerLoad(front, t);
  const mSprung = staticSprungMass(front, t);
  const strokeRear = Math.max(0.20, t.travel);
  const stroke = front ? strokeRear * (SUSP_STROKE_FRONT / SUSP_STROKE_REAR) : strokeRear;
  const geom = axleGeomFor(stroke);
  // The spring: the rate the tuner asked for (kN/m at ride) sets the GAS VOLUME, the charge knob
  // (psi at full extension, trimmed by the ride-height and per-corner trims) sets the pressure.
  const rateNm = Math.max(500, (front ? t.springRateFront : t.springRateRear) * 1000);
  const kVol = gasKVol(rateNm, stroke, load);
  const gasVolExt = kVol * GAS_SHAFT_AREA * stroke;
  const kRide = GAS_EXPONENT * load / (stroke * (kVol - SUSP_RIDE_FRAC));
  // THE FRONT-ENGINE LAYOUT'S OWN RIDE TRIM. The charge pressures are calibrated for the mid
  // split (47.7 / 52.3): a front-engine truck puts ~1.5 kN more on each front corner and ~1.3 kN
  // less on each rear, so with the same charge it sits 2.9 deg NOSE-DOWN (front corners 0.085 m
  // low, rear 0.10 m high, measured). The trim is a LENGTH, exactly like rideHeight, and it is
  // applied from the layout flag (cgBiasZ), never from a tuning value — so it cannot compound
  // through getTuning/applyTuning. The weight split is untouched: this only re-levels the truck.
  const layoutTrim = Math.abs(t.cgBiasZ || 0) > 1e-6 ? (front ? FRONT_ENGINE_TRIM_FRONT : FRONT_ENGINE_TRIM_REAR) : 0;
  const chargeFrac = 1 + (t.rideHeight + trimM + layoutTrim) * kRide / load;
  const chargePsi = Math.max(10, front ? t.gasChargeFront : t.gasChargeRear);
  const p0 = chargePsi * 6894.757 * Math.max(0.2, chargeFrac);
  const xRide = SUSP_RIDE_FRAC * stroke;
  const pack = { chargePa: p0, gasVolExt };
  const fAt = (x: number) => gasPressureAt(pack, x) * GAS_SHAFT_AREA;
  const kAt = (x: number) => {
    const v = Math.max(0.04 * gasVolExt, gasVolExt - GAS_SHAFT_AREA * x);
    return GAS_EXPONENT * gasPressureAt(pack, x) * GAS_SHAFT_AREA * GAS_SHAFT_AREA / v;
  };
  const cCrit = 2 * Math.sqrt(Math.max(1, kRide) * mSprung);
  // WHERE THE TRUCK ACTUALLY RESTS with this charge: the length where the gas force equals the
  // corner load (bisection on the axle's own curve — 24 iterations, and this only ever runs when
  // the panel is refreshed, never in the physics). The nitrogen charge IS the ride-height adjuster
  // on a coil-less truck, so this is what "add or subtract pressure" does.
  let lo = geom.suspMin, hi = geom.suspMax;
  for (let i = 0; i < 24; i++) {
    const mid = 0.5 * (lo + hi);
    if (fAt(geom.suspMax - mid) > load) lo = mid; else hi = mid;      // longer = less force
  }
  const staticLen = 0.5 * (lo + hi);
  const staticRate = kAt(geom.suspMax - staticLen);
  // The hydraulic bump stop: where the tuner says it engages (% of travel) and what it is worth.
  const engagePct = Math.min(0.95, Math.max(0.3, (front ? t.bumpEngageFrontPct : t.bumpEngageRearPct) / 100));
  const bumpTravel = Math.max(0.01, (1 - engagePct) * stroke);
  return {
    front, geom,
    gasArea: GAS_SHAFT_AREA,
    gasVolExt, kVol,
    cornerLoadN: load, cornerMassKg: load / SUSP_GRAVITY, sprungKg: mSprung,
    chargePa: p0, chargePsi: p0 / 6894.757,
    fExtN: fAt(0), fRideN: fAt(xRide), fBumpN: fAt(stroke),
    pExtPa: gasPressureAt(pack, 0), pRidePa: gasPressureAt(pack, xRide), pBumpPa: gasPressureAt(pack, stroke),
    kExtNm: kAt(0), kRideNm: kAt(xRide), kBumpNm: kAt(stroke),
    rideHz: rideHzOf(kRide, t.massScale, mSprung),
    staticLenM: staticLen,
    staticRateNm: staticRate,
    staticHz: rideHzOf(staticRate, t.massScale, mSprung),
    staticLiftM: staticLen - geom.rideLen,      // + = the truck sits HIGHER than stock
    cLowComp: Math.max(0, t.compressionDamping) * cCrit,
    cLowReb: Math.max(0, t.reboundDamping) * cCrit,
    cCrit,
    bumpEngageLen: geom.suspMin + bumpTravel,
    bumpTravel,
    bumpForce: Math.max(0, (front ? t.bumpForceFrontKn : t.bumpForceRearKn) * 1000),
  };
}

/** The stroke (m) of the tuning's rear axle, and the front's (25/30 of it). */
export function strokeRearOf(t: TruckTuning): number { return Math.max(0.20, t.travel); }
export function strokeFrontOf(t: TruckTuning): number {
  return strokeRearOf(t) * (SUSP_STROKE_FRONT / SUSP_STROKE_REAR);
}

/** One point on the reported suspension curve. */
export interface SuspensionPoint {
  lenM: number;         // suspension length, m
  compressionM: number; // m compressed from full droop
  travelPct: number;    // 0 = full droop, 100 = full bump
  forceN: number;       // gas force at that length
  bumpStopN: number;    // hydraulic bump stop contribution
  rateNm: number;       // tangent stiffness dF/dL there
}

/** One point on the reported damper curve (all three compression zones + the rebound side). */
export interface DamperPoint {
  shaftMps: number;
  compressionN: number;        // ride zone (1.00x)
  compressionTransN: number;   // transition (1.78x)
  compressionBumpN: number;    // bottom-out (4.00x)
  reboundN: number;            // ride zone
  reboundTopN: number;         // the top-out zone (4.00x)
  compressionCoeff: number;
  reboundCoeff: number;
}

/** One axle, as numbers — what the tuning panel prints and the probes read. */
export interface AxleReport {
  front: boolean;
  strokeM: number; strokeIn: number;
  suspMinM: number; suspMaxM: number; rideLenM: number; rideFrac: number;
  bumpTravelM: number; droopTravelM: number;
  gasAreaIn2: number; gasAreaM2: number;
  gasVolExtL: number; gasVolPerShockL: number; kVol: number;
  chargePsi: number; psiRide: number; psiBump: number;
  fExtN: number; fRideN: number; fBumpN: number; bumpRideRatio: number;
  fBumpTotalN: number;
  kExtNm: number; kRideNm: number; kBumpNm: number;
  rideHz: number;
  cornerLoadN: number; cornerMassKg: number; sprungKg: number;
  staticLenM: number; staticRateNm: number; staticHz: number; staticLiftM: number;
  /** Ride compression from full droop (m and in) — where this axle's shock sits at rest. */
  rideCompM: number; rideCompIn: number;
  cCritNsM: number; cLowCompNsM: number; cLowRebNsM: number; zComp: number; zReb: number; biasReb: number;
  bumpStopTravelM: number; bumpStopEngageFrac: number; bumpStopEngageLenM: number; bumpStopForceN: number;
  curve: SuspensionPoint[];
  damper: DamperPoint[];
}

/**
 * The suspension the truck is running, as numbers — the tuning panel's readout, the probes' input
 * and the report's source. Everything the tuning keys map onto is in here, per axle: the charge in
 * psi, the gas volume, the pressures, the forces and rates at full droop / ride / full bump, the
 * ride frequency on the sprung corner, the damping coefficients, the bump stop, the force curve
 * and the damper curves for all three zones.
 */
export function suspensionModel(t?: TruckTuning): {
  tuning: TruckTuning;
  front: AxleReport; rear: AxleReport;
  exponent: number; kneeMps: number; highSlope: number; vmaxMps: number; forceCapN: number;
  zoneRideEndPct: number; zoneTransEndPct: number; zoneTopPct: number;
  zoneMultTrans: number; zoneMultBump: number; zoneMultTop: number; zoneBandM: number;
  valves: ValveSet;
  cornerMassKg: number; unsprungKg: number; sprungKg: number;
  swayFrontNm: number; swayRearNm: number; swayFrontKnmRad: number; swayRearKnmRad: number;
  // ---- the weight distribution the mid-engine layout puts on the springs ----
  /** Longitudinal CG, m in body space (+ forward) — the `cgZ` tuning key. */
  cgZ: number;
  /** The engine layout's bias on that CG (0 mid, +0.1731 front) — see effectiveCgZ(). */
  cgBiasZ: number;
  /** `cgZ + cgBiasZ`: the number that actually splits the static weight. */
  cgZEffective: number;
  /** CG height above the DIRT at the design ride height, m (body origin 1.39 m - cgOffset). */
  cgHeightM: number;
  /** Front / rear static weight share, 0..1 (0.477 / 0.523 stock). */
  splitFront: number; splitRear: number;
  /** Static load on ONE front / ONE rear corner, N. */
  frontCornerLoadN: number; rearCornerLoadN: number;
  /** CG position along the wheelbase, % from the front axle (52.3 % stock). */
  cgPctFromFront: number;
  /** 4-link bar angles, degrees (the anti-squat / anti-dive lever, see LINK_ANTISQUAT). */
  linkAngleFront: number; linkAngleRear: number;
  /** The anti-squat each bar angle is worth, % of the nose-up drive moment: tan(a) x L / h_CG. */
  antiSquatFrontPct: number; antiSquatRearPct: number;
  /** TYRE GRIP ON THE DIRT: the surface setting (the `surfaceGrip` tuning key, 1.00 = stock). */
  surfaceGrip: number;
  /** The μ the tyres actually get on the ground, per axis, at the 8 psi reference pressure. */
  muLong: number; muLat: number;
  /** What the two Jolt friction CURVES peak at (μ² / dirt friction — Jolt combines them by sqrt). */
  curveLongPeak: number; curveLatPeak: number;
  /** The μ the stock Loose dry dirt is worth per axis, for the reference line. */
  dirtMuLong: number; dirtMuLat: number;
  curve: SuspensionPoint[];      // the FRONT axle's (kept for any caller that wants one curve)
  damper: DamperPoint[];
  progressiveRatio: number;
} {
  const tt = sanitizeTuning(t ?? {});
  const valve = valveSet(tt);
  const trims = [tt.rideTrimFL, tt.rideTrimFR, tt.rideTrimBL, tt.rideTrimBR];
  const shocks = [axleShock(true, tt, 0), axleShock(true, tt, 0), axleShock(false, tt, 0), axleShock(false, tt, 0)];

  const report = (front: boolean): AxleReport => {
    const ax = shocks[front ? 0 : 2];
    const curve: SuspensionPoint[] = [];
    const N = 11;
    for (let i = 0; i < N; i++) {
      const f = i / (N - 1);
      const len = ax.geom.suspMax - f * ax.geom.stroke;
      const dL = 0.002;
      const slope = (suspensionForceAt(len + dL, ax) - suspensionForceAt(len - dL, ax)) / (2 * dL);
      curve.push({
        lenM: len, compressionM: ax.geom.suspMax - len, travelPct: f * 100,
        forceN: gasSpringForce(len, ax), bumpStopN: bumpStopForce(len, ax), rateNm: -slope,
      });
    }
    const damper: DamperPoint[] = [];
    for (const v of [0.02, 0.05, 0.1, 0.254, 0.5, 1.0, 2.0, 3.0, 5.0, 7.0]) {
      const fc = damperLaw(v, ax.cLowComp);
      const fr = damperLaw(v, ax.cLowReb);
      damper.push({
        shaftMps: v,
        compressionN: fc * valve.m1 * valve.mCompClick,
        compressionTransN: fc * valve.m2 * valve.multTrans * valve.mCompClick,
        compressionBumpN: fc * valve.multBump * valve.mCompClick,
        reboundN: fr * valve.mRebTube * valve.mRebClick,
        reboundTopN: fr * valve.multTop * valve.mRebTube * valve.mRebClick,
        compressionCoeff: fc / v, reboundCoeff: fr / v,
      });
    }
    return {
      front,
      strokeM: ax.geom.stroke, strokeIn: ax.geom.stroke / 0.0254,
      suspMinM: ax.geom.suspMin, suspMaxM: ax.geom.suspMax,
      rideLenM: ax.geom.rideLen, rideFrac: ax.geom.rideFrac,
      // From ride: compressing goes DOWN to the bump stop, extending to the strap.
      bumpTravelM: ax.geom.rideLen - ax.geom.suspMin,
      droopTravelM: ax.geom.suspMax - ax.geom.rideLen,
      gasAreaIn2: ax.gasArea / 0.00064516, gasAreaM2: ax.gasArea,
      gasVolExtL: ax.gasVolExt * 1000, gasVolPerShockL: ax.gasVolExt * 500, kVol: ax.kVol,
      chargePsi: ax.chargePsi,
      psiRide: ax.pRidePa / 6894.757, psiBump: ax.pBumpPa / 6894.757,
      fExtN: ax.fExtN, fRideN: ax.fRideN, fBumpN: ax.fBumpN,
      bumpRideRatio: ax.fRideN > 0 ? ax.fBumpN / ax.fRideN : 0,
      fBumpTotalN: ax.fBumpN + ax.bumpForce,
      kExtNm: ax.kExtNm, kRideNm: ax.kRideNm, kBumpNm: ax.kBumpNm,
      rideHz: ax.rideHz,
      cornerLoadN: ax.cornerLoadN, cornerMassKg: ax.cornerMassKg, sprungKg: ax.sprungKg,
      staticLenM: ax.staticLenM, staticRateNm: ax.staticRateNm, staticHz: ax.staticHz,
      staticLiftM: ax.staticLiftM,
      // the ride compression this axle's shock is under at the length it actually rests at
      rideCompM: ax.geom.suspMax - ax.staticLenM, rideCompIn: (ax.geom.suspMax - ax.staticLenM) / 0.0254,
      cCritNsM: ax.cCrit, cLowCompNsM: ax.cLowComp, cLowRebNsM: ax.cLowReb,
      zComp: tt.compressionDamping, zReb: tt.reboundDamping,
      biasReb: ax.cLowComp > 0 ? ax.cLowReb / ax.cLowComp : 0,
      bumpStopTravelM: ax.bumpTravel,
      // where in the stroke it ENGAGES, measured the same way as the bypass zones (from full droop)
      bumpStopEngageFrac: (ax.geom.suspMax - ax.bumpEngageLen) / ax.geom.stroke,
      bumpStopEngageLenM: ax.bumpEngageLen,
      bumpStopForceN: ax.bumpForce,
      curve, damper,
    };
  };

  const fr = report(true);
  const rr = report(false);
  const track = TRUCK.track;
  const splitFront = axleShareFront(effectiveCgZ(tt));
  return {
    tuning: tt,
    front: fr, rear: rr,
    exponent: GAS_EXPONENT,
    kneeMps: DAMPER_KNEE, highSlope: DAMPER_HIGH_SLOPE, vmaxMps: DAMPER_VMAX, forceCapN: DAMPER_FORCE_CAP,
    zoneRideEndPct: valve.rideEnd * 100, zoneTransEndPct: valve.transEnd * 100, zoneTopPct: valve.topFrac * 100,
    zoneMultTrans: valve.multTrans, zoneMultBump: valve.multBump, zoneMultTop: valve.multTop,
    zoneBandM: ZONE_BAND_M,
    valves: valve,
    cornerMassKg: SUSP_CORNER_MASS, unsprungKg: SUSP_UNSPRUNG_MASS, sprungKg: SUSP_SPRUNG_MASS,
    swayFrontNm: swayDiffFromKnmRad(tt.antiRollFront), swayRearNm: swayDiffFromKnmRad(tt.antiRollRear),
    swayFrontKnmRad: tt.antiRollFront, swayRearKnmRad: tt.antiRollRear,
    cgZ: tt.cgZ,
    cgBiasZ: tt.cgBiasZ ?? 0,
    cgZEffective: effectiveCgZ(tt),
    cgHeightM: TRUCK.originHeight + SUSP_RIDE_BOX_COM_Y + tt.cgOffset,   // 1.268 m designed
    splitFront, splitRear: 1 - splitFront,
    frontCornerLoadN: staticCornerLoad(true, tt), rearCornerLoadN: staticCornerLoad(false, tt),
    cgPctFromFront: (1 - splitFront) * 100,
    linkAngleFront: tt.linkAngleFront, linkAngleRear: tt.linkAngleRear,
    antiSquatFrontPct: Math.tan(tt.linkAngleFront * DEG) * TRUCK.wheelbase
      / (TRUCK.originHeight + SUSP_RIDE_BOX_COM_Y + tt.cgOffset) * 100,
    antiSquatRearPct: Math.tan(tt.linkAngleRear * DEG) * TRUCK.wheelbase
      / (TRUCK.originHeight + SUSP_RIDE_BOX_COM_Y + tt.cgOffset) * 100,
    // TYRE GRIP ON THE DIRT: the μ the tyres get on the ground at the 8 psi reference and the
    // surface setting, plus what the two Jolt curves have to peak at to deliver it (sqrt combine).
    surfaceGrip: tt.surfaceGrip,
    muLong: tt.surfaceGrip * DIRT_MU_LONG,
    muLat: tt.surfaceGrip * DIRT_MU_LAT,
    curveLongPeak: FRICTION_LONGITUDINAL_ORIGINAL[1][1] * surfaceFrictionScale(tt.surfaceGrip, true),
    curveLatPeak: FRICTION_LATERAL_ORIGINAL[1][1] * surfaceFrictionScale(tt.surfaceGrip, false),
    dirtMuLong: DIRT_MU_LONG, dirtMuLat: DIRT_MU_LAT,
    curve: fr.curve, damper: fr.damper,
    progressiveRatio: fr.fExtN > 0 ? fr.fBumpN / fr.fExtN : 0,
  };
}


export const WHEEL_FL = 0, WHEEL_FR = 1, WHEEL_BL = 2, WHEEL_BR = 3;
export type SteerMode = 'FWD' | '4WS' | 'CRAB';

/**
 * The per-wheel block a net GHOST is posed from (src/netplay.ts streams these at 15 Hz, see
 * NetSession.sendPose). FL, FR, BL, BR — the same order as every other per-wheel array here.
 */
export interface GhostWheelPose {
  /** Suspension length per wheel, metres (Jolt's Wheel.GetSuspensionLength). */
  suspM: number[];
  /** Live steer angle per wheel, radians (the angle the wheel is actually turned to). */
  steer: number[];
  /** Wheel spin angle per wheel, radians — the receiver integrates the streamed rate into this. */
  spin: number[];
  /** Bit i = wheel i has come off (the fallen-tyre layout in updateWheels runs for the ghost too). */
  wheelLost: number;
}

/** The compact per-wheel numbers the LOCAL truck hands netplay to stream (no allocation). */
export interface TruckNetWheels {
  suspM: number[];
  steer: number[];
  /** Wheel angular velocity, rad/s (positive = rolling forwards — measured equal to
   *  d(GetRotationAngle)/dt on this build, so the ghost's spin runs the same way round). */
  omega: number[];
  handbrake: number;
  wheelLost: number;
}

export interface TruckTelemetry {
  speedMph: number;
  /** Signed speed along the truck's forward axis (m/s): negative while reversing. */
  fwdMps: number;
  /**
   * THE CRANK (IMPELLER) SPEED, rpm — the converter model's own state, which drive() writes into
   * Jolt's VehicleEngine every step. It is the number the audio's pitch, the HUD and src/damage.ts
   * read, so it is the honest crank speed rather than Jolt's copy of it (that lags by one step of
   * Jolt's own engine integration). See the ON-THROTTLE converter block at the top of the file.
   */
  rpm: number;
  gear: number;
  suspIn: number[];
  contact: boolean[];
  airTime: number;
  /**
   * Jolt's own `mLongitudinalSlip` / `mLateralSlip` — **always 0 in this binding** (the wasm build
   * never writes them; measured 0.00 through a full-throttle launch). Kept because audio.ts still
   * reads it as a fallback and the probes print it, but nothing should be DRIVEN by it. Use
   * `wheelSlipRatio` below.
   */
  wheelSlip: number[];
  /**
   * THE REAL SLIP RATIO, per wheel — `|omega * R - forwardSpeed| / max(3, |forwardSpeed|)`, 0 for a
   * wheel that is not touching. 0 = the tyre surface rolls exactly as fast as the truck travels
   * (gripping), 0.5 = half again as fast (light spin), 1+ = a burnout, and a wheel locked under
   * braking reads 1. This is the number the dirt has to be driven by: the rut dig depth, the roost
   * strength and the spin ring's jet all keyed off `wheelSlip` before, which is why a 12 mph cruise
   * and a 4x-slip launch dug exactly the same flat 0.22 mm/step furrow.
   *
   * Allocates one 4-element array per call, exactly like `suspIn` / `contact` / `wheelSlip`.
   */
  wheelSlipRatio: number[];
  /**
   * What each contacting wheel is rolling on, 2 bits per wheel (shift 0/2/4/6):
   *   0 = the dirt height field (the terrain collider),
   *   1 = a hard collider that is not the dirt (concrete pad, prop, ramp sheet),
   *   2 = a free body — a crush wreck's sheet metal.
   * Packed into one number so this stays allocation-free per frame. Audio only (the tyre layers in
   * src/audio.ts morph their band with it); nothing in the physics reads it.
   */
  surfaceMask: number;
  /**
   * The largest tyre slip ratio this frame: max over the contacting wheels of
   * |omega*R - forward speed| / max(3, |forward speed|) — the same number the damage model uses
   * (see damageSnapshot) — plus the sideways scrub ratio |lateral speed| / max(4, speed).
   *
   * It exists because `wheelSlip` above reads Jolt's mLongitudinalSlip / mLateralSlip, which this
   * binding never writes (measured: 0.00 through a full-throttle launch at 23 mph). A scalar, so
   * unlike the per-wheel arrays it adds no garbage per frame. Audio only.
   */
  slipMax: number;
  /**
   * THE POWER-BRAKE (docs/CONVERTER-PRELOAD.md): the 0..1 converter-preload presentation signal —
   * the build toward the 3400 rpm stall, surviving a release for 0.6 s so audio can hear it.
   * Presentation ONLY: it never touches the physics.
   */
  preload: number;
  /** True while the 36000 N·m/wheel hold brake is ENGAGED (both pedals, forward gear, stationary). */
  preloadHold: boolean;
}

/**
 * What `engineLayout()` reports: the layout the truck is running, the numbers the layout owns and
 * what is actually DRAWN (`drawn` vs `placement` must agree — a mismatch is the bug this exists
 * to catch), plus the cost of the last swap (a probe measures the rebuild, not an inference).
 */
export interface EngineLayout {
  /** The layout flag the physics is running ('front' = blown big block in the nose). */
  placement: EnginePlacement;
  /** The layout the mounted chassis detail group was built for. */
  drawn: EnginePlacement;
  /** `tuning.cgBiasZ`: 0 mid, FRONT_ENGINE_CG_BIAS front — the number the weight split reads. */
  cgBiasZ: number;
  /** Engine centre and cooling-pack plane of the drawn kit, metres in body space. */
  engineZ: number;
  radiatorZ: number;
  /** The front-engine axle LENGTH trim axleShock() applies (0 on a mid-engine truck). */
  trimFront: number;
  trimRear: number;
  triangles: number;
  /** How many times the chassis detail has been rebuilt by a layout change this session. */
  rebuilds: number;
  /** Wall time of the last swap: dispose + rebuild + re-tune, ms. */
  lastRebuildMs: number;
}

export interface Truck {
  root: THREE.Group;
  body: any;
  constraint: any;
  controller: any;
  prevPos: THREE.Vector3;
  currPos: THREE.Vector3;
  prevQuat: THREE.Quaternion;
  currQuat: THREE.Quaternion;
  setSteerMode(m: SteerMode): void;
  /**
   * INDEPENDENT REAR STEER — the driver's own rear-axle command (-1..+1, + = the rear wheels point
   * right, the same physical direction a +1 on `right` points the front wheels). While it is set
   * (non-null) the rear pair follows THIS, not `right` and not the selected steer mode, so the
   * driver can steer the rear axle on its own (fronts straight) or counter-steer it against the
   * fronts for a crab walk. Pass null to hand the rear axle back to the R-selected mode.
   */
  setRearSteer(u: number | null): void;
  steerMode: SteerMode;
  drive(forward: number, right: number, brake: number, handbrake: number): void;
  /**
   * Grip scale for the patch under wheel `i`. 1 is loose dirt. The concrete under a deep rut
   * is a bit lower, and lower sideways than in drive. Applied on the next suspension step.
   */
  setPatchGrip(i: number, long: number, lat: number): void;
  updateWheels(): void;
  /**
   * NET GHOST: pose the four hubs (and everything that hangs off them) from a peer's streamed
   * wheel block instead of from Jolt — the ghost's body is parked and solves no physics.
   */
  ghostWheels(w: GhostWheelPose): void;
  /** NET: fill the compact per-wheel numbers that ride the 15 Hz pose stream. No allocation. */
  netWheelOut(out: TruckNetWheels): void;
  telemetry(): TruckTelemetry;
  wheelWorlds: THREE.Vector3[];
  /**
   * The pedals/steer/brake the last drive() step was handed. The rollover assist reads it to stand
   * down while the driver is working the pedals (a save attempt, not a dead truck).
   */
  lastInput: { forward: number; right: number; brake: number; handbrake: number };
  /**
   * The suspension numbers the last step actually commanded, per wheel — for probes and the
   * tuning panel. Written by updateSuspension(); never read by the physics.
   */
  suspDiag: {
    upY: number;          // body up-axis this step (1 upright, 0 on the flank, -1 on the roof)
    side: number;         // flank -> upright spring blend, 0..1 (sideSpringBlend(upY))
    antiRoll: number;     // the blend the anti-roll bars ran at (same as `side`)
    /** The donut->cyclone escalation this step, 0..1 (see the PIVOT block). Probes read it. */
    pivot: number;
    len: number[];        // raw ray travel, m
    filtLen: number[];    // low-passed travel the spring read, m
    shaftVel: number[];   // low-passed shaft speed, m/s (positive = compressing)
    gas: number[];        // shock force commanded, N (gas law + end stops, blended)
    damper: number[];     // signed damper force applied, N
    k: number[];          // secant stiffness handed to Jolt, N/m
    contact: number[];    // contact blend per wheel, 0..1
    frac: number[];       // travel used from full extension, 0..1 (the bypass zones read this)
    zone: number[];       // the bypass-zone multiplier the damper ran (1.00 / 1.78 / 4.00 ...)
    bump: number[];       // the hydraulic bump stop's own force, N
    stop: number[];       // the hard stop's impulse this step, N s (0 when not on a limit)
    path: number[];       // load-path blend per wheel, 0..1 (see LOAD_PATH_LO)
  };
  /** Push a tuning into the live Jolt vehicle (see the implementation for what goes where). */
  applyTuning(tuning: TruckTuning): void;
  /** The tuning the truck is running right now — a copy, so mutating it changes nothing. */
  getTuning(): TruckTuning;
  /**
   * THE ENGINE LAYOUT FOLLOWS A GARAGE / CAREER PICK (docs/ENGINE-LAYOUT-STALE.md): rebuild the
   * chassis detail group for `placement` and re-apply the physics the layout carries (cgBiasZ and
   * the front-engine axle trim). Idempotent; no leak, no texture re-upload.
   */
  applyEnginePlacement(placement: EnginePlacement): void;
  /** The layout the truck is running right now (flag, CG bias, trim, what is drawn, swap cost). */
  engineLayout(): EngineLayout;
  /**
   * Drop the POWER-BRAKE state (docs/CONVERTER-PRELOAD.md §6): zero the dwell, the preload signal
   * and put the normal brake torque back. A reset / teleport must never leave a 36000 N·m
   * per-wheel parking brake behind.
   */
  resetPowerBrake(): void;
  /**
   * The mechanical-damage levers (src/damage.ts). The model owns these numbers; drive() applies
   * them to the live Jolt vehicle every step (torque, clutch, diff splits, per-wheel radius and
   * grip) and updateWheels() lays a fallen wheel out. Reused object — never re-created, so the
   * model costs one struct read per step.
   */
  damage: TruckDamageHooks;
  /** Point the truck at the damage model's lever struct (src/damage.ts owns one per truck). */
  attachDamage(hooks: TruckDamageHooks): void;
  /** True while the rev limiter's fuel cut is active this step (the damage model counts hits). */
  limiterCut: boolean;
  /**
   * Fill the damage model's per-step snapshot from the live vehicle (post-step read). Writes
   * into the caller's struct: no allocation, one pass over the four wheels.
   */
  damageSnapshot(s: DamageInput): void;
}

// ---------------------------------------------------------------- geometry ----

function makeTireGeometry(r: number, w: number, rimR: number): THREE.BufferGeometry {
  const hw = w / 2;
  // Jolt drives this tyre at exactly TRUCK.wheelRadius, so the carcass drops below `r`
  // and the tread lugs are the outermost surface, never past `r`.
  const lugDepth = 0.100;            // radial size of one lug block
  const lugOuter = r - 0.002;        // lug face, a hair inside the rolling radius
  const crown = lugOuter - 0.052;    // carcass crown radius under the lugs
  // cross section: bead -> sidewall bulge -> shoulder -> tread -> mirror
  const prof: THREE.Vector2[] = [
    new THREE.Vector2(rimR, -hw * 0.72),
    new THREE.Vector2(rimR + 0.09, -hw * 0.95),
    new THREE.Vector2(rimR + 0.26, -hw * 1.00),
    new THREE.Vector2(crown - 0.146, -hw * 1.00),
    new THREE.Vector2(crown - 0.040, -hw * 0.90),
    new THREE.Vector2(crown - 0.012, -hw * 0.66),
    new THREE.Vector2(crown, 0),
    new THREE.Vector2(crown - 0.012, hw * 0.66),
    new THREE.Vector2(crown - 0.040, hw * 0.90),
    new THREE.Vector2(crown - 0.146, hw * 1.00),
    new THREE.Vector2(rimR + 0.26, hw * 1.00),
    new THREE.Vector2(rimR + 0.09, hw * 0.95),
    new THREE.Vector2(rimR, hw * 0.72),
  ];
  const parts: THREE.BufferGeometry[] = [new THREE.LatheGeometry(prof, 60)];

  // aggressive staggered tread blocks (3 rows, 40 lugs each, deeper lug inset
  // so the blocks read as blocks instead of a smooth band)
  const N = 40;
  const lugW = 0.085;                // tangential width of a lug (pitch ~0.124)
  const lugL = hw * 0.34;            // axial length of a lug
  const lugR = lugOuter - lugDepth / 2;
  for (let row = 0; row < 3; row++) {
    const yOff = (row - 1) * hw * 0.44;
    const phase = (row % 2) * (Math.PI / N);
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2 + phase;
      const g = new THREE.BoxGeometry(lugDepth, lugL, lugW);
      const m = new THREE.Matrix4().makeRotationY(-a);
      m.setPosition(Math.cos(a) * lugR, yOff, Math.sin(a) * lugR);
      g.applyMatrix4(m);
      parts.push(g);
    }
  }
  const merged = mergeGeometries(parts, false)!;
  merged.rotateZ(Math.PI / 2); // axle along X
  merged.computeVertexNormals();
  return merged;
}

function makeRimGeometry(rimR: number, w: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const barrel = new THREE.CylinderGeometry(rimR * 0.96, rimR * 0.96, w * 0.60, 44, 1, true);
  parts.push(barrel);
  const face = new THREE.CylinderGeometry(rimR * 0.94, rimR * 0.84, 0.05, 44);
  face.translate(0, w * 0.28, 0);
  parts.push(face);
  const hub = new THREE.CylinderGeometry(0.165, 0.19, w * 0.76, 24);
  parts.push(hub);
  for (let i = 0; i < 16; i++) { // beadlock bolts
    const a = (i / 16) * Math.PI * 2;
    const stud = new THREE.CylinderGeometry(0.021, 0.021, 0.06, 6);
    stud.rotateX(Math.PI / 2);
    stud.translate(Math.cos(a) * rimR * 0.90, 0, Math.sin(a) * rimR * 0.90);
    stud.translate(0, w * 0.315, 0);
    parts.push(stud);
  }
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const spoke = new THREE.BoxGeometry(0.075, 0.055, rimR * 0.86);
    spoke.translate(0, 0, rimR * 0.44);
    spoke.rotateY(a);
    spoke.translate(0, w * 0.22, 0);
    parts.push(spoke);
  }
  const merged = mergeGeometries(parts, false)!;
  merged.rotateZ(Math.PI / 2);
  merged.computeVertexNormals();
  return merged;
}

// --------------------------------------------------- converted wheel model ----
//
// The converted Firestone wheel, three GLBs authored in one shared wheel space: axle along +X,
// origin at the wheel centre, tyre 1.6764 m dia x 1.0922 m wide (66x43 in — exactly
// TRUCK.wheelRadius / TRUCK.wheelWidth, so the mounted wheel needs no scale). The rim's bead ring
// and the planetary hub are already where they bolt onto the tyre, so the three can be parented
// at identity.
//
// firestone.glb is the tyre — without it there is nothing to show and the procedural tire above
// stays. beadlock.glb (rim + beadlock ring) and hub.glb (planetary hub) are dress parts: each is
// optional, because a rim with no hub still reads as a wheel while no tyre at all does not.

const WHEEL_TIRE_URL = './assets/models/tires/firestone.glb';
const WHEEL_DRESS_URLS = [
  './assets/models/tires/beadlock.glb',
  './assets/models/tires/hub.glb',
];

let wheelProtoPromise: Promise<THREE.Object3D | null> | null = null;

/** The wheel to clone onto each hub, or null when the tyre GLB is not on disk. Loaded once. */
function loadWheelPrototype(): Promise<THREE.Object3D | null> {
  if (!wheelProtoPromise) wheelProtoPromise = buildWheelPrototype();
  return wheelProtoPromise;
}

async function buildWheelPrototype(): Promise<THREE.Object3D | null> {
  const loader = new GLTFLoader();
  const proto = new THREE.Group();
  proto.name = 'wheel-glb';

  const add = async (url: string): Promise<boolean> => {
    try {
      const gltf = await loader.loadAsync(url);
      const model = (gltf.scene ?? gltf.scenes?.[0]) as THREE.Object3D | undefined;
      if (!model) return false;
      model.traverse((o: any) => {
        if (!o.isMesh) return;
        o.castShadow = true;
        o.receiveShadow = true;
      });
      proto.add(model);
      return true;
    } catch {
      return false;
    }
  };

  if (!(await add(WHEEL_TIRE_URL))) {
    console.info(`[truck] no converted tyre at ${WHEEL_TIRE_URL} — keeping the procedural tires`);
    return null;
  }
  for (const url of WHEEL_DRESS_URLS) await add(url);
  console.info(`[truck] converted Firestone wheel loaded (${proto.children.length} parts)`);
  return proto;
}

function makeSpringGeometry(radius: number, height: number, turns: number, tubeR: number): THREE.BufferGeometry {
  const pts: THREE.Vector3[] = [];
  const N = Math.round(turns * 14);
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const a = t * turns * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a) * radius, t * height, Math.sin(a) * radius));
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  return new THREE.TubeGeometry(curve, N * 3, tubeR, 7, false);
}

/** Door-window aperture in the side profile, as [z, height-above-ground]. Shared by the
 *  shell cut-out, the flank decal cut-out and the window trim so the three stay aligned. */
const APERTURE = { zRear: 0.24, zFront: 1.02, zFrontTop: 0.94, yLow: 2.46, yHigh: 2.94 };

/** 1950 Willys panel van side silhouette, authored as [z, height-above-ground]. */
function bodyShellGeometry(originH: number, width: number): THREE.BufferGeometry {
  const pts: [number, number][] = [
    [2.20, 1.98], [2.32, 2.22], [2.30, 2.46], [2.02, 2.54], [1.38, 2.58],
    [1.16, 3.02], [0.86, 3.12], [-1.62, 3.16], [-2.02, 3.10], [-2.20, 2.72],
    [-2.28, 2.15], [-2.22, 1.86], [-1.90, 1.78], [1.86, 1.78], [2.06, 1.84],
  ];
  const shape = new THREE.Shape();
  pts.forEach(([z, gy], i) => {
    const v = new THREE.Vector2(z, gy - originH);
    if (i === 0) shape.moveTo(v.x, v.y); else shape.lineTo(v.x, v.y);
  });
  shape.closePath();

  // Door-window aperture. The shell is extruded across the full width, so one cut in the
  // side profile becomes a tunnel through the cab: both door windows get real depth and
  // the roll cage / driver sit inside it. The cut clears the roof line by >0.15 m, well
  // beyond the 0.06 m bevel, so the bevel never self-intersects.
  const win = new THREE.Path();
  ([
    [APERTURE.zRear, APERTURE.yLow], [APERTURE.zFront, APERTURE.yLow],
    [APERTURE.zFrontTop, APERTURE.yHigh], [APERTURE.zRear, APERTURE.yHigh],
  ] as [number, number][]).forEach(([z, gy], i) => {
    const v = new THREE.Vector2(z, gy - originH);
    if (i === 0) win.moveTo(v.x, v.y); else win.lineTo(v.x, v.y);
  });
  win.closePath();
  shape.holes.push(win);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.06,
    bevelSegments: 3, steps: 1, curveSegments: 2,
  });
  geo.translate(0, 0, -width / 2);
  geo.rotateY(-Math.PI / 2); // shape-x -> +Z (truck forward)
  geo.computeVertexNormals();
  return geo;
}

function tubeCurve(points: number[][], radius: number, seg = 26): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
  return new THREE.TubeGeometry(curve, seg, radius, 9, false);
}

/**
 * A flank decal plane with a rectangular cut-out (the door-window aperture), UV-mapped
 * exactly like PlaneGeometry(w, h) so the decal canvas lands where it always did and the
 * graphics stop at the window instead of floating across the opening.
 */
function flankDecalGeometry(
  w: number, h: number, holeX: [number, number], holeY: [number, number],
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2, -h / 2);
  shape.lineTo(w / 2, -h / 2);
  shape.lineTo(w / 2, h / 2);
  shape.lineTo(-w / 2, h / 2);
  shape.closePath();
  const hole = new THREE.Path();
  hole.moveTo(holeX[0], holeY[0]);
  hole.lineTo(holeX[1], holeY[0]);
  hole.lineTo(holeX[1], holeY[1]);
  hole.lineTo(holeX[0], holeY[1]);
  hole.closePath();
  shape.holes.push(hole);
  const geo = new THREE.ShapeGeometry(shape, 1);
  const pos = geo.attributes.position;
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = (pos.getX(i) + w / 2) / w;
    uv[i * 2 + 1] = (pos.getY(i) + h / 2) / h;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.computeVertexNormals();
  return geo;
}

const UP = new THREE.Vector3(0, 1, 0);
/**
 * A wheel that has come off (src/damage.ts): the Jolt WheelWV cannot be removed, so the physics
 * side collapses it (radius 0.13 m, no grip, no drive, its travel pulled in) and the DRAWING is
 * thrown outboard and laid over — see updateWheels(). The drop is measured from the collapsed
 * hub's own height: any lower and the drawn tyre goes under the dirt, which makes the wheel guard
 * lift the whole truck (measured 0.44 m of float at -0.35 local).
 */
const WHEEL_LOST_OUT = 0.56;
const lostV = new THREE.Vector3();
const WHEEL_LOST_Q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.16, 0.62, 0.72, 'YXZ'));
/** A wheel that has left the truck. It lives in the scene, not under the chassis. */
interface LooseWheel {
  mesh: THREE.Object3D;
  vx: number;
  vy: number;
  vz: number;
  /** World Y the tyre bottom rests on: hub world Y at release, minus the tyre radius. */
  ground: number;
  /** Horizontal unit the wheel was thrown along. Roll is about the axle perpendicular to this. */
  fx: number;
  fz: number;
}
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();

/** Stretch + aim a Y-aligned mesh between two points (body space). */
function aim(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3, baseLen: number) {
  _va.subVectors(b, a);
  const len = _va.length();
  mesh.position.copy(a).addScaledVector(_va, 0.5);
  // Coincident points would leave _vb at zero and NaN the quaternion; with 32 in of travel the
  // spring can get very short, so fall back to "straight up" instead of normalising zero.
  if (len > 1.0e-6) _vb.copy(_va).multiplyScalar(1 / len); else _vb.copy(UP);
  mesh.quaternion.setFromUnitVectors(UP, _vb);
  mesh.scale.set(1, Math.max(0.05, len) / baseLen, 1);
}

// ------------------------------------------------------------------ build ----

/** Where the truck is built when the caller does not hand over a spawn point. */
export interface TruckSpawn { x: number; y: number; z: number; }

export interface TruckBuildOptions {
  /**
   * World position of the GROUND under the truck (arena.spawn). The body origin is placed
   * `TRUCK.originHeight + SPAWN_RIDE_DROP` above it so the springs take up the weight on the
   * first steps. Default: the flat top of the central platform.
   */
  spawn?: TruckSpawn;
  /**
   * Engine layout. Default: the SELECTED truck's own (src/trucks.ts `selectedEnginePlacement()`
   * — the Willman-pack trucks are front-engined, everything else is the mid-engine kit), so the
   * truck on the track is always the truck the garage is showing. Pass it explicitly only to
   * override that (a probe, an A/B).
   */
  enginePlacement?: EnginePlacement;
}

/**
 * Fallback spawn: the flat top of the central Allegiant platform (x 0, z -12). The terrain under
 * the whole 3.05 m wheelbase is 1.46-1.50 m there. The previous hard-coded (0, y, -14) sat on the
 * south approach slope — the rear axle hung 0.3 m down the grade and the truck rolled away by
 * itself with the brakes released (measured 8.4 mph and rolling at z -19 after 5 s of idle sim).
 */
const SPAWN_FALLBACK: TruckSpawn = { x: 0, y: 1.477, z: -12 };

/** Metres the body is created above its settled ride height, so it drops onto the springs. */
export const SPAWN_RIDE_DROP = 0.30;

export function createTruck(
  scene: THREE.Scene, ctx: PhysicsCtx, mats: Materials,
  inputTuning?: TruckTuning, opts?: TruckBuildOptions,
): Truck {
  const { Jolt, system, bodyInterface } = ctx;
  // Live tuning, sanitised on the way in. Everything below is built from `tuning` rather than
  // from TRUCK, so the truck always starts out running exactly what getTuning() reports and
  // DEFAULT_TUNING (or no 4th argument at all) reproduces the stock truck.
  let tuning: TruckTuning = sanitizeTuning(inputTuning ?? {});
  // ---------- engine layout ----------
  // The truck's own catalog row decides which layout is BUILT (chassisDetail) and it also carries
  // its own weight with it (cgBiasZ — the FRONT_ENGINE_CG_BIAS block): the front-engine trucks are
  // the Willman-pack ones, and a front engine that weighed what a mid engine weighs would be a
  // paint job. `opts.enginePlacement` overrides the catalog (a probe or an A/B only).
  // `let`: the layout FOLLOWS a garage / career pick at runtime — see applyEnginePlacement()
  // (docs/ENGINE-LAYOUT-STALE.md). Everything the layout decides (the chassis detail group, the
  // CG bias and the front-engine axle trim that axleShock() derives from cgBiasZ) is re-applied
  // there, so nothing stays baked to whatever was selected when the page booted.
  let enginePlacement: EnginePlacement =
    opts?.enginePlacement === 'front' || opts?.enginePlacement === 'mid'
      ? opts.enginePlacement
      : selectedEnginePlacement();
  tuning = { ...tuning, cgBiasZ: enginePlacement === 'front' ? FRONT_ENGINE_CG_BIAS : 0 };
  // ---------- driveline ----------
  // The truck's own driveline, if it is not the stock front-open / rear-locked one: the code-side
  // DRIVELINE_OVERRIDES table (trucks.json has no driveline field yet). Only applied when the
  // selected id is IN the table, so an explicit inputTuning from a probe or the panel stands.
  const driveline = drivelineOf(getSelectedTruckId());
  if (driveline) tuning = { ...tuning, diffFrontMode: driveline.front, diffRearMode: driveline.rear };
  const O = TRUCK.originHeight;
  const R = TRUCK.wheelRadius;
  const halfTrack = TRUCK.track / 2;
  const halfBase = TRUCK.wheelbase / 2;
  const BW = TRUCK.bodyWidth;

  // ---------- visual root (local space = Jolt body space) ----------
  const root = new THREE.Group();
  root.name = selectedTruckName();
  scene.add(root);


  // ---------- wheels ----------
  // Each wheel group lives in the hub frame Jolt reports (local X = axle) and holds two sets of
  // parts: the procedural tire + rim + beadlock ring below, and — once the converted Firestone
  // wheel has loaded — the real wheel in their place. The swap only ever touches the children of
  // the group, never the group transform, so the physics keeps driving the same node.
  const tireGeo = makeTireGeometry(R, TRUCK.wheelWidth, 0.345);
  const rimGeo = makeRimGeometry(0.345, TRUCK.wheelWidth);
  const ringGeo = new THREE.TorusGeometry(0.325, 0.022, 8, 36);
  ringGeo.rotateY(Math.PI / 2);
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x2a1140, emissive: 0x8a3cff, emissiveIntensity: 1.6, roughness: 0.35, metalness: 0.4,
  });

  const wheelGroups: THREE.Group[] = [];
  const wheelFallback: THREE.Group[] = [];
  for (let i = 0; i < 4; i++) {
    const g = new THREE.Group();
    g.name = `wheel-${i}`;
    const proc = new THREE.Group();
    proc.name = 'wheel-procedural';
    const tire = new THREE.Mesh(tireGeo, mats.rubber);
    tire.castShadow = true; tire.receiveShadow = true;
    const rim = new THREE.Mesh(rimGeo, mats.rim);
    rim.castShadow = true;
    const ringA = new THREE.Mesh(ringGeo, ringMat); ringA.position.x = TRUCK.wheelWidth * 0.33;
    const ringB = new THREE.Mesh(ringGeo, ringMat); ringB.position.x = -TRUCK.wheelWidth * 0.33;
    proc.add(tire, rim, ringA, ringB);
    g.add(proc);
    root.add(g);
    wheelGroups.push(g);
    wheelFallback.push(proc);
  }

  // ---------- body shell ----------
  // every body-shell part lives in its own group so a converted body model can replace it
  const shellGroup = new THREE.Group();
  shellGroup.name = 'shellGroup';
  root.add(shellGroup);

  const shell = new THREE.Mesh(bodyShellGeometry(O, BW), mats.paint);
  shell.castShadow = true; shell.receiveShadow = true;
  shellGroup.add(shell);

  // The extrusion puts the painted surface (|x| <= BW/2) 0.06 m outside the authored
  // silhouette and the flat flank panels at |x| = BW/2 + bevelThickness, so everything
  // stuck on the body is measured from those planes, not from BW/2.
  const SHELL_X = BW / 2 + 0.05;     // 0.85 m — outer face of the flat flank panel
  const TRIM_X = SHELL_X + 0.012;    // 0.862 m — 12 mm proud of the paint

  // livery decals on both flanks (canvas texture, transparent background), trimmed at the
  // door-window aperture so the graphics stop at the window instead of spanning the opening
  const decalY = 2.44, decalZ = -0.15;
  for (const sx of [1, -1]) {
    // local +X maps to -Z on the right flank and +Z on the left, so the cut-out mirrors
    const xA = sx > 0 ? decalZ - APERTURE.zFront : APERTURE.zRear - decalZ;
    const xB = sx > 0 ? decalZ - APERTURE.zRear : APERTURE.zFront - decalZ;
    const decal = new THREE.Mesh(
      flankDecalGeometry(
        3.9, 1.05,
        [Math.min(xA, xB), Math.max(xA, xB)],
        [APERTURE.yLow - decalY, APERTURE.yHigh - decalY],
      ),
      mats.livery,
    );
    decal.name = sx > 0 ? 'livery-decal-R' : 'livery-decal-L';
    decal.position.set(sx * (SHELL_X + 0.005), decalY - O, decalZ);
    decal.rotation.y = sx * Math.PI / 2;
    shellGroup.add(decal);
  }

  // ---------- mud decals (mats.mudDecal: alpha-tested splatter, polygon-offset) ----------
  const mudGeo = new THREE.PlaneGeometry(3.70, 0.60);
  for (const sx of [1, -1]) {
    const mud = new THREE.Mesh(mudGeo, mats.mudDecal);
    mud.name = sx > 0 ? 'mud-flank-R' : 'mud-flank-L';
    mud.position.set(sx * TRIM_X, 2.06 - O, -0.25);
    mud.rotation.y = sx * Math.PI / 2;
    mud.renderOrder = 2;   // draw after the livery so splatter sits over the paint work
    shellGroup.add(mud);
  }
  // tailgate: the rear panel is the wall at |x| <= 0.80, its face runs
  // z = -2.341 + 0.143 * (y - 2.15), so the decal sits just behind the deepest point.
  const mudTail = new THREE.Mesh(new THREE.PlaneGeometry(1.44, 0.40), mats.mudDecal);
  mudTail.name = 'mud-tailgate';
  mudTail.position.set(0, 2.30 - O, -2.370);
  mudTail.rotation.y = Math.PI;   // faces -Z, out the back
  mudTail.renderOrder = 2;
  shellGroup.add(mudTail);

  // ---------- greenhouse: door-window trim, glass, mirrors ----------
  // The cab interior is the tunnel cut through the shell (see bodyShellGeometry): the
  // aperture measures z 0.24-1.02, y 2.46-2.94 at the flank and closes to z 0.30-0.96,
  // y 2.52-2.88 inside, so the cage and driver are framed by the door windows.
  const trimSill = new THREE.BoxGeometry(0.05, 0.055, 0.92);
  const trimHeader = new THREE.BoxGeometry(0.05, 0.05, 0.92);
  const trimPost = new THREE.BoxGeometry(0.05, 0.56, 0.05);
  const trimMidZ = (APERTURE.zRear + APERTURE.zFront) / 2;
  const trimMidY = (APERTURE.yLow + APERTURE.yHigh) / 2;
  for (const sx of [1, -1]) {
    const sill = new THREE.Mesh(trimSill, mats.frame);
    sill.name = 'window-trim-sill';
    sill.position.set(sx * TRIM_X, APERTURE.yLow - 0.025 - O, trimMidZ);
    const header = new THREE.Mesh(trimHeader, mats.frame);
    header.name = 'window-trim-header';
    header.position.set(sx * TRIM_X, APERTURE.yHigh + 0.025 - O, trimMidZ);
    const bPost = new THREE.Mesh(trimPost, mats.frame);
    bPost.name = 'window-trim-bpost';
    bPost.position.set(sx * TRIM_X, trimMidY - O, APERTURE.zRear - 0.025);
    const aPost = new THREE.Mesh(trimPost, mats.frame);
    aPost.name = 'window-trim-apost';
    aPost.position.set(sx * TRIM_X, trimMidY - O, (APERTURE.zFront + APERTURE.zFrontTop) / 2 + 0.025);
    aPost.rotation.x = -0.165;   // leans with the raked front edge of the aperture
    for (const bar of [sill, header, bPost, aPost]) {
      bar.castShadow = true; bar.receiveShadow = true;
      shellGroup.add(bar);
    }
  }

  // windscreen: the cowl facet of the shell runs through (y 2.606, z 1.434) with normal
  // (0, 0.447, 0.894); the glass is laid 20 mm off it at the same rake, in a dark frame.
  const windshield = new THREE.Group();
  windshield.name = 'windshield';
  windshield.position.set(0, 2.836 - O, 1.342);
  windshield.rotation.x = 1.107;
  const wsGlass = new THREE.Mesh(new THREE.BoxGeometry(1.28, 0.03, 0.28), mats.glass);
  wsGlass.name = 'glass-windshield';
  windshield.add(wsGlass);
  const wsFrameX = new THREE.BoxGeometry(1.34, 0.05, 0.04);
  const wsFrameZ = new THREE.BoxGeometry(0.04, 0.05, 0.36);
  for (const sz of [1, -1]) {
    const bar = new THREE.Mesh(wsFrameX, mats.frame);
    bar.position.set(0, 0.006, sz * 0.16);
    windshield.add(bar);
  }
  for (const sx of [1, -1]) {
    const bar = new THREE.Mesh(wsFrameZ, mats.frame);
    bar.position.set(sx * 0.655, 0.006, 0);
    windshield.add(bar);
  }
  windshield.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
  shellGroup.add(windshield);

  // rear glass: the tailgate wall runs z = -2.341 + 0.143 * (y - 2.15), same slope as
  // rotation.x = 0.142, so the pane lies flat on it with the frame standing proud.
  const rearGlass = new THREE.Group();
  rearGlass.name = 'rear-glass';
  rearGlass.position.set(0, 2.60 - O, -2.267);
  rearGlass.rotation.x = 0.142;
  const rgPane = new THREE.Mesh(new THREE.BoxGeometry(1.24, 0.40, 0.03), mats.glass);
  rgPane.name = 'glass-rear';
  rearGlass.add(rgPane);
  const rgFrameY = new THREE.BoxGeometry(1.30, 0.05, 0.05);
  const rgFrameX = new THREE.BoxGeometry(0.05, 0.50, 0.05);
  for (const sy of [1, -1]) {
    const bar = new THREE.Mesh(rgFrameY, mats.frame);
    bar.position.set(0, sy * 0.225, -0.014);
    rearGlass.add(bar);
  }
  for (const sx of [1, -1]) {
    const bar = new THREE.Mesh(rgFrameX, mats.frame);
    bar.position.set(sx * 0.645, 0, -0.014);
    rearGlass.add(bar);
  }
  rearGlass.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
  shellGroup.add(rearGlass);

  // door mirrors on the A-pillar: visual only, they stand ~0.09 m proud of the 0.80 m collider
  const mirrorArmGeo = new THREE.BoxGeometry(0.06, 0.028, 0.028);
  const mirrorHeadGeo = new THREE.BoxGeometry(0.045, 0.15, 0.09);
  const mirrorFaceGeo = new THREE.BoxGeometry(0.032, 0.11, 0.012);
  for (const sx of [1, -1]) {
    const arm = new THREE.Mesh(mirrorArmGeo, mats.frame);
    arm.name = 'mirror-arm';
    arm.position.set(sx * (SHELL_X + 0.035), 2.72 - O, 1.10);
    arm.castShadow = true;
    const head = new THREE.Mesh(mirrorHeadGeo, mats.paintDark);
    head.name = 'mirror-head';
    head.position.set(sx * (SHELL_X + 0.043), 2.72 - O, 1.10);
    head.castShadow = true;
    const face = new THREE.Mesh(mirrorFaceGeo, mats.chrome);
    face.name = 'mirror-face';
    face.position.set(sx * (SHELL_X + 0.043), 2.72 - O, 1.048);
    shellGroup.add(arm, head, face);
  }

  // ---------- driver + roll cage, seen through the door windows ----------
  const driverMat = new THREE.MeshStandardMaterial({ color: 0x121419, roughness: 0.85, metalness: 0.1 });
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.13, 18, 14), mats.paintDark);
  helmet.name = 'driver-helmet';
  helmet.position.set(0, 2.70 - O, 0.60);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.17, 0.06, 0.03), mats.accent);
  visor.name = 'driver-visor';
  visor.position.set(0, 2.72 - O, 0.715);
  const shoulders = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.28, 0.30), driverMat);
  shoulders.name = 'driver-shoulders';
  shoulders.position.set(0, 2.50 - O, 0.60);
  const seatBack = new THREE.Mesh(new THREE.BoxGeometry(0.50, 0.52, 0.12), driverMat);
  seatBack.name = 'driver-seat';
  seatBack.position.set(0, 2.62 - O, 0.40);
  helmet.castShadow = true; helmet.receiveShadow = true;
  shoulders.castShadow = true; shoulders.receiveShadow = true;
  shellGroup.add(helmet, visor, shoulders, seatBack);

  // roll cage: main hoop behind the seat, A-pillar legs, door bars (low tube segments)
  const cageMain = new THREE.Mesh(tubeCurve([
    [-0.52, 2.34 - O, 0.36], [-0.50, 2.64 - O, 0.32], [-0.36, 2.82 - O, 0.31],
    [0, 2.85 - O, 0.31],
    [0.36, 2.82 - O, 0.31], [0.50, 2.64 - O, 0.32], [0.52, 2.34 - O, 0.36],
  ], 0.03, 12), mats.frame);
  cageMain.name = 'cage-main-hoop';
  cageMain.castShadow = true;
  shellGroup.add(cageMain);
  for (const sx of [1, -1]) {
    const leg = new THREE.Mesh(tubeCurve([
      [sx * 0.46, 2.30 - O, 1.02], [sx * 0.48, 2.60 - O, 0.96], [sx * 0.45, 2.80 - O, 0.88],
    ], 0.03, 8), mats.frame);
    leg.name = 'cage-a-pillar';
    const door = new THREE.Mesh(tubeCurve([
      [sx * 0.50, 2.56 - O, 0.34], [sx * 0.52, 2.58 - O, 0.64], [sx * 0.48, 2.62 - O, 0.92],
    ], 0.028, 8), mats.frame);
    door.name = 'cage-door-bar';
    leg.castShadow = true; door.castShadow = true;
    shellGroup.add(leg, door);
  }

  // grille, headlights (purple LED), bumpers
  // The shell's nose wall sits at z ~ 2.37-2.38, so the grille and lamps are mounted on
  // that face rather than buried 50 mm inside it.
  const grille = new THREE.Mesh(new THREE.BoxGeometry(BW * 0.78, 0.30, 0.07), mats.chrome);
  grille.position.set(0, 2.28 - O, 2.365);
  shellGroup.add(grille);
  const ledMat = new THREE.MeshStandardMaterial({
    color: 0x1a0a30, emissive: 0x9a55ff, emissiveIntensity: 1.1, roughness: 0.25, metalness: 0.2,
  });
  const lampHousing = new THREE.MeshStandardMaterial({ color: 0x1b1d22, roughness: 0.5, metalness: 0.6 });
  for (const sx of [-0.52, 0.52]) {
    const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.155, 0.09, 22), lampHousing);
    housing.rotation.x = Math.PI / 2;
    housing.position.set(sx, 2.36 - O, 2.36);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.125, 0.125, 0.02, 22), ledMat);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(sx, 2.36 - O, 2.412);
    shellGroup.add(housing, lens);
  }
  const bumperF = new THREE.Mesh(new THREE.BoxGeometry(BW + 0.1, 0.16, 0.14), mats.chrome);
  bumperF.position.set(0, 2.02 - O, 2.33);
  const bumperR = bumperF.clone();
  bumperR.position.set(0, 1.96 - O, -2.30);
  shellGroup.add(bumperF, bumperR);
  // tail lights + rear plate
  const tailMat = new THREE.MeshStandardMaterial({ color: 0x3a0508, emissive: 0xd41a1a, emissiveIntensity: 1.0, roughness: 0.4 });
  for (const sx of [-0.56, 0.56]) {
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.16, 0.05), tailMat);
    tail.position.set(sx, 2.18 - O, -2.36);
    shellGroup.add(tail);
  }
  const plate = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.24, 0.03), mats.chrome);
  plate.position.set(0, 1.98 - O, -2.33);
  shellGroup.add(plate);

  // ---------- hood pins + hinges ----------
  // The hood/top wall runs y ~ 2.62 at z 1.66 and 2.60 at z 2.0, so the pin plates sit
  // on those heights with the pins standing 33 mm proud.
  const pinGeo = new THREE.CylinderGeometry(0.024, 0.024, 0.05, 12);
  const pinPlateGeo = new THREE.BoxGeometry(0.075, 0.012, 0.075);
  for (const sx of [-0.60, 0.60]) {
    for (const [pinY, pinZ] of [[2.643, 1.66], [2.620, 2.00]]) {
      const pin = new THREE.Mesh(pinGeo, mats.chrome);
      pin.name = 'hood-pin';
      pin.position.set(sx, pinY - O, pinZ);
      pin.castShadow = true;
      const plate = new THREE.Mesh(pinPlateGeo, mats.frame);
      plate.name = 'hood-pin-plate';
      plate.position.set(sx, pinY - O - 0.014, pinZ);
      shellGroup.add(pin, plate);
    }
  }
  const hingeGeo = new THREE.BoxGeometry(0.14, 0.035, 0.07);
  for (const sx of [-0.58, 0.58]) {
    const hinge = new THREE.Mesh(hingeGeo, mats.frame);
    hinge.name = 'hood-hinge';
    hinge.position.set(sx, 2.670 - O, 1.45);
    hinge.castShadow = true;
    shellGroup.add(hinge);
  }

  // ---------- roof clearance-light bar ----------
  // Roof line measured at y 3.137 (z 1.0) and 3.170 (z 0.9); rail + four amber pods sit
  // on it with the pod tops level with the highest point of the roof (3.22).
  const amberMat = new THREE.MeshStandardMaterial({
    color: 0xffb020, emissive: 0xff9200, emissiveIntensity: 1.7, roughness: 0.32, metalness: 0.1,
  });
  const lightBar = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.045, 0.06), mats.chrome);
  lightBar.name = 'light-bar';
  lightBar.position.set(0, 3.155 - O, 1.00);
  lightBar.castShadow = true;
  shellGroup.add(lightBar);
  const podHousingGeo = new THREE.BoxGeometry(0.155, 0.085, 0.11);
  const podLensGeo = new THREE.BoxGeometry(0.12, 0.05, 0.02);
  for (const px of [-0.42, -0.14, 0.14, 0.42]) {
    const pod = new THREE.Mesh(podHousingGeo, lampHousing);
    pod.name = 'light-pod';
    pod.position.set(px, 3.1775 - O, 1.02);
    pod.castShadow = true;
    const lens = new THREE.Mesh(podLensGeo, amberMat);
    lens.name = 'light-pod-lens';
    lens.position.set(px, 3.1775 - O, 1.083);
    shellGroup.add(pod, lens);
  }

  // blown methanol big block + bug-catcher scoop through the hood
  const hoodY = 2.58 - O;
  const blowerCase = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.30, 0.74), mats.chrome);
  blowerCase.position.set(0, hoodY + 0.10, 1.70);
  const blowerLid = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.12, 0.80), mats.chrome);
  blowerLid.position.set(0, hoodY + 0.32, 1.70);
  const scoopBase = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.10, 0.62), mats.chrome);
  scoopBase.position.set(0, hoodY + 0.50, 1.74);
  const scoopMouthA = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.30, 20), mats.chrome);
  scoopMouthA.rotation.x = Math.PI / 2;
  scoopMouthA.position.set(-0.17, hoodY + 0.70, 1.78);
  const scoopMouthB = scoopMouthA.clone(); scoopMouthB.position.x = 0.17;
  const intakeMat = new THREE.MeshStandardMaterial({ color: 0x0a0a0c, roughness: 0.9, metalness: 0.1 });
  const intakeA = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.02, 20), intakeMat);
  intakeA.rotation.x = Math.PI / 2; intakeA.position.set(-0.17, hoodY + 0.70, 1.93);
  const intakeB = intakeA.clone(); intakeB.position.x = 0.17;
  shellGroup.add(blowerCase, blowerLid, scoopBase, scoopMouthA, scoopMouthB, intakeA, intakeB);

  // zoomie headers, 3 per side
  for (const sx of [-1, 1]) {
    for (let k = 0; k < 3; k++) {
      const z0 = 1.42 - k * 0.34;
      const pipe = new THREE.Mesh(tubeCurve([
        [sx * 0.50, 2.05 - O, z0], [sx * (BW / 2 + 0.06), 2.14 - O, z0 - 0.05],
        [sx * (BW / 2 + 0.20), 2.44 - O, z0 - 0.16], [sx * (BW / 2 + 0.14), 2.72 - O, z0 - 0.26],
      ], 0.052), mats.chrome);
      pipe.castShadow = true;
      shellGroup.add(pipe);
    }
  }

  // ---------- tube frame ----------
  const frameMat = mats.frame;
  for (const sx of [-0.42, 0.42]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.16, 4.35), frameMat);
    rail.position.set(sx, 1.52 - O, 0.02);
    rail.castShadow = true;
    root.add(rail);
  }
  for (const z of [-1.75, -0.6, 0.55, 1.7]) {
    const cross = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.10, 0.10), frameMat);
    cross.position.set(0, 1.52 - O, z);
    root.add(cross);
  }
  for (const z of [0.55, -1.2]) {
    const hoop = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.045, 8, 20, Math.PI), mats.frame);
    hoop.position.set(0, 1.60 - O, z);
    root.add(hoop);
  }

  // ---------- running gear (updated from wheel transforms each frame) ----------
  const axleGeo = new THREE.CylinderGeometry(0.085, 0.085, TRUCK.track + 0.30, 18);
  axleGeo.rotateZ(Math.PI / 2);
  const axles: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    const axle = new THREE.Mesh(axleGeo, mats.frame);
    axle.castShadow = true;
    root.add(axle);
    axles.push(axle);
  }

  // Coilover mesh: with 0.20..1.02 m of suspension length the live frame-to-hub span runs
  // ≈0.57 m (full bump) to ≈1.09 m (full droop), so the mesh is authored 0.80 m long and simply
  // stretches/squashes in Y. 10 turns keeps the coil pitch the same as the old 7-turn 0.52 m spring.
  const springLen = 0.80;
  const springGeo = makeSpringGeometry(0.085, springLen, 10, 0.017);
  const springs: THREE.Mesh[] = [];
  for (let i = 0; i < 4; i++) {
    const s = new THREE.Mesh(springGeo, mats.spring);
    s.castShadow = true;
    root.add(s);
    springs.push(s);
  }

  const linkLen = 1.0;
  const linkGeo = new THREE.CylinderGeometry(0.032, 0.032, linkLen, 8);
  const links: THREE.Mesh[][] = [[], []];
  for (let i = 0; i < 8; i++) {
    const l = new THREE.Mesh(linkGeo, mats.chrome);
    root.add(l);
    links[i < 4 ? 0 : 1].push(l);
  }
  const shaftGeo = new THREE.CylinderGeometry(0.055, 0.055, 1.0, 10);
  const shafts: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    const s = new THREE.Mesh(shaftGeo, mats.chrome);
    root.add(s);
    shafts.push(s);
  }

  // ---------- Jolt vehicle ----------
  // ANTI-SNAG CHASSIS. A single 0.92 x 0.68 x 2.10 slab centred on the body origin put the
  // underside 0.71 m off the ground — below the 0.84 m wheel centre — so every car, ramp lip and
  // berm the tires climbed also hooked the chassis and stopped the truck dead. Three rounded
  // boxes instead (half width 0.80, half length 1.95 overall, was 0.92 x 2.10):
  //   belly : the only box that reaches down to body y = -0.39, i.e. 1.00 m above the ground at
  //           ride height — clear of the wheel centres so the TIRES do the riding over;
  //   nose  : short bumper box, bottom 1.30 m above ground, ends at z = 1.95 while the front
  //           tire reaches z = 2.36, so the tire is always the leading edge of the truck;
  //   tail  : mirror of the nose.
  // Convex radius 0.12 m (was 0.06) rounds every edge so nothing can catch on a lip.
  const chassisBoxes = [
    // [halfX, halfY, halfZ] then [centreX, centreY, centreZ] in body space (origin = susp attach)
    { h: [0.80, 0.52, 1.30], c: [0, 0.13, 0], r: 0.12 },      // belly: y -0.39 .. +0.65 (1.00 .. 2.04 m up)
    { h: [0.74, 0.30, 0.65], c: [0, 0.21, 1.30], r: 0.12 },   // nose:  y -0.09 .. +0.51, z 0.65 .. 1.95
    { h: [0.74, 0.30, 0.65], c: [0, 0.21, -1.30], r: 0.12 },  // tail:  y -0.09 .. +0.51, z -1.95 .. -0.65
  ];
  // SHELL HULL: the box the visible body lives in, so the paint can never sink into the dirt.
  //
  // The three boxes above describe how the truck RIDES (they reach 0.80 m below the rocker line and
  // 1.07 m short of the bumpers), and the visible body is none of that: measured off the mounted
  // Beam-Monsters panel van in the running scene (18 900 shell vertices walked in body space) it is
  // x +-0.967, y 0.410..1.898, z -2.587..+2.590 — 1.934 m wide, 1.489 m tall, 5.18 m long. Against
  // the ride boxes alone the shell hung 0.167 m out on each flank, 0.640 m out at each bumper and
  // 1.248 m out over the roof: support-function sweep over 1 800 directions, the worst protrusion
  // was +1.342 m, and a truck dropped onto its lid on flat dirt came to rest with the roof 1.246 m
  // UNDER the terrain surface (measured live; the same test now ends 0.000 m).
  //
  // Four rounded boxes cover it exactly — every shell vertex is inside the union (0 of 9 459
  // outside, worst 0.1 mm), and the collider is only 3.6 mm proud of the paint in the tightest
  // direction. They are stacked on top of the ride boxes rather than replacing them: the lowest
  // point of the whole shape is still the belly at 1.00 m above ground, so the way the truck rides
  // over cars, ramp lips and berms is untouched. Convex radius 0.04 m keeps them tight to the art.
  const shellBoxes = [
    { h: [0.967, 0.744, 1.850], c: [0, 1.154, -0.500], r: 0.04 },  // cab + bed  y 0.410..1.898, z -2.350..1.350
    { h: [0.965, 0.440, 0.500], c: [0, 0.845, 1.850], r: 0.04 },   // hood       y 0.405..1.285, z  1.350..2.350
    { h: [0.790, 0.375, 0.170], c: [0, 0.820, 2.420], r: 0.04 },   // nose tip   y 0.445..1.195, z  2.250..2.590
    { h: [0.925, 0.505, 0.145], c: [0, 1.100, -2.445], r: 0.04 },  // tail       y 0.595..1.605, z -2.590..-2.300
  ];
  // FLANK SKIDS: what a truck lying on its side actually rests on is its TYRES, not its paint.
  //
  // Measured on the flank (8 s hold, no input, page loop frozen): the collider used to come to
  // rest on the 0.967 m shell hull, which put the body origin 1.00 m above the dirt while the
  // tyre envelope reaches 1.905 m — the tires were buried ~0.9 m, the wheel-ray mounts sat inside
  // the terrain, and the contact that touched first was the shell's flank corner. The reaction
  // from that corner is what rolled the truck straight back onto its wheels: 92 deg -> upright in
  // 0.50 s at 4.38 rad/s with a 0.46 m hop, 105 deg 4.69 rad/s, 120 deg 4.03 rad/s, and it is
  // NOT the suspension (springs to zero reproduces it).
  //
  // So the flank gets its own colliders, on the TYRE ENVELOPE. Track 2.7178 m + wheel width
  // 1.0922 m puts the outer sidewall at 1.3589 + 0.5461 = 1.9050 m; the skids reach 1.8600 m —
  // 45 mm inside the tyre so the truck's driving width never grows past its own tires, and the
  // tyre art sinks at most 45 mm into the dirt when it rests on its side.
  //
  // Two elements per side, both spanning x 1.60..1.86, convex radius 0.04 like the shell hull:
  //   rail : y 0.35..1.25, z -0.80..0.80 — beside the body between the axles, 1.74 m above ground
  //          at ride height, i.e. it cannot touch flat dirt, a rut, a car or a ramp lip;
  //   pads : y -0.39..0.35, z +-0.90..2.30 — inside each wheel well. The underside of the pads is
  //          the belly plane (y -0.39 = 1.00 m above ground at ride), so the lowest point of the
  //          whole collider is unchanged and the way the truck rides over cars and berms is
  //          untouched; laterally they sit inside the tyre envelope, where the tyre is anyway.
  //
  // THE Y SPAN IS THE WHOLE POINT — it has to hold the CENTRE OF MASS, not the paint. Measured
  // live (`body.GetShape().GetCenterOfMass()`): the COM is at body (0, -0.1222, 0). A rail placed
  // up the body side (y 0.35..0.95, as first sketched) leaves the COM 0.47 m OUTSIDE the support
  // polygon, so the truck still rolls back onto its wheels — the flop just happens slower. With
  // the support spanning y -0.39..1.25 the flat 90 deg rest is stable, and the two edge-pivot
  // tipping angles are atan((com.y - -0.39)/1.86) = 8.2 deg toward the wheels (81.8 deg, so a
  // 92 deg placement settles back to 90 instead of falling over onto its wheels) and
  // atan((1.25 - com.y)/1.86) = 36.4 deg toward the roof (126.4 deg, so a 120 deg placement rolls
  // back to 90 instead of rolling over onto its lid).
  //
  // Nothing about mass, COM or inertia moves: the skids are collision geometry only. The COM is
  // the RIDE-box COM + cgOffset (the OffsetCenterOfMassShape subtracts whatever FULL_COM is now),
  // the mass is overridden, and the inertia is pinned to `referenceInverseInertia`.
  const SKID_X = 1.86;        // outer face, 45 mm inside the 1.9050 m tyre envelope
  const SKID_T = 0.26;        // thickness
  const skidBoxes = [
    // [halfX, halfY, halfZ] then [centreX, centreY, centreZ]
    // flank rail, both sides: y 0.35..1.25, z -0.80..0.80
    { h: [SKID_T / 2, 0.45, 0.80], c: [+(SKID_X - SKID_T / 2), 0.80, 0], r: 0.04 },
    { h: [SKID_T / 2, 0.45, 0.80], c: [-(SKID_X - SKID_T / 2), 0.80, 0], r: 0.04 },
    // tyre-envelope pads in each wheel well: y -0.39..0.35, z 0.90..2.30 and -2.30..-0.90
    { h: [SKID_T / 2, 0.37, 0.70], c: [+(SKID_X - SKID_T / 2), -0.02, 1.60], r: 0.04 },
    { h: [SKID_T / 2, 0.37, 0.70], c: [-(SKID_X - SKID_T / 2), -0.02, 1.60], r: 0.04 },
    { h: [SKID_T / 2, 0.37, 0.70], c: [+(SKID_X - SKID_T / 2), -0.02, -1.60], r: 0.04 },
    { h: [SKID_T / 2, 0.37, 0.70], c: [-(SKID_X - SKID_T / 2), -0.02, -1.60], r: 0.04 },
  ];
  const chassisBoxesFull = [...chassisBoxes, ...shellBoxes, ...skidBoxes];
  const noRot = Jolt.Quat.prototype.sIdentity();

  const compoundOf = (boxes: { h: number[]; c: number[]; r: number }[]): any => {
    const compound = new Jolt.StaticCompoundShapeSettings();
    for (const b of boxes) {
      const sub = new Jolt.BoxShapeSettings(new Jolt.Vec3(b.h[0], b.h[1], b.h[2]), b.r, null);
      compound.AddShape(new Jolt.Vec3(b.c[0], b.c[1], b.c[2]), noRot, sub, 0);
    }
    return compound;
  };
  /** Centre of mass of a compound, in body space, before any tuning CG shift. */
  const shapeCom = (boxes: { h: number[]; c: number[]; r: number }[]) => {
    const c = compoundOf(boxes).Create().Get().GetCenterOfMass();
    return { x: c.GetX(), y: c.GetY(), z: c.GetZ() };
  };

  /**
   * Chassis collider for a given centre-of-mass offset. A factory rather than a one-off because
   * the COM is the only tuning value Jolt cannot write onto a live body: there is no runtime
   * setter for it, so `applyTuning` swaps in a freshly built shape instead (same boxes, new
   * OffsetCenterOfMassShape) with SetShape(..., inUpdateMassProperties = false), which leaves the
   * mass and inertia tensor alone and only moves the COM.
   *
   * The shell hull sits ~0.63 m above and 0.13 m aft of the ride boxes' own centre of mass, so the
   * offset is measured against the RIDE boxes: the body ends up with exactly the COM the truck has
   * always had (ride-box COM + cgY), and `cgOffset` keeps meaning what the tuning panel says.
   * Measured both ways in this build: ride COM y +0.158, full COM y +0.784 / z -0.134.
   */
  let RIDE_COM = { x: 0, y: 0, z: 0 };
  let FULL_COM = { x: 0, y: 0, z: 0 };
  try {
    RIDE_COM = shapeCom(chassisBoxes);
    FULL_COM = shapeCom(chassisBoxesFull);
  } catch (err) {
    console.warn('[truck] compound COM probe failed — shell hull keeps the legacy COM', err);
  }
  const makeChassisShape = (cgY: number, cgZ = 0): any => {
    // COM stays on the frame (offset 0, was +0.02): the mass sits ~1.40 m off the ground, under the
    // collider volume, so the tall soft body still resists tipping — and body.GetPosition() is then
    // exactly the body origin the visuals are authored around. DEFAULT_TUNING.cgOffset = -0.28 m is
    // the stock value: lower CG, resists roll-over without killing articulation.
    //
    // `cgZ` is the LONGITUDINAL CG (the mid-engine key, see axleShareFront). It moves the COM aft
    // along the frame, which is what splits the static load: with the springs carrying the split
    // that the same number derives, the truck still sits LEVEL at the design ride height (the two
    // front corners push 12.74 kN, the two rear 13.96 kN, and the moments about the CG balance).
    //
    // THE CALLER PASSES `effectiveCgZ(tuning)`, NOT `tuning.cgZ` — the engine layout's bias has to
    // reach the COLLIDER, not just the spring maths. `axleShock()` derives the corner load from
    // effectiveCgZ (cgZ + cgBiasZ), so a front-engine truck whose shape was built from the plain
    // cgZ had its front corners charged ~1.5 kN too hard and its rear ~1.5 kN too soft against a
    // body that still carried 47.7 / 52.3: the gas columns simply re-balanced to the COM's own
    // split (measured 47.0 / 53.0, front sitting 0.04 m high) and the flag was a paint job.
    const offShapeSettings = new Jolt.OffsetCenterOfMassShapeSettings(
      new Jolt.Vec3(
        RIDE_COM.x - FULL_COM.x,
        RIDE_COM.y - FULL_COM.y + cgY,
        RIDE_COM.z - FULL_COM.z + cgZ,
      ),
      compoundOf(chassisBoxesFull),
    );
    return offShapeSettings.Create();
  };
  let shapeResult: any = makeChassisShape(tuning.cgOffset, effectiveCgZ(tuning));
  const chassisShape = shapeResult.Get();

  /**
   * Inverse inertia of the RIDE boxes alone, at `mass` — the tensor every handling number in this
   * file was tuned on. The shell hull multiplies the raw inertia about x/y by 1.6 and about z by
   * 2.1 (measured: 6 570 / 5 958 / 1 594 -> 10 506 / 10 070 / 3 389 kg m2 at 5 443 kg), which would
   * slow every yaw and roll response, so the finished body is pinned back to this. The collision
   * shape changes, the rotational dynamics do not.
   *
   * IT IS MEASURED ABOUT THE SAME COM THE BODY HAS, so both CG keys move it by the parallel-axis
   * term (Jolt shifts the tensor when the offset shape moves the COM). Measured on this build with
   * cgOffset -0.28 / cgZ 0, in BODY axes (x = lateral = pitch, y = up = yaw, z = forward = roll):
   *   Ixx 6,278 / Iyy 6,570 / Izz 1,914 kg m²   (GetInverseInertiaDiagonal() returns them in
   *   DESCENDING order with a 180 deg rotation in the axis (1,1,0) — 6,570 / 6,278 / 1,914 is the
   *   same tensor, and reading those three as pitch/yaw/roll is what the earlier audit did.)
   * Moving the COM 0.07 m aft adds m dx² = 5,443 x 0.0049 = 26.7 kg m² to the PITCH and YAW terms
   * and nothing to roll: 6,305 / 6,597 / 1,914. The tensor is a uniform-density one (the ride
   * boxes), so it does not know where the engine is and cannot show the real mid-engine pitch
   * inertia falling — what it does show is the reference point moving. See the report.
   */
  const referenceInverseInertia = (cgY: number, mass: number, cgZ = 0) => {
    const off = new Jolt.OffsetCenterOfMassShapeSettings(new Jolt.Vec3(0, cgY, cgZ), compoundOf(chassisBoxes));
    const sr = off.Create();
    const bcs = new Jolt.BodyCreationSettings(
      sr.Get(), new Jolt.RVec3(0, 0, 0), noRot, Jolt.EMotionType_Dynamic, LAYER_MOVING,
    );
    bcs.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    bcs.mMassPropertiesOverride.mMass = mass;
    const scratch = bodyInterface.CreateBody(bcs);          // created, never added to the world
    const mp = scratch.GetMotionProperties();
    const d = mp.GetInverseInertiaDiagonal();
    const r = mp.GetInertiaRotation();
    const invI = new Jolt.Vec3(d.GetX(), d.GetY(), d.GetZ());
    const rot = new Jolt.Quat(r.GetX(), r.GetY(), r.GetZ(), r.GetW());
    bodyInterface.DestroyBody(scratch.GetID());
    return { invI, rot };
  };

  const spawnPoint = opts?.spawn ?? SPAWN_FALLBACK;
  const spawn = new Jolt.RVec3(spawnPoint.x, spawnPoint.y + O + SPAWN_RIDE_DROP, spawnPoint.z);
  const bodySettings = new Jolt.BodyCreationSettings(
    chassisShape, spawn, Jolt.Quat.prototype.sIdentity(), Jolt.EMotionType_Dynamic, LAYER_MOVING,
  );
  bodySettings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
  bodySettings.mMassPropertiesOverride.mMass = TRUCK.mass * tuning.massScale;
  bodySettings.mFriction = 0.35;
  // The vehicle must never fall asleep: Jolt's wheel forces do not wake a sleeping body.
  bodySettings.mAllowSleeping = false;
  // Continuous collision detection for the chassis. Jolt's HeightFieldShape is infinitely thin,
  // so a discrete body that moves more than its own thickness in one step (a phone stepping
  // several catch-up steps, a big landing onto a ramp face) can pass straight through the dirt
  // and fall out of the world. LinearCast sweeps the shape along its motion vector instead.
  // Guarded: a binding without the field keeps the discrete default.
  try {
    if (Jolt.EMotionQuality_LinearCast !== undefined) {
      bodySettings.mMotionQuality = Jolt.EMotionQuality_LinearCast;
    }
  } catch (e) {
    console.warn('[truck] CCD (mMotionQuality) unavailable', e);
  }
  const body = bodyInterface.CreateBody(bodySettings);
  // The shell hull is a bigger shape, so Jolt's CalculateInertia gave it a bigger tensor: pin the
  // body back onto the ride-box tensor (same mass, same COM). Guarded — a binding that cannot do
  // this keeps the shape-derived inertia, and the truck still drives.
  try {
    const ref = referenceInverseInertia(tuning.cgOffset, TRUCK.mass * tuning.massScale, effectiveCgZ(tuning));
    const mp = body.GetMotionProperties();
    if (mp && ref) mp.SetInverseInertia(ref.invI, ref.rot);
  } catch (err) {
    console.warn('[truck] inertia pin skipped — shell hull keeps its own inertia', err);
  }
  bodyInterface.AddBody(body.GetID(), Jolt.EActivation_Activate);

  const vehicle = new Jolt.VehicleConstraintSettings();
  vehicle.mUp = new Jolt.Vec3(0, 1, 0);
  vehicle.mForward = new Jolt.Vec3(0, 0, 1);
  vehicle.mMaxPitchRollAngle = Math.PI; // rollovers must be possible
  vehicle.mWheels.clear();

  const wheelDefs = [
    { x: +halfTrack, z: +halfBase, steer: TRUCK.frontSteer, name: 'FL' },
    { x: -halfTrack, z: +halfBase, steer: TRUCK.frontSteer, name: 'FR' },
    { x: +halfTrack, z: -halfBase, steer: 0, name: 'BL' },
    { x: -halfTrack, z: -halfBase, steer: 0, name: 'BR' },
  ];

  const wheelSettings: any[] = [];
  /**
   * Base (full-lock) steer angle per wheel. setSteerMode() owns the rear pair, TRUCK.frontSteer
   * owns the front pair, and updateSuspension() multiplies both by steerSpeedScale(speed) every
   * step so the lock the driver gets is trimmed with road speed (see STEER_* above).
   */
  const steerBase = [TRUCK.frontSteer, TRUCK.frontSteer, 0, 0];
  /**
   * INDEPENDENT REAR STEER override (setRearSteer): null = the rear pair follows the steer mode's
   * steerBase, a number -1..+1 = the rear pair points that way (see updateSteering).
   */
  let rearSteerOverride: number | null = null;
  // Per-axle geometry for this build (25 in front / 30 in rear at the stock travel setting).
  const axleRearGeom = axleGeomFor(strokeRearOf(tuning));
  const axleFrontGeom = axleGeomFor(strokeFrontOf(tuning));
  for (const d of wheelDefs) {
    const w = new Jolt.WheelSettingsWV();
    // wheelDefs is FL, FR, BL, BR, so the front axle is the pair with z > 0
    const front = d.z > 0;
    const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
    const radius = tireRadius(psi);
    const grip = gripScale(psi);
    w.mPosition = new Jolt.Vec3(d.x, 0, d.z);
    w.mRadius = radius;
    w.mWidth = TRUCK.wheelWidth;
    w.mMaxSteerAngle = d.steer;
    // PER-AXLE TRAVEL (see the geometry block at the top): 25 in front / 30 in rear, both riding
    // at 0.553 m. Jolt's own min/max are the axle's bump stop and limiting strap; the hard stops
    // in updateSuspension() are what actually enforce them.
    const axleG = front ? axleFrontGeom : axleRearGeom;
    w.mSuspensionMinLength = axleG.suspMin;
    w.mSuspensionMaxLength = axleG.suspMax;
    // Jolt's `mSuspensionPreloadLength` is the lever the secant stiffness is taken over at full
    // droop; it is not a preload and it is not tuned (see the GAS SHOCK block).
    w.mSuspensionPreloadLength = TRUCK.suspPreload;
    w.mInertia = 0.5 * TRUCK.wheelMass * radius * radius;
    w.mAngularDamping = 0.15;
    w.mMaxBrakeTorque = BRAKE_TORQUE_WHEEL;
    w.mMaxHandBrakeTorque = d.z < 0 ? 5000 : 0;

    // GAS SHOCK (no coil — see the gas-shock block above). The spring Jolt solves is written by
    // updateSuspension() every physics step from the wheel's live travel: here we only prime it
    // with the secant stiffness at the ride length, so the very first step (before drive() has
    // run) is already the right spring.
    const spring = w.mSuspensionSpring;
    const primeAxle = axleShock(front, tuning, 0);
    spring.mMode = Jolt.ESpringMode_StiffnessAndDamping;
    spring.mStiffness = primeAxle.kRideNm;                  // primed at the ride length, refined per step
    spring.mDamping = 0;                                    // the shock's valving is the per-step force

    // Grip curves, scaled by tire pressure and by the surface (see the TYRE GRIP block: the curve
    // peak is the SQUARE of the mu the tyre gets on the dirt, because Jolt combines the two by sqrt).
    // 8 psi and surfaceGrip 1.00 — the stock truck — is 1.05 long / 0.90 lat mu on the ground.
    writeFrictionCurve(w.mLongitudinalFriction, FRICTION_LONGITUDINAL_ORIGINAL, grip * surfaceFrictionScale(tuning.surfaceGrip, true));
    writeFrictionCurve(w.mLateralFriction, FRICTION_LATERAL_ORIGINAL, grip * surfaceFrictionScale(tuning.surfaceGrip, false));

    vehicle.mWheels.push_back(w);
    wheelSettings.push(w);
  }

  // controller: engine + 3-speed auto + 4WD diffs
  const ctrl = new Jolt.WheeledVehicleControllerSettings();
  ctrl.mEngine.mMaxTorque = TRUCK.fMaxTorque * tuning.engineTorqueScale;
  ctrl.mEngine.mMinRPM = TRUCK.idleRPM;
  ctrl.mEngine.mMaxRPM = TRUCK.maxRPM;
  // SUPERCHARGED, not turbocharged — see the ENGINE block at the top of this file for why these
  // three numbers are what they are (the measured rev times and the wheelspin they fix are in it).
  ctrl.mEngine.mInertia = ENGINE_INERTIA;
  ctrl.mEngine.mAngularDamping = ENGINE_ANGULAR_DAMPING;
  const tq = ctrl.mEngine.mNormalizedTorque;
  tq.Clear();
  // X is rpm / mMaxRPM (0..1), Y is the fraction of mMaxTorque. Blown-540 curve (see TORQUE_CURVE):
  // nearly full torque just off idle (0.945 at the 1200 rpm idle, 0.95 by 1820), flat 1.00 from
  // 2800 to 6000, then 0.95 at 7000 / 0.89 at 7500 / 0.86 at the 7600 rpm redline so the limiter is
  // a soft ceiling rather than a cliff — 1,500 hp at 7,500 rpm (0.89 x 1600 N m = 1050 lb-ft).
  for (const [rpm, y] of TORQUE_CURVE) tq.AddPoint(rpm / TRUCK.maxRPM, y);

  ctrl.mTransmission.mMode = Jolt.ETransmissionMode_Auto;
  ctrl.mTransmission.mGearRatios.clear();
  for (const g of TRUCK.gearRatios) ctrl.mTransmission.mGearRatios.push_back(g);
  ctrl.mTransmission.mReverseGearRatios.clear();
  // REVERSE RATIO IS NEGATIVE ON PURPOSE. This Jolt build's VehicleTransmission::GetCurrentRatio()
  // returns the reverse ratio exactly as it was pushed (measured: gear -1 reported ratio +2.18),
  // so a positive 2.18 — the number that has been here since the truck was written — put POSITIVE
  // torque on the wheels: selecting reverse drove the truck forwards (22 mph in "reverse" from a
  // standstill, and the reason holding S only ever braked and crept). Pushed as -2.18 the same
  // gear reports ratio -2.18 and the truck backs up: 8.9 mph at 1 s, 12.8 mph at 1.33 s, 20.2 mph
  // at 2 s from a standstill. Forward (gear 1, ratio 2.46) is untouched.
  ctrl.mTransmission.mReverseGearRatios.push_back(-TRUCK.reverseRatio);
  // Shift a little earlier (6650 -> 6300) and quicker: a shift is GEAR_SWITCH_TIME of zero clutch
  // torque plus a CLUTCH_RELEASE_TIME clutch release (0.07 + 0.06 s now; 0.14 + 0.10 s before the
  // 1500 N·m tune). The release is the window where the engine is NOT connected to the wheels, so
  // it is the one part of a shift where the rpm can run away from the tire speed: measured 6878
  // rpm against 4103 rpm at the wheels in the old 0.44 s window, 6300 / 3800 on the 0.24 s one,
  // and with the 0.07 s switch the free-rev is ~1000 rpm so a launch still touches the limiter
  // only once, exactly as it did before.
  // THE GEARING IS THE REAL ONE NOW (see TRUCK.gearRatios / diffRatio): Powerglide 1.82 / 1.00,
  // 6.20 axle x 3.52 planetary hubs = 21.82:1, 66 in tyres. 7,600 rpm in 2nd = 68.4 mph, in 1st
  // = 37.6 mph; cruise at 30 mph is 3,336 rpm in 2nd, 6,072 in 1st.
  ctrl.mTransmission.mShiftUpRPM = SHIFT_UP_RPM;
  ctrl.mTransmission.mShiftDownRPM = SHIFT_DOWN_RPM;
  ctrl.mTransmission.mSwitchTime = GEAR_SWITCH_TIME;
  ctrl.mTransmission.mClutchReleaseTime = CLUTCH_RELEASE_TIME;
  ctrl.mTransmission.mSwitchLatency = 0.02;
  ctrl.mTransmission.mClutchStrength = CLUTCH_STRENGTH;

  ctrl.mDifferentials.clear();
  const front = new Jolt.VehicleDifferentialSettings();
  front.mLeftWheel = WHEEL_FL; front.mRightWheel = WHEEL_FR;
  front.mDifferentialRatio = tuning.finalDrive;
  // THE AXLE'S DIFFERENTIAL IS THE TUNING'S NOW — see the DIFFERENTIALS block. Stock is an OPEN
  // front axle (Jolt: FLT_MAX, a fixed 50/50 torque split at any speed difference) and a LOCKED
  // rear (Jolt: alpha = 1 past a 5 % hub difference, so the torque all goes to the slower rear
  // wheel). Both ends used to be 1.3 — a spool on each axle past a 30 % difference, which is the
  // reason a donut could not rotate: a locked front axle drags both fronts at one speed and one of
  // them has to scrub. NOTE for anyone chasing a spin: Jolt redirects LSD torque to the SLOWER
  // wheel, so the closed-throttle converter drag used to land on ONE wheel. The drag is a body
  // force at the contact patches now (see the CONVERTER_COAST_TORQUE note in drive()), so this
  // stays the traction setting it was tuned to be — do not undo that by routing drag through here.
  front.mLeftRightSplit = 0.5;
  front.mLimitedSlipRatio = diffLimitedSlipRatio(tuning.diffFrontMode, tuning.diffFrontLsdRatio);
  front.mEngineTorqueRatio = 0.5;
  ctrl.mDifferentials.push_back(front);
  const rear = new Jolt.VehicleDifferentialSettings();
  rear.mLeftWheel = WHEEL_BL; rear.mRightWheel = WHEEL_BR;
  rear.mDifferentialRatio = tuning.finalDrive;
  rear.mLeftRightSplit = 0.5;
  rear.mLimitedSlipRatio = diffLimitedSlipRatio(tuning.diffRearMode, tuning.diffRearLsdRatio);
  rear.mEngineTorqueRatio = 0.5;
  ctrl.mDifferentials.push_back(rear);
  // The CENTRE diff: 50/50 torque to the two axles, with Jolt's own bias-to-the-slower-axle law
  // past `diffCentreLsdRatio` (1.40, as it has always been — 1.6 -> 1.4 was "bias torque to the
  // slower axle sooner"). Read that tuning key's comment for the measurement that says NOT to make
  // it a fixed 50/50 at any speed: it costs 20 % of the donut's yaw in this truck.
  ctrl.mDifferentialLimitedSlipRatio = centreLimitedSlipRatio(tuning.diffCentreLsdRatio);

  vehicle.mController = ctrl;

  // Anti-roll bars: Jolt applies impulse = (left length - right length) * mStiffness * dt, so
  // mStiffness acts like a spring in N/m between the two sides of an axle. 11000/8000 against a
  // 43.6 kN/m main spring coupled the left and right wheels so hard that lifting one wheel rolled
  // the whole truck; 3000/2200 is ≈11 % of the wheel rate, so a corner can climb a car and the
  // other three stay planted (front bar is stiffer than the rear, as on the real truck).
  vehicle.mAntiRollBars.clear();
  const barF = new Jolt.VehicleAntiRollBar();
  barF.mLeftWheel = WHEEL_FL; barF.mRightWheel = WHEEL_FR;
  barF.mStiffness = swayDiffFromKnmRad(tuning.antiRollFront);
  const barR = new Jolt.VehicleAntiRollBar();
  barR.mLeftWheel = WHEEL_BL; barR.mRightWheel = WHEEL_BR;
  barR.mStiffness = swayDiffFromKnmRad(tuning.antiRollRear);
  vehicle.mAntiRollBars.push_back(barF);
  vehicle.mAntiRollBars.push_back(barR);

  const constraint = new Jolt.VehicleConstraint(body, vehicle);
  // Second argument is the convex radius as a FRACTION of the tire radius (Jolt default 0.05), not
  // metres: 0.12 -> a 0.10 m round on the tire's shoulders, so a tread can roll over a ramp lip or
  // a fender edge instead of butting square against it.
  constraint.SetVehicleCollisionTester(new Jolt.VehicleCollisionTesterCastCylinder(LAYER_MOVING, 0.12));
  system.AddConstraint(constraint);
  // The JS binding needs the constraint registered as a physics step listener explicitly.
  const stepListener = new Jolt.VehicleConstraintStepListener(constraint);
  system.AddStepListener(stepListener);
  const controller = Jolt.castObject(constraint.GetController(), Jolt.WheeledVehicleController);

  const wheelRight = new Jolt.Vec3(1, 0, 0);
  const wheelUp = new Jolt.Vec3(0, 1, 0);

  // The live engine and transmission handles drive() talks to every step (rpm limiter, overrun).
  const engine = controller.GetEngine();
  const transmission = controller.GetTransmission();
  /** Seconds of fuel cut left on the rev limiter (see drive()). */
  let limiterCut = 0;
  /** Whether the wheel brake torque is currently at the lock-up value (see BRAKE_TORQUE_*). */
  let brakesLocked = false;
  // ---- the power-brake / converter preload state (docs/CONVERTER-PRELOAD.md) ----
  /** Seconds the power-brake state has been held continuously (0 the step it lets go). */
  let preloadT = 0;
  /** 0..1 build toward the stall: clamp(preloadT / PRELOAD_BUILD_TIME). Presentation signal. */
  let preloadFrac = 0;
  /** True while the 36000 N·m/wheel brake is ENGAGED (past the dwell, wheels held locked). */
  let preloadHold = false;
  /** 0..1 the `preloadFrac` that survives a release for PRELOAD_ECHO_TIME — audio/HUD only. */
  let preloadEcho = 0;
  /** Which brake torque the four wheels are carrying: 0 = normal, 1 = preload, 2 = lock-up. */
  let brakeTorqueState = 0;

  // ---------- mechanical damage: the levers (src/damage.ts) ----------
  // The damage model owns a wear value per subsystem and turns it into the numbers below. Every
  // one of them is a lever this file already had — nothing about the vehicle is rebuilt, and the
  // headless `__MJ.stepSim` path goes through exactly the same drive()/updateWheels() code.
  // `attachDamage()` lets the caller (main.ts) hand over the model's own struct, so the two are
  // the same object and there is no per-step copy.
  let damage: TruckDamageHooks = {
    power: 1, misfireGate: 1, rpmDip: 0, stalled: false,
    steerOffset: [0, 0, 0, 0], steerAuthority: 1,
    clutchScale: 1, shiftScale: 1, rearTorqueRatio: 0.5, rearSplit: 0.5, frontSplit: 0.5,
    radiusScale: [1, 1, 1, 1], gripScale: [1, 1, 1, 1],
    travelScale: [1, 1, 1, 1], drag: [0, 0, 0, 0],
    wheelLost: [false, false, false, false],
    tireFlat: [false, false, false, false],
    linkSteer: 0, linkYaw: 0,
    popBurst: [0, 0, 0, 0],
    grind: 0, sputter: 0, backfire: 0,
  };
  /** The tyre radius the tuning asks for, per wheel — damage scales this, never the reverse. */
  const baseRadius = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) baseRadius[i] = wheelSettings[i].mRadius;
  /** Last values pushed into Jolt, so a healthy truck writes nothing at all. */
  const dl = {
    power: -1, clutch: -1, shift: -1, rearRatio: -1, split: -1,
    radius: [-1, -1, -1, -1], grip: [-1, -1, -1, -1], travel: [-1, -1, -1, -1],
    frontSplit: -1,
  };
  /** Set by drive(): true while the limiter's fuel cut is active (the damage model counts hits). */
  let limiterCutActive = false;
  /** Last idle floor pushed into Jolt (see the mMinRPM lever in drive()). */
  let minRpmSet = TRUCK.idleRPM;
  /** 1/s: how fast a stalled crank spins down (multiplicative, see drive()). */
  const STALL_SPINDOWN = 8;
  /** A fallen wheel's drag in the dirt: N per m/s of corner slip, and the cap on that force. */
  const DRAG_FORCE_K = 800;
  const DRAG_FORCE_CAP = 4000;
  /** The converter's coupling for THIS step, N m per rad/s of slip (see the loose-converter block
   *  at the top of the file): drive() softens it while the pedal is released, applyDamageLevers()
   *  pushes it, and it is CLUTCH_STRENGTH whenever the driver is on the throttle. */
  let converterClutch = CLUTCH_STRENGTH;
  /**
   * THE IMPELLER (crank) SPEED — the converter model's own state, rpm (see the ON-THROTTLE block
   * at the top of this file). With the pedal down the crank is NOT Jolt's: this file integrates
   * `I dw/dt = T_engine - T_pump` and writes the result into Jolt every step (SetCurrentRPM), so
   * the crank is free to flash to the converter's stall while the wheels are still slow. Every
   * other branch (a lift, the limiter's overrun, a stall, neutral) writes its own decay with
   * SetCurrentRPM as it always did, and drive() reads the written value back at the end, so this
   * is the crank speed in every state. telemetry() reports IT rather than Jolt's engine value,
   * which lags by one step of Jolt's own integration.
   */
  let impellerRpm = TRUCK.idleRPM;
  /** Engine-braking force for this step (N) — one equal share at every contact patch. */
  let coastDrag = 0;
  /** Reused Jolt Vec3 for that force (a WASM object per step is far too costly). */
  const coastDragVec = new Jolt.Vec3(0, 0, 0);
  /** Last mShiftDownRPM pushed into Jolt (the loose converter rewrites the shift point per step). */
  let shiftDownSet = SHIFT_DOWN_RPM;
  /** Last mShiftUpRPM pushed into Jolt (the up shift is the driver's rule now — see SHIFT_UP_*_RPM). */
  let shiftUpSet = SHIFT_UP_RPM;
  /** THE DRIVER'S LATCH: the tach said the gear was done and the box has not taken it yet.
   *  A threshold alone is not enough — Jolt's own gate only opens for the instant a tyre bites (see
   *  the driver's-shift note in drive()), so the decision has to be remembered and held until the
   *  change happens. Cleared when the crank falls KICK_HYST of the way back down or the gear moves. */
  let shiftUpLatch = false;
  /** THE DRIVER'S OWN SHIFT, s: Jolt's auto box will not change up while a driven tyre is slipping,
   *  so when the rule above has spoken the gear is WRITTEN the way the manual lever writes it — the
   *  box's own mSwitchTime of zero clutch friction, then its mClutchReleaseTime ramp (both are
   *  already scaled by damage.shiftScale, see applyDamageLevers). These count the two ramps down. */
  let driverShiftT = 0;
  let driverShiftReleaseT = 0;
  let driverShiftReleaseDur = 0;
  /** Gear the driver's shift is writing: 2 on the 1→2 bang, 1 when a held spin kicks back down. */
  let driverShiftGear = 2;
  /** True while the crank is decoupled from the wheels (latched on a lift, cleared on re-coupling). */
  let converterOpen = false;

  // ---------- MANUAL GEARBOX state (src/shift.ts owns the setting, the gate and the shifter) ----
  // The box's mode is switched in drive(): Manual/DOWN_BLOCK/UP_BLOCK while the setting is on, the
  // automatic schedule otherwise. All four are per-truck, so the AI truck (racing.ts) can never be
  // dragged into the player's manual gear.
  /** True while THIS truck is running the manual box (player truck AND the setting on). */
  let manualOn = false;
  /** The gear currently written into the box (-1 reverse, 0 neutral, 1, 2). */
  let manualGear: number = 1;
  /** Seconds of zero-clutch dead time left on the shift in progress. */
  let manualShiftT = 0;
  /** Seconds of clutch RELEASE left after that dead time, and its full length (the ramp's divisor). */
  let manualReleaseT = 0;
  let manualReleaseDur = CLUTCH_RELEASE_TIME;
  /** The clutch friction written into the box this step (0 = drive disconnected). */
  let manualFriction = 1;

  /**
   * Push the damage levers onto the live vehicle. Writes only what changed, so a healthy truck
   * costs a handful of comparisons per step and the model is free when the player turns damage off.
   */
  function applyDamageLevers(): void {
    const d = damage;
    // ---- engine power (torque) ----
    const powerTarget = TRUCK.fMaxTorque * tuning.engineTorqueScale * Math.max(0, Math.min(1, d.power));
    if (Math.abs(powerTarget - dl.power) > 1e-3) {
      engine.mMaxTorque = powerTarget;
      dl.power = powerTarget;
    }
    // ---- clutch: a slipping clutch is a weaker mClutchStrength, and every shift takes longer ----
    // ...and with the pedal released the converter itself is the looser of the two (converterClutch).
    const clutch = Math.min(CLUTCH_STRENGTH * Math.max(0.02, Math.min(1, d.clutchScale)), converterClutch);
    if (Math.abs(clutch - dl.clutch) > 1e-3) {
      transmission.mClutchStrength = clutch;
      dl.clutch = clutch;
    }
    const sw = GEAR_SWITCH_TIME * Math.max(1, d.shiftScale);
    if (Math.abs(sw - dl.shift) > 1e-4) {
      transmission.mSwitchTime = sw;
      transmission.mClutchReleaseTime = CLUTCH_RELEASE_TIME * Math.max(1, d.shiftScale);
      dl.shift = sw;
    }
    // ---- driveline: how much torque reaches the rear diff, and its left/right split ----
    const diffs = controller.GetDifferentials();
    if (diffs && diffs.size() >= 2) {
      const rearRatio = Math.max(0, Math.min(1, d.rearTorqueRatio));
      if (Math.abs(rearRatio - dl.rearRatio) > 1e-4) {
        diffs.at(0).mEngineTorqueRatio = 1 - rearRatio;   // front takes the rest (0.5/0.5 stock)
        diffs.at(1).mEngineTorqueRatio = rearRatio;
        dl.rearRatio = rearRatio;
      }
      const split = Math.max(0.05, Math.min(0.95, d.rearSplit));
      if (Math.abs(split - dl.split) > 1e-4) {
        diffs.at(1).mLeftRightSplit = split;
        dl.split = split;
      }
      const frontSplit = Math.max(0.05, Math.min(0.95, d.frontSplit));
      if (Math.abs(frontSplit - dl.frontSplit) > 1e-4) {
        diffs.at(0).mLeftRightSplit = frontSplit;
        dl.frontSplit = frontSplit;
      }
    }
    // ---- wheels: a collapsed hub is a tiny radius (the corner drops onto the dirt) and no grip ----
    let visDirty = false;
    for (let i = 0; i < 4; i++) {
      const rs = Math.max(0.05, Math.min(1, d.radiusScale[i]));
      if (Math.abs(rs - dl.radius[i]) > 1e-3) {
        visDirty = true;
        const radius = baseRadius[i] * rs;
        wheelSettings[i].mRadius = radius;
        wheelSettings[i].mInertia = 0.5 * TRUCK.wheelMass * radius * radius;
        dl.radius[i] = rs;
      }
      // a collapsed corner cannot reach the ground: its travel shrinks with the hub
      const ts = Math.max(0.05, Math.min(1, d.travelScale[i]));
      if (Math.abs(ts - dl.travel[i]) > 1e-3) {
        const baseMax = (i === WHEEL_FL || i === WHEEL_FR) ? axleFront.geom.suspMax : axleRear.geom.suspMax;
        wheelSettings[i].mSuspensionMaxLength = baseMax * ts;
        dl.travel[i] = ts;
      }
      const gs = Math.max(0.02, Math.min(1, d.gripScale[i]));
      if (Math.abs(gs - dl.grip[i]) > 1e-3) {
        const front = i === WHEEL_FL || i === WHEEL_FR;
        const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
        const grip = gripScale(psi) * gs;
        writeFrictionCurve(wheelSettings[i].mLongitudinalFriction, FRICTION_LONGITUDINAL_ORIGINAL, grip * surfaceFrictionScale(tuning.surfaceGrip, true));
        writeFrictionCurve(wheelSettings[i].mLateralFriction, FRICTION_LATERAL_ORIGINAL, grip * surfaceFrictionScale(tuning.surfaceGrip, false));
        dl.grip[i] = gs;
      }
    }
    // a flat draws smaller so the wheel guard does not lift the truck to clear a full tyre
    if (visDirty) applyWheelVisualScale();
  }

  /** One smoke puff at a hub on the step that tyre pops. Cleared here so it fires once. */
  const popQ = new THREE.Quaternion();
  const popL = new THREE.Vector3();
  function emitTirePops(): void {
    const bursts = damage.popBurst;
    if (!bursts) return;
    let any = false;
    for (let i = 0; i < 4; i++) if (bursts[i] > 0) { any = true; break; }
    if (!any) return;
    const bq = body.GetRotation();
    const bp = body.GetPosition();
    popQ.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    const px = bp.GetX(), py = bp.GetY(), pz = bp.GetZ();
    for (let i = 0; i < 4; i++) {
      if (!(bursts[i] > 0)) continue;
      bursts[i] = 0;
      const trn = constraint.GetWheelLocalTransform(i, wheelRight, wheelUp);
      const tr = trn.GetTranslation();
      popL.set(tr.GetX(), tr.GetY(), tr.GetZ()).applyQuaternion(popQ);
      puffTirePop(px + popL.x, py + popL.y + 0.2, pz + popL.z);
    }
  }

  // ---------- gas shocks: the per-step spring + damper fit ----------
  // Jolt's wheel spring is linear and its damping is one constant, so the nitrogen bypass shock's
  // real character is written onto those numbers every physics step (see the gas-shock and
  // suspension-blending blocks at the top of the file). Called from drive(), which main.ts runs
  // once per fixed step *before* the world is stepped, so the spring the solver sees is the one
  // for this step's travel.
  /**
   * The two axles' shock packages (see axleShock). Rebuilt whenever the tuning changes — they are
   * the gas charge, the gas volume, the damping coefficients and the bump-stop geometry for a
   * corner, all derived from the tuning and the researched geometry. Per corner the only extra is
   * that corner's ride-height trim.
   */
  let axleFront: AxleShock = axleShock(true, tuning, tuning.rideTrimFL);
  let axleRear: AxleShock = axleShock(false, tuning, tuning.rideTrimBL);
  let valves: ValveSet = valveSet(tuning);
  /** Per-corner shock package (front pair, then rear pair) — rebuilt by syncShocks(). */
  let axleCorner: AxleShock[] = [axleFront, axleFront, axleRear, axleRear];
  function syncShocks(): void {
    const trims = [tuning.rideTrimFL, tuning.rideTrimFR, tuning.rideTrimBL, tuning.rideTrimBR];
    axleFront = axleShock(true, tuning, trims[0]);
    const frontR = axleShock(true, tuning, trims[1]);
    axleRear = axleShock(false, tuning, trims[2]);
    const rearR = axleShock(false, tuning, trims[3]);
    axleCorner = [axleFront, frontR, axleRear, rearR];
    valves = valveSet(tuning);
  }
  syncShocks();
  /** Low-passed suspension length per wheel — the travel the spring actually reads. Primed at the
   *  ride length, so a truck that has just spawned is already carrying its weight. */
  const filtLen = [0, 1, 2, 3].map(() => TRUCK.suspRide);
  /** The filtered length at the previous step, for the shaft speed. */
  const prevFiltLen = [0, 1, 2, 3].map(() => TRUCK.suspRide);
  /** Low-passed shaft speed per wheel, m/s, positive while the shock is compressing. */
  const shaftVel = [0, 0, 0, 0];
  /** The RAW shaft-closing rate per wheel, m/s: the unfiltered ray delta over one step. Only the
   *  hard stops read it (the spring and the damper read the filtered travel and speed). */
  const rawLenVel = [0, 0, 0, 0];
  /** The raw length at the previous step, for that rate. */
  const prevRawLen = [0, 1, 2, 3].map(() => TRUCK.suspRide);
  /** Contact blend per wheel: 0 = in the air, 1 = loaded (see CONTACT_TAU_IN / _OUT). */
  const contactBlend = [0, 0, 0, 0];
  /** The numbers the last step commanded (see Truck.suspDiag). */
  const suspDiag = {
    upY: 1, side: 1, antiRoll: 1, pivot: 0,
    len: [TRUCK.suspMaxFront, TRUCK.suspMaxFront, TRUCK.suspMaxRear, TRUCK.suspMaxRear],
    filtLen: [TRUCK.suspRide, TRUCK.suspRide, TRUCK.suspRide, TRUCK.suspRide],
    shaftVel: [0, 0, 0, 0],
    gas: [0, 0, 0, 0],
    damper: [0, 0, 0, 0],
    k: [0, 0, 0, 0],
    contact: [0, 0, 0, 0],
    path: [0, 0, 0, 0],
    // The 1:1 additions: where in the stroke the corner is, the bypass zone multiplier the damper
    // actually ran, the bump stop's own force, and the hard stop's impulse this step.
    frac: [0, 0, 0, 0],
    zone: [0, 0, 0, 0],
    bump: [0, 0, 0, 0],
    stop: [0, 0, 0, 0],
    // the 4-link anti-squat forces this step, N: [front axle, rear axle] (see LINK_ANTISQUAT)
    linkAs: [0, 0],
  };
  /** Scratch vector for the damper force (one per truck, no per-step allocation). */
  const damperForceVec = new Jolt.Vec3(0, 0, 0);
  /** Scratch vector for the roll damper's torque (see ROLL_DAMPING). */
  const rollTorqueVec = new Jolt.Vec3(0, 0, 0);
  /** Scratch vector for the bent 4-link's yaw pull (src/damage.ts `linkYaw`). */
  const linkYawVec = new Jolt.Vec3(0, 0, 0);
  /** Scratch vectors for the 4-link anti-squat term (see the LINK_ANTISQUAT block). */
  const linkAsVec = new Jolt.Vec3(0, 0, 0);
  const linkAsPoint = new Jolt.RVec3(0, 0, 0);
  /** m/s of forward speed at which the 4-link's pull torque is fully applied. Mirrors
   *  `DAMAGE.link.yawRefSpeed` (src/damage.ts) — kept local so truck.ts never imports the model. */
  const LINK_PULL_REF_SPEED = 9.0;
  /** Cap on that speed term, so a flat-out run cannot get a runaway pull. */
  const LINK_PULL_MAX_GAIN = 1.35;
  /** Scratch vector + point for a fallen wheel's drag in the dirt (see the wheel-damage block). */
  const dragVec = new Jolt.Vec3(0, 0, 0);
  const dragPointJ = new Jolt.RVec3(0, 0, 0);
  const dragP = new THREE.Vector3();
  /** Filter coefficients: recomputed whenever the fixed step length changes (setTruckStepDt).
   *  `alphaDt` is the step they were built for, so a preset change between two steps is picked
   *  up on the very next one — never mixed inside a step. */
  let alphaDt = 0;
  let ALPHA_LEN = 1 - Math.exp(-SUSP_STEP_DT / SUSP_LEN_TAU);
  let ALPHA_VEL = 1 - Math.exp(-SUSP_STEP_DT / SUSP_VEL_TAU);
  let ALPHA_C_IN = 1 - Math.exp(-SUSP_STEP_DT / CONTACT_TAU_IN);
  let ALPHA_C_OUT = 1 - Math.exp(-SUSP_STEP_DT / CONTACT_TAU_OUT);
  alphaDt = SUSP_STEP_DT;
  function syncFilterAlphas(): void {
    if (alphaDt === SUSP_STEP_DT) return;
    alphaDt = SUSP_STEP_DT;
    ALPHA_LEN = 1 - Math.exp(-SUSP_STEP_DT / SUSP_LEN_TAU);
    ALPHA_VEL = 1 - Math.exp(-SUSP_STEP_DT / SUSP_VEL_TAU);
    ALPHA_C_IN = 1 - Math.exp(-SUSP_STEP_DT / CONTACT_TAU_IN);
    ALPHA_C_OUT = 1 - Math.exp(-SUSP_STEP_DT / CONTACT_TAU_OUT);
  }

  /** Reused body frame for the fallen-wheel drag (no per-step allocation). */
  const bodyPos = new THREE.Vector3();
  const bodyQuat = new THREE.Quaternion();

  /** Reused Jolt Vec3 for the yaw-stability torque. */
  const yawStabVec = new Jolt.Vec3(0, 0, 0);
  /** Ground point under the COM for the donut speed bleed (see applySpinPivot). */
  const spinPivotPoint = new Jolt.RVec3(0, 0, 0);
  /**
   * Yaw stability (see the YAW_STAB block): when the truck yaws faster than the tyres could hold,
   * a torque about its own up axis takes the excess back out. Nothing is applied below 6 m/s, in
   * the air, or with the body on its side.
   */
  function applyYawStability(): void {
    let n = 0;
    for (let i = 0; i < 4; i++) if (constraint.GetWheel(i).HasContact()) n++;
    if (n < 2) return;
    const bq = body.GetRotation();
    const qx = bq.GetX(), qy = bq.GetY(), qz = bq.GetZ(), qw = bq.GetW();
    // the body's up axis in world space
    const ux = 2 * (qx * qy + qw * qz);
    const uy = 1 - 2 * (qx * qx + qz * qz);
    const uz = 2 * (qy * qz - qw * qx);
    if (uy < 0.5) return;                       // on its side / upside down: not this module's job
    const lv = body.GetLinearVelocity();
    const v = Math.hypot(lv.GetX(), lv.GetZ());
    const av = body.GetAngularVelocity();
    const yawRate = av.GetX() * ux + av.GetY() * uy + av.GetZ() * uz;
    // A held full-lock spin is a donut the driver is asking for. The cornering cap below
    // pulls yaw back to μ g / v, which at 15-20 mph is ~1 rad/s — a lunge, not a spin.
    // Measured with the cap left on: yaw peaked near 4 rad/s and collapsed as the truck
    // ran out. Wheels straight is unchanged (the 30-45 mph slide this assist is for).
    // Above 40 mph a locked-wheel slide is still governed. A damper that only trimmed the
    // excess above 2.6 was measured too: the body slip still ran to 90° and the speed
    // still died, and the median yaw got worse, so it is not applied.
    if (Math.abs(truck.lastInput.right) > 0.60 && Math.abs(truck.lastInput.forward) > 0.50
        && v < 18) return;
    if (v < YAW_STAB_V0) return;
    const blend = Math.min(1, (v - YAW_STAB_V0) / (YAW_STAB_V1 - YAW_STAB_V0));
    // what the driver asked for: the kinematic yaw rate of the front wheels, capped at what the
    // tyres can hold — a real turn never needs more than mu g / v, so anything above it is a slide
    const delta = constraint.GetWheel(WHEEL_FL).GetSteerAngle();
    const rKin = v * Math.tan(delta) / TRUCK.wheelbase;
    // The grip cap follows the TYRE (see the TYRE GRIP block): it is the lateral mu the truck has
    // on this surface right now, so a grippier surface lets the assist allow a quicker turn and a
    // slick one stops it holding a yaw rate the tyres cannot use. The psi factor multiplies the
    // curve, so its square root is what lands on the ground.
    const muG = Math.max(0.2, tuning.surfaceGrip * YAW_STAB_MU * Math.sqrt(gripScale(tuning.tirePressureFront)));
    const rGrip = muG * 9.81 / v;
    const rTarget = Math.max(-rGrip, Math.min(rGrip, rKin));
    const err = yawRate - rTarget;
    if (Math.abs(err) < 0.04) return;
    const tq = -Math.max(-YAW_STAB_MAX, Math.min(YAW_STAB_MAX, err * YAW_STAB_K)) * blend;
    yawStabVec.Set(ux * tq, uy * tq, uz * tq);
    body.AddTorque(yawStabVec);
  }

  /**
   * Held full-lock spin. A moderate pedal is kept in the slow pocket (see
   * SPIN_PIVOT_*): drag opposes horizontal speed and a yaw torque fills a
   * spin that is short of SPIN_PIVOT_YAW. A pinned pedal is not dragged
   * back to 6 mph — past ~12-15 mph the hold is gone, and the yaw torque
   * stops once the body is rolling so it cannot fight the roll. Nothing
   * here runs with the wheel centred or in the air.
   */
  function applySpinPivot(): void {
    const steer = truck.lastInput.right;
    const pedal = truck.lastInput.forward;
    if (!(Math.abs(steer) > 0.85 && pedal > 0.40)) return;
    let n = 0;
    for (let i = 0; i < 4; i++) if (constraint.GetWheel(i).HasContact()) n++;
    if (n < 2) return;
    const bq = body.GetRotation();
    const qx = bq.GetX(), qy = bq.GetY(), qz = bq.GetZ(), qw = bq.GetW();
    const ux = 2 * (qx * qy + qw * qz);
    const uy = 1 - 2 * (qx * qx + qz * qz);
    const uz = 2 * (qy * qz - qw * qx);
    // Already going over: the assist is done. Letting go here is what allows
    // a fast donut's lean to pass ~0.7 and finish the roll.
    if (!(uy > 0.72)) return;
    const lv = body.GetLinearVelocity();
    const vx = lv.GetX(), vz = lv.GetZ();
    const v = Math.hypot(vx, vz);
    if (typeof body.AddForce !== 'function') return;
    const pedalAmt = smoothBlend(pedal, 0.40, 1.0);
    const steerAmt = smoothBlend(Math.abs(steer), 0.85, 1.0);
    const pedalBlend = pedalAmt;
    const hold = 1 - pedalBlend * (1 - SPIN_PIVOT_PIN_DRAG);
    const release = 1 - smoothBlend(v, SPIN_PIVOT_RELEASE_LO, SPIN_PIVOT_RELEASE_HI);
    const dragScale = hold * release;
    // Speed bleed only while the truck is still slow and upright. Once the spin
    // is up, nothing pulls it back — there is no yaw-rate cap and no 6 mph wall.
    if (v > SPIN_PIVOT_V && v < 8 && dragScale > 0.02) {
      const excess = v - SPIN_PIVOT_V;
      let f = excess * SPIN_PIVOT_DRAG_K * dragScale * pedalAmt * steerAmt;
      const cap = SPIN_PIVOT_DRAG_MAX * dragScale;
      if (f > cap) f = cap;
      const inv = 1 / v;
      yawStabVec.Set(-vx * inv * f, 0, -vz * inv * f);
      // At the ground, not the COM: a rearward force at axle height cancels the drive
      // force's nose-up couple instead of leaving the tilt guard to catch a wheelie.
      const com = body.GetCenterOfMassPosition();
      spinPivotPoint.Set(com.GetX(), com.GetY() - 1.15, com.GetZ());
      body.AddForce(yawStabVec, spinPivotPoint);
    }
    // The wheels pick the direction. A (steer < 0) yaws positive on this truck.
    // Never follow a slide that started the other way — that is the spin that
    // ran opposite the tyres.
    const dir = -Math.sign(steer);
    const av = body.GetAngularVelocity();
    const yawRate = av.GetX() * ux + av.GetY() * uy + av.GetZ() * uz;
    // Roll about the body's forward axis. The yaw add keeps pushing in the
    // wheel direction with no speed ceiling, and it stops once the body is rolling.
    const fy = 2 * (qy * qz - qw * qx);
    const pitch = Math.asin(Math.max(-1, Math.min(1, fy)));
    const roll = Math.acos(Math.max(-1, Math.min(1, uy / Math.max(0.25, Math.cos(pitch)))));
    if (roll < SPIN_PIVOT_ROLL_OFF && typeof body.AddTorque === 'function') {
      // Only a little ahead of the spin already happening. From a stop that
      // lead is a nudge; it grows as the truck is rotating and as the pedal
      // goes down. It never closes the whole gap to the ceiling in one step.
      const spin = Math.max(0, yawRate * dir);
      const lead = (0.22 + 1.05 * pedalAmt) * (0.12 + 0.88 * Math.min(1, spin / 4));
      const aimCap = 1.6 + 8.5 * pedalAmt;
      const wanted = Math.min(aimCap, spin + lead);
      const short = dir * wanted - yawRate;
      if (short * dir > 0.04) {
        const gain = (9000 + 28000 * pedalAmt) * steerAmt;
        let tq = short * gain;
        const cap = (14000 + 70000 * pedalAmt) * steerAmt;
        if (tq > cap) tq = cap;
        else if (tq < -cap) tq = -cap;
        yawStabVec.Set(ux * tq, uy * tq, uz * tq);
        body.AddTorque(yawStabVec);
      }
    }
    // Fast pinned donut: roll moment about the forward axis, in the direction
    // the body is already leaning (centrifugal). Fades as upY falls so it
    // cannot fight a roll that is already going over, and it is zero in the
    // slow pocket.
    const pin = smoothBlend(pedal, SPIN_ROLL_PEDAL, 0.98);
    const fast = smoothBlend(v, SPIN_ROLL_V0, SPIN_ROLL_V1);
    const stillUp = smoothBlend(uy, 0.72, 0.94);
    const mag = SPIN_ROLL_TQ * pin * fast * stillUp;
    if (mag > 800 && Math.abs(yawRate) > 0.35 && typeof body.AddTorque === 'function') {
      const upX = 2 * (qx * qy - qw * qz);
      const upZ = 2 * (qw * qx + qy * qz);
      const fx = 2 * (qx * qz + qw * qy);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      const rx = uy * fz - upZ * fy;
      const ry = upZ * fx - upX * fz;
      const rz = upX * fy - uy * fx;
      const lean = upX * rx + uy * ry + upZ * rz;
      const lvx = lv.GetX(), lvy = lv.GetY(), lvz = lv.GetZ();
      const lat = lvx * rx + lvy * ry + lvz * rz;
      const sgn = Math.sign(Math.abs(lean) > 0.04 ? lean : (lat || -steer));
      // Positive torque about forward tilts +up toward -right, so oppose `lean`.
      const tqR = -sgn * mag;
      yawStabVec.Set(fx * tqR, fy * tqR, fz * tqR);
      body.AddTorque(yawStabVec);
    }
  }

  // ---- hard-stop scratch (solved after the corner loop, see applyHardStops) ---------------------
  const stopGain = [0, 0, 0, 0];      // side*loadPath gate per corner, 0 = not armed
  const stopDir = [0, 0, 0, 0];       // +1 = bottoming out, -1 = on the strap
  const stopAllow = [0, 0, 0, 0];     // m/s the shaft may still close this step
  const stopKe = [0, 0, 0, 0];        // 1 / effective mass at that contact point, kg^-1
  const stopN = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const stopR = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const stopImp = [0, 0, 0, 0];
  const stopPoint = new Jolt.RVec3(0, 0, 0);
  const stopVec = new Jolt.Vec3(0, 0, 0);

  /**
   * THE HARD STOP: the bottom of the bump-stop travel, and ONLY that end (see the note above
   * STOP_PEN for the measured reason the top-out strap clamp is not here).
   *
   * Why this exists at all: a gas spring cannot make a hard stop. The old model had a "solid
   * rubber" 220 kN asymptote and a wheel that went 51 mm PAST its stop at a 4 m drop (measured),
   * and Jolt clamps the ray length at maxLength but nothing at minLength.
   *
   * What it is: a unilateral velocity constraint at each contact point, solved the way any contact
   * solver solves one — the body's closing speed at that point along the shock axis may not exceed
   * what the travel left allows over STOP_LEAD steps, the impulse is J = dv / K with
   * K = 1/m + (r x n)^T I^-1 (r x n) the effective inverse mass of the body THERE, and the four
   * corners are iterated (Gauss-Seidel, STOP_PASSES) because a flat landing is one coupled system:
   * solved one corner at a time, each corner would remove the whole closing speed and the truck
   * would be kicked as if it had hit a wall. Measured on this build: AddImpulse() updates the
   * body's linear and angular velocity immediately, so each pass sees what the last one did.
   *
   * It is gated by the SAME sideSpringBlend and loadPathBlend as the spring: a truck on its flank
   * has buried wheels whose ray reads 0 m, and those must not be shoved (that is the 6.1 m /
   * 8.9 rad/s throw the load-path blend was written for).
   */
  function applyHardStops(): void {
    const dt = SUSP_STEP_DT;
    const sideNow = suspDiag.side;
    let armed = 0;
    for (let i = 0; i < 4; i++) {
      stopGain[i] = 0; stopDir[i] = 0; stopImp[i] = 0;
      const g = sideNow * suspDiag.path[i];
      if (g <= 0.02) continue;
      const wheel = constraint.GetWheel(i);
      if (!wheel.HasContact()) continue;
      const ax = axleCorner[i];
      // THE RAY IS ONE STEP BEHIND. Jolt casts the wheel rays inside the step, so the length this
      // step can read is the one from the previous ray cast: at a 10 m/s landing that is 8 cm of
      // travel already committed. The stop therefore works on the PREDICTED length (the raw ray
      // delta times one step), which is what makes the arrest land on the stop instead of past it.
      const L = wheel.GetSuspensionLength() - rawLenVel[i] * dt;
      const minLen = ax.geom.suspMin;
      // The arm window has to cover a whole step of travel at the speed the shaft is closing at,
      // or a 10 m/s landing can jump from "not near the stop" to "past it" in one step. The RAW
      // ray delta is used, not the 18/25 ms filtered speed: on a landing the filter lags by ~25 ms.
      const win = Math.max(STOP_WINDOW, Math.abs(rawLenVel[i]) * dt * 3 + STOP_PEN);
      // ONE STOP, AT THE BOTTOM. The limiting strap at the top of the stroke is NOT clamped here —
      // see the TOP-OUT note above applyHardStops: with Jolt's massless wheel a clamp there ties
      // the chassis to the ground through the strap and kills the launch.
      if (!(L < minLen + win)) continue;
      const allow = Math.max(0, (L - (minLen - STOP_PEN)) / (STOP_LEAD * dt));
      const dir = 1;
      const n = wheel.GetContactNormal();
      const cp = wheel.GetContactPosition();
      const com = body.GetCenterOfMassPosition();
      const nx = n.GetX(), ny = n.GetY(), nz = n.GetZ();
      stopN[i * 3] = nx; stopN[i * 3 + 1] = ny; stopN[i * 3 + 2] = nz;
      stopR[i * 3] = cp.GetX() - com.GetX();
      stopR[i * 3 + 1] = cp.GetY() - com.GetY();
      stopR[i * 3 + 2] = cp.GetZ() - com.GetZ();
      // Effective mass at that point along the normal. Jolt's inertia is a LOCAL-space diagonal
      // about the COM, so r and n go into body space first (the truck is nearly upright, but this
      // has to be right in roll and pitch as well as in heave).
      const bqx = bodyQuat.x, bqy = bodyQuat.y, bqz = bodyQuat.z, bqw = bodyQuat.w;
      const ix = -bqx, iy = -bqy, iz = -bqz;
      const toBody = (vx: number, vy: number, vz: number): [number, number, number] => {
        const tx = 2 * (iy * vz - iz * vy);
        const ty = 2 * (iz * vx - ix * vz);
        const tz = 2 * (ix * vy - iy * vx);
        return [
          vx + bqw * tx + (iy * tz - iz * ty),
          vy + bqw * ty + (iz * tx - ix * tz),
          vz + bqw * tz + (ix * ty - iy * tx),
        ];
      };
      const rb = toBody(stopR[i * 3], stopR[i * 3 + 1], stopR[i * 3 + 2]);
      const nb = toBody(nx, ny, nz);
      const cx = rb[1] * nb[2] - rb[2] * nb[1];
      const cy = rb[2] * nb[0] - rb[0] * nb[2];
      const cz = rb[0] * nb[1] - rb[1] * nb[0];
      const mp = body.GetMotionProperties();
      let ke = SUSP_BODY_INV_MASS;
      if (mp) {
        ke = mp.GetInverseMass();
        const id = mp.GetInverseInertiaDiagonal();
        ke += id.GetX() * cx * cx + id.GetY() * cy * cy + id.GetZ() * cz * cz;
      }
      if (!(ke > 1.0e-9)) continue;
      stopGain[i] = g; stopDir[i] = dir; stopAllow[i] = allow; stopKe[i] = ke;
      armed++;
    }
    if (!armed) return;
    for (let pass = 0; pass < STOP_PASSES; pass++) {
      for (let i = 0; i < 4; i++) {
        if (!stopGain[i]) continue;
        const nx = stopN[i * 3], ny = stopN[i * 3 + 1], nz = stopN[i * 3 + 2];
        const rx = stopR[i * 3], ry = stopR[i * 3 + 1], rz = stopR[i * 3 + 2];
        const lv = body.GetLinearVelocity();
        const av = body.GetAngularVelocity();
        const wx = av.GetX(), wy = av.GetY(), wz = av.GetZ();
        const vn = (lv.GetX() + (wy * rz - wz * ry)) * nx
          + (lv.GetY() + (wz * rx - wx * rz)) * ny
          + (lv.GetZ() + (wx * ry - wy * rx)) * nz;
        // + = the body is moving AWAY from the dirt; the bottom stop resists closing (−vn), the
        // strap resists extending (+vn).
        const excess = stopDir[i] > 0 ? -vn - stopAllow[i] : vn - stopAllow[i];
        if (!(excess > 0)) continue;
        const room = STOP_IMPULSE_CAP - stopImp[i];
        if (!(room > 0)) continue;
        let J = (excess * stopGain[i]) / stopKe[i];
        if (!Number.isFinite(J) || J <= 0.5) continue;
        if (J > room) J = room;
        stopImp[i] += J;
        stopVec.Set(nx * stopDir[i] * J, ny * stopDir[i] * J, nz * stopDir[i] * J);
        // the contact point in world space is the COM plus the lever arm we already have
        const com2 = body.GetCenterOfMassPosition();
        stopPoint.Set(com2.GetX() + rx, com2.GetY() + ry, com2.GetZ() + rz);
        body.AddImpulse(stopVec, stopPoint);
      }
    }
    for (let i = 0; i < 4; i++) suspDiag.stop[i] = stopImp[i];
  }

  /**
   * THE 4-LINK'S ANTI-SQUAT / ANTI-DIVE. See the LINK_ANTISQUAT block for the derivation.
   *
   * F_v = (sum of this axle's longitudinal impulses / dt) x tan(linkAngle), applied UP at the rear
   * axle's frame point and DOWN at the front axle's — both nose-down. The point is the axle's own
   * longitudinal station at the body's height, so the pitch lever arm is the real distance from
   * the CG to that axle and there is no roll or yaw component (lateral offset 0).
   *
   * Blended by the same `side` (upright) and per-corner load-path / contact blends as the shocks:
   * a truck lying on its shell has its rays buried (length 0 m) and must not be shoved, and the
   * lambda of a wheel that is not really loaded is meaningless. Costs 4 lambda reads and at most
   * two force adds, and only when the link angles are non-zero.
   */
  function applyLinkAntiSquat(): void {
    const tanF = Math.tan(Math.max(0, tuning.linkAngleFront) * DEG);
    const tanR = Math.tan(Math.max(0, tuning.linkAngleRear) * DEG);
    if (!(tanF > 1e-6 || tanR > 1e-6)) return;
    if (typeof body.AddForce !== 'function') return;
    const sideNow = suspDiag.side;
    if (!(sideNow > 0.02)) return;
    let lamF = 0, lamR = 0;
    let gateF = 0, gateR = 0;
    for (let i = 0; i < 4; i++) {
      const w = constraint.GetWheel(i);
      let lam = 0;
      try { lam = w.GetLongitudinalLambda(); } catch (e) { lam = 0; }
      if (!Number.isFinite(lam)) lam = 0;
      const gate = suspDiag.contact[i] * suspDiag.path[i];
      if (i < 2) { lamF += lam; gateF += gate; } else { lamR += lam; gateR += gate; }
    }
    const invDt = 1 / SUSP_STEP_DT;
    const bp = body.GetPosition();
    // the axle's longitudinal station in world space: local +-halfBase rotated by the body quaternion
    const qx = bodyQuat.x, qy = bodyQuat.y, qz = bodyQuat.z, qw = bodyQuat.w;
    const halfBase = SUSP_HALF_BASE;
    // local (0,0,z) -> world: x = 2(xz + wy) z, y = 2(yz - wx) z, z = (1 - 2(xx + yy)) z
    const fwdX = 2 * (qx * qz + qw * qy);
    const fwdZ = 1 - 2 * (qx * qx + qy * qy);
    const apply = (lam: number, gate: number, tan: number, station: number, up: number): void => {
      if (!(tan > 1e-6)) return;
      const g = Math.min(1, gate * 0.5) * sideNow;
      if (!(g > 0.01)) return;
      let f = (lam * invDt) * tan * g * up;
      if (!Number.isFinite(f) || Math.abs(f) < 1) return;
      if (f > LINK_AS_FORCE_CAP) f = LINK_AS_FORCE_CAP;
      else if (f < -LINK_AS_FORCE_CAP) f = -LINK_AS_FORCE_CAP;
      linkAsVec.Set(0, f, 0);
      linkAsPoint.Set(bp.GetX() + fwdX * station, bp.GetY(), bp.GetZ() + fwdZ * station);
      body.AddForce(linkAsVec, linkAsPoint);
      if (station > 0) suspDiag.linkAs[0] = f; else suspDiag.linkAs[1] = f;
    };
    suspDiag.linkAs[0] = 0; suspDiag.linkAs[1] = 0;
    apply(lamR, gateR, tanR, -halfBase, 1);    // rear axle: UP  (cradle is forward & above)
    apply(lamF, gateF, tanF, +halfBase, -1);   // front axle: DOWN (cradle is aft & above)
  }

  /** Centre of the gas trick: secant stiffness + digressive, side-specific damping. */
  /** Sustained-pivot timer (0..1) and the escalation it produces (see the PIVOT block). */
  let pivotS = 0;
  let pivotNow = 0;
  const pivotMulW = [1, 1, 1, 1];
  const pivotBaseW = [-2, -2, -2, -2];
  /** Per-wheel grip scale from the surface under that tyre. 1 = dirt. The slab is lower. */
  const patchLong = [1, 1, 1, 1];
  const patchLat = [1, 1, 1, 1];
  const patchLongW = [1, 1, 1, 1];
  const patchLatW = [1, 1, 1, 1];

  function updateSuspension(): void {
    syncFilterAlphas();
    const bq = body.GetRotation();
    const qx = bq.GetX(), qy = bq.GetY(), qz = bq.GetZ(), qw = bq.GetW();
    bodyQuat.set(qx, qy, qz, qw);
    const bpos = body.GetPosition();
    bodyPos.set(bpos.GetX(), bpos.GetY(), bpos.GetZ());
    const upY = 1 - 2 * (qx * qx + qz * qz);
    // ---- ON ITS SIDE / ON ITS ROOF: the chassis rests on its shell, not on its shocks ----
    // A monster truck lying on its flank rests on the shell collider. Jolt's wheel rays are cast
    // from mounts at body y = 0, so with the body on its side the two low mounts sit 0.2-0.4 m
    // UNDER the dirt: the ray hits at 0 m and a spring sized to hold 1.3 t at ride height then
    // pushes a bump-stop load through a shock that is lying sideways. `side` is how much of the
    // gas load the chassis is actually standing on: 0 on the flank, 1 upright, smoothstep over
    // SIDE_UP_LO..SIDE_UP_HI. It is the old `upY > 0.30` guard with the step taken out.
    const side = sideSpringBlend(upY);
    suspDiag.upY = upY;
    suspDiag.side = side;
    suspDiag.antiRoll = side;
    // the body's up axis in world space (the shock axis — all four wheels share it)
    const upXw = 2 * (qx * qy - qw * qz);
    const upZw = 2 * (qy * qz + qw * qx);
    // Anti-roll bars are impulses proportional to (left length - right length): on the flank one
    // side is buried and the other is in the air, so the bars hammer the body there — they now
    // fade with the same blend instead of being switched off and on.
    // ---- DONUT -> CYCLONE: the sustained-pivot escalation (see the PIVOT block) ----
    let pivot = 0;
    let tiltLean = 0;
    let tiltSpin = 0;
    {
      const pfX = 2 * (qx * qz + qw * qy), pfY = 2 * (qy * qz - qw * qx), pfZ = 1 - 2 * (qx * qx + qy * qy);
      const plX = upY * pfZ - upZw * pfY, plY = upZw * pfX - upXw * pfZ, plZ = upXw * pfY - upY * pfX;
      const avp = body.GetAngularVelocity();
      const yawSigned = avp.GetX() * upXw + avp.GetY() * upY + avp.GetZ() * upZw;
      const bvp = body.GetLinearVelocity();
      const vx = bvp.GetX(), vy = bvp.GetY(), vz = bvp.GetZ();
      const fwdV = vx * pfX + vy * pfY + vz * pfZ;
      const latV = vx * plX + vy * plY + vz * plZ;
      const betaDeg = Math.abs(Math.atan2(latV, Math.max(0.5, Math.abs(fwdV)))) * (180 / Math.PI);
      let slip = 0, down = 0;
      for (let i = 0; i < 4; i++) {
        const wj = constraint.GetWheel(i);
        if (!wj.HasContact()) continue;
        down++;
        const surf = Math.abs(wj.GetAngularVelocity() * wheelSettings[i].mRadius);
        const s = Math.abs(surf - Math.abs(fwdV)) / Math.max(3, Math.abs(fwdV));
        if (s > slip) slip = s;
      }
      // THE PIVOT ITSELF: the yaw rate against the yaw rate the STEERED wheelbase could ever
      // produce, r_kin = v tan(delta) / wheelbase. A truck going round a corner — however hard,
      // however much lock — sits at 0.8-1.15 of r_kin; it can only exceed it by sliding, and a
      // sustained 1.4x r_kin is a pivot and nothing else. Measured: a 20 mph full-lock CORNER is
      // 1.1x r_kin, the scripted donuts that tip are 1.6-2.5x.
      const steerAng = constraint.GetWheel(WHEEL_FL).GetSteerAngle();
      const kinYaw = Math.hypot(vx, vz) * Math.abs(Math.tan(steerAng)) / TRUCK.wheelbase;
      const overYaw = Math.abs(yawSigned) / Math.max(0.30, kinYaw);
      const want = smoothBlend(Math.abs(yawSigned), PIVOT_YAW_LO, PIVOT_YAW_HI)
        * smoothBlend(overYaw, PIVOT_OVER_LO, PIVOT_OVER_HI)
        * Math.max(smoothBlend(slip, PIVOT_SLIP_LO, PIVOT_SLIP_HI), smoothBlend(betaDeg, PIVOT_BETA_LO, PIVOT_BETA_HI))
        * smoothBlend(Math.abs(truck.lastInput.right), PIVOT_STEER_LO, PIVOT_STEER_HI)
        * smoothBlend(upY, PIVOT_UP_LO, PIVOT_UP_HI) * smoothBlend(down, 2, 3);
      // ... and it recedes as the body leans (THE TILT GUARD): the escalation may start a lean,
      // it may not keep winding one that is already carrying the CG outboard.
      const tiltDeg = Math.acos(Math.max(-1, Math.min(1, upY))) * (180 / Math.PI);
      tiltLean = smoothBlend(tiltDeg, TILT_GUARD_LO, TILT_GUARD_HI);
      // ... and the guard only arms for a truck that is being PIVOTED — the donut's own three
      // signals: it is spinning, the escalation has recognised it (`want`), or the driver is at
      // lock. A straight ramp climb has none of them (steer 0 -> `want` exactly 0, |yaw| 0.4).
      tiltSpin = Math.max(smoothBlend(Math.abs(yawSigned), TILT_GUARD_SPIN_LO, TILT_GUARD_SPIN_HI),
        smoothBlend(want, TILT_GUARD_PIVOT_LO, TILT_GUARD_PIVOT_HI),
        smoothBlend(Math.abs(truck.lastInput.right), TILT_GUARD_LOCK_LO, TILT_GUARD_LOCK_HI));
      pivotS = want > 0.08
        ? Math.min(1, pivotS + SUSP_STEP_DT / PIVOT_SUSTAIN)
        : Math.max(0, pivotS - SUSP_STEP_DT * PIVOT_RELEASE);
      pivot = want * pivotS * (1 - tiltLean);
      pivotNow = pivot;
      suspDiag.pivot = pivot;
      // The rut wall: the lateral mu the tyres hold goes up while the pivot is held. Written on the
      // LATERAL curves only, and only when the multiplier actually moved (or the damage model
      // re-wrote the base, which is tracked so the two never fight).
      const mul = 1 + PIVOT_MU * pivot;
      for (let i = 0; i < 4; i++) {
        const surfL = patchLong[i];
        const surfA = patchLat[i];
        if (Math.abs(mul - pivotMulW[i]) > 0.02 || dl.grip[i] !== pivotBaseW[i]
          || Math.abs(surfL - patchLongW[i]) > 0.012 || Math.abs(surfA - patchLatW[i]) > 0.012) {
          const front = i === WHEEL_FL || i === WHEEL_FR;
          const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
          const dmgGrip = dl.grip[i] > 0 ? dl.grip[i] : 1;
          const psiG = gripScale(psi) * dmgGrip;
          writeFrictionCurve(wheelSettings[i].mLateralFriction, FRICTION_LATERAL_ORIGINAL,
            psiG * mul * surfA * surfaceFrictionScale(tuning.surfaceGrip, false));
          writeFrictionCurve(wheelSettings[i].mLongitudinalFriction, FRICTION_LONGITUDINAL_ORIGINAL,
            psiG * surfL * surfaceFrictionScale(tuning.surfaceGrip, true));
          pivotMulW[i] = mul;
          pivotBaseW[i] = dl.grip[i];
          patchLongW[i] = surfL;
          patchLatW[i] = surfA;
        }
      }
    }
    // ... the sway bars give up their share of the roll clamp with it.
    const swayFade = 1 - PIVOT_SWAY_FADE * pivot;
    const bars = constraint.GetAntiRollBars();
    if (bars && bars.size() >= 2) {
      bars.at(0).mStiffness = swayDiffFromKnmRad(tuning.antiRollFront) * side * swayFade;
      bars.at(1).mStiffness = swayDiffFromKnmRad(tuning.antiRollRear) * side * swayFade;
    }
    /** Sum of the contact blends (0..4 loaded wheels), for the roll damper's fade. */
    let loaded = 0;

    for (let i = 0; i < 4; i++) {
      const ax = axleCorner[i];                 // this corner's shock package (per-axle + its trim)
      const w = wheelSettings[i];
      const wheel = constraint.GetWheel(i);
      const spring = w.mSuspensionSpring;
      const maxLen = ax.geom.suspMax;           // the axle's limiting strap (Jolt's own max length)
      const minLen = ax.geom.suspMin;           // the axle's bump stop
      const refLen = maxLen + w.mSuspensionPreloadLength;
      const touched = wheel.HasContact();
      const Lraw = wheel.GetSuspensionLength();

      // ---- 1. THE TRAVEL THE SPRING READS, low-passed (SUSP_LEN_TAU). A ray that reports 0 m one
      //         step and full droop the next can no longer pump the secant stiffness.
      const Lf = filtLen[i] + (Lraw - filtLen[i]) * ALPHA_LEN;
      filtLen[i] = Number.isFinite(Lf) ? Lf : Lraw;

      // ---- 2. THE SHAFT SPEED THE DAMPER READS: the derivative of that filtered travel, low-passed
      //         again (SUSP_VEL_TAU) — a length step has an infinite first derivative and used to
      //         pin the damper at the 6 m/s clamp for a whole step.
      let v = (prevFiltLen[i] - filtLen[i]) / SUSP_STEP_DT;
      if (!Number.isFinite(v)) v = 0;
      if (v > DAMPER_VMAX) v = DAMPER_VMAX;
      else if (v < -DAMPER_VMAX) v = -DAMPER_VMAX;
      const vf = shaftVel[i] + (v - shaftVel[i]) * ALPHA_VEL;
      shaftVel[i] = Number.isFinite(vf) ? vf : 0;
      prevFiltLen[i] = filtLen[i];
      // ... and the RAW closing rate of the ray, for the hard stops only.
      let vr = (prevRawLen[i] - Lraw) / SUSP_STEP_DT;
      if (!Number.isFinite(vr)) vr = 0;
      rawLenVel[i] = vr;
      prevRawLen[i] = Lraw;

      // ---- 3. THE CONTACT BLEND: the shock loads over CONTACT_TAU_IN on touchdown and lets go over
      //         CONTACT_TAU_OUT — no if/else around the whole corner any more.
      const cb = contactBlend[i] + ((touched ? 1 : 0) - contactBlend[i])
        * (touched ? ALPHA_C_IN : ALPHA_C_OUT);
      contactBlend[i] = cb;
      loaded += cb;

      // ---- 4. THE SPRING: the gas law on the shaft area + the hydraulic bump stop, blended ---- 
      const fGas = suspensionForceAt(filtLen[i], ax);
      // The flank branch: FLANK_SPRING_FRAC of the ride rate over the same lever. It is what the
      // loaded shock has left while the chassis is standing on its shell, and with the load-path
      // blend below it is zero once the shock is genuinely lying on its side — the truck then
      // rests on the shell collider and the wheels do nothing at all.
      const fFlank = FLANK_SPRING_FRAC * ax.kRideNm * Math.max(0, refLen - filtLen[i]);
      // ---- 4b. THE LOAD PATH: how much of the shock's push can hold the chassis up at all. With
      //          the truck upright this is 1 (and 1 on a bank, where the normal tilts with the
      //          truck); lying on its flank the ray is cast sideways into the dirt and it is 0, so
      //          a shock that is not carrying anything cannot shove the chassis over (see
      //          LOAD_PATH_LO).
      let loadPath = 0;
      if (touched) {
        const n = wheel.GetContactNormal();
        loadPath = loadPathBlend(n.GetX() * upXw + n.GetY() * upY + n.GetZ() * upZw);
      }
      const fCmd = (fFlank + (fGas - fFlank) * side) * cb * loadPath;
      // Jolt pushes k * (refLen - length) with ITS OWN instantaneous length, so the lever in the
      // denominator is the raw one: the force that lands on the chassis is then exactly fCmd, and a
      // flicker in the ray length never reaches it.
      const lever = Math.max(0.05, refLen - Lraw);
      spring.mMode = Jolt.ESpringMode_StiffnessAndDamping;
      spring.mDamping = 0;                 // the shock's valving is the force below (see damperForce)
      // NEVER 0: a zero stiffness is not "no force" in Jolt, it is a rigid strut (see the
      // SUSP_STIFFNESS_FLOOR block above). The floor is 1 N/m, i.e. under 2 N of residual force.
      const kSecant = Number.isFinite(fCmd) ? Math.min(fCmd / lever, K_SECANT_MAX) : 0;
      spring.mStiffness = Math.max(SUSP_STIFFNESS_FLOOR, kSecant);

      // ---- 5. THE DAMPER: a force on the chassis at the tyre contact, POSITION-SENSITIVE
      //         (multi-tube bypass zones) and speed-digressive, asymmetric by tube, scaled by the
      //         same blends so it cannot appear or vanish in a step.
      // Positive shaft speed = the shock is COMPRESSING (the body moving down toward the wheel), so
      // the shock pushes the body back UP along the contact normal; extending, it pulls it down.
      const compressing = shaftVel[i] >= 0;
      const zone = compressing ? compZoneMult(filtLen[i], ax, valves) : rebZoneMult(filtLen[i], ax, valves);
      const mag = damperLaw(shaftVel[i], compressing ? ax.cLowComp : ax.cLowReb)
        * zone * cb * side * loadPath;
      if (mag > 1) {
        const n = wheel.GetContactNormal();
        const s = compressing ? 1 : -1;
        damperForceVec.Set(n.GetX() * mag * s, n.GetY() * mag * s, n.GetZ() * mag * s);
        body.AddForce(damperForceVec, wheel.GetContactPosition());
      }
      // ---- 6. the two hard stops are solved after the loop, all four corners together (see
      //         applyHardStops below) — a four-wheel landing needs them solved as one system.
      // ---- a wheel that has come off drags in the dirt (src/damage.ts) ----
      // A collapsed corner has NO tyre in contact (measured: 3 contacts), so the drag cannot ride
      // the tyre contact — it is the bare hub and brake drum ploughing through the dirt beside the
      // truck. A viscous force at that corner's own world position, opposing the truck's horizontal
      // velocity, capped: it is what makes a three-wheeled truck slow down, pull hard to that side
      // and refuse to steer straight. Costs one compare per healthy wheel.
      const drag = damage.drag[i];
      if (drag > 0.01) {
        const bp = body.GetPosition();
        dragP.set(wheelSettings[i].mPosition.GetX(), -Lraw, wheelSettings[i].mPosition.GetZ());
        dragP.applyQuaternion(bodyQuat).add(bodyPos);
        const bv = body.GetLinearVelocity();
        const dx = bv.GetX(), dz = bv.GetZ();
        const sp2 = Math.hypot(dx, dz);
        if (sp2 > 0.12) {
          const dmag = Math.min(DRAG_FORCE_CAP, DRAG_FORCE_K * drag * sp2);
          dragVec.Set((-dx / sp2) * dmag, 0, (-dz / sp2) * dmag);
          dragPointJ.Set(dragP.x, dragP.y, dragP.z);
          body.AddForce(dragVec, dragPointJ);
        }
      }
      suspDiag.len[i] = Lraw;
      suspDiag.filtLen[i] = filtLen[i];
      suspDiag.shaftVel[i] = shaftVel[i];
      suspDiag.gas[i] = fCmd;
      suspDiag.damper[i] = compressing ? mag : -mag;
      suspDiag.k[i] = spring.mStiffness;
      suspDiag.contact[i] = cb;
      suspDiag.path[i] = loadPath;
      suspDiag.frac[i] = travelFrac(filtLen[i], ax);
      suspDiag.zone[i] = compressing ? zone : -zone;   // signed: + compression, - rebound
      suspDiag.bump[i] = bumpStopForce(filtLen[i], ax);
      // (suspDiag.stop is written by applyHardStops, which solves all four corners together)
    }

    // ---- the hard stops, solved as one system across the four corners ----
    applyHardStops();

    // ---- the 4-link's anti-squat / anti-dive (see LINK_ANTISQUAT above) ----
    applyLinkAntiSquat();

    // ---- roll damper (see the ROLL_DAMPING block): a torque about the forward axis that opposes
    // the body's roll rate. Faded in on the upright blend and on the number of LOADED wheels (not
    // a count of contacts), with a floor of ROLL_DAMP_FLANK that stays on with the truck on its
    // flank: the roll off a flank is exactly this damper's mode, and undamped it arrived on its
    // wheels at 4.4-4.9 rad/s and hopped 0.2 m off its own springs. A truck being rocked back onto
    // its wheels keeps its roll freedom (18 kN m is a tenth of the rollover assist's damper, and
    // that one now stands down whenever the driver is on the pedals).
    const rollGain = (ROLL_DAMP_FLANK + (1 - ROLL_DAMP_FLANK) * side) * smoothBlend(loaded, 1, 2)
      * (1 - PIVOT_ROLL_DAMP_FADE * pivotNow);
    if (rollGain > 0.001) {
      // the body's forward axis in world space: local +Z through the body quaternion
      const fx = 2 * (qx * qz + qw * qy);
      const fy = 2 * (qy * qz - qw * qx);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      const av = body.GetAngularVelocity();
      const rollRate = av.GetX() * fx + av.GetY() * fy + av.GetZ() * fz;
      let torque = -ROLL_DAMPING * rollRate * rollGain;
      if (!Number.isFinite(torque)) torque = 0;
      if (torque > ROLL_DAMP_MAX_TORQUE) torque = ROLL_DAMP_MAX_TORQUE;
      else if (torque < -ROLL_DAMP_MAX_TORQUE) torque = -ROLL_DAMP_MAX_TORQUE;
      if (torque !== 0 && typeof body.AddTorque === 'function') {
        rollTorqueVec.Set(fx * torque, fy * torque, fz * torque);
        body.AddTorque(rollTorqueVec);
      }
    }

    // ---- THE TILT GUARD (see the TILT GUARD block): a damper on the TILT rate ----
    // Torque = -K x (how far the body has leaned) x (tilt rate ABOVE the deadzone), about the
    // horizontal axis of the body's angular velocity — the YAW component is removed, so the spin
    // itself is untouched. Gated like the roll damper (upright blend x loaded wheels) AND on the
    // SPIN (|yaw| / pivot demand, see the TILT GUARD block): a truck in the air, on its flank,
    // parked, or driving STRAIGHT AT A RAMP is bit-identical to what it was; the deadzone is what
    // leaves a built-up cyclone lean alone and only kills the runaway.
    // A pinned fast donut is the exception: above ~12-15 mph the guard stands down so the
    // truck can roll over, and a roll that already leads pitch stands it down at once.
    // A moderate pedal keeps the full damper — that is the slow donut's nose-up wheelie.
    if (tiltLean > 0.001) {
      let guardKeep = 1;
      {
        const fyB = 2 * (qy * qz - qw * qx);
        const pitchB = Math.asin(Math.max(-1, Math.min(1, fyB)));
        const rollB = Math.acos(Math.max(-1, Math.min(1, upY / Math.max(0.25, Math.cos(pitchB)))));
        const lvB = body.GetLinearVelocity();
        const vB = Math.hypot(lvB.GetX(), lvB.GetZ());
        const rollLed = vB > 4.5 && rollB > 0.45 && rollB > Math.abs(pitchB) + 0.15;
        const fastSpin = smoothBlend(truck.lastInput.forward, 0.78, TILT_GUARD_FAST_PEDAL)
          * smoothBlend(vB, TILT_GUARD_FAST_V0, TILT_GUARD_FAST_V1);
        guardKeep = rollLed ? 0 : (1 - fastSpin);
      }
      const tGate = (ROLL_DAMP_FLANK + (1 - ROLL_DAMP_FLANK) * side) * smoothBlend(loaded, 1, 2) * tiltSpin * guardKeep;
      if (tGate > 0.001 && typeof body.AddTorque === 'function') {
        const av = body.GetAngularVelocity();
        const wx = av.GetX(), wy = av.GetY(), wz = av.GetZ();
        const wu = wx * upXw + wy * upY + wz * upZw;          // the spin about the body's up axis
        const hx = wx - wu * upXw, hy = wy - wu * upY, hz = wz - wu * upZw;
        const wm = Math.hypot(hx, hy, hz);
        const over = wm - TILT_GUARD_RATE_LO;
        if (wm > 1e-6 && over > 0) {
          let mag = TILT_GUARD_K * tiltLean * tGate * over;
          if (!Number.isFinite(mag)) mag = 0;
          if (mag > TILT_GUARD_MAX) mag = TILT_GUARD_MAX;
          if (mag > 0) {
            const s = -mag / wm;
            rollTorqueVec.Set(hx * s, hy * s, hz * s);
            body.AddTorque(rollTorqueVec);
          }
        }
      }
    }

    // ---- a bent 4-link PULLS (src/damage.ts `linkYaw`) ----
    // The constant yaw torque a bent link leaves, about the body's own up axis. It is scaled by
    // the SIGNED forward speed (so a parked truck is not spun on the spot, the pull grows with
    // speed and reverses when the truck reverses — exactly what the skewed rear axle does), and
    // capped so a flat-out run cannot run away. One compare per step when the link is straight.
    const linkYaw = damage.linkYaw;
    if (linkYaw !== 0 && Number.isFinite(linkYaw) && typeof body.AddTorque === 'function') {
      const ux = 2 * (qx * qy - qw * qz);
      const uy = 1 - 2 * (qx * qx + qz * qz);
      const uz = 2 * (qy * qz + qw * qx);
      const bv = body.GetLinearVelocity();
      const fwdAxisX = 2 * (qx * qz + qw * qy);
      const fwdAxisY = 2 * (qy * qz - qw * qx);
      const fwdAxisZ = 1 - 2 * (qx * qx + qy * qy);
      const fwdSpeed = bv.GetX() * fwdAxisX + bv.GetY() * fwdAxisY + bv.GetZ() * fwdAxisZ;
      let gain = fwdSpeed / LINK_PULL_REF_SPEED;
      if (gain > LINK_PULL_MAX_GAIN) gain = LINK_PULL_MAX_GAIN;
      else if (gain < -LINK_PULL_MAX_GAIN) gain = -LINK_PULL_MAX_GAIN;
      const pull = linkYaw * gain;
      if (pull !== 0) {
        linkYawVec.Set(ux * pull, uy * pull, uz * pull);
        body.AddTorque(linkYawVec);
      }
    }

    // ---- speed-sensitive steering (see STEER_* above) lives in updateSteering(), called from
    // drive(): Jolt takes ONE steer input for four wheels, so the per-wheel angles (and the
    // tie-rod wander a failed tie rod adds) are written per wheel there.
  }

  /**
   * Per-wheel steering: the driver's command, speed-trimmed (STEER_* above), plus the tie-rod
   * wander a damaged tie rod adds (src/damage.ts).
   *
   * Jolt's WheeledVehicleController applies `steerAngle = -inRight * WheelSettingsWV.mMaxSteerAngle`
   * to every wheel — measured on this build: inRight 1 with mMaxSteerAngle 0.52 gives FL/FR -0.52,
   * and 4WS's -0.42 rear pair gives +0.42 — so ONE inRight can only scale all four together. To
   * command four different angles (which is exactly what flopping front wheels need) drive
   * inRight = 1 and write the negated angle into each wheel's mMaxSteerAngle. A healthy truck gets
   * the identical angles it always got: -right * steerBase * steerSpeedScale.
   */
  function updateSteering(right: number): void {
    const lv = body.GetLinearVelocity();
    const speedMps = Math.hypot(lv.GetX(), lv.GetY(), lv.GetZ());
    const scale = steerSpeedScale(speedMps) * damage.steerAuthority;
    // A bent 4-link has skewed the rear axle: both rear wheels carry that toe, which is the
    // dog-track / crab look AND (because a rear-only steer turns the truck the other way) part of
    // the permanent pull src/damage.ts's `linkSteer` asks for. Zero when the link is straight.
    const rearSkew = damage.linkSteer;
    for (let i = 0; i < 4; i++) {
      const skew = i >= WHEEL_BL ? rearSkew : 0;
      // INDEPENDENT REAR STEER: while the driver holds a rear command the rear pair follows it and
      // nothing else — same sign convention as the front (a + command turns right, i.e. the same
      // physical direction -right does), scaled by the speed trim like every other steer angle.
      // Fronts straight + rear commanded = rear-only steering; rear opposite the fronts = crab.
      const cmd = (i >= WHEEL_BL && rearSteerOverride !== null)
        ? -rearSteerOverride * TRUCK.rearSteer
        : -right * steerBase[i];
      const angle = cmd * scale + damage.steerOffset[i] + skew;
      wheelSettings[i].mMaxSteerAngle = -angle;
    }
  }
  const wheelWorlds = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const pAxleF = new THREE.Vector3();
  const pAxleR = new THREE.Vector3();
  const pFrameA = new THREE.Vector3();
  const pFrameB = new THREE.Vector3();
  // ---- the TYRES follow the solid AXLE's articulation (see poseChassisFromHubs) ----
  /** Scratch for the housing frame: its +X (hub to hub), +Y (up) and the two quaternions. */
  const hubFrameX = new THREE.Vector3();
  const hubFrameY = new THREE.Vector3();
  const hubFrameZ = new THREE.Vector3();
  const hubFrameM = new THREE.Matrix4();
  const hubFrameQ = [new THREE.Quaternion(), new THREE.Quaternion()];
  /** The two hub attach points of one axle, after the fallen-wheel mirror (never the thrown hub). */
  const hubPtA = new THREE.Vector3();
  const hubPtB = new THREE.Vector3();

  // ---------------------------------------------------------------- hub poses ---
  // updateWheels() is TWO jobs: (1) ask Jolt where the four hubs are, (2) pose everything the hubs
  // carry — the fallen-tyre layout, the tyre world positions, the legacy axle/spring/link/driveshaft
  // primitives and the chassisDetail rig (shock shafts, bypasses, solid axles, 4-links, steering
  // rams). Job (2) reads nothing but `wheelGroups` + a lost-wheel mask, so the net GHOST can drive
  // it from a streamed pose instead of from Jolt — see ghostWheels().
  function readHubs(): void {
    for (let i = 0; i < 4; i++) {
      const t = constraint.GetWheelLocalTransform(i, wheelRight, wheelUp);
      const tr = t.GetTranslation();
      const q = t.GetRotation().GetQuaternion();
      wheelGroups[i].position.set(tr.GetX(), tr.GetY(), tr.GetZ());
      wheelGroups[i].quaternion.set(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
    }
  }

  /** Pose everything that hangs off the four hub transforms. `lostMask`: bit i = wheel i gone. */
  function poseChassisFromHubs(lostMask: number): void {
    // ---- a wheel that has come off (src/damage.ts) ----
    // Jolt's wheel cannot be deleted out of the vehicle, so the hub is collapsed in the physics
    // (radius 0.13 m, no grip, no drive, its travel pulled in — the corner of the truck drops
    // onto the dirt). The DRAWING of that hub is hidden (scale 0) and a loose copy rolls away
    // in the scene. This pose still parks the hub at the healthy wheels' height: the wheel
    // guard measures a full tyre under each hub (`scale 0` reads as full size) and would lift
    // the whole truck if the collapsed hub were the one it measured. The loose wheel is not
    // a child of `wheel-i`, so the guard never sees it.
    let lostTargetY = 0;
    let lostN = 0;
    for (let i = 0; i < 4; i++) {
      if ((lostMask >> i) & 1) continue;
      lostTargetY += wheelWorlds[i].y;
      lostN++;
    }
    lostTargetY = lostN > 0 ? lostTargetY / lostN : root.position.y;
    for (let i = 0; i < 4; i++) {
      if (!((lostMask >> i) & 1)) continue;
      const side = i % 2 === 0 ? 1 : -1;
      const g = wheelGroups[i];
      // Thrown outboard and laid over, ON the ground the truck is standing on. Its height is
      // solved from the wheels that are still on the truck (a tyre radius above the surface, so
      // it works at any track height): the wheel guard measures a full tyre radius below each
      // hub and lifts the WHOLE truck if a drawn tyre is under the dirt — measured 0.75 m of
      // float when the fallen wheel was drawn at its collapsed hub's own height.
      g.position.x += side * WHEEL_LOST_OUT;
      g.quaternion.copy(WHEEL_LOST_Q);
      // world y of the hub = root.y + (quat * local).y. With local.y = 0 the x/z offsets alone
      // contribute `off.y`; the local y contributes the body up-axis (upY). Solve for local y.
      lostV.set(g.position.x, 0, g.position.z).applyQuaternion(root.quaternion);
      const upY = Math.max(0.3, 1 - 2 * (root.quaternion.x * root.quaternion.x + root.quaternion.z * root.quaternion.z));
      g.position.y = (lostTargetY - root.position.y - lostV.y) / upY;
    }

    for (let i = 0; i < 4; i++) {
      wheelWorlds[i].copy(wheelGroups[i].position).applyQuaternion(root.quaternion).add(root.position);
    }
    // A popped tyre keeps its full carcass. Fold only the rubber that is currently
    // under the hub, in world space, so the spin does not turn the flat into an oval.
    for (let i = 0; i < 4; i++) {
      if (damage.tireFlat[i] && !flatFold[i]) armFlatFold(i);
      const fold = flatFold[i];
      if (!fold) continue;
      fold.uFlat.value = damage.tireFlat[i] ? 1 : 0;
      if (!damage.tireFlat[i]) continue;
      fold.uHub.value.copy(wheelWorlds[i]);
      const rollR = baseRadius[i] * Math.max(0.2, damage.radiusScale[i]);
      fold.uGround.value = wheelWorlds[i].y - rollR;
    }
    writeVisibleFlat();

    // ---- THE TYRE'S ANGLE FOLLOWS THE AXLE HOUSING'S ANGLE --------------------------------
    // Jolt's wheel local transform (readHubs) carries the STEER angle and the SPIN and nothing
    // else: its UP is the BODY's up, because an independent-suspension wheel has no camber. The
    // solid axle drawn by src/chassisDetail.ts is the opposite — its own +X IS the hub-to-hub
    // line, so the housing ROLLS to follow the two hubs over a flex (measured on the live truck:
    // 11.5 deg at a 0.56 m front split, 15.6 deg at a 0.76 m rear split) and every mount in axle
    // space rolls with it. Left alone, each tyre keeps the body's up while the housing under it
    // tilts: the tyre's spin axis stops matching the axle's own axis (the measured mismatch was
    // the housing's roll angle EXACTLY — 11.54 deg / 15.64 deg on both wheels of the axle) and
    // the rim and its planetary hub walk off the end of the tube. That is the owner's "the axle
    // angle does not match the tire angle" at a flex.
    //
    // The fix is one composition: re-express the hub's rotation in the AXLE's frame instead of
    // the body's —
    //
    //     qWheel = qHousing * qJolt        (qJolt = the steer and the spin, in body space)
    //
    // which is the same steer angle and the same spin phase, about the housing's OWN axes. Every
    // property that matters is preserved by construction:
    //   * SPIN — the spin axis becomes the housing's own axis (its +X), and the spin PHASE is
    //     carried through untouched, because only the wheel's whole attitude is re-expressed;
    //   * STEER — still the same angle about the same kingpin: the housing's +Y, which is the axis
    //     the knuckle really pivots on (on a solid axle the kingpin leans with the tube). Nothing
    //     reads the steer twice and the angle magnitude is untouched;
    //   * PLACEMENT — not one hub POSITION changes, so the tube still ends dead centre in the
    //     tyre, and on level ground the frame is the identity (qWheel = qJolt, bit for bit);
    //   * NO PHYSICS — this writes the four hub GROUPS, which only the drawing reads.
    // It lives here rather than in readHubs() because the hub positions are only final after the
    // fallen-wheel handling above and (for the replay / ghost) after ghostWheels() has written the
    // recorded suspension travel into them. Both paths come through this function, so the live
    // truck, the replay and the netplay ghost get the same tyre angle from one place.
    for (let end = 0; end < 2; end++) {
      const gi = end * 2;                              // the +X (left) hub, then the -X (right) one
      const ga = wheelGroups[gi].position, gb = wheelGroups[gi + 1].position;
      // A wheel that has come off is THROWN OUTBOARD a metre and laid over: it is not the place
      // the axle attaches (chassisDetail is handed `undefined` for it and rebuilds that end from
      // the collapsed travel). Mirror its partner instead, so the frame stays level and the
      // surviving wheel on that axle simply keeps the body's up.
      if (((lostMask >> gi) & 1) === 1) hubPtA.set(-gb.x, gb.y, gb.z); else hubPtA.copy(ga);
      if (((lostMask >> (gi + 1)) & 1) === 1) hubPtB.set(-ga.x, ga.y, ga.z); else hubPtB.copy(gb);
      // chassisDetail's basis, exactly: +X down the hub-to-hub line (the same sign for BOTH ends —
      // its rear instance is turned 180 deg, the wheel frame must not be), +Y as upright as the
      // body allows, +Z = X x Y. On a level axle that is (1,0,0),(0,1,0),(0,0,1).
      hubFrameX.subVectors(hubPtA, hubPtB);
      const l = hubFrameX.length();
      if (l < 1e-5) hubFrameX.set(1, 0, 0); else hubFrameX.multiplyScalar(1 / l);
      hubFrameY.set(0, 1, 0).addScaledVector(hubFrameX, -hubFrameX.y);
      if (hubFrameY.lengthSq() < 1e-8) hubFrameY.set(0, 0, 1);
      hubFrameY.normalize();
      hubFrameZ.crossVectors(hubFrameX, hubFrameY);
      hubFrameQ[end].setFromRotationMatrix(hubFrameM.makeBasis(hubFrameX, hubFrameY, hubFrameZ));
    }
    for (let i = 0; i < 4; i++) {
      // a fallen wheel keeps the laid-over pose poseChassisFromHubs gave it above
      if ((lostMask >> i) & 1) continue;
      wheelGroups[i].quaternion.premultiply(hubFrameQ[i < 2 ? 0 : 1]);
    }

    // axle tubes follow the average wheel position of each end (the legacy primitives: hidden
    // since src/chassisDetail.ts draws the real axles, but they stay correct and cost nothing)
    pAxleF.copy(wheelGroups[0].position).add(wheelGroups[1].position).multiplyScalar(0.5);
    pAxleR.copy(wheelGroups[2].position).add(wheelGroups[3].position).multiplyScalar(0.5);
    for (let end = 0; end < 2; end++) {
      const a = wheelGroups[end * 2], b = wheelGroups[end * 2 + 1];
      const c = end === 0 ? pAxleF : pAxleR;
      axles[end].position.copy(c);
      // `a` is the +X hub, so the tube's +X end rises when a.y > b.y: atan2(b - a) was the
      // same roll with the sign the wrong way round, which pushed both ends off their hubs
      axles[end].rotation.z = Math.atan2(a.position.y - b.position.y, TRUCK.track);
    }
    // coilover springs: frame rail -> wheel hub, stretched to live length
    for (let i = 0; i < 4; i++) {
      const w = wheelGroups[i].position;
      const side = i % 2 === 0 ? 1 : -1;
      pFrameA.set(side * 0.43, 1.62 - O, w.z * 0.94);
      pFrameB.set(w.x - side * 0.38, w.y + 0.32, w.z);
      aim(springs[i], pFrameA, pFrameB, springLen);
    }
    // 4-link bars
    for (let end = 0; end < 2; end++) {
      const c = end === 0 ? pAxleF : pAxleR;
      const dir = end === 0 ? 1 : -1;
      let li = 0;
      for (const side of [1, -1]) {
        for (const up of [1, 0]) {
          pFrameA.set(side * 0.42, 1.52 - O + (up ? 0.10 : -0.06), c.z - dir * 0.95);
          pFrameB.set(side * 0.46, c.y + (up ? 0.16 : -0.12), c.z - dir * 0.12);
          aim(links[end][li], pFrameA, pFrameB, linkLen);
          li++;
        }
      }
    }
    // driveshafts from the transfer case to each axle
    pFrameA.set(0, 1.42 - O, 0.12);
    aim(shafts[0], pFrameA, pAxleF, 1.0);
    aim(shafts[1], pFrameA, pAxleR, 1.0);

    // detailed chassis (src/chassisDetail.ts): the shock shafts, bypass shocks, axles, 4-links
    // and steering rams follow the same live numbers the wheels are drawn with. Read off the WHEEL
    // GROUPS (not the physics) so it is right for a ghost too: hub travel = the group's own y.
    for (let i = 0; i < 4; i++) {
      const g = wheelGroups[i];
      const lost = ((lostMask >> i) & 1) === 1;
      // On this Jolt build the hub's local y IS -suspensionLength (measured: both read
      // -1.0199999809265137 at full droop), so a non-lost corner can take its travel straight off
      // the hub the same way the net ghost does. A fallen wheel's hub has been thrown outboard
      // above — ask Jolt for its collapsed travel exactly as before.
      const w = constraint.GetWheel(i);
      chassisTel.suspIn[i] = (lost ? w.GetSuspensionLength() : -g.position.y) / 0.0254;
      // each wheel's OWN steer angle: the fronts differ when a tie rod has snapped (the wander
      // src/damage.ts adds), the rears carry the 4WS / CRAB offset
      chassisTel.steer[i] = w.GetSteerAngle();
      // A wheel that has come off is THROWN OUTBOARD above: its hub group is no longer the
      // place the axle attaches, so hand over `undefined` and let the detail rebuild that hub
      // from the collapsed travel instead of dragging the tube out after the loose tyre.
      chassisTel.hub[i] = lost ? undefined : g.position;
    }
    // a bent 4-link skews the rear HOUSING itself (both rear wheels toe with it)
    chassisTel.linkSteer = damage.linkSteer;
    chassisDetail.update(chassisTel, 1 / 60, chassisTel.steer[WHEEL_FL]);
  }

  // COM offset the live body's chassis shape currently carries, and whether this Jolt build lets
  // us swap that shape at all (see applyTuning). Both CG keys are tracked: they move the COM in
  // two axes and the shape is rebuilt (and the inertia re-pinned) when either one changes.
  let appliedCg = tuning.cgOffset;
  let appliedCgZ = effectiveCgZ(tuning);
  let cgLive = true;
  /** Engine-layout swaps since boot, and the wall time of the last one (see applyEnginePlacement). */
  let layoutRebuilds = 0;
  let layoutLastMs = 0;

  /**
   * What a contacting wheel is standing on (see `TruckTelemetry.surfaceMask`): the terrain height
   * field (0), a hard static collider that is not the dirt — a concrete pad, a prop, a ramp sheet
   * (1), or a free body, i.e. a crush wreck's sheet metal (2). Two Jolt reads per contacting wheel
   * per telemetry() call, and it is the ONLY place the truck asks the physics what is under the
   * tyres: the audio's tyre layers morph their band with it, nothing in the physics reads it.
   */
  const surfaceOfWheel = (w: any): number => {
    let id: any = null;
    try { id = w.GetContactBodyID(); } catch { return 0; }
    if (!id) return 0;
    try {
      if (bodyInterface.GetMotionType(id) === Jolt.EMotionType_Dynamic) return 2;
      const shape = bodyInterface.GetShape(id);
      if (shape && shape.GetSubType() === Jolt.EShapeSubType_HeightField) return 0;
      return 1;
    } catch { return 0; }
  };

  /** Physics-hub world position captured before a lost wheel's guard pose shoves it. */
  const looseHubAt = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const looseWheels: (LooseWheel | null)[] = [null, null, null, null];
  let looseClock = 0;
  /** Filled in after the wheel models exist. A no-op until then. */
  let syncLooseWheels: () => void = () => {};

  const truck: Truck = {
    root, body, constraint, controller,
    prevPos: new THREE.Vector3(), currPos: new THREE.Vector3(),
    prevQuat: new THREE.Quaternion(), currQuat: new THREE.Quaternion(),
    steerMode: 'FWD' as SteerMode,
    wheelWorlds,
    lastInput: { forward: 0, right: 0, brake: 0, handbrake: 0 },
    suspDiag,
    get damage() { return damage; },
    /** True while the rev limiter's fuel cut is active this step (src/damage.ts counts the hits). */
    get limiterCut(): boolean { return limiterCutActive; },

    /**
     * Hand the truck the damage model's own lever struct (src/damage.ts). The model writes it,
     * drive()/updateWheels() read it, so there is no per-step copy between the two.
     */
    attachDamage(hooks: TruckDamageHooks): void {
      if (!hooks) return;
      damage = hooks;
      // everything cached as "already written" is now unknown: re-push the whole lever set
      dl.power = -1; dl.clutch = -1; dl.shift = -1; dl.rearRatio = -1; dl.split = -1; dl.frontSplit = -1;
      for (let i = 0; i < 4; i++) { dl.radius[i] = -1; dl.grip[i] = -1; dl.travel[i] = -1; }
    },

    /**
     * Fill the damage model's per-step snapshot from the live vehicle (post-step read).
     * Writes into the caller's struct: no allocation, one pass over the four wheels.
     */
    damageSnapshot(s: DamageInput): void {
      const v = body.GetLinearVelocity();
      const q = body.GetRotation();
      const qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW();
      // body axes: forward (+Z) and right (+X) in world space
      const fx = 2 * (qx * qz + qw * qy);
      const fy = 2 * (qy * qz - qw * qx);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      const rx = 1 - 2 * (qy * qy + qz * qz);
      const ry = 2 * (qx * qy + qw * qz);
      const rz = 2 * (qx * qz - qw * qy);
      const vx = v.GetX(), vy = v.GetY(), vz = v.GetZ();
      s.fwdMps = vx * fx + vy * fy + vz * fz;
      s.latMps = vx * rx + vy * ry + vz * rz;
      s.speedMps = Math.hypot(vx, vy, vz);
      s.vy = vy;
      s.fwdY = fy;                                   // sin(pitch): + = nose up
      s.upY = 1 - 2 * (qx * qx + qz * qz);           // body up-axis y
      // roll: the body's right axis y (+ = the right side is high = rolled to the left). The
      // 4-link reads this with the pitch to tell a rolled nose-first landing from a flat one.
      s.rollSin = ry;
      // yaw rate about the body's own up axis (the body's up axis in world = matrix column 2)
      {
        const ux = 2 * (qx * qy - qw * qz);
        const uy = 1 - 2 * (qx * qx + qz * qz);
        const uz = 2 * (qy * qz + qw * qx);
        const av = body.GetAngularVelocity();
        s.yawRate = av.GetX() * ux + av.GetY() * uy + av.GetZ() * uz;
      }
      s.rpm = engine.GetCurrentRPM();
      s.gear = transmission.GetCurrentGear();
      s.throttle = truck.lastInput.forward;
      s.right = truck.lastInput.right;
      s.limiterCut = limiterCutActive;
      s.steerMode = truck.steerMode === '4WS' ? 1 : truck.steerMode === 'CRAB' ? 2 : 0;
      // with an independent rear command held, report what the truck is actually doing: rear
      // pointing the same way as the fronts is a crab, the other way is a four-wheel steer
      if (rearSteerOverride !== null) {
        const fr = truck.lastInput ? truck.lastInput.right : 0;
        s.steerMode = (Math.abs(fr) > 0.02 && Math.sign(fr) === Math.sign(rearSteerOverride)) ? 2 : 1;
      }
      s.clutch = transmission ? transmission.GetClutchFriction() : 1;
      // the power-brake hold: src/damage.ts wears the box and the engine while it is engaged
      s.preloadHold = preloadHold;
      for (let i = 0; i < 4; i++) {
        const w = constraint.GetWheel(i);
        s.suspLen[i] = suspDiag.len[i];
        s.shaftVel[i] = suspDiag.shaftVel[i];
        s.loaded[i] = suspDiag.contact[i];
        s.steer[i] = w.GetSteerAngle();
        // this binding has no mLongitudinalSlip getter (measured: always 0), so the slip ratio is
        // computed here from the wheel's own angular velocity: tyre surface speed against road speed
        const surf = w.GetAngularVelocity() * wheelSettings[i].mRadius;
        const denom = Math.max(3, Math.abs(s.fwdMps));
        s.slip[i] = (surf - s.fwdMps) / denom;
      }
    },

    setSteerMode(m: SteerMode) {
      truck.steerMode = m;
      const rearAngle = m === 'FWD' ? 0 : (m === '4WS' ? -TRUCK.rearSteer : TRUCK.rearSteer);
      steerBase[WHEEL_BL] = rearAngle;
      steerBase[WHEEL_BR] = rearAngle;
      for (const wi of [WHEEL_BL, WHEEL_BR]) wheelSettings[wi].mMaxSteerAngle = rearAngle;
    },

    /**
     * INDEPENDENT REAR STEER: u is the driver's rear command, -1..+1 (+ = rear wheels point right),
     * or null to give the rear axle back to the R-selected steer mode. See updateSteering.
     */
    setRearSteer(u: number | null) {
      if (u === null) { rearSteerOverride = null; return; }
      const v = Math.max(-1, Math.min(1, Number.isFinite(u) ? u : 0));
      rearSteerOverride = v === 0 ? null : v;
    },

    /**
     * Push a tuning into the live Jolt vehicle. Safe to call at any time — parked, mid-air or at
     * speed — and never rebuilds the body, the constraint or the wheels. Every value is live:
     *
     *   spring rate   -> WheelSettingsWV.mSuspensionSpring.mFrequency, per axle (FL/FR, BL/BR)
     *   damping       -> .mSuspensionSpring.mDamping, all four corners
     *   ride height   -> .mSuspensionPreloadLength = suspPreload + rideHeight, which raises or
     *                    lowers the whole truck (+0.12 m of preload lifted the frame 1.416 -> 1.537 m)
     *   travel        -> .mSuspensionMaxLength = suspMin + travel; suspMin stays at 0.20 m
     *   tire pressure -> .mRadius, .mInertia and both grip curves, per axle
     *   anti-roll     -> constraint.GetAntiRollBars().at(0|1).mStiffness
     *   engine torque -> controller.GetEngine().mMaxTorque
     *   final drive   -> controller.GetDifferentials().at(0|1).mDifferentialRatio
     *   mass          -> body.GetMotionProperties().ScaleToMass(TRUCK.mass * massScale)
     *   cg offset     -> a freshly built chassis shape (same three boxes, new COM offset) swapped
     *                    onto the live body with SetShape(..., inUpdateMassProperties = false,
     *                    Activate), which keeps mass and inertia untouched and only moves the COM.
     *                    This is the one value that needs an allocation per change; if a future
     *                    Jolt build refuses the swap it is caught, and cgOffset then stays a
     *                    build-time-only value for the rest of the session.
     *
     * Steering geometry (mMaxSteerAngle) belongs to setSteerMode and is deliberately untouched.
     * Fields that are missing or not finite numbers keep their current value, so a UI can push a
     * partial object or a half-edited slider without the rest of the truck snapping back to stock.
     */
    applyTuning(next: TruckTuning): void {
      const merged: any = { ...tuning };
      if (next && typeof next === 'object') {
        for (const key of Object.keys(merged) as (keyof TruckTuning)[]) {
          const v: any = (next as any)[key];
          if (typeof v === 'number' && Number.isFinite(v)) merged[key] = v;
        }
      }
      // The engine layout's CG bias belongs to the truck, not to the caller: re-assert it after
      // the merge so a tuning saved on a front-engine truck cannot put its CG onto a mid one.
      merged.cgBiasZ = enginePlacement === 'front' ? FRONT_ENGINE_CG_BIAS : 0;
      const t = sanitizeTuning(merged);
      tuning = t;

      // --- springs, dampers, ride height, travel, tires -------------------------------------
      syncShocks();                                          // rebuild the shock packages from `t`
      for (let i = 0; i < 4; i++) {
        const front = i === WHEEL_FL || i === WHEEL_FR;
        const psi = front ? t.tirePressureFront : t.tirePressureRear;
        const w = wheelSettings[i];
        const spring = w.mSuspensionSpring;
        const ax = axleCorner[i];
        spring.mMode = Jolt.ESpringMode_StiffnessAndDamping;
        spring.mStiffness = ax.kRideNm;                     // primed at ride; updateSuspension refines it
        spring.mDamping = 0;                                 // damper is the per-step force (updateSuspension)
        w.mSuspensionPreloadLength = TRUCK.suspPreload;      // Jolt's secant lever, not a preload
        w.mSuspensionMinLength = ax.geom.suspMin;            // per-axle bump stop
        w.mSuspensionMaxLength = ax.geom.suspMax;            // per-axle limiting strap
        dl.travel[i] = -1;                                    // damage scales this (applyDamageLevers)
        const radius = tireRadius(psi);
        w.mRadius = radius;
        w.mInertia = 0.5 * TRUCK.wheelMass * radius * radius;
        baseRadius[i] = radius;                              // damage scales this (see applyDamageLevers)
        const grip = gripScale(psi);
        writeFrictionCurve(w.mLongitudinalFriction, FRICTION_LONGITUDINAL_ORIGINAL, grip * surfaceFrictionScale(t.surfaceGrip, true));
        writeFrictionCurve(w.mLateralFriction, FRICTION_LATERAL_ORIGINAL, grip * surfaceFrictionScale(t.surfaceGrip, false));
        dl.radius[i] = -1;                                    // force the damage lever to re-apply
        dl.grip[i] = -1;
      }
      applyWheelVisualScale();   // converted tyres grow/shrink with the radius Jolt rolls on

      // --- anti-roll bars: bar 0 is the front axle, bar 1 the rear ---------------------------
      const bars = constraint.GetAntiRollBars();
      if (bars && bars.size() >= 2) {
        bars.at(0).mStiffness = swayDiffFromKnmRad(t.antiRollFront);
        bars.at(1).mStiffness = swayDiffFromKnmRad(t.antiRollRear);
      }

      // --- engine + final drive (the live objects, not the settings they were built from) ----
      const engine = controller.GetEngine();
      if (engine) engine.mMaxTorque = TRUCK.fMaxTorque * t.engineTorqueScale;
      dl.power = -1;                                  // the damage lever re-applies on top of the tune
      const diffs = controller.GetDifferentials();
      if (diffs) {
        for (let i = 0; i < diffs.size(); i++) diffs.at(i).mDifferentialRatio = t.finalDrive;
        // THE PER-AXLE DIFFERENTIAL, LIVE (see the DIFFERENTIALS block): index 0 is the FRONT axle
        // and 1 the REAR — the order createTruck pushes them in. Written only when it moved, so a
        // healthy truck costs two compares a step, and the same diffLimitedSlipRatio() the build
        // uses does the mapping (so "locked" can never mean two different numbers).
        if (diffs.size() >= 2) {
          const lsrF = diffLimitedSlipRatio(t.diffFrontMode, t.diffFrontLsdRatio);
          const lsrR = diffLimitedSlipRatio(t.diffRearMode, t.diffRearLsdRatio);
          if (diffs.at(0).mLimitedSlipRatio !== lsrF) diffs.at(0).mLimitedSlipRatio = lsrF;
          if (diffs.at(1).mLimitedSlipRatio !== lsrR) diffs.at(1).mLimitedSlipRatio = lsrR;
        }
      }
      // ... and the centre diff's own ratio (see the diffCentreLsdRatio tuning key).
      const centreNow = centreLimitedSlipRatio(t.diffCentreLsdRatio);
      if (controller.GetDifferentialLimitedSlipRatio() !== centreNow) {
        controller.SetDifferentialLimitedSlipRatio(centreNow);
      }
      // --- gas shocks: the charge and the valving are read every step by updateSuspension(); run
      // it once now so a getTuning()/read-back straight after a slider move already sees the new
      // spring and damper on the wheels, not the previous ones.
      updateSuspension();

      // --- mass: scales inverse mass and inertia together. Ride height does not move, because
      // Jolt derives the spring rate from the local effective mass each step. ----------------
      const mp = body.GetMotionProperties();
      if (mp) mp.ScaleToMass(TRUCK.mass * t.massScale);

      // --- centre of gravity -----------------------------------------------------------------
      // BOTH axes: cgOffset (height, the anti-flip key) and cgZ (fore/aft, the mid-engine key that
      // splits the static load), PLUS the engine layout's bias — effectiveCgZ(t) is the same
      // number staticCornerLoad/axleShock derive the spring charge from, so the collider and the
      // shocks always agree about where the weight is. The swap keeps mass and inertia untouched on
      // its own, so the inertia is re-pinned straight after from the ride-box tensor about the NEW
      // COM.
      const cgZeff = effectiveCgZ(t);
      if (cgLive && (Math.abs(t.cgOffset - appliedCg) > 1.0e-4 || Math.abs(cgZeff - appliedCgZ) > 1.0e-4)) {
        try {
          const res = makeChassisShape(t.cgOffset, cgZeff);
          bodyInterface.SetShape(body.GetID(), res.Get(), false, Jolt.EActivation_Activate);
          shapeResult = res;         // the body holds its own ref; this keeps ours alive too
          appliedCg = t.cgOffset;
          appliedCgZ = cgZeff;
          try {
            const ref = referenceInverseInertia(t.cgOffset, TRUCK.mass * t.massScale, cgZeff);
            const mpi = body.GetMotionProperties();
            if (mpi && ref) mpi.SetInverseInertia(ref.invI, ref.rot);
          } catch (err) { /* the pinned tensor stays as it was — the COM still moved */ }
        } catch (err) {
          cgLive = false;            // build-time-only COM on this build; keep the rest working
        }
      }
    },

    /** The tuning the truck is running right now: what createTruck was given plus every
     *  applyTuning since. A copy — mutating it changes nothing until it is applied back. */
    getTuning(): TruckTuning {
      return { ...tuning };
    },

    /**
     * ENGINE LAYOUT, LIVE — the chassis follows the garage / career pick (docs/ENGINE-LAYOUT-STALE.md).
     *
     * The physics truck is built ONCE at boot (`createTruck`), so a layout chosen there is frozen:
     * the front-engine trucks drove around with the mid-engine chassis (and the wrong weight
     * split, and the wrong front-end trim) whenever the pick changed after the page loaded. This
     * re-lays the two things the layout actually decides:
     *
     *   1. the CHASSIS DETAIL group — tube frame, blown big block, gearbox, cooling pack and the
     *      driveline direction. Disposed (geometry + its own materials, never the truck's shared
     *      `mats.frame` / `mats.rubber`) and rebuilt, so nothing leaks and no texture re-uploads.
     *      Nothing else on the truck is touched: the wheels, the shell, the colliders and the
     *      body are layout-independent.
     *   2. the two PHYSICS consequences that used to be baked with it — `cgBiasZ` (which moves the
     *      COM, re-pins the inertia about it and re-derives every shock's charge) and the
     *      front-engine axle LENGTH trim (`FRONT_ENGINE_TRIM_FRONT` +0.085 / `..._REAR` -0.100,
     *      which `axleShock()` gates on `cgBiasZ`). Both ride on one applyTuning().
     *
     * Idempotent: asking for the layout already built is a no-op (no rebuild, no re-tune).
     */
    applyEnginePlacement(next: EnginePlacement): void {
      const want: EnginePlacement = next === 'front' ? 'front' : 'mid';
      if (want === enginePlacement) return;
      const t0 = (typeof performance !== 'undefined' ? performance.now() : 0);
      enginePlacement = want;
      // --- 1. the visual kit ---------------------------------------------------------------
      const old = chassisDetail;
      const oldIdx = root.children.indexOf(old.group);
      const fresh = buildChassisDetail(mats, { ...detailOpts, enginePlacement: want });
      old.dispose();                                    // geometry + its own materials, no leak
      root.add(fresh.group);
      if (oldIdx >= 0) {
        // keep the cage in the slot the old one held (same child order, same draw order)
        const at = root.children.indexOf(fresh.group);
        if (at !== oldIdx) {
          root.children.splice(at, 1);
          root.children.splice(Math.min(oldIdx, root.children.length), 0, fresh.group);
        }
      }
      chassisDetail = fresh;
      // pose the new axles/shocks from the LAST telemetry the wheels reported instead of the
      // authored rest pose, so the swap does not pop for a frame
      try { chassisDetail.update(chassisTel, 0, chassisTel.steer[WHEEL_FL]); } catch { /* rest pose */ }
      // --- 2. the physics it carried -------------------------------------------------------
      truck.applyTuning(tuning);                        // re-asserts cgBiasZ from the new layout
      layoutRebuilds++;
      layoutLastMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
    },

    /**
     * What the truck's engine layout is RIGHT NOW — the layout flag, the CG bias and trim it
     * carries, which kit is drawn, and the cost of the last swap. `__MJ` probes read this.
     */
    engineLayout(): EngineLayout {
      const front = enginePlacement === 'front';
      return {
        placement: enginePlacement,
        drawn: chassisDetail.stats.enginePlacement,
        cgBiasZ: tuning.cgBiasZ ?? 0,
        engineZ: chassisDetail.stats.engineZ,
        radiatorZ: chassisDetail.stats.radiatorZ,
        trimFront: Math.abs(tuning.cgBiasZ || 0) > 1e-6 && front ? FRONT_ENGINE_TRIM_FRONT : 0,
        trimRear: Math.abs(tuning.cgBiasZ || 0) > 1e-6 && front ? FRONT_ENGINE_TRIM_REAR : 0,
        triangles: chassisDetail.stats.triangles,
        rebuilds: layoutRebuilds,
        lastRebuildMs: layoutLastMs,
      };
    },

    setPatchGrip(i: number, long: number, lat: number) {
      if (i < 0 || i > 3) return;
      const L = long > 0 && long <= 1 ? long : 1;
      const A = lat > 0 && lat <= 1 ? lat : 1;
      patchLong[i] = L;
      patchLat[i] = A;
    },

    drive(forward, right, brake, handbrake) {
      // ============================================================================================
      // MANUAL TRANSMISSION (src/shift.ts owns the setting, the gear gate and the shifter UI)
      // ============================================================================================
      // WHAT THIS DOES. In MANUAL the Jolt box is put in ETransmissionMode::Manual and the gear is
      // written straight into it with `transmission.Set(gear, clutchFriction)` every step — the
      // mode in which Jolt's own VehicleTransmission::Update() does NOTHING (no rpm up shift, no
      // road-speed down shift, no drop to neutral at a crawl). So the box HOLDS the gear the player
      // picked: 2nd from a standstill lugs, 1st sits on the rev limiter and never changes up.
      //
      // THE SHIFT DEAD TIME IS THE AUTOMATIC BOX'S OWN: manualShiftT counts GEAR_SWITCH_TIME of
      // clutch friction 0 (exactly what Jolt sets during its own `mGearSwitchTimeLeft`, and what
      // makes the auto 1->2 cost 0.07 s), then manualReleaseT ramps the friction 0 -> 1 over
      // CLUTCH_RELEASE_TIME (Jolt's own `mClutchFriction = 1 - mClutchReleaseTimeLeft /
      // mClutchReleaseTime`). Both are scaled by damage.shiftScale exactly as the auto box's are,
      // and a shift OUT of neutral has no dead time — `mGearSwitchTimeLeft = old_gear != 0 ?
      // mSwitchTime : 0` in Jolt — only the release ramp. Nothing new was tuned: the same two
      // constants, the same mechanism, the same dead time.
      //
      // REVERSE is a real selectable gear: the box's own mReverseGearRatios entry (-1.82), the
      // ratio the automatic truck has always driven in reverse. The pedal stays POSITIVE — Jolt
      // feeds the engine `abs(mForwardInput)` and takes the direction from the ratio's sign, so
      // gas in reverse backs the truck up. That is why a NEGATIVE pedal has to become the brake
      // here (see the pedal note below): left alone, holding S in 1st would be read as abs(1) and
      // drive the truck FORWARD off the brake button.
      //
      // ONLY THE PLAYER'S TRUCK. `playerTruck` is the first truck createTruck() builds (main.ts at
      // boot); the AI truck in src/racing.ts is created later and keeps the automatic box.
      const manualTarget = truck === playerTruck && shiftIsManual();
      if (manualTarget !== manualOn) {
        manualOn = manualTarget;
        if (transmission) {
          if (manualOn) {
            // ADOPT the gear the automatic box is in, so flipping the setting mid-drive cannot
            // slam 1st at 40 mph. The auto box sits in neutral at a crawl; shiftAdoptGear() turns
            // that into 1st, which is where a manual truck starts anyway.
            shiftAdoptGear(transmission.GetCurrentGear());
            manualGear = shiftGear();
            manualShiftT = 0; manualReleaseT = 0; manualFriction = 1;
            transmission.Set(manualGear, 1);
          } else {
            // BACK TO THE AUTOMATIC BOX: hand the gear back and force the road-speed schedule to
            // be rewritten on the next step (both thresholds compare against the last value
            // pushed, and NaN never equals itself).
            shiftDownSet = NaN; shiftUpSet = NaN;
          }
          transmission.mMode = manualOn ? Jolt.ETransmissionMode_Manual : Jolt.ETransmissionMode_Auto;
        }
      }
      if (manualOn && transmission) {
        const want = shiftGear();
        if (want !== manualGear) {
          // A SHIFT: dead time, then the release ramp (Jolt's own two ramps, see the note above).
          const from = manualGear;
          manualGear = want;
          const scale = Math.max(1, damage.shiftScale);
          manualShiftT = from !== 0 ? GEAR_SWITCH_TIME * scale : 0;
          manualReleaseDur = CLUTCH_RELEASE_TIME * scale;
          manualReleaseT = manualReleaseDur;
          manualFriction = 0;
        } else if (manualShiftT > 0) {
          manualShiftT = Math.max(0, manualShiftT - SUSP_STEP_DT);
          manualFriction = 0;
        } else if (manualReleaseT > 0) {
          manualReleaseT = Math.max(0, manualReleaseT - SUSP_STEP_DT);
          manualFriction = 1 - manualReleaseT / manualReleaseDur;
        } else {
          manualFriction = 1;
        }
        transmission.Set(manualGear, manualFriction);
        // the HUD badge's dead-time blink, and NOTHING is a no-op when no gear is moving
        shiftNoteShifting(manualShiftT > 0 || manualReleaseT > 0);
      }
      if (manualOn) {
        // Signed road speed down the body's own +Z, the input the reverse gate in src/shift.ts
        // uses: R is refused while the truck is still rolling forward faster than 3 mph, and
        // 1st/2nd are refused while it is rolling backwards faster than that.
        const gv = body.GetLinearVelocity();
        const gq = body.GetRotation();
        const gqx = gq.GetX(), gqy = gq.GetY(), gqz = gq.GetZ(), gqw = gq.GetW();
        const gfx = 2 * (gqx * gqz + gqw * gqy);
        const gfy = 2 * (gqy * gqz - gqw * gqx);
        const gfz = 1 - 2 * (gqx * gqx + gqy * gqy);
        shiftNoteSpeed((gv.GetX() * gfx + gv.GetY() * gfy + gv.GetZ() * gfz) * 2.2369363);
      }
      // ======================= end of the manual gearbox's mode/gear handling =====================

      // What the driver is asking for, latched for the rollover assist (it stands down while the
      // pedals are being worked — a truck on its side is being saved, not parked).
      truck.lastInput.forward = forward;
      truck.lastInput.right = right;
      truck.lastInput.brake = brake;
      truck.lastInput.handbrake = handbrake;
      // Gas shocks first: the spring and damper for THIS step's travel, written before the step.
      updateSuspension();
      coastDrag = 0;                 // re-armed below when the pedal is up and the box is in gear

      // Pedal deadzone. inputs.ts smooths the pedal exponentially, so a released pedal decays
      // towards 0 without ever reaching it (0.02 after 1.2 s, 0.006 after 2 s). Jolt's auto box
      // reads ANY positive throttle as "still driving" and stays in gear 1, where the idle-RPM
      // clamp pushes the truck along against its own brakes at ~2.8 mph — which is above the
      // 0.8 m/s threshold inputs.ts waits for before it will ask for reverse, so holding S just
      // held the brakes and rolled forwards: reverse never engaged. Snapping a pedal this small to
      // exactly 0 lets the box drop to neutral, the truck actually stops, and reverse comes in.
      if (Math.abs(forward) < IDLE_BRAKE_PEDAL) forward = 0;
      // MANUAL: A NEGATIVE PEDAL IS THE BRAKE, NEVER A REVERSE THROTTLE. Jolt's controller feeds
      // the engine `abs(mForwardInput)` and takes the direction from the transmission ratio's
      // sign (WheeledVehicleController::PostCollide), so with the manual box holding 1st a
      // negative pedal would be full throttle FORWARD — the S key and the touch BRAKE button
      // would accelerate. Reverse is selected with the shifter in manual (src/shift.ts), so the
      // pedal's -1 is folded into the brake instead, which is what those two buttons mean here.
      // (The automatic reverse throw in src/inputs.ts is untouched; this branch only exists while
      // the manual box is on, so the automatic truck below is byte-for-byte the old code.)
      if (manualOn && forward < -IDLE_BRAKE_PEDAL) {
        brake = Math.max(brake, Math.min(1, -forward));
        forward = 0;
      }
      // Idle brake (see IDLE_BRAKE_* above): with nobody on the pedals and the truck crawling, a
      // small brake floor stops it creeping down a grade. Nothing above 1 m/s is touched.
      if (brake < IDLE_BRAKE_INPUT && handbrake < IDLE_BRAKE_INPUT && Math.abs(forward) < IDLE_BRAKE_PEDAL) {
        const v = body.GetLinearVelocity();
        if (Math.hypot(v.GetX(), v.GetY(), v.GetZ()) < IDLE_BRAKE_SPEED) brake = IDLE_BRAKE_INPUT;
      }
      // Throttle lead — the "supercharged" pedal. The pedal arrives already smoothed (inputs.ts
      // THROTTLE_RATE 3.4/s, a 0.29 s time constant), which is the spool the driver feels. The
      // pedal itself is NOT changed; while it is RISING the throttle handed to the engine is led
      // by THROTTLE_LEAD x that step's rise. At a held pedal the rise is 0 and the command is
      // exactly the pedal, so part-throttle driving, the idle brake and every probe that calls
      // drive(1, ...) behave as they always did.
      // The lead is a RATE (see the note above): `THROTTLE_LEAD / 120` per step/second, i.e. the
      // authored 120 Hz value exactly. A 1/60 s step sees twice the rise for the same pedal
      // speed, so the un-normalised form handed the Low preset a 0.38 lead against the authored
      // 0.19 — a harder pedal than the tuning, measured as a 13 % quicker 0-28 launch.
      const pedal = forward;
      // ============================================================================================
      // THE POWER-BRAKE STATE (docs/CONVERTER-PRELOAD.md §5.1) — the predicate the whole mechanic
      // hangs on. It is a STATE, not a brake value: the 36000 N·m/wheel raise below is 3.1x the
      // grip lock threshold, so every term here is a hard gate:
      //   brake >= 0.5, pedal >= 0.5   both pedals really down (inputs.ts only reports both on
      //                                keyboard, touch and pad since this pass — see inputs.ts)
      //   GetCurrentGear() > 0         a FORWARD gear. Never `|ratio| > 0.02`: reverse is -1.82 and
      //                                would pass that, locking all four wheels at 36000 in R
      //   |v| < PRELOAD_MAX_MPH        stationary. A rolling power-brake is a measured ~22 mph
      //                                cruise, not a hold — free torque there would be a cheat
      //   !stalled && power > 0.2      a dead engine (the RII's ignition kill lands here too, via
      //                                damageModel.killed -> effects.stalled) cannot preload, and the
      //                                re-fire must not be a launch trigger
      //   truck === playerTruck        the AI's brake branch does produce brake + throttle; a 36000
      //                                N·m brake on the AI at 0.9 mph would lock it mid-race
      const pv = body.GetLinearVelocity();
      const pvMps = Math.hypot(pv.GetX(), pv.GetZ());
      const pGear = transmission ? transmission.GetCurrentGear() : 0;
      // HYSTERESIS, and it is measured, not a comfort margin: through the REAL input path the
      // pedals arrive through filters (THROTTLE_RATE 12/s, brakeVal 8/s), so `w`+`s` from a stand
      // reaches 2.3 mph before the brake has built — 1.5 mph entry would drop the state in its own
      // first 0.2 s and the hold would never arm on keyboard or touch. ENTER under
      // PRELOAD_MAX_MPH, STAY while the truck is still under PRELOAD_EXIT_MPH.
      const pvLimit = preloadT > 0 ? PRELOAD_EXIT_MPS : PRELOAD_MAX_MPS;
      const powerBrake = brake >= 0.5 && pedal >= 0.5 && pGear > 0
        && pvMps < pvLimit
        && !damage.stalled && damage.power > 0.2
        && truck === playerTruck;
      if (powerBrake) preloadT += SUSP_STEP_DT; else preloadT = 0;
      preloadFrac = Math.max(0, Math.min(1, preloadT / PRELOAD_BUILD_TIME));
      // the presentation signal `preload` (0..1) outlives the hold for PRELOAD_ECHO_TIME, and it
      // fades once the fluid is past its heat budget so a long hold buys nothing extra
      if (preloadT > 0) {
        const fade = Math.max(0, Math.min(1, (preloadT - PRELOAD_MAX_HOLD) / PRELOAD_FADE_TIME));
        preloadEcho = preloadFrac * (1 - 0.45 * fade);
      } else if (preloadEcho > 0) {
        preloadEcho = Math.max(0, preloadEcho - SUSP_STEP_DT / PRELOAD_ECHO_TIME);
      }
      const risePerSec = (pedal - prevPedal) / SUSP_STEP_DT;
      let cmd = pedal;
      if (pedal > prevPedal) cmd = Math.min(1, pedal + (THROTTLE_LEAD / 120) * risePerSec);
      prevPedal = pedal;

      // ---- rev limiter: a fuel cut, not a pinned clamp ----
      // Jolt clamps the rpm at mMaxRPM and keeps making full torque there, so the engine used to sit
      // nailed to 7000 rpm for whole gears. Real limiters cut fuel: the revs drop and bounce back,
      // ~5 Hz (10 cut events a second at the 0.10 s cut below). Watch: with the clutch locked the
      // whole driveline surges, in neutral the crank just falls and catches.
      //
      // THE CRANK SPEED IS THE CONVERTER MODEL'S (see impellerRpm and the ON-THROTTLE block at the
      // top of the file): the pedal-down branch below integrates it and writes it into Jolt, every
      // other branch writes its own decay, and the read-back at the end of drive() keeps this in
      // step — so `rpm` here IS the crank, not Jolt's one-step-stale copy of it.
      const rpm = impellerRpm;
      // Full lock + full throttle under donut speed, and in a gear. A straight launch never
      // matches (the wheel is centred), so its fuel cut and its 1→2 bang are untouched.
      const spinShape = Math.abs(right) > 0.65 && Math.abs(pedal) > 0.65
        && pvMps < SPIN_SHAPE_MPS
        && (transmission ? transmission.GetCurrentGear() > 0 : false);
      // Ease fuel across the top of the powerband so a loaded spin holds the crank there
      // instead of climbing into a cut. Unloaded (neutral, top of 2nd) does not take this path.
      if (spinShape && rpm > SPIN_SOFT_LO && cmd > 0) {
        const span = (TRUCK.maxRPM - 80) - SPIN_SOFT_LO;
        const u = Math.min(1, Math.max(0, (rpm - SPIN_SOFT_LO) / span));
        const s = u * u * (3 - 2 * u);
        cmd *= 1 - s * (1 - SPIN_SOFT_FLOOR);
      }
      if (limiterCut > 0) {
        limiterCut = Math.max(0, limiterCut - SUSP_STEP_DT);
        // A spin's backstop releases as soon as the crank is back in the band. The 0.10 s
        // cut stays for everything else — that is the bounce off 7600, not a park on it.
        if (spinShape && rpm < SPIN_REARM_RPM) limiterCut = 0;
        else if (cmd > 0) cmd = 0;
      } else if (rpm > TRUCK.maxRPM - LIMITER_HYSTERESIS && cmd > 0) {
        limiterCut = spinShape ? 0.04 : LIMITER_CUT_TIME;
        cmd = 0;
      }
      limiterCutActive = limiterCut > 0;

      // ---- what the WHEELS dictate at the crank right now (the loose converter's other side) ----
      // wheel rad/s -> wheel rpm -> x the gear the box is in x the final drive. This is the rpm the
      // converter couples the crank to, and the stall-speed target and the slip drag are measured
      // against it. The hubs are what Jolt's clutch hub itself reads (both diffs carry the same
      // final drive), so it is the same number the viscous coupling is slipping on.
      const gearRatio = transmission ? Math.abs(transmission.GetCurrentRatio()) : 0;
      let hubOmega = 0;
      for (let i = 0; i < 4; i++) hubOmega += constraint.GetWheel(i).GetAngularVelocity();
      hubOmega = Math.abs(hubOmega) * 0.25;
      const hubRpm = (hubOmega / (2 * Math.PI)) * 60 * gearRatio * tuning.finalDrive;
      // ...and the same rpm off the truck's ROAD speed rather than the hubs. The two differ by the
      // tyre slip, which is 20 % in 1st while coasting in this model (measured, before and after
      // these changes), and the gearbox's shift decision is about ROAD speed — a slipping wheel
      // must not drag the box into neutral early (it did: the neutral drop moved 12.6 -> 17.3 mph).
      const vBody = body.GetLinearVelocity();
      const roadMps = Math.hypot(vBody.GetX(), vBody.GetY(), vBody.GetZ());
      const roadRpm = (roadMps / (2 * Math.PI * wheelSettings[WHEEL_FL].mRadius)) * 60 * gearRatio * tuning.finalDrive;
      // The DRIVER's foot, not the limiter's fuel cut: a rev-limiter cut still has the pedal down,
      // and it keeps the old spin-down below (that is what makes the limiter bounce at ~5 Hz).
      const lifted = Math.abs(pedal) < IDLE_BRAKE_PEDAL;

      // ---- machine damage (src/damage.ts): a stalled engine and its misfires ----
      // A STALLED engine gets no fuel and the crank is held down (a stalled engine turns over on
      // the starter; src/damage.ts cranks it back after `stallMin`). A MISFIRE skips this firing
      // event: `misfireGate` 0 zeroes the fuel for one step, which is what makes the revs — and
      // the idle — sputter instead of cutting cleanly, and `rpmDip` takes a bite off the crank so
      // the idle lurches. Both are per-step numbers from the same deterministic LCG in the model.
      if (damage.stalled) {
        // A stalled crank: multiplicative spin-down, because Jolt's own idle control pulls ~17 rpm
        // per step back to the idle floor and a linear 25 rpm/step decay never got below 1200
        // (measured: stalls counted, rpm never moved). 8/s beats it: 1200 -> 0 in ~0.45 s.
        cmd = 0;
        const down = Math.max(0, rpm - Math.max(60, rpm * STALL_SPINDOWN) * SUSP_STEP_DT);
        if (Number.isFinite(down)) engine.SetCurrentRPM(down);
      } else {
        if (damage.misfireGate < 1) cmd *= damage.misfireGate;

        // ---- LOOSE TORQUE CONVERTER (see the block at the top of this file for the numbers) ----
        // The pedal is up, so the crank is NOT bolted to the wheels any more: it spins down on its
        // own toward the converter's coupling rpm and the wheels feel only the slip drag.
        converterClutch = CLUTCH_STRENGTH;
        if (lifted) {
          // The coupling rpm: the STALL speed while the wheels are still turning faster than it (the
          // crank drops BELOW the wheel-derived rpm — 40 mph in 3rd is 3681 wheel rpm and the crank
          // still falls to 2500, which is the whole point of a loose converter), the wheels' own rpm
          // under it (down there the converter is coupled, so the driveline owns the crank again),
          // and never under the idle floor. In neutral there are no wheels at all: straight to idle.
          const coupling = gearRatio > 0.02 ? Math.min(CONVERTER_LIFT_RPM, hubRpm) : 0;
          const target = Math.max(TRUCK.idleRPM, coupling);
          // The slip torque the converter drags the crank — and through the gearbox the wheels —
          // with: CONVERTER_DRAG_TORQUE at the crank, and never more than CONVERTER_DRAG_WHEEL at
          // the wheels however much the gear multiplies it. That drag IS the engine braking a lift
          // gives here: real, gear-multiplied until the wheel cap levels it out, and never enough
          // in 1st gear to lock a wheel. NEUTRAL HAS NO COUPLING: with the box out of gear the hubs
          // are not connected to the crank at all, so there is no slip torque to take and no drag
          // to take out of the write (with one, the idle parked at 1930 rpm instead of 1200).
          //
          // THE DRAG IS APPLIED AS A FORCE AT THE FOUR CONTACT PATCHES, NOT THROUGH THE CLUTCH.
          // It used to go through the clutch and the differentials, and Jolt's limited slip
          // (VehicleDifferentialSettings::CalculateTorqueRatio) redirects clutch torque to the
          // SLOWER wheel with alpha = min((omega_max/omega_min - 1)/(mLimitedSlipRatio - 1), 1) —
          // alpha = 1, i.e. ALL of it, as soon as the two wheels differ by 30 %, which any yaw
          // does. Positive drive torque landing on the slow wheel is fine (it speeds it back up:
          // the same manoeuvre with the throttle held does not spin). The converter drag has the
          // sign reversed: it lands entirely on the slow wheel, slows it further, and one wheel
          // braking at 10 kN·m on one side of the truck IS a yaw moment. Measured (lift at 35 mph,
          // steer 0.4-0.9 s then straight, clean lane, 120 Hz): the rear-left hub ran 21.9 -> 18.4
          // -> 14.8 -> 7.1 -> 4.2 rad/s while the right stayed at 15-18, and the yaw rate went
          // 0.03 -> 0.64 -> 1.10 -> 1.28 rad/s with the wheels STRAIGHT — a spin. As a force of
          // F/4 at each contact patch (all four equal, so the yaw moment is zero by symmetry) the
          // same engine braking is 0.2 g of drag and no yaw moment at all.
          // The clutch is left almost free while coasting (CONVERTER_COAST_TORQUE) so nothing else
          // flows through the LSDs either, and the crank is written to follow the wheels (below).
          let coastDragForce = 0;
          if (gearRatio > 0.02) {
            const slipRad = (hubRpm - rpm) * (2 * Math.PI) / 60;
            const gearing = Math.max(1e-3, gearRatio * tuning.finalDrive);
            const dragCap = Math.min(CONVERTER_DRAG_TORQUE, CONVERTER_DRAG_WHEEL / gearing);
            const dragTorque = Math.min(dragCap, CLUTCH_STRENGTH * Math.abs(slipRad));
            converterClutch = Math.min(CLUTCH_STRENGTH, CONVERTER_COAST_TORQUE / Math.max(1, Math.abs(slipRad)));
            coastDragForce = dragTorque * gearing / tireRadius(tuning.tirePressureRear);
          }
          coastDrag = coastDragForce;
          if (rpm > target) {
            // Written straight into Jolt's rpm: a clutch strong enough to hold the crank at the
            // wheel speed cannot also let it fall, and the crank's own inertia is what spins it
            // down here (7.5/s: 7000 -> 2500 in 0.43 s). The drag is a body force now, so it no
            // longer pulls the crank down and there is nothing to take back out of the write.
            const next = Math.max(target, target + (rpm - target) * Math.exp(-CONVERTER_DECAY * SUSP_STEP_DT));
            if (Number.isFinite(next)) engine.SetCurrentRPM(next);
          } else if (rpm < target - 30) {
            // below the stall the WHEELS own the crank (the converter is coupled): it is written
            // back up at the wheel rpm. This used to be the drag clutch's job, and it cannot be
            // any more — the drag no longer runs through the box.
            const next = target + (rpm - target) * Math.exp(-CONVERTER_RISE * SUSP_STEP_DT);
            if (Number.isFinite(next)) engine.SetCurrentRPM(next);
          }
        } else if (gearRatio > 0.02) {
          // ======================================================================================
          // THE CONVERTER, ON THROTTLE — the crank is decoupled from the turbine and the fluid
          // multiplies torque (see the ON-THROTTLE block at the top of the file: equations,
          // constants and the measured before/after).
          // ======================================================================================
          // w_p is the IMPELLER (crank) and w_t the TURBINE (= the gearbox input, which is the
          // wheels through this gear and the final drive — hubRpm, the same number Jolt's own
          // clutch is slipping on). SR = 0 at stall, 1 when the fluid is locked.
          const wp = impellerRpm * RAD_PER_RPM;
          const wt = hubRpm * RAD_PER_RPM;
          let sr = wp > 1 ? wt / wp : 0;
          if (sr < 0) sr = 0;
          const sr2 = sr * sr;
          // CAPACITY FRACTION g(SR), bounded both ways:
          //   SR <= 1  g = 1 - SR^4      the pump ABSORBS: C0 w^2 at stall, 0 at coupling
          //   SR >  1  g = max(-1, -4 (SR - 1))   the TURBINE drives the pump (a wheelspin that has
          //            outrun the engine, or a coast with the throttle down). The linear tail is the
          //            viscous coupling through the same secant (dg/dSR = -4 at SR = 1, so the law is
          //            C1 continuous); the -1 floor is the fluid's capacity in the other direction —
          //            a real pump cavitates rather than transmit more than its capacity, and without
          //            a floor the 4th-power fit would extrapolate to 80 kN m of drag.
          // This is what stops a WOT launch blowing the tyres away: the turbine CANNOT outrun the
          // pump, because the moment it tries the fluid brakes it (measured: with the SR clamp at
          // 1.02 the burnout ran the tyres to 51 mph of tread speed at 7 mph of road speed, the
          // crank sat on the rev limiter and 0-28 went 1.68 -> 2.16 s; with the linear tail the
          // turbine is dragged back to the crank and the launch is the tuned one).
          // WHAT IS LEFT AT A STANDING START, measured on the same lane: the tyres still light up
          // (0.2 s slip 0.84, 1st gear's 39.5:1 turns TR x T_p into 3x the grip), which is a
          // burnout the limiter then cuts into 4 times a launch (limiterHits 7 against 2-3 with
          // the clutch): 0-28 1.88 against 1.65, 0-45 3.79-3.87 against 3.59-3.62, 5 s 55.1-55.3
          // against 55.5. Suppressing the cut (a probe only) puts the same launch at 1.65-1.67 and
          // 3.53-3.54 with 5 s at 57.2 mph, i.e. the converter itself is FASTER than the clutch and
          // the whole delta is the limiter's 0.10 s fuel cut during the wheelspin.
          const capG = sr <= 1 ? 1 - sr2 * sr2 : Math.max(-1, -4 * (sr - 1));
          // HEAT FADE past the hold budget (docs/CONVERTER-PRELOAD.md §5.4): the pump is absorbing
          // the engine's whole 1600 N·m at 3400 rpm = 570 kW into ~12 L of fluid (23.7 K/s: +28 K
          // by 1.2 s, +95 K by 4 s). A thinner fluid has LESS capacity, so the stall speed rises —
          // the crank climbs past 3400 and a long hold buys no extra launch. It is a multiplier on
          // C0 here and nowhere else, so nothing else in the model moves.
          const capFade = 1 - PRELOAD_FADE_MAX
            * Math.max(0, Math.min(1, (preloadT - PRELOAD_MAX_HOLD) / PRELOAD_FADE_TIME));
          // N m the pump takes out of the crank at this speed and slip (negative = it drives it).
          const pumpTorque = CONVERTER_CAPACITY * capFade * wp * wp * capG;
          // Torque ratio: TR0 at stall, 1.0 from the coupling point up.
          const u = sr < CONVERTER_COUPLE ? 1 - sr / CONVERTER_COUPLE : 0;
          const tr = 1 + (CONVERTER_TR0 - 1) * (u > 0 ? Math.pow(u, CONVERTER_TR_EXP) : 0);
          // The crank's own ODE: I dw/dt = T_engine(rpm, throttle) - T_pump. The engine side is
          // the same torque Jolt's engine is about to make (mMaxTorque is the tuned + damaged
          // value, the curve is TORQUE_CURVE, the throttle is `cmd` = the pedal with the limiter
          // cut and a misfire already taken out), so nothing is double-counted: Jolt's own engine
          // update is overwritten below, and the wheels get the TURBINE torque instead.
          // |cmd| because the pedal is -1 in reverse (the box flips the direction, not the pedal).
          const thr = Math.abs(cmd);
          const effTorque = TRUCK.fMaxTorque * tuning.engineTorqueScale
            * Math.max(0, Math.min(1, damage.power));
          let te = thr * effTorque * torqueFraction(impellerRpm);
          // A FUEL CUT (the rev limiter) has no load on the crank to pull it down any more: with the
          // converter decoupled, the only thing spinning the engine down is its own pumping loss —
          // the same ENGINE_OVERRUN the neutral/overrun path uses. Without it the crank parks just
          // under the redline and the limiter chatters at the cut period instead of bouncing.
          if (thr < IDLE_BRAKE_PEDAL) te -= ENGINE_OVERRUN * ENGINE_INERTIA * wp;
          let nextRpm = impellerRpm + (te - pumpTorque) * RPM_PER_RAD_PER_S * SUSP_STEP_DT / ENGINE_INERTIA;
          if (!(nextRpm > 0)) nextRpm = TRUCK.idleRPM;
          if (nextRpm < TRUCK.idleRPM) nextRpm = TRUCK.idleRPM;
          else if (nextRpm > TRUCK.maxRPM) nextRpm = TRUCK.maxRPM;
          engine.SetCurrentRPM(nextRpm);
          impellerRpm = nextRpm;
          // ...and the TURBINE torque into the box. Jolt's clutch is torque = strength x slip, so
          // setting the strength to the fluid's own secant coefficient — T_t = strength x
          // (w_p - w_t) exactly, differentiated from the same law above:
          //   SR <= 1 : TR C0 w_p (1 + SR^2)(1 + SR)    (N m per rad/s; 2 C0 w_p at stall, 4 C0 w_p
          //                                              at coupling, i.e. 8-32 N m/rad/s here)
          //   SR >  1 : TR 4 C0 w_p                     (the same secant AT SR = 1: T_t = TR T_p)
          // — puts TR x T_p on the wheels and hands the implicit solve with the tyres, the LSDs
          // and the contact patches back to Jolt, unchanged. THE CRANK'S REACTION IS OURS, not
          // Jolt's: the static torque it would subtract is T_t (up to 2x too much at stall), which
          // is why the crank is written above instead of being left to the clutch.
          const strength = sr <= 1
            ? tr * CONVERTER_CAPACITY * capFade * wp * (1 + sr2) * (1 + sr)
            : tr * 4 * CONVERTER_CAPACITY * capFade * wp;
          converterClutch = Number.isFinite(strength)
            ? Math.min(CONVERTER_CLUTCH_MAX, Math.max(0, strength))
            : CLUTCH_STRENGTH;
        }

        // ---- engine overrun (spin-down with the driveline open) ----
        // Jolt's only closed-throttle rpm decay is mAngularDamping (0.35/s here = a 5 s coast from the
        // limiter to idle, the "takes a long time to come down" report). A real crank also has to
        // pump air and drag its rings: ENGINE_OVERRUN is that, 1.25/s, and it is applied only while
        // the wheels are NOT tied to the engine (ratio 0 = neutral, or the clutch is released for a
        // shift) — with the clutch in, the driveline owns the rpm and this would fight it.
        // `cmd` (not `pedal`) so a rev-limiter fuel cut gets the same spin-down: that is what makes
        // the limiter bounce (measured 7000 -> 6150 -> 7000 at ~5 Hz in neutral) instead of parking
        // the rpm on the clamp. `!lifted` keeps the two spin-downs apart: the driver's lift is the
        // converter's (above), the limiter's is this one.
        if (!lifted && cmd < IDLE_BRAKE_PEDAL && rpm > TRUCK.idleRPM) {
          const open = !transmission || transmission.GetCurrentRatio() === 0 || transmission.GetClutchFriction() < 0.05;
          if (open) {
            const next = Math.max(TRUCK.idleRPM, rpm - ENGINE_OVERRUN * rpm * SUSP_STEP_DT);
            if (Number.isFinite(next)) engine.SetCurrentRPM(next);
          }
        }
        // the misfire's bite off the crank: Jolt holds the idle, so this dips and recovers. Only
        // near idle — above it the driveline owns the rpm, and the weak firing event above is the
        // misfire (dip it under load and the truck simply cannot pull away: measured 6 mph).
        if (damage.rpmDip > 0 && rpm > TRUCK.idleRPM * 0.45 && rpm < TRUCK.idleRPM + 500) {
          const dipped = rpm - damage.rpmDip;
          if (Number.isFinite(dipped)) engine.SetCurrentRPM(Math.max(TRUCK.idleRPM * 0.45, dipped));
        }
      }

      // ---- keep the model's crank state in step with what was actually written ----
      // SetCurrentRPM is a plain setter, so this is exactly the number the engine will run on this
      // step: the converter's own integration when the pedal is down, the decay / rise / stall
      // write when it is not, and Jolt's own free-revving value in neutral (where nothing is
      // written and the engine is Jolt's to spin up). One read, no branches.
      impellerRpm = engine.GetCurrentRPM();

      // ---- THE 1 <-> 2 SCHEDULE: WHAT A DRIVER DOES (see the SHIFT_* block at the top) ----
      // Jolt's box compares mShiftDownRPM / mShiftUpRPM against the ENGINE rpm and gates its up
      // shift on "no tyre is slipping and the crank is still climbing". Both thresholds are
      // rewritten every step from the driver's own rule, so the box's tests mean exactly "the
      // driver would / would not change gear now":
      //   allow -> a threshold under every possible rpm      block -> one above every possible rpm
      // THE DRIVER'S FOOT IS THE SCHEDULE. |pedal|, because reverse asks for power with a negative
      // pedal; demand 0 is a coast and 1 is flat out.
      const demand = Math.abs(pedal);
      let demandD = (demand - SHIFT_PEDAL_LIGHT) / (SHIFT_PEDAL_POWER - SHIFT_PEDAL_LIGHT);
      if (demandD < 0) demandD = 0; else if (demandD > 1) demandD = 1;
      // The rpm the tach has to show before he takes the next gear, and the rpm the next gear may
      // land at: both slide from the short shift (light foot) to just under the limiter (flat out).
      const shiftUpRpm = SHIFT_UP_LIGHT_RPM + (SHIFT_UP_POWER_RPM - SHIFT_UP_LIGHT_RPM) * demandD;
      const shiftFloorRpm = SHIFT_FLOOR_LIGHT_RPM + (SHIFT_FLOOR_POWER_RPM - SHIFT_FLOOR_LIGHT_RPM) * demandD;
      // WHERE THE CRANK WOULD LAND IN 2nd: the wheels' own rpm there (ROAD speed, not hub speed —
      // the tyres slip) against the flash the loose converter adds at this pedal. The measured
      // part-throttle flash is 1,980 / 2,710 / 3,160 rpm at 30 / 60 / 80 % pedal and the 3,400
      // stall at 100 %: idle + (stall - idle) x pedal^0.75 fits those to 6 % (2,092 / 2,700 /
      // 3,061), where a straight line through the same two ends sits 10 % low and refused a
      // perfectly good change at 60 % pedal.
      const turbineRpm = gearRatio > 0.02 ? roadRpm / gearRatio : rpm;
      const flashRpm = TRUCK.idleRPM + (CONVERTER_STALL_RPM - TRUCK.idleRPM) * Math.pow(demand, 0.75);
      const wheelRpmNext = turbineRpm * TRUCK.gearRatios[1];
      const landRpm = wheelRpmNext > flashRpm ? wheelRpmNext : flashRpm;
      // ...and the truck has to be far enough along for the next gear to hold the engine at idle.
      const landOk = landRpm >= shiftFloorRpm && wheelRpmNext >= SHIFT_MIN_TURBINE_RPM;

      // ---- the DOWN SHIFT SCHEDULE (2 -> 1 kickdown, 1 -> neutral, reverse untouched) ----
      // Jolt's box compares mShiftDownRPM against the ENGINE rpm, and with the converter open that
      // rpm is the stall speed — so left alone the box downshifts the instant the driver lifts and
      // walks down the gears (measured: holding the crank at 2600 rpm while coasting at 40 mph in
      // 3rd put the box in 1st and then in NEUTRAL inside 0.25 s). That is why the threshold is
      // rewritten every step: the box's test then means exactly "the driver would (not) go back to
      // 1st now".
      //   2 -> 1  the crank has fallen KICK_HYST of the way back down from the shift point IN THIS
      //           GEAR, and the truck is under DOWN_2_1_MPH. The rpm test is the anti-hunt half: a
      //           closed throttle at 20 mph turns 2,224 rpm, so the box stays in 2nd until 11.4 mph
      //           on the overrun, and at full throttle the flash holds the crank above the
      //           threshold at any road speed the gate allows — the box cannot shuttle between them.
      //   1 -> N  under DOWN_1_N_MPH (3.0 mph): the driveline is only freed at a standstill
      // REVERSE is untouched: it keeps the old 3000 rpm / road-rpm rule, which is what makes a
      // reverse throw behave exactly as it always has.
      if (lifted) converterOpen = true;
      else if (gearRatio < 0.02 || rpm >= 0.9 * hubRpm) converterOpen = false;
      const gearNow = transmission ? transmission.GetCurrentGear() : 1;
      let downSet: number;
      if (gearNow !== 0) {
        // |v| in mph down the road (the tyres slip ~20 % in 1st while coasting in this model, so
        // the body speed is the honest one to schedule a gear change on)
        const roadMph = roadMps * 2.2369363;
        const allowed = gearNow > 0
          ? (gearNow >= 2
              ? roadMph < DOWN_2_1_MPH && rpm < shiftUpRpm * SHIFT_KICK_HYST / SHIFT_GEAR_STEP
              : roadMph < DOWN_1_N_MPH)
          : true;                       // reverse: the old rule below decides
        if (gearNow < 0) {
          downSet = converterOpen && gearRatio > 0.02
            ? Math.max(600, rpm + (SHIFT_DOWN_RPM - roadRpm))
            : SHIFT_DOWN_RPM;
        } else {
          downSet = allowed ? DOWN_ALLOW_RPM : DOWN_BLOCK_RPM;
        }
      } else {
        downSet = DOWN_ALLOW_RPM;       // neutral: nothing to protect, let 1st come back in
      }
      if (transmission && downSet !== shiftDownSet) {
        transmission.mShiftDownRPM = downSet;
        shiftDownSet = downSet;
      }

      // ---- the UP SHIFT SCHEDULE: 1 -> 2 on the tach, refused if 2nd would bog ----
      // Two comparisons on numbers this step already has: the tach (the crank — what the driver is
      // watching) and the rpm the next gear would land at. Reverse and neutral keep the box's own
      // 5400 (there is nothing to shift up into either way). Jolt's own "not while a tyre is
      // slipping" gate is untouched — the box still waits for the tyres to bite.
      let upSet: number;
      if (gearNow > 0) {
        // THE LATCH. A threshold is not enough on its own: Jolt refuses an up shift for the whole
        // time a driven tyre is slipping and only opens for the instant the tyres bite, so a rule
        // that has to be TRUE at that exact step can miss its chance and leave the box in 1st on
        // the limiter (measured on the ramp: the crank sawed the limiter for 3.5 s and the change
        // never happened). A driver keeps asking once he has decided: the decision is latched when
        // the tach and the landing rpm say so, and held until the crank falls KICK_HYST of the way
        // back down or the gear moves.
        if (gearNow === 1) {
          // A held spin stays in 1st (see SPIN_SOFT_LO). A straight launch has spinShape
          // false and still bangs 2nd on the tach.
          if (spinShape) shiftUpLatch = false;
          else if (rpm >= shiftUpRpm && landOk) shiftUpLatch = true;
          else if (rpm < shiftUpRpm * SHIFT_KICK_HYST) shiftUpLatch = false;
        } else shiftUpLatch = false;
        upSet = gearNow === 1 && shiftUpLatch ? UP_ALLOW_RPM : UP_BLOCK_RPM;
      } else { shiftUpLatch = false; upSet = SHIFT_UP_RPM; }
      if (transmission && upSet !== shiftUpSet) {
        transmission.mShiftUpRPM = upSet;
        shiftUpSet = upSet;
      }

      // ---- THE DRIVER'S SHIFT: the rule has spoken, so the gear is WRITTEN, not requested ----
      // Jolt's auto box will not change up while a driven tyre is slipping (> 0.1), and this
      // truck's full-throttle launch ALWAYS spins the tyres: the box held 1st with the crank sawing
      // the 7,600 rpm limiter (0.17 s on the limiter in 3-5 separate bounces, 1st gear all the way
      // to 32 mph) until the tyres hooked up. A real Monster Jam truck is a manual valve body with a
      // B&M shifter — the driver bangs 2nd with the tyres lit, "you will hit the rev limiter
      // immediately in first gear" (docs/SHIFT-POINT-RESEARCH.md §1.1, §3) — and that is exactly
      // what the rule above has already decided.
      // So the change is made the way src/shift.ts's lever makes it: transmission.Set(gear,
      // friction) through the box's OWN two ramps — mSwitchTime of zero clutch friction, then
      // mClutchReleaseTime of release (both already carry damage.shiftScale) — and the box is
      // handed back to AUTO the moment the ramp is done. Nothing else about the box changes.
      // NOT while a wheel is off the ground: that is Jolt's own "no contact = no shift" case and it
      // is right (a truck in the air keeps the gear it took off in, exactly as it does today).
      if (!manualOn && transmission) {
        if (driverShiftT > 0) {
          driverShiftT = Math.max(0, driverShiftT - SUSP_STEP_DT);
          transmission.Set(driverShiftGear, 0);
          if (driverShiftT <= 0) driverShiftReleaseT = driverShiftReleaseDur;
        } else if (driverShiftReleaseT > 0) {
          driverShiftReleaseT = Math.max(0, driverShiftReleaseT - SUSP_STEP_DT);
          transmission.Set(driverShiftGear, driverShiftReleaseDur > 0 ? 1 - driverShiftReleaseT / driverShiftReleaseDur : 1);
          if (driverShiftReleaseT <= 0) {
            transmission.mMode = Jolt.ETransmissionMode_Auto;
            shiftUpSet = NaN; shiftDownSet = NaN;     // ...and rewrite the schedule straight away
          }
        } else if (spinShape && gearNow === 2 && rpm < SPIN_KICK_RPM) {
          // Lock ramped in after the 1→2 bang. 2nd at donut speed leaves the crank under
          // the power peak; the auto box will not kick down while a tyre is slipping, so
          // the gear is written the same way the upshift is.
          driverShiftGear = 1;
          driverShiftT = transmission.mSwitchTime;
          driverShiftReleaseDur = transmission.mClutchReleaseTime;
          driverShiftReleaseT = 0;
          shiftUpLatch = false;
          transmission.mMode = Jolt.ETransmissionMode_Manual;
          transmission.Set(1, 0);
        } else if (upSet === UP_ALLOW_RPM && gearNow === 1) {
          // ON THE GROUND: two wheels loaded is enough — a monster truck launches on the rears with
          // the fronts in the air (measured: the fronts are off the dirt for the first 0.1 s of a
          // full-throttle launch, which is exactly when the change is due). All four up = a jump,
          // and Jolt's own rule is right there: the gear it took off in is the gear it lands in.
          let down = 0;
          for (let i = 0; i < 4; i++) if (constraint.GetWheel(i).HasContact()) down++;
          if (down >= 2) {
            driverShiftGear = 2;
            driverShiftT = transmission.mSwitchTime;
            driverShiftReleaseDur = transmission.mClutchReleaseTime;
            driverShiftReleaseT = 0;
            transmission.mMode = Jolt.ETransmissionMode_Manual;
            transmission.Set(2, 0);
            shiftUpLatch = false;
          }
        }
      }

      // ---- the idle FLOOR is the real lever for a sagging / stalled engine ----
      // Jolt clamps the rpm to [mMinRPM, mMaxRPM] every step (VehicleEngine::ClampRPM), so the
      // SetCurrentRPM() dips above were a no-op below 1200 (measured: rpm pinned at exactly 1200
      // with a 320 rpm dip commanded, and a stall that counted but never dropped the revs). Lower
      // the floor instead: a misfire sags the idle hold, and a stall drops it to zero and the crank
      // winds down to nothing until the starter brings the floor back.
      let minRpmTarget = TRUCK.idleRPM;
      if (damage.stalled) minRpmTarget = 0;
      else if (damage.rpmDip > 0 && rpm > TRUCK.idleRPM * 0.45 && rpm < TRUCK.idleRPM + 500) {
        minRpmTarget = Math.max(300, TRUCK.idleRPM - damage.rpmDip);
      }
      if (minRpmTarget !== minRpmSet) {
        engine.mMinRPM = minRpmTarget;
        minRpmSet = minRpmTarget;
      }

      // ---- lock-up + THE POWER-BRAKE HOLD (see BRAKE_TORQUE_* and the PRELOAD block above) ----
      // Brake AND handbrake together is the "lock the wheels" request: that pair is exactly what
      // inputs.ts sends for the reverse throw, so nothing else in the game changes behaviour.
      // THREE states now, and the per-wheel limit is rewritten the SAME step the state changes —
      // before Jolt's solve below — so the release is ONE STEP (every metered ramp measured worse:
      // a 0.8 s cap on the delivered torque cost 0.06-0.17 s on 0-8 m). `preloadHold` needs the
      // dwell in force, so a brush of both pedals never raises the brake.
      const lockBrakes = brake > 0.5 && handbrake > 0.5;
      preloadHold = !lockBrakes && powerBrake && preloadT >= PRELOAD_DWELL;
      const brakeState = lockBrakes ? 2 : preloadHold ? 1 : 0;
      brakesLocked = lockBrakes;
      if (brakeState !== brakeTorqueState) {
        brakeTorqueState = brakeState;
        const brakeTorque = brakeState === 2 ? BRAKE_TORQUE_LOCK
          : brakeState === 1 ? PRELOAD_BRAKE_TORQUE
          : BRAKE_TORQUE_WHEEL;
        for (let i = 0; i < 4; i++) wheelSettings[i].mMaxBrakeTorque = brakeTorque;
      }

      // ---- damage levers + per-wheel steering, then the one driver-input call ----
      // The steer input handed to Jolt is a constant 1: the real per-wheel angles are in each
      // wheel's mMaxSteerAngle (see updateSteering), which is the only way to steer four wheels
      // by different amounts. `right` itself is consumed by updateSteering().
      applyDamageLevers();
      emitTirePops();
      updateSteering(right);
      applyYawStability();
      applySpinPivot();
      controller.SetDriverInput(cmd, 1, brake, handbrake);

      // ---- engine braking: one EQUAL force at every contact patch (see the converter note) ----
      // Zero yaw moment by symmetry, and the wheels are not braked individually — a single wheel
      // braking at 10 kN m on one side of the truck is what used to swap the tail out on a lift.
      if (coastDrag > 20) {
        const bv = body.GetLinearVelocity();
        const vx = bv.GetX(), vz = bv.GetZ();
        const sp = Math.hypot(vx, vz);
        if (sp > 0.4) {
          let n = 0;
          for (let i = 0; i < 4; i++) if (constraint.GetWheel(i).HasContact()) n++;
          if (n > 0) {
            const f = coastDrag / n;
            coastDragVec.Set((-vx / sp) * f, 0, (-vz / sp) * f);
            for (let i = 0; i < 4; i++) {
              const w = constraint.GetWheel(i);
              if (w.HasContact()) body.AddForce(coastDragVec, w.GetContactPosition());
            }
          }
        }
      }
    },

    /**
     * Drop the POWER-BRAKE state (docs/CONVERTER-PRELOAD.md §6). Called by every reset / teleport
     * path (main.ts resetTruckTo): a stale 36000 N·m in `mMaxBrakeTorque` would be a locked parking
     * brake for the rest of the session, because `place()` does not touch the wheel settings.
     */
    resetPowerBrake(): void {
      preloadT = 0;
      preloadFrac = 0;
      preloadHold = false;
      preloadEcho = 0;
      brakeTorqueState = 0;
      brakesLocked = false;
      for (let i = 0; i < 4; i++) wheelSettings[i].mMaxBrakeTorque = BRAKE_TORQUE_WHEEL;
    },

    updateWheels() {
      let lost = 0;
      for (let i = 0; i < 4; i++) if (damage.wheelLost[i]) lost |= 1 << i;
      readHubs();
      // The guard pose below shoves a lost hub outboard. The loose wheel needs the
      // corner it actually left, so keep that world position first.
      for (let i = 0; i < 4; i++) {
        looseHubAt[i].copy(wheelGroups[i].position).applyQuaternion(root.quaternion).add(root.position);
      }
      poseChassisFromHubs(lost);
      syncLooseWheels();
    },

    /**
     * NET GHOST: pose the four hubs from a streamed peer pose.
     *
     * The ghost is the SECOND Truck, whose Jolt body is parked whenever it is not racing the AI
     * (racing.ts parkAi(): gravity 0, deactivated, at y -600), so its wheels never solve anything:
     * their drawn transforms sat at rest while the peer's truck was flying over a mound.
     * The peer streams at 15 Hz, per wheel: suspension travel (m), live steer angle (rad) and
     * wheel angular velocity (rad/s, integrated by netplay into a spin angle). Two of those land
     * on the ghost's OWN Jolt wheels — Wheel.SetSteerAngle / Wheel.SetRotationAngle are bound in
     * this build and feed GetWheelLocalTransform, so the steer and the spin come out of exactly
     * the code the local truck uses — and the third lands on the hub's local y, which on this
     * build IS -suspensionLength (both read -1.0199999809265137 at full droop). Everything else
     * (axle rig, shock shafts, bypasses, 4-links, driveshafts, steering rams, fallen tyres) then
     * runs through poseChassisFromHubs() — the same function updateWheels() calls — so the two
     * trucks cannot drift apart visually.
     */
    ghostWheels(w: GhostWheelPose) {
      for (let i = 0; i < 4; i++) {
        const wheel = constraint.GetWheel(i);
        const steer = +w.steer[i];
        const spin = +w.spin[i];
        if (Number.isFinite(steer)) wheel.SetSteerAngle(steer);
        if (Number.isFinite(spin)) wheel.SetRotationAngle(spin);
      }
      readHubs();
      for (let i = 0; i < 4; i++) {
        const y = -(+w.suspM[i]);
        if (Number.isFinite(y)) wheelGroups[i].position.y = y;
      }
      poseChassisFromHubs(w.wheelLost | 0);
    },

    /** NET: fill the compact per-wheel block that rides the 15 Hz pose. No allocation. */
    netWheelOut(out: TruckNetWheels) {
      for (let i = 0; i < 4; i++) {
        const wheel = constraint.GetWheel(i);
        out.suspM[i] = wheel.GetSuspensionLength();
        out.steer[i] = wheel.GetSteerAngle();
        out.omega[i] = wheel.GetAngularVelocity();
      }
      out.handbrake = truck.lastInput.handbrake;
      let lost = 0;
      for (let i = 0; i < 4; i++) if (damage.wheelLost[i]) lost |= 1 << i;
      out.wheelLost = lost;
    },


    telemetry(): TruckTelemetry {
      const v = body.GetLinearVelocity();
      const speed = Math.hypot(v.GetX(), v.GetY(), v.GetZ());
      const trans = controller.GetTransmission();
      // signed speed along the body's +Z (forward) axis — reverse must read negative so the
      // brake-vs-reverse logic in inputs.ts does not brake a reversing truck
      const q = body.GetRotation();
      const qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW();
      const fx = 2 * (qx * qz + qw * qy);
      const fy = 2 * (qy * qz - qw * qx);
      const fz = 1 - 2 * (qx * qx + qy * qy);
      const fwdMps = v.GetX() * fx + v.GetY() * fy + v.GetZ() * fz;
      // sideways speed (body +X): a truck sliding its flank through the dirt is scrubbing too
      const rx = 1 - 2 * (qy * qy + qz * qz);
      const ry = 2 * (qx * qy + qw * qz);
      const rz = 2 * (qx * qz - qw * qy);
      const latMps = v.GetX() * rx + v.GetY() * ry + v.GetZ() * rz;
      const slipDenom = Math.max(3, Math.abs(fwdMps));
      let slipMax = Math.min(4, Math.abs(latMps) / Math.max(4, speed));
      const suspIn: number[] = [];
      const contact: boolean[] = [];
      const slip: number[] = [];
      const slipRatio: number[] = [];
      let surfaceMask = 0;
      for (let i = 0; i < 4; i++) {
        const w = constraint.GetWheel(i);
        suspIn.push((w.GetSuspensionLength() / 0.0254));
        const touching = w.HasContact();
        contact.push(touching);
        // Jolt's own slip getters are dead in this binding (always 0), so the slip ratio is the
        // one the damage model computes: tyre surface speed against road speed.
        slip.push(Math.abs(w.mLongitudinalSlip ?? 0) + Math.abs(w.mLateralSlip ?? 0));
        let sr = 0;
        if (touching) {
          surfaceMask |= surfaceOfWheel(w) << (i * 2);
          // THE LIVE SIGNAL: the tyre's surface speed (omega * R) against the speed the truck is
          // actually travelling. 0 while gripping, 1+ with the wheels spinning up, and a locked
          // wheel under braking reads 1. Push it per wheel — the dirt (ruts, roost, spray) needs
          // to know WHICH corner is spinning, not just the worst one.
          sr = Math.abs((w.GetAngularVelocity() * wheelSettings[i].mRadius - fwdMps) / slipDenom);
          if (sr > slipMax) slipMax = sr;
        }
        slipRatio.push(sr);
      }
      return {
        speedMph: speed * 2.23694,
        fwdMps,
        rpm: impellerRpm,
        gear: trans.GetCurrentGear(),
        suspIn, contact, airTime: 0, wheelSlip: slip, wheelSlipRatio: slipRatio, surfaceMask, slipMax,
        // THE POWER-BRAKE (docs/CONVERTER-PRELOAD.md §5.3): `preload` is the 0..1 presentation
        // signal (it outlives the hold for 0.6 s so audio can hear the release), `preloadHold` is
        // the physics state — true only while the 36000 N·m/wheel brake is actually engaged.
        preload: preloadEcho,
        preloadHold,
      };
    },
  };

  // ---------- converted wheels ----------
  // Hot-swap the procedural tire + rim for the converted Firestone wheel as soon as it lands.
  // Nothing about the wheel pipeline changes: updateWheels still writes the Jolt hub transform
  // (position + quaternion) onto the group, and the GLB wheel is just a child of that group.
  //
  // Measured on this Jolt build, the hub frame's local +X points to -X of the vehicle on every
  // corner (GetWheelLocalTransform(1,0,0) comes back as -X for FL, FR, BL and BR alike), so:
  //   FR/BR sit at -X and their +X faces outboard -> the wheel goes on as authored;
  //   FL/BL sit at +X and their +X faces inboard   -> turned 180 deg about Y, which puts the
  //     rim's beadlock ring and bolts (authored on +X) outboard and the planetary hub inboard.
  //
  // The wheel is scaled by tireRadius(psi) / TRUCK.wheelRadius (exactly 1.0 at the stock 8 psi),
  // so the visible diameter keeps matching the radius Jolt rolls on when tire pressure is tuned.
  const wheelModels: THREE.Object3D[] = [];
  /** Per-wheel fold uniforms. Null until that tyre pops and the carcass mesh is armed. */
  const flatFold: ({ uFlat: { value: number }; uHub: { value: THREE.Vector3 }; uGround: { value: number } } | null)[] = [null, null, null, null];
  const armFlatFold = (i: number): void => {
    const root = wheelModels[i];
    const tireRoot = root?.children[0];
    if (!tireRoot || flatFold[i]) return;
    const u = { uFlat: { value: 1 }, uHub: { value: new THREE.Vector3() }, uGround: { value: 0 } };
    tireRoot.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const src = mesh.material as THREE.MeshStandardMaterial;
      if (!src || Array.isArray(src) || !src.isMaterial) return;
      const mat = src.clone();
      mat.customProgramCacheKey = () => 'mj-flat-tire';
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uFlat = u.uFlat;
        shader.uniforms.uHub = u.uHub;
        shader.uniforms.uGround = u.uGround;
        shader.vertexShader =
          'uniform float uFlat;\nuniform vec3 uHub;\nuniform float uGround;\n' +
          shader.vertexShader.replace(
          '#include <project_vertex>',
          `vec4 mjWp = modelMatrix * vec4(transformed, 1.0);
           float mjUnder = (uGround + 0.02) - mjWp.y;
           if (uFlat > 0.5 && mjUnder > 0.0) {
             vec3 mjDw = vec3(0.0, mjUnder, 0.0);
             vec2 mjAway = mjWp.xz - uHub.xz;
             float mjAl = length(mjAway);
             if (mjAl > 0.02) mjDw.xz += (mjAway / mjAl) * mjUnder * 0.85;
             transformed += vec3(dot(modelMatrix[0].xyz, mjDw), dot(modelMatrix[1].xyz, mjDw), dot(modelMatrix[2].xyz, mjDw));
           }
           #include <project_vertex>`,
        );
      };
      mesh.material = mat;
    });
    flatFold[i] = u;
  };
  /** The tire the player actually sees. The source mesh above is hidden once the wheels are instanced. */
  let tireInst: THREE.InstancedMesh | null = null;
  let tireFlatAttr: THREE.InstancedBufferAttribute | null = null;
  const armVisibleFlat = (): void => {
    if (tireInst) return;
    let best: THREE.InstancedMesh | null = null;
    let bestR = 0;
    root.traverse((o) => {
      const im = o as THREE.InstancedMesh;
      if (!im.isInstancedMesh) return;
      const name = im.name || '';
      if (!/tire/i.test(name)) return;
      if (!im.geometry.boundingSphere) im.geometry.computeBoundingSphere();
      const r = im.geometry.boundingSphere?.radius ?? 0;
      if (r > bestR) { bestR = r; best = im; }
    });
    // Name, not size. The 4-link mesh is larger than the carcass and was eating the fold.
    if (!best || bestR < 0.35) return;
    const geo = best.geometry.clone();
    best.geometry = geo;
    const attr = new THREE.InstancedBufferAttribute(new Float32Array(best.count), 1);
    attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aFlat', attr);
    const src = best.material as THREE.MeshStandardMaterial;
    if (!src || Array.isArray(src)) return;
    const mat = src.clone();
    mat.customProgramCacheKey = () => 'mj-flat-tire-inst';
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTireR = { value: TRUCK.wheelRadius };
      shader.vertexShader =
        'attribute float aFlat;\nuniform float uTireR;\n' +
        shader.vertexShader.replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
           if (aFlat > 0.5) {
             vec4 mjHub = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
             float mjDown = mjHub.y - worldPosition.y;
             float mjT = clamp((mjDown - uTireR * 0.22) / (uTireR * 0.78), 0.0, 1.0);
             mjT = mjT * mjT * (3.0 - 2.0 * mjT);
             float mjLift = max(0.0, (mjHub.y - uTireR * 0.78) - worldPosition.y);
             if (mjT > 0.001 && mjLift > 0.0) {
               worldPosition.y += mjLift;
               vec2 mjAway = worldPosition.xz - mjHub.xz;
               float mjAl = length(mjAway);
               if (mjAl > 0.02) worldPosition.xz += (mjAway / mjAl) * mjLift * 1.45;
               mvPosition = viewMatrix * worldPosition;
               gl_Position = projectionMatrix * mvPosition;
             }
           }`,
        );
    };
    best.material = mat;
    tireInst = best;
    tireFlatAttr = attr;
  };
  const writeVisibleFlat = (): void => {
    if (!tireFlatAttr) armVisibleFlat();
    if (!tireFlatAttr) return;
    const a = tireFlatAttr.array as Float32Array;
    let dirty = false;
    for (let i = 0; i < 4 && i < a.length; i++) {
      const v = damage.tireFlat[i] && !damage.wheelLost[i] ? 1 : 0;
      if (a[i] !== v) { a[i] = v; dirty = true; }
    }
    if (dirty) tireFlatAttr.needsUpdate = true;
  };
  const wheelVisualScale = (i: number): number => {
    // A lost wheel's attached draw is scaled to nothing. The instanced tyre reads that
    // scale, so the hub copy vanishes. The wheel the player sees is the loose one in
    // the scene (syncLooseWheels). Scale 0 is not a hub the wheel guard can sink:
    // the guard treats a zero scale as a full tyre (`|| 1`) and the hub pose above
    // keeps that full tyre at the healthy hubs' height, not under the dirt.
    if (damage.wheelLost[i]) return 0;
    const front = i === WHEEL_FL || i === WHEEL_FR;
    const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
    let s = tireRadius(psi) / TRUCK.wheelRadius;
    // A collapsing hub that is still on the truck draws at the radius it rolls on,
    // so the wheel guard's tyre profile matches the hub. A popped tyre does NOT:
    // the carcass stays full size and the flat shader folds the rubber.
    if (!damage.tireFlat[i]) {
      const rs = damage.radiusScale[i];
      if (rs > 0 && rs < 0.999) s *= rs;
    }
    return s;
  };
  /** Full carcass for a wheel that has come off. Never the collapsed physics radius. */
  const looseDrawScale = (i: number): number => {
    const front = i === WHEEL_FL || i === WHEEL_FR;
    const psi = front ? tuning.tirePressureFront : tuning.tirePressureRear;
    const s = tireRadius(psi) / TRUCK.wheelRadius;
    return s > 0.2 ? s : 1;
  };
  const applyWheelVisualScale = (): void => {
    for (let i = 0; i < wheelModels.length; i++) {
      const w = wheelModels[i];
      if (w) w.scale.setScalar(wheelVisualScale(i));
    }
  };
  const looseAxle = new THREE.Vector3();
  const looseUp = new THREE.Vector3(0, 1, 0);
  const looseFwd = new THREE.Vector3();
  const looseBasis = new THREE.Matrix4();
  /** 180° about Y: the left hubs' outboard face, same as the mounted wheel. */
  const looseY180 = new THREE.Quaternion(0, 1, 0, 0);
  const attachedVisual = (i: number): THREE.Object3D | null => wheelModels[i] || wheelFallback[i] || null;
  const makeLooseMesh = (i: number): THREE.Object3D | null => {
    const src = wheelModels[i] || wheelFallback[i];
    if (!src) return null;
    const mesh = src.clone(true);
    mesh.name = 'loose-wheel';
    mesh.userData.fromProcedural = !wheelModels[i];
    mesh.visible = true;
    mesh.traverse((o) => {
      o.visible = true;
      const m = o as THREE.Mesh;
      if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; }
    });
    // The attached draw may already be scaled to 0. The loose tyre stays full size.
    mesh.scale.setScalar(looseDrawScale(i));
    return mesh;
  };
  const spawnLoose = (i: number): void => {
    if (looseWheels[i]) return;
    const mesh = makeLooseMesh(i);
    if (!mesh) return;
    const q = root.quaternion;
    const rx = 1 - 2 * (q.y * q.y + q.z * q.z);
    const rz = 2 * (q.x * q.z - q.w * q.y);
    const side = i % 2 === 0 ? 1 : -1;
    let ox = rx * side;
    let oz = rz * side;
    if (Math.hypot(ox, oz) < 0.35) {
      ox = looseHubAt[i].x - root.position.x;
      oz = looseHubAt[i].z - root.position.z;
    }
    const h = Math.hypot(ox, oz);
    if (!(h > 1e-4)) { ox = side; oz = 0; }
    else { ox /= h; oz /= h; }
    const R = TRUCK.wheelRadius * looseDrawScale(i);
    // The posed hub sits at the healthy wheels' height. Rest the tyre a radius under that,
    // which is the ground the truck is standing on — not the collapsed ray under the dirt.
    const ground = wheelWorlds[i].y - R;
    mesh.position.set(looseHubAt[i].x + ox * 0.55, ground + R, looseHubAt[i].z + oz * 0.55);
    looseFwd.set(ox, 0, oz);
    looseAxle.set(oz, 0, -ox);
    looseBasis.makeBasis(looseAxle, looseUp, looseFwd);
    mesh.quaternion.setFromRotationMatrix(looseBasis);
    if (i === WHEEL_FL || i === WHEEL_BL) mesh.quaternion.multiply(looseY180);
    const lv = body.GetLinearVelocity();
    scene.add(mesh);
    looseWheels[i] = {
      mesh,
      vx: lv.GetX() + ox * 6.5,
      vy: lv.GetY() + 2.8,
      vz: lv.GetZ() + oz * 6.5,
      ground,
      fx: ox,
      fz: oz,
    };
  };
  const retargetLoose = (i: number): void => {
    const w = looseWheels[i];
    if (!w || !w.mesh.userData.fromProcedural || !wheelModels[i]) return;
    const mesh = makeLooseMesh(i);
    if (!mesh) return;
    mesh.position.copy(w.mesh.position);
    mesh.quaternion.copy(w.mesh.quaternion);
    w.mesh.removeFromParent();
    scene.add(mesh);
    w.mesh = mesh;
  };
  const stepLoose = (w: LooseWheel, dt: number): void => {
    const R = TRUCK.wheelRadius * (Math.abs(w.mesh.scale.x) || 1);
    w.vy -= 9.81 * dt;
    const p = w.mesh.position;
    p.x += w.vx * dt;
    p.y += w.vy * dt;
    p.z += w.vz * dt;
    const rest = w.ground + R;
    if (p.y <= rest) {
      p.y = rest;
      if (w.vy < 0) {
        w.vy = -w.vy * 0.34;
        if (w.vy < 0.65) w.vy = 0;
      }
      const sp = Math.hypot(w.vx, w.vz);
      if (sp > 1e-4) {
        const drop = Math.min(sp, 3.4 * dt);
        const k = (sp - drop) / sp;
        w.vx *= k;
        w.vz *= k;
      }
    }
    const along = w.vx * w.fx + w.vz * w.fz;
    if (Math.abs(along) > 0.02) w.mesh.rotateX((along * dt) / R);
  };
  syncLooseWheels = (): void => {
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    let dt = looseClock > 0 ? (now - looseClock) * 0.001 : 1 / 60;
    if (now > 0) looseClock = now;
    if (!(dt > 0)) dt = 0;
    else if (dt > 0.05) dt = 0.05;
    for (let i = 0; i < 4; i++) {
      const vis = attachedVisual(i);
      if (damage.wheelLost[i]) {
        if (vis && (vis.scale.x !== 0 || vis.scale.y !== 0 || vis.scale.z !== 0)) vis.scale.setScalar(0);
        if (!looseWheels[i]) spawnLoose(i);
        else retargetLoose(i);
        const w = looseWheels[i];
        if (w && dt > 0) stepLoose(w, dt);
      } else if (looseWheels[i]) {
        looseWheels[i]!.mesh.removeFromParent();
        looseWheels[i] = null;
        if (vis) vis.scale.setScalar(wheelVisualScale(i));
      } else if (vis && vis.scale.x === 0 && vis.scale.y === 0 && vis.scale.z === 0) {
        vis.scale.setScalar(wheelVisualScale(i));
      }
    }
  };
  void loadWheelPrototype().then((proto) => {
    if (!proto) return;                       // no GLB on disk: the procedural tire is the wheel
    for (let i = 0; i < 4; i++) {
      const wheel = proto.clone(true);        // geometry + materials are shared, the node is not
      if (i === WHEEL_FL || i === WHEEL_BL) wheel.rotation.y = Math.PI;   // outboard face on +X
      wheel.scale.setScalar(wheelVisualScale(i));
      wheelFallback[i].removeFromParent();    // procedural tire + rim + beadlock rings out
      wheelGroups[i].add(wheel);
      wheelModels[i] = wheel;
    }
    // A wheel that came off before the GLB landed is still the procedural clone.
    // Swap it before those geometries are disposed.
    for (let i = 0; i < 4; i++) retargetLoose(i);
    console.info('[truck] converted Firestone wheels mounted on all four hubs');
    // the procedural tire/rim/ring geometry is now referenced by nothing: give its buffers back
    tireGeo.dispose(); rimGeo.dispose(); ringGeo.dispose();
  });

  // ---------- exposed chassis detail (src/chassisDetail.ts) ----------
  // Chromoly tube frame + roll cage, nitrogen-charged bypass shocks (no coils, as on the real
  // trucks), 4-link suspension, solid axles with diffs and steering rams, the blown big block and
  // the cockpit. It replaces the primitive rails, hoops, coil springs and chrome links this file
  // used to draw, so those legacy meshes are hidden rather than deleted: updateWheels still
  // drives them (a dozen matrix writes) and nothing else in the file has to change.
  // The chassis detail is the ONLY thing a layout change rebuilds (applyEnginePlacement): the
  // physics truck, its wheels, the shell and the materials all survive. Rebuilding it costs one
  // merge + one GL buffer per material (~34 k triangles, measured 6-9 ms) and re-uses
  // `mats.frame` / `mats.rubber`, so no texture is re-uploaded.
  const detailOpts = {
    suspMin: TRUCK.suspMin, suspMax: TRUCK.suspMax, track: TRUCK.track, wheelbase: TRUCK.wheelbase,
    // ... and the per-axle limits the model actually runs (25 in front / 30 in rear).
    suspMinFront: axleFrontGeom.suspMin, suspMaxFront: axleFrontGeom.suspMax,
    suspMinRear: axleRearGeom.suspMin, suspMaxRear: axleRearGeom.suspMax,
    rideLen: TRUCK.suspRide,
  };
  let chassisDetail = buildChassisDetail(mats, {
    ...detailOpts,
    // the layout the truck's catalog row asks for: the blown big block in the nose with the
    // gearbox behind it and the cooling pack in the grille (front), or behind the cab with the
    // gearbox in front of it and the radiator in the rear basket (mid, the authored default)
    enginePlacement,
  });
  root.add(chassisDetail.group);
  /** Live suspension lengths handed to the detail each frame (reused, no allocation). */
  const chassisTel = {
    suspIn: [0, 0, 0, 0],
    contact: [false, false, false, false],
    // the hub attach points ARE the transforms the wheels are drawn with, so the axles are posed
    // in exactly the frame the tyres sit in. Rewritten in place every frame (no allocation) and
    // left undefined for a corner whose tyre has come off — see updateWheels().
    hub: [undefined, undefined, undefined, undefined] as (THREE.Vector3 | undefined)[],
    /** Per-wheel steer angle, radians, + = left (FL, FR, BL, BR). */
    steer: [0, 0, 0, 0],
    /** Bent 4-link: the rear housing's own skew. */
    linkSteer: 0,
  };
  const legacyChassis = new Set<THREE.Object3D>([...springs, ...links[0], ...links[1], ...shafts, ...axles]);
  for (const c of root.children) {
    // every unnamed mesh on the root is one of the legacy chassis primitives built above
    if ((c as THREE.Mesh).isMesh && !c.name) legacyChassis.add(c);
  }
  for (const c of legacyChassis) c.visible = false;

  // if a converted body model is installed (./assets/models/hero/body.glb) it replaces the shell
  void tryHeroBody(root, shellGroup);
  truck.prevPos.copy(root.position);
  truck.setSteerMode('FWD');
  // THE MANUAL GEARBOX BELONGS TO THE DRIVER'S TRUCK: main.ts builds it at boot, before anything
  // else calls createTruck() (racing.ts builds the AI truck when a race starts), so the first one
  // is the player's. See the manual-gearbox note in drive().
  if (!playerTruck) playerTruck = truck;
  return truck;
}

// ---------------------------------------------------------------- helpers ----

export function readBodyTransform(truck: Truck): void {
  const p = truck.body.GetPosition();
  const q = truck.body.GetRotation();
  truck.currPos.set(p.GetX(), p.GetY(), p.GetZ());
  truck.currQuat.set(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
}

export function applyInterpolatedTransform(truck: Truck, alpha: number): void {
  truck.root.position.lerpVectors(truck.prevPos, truck.currPos, alpha);
  truck.root.quaternion.slerpQuaternions(truck.prevQuat, truck.currQuat, alpha);
}

export function latchPrevTransform(truck: Truck): void {
  truck.prevPos.copy(truck.currPos);
  truck.prevQuat.copy(truck.currQuat);
}

// ------------------------------------------------------------ UPRIGHT SPAWN ---
// A truck must START a run on its four wheels. One definition of "upright" lives here and every
// placement path (freestyle reset, the RACE bracket grid, a career heat, the net race's lane 0,
// the ghost/AI un-park) goes through it, so a rollover, a parked pose or a parked flip from the
// previous heat can never survive into the next start line.
//
// The pose is built from the HALF-ANGLE, never from an Euler triple: `q = (0, sin(yaw/2), 0,
// cos(yaw/2))` puts pitch and roll at EXACTLY 0 (an Euler(0, h, 0) can carry a stale -0.0 or a
// convention slip, and a 180 deg lane heading is a YAW, never a flip about x or z).

/** The full yaw-ONLY quaternion for a heading in degrees (0 = +Z, 90 = +X): pitch and roll 0. */
export function yawOnlyQuat(headingDeg: number, out: THREE.Quaternion = new THREE.Quaternion()): THREE.Quaternion {
  const deg = Number.isFinite(headingDeg) ? headingDeg : 0;
  const half = (deg * Math.PI) / 360;          // half the yaw angle: quaternion convention
  return out.set(0, Math.sin(half), 0, Math.cos(half));
}

/** The truck's own up axis in world space, from a quaternion: 1 upright, 0 on its side, -1 roof. */
export function upYOfQuat(q: { x: number; y: number; z: number; w: number }): number {
  const x = Number.isFinite(q?.x) ? q.x : 0;
  const y = Number.isFinite(q?.y) ? q.y : 0;
  const z = Number.isFinite(q?.z) ? q.z : 0;
  const w = Number.isFinite(q?.w) ? q.w : 1;
  if (Math.abs(x) + Math.abs(y) + Math.abs(z) + Math.abs(w) < 1e-6) return 0;   // a zero quat is not upright
  // (0,1,0) rotated by q: y' = 1 - 2(x^2 + z^2), independent of the yaw term
  const n = x * x + y * y + z * z + w * w;
  const v = 1 - (2 * (x * x + z * z)) / (n || 1);
  return Number.isFinite(v) ? v : 0;
}

/** The same number read straight off a truck's physics body (the grid invariant's yardstick). */
export function truckUpY(truck: Truck | null | undefined): number {
  if (!truck || !truck.body || typeof truck.body.GetRotation !== 'function') return 0;
  try {
    const q = truck.body.GetRotation();
    return upYOfQuat({ x: q.GetX(), y: q.GetY(), z: q.GetZ(), w: q.GetW() });
  } catch { return 0; }
}

/** The ground under the truck's WHOLE footprint, not one point. */
export interface FootprintGround {
  /** the dirt height at (x,z) itself */
  centre: number;
  /** the highest and lowest of the sample points under the tyres */
  max: number; min: number;
  /** max - min: how much the ground under one truck varies (0 = flat, 1.5 = a bank/wall) */
  relief: number;
}

/**
 * Sample the dirt under the truck's footprint at (x,z) facing `headingDeg`.
 *
 * Placing a truck on ONE height sample is what buried the wheels on the arena race grids: the
 * start slot can sit 1.3-1.7 m from a bank or the height-map rim, and a 3.72 m wide truck then
 * spawns with its downhill-side tyres that far INSIDE the dirt - the suspension answers with a
 * full-compression kick (measured 2.4 m/s and a 23 deg roll 150 ms after the teleport) and on a
 * bigger bank it throws the truck over at the start line. Nine samples over the tyre envelope is
 * what "is this slot drivable" actually means.
 */
export function footprintGroundY(
  x: number, z: number, headingDeg: number,
  groundAt: (x: number, z: number) => number,
  out: FootprintGround = { centre: 0, max: 0, min: 0, relief: 0 },
): FootprintGround {
  const deg = Number.isFinite(headingDeg) ? headingDeg : 0;
  const yaw = (deg * Math.PI) / 180;
  const fx = Math.sin(yaw), fz = Math.cos(yaw);      // forward
  const rx = -fz, rz = fx;                           // the truck's right-hand side
  const hl = TRUCK.wheelbase / 2 + TRUCK.wheelRadius;            // tyre leading/trailing edge
  const hw = TRUCK.track / 2 + TRUCK.wheelWidth / 2;             // outer tyre face
  let centre = 0;
  try { centre = Number(groundAt(x, z)) || 0; } catch { centre = 0; }
  let max = centre, min = centre;
  // 8 samples round the tyre envelope: the four corners, then the four mid-edges
  const DL = [hl, hl, -hl, -hl, hl, -hl, 0, 0];
  const DW = [hw, -hw, hw, -hw, 0, 0, hw, -hw];
  for (let i = 0; i < 8; i++) {
    const px = x + fx * DL[i] + rx * DW[i];
    const pz = z + fz * DL[i] + rz * DW[i];
    let h = 0;
    try { h = Number(groundAt(px, pz)) || 0; } catch { h = 0; }
    if (h > max) max = h;
    if (h < min) min = h;
  }
  out.centre = centre;
  out.max = max;
  out.min = min;
  out.relief = max - min;
  return out;
}

/** A complete start-line pose: where the body origin goes and the exact rotation it faces. */
export interface UprightPose {
  x: number; y: number; z: number;
  /** yaw-only: x and z of this quaternion are EXACTLY 0 */
  q: THREE.Quaternion;
  /** dirt height used (the highest under the footprint) */
  groundY: number;
  /** body-origin height above that ground (the caller's ride-height rule) */
  clearance: number;
  /** ground variation under the truck (0 = flat) */
  relief: number;
  /** the up-vector dot of `q` with world +Y: 1 for every pose this function returns */
  upY: number;
}

/**
 * THE canonical grid pose: the body origin `clearance` above the HIGHEST ground under the
 * truck's whole footprint (so no tyre starts inside the dirt) at (x,z), facing `headingDeg` as a
 * YAW - pitch and roll exactly 0, so the truck's own up is world +Y.
 */
export function uprightSpawnPose(
  x: number, z: number, headingDeg: number,
  groundAt: (x: number, z: number) => number,
  clearance: number,
  out: UprightPose = {
    x: 0, y: 0, z: 0, q: new THREE.Quaternion(), groundY: 0, clearance: 0, relief: 0, upY: 1,
  },
): UprightPose {
  const g = footprintGroundY(x, z, headingDeg, groundAt);
  const clear = Number.isFinite(clearance) ? Math.max(0, clearance) : 0;
  out.x = x; out.z = z;
  out.groundY = g.max;
  out.y = g.max + clear;
  out.clearance = clear;
  out.relief = g.relief;
  yawOnlyQuat(headingDeg, out.q);
  out.upY = upYOfQuat(out.q);
  return out;
}
