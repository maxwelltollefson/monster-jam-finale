/**
 * src/aiDriver.ts — the computer driver for the second truck in RACE mode.
 *
 * It is a DRIVER, not a cheat: the only thing it produces is the same 4 values a human pedal
 * box produces (`forward`, `right`, `brake`, `handbrake`), handed to `truck.drive()`. The truck
 * it drives is a full physical `createTruck()` instance — same engine, same gas-shock
 * suspension, same grip and same colliders as the player's. Nothing here adds grip, torque or
 * downforce; the AI wins or loses by how well it takes a corner. Everything the truck gets that
 * is NOT a pedal — `src/racing.ts`'s AI air/attitude assist (its version of the player's
 * `applyAirPitch`) and `src/rolloverAssist.ts`'s rollover carry — is the same carry the HUMAN
 * truck gets from `src/main.ts`; neither adds one newton the player does not have.
 *
 * HOW IT DRIVES (a lane-following racing driver, in four pieces)
 *
 *   1. A LANE MODEL, built once per heat from the lane polyline: the lane resampled every 0.5 m
 *      into position / tangent / curvature arrays, the curvature measured with a 4 m Menger
 *      stencil and then low-passed so a polyline vertex cannot read as a hairpin, and — when
 *      `groundY` is handed in — the dirt height along the lane, its grade, and the ramps.
 *   2. A SPEED PLAN computed from that model, NOT re-derived every step: the corner limit is
 *      `v = sqrt(cornerG / k)` (cornerG = the lateral budget, 6.5 m/s² = 0.66 g against the
 *      measured 0.90 g the tyres actually give — see AiTuning.cornerG) and one BACKWARD PASS over the lane turns that into the speed the truck may be
 *      doing at every metre of the course. The braking distance into every corner is therefore
 *      exact instead of a 30 m guess, and there is no phantom braking on a straight because the
 *      curvature it reads has been measured and smoothed. The plan carries no rubber band, so it
 *      survives the band changing; the driver just takes `min(vMax, plan)`.
 *   3. STEERING: a Stanley-style law on the lane — heading error + a lateral-error pull that
 *      fades with speed + the Ackermann feed-forward `atan(wheelbase * k)` for the curvature
 *      just ahead — plus a small inward LINE CUT in corners (`cutMax`) so the truck clips the
 *      apex by a few tenths of a metre instead of riding the centreline. The output is divided by
 *      the truck's own full-lock angle so it lands in the same -1..1 units as the human's
 *      `right`, rate-limited, and trimmed with speed. Why not the old pure pursuit: aiming at a
 *      point `L` metres up the lane puts the truck on the CHORD to it, which cuts inside by
 *      `L^2 / 8R` — 4.1 m inside a 7 m corner. Measured: Fargo came out of the west corner on
 *      the OTHER lane and hit the truck parked on the grid, Albuquerque ran 4.4 m off its lane
 *      into a prop. The lateral-error form has no chord.
 *   4. PEDALS with hysteresis: full throttle while under the plan, part throttle at it, brake at
 *      `over` m/s above it and keep braking until the speed is back inside. The old law held
 *      32 % throttle at the target speed and braked 27 % of the time on a flat oval.
 *
 * JUMP PLAN. The arena ramps are table-tops: the truck leaves the crest and CANNOT BRAKE until
 * it lands. A speed plan that only reads curvature therefore arrives at a ramp at 9 m/s and lands
 * 2 m before an 8 m corner it needs 6.5 m/s for — measured on Albuquerque, where the truck landed
 * at 8.7-9.0 m/s and hit the light stand 2 m later at -97 and -134 m/s² (a respot and 4-10 s lost
 * per race). So the model also solves the flight: at every crest it finds (the dirt stops
 * climbing and starts falling) it walks a ballistic fall onto the real dirt profile and asks what
 * launch speed still lands at or below what the plan allows AT THE LANDING POINT, then caps the
 * plan there; the brake point in front of the ramp falls out of the backward pass. On a straight
 * with a straight after it nothing is capped: full speed over the ramp.
 *
 * STUCK RECOVERY. If the truck has throttle applied and covers no ground (nose in a car,
 * high-centred in a rut, hung on a ramp), it backs up with the wheel turned to swing the nose
 * back at the lane, then re-aims at a point 10 m up the lane. Four legs, then it sits out
 * `stuckCooldown` and gets the legs back, so it cannot oscillate and cannot park either.
 *
 * FAIRNESS: `speedScale` is the rubber band (racing.ts sets it from the gap to the player, capped
 * at ±7 %); `maxSpeed` and `cornerG` come from the opponent's RATING — see `ratingPace()`, which
 * racing.ts calls in `armHeat` — so a higher-rated opponent really is quicker AND corners harder
 * instead of only having a higher top end the engine cannot reach.
 *
 * Path helpers live here too (`buildPath`, `pointAt`, `curvatureAt`, `projectOnPath`) because
 * racing.ts needs exactly the same polyline maths for lane progress.
 */

/** A lane polyline with cumulative arc length. The full race distance (laps unrolled). */
export interface Path2 {
  pts: Array<{ x: number; z: number }>;
  /** Arc length at each point (m). `cum[0] === 0`, `cum[n-1] === length`. */
  cum: number[];
  length: number;
  /** True when the last point closes back onto the first. */
  closed: boolean;
}

/** What the driver needs to know about its truck this step. */
export interface AiPose {
  x: number;
  z: number;
  /** Heading in the game's yaw convention (rad): 0 = +Z, positive turns towards +X. */
  yaw: number;
  /** Road speed along the heading, m/s (signed: negative = reversing). */
  speed: number;
  /** Body up-axis y (1 upright, 0 on the flank, -1 on the roof). */
  upY: number;
  /**
   * BODY ROLL about the truck's own forward axis (rad): + = leaning to its LEFT (left side down).
   * Measured from the body quaternion, NOT derived from upY — upY is TOTAL tilt, so a truck
   * climbing a 0.6 grade ramp face reads upY 0.82 while it is perfectly flat, and a lean guard
   * built on upY lifts the throttle on every ramp. Optional (absent = 0).
   */
  roll?: number;
  /** Body PITCH (rad): + = nose up. Optional (absent = 0). */
  pitch?: number;
  /** True when at least one tyre is in contact. */
  grounded: boolean;
}

/** The pedals the driver is pressing, in `truck.drive()` units. */
export interface AiOutput {
  forward: number;
  right: number;
  brake: number;
  handbrake: number;
}

