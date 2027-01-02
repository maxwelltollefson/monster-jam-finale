/**
 * damage.ts — mechanical wear and failure model.
 *
 * SEVEN subsystems. SIX of them carry a wear value 0..1 (0 = fresh, 1 = failed); the TIE ROD is
 * BINARY — intact or snapped, no wear amount at all (see below). Wear is NEVER random: it is
 * counted from physical events the truck actually did (a reverse slam, a limiter hit, a corner
 * stuffed into a ramp, a nose-down landing), each event adding a fixed, deterministic amount
 * scaled by the measured magnitude of that event. The same input sequence always produces the
 * same wear — that is what makes the probes reproducible.
 *
 *   ring    ring & pinion (rear axle / drivetrain)   repeated forward<->reverse slams, spin shock
 *   trans   transmission + clutch                    clutch-slipping launches, 1st-gear shock
 *   engine  engine                                   limiter hits, sustained over-rev / heat
 *   wheel   wheel / hub / unit bearing (per wheel)   stuffing one corner, landing hard on it.
 *                                                    The WORSE failure: the hub leaves the truck.
 *   pop     tyre (per wheel, LATCHED)                a hard hit on one corner, or a long
 *                                                    high-speed slide on that tyre. The wheel
 *                                                    STAYS ON — it just goes flat.
 *   tie     tie rod (front, per side)                 BINARY: intact or SNAPPED. One single
 *                                                    near-vertical nose-first drop from height
 *                                                    clears the bar or nothing happens at all —
 *                                                    no wear, no accumulation, no partial damage.
 *   rear    rear axle (housing / bearings)            tail-down landings, reversing into things
 *   front   front axle (housing / bearings)           hard NOSE-DOWN landings (the mirror of rear)
 *   link    4-link (locates the rear axle)            NOSE-FIRST landings on ONE front corner
 *                                                    with the body rolled / sliding sideways
 *
 * WHAT A FAILURE DOES (all of it through the physics levers src/truck.ts already has, so the
 * headless `__MJ.stepSim` path feels exactly like live play):
 *
 *   ring    rear axle free-wheels: the engine's torque ratio to the rear diff goes to 0, so the
 *           truck is front-wheel-drive only. It still drives, but thrust is limited by what the
 *           front tyres can put down, it cannot climb, and every gear whines.
 *   trans   the clutch slips: mClutchStrength drops to ~20 %, so the engine flares without the
 *           wheels following, and every shift takes ~4x as long (dead time in the middle of the
 *           run). At the far end of the range there is no drive at all.
 *   engine  it misfires: firing events are skipped (deterministic LCG, ~45 % of them at failure),
 *           torque falls ~30 %, the idle lurches, it backfires on lift-off and while running,
 *           and it will stall — the starter cranks it back after ~1.4 s.
 *   wheel   that hub collapses: the wheel's radius drops to ~0.15 (the corner of the truck drops
 *           onto the dirt), its grip and drive go to ~0, the visual wheel is thrown outboard and
 *           laid over, and the truck drags and pulls hard to that side. Harder to reach than a
 *           pop, easier than the old 22-landing bar: a brutal run can throw one.
 *   pop     that tyre goes FLAT and stays flat: one smoke puff at the hub, the rolling radius
 *           drops so the corner sits down, grip goes to ~0.15. The wheel stays attached. A pop
 *           is not a lost wheel — losing the wheel is the failure above, and it wins if both happen.
 *   tie     a rod is SNAPPED: the two front wheels FLOAT: each gets an independent wandering steer
 *           offset (±0.25 rad, slow random walk with occasional flops) and the driver's steering
 *           authority drops to 35 %. The truck darts left and right with the wheels. Binary — it
 *           either happens or it does not, and there is no worn-but-working middle.
 *   rear    the rear axle hops: the rear diff's left/right torque split oscillates (3.5 Hz) and the
 *           rear tyres lose 35 % of their grip, so the truck wobbles and steps out.
 *   front   the front axle hops: the front diff's left/right split oscillates and the front tyres
 *           lose grip, so the nose darts and washes out. Nose-down landings, not tail-down ones.
 *   link    the 4-link is bent: the rear axle is skewed (dog-track / crab look) and the truck takes
 *           on a PERMANENT pull to the side the link bent towards — it will not drive straight any
 *           more for the rest of the run. Bending it is not repairable mid-run (only `reset()`,
 *           i.e. run start, clears it).
 *
 * Cost: one `step()` per fixed physics step, O(1), no allocation (all state is fixed fields, the
 * snapshot is a reused struct owned by the caller).
 *
 * THE FIBREGLASS SHELL. `step()` also advances src/shellDamage.ts — the painted outer shell of
 * the imported hero body (roof, hood, fenders, doors, rear quarters as separate panels), which
 * cracks and tears panels off in a rollover. It is a SEPARATE state: none of the subsystems
 * above read it, it fails no bit and it drives no lever; it rides along in `state().shell` and
 * `hud().shell` so the readout sees it, and `reset()` repairs it with the rest of the truck
 * (except on the R-key respawn, where it stays as it is, like a bent 4-link). The garage's
 * REPAIR SHELL button calls `repairShell()` from src/shellDamage.ts directly.
 */

import { TRUCK } from './truck';
import { repairShell, shellStep, shellSummary } from './shellDamage';

/** localStorage key for the ON/OFF switch (a SETTING, not tuning — see src/tuningUi.ts). */
export const DAMAGE_KEY = 'mj-damage-v1';

/**
 * ONE place for every constant in the model. Measured with `tools/` probes / the headless suite
 * described in the block comments. RETUNED HARDER (player: "make it wayyyy harder to brake the
 * tierod ... overall make it harder to break the truck"): every subsystem now needs roughly 2-3x
 * the abuse it did before, and the per-event floors are raised so ordinary hard driving adds
 * nothing at all. Measured events-to-fail (same scenario suite before/after, see the block
 * comments per subsystem), BEFORE -> AFTER: ring 7 -> 19 reverse slams, trans 9 -> 22 launches,
 * engine 61 s -> 167 s of pinned throttle, wheel 10 -> 22 corner landings (then lowered again:
 * a brutal run can throw a wheel, see wheel.wearPerHit), rear axle 5 -> 14 -> ~28 tail-down
 * landings (tailWear halved again — it was failing too eagerly), 4-link 5 -> 15 bad one-corner
 * landings, tie rod 7 nose-first slams ->
 * BINARY: intact until one near-vertical drop over 10.6 m/s (and every big ramp jump in the
 * game measures under that, so nothing but a pile-driver breaks it).
 */
