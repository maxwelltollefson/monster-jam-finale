/**
 * Monster Jam 2-WHEEL SKILLS — the Skills Challenge measured from physics.
 *
 * WHAT THE REAL EVENT IS (Monster Jam / USHRA Skills Challenge, the current stadium TV format):
 *   - the driver gets **TWO CHANCES (two attempts)** at a two-wheel move, and **each attempt may be
 *     a different move**: a WHEELIE (driving on the rear tyres, fronts in the air), a NOSE WHEELIE
 *     (front tyres only), a BICYCLE (driving on the two side tyres), a SKY WHEELIE, or the
 *     donut / cyclone (the alternative some drivers take — and it counts as one of the two),
 *   - attempt 1, then (a respot to the start if needed) attempt 2, which may repeat the move or be
 *     a different one,
 *   - **the section is over the moment the second attempt is done and the judges score it** — there
 *     is no 60-second clock to fill,
 *   - an expert judge and the fans score it equally on CREATIVITY, SKILL and EXECUTION.
 *
 * There is NO picker: the driver just drives, and the tracker NAMES the move it sees from the
 * physics (the same conditions the freestyle move recogniser uses).
 *
 * THE WHOLE TWO-WHEEL FAMILY IS RECOGNISED (measured headless, Allegiant 2026, 120 Hz,
 * `__MJ.stepSim`; the numbers below are measurements, not a guess):
 *   - WHEELIE     ✓ rear axle, fronts off: a launch from rest holds 12 deg+ with the fronts off for
 *                 0.23-0.37 s (nose peaks 10.9-15.3 deg), a mound / ramp run-up holds 16-40 deg for
 *                 0.4-1.6 s (best measured: 1.63 s continuous at a 63.5 deg peak),
 *   - SKY WHEELIE ✓ 40 deg+ nose-up with the fronts off, 0.32-0.90 s measured (peaks 60-88 deg):
 *                 the top of the wheelie, and a move in its own right,
 *   - NOSE WHEELIE ✓ the ENDO: front tyres only, rear axle in the air, 5.7-43 deg nose-down held
 *                 0.17-0.42 s (brake from 25 mph) — it runs on into a front flip if it is held,
 *   - BICYCLE     ✓ two side tyres (FL+RL or FR+RR): 0.21-0.82 s measured on a handbrake slide /
 *                 a hard corner, tilted 10-25 deg,
 *   - DONUT       ✓ 4WS full lock from rest: 1.8-3.3 rad/s of yaw at 8-19 mph, 0.9-2.4 rotations
 *                 in a 7-8 s beat (entered rolling it vaults the truck — always start from rest).
 *
 * The driver does not pick: they just drive and the tracker NAMES the flavour it sees. The
 * thresholds are deliberately GENEROUS (user: "make it a lot better and more lenient with the
 * tricks it recognizes") — a short wheelie, a wobbly wheelie, a 20 deg sky wheelie, a 0.2 s bicycle
 * and a quarter of a donut all register — while the SCORE still scales with how good the trick was
 * (see SKILL_BARS / attemptScore: a 1 s hop is worth far less than a 6 s sky wheelie).
 *
 * This module is the MEASUREMENT half (src/judging.ts `scoreSkills` is the judging half: the same
 * 3 judges x 1-10 = /30 scorecard freestyle uses). It consumes the SAME per-step telemetry the
 * freestyle move recogniser reads (`JudgeSnapshot` in src/judging.ts) and measures, every step:
 *
 *   THE TWO-WHEEL STATES of all five moves (wheelie, sky wheelie, nose wheelie, bicycle, donut) —
 *            the conditions the freestyle recogniser uses. An ATTEMPT is open while the truck is in
 *            ANY of them (through that move's flicker gap), and the move it turns out to be is the
 *            biggest one whose gate it cleared,
 *   AN ATTEMPT becomes real (and burns one of the two) the moment it clears a move's gate, but it
 *            is not JUDGED there: a trick is only over when the truck is over it. So it stays open
 *            through the whole move and is closed — judged `landed` — only after THE COMPLETION
 *            HOLD (SKILL_COMPLETE): 1.5 s of FLAT-AND-QUIET time on all four tyres (SK.QUIET_*),
 *            which includes NOT STILL ROLLING (speed under SK.QUIET_SPEED) — with the hold going
 *            straight back to zero the moment the truck is back on two wheels or in the air. That
 *            is the user's rule: "It doesn't let me finish my trick before it judges me." A long
 *            wheelie that keeps going, a donut that keeps spinning, a truck that pops back up into
 *            the move, a truck still rolling out after a big move therefore NEVER gets cut off —
 *            the attempt stays open and everything it did keeps accumulating. A FALL during an
 *            attempt ends it as a failed attempt and still burns one of the two — and a fall is
 *            now SUSTAINED (SK.FALL_HOLD / SK.FALL_LONG): the truck has to actually go over and
 *            stay over, so a wheelie that over-rotates past the balance point and drops back onto
 *            its wheels SCORES (user: "it should not consider a slight over rotation on a wheelie
 *            to be a miss"); the per-attempt safety cap (SKILL_ATTEMPT_CAP) closes it as `capped`,
 *   THE SECTION ENDS when the second attempt closes — but the judges' card does not land on that
 *            step: the tracker holds a ROLL-OUT BEAT (SKILL_GRACE, `rollOut`) — the HUD reads
 *            SECTION OVER and the truck is given its last beat to roll out and come to rest, and
 *            only then does `sectionReady` hand it over (`game.endRun`). The 60 s clock is a
 *            SAFETY CAP only (SKILL_TIME): a section where nothing ever gets up on two wheels
 *            still ends, and with no attempt at all it is NO SCORE.
 *   THE TWO ATTEMPTS MAY BE DIFFERENT MOVES (user: "They can be two different maneuvers"): a
 *            wheelie then a donut, a nose wheelie then a sky wheelie, or the same one twice. There
 *            is no picker and no pairing rule — each attempt is named, judged and scored on its own.
 *
 *   THE SETTLE WINDOW (SKILL_SETTLE) is a SEPARATE rule that starts AFTER the close: once an
 *            attempt has been judged — a hit OR a failed one — the tracker is DISARMED and the next
 *            attempt cannot open until the truck has been back on all four tyres, upright and clean
 *            for SKILL_SETTLE seconds. That is the user's rule: "If I do a wheelie over an obstacle
 *            and accidentally hit something else it should not count towards my second trick. There
 *            should be a waiting period before I can start my next trick to be judged." An
 *            accidental bump, hop or ramp nose-kick after the landing therefore counts for NOTHING,
 *            and a truck still tumbling or on its lid never arms the next attempt at all.
 *            Do not merge the two: the completion hold decides WHEN the close happens (the trick
 *            is over), the settle window decides WHEN THE NEXT ATTEMPT MAY OPEN (the driver is
 *            back under control). They are two clocks in series (the hold's `quiet` test and the
 *            window's wider `settled` test), so a close is always followed by the full window.
 *
 * Pure logic (the HUD panel at the bottom is the one exception: it injects its own <style> + DOM
 * the way src/raceHud.ts does), no randomness, the same run always measures the same numbers.
 */

// ------------------------------------------------------------------ timing ---

/**
 * The SAFETY CAP for the whole section (s). NOT a deadline the player is scored against: the
 * section ends on the second attempt. It exists only so a run where nothing ever happens still
 * ends — at 60 s the judges score what there is (with no attempt at all, that is NO SCORE).
 */
export const SKILL_TIME = 60;
/** The section is TWO attempts. */
export const SKILL_ATTEMPTS = 2;
/** Safety cap per attempt (s): an attempt still on two wheels after this is closed cut off. */
export const SKILL_ATTEMPT_CAP = 20;

/**
 * THE SETTLE WINDOW (s) between two judged attempts — the cooldown.
 *
 * THE RULE (user correction): "If I do a wheelie over an obstacle and accidentally hit something
 * else it should not count towards my second trick. There should be a waiting period before I can
 * start my next trick to be judged."
 *
 * So after EVERY judged attempt — a hit or a failed one — the tracker is DISARMED: no new attempt
 * can open until the truck has been back on all four tyres, upright and driving clean for this
 * long. An accidental second bump (the truck hopping off its own landing, a nose-kick coming off a
 * ramp obstacle, a small second pop) therefore counts for NOTHING instead of becoming attempt 2
 * and ending the section on garbage.
 *
 * The window is a HOLD, not a stopwatch: it only accumulates while the truck is settled (see
 * `SK.SETTLE_UP_Y` / the `clean` test in `step`), and a real bump RESETS it, so a truck still
 * tumbling, sliding or on its lid never arms the next attempt however long it lies there.
 *
 * Why 2.0 s (measured, Allegiant 2026, 120 Hz headless — scratch/mj/skills-mode/cooldown):
 *   - after a wheelie the truck is back on all four tyres ~0.4-0.6 s after the attempt closes (a
 *     brake wheelie rolls out nose-down on two contacts first), so the window really starts then and
 *     the tracker itself arms 2.4-3.8 s after the close (2.4 s braking, 2.7 s coasting, 3.65 s at
 *     full throttle, 3.8 s holding a light throttle),
 *   - every ACCIDENTAL re-pop measured after a landing happened 0.10-1.70 s after the attempt closed
 *     (peaks 13.9-67.9 deg, up to 0.8 s on two wheels), so 2.0 s of clean driving is longer than any
 *     of them,
 *   - a run-up to the next wheelie is 2.0-2.5 s of driving (0-28 mph measured at 2.02 s) and a donut
 *     is entered from rest by choice, so the window expires while the driver sets up — 2.0 s is not
 *     felt as a dead wait,
 *   - and the whole section still finishes well inside the 60 s safety cap (2 attempts x 2.0 s).
 */
export const SKILL_SETTLE = 2.0;

/**
 * THE COMPLETION HOLD (s) — WHEN THE TRICK IS OVER (the close rule).
 *
 * THE RULE (user corrections, both of them): "The two wheel skills judges too early on a truck.
 * Let me complete the trick first before judging it" and "It doesn't let me finish my trick before
 * it judges me."
 *
 * An attempt that has cleared a move's gate is a REAL attempt (it has burned one of the two), but
 * it is not judged while the truck is still doing the thing. It stays OPEN — still the driver's
 * trick, still accumulating — until the truck has been **FLAT AND QUIET on all four tyres** (see
 * the `quiet` test in `step`) for this long of CONTINUOUS settled time. Only then does it close,
 * judged `landed`, and the judges score it.
 *
 * WHAT THE OLD RULE GOT WRONG (the 0.8 s hold this replaces, measured headless on the same beats):
 *   - the old `settled` test was ONE condition — four tyres + upY >= 0.75 + not spinning — and its
 *     hold only PAUSED for 0.2 s breaks instead of resetting, so a truck working a wheelie (up,
 *     down, up, down: 0.3 s of four-tyre contact each time) accumulated 0.8 s of hold in ~1.5 s
 *     and the attempt CLOSED WHILE THE TRUCK WAS STILL POPPING — the trick was cut in half;
 *   - a SLOW donut (yaw under 1.0 rad/s but still turning, 0.5-0.9 rad/s measured) fell out of the
 *     spin state and read as settled, so it closed mid-rotation;
 *   - 0.8 s is shorter than the roll-out from a big wheelie (the fronts come down, the truck
 *     settles on three, then four contacts, bounces and rolls on), so the close fired before the
 *     truck was actually back down.
 *
 * WHAT THE NEW RULE REQUIRES (all of them at once, see `SK.QUIET_*`):
 *   - ALL FOUR TYRES in contact, upY >= 0.85 (within ~32 deg of vertical), NOT in any two-wheel
 *     state (wheelie / sky / nose / bicycle / donut) — so anything the truck is still doing keeps
 *     the attempt open;
 *   - NOT turning or spinning: |yawRate| <= 0.35 rad/s (a donut at 0.5 rad/s is still a donut);
 *   - NOT bouncing or flying: no airtime (a real wheel-off-the-dirt hop > 0.05 s), and the
 *     smoothed vertical speed / angular speed under the calm limits (SK.QUIET_YVEL / QUIET_ANG);
 *   - held CONTINUOUSLY for `SKILL_COMPLETE` seconds, with only a 0.25 s pause tolerance for a
 *     tyre skipping over the dirt — and an IMMEDIATE reset to zero the moment the truck is back on
 *     two wheels or in the air, so a rhythmic wheelie can never accumulate its way to a close.
 *
 * Measured on a clean page (Allegiant 2026, 120 Hz): a settled truck at rest reads upY 1.000,
 * |yVel| EMA 0.28, |angSpeed| EMA 0.02, yaw 0.00; rolling straight at 20 mph reads upY 0.94-0.98,
 * |yVel| EMA 0.2-0.6, |angSpeed| EMA 0.2-0.4, yaw 0.00-0.02 — all far inside the limits, while a
 * donut reads yaw 1.8-3.3 rad/s, |angSpeed| EMA ~2.4, and a wheelie is 12-63 deg nose-up on two
 * wheels.
 *
 * DO NOT MERGE THIS WITH `SKILL_SETTLE`. This is the CLOSE rule (when the trick is judged);
 * SKILL_SETTLE is the COOLDOWN after the close (when the next attempt may open). They run in
 * series: the hold completes -> the attempt closes -> the settle window starts -> and only when
 * the settle window completes does the tracker arm the next attempt. The accidental-bump
 * protection is untouched by this constant: it is still `SKILL_SETTLE` seconds of clean settling
 * AFTER the close.
 */
export const SKILL_COMPLETE = 1.5;

/**
 * THE ROLL-OUT BEAT (s) — how long the section stays OPEN after its last attempt has been judged.
 *
 * THE RULE (user correction): "I can't even finish my second move before it's judged me and moved
 * to the title card." The second attempt's close IS the end of the section, and the old rule
 * handed the card over ON THE SAME PHYSICS STEP the second attempt closed — the truck was still
 * rolling, still settling, sometimes still in the move, and the screen had already changed.
 *
 * So the section now ends in THREE beats, not two:
 *   1. the second attempt CLOSES (the completion hold with the truck at rest) — the HUD reads
 *      SECTION OVER and the tracker enters the ROLL-OUT beat;
 *   2. the truck is allowed to roll out and COME TO REST: the beat ends as soon as the truck has
 *      been at rest for `SK.GRACE_REST` (0.8 s) — or at most this long, so a driver who keeps
 *      driving away still gets his card;
 *   3. `sectionReady` goes true and `game.endRun` hands the section to the judges / the career.
 *
 * It is a WAIT, not a clock the player is scored against: nothing scores it, the two attempts are
 * already banked, and the HUD says so (SECTION OVER) for the whole beat.
 */
export const SKILL_GRACE = 4.0;

// -------------------------------------------------------------- thresholds ---