export interface AiTuning {
  /** Top speed the driver will ask for (m/s). The rubber band scales this. */
  maxSpeed: number;
  /**
   * Lateral acceleration budget for a corner (m/s²): the speed plan takes every corner at
   * `sqrt(cornerG / k)`. THE TYRE GIVES μ 0.90 LATERALLY ON THIS DIRT (measured: the wheel's own
   * lateral impulse over its suspension impulse peaks at 0.899-0.900 g, and the truck rolls at
   * (track/2)/CG = 1.069 g static, ~0.98 g once the body rolls 5 deg — so the tyres run out
   * before the geometry does). It was 4.2 (0.43 g) from the era when the tyre really gave 0.61 g.
   *
   * 6.5 (0.66 g, 73 % of the tyre) IS THE MEASURED VALUE. Both racing tracks, pace pinned at
   * 15.0 m/s through `__RACE.aiTune` (the bracket draws a rating per heat, so an unpinned before/
   * after is not comparable), the same probe per heat:
   *   cornerG  allegiant-2026-racing              wmt-fargo-2026-racing  (4 heats unless noted)
   *   4.2      19.79-19.82 s, 4/4 clean           1/4 clean — 3 heats ended on their lids
   *   6.0      18.52-18.54 s, 4/4 clean           2/4 respotted (minUpY 0.447-0.528)
   *   6.5      18.36 s, 4/4 clean (+3 more clean) 7/7 clean, minUpY 0.686-0.743, 20.78-21.84 s
   *   6.48     18.36-18.37 s, 4/4 clean           4/4 clean, minUpY 0.645-0.745
   *   6.8-7.2  —                                  each threw a 30-81 s heat (one did not finish)
   *   7.85     17.94-17.97 s, 4/4 clean           0/4 clean (minUpY -0.998..-0.237)
   * So the 0.80 g the tyres' own μ says you could ask for is NOT available on Fargo: it is the
   * RAMP LANDINGS that go over, not the corners, and the outcome is chaotic in the budget
   * (6.0 fails where 6.5 is clean). 6.5 is the value with a clean record on both tracks.
   *
   * WHY `RATING_CORNER_CAP` IS 1.0 NOW: the fastest opponent used to get 1.25x this budget, which
   * on this tyre is 8.1 m/s² = 0.83 g — past the ceiling above. The rating still scales top speed
   * (maxSpeed), it just no longer buys cornering past what the truck measurably survives. Re-open
   * it only with a clean Fargo audit at the higher number.
   */
  cornerG: number;
  /** Deceleration budget used to plan braking (m/s²). */
  brakeG: number;
  /** m/s the driver lets the truck run above its planned speed before it brakes. */
  over: number;
  /** Throttle held at the planned speed (0..1), and the m/s under plan that buys full throttle. */
  throttleMin: number;
  throttleBand: number;
  /**
   * Cross-track gain (1/s) — the Stanley cross-track pull. Kept for reference: on this truck the
   * pure-pursuit aim below tracks the lane better and does not saw at the wheel (measured: the
   * Stanley form at kE 0.9-2.2 needed a 3-8 m approach at racing speed, saturated the tyres and
   * left 15 m of lane; see the header).
   */
  kE: number;
  /** Heading-error gain (Stanley term; unused by the pursuit aim). */
  kYaw: number;
  /** Yaw-rate damping (rad of steer per rad/s of yaw-rate error about the lane's own yaw rate). */
  kDamp: number;
  /** Lookahead distance at a standstill (m), per m/s of speed (s), and its ceiling (m). */
  lookMin: number;
  lookGain: number;
  lookMax: number;
  /** How far up the lane the curvature feed-forward reads (m). */
  kFeedDist: number;
  /** Metres the driver will clip INSIDE the lane in a corner (0 = ride the centreline). */
  cutMax: number;
  /** Fraction of the live lane error fed back into the aim point (0 = pure pursuit on the lane). */
  kLatTrim: number;
  /** Overall steering gain (1 = exactly the angle asked for). */
  steerGain: number;
  /** Steering units per second the pedal may move (a human cannot snap the wheel either). */
  steerRate: number;
  /** Fraction of the lock that is still available at high speed (1 = no fade). */
  steerFade: number;
  /** Speed above which the fade is fully applied (m/s). */
  steerFadeSpeed: number;
  /** Tightest radius the curvature reading is allowed to claim (m) — polyline guard. */
  minRadius: number;
  /** Half-width of the curvature stencil (m), and of the smoothing pass after it (m). */
  curvSpan: number;
  curvSmooth: number;
  /** Solve the jump: cap the launch speed at a crest so the landing makes the next corner. */
  jumpPlan: boolean;
  /**
   * GENTLE-CREST margin (0 disables the rule): the plan is capped at `sqrt(g * crestG / |h''|)`
   * wherever the lane's height profile is convex, which is the speed at which the truck's own
   * weight can no longer hold it on the dirt. 1.0 is the exact take-off speed; it ships at 0.50
   * because the smoothed height profile underestimates a real crest: at 0.85 Houston's 0.47 m
   * rise still flew the truck 13 m off its lane, at 0.50 it stays down. See the GENTLE CRESTS note
   * in buildLaneModel for the measurement.
   */
  crestG: number;
  /** Fraction of the ramp grade's vertical speed the CG actually leaves the lip with. */
  launchGain: number;
  /**
   * LANDING FLATNESS (grade, m/m) — the jump plan will not aim to land on a steep face. The
   * Nashville pad is a 0.91 m table-top whose crest is at s=107 and whose END EDGE (a -0.26 grade)
   * is at s=114: the plan's cap of 9.62 m/s put the landing exactly on that lip (sLand 114.5), the
   * truck came down on the edge 1 m off its lane and rolled onto its side (measured: roll -19 deg
   * at the edge, then 74 deg and a re-spot 1 s later, 3-4 s a lap). A candidate landing whose
   * grade over the next `landSpan` metres is steeper than this is skipped in favour of a slower
   * launch that lands on flat dirt. 0 disables the rule.
   */
  landGrade: number;
  /** Metres of lane after the landing point that must be flat (see landGrade). */
  landSpan: number;
  /**
   * Longest flight (m) the driver will take off a crest with. A monster truck in the air cannot
   * brake, steer or hold its line, and every long flight in the audit ended in a 60-90 deg
   * landing: measured over the 11 layouts, the runs that flipped (upY -0.3 to -1.0, respots, 4-20 s
   * lost) all had a 1.2-2.4 s flight in common. Capping the flight at 8 m turns every ramp into a
   * hop and the truck lands on its wheels. 0 or Infinity disables it.
   *
   * SHIPPED AT 5.0, NOT 8.0: an airborne truck cannot hold its line, so the longer the flight the
   * further off the lane it lands. Measured on the arena ovals with everything else as shipped: at
   * 8 m Tacoma lands 1.2 m off its lane, runs out to 3.3 m and rears up a prop into an 87 deg
   * stand — 46.92 / 42.18 s with 1-2 re-spots, while the pre-change tuning does not finish the
   * heat at all (DNF, DNF). At 5 m: Tacoma 35.84 / 36.02, 0 re-spots, minUpY 0.71; Fargo
   * 21.23 / 21.21 (unchanged); Nashville 42.65 / 42.61 (+0.4 s on the re-authored 193 m lane).
   * 4 m is no better on Tacoma (36.03 / 35.92) and costs Nashville another 0.25 s; 6 m leaves
   * Tacoma rolling (39.87 with a carry engagement, then 35.95).
   */
  maxJump: number;
  /** Feed-forward gain on `atan(wheelbase * k)`: >1 pays for the truck's steady-state slip. */
  kFFGain: number;
  /**
   * Lateral acceleration (m/s²) the steering angle is capped at. This is a TRIP GUARD, not the
   * cornering budget: the truck's static rollover threshold is (track/2)/CG = 1.069 g and the
   * tyres give 0.90 g, so 7.2 (0.73 g) is the most steering it may ever ask for at the speed it
   * is doing — it sits above the 6.5 corner budget so the driver can actually hold its own plan,
   * and below the 0.90 g the tyre would claw for. It was 6.0 (0.61 g), which was the OLD tyre's
   * whole lateral grip; on μ 0.90 that cap left the driver unable to steer
   * to its own speed plan.
   *
   * (History: the original 9.0 / 0.92 g was 1.5x the grip of the tyre the truck actually had,
   * which is why it tripped the truck; the old "the truck rolls over at ~0.97 g" note was measured
   * with the body already 6 deg into its roll — 0.97 g is the threshold at 6 deg, 1.069 g flat.)
   */
  aLatSteerCap: number;
  /**
   * THE SAME CAP WHEN THE TRUCK IS OFF ITS LINE (m/s²), and why there are two. The tight cap is
   * what stops the driver tripping the truck in a corner it is already tracking (Albuquerque:
   * 0.26 rad of lock = 0.87 g at 10.4 m/s put it on two wheels and over, 1-2 re-spots a race; at
   * 6.0 m/s² that never happens). But it is also what starves a truck that lands 1.2 m off its
   * lane: measured on Tacoma, the driver wanted 0.61 of lock to pull it back, 6.0 m/s² allowed
   * 0.45, the truck ran to 3.3 m off the lane and reared up a prop into a 87 deg wheelie-stand
   * (41.8-56 s and 1-2 re-spots, against 34.6 s clean before). So the cap RISES with the line
   * error: `aLatSteerCap` on the line, this value once |errorLat| is `lineErrSlow` + 1.5 m out.
   */
  aLatSteerCapErr: number;
  /** |errorLat| (m) past which the driver trims its speed to get back on the line. */
  lineErrSlow: number;
  /** Fraction of speed trimmed per metre of error past `lineErrSlow`. */
  lineErrGain: number;
  /**
   * BODY ROLL (rad) above which the driver lifts its feet exactly as it does past `tumbleUpY`.
   * This is the lean that actually precedes a rollover: measured on Nashville, the truck leaned
   * to -23 deg (0.40 rad) through the corner entry at 10.4 m/s and went over 0.4 s later, while
   * upY was still 0.87 the whole way (upY could not see it). 0.26 = 15 deg; 0 disables it.
   */
  tumbleRoll: number;
  /**
   * RAMP-PITCH THROTTLE LIFT (total tilt, upY): the measured fix for the arena ramps. With the
   * throttle held up a 0.6-0.8 grade face the truck crosses the crest at 8-9 m/s and lands 8 m
   * later on its lid (Albuquerque 1-2 re-spots a race, Nashville 2); easing OFF the throttle while
   * the body is pitched past this makes the launch a hop and the landing a landing — measured on
   * the arenas with everything else equal: Albuquerque 45.8/43.1/43.4 -> 27.0/27.4/27.3 (0
   * re-spots, minUpY 0.6), Nashville 43.2 -> 41.2, Fargo 27.7/22.5/29.0 -> 21.0/21.1/21.0.
   *
   * IT ONLY APPLIES WHILE THE TRUCK IS MOVING (`pitchLiftMinSpeed`). A truck that has stalled ON a
   * ramp face is pitched 50-56 deg and nearly stopped: lifting there is a DEADLOCK (measured on
   * Tacoma: the truck sat on the face at 0.0 m/s for the rest of the 90 s heat with pitch 56 deg
   * and the throttle at zero, because every step re-entered this branch). A slow, pitched truck
   * needs its throttle to climb; only a moving one is at risk of launching.
   */
  tumbleUpY: number;
  /** m/s below which `tumbleUpY` does NOT apply (the truck is climbing, not launching). */
  pitchLiftMinSpeed: number;
  /**
   * THE TILT GATE DOES NOT APPLY TO A NOSE-DOWN DIVE ON LEVEL GROUND: |pitch| past this (rad,
   * nose DOWN) on dirt whose grade is under `rampGrade` is a landing, not a launch.
   *
   * The gate is there to stop the throttle doing two things — launching the truck off a crest
   * faster than the plan allows, and holding a wheelie. Neither is on when the nose is down on
   * level dirt: that is a truck that has just landed nose-first, and the throttle is the remedy
   * (the front wheels bite and the chassis comes back down). Held unconditionally the gate cut the
   * pedals on exactly that truck. Measured on tacoma: landing off the table-top's crest at -36 deg,
   * the gate held the throttle at ZERO for the whole 6 m of plateau, the truck coasted off the
   * 1.16 m end ledge with no attitude control, dug its nose in at -73 deg, ended up pointing back
   * down its own lane and lost 13 s in one run of three (57.8 s against its own 44.4 s, min upY
   * 0.28). Nose-UP pitch still gates (a wheelie IS throttle), and so does any real slope — the
   * ramp faces are what the gate was measured for. 0 disables the exemption.
   */
  divePitch: number;
  /** Total tilt past which the driver lifts REGARDLESS of speed: past 90 deg it is not climbing. */
  lidUpY: number;
  /**
   * s the lean/tilt gates may hold the pedals at zero while the truck is NOT MOVING. A truck that
   * has come to rest leaning is not going over — it is sitting on something (a prop, a bank, its
   * own sill), and holding the pedals at zero for ever is a deadlock, not a save: measured on
   * atlanta-2009, the AI came to rest on its flank at 37 deg (upY 0.80, so the re-spot's 0.25 never
   * fired) and sat with zero throttle for the remaining 125 s of the heat — a DNF. Past this the
   * driver lets the stuck/reverse logic try to rock itself off whatever it is resting on.
   */
  tumbleMaxT: number;
  /**
   * THE LEAN GUARD: |roll| (rad) at which the driver starts giving back steering and throttle, and
   * the roll at which it has given all of `leanSteer` of the steering and ALL of the throttle (it
   * also scales the trip guard `aLatSteerCap`). A truck that is up on two wheels does not need more
   * lock, it needs less; and the throttle is what pitches a leaning truck the rest of the way over.
   *
   * IT SHIPS OFF (0), ON MEASUREMENT: with the guard at 0.20 rad / 0.55 / 0.60, world-finals-25
   * went 22.97-23.00 clean -> 25.98-27.24 with a re-spot, Tacoma 41.8 -> 45.0-46.1, and the two
   * arenas it was written for did not move (Nashville 42.23 both ways, Fargo 21.25 both ways,
   * Albuquerque 38.03 both ways). The roll it was written to stop is now caught by the two-sided
   * trip guard (`aLatSteerCap` on the line / `aLatSteerCapErr` off it) instead.
   */
  leanRoll: number;
  /** |roll| (rad) at which the lean guard has taken all of `leanSteer` and all of the throttle. */
  leanRollFull: number;
  /** Fraction of the steering demand the lean guard removes at full strength (0.75 = most of it). */
  leanSteer: number;
  /** Throttle held in the air (the wheels keep spinning; it lands better than a dead truck). */
  airThrottle: number;
  /** Most steering the driver will hold in the air (units of `right`, 0.3 = ~9 deg of lock). */
  airSteerMax: number;
  /** Grade (m/m) within `rampLook` metres ahead that counts as a ramp face. */
  rampGrade: number;
  rampLook: number;
  /** m/s over plan a ramp face will still tolerate before the driver brakes on it anyway. */
  rampOverOk: number;
  /**
   * Metres ahead the BRAKE FEED-FORWARD reads the plan (`a = (v^2 - v_plan(s+look)^2) / 2 look`).
   * The speed plan's backward pass sizes every braking distance on `brakeG`, i.e. a FULL brake
   * from the exact point — so the pedal has to ask for the deceleration the plan needs, not a
   * fraction of the speed error. Measured on Albuquerque before this: 0.4 m/s over plan asked for
   * 10 % of brake, the truck carried 1.4 m/s too much into a crest cap, entered the ramp face at
   * 8.3 m/s where the plan wanted 6.93 and landed on its lid (minUpY -0.09, 1 respot).
   */
  brakeLook: number;
  /** m/s² of plan-implied deceleration under which the driver does not brake at all. */
  brakeDead: number;
  /** Most brake a ramp face is allowed to see (0 = never brake on one): a hard brake there
   *  unloads the rear axle and pitches the nose down at the lip. */
  rampBrakeMax: number;
  /** Below this speed with the throttle down counts as "not moving" (m/s). */
  stuckSpeed: number;
  /** How long that has to last before the driver backs up (s). */
  stuckTime: number;
  /** How long one reverse leg lasts (s). */
  reverseTime: number;
  /** Distance the truck must cover per `stuckTime` window to count as moving (m). */
  stuckDist: number;
  /**
   * s of sitting still with every reverse leg already spent before the legs are handed back.
   * The leg cap stops the driver oscillating, but with no way back it also parks a truck that is
   * genuinely wedged (measured: the AI sat at 0 m/s for 120 s against a prop once all three legs
   * were gone).
   */
  stuckCooldown: number;
  /**
   * AVOIDANCE — a truck that is STANDING on the lane ahead (see the AVOIDANCE note below).
   * `avoidLook` is how far ahead (m) it is seen; `avoidSlowSpeed` the forward speed (m/s) under
   * which the other truck counts as stopped; `avoidHalfWidth` each truck's half width (m), so
   * `2 x avoidHalfWidth` is the corridor the driver will not enter and `+ avoidMargin` is the
   * centre-to-centre gap it passes at; `avoidMaxShift` the most it will move off its own lane (m);
   * `avoidSpeed` the speed cap (m/s) while it is off its lane; `avoidRamp` the arc (m) it takes to
   * slide out and to rejoin; `avoidStepUp` how much of a step UP over the lane's own height the
   * detour line may have (m — you cannot climb a wall, you may drop off one); `avoidGrade` the
   * steepest along-path grade (m/m) that line may have; `avoidStopGap` how far behind the obstacle
   * it comes to a stop when there is nowhere to go round. 0 for `avoidLook` disables the lot.
   */
  avoidLook: number;
  avoidSlowSpeed: number;
  avoidHalfWidth: number;
  avoidMargin: number;
  avoidMaxShift: number;
  avoidSpeed: number;
  avoidRamp: number;
  avoidStepUp: number;
  avoidGrade: number;
  avoidStopGap: number;
  /**
   * REJOIN — what happens after the truck has been knocked or has spun OFF its lane.
   *
   * WHY IT EXISTS (measured on Houston 26 Fall, World Finals 25 and Indy 2008). The aim point is
   * `lane point at s + look`, and `s` is the race's own lane projection, which is windowed to
   * +-45 m and CLAMPED to the lane's length. A truck that ends up 20-60 m off the lane therefore
   * has two compounding faults: `s` pins at the lane's end (so the aim point stops moving and the
   * driver circles it for ever — Houston ran 131 s of a 181 m lap, 61 m off its lane, World Finals
   * 98.8 s of 273 m), and the lateral trim term `-kLatTrim * eLat` swings the aim point 21 m out
   * sideways at a 60 m error. Neither is recoverable by any tuning of the other terms: the truck
   * has to be TOLD where its lane is.
   *
   * So when |lateral error| exceeds `rejoinErr` the driver drops the racing line, finds the NEAREST
   * point of the lane by a full-path projection (one scan, only while off-line), aims a short
   * `rejoinLook` metres up the lane from there with no apex cut and no chord correction, trims its
   * speed to `rejoinSpeed`, and holds that until it is back inside `rejoinErr`. The lateral trim
   * itself is clamped to `trimMax` in every case, so no error, however large, can move the aim
   * point further than that.
   */
  rejoinErr: number;
  /** Metres up the lane the aim point sits while rejoining (short: the lane may be behind us). */
  rejoinLook: number;
  /** Speed cap (m/s) while off the lane and coming back to it. */
  rejoinSpeed: number;
  /** Most the lateral-error trim may move the aim point (m). */
  trimMax: number;
}