export const DAMAGE = {
  /** Stage boundaries. Below `worn` = healthy (no effect at all); `critical` = obviously hurt. */
  worn: 0.30,
  critical: 0.62,
  /** At or above this a subsystem has FAILED (the bit shows up in `failed()`). */
  failed: 1.0,

  // ---------------------------------------------------------------- ring & pinion ----
  // A "slam" is the drive torque reversing against the rolling direction: reverse selected while
  // the truck is still rolling forward (the R/S throw), or forward drive picked up while it is
  // still rolling backwards. Wear scales with how fast it was rolling and how hard the pedal was
  // down, so a 27 mph throw is far worse than a 9 mph one.
  ring: {
    slamSpeed: 5.5,       // m/s (12 mph) — below this a direction change is not a shock at all
    slamThrottle: 0.45,   // |forward| the slam needs behind it (a lift-off coast is not a slam)
    slamSpeedRef: 8.0,    // m/s — wear doubles by here (2x cap)
    slamWear: 0.055,      // per slam at the reference speed (8 m/s), full throttle => 19 slams at
                          // 18 mph (measured 0.0551/slam; was 0.1553 = 7 slams before the retune)
    spinArm: 1.7,         // slip ratio that arms a spin-shock (a hard launch spinning the tyres up)
    spinDrop: 0.30,       // ...and the slip ratio it must hook back down to
    spinWindow: 0.35,     // s the arming survives
    spinMinThr: 0.80,     // pedal the shock needs behind it (measured: half-throttle cornering on
                          // loose dirt already spins a tyre up, so a 0.5 gate wore the ring in clean laps)
    spinWear: 0.018,      // per spin shock at the peak slip (was 0.045)
    fxLo: 0.34,           // wear where the rear axle starts to go light
    powerCut: 0.22,       // fraction of crank torque a broken ring gear stops transmitting
  },

  // ---------------------------------------------------------------- transmission ----
  // Clutch heat: the pedal is down, the engine is at speed and the wheel speed says the clutch is
  // still slipping. A hard launch from rest (pedal stabbed while stationary in 1st) counts as an
  // event in its own right.
  trans: {
    launchThr: 0.92,      // pedal that counts as a launch stab (must be a real stab now)
    launchFromThr: 0.20,  // ...from below this
    launchSpeed: 2.2,     // m/s — from at or below this road speed
    launchWear: 0.040,    // per full-throttle launch => 22 launches + slip heat fail it
                          // (measured 0.0465 per launch; was 0.1165 = 9 launches before)
    slipRpm: 2000,        // engine rpm above what the road speed allows = the plates are slipping
    slipRate: 0.012,      // wear per second of that slip (a launch spends ~0.3 s there; was 0.030)
    preloadRate: 0.006,   // wear per second of the POWER-BRAKE hold (docs/CONVERTER-PRELOAD.md §5.4:
                          // one shipped launch is ~0.0107, so a 1.2 s hold ~= one launch, 10 s = 0.06)
    fxLo: 0.34,
    clutchFloor: 0.20,    // mClutchStrength multiplier at failure (55 -> 11 N·m per rad/s)
    shiftMax: 4.0,        // gear-switch / clutch-release dead time multiplier at failure
  },

  // ---------------------------------------------------------------- engine ----
  // Over-rev: every limiter hit (the fuel cut that bounces the rpm off 7600) adds wear, and
  // sitting above 7000 rpm at full throttle adds heat as well.
  engine: {
    hitWear: 0.0011,      // per limiter hit  => 7 hits + 1 s of over-rev per 2 s of pinned throttle
                          // in the air = 0.0060/s, so 167 s of it fails the engine (measured; was
                          // 0.0166/s = 61 s before the retune)
                          // RECALIBRATED for the lighter crank (ENGINE_INERTIA 0.90 -> 0.50, see
                          // docs/ENGINE-RESPONSE-RESEARCH.md): the limiter's recovery half is a
                          // TORQUE/J rise, so a 0.50 kg m^2 crank bounces faster — measured 4.7 ->
                          // 5.9 cuts/s in neutral (10 s pinned, same probe both sides), i.e. 1.26x
                          // the hits per second of limiter abuse. The cut itself (0.10 s) and its
                          // amplitude (1,090 rpm, ENGINE_OVERRUN 1.25/s + damping 0.35/s, both
                          // RATES) do not move, so the over-rev half of the wear is unchanged and
                          // only the per-hit term has to carry the ratio: 0.0014 / 1.26 = 0.00111 ->
                          // 0.0011. MEASURED wear per second of pinned throttle at the limiter,
                          // 10 s in neutral, damage on: 0.00779/s before (0.0014 @ 0.90) ->
                          // 0.00768/s after (0.0011 @ 0.50) = -1.4 %; the doc's estimate of 0.0010
                          // assumed a 1.37x bounce ratio and would land 10 % low. Left at 0.0014
                          // the same second would cost +20 % (measured 0.00934/s).
    revRpm: 7000,         // sustained over-rev starts here (the SAME 0.92 of the redline it was:
                          // 6450 of 7000 before the engine went to a 7600 rpm limiter, 0.921 x
                          // 7600 = 7000 — so the wear model did not move, only the rpm it names)
    loadThr: 0.90,        // ...at this pedal (only a genuinely pinned throttle cooks it)
    overrevRate: 0.0022,  // wear per second of sustained over-rev (was 0.0043)
    preloadRate: 0.002,   // wear per second of the POWER-BRAKE hold (docs/CONVERTER-PRELOAD.md §5.4)
    fxLo: 0.34,           // wear where the misfire starts
    powerCut: 0.22,       // fraction of mMaxTorque lost at failure (0.78 left)
    skipMax: 0.30,        // fraction of firing events skipped at failure (72 % of those fire weakly,
                          // so average power = 0.78 x (0.70 + 0.30 x 0.06) = 55 % of stock)
    idleDip: 320,         // rpm a skipped event takes off the crank (rougher idle)
    stallRate: 0.30,      // per second of idle at failure
    stallMin: 1.35,       // s the starter cranks before the engine catches
    backfireFrom: 0.70,   // engine ramp at which a lift-off backfires (loud pop cluster)
    bangFrom: 0.45,       // engine ramp at which it bangs on its own while running
    bangRate: 0.55,       // chance per second of that random bang at failure
  },

  // ---------------------------------------------------------------- wheel / hub ----
  // One corner taking the load on its own: the shaft speed at the bottom of the travel is the
  // impulse that corner actually saw. Landing hard on a corner and stuffing it into a ramp face
  // are the same physical event (a vertical spike on one wheel) — the classification only decides
  // which counter it lands in.
  wheel: {
    compSpeed: 2.6,       // m/s of shock shaft speed that starts counting (compression)
    refSpeed: 4.0,        // m/s of shaft speed = one "full" hit (it SATURATES: see dropRef)
    shockDead: 0.95,      // shockMag under this is ordinary rut/bank driving, not a hit: measured
                          // 77 corner "hits" in 30 s of moderate driving at 0.45, 45 at 0.62, 19 at 0.75
    shockGain: 0.8,       // how much of the (de- deadbanded) shaft spike counts
    minMag: 0.20,         // below this a touchdown counts for nothing at all
    // Jolt's damper velocity clamps at 6 m/s, so once a corner bottoms out a 2 m drop and a 4 m
    // drop both read 5.9 m/s (measured). The DROP SPEED is what tells a kerb from a car-crushing
    // hit: it is the most negative body vy in the last `vyWindow` s before the corner loads.
    dropFloor: 3.2,       // m/s — 0.5 m of free fall; a kerb-hop or a rut is below this
    dropRef: 6.5,         // m/s — ~2.2 m drop = one "full" hit (3 m reads 0.8, 4 m 0.98)
    vyWindow: 0.22,       // s the touchdown speed stays armed
    wearPerHit: 0.16,     // per full-magnitude hit. Was 0.05 = 22 hard landings on one corner,
                          // which is why a wheel never came off in a real run. 0.16 is ~7 of
                          // those same landings (22 * 0.05/0.16). A kerb stays under dropFloor.
    nastyDrop: 9.4,       // m/s of drop speed (~4.5 m) that counts as ONE nasty corner landing
    nastyRoll: 0.22,      // |sin roll| the truck must be carrying (~13 deg) — a flat landing is not nasty
    nastyMul: 4.2,        // that one bottomed, rolled, solo landing can finish the hub by itself
    maxMag: 2.0,          // cap on one hit's magnitude
    bottomZone: 0.10,     // m above suspMin that counts as bottomed
    bottomBonus: 1.35,    // a fully bottomed hit is this much worse than a half-travel one
    loadFloor: 0.55,      // contact blend the corner must carry to count
    deepLen: 0.45,        // m of suspension travel under which a corner counts as "carrying" the truck
    cooldown: 0.22,       // s between counted hits on one corner
    shareSolo: 1.30,      // share of the hit when ONE corner carries the truck (the ramp-face stuff)
    share2: 0.34,         // share of the hit when two corners carry it (measured: a 3 m drop at
                          // 30 deg roll puts 0.13 on each loaded corner, 0.045 on the other two)
    share4: 0.20,         // share of the hit when the whole truck lands flat on all four (measured:
                          // 4 easy 1.5 m jumps on flat dirt = 0.09 per wheel, not 0.31)
    latSlipRate: 0.012,   // wear per second of a loaded corner being dragged sideways (was 0.02)
    latSlipMin: 0.55,     // slip ratio
    latSpeed: 3.0,        // m/s of body lateral speed for the drag above (25 mph cornering is not a drag)
    fxLo: 0.34,
    collapseRadius: 0.15, // radius multiplier of a fallen wheel (0.838 -> 0.13 m)
    collapseTravel: 0.40, // suspension travel multiplier of the collapsed corner (0.62 -> 0.25 m):
                          // with the hub this short the chassis corner sits ~0.7 m lower than the
                          // other three and the truck visibly leans onto the dirt there
    lostGrip: 0.12,       // grip multiplier of a fallen wheel
    dragK: 1800,          // N per m/s of corner slip (bare hub dragging in the dirt)
    dragCap: 9000,        // N cap on that drag force
  },

  // ---------------------------------------------------------------- tyre pop ----
  // SEPARATE from the hub coming off. A hard hit on ONE corner (the corner actually carrying
  // the truck — a flat four-wheel landing does not pop every tyre) or a long high-speed
  // sideways slide on one tyre latches it FLAT for the rest of the run. The wheel stays on.
  // Losing the hub is the worse failure and replaces the flat if the wear later crosses 1.
  pop: {
    hitDrop: 0.92,        // dropMag: ~4.3 m free fall on one corner. A 2 m jump is ~0.47 and does not pop.
    maxCarrying: 2,       // corners carrying the truck: 3-4 = a flat landing, no pop
    slideSpeed: 18,       // m/s (~40 mph). A slow donut does not qualify.
    slideLat: 7.5,        // m/s of sideways speed — a real drift, not a turn
    slideSlip: 0.70,      // slip ratio on the tyre that is actually sliding
    slideRate: 0.05,      // per second of that slide => ~20 s pops the one tyre
    flatRadius: 0.70,     // rolling radius only. The mesh stays full size; this drops the hub ~a foot
    flatTravel: 0.80,     // cap droop so the suspension does not swallow the whole drop
    grip: 0.15,           // almost no traction; the wheel still rolls
  },

  // ---------------------------------------------------------------- tie rod ----
  // BINARY (player: "either it's broken or not for the tierod ... it should not have a damage
  // amount"): there is NO wear value and NO accumulation. A rod is intact until ONE single impact
  // clears the bar below, and then it is SNAPPED for the rest of the run.
  //
  // The bar is a single pair of thresholds that BOTH have to be met on the same impact:
  //     snapNose  the truck had to be coming down almost straight on the front (67 deg nose-down)
  //     snapDrop  ...AND fast: 10.8 m/s of vertical closing speed = a free fall of 5.9 m
  // Both are read over the impact window (`window` s for the attitude, `wheel.vyWindow` s for the
  // closing speed) because a nose-down landing pitches back up within a frame or two of the
  // corner hitting, and a near-vertical one has upY < 0.5 so the model's own `driving` gate is
  // shut on the step the nose actually arrives.
  //
  // Why those numbers, MEASURED on Allegiant (__MJ.place + stepSim, full throttle, no assist):
  //   * biggest normal ramp jump (spawn, full throttle, over the centre mound, 1.73 s of air,
  //     34 mph, apex 7.5 m body height): lands at 80 deg nose-down, closing at 9.68 m/s. The
  //     attitude reaches 1.00 (-sin) in the air and 9.68 m/s is 4.8 m of free fall, so the
  //     ATTITUDE cannot be the discriminator — every big jump in this game goes over onto its
  //     nose. The drop does: 10.6 m/s is 18 % more drop energy than the worst jump measured
  //     (9.74) and needs the front wheels ~5.9 m up. Every line tried: 9.74 / 9.72 / 9.64 / 9.62 /
  //     9.15 / 9.10 / 8.49 m/s -> every one of them leaves the rod intact (11 % of headroom on the
  //     worst one). The attitude gate is corroboration: it keeps a big FLAT drop (14 m, upright ->
  //     15.1 m/s) and a shallow one (60 deg, 14 m -> 14.6 m/s) from counting at all.
  //   * a nose-first drop that clears it: body origin 9 m up, 72 deg nose-down -> 11.12 m/s,
  //     10 m -> 11.96, 12 m -> 13.41 (measured) -> SNAPPED on the first landing.
  tie: {
    snapNose: 0.92,       // -sin(pitch) required: 67 deg nose-down = almost straight on the front
    snapDrop: 10.8,       // m/s of vertical closing speed required (5.9 m of free fall)
    window: 0.26,         // s the nose-down attitude stays armed for the impact
    authorityMin: 0.35,   // steering authority left once a rod is snapped
    wanderMax: 0.25,      // rad of wander amplitude (±14 deg)
    wanderRate: 1.9,      // rad/s the slow random walk can move a wheel
    flopEvery: 0.55,      // s between the chance of a flop (a fast swing to the other side)
  },

  // ---------------------------------------------------------------- 4-link (rear) ----
  // The four link bars locate the rear axle. They take the twist when the truck comes down
  // NOSE-FIRST on ONE front corner while it is rolled and/or sliding sideways: the front corner
  // eats the vertical hit, the rear axle has to fight the twist through the links. A flat
  // four-wheel landing, a two-wheel landing, a tail-down landing and any clean jump add nothing.
  //     nose  = smoothstep(-sin(pitch), noseDrop 0.12 -> noseDropRef 0.35)     (coming down nose-first)
  //     side  = max(smoothstep(|sin roll|, rollMin -> rollRef), smoothstep(|latMps|, latMin -> latRef))
  //     hard  = smoothstep(hit magnitude, magFloor -> magRef)
  //     asym  = 1.0 when ONE corner carries the truck, 0.5 when two do (maxLoaded 2)
  //     wear += link.wear * nose * side * hard * asym
  // Measured (5.5 m drop, 38 deg nose-down, 20 deg roll, one front corner): 0.0677 per landing,
  // so 15 of those bend the link (was 0.2299 = 5 before the retune); 4 flat 1.5 m landings, 6 s of
  // full-throttle slalom and a normal jump lap -> 0.000.
  // FAILED = the truck pulls to the side the link bent towards, for the rest of the run:
  //   linkSide +1 = pulls LEFT (a LEFT front corner landing), -1 = pulls RIGHT.
  // Two levers, both applied every step by src/truck.ts:
  //   linkSteer  the rear axle is skewed (both rear wheels steered): the dog-track / crab look.
  //              A rear-only steer of +a yaws the truck RIGHT (r = -a*v/L), so a LEFT pull writes
  //              a NEGATIVE rear steer — the axle visibly toed the other way while the truck
  //              turns into the bend.
  //   linkYaw    a constant yaw torque about the body's up axis, scaled by forward speed in
  //              truck.ts, so the pull is speed-independent-ish and never spins it on the spot.
  //              +Y torque yaws RIGHT (nose toward +X), so a LEFT pull writes a NEGATIVE torque.
  link: {
    noseDrop: 0.12,       // -sin(pitch): must be coming down nose-first
    noseDropRef: 0.35,    // ...this steep counts as a full nose-first landing
    rollMin: 0.13,        // |sin(roll)| where the landing counts as rolled (~7.5 deg)
    rollRef: 0.30,        // ...this much roll counts as full (~17 deg)
    latMin: 2.0,          // m/s of body lateral speed that counts as sideways
    latRef: 4.0,          // ...this much counts as full
    maxLoaded: 2,         // corners carrying the truck: 1 = alone (full), 2 = shared, 3-4 = nothing
    magFloor: 0.32,       // hit magnitude where wear starts (drop speed ~6 m/s, 1.9 m)
    magRef: 0.90,         // ...and the magnitude that counts as full (drop speed ~8.4 m/s, 3.6 m)
    wear: 0.19,           // per bad landing at full magnitude (was 0.28)
    fxLo: 0.34,           // wear where the truck starts to pull
    pullSteer: 0.175,     // rad the rear axle is skewed at failure (10 deg — was 0.055 / 3.2 deg,
                          // too small to read). 8-12 deg is the band where the housing is
                          // obviously shifted. Sign is unchanged: the side that landed is the
                          // side the truck pulls toward (see updateEffects).
    pullYaw: 3200,        // N·m of constant yaw torque at failure (see truck.ts: speed-scaled)
    yawRefSpeed: 9.0,     // m/s of forward speed at which that torque is fully applied
  },

  // ---------------------------------------------------------------- rear axle ----
  // Tail-down landings (rear corners bottoming) and reversing into something solid.
  rear: {
    tailUp: 0.30,         // +sin(pitch) that counts as tail-down (~17 deg). 0.12 was 7 deg, so a
                          // nearly level landing — and the pitch-back of a nose hit — counted.
    tailWear: 0.019,      // per tail-down rear hit at full magnitude. Half of 0.0375: a session of
                          // real tail-down landings can still fail it, one or two jumps cannot.
    revDecel: 18.0,       // m/s² of deceleration while reversing that counts as a shock
    revDecelRef: 28.0,    // the value that counts as a full hit
    revWear: 0.025,       // per reverse shock (was 0.05, and 0.10 before that) — scaled with tailWear
    fxLo: 0.34,
    hopHz: 3.5,           // Hz the broken rear diff's torque split oscillates at
    hopSplit: 0.30,       // ± left/right split at failure (0.5 -> 0.20..0.80)
    gripLoss: 0.35,       // fraction of rear grip lost at failure
  },

  // ---------------------------------------------------------------- front axle ----
  // The mirror of the rear axle: hard NOSE-DOWN landings on the front corners, not tail-down
  // ones and not a kerb. `noseWear` is per front corner that actually takes the hit, so a
  // two-wheel nose landing adds it twice. Sized so a session of hard jumps can fail it and one
  // curb (or one landing) cannot — the same hit gate as the wheels (dropFloor, minMag).
  front: {
    noseDown: 0.12,       // -sin(pitch), or the nose-down peak over tie.window, that counts (7 deg)
    noseWear: 0.055,      // per nose-down front hit at full magnitude => ~9 two-wheel landings
    fxLo: 0.34,
    hopHz: 4.0,           // Hz the broken front diff's torque split oscillates at (not the rear's 3.5)
    hopSplit: 0.28,       // ± left/right split at failure
    gripLoss: 0.35,       // fraction of front grip lost at failure
  },

  /** Bit per subsystem in `failed()`. `pop` is per wheel; failedNames() reports one 'pop'. */
  bits: { ring: 1, trans: 2, engine: 4, rear: 8, tieFL: 16, tieFR: 32, wheel: [64, 128, 256, 512], link: 1024, front: 2048, pop: [4096, 8192, 16384, 32768] },
} as const;