/**
 * Every threshold the measurement uses, in one place (`__MJ.skills.rule().thresholds`).
 *
 * ALL OF THESE ARE MEASURED REACH — Allegiant 2026, 120 Hz fixed steps, headless `__MJ.stepSim`,
 * 32 scripted full-throttle beats from four start points x eight headings plus the donut and the
 * brake beats. What the truck actually produced:
 *   - launch from rest (WOT, flat dirt): the fronts leave the dirt for 0.23-0.37 s and the nose
 *     peaks at 10.9-15.3 deg,
 *   - mound / ramp run-up, 0.4-1.6 s at 16-40 deg with the fronts off (best beat: 1.63 s
 *     continuous, peak 63.5 deg),
 *   - sky wheelie (40 deg+ nose-up, fronts off): 0.32-0.90 s, peaks 60.3 / 63.5 / 78.5 / 87.7 deg,
 *   - nose wheelie / endo (fronts down, rear axle up): 0.17-0.42 s at 6.9-22.1 deg nose-down, and
 *     43 deg if the brake is held (it runs on into a front flip),
 *   - bicycle (two side tyres): 0.21-0.82 s on a handbrake slide or a hard corner at 25 mph,
 *   - 4WS donut from rest: 1.8-3.3 rad/s of yaw at 8-19 mph, 0.9-2.4 rotations in a 7-8 s beat,
 *   - a settled truck: upY 1.000, |yVel| EMA 0.28 m/s, |angSpeed| EMA 0.02 rad/s, yaw 0.00 rad/s;
 *     rolling straight at 20 mph: upY 0.94-0.98, |yVel| EMA 0.2-0.6, |angSpeed| EMA 0.2-0.4,
 *     yaw 0.00-0.02 rad/s.
 * Every gate below sits comfortably INSIDE those ranges (the leniency the user asked for), and
 * every quiet limit sits comfortably OUTSIDE the driving numbers (so a truck that is genuinely
 * rolling on all four always counts as settled).
 */
export const SK = {
  // ---- wheelie (rear axle, fronts in the air) ----
  /** Nose-up angle that starts a wheelie state (rad; 0.21 = 12.0 deg). */
  WHEELIE_PITCH: 0.21,
  /** The BALANCED band the judges reward (rad; 0.245 = 14.0 deg) — the top of a launch pop. */
  BALANCE_PITCH: 0.245,
  /** A sky wheelie: nose-up past this (rad; 0.70 = 40.1 deg) — was 0.96 (55 deg). */
  SKY_PITCH: 0.70,
  /** The angle at which the wheelie quality curve reaches its full value (rad; 0.384 = 22 deg). */
  FULL_PITCH: 0.384,
  /** Minimum rolling speed (mph) — a parked truck on a bank is not a wheelie. */
  WHEELIE_SPEED: 2,
  /**
   * THE COMMIT BAND (rad; 0.28 = 16.0 deg — was 0.31 = 17.8 deg): a SHORT wheelie has to come up
   * past this to count. It sits just above the measured launch-pop ceiling (10.9 deg on flat dirt,
   * 14.7-15.3 deg elsewhere), so starting from a standstill still burns nothing — the user's own
   * earlier complaint. Anything HELD instead of popped registers on `WHEELIE_LONG` below.
   */
  WHEELIE_COMMIT: 0.35,
  /**
   * THE CONTINUOUS HOLD (s) on the commit band — a wheelie has to be HELD this long in ONE spell
   * (was 0.14 s of ACCUMULATED time, which ordinary driving reached in rut bursts).
   *
   * MEASURED on glendale-wf-custom-skills (the skills track he plays), 120 Hz, the real keyboard
   * path: driving straight, an arc, a 90 deg corner, a slalom, a 12 m lap, a brake-stop and a lap
   * put the truck on the nose-up two-wheel state in 0.10-0.18 s bursts at 14-18 deg — 0.92-1.31 s
   * of TOTAL "wheelie" per run in 5-7 separate spells, which is how a plain lap burned one of the
   * two attempts. A deliberate sky wheelie on the same track held 0.44-2.13 s in ONE spell.
   */
  WHEELIE_MIN: 0.45,
  /**
   * THE LONG-HOLD ROUTE (s): a LOWER wheelie held this long is an attempt on its own, commit band
   * or not — a rider who balances a 13 deg wheelie for a second has done a wheelie, and the old
   * rule threw it away. A launch pop (0.23-0.37 s) never reaches it.
   */
  WHEELIE_LONG: 1.2,
  /** Pitch rate (rad/s) at which the stability term reaches zero: below it the nose is held. */
  WHEELIE_RATE: 3.0,
  /**
   * THE CANDIDATE GAP (s): how long the truck may be out of a two-wheel state before an attempt
   * that has NOT cleared any gate yet is thrown away. NOT the close rule any more — a registered
   * attempt is closed by `COMPLETE_HOLD` (+ `QUIET_*`) below.
   */
  WHEELIE_GAP: 0.12,
  // ---- sky wheelie (the top of the wheelie, and a move of its own) ----
  /** Seconds above `SKY_PITCH` that register a sky wheelie attempt (s) — the LONGEST CONTINUOUS
   *  spell (see `reachesMin`), was 0.15 s of accumulated time. MEASURED on the skills track:
   *  ordinary driving pitches the truck 41-49 deg over a rut for 0.11-0.46 s (never more), while
   *  a deliberate sky wheelie holds 0.81-2.70 s at 65-90 deg. */
  SKY_MIN: 0.50,
  // ---- nose wheelie / endo (front tyres only, rear axle in the air) ----
  /** Nose-down angle that starts a nose wheelie (rad; 0.35 = 20.0 deg — was 0.10 = 5.7 deg). A
   *  hard brake-stop on this truck ALWAYS lifts the rear axle, so depth is the only thing that
   *  separates a deliberate endo from ordinary braking: measured, an ordinary brake noses down
   *  10.1-13.8 deg, a brake from 20-25 mph 6.9-22.1 deg, and a held brake endo runs on to 43 deg. */
  NOSE_PITCH: 0.35,
  /** Seconds nose-down on the fronts that register a nose wheelie (s). */
  NOSE_MIN: 0.20,
  /** The angle at which the nose-wheelie quality curve reaches its full value (rad; 0.44 = 25 deg). */
  NOSE_FULL: 0.44,
  /** Nose-down pitch rate (rad/s) at which the nose-wheelie stability term reaches zero. */
  NOSE_RATE: 3.0,
  /**
   * THE SPEED GATE FOR THE STOPPIE (mph; 0.5 — NOT `WHEELIE_SPEED` 2): a stoppie is the one move
   * that can be BALANCED — the rider walks the truck up on the front tyres and holds it almost
   * stationary, and the 2 mph wheelie gate refuses exactly that (a genuine track-stand reads
   * 0.0-0.8 mph). Only "not parked" is required, so a rolling endo and a held balance both count.
   */
  NOSE_SPEED: 0.5,
  /**
   * THE STOPPIE'S OWN DROPOUT GAP (s; 0.35 — `WHEELIE_GAP` is 0.12): balancing on the fronts, the
   * rear axle taps the dirt between corrections; a 0.12 s gap closed the attempt on the first tap.
   */
  NOSE_GAP: 0.35,
  // ---- bicycle (driving on the two side tyres) ----
  /** upY at or below which the truck is leaning onto a side pair (0.985 = ~10 deg of roll). */
  BICYCLE_UP_Y: 0.985,
  /**
   * upY at or above which the lean is still a BICYCLE and not a fall: past 0.75 (~41 deg of roll)
   * the truck is going over, and the fall rule owns it (measured: a handbrake slide at 28 mph ran
   * on to 74 deg of roll, which the bicycle state was still reading as a two-wheeler).
   */
  BICYCLE_MIN_UP_Y: 0.75,
  /** Nose-up/down beyond this is a wheelie or a nose wheelie, not a side lean (rad; 0.35 = 20 deg). */
  BICYCLE_PITCH: 0.35,
  /**
   * Seconds on two side tyres that register a bicycle (s).
   *
   * MEASURED REACH: this truck will not hold a side pair for long on flat dirt — a 4WS handbrake
   * slide at 15 mph gave the best real lean found (0.100 s at 13.8 deg of roll, upY 0.971-0.975),
   * a 25 mph handbrake slide 0.09 s at 32.8 deg, a hard front-lock corner 0.05 s at 19 deg. So the
   * gate is 0.10 s (12 frames) rather than a full second: a rider who genuinely gets the truck up
   * on the side tyres through a corner or a slide registers the BICYCLE, and it scores on how long
   * and how far over it was (SKILL_BARS.attDur.bicycle 1.2 s, attPeak.bicycle 32 deg).
   */
  BICYCLE_MIN: 0.35,
  /** The tilt (deg) at which the bicycle quality curve reaches its full value. */
  BICYCLE_FULL_DEG: 30,
  // ---- donut / cyclone ----
  /** Yaw rate the quality curve and the calm / settle tests read (rad/s). */
  SPIN_YAW: 0.7,
  /**
   * THE PIVOT GATE (rad/s) — a donut has to be a PIVOT, not a corner, and a yaw rate alone
   * cannot say so: a 15 mph full-lock corner reads 1.26 rad/s and a whole lap of the arena reads
   * 0.5-1.2 rad/s for 20 s. In this event a false donut is EXPENSIVE — it burns one of the two
   * attempts — so the gate is the TURN RADIUS (see SPIN_RADIUS) plus the spin itself, the speed
   * floor and THE SPOT below.
   */
  SPIN_PIVOT_YAW: 0.85,
  /**
   * THE TURN-RADIUS CEILING (m). A truck that is merely ROLLING cannot turn tighter than its own
   * steering geometry — 5.32 m (wheelbase 3.048 / tan(lock 0.52)) at any speed — while a donut is
   * the tyres SLIDING inside that floor. MEASURED in the game (W+A 4WS full lock, Allegiant):
   * healthy truck: donut r p50 3.55-3.71 m (5/9/13 s, 13.6-14.0 mph), fanned spin 3.94 m, a 4WS
   * full-lock CORNER 4.09-4.6 m at 10-16 mph, an 18 mph lap of a 12 m circle 6-15 m. The corner
   * overlaps the donut in radius, so `SPIN_MIN_ROT` below (the corner nets 0.25-0.38 turns, a
   * donut 1.24-3.29) is what actually keeps a turn from burning an attempt.
   */
  SPIN_RADIUS: 5.6,
  /** Speed floor for the radius test (mph): r = v / yaw collapses to 0 as v does. */
  SPIN_MIN_SPEED: 4,
  /** Yaw rate that earns full marks on the rate term (rad/s). */
  SPIN_YAW_GOOD: 2.2,
  /** Speed ceiling (mph). No longer the "is it a corner" test — the radius is — so it is 26 and a
   *  fanned cyclone still counts (18 shut the gate on a 19-21 mph spin). */
  SPIN_SPEED: 26,
  /**
   * Rotations of accredited PIVOT needed before a spin counts as an attempt. MEASURED, and this
   * is the leg that keeps a tight corner from burning an attempt: A/D held is this game's 4WS
   * quick-turn (and its donut input), so a 90 deg full-lock CORNER at 10-16 mph pivots at a
   * 4.1-4.6 m radius and accumulates 0.25-0.66 rotations — over the old quarter-turn gate, which
   * is how "I just turned" became a donut and cost the driver one of his two attempts. A real
   * donut banks 1.4 rotations in 5 s, 2.7 in 9 s, 4.0 in 13 s. 0.85 of a rotation sits 29 % above
   * the worst measured corner and 40 % under the shortest measured donut.
   */
  SPIN_MIN_ROT: 0.85,
  /**
   * ...AND the accredited pivot has to have HELD this long (s). A handbrake flick through a corner
   * rotates 1.0-1.5 rad in 0.2-0.5 s; a quarter turn of a real donut at the measured 1.8-2.0 rad/s
   * takes 0.8-0.9 s, so 0.7 s sits under every real donut and over every flick, and a false
   * reading in this event would cost the driver one of his two attempts.
   */
  SPIN_MIN_T: 0.7,
  /** THE SPOT (m): how far the truck may stray from the centroid of its own spin. */
  SPIN_BOX: 12,
  /** How long a spin may drop under the yaw gate without throwing the candidate away (s). */
  SPIN_GAP: 0.5,
  // ---- stumbles ----
  /** Nose-down pitch rate at the end of a wheelie that reads as the front slamming down (rad/s). */
  SLAM_RATE: 3.0,
  /** Past this up-vector y the truck is more than ~72 deg over: the FALL LINE. */
  FALL_UP_Y: 0.30,
  /**
   * THE FALL IS SUSTAINED (s): the truck has to be past the fall line for this long before it
   * counts as a fall. Was an INSTANTANEOUS test — one step below 0.30 marked the attempt `fell`
   * and took the fellShare credit cut, which is what made "a slight over rotation on a wheelie"
   * read as a miss (user: "it should not consider a slight over rotation on a wheelie to be a
   * miss"). A wheelie that goes a bit past the balance point and comes back down is a normal
   * monster-truck wheelie AND A SAVE, not a failed attempt. Measured reach: a real wheelie that
   * goes over the balance point and drops back onto its wheels spends 0.2-2.0 s past the line,
   * while a truck that actually ends up on its lid stays there for 3-8 s and more.
   */
  FALL_HOLD: 0.5,
  /** Gap (s) the over-line test may drop out for without clearing the fall clock (a bounce). */
  FALL_GAP: 0.20,
  /**
   * A FALL IN ANY CASE past this long continuously over the line (s): a truck that has been past
   * 72 deg for 2.5 s is not coming back — the wheelie is done, whatever happens next.
   *
   * Measured reach (a monster truck on flat dirt at Allegiant 2026): a wheelie that goes over the
   * balance point and drops back onto its wheels is over the line for 0.2-2.0 s (0.85 s for a
   * tailgate tap, 1.1-1.2 s for a trip onto the back and a rock back onto the wheels, 2.0 s for a
   * full sit on the tailgate), while a truck that actually ENDS UP over lies there for 3-8 s (and
   * forever on its lid) — so 2.5 s is above every measured SAVE and below every measured fall,
   * and the at-rest clause above catches a lid-down truck half a second after it stops.
   */
  FALL_LONG: 2.5,
  /** Speed (mph) under which a truck past the fall line counts as having STOPPED there (2.2 mph,
   *  the same rest speed the rollover rule in src/game.ts uses). */
  FALL_REST_SPEED: 2.2,
  /** |angular velocity| (rad/s) under which that tipped truck counts as not rocking (0.6, the
   *  same gate src/game.ts uses). */
  FALL_REST_SPIN: 0.6,
  /**
   * Seconds past the fall line that count as an OVER-ROTATION SCARE (s): the truck stood up over
   * the balance point and came back down. It is NOT a fall, it does NOT cut the attempt's credit
   * and it does NOT count against EXECUTION — it is one small mark on the section's cleanliness
   * (SKILL_BARS.wobbleShare) and it clears the nose-slap latch, because the nose coming down
   * after the truck has been that far over is the SAVE, not a slam.
   */
  WOBBLE_T: 0.15,
  /** Seconds before another fall can be counted. */
  FALL_COOLDOWN: 1.0,
  /** Vertical speed at touchdown below which the landing is a big hit (m/s). */
  BIG_HIT_YV: -5.5,
  // ---- the section's ROLL-OUT beat (see SKILL_GRACE) ----
  /**
   * Speed (mph) under which the truck counts as AT REST for the roll-out beat (4 mph = a crawl;
   * the truck is finished and stopping).
   */
  GRACE_SPEED: 4,
  /** Seconds of at-rest that END the roll-out beat early (s). */
  GRACE_REST: 0.8,
  // ---- the settle window between two judged attempts (the cooldown, see SKILL_SETTLE) ----
  /**
   * Seconds of CONTINUOUS clean settling owed before the next attempt can arm (the cooldown).
   * Duplicated from `SKILL_SETTLE` so `__MJ.skills.rule().thresholds` carries it with the rest.
   */
  SETTLE_TIME: SKILL_SETTLE,
  /**
   * upY at or above which the truck counts as upright for the settle test (0.75 = ~41 deg of
   * tilt — the same gate the run's reset rule uses in src/game.ts, and far above the 0.35
   * hang-up gate, so a truck on its flank or its lid can never satisfy it).
   */
  SETTLE_UP_Y: 0.75,
  /**
   * Gap (s) the settle test may drop out for without RESTARTING the window: a tyre skipping over
   * the dirt at speed is not a bump. A real bump (air, a two-wheel state, a spin) is longer than
   * this and resets the window to zero.
   */
  SETTLE_GAP: 0.25,
  // ---- the completion hold (the CLOSE rule — when the trick is over, see SKILL_COMPLETE) ----
  /**
   * Seconds of CONTINUOUS flat-and-quiet four-wheel time before a registered attempt is judged.
   * Mirrors `SKILL_COMPLETE` so `__MJ.skills.rule().thresholds` carries it with the rest.
   */
  COMPLETE_HOLD: SKILL_COMPLETE,
  /**
   * Gap (s) the quiet test may drop out for without RESTARTING the hold: a tyre skipping over the
   * dirt at speed. A longer break — or ANY step back on two wheels or in the air — resets the hold
   * to zero, so the attempt stays open and keeps accumulating.
   */
  COMPLETE_GAP: 0.25,
  /** upY at or above which the truck is FLAT for the close test (0.85 = ~32 deg of tilt). */
  QUIET_UP_Y: 0.85,
  /** |yawRate| at or below which the truck is not turning or spinning (rad/s). */
  QUIET_YAW: 0.35,
  /**
   * Speed (mph) at or below which the truck is not STILL ROLLING: the truck has to have slowed to
   * a crawl before the close can count it as done.
   *
   * THE RULE (user correction): "I can't even finish my second move before it's judged me and
   * moved to the title card." The old quiet test had NO speed term, and a truck rolling back onto
   * all four at 15-30 mph satisfies every other quiet condition (measured on a landed endo: the
   * attempt CLOSED at 6.40 s with the truck still doing 10.5 mph, 2 s before it came to rest, and
   * the roll-out is where a driver lines up the next move — so a wheelie that comes down and rears
   * back up, or a truck still rolling to a stop after a big move, was being judged mid-trick and,
   * on the second attempt, that close ended the whole section on the spot).
   *
   * 8 mph is a crawl: measured on the same beat the truck rolled 19 → 10.5 → 8 mph in 2.2 s off
   * the throttle and came to rest at 8.9 s. A wheelie popped at speed (16-20 mph) is nowhere
   * near it, so a re-pop mid-trick can never be read as "done".
   */
  QUIET_SPEED: 8,
  /** Smoothed |vertical speed| at or below which the truck is not bouncing (m/s). */
  QUIET_YVEL: 1.8,
  /** Smoothed |angular speed| at or below which the truck is not rocking or tumbling (rad/s). */
  QUIET_ANG: 1.5,
  /** Continuous airtime (s) past which the truck counts as airborne, not settled. */
  QUIET_AIR: 0.05,
  /** Time constant (s) of the smoothing the two calm tests use. */
  QUIET_TAU: 0.15,
  // ---- dead time (a diagnostic only: nothing scores it any more) ----
  /** Speed (mph) under which a truck with nothing on is parked. */
  DEAD_SPEED: 2,
} as const;