export const AI_TUNING: AiTuning = {
  maxSpeed: 15.5,
  cornerG: 6.5,
  brakeG: 5.6,
  over: 0.35,
  throttleMin: 0.5,
  throttleBand: 2.2,
  kE: 0.7,
  kYaw: 0.6,
  kDamp: 0.3,
  lookMin: 5.5,
  lookGain: 0.28,
  lookMax: 10.0,
  kFeedDist: 1.5,
  cutMax: 0.35,
  kLatTrim: 0.35,
  steerGain: 1.0,
  steerRate: 3.4,
  steerFade: 0.62,
  steerFadeSpeed: 25,
  minRadius: 2.6,
  curvSpan: 2.0,
  curvSmooth: 1.0,
  jumpPlan: true,
  crestG: 0.50,
  launchGain: 0.45,
  landGrade: 0,
  landSpan: 1.5,
  maxJump: 5.0,
  kFFGain: 1.35,
  aLatSteerCap: 7.2,
  aLatSteerCapErr: 8.5,
  lineErrSlow: 1.5,
  lineErrGain: 0.07,
  tumbleUpY: 0.85,
  pitchLiftMinSpeed: 1.5,
  divePitch: 0.40,
  lidUpY: 0.15,
  tumbleMaxT: 1.2,
  tumbleRoll: 0.50,
  leanRoll: 0,
  leanRollFull: 0.55,
  leanSteer: 0.60,
  airThrottle: 0.45,
  airSteerMax: 0.3,
  rampGrade: 0.11,
  rampLook: 2.5,
  rampOverOk: 1.2,
  brakeLook: 2.5,
  brakeDead: 0.9,
  rampBrakeMax: 0.5,
  stuckSpeed: 0.9,
  stuckTime: 0.9,
  reverseTime: 1.4,
  stuckDist: 0.5,
  stuckCooldown: 1.6,
  avoidLook: 34,
  avoidSlowSpeed: 3.0,
  avoidHalfWidth: 1.95,
  avoidMargin: 1.25,
  avoidMaxShift: 6.5,
  avoidSpeed: 7.0,
  avoidRamp: 12,
  avoidStepUp: 0.35,
  avoidGrade: 0.30,
  avoidStopGap: 4.0,
  rejoinErr: 4.0,
  rejoinLook: 5.0,
  rejoinSpeed: 7.5,
  trimMax: 3.0,
};

/** Truck geometry the steering maths needs (defaults match truck.ts TRUCK). */
export const AI_TRUCK_GEOM = {
  wheelbase: 3.048,
  /** Full-lock angle of the front axle (rad) — TRUCK.frontSteer. */
  frontSteer: 0.52,
};

/**
 * THE RATING -> PACE MAP (`racing.ts armHeat()` calls this). A rating is the bracket / career
 * strength, 0.70 .. 1.30 with 1.00 = the base pace. It scales BOTH ends of the driver:
 *   speed  = base * rating          (a 1.14 truck is 14 % quicker down the straight)
 *   corner = base * rating, capped  (a 0.80 truck carries 5.2 m/s² = 0.53 g into a corner where
 *                                    the base driver carries 6.5 = 0.66 g)
 * Cornering is where most of a lap is won on all 11 layouts, and the truck's own engine already
 * caps a straight at ~32 mph, so scaling only the top speed made a 1.14 opponent barely
 * distinguishable from a 0.80 one. THE CAP IS `RATING_CORNER_CAP` = 1.0 NOW — the rating can make
 * an opponent slower in a corner but not faster than the base budget, because the base budget is
 * already at the measured ceiling on wmt-fargo-2026-racing (see AiTuning.cornerG; at the old 1.25x
 * multiplier the top opponent would ask for 8.1 m/s² = 0.83 g on a 0.90 g tyre and 0/4 of its
 * heats finished upright there).
 */
export const RATING_CORNER_CAP = 1.0;

export function ratingPace(
  rating: number, base: { speed: number; cornerG: number } = { speed: 26.0, cornerG: 6.5 },
): { maxSpeed: number; cornerG: number } {
  const r = Math.min(RATING_CORNER_CAP + 0.4, Math.max(0.6, Number.isFinite(rating) ? rating : 1));
  return {
    maxSpeed: base.speed * r,
    // CORNERING NEVER EXCEEDS THE BASE BUDGET (RATING_CORNER_CAP = 1.0): a weaker opponent corners
    // less than the base driver, a stronger one only goes faster down the straight. It was 1.25x
    // of a 4.2 base (0.53 g) when the tyre gave 0.61 g laterally; on μ 0.90 the same 1.25x is
    // 0.83 g, which is the number that put 4 of 4 Fargo heats on their lids in the audit above.
    cornerG: Math.min(base.cornerG * RATING_CORNER_CAP, base.cornerG * r),
  };
}

// --------------------------------------------------------------------- paths ---

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Smoothstep of `x` over [lo, hi] (0 below, 1 above, C1 in between). */
const smoothstep01 = (x: number, lo: number, hi: number): number => {
  if (!(x > lo)) return 0;
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
};

/**
 * AVOIDANCE — going round a truck that is STANDING on the lane.
 *
 * WHY IT EXISTS. The two lanes of an arena oval are COLLINEAR on their straights: lane 1 is lane 0
 * shifted ALONG the straight and rotated half a lap, so the AI's own racing line runs through the
 * PLAYER's grid slot once a lap. If that truck is still standing there when the AI arrives — a
 * stalled start, a player holding the brake, the audit's "player parked" condition — the AI drives
 * straight into it at racing speed. Measured on wmt-nashville-2026-racing: a square hit at 13.2 m/s
 * at x 22.4, z -18.3 (lane 1's straight is lane 0's line, 4.2 m further along it) that threw BOTH
 * trucks over (AI upY 0.86 -> -0.21, the parked player 1.000 -> -0.22) and cost 1-3 re-spots a
 * 2-lap race, minUpY -0.2, one DNF in three. The SAME geometry is behind the audit's re-spots on
 * sunrise-2026-racing (the player's slot is 0.00 m off the AI's lane at s 69) and
 * wmt-albuquerque-2026-racing (0.00 m at s 93) — and it is why those two read 40-50 s with 1-2
 * re-spots in an audit while their own `verify` blocks, measured with the player OUT OF THE WAY,
 * read 32 s and 39 s clean. With the parked truck moved 47 m off the lane, Nashville's AI runs the
 * full 296.5 m in 31.6 s with 0 re-spots and minUpY 0.864: the driving on the 0.91 m pads was
 * never the problem.
 *
 * WHAT IT DOES, and only while the other truck is nearly stopped and inside the collision corridor
 * ahead: it plans ONE DETOUR LINE — a parallel line `off` metres off the lane, slid out of the
 * lane and back into it where the ground under BOTH lines is level (so the truck changes lanes on
 * flat dirt and never over a bank, a bank foot or a pad edge), and driven only if that line is
 * itself smooth — then holds it until the truck is behind. Where no such line exists it closes up
 * and stops behind the obstacle instead of ramming it. A truck that is RACING (over
 * `avoidSlowSpeed`) is never avoided: the AI does not give way to an opponent on equal terms.
 */