// --------------------------------------------------------------------------- types ----

/**
 * The levers the truck reads every step. `src/damage.ts` writes them, `src/truck.ts` applies
 * them — that is the whole interface between the model and the physics.
 */
export interface TruckDamageHooks {
  /** 0..1 multiplier on the engine's max torque (1 = stock). */
  power: number;
  /** 0..1 per-step fuel gate: 0 = this firing event is skipped. */
  misfireGate: number;
  /** rpm to take off the crank on a skipped event (rough idle). */
  rpmDip: number;
  /** Engine stalled: no fuel and the crank is held down until `stallMin` elapses. */
  stalled: boolean;
  /** rad added to each wheel's steer angle (0 = stock). Tie-rod wander. */
  steerOffset: number[];
  /** 0..1 multiplier on the driver's steering command. */
  steerAuthority: number;
  /** 0..1 multiplier on the clutch's torque capacity. */
  clutchScale: number;
  /** Multiplier on the gear-switch / clutch-release dead time (1 = stock). */
  shiftScale: number;
  /** How much of the engine torque goes to the REAR axle (0.5 = stock 50/50). */
  rearTorqueRatio: number;
  /** Rear diff left/right split (0.5 = stock). */
  rearSplit: number;
  /** Front diff left/right split (0.5 = stock). A failed front axle hops this. */
  frontSplit: number;
  /** Per-wheel radius multiplier (1 = stock). A fallen wheel shrinks. A flat does NOT:
   *  the mesh stays full size and the hub drops (flatRadius) so the carcass folds under the rim. */
  radiusScale: number[];
  /** Per-wheel friction multiplier (1 = stock). */
  gripScale: number[];
  /** Per-wheel suspension travel multiplier (1 = stock): a collapsed corner cannot reach down. */
  travelScale: number[];
  /** Per-wheel drag in the dirt (0 = a rolling tyre, 1 = a bare hub ploughing): 0..1. */
  drag: number[];
  /** True once a wheel's visual must be thrown outboard and stopped spinning. */
  wheelLost: boolean[];
  /** True while this tyre is popped and the wheel is still on. The mesh is not scaled down. */
  tireFlat: boolean[];
  /** rad added to BOTH rear wheels' steer angle: a bent 4-link's axle skew (0 = stock). */
  linkSteer: number;
  /** N·m of constant yaw torque about the body's up axis: the pull a bent 4-link leaves (0 = none). */
  linkYaw: number;
  /**
   * 1 on the step a tyre pops. truck.ts emits one smoke puff at that hub and clears it.
   * Not a physics lever — a one-shot the dust pool consumes.
   */
  popBurst: number[];
  // ---- audio / HUD only (never read by the physics) ----
  /** 0..1 gear whine / grind level (ring & pinion, transmission). */
  grind: number;
  /** 0..1 misfire level for the audio. */
  sputter: number;
  /** Backfire pops to fire on the audio this step (consumed once by the caller). */
  backfire: number;
}

/** The per-step snapshot the model reads. One instance, reused — never allocated per step. */
export interface DamageInput {
  dt: number;
  throttle: number;
  right: number;
  rpm: number;
  gear: number;
  fwdMps: number;
  latMps: number;
  speedMps: number;
  vy: number;
  /** sin(pitch): + = nose up, - = nose down. */
  fwdY: number;
  /** up-axis y: 1 upright, -1 on the roof. */
  upY: number;
  /** sin(roll): the body's right axis y (+ = the right side is high, i.e. rolled to the left). */
  rollSin: number;
  /** rad/s of yaw about the body's up axis (+ = the nose swinging right). */
  yawRate: number;
  /**
   * True while the A/D hold-to-engage quick turn owns the steer mode. Still filled by main.ts;
   * the model no longer reads it (the tie rods are binary now — a steer-mode change cannot wear
   * or snap them, only a near-vertical nose-first drop can).
   */
  quickTurn: boolean;
  limiterCut: boolean;
  /** 0 = FWD, 1 = 4WS, 2 = CRAB. Filled by truck.ts; not read by the model any more. */
  steerMode: number;
  /** Raw suspension travel per wheel, m. */
  suspLen: number[];
  /** Filtered shock shaft speed per wheel, m/s (+ = compressing). */
  shaftVel: number[];
  /** Contact blend per wheel, 0..1. */
  loaded: number[];
  /** Tyre slip ratio per wheel: (omega*R - v) / max(3, |v|). */
  slip: number[];
  /** Actual steer angle per wheel, rad. */
  steer: number[];
  /** Clutch engagement, 0..1 (Jolt's GetClutchFriction; 0 = released for a shift). */
  clutch: number;
  /**
   * True while the POWER-BRAKE holds the truck (truck.ts: both pedals, forward gear, stationary,
   * 36000 N·m/wheel — docs/CONVERTER-PRELOAD.md). The pump is absorbing the engine's whole
   * 1600 N·m at 3400 rpm = 570 kW into ~12 L of fluid, so the box and the engine both take wear.
   */
  preloadHold: boolean;
}

export function newDamageInput(): DamageInput {
  return {
    dt: 1 / 120, throttle: 0, right: 0, rpm: 0, gear: 1,
    fwdMps: 0, latMps: 0, speedMps: 0, vy: 0, fwdY: 0, upY: 1, rollSin: 0, yawRate: 0, quickTurn: false,
    limiterCut: false, steerMode: 0,
    suspLen: [0, 0, 0, 0], shaftVel: [0, 0, 0, 0], loaded: [0, 0, 0, 0],
    slip: [0, 0, 0, 0], steer: [0, 0, 0, 0], clutch: 1, preloadHold: false,
  };
}