// ------------------------------------------------------------------ types ---

export interface SkillSnapshotLike {
  x: number; y: number; z: number;
  upY: number;
  pitch: number;
  yawRate: number;
  speedMph: number;
  yVel: number;
  contact: boolean[];
  grounded: boolean;
  angSpeed?: number;
}

/**
 * The two-wheel moves the tracker can NAME from the physics — the whole family the user asked to
 * be recognised: the wheelie on the rear axle, the sky wheelie (its top end), the nose wheelie
 * (the endo), the bicycle (two side tyres) and the donut / cyclone.
 */
export type SkillManeuverKind = 'wheelie' | 'sky' | 'nose' | 'bicycle' | 'donut';

/**
 * The moves the section recognises, in the order the judges rank them (the difficulty ladder).
 * Every one of these is measurable on this truck — see the header.
 */
export const SKILL_MANEUVERS: { kind: SkillManeuverKind; name: string; short: string; blurb: string }[] = [
  { kind: 'wheelie', name: 'Wheelie', short: 'WHEELIE', blurb: 'up on the rear axle, fronts in the air' },
  { kind: 'sky', name: 'Sky Wheelie', short: 'SKY WHEELIE', blurb: 'the wheelie stood up past 40 deg' },
  { kind: 'nose', name: 'Stoppie', short: 'STOPPIE', blurb: 'balancing on the front tyres, rear axle in the air' },
  { kind: 'bicycle', name: 'Bicycle', short: 'BICYCLE', blurb: 'riding on the two side tyres' },
  { kind: 'donut', name: 'Donut', short: 'DONUT', blurb: 'the two-wheel spin — the cyclone route' },
];

/** The display name for a move. */
export function maneuverName(kind: SkillManeuverKind): string {
  const m = SKILL_MANEUVERS.find((x) => x.kind === kind);
  return m ? m.name : 'Two-wheeler';
}

/**
 * The gate of a move: the least the truck has to show for it to count (seconds in that move's
 * state, or rotations for the donut). The HUD reads it for the "qualifying" bar.
 */
export function gateOf(kind: SkillManeuverKind): number {
  switch (kind) {
    case 'donut': return SK.SPIN_MIN_ROT;
    case 'sky': return SK.SKY_MIN;
    case 'nose': return SK.NOSE_MIN;
    case 'bicycle': return SK.BICYCLE_MIN;
    default: return SK.WHEELIE_MIN;
  }
}

/** Where an attempt ended. `landed` = a hit; `short` is a hop that never qualified. */
export type SkillAttemptEnd = 'landed' | 'fell' | 'capped' | 'short';

/** ONE attempt — the unit the judges score. */
export interface SkillAttempt {
  /** 1 = the first attempt, 2 = the second. */
  n: number;
  /** The move the tracker SAW (the state the truck spent most of the attempt in). */
  kind: SkillManeuverKind;
  /** Event clock (s) when the attempt CLOSED. */
  t: number;
  /** Seconds the truck was in that move's two-wheel state. */
  dur: number;
  /** Wheelie: peak angle (deg). Donut: rotations. */
  peak: number;
  /** Quality-seconds (angle x stability, or rate x tightness). */
  q: number;
  /** Donut: rotations made. Wheelie: 0. */
  rot: number;
  /** Donut: full 360s completed. */
  rots: number;
  /** It reached the move's minimum hold, so it IS an attempt (a 0.1 s hop is not). */
  registered: boolean;
  /** It was a hit: registered and the truck came back down on all four tyres. */
  landed: boolean;
  /** The truck went over (upY < FALL_UP_Y) — a failed attempt that still burned one. */
  fell: boolean;
  /**
   * The truck went over the balance point and CAME BACK DOWN (a single over-rotation scare:
   * `SK.WOBBLE_T` past the fall line, then recovered). NOT a fall: the trick keeps its whole
   * credit and it costs nothing in EXECUTION — it is one small mark on the section's cleanliness.
   */
  wobble: boolean;
  /** Cut off by the per-attempt safety cap. */
  capped: boolean;
  /** The nose slammed down at the end of a wheelie. */
  slam: boolean;
  /** registered && landed && !slam — the clean hit. */
  clean: boolean;
  /** 0..1 — what the judges read for this attempt. */
  score: number;
  /** Points the maneuver log shows for it. */
  pts: number;
  /** Readable physics behind it. */
  detail: string;
  end: SkillAttemptEnd;
}

export interface SkillSnapshot {
  // ---- the clock (the safety cap only) ----
  clockUsed: number;
  timeLeft: number;
  timeFrac: number;
  // ---- the section ----
  /** Every attempt that counted (banked), in order. */
  attempts: SkillAttempt[];
  /** Hits banked: attempts that registered and landed. 0..2 */
  hits: number;
  /** Attempts burned (a landed hit or a failed attempt). 0..2 */
  attemptsUsed: number;
  attemptsLeft: number;
  /** Both attempts are gone: the section is over. */
  sectionOver: boolean;
  /**
   * THE ROLL-OUT BEAT: the section is over (both attempts judged) and the truck is being given
   * its last beat to roll out and come to rest before the judges' card appears (see SKILL_GRACE).
   */
  rollOut: boolean;
  /** Seconds still owed on the roll-out beat (0 when there is none). */
  graceLeft: number;
  /** The section is over AND the roll-out beat is done: the judges score now (`game.endRun`). */
  sectionReady: boolean;
  /** Why it ended ('' while it has not): 'hits' = both landed, 'attempts' = used up without. */
  endCause: '' | 'hits' | 'attempts';
  /** The two attempts were DIFFERENT moves (the creativity credit). */
  twoMoves: boolean;
  // ---- the settle window between two judged attempts (the cooldown) ----
  /** A judged attempt just closed: the truck is settling and NO new attempt can arm yet. */
  cooling: boolean;
  /** Seconds of clean settling still owed before the next attempt arms (0 when armed). */
  cooldownRemaining: number;
  /** The tracker will accept a new attempt right now (not cooling, and attempts left). */
  armed: boolean;
  // ---- the attempt in progress ----
  live: boolean;
  /** The open attempt's number (1 or 2; 0 when no attempt is open) — which pip is LIVE. */
  liveAttempt: number;
  /** The move the open attempt is currently reading as, or null. */
  liveKind: SkillManeuverKind | null;
  liveDur: number;
  livePeak: number;
  liveQ: number;
  liveRot: number;
  liveRegistered: boolean;
  // ---- THE COMPLETION HOLD (the close rule: the truck is down and settling toward the judging) ----
  /** A registered attempt is open and the truck is down: the hold toward the close is counting. */
  completing: boolean;
  /** Seconds of settled four-wheel time accumulated toward the close (0 when not completing). */
  holdT: number;
  /** Seconds of settling still owed before the attempt closes (0 when not completing). */
  holdLeft: number;
  /** How far through the completion hold (0-1) — the bar. */
  holdFrac: number;
  /** THE FLAT-AND-QUIET TEST satisfied on THIS step (the close rule; a probe/legend read-out). */
  quiet: boolean;
  /** Continuous airtime so far (s): 0 while a tyre is on the dirt. */
  airT: number;
  // ---- diagnostics (what the truck did all run; the scorecard's log and the probes) ----
  inState: boolean;
  /** Which two-wheel state is on THIS step (null when four wheels). */
  stateNow: SkillManeuverKind | null;
  wheelieTime: number;
  balanceTime: number;
  skyTime: number;
  wheelieQ: number;
  bestWheelie: number;
  maxPitchDeg: number;
  spinTime: number;
  spinRot: number;
  spinQ: number;
  donutCount: number;
  maxYawRate: number;
  deadTime: number;
  activeFrac: number;
  drops: number;
  falls: number;
  bigHits: number;
  stumbles: number;
  upright: boolean;
}

/**
 * The judges' three criteria — the three the sport actually names for the Skills Challenge:
 * CREATIVITY, SKILL and EXECUTION (an expert judge and the fans score them equally).
 */
export type SkillKey = 'creativity' | 'skill' | 'execution';

/**
 * The BARS — the value of each measure that earns a criterion its full 1.0.
 *
 * Set from what THIS truck and THIS arena actually produced per attempt, measured headless
 * (`__MJ.stepSim`, 120 Hz, Allegiant) — and re-set for the whole two-wheel family when the
 * recogniser was opened up (the old bars only knew a wheelie and a donut, and the wheelie bar was
 * so low that a 1 s hop and a 6 s sky wheelie both clamped to 1.0 — the judges could not tell them
 * apart). What the 1.0 marks are now:
 *   wheelie    2.0 q-seconds, 1.4 s on the rears, 32 deg   (a launch pop: 0.13, a 0.6 s @25 deg
 *              mound wheelie: 0.49, a held 1 s @20 deg wheelie: 0.61)
 *   sky        0.9 q-seconds, 1.2 s past 40 deg, 68 deg   (the measured 1.63 s / 63.5 deg beat:
 *              0.81, a full 6 s sky wheelie: 0.93)
 *   nose       0.35 q-seconds, 0.5 s nose-down, 26 deg    (the measured 0.42 s / 22 deg endo: 0.77
 *              raw, but it runs into a front flip, so it closes as a fall and takes fellShare)
 *   bicycle    0.9 q-seconds, 1.2 s on two side tyres, 32 deg tilt  (the 0.82 s slide: 0.57)
 *   donut      1.8 q-seconds, 4.0 s of spin, 2.2 rotations  (a quarter turn: 0.29, a 0.9 rotation
 *              dribble: 0.76, a full cyclone: 0.91)
 * So credit still scales with how good the trick was — a 1 s hop is worth ~0.6 and a 6 s sky
 * wheelie ~0.93 — while every trick the recogniser accepts now earns real credit.
 */