interface Detour {
  /** Arc window: the slide out of the lane, the plateau, and the slide back in (m). */
  s0: number;
  s1: number;
  s2: number;
  s3: number;
  /** Signed lateral offset of the detour line (+ = to the LEFT of the lane), metres. */
  off: number;
  /** Where the obstacle was along the lane when the detour was planned (m). */
  sObs: number;
}

/** The detour line's lateral offset at arc distance `s` (0 outside the window). */
function detourProfile(s: number, d: Detour): number {
  if (s <= d.s0 || s >= d.s3) return 0;
  if (s < d.s1) return d.off * smoothstep01(s, d.s0, d.s1);
  if (s <= d.s2) return d.off;
  return d.off * (1 - smoothstep01(s, d.s2, d.s3));
}

/** Half the length of a truck (m): how far either side of its centre an obstacle reaches. */
const AVOID_HALF_LEN = 2.6;
/** Metres of arc before the obstacle's tail at which the detour line must be fully reached (the
 *  truck's lateral response lags the aim point — see planDetour). */
const AVOID_SETTLE = 3.5;

/** Wrap an angle to (-pi, pi]. */
export function wrapPi(a: number): number {
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x <= -Math.PI) x += Math.PI * 2;
  return x;
}

/**
 * Build a polyline from `[x, z]` pairs (or `{x, z}` objects), dropping duplicate points and
 * accumulating arc length. `closed` appends the closing segment when the last point is not
 * already on the first.
 */
export function buildPath(points: Array<[number, number] | { x: number; z: number }>, closed = false): Path2 {
  const pts: Array<{ x: number; z: number }> = [];
  for (const p of points || []) {
    const x = Number(Array.isArray(p) ? p[0] : (p as any)?.x);
    const z = Number(Array.isArray(p) ? p[1] : (p as any)?.z);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(prev.x - x, prev.z - z) < 1e-3) continue;
    pts.push({ x, z });
  }
  if (pts.length >= 2 && closed) {
    const a = pts[0], b = pts[pts.length - 1];
    if (Math.hypot(a.x - b.x, a.z - b.z) > 1e-3) pts.push({ x: a.x, z: a.z });
  }
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  }
  return { pts, cum, length: cum.length ? cum[cum.length - 1] : 0, closed };
}

/** Concatenate a path `times` times (a loop run for several laps). */
export function unrollPath(base: Path2, times: number): Path2 {
  const n = Math.max(1, Math.round(times));
  const pts: Array<{ x: number; z: number }> = base.pts.map((p) => ({ x: p.x, z: p.z }));
  if (n === 1) return { pts, cum: base.cum.slice(), length: base.length, closed: base.closed };
  for (let k = 1; k < n; k++) {
    // skip the duplicated join point (base.pts[0] === base.pts[last] for a closed path)
    const from = base.closed ? 1 : 0;
    for (let i = from; i < base.pts.length; i++) pts.push({ x: base.pts[i].x, z: base.pts[i].z });
  }
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  }
  return { pts, cum, length: cum.length ? cum[cum.length - 1] : 0, closed: false };
}

/** Which segment arc distance `s` falls in, and how far along it (0..1). */
function locate(p: Path2, s: number): { i: number; t: number } {
  const n = p.pts.length;
  if (n < 2) return { i: 0, t: 0 };
  let x = s;
  if (p.closed) {
    if (p.length <= 0) return { i: 0, t: 0 };
    x = ((x % p.length) + p.length) % p.length;
  } else {
    x = clamp(x, 0, p.length);
  }
  // binary search: cum is monotonically increasing
  let lo = 0, hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (p.cum[mid] <= x) lo = mid; else hi = mid;
  }
  const seg = p.cum[hi] - p.cum[lo];
  const t = seg > 1e-9 ? (x - p.cum[lo]) / seg : 0;
  return { i: lo, t };
}

/** Position and unit tangent at arc distance `s` (extrapolates straight past the ends). */
export function pointAt(p: Path2, s: number): { x: number; z: number; tx: number; tz: number } {
  const n = p.pts.length;
  if (n === 0) return { x: 0, z: 0, tx: 0, tz: 1 };
  if (n === 1) return { x: p.pts[0].x, z: p.pts[0].z, tx: 0, tz: 1 };
  // allow asking past the end (keep the last tangent, run off the end of the polyline)
  if (!p.closed && s >= p.length) {
    const a = p.pts[n - 2], b = p.pts[n - 1];
    const L = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const tx = (b.x - a.x) / L, tz = (b.z - a.z) / L;
    const over = s - p.length;
    return { x: b.x + tx * over, z: b.z + tz * over, tx, tz };
  }
  const { i, t } = locate(p, s);
  const a = p.pts[i], b = p.pts[Math.min(n - 1, i + 1)];
  const L = Math.hypot(b.x - a.x, b.z - a.z) || 1;
  return {
    x: a.x + (b.x - a.x) * t,
    z: a.z + (b.z - a.z) * t,
    tx: (b.x - a.x) / L,
    tz: (b.z - a.z) / L,
  };
}

/** Signed curvature (1/m, positive = turning towards +X/left) at arc distance `s`. */
export function curvatureAt(p: Path2, s: number, ds = 2.5): number {
  if (p.pts.length < 3) return 0;
  const a = pointAt(p, s - ds);
  const b = pointAt(p, s);
  const c = pointAt(p, s + ds);
  const abx = b.x - a.x, abz = b.z - a.z;
  const bcx = c.x - b.x, bcz = c.z - b.z;
  const acx = c.x - a.x, acz = c.z - a.z;
  const cross = abx * bcz - abz * bcx;
  const la = Math.hypot(abx, abz), lb = Math.hypot(bcx, bcz), lc = Math.hypot(acx, acz);
  const denom = la * lb * lc;
  if (denom < 1e-6) return 0;
  // Menger curvature: 2 * area / (|ab| |bc| |ca|). In this engine's frame (+Z forward, +Y up, a
  // positive yaw turning +Z towards +X) a LEFT turn has a NEGATIVE (x, z) determinant, so the
  // left-positive curvature is minus it. (Measured on Tacoma lane 1: the turn at s 13-20 sweeps
  // the yaw -102 -> -121 deg — right, in the game's own yaw convention — and the determinant there
  // is +0.0805/m, i.e. 0.0805/m of RIGHT-hand curvature.) The old driver only ever read |k|, so
  // the sign had never been exercised.
  return (-2 * cross) / denom;
}

/**
 * Project a world point onto the polyline, searching only within `window` metres of `hintS`
 * (so a lane that loops back on itself cannot snap progress to the wrong lap). Returns the arc
 * distance of the closest point and the distance from the path.
 */
export function projectOnPath(
  p: Path2, x: number, z: number, hintS: number, window = 45,
): { s: number; dist: number } {
  const n = p.pts.length;
  if (n === 0) return { s: 0, dist: Infinity };
  if (n === 1) return { s: 0, dist: Math.hypot(x - p.pts[0].x, z - p.pts[0].z) };
  const lo = Math.max(0, hintS - window);
  const hi = Math.min(p.length, hintS + window);
  let bestS = clamp(hintS, 0, p.length);
  let bestD = Infinity;
  for (let i = 0; i < n - 1; i++) {
    const s0 = p.cum[i], s1 = p.cum[i + 1];
    if (s1 < lo || s0 > hi) continue;
    const a = p.pts[i], b = p.pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-12) continue;
    let t = ((x - a.x) * dx + (z - a.z) * dz) / len2;
    t = clamp(t, 0, 1);
    const px = a.x + dx * t, pz = a.z + dz * t;
    const d = Math.hypot(x - px, z - pz);
    if (d < bestD) {
      bestD = d;
      bestS = s0 + (s1 - s0) * t;
    }
  }
  if (!isFinite(bestD)) {
    // nothing in the window (truck far off the lane): fall back to a full scan
    for (let i = 0; i < n - 1; i++) {
      const a = p.pts[i], b = p.pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-12) continue;
      let t = ((x - a.x) * dx + (z - a.z) * dz) / len2;
      t = clamp(t, 0, 1);
      const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
      if (d < bestD) { bestD = d; bestS = p.cum[i] + (p.cum[i + 1] - p.cum[i]) * t; }
    }
  }
  return { s: bestS, dist: bestD };
}

// -------------------------------------------------------------- lane profile ---

/** Spacing of the lane model's samples (m). */
const LANE_DS = 0.5;
const GRAVITY = 9.81;

/** The lane, measured once: geometry, curvature, terrain, and the speed the truck may carry. */
interface LaneModel {
  ds: number;
  n: number;
  length: number;
  x: Float64Array;
  z: Float64Array;
  tx: Float64Array;
  tz: Float64Array;
  /** Signed smoothed curvature (1/m, + = left). */
  k: Float64Array;
  /** Corner limit before braking/jump caps: `sqrt(cornerG / |k|)` (m/s). */
  corner: Float64Array;
  /** The speed plan: the most the truck may be doing at this sample (m/s). */
  v: Float64Array;
  /** Dirt height / grade along the lane (null when no groundY was handed in). */
  h: Float64Array | null;
  grade: Float64Array | null;
  /** 1 where a crest caps the launch speed (a jump the truck cannot brake on). */
  crest: Uint8Array | null;
  /** The launch speed that crest allows (m/s) and where the truck lands (m). */
  vCrest: Float64Array | null;
  sLand: Float64Array | null;
}

/**
 * Measure a lane and plan its speeds. See the header: curvature first (a 4 m Menger stencil, then
 * a moving average, then the radius guard), then the corner limits, then the backward braking
 * pass, then the jump caps, then the backward pass again — so every crest's cap is propagated
 * back to the brake point in front of it.
 */