export interface DamageState {
  enabled: boolean;
  /** 1 = failed (see DAMAGE.bits). */
  failed: number;
  /** Wear per subsystem. `tie` is BINARY: 1 = SNAPPED, 0 = intact. */
  wear: { ring: number; trans: number; engine: number; rear: number; front: number; wheel: number[]; tie: number[]; link: number; pop: number[] };
  stage: { ring: string; trans: string; engine: string; rear: string; front: string; wheel: string[]; tie: string[]; link: string };
  /** The tie rods' binary state: [left, right], true = SNAPPED. */
  tieBroken: boolean[];
  /** 4-link bend direction: +1 = pulls LEFT, -1 = pulls RIGHT, 0 = not bent yet. */
  linkSide: number;
  /** Per-wheel tyre pop: 1 = flat for the rest of the run, 0 = up. */
  tirePopped: boolean[];
  worst: number;
  events: Record<string, number>;
  effects: {
    power: number; steerAuthority: number; clutchScale: number; shiftScale: number;
    rearTorqueRatio: number; rearSplit: number; frontSplit: number; radiusScale: number[]; gripScale: number[];
    travelScale: number[]; drag: number[]; linkSteer: number; linkYaw: number;
    grind: number; sputter: number;
  };
  /**
   * The FIBREGLASS SHELL (src/shellDamage.ts) — a separate model with its own state that rides
   * along here (per-panel stage, wear and debris count) so the HUD, the damage summary and the
   * career's repair rules can see it in one place. Nothing mechanical reads it and it drives no
   * physics lever: the shell is the painted glass.
   */
  shell?: ReturnType<typeof shellSummary>;
}

// --------------------------------------------------------------------------- helpers ----

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** Smooth 0..1 ramp between `lo` and `hi` (0 at or below lo, 1 at or above hi). */
function ramp(x: number, lo: number, hi: number): number {
  if (!(hi > lo)) return x >= hi ? 1 : 0;
  const t = clamp01((x - lo) / (hi - lo));
  return t * t * (3 - 2 * t);
}

/**
 * The names of the subsystems a `failed()` bitmask says have FAILED, in the shape the career mode
 * reports them (`career.reportDamage()` normalises `tieFL` -> `tie`, `wheelFR` -> `wheel`, …).
 * One mask in, a plain string list out: `lead`/`trail` callers diff two masks
 * (`after & ~before`) to report only what broke DURING a competition.
 */
export function failedSubsystems(mask: number): string[] {
  const B = DAMAGE.bits;
  const m = Number(mask) || 0;
  const out: string[] = [];
  if (m & B.engine) out.push('engine');
  if (m & B.trans) out.push('trans');
  if (m & B.ring) out.push('ring');
  if (m & B.rear) out.push('rear');
  if (m & B.front) out.push('front');
  if (m & B.link) out.push('link');
  if (m & B.tieFL) out.push('tieFL');
  if (m & B.tieFR) out.push('tieFR');
  if (m & B.wheel[0]) out.push('wheelFL');
  if (m & B.wheel[1]) out.push('wheelFR');
  if (m & B.wheel[2]) out.push('wheelBL');
  if (m & B.wheel[3]) out.push('wheelBR');
  // one name however many tyres are flat — career counts each string as its own subsystem,
  // and a pop is not a lost wheel (normaliseSubsystem treats a 'wheel*' name as one)
  if ((m & B.pop[0]) || (m & B.pop[1]) || (m & B.pop[2]) || (m & B.pop[3])) out.push('pop');
  return out;
}

/** Stage name from a wear value. */
export function stageOf(w: number): 'healthy' | 'worn' | 'critical' | 'failed' {
  if (w >= DAMAGE.failed) return 'failed';
  if (w >= DAMAGE.critical) return 'critical';
  if (w >= DAMAGE.worn) return 'worn';
  return 'healthy';
}

// --------------------------------------------------------------------------- model ----

export class DamageModel {
  /** The ON/OFF switch (SETTINGS → `mj-damage-v1`, default ON). */
  enabled = true;