export const SKILL_BARS = {
  /** Quality-seconds of ONE attempt that earn the quality term its 1.0. */
  attQ: { wheelie: 1.1, sky: 0.9, nose: 0.35, bicycle: 0.9, donut: 1.8 },
  /** Seconds in the two-wheel state that earn the hold term its 1.0. */
  attDur: { wheelie: 1.4, sky: 1.2, nose: 0.5, bicycle: 1.2, donut: 4.0 },
  /** The peak measure that earns the peak term its 1.0 (deg, or rotations for the donut). */
  attPeak: { wheelie: 32, sky: 68, nose: 26, bicycle: 32, donut: 2.2 },
  /** Where the peak ramp STARTS (the move's own gate, so the smallest trick of a kind scores 0). */
  attPeakFloor: { wheelie: 13, sky: 40, nose: 6, bicycle: 9, donut: 0.25 },
  /** The weaker attempt's share of SKILL (the best carries 1 - this). */
  secondShare: 0.38,
  /** A failed attempt (a fall) scores this share of what it measured. */
  fellShare: 0.45,
  /** An attempt cut off by the per-attempt cap scores this share. */
  cappedShare: 0.6,
  /** CREATIVITY: how hard each move is (the sport's own difficulty ladder). */
  diff: { wheelie: 0.50, sky: 0.95, nose: 0.72, bicycle: 0.82, donut: 0.85 },
  /** CREATIVITY: the "show" mark past the move's own gate (a big wheelie / a cyclone). */
  stylePeak: { wheelie: 32, sky: 68, nose: 24, bicycle: 32, donut: 2.6 },
  /** CREATIVITY: where the style ramp starts. */
  styleFloor: { wheelie: 14, sky: 40, nose: 6, bicycle: 10, donut: 0.5 },
  /** CREATIVITY: the credit for a GENUINELY DIFFERENT second move (both landed / only one). */
  differentBoth: 1.0,
  differentOne: 0.5,
  /** CREATIVITY: the shares the criterion is made of (sum = 1). */
  creativityShares: { bestMove: 0.30, secondMove: 0.20, style: 0.25, different: 0.15, stepUp: 0.10 },
  /** EXECUTION: falls that take the whole of their term. */
  falls: 2,
  /** EXECUTION: nose slams that take the whole of their term. */
  slams: 2,
  /**
   * THE CLEAN FACTOR: what one over-rotation scare costs (SK.WOBBLE_T past the fall line, saved).
   * Deliberately tiny — the trick keeps its whole credit and its EXECUTION is untouched; this is
   * only the "style" mark a judge would make on the card for a wobble they saw.
   */
  wobble: 0.06,
} as const;