function buildLaneModel(
  path: Path2,
  T: AiTuning,
  groundY: ((x: number, z: number) => number) | null,
): LaneModel {
  const ds = LANE_DS;
  const n = Math.max(3, Math.ceil(path.length / ds) + 1);
  const x = new Float64Array(n), z = new Float64Array(n), tx = new Float64Array(n), tz = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = pointAt(path, Math.min(path.length, i * ds));
    x[i] = p.x; z[i] = p.z; tx[i] = p.tx; tz[i] = p.tz;
  }
  // ---- curvature: Menger over +-curvSpan, then a moving average over +-curvSmooth
  const span = Math.max(1, Math.round(T.curvSpan / ds));
  const k0 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - span), b = Math.min(n - 1, i + span);
    const abx = x[i] - x[a], abz = z[i] - z[a];
    const bcx = x[b] - x[i], bcz = z[b] - z[i];
    const acx = x[b] - x[a], acz = z[b] - z[a];
    const la = Math.hypot(abx, abz), lb = Math.hypot(bcx, bcz), lc = Math.hypot(acx, acz);
    const den = la * lb * lc;
    // left-positive, the same convention as curvatureAt() (see the note there)
    k0[i] = den > 1e-6 ? (-2 * (abx * bcz - abz * bcx)) / den : 0;
  }
  const smooth = Math.max(1, Math.round(T.curvSmooth / ds));
  let k = k0;
  let acc = new Float64Array(n);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      let sum = 0, cnt = 0;
      for (let j = Math.max(0, i - smooth); j <= Math.min(n - 1, i + smooth); j++) { sum += k[j]; cnt++; }
      acc[i] = sum / Math.max(1, cnt);
    }
    k = acc;
    acc = new Float64Array(n);
  }
  const kMax = 1 / Math.max(1.0, T.minRadius);
  for (let i = 0; i < n; i++) k[i] = clamp(k[i], -kMax, kMax);

  // ---- corner limits, and the "no braking allowed here" backward pass
  const corner = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const ak = Math.abs(k[i]);
    corner[i] = ak > 1e-4 ? Math.sqrt(T.cornerG / ak) : 1e3;
  }
  const v = Float64Array.from(corner);
  const back = (arr: Float64Array): void => {
    const a = 2 * T.brakeG * ds;
    const passes = path.closed ? 2 : 1;
    for (let p = 0; p < passes; p++) {
      for (let i = n - 2; i >= 0; i--) {
        const lim = Math.sqrt(arr[i + 1] * arr[i + 1] + a);
        if (arr[i] > lim) arr[i] = lim;
      }
    }
  };
  back(v);

  // ---- the jump plan (see the header)
  let h: Float64Array | null = null;
  let grade: Float64Array | null = null;
  let crest: Uint8Array | null = null;
  let vCrest: Float64Array | null = null;
  let sLand: Float64Array | null = null;
  if (groundY && T.jumpPlan) {
    h = new Float64Array(n);
    for (let i = 0; i < n; i++) h[i] = groundY(x[i], z[i]);
    grade = new Float64Array(n);
    for (let i = 1; i < n - 1; i++) grade[i] = (h[i + 1] - h[i - 1]) / (2 * ds);
    crest = new Uint8Array(n);
    vCrest = new Float64Array(n);
    sLand = new Float64Array(n);
    // ballistic fall from sample i at horizontal speed vv and vertical speed vUp; the arc length
    // flown is vv * t (a ramp is short and nearly straight, so arc length ~ horizontal distance)
    const flight = (i: number, vv: number, vUp: number): { sL: number; vL: number } => {
      const y0 = h![i];
      for (let t = 0.04; t <= 3.0; t += 0.02) {
        const s = i * ds + vv * t;
        const idx = Math.min(n - 1, Math.max(0, Math.round(s / ds)));
        const yB = y0 + vUp * t - 0.5 * GRAVITY * t * t;
        if (yB <= h![idx]) return { sL: s, vL: Math.hypot(vv, vUp - GRAVITY * t) };
      }
      return { sL: i * ds + vv * 3.0, vL: Math.hypot(vv, vUp - GRAVITY * 3.0) };
    };
    const vBefore = Float64Array.from(v);
    // ---- GENTLE CRESTS (AiTuning.crestG): a rise does not have to be a RAMP to launch the truck.
    // The ballistic scan below needs a lip (grade > 0.10) and takes its launch speed from that
    // grade, but a truck leaves the ground as soon as the dirt's own VERTICAL CURVATURE is tighter
    // than gravity can hold it: v^2 * |h''| > g. Houston 26 Fall's return leg climbs 0.47 m over
    // 12 m and drops it again — grade 0.07 up, -0.10 down, never a "ramp" — and at 17 m/s the AI
    // flew 1.3 s and landed 13 m off its lane on the east block (measured: airborne from s 161,
    // dev 0.05 -> 13.33 m). Its own plan had no cap there at all. So cap the plan at
    // sqrt(g * crestG / |h''|) wherever the height profile is convex, on a 2 m stencil of the
    // SMOOTHED height (a 5-10 cm dirt bump is not a crest: at 0.5 m sampling the raw second
    // difference reads 5.6 m/s caps on the flat of allegiant's start straight), and never on a
    // ramp face — a lip is the ballistic scan's business.
    if (T.crestG > 0) {
      const hs = new Float64Array(n);
      const sm = Math.max(1, Math.round(2.0 / ds));
      for (let i = 0; i < n; i++) {
        let sum = 0, cnt = 0;
        for (let j = Math.max(0, i - sm); j <= Math.min(n - 1, i + sm); j++) { sum += h![j]; cnt++; }
        hs[i] = sum / Math.max(1, cnt);
      }
      const m2 = Math.max(2, Math.round(2.0 / ds));           // 2 m each side
      const den = (m2 * ds) * (m2 * ds);
      for (let i = m2; i < n - m2; i++) {
        let gmax = 0;
        for (let j = Math.max(0, i - m2); j <= i; j++) if (grade![j] > gmax) gmax = grade![j];
        if (gmax > 0.10) continue;                            // a ramp: the scan below caps it
        const d2 = (hs[i + m2] - 2 * hs[i] + hs[i - m2]) / den;
        if (!(d2 < -1e-4)) continue;                          // convex only (a crest)
        const vCap = Math.sqrt((GRAVITY * T.crestG) / -d2);
        if (vCap < corner[i]) {
          corner[i] = vCap;
          crest![i] = 1;
          vCrest![i] = vCap;
          sLand![i] = i * ds + 1;
        }
      }
    }
    for (let i = 4; i < n - 4; i++) {
      // a crest: the dirt was climbing and has stopped climbing (a ramp lip, a mound top)
      if (!(grade[i - 1] > 0.10 && grade[i + 1] <= 0.02)) continue;
      // the steepest grade on the up-face is what throws the truck into the air, scaled by
      // LAUNCH GAIN: the wheels roll up the face, the front axle leaves first and the rear's last
      // push goes into pitching the nose up, so the CG leaves with about 0.45 of the grade's
      // vertical speed. Measured on Tacoma's three ramps: 3.56 m/s up at 8.4 m/s over a 0.77
      // grade (0.42), 2.27 at 8.4 over 0.77 (0.27).
      let gUp = 0;
      for (let j = Math.max(0, i - 8); j <= i; j++) if (grade[j] > gUp) gUp = grade[j];
      gUp *= T.launchGain;
      // the largest launch speed whose LANDING speed is still under what the plan allows at the
      // landing point (vBefore already carries the braking distance into every corner). Solved
      // by a SCAN, not a fixed-point loop: the landing point moves with the speed, so the
      // constraint is not monotonic and an iterative solve overshot down to 5 m/s on Tacoma.
      // The scan starts at the plan's own speed here (a cap above it is no cap at all) and the
      // allowance is clamped to what the truck could ever reach: the last samples of a lane have
      // no corner after them, so their plan reads 60 m/s and a 34 m/s launch "passed" on
      // Nashville's second-lap pad — measured, the truck flew 2.35 s and landed on its roof.
      const vCeil = 22;
      const maxJump = T.maxJump > 1 ? T.maxJump : 1e6;
      // A LANDING ON A LIP IS NOT A LANDING (see AiTuning.landGrade): the fastest launch that
      // clears the speed check is only taken if the dirt it lands on is flat for `landSpan`
      // metres; otherwise the scan keeps walking down to a slower launch that lands on flat dirt,
      // and if NOTHING lands flat the fastest launch that passed is used (a bad landing still beats
      // no plan at all).
      const spanN = Math.max(1, Math.round(Math.max(0, T.landSpan) / ds));
      const landsFlat = (idxL: number): boolean => {
        if (!(T.landGrade > 0)) return true;
        for (let j = Math.max(1, idxL - 1); j <= Math.min(n - 2, idxL + spanN); j++) {
          if (Math.abs(grade![j]) > T.landGrade) return false;
        }
        return true;
      };
      let best = 0;
      let fallback = 0;
      const v0 = Math.min(34, vBefore[i]);
      for (let vv = v0; vv >= 2.5; vv -= 0.25) {
        const f = flight(i, vv, vv * gUp);
        const idxL = Math.min(n - 1, Math.max(0, Math.round(f.sL / ds)));
        if (f.sL - i * ds > maxJump) continue;          // too long a flight: land shorter
        if (f.vL > Math.min(vCeil, vBefore[idxL])) continue;
        if (landsFlat(idxL)) { best = vv; break; }
        if (!fallback) fallback = vv;
      }
      if (!best) best = fallback;
      // only a cap that actually bites is recorded
      if (best > 0 && best < vBefore[i] - 0.05) {
        const f = flight(i, best, best * gUp);
        crest[i] = 1;
        vCrest[i] = best;
        sLand[i] = f.sL;
        corner[i] = Math.min(corner[i], best);
      }
    }
    v.set(corner);
    back(v);
  }

  return { ds, n, length: path.length, x, z, tx, tz, k, corner, v, h, grade, crest, vCrest, sLand };
}

// -------------------------------------------------------------------- driver ---

interface AiInfo {
  mode: 'drive' | 'reverse' | 'hold' | 'air' | 'tumble';
  targetSpeed: number;
  /** The top speed this step is allowed after the rubber band (`maxSpeed * speedScale`). */
  maxSpeed: number;
  lookAhead: number;
  targetX: number;
  targetZ: number;
  steer: number;
  forward: number;
  brake: number;
  stuckT: number;
  reverseT: number;
  reverseLegs: number;
  speedScale: number;
  errorYaw: number;
  /** Metres the truck is off the line it is following (+ = to the left of it). */
  errorLat: number;
  /** The speed the plan allows here, and the lane curvature it was built from (1/m). */
  planSpeed: number;
  curvature: number;
  /** True while the brake is held from the hysteresis state machine. */
  braking: boolean;
  /** Body ROLL this step (rad, + = leaning left) — what the lean guard reads. */
  roll: number;
  /** 0..1 lean-guard engagement (0 = not leaning, 1 = throttle and lock fully given back). */
  lean: number;
  /** The detour round a stopped truck: the lateral offset it is holding (m, + = left of the lane). */
  detour: number;
  /** Metres to the obstacle along the lane (negative = the truck is behind us). */
  detourGap: number;
  /** True while the other truck is stopped in the collision corridor ahead. */
  blocked: boolean;
  /** True when it is holding behind the obstacle because there is no way round it. */
  holding: boolean;
}