  /** The levers src/truck.ts reads every step. Mutated in place, never re-created. */
  readonly effects: TruckDamageHooks = {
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

  /** Wear per subsystem, 0..1. */
  private wRing = 0;
  private wTrans = 0;
  private wEngine = 0;
  private wRear = 0;
  private wFront = 0;
  private readonly wWheel = [0, 0, 0, 0];
  /** Latched flat tyres, and the slide accumulator that fills one of them (0..1). */
  private readonly popped = [false, false, false, false];
  private readonly popSlide = [0, 0, 0, 0];
  /** One wheel already left on this landing. Cleared only after the truck has been airborne. */
  private wheelThrown = false;
  /** Seconds with no tyre on the dirt. A gap between axles is not this. */
  private wheelAirT = 0;
  /** Tie rods are BINARY: intact or SNAPPED. There is no wear value for them at all. */
  private readonly tieBroken = [false, false];
  /** 4-link wear, and the side it bent towards (+1 = pulls LEFT, -1 = pulls RIGHT, latched). */
  private wLink = 0;
  private linkSide = 0;
  private linkLatched = false;

  /** Event counters (deterministic; what the HUD and the probes read). */
  readonly events = {
    slams: 0, spinShocks: 0,
    launches: 0,
    limiterHits: 0, overrevS: 0, stalls: 0, bangs: 0,
    cornerHits: 0, stuffs: 0, landings: 0, wheelOffs: 0,
    tieSnaps: 0,
    tailDowns: 0, reverseShocks: 0, noseDowns: 0,
    tirePops: 0,
    linkHits: 0, linkBent: 0,
  };

  // ---- per-step memory (all fixed, no allocations) ----
  private prevGear = 0;
  /** Sign of the last gear the box was actually IN (it passes through neutral on a reverse throw). */
  private gearDir = 0;
  private prevFwd = 0;
  private prevThr = 0;
  private prevLimiter = false;
  private prevStalled = false;
  private launching = false;
  private spinPeak = 0;
  private spinT = 0;
  /** Most negative body vy in the last `vyWindow` s (the touchdown speed), and its age. */
  private vyMin = 0;
  private vyT = 0;
  /** Steepest nose-down attitude (-sin pitch) in the last `tie.window` s, and its age. */
  private nosePeak = 0;
  private noseT = 0;
  private readonly gap = [0, 0, 0, 0];
  private settleT = 0;
  private stallT = 0;
  private crankT = 0;
  /**
   * THE RII (src/rii.ts): an EXTERNAL, LATCHED ignition cut — the official's kill switch, not a
   * breakdown. While this is true the engine gets no fuel and the crank is wound down through the
   * SAME levers a stall uses (`effects.stalled`, which src/truck.ts turns into "cmd 0, spin the
   * crank down, drop the idle floor to 0"), but the automatic starter below is pinned off, so
   * nothing in this model can ever re-fire the truck. The driver does that: `riiRelease()` puts
   * the starter back on the crank for `crank` seconds and the engine catches.
   */
  killed = false;
  private bangT = 0;
  private flopT = 0;
  private hopT = 0;
  private frontHopT = 0;
  private wander = [0, 0, 0, 0];
  private wanderTarget = [0, 0, 0, 0];
  /** Deterministic LCG state (never Math.random — the model must replay identically). */
  private rng = 0x9e3779b9;
  private steps = 0;
  /**
   * Live numbers from the last step that counted a corner hit — for tuning probes only (the
   * physics never reads them). `loaded` is how many corners carried the truck at that moment,
   * `dropMag` the touchdown magnitude and `mag`/`share` what the wear was multiplied by.
   * `tieNose` / `tieDrop` are the tie rod's own gate inputs (steepest nose-down in the last
   * `tie.window` s and the most negative vy in the last `vyWindow` s), written every step.
   */
  readonly probe = {
    loaded: 0, dropMag: 0, shockMag: 0, mag: 0, share: 0, wheel: -1,
    tieNose: 0, tieDrop: 0,
  };

  constructor(enabled = true) {
    this.enabled = enabled;
    this.reset();
  }

  /**
   * Zero every wear value, counter and transient. Call on run start / `__MJ.reset()`.
   * `keepLink` leaves the 4-link alone: a BENT 4-link is not repairable during a run (the R-key
   * respawn re-uses this path, and straightening the link there would undo the permanent pull),
   * so only a fresh run clears it. `__MJ.damage.reset()` and `Game.onRunStart` pass nothing.
   */
  reset(keepLink = false): void {
    this.wRing = 0; this.wTrans = 0; this.wEngine = 0; this.wRear = 0; this.wFront = 0;
    this.wheelThrown = false;
    this.wheelAirT = 0;
    for (let i = 0; i < 4; i++) {
      this.wWheel[i] = 0; this.wander[i] = 0; this.wanderTarget[i] = 0; this.gap[i] = 0;
      // a popped tyre stays popped for the rest of the run (the R-key respawn passes keepLink)
      if (!keepLink) { this.popped[i] = false; this.popSlide[i] = 0; }
    }
    this.tieBroken[0] = false; this.tieBroken[1] = false;
    // a bent 4-link is only straightened between runs — this is the ONLY place it clears
    if (!keepLink) { this.wLink = 0; this.linkSide = 0; this.linkLatched = false; }
    const e = this.events;
    e.slams = 0; e.spinShocks = 0; e.launches = 0; e.limiterHits = 0; e.overrevS = 0; e.stalls = 0;
    e.bangs = 0; e.cornerHits = 0; e.stuffs = 0; e.landings = 0; e.wheelOffs = 0; e.tieSnaps = 0;
    e.tailDowns = 0; e.reverseShocks = 0; e.noseDowns = 0;
    if (!keepLink) e.tirePops = 0;
    e.linkHits = 0; if (!keepLink) e.linkBent = 0;
    this.prevGear = 0; this.gearDir = 0;
    this.prevFwd = 0; this.prevThr = 0; this.prevLimiter = false; this.prevStalled = false;
    this.launching = false; this.spinPeak = 0; this.spinT = 0;
    this.vyMin = 0; this.vyT = 0;
    this.nosePeak = 0; this.noseT = 0;
    this.settleT = 0; this.stallT = 0; this.crankT = 0; this.bangT = 0; this.flopT = 0; this.hopT = 0; this.frontHopT = 0;
    this.killed = false;                 // a fresh truck is never still shut down by the RII
    this.rng = 0x9e3779b9;
    this.steps = 0;
    this.clearEffects();
    // The fibreglass shell is repaired with the rest of the truck on a fresh run / reset, and
    // KEPT on the R-key respawn (keepLink), exactly like a bent 4-link: a shell that has been
    // rolled over stays rolled over for the rest of the run. The garage's REPAIR SHELL
    // (src/garage.ts → src/shellDamage.ts repairShell) is the one that puts panels back mid-run.
    if (!keepLink) repairShell();
  }

  /**
   * THE RII RELEASED, AND THE DRIVER IS CRANKING IT: `src/rii.ts` calls this the moment the re-fire
   * hold completes. Exactly the branch the automatic stall recovery takes (`stalled` down, the
   * starter on the crank for `crank` seconds) — the engine catches and the run carries on.
   */
  riiRelease(crank = 0.42): void {
    this.killed = false;
    this.effects.stalled = false;
    this.stallT = 0;
    this.crankT = crank;
  }

  /** Back to a stock, undamaged truck (the toggle was switched OFF). */
  private clearEffects(): void {
    const x = this.effects;
    x.power = 1; x.misfireGate = 1; x.rpmDip = 0; x.stalled = false;
    x.steerOffset[0] = x.steerOffset[1] = x.steerOffset[2] = x.steerOffset[3] = 0;
    x.steerAuthority = 1; x.clutchScale = 1; x.shiftScale = 1;
    x.rearTorqueRatio = 0.5; x.rearSplit = 0.5; x.frontSplit = 0.5;
    for (let i = 0; i < 4; i++) {
      x.radiusScale[i] = 1; x.gripScale[i] = 1; x.travelScale[i] = 1; x.drag[i] = 0;
      x.wheelLost[i] = false;
      x.tireFlat[i] = false;
      x.popBurst[i] = 0;
    }
    x.linkSteer = 0; x.linkYaw = 0;
    x.grind = 0; x.sputter = 0; x.backfire = 0;
  }

  /** The SETTINGS toggle. OFF = the truck is new and stays new. */
  setEnabled(on: boolean): void {
    const next = !!on;
    if (next === this.enabled) return;
    this.enabled = next;
    if (!next) this.reset();
    else this.clearEffects();
  }

  /** 1 = failed (DAMAGE.bits). */
  failed(): number {
    if (!this.enabled) return 0;
    const B = DAMAGE.bits;
    const F = DAMAGE.failed;
    let m = 0;
    if (this.wRing >= F) m |= B.ring;
    if (this.wTrans >= F) m |= B.trans;
    if (this.wEngine >= F) m |= B.engine;
    if (this.wRear >= F) m |= B.rear;
    if (this.wFront >= F) m |= B.front;
    if (this.tieBroken[0]) m |= B.tieFL;
    if (this.tieBroken[1]) m |= B.tieFR;
    if (this.wLink >= F) m |= B.link;
    for (let i = 0; i < 4; i++) {
      if (this.wWheel[i] >= F) m |= B.wheel[i];
      if (this.popped[i]) m |= B.pop[i];
    }
    return m;
  }

  /** The FAILED subsystems by name ('engine', 'trans', 'ring', 'rear', 'link', 'tieFL', 'wheelFR', …). */
  failedNames(): string[] {
    return failedSubsystems(this.failed());
  }

  /** Deterministic 0..1 from the LCG (never Math.random). */
  private rand01(): number {
    this.rng = (Math.imul(this.rng, 1664525) + 1013904223) >>> 0;
    return this.rng / 4294967296;
  }

  /** Latch one tyre flat. A wheel that has already come off is the worse failure — no pop. */
  private latchPop(i: number): void {
    if (this.popped[i] || this.wWheel[i] >= DAMAGE.failed) return;
    this.popped[i] = true;
    this.popSlide[i] = 1;
    this.events.tirePops++;
    this.effects.popBurst[i] = 1;
  }

  // ------------------------------------------------------------------ the step ----

  /**
   * Advance the model one fixed physics step from a post-step snapshot. Writes the effects the
   * truck reads on the NEXT step. One call per physics step, O(1), no allocation.
   */
  step(s: DamageInput): void {
    const e = this.effects;
    const dt = s.dt > 0 && s.dt < 0.05 ? s.dt : 1 / 120;
    this.steps++;

    // THE FIBREGLASS SHELL (src/shellDamage.ts) rides this same step, and it runs BEFORE the
    // switch: the painted skin cracks, gets holed and tears off whether or not mechanical damage
    // is on. It reads the post-step snapshot (upY, rollSin, the velocity change across the step)
    // and keeps its own state — it writes nothing here, no lever, no wear value, no failed bit —
    // so the gate below still decides everything MECHANICAL. Damage OFF now means a truck that
    // drives and sounds new while its bodywork still takes the hits; the user asked for exactly
    // that, because "the panels should still fall off when I have damage turned off".
    shellStep(s);

    if (!this.enabled) {
      this.clearEffects();
      return;
    }

    const T = DAMAGE;
    const rpm = s.rpm > 0 ? s.rpm : 0;
    const gear = s.gear | 0;
    const fwd = s.fwdMps;
    const spd = s.speedMps;
    const thr = s.throttle;
    const upY = s.upY;
    /** True while the truck is on its wheels — everything below is measured only then. */
    const driving = upY > 0.5;

    // The engine rpm the road speed implies in this gear: what the engine WOULD turn with no
    // clutch slip. `rpm - wheelRpm` is the slip the clutch is eating.
    const ratio = gear > 0 ? TRUCK.gearRatios[Math.min(Math.max(gear, 1), TRUCK.gearRatios.length) - 1]
      : gear < 0 ? TRUCK.reverseRatio : 0;
    const wheelRpm = ratio !== 0
      ? (Math.abs(fwd) / (2 * Math.PI * TRUCK.wheelRadius)) * 60 * TRUCK.diffRatio * Math.abs(ratio)
      : 0;

    /** Settling grace after a reset / teleport so the spawn drop never counts as an event. */
    if (this.settleT < 0.6) { this.settleT += dt; }
    const settled = this.settleT >= 0.6;
    /** How many tyres are actually on the dirt (contact blend >= 0.5) — no load, no clutch heat. */
    let contactN = 0;
    for (let j = 0; j < 4; j++) if (s.loaded[j] >= 0.5) contactN++;

    // ================================================================ 1. RING & PINION ====
    // Direction-flip slam: the drive torque is asked to reverse against the rolling direction.
    // Jolt's auto box passes through NEUTRAL on the way (measured: 1 -> 0 -> -1 on a reverse
    // throw), so the flip is compared against the last gear the box was actually in.
    let ringAdd = 0;
    if (gear !== 0) {
      if (driving && settled && this.gearDir !== 0 && (gear > 0) !== (this.gearDir > 0)) {
        const roll = gear < 0 ? fwd : -fwd;                     // rolling AGAINST the new gear
        if (roll >= T.ring.slamSpeed && Math.abs(thr) >= T.ring.slamThrottle) {
          const speedTerm = Math.min(2, roll / T.ring.slamSpeedRef);
          const thrTerm = 0.55 + 0.45 * Math.abs(thr);
          ringAdd += T.ring.slamWear * speedTerm * thrTerm;
          this.events.slams++;
        }
      }
      this.gearDir = gear > 0 ? 1 : -1;
    }
    // Spin shock: tyres spinning hard, then hooking back up (all that torque lands in the diff).
    let slipNow = 0;
    for (let i = 0; i < 4; i++) { const v = Math.abs(s.slip[i]); if (v > slipNow) slipNow = v; }
    if (slipNow > this.spinPeak) this.spinPeak = slipNow;
    if (slipNow >= T.ring.spinArm) this.spinT = T.ring.spinWindow;
    else if (this.spinT > 0) this.spinT -= dt;
    if (driving && settled && this.spinT > 0 && slipNow <= T.ring.spinDrop && spd > 3
      && this.spinPeak >= T.ring.spinArm && Math.abs(thr) >= T.ring.spinMinThr) {
      ringAdd += T.ring.spinWear * Math.min(1.5, this.spinPeak / 2);
      this.spinT = 0;
      this.spinPeak = 0;
      this.events.spinShocks++;
    }
    if (this.spinT <= 0 && slipNow < T.ring.spinArm * 0.5) this.spinPeak = 0;
    if (ringAdd > 0) this.wRing = Math.min(1.2, this.wRing + ringAdd);

    // ================================================================ 2. TRANSMISSION ====
    let transAdd = 0;
    // Hard launch: the pedal slammed down from nothing while the truck is at or near a standstill
    // in a forward gear. One event per stab (a full-throttle launch), which is the shock a launch
    // puts through the box. (The clutch is still coming in on the first step — measured friction
    // 0 -> 0.14 -> 0.28 -> 0.42 — so the event is taken on the pedal, not on the clutch.)
    if (driving && settled && gear > 0 && contactN >= 2 && Math.abs(fwd) <= T.trans.launchSpeed
      && thr >= T.trans.launchThr && this.prevThr < T.trans.launchFromThr) {
      transAdd += T.trans.launchWear;
      this.events.launches++;
    }
    // Clutch heat: the pedal is down, the gearbox is in gear with the clutch IN, the tyres are on
    // the dirt (an unloaded driveline in mid-air spins up with the engine and burns nothing) and
    // the crank is turning well above what the road speed allows — the plates are slipping.
    const slipRpm = rpm - wheelRpm;
    const slipping = gear > 0 && contactN >= 2 && s.clutch > 0.5 && thr >= T.trans.launchThr
      && slipRpm >= T.trans.slipRpm;
    if (driving && settled && slipping) {
      transAdd += T.trans.slipRate * dt * Math.min(2, slipRpm / T.trans.slipRpm);
      this.launching = true;
    } else if (slipRpm < T.trans.slipRpm * 0.5) {
      this.launching = false;
    }
    // THE POWER-BRAKE (docs/CONVERTER-PRELOAD.md §5.4): holding brake + throttle at a standstill
    // slips the converter at 3400 rpm with the pump taking the engine's whole 1600 N·m — 570 kW of
    // heat into ~12 L of fluid. The budget is 0.006/s into `trans` (one launch of the shipped model
    // is ~0.0107, so a 1.2 s hold costs about one launch) and 0.002/s into `engine`. A 10 s
    // continuous power-brake is therefore ~0.06 trans = 6 % of the box: visible, not a failure.
    if (s.preloadHold) transAdd += T.trans.preloadRate * dt;
    if (transAdd > 0) this.wTrans = Math.min(1.2, this.wTrans + transAdd);

    // ================================================================ 3. ENGINE ====
    let engAdd = 0;
    // the power-brake's other half: the crank is held at the 3400 rpm stall against the fluid
    if (driving && settled && s.preloadHold) engAdd += T.engine.preloadRate * dt;
    if (driving && settled) {
      if (s.limiterCut && !this.prevLimiter) {
        engAdd += T.engine.hitWear;
        this.events.limiterHits++;
      }
      if (rpm > T.engine.revRpm && thr >= T.engine.loadThr) {
        engAdd += T.engine.overrevRate * dt;
        this.events.overrevS += dt;
      }
    }
    this.prevLimiter = s.limiterCut;
    if (engAdd > 0) this.wEngine = Math.min(1.2, this.wEngine + engAdd);

    // ================================================================ 4/5/6. CORNERS ====
    // The magnitude of a landing is the SPEED IT CAME DOWN AT. Jolt's damper velocity saturates
    // at ~6 m/s once a corner bottoms (measured: a 2 m and a 4 m drop both read 5.9 m/s), so the
    // drop speed — the most negative body vy in the last `vyWindow` s — is what tells a kerb from
    // a car-crushing hit. The shaft spike still catches a corner stuffed sideways into a ramp face
    // at walking pace (lots of suspension speed, no drop speed).
    const Wt = T.wheel;
    if (s.vy < this.vyMin) { this.vyMin = s.vy; this.vyT = 0; }
    else { this.vyT += dt; if (this.vyT > Wt.vyWindow) this.vyMin = 0; }
    const dropMag = Math.max(0, (-this.vyMin - Wt.dropFloor) / Wt.dropRef);
    /**
     * The tie rod's own attitude tracker: the steepest nose-down (-sin pitch) seen in the last
     * `tie.window` s. It is kept OUTSIDE the corner-hit branch on purpose — a near-vertical
     * landing has upY < 0.5, so `driving` is false on the very step the nose arrives, and by the
     * time the wheels bury deep enough to count a hit the attitude has already relaxed. The
     * window remembers what the truck was actually doing when it got there.
     */
    const noseNow = -s.fwdY;
    if (noseNow > this.nosePeak) { this.nosePeak = noseNow; this.noseT = 0; }
    else { this.noseT += dt; if (this.noseT > T.tie.window) this.nosePeak = 0; }
    /**
     * How many corners are CARRYING the truck right now: in contact AND compressed well past ride
     * height. A flat landing has all four buried (contact blends alone are not enough: they ramp
     * through 1-2-3-4 inside one 20 ms touchdown, measured), while a corner stuffed into a ramp
     * face has that one corner at the bump stop with the other three near droop. One corner alone
     * takes the whole hit, a flat landing shares it.
     */
    let loadedCount = 0;
    let endFront = 0;
    for (let j = 0; j < 4; j++) {
      if (s.loaded[j] >= Wt.loadFloor && s.suspLen[j] <= Wt.deepLen) loadedCount++;
      // Front tyres on the dirt. A nose arrival must not charge the rear while these are still down.
      if (j < 2 && s.loaded[j] >= Wt.loadFloor) endFront++;
    }
    // Ride height is loadedCount === 0 (suspLen is past deepLen) with every tyre still
    // on the dirt, and a jump's second axle arrives after the first has unloaded.
    // Clearing on that threw the other three wheels of the same landing. Only a
    // stretch with no tyre down — the truck actually in the air — opens the gate.
    if (contactN === 0) this.wheelAirT = this.wheelAirT < 1 ? this.wheelAirT + dt : 1;
    else this.wheelAirT = 0;
    if (this.wheelAirT > 0.18) this.wheelThrown = false;
    /** A corner taking the whole hit ALONE is worse than its proportional share (measured: a 3 m
     *  drop at 30 deg roll puts 0.10-0.13 on the corner that lands first). */
    const share = loadedCount <= 1 ? Wt.shareSolo : loadedCount === 2 ? Wt.share2 : Wt.share4;

    const latAbs = Math.abs(s.latMps);
    // The one corner a hard landing is allowed to pop: the most compressed tyre that is
    // actually on the ground. A flat landing still has a "most compressed" tyre, but the
    // carrying-count gate below keeps a four-wheel landing from popping it.
    let popCand = -1;
    let popLen = 1e9;
    for (let j = 0; j < 4; j++) {
      if (s.loaded[j] >= Wt.loadFloor && s.suspLen[j] < popLen) {
        popLen = s.suspLen[j];
        popCand = j;
      }
    }
    // The one tyre a long sideways slide wears toward a pop (the one actually sliding).
    let slideI = -1;
    let slideV = 0;
    if (driving && settled && spd >= T.pop.slideSpeed && latAbs >= T.pop.slideLat) {
      for (let j = 0; j < 4; j++) {
        const sv = Math.abs(s.slip[j]);
        if (s.loaded[j] >= Wt.loadFloor && sv > slideV) { slideV = sv; slideI = j; }
      }
    }
    const dropSpdGate = -this.vyMin;
    // The one corner this landing is allowed to throw, or -1. Computed once so a
    // wheel earlier in the loop cannot spend the slot before the nasty corner.
    const nastySlot = (!this.wheelThrown && popCand >= 0 && loadedCount === 1
      && dropSpdGate >= Wt.nastyDrop && Math.abs(s.rollSin) >= Wt.nastyRoll) ? popCand : -1;
    let threwThisStep = this.wheelThrown || nastySlot >= 0;
    for (let i = 0; i < 4; i++) {
      if (this.gap[i] > 0) this.gap[i] -= dt;
      const loaded = s.loaded[i] >= Wt.loadFloor;
      const v = s.shaftVel[i];
      // armed by a real drop, or by a shaft spike well past what ordinary driving produces
      const shockMag = v > Wt.compSpeed ? (v - Wt.compSpeed) / Wt.refSpeed : 0;
      const hitRaw = Math.min(Wt.maxMag, Math.max(dropMag, (shockMag - Wt.shockDead) * Wt.shockGain));
      // Wheel / pop / 4-link stay on `driving` (upY > 0.5): a steep nose-down arrival
      // must not throw a wheel just because the truck is pitched. The AXLE is the
      // opposite — that arrival is exactly when the front housing takes the hit, and
      // upY > 0.5 shut the gate until the truck had already pitched back onto the rear.
      const axleOk = upY > 0.12;
      if ((driving || axleOk) && settled && loaded && this.gap[i] <= 0 && hitRaw > Wt.minMag) {
        const bottomed = s.suspLen[i] <= TRUCK.suspMin + Wt.bottomZone;
        const raw = hitRaw;
        const mag = raw * (bottomed ? Wt.bottomBonus : 0.8);
        this.gap[i] = Wt.cooldown;
        if (driving) {
        const beforeW = this.wWheel[i];
        // One wheel, and only the corner that is actually alone. A jump lands an axle
        // (two tyres) and used to mark both of those, then the other axle, so all four
        // left on one jump. A flat landing has no roll. A kerb is under dropFloor.
        const nasty = i === nastySlot;
        const baseW = Wt.wearPerHit * mag * share;
        let addW = nasty ? Math.max(baseW * Wt.nastyMul, 1.05) : baseW;
        // At most one wheel leaves per landing. The others still take wear, but they
        // stop just short of the line until the truck has been in the air again.
        if (threwThisStep && !nasty && beforeW < T.failed) {
          const room = T.failed - 0.001 - beforeW;
          if (addW > room) addW = room > 0 ? room : 0;
        }
        this.wWheel[i] = Math.min(1.2, beforeW + addW);
        if (beforeW < T.failed && this.wWheel[i] >= T.failed) {
          this.events.wheelOffs++;
          this.wheelThrown = true;
          threwThisStep = true;
        }
        this.events.cornerHits++;
        // Tyre POP, and only if the hub did not just come off. One corner per landing.
        if (this.wWheel[i] < T.failed && i === popCand && dropMag >= T.pop.hitDrop
          && loadedCount <= T.pop.maxCarrying) {
          this.latchPop(i);
        }
        this.probe.loaded = loadedCount;
        this.probe.dropMag = dropMag;
        this.probe.shockMag = shockMag;
        this.probe.mag = mag;
        this.probe.share = share;
        this.probe.wheel = i;
        // A single corner taking the load on its own is a "stuff"; otherwise it is a landing.
        const stuffed = bottomed && (loadedCount <= 2 || latAbs > 1.2);
        if (stuffed) this.events.stuffs++; else this.events.landings++;

        const front = i < 2;
        const side = i % 2;                     // 0 = left (FL/BL), 1 = right (FR/BR)
        const noseDown = -s.fwdY;               // + = coming down nose-first
        if (front && loadedCount <= T.link.maxLoaded) {
          // ---- 4-link: nose-first landing on ONE front corner with the body rolled / sideways ----
          // The front corner eats the vertical hit and the rear axle has to fight the twist through
          // the links. All three terms are smoothstepped, so a flat or two-wheel landing is 0.
          const sideTerm = Math.max(
            ramp(Math.abs(s.rollSin), T.link.rollMin, T.link.rollRef),
            ramp(latAbs, T.link.latMin, T.link.latRef));
          const hardL = ramp(mag, T.link.magFloor, T.link.magRef);
          const noseL = ramp(noseDown, T.link.noseDrop, T.link.noseDropRef);
          const asym = loadedCount <= 1 ? 1 : 0.5;
          const linkAdd = T.link.wear * noseL * sideTerm * hardL * asym;
          if (linkAdd > 1e-4) {
            this.wLink = Math.min(1.2, this.wLink + linkAdd);
            this.events.linkHits++;
            // the side latches on the FIRST bad landing: whatever bent it, it stays bent that way
            if (!this.linkLatched) {
              this.linkLatched = true;
              this.linkSide = side === 0 ? 1 : -1;      // LEFT front corner -> pulls LEFT
            }
            if (this.wLink >= T.failed) this.events.linkBent = 1;
          }
        }
        }
        // Axles. Proven, do not flip these:
        //   wheels 0/1 are FL/FR at local +Z (Jolt mForward), 2/3 are BL/BR at -Z.
        //   fwdY is body +Z · world up. A +X rotation points the nose down and gives
        //   fwdY = -sin(θ), so fwdY < 0 is nose-down (shellDamage hits the hood on
        //   that sign). A nose-down drop on the front wheels charges wFront only.
        //   A tail-down drop on the rear wheels charges wRear only. One landing does
        //   not write both unless that end is actually loaded, and a nose arrival
        //   does not become a tail hit while the front is still on the dirt.
        const front = i < 2;
        const noseDown = -s.fwdY;
        const noseArmed = Math.max(noseDown, this.nosePeak);
        const tailNow = s.fwdY >= T.rear.tailUp;
        const noseArrival = noseArmed >= T.front.noseDown;
        if (front && noseArrival && !tailNow) {
          this.wFront = Math.min(1.2, this.wFront + T.front.noseWear * mag);
          this.events.noseDowns++;
        }
        if (!front && tailNow && !(noseArrival && endFront > 0)) {
          this.wRear = Math.min(1.2, this.wRear + T.rear.tailWear * mag);
          this.events.tailDowns++;
        }
      }
      // ---- wheel / hub: a loaded corner dragged sideways ----
      if (driving && settled && loaded && latAbs > Wt.latSpeed && Math.abs(s.slip[i]) > Wt.latSlipMin) {
        let add = Wt.latSlipRate * dt;
        if (threwThisStep && this.wWheel[i] < T.failed) {
          const room = T.failed - 0.001 - this.wWheel[i];
          if (add > room) add = room > 0 ? room : 0;
        }
        this.wWheel[i] = Math.min(1.2, this.wWheel[i] + add);
      }
      // ---- tyre pop: a long high-speed sideways slide on the one tyre that is sliding ----
      if (i === slideI && slideV >= T.pop.slideSlip && !this.popped[i] && this.wWheel[i] < T.failed) {
        this.popSlide[i] = Math.min(1.2, this.popSlide[i] + T.pop.slideRate * dt);
        if (this.popSlide[i] >= 1) this.latchPop(i);
      }
    }

    // ================================================================ TIE ROD (binary) ====
    // ONE test, and either it snaps or NOTHING happens: no wear value, no accumulation, no
    // partial damage. The truck had to have been coming down almost straight on the front
    // (>= `snapNose` = 67 deg nose-down, seen in the last `tie.window` s) AND fast (>= `snapDrop`
    // m/s of vertical closing speed = a free fall of `snapDrop^2/(2g)` m, seen in the last
    // `vyWindow` s), and a front wheel has to take the load inside that window.
    // Both inputs are read from the windows, not from this step: a nose-down landing pitches back
    // up within a frame or two of the nose touching, and a near-vertical one has upY < 0.5 so the
    // `driving` gate above is shut on the step it arrives. Nothing else touches the tie rods —
    // steer-mode changes, steering reversals and obstacle hits at lock do NOT wear them any more.
    {
      const nosePk = this.nosePeak;
      const dropPk = -this.vyMin;
      this.probe.tieNose = nosePk;
      this.probe.tieDrop = dropPk;
      if (settled && nosePk >= T.tie.snapNose && dropPk >= T.tie.snapDrop) {
        for (let i = 0; i < 2; i++) {
          if (this.tieBroken[i] || s.loaded[i] < Wt.loadFloor) continue;
          this.tieBroken[i] = true;
          this.events.tieSnaps++;
        }
      }
    }

    // ---- rear axle: reversing into something solid ----
    if (driving && settled && this.prevFwd < -1.0) {
      const decel = (this.prevFwd - fwd) / dt;          // reversing -> sudden stop = +decel
      if (decel >= T.rear.revDecel) {
        const mag = Math.min(2, decel / T.rear.revDecelRef);
        this.wRear = Math.min(1.2, this.wRear + T.rear.revWear * mag);
        this.events.reverseShocks++;
      }
    }

    // ================================================================ EFFECTS ====
    this.updateEffects(dt, s, rpm, thr, spd);

    // ---- remember this step ----
    this.prevGear = gear;
    this.prevFwd = fwd;
    this.prevThr = thr;
  }

  /**
   * Turn the wear values into the lever positions the truck reads. Everything ramps in smoothly
   * from `worn` to `failed`, so a worn part feels tired before it breaks.
   */
  private updateEffects(dt: number, s: DamageInput, rpm: number, thr: number, spd: number): void {
    const e = this.effects;
    const T = DAMAGE;

    // ---- ring & pinion: the rear axle free-wheels ----
    // Measured: with the rear diff's torque ratio at 0 the truck is front-wheel-drive only and the
    // front tyres spin up (15.7 vs 11.7 rad/s front/rear) — but the launch is TYRE-limited, so
    // 0-28 was unchanged (2.08 vs 2.07 s). A shattered ring gear also does not transmit cleanly,
    // so the driveline loses `powerCut` of the crank torque on top: that is what makes the truck
    // struggle up a climb with the rear axle free.
    const ringR = ramp(this.wRing, T.ring.fxLo, T.failed);
    e.rearTorqueRatio = 0.5 * (1 - ringR);
    const ringPower = 1 - T.ring.powerCut * ringR;

    // ---- transmission: the clutch slips and the shifts take forever ----
    const transR = ramp(this.wTrans, T.trans.fxLo, T.failed);
    e.clutchScale = 1 - (1 - T.trans.clutchFloor) * transR;
    e.shiftScale = 1 + (T.trans.shiftMax - 1) * transR;

    // ---- engine: power, misfire, rough idle, backfire, stall ----
    const engR = ramp(this.wEngine, T.engine.fxLo, T.failed);
    e.power = (1 - T.engine.powerCut * engR) * ringPower;
    e.sputter = engR;

    // Misfire: skip firing events from the deterministic LCG. `hardEng` gates the stall too.
    let gate = 1;
    let dip = 0;
    if (engR > 0.02) {
      const skipChance = T.engine.skipMax * engR;
      if (this.rand01() < skipChance) {
        // A skipped firing event is a WEAK one, not a dead one: 6 % of the fuel. cmd = 0 for a
        // step makes Jolt's auto box read "coasting" and drop into neutral (measured: gear 1 ->
        // 0 five times in two seconds, the truck stuck at 6 mph), while 0.06 keeps the box in
        // gear and still sputters — the crank loses speed on every skipped event.
        gate = 0.06;
        dip = T.engine.idleDip * engR;
      }
    }
    // Stall: only near/failed, only slow, only off the pedal. The starter cranks it back.
    if (this.killed) {
      // THE RII. The ignition is dead and the truck is the official's until the driver re-fires it:
      // no fuel, and `stallT` pinned at 0 so the starter in the branch below can never run on its
      // own. `e.stalled` is what truck.ts reads (`cmd = 0`, the crank wound down, the idle floor
      // at 0) — the SAME path a stall takes, which is why an RII kill sounds and feels like the
      // engine dying and not like a brake.
      e.stalled = true;
      this.stallT = 0;
      this.crankT = 0;
      gate = 0;
    } else if (e.stalled) {
      this.stallT += dt;
      gate = 0;
      if (this.stallT >= T.engine.stallMin) {
        e.stalled = false;
        this.stallT = 0;
        this.crankT = 0.42;                    // the starter spins it back up over ~0.4 s
      }
    } else if (this.crankT > 0) {
      this.crankT -= dt;
      gate = 1;
    } else if (engR >= 0.999 && Math.abs(spd) < 2 && thr < 0.15 && rpm < TRUCK.idleRPM + 400) {
      if (this.rand01() < T.engine.stallRate * dt) {
        e.stalled = true;
        this.stallT = 0;
        gate = 0;
        this.events.stalls++;
      }
    }
    e.misfireGate = gate;
    e.rpmDip = dip;

    // Backfire: a loud pop cluster when the pedal snaps shut (unburnt charge in a hot pipe) and
    // the odd bang while it is running rough. Both counted so the probes can see them.
    e.backfire = 0;
    if (engR >= T.engine.bangFrom) {
      const lifted = this.prevThr > 0.45 && thr < 0.12 && rpm > 1200;
      if (lifted && engR >= T.engine.backfireFrom) {
        e.backfire += 2 + (this.rand01() < 0.5 ? 1 : 0);
        this.events.bangs += e.backfire;
      } else if (Math.abs(spd) > 1 || rpm > TRUCK.idleRPM + 200) {
        this.bangT -= dt;
        if (this.bangT <= 0) {
          this.bangT = (0.35 + 0.8 * this.rand01()) / Math.max(0.2, engR);
          if (this.rand01() < T.engine.bangRate * engR) {
            e.backfire += 1;
            this.events.bangs++;
          }
        }
      }
    }

    // ---- tie rod: SNAPPED means the front wheels float ----
    // Binary: the effect is either fully on (a rod is gone) or fully off. No ramp, because there
    // is no wear value to ramp from — the pair wanders off one rod, and each front wheel gets its
    // own random walk on top, so they flop independently.
    const tieR = (this.tieBroken[0] || this.tieBroken[1]) ? 1 : 0;
    e.steerAuthority = 1 - (1 - T.tie.authorityMin) * tieR;
    const wanderAmp = T.tie.wanderMax * tieR;
    if (wanderAmp > 0.0005) {
      // Slow random walk with occasional flops: three targets are redrawn from the LCG and the
      // offsets rate-limit towards them. One walk is SHARED by both front wheels (a broken tie rod
      // drags the pair: that is what steers the truck) and each wheel has its own on top (that is
      // the toe flopping). Deterministic, so the same run replays identically.
      this.flopT -= dt;
      const flopWindow = this.flopT <= 0;
      for (let i = 0; i < 3; i++) {
        const w = this.wander[i];
        const tgt = this.wanderTarget[i];
        let step2 = T.tie.wanderRate * dt;
        if (flopWindow && this.rand01() < 0.10) step2 *= 7;           // a flop: a fast swing
        const d = tgt - w;
        const mv = Math.min(Math.abs(d), step2) * (d < 0 ? -1 : 1);
        this.wander[i] = w + mv;
        if (Math.abs(tgt - w) < 0.008) this.wanderTarget[i] = (this.rand01() * 2 - 1) * wanderAmp;
      }
      if (flopWindow) this.flopT = T.tie.flopEvery * (0.5 + this.rand01());
      const shared = this.wander[2] * 0.55;
      for (let i = 0; i < 2; i++) {
        // the wheel's offset is CLAMPED to the amplitude, so a flop cannot wind it past it
        const out = shared + this.wander[i] * 0.90;
        e.steerOffset[i] = Math.max(-wanderAmp, Math.min(wanderAmp, out));
      }
      // the rear pair is not on this rod
      e.steerOffset[2] = 0;
      e.steerOffset[3] = 0;
    } else {
      for (let i = 0; i < 4; i++) e.steerOffset[i] = 0;
      for (let i = 0; i < 3; i++) { this.wander[i] = 0; this.wanderTarget[i] = 0; }
    }

    // ---- wheel / hub: a failed wheel collapses and is thrown outboard ----
    for (let i = 0; i < 4; i++) {
      const w = this.wWheel[i];
      const r = ramp(w, T.wheel.fxLo, T.failed);
      // The radius stays a real radius (Jolt needs one) but the corner of the truck drops onto
      // the dirt as it shrinks: 0.838 -> 0.20 m at failure.
      e.radiusScale[i] = 1 - (1 - T.wheel.collapseRadius) * r;
      e.travelScale[i] = 1 - (1 - T.wheel.collapseTravel) * r;
      e.gripScale[i] = 1 - (1 - T.wheel.lostGrip) * r;
      e.drag[i] = r;
      e.wheelLost[i] = w >= T.failed;
      // A popped tyre is a FLAT, not a missing wheel. The hub coming off (w >= failed) is worse
      // and keeps the collapse above. Otherwise the radius drops, droop is capped so the corner
      // actually sits down, and grip goes to ~0.15. The wheel stays attached.
      if (this.popped[i] && !e.wheelLost[i]) {
        e.radiusScale[i] = Math.min(e.radiusScale[i], T.pop.flatRadius);
        e.travelScale[i] = Math.min(e.travelScale[i], T.pop.flatTravel);
        e.gripScale[i] = Math.min(e.gripScale[i], T.pop.grip);
        e.tireFlat[i] = true;
      } else {
        e.tireFlat[i] = false;
      }
    }

    // ---- rear axle: the diff's split hops, and the rear tyres go off ----
    const rearR = ramp(this.wRear, T.rear.fxLo, T.failed);
    if (rearR > 0.001) {
      this.hopT += dt;
      const hop = Math.sin(this.hopT * 2 * Math.PI * T.rear.hopHz) * T.rear.hopSplit * rearR;
      e.rearSplit = 0.5 + hop;
    } else {
      this.hopT = 0;
      e.rearSplit = 0.5;
    }
    if (rearR > 0.001) {
      const g = 1 - T.rear.gripLoss * rearR;
      for (let i = 2; i < 4; i++) e.gripScale[i] *= g;
    }

    // ---- front axle: the diff's split hops, and the front tyres go off ----
    const frontR = ramp(this.wFront, T.front.fxLo, T.failed);
    if (frontR > 0.001) {
      this.frontHopT += dt;
      const hopF = Math.sin(this.frontHopT * 2 * Math.PI * T.front.hopHz) * T.front.hopSplit * frontR;
      e.frontSplit = 0.5 + hopF;
      const gf = 1 - T.front.gripLoss * frontR;
      e.gripScale[0] *= gf;
      e.gripScale[1] *= gf;
    } else {
      this.frontHopT = 0;
      e.frontSplit = 0.5;
    }

    // ---- 4-link: the rear axle is skewed and the truck PULLS to the side it bent towards ----
    // Two levers, and they act in opposite directions: a rear-only steer of +a yaws the truck the
    // OTHER way (r = -a*v/L), so the axle visibly toes away from the bend while the truck turns
    // into it — that is the dog-track look of a bent 4-link. `linkSide` +1 = pulls LEFT, and in
    // this frame a positive steer angle and a positive torque about the up axis both yaw LEFT.
    const linkR = ramp(this.wLink, T.link.fxLo, T.failed);
    if (linkR > 0.001 && this.linkSide !== 0) {
      e.linkYaw = T.link.pullYaw * this.linkSide * linkR;
      e.linkSteer = -T.link.pullSteer * this.linkSide * linkR;
    } else {
      e.linkYaw = 0;
      e.linkSteer = 0;
    }

    // ---- audio: gear whine / grind from both gear-mesh failures ----
    e.grind = clamp01(Math.max(ringR * 0.9, transR * 0.75));
  }

  // ------------------------------------------------------------------ readback ----

  /** Full snapshot for the HUD / probes. Allocates — never call it per physics step. */
  state(): DamageState {
    const f = this.failed();
    const popW = [0, 1, 2, 3].map((i) => this.popped[i] ? 1 : this.popSlide[i]);
    const w = {
      ring: this.wRing, trans: this.wTrans, engine: this.wEngine, rear: this.wRear, front: this.wFront,
      wheel: [this.wWheel[0], this.wWheel[1], this.wWheel[2], this.wWheel[3]],
      // tie rods are binary: 1 = SNAPPED, 0 = intact. There is nothing in between.
      tie: [this.tieBroken[0] ? 1 : 0, this.tieBroken[1] ? 1 : 0],
      link: this.wLink,
      pop: popW,
    };
    const worst = Math.max(w.ring, w.trans, w.engine, w.rear, w.front, w.wheel[0], w.wheel[1], w.wheel[2], w.wheel[3], w.tie[0], w.tie[1], w.link, popW[0], popW[1], popW[2], popW[3]);
    const e = this.effects;
    return {
      enabled: this.enabled,
      failed: f,
      wear: w,
      stage: {
        ring: stageOf(w.ring), trans: stageOf(w.trans), engine: stageOf(w.engine), rear: stageOf(w.rear),
        front: stageOf(w.front),
        wheel: [stageOf(w.wheel[0]), stageOf(w.wheel[1]), stageOf(w.wheel[2]), stageOf(w.wheel[3])],
        tie: [stageOf(w.tie[0]), stageOf(w.tie[1])],
        link: stageOf(w.link),
      },
      linkSide: this.linkSide,
      tieBroken: [this.tieBroken[0], this.tieBroken[1]],
      tirePopped: [this.popped[0], this.popped[1], this.popped[2], this.popped[3]],
      worst,
      events: { ...this.events },
      // the fibreglass shell rides along for the readout (null while the procedural shell is on)
      shell: shellSummary(),
      effects: {
        power: e.power, steerAuthority: e.steerAuthority, clutchScale: e.clutchScale,
        shiftScale: e.shiftScale, rearTorqueRatio: e.rearTorqueRatio, rearSplit: e.rearSplit,
        frontSplit: e.frontSplit,
        radiusScale: [e.radiusScale[0], e.radiusScale[1], e.radiusScale[2], e.radiusScale[3]],
        gripScale: [e.gripScale[0], e.gripScale[1], e.gripScale[2], e.gripScale[3]],
        travelScale: [e.travelScale[0], e.travelScale[1], e.travelScale[2], e.travelScale[3]],
        drag: [e.drag[0], e.drag[1], e.drag[2], e.drag[3]],
        linkSteer: e.linkSteer, linkYaw: e.linkYaw,
        grind: e.grind, sputter: e.sputter,
      },
    };
  }

  /** Compact HUD summary: 10 pips (ring, trans, engine, rear, 4 wheels, 2 tie rods) + the 4-link. */
  hud(): {
    enabled: boolean; worst: number; pips: number[]; failed: number; stages: number[];
    link: number; linkStage: number; linkSide: number;
    front: number; pop: number[];
    /** The fibreglass shell: how many panels are off intact and how much debris is on the dirt. */
    shell?: { worst: number; damaged: number; gone: number; debris: number } | null;
  } {
    // pip order: engine, trans, ring, rear, FL, FR, BL, BR, tieL, tieR
    const pips = [this.wEngine, this.wTrans, this.wRing, this.wRear,
      this.wWheel[0], this.wWheel[1], this.wWheel[2], this.wWheel[3],
      this.tieBroken[0] ? 1 : 0, this.tieBroken[1] ? 1 : 0];
    let worst = 0;
    let failed = 0;
    const stages: number[] = [];
    for (let i = 0; i < pips.length; i++) {
      const v = pips[i];
      if (v > worst) worst = v;
      stages.push(v >= DAMAGE.failed ? 3 : v >= DAMAGE.critical ? 2 : v >= DAMAGE.worn ? 1 : 0);
    }
    if (this.wLink > worst) worst = this.wLink;
    if (this.wFront > worst) worst = this.wFront;
    for (let i = 0; i < 4; i++) if (this.popped[i] && worst < 1) worst = 1;
    if (this.enabled) failed = this.failed();
    const sh = shellSummary();
    return {
      enabled: this.enabled, worst, pips, failed, stages,
      link: this.wLink,
      linkStage: this.wLink >= DAMAGE.failed ? 3 : this.wLink >= DAMAGE.critical ? 2 : this.wLink >= DAMAGE.worn ? 1 : 0,
      linkSide: this.linkSide,
      front: this.wFront,
      pop: [this.popped[0] ? 1 : this.popSlide[0], this.popped[1] ? 1 : this.popSlide[1], this.popped[2] ? 1 : this.popSlide[2], this.popped[3] ? 1 : this.popSlide[3]],
      shell: sh ? { worst: sh.worst, damaged: sh.damaged, gone: sh.gone, debris: sh.debris } : null,
    };
  }

  /**
   * Direct wear write (probe / test helper: stage a subsystem without staging its events).
   * `index` selects the wheel for 'wheel', and the bend side for 'link' (0 = pulls LEFT,
   * 1 = pulls RIGHT — the side of the front corner that landed).
   * 'tie' is BINARY: anything at or above `DAMAGE.failed` SNAPS both rods, anything below leaves
   * them intact — there is no partial tie-rod damage to stage.
   */
  forceWear(which: 'ring' | 'trans' | 'engine' | 'rear' | 'front' | 'wheel' | 'tie' | 'link' | 'pop', value: number, index = 0): void {
    const v = Math.max(0, Math.min(1.2, Number.isFinite(value) ? value : 0));
    if (which === 'ring') this.wRing = v;
    else if (which === 'trans') this.wTrans = v;
    else if (which === 'engine') this.wEngine = v;
    else if (which === 'rear') this.wRear = v;
    else if (which === 'front') this.wFront = v;
    else if (which === 'wheel') {
      const i = Math.max(0, Math.min(3, index | 0));
      this.wWheel[i] = v;
      if (v >= DAMAGE.failed) this.wheelThrown = true;
    }
    else if (which === 'pop') {
      const i = Math.max(0, Math.min(3, index | 0));
      if (v >= DAMAGE.failed) {
        this.wWheel[i] = Math.min(this.wWheel[i], DAMAGE.failed - 0.05);
        this.latchPop(i);
      } else {
        this.popped[i] = false;
        this.popSlide[i] = v;
        this.effects.popBurst[i] = 0;
      }
    }
    else if (which === 'tie') {
      const snap = v >= DAMAGE.failed;
      this.tieBroken[0] = snap;
      this.tieBroken[1] = snap;
    }
    else if (which === 'link') {
      this.wLink = v;
      if (v > 0) {
        this.linkSide = (index | 0) === 1 ? -1 : 1;
        this.linkLatched = true;
      } else {
        this.linkSide = 0;
        this.linkLatched = false;
      }
    }
  }
}

// --------------------------------------------------------------------------- store ----

/** Read the persisted SETTINGS switch (default ON; never throws). */
export function loadDamageEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return true;
    const raw = localStorage.getItem(DAMAGE_KEY);
    if (raw === '0' || raw === 'off' || raw === 'false') return false;
    return true;
  } catch { return true; }
}

/** Persist the switch. */
export function saveDamageEnabled(on: boolean): void {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return;
    localStorage.setItem(DAMAGE_KEY, on ? '1' : '0');
  } catch { /* private mode */ }
}

/** Anything that needs to follow the SETTINGS switch (main.ts: the live model). */
const damageListeners: Array<(on: boolean) => void> = [];

export function onDamageEnabledChange(cb: (on: boolean) => void): void {
  if (typeof cb === 'function') damageListeners.push(cb);
}

/**
 * Flip the switch from a SETTINGS control (the tuning panel's DAMAGE row): persists it and tells
 * everyone listening. Returns the value that is now in effect.
 */
export function setDamageEnabledPersisted(on: boolean): boolean {
  const next = !!on;
  saveDamageEnabled(next);
  for (const cb of damageListeners) { try { cb(next); } catch { /* never break the UI */ } }
  return next;
}