// ---------------------------------------------------------------- helpers ---

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const fin = (v: number, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const RAD2DEG = 57.2958;
const TAU = Math.PI * 2;

/** One open attempt: what the truck has done in each of the two-wheel states. */
interface OpenAttempt {
  dur: Record<SkillManeuverKind, number>;
  q: Record<SkillManeuverKind, number>;
  /** Wheelie / sky: peak nose-up deg. Nose: peak nose-down deg (absolute). Bicycle: peak tilt deg. Donut: rotations. */
  peak: Record<SkillManeuverKind, number>;
  /**
   * THE LONGEST CONTINUOUS SPELL of each state inside this attempt (s) — the running spell and
   * the best one. The gates read `maxCont`, not `dur`: `dur` totals every flicker, so ordinary
   * driving over ruts adds up to a "move" (see `reachesMin`).
   */
  cont: Record<SkillManeuverKind, number>;
  maxCont: Record<SkillManeuverKind, number>;
  rot: number;
  rots: number;
  /** Seconds the two-wheel state has been OFF inside this attempt (the candidate gap). */
  gapT: number;
  /**
   * THE COMPLETION HOLD: seconds of flat-and-quiet four-wheel time accumulated toward the close,
   * and seconds of the break taken out of it (the gap tolerance). Only a REGISTERED attempt uses
   * these — a candidate that never cleared its gate is still dropped on `gapT`.
   */
  holdT: number;
  holdGapT: number;
  /** The nose was seen slapping down out of this wheelie (latched while it happens). */
  slamSeen: boolean;
  /** The truck went over the balance point inside this attempt (the over-rotation scare). */
  wobbleSeen: boolean;
  registered: boolean;
  /**
   * The move whose gate this attempt CLEARED — the move it reads as from the moment it counts.
   * (Not simply the longest state: a wheelie that clears its gate and then rolls into a quarter
   * of a donut is still a WHEELIE attempt.)
   */
  kind: SkillManeuverKind | null;
  /** The attempt number, set when it registers (1 or 2). */
  n: number;
  /** Wall seconds this attempt has been open (the safety cap reads this). */
  openT: number;
}

const KIND_ORDER: SkillManeuverKind[] = ['wheelie', 'sky', 'nose', 'bicycle', 'donut'];

/** An empty per-move record (all five moves zeroed). */
function zeroByKind(): Record<SkillManeuverKind, number> {
  return { wheelie: 0, sky: 0, nose: 0, bicycle: 0, donut: 0 };
}

/**
 * The seconds a move is SCORED on. A sky wheelie is the whole wheelie it stood on (the sky is its
 * top, not a different state), so its duration and quality are the wheelie's — its own seconds
 * above 40 deg only decide whether the sky GATE was cleared (`SK.SKY_MIN`) and feed the peak term.
 */
function durOf(d: Record<SkillManeuverKind, number>, k: SkillManeuverKind): number {
  return k === 'sky' ? d.wheelie : d[k];
}

/** The move an attempt reads as before a gate is cleared: the state the truck spent longest in. */
function kindOfAttempt(a: OpenAttempt): SkillManeuverKind {
  let best: SkillManeuverKind = 'wheelie';
  let bestDur = -1;
  // reverse order so a tie reads as the bigger move
  for (const k of KIND_ORDER) {
    if (a.dur[k] > bestDur + 1e-9) { bestDur = a.dur[k]; best = k; }
  }
  return best;
}

/**
 * The 2-Wheel Skills recogniser. Feed it the same per-step telemetry the freestyle `RunTracker`
 * gets (`step`), then read `snapshot()` for the live meters or `score()` for the criteria.
 *
 * TWO attempts, and each may be a different move. An attempt opens when the truck gets into ANY
 * two-wheel state, becomes a real attempt (and burns one of the two) once it clears that move's
 * gate, and stays OPEN until the trick is over: it closes — a HIT, judged `landed` — only after
 * the truck has been FLAT AND QUIET AND STOPPED (all four in contact, upY >= 0.85, not turning,
 * not bouncing, not still rolling — under `SK.QUIET_SPEED`) for `SKILL_COMPLETE` seconds (THE
 * COMPLETION HOLD), and any step back on two wheels or in the air sends that hold to zero. A fall
 * — past the fall line and STAYING there (`SK.FALL_HOLD` / `SK.FALL_LONG`) — closes it as a failed
 * attempt, and it still burns one; the per-attempt safety cap closes it as `capped`.
 *
 * After EVERY closed attempt the tracker enters the SETTLE WINDOW (`cooling`): no new attempt can
 * open until the truck has been on all four tyres, upright and clean for SKILL_SETTLE seconds,
 * so an accidental bump after the landing counts for nothing.
 *
 * After the SECOND attempt closes the section is over — and the tracker starts the ROLL-OUT BEAT
 * (`rollingOut` / `sectionReady`, SKILL_GRACE): the truck gets its last beat to roll out and come
 * to rest before `game.endRun` hands the section to the judges.
 */
export class SkillTracker {
  /** The clock the run has used (the safety cap counts this down). */
  clockUsed = 0;
  /** The safety cap this run is measured against (s). */
  eventTime = SKILL_TIME;

  // ---- the section ----
  /** Every attempt that counted (banked), in order (max 2). */
  attempts: SkillAttempt[] = [];
  /** Attempts burned (a landed hit or a failed attempt). */
  attemptsUsed = 0;
  /** Hits banked (registered and landed). */
  hits = 0;

  // ---- diagnostics ----
  wheelieTime = 0; balanceTime = 0; skyTime = 0; wheelieQ = 0;
  bestWheelie = 0; maxPitchDeg = 0; wheelieCount = 0;
  spinTime = 0; spinRot = 0; spinQ = 0; donutCount = 0; maxYawRate = 0;
  deadTime = 0;
  drops = 0; falls = 0; bigHits = 0;
  endUpright = true;

  // per-step scratch
  private att: OpenAttempt | null = null;
  private stateNow: SkillManeuverKind | null = null;
  private prevPitchDeg = 0;
  private havePrev = false;
  private pitchRate = 0;
  private wasGrounded = true;
  private fallOn = false;
  private lastFallAt = -99;
  // ---- the sustained fall rule (see SK.FALL_HOLD) ----
  /** Seconds past the fall line (upY < SK.FALL_UP_Y), the fall clock. */
  private overT = 0;
  /** Seconds the over-line test has been off inside the fall clock (the gap tolerance). */
  private overGapT = 0;
  /** Seconds the truck has been STOPPED past the fall line (the "ended up on its lid" clock). */
  private overRestT = 0;
  // ---- the section's roll-out beat (see SKILL_GRACE) ----
  /** The last attempt has closed: the truck is being allowed to roll out and come to rest. */
  private graceOn = false;
  /** Seconds the roll-out beat has been running. */
  private graceT = 0;
  /** Seconds of CONTINUOUS at-rest inside the roll-out beat. */
  private graceRestT = 0;
  /** The last pose's up vector and grounded flag (what `finish()` reads at the flag). */
  private lastUpY = 1;
  private lastGrounded = true;
  private prevX = 0; private prevZ = 0;
  // ---- the spin's own SPOT (see SK.SPIN_BOX): centroid, sample count, worst offset, last offset ----
  private pivCx = 0; private pivCz = 0; private pivN = 0; private pivMaxOff = 0; private pivOff = 0;
  // ---- the FLAT-AND-QUIET test the close rule reads (see SKILL_COMPLETE) ----
  /** Continuous airtime (s): 0 while a tyre is on the dirt. */
  private airT = 0;
  /** Smoothed |vertical speed| (m/s) — a bouncing truck reads high, a rolling one low. */
  private emaYVel = 0;
  /** Smoothed |angular speed| (rad/s) — a tumbling or rocking truck reads high. */
  private emaAng = 0;
  /** The truck satisfied the quiet test on THIS step (a diagnostic for the probes). */
  private quietNow = false;
  // ---- the settle window between two judged attempts (the cooldown) ----
  /** A judged attempt just closed: the next one may not arm until the truck has settled. */
  private coolOn = false;
  /** Seconds of CONTINUOUS clean settling accumulated since the cooldown began. */
  private coolT = 0;
  /** Seconds the settle test has been failing inside the current cooldown (the gap tolerance). */
  private coolGapT = 0;

  reset(eventTime = SKILL_TIME) {
    this.clockUsed = 0;
    this.eventTime = eventTime;
    this.attempts = [];
    this.attemptsUsed = 0;
    this.hits = 0;
    this.wheelieTime = this.balanceTime = this.skyTime = this.wheelieQ = 0;
    this.bestWheelie = this.maxPitchDeg = this.wheelieCount = 0;
    this.spinTime = this.spinRot = this.spinQ = this.donutCount = 0;
    this.maxYawRate = 0;
    this.deadTime = 0;
    this.drops = this.falls = this.bigHits = 0;
    this.endUpright = true;
    this.att = null;
    this.stateNow = null;
    this.prevPitchDeg = 0; this.havePrev = false; this.pitchRate = 0;
    this.wasGrounded = true; this.fallOn = false; this.lastFallAt = -99;
    this.overT = 0; this.overGapT = 0; this.overRestT = 0;
    this.graceOn = false; this.graceT = 0; this.graceRestT = 0;
    this.lastUpY = 1; this.lastGrounded = true;
    this.prevX = this.prevZ = 0;
    this.pivCx = this.pivCz = 0; this.pivN = 0; this.pivMaxOff = 0; this.pivOff = 0;
    this.airT = 0; this.emaYVel = 0; this.emaAng = 0; this.quietNow = false;
    // the section starts ARMED: the first attempt may begin the moment the clock runs
    this.coolOn = false; this.coolT = 0; this.coolGapT = 0;
  }

  get timeLeft(): number {
    return Math.max(0, this.eventTime - this.clockUsed);
  }

  /** In one of the two-wheel states on this step (the HUD's LIVE light). */
  get inState(): boolean { return this.stateNow !== null; }
  /** An attempt is open right now (up on two wheels, or inside the completion hold). */
  get attemptOpen(): boolean { return !!this.att; }
  /** The move the open attempt is reading as right now. */
  get liveKind(): SkillManeuverKind | null {
    return this.att ? (this.att.kind ?? kindOfAttempt(this.att)) : null;
  }
  /** The open attempt's number (1 or 2); 0 when no attempt is open. */
  get liveAttempt(): number { return this.att ? this.att.n : 0; }
  /**
   * THE COMPLETION HOLD is counting: a REGISTERED attempt is open and the truck is down and
   * settling toward the close. This is the "the trick is over, wait for the truck to be properly
   * back on all four" state — it is NOT the settle window (that one starts after the close).
   */
  get completing(): boolean { return !!this.att && this.att.registered && this.att.holdT > 0; }
  /** Seconds of settled time banked toward the close. */
  get holdT(): number { return this.att ? this.att.holdT : 0; }
  /** Seconds of settling still owed before the attempt closes. */
  get holdLeft(): number { return this.completing ? Math.max(0, SK.COMPLETE_HOLD - this.att!.holdT) : 0; }
  /** Both attempts are gone: the section is over and the judges score. */
  get sectionOver(): boolean { return this.attemptsUsed >= SKILL_ATTEMPTS && !this.att; }
  /**
   * THE ROLL-OUT BEAT is running: the section is over (the second attempt closed) and the truck
   * is being allowed to roll out and come to rest before the card appears (see SKILL_GRACE).
   */
  get rollingOut(): boolean { return this.sectionOver && this.graceOn; }
  /** Seconds still owed on the roll-out beat (0 when there is none). */
  get graceLeft(): number { return this.graceOn ? Math.max(0, SKILL_GRACE - this.graceT) : 0; }
  /**
   * THE SECTION IS READY TO BE SCORED: both attempts are judged AND the roll-out beat is over
   * (the truck has come to rest, or the beat's ceiling ran out). This — not `sectionOver` — is
   * what `game.endRun` waits for, so the judges' card never lands on the step the second attempt
   * closed.
   */
  get sectionReady(): boolean { return this.sectionOver && !this.graceOn; }
  /**
   * THE SETTLE WINDOW (the cooldown): a judged attempt has just closed and the truck has not yet
   * been back on all four tyres, upright and clean for `SKILL_SETTLE`. While this is true NO new
   * attempt can open, so an accidental bump / hop / nose-kick after the landing counts for nothing.
   */
  get cooling(): boolean { return this.coolOn; }
  /** Seconds of clean settling still owed before the next attempt can arm (0 when armed). */
  get cooldownRemaining(): number { return this.coolOn ? Math.max(0, SK.SETTLE_TIME - this.coolT) : 0; }
  /** The tracker will accept a new attempt right now (not cooling, attempts left). */
  get armed(): boolean { return !this.coolOn && this.attemptsUsed < SKILL_ATTEMPTS; }
  /** Why the section ended ('' while it has not). */
  get endCause(): '' | 'hits' | 'attempts' {
    if (!this.sectionOver) return '';
    return this.hits >= SKILL_ATTEMPTS ? 'hits' : 'attempts';
  }
  get attemptsLeft(): number { return Math.max(0, SKILL_ATTEMPTS - this.attemptsUsed); }
  /** Both attempts were different moves. */
  get twoMoves(): boolean {
    return this.attempts.length >= 2 && this.attempts[0].kind !== this.attempts[1].kind;
  }

  /** The gap the move's state may drop out for without ending the attempt (the candidate gap). */
  private gapOf(kind: SkillManeuverKind): number {
    if (kind === 'donut') return SK.SPIN_GAP;
    if (kind === 'nose') return SK.NOSE_GAP;   // the rear axle taps down between balance corrections
    return SK.WHEELIE_GAP;
  }
  /**
   * Has the attempt done enough to count as that move? Every gate is deliberately LOW (the user
   * asked for a much more lenient recogniser) and every one of them is inside the measured reach
   * of this truck:
   *   - wheelie: held `WHEELIE_MIN` (0.14 s) and past the COMMIT band (16 deg) — OR held
   *     `WHEELIE_LONG` (0.50 s) at ANY recognised angle (12 deg+), so a balanced low wheelie counts
   *     and a launch pop still does not;
   *   - sky wheelie: `SKY_MIN` (0.15 s) past `SKY_PITCH` (40 deg);
   *   - nose wheelie: `NOSE_MIN` (0.15 s) nose-down on the fronts past `NOSE_PITCH` (5.7 deg);
   *   - bicycle: `BICYCLE_MIN` (0.20 s) on two side tyres tilted 10 deg+;
   *   - donut: `SPIN_MIN_ROT` (0.25 turns) of accredited PIVOT rotation held `SPIN_MIN_T` (0.7 s).
   */
  private reachesMin(a: OpenAttempt, kind: SkillManeuverKind): boolean {
    // EVERY GATE READS `a.maxCont` (the LONGEST CONTINUOUS SPELL), NOT `a.dur` (the total across
    // the whole attempt). THE RULE: a move is a move only if the truck HELD it, and this truck
    // driving over the track at 15-25 mph is in a two-wheel state constantly in short bursts —
    // the fronts unload over a rut for 0.10-0.18 s at 14-18 deg, the nose dives 10-14 deg under
    // ordinary braking, a corner leans onto a side pair for 0.10-0.17 s. `a.dur` ADDED those
    // bursts up (a plain straight measured 0.92 s of "nose" in 7 spells, a 12 m lap 0.92 s of
    // "nose" and 1.31 s of "wheelie" in 5-7 spells) and burned one of the two attempts on
    // ordinary driving: measured on the skills track, 7 of 7 plain scenarios (straight, arc, 90
    // deg corner, slalom, 12 m lap, brake-stop, a lap) burned an attempt before this rule.
    // A deliberate move is one CONTINUOUS hold, so the gate is the continuous spell AND the depth.
    switch (kind) {
      case 'donut':
        // a quarter turn AND `SPIN_MIN_T` of accredited pivot — a flick is not a donut
        return a.rot >= SK.SPIN_MIN_ROT && a.dur.donut >= SK.SPIN_MIN_T;
      case 'sky':
        return a.maxCont.sky >= SK.SKY_MIN && a.peak.sky >= SK.SKY_PITCH * RAD2DEG;
      case 'nose':
        return a.maxCont.nose >= SK.NOSE_MIN && a.peak.nose >= SK.NOSE_PITCH * RAD2DEG;
      case 'bicycle':
        return a.maxCont.bicycle >= SK.BICYCLE_MIN;
      default:
        return (a.maxCont.wheelie >= SK.WHEELIE_MIN && a.peak.wheelie >= SK.WHEELIE_COMMIT * RAD2DEG)
          || (a.maxCont.wheelie >= SK.WHEELIE_LONG && a.peak.wheelie >= SK.WHEELIE_PITCH * RAD2DEG);
    }
  }

  /**
   * Which move has cleared its own gate inside this attempt (null until one has). Several can
   * clear in the same attempt — a sky wheelie clears the wheelie gate too, a donut may pop a
   * wheelie on the way in, a handbrake slide may carry a short wheelie. The rule:
   *   - if the SKY gate cleared, it is a sky wheelie (the sky is the top of the wheelie state, so
   *     its own seconds are a subset of the wheelie's and it can never win on duration);
   *   - otherwise the move the truck spent the LONGEST in among the cleared gates names the
   *     attempt, with a tie going to the bigger move — so a wheelie that rolls into a quarter of
   *     a donut is still a WHEELIE, and a donut that pops the fronts off on the way in is still a
   *     DONUT.
   */
  private gateKind(a: OpenAttempt): SkillManeuverKind | null {
    const cleared = KIND_ORDER.filter((k) => this.reachesMin(a, k));
    if (!cleared.length) return null;
    if (cleared.includes('sky')) return 'sky';
    let best: SkillManeuverKind | null = null;
    let bestDur = -1;
    for (let i = SKILL_MANEUVERS.length - 1; i >= 0; i--) {
      const k = SKILL_MANEUVERS[i].kind;
      if (!cleared.includes(k)) continue;
      if (a.dur[k] > bestDur + 1e-9) { bestDur = a.dur[k]; best = k; }
    }
    return best;
  }

  // ----------------------------------------------------------------- step ---

  step(dt: number, snap: SkillSnapshotLike) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    this.clockUsed += dt;
    const t = this.clockUsed;

    const x = fin(snap.x), z = fin(snap.z);
    const upY = Math.max(-1, Math.min(1, fin(snap.upY, 1)));
    const pitch = fin(snap.pitch);
    const yawRate = fin(snap.yawRate);
    const speedMph = Math.abs(fin(snap.speedMph));
    const yVel = fin(snap.yVel);
    const contact = snap.contact || [];
    const c0 = !!contact[0], c1 = !!contact[1], c2 = !!contact[2], c3 = !!contact[3];
    const grounded = !!snap.grounded || c0 || c1 || c2 || c3;
    this.lastUpY = upY;
    this.lastGrounded = grounded;

    // a teleport (reset, __MJ.place, the under-terrain snap) is not a maneuver: whatever is open
    // closes there — a real attempt is BANKED (the driver respotted after it, which is what the
    // rules allow between the two attempts), a hop is simply dropped
    const teleport = this.havePrev && Math.hypot(x - this.prevX, z - this.prevZ) > 25;
    this.prevX = x; this.prevZ = z; this.havePrev = true;
    if (teleport) {
      if (this.att && this.att.registered) {
        this.closeAttempt(t, this.stateNow ? 'capped' : 'landed');
      }
      this.att = null;
      this.stateNow = null;
      this.prevPitchDeg = pitch * RAD2DEG;
      this.pitchRate = 0;
      this.wasGrounded = grounded;
      // a respot lands the truck somewhere new: settling accumulated before it proves nothing
      // about the new placement, so the settle window restarts (the cooldown itself continues)
      this.coolT = 0;
      this.coolGapT = 0;
      this.pivN = 0; this.pivMaxOff = 0; this.pivOff = 0;
      return;
    }

    const deg = pitch * RAD2DEG;
    const rate = (deg - this.prevPitchDeg) * (Math.PI / 180) / dt;   // rad/s
    this.prevPitchDeg = deg;
    this.pitchRate = rate;
    this.maxPitchDeg = Math.max(this.maxPitchDeg, deg);
    this.maxYawRate = Math.max(this.maxYawRate, Math.abs(yawRate));

    // ---- a big hit: a hard landing takes the judges' eye off the maneuver ----
    if (grounded && !this.wasGrounded && yVel < SK.BIG_HIT_YV) this.bigHits++;
    this.wasGrounded = grounded;

    // ---- a fall: the truck actually GOING OVER and STAYING over ----
    // THE RULE (user correction): "it should not consider a slight over rotation on a wheelie to
    // be a miss. Make it more lenient." The old rule was ONE STEP: `upY < FALL_UP_Y` (72 deg) at
    // any instant marked the attempt `fell` — a wheelie that went a little past the balance point
    // and dropped back onto its wheels (a tailgate tap, a save) was scored as a failed attempt,
    // took the fellShare credit cut and the clean-factor tax with it. Measured: a 0.10 s
    // over-rotation past the line cut a 0.405 wheelie to 0.182 and called it a MISS.
    //
    // Now the over condition has to HOLD. A fall is one of:
    //   (1) STOPPED OVER: past the line for `FALL_HOLD` AND stopped there (|v| and |omega| under
    //       the same rest gates src/game.ts's rollover rule uses) — the truck has ended up on its
    //       lid / its side and is lying there;
    //   (2) OVER FOR GOOD: past the line continuously for `FALL_LONG` (1.6 s) — whatever happens
    //       after that, the truck went over (this is the flip-onto-its-back case that never comes
    //       to rest because it is still rolling).
    // A brief over-rotation that comes back down onto its wheels is NOT a fall: `overT` clears,
    // the attempt stays open, the whole wheelie is credited and the only mark is a `wobble`
    // (SK.WOBBLE_T past the line) on the card's cleanliness.
    const ang = Math.abs(fin(snap.angSpeed));
    const overNow = upY < SK.FALL_UP_Y;
    if (overNow) {
      this.overT += dt;
      this.overGapT = 0;
    } else {
      this.overGapT += dt;
      if (this.overGapT > SK.FALL_GAP) this.overT = 0;
    }
    const stoppedOver = overNow && speedMph <= SK.FALL_REST_SPEED && ang < SK.FALL_REST_SPIN;
    this.overRestT = stoppedOver ? this.overRestT + dt : 0;
    let fallEvent = false;
    if (!this.fallOn && t - this.lastFallAt >= SK.FALL_COOLDOWN
      && ((this.overT >= SK.FALL_HOLD && this.overRestT >= SK.FALL_HOLD) || this.overT >= SK.FALL_LONG)) {
      this.fallOn = true;
      this.lastFallAt = t;
      this.falls++;
      fallEvent = true;
    }
    if (upY > 0.6) this.fallOn = false;      // back upright: a later fall is a new fall

    // ---- THE TWO-WHEEL FAMILY: every flavour the tracker can name, from the truck's own state ----
    // contact order is FL, FR, BL, BR (src/truck.ts), so the side pairs are (FL,BL) and (FR,BR).
    const frontAir = !c0 && !c1;
    const rearAir = !c2 && !c3;
    const rearDown = c2 || c3;
    const frontDown = c0 || c1;
    const rolling = speedMph > SK.WHEELIE_SPEED;
    const tilt = Math.acos(Math.max(-1, Math.min(1, upY))) * RAD2DEG;
    // (1) the DONUT / CYCLONE: a PIVOT, not a corner. The old gate was a bare yaw rate (0.7 rad/s
    //     under 18 mph) and a 15 mph full-lock corner reads 1.26 rad/s, so ordinary cornering
    //     burned an attempt and the judges named it a donut. The test is now the TURN RADIUS
    //     r = v / yaw (a rolling truck cannot better 5.32 m, a donut is 2.3-3.4 m), a speed floor
    //     (r → 0 as v → 0) and THE SPOT: the truck has to stay on the centroid of its own spin.
    const vMps = speedMph * 0.44704;
    const spinR = Math.abs(yawRate) > 1e-3 ? vMps / Math.abs(yawRate) : Infinity;
    let spinOn = grounded && Math.abs(yawRate) >= SK.SPIN_PIVOT_YAW && speedMph >= SK.SPIN_MIN_SPEED
      && speedMph < SK.SPIN_SPEED && spinR <= SK.SPIN_RADIUS;
    if (spinOn) {
      if (this.pivN === 0) { this.pivCx = x; this.pivCz = z; this.pivN = 1; this.pivMaxOff = 0; }
      else {
        this.pivCx += (x - this.pivCx) / (this.pivN + 1);
        this.pivCz += (z - this.pivCz) / (this.pivN + 1);
        this.pivN++;
      }
      this.pivMaxOff = Math.max(this.pivMaxOff, Math.hypot(x - this.pivCx, z - this.pivCz));
      this.pivOff = this.pivMaxOff;
      if (this.pivMaxOff > SK.SPIN_BOX) spinOn = false;
    } else {
      this.pivN = 0; this.pivMaxOff = 0; this.pivOff = 0;
    }
    // (2) the WHEELIE: fronts in the air, rear axle down, rolling, nose up. A WHEELIE is not a
    //     spin: a 4WS donut lifts the nose as it breaks traction, and that lift is the donut
    //     biting, not a wheelie attempt (measured: a full-lock 4WS donut pops the fronts off for
    //     ~0.19 s @ 33 deg and would otherwise register the attempt as a WHEELIE).
    const wheelieOn = grounded && frontAir && rearDown && rolling && pitch >= SK.WHEELIE_PITCH && !spinOn;
    // (3) the SKY WHEELIE: the same state stood up past SKY_PITCH (40 deg).
    const skyOn = wheelieOn && pitch >= SK.SKY_PITCH;
    // (4) the NOSE WHEELIE (endo): the rear axle in the air, the nose down and the fronts driving.
    // (0.5 mph, not `rolling` 2 mph: a stoppie can be balanced almost stationary — see NOSE_SPEED)
    const noseRolling = speedMph > SK.NOSE_SPEED;
    const noseOn = grounded && rearAir && frontDown && noseRolling && pitch <= -SK.NOSE_PITCH && !spinOn;
    // (5) the BICYCLE: two side tyres (a handbrake slide, a hard corner), leaning but still up —
    //     past SK.BICYCLE_MIN_UP_Y the truck is going over, which is the fall rule's business.
    const sidePair = (c0 && c2 && !c1 && !c3) || (c1 && c3 && !c0 && !c2);
    const bikeOn = grounded && sidePair && upY <= SK.BICYCLE_UP_Y && upY >= SK.BICYCLE_MIN_UP_Y
      && Math.abs(pitch) <= SK.BICYCLE_PITCH && !spinOn;

    // ---- per-step quality of each state (the diagnostics count all of them) ----
    const entryDeg = SK.WHEELIE_PITCH * RAD2DEG;
    const balDeg = SK.BALANCE_PITCH * RAD2DEG;
    const fullDeg = SK.FULL_PITCH * RAD2DEG;
    let qw = 0, qs = 0, dRot = 0, qn = 0, qb = 0;
    if (wheelieOn) {
      this.wheelieTime += dt;
      const balanced = deg >= balDeg;
      if (balanced) this.balanceTime += dt;
      if (skyOn) this.skyTime += dt;
      const core = clamp01((deg - entryDeg) / (balDeg - entryDeg));
      const above = clamp01((deg - balDeg) / (fullDeg - balDeg));
      const angleQ = clamp01(0.4 * core + 0.6 * above);
      const stab = clamp01(1 - Math.abs(rate) / SK.WHEELIE_RATE);
      qw = angleQ * (0.4 + 0.6 * stab);
      this.wheelieQ += dt * qw;
      this.bestWheelie = Math.max(this.bestWheelie, dt);
    }
    if (spinOn) {
      const rateQ = clamp01((Math.abs(yawRate) - SK.SPIN_YAW) / (SK.SPIN_YAW_GOOD - SK.SPIN_YAW));
      // a tight pivot scores over a wide slide — read off the measured TURN RADIUS itself (a real
      // donut is 2.3-3.4 m against the 4.6 m ceiling) instead of inferred from the speed
      const tight = 0.55 + 0.45 * clamp01((SK.SPIN_RADIUS - spinR) / (SK.SPIN_RADIUS - 1.8));
      qs = rateQ * tight;
      dRot = (Math.abs(yawRate) * dt) / TAU;
      this.spinTime += dt;
      this.spinRot += dRot;
      this.spinQ += dt * qs;
    }
    if (noseOn) {
      // how deep the nose is, and how steady: a nose held down beats a nose dropping through
      const angleQ = clamp01(-pitch / SK.NOSE_FULL);
      const stab = clamp01(1 - Math.abs(rate) / SK.NOSE_RATE);
      qn = angleQ * (0.4 + 0.6 * stab);
    }
    if (bikeOn) {
      // how far over it is leaning, and how steady
      const angleQ = clamp01(tilt / SK.BICYCLE_FULL_DEG);
      const stab = clamp01(1 - Math.abs(rate) / SK.WHEELIE_RATE);
      qb = angleQ * (0.4 + 0.6 * stab);
    }

    // which state is on this step — they exclude each other, and the biggest move reads first so
    // the HUD can say SKY / NOSE / BICYCLE / DONUT / WHEELIE while it happens
    const onKind: SkillManeuverKind | null =
      skyOn ? 'sky' : noseOn ? 'nose' : bikeOn ? 'bicycle' : wheelieOn ? 'wheelie' : spinOn ? 'donut' : null;
    const prevState = this.stateNow;
    this.stateNow = onKind;

    // ---- THE FLAT-AND-QUIET TEST (the close rule) and THE SETTLED TEST (the cooldown) ----
    // QUIET is what decides WHEN THE TRICK IS OVER (see SKILL_COMPLETE): the truck is on ALL FOUR
    // TYRES, FLAT (upY >= 0.85, within ~32 deg of vertical), NOT TURNING (|yawRate| <= 0.35 rad/s,
    // so a donut still easing round at half a radian a second is still a donut), NOT STILL ROLLING
    // (speedMph <= SK.QUIET_SPEED — the roll-out after a big move used to be judged 1.5 s in with
    // the truck still doing 10-30 mph) and NOT BOUNCING (the smoothed vertical speed and angular
    // speed under their limits), out of every two-wheel state. Nothing else — a truck still up on
    // the rears, still spinning, still leaning on a side pair, still in the air, still rocking on
    // its springs or still driving away is NOT quiet, so the attempt stays open and keeps the
    // whole trick.
    if (grounded) this.airT = 0; else this.airT += dt;
    const kSm = Math.min(1, dt / Math.max(1e-3, SK.QUIET_TAU));
    this.emaYVel += (Math.abs(yVel) - this.emaYVel) * kSm;
    this.emaAng += (ang - this.emaAng) * kSm;
    const quiet = grounded && c0 && c1 && c2 && c3 && upY >= SK.QUIET_UP_Y && !onKind
      && Math.abs(yawRate) <= SK.QUIET_YAW && speedMph <= SK.QUIET_SPEED && this.airT <= SK.QUIET_AIR
      && this.emaYVel <= SK.QUIET_YVEL && this.emaAng <= SK.QUIET_ANG;
    this.quietNow = quiet;
    // SETTLED is the wider test the COOLDOWN reads: upright, on the ground, out of every two-wheel
    // state and not spinning. It deliberately does NOT require all four tyres in contact — a truck
    // rolling at 26-34 mph over the dirt skips a front wheel for 0.1-0.3 s at a time, and with the
    // four-contact test in here the cooldown RESET every time it did (measured on the wheelie beat:
    // 2.9 s of driving without arming, so attempt 2 could never start). The accidental-bump
    // protection is unchanged: the window still needs SK.SETTLE_TIME of clean settling, and any
    // two-wheel state (a re-pop, a nose kick, a slide) resets it, so a bump inside the window can
    // neither arm nor score attempt 2.
    const settled = grounded && upY >= SK.SETTLE_UP_Y && !onKind
      && Math.abs(yawRate) < SK.SPIN_YAW;

    // ---- dead time: parked with nothing on (a diagnostic: nothing scores it any more) ----
    if (grounded && speedMph < SK.DEAD_SPEED && !onKind) this.deadTime += dt;

    // ---- THE SETTLE WINDOW (the cooldown after a judged attempt) ----
    // The truck has to be BACK ON ALL FOUR TYRES, UPRIGHT, not spinning and in no two-wheel state
    // for SK.SETTLE_TIME of CONTINUOUS clean settling before the next attempt can be armed. So an
    // accidental bump / hop / nose-kick after the landing (or after a fall) counts for nothing: the
    // attempt machine below cannot open while this is on. A step that is not clean PAUSES the
    // window for up to SETTLE_GAP (a tyre skipping over the dirt at speed is not a bump) and
    // RESTARTS it past that — a truck still tumbling, sliding or on its lid therefore never arms
    // the next attempt, however long it lies there.
    if (this.coolOn) {
      if (settled) {
        this.coolT += dt;
        this.coolGapT = 0;
        if (this.coolT >= SK.SETTLE_TIME) { this.coolOn = false; this.coolT = 0; }
      } else {
        this.coolGapT += dt;
        if (this.coolGapT > SK.SETTLE_GAP) this.coolT = 0;
      }
    }

    // ---- THE ATTEMPT: opens on ANY two-wheel state, is JUDGED only when the trick is over ----
    // It can never open while the settle window after the last judged attempt is still running.
    if (!this.att && !this.coolOn && onKind && this.attemptsUsed < SKILL_ATTEMPTS) {
      this.att = {
        dur: zeroByKind(),
        q: zeroByKind(),
        peak: zeroByKind(),
        cont: zeroByKind(),
        maxCont: zeroByKind(),
        rot: 0, rots: 0, gapT: 0, holdT: 0, holdGapT: 0, slamSeen: false, wobbleSeen: false,
        registered: false, kind: null, n: this.attemptsUsed + 1, openT: 0,
      };
    }
    if (this.att) {
      const a = this.att;
      a.openT += dt;
      // everything the truck does inside the move keeps accumulating into THIS attempt, however
      // many times the state flickers: a kiss, a bounce or a dip in the spin neither ends it nor
      // starts a new one, and the gap itself is NOT credited (only time actually on two wheels)
      if (wheelieOn) { a.dur.wheelie += dt; a.q.wheelie += dt * qw; a.peak.wheelie = Math.max(a.peak.wheelie, deg); }
      if (skyOn) { a.dur.sky += dt; a.q.sky += dt * qw; a.peak.sky = Math.max(a.peak.sky, deg); }
      if (noseOn) { a.dur.nose += dt; a.q.nose += dt * qn; a.peak.nose = Math.max(a.peak.nose, -deg); }
      if (bikeOn) { a.dur.bicycle += dt; a.q.bicycle += dt * qb; a.peak.bicycle = Math.max(a.peak.bicycle, tilt); }
      if (spinOn) {
        a.dur.donut += dt; a.q.donut += dt * qs; a.rot += dRot; a.peak.donut = a.rot;
        while (a.rots < Math.floor(a.rot + 0.05)) { a.rots++; this.donutCount++; }
      }
      // ---- THE LONGEST CONTINUOUS SPELL (the gate's own measure — see `reachesMin`) ----
      a.cont.wheelie = wheelieOn ? a.cont.wheelie + dt : 0;
      a.cont.sky = skyOn ? a.cont.sky + dt : 0;
      a.cont.nose = noseOn ? a.cont.nose + dt : 0;
      a.cont.bicycle = bikeOn ? a.cont.bicycle + dt : 0;
      a.cont.donut = spinOn ? a.cont.donut + dt : 0;
      if (a.cont.wheelie > a.maxCont.wheelie) a.maxCont.wheelie = a.cont.wheelie;
      if (a.cont.sky > a.maxCont.sky) a.maxCont.sky = a.cont.sky;
      if (a.cont.nose > a.maxCont.nose) a.maxCont.nose = a.cont.nose;
      if (a.cont.bicycle > a.maxCont.bicycle) a.maxCont.bicycle = a.cont.bicycle;
      if (a.cont.donut > a.maxCont.donut) a.maxCont.donut = a.cont.donut;
      a.gapT = onKind ? 0 : a.gapT + dt;
      // it becomes a real attempt — and burns one of the two — the moment it clears a move's gate
      if (!a.registered) {
        const gk = this.gateKind(a);
        if (gk) { a.registered = true; a.kind = gk; a.n = ++this.attemptsUsed; a.holdT = 0; a.holdGapT = 0; }
      } else {
        // THE MOVE CAN BE UPGRADED INSIDE THE SAME ATTEMPT. A wheelie clears its gate at 0.14 s and
        // the sky gate needs 0.15 s past 40 deg, so an attempt that stands up was being LATCHED as
        // a plain wheelie on its first registered step and the sky wheelie the rider actually did
        // was never named (measured in the unit test: 0.17 s at 40.4 deg came out "wheelie"). The
        // gates are all cumulative, so a re-read can only move the attempt UP to the bigger move or
        // to the one the truck has spent longer in — never back down to a smaller one.
        const gk = this.gateKind(a);
        if (gk && gk !== a.kind) a.kind = gk;
      }
      const dom = a.kind ?? kindOfAttempt(a);
      // THE NOSE SLAP is latched at the moment the wheelie state ENDS — the fronts coming back onto
      // the dirt. It is latched here, not read at the close, because the close is a whole settle
      // window later when the pitch rate is long gone (measured: -3.345 rad/s at the touchdown step
      // on a real nose slap against -0.045 on a clean roll-out, and -3.269 / -0.052 0.12 s later).
      // It is DELIBERATELY not "the fastest down-rotation anywhere while the truck is up": that
      // fired at -3.14 rad/s in the middle of a clean 0.81 s mound wheelie.
      if (a.registered && prevState === 'wheelie' && !wheelieOn && rate < -SK.SLAM_RATE) a.slamSeen = true;
      // THE OVER-ROTATION SCARE (see SK.WOBBLE_T): the truck stood up over the balance point and
      // came back down. That is the SAVE — the wheelie keeps its whole credit and its EXECUTION,
      // and the nose that comes down after the truck has been that far over is the save, not a
      // slam, so the slap latch is cleared for the rest of the attempt.
      if (this.overT >= SK.WOBBLE_T) a.wobbleSeen = true;
      if (a.wobbleSeen) a.slamSeen = false;
      if (a.registered) {
        // ---- THE COMPLETION HOLD: a real attempt is closed only when the trick is OVER ----
        // A registered attempt is the driver's trick until the truck has been FLAT AND QUIET for
        // SK.COMPLETE_HOLD. The three ways this goes:
        //   1. back on two wheels (any flavour) or in the air -> the hold goes to ZERO on that
        //      step, immediately: a rhythmic wheelie (up, down, up, down) can therefore never
        //      accumulate its way to a close, and an attempt is never cut off mid-trick;
        //   2. quiet -> the hold counts up (COMPLETE_GAP of tolerance for a tyre skipping over the
        //      dirt at speed, which neither adds nor subtracts);
        //   3. neither (on four wheels but tilted / turning / bouncing) -> the hold pauses, and a
        //      pause longer than COMPLETE_GAP sends it back to zero.
        if (onKind || this.airT > SK.QUIET_AIR) {
          a.holdT = 0;
          a.holdGapT = 0;
        } else if (quiet) {
          a.holdT += dt;
          a.holdGapT = 0;
        } else {
          a.holdGapT += dt;
          if (a.holdGapT > SK.COMPLETE_GAP) a.holdT = 0;
        }
        if (a.holdT >= SK.COMPLETE_HOLD) {
          this.closeAttempt(t, 'landed');
        } else if (a.openT >= SKILL_ATTEMPT_CAP) {
          // the safety cap: a trick still going this long after it started is cut off. A truck
          // that is DOWN on all four tyres and upright at that moment has made its move and simply
          // driven on (with the close now waiting for the truck to slow down, a driver who never
          // stops would otherwise lose 40 % of a trick he landed) — that is a landing, not a cut-off
          this.closeAttempt(t, (grounded && !onKind && upY >= SK.SETTLE_UP_Y) ? 'landed' : 'capped');
        } else if (fallEvent) {
          // went over while the attempt was still open: if the truck had already come down and was
          // settling (the move was MADE, and the crash is the aftermath) the trick is a hit; if it
          // went over without ever settling, it is a failed attempt that still burns one
          this.closeAttempt(t, a.holdT > 0 ? 'landed' : 'fell');
        }
      } else if (fallEvent) {
        // went over before it was ever a move: a scare, not an attempt
        this.att = null;
      } else if (!onKind && a.gapT > this.gapOf(dom)) {
        // never reached ANY gate: a hop, not an attempt — discarded, nothing is burned. The
        // CANDIDATE gap stays short (0.12 s / 0.5 s): a hop that also merged a long low-angle roll
        // into it would otherwise register on the roll's duration.
        this.att = null;
      }
    }

    // ---- THE ROLL-OUT BEAT (see SKILL_GRACE) ----
    // The second attempt has closed and the section is over — but the card does not appear yet:
    // the truck is given its last beat to roll out and come to rest (at rest for SK.GRACE_REST,
    // or at most SKILL_GRACE so a driver who keeps driving away still gets his score). The HUD
    // reads SECTION OVER for the whole beat.
    if (this.graceOn) {
      this.graceT += dt;
      const atRest = grounded && upY >= SK.SETTLE_UP_Y && !onKind && speedMph <= SK.GRACE_SPEED
        && Math.abs(yawRate) < SK.SPIN_YAW && this.emaYVel <= SK.QUIET_YVEL && this.emaAng <= SK.QUIET_ANG;
      this.graceRestT = atRest ? this.graceRestT + dt : 0;
      if (this.graceRestT >= SK.GRACE_REST || this.graceT >= SKILL_GRACE) {
        this.graceOn = false;
        this.graceT = 0;
        this.graceRestT = 0;
      }
    }

    if (this.overT >= SK.FALL_HOLD) this.endUpright = false;
  }

  /**
   * The flag: close whatever is still being held (a donut still turning, a wheelie still up when
   * the safety cap runs out) so the judges score the attempt the section ended on. Called by
   * `game.endRun`.
   */
  finish(upright = true) {
    // a registered attempt that was already DOWN and settling when the cap ran out has made its
    // move (the truck came back onto all four tyres) — it is a hit, not a cut-off trick; anything
    // still up on two wheels is the cap's
    if (this.att) {
      const down = this.att.holdT > 0
        || (this.lastGrounded && !this.stateNow && this.lastUpY >= SK.SETTLE_UP_Y);
      this.closeAttempt(this.clockUsed, down ? 'landed' : 'capped');
    }
    if (!upright) this.endUpright = false;
  }

  /** Turn the open attempt into a banked one (a hit, a fall or a capped attempt). */
  private closeAttempt(t: number, end: SkillAttemptEnd) {
    const a = this.att;
    this.att = null;
    if (!a || !a.registered) return;           // a hop: no attempt, nothing burned
    const kind = a.kind ?? kindOfAttempt(a);
    const slam = (kind === 'wheelie' || kind === 'sky') && a.slamSeen;
    if (slam) this.drops++;
    if ((kind === 'wheelie' || kind === 'sky') && end === 'landed') this.wheelieCount++;
    const att: SkillAttempt = {
      n: a.n,
      kind,
      t,
      dur: durOf(a.dur, kind),
      peak: a.peak[kind],
      q: durOf(a.q, kind),
      rot: kind === 'donut' ? a.rot : 0,
      rots: kind === 'donut' ? a.rots : 0,
      registered: true,
      landed: end === 'landed',
      fell: end === 'fell',
      wobble: a.wobbleSeen,
      capped: end === 'capped',
      slam,
      clean: end === 'landed' && !slam && !a.wobbleSeen,
      score: 0,
      pts: 0,
      detail: '',
      end,
    };
    att.score = attemptScore(att);
    att.pts = Math.max(1, Math.round(att.score * 10));
    att.detail = attemptDetail(att);
    if (att.landed) this.hits++;
    this.attempts.push(att);
    this.attempts.sort((p, q) => p.n - q.n);
    // THE SETTLE WINDOW: a judged attempt — a hit OR a failed one — is always followed by the
    // cooldown, so the next attempt cannot arm on the bounce, the hop or the nose-kick that comes
    // off this one. Nothing to arm after the second attempt: the section is over there, and the
    // ROLL-OUT BEAT starts instead (SKILL_GRACE): the card waits for the truck to come to rest.
    if (this.attemptsUsed < SKILL_ATTEMPTS) {
      this.coolOn = true;
      this.coolT = 0;
      this.coolGapT = 0;
    } else {
      this.graceOn = true;
      this.graceT = 0;
      this.graceRestT = 0;
    }
  }

  // ------------------------------------------------------------- snapshot ---

  /** Seconds not parked on the clock (a diagnostic). */
  private get activeFrac(): number {
    const clock = Math.max(this.clockUsed, 1e-6);
    return clamp01(1 - this.deadTime / clock);
  }

  get stumbles(): number { return this.drops + this.falls + this.bigHits; }

  /** Everything the judges and the HUD read, in one object. */
  snapshot(): SkillSnapshot {
    const a = this.att;
    const liveKind = a ? (a.kind ?? kindOfAttempt(a)) : null;
    return {
      clockUsed: this.clockUsed,
      timeLeft: this.timeLeft,
      timeFrac: clamp01(this.clockUsed / Math.max(1, this.eventTime)),
      attempts: this.attempts.slice(),
      hits: this.hits,
      attemptsUsed: this.attemptsUsed,
      attemptsLeft: this.attemptsLeft,
      sectionOver: this.sectionOver,
      rollOut: this.rollingOut,
      graceLeft: this.graceLeft,
      sectionReady: this.sectionReady,
      endCause: this.endCause,
      twoMoves: this.twoMoves,
      cooling: this.coolOn,
      cooldownRemaining: this.cooldownRemaining,
      armed: this.armed,
      live: !!a,
      liveAttempt: a ? a.n : 0,
      liveKind,
      liveDur: a && liveKind ? durOf(a.dur, liveKind) : 0,
      livePeak: a && liveKind ? a.peak[liveKind] : 0,
      liveQ: a && liveKind ? durOf(a.q, liveKind) : 0,
      liveRot: a ? a.rot : 0,
      liveRegistered: !!(a && a.registered),
      completing: this.completing,
      holdT: this.holdT,
      holdLeft: this.holdLeft,
      holdFrac: this.completing ? clamp01(this.holdT / Math.max(1e-6, SK.COMPLETE_HOLD)) : 0,
      quiet: this.quietNow,
      airT: this.airT,
      inState: this.stateNow !== null,
      stateNow: this.stateNow,
      wheelieTime: this.wheelieTime,
      balanceTime: this.balanceTime,
      skyTime: this.skyTime,
      wheelieQ: this.wheelieQ,
      bestWheelie: this.bestWheelie,
      maxPitchDeg: this.maxPitchDeg,
      spinTime: this.spinTime,
      spinRot: this.spinRot,
      spinQ: this.spinQ,
      donutCount: this.donutCount,
      maxYawRate: this.maxYawRate,
      deadTime: this.deadTime,
      activeFrac: this.activeFrac,
      drops: this.drops,
      falls: this.falls,
      bigHits: this.bigHits,
      stumbles: this.stumbles,
      upright: this.endUpright && this.falls === 0,
    } as SkillSnapshot;
  }

  // ------------------------------------------------------------- criteria ---

  /**
   * The physics -> criteria step: CREATIVITY, SKILL and EXECUTION in 0..1, plus the cleanliness
   * factor the judge cards apply and the readable detail behind each number. `scoreSkills()` in
   * src/judging.ts turns this into the three judge cards, so the weighting lives there and the
   * measurement here.
   */
  score(snap?: SkillSnapshot): {
    raw: Record<SkillKey, number>;
    clean: number;
    detail: Record<SkillKey, string>;
  } {
    const s = snap ?? this.snapshot();
    const B = SKILL_BARS;
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    const att = s.attempts;
    const ranked = att.slice().sort((p, q) => q.score - p.score);
    const bestAtt = ranked[0] ?? null;
    const secondAtt = ranked[1] ?? null;
    const best = bestAtt ? bestAtt.score : 0;
    const second = secondAtt ? secondAtt.score : 0;
    const completed = att.filter((x) => x.landed).length;
    const fellN = att.filter((x) => x.fell).length;
    const slamN = att.filter((x) => x.slam).length;
    const cappedN = att.filter((x) => x.capped).length;
    const wobbleN = att.filter((x) => x.wobble && !x.fell).length;

    // ---- SKILL: the two-wheel control — the best attempt carries most, but the second has to be
    //      there too (consistency is what judges reward when they only see two tries) ----
    const skill = clamp01((1 - B.secondShare) * best + B.secondShare * second);

    // ---- CREATIVITY: the moves the driver went for (the sport's difficulty ladder — a donut or a
    //      nose wheelie is a bigger ask than a wheelie), the show inside the best attempt (a taller
    //      wheelie, a cyclone that keeps turning), and the credit for a GENUINELY DIFFERENT second
    //      move that was pulled off — a wheelie then a clean donut is worth more than the same good
    //      wheelie twice. That credit sits INSIDE creativity; variety is not a criterion of its own. ----
    const styleOf = (x: SkillAttempt | null): number => {
      if (!x) return 0;
      const floor = B.styleFloor[x.kind];
      const peak = B.stylePeak[x.kind];
      const v = x.kind === 'donut' ? x.rot : Math.abs(x.peak);
      return clamp01((v - floor) / Math.max(1e-6, peak - floor));
    };
    const style = styleOf(bestAtt);
    const diffBest = bestAtt ? B.diff[bestAtt.kind] : 0;
    const diffSecond = secondAtt ? B.diff[secondAtt.kind] : 0;
    const differentMoves = att.length >= 2 && att[0].kind !== att[1].kind;
    const different = !differentMoves ? 0
      : (att[0].landed && att[1].landed ? B.differentBoth : B.differentOne);
    let stepUp: number;
    if (att.length >= 2) {
      const s1 = att[0].score;
      const s2 = att[1].score;
      stepUp = s2 >= s1 ? 1 : clamp01(0.35 + 0.65 * (s1 > 1e-6 ? s2 / s1 : 0));
    } else {
      stepUp = 0.25 * clamp01(completed);      // one attempt only: a quarter of the credit
    }
    const SH = B.creativityShares;
    const creativity = clamp01(
      SH.bestMove * diffBest + SH.secondMove * diffSecond + SH.style * style +
      SH.different * different + SH.stepUp * stepUp,
    );

    // ---- EXECUTION: did the attempts LAND, and how well — the landed attempts carry their own
    //      quality (two dribbles that stayed on their wheels are not "executed" like two big
    //      wheelies), and going over or slamming the nose costs the rest ----
    const landedQuality = clamp01(att.filter((x) => x.landed).reduce((acc, x) => acc + x.score, 0) / SKILL_ATTEMPTS);
    const noFall = clamp01(1 - fellN / B.falls);
    const noSlam = clamp01(1 - slamN / B.slams);
    const execution = clamp01(0.45 * landedQuality + 0.35 * noFall + 0.20 * noSlam);

    // the cleanliness factor the cards apply on top (a fall or a slammed nose costs; a clean pair
    // of hits costs nothing; an over-rotation SAVED is one small style mark — SKILL_BARS.wobble)
    const clean = clamp01(1 - 0.35 * fellN - 0.12 * slamN - 0.10 * cappedN - B.wobble * wobbleN);

    const list = att.length
      ? att.map((x) => `attempt ${x.n}: ${maneuverName(x.kind)} ${x.kind === 'donut' ? `${x.rot.toFixed(1)} rot` : `${x.dur.toFixed(2)} s at ${Math.abs(x.peak).toFixed(0)} deg`}${x.fell ? ' — went over' : x.capped ? ' — cut off' : x.wobble ? ' — over-rotated, saved' : ''}`).join(' · ')
      : 'no attempt yet';

    const detail: Record<SkillKey, string> = {
      skill: `${list} → attempt scores ${ranked.length ? ranked.map((x) => x.score.toFixed(2)).join(' / ') : '—'} → ${pct(skill)}`,
      creativity: `moves ${pct(SH.bestMove)}/${pct(SH.secondMove)} · show ${pct(style)}${bestAtt ? ` (${maneuverName(bestAtt.kind)}${bestAtt.kind === 'donut' ? `, ${bestAtt.rot.toFixed(1)} rotations` : `, ${Math.abs(bestAtt.peak).toFixed(0)} deg`})` : ''} · two different moves ${different ? pct(different) : 'no'} · attempt 2 vs 1 ${pct(stepUp)} → ${pct(creativity)}`,
      execution: `${completed}/${SKILL_ATTEMPTS} landed · ${fellN} fall${fellN === 1 ? '' : 's'} · ${slamN} nose slam${slamN === 1 ? '' : 's'}${cappedN ? ` · ${cappedN} cut off` : ''}${wobbleN ? ` · ${wobbleN} over-rotation saved` : ''} → ${pct(execution)}`,
    };

    return { raw: { creativity, skill, execution }, clean, detail };
  }
}