export class AiDriver {
  tuning: AiTuning;
  readonly info: AiInfo = {
    mode: 'hold', targetSpeed: 0, maxSpeed: 0, lookAhead: 0, targetX: 0, targetZ: 0,
    steer: 0, forward: 0, brake: 0, stuckT: 0, reverseT: 0, reverseLegs: 0, speedScale: 1, errorYaw: 0,
    errorLat: 0, planSpeed: 0, curvature: 0, braking: false, roll: 0, lean: 0,
    detour: 0, detourGap: 0, blocked: false, holding: false,
  };
  /** Steering actually commanded last step (rate-limited). */
  private steer = 0;
  /** Seconds with the throttle down and no ground being covered. */
  private stuckT = 0;
  /** Seconds left in the current reverse leg. */
  private reverseT = 0;
  /** Which way round the wheel goes in the current reverse leg. */
  private reverseSteer = 0;
  /** Reverse legs used since the truck last made real progress. */
  private reverseLegs = 0;
  /** Seconds spent sitting still with every reverse leg already spent. */
  private deadT = 0;
  /** Where the truck was at the last progress check. */
  private probeX = 0;
  private probeZ = 0;
  private probeT = 0;
  /** Seconds airborne. */
  private airT = 0;
  /** Seconds the lean/tilt gate has held the pedals at zero with the truck stopped (see tumbleMaxT). */
  private tumbleT = 0;
  /** Brake hysteresis: true while braking until the speed is back inside the plan. */
  private braking = false;
  /** The detour round a stopped truck on the lane (null = driving the lane itself). */
  private detour: Detour | null = null;
  /** The measured lane + speed plan (built on the first update). */
  private model: LaneModel | null = null;
  /** Heading at the last step (the yaw-rate damper's finite difference). */
  private prevYaw = 0;
  private prevYawT = 0;

  constructor(
    public path: Path2,
    tuning: Partial<AiTuning> = {},
    /** Dirt height under a world point: what lets the model see the ramps (see JUMP PLAN). */
    private groundY: ((x: number, z: number) => number) | null = null,
  ) {
    this.tuning = { ...AI_TUNING, ...tuning };
  }

  reset(): void {
    this.steer = 0;
    this.stuckT = 0;
    this.reverseT = 0;
    this.reverseSteer = 0;
    this.reverseLegs = 0;
    this.deadT = 0;
    this.probeT = 0;
    this.airT = 0;
    this.tumbleT = 0;
    this.braking = false;
    this.prevYawT = 0;
    this.detour = null;
    this.info.detour = 0;
    this.info.detourGap = 0;
    this.info.blocked = false;
    this.info.holding = false;
    this.info.mode = 'hold';
  }

  /** Force the next step to start from a known steering value (after a teleport). */
  seedSteer(v = 0): void {
    this.steer = clamp(v, -1, 1);
  }

  /** True while the driver is in a stuck-recovery reverse leg. */
  get reversing(): boolean { return this.reverseT > 0; }

  /** Build (or rebuild) the lane model. Called on the first update — never on a hot path. */
  private ensureModel(): LaneModel {
    if (!this.model) this.model = buildLaneModel(this.path, this.tuning, this.groundY);
    return this.model;
  }

  /** The lane model downsampled for the probes (`__RACE.aiProfile()`). */
  profileInfo(step = 2): any {
    const M = this.ensureModel();
    const rows: any[] = [];
    const every = Math.max(1, Math.round(step / M.ds));
    for (let i = 0; i < M.n; i += every) {
      rows.push({
        s: +(i * M.ds).toFixed(1), k: +(M.k[i] * 1000).toFixed(2),
        corner: +Math.min(60, M.corner[i]).toFixed(2), v: +Math.min(60, M.v[i]).toFixed(2),
        h: M.h ? +M.h[i].toFixed(2) : null, grade: M.grade ? +M.grade[i].toFixed(3) : null,
        crest: M.crest ? M.crest[i] : 0, vCrest: M.vCrest ? +M.vCrest[i].toFixed(2) : 0,
      });
    }
    return {
      length: +M.length.toFixed(2), ds: M.ds, samples: M.n, rows,
      crests: M.crest
        ? Array.from(M.crest)
          .map((c, i) => (c ? { s: +(i * M.ds).toFixed(1), v: +M.vCrest![i].toFixed(2), sLand: +M.sLand![i].toFixed(1) } : null))
          .filter(Boolean)
        : [],
    };
  }

  /** Linear interpolation of a per-sample array at arc distance `s`. */
  private at(arr: Float64Array, s: number, M: LaneModel): number {
    const f = s / M.ds;
    const i = Math.floor(f);
    if (i < 0) return arr[0];
    if (i >= M.n - 1) return arr[M.n - 1];
    const t = f - i;
    return arr[i] + (arr[i + 1] - arr[i]) * t;
  }

  /** The lane point and its LEFT unit normal at arc distance `s` (see the sign note on eLat). */
  private leftOf(M: LaneModel, s: number): { x: number; z: number; lx: number; lz: number } {
    const tx = this.at(M.tx, s, M), tz = this.at(M.tz, s, M);
    return { x: this.at(M.x, s, M), z: this.at(M.z, s, M), lx: tz, lz: -tx };
  }

  /**
   * PLAN A DETOUR ROUND A STOPPED TRUCK (see the AVOIDANCE note).
   *
   * A candidate is one lateral offset `off` (the two candidates are "pass on the side the truck is
   * already off" first, then the other side), and it is only accepted when
   *   1. it is within `avoidMaxShift` of the lane,
   *   2. the slide OUT of the lane and the slide BACK into it can be done where the lane and the
   *      detour line are LEVEL with each other (`avoidStepUp`) — which is what keeps the truck off
   *      a pad edge, a bank foot or a wall: on Nashville the lane climbs the 0.91 m pad at x 24, so
   *      the slide back in is found at x 10.4 where the pad has ended,
   *   3. the detour line itself is smooth along its length (`avoidGrade`, sampled every metre).
   * Returns true when a detour was set. Nothing here runs unless a stopped truck is on the lane.
   */
  private planDetour(M: LaneModel, sObs: number, latObs: number, halfLen: number): boolean {
    const T = this.tuning;
    const gy = this.groundY;
    if (!gy || !M.h || !(T.avoidLook > 0)) return false;
    const need = 2 * T.avoidHalfWidth + T.avoidMargin;
    const ramp = Math.max(4, T.avoidRamp);
    // The detour line has to be reached BEFORE the obstacle, not level with it: the truck's lateral
    // response lags the aim point by ~1.3 m at 8.5 m/s (measured on sunrise-2026-racing: at full
    // profile it was only 4.06 m out of 4.89 when the obstacle was 2.3 m ahead, and clipped it).
    // So the plateau starts `AVOID_SETTLE` m before the obstacle's tail.
    const aA = sObs - halfLen - AVOID_SETTLE;           // clear of its tail from here ...
    const aB = sObs + halfLen + 1.5;                    // ... to here
    const groundOff = (s: number, off: number): number => {
      const L = this.leftOf(M, s);
      return gy(L.x + L.lx * off, L.z + L.lz * off);
    };
    const laneH = (s: number): number => this.at(M.h as Float64Array, s, M);
    const level = (s: number, off: number): boolean => Math.abs(groundOff(s, off) - laneH(s)) <= T.avoidStepUp;
    const first = latObs >= 0 ? -1 : 1;                 // it is off to our left: pass on the right
    for (const dir of [first, -first]) {
      const off = latObs + dir * need;
      if (!(Math.abs(off) <= T.avoidMaxShift)) continue;
      // where the lane and the detour line are level: the slide out ends there, the slide back
      // starts there. A candidate with no level ground within 45 m either side is not drivable.
      let s1 = aA;
      while (s1 > Math.max(1, aA - 45) && !level(s1, off)) s1 -= 1;
      if (!level(s1, off)) continue;
      let s2 = aB;
      while (s2 < Math.min(M.length - 1, aB + 45) && !level(s2, off)) s2 += 1;
      if (!level(s2, off)) continue;
      const cand: Detour = {
        s0: Math.max(0, s1 - ramp), s1: Math.max(0.5, s1), s2: Math.min(M.length - 0.5, s2),
        s3: Math.min(M.length, s2 + ramp), off, sObs,
      };
      if (cand.s1 - cand.s0 < 3 || cand.s3 - cand.s2 < 3) continue;
      // the line itself: no step and no bank along it
      let ok = true;
      let prev = groundOff(cand.s0, detourProfile(cand.s0, cand));
      for (let s = cand.s0 + 1; s <= cand.s3; s += 1) {
        const hh = groundOff(s, detourProfile(s, cand));
        if (!(Math.abs(hh - prev) <= T.avoidGrade)) { ok = false; break; }
        prev = hh;
      }
      if (!ok) continue;
      this.detour = cand;
      return true;
    }
    this.detour = null;
    return false;
  }