// -------------------------------------------------------- attempt scoring ---

/**
 * One attempt's 0..1 value: the quality-seconds, the hold and the peak, together.
 *
 * The three terms are the judges' own reading of a trick — HOW WELL it was held (q: the angle or
 * the spin rate against the stability of the truck), HOW LONG (dur), HOW BIG (peak) — each against
 * its own move's 1.0 bar (`SKILL_BARS`). A failed attempt (a fall) and one cut off by the safety
 * cap take a share off, so the trick is still credited for what it did.
 */
export function attemptScore(a: SkillAttempt): number {
  const B = SKILL_BARS;
  if (!a.registered) return 0;
  const k = a.kind;
  const q = clamp01(a.q / B.attQ[k]);
  const hold = clamp01(a.dur / B.attDur[k]);
  const floor = B.attPeakFloor[k];
  const peakRaw = a.kind === 'donut' ? a.rot : Math.abs(a.peak);
  const peak = clamp01((peakRaw - floor) / Math.max(1e-6, B.attPeak[k] - floor));
  let s = 0.45 * q + 0.30 * hold + 0.25 * peak;
  if (a.end === 'fell') s *= B.fellShare;
  else if (a.end === 'capped') s *= B.cappedShare;
  return clamp01(s);
}

/** The one-line physics a scorecard log row shows for an attempt. */
export function attemptDetail(a: SkillAttempt): string {
  const tail = a.fell ? ' — went over' : a.capped ? ' — cut off by the attempt cap'
    : a.slam ? ' — nose slapped down' : a.wobble ? ' — past the balance point, saved it' : '';
  if (a.kind === 'donut') {
    return `${a.rot.toFixed(1)} rotations in ${a.dur.toFixed(1)} s${a.rots ? ` — ${a.rots} full 360${a.rots > 1 ? 's' : ''}` : ''}${tail}`;
  }
  if (a.kind === 'nose') {
    return `${a.dur.toFixed(2)} s on the front tyres, nose ${Math.abs(a.peak).toFixed(0)} deg down${tail}`;
  }
  if (a.kind === 'bicycle') {
    return `${a.dur.toFixed(2)} s on two side tyres, ${Math.abs(a.peak).toFixed(0)} deg of lean${tail}`;
  }
  if (a.kind === 'sky') {
    return `${a.dur.toFixed(2)} s on the rear tyres, up past 40 deg (peak ${a.peak.toFixed(0)} deg)${tail}`;
  }
  return `${a.dur.toFixed(2)} s on the rear tyres, ${a.peak.toFixed(0)} deg${tail}`;
}

// ------------------------------------------------------------- HUD (DOM) ---
// The live skills meters live here with the measurement, and inject their own <style> + DOM the
// way src/raceHud.ts and the scorecard CSS do, so index.html needs no markup for them.

const HUD_CSS_ID = 'mjSkillCss';
const HUD_ID = 'mjSkillHud';

/**
 * Placement (hit-tested at 390x844, 844x390, 667x375): the panel is `pointer-events: none` — it is
 * a readout, not a control — and it sits where nothing else does:
 *   - portrait: under the CHASSIS panel (ends y 212) and above the steering pad (starts y 564 at
 *     390x844), left-aligned with both;
 *   - short landscape: directly under the clock, which is the one free band in the middle
 *     (the CAM button and the chassis panel own the left, the pedals the right).
 * It names the move the tracker is seeing, shows the two attempt pips (IN PROGRESS while an attempt
 * is open — the truck up on two wheels OR down and settling through the completion hold — then the
 * move name as a green HIT only when the attempt CLOSES, MISS when it failed, GET SET while the
 * settle window runs), the live balance of the attempt in progress, SECTION OVER on the second
 * landing, and the safety cap in small grey type — never a 60-second deadline the player does not
 * have.
 */
const HUD_CSS = `
#${HUD_ID} { position: fixed; z-index: 23; pointer-events: none; display: none;
  left: calc(14px + var(--safe-l)); top: calc(246px + var(--safe-t));
  width: 176px; padding: 8px 10px; border-radius: 12px;
  background: rgba(8,10,14,.66); border: 1px solid rgba(255,255,255,.14);
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px);
  font-variant-numeric: tabular-nums; font-size: 10px; line-height: 1.3; }
#${HUD_ID}.on { display: block; }
#${HUD_ID} .skHead { display: flex; align-items: baseline; justify-content: space-between;
  font-size: 9px; letter-spacing: 2px; opacity: .6; text-transform: uppercase; margin-bottom: 4px; }
#${HUD_ID} .skMan { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 6px; }
#${HUD_ID} .skKind { font-size: 12px; font-weight: 900; letter-spacing: 1.4px; color: #ffd400;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#${HUD_ID} .skKind.idle { color: rgba(255,255,255,.55); }
#${HUD_ID} .skOver { font-size: 9px; font-weight: 900; letter-spacing: 1px; color: #39d353;
  white-space: nowrap; flex: 0 0 auto; }
#${HUD_ID} .skPips { display: flex; gap: 6px; margin-bottom: 6px; }
#${HUD_ID} .skPip { flex: 1 1 0; display: flex; align-items: center; gap: 4px; padding: 3px 5px;
  border-radius: 6px; background: rgba(255,255,255,.09); border: 1px solid rgba(255,255,255,.1);
  font-size: 8px; letter-spacing: 1px; font-weight: 800; opacity: .5; }
#${HUD_ID} .skPip b { font-size: 11px; font-weight: 900; }
#${HUD_ID} .skPip i { font-style: normal; font-size: 8px; opacity: .85; margin-left: auto; white-space: nowrap; }
/* the LIVE pip says IN PROGRESS — it has to fit the chip at 168 px (measured: at 8 px it wrapped to
   two lines and clipped; 6.5 px with no letter-spacing fits at 390x844 / 844x390 / 667x375) */
#${HUD_ID} .skPip.live i { font-size: 6.5px; letter-spacing: .2px; }
#${HUD_ID} .skPip.live { opacity: 1; border-color: rgba(255,212,0,.8); background: rgba(255,212,0,.16); color: #ffd400; }
#${HUD_ID} .skPip.hit { opacity: 1; border-color: rgba(57,211,83,.85); background: rgba(57,211,83,.2); color: #39d353; }
#${HUD_ID} .skPip.miss { opacity: .9; border-color: rgba(255,90,90,.7); background: rgba(255,90,90,.14); color: #ff7a7a; }
#${HUD_ID} .skPip.cool { opacity: .95; border-color: rgba(255,255,255,.3); background: rgba(255,255,255,.08); color: rgba(255,255,255,.86); }
#${HUD_ID} .skPip.cool i { letter-spacing: .6px; }
#${HUD_ID} .skRow { margin: 0 0 2px; }
#${HUD_ID} .skTop { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
#${HUD_ID} .skK { font-size: 9px; letter-spacing: 1.4px; opacity: .62; text-transform: uppercase; }
#${HUD_ID} .skV { font-size: 11px; font-weight: 800; }
#${HUD_ID} .skBar { height: 5px; border-radius: 3px; background: rgba(255,255,255,.13);
  overflow: hidden; margin-top: 3px; }
#${HUD_ID} .skBar > i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg,#39d353,#ffd400); }
#${HUD_ID} .skRow.act .skV { color: #ffd400; }
#${HUD_ID} .skRow.cool .skV { color: rgba(255,255,255,.78); }
#${HUD_ID} .skRow.cool .skBar > i { background: linear-gradient(90deg,rgba(255,255,255,.5),rgba(255,255,255,.9)); }
#${HUD_ID} .skSub { font-size: 9px; opacity: .55; margin-top: 4px; letter-spacing: .3px; }
#${HUD_ID} .skCap { font-size: 8px; opacity: .3; margin-top: 3px; letter-spacing: .6px; text-transform: uppercase; }
@media (orientation: landscape) and (max-height: 560px) {
  /* the clock panel ends at y 84 and the title strip at y 105 at 844x390 / 667x375 (measured),
     so the meter starts 7 px under them and stays clear of both */
  #${HUD_ID} { left: 50%; top: calc(112px + var(--safe-t)); transform: translateX(-50%);
    width: 168px; padding: 6px 9px; }
  #${HUD_ID} .skSub, #${HUD_ID} .skCap { display: none; }
}
`;