  /**
   * One fixed physics step of driving. `s` is the truck's arc distance along the lane (metres);
   * `speedScale` is the rubber band (1 = the rating's own pace, >1 a little quicker); `other` is the
   * opponent truck when racing.ts knows where it is (`{ x, z, speed }`, its signed forward speed) —
   * what the avoidance reads. Omit it and the driver never avoids anything.
   */
  update(dt: number, pose: AiPose, s: number, speedScale = 1,
    other: { x: number; z: number; speed: number } | null = null): AiOutput {
    const T = this.tuning;
    const info = this.info;
    const M = this.ensureModel();
    const scale = clamp(Number.isFinite(speedScale) ? speedScale : 1, 0.5, 1.6);
    info.speedScale = scale;
    const vMax = T.maxSpeed * scale;
    info.maxSpeed = vMax;
    const sc = clamp(s, 0, M.length);

    // ---- stuck detection: throttle asked for, no ground covered ----
    const moving = Math.abs(pose.speed) > T.stuckSpeed;
    this.probeT += dt;
    if (this.probeT >= T.stuckTime) {
      const moved = Math.hypot(pose.x - this.probeX, pose.z - this.probeZ);
      if (moved >= T.stuckDist || moving) {
        this.probeX = pose.x;
        this.probeZ = pose.z;
        this.probeT = 0;
        this.stuckT = 0;
        this.deadT = 0;
        if (this.reverseT <= 0) this.reverseLegs = 0;
      } else if (this.reverseT <= 0) {
        this.stuckT += this.probeT;
        this.probeT = 0;
        this.probeX = pose.x;
        this.probeZ = pose.z;
        // every reverse leg is spent and it still has not moved: sit out the cooldown, then
        // hand the legs back so a wedged truck keeps trying instead of parking for the heat
        if (this.reverseLegs >= 4) {
          this.deadT += T.stuckTime;
          if (this.deadT >= T.stuckCooldown) {
            this.deadT = 0;
            this.reverseLegs = 0;
            this.stuckT = 0;
          }
        }
      }
    }

    // ---- GOING OVER: feet off the pedals (see AiTuning.tumbleUpY / tumbleRoll) ----
    // The wheels come off the lock at the driver's own steering rate and the pedals go to zero
    // (no throttle, no brake), which is what opens the rollover carry's input gate so the carry
    // can finish the roll. Nothing else is touched: the truck is still the truck.
    // TWO gates, because they are two different failures: upY is TOTAL tilt (a 0.6 grade ramp face
    // reads 0.82 with no lean) and `roll` is the LEAN — the one that actually precedes a rollover.
    const rollAbs = Number.isFinite(pose.roll) ? Math.abs(pose.roll as number) : 0;
    const lidGate = T.lidUpY !== 0 && pose.upY < T.lidUpY;                // past 90 deg, always
    const rollGate = T.tumbleRoll > 0 && rollAbs > T.tumbleRoll;          // on two wheels, always
    // A NOSE-DOWN DIVE ON FLAT GROUND IS NOT A LAUNCH (AiTuning.divePitch): the tilt gate exists to
    // keep the throttle from doing two things — launching the truck off a crest, and holding a
    // wheelie — and neither of them is on when the nose is DOWN and the dirt under it is level. It
    // was cutting the pedals on a truck that had just landed nose-first off a ramp: measured on
    // tacoma, landing off the table-top's crest at -36 deg the gate held the throttle at ZERO for
    // the whole 6 m of plateau, the truck coasted off the 1.16 m end ledge with no attitude
    // control, dug its nose in at -73 deg, ended up pointing back down its own lane and lost 13 s
    // (57.8 s against its own 44.4 s, min upY 0.28). The throttle is the remedy there: the front
    // wheels bite and the chassis comes back down.
    // Kept for a NOSE-UP pitch (a wheelie IS caused by throttle), and kept on any slope (|grade| >=
    // rampGrade) — the ramp faces are exactly what the gate was measured for.
    let diveNow = false;
    if (T.divePitch > 0 && Number.isFinite(pose.pitch) && (pose.pitch as number) < -T.divePitch) {
      diveNow = !M.grade || Math.abs(this.at(M.grade, sc, M)) < T.rampGrade;
    }
    const tiltGate = !(Math.abs(pose.speed) < T.pitchLiftMinSpeed)        // pitched while MOVING
      && T.tumbleUpY > 0 && pose.upY < T.tumbleUpY && !diveNow;
    const gate = lidGate || rollGate || tiltGate;
    // A LEANING TRUCK THAT HAS STOPPED IS NOT GOING OVER (see AiTuning.tumbleMaxT): the gate may
    // not hold the pedals at zero for ever, or a truck resting on its flank against a prop with
    // upY 0.80 never moves and never re-spots. lidGate (past 90 deg) always holds.
    if (!gate || lidGate || moving) this.tumbleT = 0; else this.tumbleT += dt;
    if (gate && (lidGate || this.tumbleT < T.tumbleMaxT)) {
      const stepT = T.steerRate * dt;
      this.steer += clamp(-this.steer, -stepT, stepT);
      this.braking = false;
      this.stuckT = 0;
      this.probeT = 0;
      this.probeX = pose.x;
      this.probeZ = pose.z;
      info.mode = 'tumble';
      info.targetSpeed = 0;
      info.planSpeed = 0;
      info.forward = 0;
      info.brake = 0;
      info.steer = this.steer;
      info.stuckT = 0;
      info.braking = false;
      info.roll = Number.isFinite(pose.roll) ? (pose.roll as number) : 0;
      info.lean = 1;
      return { forward: 0, right: this.steer, brake: 0, handbrake: 0 };
    }

    // ---- reverse leg: back out, wheels turned the other way, then re-aim ----
    if (this.reverseT > 0) {
      this.reverseT = Math.max(0, this.reverseT - dt);
      this.steer = this.reverseSteer;
      info.mode = 'reverse';
      info.steer = this.steer;
      info.forward = -0.8;
      info.brake = 0;
      info.reverseT = this.reverseT;
      info.reverseLegs = this.reverseLegs;
      info.braking = false;
      info.roll = Number.isFinite(pose.roll) ? (pose.roll as number) : 0;
      info.lean = 0;
      // once the leg is over the truck re-aims at the lane on the next step (steer 0 first)
      if (this.reverseT === 0) {
        this.steer = 0;
        this.stuckT = 0;
        this.probeT = 0;
        this.probeX = pose.x;
        this.probeZ = pose.z;
        this.braking = false;
      }
      return { forward: -0.8, right: this.steer, brake: 0, handbrake: 0 };
    }
    if (this.stuckT >= T.stuckTime && this.reverseLegs < 4) {
      this.reverseLegs++;
      // the later legs are longer: back out gently first, then commit
      this.reverseT = T.reverseTime * (this.reverseLegs >= 3 ? 1.35 : 1);
      // back up with the wheel turned away from the direction the lane leaves us: in reverse a
      // positive `right` swings the NOSE left, which is the way back to a lane on our left
      const tgt = pointAt(this.path, sc + 10);
      const bearing = Math.atan2(tgt.x - pose.x, tgt.z - pose.z);
      this.reverseSteer = wrapPi(bearing - pose.yaw) > 0 ? 1 : -1;
      this.stuckT = 0;
      this.probeT = 0;
      this.probeX = pose.x;
      this.probeZ = pose.z;
      this.braking = false;
      info.mode = 'reverse';
      info.steer = this.reverseSteer;
      info.forward = -0.8;
      info.brake = 0;
      info.reverseT = this.reverseT;
      info.reverseLegs = this.reverseLegs;
      info.braking = false;
      return { forward: -0.8, right: this.reverseSteer, brake: 0, handbrake: 0 };
    }

    // ---- lane sample: heading error, lateral error, curvature ----
    // REJOIN (see AiTuning.rejoinErr): a truck this far off its lane is not racing any more. The
    // race's own `s` is windowed to +-45 m and clamped to the lane's length, so a truck that ends
    // up 20-60 m away pins `s` at the lane's end and then chases one fixed point for ever (Houston
    // 26 Fall: 131 s for a 181 m lap, 61 m off its lane). So we find the NEAREST point of the lane
    // ourselves — one full-path projection, only while off-line — and steer at a short aim point up
    // from there. Off-line the racing line's apex cut and chord correction are dropped entirely:
    // both assume the truck is ON the lane.
    let rejoining = false;
    let scAim = sc;
    {
      // allocation-free: this runs every fixed step (leftOf() builds an object)
      const xs0 = this.at(M.x, sc, M), zs0 = this.at(M.z, sc, M);
      const tx0 = this.at(M.tx, sc, M), tz0 = this.at(M.tz, sc, M);
      const e0 = (pose.x - xs0) * tz0 - (pose.z - zs0) * tx0;
      if (T.rejoinErr > 0 && Math.abs(e0) > T.rejoinErr) {
        const pr = projectOnPath(this.path, pose.x, pose.z, M.length * 0.5, M.length + 1);
        if (Number.isFinite(pr.dist) && pr.dist < Math.abs(e0)) scAim = clamp(pr.s, 0, M.length);
        rejoining = true;
      }
    }
    const kNow = this.at(M.k, scAim, M);
    const kAhead = this.at(M.k, scAim + T.kFeedDist, M);
    const yawLane = Math.atan2(this.at(M.tx, scAim, M), this.at(M.tz, scAim, M));
    const eYaw = wrapPi(yawLane - pose.yaw);
    const lx = Math.cos(yawLane), lz = -Math.sin(yawLane);          // the lane's "left"
    let eLat = (pose.x - this.at(M.x, scAim, M)) * lx + (pose.z - this.at(M.z, scAim, M)) * lz;
    // LINE CUT: in a corner the reference moves a few tenths of a metre inside, which shortens
    // the path and the steering work (full cut from an 8 m radius up, nothing on a straight)
    if (!rejoining && T.cutMax > 0 && Math.abs(kAhead) > 1e-3) {
      const t = clamp(Math.abs(kAhead) / 0.125, 0, 1);
      eLat -= Math.sign(kAhead) * T.cutMax * t;
    }

    // ---- airborne: no pedals; the front wheels come part-way back to the lane for the landing ----
    if (!pose.grounded) {
      this.airT += dt;
      this.braking = false;
      const fwd = clamp(T.airThrottle, 0.2, 1);
      // A truck that touches down with the wheel at full lock spins: measured on Tacoma, landing
      // 50 deg off the lane with 0.88 of steer put it on its side. Point the front wheels part-way
      // back along the lane instead, so the tyres bite in the direction of travel.
      const wantAir = clamp(
        -(eYaw + Math.atan(AI_TRUCK_GEOM.wheelbase * kAhead)) / AI_TRUCK_GEOM.frontSteer,
        -T.airSteerMax, T.airSteerMax,
      );
      const maxStepAir = T.steerRate * dt;
      this.steer += clamp(wantAir - this.steer, -maxStepAir, maxStepAir);
      info.mode = 'air';
      info.forward = fwd;
      info.brake = 0;
      info.steer = this.steer;
      info.targetSpeed = vMax;
      info.planSpeed = Math.min(vMax, this.at(M.v, scAim, M));
      info.errorYaw = eYaw;
      info.errorLat = eLat;
      info.curvature = kNow;
      info.lookAhead = T.kFeedDist;
      info.targetX = pose.x + Math.sin(yawLane) * 4;
      info.targetZ = pose.z + Math.cos(yawLane) * 4;
      info.roll = Number.isFinite(pose.roll) ? (pose.roll as number) : 0;
      info.lean = 0;
      return { forward: fwd, right: this.steer, brake: 0, handbrake: 0 };
    }
    this.airT = 0;

    // ---- steering: pure pursuit on the line + curvature feed-forward + yaw damping ----
    // Pure pursuit (aim at the lane point L metres ahead and put the front axle on the arc to
    // it) is what the old driver used and it is naturally damped on this truck; what it lacked was
    // the CHORD CORRECTION: the chord to that point cuts inside the lane by L^2 / 8R, so the
    // target is moved that far OUTWARD (and the deliberate apex cut, `cutMax`, back inward).
    const vAbs = Math.max(2.5, Math.abs(pose.speed));
    let yawRate = 0;
    if (this.prevYawT > 0 && dt > 1e-5) yawRate = wrapPi(pose.yaw - this.prevYaw) / dt;
    this.prevYaw = pose.yaw;
    this.prevYawT = dt;
    const look = clamp(T.lookMin + vAbs * T.lookGain, T.lookMin, T.lookMax);
    // ---- A STOPPED TRUCK ON THE LANE (see AVOIDANCE): go round it, or hold behind it ----
    let offNow = 0, offAim = 0, holdFor = Infinity;
    if (T.avoidLook > 0 && other && Number.isFinite(other.x) && Number.isFinite(other.z)) {
      const slow = Math.abs(other.speed) <= T.avoidSlowSpeed;
      const proj = projectOnPath(this.path, other.x, other.z,
        clamp(sc + T.avoidLook * 0.6, 0, M.length), T.avoidLook);
      const sO = proj.s;
      const Lo = this.leftOf(M, sO);
      const latO = (other.x - Lo.x) * Lo.lx + (other.z - Lo.z) * Lo.lz;
      const ahead = sO - sc;
      // in the collision corridor (two half-widths, measured from the LANE: a line 6 m apart stays
      // 6 m apart, and the driver's own lane-keeping error must not shrink the corridor it takes a
      // detour on — measured: with the error in the test, las-vegas's 6.0 m offset pair triggered
      // a detour and lost 0.85 s), stopped, ahead of us and in sight. `proj.dist` is the TRUE
      // perpendicular distance to the lane, so it is the test that keeps a projection that has
      // snapped to the wrong part of a loop (las-vegas: 39 m away, lateral component -3.0) out.
      const blocking = slow && ahead > -3.0 && ahead < T.avoidLook
        && proj.dist < 2 * T.avoidHalfWidth && Math.abs(latO) < 2 * T.avoidHalfWidth;
      if (blocking && (!this.detour || Math.abs(this.detour.sObs - sO) > 2.5)) {
        this.planDetour(M, sO, latO, AVOID_HALF_LEN);
      }
      if (this.detour && (!slow || ahead < -3.0 || sc > this.detour.s3 + 0.5)) this.detour = null;
      if (this.detour) {
        offNow = detourProfile(sc, this.detour);
        offAim = detourProfile(sc + look, this.detour);
      } else if (blocking) {
        // nowhere to go round it: close up behind the truck and stop instead of hitting it
        holdFor = ahead - AVOID_HALF_LEN - T.avoidStopGap;
      }
      info.detour = +offNow.toFixed(2);
      info.detourGap = +ahead.toFixed(1);
      info.blocked = blocking;
      info.holding = holdFor !== Infinity;
    } else if (this.detour) {
      this.detour = null;
      info.detour = 0;
      info.blocked = false;
      info.holding = false;
    }
    // the lane error the driver steers on, measured against the line it is actually holding
    const eLatRef = eLat - offNow;
    // The aim distance: `look` while racing, a short `rejoinLook` while off the lane (the lane may
    // be behind the truck, and a long aim point only makes it circle).
    const lookAim = rejoining ? Math.max(1.5, T.rejoinLook) : look;
    const kMid = this.at(M.k, scAim + lookAim * 0.5, M);
    const chordCut = (kMid * lookAim * lookAim) / 8;                // + = the chord cuts left
    const apexCut = T.cutMax * clamp(Math.abs(kMid) / 0.125, 0, 1) * Math.sign(kMid);   // + = left
    // ...and a fraction of the live lane error, so a pursuit that is running wide in a corner
    // pulls itself back instead of keeping its steady-state offset. On a detour the apex cut is
    // dropped (it would tuck the line back in towards the truck being passed) and the aim point
    // moves onto the detour line. The trim is CLAMPED to `trimMax` (see AiTuning.rejoinErr): at a
    // 60 m error it used to swing the aim point 21 m sideways and the truck circled for ever.
    const trim = clamp(eLatRef, -T.trimMax, Math.max(0.1, T.trimMax));
    const lateral = rejoining
      ? 0
      : (offNow !== 0 ? 0 : apexCut) - chordCut - T.kLatTrim * trim + offAim;
    const tgtX = this.at(M.x, scAim + lookAim, M) + lateral * lx;
    const tgtZ = this.at(M.z, scAim + lookAim, M) + lateral * lz;
    const dx = tgtX - pose.x, dz = tgtZ - pose.z;
    const dist = Math.max(1.0, Math.hypot(dx, dz));
    const err = wrapPi(Math.atan2(dx, dz) - pose.yaw);
    const rDes = Math.max(0, pose.speed) * kMid;                    // the yaw rate the lane wants
    const delta = Math.atan2(2 * AI_TRUCK_GEOM.wheelbase * Math.sin(err), dist)
      + Math.atan(AI_TRUCK_GEOM.wheelbase * kAhead * T.kFFGain)
      - T.kDamp * (yawRate - rDes);
    let want = (-delta / AI_TRUCK_GEOM.frontSteer) * T.steerGain;
    // speed-trimmed lock: a monster truck at 30 mph cannot ask for 30 deg either
    const fade = 1 - (1 - T.steerFade) * clamp(Math.abs(pose.speed) / Math.max(1, T.steerFadeSpeed), 0, 1);
    // ...AND THE TYRES' OWN LIMIT. A steering angle asks for `v^2 tan(delta) / wheelbase` of
    // lateral acceleration, and past ~0.9 g the truck does not turn, it trips and rolls: measured
    // on Tacoma, landing from the first ramp 19 deg off the lane, the driver asked for 26 deg of
    // lock at 8.5 m/s (1.9 g), the truck went onto two wheels (upY 0.19) and ran 6 m off its lane.
    // So the angle is capped at what the grip budget can use at this speed.
    // ---- the lean guard's own amount, computed here because the trip guard needs it too ----
    // 0 at `leanRoll`, 1 at `leanRollFull` (see AiTuning.leanRoll).
    const lean = T.leanRoll > 0 && T.leanRollFull > T.leanRoll
      ? clamp((rollAbs - T.leanRoll) / (T.leanRollFull - T.leanRoll), 0, 1)
      : 0;
    // THE TRIP GUARD, TWO-SIDED: it tightens on the line, opens up when the truck has to get back
    // to it (aLatSteerCapErr), and closes again as the body LEANS (a truck already up on two
    // wheels gets less lock, not more — that is the whole difference between Albuquerque's corner
    // entry, which leans before it rolls, and Tacoma's landing, which is flat and 1.2 m off-line).
    const errBand = clamp((Math.abs(eLatRef) - T.lineErrSlow) / 1.5, 0, 1);
    const aLatCap = (T.aLatSteerCap
      + (Math.max(T.aLatSteerCap, T.aLatSteerCapErr) - T.aLatSteerCap) * errBand)
      * (1 - T.leanSteer * lean);
    const deltaGrip = Math.atan((aLatCap * AI_TRUCK_GEOM.wheelbase) / Math.max(1, vAbs * vAbs));
    const cap = clamp(Math.min(fade * AI_TRUCK_GEOM.frontSteer, deltaGrip) / AI_TRUCK_GEOM.frontSteer, 0.1, 1);
    want = clamp(want, -cap, cap);
    // ---- THE LEAN GUARD (see AiTuning.leanRoll) ----
    // A truck that is up on two wheels does not need more lock, it needs less, and the throttle is
    // what pitches a leaning truck the rest of the way over.
    want *= 1 - T.leanSteer * lean;
    const maxStep = T.steerRate * dt;
    this.steer += clamp(want - this.steer, -maxStep, maxStep);

    // ---- pedals from the plan, with hysteresis ----
    let target = Math.min(vMax, this.at(M.v, scAim, M));
    // off the line: trim the speed so the tyres have something left to steer back with
    const errAbs = Math.abs(eLatRef);
    if (errAbs > T.lineErrSlow) target *= clamp(1 - (errAbs - T.lineErrSlow) * T.lineErrGain, 0.6, 1);
    // REJOINING (see AiTuning.rejoinErr): off the lane the racing plan is meaningless — the truck is
    // not where the plan assumes. Close the error at `rejoinSpeed` and pick the racing plan back up
    // once it is inside `rejoinErr` again.
    if (rejoining && target > T.rejoinSpeed) target = T.rejoinSpeed;
    // A DETOUR round a stopped truck is driven at `avoidSpeed`, not at racing speed: the truck is
    // off its lane and the line may be a little rougher than the lane itself.
    if (offNow !== 0 && target > T.avoidSpeed) target = T.avoidSpeed;
    // ...and a truck with nowhere to go round it is closed up behind and held (see AVOIDANCE)
    if (holdFor < Infinity) target = Math.min(target, Math.max(0, holdFor) * 0.9);
    // A RAMP FACE — AND THE LIP ITSELF: braking on one unloads the rear axle and pitches the nose
    // down, so only a real overspeed is worth a brake there. The look has to reach BACKWARDS as
    // well as forwards: measured on Tacoma, the driver crested the first ramp at 10.8 m/s with the
    // plan dropping just ahead of it, asked for a FULL brake (1.00) on the flat lip (the forward
    // look saw only level ground, because the face was behind it), the nose went 34 -> 57 -> 80
    // degrees down and the truck endoed onto its lid — a re-spot and 45 s of a 255 m lap.
    let onRamp = false;
    if (M.grade) {
      for (let d = -T.rampLook; d <= T.rampLook; d += M.ds) {
        if (this.at(M.grade, scAim + d, M) > T.rampGrade) { onRamp = true; break; }
      }
    }
    // BRAKE FEED-FORWARD off the plan's own slope (see AiTuning.brakeDead): `back()` sized every
    // braking distance on a FULL brake at `brakeG`, so the pedal asks for the deceleration the
    // plan needs over the next `brakeLook` metres instead of a fraction of the speed error.
    const dv = target - pose.speed;
    const bLook = Math.max(0.5, T.brakeLook);
    const vAhead = Math.min(vMax, this.at(M.v, scAim + bLook, M));
    const aReq = (pose.speed * pose.speed - vAhead * vAhead) / (2 * bLook);
    if (this.braking) {
      // release: the demand has gone (with a little hysteresis so the pedal cannot chatter)
      if (aReq <= T.brakeDead * 0.5 && dv > -T.over * 0.35) this.braking = false;
    } else if (aReq > T.brakeDead || dv < -T.over) {
      this.braking = true;
    }
    let forward = 0, brake = 0;
    if (this.braking) {
      brake = clamp(aReq / Math.max(0.5, T.brakeG) + (-dv - T.over * 0.35) / 4, 0.1, 1);
      if (onRamp) brake = Math.min(brake, T.rampBrakeMax);   // never a hard brake on a ramp face
      forward = 0;
    } else {
      forward = clamp(T.throttleMin + (dv * (1 - T.throttleMin)) / Math.max(0.2, T.throttleBand), T.throttleMin, 1);
      // the lean guard takes the throttle back off a truck that is going over on its side
      forward *= 1 - lean;
    }

    info.mode = 'drive';
    info.targetSpeed = target;
    info.planSpeed = target;
    info.lookAhead = T.kFeedDist;
    info.errorYaw = eYaw;
    info.errorLat = eLat;
    info.curvature = kNow;
    info.targetX = pose.x + Math.sin(yawLane) * 4;
    info.targetZ = pose.z + Math.cos(yawLane) * 4;
    info.steer = this.steer;
    info.forward = forward;
    info.brake = brake;
    info.stuckT = this.stuckT;
    info.reverseT = this.reverseT;
    info.reverseLegs = this.reverseLegs;
    info.braking = this.braking;
    info.roll = Number.isFinite(pose.roll) ? (pose.roll as number) : 0;
    info.lean = lean;
    return { forward, right: this.steer, brake, handbrake: 0 };
  }
}