export type SkillPipState = 'pending' | 'live' | 'hit' | 'miss' | 'cool';

export interface SkillHudView {
  /** The move the open attempt is reading as (null = nothing on two wheels right now). */
  move: SkillManeuverKind | null;
  /** The move's display name: the move on two wheels now, else the last attempt's, else idle. */
  moveName: string;
  /** Nothing on two wheels and no attempt yet (the label goes grey). */
  idle: boolean;
  /** The two pips, attempt 1 then attempt 2. */
  pips: SkillPipState[];
  /** Each pip's own move label once it is banked (e.g. 'WHEELIE'). */
  pipLabels: string[];
  hits: number;
  attemptsUsed: number;
  attemptsLeft: number;
  /** In a two-wheel state right now. */
  live: boolean;
  /** An attempt is OPEN (on two wheels OR down and settling toward the close) — its pip is LIVE. */
  inProgress: boolean;
  /** The open attempt's number (1 or 2; 0 when none) — which pip carries the LIVE / IN PROGRESS. */
  liveAttempt: number;
  /** The attempt in progress. */
  liveDur: number;
  /** Wheelie: the live peak angle (deg). Donut: rotations. */
  livePeak: number;
  /** The live balance bar 0..1 (the move's own 1.0 mark). */
  liveFrac: number;
  /** The live hold against the minimum that makes it an attempt (0..1). */
  qualFrac: number;
  /** Both attempts are gone: SECTION OVER. */
  sectionOver: boolean;
  /**
   * THE ROLL-OUT BEAT: the section is over and the truck is being allowed to roll out and come
   * to rest before the judges' card appears — SECTION OVER is on screen, the card is not.
   */
  rollOut: boolean;
  /**
   * THE COMPLETION HOLD: the trick is over and the truck is settling toward the judging — the
   * attempt is still OPEN, it has NOT been judged yet (nothing goes green until it closes).
   */
  completing: boolean;
  /** Seconds of settling still owed before the attempt closes (0 when not completing). */
  holdLeft: number;
  /** How far through the completion hold (0 at the landing, 1 = judged). */
  holdFrac: number;
  /** THE SETTLE WINDOW: a judged attempt closed and the truck is settling (GET SET). */
  cooling: boolean;
  /** Seconds of clean settling still owed (0 when armed). */
  coolLeft: number;
  /** How far through the settle window (0 at the close, 1 = armed again) — the bar. */
  coolFrac: number;
  /** Seconds left on the safety cap (small print only). */
  capLeft: number;
  /** Footer line. */
  sub: string;
}

/** Build the skills meter (once). Safe to call before the HUD is ever shown. */
export function mountSkillHud(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  let host = document.getElementById(HUD_ID);
  if (!host) {
    if (!document.getElementById(HUD_CSS_ID)) {
      const st = document.createElement('style');
      st.id = HUD_CSS_ID;
      st.textContent = HUD_CSS;
      document.head.appendChild(st);
    }
    host = document.createElement('div');
    host.id = HUD_ID;
    host.setAttribute('aria-hidden', 'true');
    host.innerHTML = `
      <div class="skHead"><span>2-Wheel Skills</span><span id="skHeadR"></span></div>
      <div class="skMan"><span class="skKind idle" id="skKind">TWO-WHEELER</span><span class="skOver" id="skOver" style="display:none"></span></div>
      <div class="skPips">
        <span class="skPip" id="skPip1"><b>1</b><i id="skPip1s">—</i></span>
        <span class="skPip" id="skPip2"><b>2</b><i id="skPip2s">—</i></span>
      </div>
      <div class="skRow" id="skRowLive">
        <div class="skTop"><span class="skK" id="skLiveK">Balance</span><span class="skV" id="skLiveV">0° · 0.00 s</span></div>
        <div class="skBar"><i id="skLiveB"></i></div>
      </div>
      <div class="skSub" id="skSub">attempt 1 of 2 — get it up on two wheels</div>
      <div class="skCap" id="skCap">safety cap 1:00</div>`;
    document.body.appendChild(host);
  }
  return host;
}

let hudLast: Record<string, string> = {};

/** Show / hide the skills meter (the caller turns it on only while a skills run is on). */
export function showSkillHud(on: boolean): void {
  const host = document.getElementById(HUD_ID);
  if (!host) { if (on) mountSkillHud(); else return; }
  host.classList.toggle('on', !!on);
  if (!on) hudLast = {};
}

/** Write the live meters. Only what changed is written (this runs at the HUD rate). */
export function setSkillHud(v: SkillHudView): void {
  const host = document.getElementById(HUD_ID);
  if (!host || !host.classList.contains('on')) return;
  const put = (id: string, text: string) => {
    if (hudLast[id] === text) return;
    hudLast[id] = text;
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const bar = (id: string, frac: number) => {
    const key = id + ':w';
    const pct = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}`;
    if (hudLast[key] === pct) return;
    hudLast[key] = pct;
    const el = document.getElementById(id);
    if (el) el.style.width = pct + '%';
  };
  const cls = (id: string, name: string, on: boolean) => {
    const key = `${id}:${name}`;
    if (hudLast[key] === String(on)) return;
    hudLast[key] = String(on);
    const el = document.getElementById(id);
    if (el) el.classList.toggle(name, on);
  };

  put('skKind', v.moveName.toUpperCase());
  cls('skKind', 'idle', !!v.idle);
  for (let i = 0; i < 2; i++) {
    const state = v.pips[i] || 'pending';
    const id = `skPip${i + 1}`;
    cls(id, 'live', state === 'live');
    cls(id, 'hit', state === 'hit');
    cls(id, 'miss', state === 'miss');
    cls(id, 'cool', state === 'cool');
    const label = v.pipLabels[i];
    put(`${id}s`, state === 'hit' ? (label || 'HIT') : state === 'miss' ? 'MISS'
      : state === 'live' ? 'IN PROGRESS' : state === 'cool' ? 'GET SET' : '—');
  }
  if (v.cooling) {
    // GET SET: the settle window after the last judged attempt — nothing counts until it is done
    put('skLiveK', 'Settle');
    put('skLiveV', `${Math.max(0, v.coolLeft).toFixed(1)} s`);
    bar('skLiveB', v.coolFrac);
    cls('skRowLive', 'act', false);
    cls('skRowLive', 'cool', true);
  } else {
    // the live row names what is being measured: balance up on the rears, the rotation of a donut,
    // the nose of an endo, the lean of a bicycle
    put('skLiveK', v.move === 'donut' ? 'Rotation' : v.move === 'nose' ? 'Nose'
      : v.move === 'bicycle' ? 'Lean' : 'Balance');
    put('skLiveV', v.move === 'donut'
      ? `${v.livePeak.toFixed(1)} rot`
      : `${Math.abs(v.livePeak).toFixed(0)}° · ${v.liveDur.toFixed(2)} s`);
    bar('skLiveB', v.liveFrac);
    cls('skRowLive', 'act', v.live);
    cls('skRowLive', 'cool', false);
  }
  const over = document.getElementById('skOver');
  if (over && hudLast.over !== String(v.sectionOver)) {
    hudLast.over = String(v.sectionOver);
    over.style.display = v.sectionOver ? '' : 'none';
    over.textContent = v.sectionOver ? 'SECTION OVER' : '';
  }
  put('skSub', v.sub);
  put('skCap', `safety cap ${Math.floor(Math.max(0, v.capLeft) / 60)}:${String(Math.floor(Math.max(0, v.capLeft) % 60)).padStart(2, '0')}`);
}

/** Everything the HUD needs from a tracker, in one call. */
export function skillHudView(tr: SkillTracker): SkillHudView {
  const s = tr.snapshot();
  const B = SKILL_BARS;
  const pips: SkillPipState[] = ['pending', 'pending'];
  const pipLabels: string[] = ['', ''];
  for (const a of s.attempts) {
    const i = Math.min(1, Math.max(0, a.n - 1));
    pips[i] = a.landed ? 'hit' : 'miss';
    pipLabels[i] = (SKILL_MANEUVERS.find((m) => m.kind === a.kind)?.short || String(a.kind).toUpperCase());
  }
  // WHICH PIP IS LIVE: the OPEN attempt's own number — an attempt that is registered has already
  // burned its number (attemptsUsed), so `attemptsUsed` is the NEXT free pip, not this one. While
  // the attempt is open its pip reads IN PROGRESS; it only turns green HIT when the attempt CLOSES
  // (a banked attempt is the only thing that can colour a pip green), and only the pip of the
  // attempt that closed.
  const cooling = s.cooling && s.attemptsUsed < SKILL_ATTEMPTS;
  const livePip = s.live ? Math.min(1, Math.max(0, (s.liveAttempt || s.attemptsUsed + 1) - 1)) : -1;
  if (livePip >= 0) pips[livePip] = 'live';
  // THE SETTLE WINDOW: the next attempt's pip reads GET SET until the truck has settled — the
  // attempt machine cannot open while it does, so the pip must not read LIVE either.
  if (cooling) pips[Math.min(1, Math.max(0, s.attemptsUsed))] = 'cool';
  // the move being performed RIGHT NOW is the state on this step; between steps it is the move the
  // open attempt has built up (so the label does not flicker on a single frame)
  const move: SkillManeuverKind | null = s.stateNow ?? s.liveKind;
  const kind = move ?? s.liveKind ?? 'wheelie';
  const floor = B.attPeakFloor[kind];
  const peakNow = kind === 'donut' ? s.liveRot : Math.abs(s.livePeak || s.maxPitchDeg);
  const liveFrac = s.live ? clamp01((peakNow - floor) / Math.max(1e-6, B.attPeak[kind] - floor)) : 0;
  const minAt = gateOf(kind);
  const held = kind === 'donut' ? s.liveRot : s.liveDur;
  const qualFrac = s.live ? clamp01(held / minAt) : 0;
  // THE COMPLETION HOLD: a real attempt is open and the truck is down, settling toward the close —
  // still not judged (the pip stays IN PROGRESS), so the footer counts the hold down instead.
  const completing = s.completing && !cooling && !s.sectionOver;
  const sub = s.sectionOver
    ? (s.rollOut ? 'SECTION OVER — roll it out, the card is next' : 'SECTION OVER — judges scoring')
    : cooling
      ? 'get set — all four down before the next counts'
      : completing
        ? `down — stay on all four ${Math.max(0, s.holdLeft).toFixed(1)} s to bank it`
        : s.live
          ? (s.liveRegistered ? `${maneuverName(kind).toLowerCase()} live — finish it and settle to bank it` : `${maneuverName(kind).toLowerCase()} under way — hold it`)
          : s.attemptsLeft > 0
            ? `attempt ${s.attemptsUsed + 1} of 2 — ${s.attemptsUsed === 0 ? 'wheelie, nose wheelie, bicycle or donut' : 'go again, any move'}`
            : 'SECTION OVER';
  const lastMove = s.attempts.length ? s.attempts[s.attempts.length - 1].kind : null;
  const nameMove = move ?? lastMove;
  return {
    move,
    moveName: nameMove ? maneuverName(nameMove) : 'Two-wheeler',
    idle: !move && s.attempts.length === 0 && !s.live,
    pips,
    pipLabels,
    hits: s.hits,
    attemptsUsed: s.attemptsUsed,
    attemptsLeft: s.attemptsLeft,
    live: s.live || (s.inState && !cooling),
    inProgress: s.live,
    liveAttempt: s.liveAttempt,
    liveDur: s.liveDur,
    livePeak: s.livePeak,
    liveFrac,
    qualFrac,
    sectionOver: s.sectionOver,
    rollOut: s.rollOut,
    completing,
    holdLeft: completing ? s.holdLeft : 0,
    holdFrac: completing ? s.holdFrac : 0,
    cooling,
    coolLeft: s.cooldownRemaining,
    coolFrac: cooling ? clamp01(1 - s.cooldownRemaining / SK.SETTLE_TIME) : 0,
    capLeft: s.timeLeft,
    sub,
  };
}
