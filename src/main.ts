import * as THREE from 'three';
import { initPhysics, PhysicsCtx } from './physics';
import {
  loadMaterials, Materials, awaitMaterialTextures, materialTextureList, materialTextureProgress,
} from './assets';
import { createArena } from './arena';
import {
  Rii, RII, RII_BINDS, buildZone, boundsFromLimit, mountRiiHud, paintRiiHud, padRefire, riiHoldPointer,
} from './rii';
import { preloadTrackDecals } from './trackDecals';
import { awaitTrackMaps, trackMapList, trackMapProgress, concreteGrip } from './trackTerrain';
import type { Arena } from './arena';
import {
  DEFAULT_TRACK_ID,
  buildVenues,
  clearTrackFailure,
  decalsUrl,
  consumeRaceArm,
  loadTrackDef,
  readTrackFailure,
  rememberTrackFailure,
  selectedTrackId,
  selectTrack,
  setSelectedTrackId,
  trackDisplayName,
  loadTrackIndex,
  venueForTrack,
  venueRaceLevel,
} from './tracks';
import type { TrackIndexRow } from './tracks';
import * as career from './career';
import { initTrackPicker, TRACKS_HANDLE } from './trackPicker';
import { createNetplay } from './netplay';
import { getSelectedTruckId, onTruckChange, selectedEnginePlacement, selectedTruckName, setSelectedTruckOverride } from './trucks';
import { loadCarModels, setWreckMerge, wrecksMerged } from './crush';
import {
  createTruck, TRUCK, Truck, TruckTelemetry, SteerMode, readBodyTransform, applyInterpolatedTransform, latchPrevTransform,
  SPAWN_RIDE_DROP, setTruckStepDt, uprightSpawnPose, truckUpY, upYOfQuat, setPlayerTruck,
} from './truck';
import { Inputs, DriveInput } from './inputs';
// The chassis cage's tube-run radial count on the Low preset is a BUILD-time argument
// (`ChassisOptions.tubeRadial`, read by src/truck.ts through this module default).
import { setChassisTubeRadial } from './chassisDetail';
// The CONTROLS mapping screen is statically imported here, so the pause sheet opens it directly
// (the same open/close `window.__CONTROLS` exposes) instead of going through a dynamic import.
import { isControlsOpen, openControls } from './controlSettings';
import { rumble, RUMBLE_MIN_IMPACT } from './gamepadRumble';
// The default pad bindings, so the pause button's gamepad index (9) can never steal a control the
// player has remapped onto it (see the PAUSE section: padPauseTakenByControlMap).
import { CONTROL_IDS, controlMapStore } from './controlMap';
// THE PAUSE SCREEN (src/pauseUi.ts): the overlay the pause button opens. It owns its DOM/CSS and
// reaches the shipped settings through their own modules (quality.ts's graphics preset, shift.ts's
// gearbox AUTO/MANUAL); everything only main.ts knows — the run's context, the mute, the damage
// switch, the camera, the tuning panel and the way out — is passed in as callbacks (see the PAUSE
// section at the bottom of this file).
import { mountPauseUi } from './pauseUi';
import type { PauseApi, PauseContext } from './pauseUi';
// THE VR COCKPIT (src/xr.ts): the WebXR `immersive-vr` session — a seated stereo rig on the
// driver's eye, the two hand controllers feeding the SAME Inputs object the pad fills, and the VR
// quality tier. Everything the flat game pays for it is one `if (vr && vr.active)` per frame and
// one Group + one 512x128 canvas that sit out of the scene graph until a headset asks for them.
import { VrMode, mountVrEntries } from './xr';
import { CAB_EYE_Y, CAB_EYE_Z } from './xrCab';
// THE BUILD STAMP (src/version.ts): the commit this bundle was built from (generated from git by
// tools/stamp_version.mjs, never typed by hand), the menu + settings-sheet lines that show it, and
// the quiet "a newer build is published" check against version.json.
import { initVersion, checkForUpdate, VERSION as BUILD_VERSION } from './version';
import {
  Game, TruckSnapshot, judgeRun, QUALIFY_TIME,
  ROLLOVER_UP_Y, ROLLOVER_SPEED, ROLLOVER_SPIN, ROLLOVER_HOLD,
  HANG_UP_UP_Y, HANG_UP_SPEED, HANG_UP_SPIN, HANG_UP_HOLD,
  // ---- 2-WHEEL SKILLS (src/skills.ts + `scoreSkills` in src/judging.ts) ----
  SKILL_TIME, SKILL_ATTEMPTS, SKILL_MANEUVERS, maneuverName, scoreSkills, skillsRule, SK,
  skillHudView, mountSkillHud, showSkillHud, setSkillHud, noteVenueBest,
} from './game';
import { Ui, CHASSIS_TRAVEL_MAX_IN } from './ui';
import { audio } from './audio';
import { Fireworks, Replay, REPLAY_FOOTAGE_SEC, REPLAY_REC_HZ, REPLAY_FRAME_FLOATS, REPLAY_SHELL_BYTES, REPLAY_TIME_BYTES } from './fx';
import type { ReplayFrame, ReplayWheelInput } from './fx';
import { DroneCam, ReplayCam, REPLAY_CAM_LABEL, REPLAY_CAM_MODES } from './replayCam';
import type { CamPose, ReplayCamMode } from './replayCam';
// THE REPLAY'S PER-SHOT MIX TABLE (src/audioSpatial.ts): the listener offsets and the shot's own
// character, so the ear really is where the shot's lens stands.
import { REPLAY_SHOT_MIX } from './audioSpatial';
import { installReplayBar } from './replayUi';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
// The post-processing GRAPH (per-pass gates, GTAO, the film grade, the sky) lives in its own
// module; main.ts only builds it, owns the NaN scrub over its shaders and gates it per preset.
import { createPostFx } from './postFx';
import type { PostFx } from './postFx';
import { Dust } from './dust';
import { QualityManager, detectDevice, onGraphicsSettingChange, saveGraphicsSetting } from './quality';
import { SimBudget } from './simBudget';
import { PerfMonitor, installPerfHandle } from './perfMonitor';
import { PhysicsProbe } from './physicsProbe';
import { alignDirtMeshToHeightField, createWheelGuard } from './wheelGuard';
import { LIGHT_RIG, LightRig, applyLightRig, installHeightFog, applyNightBackdrop, aimSubjectKey, lightTheBowl, punchHeroReflections } from './lighting';
import { rolloverAssistStep } from './rolloverAssist';
import { batchWheels, mergeStaticByMaterial, mergeSummary, weldMirrorMaterials } from './truckMerge';
import type { WheelBatch } from './truckMerge';
import { Race, installRaceHandle } from './racing';
import {
  bootElapsed, bootStage, bootSoftBeat, installBootHeartbeat, keepAlive, bootState, bootBar,
  bootBarPct, bootStagePct, bootStageBase,
} from './bootProgress';
import { DamageModel, newDamageInput, loadDamageEnabled, saveDamageEnabled, DAMAGE, onDamageEnabledChange,
  failedSubsystems } from './damage';
import { shellImpact, shellStep, repairShell, shellSummary, settleShellDebris,
  shellPanelBytes, shellDebrisSnapshot, replayShellApply, replayDebrisApply,
  shellState, shellDebrisState } from './shellDamage';

const FIXED_DT = 1 / 120;
/**
 * The step length the loop is stepping RIGHT NOW: 1/120 s everywhere except the Low/`performance`
 * preset, which steps at 1/60 s (see `QualityPreset.stepHz` and docs/PERF-pass7.md §1).
 *
 * Everything below is written against `fixedDt`, so the two things that are per-STEP rather than
 * per-second move with it: the accumulator drain (and the interpolation alpha), and the step
 * count arithmetic (`owedSteps`, `CARRY_STEPS` is kept as a TIME, not a count). The vehicle model
 * takes the same number through `setTruckStepDt()` in truck.ts, which dt-scales its per-step
 * constants, so handling is unchanged — verified against the 120 Hz path in docs/PERF-pass7.md.
 */
let fixedDt = FIXED_DT;
/** Step rate the loop is stepping at, Hz (120, or 60 on the Low preset). */
let fixedHz = 120;

// ---------------------------------------------------------------------------
// Pacing: the sim must always keep real time on a slow device.
//
// The old loop capped the catch-up at 3 steps/frame (25 ms of sim), so a phone rendering
// at 20-25 fps only ever advanced 25 ms per 40-50 ms frame: measured simTime/wallTime
// 0.47-0.59 under 4x CPU throttling. Worse, the clamp did not discard the excess — the
// accumulator grew without bound and `acc / FIXED_DT` fed to applyInterpolatedTransform()
// (which extrapolates linearly) threw the rendered truck tens of metres off the body, which
// is what "I drop through the bottom of the ground then pop back up" actually was: measured
// root y -9.6 m while the body was still at y 1.83 m on the dirt.
//
// The rules now:
//  - the step cap is a *safety* ceiling (spiral-of-death guard), not a pacing policy:
//    up to MAX_STEPS_PER_FRAME steps, but never more than the per-frame physics budget;
//  - the accumulator is clamped at MAX_ACC and whatever is thrown away is counted in
//    droppedTime, so a stall can only ever cost MAX_ACC of sim, never the frame rate;
//  - the interpolation alpha is clamped to [0, 1]: the visual truck may lag the body by a
//    step, it may never be extrapolated past it.
// ---------------------------------------------------------------------------
/** Hard ceiling on physics steps in one frame (spiral-of-death guard, not a pacing policy:
 *  the wall-clock budget below is what actually limits the catch-up). 32 steps is 267 ms of
 *  sim: enough that a whole MAX_ACC backlog (250 ms) can be repaid in one frame instead of
 *  being thrown away. Measured at 4x CPU throttle on a 390x844 phone viewport: the step cap
 *  was being hit (stepsMax 16 with the old 16) on every boot / preset-change hitch, and each
 *  such frame lost the time it could not simulate — 2.5 s of sim time dropped in the first
 *  8 s of play, i.e. the "physics is too slow at the start" report. */
const MAX_STEPS_PER_FRAME = 32;
/** Wall-clock budget for the catch-up inside one frame (ms). It is a share of the measured
 *  frame time, clamped: a slow frame may spend up to the max, a healthy one decays to the min.
 *  Measured on this project: one step costs 0.13 ms at 1x CPU and ~0.85-2.3 ms inside a real
 *  frame at 4x CPU throttle (0.94 ms of it Jolt itself), so 18 ms buys the ~7.8 steps a 46 ms
 *  frame needs to hold real time — but only up to a 45 ms frame, because the cap bound
 *  (18/0.4 = 45 ms) and every slower frame lost sim time. A 50 % share with a 120 ms ceiling
 *  pays for whatever the frame can afford: 29 steps of catch-up on a 240 ms frame. The budget
 *  is a CEILING, never a
 *  target: the loop still stops the moment the accumulator is empty, so a healthy frame costs
 *  one step and nothing else, and physics can never take more than half of a slow frame
 *  (that is what keeps a slow frame from spiralling). On a 60 fps desktop the budget decays to
 *  4 ms and the loop takes its 2 steps in 0.3 ms — nothing about the 120 Hz stepping changes. */
// The 120 ms ceiling only binds on frames slower than 240 ms (share 0.5): measured at 4x CPU
// throttle next to a loaded machine one step cost 4.3 ms, so a 60 ms budget could only buy 14
// steps = 117 ms of sim per 156 ms frame — sim rate 0.75 and the play feels slow-motion, which
// is the phone report. 120 ms lets a 240 ms frame pay for its own 29 steps.
// (pass 6) the old `frameMsNow * PHYSICS_BUDGET_SHARE` term is gone: on a frame that was already
// late it asked for MORE catch-up, which is the spiral. What bounds a frame now is the step count
// (`QualityPreset.maxStepsPerFrame`, 4 on the phones) plus this budget, and the steps a frame cannot
// afford are CARRIED into the next one (`CARRY_STEPS`) instead of being thrown away.
const PHYSICS_BUDGET_MIN_MS = 4;
const PHYSICS_BUDGET_MAX_MS = 120;
/**
 * THE MOST OF A FRAME PHYSICS MAY EVER TAKE (fraction of the frame's own wall-clock interval).
 *
 * The catch-up budget above is measured in milliseconds and is derived from an EMA of the step
 * cost, which LAGS a spike: ploughing a crush pile at 6x CPU throttle the step cost has a 4.8 ms
 * mean and a 34.8 ms p95, so an EMA-derived budget cut one frame in four off after 1-2 of the 4
 * steps its own interval was worth and threw the sim time away (the slow-motion report). A share
 * of the frame cannot lag: it is exactly "physics may not cost more than half of this frame",
 * which is the same guarantee the old `frameMsNow * PHYSICS_BUDGET_SHARE` term was reaching for —
 * except it is a CEILING on the catch-up loop, not a grant of extra work, and the steps a frame
 * owes (ceil(dt / fixedDt), capped by the preset) run underneath it.
 */
const PHYSICS_SHARE_MAX = 0.5;
/** Most unsimulated time the accumulator will ever carry (s). Beyond this we drop time on
 *  purpose instead of falling further behind. */
const MAX_ACC = 0.25;
/** Fixed steps of unaffordable sim a frame may hand to the next one (see stepFrame).
 *  12 = 100 ms. Measured: 3 steps dropped 0.40 s in a 40 s 4x run (sim 0.990) and 6 steps still
 *  dropped 3.6 s at 6x (sim 0.909) — every drop was the carry clamp firing after a 150-190 ms
 *  stall, not MAX_ACC. 12 steps lets the debt be repaid over the next three or four frames, each
 *  still capped at 4 steps, so the bound on one frame is unchanged. */
const CARRY_STEPS = 12;
/** The same ceiling as a TIME (s): 12 steps of 1/120 s = 0.1 s of sim a frame may hand on. The
 *  step length is per preset now (60 Hz on the Low preset), so the carry has to be a time or the
 *  debt a 60 Hz frame could carry would double to 200 ms. */
const CARRY_TIME_S = CARRY_STEPS * FIXED_DT;
/** Longest frame delta we will believe (s) — a tab switch or breakpoint must not teleport time. */
const MAX_FRAME_DT = 0.5;

// ---------- simulation clock instrumentation (debug/verification only) ----------
/** Seconds of *simulated* time stepped since boot (sum of every fixed step's dt). */
let simClock = 0;
/** Total physics steps taken since boot. */
let physicsSteps = 0;
/** Seconds of accumulator time thrown away because the per-frame step cap was hit. */
let droppedTime = 0;
/** Physics steps taken in the most recent frame / the most in any frame since boot. */
let frameSteps = 0;
let frameStepsMax = 0;
/**
 * True on the FIRST fixed sub-step of a frame, false on the rest: it gates the crush vertex-warp
 * budget so the FRAME_VERTS allowance is spent once per frame instead of once per step (see
 * arena.cars.update in src/crush.ts and docs/PERF-pass8.md).
 */
let crushWarp = true;
/**
 * The sim-rate governor (src/simBudget.ts). It owns ONE decision: should this device step the
 * simulation at the preset's rate (120 Hz) or at the slower 60 Hz floor, given the sim rate it
 * has actually been achieving. `onChange` is wired to applyStepRate() in the boot scope.
 */
const simBudget = new SimBudget();
/** How often the under-terrain safety net has lifted the truck back onto the dirt. */
let safetySnaps = 0;
/** Smoothed frame interval (ms) — drives the per-frame physics budget. */
let frameMsEma = 16.7;
/** Wall clock spent in the physics loop last frame (ms) and the budget it was allowed. */
let framePhysicsMs = 0;
let frameBudgetMs = PHYSICS_BUDGET_MIN_MS;
/**
 * Smoothed wall-clock cost of ONE 1/120 s step (ms). Measured on the 4x-throttled phone proxies:
 * 1.2 ms in a quiet frame, 4-6 ms inside a heavy one, because the CPU throttle is per task and
 * the step shares the frame with everything else. The catch-up budget below is derived from it
 * so a frame can always pay for the steps it actually owes — a fixed cap (12 ms) bound on
 * ordinary 25 ms frames and cost 4-5 % of sim time (sim rate 0.95: the "everything feels slow on
 * the phone" symptom), which is the one thing that must never move.
 */
let stepMsEma = 0;

/** Chase-camera tuning. */
const CAM_DIST = 12.4;
const CAM_HEIGHT = 4.9;
const CAM_LOOK_AHEAD = 4.6;
const CAM_LOOK_Y = 1.9;
/** Air between the chase lens and the seat deck under it when it has to lift over the stands. */
const CAM_STANDS_CLEAR = 1.1;
const CAM_FOV_BASE = 58;
const CAM_FOV_SPEED_GAIN = 0.22;
const CAM_FOV_SPEED_CAP = 40; // mph
/**
 * Vertical FOV the lens eases to when the chase camera is NOT driving it (menu orbit, onboard).
 * The chase cam is 58 -> ~67 with speed (above); onboard and the menu rest at 62.
 */
const CAM_FOV_REST = 62;
/**
 * ONBOARD (in-car) lens — the player asked to see more around them from the driver's seat, so the
 * in-car view eases to a much wider lens than the chase rest: 62 -> 80 deg vertical (at 16:9 that
 * is ~112 deg horizontal, and in phone portrait ~50 deg instead of ~31). The chase camera is
 * untouched: it still runs CAM_FOV_BASE .. +speed.
 *
 * A wider lens alone was NOT enough: the old eye (local 0, 1.58, 0.50) sat in the middle of the
 * cab, so the roof/pillars/shell filled 60-70 % of the frame at 62 AND at 82 (measured from
 * screenshots — the truck clipped the lens at every FOV). The eye is now at the windscreen
 * (0, 1.66, 0.95: 8 cm up, 45 cm forward, still under the 1.90 roof line): at 80 deg the truck's
 * own structure covers 0 % of the sky/horizon and only the hood across the bottom ~20-30 % of the
 * frame, which reads as a normal wide cockpit/hood view.
 */
const CAM_FOV_ONBOARD = 80;
/**
 * The driver's eye in the truck's own frame (metres: `y` up from the frame origin, `z` forward
 * toward the nose). It used to be (1.66, 0.95) — AT THE WINDSCREEN: a hood-cam, only the bonnet
 * along the bottom of the frame and no cab around the view (the player: "sink the in car camera
 * into the body a little bit more so that it's closer to an actual seated position in the truck
 * instead of being on the windshield"). These numbers are back in the cab and a touch lower, and
 * they are the deepest the eye can go without the body getting in the way: measured on Allegiant
 * with the eye at (1.63, 0.80) the truck covers 25-30 % of the frame (the bonnet along the bottom,
 * the ground and the ramps ahead clear); at (1.58, 0.62) the cowl/roll bar crosses the frame at
 * 65 % down from the top and cuts the terrain you are driving over in half, which is why it stops
 * here. Screen coverage at the old windscreen eye was 15-20 %.
 */
const CAM_EYE_Y = 1.63;
const CAM_EYE_Z = 0.80;
/** Landing shake: peak metres of jitter for a full-strength impact. */
const CAM_SHAKE_MAX = 0.16;
const CAM_SHAKE_DECAY = 7;

/** Knock-up dust budget: hot loops at 120 Hz must not flood the particle pool. */
const MAX_PUFFS_PER_STEP = 2;
// ---- ACTIVE DIRT: the normalisers the rut / roost / spray emitters read (afterStep) -----------
// docs/GRAPHICS-DIRT.md §3. Each is a measured physical quantity, not a feel knob, so retuning
// the vehicle does not silently retune the dirt.
/** N: one corner's share of a parked 5.4 t truck (TRUCK.mass 5443 x g / 4). suspDiag.gas is in N. */
const WHEEL_LOAD_REF = 13350;
const WHEEL_LOAD_INV = 1 / WHEEL_LOAD_REF;
/**
 * RUT DEPTH PER METRE WORKED (metres of furrow per metre of dirt the tyre works, at load 1).
 * A rolling tyre leaves ~2 cm on its first pass at DIG_ROLL_M 0.05; a spinning one scrubs 5x the
 * metres at twice the rate, which is what carves a burnout hole.
 */
const DIG_ROLL_M = 0.030;
const DIG_SLIP_M = 0.10;
/** Metres a hard-stop touch digs before the impulse scaling, and what a full bottom-out adds. */
const DIG_STOP_BASE = 0.012;
const DIG_STOP = 0.05;
/** The wider, shallower dish a bottom-out leaves around that hole (radius 1.1 m). */
const DIG_STOP_WIDE = 0.03;
/** N s of hard-stop impulse (suspDiag.stop) that counts as a full-strength bottom-out. Measured:
 *  a 3 m drop onto the dirt put 3 545 N s into one corner, a re-contact on the bump stop 820 N s. */
const STOP_REF = 600;
const STOP_INV = 1 / STOP_REF;
/** Refractory after a bottom-out burst, seconds (see the edge latch in afterStep). */
const STOP_COOLDOWN = 0.35;
/** shaftVel (m/s) x travel frac that reads as "this corner is being squashed" (1.0). */
const SHEET_GAIN = 1.4;
/** Below this a corner is not compressed enough for anything to sheet off it. */
const SHEET_MIN = 0.12;
/** Slip ratio above which a tyre is spinning rather than gripping, and the m/s gate for roost. */
const ROOST_SLIP_MIN = 0.15;
const ROOST_SPEED_MIN = 4;
/** Roost strength: per unit of slip, for a fast rolling tyre, and per unit of load over 1.0. */
const ROOST_SLIP = 0.55;
const ROOST_ROLL = 0.20;
const ROOST_LOAD = 0.25;
/** Bottom-out + sheet-off particles a single step may add (the roost has its own MAX_PUFFS). */
const MAX_EVENT_PUFFS = 8;
/**
 * Event emitters stand down above this share of the dust cap. The sheet-off is a continuous
 * emitter so it yields early (0.8, the bar emitSpinRing already uses); a bottom-out is a rare
 * EDGE event and only needs the pool to have room for 5-12 puffs, so it yields last (0.97) —
 * measured: a sustained burnout fills all 1 400 slots, and the bottom-out burst has to still land
 * while the truck is working the dirt hard.
 */
const DUST_ROOM = 0.8;
const DUST_ROOM_EVENT = 0.97;
/** Per-STEP -> per-SECOND conversions for the two visual things the fixed step drives, kept in
 *  step with `fixedDt` by syncStepRate(): `stepScale` scales the rut depth per stamp (1 at 120 Hz,
 *  2 at 60 Hz) and `puffPerWheel` the puffs a contacting tyre throws (so the roost is the same
 *  density per second at either rate). */
let stepScale = 1;
let puffPerWheel = 1;
let maxPuffsPerStep = MAX_PUFFS_PER_STEP;

// ---------------------------------------------------------------------------
// Driver assist. This is driver behaviour, not a cheat: nothing here adds grip,
// power or traction. It only reshapes the value handed to truck.drive() and, in
// the air, adds a body torque. The raw Inputs state is never touched.
// ---------------------------------------------------------------------------

/** Rocking maneuver: throttle pulses that rock the truck off whatever it is hung up on. */
const ROCK_STUCK_SPEED = 1.5;        // m/s — below this the truck is going nowhere
const ROCK_THROTTLE_MIN = 0.5;       // |forward| that counts as the driver asking to move
const ROCK_SLIP_MIN = 0.35;          // wheelSlip above which a grounded tire is spinning, not gripping
const ROCK_CREEP_SPEED = 0.8;        // m/s — throttle held this slow for ROCK_CREEP_TIME also means stuck
const ROCK_CREEP_TIME = 1.2;         // s of held throttle at creep speed before the rock starts
/**
 * mph under which brake + throttle is the CONVERTER PRELOAD (docs/CONVERTER-PRELOAD.md), not a
 * stuck truck: the rock assist stands down so it cannot kick the truck out of a held power-brake.
 * Same 1.5 mph the hold itself uses (src/truck.ts PRELOAD_MAX_MPH).
 */
const POWER_BRAKE_ROCK_SPEED = 1.6 * 0.44704;
const ROCK_PROBE_TIME = 0.6;         // s between progress checks
const ROCK_PROBE_MIN_DIST = 0.6;     // m the truck must cover in that window to count as moving
const ROCK_PROBE_GRACE = 1.2;        // s of held throttle before the progress check may call it stuck
const ROCK_GROUND_GRACE = 0.3;       // s since the last wheel contact: no rocking in mid-air
const ROCK_HALF_CYCLE = 0.95;        // s per leg (one forward, then one reverse)
const ROCK_AMPLITUDE = 0.85;         // drive magnitude passed to truck.drive() on each leg
const ROCK_FREE_SPEED = 2.5;         // m/s — the truck is free again, stop rocking
const ROCK_FREE_TIME = 0.2;          // s of *sustained* speed above that before the rock lets go
const ROCK_FREE_DIST = 1.5;          // m of ground covered since the rock started also means free
const ROCK_HOLDOFF = 0.4;            // s of quiet after a successful escape
const ROCK_CUE = 'ROCKING';          // banner text (shares #msg with the replay banner)

/**
 * Air pitch control: the wheels' torque reaction that a raycast vehicle never sees.
 *
 * A raycast vehicle applies thrust at the contact patch and gives the chassis NO axle reaction
 * torque, and off the ground it gives no pitch authority at all — which is why the truck would
 * not rotate in the air. Measured on the Allegiant miniflip ramp (the arena's backflip kicker,
 * 20.07 / 29.32, 1.80 m crest), full throttle at 120 Hz:
 *   approach 45 mph: pitch on the way up 89 deg, pitch rate at the lip 1.5 rad/s, air 2.7 s
 *   approach 30 mph: pitch 42 deg, rate 1.5 rad/s, air 1.0 s
 *   assist torque applied in the air: 0 N·m for the whole flight (the rate is already over the
 *   1.2 rad/s cap, so the fade closed the valve completely)
 *   a full backflip needs 2*pi in the air: 6.3 rad / 2.7 s = 2.3 rad/s, i.e. 4-6 rad/s of pitch
 *   rate as a real truck does it. 1.2 rad/s could never get there whatever the air time.
 * The body's pitch inertia measured 6 100 kg·m² (20 kN·m about its own X for one 1/120 s step
 * gave 0.0273 rad/s), so the numbers below are:
 *   AIR_PITCH_TORQUE 22 kN·m -> 3.6 rad/s² : the rate goes 1.5 -> 4.0 rad/s in 0.7 s
 *   AIR_PITCH_RATE_CAP 4.0 rad/s (229 deg/s, the low end of a real backflip's 4-6 rad/s)
 * which rotates 360 deg in a 1.8 s flight and 490 deg in 2.6 s — so it takes a fast run at the
 * ramp (a short run-up gives 1.0 s of air = 200 deg and lands on the wheels: no flip). Between
 * the ramp, the cap and the fade the assist cannot tumble the truck on its own; brake/reverse
 * gives the same authority the other way, so the driver stops the rotation to land it.
 */
const AIR_PITCH_TORQUE = 22000;      // N·m at full driver input (pitch inertia measured 6.1k kg·m²)
const AIR_PITCH_RATE_CAP = 4.0;      // rad/s — the assist fades to nothing as the rate reaches this
const AIR_PITCH_DEADZONE = 0.05;     // input below this does nothing

/**
 * Standing-start throttle ramp so the tires hook up instead of instantly spinning.
 *
 * It is a LAUNCH ramp, not a pedal filter: it only ever applies from a standstill (below
 * LAUNCH_STANDSTILL_SPEED) and only to the forward pedal. 0.25 s was 2-4x too long for a BLIP —
 * a 120 ms stab ended at k = 0.48, so the driver's 0.42 pedal reached the engine as 0.20 throttle
 * and the truck barely cleared idle (measured 2,921 rpm, and only 175 ms after the key was already
 * up). docs/ENGINE-RESPONSE-RESEARCH.md: a real blip is a 100-300 ms throttle gesture, so the ramp
 * has to be over inside one. 0.08 s is 5 frames at 60 Hz, so a 120 ms stab ends at k = 0.94 and the
 * same stab now hands the engine 0.771 throttle (measured; the pedal filter in inputs.ts carries
 * the rest). The ramp still does its job on a standing start: the launch is grip-limited, not
 * ramp-limited — measured on the flat lane (truck.ts held fixed, 120 Hz), live key path before ->
 * after: 0-28 2.042 -> 2.008 s (a step pedal gives 2.000 s either way, i.e. the live path now
 * launches as quickly as the physics allows), 0-45 3.717 -> 3.758 s, 5 s 57.95 -> 57.66 mph, 1->2
 * shift at 35.1 mph, 6 limiter clips per launch, tyre slip 2.45 -> 2.56, no speed drop anywhere in
 * the 5 s (the truck does not light the tyres up any harder, and it is not jittery).
 */
const LAUNCH_RAMP_TIME = 0.08;       // s from zero to full throttle
const LAUNCH_STANDSTILL_SPEED = 0.6; // m/s — above this the truck is already rolling

/** Strength (0..1) of the most recent landing, consumed by the camera shake. */
let lastLandImpact = 0;

const bootErr = document.getElementById('bootErr') as HTMLElement;

/**
 * A boot stage: the splash's bar + label and the watchdog's hard beat.
 *
 * The DOM write lives in src/bootProgress.ts (`bootBar`) because the boot is no longer the only
 * writer: the texture streams that the boot now WAITS for (the track's paint atlas, its dirt and
 * apron maps) report their own byte progress into the same bar. That function is monotonic, so
 * the bar can never be pulled backwards by a late write from a download that started earlier.
 */
function progress(pct: number, label: string) {
  // bootStagePct (not bootBar): it also records the boot's own stage percent, which is the base
  // the streaming texture downloads map their byte progress onto (src/bootProgress.ts).
  // Heartbeat: this is what the inline watchdog in index.html listens to. It used to be a fixed
  // 15 s wall clock, so a cold iPhone that was still downloading was told "the game did not start
  // (last step: loading wreck models…)" while it was in fact still working. The watchdog now only
  // fires when nothing has reported progress for 15 s AND the main thread was idle (see
  // src/bootProgress.ts).
  bootStagePct(pct, label);
}

/**
 * Hand the main thread back for one turn.
 *
 * The boot is one long synchronous run of construction — arena, props, colliders, truck, shader
 * warm-up, HUD — and while it runs a phone can neither repaint the splash, nor run the inline
 * watchdog's poll, nor report anything. Yielding a macrotask between the heavy phases costs
 * ~nothing (measured: 0-1 ms) and buys three things: a splash that actually shows the stage it
 * is on, watchdog ticks that arrive on time instead of being swallowed by the block, and — with
 * a bootStage() beat on both sides of each gap — a stall verdict that can only be about a real
 * hang.
 *
 * A timer, not requestAnimationFrame: rAF waits for a composite, and on a 6x-throttled phone
 * proxy that is 0.5-1 s per call — a delay in the boot for a splash nobody is reading. A task
 * boundary is all the watchdog, the HUD write and the paint need.
 */
function yieldToUi(ms = 0): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms > 0 ? ms : 0); });
}

/**
 * Heartbeats for the arena build.
 *
 * `arena.ready` reports nothing of its own: terrain.json, props.json, the prop GLB downloads,
 * the height-field collider, the prop colliders and `mergeStaticProps` are awaited network work
 * plus long synchronous blocks, and a phone sits in there for 10-20 s. The last label on screen
 * is then whatever small GLB finished last — "loaded track/trenchbox.glb" is what a player saw
 * while the truck body and the props were still coming in.
 *
 * The counters below are the arena's OWN, so a beat means something really happened:
 *   - terrain.loaded flips  -> the height field and its Jolt collider are in;
 *   - props.colliders grows -> the prop colliders are being built;
 *   - props.ready flips     -> placements, polish and the static merge are done;
 *   - scene.children count  -> something was added to the scene.
 * Nothing moving = no beat, which is exactly what keeps a genuine hang fatal.
 */
function watchFieldBuild(arena: Arena, scene: THREE.Scene): () => void {
  let terrain = false, colliders = 0, ready = false, children = scene.children.length;
  const timer = setInterval(() => {
    try {
      const t = arena.terrain;
      if (t && t.loaded !== terrain) {
        terrain = t.loaded;
        bootStage(terrain ? `dirt collider in (${t.sampleCount} samples)` : 'flat dirt floor');
        return;
      }
      const p = arena.props;
      const n = p && p.colliders ? p.colliders.length : 0;
      if (n !== colliders) {
        colliders = n;
        bootStage(`prop colliders ${n}`);
        return;
      }
      if (p && p.ready !== ready) {
        ready = p.ready;
        if (ready) bootStage('props placed and merged');
        return;
      }
      const c = scene.children.length;
      if (c !== children) {
        children = c;
        bootStage(`field built (${c} objects)`);
      }
    } catch { /* the arena is the game's, the beat is not */ }
  }, 1000);
  return () => { clearInterval(timer); };
}

// ---------------------------------------------------------------------------
// Boot failure handling — the contract with the inline watchdog in index.html.
//
// The splash used to be dismissed by exactly ONE line at the bottom of main(): anything that threw,
// stalled or never resolved before it left a near-black full-screen panel covering the page for
// ever, which is the "the tracks button just opens a blank page" report. Two rules now:
//
//   - every failure reaches the user. `window.__MJBOOT` (inline in index.html, so it also runs
//     when the bundle itself never arrives) dismisses the splash and shows the reason with RETRY /
//     ALLEGIANT 2026 FREESTYLE buttons, and does the same on its own 15 s timeout when
//     `window.__MJ` never appeared at all;
//   - a track that cannot be built is not a dead end: the failure is remembered, the stored track
//     is reset to the shipped one and the page reloads once, so the player drives instead of
//     reading a stack trace. The next boot names what failed in the banner.
// ---------------------------------------------------------------------------
interface BootGuard {
  done(): void;
  fail(reason: string, msg?: string): void;
  banner(show: boolean, title?: string, msg?: string, why?: string): void;
  /** Heartbeat (index.html): `soft` = a request is in flight, nothing has finished yet. */
  progress?(name: string, soft?: boolean): void;
  /** The watchdog's live state (stall clock, stage, elapsed) for the boot checks. */
  readonly state?: {
    done: boolean; failed: boolean; why: string; stage: string;
    elapsedMs: number; sinceProgressMs: number; received: number; warned: boolean;
    stages: [number, string][];
  };
}
/** The inline watchdog from index.html (null on a stale cached page without it). */
function bootGuard(): BootGuard | null {
  return ((window as any).__MJBOOT as BootGuard | undefined) ?? null;
}

/** sessionStorage flag: the one fall-back-to-default reload already happened in this tab. */
const FALLBACK_FLAG = 'mj-boot-fallback';
function fallbackTried(): boolean {
  try { return sessionStorage.getItem(FALLBACK_FLAG) === '1'; } catch { return false; }
}
function markFallbackTried(): void {
  try { sessionStorage.setItem(FALLBACK_FLAG, '1'); } catch { /* ignore */ }
}

/**
 * The track's name everywhere the page used to hard-code "Allegiant Stadium": the boot splash
 * subtitle, the menu subtitle and the HUD title. Called as soon as meta.json resolves, so the
 * splash already names the track the player picked from TRACKS.
 */
function applyTrackText(name: string): void {
  const set = (id: string, text: string) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const pretty = name || 'Allegiant 2026 Freestyle';
  set('bootTrack', pretty.toUpperCase());
  set('menuTrack', pretty);
  set('titleTrack', pretty);
}

/**
 * The truck's name in the HUD title / in-run banner. It was HARD-CODED in index.html
 * (`<span id="titleTruck">Son-uva Digger</span>`) and nothing ever wrote it, so the banner named
 * the default truck whatever the player had picked in the garage. The name now comes from the
 * SELECTED truck def (src/trucks.ts `selectedTruckName()`, which reads the catalog row for the
 * current selection — the career override included), never from the truck root object's name
 * (`createTruck()` labels that `'Son-uva Digger'` unconditionally; it is an authoring label for
 * the scene graph, not a display source).
 *
 * Called at boot and on every `onTruckChange`, so a garage pick repaints the title immediately.
 */
function applyTruckText(): void {
  const el = document.getElementById('titleTruck');
  if (el) el.textContent = selectedTruckName();
}

/** First line of an error, for the failure note stored across the fall-back reload. */
function firstLine(e: unknown): string {
  const raw = e && (e as any).stack ? String((e as any).stack) : String(e);
  return raw.split('\n')[0].slice(0, 200);
}

/** Surface a boot failure on screen. Never leaves the splash covering everything. */
function bootFail(e: unknown, trackId: string): void {
  const raw = e && (e as any).stack ? String((e as any).stack) : String(e);
  console.error('[boot] failed to start', e);
  if (bootErr) bootErr.textContent = raw;
  const bootTxtEl = document.getElementById('bootTxt');
  if (bootTxtEl) bootTxtEl.textContent = 'failed to start';
  bootGuard()?.fail(raw,
    `Loading ${trackId} did not finish. Tap RETRY to try again, or switch to Allegiant 2026 Freestyle.`);
}

// ---------------------------------------------------------------------------
// Optional sibling modules (tuning store, tuning panel, garage overlay, truck
// catalogue). They are resolved through import.meta.glob, which simply yields
// no entry for a file that does not exist yet — a missing module can therefore
// never break the build, the dev transform or the boot. Every call site is
// guarded and falls back to the old behaviour: the plain start button still
// starts the event, 'T' becomes a no-op, and the truck simply keeps its defaults.
// ---------------------------------------------------------------------------

/** Relative paths of the optional modules, exactly as import.meta.glob keys them. */
const SIBLING = {
  tuning: './tuning.ts',
  tuningUi: './tuningUi.ts',
  garage: './garage.ts',
  trucks: './trucks.ts',
  careerUi: './careerUi.ts',
} as const;
type SiblingKey = keyof typeof SIBLING;

const siblingLoaders = import.meta.glob([
  './tuning.ts', './tuningUi.ts', './garage.ts', './trucks.ts', './careerUi.ts',
]) as Record<string, () => Promise<any>>;

/** Resolved modules (null = looked up and absent, so we never ask twice). */
const siblingModules = new Map<string, any>();
const siblingLoads = new Map<string, Promise<any>>();

/** Lazily import an optional sibling module; resolves null when it is not there. */
function loadSibling(key: SiblingKey): Promise<any> {
  const path = SIBLING[key];
  if (siblingModules.has(path)) return Promise.resolve(siblingModules.get(path));
  const inFlight = siblingLoads.get(path);
  if (inFlight) return inFlight;
  const loader = siblingLoaders[path];
  if (typeof loader !== 'function') {
    siblingModules.set(path, null); // the file does not exist (yet)
    return Promise.resolve(null);
  }
  const p = loader()
    .then((m) => { const mod = m ?? null; siblingModules.set(path, mod); return mod; })
    .catch((e) => {
      // A module that exists but fails to load must not take the show down with it.
      console.warn(`[main] optional module ${path} unavailable`, e);
      siblingModules.set(path, null);
      return null;
    })
    .finally(() => { siblingLoads.delete(path); });
  siblingLoads.set(path, p);
  return p;
}

/** Live tuning store from `./tuning` once loaded (null while absent). */
let tuningStore: any = null;
/** True while the tuning overlay is open — mirrors the panel where it can tell us. */
let tuningPanelOpen = false;

/** True when a keyboard event came from a text field, so shortcuts must not steal it. */
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return el.isContentEditable === true;
}

async function main() {
  /** False until the driver-assist block further down has been constructed. resetTruck() runs
   *  once at boot, before `assist` exists, and touching it there is a TDZ throw: declaring this
   *  with `let` further down (next to the assist block) crashed the boot with
   *  "Cannot access 'assistReady' before initialization". `var` is hoisted-initialised. */
  var assistReady = false;
  /** The last pose the one canonical spawn helper wrote (also `__MJ.spawn()`), for the probes.
   *  `var` for the same reason as assistReady: resetTruckTo() runs once at boot, before this
   *  point in main() has executed. */
  var lastSpawnPose: {
    x: number; y: number; z: number; headingDeg: number;
    groundY: number; relief: number; upY: number;
  } | null = null;
  /** Every upright-invariant reading this session (see checkUpright / `__MJ.upright()`). */
  var uprightLog: Array<{ where: string; ok: boolean; upY: number }> = [];

  progress(8, 'starting engine…');
  // Every finished texture / GLB resets the watchdog's stall clock from here on: three's
  // DefaultLoadingManager is what every loader in the game reports to (src/bootProgress.ts).
  installBootHeartbeat();
  // Cache BEFORE any loader runs: this is what keeps the boot from fetching the same url twice
  // (the hero truck body, the wreck GLBs and the track atlas are each asked for by more than one
  // system — with the cache on, the second ask is a hit).
  THREE.Cache.enabled = true;
  // THE CRUSH-WRECK GLBS START DOWNLOADING HERE, at the top of the boot, so they overlap all of
  // it (taxi 2.7 MB, bus 1.3 MB, police 1.2 MB, fire truck 0.1 MB). They used to be attached to
  // the arena AFTER the first frame (`attachDeferred`), i.e. the wrecked cars popped into the
  // field while the player was already looking at it — the same class of bug as the paint. They
  // are now AWAITED before the splash comes down (`attachWrecks` further down): 20 wrecks stand
  // on the dirt the menu camera orbits, so they are part of "the track looks right".
  const carModelsPromise = loadCarModels([
    './assets/models/crush-taxi/taxi.glb',
    './assets/models/crush-police/police.glb',
    './assets/models/crush-bus/bus.glb',
    './assets/models/crush-firetruck/firetruck.glb',
  ]);
  // The track is resolved first so its name is on screen for the whole boot (splash subtitle,
  // menu subtitle, HUD title): its meta.json is ~1 kB and the arena needs the same object below.
  const trackId = selectedTrackId();
  // THE TRACK'S PAINT IS PART OF THE BOOT NOW (see src/trackDecals.ts and the `deferDecals`
  // note at createArena below). Its atlas PNGs are 4-15 MB per track, so the download starts
  // HERE, in parallel with Jolt, the arena, the props and the truck, and the boot AWAITS it
  // before the splash comes down: the player used to get the menu (and a startable run) while
  // the dirt was still unpainted, which is the report "sometimes I can load into the game before
  // the texture of the paint for the track loads in". The download streams its bytes into the
  // splash's own bar ("loading track paint · 47 %"), so a slow link keeps an honest, moving
  // loader up instead of a stalled one. Failures are handled where the paint is built.
  preloadTrackDecals(decalsUrl(trackId));
  const trackPromise = loadTrackDef(trackId);
  void trackPromise
    .then((def) => applyTrackText(trackDisplayName(def, trackId)))
    .catch(() => applyTrackText(trackDisplayName(null, trackId)));
  // Jolt's wasm is the one big single file nothing else can report on: soft beats keep the
  // watchdog from calling a slow cold download a hang (45 s ceiling, see index.html).
  const beatPhysics = keepAlive(3000);
  let ctx: PhysicsCtx;
  try {
    ctx = await initPhysics();
  } finally {
    beatPhysics.stop();
  }

  progress(24, 'loading textures…');
  /**
   * The one place a viewport size is read from. On iOS Safari the JS geometry getters
   * (`window.innerWidth/innerHeight`) can still report the PREVIOUS orientation for hundreds of
   * milliseconds after a landscape launch or a rotation, and a boot-time read of them sized the
   * canvas, the composer and the camera aspect for portrait (390x844) on an 844x390 screen —
   * nothing corrected it until the next rotate. The rect of `#app` (position: fixed; inset: 0) is
   * LAYOUT, so it is right the moment layout is; `visualViewport` and `innerWidth/innerHeight`
   * are fallbacks only, and the pair always comes from ONE source (mixing them is how you get a
   * 390x390 aspect).
   */
  function measureViewport(): { w: number; h: number; src: string } {
    const app = document.getElementById('app');
    const appW = app ? app.clientWidth : 0, appH = app ? app.clientHeight : 0;
    if (appW > 0 && appH > 0) return { w: appW, h: appH, src: 'app' };
    const vv: VisualViewport | null = typeof window.visualViewport === 'object' ? window.visualViewport : null;
    if (vv && vv.width > 0 && vv.height > 0) return { w: Math.round(vv.width), h: Math.round(vv.height), src: 'visualViewport' };
    const de = document.documentElement;
    if (de && de.clientWidth > 0 && de.clientHeight > 0) return { w: de.clientWidth, h: de.clientHeight, src: 'documentElement' };
    return { w: Math.max(1, window.innerWidth || 1), h: Math.max(1, window.innerHeight || 1), src: 'inner' };
  }
  const vpBoot = measureViewport();

  // Touch device flag for the CSS (body.mj-touch hides the keyboard reminder #hint, the same
  // thing `@media (hover: none) and (pointer: coarse)` does — the class is the fallback for a
  // browser that does not report the media features).
  try {
    const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (coarse || (navigator.maxTouchPoints || 0) > 1) document.body.classList.add('mj-touch');
  } catch { /* ignore */ }

  // ---------- the renderer: MSAA on the phones, SMAA on the desktop -----------------------
  // The phone preset renders straight to the canvas (bloom and SMAA both off — see
  // quality.usePost), so until now it had NO anti-aliasing at all: a 390x844 backing store with
  // `antialias: false` and no SMAA is a hard-edged 1280x720-era image, which is exactly the
  // "blocky PS2 game" the render was reported as. The desktop keeps SMAA (3 fullscreen passes)
  // and stays `antialias: false`, so its pixels are unchanged.
  //
  // On the phones the cheap AA is the CONTEXT's own multisampling: it is resolved in tile memory
  // on Apple's tile-based GPU (no extra bandwidth, no extra draw call, no fullscreen pass at all)
  // and costs the fragment shader nothing — MSAA multiplies coverage samples, not shading
  // invocations. (three always requests an alpha channel on the context — `alpha` in
  // WebGLRendererParameters does not reach `getContext` — and the scene background is an opaque
  // colour, so the compositor blends an all-opaque canvas; there is nothing to win there.)
  //
  // `antialias` has to be decided at context creation, which is why the device class is resolved
  // here rather than inside QualityManager (detectDevice is pure and reads the UA only).
  const deviceClass = detectDevice();
  const phoneContext = deviceClass !== 'desktop';
  const renderer = new THREE.WebGLRenderer({
    antialias: phoneContext,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  // updateStyle = false: the canvas stays CSS-sized (`canvas { width: 100%; height: 100% }` inside
  // #app), so a stale reading can never pin the ELEMENT to a wrong pixel size — inline px written
  // by setSize() override that rule and used to leave the canvas 390 px wide on an 844 px screen.
  // Only the drawing buffer and the camera aspect follow the measurement, and the delayed
  // re-checks in requestViewportSync() settle those.
  renderer.setSize(vpBoot.w, vpBoot.h, false);
  // ---- tone mapping: AgX, not ACES filmic ------------------------------------------------
  // ACES filmic clips a saturated livery to white in the highlights and tints the whole arena
  // with its own orange; AgX (three r187 has it, and OutputPass picks it up from this very
  // setting) keeps the HUE through the highlight rolloff — Grave Digger's green and Megalodon's
  // blue stay green and blue where ACES washed them out — and rolls the top end off instead of
  // clipping it, which is what the "photoreal" highlight shoulder actually is. It is also the one
  // change here that costs exactly nothing: same materials, same passes, same programs.
  //
  // The catch, and why LIGHT_RIG moved with it: AgX is a flatter curve (a 0.02 linear patch reads
  // 41/255 under AgX against 24/255 under ACES) and it is not comparable to ACES at the same
  // `toneMappingExposure` (ACES multiplies by exposure/0.6 inside its curve, AgX by exposure
  // alone). src/lighting.ts holds the retuned exposure plus the contrast / saturation that put
  // the dirt and the livery back where they were — measured against pixel means of the same
  // camera pose, not by eye.
  renderer.toneMapping = THREE.AgXToneMapping;
  // OutputPass does the tone mapping + sRGB encode on the desktop (the phone's materials encode
  // themselves), so the exposure is applied in both places from the same number.
  // The value lives in src/lighting.ts with the rest of the exposure decisions (see LIGHT_RIG);
  // installLightRig() below re-applies it together with every light's intensity.
  renderer.toneMappingExposure = LIGHT_RIG.exposure;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  document.getElementById('app')!.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  // Height fog is installed into three's fog chunks BEFORE any material compiles (phone included:
  // it is a few ALU ops in the existing shader, not a fullscreen pass). The flat colour is only
  // the first frame; loadMaterials' backdrop is replaced by the night bowl right after it loads.
  installHeightFog(scene);
  scene.background = new THREE.Color(0x07080e);

  const camera = new THREE.PerspectiveCamera(62, vpBoot.w / Math.max(1, vpBoot.h), 0.2, 400);
  camera.position.set(0, 6, -16);

  // ---------- the post graph (src/postFx.ts): render -> GTAO -> bloom -> AgX/sRGB -> SMAA -> film
  // One ordered chain with a per-pass gate table instead of the old `usePost` boolean, which was
  // all-or-nothing (bloom || smaa) and could not turn a single effect on for a single tier. The
  // order is not arbitrary: AO and bloom work on the linear HDR buffer that RenderPass leaves in
  // the composer's read buffer, OutputPass is the tone map + sRGB encode, and SMAA + the film
  // grade run on the display image (the 1-LSB dither has to be last, or the 8-bit output is
  // re-quantised after it and the banding comes back).
  //
  // `usePost` is the OR of the gates and is still false on both phone presets, so the phone path
  // is byte-for-byte what it was: `renderer.render()` straight to the canvas, MSAA from the
  // context, no composer round trip, no new draw calls.
  let postFx: PostFx | null = null;
  let composer: EffectComposer | null = null;
  let bloomPass: UnrealBloomPass | null = null;
  let smaaPass: SMAAPass | null = null;
  try {
    postFx = createPostFx({
      renderer, scene, camera,
      width: vpBoot.w, height: vpBoot.h,
      pixelRatio: renderer.getPixelRatio(),
      // The AO pass + the depth texture it reads are a DESKTOP-ONLY allocation: the phone never
      // runs the composer, so it must not pay the VRAM for a depth attachment it never samples.
      withAo: deviceClass === 'desktop',
      withVolumetric: deviceClass === 'desktop',
      bloom: { strength: LIGHT_RIG.bloomStrength, radius: LIGHT_RIG.bloomRadius, threshold: LIGHT_RIG.bloomThreshold },
      tuning: {
        filmContrast: LIGHT_RIG.filmContrast, filmSaturation: LIGHT_RIG.filmSaturation,
        filmVignette: LIGHT_RIG.filmVignette, filmGrain: LIGHT_RIG.filmGrain, filmDither: LIGHT_RIG.filmDither,
        gtaoRadius: LIGHT_RIG.gtaoRadius, gtaoBlend: LIGHT_RIG.gtaoBlend,
        hazeGain: LIGHT_RIG.hazeGain,
      },
    });
    composer = postFx.composer;
    bloomPass = postFx.bloomPass;
    smaaPass = postFx.smaaPass;
  } catch (e) {
    console.warn('[post] composer unavailable — rendering direct', e);
    postFx = null;
    composer = null;
    bloomPass = null;
    smaaPass = null;
  }

  /**
   * ---- VR (src/xr.ts) ------------------------------------------------------------------------
   * `vr` is the cockpit object; it is built further down, once the Inputs object and the quality
   * manager exist, and is null until then. `vrLoop` is TRUE while the XRSession owns the frame
   * loop: the flat `requestAnimationFrame(frame)` chain stands down (see frame()) and three's
   * WebXRManager loop drives the frames instead. Both are read once per frame and cost nothing.
   */
  let vr: VrMode | null = null;
  let vrLoop = false;

  /** Single render funnel: composer when available, plain forward render otherwise. */
  function render() {
    // ---- VR: straight to the XR eye buffers -----------------------------------------------------
    // While an `immersive-vr` session is presenting the COMPOSER IS NOT USED AT ALL: it renders one
    // eye's worth of a single target and it cannot be pointed at the XR swapchain, and its 20-odd
    // fullscreen passes (bloom's 5-level chain, OutputPass, SMAA's 3) would have to run twice per
    // headset frame. `renderer.render()` in XR mode does the stereo itself: WebGLRenderer swaps in
    // the WebXRManager's own ArrayCamera (one PerspectiveCamera per view, each with the headset's
    // projection matrix) and draws the scene once per eye into the layer's viewport. What is lost
    // is the bloom (nothing glows) and SMAA (the layer's own MSAA replaces it) — see src/xr.ts §2.
    if (vr && vr.active) {
      renderer.render(scene, camera);
      return;
    }
    // Every gate off means the composer is 2+ fullscreen copies for nothing, so the preset
    // decides: `usePost` is false on both phone presets. The materials tone-map (AgX) and
    // sRGB-encode themselves, so the image matches the desktop's OutputPass.
    if (postFx && quality.usePost) postFx.render();
    else renderer.render(scene, camera);
  }

  // ---------- NaN scrub for the post chain ----------
  // One NaN fragment does not stay one pixel: UnrealBloomPass blurs five mip levels, a NaN texel
  // is a NaN in every tap of the kernel that touches it, and each of those is the centre of the
  // next pass's kernel, so one non-finite colour from ANY source (a degenerate normal, a zero
  // area shard, a 1/0 in a warp, a bad HDR uniform) becomes a NaN composite over the whole screen
  // and the tone map then writes NaN for the entire frame — the black screen. Measured on this
  // machine: a single ~7 px quad painted NaN blacks out a 764x429 frame for 40 frames out of 40
  // (mean luminance 94.7 -> 0.00); the same quad painted red leaves the frame at 94.7.
  //
  // The geometric sources are fixed where they live (crushModels.ts repairs non-finite vertices
  // and publishes only finite normals). This is the guard that makes the PIPELINE immune to the
  // next one, and it costs nothing: the same passes, a few extra instructions each, no extra
  // fullscreen draw. Two stages are enough:
  //   - the bloom high-pass, where the HDR buffer enters the mip chain: scrub there and no NaN can
  //     ever be blurred, because every later tap is a linear combination of finite numbers;
  //   - SMAA's blend, the material that writes the canvas: scrub there and the pixels the bad
  //     geometry actually covered come out black for that frame instead of poisoning the encode.
  //
  // NOTE the test has to be `isnan`/`isinf`. The usual comparison trick — `if (!(s >= 0.0))` — is
  // rewritten by the GPU driver's fast-math (GLSL assumes no NaN), so it compiles, runs, and
  // catches nothing: measured, the bright pass still held NaN with it in place. `isnan` is GLSL ES
  // 3.00, which is what three compiles every non-raw ShaderMaterial as (WebGLProgram emits
  // `#version 300 es`); RawShaderMaterial (three's OutputPass) stays ES 1.00, where isnan does not
  // exist, so raw materials are skipped rather than broken.
  const NAN_SCRUB_GLSL = `
vec3 mjFinite3( vec3 c ) {
  bool bad = isnan( c.r ) || isnan( c.g ) || isnan( c.b )
          || isinf( c.r ) || isinf( c.g ) || isinf( c.b );
  return bad ? vec3( 0.0 ) : c;
}
`;
  /** Rewrite every `gl_FragColor = <expr>;` to pass <expr> through mjFinite3(). */
  function scrubFrag(src: string): string | null {
    if (!src || src.indexOf('mjFinite3') >= 0) return null;
    if (!/gl_FragColor\s*=/.test(src)) return null;
    const out = src.replace(/gl_FragColor\s*=\s*([^;]+);/g, (_m, expr: string) =>
      // rgb is scrubbed; alpha stays what the pass wrote (1, or a material opacity)
      `gl_FragColor = vec4( mjFinite3( (${expr}).rgb ), (${expr}).a );`);
    // The helper has to land AFTER the fragment float precision: GLSL rejects a float function
    // defined before it. three prepends its own precision prefix for ShaderMaterial (whose source
    // has none), while a raw shader declares it in its own source.
    const prec = /precision\s+(?:high|medium|low)p\s+float\s*;/.exec(out);
    if (!prec) return NAN_SCRUB_GLSL + out;
    const at = prec.index + prec[0].length;
    return out.slice(0, at) + NAN_SCRUB_GLSL + out.slice(at);
  }
  /**
   * Install the scrub. `postNaNGuard` reports whether it reached both the bloom high-pass (the way
   * into the blur chain) and the pass that writes the canvas: `false` there means three's shader
   * text was not what this guard expects, so the pipeline lost its safety net — said once, loudly.
   */
  let postNaNGuard = false;
  function installNaNScrub(): boolean {
    if (!postFx || !composer) return false;
    let patchedBloom = false;
    let patchedOut = false;
    const hasScrub = (m: any): boolean => !!(m && typeof m.fragmentShader === 'string'
      && m.fragmentShader.indexOf('mjFinite3') >= 0);
    const tryPatch = (mat: any): boolean => {
      if (!mat || typeof mat.fragmentShader !== 'string') return false;
      if (mat.isRawShaderMaterial) return false;      // GLSL ES 1.00: no isnan, do not touch it
      const scrubbed = scrubFrag(mat.fragmentShader);
      if (!scrubbed) return false;
      mat.fragmentShader = scrubbed;
      mat.needsUpdate = true;
      return true;
    };
    // the HDR buffer -> bloom mip 0: nothing non-finite can enter the blur chain
    patchedBloom = tryPatch((bloomPass as any).materialHighPassFilter);
    // ---- which materials may be scrubbed ---------------------------------------------------
    // An explicit allow-list, NOT a walk over every material in the chain. MEASURED: scrubbing
    // GTAO's five materials and the two extra SMAA/bloom ones (a full property walk) took the
    // WebGL context down on ANGLE/D3D11 — `internal error: invalid access of unbound variable`
    // from the D3D shader compiler, then CONTEXT_LOST_WEBGL and a black canvas. `isnan`/`isinf`
    // are the trigger: ANGLE expands them into a large expression and these post shaders are
    // already branch-heavy. The three shaders below are the ones that carry the guard's
    // guarantee, and they are the ones the guard was measured on:
    //   - the bloom high-pass, where the HDR buffer enters the mip chain (no NaN can ever be
    //     blurred, because every later tap is a linear combination of finite numbers);
    //   - SMAA's blend, the pass that writes the canvas when SMAA is on;
    //   - the film grade's material, which is the pass that writes the canvas when SMAA is off.
    // The pass that writes the canvas is always the last ENABLED one, so both output cases are
    // covered whichever way the gate table is set.
    const SCRUB: Array<[string, string[]]> = [
      ['SMAAPass', ['_materialBlend']],
      ['ShaderPass', ['material']],
    ];
    const passes: any[] = (composer as any).passes ?? [];
    for (let i = 0; i < passes.length; i++) {
      const p: any = passes[i];
      if (!p) continue;
      const name = p.constructor && p.constructor.name;
      for (const [match, keys] of SCRUB) {
        if (name !== match) continue;
        for (const key of keys) tryPatch(p[key]);
      }
    }
    // ...and `postNaNGuard` still reports on the two ends that matter: the way INTO the blur chain
    // (bloom's high-pass) and the material that WRITES THE CANVAS — the last enabled pass.
    for (let i = passes.length - 1; i >= 0; i--) {
      const p: any = passes[i];
      if (!p || p.enabled === false) continue;
      let hit = false;
      for (const key of ['_materialBlend', 'materialBlend', 'material']) if (hasScrub(p[key])) hit = true;
      patchedOut = hit;
      break;
    }
    postNaNGuard = patchedBloom && patchedOut;
    if (!postNaNGuard) {
      console.warn(`[post] NaN scrub incomplete (bloom ${patchedBloom}, output ${patchedOut}) — the frame pipeline is unguarded`);
    }
    return postNaNGuard;
  }

  const mats: Materials = await loadMaterials(renderer, scene);
  applyNightBackdrop(scene);
  // arm the post-chain NaN scrub before anything renders with it (it recompiles two materials)
  installNaNScrub();
  const dust = new Dust(scene, mats.dustSprite);
  dust.setViewport(measureViewport().h, renderer.getPixelRatio());

  progress(56, 'building the stadium…');
  // The selected track (localStorage `mj-track-id`, set by the picker in src/trackPicker.ts;
  // 'allegiant2026' is the default and what the game shipped). Its meta.json decides how big the
  // terrain grid is, so it has to be resolved BEFORE the arena allocates anything. It was fetched
  // at the top of the boot for the on-screen name; awaiting the same promise costs nothing.
  const track = await trackPromise;
  applyTrackText(trackDisplayName(track, trackId));
  // the HUD title's truck name comes from the SELECTED truck def, not the hard-coded markup
  applyTruckText();
  // meta.json is a plain fetch: nothing in the loading manager reports it, so the beat is ours.
  bootStage(`track ${trackId} meta in`);
  // `deferWrecks`: the crush wrecks are still registered by hand below (their models are the
  // `carModelsPromise` from the top of main(), and the arena's own register path cannot see
  // them) — but the boot now AWAITS them before the first frame, so nothing pops into the field
  // after the player is in: see `attachWrecks` further down.
  //
  // `deferDecals: false`: the track's paint layer (DecalRoad splines + its 4-15 MB of atlas
  // PNGs) is AWAITED inside `arena.ready`. It used to be deferred past the first frame, which is
  // the whole of the user's report — the menu came up and a run could start while the dirt was
  // still bare, the paint appearing whenever the PNGs landed (measured 700 ms after the splash
  // on a warm desktop load, seconds on a cold phone link).
  const arena = createArena(scene, ctx, mats, [], track, { deferWrecks: true, deferDecals: false });
  // A beat and a yield right after the build: this is the first of the two long synchronous runs
  // the boot is made of, and the splash has not been able to repaint since progress(56).
  bootStage(`stadium built (${scene.children.length} objects${arena.stadium ? ', generated bowl' : ''})`);
  await yieldToUi();
  /** Where the arena starts the truck as it is built (the truck is spawned on this below). */
  const bootSpawn = { x: arena.spawn.x, z: arena.spawn.z };
  // Contact-shadow blobs follow the real terrain: the dirt grid knows the height at any (x, z),
  // ruts included, so a wreck up on the 1.45 m platform gets its blob on the platform instead of
  // 1.4 m below it on the stadium floor.
  arena.cars.setGroundY((x, z) => arena.dirt.heightAt(x, z));

  const probe = new PhysicsProbe({ history: 120 });

  // ---------- scene-level render optimizations (same pixels, fewer draw calls) ----------
  /**
   * The crowd is ONE InstancedMesh of ~12k spectators with `frustumCulled = false`, so every one
   * of its 12k x 56 triangles is vertex-processed every frame — including the two thirds of the
   * bowl that are behind the chase camera. Re-partitioning the SAME instances into angular
   * buckets (same geometry, same material, same per-instance matrices and colours, one instanced
   * draw per bucket) lets the frustum drop the buckets that are off screen: measured -45 % of the
   * crowd triangles for 0..3 extra draw calls. Nothing about the picture changes — the instances
   * are the same spectators in the same seats.
   */
  function splitCrowdBuckets(inst: any, bucketCount = 8): any[] {
    if (!inst || inst.isInstancedMesh !== true) return inst ? [inst] : [];
    const n = Math.floor(inst.count || 0);
    if (n <= 0) return [];
    const mArr: Float32Array = inst.instanceMatrix.array;
    const cArr: Float32Array | null = inst.instanceColor ? inst.instanceColor.array : null;
    const buckets: number[][] = [];
    for (let b = 0; b < bucketCount; b++) buckets.push([]);
    for (let i = 0; i < n; i++) {
      const x = mArr[i * 16 + 12], z = mArr[i * 16 + 14];
      let a = Math.atan2(z, x);                      // the bowl is centred on the field (0, 0)
      if (a < 0) a += Math.PI * 2;
      let b = Math.floor((a / (Math.PI * 2)) * bucketCount);
      if (b >= bucketCount) b = bucketCount - 1;
      if (b < 0) b = 0;
      buckets[b].push(i);
    }
    const out: any[] = [];
    for (let b = 0; b < bucketCount; b++) {
      const list = buckets[b];
      if (list.length === 0) continue;
      const mesh: any = new THREE.InstancedMesh(inst.geometry, inst.material, list.length);
      const mm: Float32Array = mesh.instanceMatrix.array;
      for (let k = 0; k < list.length; k++) {
        const i = list[k];
        for (let e = 0; e < 16; e++) mm[k * 16 + e] = mArr[i * 16 + e];
      }
      if (cArr) {
        const cc = new Float32Array(list.length * 3);
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          cc[k * 3] = cArr[i * 3]; cc[k * 3 + 1] = cArr[i * 3 + 1]; cc[k * 3 + 2] = cArr[i * 3 + 2];
        }
        mesh.instanceColor = new THREE.InstancedBufferAttribute(cc, 3);
        mesh.instanceColor.needsUpdate = true;
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.castShadow = inst.castShadow === true;
      mesh.receiveShadow = inst.receiveShadow === true;
      mesh.name = `${inst.name || 'crowd'}-b${b}`;
      // static, exactly like the original: no per-frame matrix work, but a real bounding sphere
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(inst.matrix);
      mesh.matrixWorldNeedsUpdate = true;
      mesh.frustumCulled = true;
      mesh.computeBoundingSphere();
      out.push(mesh);
    }
    return out;
  }

  /** The instanced meshes QualityManager may thin: the crowd, split so the frustum can cull it. */
  let crowdTargets: THREE.InstancedMesh[] = (arena.crowdInstances ?? []).slice();
  try {
    const src: any = crowdTargets[0];
    // Only split when the arena gave us ONE unbucketed mesh (Allegiant). stadium.ts already builds
    // imported tracks as one InstancedMesh per 45deg sector — splitting one of those added 7 more
    // draws for nothing (15 meshes instead of 8, measured on a stadium track).
    if (crowdTargets.length === 1 && src && src.isInstancedMesh === true) {
      const buckets = splitCrowdBuckets(src, 8);
      if (buckets.length > 1) {
        if (src.parent) src.parent.remove(src);
        for (const b of buckets) scene.add(b);
        crowdTargets = buckets;
      }
    }
  } catch (e) {
    console.warn('[perf] crowd bucketing skipped', e);
    crowdTargets = (arena.crowdInstances ?? []).slice();
  }

  // Subject key BEFORE the quality manager captures the shadow-follow direction, or follow
  // puts the sun back overhead. Bowl emissive is the stands reading as a bowl, not a void.
  // Neither adds a light that casts: still one shadow map.
  lightTheBowl(scene);
  aimSubjectKey(scene);

  const quality = new QualityManager({
    renderer, composer, bloomPass, smaaPass,
    // the per-pass post gate table (src/postFx.ts) — a reference swap, no allocation
    postFx,
    crowdInstances: crowdTargets,
    dust,                       // dust.setCap(n) — the real pool ceiling (src/dust.ts)
    scene,
  });

  /**
   * The SETTINGS panel's GRAPHICS row (src/tuningUi.ts) persists the choice in localStorage and
   * fires this: main.ts owns the live manager, so this is what actually re-applies the preset.
   * Registered here, before the panel is even built (it is created on first open).
   */
  onGraphicsSettingChange((g) => {
    try { quality.setGraphics(g); } catch (e) { console.warn('[quality] graphics change skipped', e); }
  });

  // ---------- frame-cost instrumentation (src/perfMonitor.ts) ----------
  // Publishes `window.__PERF` — the numbers the perf work is verified against (frame time
  // p50/p95, CPU body vs render vs physics vs HUD, draw calls / triangles, quality state).
  const perf = new PerfMonitor({
    renderer,
    extra: () => ({
      ...quality.stats(),
      ladder: quality.ladderState(),
      scale: quality.scale,
      pixelRatio: Math.round(renderer.getPixelRatio() * 1000) / 1000,
      canvas: `${renderer.domElement.width}x${renderer.domElement.height}`,
      post: quality.usePost,
      shadows: renderer.shadowMap.enabled,
      shadowSize: (quality as any).shadowSize ? (quality as any).shadowSize() : 0,
      features: quality.featureState ? quality.featureState() : null,
    }),
  });
  installPerfHandle(perf);

  // ---------- exposure: one place decides the light balance (src/lighting.ts) ----------
  // The arena builds the rig and assets.ts builds the HDRI with their own authored intensities;
  // LIGHT_RIG rebalances the same lights (plus exposure, the HDRI's share and the bloom) so the
  // dirt reads brown instead of pale beige and the livery stops clipping. Applied after the
  // QualityManager because the rig owns the key light's shadow map from here on (it only ever
  // shrinks the preset's size, so a phone preset is never raised). The dirt material rides along
  // so the terrain can take only a slice of the HDRI while the truck's metal paint keeps its sheen.
  const rigTargets = {
    renderer, bloomPass,
    // the film grade + AO strength ride with the exposure (src/lighting.ts applyLightRig)
    postFx,
    dirtMaterial: (arena.dirt.mesh.material as THREE.Material | null) ?? null,
  };
  let lightRig: LightRig = { ...LIGHT_RIG };
  const rigLights = applyLightRig(scene, rigTargets, lightRig);
  /**
   * RACE mode's object (src/racing.ts). Declared here, before the static-scene pass that wants
   * its dynamic roots, and assigned when the Race is constructed further down: a `const` would
   * still be in its temporal dead zone at the boot pass. Null means "no race mode yet".
   */
  let raceRef: Race | null = null;
  /** Live re-tune of the rig (used by the probes through __MJ.setLightRig). */
  function setLightRig(patch: Partial<LightRig> = {}): LightRig {
    lightRig = { ...lightRig, ...patch };
    applyLightRig(scene, rigTargets, lightRig, rigLights);
    return lightRig;
  }

  progress(72, `rolling out ${selectedTruckName()}…`);
  // The truck is built on the flat top of the central platform (arena.spawn), the same spot
  // resetTruck() returns it to; the hard-coded (0, -14) fallback in truck.ts sat on the south
  // approach slope, where the rear axle hangs down the grade and the truck rolls away on its own.
  // The cage's tube runs on the Low preset (`detailLod >= 2` = `performance`): 5 radial segments
  // per tube instead of the authored 8 — the same chromoly tube with a pentagon cross-section,
  // ~5.5 k fewer triangles on the frame's 16 596 tube triangles (see ChassisOptions.tubeRadial).
  //
  // Set ONCE, here, before createTruck(): the radial count is baked into the merged cage
  // geometry, so a later preset step deliberately does NOT rebuild it (a rebuild would allocate a
  // geometry, a GL buffer and an upload on the frame of the step — the pass-5/6 rule is that a
  // preset step allocates nothing). `high` and `balanced` keep the authored 8.
  setChassisTubeRadial(quality.detailLod >= 2 ? 5 : null);   // null = the authored 8
  const truck = createTruck(scene, ctx, mats, undefined, { spawn: arena.spawn });
  setPlayerTruck(truck);        // the manual gearbox is the PLAYER's: the AI keeps the automatic box
  // Paint/chrome were ignoring their envMapIntensity (three stamps scene.environmentIntensity
  // onto any material with a null envMap). Dirt keeps the low slice from applyLightRig.
  punchHeroReflections(scene, scene.environment, lightRig.heroEnvironment);

  /**
   * THE CHASSIS FOLLOWS THE PICK (docs/ENGINE-LAYOUT-STALE.md). The physics truck is built ONCE,
   * here, so the engine layout used to be frozen at whatever the garage was showing when the page
   * loaded: boot with a mid truck, pick Max-D and you got Max-D's body on a mid-engine chassis and
   * a 47.6 % front weight split; the career / per-event override (`setSelectedTruckOverride`)
   * changed the selection but not the chassis, which is why the player read the layout as "track
   * dependent". `applyEnginePlacement()` rebuilds ONLY the chassis detail group (disposed first —
   * no leak, no texture re-upload) and re-applies cgBiasZ plus the front-engine axle trim.
   * Idempotent, so it is safe on every selection event (the career override notifies through the
   * same listener path a garage pick takes).
   */
  function applyEngineLayout(why: string): void {
    try {
      const want = selectedEnginePlacement();
      if (truck.engineLayout().placement === want) return;
      truck.applyEnginePlacement(want);
      const L = truck.engineLayout();
      console.info(`[truck] engine layout -> ${L.placement} (${L.drawn}) via ${why}: ` +
        `cgBiasZ ${L.cgBiasZ.toFixed(4)}, trim ${L.trimFront.toFixed(3)}/${L.trimRear.toFixed(3)}, ` +
        `${L.lastRebuildMs.toFixed(1)} ms`);
    } catch (e) { console.warn('[truck] could not apply the engine layout', e); }
  }

  // ---------- mechanical wear & failure (src/damage.ts) ----------
  // One model, one reused snapshot struct, stepped once per fixed physics step from afterStep()
  // (post-step data: the shock speeds, the wheel contacts, the rpm the step just produced). Its
  // levers go straight onto `truck.damage`, which drive()/updateWheels() read — so live play and
  // the headless `__MJ.stepSim` path are the same code. The switch is a SETTING (localStorage
  // `mj-damage-v1`, default ON) and is exposed in the tuning panel and on `__MJ.damage`.
  const damageModel = new DamageModel(loadDamageEnabled());
  const damageSnap = newDamageInput();
  truck.attachDamage(damageModel.effects);
  /**
   * THE RII (src/rii.ts): the official's remote ignition interrupt. The keep-out is built from the
   * track's OWN data — `meta.json["bounds"]` (the dirt footprint) and the `stadium` superellipse
   * the arena's bowl is built from; a venue without the block falls back to the bowl `stadiumFit`
   * derives from its bounds. Nothing per-track is hardcoded here. See src/rii.ts for the margins.
   */
  const rii = new Rii();
  try {
    mountRiiHud();
    const rb = track.bounds ?? boundsFromLimit(arena.boundary.limit);
    rii.setZone(buildZone(rb, track.stadium ?? null));
  } catch (err) {
    console.warn('[rii] could not build the keep-out zone', err);
  }

  /**
   * THE RE-FIRE BIND, read every fixed step: F on the keyboard, BACK (pad button 8) on a gamepad,
   * or a press-and-hold on the notice itself (a phone has neither). R = steer mode, T = reset the
   * truck, C = camera, SPACE = handbrake, Q/E = shift, W/S/arrows = pedals — F and pad 8 are the
   * two that were free, and both have to be held 0.6 s (`RII.FIRE_HOLD`) so neither can be brushed
   * by accident. The pad is polled every 4th step: a 120 Hz getGamepads() would be the most
   * expensive thing in the step for a button that must be held for six tenths of a second.
   */
  let riiPadDown = false;
  let riiPadTick = 0;
  function riiHoldNow(): boolean {
    if (inputs.keys.has('f')) return true;
    if (riiHoldPointer()) return true;
    riiPadTick = (riiPadTick + 1) & 3;
    if (riiPadTick === 1) riiPadDown = padRefire();
    return riiPadDown;
  }
  /** Flip the damage switch (SETTINGS): persists and zeroes the model when turned off. */
  function setDamageEnabled(on: boolean): boolean {
    damageModel.setEnabled(!!on);
    saveDamageEnabled(damageModel.enabled);
    return damageModel.enabled;
  }
  // the tuning panel's DAMAGE switch (src/tuningUi.ts) reaches the model through this listener
  onDamageEnabledChange((on) => { damageModel.setEnabled(on); });
  // (the model's reset is wired to Game below — `game` is declared further down this function)
  // the phone presets park the key light's shadow box on the truck (setFollowTarget is a no-op
  // on presets with shadowFollow off, i.e. the desktop look is untouched)
  quality.setFollowTarget(truck.root);

  // ---------- draw-call pass: the truck's loose primitives, merged by material ----------
  // createTruck() hangs ~24 one-off meshes straight on the root (skid plates, coil springs,
  // clamps, brackets) that use three materials between them — 24 draw calls in the colour pass
  // and 4 casters in the depth pass, for ~24 k triangles. Merging them into one mesh per
  // material is 24 -> 3 draws with the geometry, the materials and every placement baked 1:1,
  // so the picture does not change. (The hero body is merged in its cached prototype —
  // src/trucks.ts — and the hubs are instanced, see syncWheelBatch below.)
  try {
    // Mirror-pair materials first (left/right headlight lenses, left/right bulb sets): identical
    // in every field but their uuid, so welding them lets the merge below fold each pair into
    // ONE draw call. See weldMirrorMaterials in src/truckMerge.ts.
    const weld = weldMirrorMaterials(truck.root, { skip: (m) => m.parent !== truck.root });
    if (weld.groups) {
      console.info(`[merge] truck mirror materials: ${weld.groups} pair(s) welded, ` +
        `${weld.merged} meshes re-pointed, ${weld.kept} left alone`);
    }
    const primStats = mergeStaticByMaterial(truck.root, {
      skip: (m) => m.parent !== truck.root,   // the loose root primitives only, never a subtree
      disposeSources: true,
    });
    if (primStats.groups) console.info(mergeSummary('truck primitives', primStats));
  } catch (e) {
    console.warn('[merge] truck primitives left as they were', e);
  }
  // ---------- static-scene freeze + the truck's shadow-caster budget ----------
  // Two costs the renderer pays every frame for objects that never move:
  //   1. `updateMatrixWorld()` re-composes a matrix for all ~530 scene objects, when only the
  //      truck, the wreck groups and their contact-shadow blobs ever change transform. Freezing
  //      `matrixAutoUpdate` on everything else is one line per object and removes that rebuild.
  //   2. The truck is 175 meshes, 119 of which cast a shadow. Half of them are sub-30 cm detail
  //      (hood pins, mirror arms, hose clamps, cage gussets) that is a couple of pixels in a
  //      1024 px shadow map: the phone presets stop drawing them into the depth pass, and drop
  //      the genuinely sub-pixel parts (< 7 cm) from the main pass too. The desktop (high) preset
  //      keeps every caster and every part — its look is unchanged.
  const sceneOpt = {
    frozen: 0,
    tiny: [] as THREE.Object3D[],      // sub-pixel truck parts: hidden on the low presets
    smallCasters: [] as THREE.Object3D[], // small truck casters: no shadow on the low presets
    cageCasters: [] as THREE.Object3D[],  // chassis cage/shocks: no shadow on the low presets
    wrecks: [] as any[],                  // crush-wreck records: distance-culled on the low presets
    /** Sub-1.5 k-triangle meshes inside a crush wreck (chrome strips, tail lamps, window tint,
     *  brake discs): four of a wreck's eight draw calls for a few hundred triangles that are a
     *  couple of pixels wide behind the fence. Hidden on the low presets (see applyDetailBudget). */
    wreckBits: [] as THREE.Object3D[],
    /** Truck meshes whose ONLY job is fine hardware: the 94 k-triangle 12-lug spindle stud set
     *  (a quarter of the truck's triangles, one draw call, a third of it in the depth pass too)
     *  and the 17 cm nitrous bottle. Hidden on the low presets — the wheel keeps its tire, rim,
     *  beadlock ring, spindle body, carrier and chrome, so the silhouette and the livery are
     *  untouched (screenshot A/B in docs/PERF-pass4.md). */
    truckHeavy: [] as THREE.Object3D[],
    /**
     * The SECOND truck rung (`detailLod 2`, the Low preset): the parts whose triangles and draw
     * call are out of all proportion to what they are worth at 1280x800 dpr 1.
     *
     *   BM_Bolts#merged            6 630 tris, 1 draw — the whole truck's bolt set
     *   BM_*_Lens_R / _Lights_R    4 336 + 384 — the headlight lens and bulb set
     *   BM_LexanPanel_1 / _2         764 + 112 — the two side window panes
     *   ...Rim10L_Hardware (x4)   24 380 — the beadlock rim's lug hardware
     *   ...Spindle12Lug_Carrier(x4) 4 600 — the brake/hub carrier behind the rim face
     *   chassis-reservoirs/links/shafts/engine — 1 draw each for 200/112/16/212 tris
     *
     * Measured on the truck (colour pass, instances counted): **26 draws / 287 943 triangles ->
     * 11 draws / 182 857** — this rung plus the hub weld in src/truckMerge.ts. The same meshes
     * stop casting too, so the depth pass drops them as well (6 casters / 164 241 triangles left).
     * Everything else on the truck stays: body, livery, fibreglass, frame, chrome, black parts,
     * mounts, the chassisDetail cage (still driven per frame), tyre, rim barrel + beadlock ring,
     * spindle, hub chrome and the carriers (docs/PERF-pass7.md §4).
     */
    truckFine: [] as THREE.Object3D[],
    /** The castShadow each budgeted mesh was BUILT with, so a step back up restores it exactly
     *  (the lists above are re-collected after the wrecks attach, and a mesh already switched
     *  off by a preset would otherwise never be collected again). */
    authoredCast: new Map<any, boolean>(),
    tinyVisible: true,
    smallCasting: true,
    cageCasting: true,
    bitsVisible: true,
    heavyVisible: true,
    fineVisible: true,
  };
  /** Full-rate dust only on the high preset (half-rate on the phone presets: see frame body). */
  let dustFullRate = true;
  /** Wreck draw distance (m) for the live preset; 0 = never cull (the desktop look). */
  let wreckCull = 0;
  /**
   * Wreck SHADOW-CASTER radius (m) for the live preset — `quality.shadowCullRadius`, i.e. the
   * preset's `shadowCull` clamped to the inscribed radius of the box the shadow camera renders.
   * 0 = every caster draws (desktop `high`).
   *
   * The depth pass is the phone frame's second-largest block and it was the growth area in
   * docs/PERF-pass10.md: on the Fargo pile frame the shadow pass measured **94 of 223 draw calls
   * and 503 716 of 1 122 717 triangles**, with 120 wreck meshes registered as casters. The 1024 px
   * depth map has 3.2x the texel density of the desktop's full-field map (`shadowFrustum` 0.35),
   * so a wreck 15-25 m from the truck is a 4-6 px smudge on the dirt — and its own contact blob
   * (a 2-triangle quad that already ships for all 24 wrecks and is drawn from the colour pass) is
   * the shadow the player actually sees. So: inside the radius the wreck casts exactly as
   * authored, outside it keeps its blob and leaves the depth pass. Colour pass, geometry,
   * colliders, crush and `propCull` are untouched.
   */
  let shadowCullR = 0;
  /** Hysteresis band for the caster cull (m): off past R, back on below R*0.8, so a wreck on the
   *  boundary cannot flap its castShadow flag (and force a depth map) every frame. */
  const SHADOW_CULL_ON = 0.8;
  /** 1 per wreck in sceneOpt.wrecks: 0 = casts, 1 = culled out of the depth pass. */
  const wreckShadowFar: number[] = [];
  /** Set by the preset-change restore below, so a step back to a no-cull preset refills the map. */
  let wreckCullRestored = false;
  /**
   * The four batched hub InstancedMeshes (src/truckMerge.ts `batchWheels`), or null until the
   * Firestone wheel GLB has landed and the batch has been built (~0.5 s after boot).
   *
   * Declared HERE rather than next to `syncWheelBatch()` because applyDetailBudget() reads it and
   * runs at boot, before the frame loop — a `let` at the old site was in its temporal dead zone.
   */
  let wheelBatch: WheelBatch | null = null;

  /**
   * Kill `material.transmission` on everything in the scene.
   *
   * THE single biggest cost in the frame, and it was invisible in every counter that only reads
   * the colour pass. three's WebGLRenderer keeps a private transmission render target: the moment
   * ANY material in the render list has `transmission > 0`, `renderTransmissionPass()` re-renders
   * EVERY opaque object in the scene into that target — at the FULL viewport size, with MSAA
   * (`samples: 4`) and a half-float colour buffer — before the real pass even starts. Measured on
   * the iPhone proxy at the spawn camera: 138 renderBufferDirect calls for 71 visible objects
   * (each object submitted twice), 912 k triangles for a 467 k scene; zeroing the nine glass
   * materials that carry it takes the frame to 75 draws / 468 k triangles — a 46 % cut in draw
   * calls and a second full-resolution pass (plus its render target memory) removed from the GPU.
   *
   * That second pass was being paid for the glass on the CRUSH WRECKS and a couple of parked
   * props: `MeshPhysicalMaterial`, `transparent: true`, `opacity: 0.55`, `transmission: 0.25`,
   * and `thickness: 0`. With zero thickness there is no refraction offset at all — the effect is
   * a 25 % blend of a blurred copy of what is already drawn, on top of an already 55 % opaque
   * alpha blend, on a car window that is 20-80 m away behind a fence. The materials keep their
   * colour, opacity, roughness, metalness and side: they render as ordinary transparent glass.
   *
   * Only the flag is cleared (and the program invalidated); nothing else about the material moves.
   */
  function killTransmission(): void {
    let n = 0;
    const seen = new Set<any>();
    scene.traverse((o: any) => {
      const m = o && o.material;
      if (!m) return;
      const list: any[] = Array.isArray(m) ? m : [m];
      for (let i = 0; i < list.length; i++) {
        const mat = list[i];
        if (!mat || seen.has(mat)) continue;
        seen.add(mat);
        if (typeof mat.transmission === 'number' && mat.transmission > 0) {
          mat.transmission = 0;
          // the shader is chosen by a define, so the program has to be rebuilt
          mat.needsUpdate = true;
          n++;
        }
      }
    });
    if (n > 0) console.info(`[perf] transmission pass removed: ${n} glass material(s) set to transmission 0`);
  }

  /**
   * Freeze every static object in the scene and (re)collect the truck's detail budget.
   * Safe to call more than once: the arena loads its props and wreck models asynchronously, so
   * the first pass only sees the bowl, the crowd and the terrain, and the post-`arena.ready`
   * pass picks up everything that arrived later.
   */
  /**
   * True for an InstancedMesh the wheel batch built out of SEVERAL hub materials (the rim's
   * barrel + bead ring + hardware, the hub's spindle + chrome + carrier): its name is only the
   * first material's, so a name match would hide the whole wheel part. Never collected into the
   * detail budget — a weld class of >1 cannot be pruned part-wise.
   */
  const weldClass = (o: any): boolean =>
    !!(o && o.isInstancedMesh === true && o.userData && Number(o.userData.weldParts) > 1);
  /**
   * A mesh the detail budget must leave alone: a weld class, or one of the hub meshes the wheel
   * batch has taken over (src/truckMerge.batchWheels hides those and marks them `wheelBatched`;
   * showing one again would draw it beside its own instance).
   */
  const budgetOwned = (o: any): boolean =>
    weldClass(o) || !!(o && o.userData && o.userData.wheelBatched === true);
  /** Mesh name + material name: the hub's parts are named after the WHEEL (`BM_Wheel_Planetary_*`)
   *  and only their MATERIAL says what they are, so the patterns below read both. */
  const nameAndMat = (o: any): string => {
    const m = o && o.material;
    const mn = m && !Array.isArray(m) ? String(m.name || '') : '';
    return String((o && o.name) || '') + ' ' + mn;
  };

  function refreshSceneOpt(): void {
    try { killTransmission(); } catch (e) { console.warn('[perf] transmission kill skipped', e); }
    try {
      const dynamic = new Set<any>();
      dynamic.add(truck.root);
      // RACE: the AI truck is a second dynamic root (it is added to the scene lazily, long after
      // this pass has frozen everything else, but a later refresh must not freeze it either).
      // `raceRef` is assigned when the Race is constructed further down; the boot pass runs
      // before that, so it reads null and simply has no AI root to exclude yet.
      for (const r of (raceRef ? raceRef.dynamicRoots : [])) dynamic.add(r);
      const cars: any = (arena as any).cars;
      const wreckList: any[] = cars && Array.isArray(cars.list) ? cars.list : [];
      sceneOpt.wrecks.length = 0;
      for (const c of wreckList) {
        if (c && c.group) { dynamic.add(c.group); sceneOpt.wrecks.push(c); }
        if (c && c.blob) dynamic.add(c.blob);
      }
      const isDynamic = (o: any): boolean => {
        let p = o;
        while (p) { if (dynamic.has(p)) return true; p = p.parent; }
        return false;
      };
      // Ancestors of anything dynamic must keep walking (the scene itself, the wreck groups):
      // three only descends into a child when `child.matrixWorldAutoUpdate === true`, so clearing
      // the flag on a node with a moving descendant would freeze that descendant too.
      const mustWalk = new Set<any>();
      for (const d of dynamic) { let p = (d as any).parent; while (p) { mustWalk.add(p); p = p.parent; } }
      scene.updateMatrixWorld(true);
      scene.traverse((o: any) => {
        if (!o || o === scene) return;
        if (o.isLight === true || o.isPoints === true || o.isLine === true) return;
        if (isDynamic(o)) return;
        if (o.matrixAutoUpdate === false && o.matrixWorldAutoUpdate === false) return;
        if (o.matrixAutoUpdate) { o.updateMatrix(); o.matrixAutoUpdate = false; }
        // ...and stop Object3D.updateMatrixWorld() from even VISITING the ~600 static nodes:
        // it composes a matrix for every object it reaches and recurses into every child, every
        // frame, for a scene graph that has not moved since the arena was built.
        if (!mustWalk.has(o)) o.matrixWorldAutoUpdate = false;
        sceneOpt.frozen++;
      });
      // the truck's own detail budget (rebuilt, not appended: the truck may have been re-skinned)
      sceneOpt.tiny.length = 0;
      sceneOpt.smallCasters.length = 0;
      // Structural words: a 4 cm mirror ARM is tiny by bounding radius but the mirror head hangs
      // off it — dropping it would leave the head floating. Cosmetic micro-parts (hood pins,
      // lens glass, mirror glass, hood-pin plates) are the ones worth the draw call.
      const structural = /arm|hinge|bar|post|sill|header|hoop|rail|bracket|frame|link|shaft|axle|mount|stay/i;
      truck.root.traverse((o: any) => {
        if (!o.isMesh || !o.geometry) return;
        if (budgetOwned(o)) return;
        const g: any = o.geometry;
        if (!g.boundingSphere) g.computeBoundingSphere();
        const r = g.boundingSphere ? g.boundingSphere.radius : 1;
        if (!(r > 0)) return;
        if (r < 0.07) {
          if (!structural.test(String(o.name || ''))) sceneOpt.tiny.push(o);
        } else if (r < 0.30) {
          if (!sceneOpt.authoredCast.has(o)) sceneOpt.authoredCast.set(o, o.castShadow === true);
          if (sceneOpt.authoredCast.get(o) === true) sceneOpt.smallCasters.push(o);
        }
      });
      // the chassis detail (src/chassisDetail.ts): the tube frame, the bypass shocks, the 4-links
      // and the steering rams sit INSIDE the body shell, so their shadow lands inside the body's
      // own shadow and is invisible — but it is ~5 depth-pass draws and tens of thousands of
      // triangles. The phone presets stop them casting; they are still drawn in the colour pass,
      // so the truck looks exactly the same.
      sceneOpt.cageCasters.length = 0;
      const cage = truck.root.getObjectByName('chassisDetail');
      if (cage) {
        cage.traverse((o: any) => {
          if (!o.isMesh) return;
          if (!sceneOpt.authoredCast.has(o)) sceneOpt.authoredCast.set(o, o.castShadow === true);
          if (sceneOpt.authoredCast.get(o) === true) sceneOpt.cageCasters.push(o);
        });
      }
      // ---- the truck's fine hardware -------------------------------------------------------
      // Two named parts whose triangle count is wildly out of proportion to their size on a
      // 780 px-wide render: the spindle's 12-lug metallic set is 93 696 triangles (23 424 per
      // hub — a quarter of the whole truck, a draw call in the colour pass AND one in the depth
      // pass) and the nitrous bottle is 48 triangles in a 17 cm bounding sphere. Both are
      // collected here and hidden on the phone presets; every other wheel part stays, so the
      // tire, rim, beadlock ring, spindle body, carrier, chrome and the livery are untouched.
      sceneOpt.truckHeavy.length = 0;
      const heavyName = /Gen1RockwellSpindle12Lug_Metallic|chassis-bottle/i;
      truck.root.traverse((o: any) => {
        if (!o.isMesh) return;
        if (budgetOwned(o)) return;        // one draw for several hub parts: not prunable
        if (heavyName.test(nameAndMat(o))) sceneOpt.truckHeavy.push(o);
      });
      // ---- the truck's SECOND rung (detailLod 2 = the Low preset) --------------------------
      // Everything the rung-1 list above does not already hide and whose name says fine hardware
      // or window glass. Matched by NAME (the merged meshes carry `<material>#merged`, the hub
      // batch `<material>#inst`) so it survives a re-skin and the wheel batch's re-collect.
      sceneOpt.truckFine.length = 0;
      const fineName = /BM_Bolts|LexanPanel|_Lens_[LR](#| |$)|_Lights_[LR](#| |$)|chassis-(reservoirs|links|shafts|engine)(#| |$)/i;
      truck.root.traverse((o: any) => {
        if (!o.isMesh) return;
        if (budgetOwned(o)) return;        // the rim/hub classes keep their lug hardware + carrier
        if (fineName.test(nameAndMat(o))) sceneOpt.truckFine.push(o);
      });
      // ---- the crush wrecks' micro-parts ---------------------------------------------------
      // A wreck is 8 meshes: body, paint, chrome, black parts, and FOUR more that are 24 / 28 /
      // 87 / 152 triangles (chrome trim strips, tail lamps, window tint, brake discs). That is
      // half of a wreck's draw calls for 291 triangles; three wrecks in view is 22 draws, eleven
      // of them those bits. Distance culling (propCull) already stops drawing wrecks past 70-85 m
      // — this is the same argument one level down: anything under WRECK_BITS_TRIS is a couple
      // of pixels wide from the chase camera and is the difference between 8 and 4 draws each.
      sceneOpt.wreckBits.length = 0;
      const WRECK_BITS_TRIS = 200;
      for (const c of wreckList) {
        const g: any = c && c.group;
        if (!g) continue;
        g.traverse((o: any) => {
          if (!o.isMesh || !o.geometry) return;
          const geo: any = o.geometry;
          const idx = geo.index ? geo.index.count : (geo.attributes.position ? geo.attributes.position.count : 0);
          const t = Math.floor(idx / 3);
          // the crush blob is a separate mesh (c.blob), never inside the group; the wreck body
          // itself is always the biggest mesh, so a 200-triangle floor cannot touch it
          if (t > 0 && t <= WRECK_BITS_TRIS) sceneOpt.wreckBits.push(o);
        });
      }
    } catch (e) {
      console.warn('[perf] static-scene freeze skipped', e);
    }
  }
  refreshSceneOpt();

  /**
   * The dirt mesh's TWO index buffers (stride 1 = the full grid, stride 2 = every other row for
   * the `performance` preset), kept as references so a preset step is a pointer swap.
   *
   * `arena.dirt.setLod()` builds the coarse index from scratch every call — a fresh Uint32Array
   * plus a GL buffer upload — and a preset step used to call it, so the ladder rebuilt and
   * re-uploaded the terrain index on the frame the step happened. Both variants are built ONCE
   * at boot (`captureTerrainIndex`, behind the splash, and the coarse one is drawn by the boot
   * warm-up render so its GL buffer exists too). ruts.ts still owns the winding/diagonal rule:
   * it builds the coarse buffer, we just keep it.
   */
  const terrainIdx: { full: any; half: any } = { full: null, half: null };
  function captureTerrainIndex(): void {
    try {
      const geo: any = (arena.dirt.mesh as any).geometry;
      if (!geo) return;
      // ORDER MATTERS: ruts.ts only stores the full-resolution index when it is asked for
      // stride 1 (or forced), so ask for stride 1 FIRST — that pins `fullIndex` to the aligned
      // full grid. Calling setLod(2) first leaves ruts' own reference null and the next
      // setLod(1) then captures the COARSE buffer as "full", which pins the dirt mesh on the
      // low-detail index for the whole session (measured: index count 62 400 = the coarse one,
      // at every preset).
      arena.dirt.setLod(1, true);                  // full index, captured by ruts.ts
      terrainIdx.full = geo.index ?? null;
      arena.dirt.setLod(2);                        // let ruts.ts build the coarse variant once
      terrainIdx.half = geo.index ?? null;
      arena.dirt.setLod(1);                        // ...and put the full-resolution one back
      terrainIdx.full = geo.index ?? terrainIdx.full;
      if (terrainIdx.half === terrainIdx.full) terrainIdx.half = null;   // build failed: no swap
    } catch { /* keep the authored mesh */ }
  }
  /** Swap the terrain index by reference: no rebuild, no allocation, no upload. */
  function applyTerrainLod(stride: number): void {
    try {
      const geo: any = (arena.dirt.mesh as any).geometry;
      const want = stride >= 2 ? terrainIdx.half : terrainIdx.full;
      if (geo && want && geo.index !== want) geo.setIndex(want);
    } catch { /* keep the authored mesh */ }
  }

  /**
   * Set the sim rate the frame loop steps at (1/120 or 1/60 s). The single place the rate moves:
   * `syncStepRate()` (a preset change) and the sim governor (src/simBudget.ts) both come through
   * here, so the accumulator, the rut/puff per-step scaling and the vehicle model can never
   * disagree about the step length.
   */
  function applyStepRate(hz: number): void {
    const v = hz === 60 ? 60 : 120;
    if (v === fixedHz) return;
    fixedHz = v;
    fixedDt = 1 / v;
    stepScale = fixedDt / FIXED_DT;
    puffPerWheel = Math.max(1, Math.round(stepScale));
    maxPuffsPerStep = MAX_PUFFS_PER_STEP * puffPerWheel;
    try { setTruckStepDt(fixedDt); } catch { /* never let a rate change break a preset change */ }
  }
  simBudget.onChange = (hz: number) => applyStepRate(hz);

  /**
   * Set the sim rate the frame loop steps at, from the live preset (see QualityPreset.stepHz).
   * Called on every preset change and once at boot, before the first frame. The governor
   * (src/simBudget.ts) may drop BELOW the preset's rate when the device cannot keep real time at
   * it, and climbs back to the preset's rate when it can — a preset change re-arms it.
   */
  function syncStepRate(): void {
    applyStepRate(simBudget.setMaxHz(quality.stepHz === 60 ? 60 : 120));
  }

  /**
   * Apply the truck detail budget for the preset that is now live (called on every change).
   *
   * IDEMPOTENT and unconditional: it always writes every flag on every list. The lists are
   * re-collected whenever the scene changes (arena.ready, a re-skin, the wheel batch creating its
   * InstancedMeshes), and a "only touch it when the state changed" guard silently skipped the
   * newly collected objects — the 94 k-triangle lug set came back as an instanced draw that way.
   * Only a real castShadow flip asks for a fresh depth map.
   */
  function applyDetailBudget(): void {
    const lod = quality.detailLod;
    const low = lod >= 1;
    const low2 = lod >= 2;
    dustFullRate = !low;
    wreckCull = quality.propCull;
    shadowCullR = quality.shadowCullRadius;
    // A preset step can turn the caster cull OFF (`high`) or move its band: restore every wreck
    // mesh the old radius had switched off and forget the bands, so the next frame re-derives
    // them. Without this a step to a no-cull preset left `castShadow = false` on those meshes
    // forever (measured: a census after `setPresetOverride({ shadowCull: 0 })` still read the
    // culled 44 shadow calls). Exact restore: `authoredCast` holds what each mesh was BUILT with,
    // and only the meshes it knows about are touched.
    for (let i = 0; i < wreckShadowFar.length; i++) {
      if (wreckShadowFar[i] !== 1) continue;
      wreckShadowFar[i] = 0;
      const wc: any = sceneOpt.wrecks[i];
      const g: any = wc && wc.group;
      if (!g) continue;
      g.traverse((o: any) => {
        if (o.isMesh && sceneOpt.authoredCast.has(o)) {
          const want = sceneOpt.authoredCast.get(o) === true;
          if (o.castShadow !== want) { o.castShadow = want; wreckCullRestored = true; }
        }
      });
    }
    if (wreckCullRestored) { wreckCullRestored = false; quality.forceShadowUpdate(); }
    syncStepRate();
    // the Low preset's merged wreck mesh: read by src/crush.ts when a wreck is BUILT, which is
    // after this first call (the wreck GLBs attach behind the menu) and before the second one.
    //
    // NOT turned on for `balanced` (pass 8 measured it, did not ship it): in the Fargo pile on the
    // iPhone preset the 7 wreck groups in view cost **49 of the frame's 88 draw calls (56 %)** and
    // 139 k of its 494 k triangles, because a wreck is still 4 materials x its GLB's meshes. The
    // merge welds every opaque mesh of a wreck into ONE vertex-coloured mesh (glass separate, the
    // crush warp untouched — same vertices, same buffer layout, docs/PERF-pass7.md §3) and drops
    // that frame to **55 calls, the wrecks down to 16** (-33 calls, -37 % of the frame; +26 k
    // triangles, because a merged mesh carries one bounding sphere and is never frustum-culled).
    // That is the biggest remaining lever on the new levels' frame cost — but it is a MATERIAL
    // change (one shared metalness/roughness instead of separate paint / black-trim / chrome
    // responses) on the iPhone look, and it could not be checked against a screenshot on this
    // instrument. Flip `low2` -> `low` here when someone can compare the two looks on a device.
    setWreckMerge(low2);
    let castChanged = false;
    // sub-pixel parts: only the phone/weak presets drop them
    sceneOpt.tinyVisible = !low;
    for (let i = 0; i < sceneOpt.tiny.length; i++) {
      const o = sceneOpt.tiny[i];
      if (o.visible !== !low) o.visible = !low;
    }
    // small casters: no depth-pass draw on the low presets (they still render in the colour pass)
    sceneOpt.smallCasting = !low;
    for (let i = 0; i < sceneOpt.smallCasters.length; i++) {
      const o: any = sceneOpt.smallCasters[i];
      const want = low ? false : sceneOpt.authoredCast.get(o) !== false;
      if (o.castShadow !== want) { o.castShadow = want; castChanged = true; }
    }
    // chassis cage / shocks: their shadow is inside the body's own, so the low presets drop them
    // from the depth pass only — the colour pass still draws every tube.
    sceneOpt.cageCasting = !low;
    for (let i = 0; i < sceneOpt.cageCasters.length; i++) {
      const o: any = sceneOpt.cageCasters[i];
      const want = low ? false : sceneOpt.authoredCast.get(o) !== false;
      if (o.castShadow !== want) { o.castShadow = want; castChanged = true; }
    }
    // truck's fine hardware (94 k-triangle lug set, 17 cm bottle): colour pass AND depth pass
    sceneOpt.heavyVisible = !low;
    for (let i = 0; i < sceneOpt.truckHeavy.length; i++) {
      const o = sceneOpt.truckHeavy[i];
      if (o.visible !== !low) { o.visible = !low; castChanged = true; }
    }
    // crush-wreck micro-parts (< 200 tris each): 8 draws a wreck -> 4 on the phone presets
    sceneOpt.bitsVisible = !low;
    for (let i = 0; i < sceneOpt.wreckBits.length; i++) {
      const o = sceneOpt.wreckBits[i];
      if (o.visible !== !low) { o.visible = !low; castChanged = true; }
    }
    // the second truck rung (Low only): bolts, lens, lights, lexan, rim hardware, hub carrier,
    // the hidden chassis primitives — colour pass AND depth pass (see sceneOpt.truckFine)
    sceneOpt.fineVisible = !low2;
    for (let i = 0; i < sceneOpt.truckFine.length; i++) {
      const o = sceneOpt.truckFine[i];
      if (o.visible !== !low2) { o.visible = !low2; castChanged = true; }
    }
    // ---- the wheel batch: the biggest single block of the shadow depth pass ------------------
    // Measured on the iPhone proxy (390x844 dpr 2, iPhone UA, `balanced` pinned, chase cam): the
    // four hub InstancedMeshes are **116 476 of the shadow pass's 152 504 triangles** — 76 % of
    // the depth pass, in 2 of its 20 draw calls. `wheelShadow` is false on `balanced` and
    // `performance` and true on `high`, so the desktop keeps the authored casters.
    //
    // The restore is EXACT, like the wreck-caster cull above: `authoredCast` holds what each
    // batch mesh was BUILT with (truckMerge copies `castShadow` off the hub meshes), so a step
    // back to `high` puts those flags back and `forceShadowUpdate()` refills the depth map
    // instead of leaving the last wheel-less map on screen. A flag write per mesh — no geometry,
    // no allocation, nothing rebuilt: a preset step stays free (docs/PERF-pass5.md).
    const wb = wheelBatch;
    if (wb && wb.meshes) {
      const castWheels = quality.wheelShadow;
      for (let i = 0; i < wb.meshes.length; i++) {
        const m: any = wb.meshes[i];
        if (!m) continue;
        if (!sceneOpt.authoredCast.has(m)) sceneOpt.authoredCast.set(m, m.castShadow === true);
        const want = castWheels ? sceneOpt.authoredCast.get(m) === true : false;
        if (m.castShadow !== want) { m.castShadow = want; castChanged = true; }
      }
    }
    if (castChanged) quality.forceShadowUpdate();
    // terrain mesh LOD: reference swap between the two index buffers built at boot — never a
    // rebuild (see captureTerrainIndex), so a preset step allocates nothing here
    applyTerrainLod(quality.terrainLod);
  }
  quality.setPresetListener(applyDetailBudget);
  applyDetailBudget();
  // createTruck() places the body at originHeight + SPAWN_RIDE_DROP, which is below the drooped
  // tire depth (1.858 m stock) — the four tires would start ~17 cm inside the dirt and the
  // vehicle constraint would answer with a spring kick on the very first step. resetTruck() is
  // the one place that knows the clearance, so the boot placement goes through it too.
  resetTruck();
  // ---------- wheel guard (src/wheelGuard.ts) ----------
  // Two things keep the wheels out of the dirt: the drawn dirt mesh is folded on the same
  // triangles Jolt's height field collides with (it was 90 mm off on the steep cells), and every
  // frame the rendered truck is lifted clear of the dirt by the worst deficit a tyre or a corner
  // of the body shell would otherwise hang below it. Rendering only: the physics body, its
  // velocities and the handling are untouched, and no energy is added. See the header of
  // wheelGuard.ts for the measurements behind it.
  alignDirtMeshToHeightField(arena.dirt);
  // both terrain index variants are built here, once (the definitions are above, next to
  // applyDetailBudget which swaps between them)
  captureTerrainIndex();
  applyTerrainLod(quality.terrainLod);
  const wheelGuard = createWheelGuard(truck, arena.dirt);
  const fireworks = new Fireworks(scene);
  // THE WHOLE RUN, not the last 16 s: 180 s at 120 Hz = 0.58 MiB in ONE Float32Array allocated
  // once here (the sizing is argued in src/fx.ts next to REPLAY_FOOTAGE_SEC). A 2:00 freestyle run
  // plus its countdown and roll-out fits with room to spare, and being a ring the memory is
  // bounded however long a practice session runs. The footage is wiped at the start of every run
  // (see the push site in afterStep), so "watch your run" plays THAT run and nothing else.
  const replay = new Replay(REPLAY_FOOTAGE_SEC, REPLAY_REC_HZ);
  // ---- REPLAY + SPECTATOR CAMERAS (src/replayCam.ts, see the __MJ contract at the bottom) -----
  // `replayCam` is the replay's own lens — eight shots (orbit / low hero / trackside / crane /
  // wide arena / wheel / follow / the original chase) chosen by the DIRECTOR or by hand with the
  // CAMERA key — and `droneCam` is the live spectator camera. Both are pure pose generators:
  // `applyCameraPose()` below is the ONLY place they reach the camera, so nothing fights the VR
  // rig's parent transform. The lens gets the dirt height as a function so no replay shot can
  // ever end up inside the ground.
  const replayCam = new ReplayCam();
  replayCam.groundProbe = (x, z) => terrainYAt(x, z);
  const droneCam = new DroneCam();
  let prevAirborne = false;
  let prevYVel = 0;
  /**
   * BOTTOM-OUT dirt burst latch (see the ACTIVE DIRT block in afterStep). `suspDiag.stop[i]` is the
   * hard-stop impulse and stays non-zero for as long as that corner is ON its limit, so the burst
   * fires on the 0 -> >0 EDGE only, with a refractory: a truck parked or crawling on its bump stops
   * must not dig a hole every step (measured before the latch: the collider followed a flat per-step
   * stamp and the truck floated 0.33 m up on the berms it had dug around itself).
   */
  const stopLatch = [0, 0, 0, 0];
  const stopCool = [0, 0, 0, 0];
  /** The game phase the footage buffer was last cleared for (see the push site in afterStep). */
  let replayPhase = '';
  /**
   * THE RUNNING GEAR THE FOOTAGE CARRIES (the player's report: "the wheels and suspension did not
   * work" — the frame used to be body-only, so a replay slid the truck around with four frozen
   * wheels and rigid legs). All three objects are allocated ONCE here and refilled in place:
   *   replayNet    what `truck.netWheelOut()` fills (the netplay ghost's own source struct)
   *   replayWheelIn what `Replay.push()` records: netWheelOut + the spin ANGLE integrated per step
   *   replayWheelPose what playback hands to `truck.ghostWheels()` (the netplay ghost's own path)
   */
  const replayNet = { suspM: [0, 0, 0, 0], steer: [0, 0, 0, 0], omega: [0, 0, 0, 0], handbrake: 0, wheelLost: 0 };
  const replayWheelIn: ReplayWheelInput = { suspM: replayNet.suspM, steer: replayNet.steer, spin: [0, 0, 0, 0], wheelLost: 0 };
  const replayWheelPose: ReplayWheelInput = { suspM: [0, 0, 0, 0], steer: [0, 0, 0, 0], spin: [0, 0, 0, 0], wheelLost: 0 };
  /**
   * THE BODY'S DAMAGE IN THE FOOTAGE — the scrapes the recorder fills and playback applies.
   *
   * `replayPanelBytes` (8 bytes: `stage * 16 + round(wear * 15)` per panel, `PANEL_IDS` order) and
   * `replayDebris` (8 pieces × 9 floats: valid, x, y, z, qx, qy, qz, qw, settled) are RECORD scratch
   * and are allocated once. `replayLiveBody` is the LIVE body damage captured the instant a replay
   * starts, so ending one puts the truck back exactly as it was (an instant replay of the last 10 s
   * ends well before the end of the run, so the live state is not the footage's end state).
   */
  const replayPanelBytes = new Uint8Array(8);
  const replayDebris = new Float32Array(8 * 9);
  const replayLiveBody = {
    panels: new Uint8Array(8), linkSteer: 0, debris: new Float32Array(8 * 9), ok: false,
    /** Popped-tyre bits and the four rolling-radius scales, captured when the replay starts. */
    flat: 0, radiusScale: [1, 1, 1, 1], flatSaved: false,
  };
  /**
   * Footage-step road speed (m/s) for the replay's audio, read out of the recorded body
   * displacement — see playReplayFrame. (Named `replayRoadSpeed` because the transport UI owns
   * `replaySpeed`: the slow-motion step remembered across a pause.)
   */
  let replayPrevX = 0, replayPrevY = 0, replayPrevZ = 0, replayPrevT = -1, replayRoadSpeed = 0;
  /**
   * The telemetry object the REPLAY's audio reads — its own object (allocated once), refilled from
   * the FOOTAGE every replay frame: the crank speed, the road speed and the per-wheel suspension
   * (the netplay ghost converts the peer's suspM to inches exactly this way, and its tyre layers
   * are driven from it). `contact` is inferred from the leg being short of full droop. The fields
   * the footage cannot know (surfaceMask, slipMax, preload) keep the live values — they only tint
   * the tyre layers.
   */
  const replayTel = truck.telemetry();
  /** Fully-hung suspension (m): a leg longer than this is hanging, i.e. that tyre is off the dirt. */
  const REPLAY_DROOP_M = 0.80;

  // ============================================================================
  // THE REPLAY TRANSPORT + THE END-OF-RUN DOORWAY
  // (the bar that draws these controls is src/replayUi.ts; every button, every pad edge and
  //  every key in main.ts's keydown block lands in one of the functions below)
  // ============================================================================
  // Footage seconds one STEP press moves the playhead.
  const REPLAY_STEP_SEC = 2;
  /** The slow-motion step the transport RESUMES at (a PAUSE parks `replay.slowmo` at 0). */
  let replaySpeed = 1;
  /** The replay was opened from the scorecard → leaving it puts the same card back. */
  let replayFromCard = false;
  /** `body.mj-replay` as last written (the class hides the driving controls, see index.html). */
  let replayChromeOn = false;

  /**
   * A PAUSED replay is `replay.playing` with `slowmo` parked at 0. That is the one place in
   * src/fx.ts's Replay that scales the playhead (`playTime += dt * slowmo`), AND the same factor
   * scales the replay camera's own step in playReplayFrame (`rdt = dt * slowmo`), so zero holds
   * the picture completely still — the truck pose, the shot's drift and the fireworks — while
   * `playing` stays true, which is what keeps the frame loop in its replay branch and the LIVE
   * SIMULATION frozen. Setting `playing = false` instead would hand the world straight back to
   * the live truck, so PAUSE must not do that.
   */
  function replayPaused(): boolean { return replay.playing && replay.slowmo === 0; }

  /** Is the transport the speed it will resume at (never 0)? */
  function replaySpeedNow(): number { return replay.slowmo === 0 ? replaySpeed : replay.slowmo; }

  /**
   * May a replay START right now? False while the player is somewhere else: the pause sheet, the
   * garage, the menu, a net match being watched, the race bracket. The SCORECARD is deliberately
   * allowed — it is the doorway.
   */
  function replayAllowed(): boolean {
    try {
      if (paused || garageOpen) return false;
      if (document.body.classList.contains('mj-menu-open')) return false;
      if (netMatchLive() || raceBracketUp()) return false;
      return game.phase === 'running' || game.phase === 'ended' || game.phase === 'countdown';
    } catch { return false; }
  }

  /** What src/replayUi.ts paints the bar from (called on its 80 ms tick). */
  function replayBarState() {
    const dur = replay.playing ? replay.duration : 0;
    return {
      active: replay.playing,
      paused: replayPaused(),
      t: replay.playing ? Math.min(replay.t, dur || replay.t) : 0,
      duration: dur,
      slowmo: replaySpeedNow(),
      shot: REPLAY_CAM_LABEL[replayCam.mode] || '',
      canReplay: replay.hasFootage,
    };
  }

  /**
   * THE END-OF-RUN DOORWAY (and the in-run one — it is the same call): watch THIS RUN back.
   * `startReplay(0)` plays the WHOLE recorded run (src/fx.ts's Replay.start: `seconds <= 0` = all
   * the footage the ring holds, which the recording wipes at the start of every run). The card is
   * only hidden once the replay has really started, so a run with no footage leaves the player on
   * the scorecard instead of on a black screen.
   */
  function watchRunReplay(): boolean {
    if (replay.playing) return true;
    if (!replayAllowed()) return false;
    const fromCard = document.body.classList.contains('mj-scorecard');
    if (!startReplay(0)) return false;
    replayFromCard = fromCard;
    if (fromCard) { try { ui.hideScorecard(); } catch { /* ignore */ } }
    if (replay.slowmo === 0) replay.slowmo = replaySpeed;   // never start on a parked playhead
    replaySpeed = replay.slowmo;
    syncReplayChrome();
    replayBar.sync();
    return true;
  }

  /** End the replay now: the live camera and the live world come straight back. */
  function endReplay(): boolean {
    if (!replay.playing) return false;
    replay.playing = false;
    if (replay.slowmo === 0) replay.slowmo = replaySpeed;   // never leave the transport at 0x
    setReplayBanner('');
    // THE LIVE MIX COMES BACK: the shot's profile is dropped, every value is recomputed from
    // CAM_MIX + SPATIAL_CAL (engine branch, exhaust tap, room send, arrival slap, the engine
    // path's biquads, the tyre trim + shelf, the crowd trim + delays, the outside stage) and the
    // audio listener goes straight back to `__MJ.camera`. Nothing is left stuck.
    audio.setReplayShot(null);
    // THE TRUCK'S BODY COMES BACK TOO — the panels the replay rewound are put back to the live
    // state captured in startReplay(), so ending on a scrubbed playhead never hands the player a
    // truck with its roof re-attached.
    restoreReplayBody();
    syncReplayChrome();
    replayBar.sync();
    return true;
  }

  /** The START/STOP chip: start a replay, or end the one that is playing. */
  function replayToggle(): void {
    if (replay.playing) { endReplay(); return; }
    watchRunReplay();
  }

  /** PLAY / PAUSE: the playhead stops, the world stays frozen (see replayPaused). */
  function replayTogglePlay(): boolean {
    if (!replay.playing) { watchRunReplay(); return false; }
    if (replayPaused()) replay.slowmo = replaySpeed;        // resume from the same frame
    else { replaySpeed = replay.slowmo; replay.slowmo = 0; } // park the playhead
    replayBar.sync();
    return replayPaused();
  }

  /**
   * Move the playhead to `seconds` of footage. `Replay` keeps its playhead private and has no
   * seek(), so this writes it (a `seek()` is honoured first if the class ever grows one). The
   * camera follows on the next replay frame — playReplayFrame poses the truck and the lens from
   * whatever `replay.sample()` reads, which is the same path a scrubbed playhead takes.
   */
  function replaySeek(seconds: number): number {
    if (!replay.playing) return 0;
    const dur = replay.duration;
    const lim = dur > 0.1 ? dur - 0.05 : 0;     // the last frame is the end of the replay
    let t = Number(seconds);
    if (!Number.isFinite(t)) t = 0;
    t = Math.max(0, Math.min(lim, t));
    const r: any = replay;
    try {
      if (typeof r.seek === 'function') r.seek(t);
      else if (typeof r.playTime === 'number') r.playTime = t;
    } catch { /* a read-only playhead: the replay simply keeps playing */ }
    replayBar.sync();
    return t;
  }

  /** STEP / SCRUB: −1 = back, +1 = forward, by REPLAY_STEP_SEC of footage. */
  function replayStep(dir: number): number {
    if (!replay.playing) return 0;
    return replaySeek(replay.t + (dir < 0 ? -1 : 1) * REPLAY_STEP_SEC);
  }

  /** The position track: an absolute scrub, 0..1 of the footage. */
  function replayScrub(frac: number): number {
    if (!replay.playing) return 0;
    return replaySeek(Math.max(0, Math.min(1, frac)) * replay.duration);
  }

  /** Slow motion 1x → 0.5x → 0.25x. While PAUSED it only moves the RESUME speed. */
  function replaySlowmoStep(): number {
    let s: number;
    if (replayPaused()) {
      const cur = replaySpeed;
      replaySpeed = cur === 1 ? 0.5 : cur === 0.5 ? 0.25 : 1;
      s = replaySpeed;
    } else {
      s = cycleReplaySlowmo();            // the sibling's: sets the playhead's scale + the banner
      replaySpeed = s;
    }
    replayBar.sync();
    return s;
  }

  /** NEXT SHOT: the replays's own camera cut — the same call the CAMERA key makes mid-replay. */
  function replayNextShot(): void {
    if (replay.playing) cycleReplayCam();
    replayBar.sync();
  }

  /**
   * `body.mj-replay` in step with the replay, and the way BACK to the scorecard. Called from the
   * bar's tick (80 ms) and from every transport function above, so a replay that ends on its own
   * (the footage runs out inside playReplayFrame) still restores the card within a tick.
   */
  function syncReplayChrome(): void {
    const on = replay.playing;
    if (!on && replay.slowmo === 0) replay.slowmo = replaySpeed;
    if (on === replayChromeOn) return;
    replayChromeOn = on;
    try { document.body.classList.toggle('mj-replay', on); } catch { /* no body: nothing to mark */ }
    if (!on && replayFromCard) {
      replayFromCard = false;
      // back to the SAME card, exactly as the run left it (the ending flow — NEXT DRIVER /
      // FINISH EVENT / MENU — is untouched: the card was never destroyed, only hidden)
      try {
        if (game.lastResult && game.phase === 'ended') {
          ui.showScorecard(game.lastResult, game.currentIdx >= game.drivers.length - 1, game.practice);
        }
      } catch { /* a card that cannot be re-shown must never trap the player */ }
    }
  }

  /** The bar itself: own DOM, own CSS, its own pad poll (src/replayUi.ts). */
  const replayBar = installReplayBar({
    state: replayBarState,
    toggle: replayToggle,
    playPause: () => { replayTogglePlay(); },
    step: (dir: number) => { replayStep(dir); },
    seek: (frac: number) => { replayScrub(frac); },
    slowmo: () => { replaySlowmoStep(); },
    nextShot: replayNextShot,
    tick: syncReplayChrome,
  });

  const inputs = new Inputs(document.body);
  window.addEventListener('keydown', (e) => {
    const key = (e.key || '').toLowerCase();
    // ---- THE REPLAY KEYS (all of them land in the transport above; the same actions are the
    // bar's buttons and the pad's Back / D-pad rows — see src/replayUi.ts + src/controlMap.ts).
    // V = start / end the replay (the scorecard's WATCH REPLAY is the same call: the WHOLE run),
    // K = play / pause the playhead, ',' / '.' = step back / forward, M = slow motion 1x → 0.5x →
    // 0.25x, C = next replay camera shot (the 'camera' action, replay branch), B = the live drone.
    // None of them touches the live simulation: the replay owns the frame loop's early return
    // while it plays, the slow-mo is a property of the Replay playhead, and the drone is a camera
    // mode (the truck is still driven by the player's own inputs).
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target);
    if (key === 'v' && plain) replayToggle();
    if (key === 'k' && plain) replayTogglePlay();
    if (key === ',' && plain) replayStep(-1);
    if (key === '.' && plain) replayStep(1);
    if (key === 'm' && plain) replaySlowmoStep();
    if (key === 'b' && plain) toggleDroneCam();
    // Escape leaves a replay too — the pause sheet can never open while one is playing (see
    // canPause), so this is the keyboard's way out of the footage, exactly like END on the bar.
    if ((key === 'escape' || key === 'esc') && replay.playing) endReplay();
    // 'T' toggles the tuning overlay in the menu and mid-run. Panel only: no physics change,
    // and never while the player is typing a driver name.
    if (key === 't' && plain) {
      void toggleTuningPanel();
    }
  });
  const game = new Game();
  // a new run starts with a fresh truck: the damage model resets on every countdown
  game.onRunStart = () => { damageModel.reset(); rii.reset(); };
  const ui = new Ui({
    // Start goes through the garage so the player can pick a truck; without the garage
    // module this is the old start-immediately path, unchanged.
    onStart: (drivers: string[], practice: boolean, race?: boolean) => { void startFlow(drivers, practice, !!race); },
    // The touch CAM button routes through the same action the keyboard 'C' emits, so the chase /
    // onboard toggle has exactly one implementation (the inputs.onAction handler below).
    onCamera: () => { (inputs as any)['emit']?.('camera'); },
    // HOT SEAT: the scorecard's NEXT DRIVER — a later seat in a multi-driver event picks its own
    // truck in the garage first (nextTurnFlow); everything else takes the same `game.nextDriver()`
    // path it always took. See nextTurnFlow below.
    onNext: () => { void nextTurnFlow(); },
    // THE END-OF-RUN DOORWAY: the scorecard's WATCH REPLAY plays THIS run back (the whole
    // recorded run — see watchRunReplay above). It never blocks the ending flow: leaving the
    // replay puts the SAME card back, so NEXT DRIVER / FINISH EVENT / MENU are exactly where
    // they were.
    onWatchReplay: () => { watchRunReplay(); },
    onMenu: () => { requestViewportSync('overlay-close'); resetTruck(); game.phase = 'menu'; game.stats = game.stats; ui.showMenu(true); },
  });

  // ---- master mute button (top-left, desktop + touch): persisted in localStorage['mj-mute-v1'] ----
  {
    const mb = document.getElementById('muteBtn');
    const paint = () => {
      if (!mb) return;
      const on = audio.isMuted();
      mb.classList.toggle('muted', on);
      mb.setAttribute('aria-pressed', on ? 'true' : 'false');
      mb.innerHTML = on ? '&#128263;' : '&#128266;';
    };
    try { audio.setMuted(localStorage.getItem('mj-mute-v1') === '1', 0); } catch { /* private mode */ }
    paint();
    if (mb) {
      mb.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        audio.setMuted(!audio.isMuted());
        try { localStorage.setItem('mj-mute-v1', audio.isMuted() ? '1' : '0'); } catch { /* ignore */ }
        paint();
      });
    }
  }
  // ---- page lifecycle → audio: STOP THE SOUND WHEN THE PAGE GOES AWAY ----
  // The user's report: "when I close the tab on desktop and when I minimise the app on iPhone the
  // audio still plays". rAF stopping is what pauses the SIM, but an AudioContext is not part of
  // the document's rendering, so the engine drone and the crowd keep going out of a backgrounded
  // tab / a minimised PWA until the context itself is suspended. These are the signals:
  //   visibilitychange(hidden) — the desktop tab switch AND the iPhone PWA being minimised (the
  //                              one event that fires in both cases; iOS fires it when the app is
  //                              hidden)
  //   pagehide / beforeunload   — the tab being closed (`pagehide` also covers bfcache and the iOS
  //                              app being terminated; both are wired so either order works)
  //   freeze                    — Chrome's page freeze after a long hidden period
  // audio.suspendForHide() fades the master over 60 ms and THEN suspends the context (nothing is
  // torn down); audio.resumeForShow() resumes it and fades the level back — from the visible
  // event, or from the next gesture when a browser insists on one (iOS). The mute flag is never
  // touched, so a muted page comes back muted.
  // Deliberately NOT window.blur: it also fires when the devtools window takes focus, which would
  // silence a game that is still on screen. index.html needs no listener — this block is the one
  // and only place the page lifecycle is wired.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') audio.suspendForHide('visibilitychange');
    // ...and a PAUSED page stays silent: the pause owns the master until it is resumed (setPaused
    // calls resumeForShow itself), so a tab switch while frozen can never bring the sound back.
    else if (!paused) audio.resumeForShow('visibilitychange');
  });
  window.addEventListener('pagehide', () => audio.suspendForHide('pagehide'));
  window.addEventListener('beforeunload', () => audio.suspendForHide('beforeunload'));
  window.addEventListener('pageshow', () => { if (!paused) audio.resumeForShow('pageshow'); });
  document.addEventListener('freeze', () => audio.suspendForHide('freeze'));
  document.addEventListener('resume', () => { if (!paused) audio.resumeForShow('resume'); });

  /**
   * CAREER MODE hook point (assigned at the bottom of main(), where the career wiring lives): it
   * is asked first for every finished run and returns true when the run belonged to a career
   * competition — the career engine scores it and the local scorecard stays shut.
   */
  let careerOnRunEnd: (() => boolean) | null = null;
  /**
   * CAREER MODE guard for the menu: returns a reason when a career competition currently owns the
   * game (a run in flight, or the career overlay open) and '' when the menu is free. It is what
   * keeps the menu's START (and the garage behind it) from starting a practice run, a fresh event
   * or a re-run on top of a career competition. Assigned with the career wiring at the bottom.
   */
  let careerMenuBlock: () => string = () => '';
  /**
   * The career competition in flight (`runCompetition()`'s pending promise), declared here — with
   * the other two career hook points — because `game.onChange` below reads it: a career run must
   * never fall through to the local scorecard (see the run-end block), and `onChange` can fire
   * before the career wiring at the bottom of main() has run.
   */
  let careerPending: CareerPending | null = null;

  game.onChange = () => {
    if (game.phase === 'ended' && game.lastResult) {
      audio.cheer(0.085, 2.2);
      const cols = [new THREE.Color(0xff3ba8), new THREE.Color(0x9a55ff), new THREE.Color(0xffd400), new THREE.Color(0x49b8ff)];
      for (let i = 0; i < 4; i++) {
        setTimeout(() => fireworks.burst(-14 + i * 10, 26 + Math.random() * 8, -6 + Math.random() * 12, cols[i % cols.length], 240, 17), i * 320);
      }
      // CAREER: a finished career competition is scored by the career engine, not by the local
      // scorecard — the career overlay is the screen the player is on, and the scorecard's own
      // NEXT / MENU buttons are a door back into single-player. `careerOnRunEnd` is assigned at
      // the bottom of main() with the career hooks; it returns true when it consumed this run.
      if (careerOnRunEnd && careerOnRunEnd()) return;
      // CAREER: a career competition still in flight (the two-lane race heat reports through its
      // own hook, so `careerOnRunEnd` says no for it) must not fall through to the local scorecard
      // either — NEXT / MENU would be the way out of career mode. The career engine settles the
      // run and its own screens report it.
      if (careerPending) return;
      // MULTIPLAYER: the run belongs to the net match — no local scorecard, the score
      // goes to the other device and the turn swaps (see src/netplay.ts). A 2-WHEEL SKILLS run is
      // a net run TOO while the room is on the skills event: `onLocalRunEnd` returns false when
      // this device is not the one running (a single-player section, a career section, a race), so
      // those still render their own card exactly as before.
      const skillsRun = game.lastResult.mode === 'skills';
      const skMeta = skillsRun ? game.lastResult.skills : undefined;
      const skCrit = (game.lastResult.judgement.criteria || {}) as unknown as Record<string, number>;
      if (!netplay.onLocalRunEnd({
        total: game.lastResult.judgement.total,
        cards: (game.lastResult.judgement.cards || []).map((c) => ({ name: c.persona, score: c.score })),
        driver: game.lastResult.driver,
        reason: game.lastResult.reason,
        detail: game.lastResult.detail || '',
        clockUsed: game.lastResult.stats.clockUsed,
        qualified: game.lastResult.judgement.qualified,
        noScore: game.lastResult.judgement.noScore || '',
        moves: game.lastResult.judgement.moves.map((m) => ({ n: m.name, p: m.pts, f: m.family, i: m.id, tr: m.tier })),
        // 2-WHEEL SKILLS (additive — freestyle sends none of these): the three criteria the skills
        // judges read, the two attempts the tracker named, and how many of them landed
        cr: skillsRun ? { creativity: skCrit.creativity || 0, skill: skCrit.skill || 0, execution: skCrit.execution || 0 } : undefined,
        at: skillsRun && skMeta
          ? skMeta.attempts.map((a) => ({ n: a.n, kind: a.kind, pts: a.pts, landed: a.landed, detail: a.detail }))
          : undefined,
        hits: skillsRun && skMeta ? skMeta.hits : undefined,
      })) ui.showScorecard(game.lastResult, game.currentIdx >= game.drivers.length - 1, game.practice);
    }
  };
  ui.showMenu(true);

  // RACE is gated on an authored racing.json: the derived Dijkstra sprint is not a course (it
  // drives through prop boxes and up 0.4-0.8 grades on every track that lacks one), so a track
  // without an authored layout is FREESTYLE ONLY and the RACE pill is disabled for it.
  let trackHasRace = false;
  /** The PLACE's racing build when it is a different level than this one (else ''). */
  let venueRaceBuild = '';
  /** The tracks index rows (id / name / `racing`) — RACE gating AND the career's venue binding. */
  let trackRows: TrackIndexRow[] = [];
  /** What `career.setTrackIndex(rows)` bound at boot ({ bound, unbound } venue ids). */
  let careerTrackBinding: { bound: string[]; unbound: string[] } | null = null;
  // ---- the venue picker's RACE switch (src/trackPicker.ts + src/tracks.ts) ----------------------
  // The picker lists PLACES and loads a place's FREESTYLE build; pressing RACE reloads onto the
  // level the place RACES ON (`venueRaceLevel`: its own racing build when that build ships an
  // authored course, else the level already loaded when that one does) with a one-shot flag in
  // sessionStorage. Arming the RACE pill again on that reload needs two facts that arrive at
  // different moments: `trackHasRace` when the index answers (here) and whether this boot belongs
  // to the CAREER (its resume note is read further down — a career track switch must never start
  // with RACE armed). Both call `tryApplyRaceArm()`, which consumes the flag exactly once, so a
  // stale flag can never arm a later boot.
  let raceArmIndexKnown = false;
  let raceArmCareerKnown = false;
  let raceArmDone = false;
  let careerOwnsBoot = false;
  /** Is a career event in the save right now? (null career = the UI has not loaded it yet) */
  const careerMidEvent = (): boolean => { try { return !!career.peek()?.event; } catch { return false; } };
  function tryApplyRaceArm(): void {
    if (raceArmDone || !raceArmIndexKnown || !raceArmCareerKnown) return;
    raceArmDone = true;
    const wanted = consumeRaceArm();       // consumed on every boot, armed or not
    if (!wanted) return;
    if (careerOwnsBoot || careerMidEvent()) {
      console.info('[tracks] venue RACE arm dropped — the career owns this boot');
      return;
    }
    if (!trackHasRace) {
      console.info('[tracks] venue RACE arm dropped — no authored racing.json on this level');
      return;
    }
    // The RACE pill's own click path (src/ui.ts) is what arms it; `raceOk` is already true here.
    const pill = document.getElementById('modeRace');
    if (pill && !pill.classList.contains('off')) pill.click();
    else { try { (ui as any).setMode?.(false, true); } catch { /* the pill is the path that matters */ } }
    console.info('[tracks] venue RACE arm applied — RACE is armed on the racing level');
  }
  void loadTrackIndex().then((rows) => {
    trackRows = rows;
    const row = rows.find((r) => r.id === trackId);
    trackHasRace = !!row?.racing;
    // RACE IS AVAILABLE ON THIS LEVEL, OR ON THE PLACE'S RACING BUILD. `trackHasRace` stays the
    // hard gate for anything that has to race WHERE IT STANDS (netplay's raceOk, the career's
    // level choice); the PILL is also live when the venue has a separate racing build that SHIPS
    // A COURSE, because src/trackPicker.ts switches to that level when it is pressed
    // (`venueRaceBuild`). ONE answer for both — `venueRaceLevel()` — so a pill that is enabled can
    // never reload into a level whose own pill is disabled.
    try {
      const here = row?.id ?? trackId;
      const want = venueRaceLevel(venueForTrack(buildVenues(rows), here), here);
      venueRaceBuild = want && want !== here ? want : '';
    } catch { venueRaceBuild = ''; }
    if (typeof ui.setRaceAvailable === 'function') ui.setRaceAvailable(trackHasRace || !!venueRaceBuild);
    raceArmIndexKnown = true;
    tryApplyRaceArm();
    // CAREER: bind the calendar's arena venues to the levels that are ACTUALLY on disk (the
    // engine matches them by their `match` tokens), so `trackFor()` stops falling back to
    // ARENA_FALLBACK_TRACK for any venue the user has uploaded a level for.
    try { careerTrackBinding = career.setTrackIndex(rows); } catch (e) { console.warn('[career] setTrackIndex skipped', e); }
  }).catch(() => { /* index unavailable: leave the pill as-is */ });

  // ---------- RACE mode (src/racing.ts): the two-lane bracket ----------
  // Created once, before the loop starts. It builds its second truck lazily on the first race
  // (nothing is allocated for freestyle), injects its own HUD/bracket DOM (src/raceHud.ts) and
  // borrows the Game's countdown for the 3-2-1 lights (game.raceMode -> the freestyle run rules
  // stand down for the round). The three calls into it are in stepPhysics (preStep), afterStep
  // (postStep) and the frame body (syncVisual).
  const race = new Race({
    scene, ctx, mats, arena, track,
    trackId: track?.id ?? selectedTrackId(),
    player: truck, game,
    camera,
    groundY: (x: number, z: number) => terrainYAt(x, z),
    placePlayer: (x: number, z: number, headingDeg: number) => resetTruckTo(x, z, headingDeg),
    exitToMenu: () => {
      game.raceMode = false;
      game.phase = 'menu';
      resetTruck();
      ui.showMenu(true);
      requestViewportSync('overlay-close');
    },
    onWin: () => {
      try { audio.cheer(0.10, 2.4); } catch { /* ignore */ }
      const cols = [new THREE.Color(0xffd400), new THREE.Color(0xff3ba8), new THREE.Color(0x49b8ff), new THREE.Color(0x9a55ff)];
      for (let i = 0; i < 4; i++) {
        setTimeout(() => {
          try {
            fireworks.burst(-14 + i * 10, 26 + Math.random() * 8, -6 + Math.random() * 12, cols[i % cols.length], 240, 17);
          } catch { /* ignore */ }
        }, i * 300);
      }
    },
    onLose: () => { try { audio.cheer(0.05, 1.2); } catch { /* ignore */ } },
    // Every heat (whether the menu's START RACE or `__RACE.start()` began the bracket) puts the
    // menu away and re-runs the viewport pass, exactly like `ui.start()` does for freestyle.
    onHeatStart: () => { ui.showMenu(false); requestViewportSync('round-start'); },
  });
  raceRef = race;

  // ---------- MULTIPLAYER (src/netplay.ts): two devices, one 4-character pairing code ----------
  // The transport is a public MQTT-over-WSS broker (no backend of ours, no keys); what crosses
  // the wire is a 15 Hz ghost pose, the live score, the finished scorecard and the race times —
  // never physics. Everything the net layer needs from the game goes through this hook object,
  // and the four calls back into the loop are tick() (per frame), the ghost pose (netplay owns
  // the second truck while a net match is on), onLocalRunEnd and onLocalRaceFinish.

  /** The driver name in the menu's first field — the name this device answers to. */
  function playerName(): string {
    const inp = document.querySelector<HTMLInputElement>('input.name');
    const v = (inp?.value || '').trim();
    return v ? v.slice(0, 14).toUpperCase() : 'YOU';
  }

  /** True while the local truck is parked out of the world so this device can watch. */
  let playerHidden = false;
  /** The object the chase camera follows (null = the player's own truck). */
  let camFollow: THREE.Object3D | null = null;

  /**
   * Park / unpark the LOCAL truck. The watcher's truck must not be drivable and must not sit in
   * the middle of the run being watched: the body goes to y -600, inactive, and the root is
   * hidden. `underTerrainSafety()` skips a parked truck (at y -600 it would otherwise read as
   * "fell out of the world" and drag the truck back to the start line every step).
   */
  function hidePlayer(on: boolean): void {
    if (on === playerHidden) return;
    const Jolt = ctx.Jolt, bi = ctx.bodyInterface;
    const id = truck.body.GetID();
    try {
      if (on) {
        truck.root.visible = false;
        const pos = new Jolt.RVec3(0, -600, 0);
        const q = Jolt.Quat.prototype.sIdentity();
        // gravity off BEFORE the move: Jolt 1.1.2's Body has no SetGravityFactor/SetIsActive — both
        // live on the bodyInterface, so the old `typeof truck.body.SetGravityFactor` guards skipped
        // them silently and the "parked" truck fell forever (measured y -7536 m at 183 m/s).
        if (typeof bi.SetGravityFactor === 'function') bi.SetGravityFactor(id, 0);
        if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, q, Jolt.EActivation_Activate);
        else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, q, Jolt.EActivation_Activate); }
        truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
        truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
        if (typeof bi.DeactivateBody === 'function') bi.DeactivateBody(id);
        playerHidden = true;
        syncVisualToBody();
        return;
      }
      if (typeof bi.SetGravityFactor === 'function') bi.SetGravityFactor(id, 1);
      if (typeof bi.ActivateBody === 'function') bi.ActivateBody(id);
      truck.root.visible = true;
      playerHidden = false;
      resetTruck();
      syncVisualToBody();
    } catch (e) {
      console.warn('[net] could not park the local truck', e);
      playerHidden = on;
    }
  }

  /**
   * Start this device's own judged run for a net turn: the 2:00 FREESTYLE run, or — when the room
   * is on the 2-WHEEL SKILLS event (`mode === 'skills'`) — the 60 s SKILLS section, which is the
   * game's OWN skills machine (`game.startSkills`, the path single-player and the career use: two
   * attempts, the tracker naming each move, the completion hold, the roll-out beat). One turn,
   * one run: the clock starts at 0 in both cases (`runArmedRound` is what makes that true on every
   * rematch — see src/netplay.ts).
   */
  function netRunStart(mode?: string): void {
    audio.start();
    audio.resume();
    ui.showMenu(false);
    netplay.close();
    requestViewportSync('round-start');
    hidePlayer(false);
    camFollow = null;
    resetTruck();
    if (mode === 'skills') {
      try { ui.hideScorecard(); } catch { /* ignore */ }
      game.startSkills(playerName(), false);
    } else {
      game.beginEvent([playerName()], false);
    }
  }

  /** Watch the other device drive: park our truck, follow the ghost with the camera. */
  function netWatchBegin(peerName: string): void {
    ui.showMenu(false);
    netplay.close();
    // my own 2-WHEEL SKILLS section is over — the watcher's truck is parked, so its skills HUD
    // has nothing to meter (the watch strip is the only HUD while watching)
    try { if (game.skillsMode) game.leaveSkills(); } catch { /* cosmetic */ }
    hidePlayer(true);
    const ghost = race.claimGhost();          // netplay owns the second truck's transform now
    camFollow = ghost ? ghost.root : null;
    requestViewportSync('net-watch');
    console.info(`[net] watching ${peerName}`);
  }

  function netWatchEnd(hold = false): void {
    camFollow = null;
    hidePlayer(false);
    // FREESTYLE: the other player's truck STAYS in the arena when his turn ends — his damage, the
    // panels that came off it and the cars he flattened are all still there when it becomes our
    // turn ("his body still on the track"). Only the END of a match parks it (teardownMatch ->
    // onGhostHide, matchExit -> releaseGhost), and a race always releases.
    if (!hold) race.releaseGhost();
  }

  /** Start one net race round on lane 0, lights held until `startAtLocal`. */
  async function netRaceRound(round: number, startAtLocal: number, peerName: string): Promise<void> {
    audio.start();
    audio.resume();
    ui.showMenu(false);
    netplay.close();
    hidePlayer(false);
    requestViewportSync('round-start');
    if (!trackHasRace) {
      netplay.ui.toast('no race course on this track — pick a racing track for RACE', '');
      // SAY SO ON THE WIRE: the host is holding a round that this device cannot drive, so it is a
      // DNF — without this the round sat on the host's 22 s grace timer instead of resolving now
      try { netplay.onLocalRaceFinish(null); } catch { /* the round card still comes */ }
      return;
    }
    const res = await race.startNetHeat({ round, peerName, startAt: startAtLocal });
    if (!res.ok) {
      console.warn('[net] could not start the race round', res.error);
      try { netplay.onLocalRaceFinish(null); } catch { /* the round card still comes */ }
      return;
    }
    // a track without a racing.json (allegiant2026, atlanta-2009-racing, …) races the DERIVED
    // sprint down the track's long axis — say so rather than pretending it is the real course
    const lay = race.layout as any;
    if (lay && lay.method !== 'authored') {
      netplay.ui.toast('no racing layout on this track — derived sprint', '');
      console.info(`[net] racing the derived sprint (${lay.method}, ${Math.round(lay.lapLength)} m)`);
    }
  }

  const netplay = createNetplay({
    // RACE is only selectable on a track with an authored racing.json
    raceOk: () => trackHasRace,
    myName: () => {
      // the menu's driver field, or '' so netplay labels an anonymous device HOST / GUEST
      const inp = document.querySelector<HTMLInputElement>('input.name');
      const v = (inp?.value || '').trim().toUpperCase();
      return v === 'YOU' ? '' : v;
    },
    track: () => {
      const id = track?.id ?? selectedTrackId();
      return { id, name: trackDisplayName(track, id) };
    },
    switchTrack: (id: string) => { try { selectTrack(id); } catch { /* the reload wins */ } },
    liveRun: () => {
      const s = game.stats;
      // f / i / tr ride along so the watcher's crowd can react to the move the way the judges did
      const moves: { n: string; p: number; f?: string; i?: string; tr?: number }[] = [];
      if (game.skillsMode) {
        // 2-WHEEL SKILLS (the net skills turn): the watch feed is the ATTEMPTS the tracker named,
        // the clock is the skills clock, and the live /30 is the skills judges' own card — the
        // same call `endRun` makes at the flag, so the watcher's number is the number on the card
        const sk = game.skills.snapshot();
        for (const a of sk.attempts) {
          moves.push({
            n: `Attempt ${a.n} · ${maneuverName(a.kind)}${a.landed ? '' : a.fell ? ' (over)' : ' (cut off)'}`,
            p: a.pts,
            f: a.kind === 'donut' ? 'donut' : 'wheelie',
            i: `skill_${a.kind}`,
            tr: a.kind === 'sky' ? 1.5 : 1.2,
          });
        }
        const qualified = game.phase !== 'menu' && sk.attemptsUsed >= 1;
        let total = 0;
        if (qualified) {
          try { total = scoreSkills(playerName(), game.skills, { eventTime: SKILL_TIME, reason: 'clock' }).total; } catch { total = 0; }
        }
        return { phase: game.phase, clockUsed: game.skills.clockUsed, total, qualified, moves, speedMph: truck.telemetry().speedMph };
      }
      for (const m of s.moves) moves.push({ n: m.name, p: m.pts, f: m.family, i: m.id, tr: m.tier });
      const qualified = game.phase !== 'menu' && s.clockUsed >= QUALIFY_TIME;
      let total = 0;
      if (qualified) {
        try { total = judgeRun(playerName(), s, game.timer, 'clock').total; } catch { total = 0; }
      }
      return { phase: game.phase, clockUsed: s.clockUsed, total, qualified, moves, speedMph: truck.telemetry().speedMph };
    },
    // the run clock the OTHER device sees on the watch strip: the skills clock in a skills
    // section, the judged run's clock in freestyle (both 0 outside a run)
    runClock: () => (game.phase === 'running'
      ? (game.skillsMode ? game.skills.clockUsed : game.stats.clockUsed)
      : 0),
    poseOut: (out) => {
      const p = truck.currPos, q = truck.currQuat;
      out.x = p.x; out.y = p.y; out.z = p.z;
      out.qx = q.x; out.qy = q.y; out.qz = q.z; out.qw = q.w;
      const tel = truck.telemetry();          // one read for the speed AND the engine block
      out.v = tel.speedMph;
      // MULTIPLAYER: the per-wheel block the peer's ghost is posed from — suspension travel,
      // live steer angle and wheel spin rate (15 Hz, no allocation). Without it the ghost's
      // tyres stand still and its suspension never moves.
      truck.netWheelOut(out);
      out.steerMode = truck.steerMode === '4WS' ? 1 : truck.steerMode === 'CRAB' ? 2 : 0;
      // MULTIPLAYER: the engine block (PROTO_VER 3) — what the other device needs to HEAR this
      // truck: its rpm and throttle (so a watcher's engine note is ours), its gear and damage
      // levers, and the one-shot counters whose deltas fire the matching sound over there.
      out.rpm = tel.rpm;
      out.thr = game.phase === 'running' ? inputs.lastThrottle : 0;
      out.gear = tel.gear;
      const ec = audio.eventCounts();          // reused object, nothing allocated
      out.grind = ec.grind; out.sputter = ec.sputter;
      out.landS = ec.landS;
      out.cnt[0] = ec.impact; out.cnt[1] = ec.bottomOut;
      out.cnt[2] = ec.crush; out.cnt[3] = ec.backfire;
    },
    truckId: () => getSelectedTruckId(),
    ghostBody: (id: string) => { void race.applyGhostBody(id); },
    localRunStart: (mode?: string) => { netRunStart(mode); },
    localRunAbort: () => { try { game.leaveSkills(); } catch { /* ignore */ } game.phase = 'menu'; resetTruck(); },
    watchBegin: (peerName: string) => { netWatchBegin(peerName); },
    watchEnd: (hold?: boolean) => { netWatchEnd(hold === true); },
    localRaceRound: (round: number, startAt: number, peerName: string) => { void netRaceRound(round, startAt, peerName); },
    localRaceStop: () => {
      race.stopNetHeat();
      resetTruck();
      requestViewportSync('net-race-end');
    },
    ghostTruck: () => race.ensureGhost(),
    ghostMap: (x: number, z: number) => race.mapPeerToLane1(x, z),
    onGhostHide: () => { race.releaseGhost(); },
    // A net match ENDED (leave, a re-host, a new peer, a lost peer, a track change): put the game
    // back exactly where a finished heat leaves it, so no second truck and no half-run survive.
    matchExit: () => {
      try { race.stopNetHeat(); } catch { /* never block an exit */ }
      try { race.releaseGhost(); } catch { /* never block an exit */ }
      camFollow = null;
      hidePlayer(false);
      try { ui.hideScorecard(); } catch { /* ignore */ }
      try { game.leaveSkills(); } catch { /* a net skills turn must not survive the match */ }
      game.raceMode = false;
      game.phase = 'menu';
      resetTruck();
      try { ui.showMenu(true); } catch { /* ignore */ }
      requestViewportSync('net-exit');
    },
    // the peer's finish time for the round in flight: the racing HUD prints it next to ours
    peerRaceTime: (t: number | null) => { try { race.setNetPeerProgress(race.netPeerFrac, t); } catch { /* cosmetic */ } },
    toast: (text: string, kind?: string) => { try { netplay.ui.toast(text, kind || ''); } catch { /* ignore */ } },
    closeOtherOverlays: () => {
      try { TRACKS_HANDLE.close(); } catch { /* ignore */ }
      try { (window as any).__GARAGE?.close?.(); } catch { /* ignore */ }
      garageOpen = false;
    },
  });
  race.onNetFinish = (time: number | null) => { netplay.onLocalRaceFinish(time); };
  // a garage pick re-announces my truck id: the peer's ghost re-dresses without waiting for a beacon
  onTruckChange((id) => { try { netplay.truckChanged(id); } catch { /* never break a pick */ } });
  // a garage pick (or a career override) repaints the HUD title's truck name immediately
  onTruckChange(() => { applyTruckText(); });
  // ... and re-lays the CHASSIS: the physics truck is built once at boot, so the engine layout has
  // to follow the pick here or a mid-engine chassis drives around under Max-D's body
  // (docs/ENGINE-LAYOUT-STALE.md).
  onTruckChange(() => { applyEngineLayout('garage pick'); });
  { // the menu's MULTIPLAYER button opens the lobby
    const b = document.getElementById('multiBtn');
    if (b) b.addEventListener('click', () => { netplay.open(); });
  }

  // ---- MULTIPLAYER audio: how loud the peer's truck is beside your own (net race) ----
  // The peer's engine is a second voice whose level is set by the ghost's distance from the
  // camera: 1 at 0 m, 0.5 at 18 m, 0.24 at 40 m, 0.09 at 80 m (inverse 1.5-power rolloff), and
  // the whole voice sits PEER_VOICE_TRIM (about -5 dB) under your own truck so two trucks are
  // never as loud as one-and-a-bit. `peerAtten` is the last attenuation used, so the peer's
  // one-shots (their landings, crushes) scale with the same number.
  const PEER_AUDIO_D0 = 18;
  const PEER_VOICE_TRIM = 0.55;
  let peerAtten = 0;
  /** Distance (m) from the camera to the peer's ghost the attenuation was computed from. */
  let peerDist = 0;

  /**
   * The player's camera mode. 'chase' / 'onboard' are the two the CAMERA key toggles; 'free' is the
   * probe/garage camera `__MJ.setCamera('free', pos, look)` drives; 'drone' is the SPECTATOR
   * camera (src/replayCam.ts DroneCam) — a camera and nothing else: no assist, no input rule and
   * no audio mode outside the exterior mix reads it as anything other than a camera.
   */
  let camMode: 'chase' | 'onboard' | 'driver' | 'free' | 'drone' = 'chase';
  /** The mode the drone parked (so turning it off restores the player's own camera exactly). */
  let dronePrevMode: 'chase' | 'onboard' | 'driver' | 'free' = 'chase';
  /** Landscape-and-touch flag for the chase rig, recomputed ONLY on a viewport change (a
   *  per-frame `window.innerWidth` read is a layout flush — see updateCamera). */
  let wideViewCached = false;
  function refreshWideView(): void {
    wideViewCached = window.innerWidth > window.innerHeight && document.body.classList.contains('mj-touch');
  }
  const freeCam = { pos: new THREE.Vector3(8, 4, -18), look: new THREE.Vector3(0, 2, -14) };
  const steerModes: SteerMode[] = ['FWD', '4WS', 'CRAB'];
  let steerModeIdx = 0;
  let rearSteerQuick = false;   // A/D held → temporary 4WS

  inputs.onAction((a) => {
    if (a === 'camera') {
      // While a REPLAY plays the camera key cycles the replay's own shots (orbit → trackside →
      // chase) — the live camMode is not in use, and it comes back untouched when the replay ends.
      if (replay.playing) { cycleReplayCam(); return; }
      // ...otherwise it is the player's camera: chase ↔ onboard, and any press gets you out of the
      // spectator drone (back to the mode it parked).
      if (camMode === 'drone') camMode = dronePrevMode;
      else if (camMode === 'chase') camMode = 'onboard';
      else if (camMode === 'onboard') camMode = 'driver';
      else camMode = 'chase';
    }
    if (a === 'steerMode') {
      steerModeIdx = (steerModeIdx + 1) % steerModes.length;
      truck.setSteerMode(steerModes[steerModeIdx]);
      const el = document.getElementById('steerModeTxt');
      if (el) el.textContent = steerModes[steerModeIdx];
      const tel = document.getElementById('steerMode');
      if (tel) tel.textContent = `4WS: ${steerModes[steerModeIdx]}`;
    }
    // R (mid-run respawn): the body/wear resets but a BENT 4-link stays bent for the rest of the
    // run — `keepLink` is the one thing that survives a respawn (only a new run straightens it).
    if (a === 'reset') resetTruck(true);
  });

  /**
   * Body-origin clearance (m) that keeps a fully drooped tire out of the dirt. Jolt's wheels are
   * virtual: at spawn the suspension hangs at `suspMin + travel` and the tire hangs its radius
   * below that, so the chassis origin must sit at least this high above the surface or the tires
   * start inside it. Stock tune (travel 0.82, 8 psi) = 0.20 + 0.82 + 0.838 = 1.858 m, which is
   * more than originHeight + SPAWN_RIDE_DROP (1.69 m) — hence this clamp. 3 cm of air is added
   * so a wheel never *starts* in contact.
   */
  function spawnClearance(tune: any): number {
    const travel = tune && typeof tune.travel === 'number' ? tune.travel : (TRUCK.suspMax - TRUCK.suspMin);
    const psiF = tune && typeof tune.tirePressureFront === 'number' ? tune.tirePressureFront : 8;
    const psiR = tune && typeof tune.tirePressureRear === 'number' ? tune.tirePressureRear : 8;
    const radius = TRUCK.wheelRadius * (1 + (Math.max(psiF, psiR) - 8) * 0.004);
    return TRUCK.suspMin + Math.max(0, travel) + radius + 0.03;
  }

  /**
   * THE UPRIGHT INVARIANT for the player's own truck: reads its up-vector dot with world +Y and
   * shouts when it is not standing on its wheels (floor 0.99, i.e. inside 8 deg of vertical).
   * Called at every placement (`resetTruckTo`) and at every run start, so a start-line flip shows
   * up in the console and in `__MJ.upright()` instead of in a player's race.
   */
  function checkUpright(where: string): boolean {
    const upY = truckUpY(truck);
    // A SLOPE GRID (an authored hill start — Glendale WF racing) is upright ON ITS WHEELS at ~0.75+
    // the flat check would call a truck parked on a 29 deg bank "flipped". The race knows whether
    // its grid is a slope grid (Race.uprightReport().slope), so borrow that floor; everything else
    // keeps the flat 0.99 invariant. `race` is built after this function, hence the try.
    let floor = 0.99;
    try { if (race && race.uprightReport && race.uprightReport().slope) floor = Race.UPRIGHT_SLOPE_MIN; } catch { /* boot */ }
    const ok = upY >= floor;
    uprightLog.push({ where, ok, upY: +upY.toFixed(4) });
    if (uprightLog.length > 12) uprightLog.shift();
    if (!ok) {
      console.warn(`[truck] NOT UPRIGHT at ${where}: upY ${upY.toFixed(4)} ` +
        `(pose ${JSON.stringify(lastSpawnPose)}, phase ${game.phase})`);
    }
    return ok;
  }

  function resetTruck(keepLink = false) {
    // The event's start line: the track's spawn pad (arena.spawn.x/z, ground height arena.spawn.y).
    resetTruckTo(arena.spawn.x, arena.spawn.z, 0, arena.spawn.y);
    // Every reset is a fresh truck: zero the mechanical wear (src/damage.ts) — EXCEPT the R-key
    // respawn inside a run, which passes keepLink: a bent 4-link is a permanent pull for the rest
    // of the run and only the countdown (Game.onRunStart) straightens it again.
    damageModel.reset(keepLink === true);
    rii.reset();                       // a respotted truck is back inside the line, engine running
  }

  /**
   * Teleport the primary truck to (x, z) facing `headingDeg` (0 = +Z, 90 = +X), at rest.
   * `groundY` overrides the dirt height under the point (the spawn pad carries its own from
   * meta.json); the ride height is the same clearance rule resetTruck() has always used.
   * This is the one teleport path: the freestyle reset, the boot placement and RACE mode's grid
   * slots (src/racing.ts `placePlayer`) all go through it.
   */
  function resetTruckTo(x: number, z: number, headingDeg = 0, groundY?: number) {
    const Jolt = ctx.Jolt;
    const bi = ctx.bodyInterface;
    const id = truck.body.GetID();
    // Spawn on the flat top of the central platform (arena.spawn: x 0, z -12, ground 1.477 m, flat
    // across the whole 3.05 m wheelbase). The old (0, y, -14) put the rear axle 0.3 m down the south
    // approach slope, so the truck rolled away on its own as soon as the brakes came off —
    // measured 1.4 mph at 0.75 s and 8.4 mph by 5 s. The body origin sits SPAWN_RIDE_DROP above
    // its settled ride height so it drops the last few centimetres onto the springs.
    //
    // ...and never lower than a fully drooped tire: Jolt's wheels are virtual cast cylinders, so
    // at spawn the suspension hangs at its maximum length, `suspMin + travel + radius` below the
    // chassis origin (1.858 m stock). originHeight + SPAWN_RIDE_DROP is only 1.69 m, so the old
    // placement started all four tires ~17 cm INSIDE the dirt — the vehicle constraint answered
    // with a full-compression spring kick on every reset. Measured clearance is enforced here.
    //
    // THE POSE ITSELF COMES FROM THE ONE CANONICAL HELPER (truck.ts uprightSpawnPose): the ground
    // is the HIGHEST dirt under the whole footprint (a grid slot next to a bank used to bury the
    // downhill-side tyres 1.3-1.7 m and throw the truck over at the start line) and the rotation
    // is a yaw-only quaternion built from the half angle, so pitch and roll are EXACTLY 0 and the
    // truck's own up is world +Y. Every placement path in the game — the freestyle reset, the boot
    // spawn, the RACE bracket grid, a career heat, the net race's lane 0 — is this function.
    const clearance = Math.max(TRUCK.originHeight + SPAWN_RIDE_DROP, spawnClearance(currentTuning()));
    const pad = Number.isFinite(groundY as number) ? (groundY as number) : null;
    const pose = uprightSpawnPose(x, z, headingDeg, (sx, sz) => {
      const g = terrainYAt(sx, sz);
      return pad !== null && Math.hypot(sx - x, sz - z) < 0.01 ? Math.max(pad, g) : g;
    }, clearance);
    const jq = new Jolt.Quat(pose.q.x, pose.q.y, pose.q.z, pose.q.w);
    const pos = new Jolt.RVec3(pose.x, pose.y, pose.z);
    if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, jq, Jolt.EActivation_Activate);
    else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, jq, Jolt.EActivation_Activate); }
    truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
    truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
    lastSpawnPose = { x: pose.x, y: +pose.y.toFixed(3), z: pose.z, headingDeg, groundY: +pose.groundY.toFixed(3), relief: +pose.relief.toFixed(3), upY: pose.upY };
    // a rebuilt / teleported truck keeps the user's tune
    applyTuningToTruck();
    // ...and it must not be *interpolated* from wherever it was before. truck.root.position is
    // lerp(prevPos, currPos, alpha): a teleport that leaves prev/curr on the old spot draws the
    // truck sliding the whole way across the arena in one frame, straight through the dirt, and
    // then snapping to the start line on the next — measured 44 m of render-vs-body divergence
    // after a reset (soak peakRenderErr 29.6 m in live play at 4x CPU throttle). This is the
    // "I drop through the bottom of the ground then pop back up" report, the other half of it.
    syncVisualToBody();
    // the invariant: the truck is on its wheels the moment it is placed (see checkUpright)
    checkUpright('place');
    // a placement hands the rear axle back to the R-selected steer mode (no held rear command
    // survives a respot: the driver is not holding the key after a teleport)
    try { rearSteerQuick = false; truck.setRearSteer(null); } catch { /* truck not built yet */ }
    // ...and the POWER-BRAKE state goes with it: `place()` does not touch the wheel settings, so a
    // held preload's 36000 N·m per-wheel brake would survive the teleport as a locked parking brake
    // (docs/CONVERTER-PRELOAD.md §6).
    try { truck.resetPowerBrake(); } catch { /* truck not built yet */ }
    // Boot-time call happens before `assist` exists (it is declared below): the flag, not a
    // try/catch, keeps that first reset from being a TDZ throw.
    if (assistReady) resetAssist();
  }

  /** Re-seat the render-side transform on the physics body right now: curr = body, prev = curr.
   *  Every teleport (reset, probe `place`, the under-terrain safety net) must call this, or the
   *  interpolator smears the visual truck from the old spot to the new one. */
  function syncVisualToBody() {
    readBodyTransform(truck);
    latchPrevTransform(truck);
    truck.root.position.copy(truck.currPos);
    // the ROOT's rotation too: a placement writes a yaw-only quaternion, and leaving the drawn
    // truck to catch up on the next interpolated frame is how a flipped root survives a frame
    truck.root.quaternion.copy(truck.currQuat);
  }

  // ---------- optional sibling systems: tuning store + panel, garage, truck catalogue ----------

  /** The store's current tuning, or null when the store has not loaded. */
  function currentTuning(): any {
    if (!tuningStore) return null;
    try {
      const t = typeof tuningStore.get === 'function' ? tuningStore.get() : tuningStore.current;
      return t ?? null;
    } catch (e) {
      console.warn('[tuning] could not read the store', e);
      return null;
    }
  }

  /** Hand a tuning object to the truck. False when there is nothing to apply it with. */
  function applyTuningToTruck(tune?: any): boolean {
    const t = tune ?? currentTuning();
    if (!t) return false;
    const apply = (truck as any).applyTuning;
    if (typeof apply !== 'function') return false; // truck.ts build without tuning support
    try {
      apply.call(truck, t);
      return true;
    } catch (e) {
      console.warn('[tuning] applyTuning failed', e);
      return false;
    }
  }

  /**
   * Patch the live tune. Goes through the store when it is there (its subscribers — this
   * file's included — re-apply to the truck); otherwise the patch is merged onto whatever
   * the truck reports and applied straight to the truck.
   */
  function patchTuning(patch: any): boolean {
    if (tuningStore && typeof tuningStore.set === 'function') {
      try {
        tuningStore.set(patch ?? {});
        return true;
      } catch (e) {
        console.warn('[tuning] store.set failed — patching the truck directly', e);
      }
    }
    let cur: any = null;
    try { cur = (truck as any).getTuning?.() ?? null; } catch { cur = null; }
    return applyTuningToTruck({ ...(cur ?? {}), ...(patch ?? {}) });
  }

  /** Ask the panel whether it is open; falls back to the flag this file keeps. */
  function panelIsOpen(mod: any): boolean {
    if (!mod) return tuningPanelOpen;
    try {
      for (const key of ['isTuningPanelOpen', 'isOpen', 'tuningPanelOpen', 'panelOpen']) {
        const v = mod[key];
        if (typeof v === 'function') return !!v();
        if (typeof v === 'boolean') return v;
      }
    } catch { /* fall through to the local flag */ }
    return tuningPanelOpen;
  }

  /** Open or close the tuning overlay. True when the panel took the call. */
  async function setTuningPanel(open: boolean): Promise<boolean> {
    const mod = await loadSibling('tuningUi');
    if (!mod) { tuningPanelOpen = false; return false; }
    const fn = open
      ? (mod.openTuningPanel ?? mod.openPanel ?? mod.open)
      : (mod.closeTuningPanel ?? mod.closePanel ?? mod.close);
    if (typeof fn !== 'function') return false;
    try {
      fn();
      tuningPanelOpen = open;
      return true;
    } catch (e) {
      console.warn('[tuning] panel toggle failed', e);
      return false;
    }
  }

  /** 'T': toggle the overlay. Panel only — physics, inputs and the clock are untouched. */
  async function toggleTuningPanel(): Promise<boolean> {
    const mod = await loadSibling('tuningUi');
    if (!mod) return false;
    return setTuningPanel(!panelIsOpen(mod));
  }

  /** True while the garage overlay is up. */
  let garageOpen = false;

  /** Open the garage overlay if the module is there; false when it is not (or failed). */
  async function openGarageOverlay(opts: any = {}): Promise<boolean> {
    const mod = await loadSibling('garage');
    const openGarage = mod?.openGarage;
    if (typeof openGarage !== 'function') return false;
    try {
      const res = openGarage(opts);
      if (res === false) { garageOpen = false; return false; }
      garageOpen = true;
      if (res && typeof res.then === 'function') await res;
      // A garage that never actually appeared (no #garage overlay in index.html) must not
      // swallow the Start press — report failure so the caller can fall back.
      const probe = (window as any).__GARAGE?.state?.();
      if (probe && probe.open === false) {
        garageOpen = false;
        return false;
      }
      return true;
    } catch (e) {
      console.warn('[garage] could not open the garage', e);
      garageOpen = false;
      return false;
    }
  }

  /** The classic start path: audio, back to the start line, clock starts. */
  function beginRun(drivers: string[], practice: boolean, raceMode = false) {
    // CAREER: a career competition owns the game while it is on screen — there is no path from
    // the menu into practice, a fresh event or a re-run of a competition from here.
    const careerBlocked = careerMenuBlock();
    if (careerBlocked) {
      console.info(`[career] menu START refused — ${careerBlocked}`);
      // the career is the screen: the menu stays DOWN behind it (see careerOwnsScreen)
      if (!careerOwnsScreen()) ui.showMenu(true);
      try { netplay.ui.toast(careerBlocked, ''); } catch { /* the toast is a nicety */ }
      return;
    }
    audio.start();
    audio.resume();
    // The HUD becomes visible now and the menu overlay stops covering the canvas: re-run the
    // viewport pass so the round starts on a correctly sized canvas/camera/HUD without a rotate.
    requestViewportSync('round-start');
    if (raceMode) {
      // RACE (src/racing.ts): the two-lane bracket. It puts both trucks on the grid itself and
      // drives the 3-2-1 through the same Game countdown; freestyle's reset/beginEvent are not
      // touched so the practice and event paths below stay exactly as they were.
      void race.startBracket();
      return;
    }
    resetTruck();
    game.beginEvent(drivers, practice);
  }

  /**
   * `#startBtn`: the garage opens first and the player picks a truck; the event begins when
   * it closes. If the garage module is missing (or refuses to open) this is exactly the old
   * start-immediately flow. The run can only be started once per button press.
   */
  async function startFlow(drivers: string[], practice: boolean, raceMode = false) {
    // CAREER: the menu's START must not open the garage over a career competition
    const careerBlocked = careerMenuBlock();
    if (careerBlocked) {
      console.info(`[career] menu START refused — ${careerBlocked}`);
      // the career is the screen: the menu stays DOWN behind it (see careerOwnsScreen)
      if (!careerOwnsScreen()) ui.showMenu(true);
      try { netplay.ui.toast(careerBlocked, ''); } catch { /* the toast is a nicety */ }
      return;
    }
    if (raceMode && !trackHasRace) {
      // no authored course here: fall back to freestyle rather than racing a straight line
      raceMode = false;
      try { netplay.ui.toast('no race course on this track — freestyle instead', ''); } catch { /* */ }
      console.info('[race] no authored racing.json for this track: RACE disabled, freestyle instead');
    }
    let done = false;
    const run = (truckId?: string) => {
      if (done) return;
      done = true;
      garageOpen = false;
      if (truckId) console.info(`[garage] truck selected: ${truckId}`);
      beginRun(drivers, practice, raceMode);
    };
    const opened = await openGarageOverlay({
      drivers,
      practice,
      // BACK / Escape in the truck picker CANCELS the start (the user: "If I try and start a race
      // then click the back button it doesn't work"): only a LOCK IN begins the run. Without the
      // reason the garage's onClose fired for both, so BACK started the race anyway.
      onClose: (truckId?: string, reason?: string) => {
        if (reason === 'cancel') {
          garageOpen = false;
          ui.showMenu(true);
          console.info('[garage] start cancelled from the truck picker');
          return;
        }
        run(truckId);
      },
      onStart: (truckId?: string) => { run(truckId); },
    });
    if (!opened) run(); // no garage module: keep the old behaviour
  }

  // ---- HOT SEAT: each driver picks their own truck ----------------------------------------------

  /**
   * PER-DRIVER TRUCK MEMORY (localStorage `mj-hotseat-trucks-v1`, a `{ driverName: truckId }` map).
   *
   * The user's ask is a 4-driver hot seat where each driver picks their own truck. Remembering the
   * pick BY DRIVER NAME means the same four people do not re-pick from scratch at every event.
   * It is only a SEED, never a source of truth: the id is handed to the picker as `initialId` and
   * src/garage.ts ignores any id that is not in the catalog it actually loaded (`defOf`), so a
   * truck dropped from the roster — or a hand-edited / half-written entry — can never wedge a
   * picker; the picker just opens on the game's own selection instead. The game's selection stays
   * `mj-truck`, which is the key that decides what the truck IS.
   */
  const HOTSEAT_TRUCKS_KEY = 'mj-hotseat-trucks-v1';
  function hotSeatNameKey(name: string): string { return String(name || '').trim().toLowerCase(); }
  function hotSeatTruckFor(name: string): string {
    try {
      const raw = localStorage.getItem(HOTSEAT_TRUCKS_KEY);
      if (!raw) return '';
      const map = JSON.parse(raw);
      if (!map || typeof map !== 'object' || Array.isArray(map)) return '';
      const id = (map as Record<string, unknown>)[hotSeatNameKey(name)];
      return typeof id === 'string' ? id.trim().toLowerCase() : '';
    } catch { return ''; }
  }
  function rememberHotSeatTruck(name: string, id: string): void {
    const key = hotSeatNameKey(name);
    const val = String(id || '').trim().toLowerCase();
    if (!key || !val) return;
    try {
      const raw = localStorage.getItem(HOTSEAT_TRUCKS_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      const map: Record<string, string> = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        ? parsed as Record<string, string> : {};
      if (map[key] === val) return;
      map[key] = val;
      localStorage.setItem(HOTSEAT_TRUCKS_KEY, JSON.stringify(map));
    } catch { /* private mode / bad JSON: the memory is a nicety, the pick still happens */ }
  }

  /**
   * Wait (bounded) for the picked truck's BODY to be the one on the hero truck.
   *
   * `setSelectedTruckId` hot-swaps the body ASYNCHRONOUSLY (src/heroModel.ts `runApply`: a new body
   * family is a GLB load, a same-family pick is a livery swap), and the chassis layout
   * (`applyEngineLayout`) runs synchronously on the same event. A seat's run must start on the
   * truck that was picked, so the countdown waits for the body to land instead of the new body
   * arriving a beat into the run. Bounded: a body that will not load must not swallow the turn.
   */
  async function waitForHeroBody(id: string, ms = 3000): Promise<boolean> {
    const want = String(id || '').trim().toLowerCase();
    if (!want) return false;
    const t0 = performance.now();
    for (;;) {
      const st: any = (window as any).__HERO?.state?.();
      if (st && !st.pending && (String(st.id ?? '').toLowerCase() === want || String(st.attemptId ?? '') === want)) {
        return true;
      }
      if (performance.now() - t0 > ms) return false;
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  /**
   * THE SCORECARD'S NEXT DRIVER (the old `onNext`: `resetTruck(); if (!game.nextDriver()) …`).
   *
   * HOT SEAT: in a MULTI-DRIVER event every seat after the first picks its OWN truck here, in the
   * same garage overlay the menu's START uses, BEFORE that driver's countdown. Driver 1 is
   * untouched (menu START → picker → run), and so is everything that is not a multi-driver
   * freestyle/practice event:
   *   - LOCK IN (`reason === 'commit'`) → the truck is stored (src/garage.ts commit →
   *     writeStoredId + setSelectedTruckId, so the hero body hot-swaps and the chassis layout
   *     follows), we wait for the new body to be mounted, then the seat advances and the run
   *     starts on the new truck;
   *   - BACK / Escape (`reason === 'cancel'`) → NOTHING advances: the scorecard comes back for the
   *     driver whose run just ended, so the event resumes exactly where it stopped;
   *   - a single-driver event, 2-WHEEL SKILLS, a career competition and the RACE bracket take the
   *     plain `game.nextDriver()` path they have always taken (the bracket picks its own field).
   */
  async function nextTurnFlow(): Promise<void> {
    requestViewportSync('overlay-close');
    resetTruck();
    const nextIdx = game.currentIdx + 1;
    const hotSeat = !game.raceMode && !game.skillsMode && !game.careerMode
      && game.drivers.length > 1 && nextIdx >= 1 && nextIdx < game.drivers.length;
    if (!hotSeat) {
      if (!game.nextDriver()) ui.showMenu(true);
      return;
    }
    const driver = game.drivers[nextIdx] || `Driver ${nextIdx + 1}`;
    const seat = { name: driver, index: nextIdx, total: game.drivers.length };

    // The garage reports the close ONCE, through onClose; this promise turns it into a decision.
    let settle: ((r: { id: string; reason: string }) => void) | null = null;
    const choice = new Promise<{ id: string; reason: string }>((res) => { settle = res; });
    const decide = (id: string | undefined, reason: string) => {
      const fn = settle;
      settle = null;
      if (fn) fn({ id: String(id || ''), reason });
    };
    const opened = await openGarageOverlay({
      drivers: game.drivers,
      practice: game.practice,
      turn: seat,
      initialId: hotSeatTruckFor(driver) || undefined,
      onClose: (truckId?: string, reason?: string) => {
        garageOpen = false;
        decide(truckId, reason || 'commit');
      },
      onStart: (truckId?: string) => { garageOpen = false; decide(truckId, 'commit'); },
    });
    if (!opened) {                        // no garage module: never lose the turn over it
      decide('', 'cancel');
      if (!game.nextDriver()) ui.showMenu(true);
      return;
    }
    const pick = await choice;
    if (pick.reason !== 'commit' || !pick.id) {
      console.info(`[hotseat] picker cancelled for driver ${nextIdx + 1} (${driver}) — seat kept, scorecard back`);
      if (game.lastResult) {
        ui.showScorecard(game.lastResult, game.currentIdx >= game.drivers.length - 1, game.practice);
      } else {
        ui.showMenu(true);
      }
      return;
    }
    // The truck for this seat is committed: wait for its body, put it back on the start line, and
    // only then hand the seat over (which starts the countdown — on the NEW truck, not mid-swap).
    rememberHotSeatTruck(driver, pick.id);
    const mounted = await waitForHeroBody(pick.id);
    if (!mounted) console.warn(`[hotseat] body ${pick.id} not mounted within 3 s — starting driver ${nextIdx + 1} anyway`);
    console.info(`[hotseat] driver ${nextIdx + 1}/${game.drivers.length} (${driver}) picked ${pick.id}` +
      (mounted ? ' — body on the truck' : ''));
    resetTruck();
    if (!game.nextDriver()) ui.showMenu(true);
  }

  let siblingsWired = false;

  /** Pull the optional modules in once: apply the stored tune, then follow changes. */
  async function wireSiblings(): Promise<void> {
    if (siblingsWired) return;
    siblingsWired = true;

    // 1. tuning store -> fresh truck, and again on every later change
    const tuningMod = await loadSibling('tuning');
    const store = tuningMod?.tuningStore ?? tuningMod?.default ?? null;
    if (store) {
      tuningStore = store;
      applyTuningToTruck();
      if (typeof store.subscribe === 'function') {
        try {
          store.subscribe(() => { applyTuningToTruck(); });
        } catch (e) {
          console.warn('[tuning] subscribe failed', e);
        }
      }
    }

    // 2. truck catalogue: a different body swaps the hero model in heroModel, so main only
    //    has to keep the tune on the truck and, out of a run, put it back on the start line
    const trucksMod = await loadSibling('trucks');
    const onTruckChange = trucksMod?.onTruckChange;
    if (typeof onTruckChange === 'function') {
      try {
        onTruckChange(() => {
          applyTuningToTruck();
          if (game.phase === 'menu') resetTruck();
          applyTruckText();     // the HUD title follows the pick, however it was made
        });
      } catch (e) {
        console.warn('[trucks] onTruckChange failed', e);
      }
    }
  }

  progress(80, 'settling the dirt…');
  // The field build is the longest silent stretch of the boot (see watchFieldBuild): terrain.json
  // + props.json + the prop GLB downloads + the height-field and prop colliders + the static
  // merge, none of which reports anything until `arena.ready` resolves. The watcher beats from
  // the arena's own counters, so a beat means real progress and a genuine hang still reaches the
  // watchdog's 15 s.
  const fieldBeats = watchFieldBuild(arena, scene);
  try {
    await arena.ready.catch(() => undefined);
  } finally {
    fieldBeats();
  }
  bootStage(`field ready (${arena.props.colliders.length} prop colliders)`);

  // ---------- everything the player SEES ON THE TRACK is in before the splash comes down ----
  //
  // `arena.ready` now includes the paint layer (`deferDecals: false`), so the decal atlas PNGs
  // are already in. What is still on the wire at this point is everything that used to be
  // attached AFTER the first frame, and each of these is visible the moment the menu comes up:
  //
  //   - the track's own dirt / apron maps (2k JPEGs that REPLACE the generic sets the materials
  //     were seeded with — the dirt literally changed texture a second into play);
  //   - the arena's shared PBR sets (dirt, concrete, steel, rubber: the stadium and the props);
  //   - the crush wrecks (their GLBs have been downloading since the top of main()) and the
  //     Cookies pack — 20 wrecked cars sitting on the dirt the camera orbits at spawn.
  //
  // Each one reports where it is into the splash, so a slow link shows "loading track textures
  // 4/9 · 61 %" instead of a frozen bar, and each is bounded: a texture that never arrives or
  // 404s leaves its fallback in place and the boot still finishes.
  progress(84, 'loading track textures…');
  await settleSpawnTextures();
  progress(88, 'rolling out the wrecks…');
  const wrecksIn = await attachWrecks();
  // The props, the paint and the wrecks are all in the scene now, so the static-scene freeze and
  // the truck detail budget are computed against the field the player is actually going to see
  // (they used to be computed without the wrecks, which made the first wreck of a run hitch).
  refreshSceneOpt();
  applyDetailBudget();
  // The truck was built before the track's terrain.json arrived (truck.ts wants a ground height at
  // build time). A track whose meta.json names its own start pad has moved arena.spawn, so the
  // truck is seated there now; on Allegiant the pad is the same verified (0, -12) platform spot
  // it was always on, and the truck is left exactly where the first reset put it.
  if (Math.hypot(arena.spawn.x - bootSpawn.x, arena.spawn.z - bootSpawn.z) > 0.01) resetTruck();
  // Optional sibling systems: pull them in before the first frame, but never let a slow or
  // missing module hold up the boot (the race caps the wait).
  await Promise.race([
    wireSiblings(),
    new Promise<void>((resolve) => { setTimeout(resolve, 1500); }),
  ]);
  progress(92, 'warming up the lights…');

  // ---------- shader warm-up (the first-use compile stall) ----------
  // three compiles a material's program the first time it is DRAWN, and that compile blocks the
  // frame it lands on. Measured on the phone proxy at 4x CPU throttle: the first frame that
  // draws a new material costs 60-400 ms, and the same stall used to fire again when the crush
  // wrecks attached after the first frame (fresh programs) — that is the "the game hitches when
  // it starts" report. Both are avoidable: `renderer.compile(scene, camera)` builds every program
  // for the current scene/camera graph up front, and one throwaway render then uploads the
  // textures and fills the depth pass. All of it happens behind the boot splash, and the frame
  // loop starts from a state where every program it is about to use already exists — including
  // the wrecks' and the paint layer's, which are in the scene by the time this runs.
  const warmUp = { ms: 0, programs: 0, passes: 0 };
  /**
   * `blocking` = the boot path (the splash is up, nothing is on screen): renderer.compile() +
   * one render through the normal funnel, so every program, every texture upload, the shadow
   * map and the post chain exist before the first frame the player sees.
   *
   * `async` = mid-play (a later attach, e.g. a track switch's second pass): `compileAsync` links through
   * KHR_parallel_shader_compile without blocking the main thread — the synchronous compile of
   * those ~38 programs measured 435 ms unthrottled (1.5-2 s at 4x CPU throttle) and landed on a
   * gameplay frame. Then ONE render to bind what is left.
   */
  function warmUpShaders(why: string, blocking = true): void {
    try {
      const t0 = performance.now();
      if (blocking) {
        renderer.compile(scene, camera);
        render();                       // texture uploads + the depth pass, same funnel as the loop
        warmUp.passes++;
      } else {
        const ca: any = (renderer as any).compileAsync;
        if (typeof ca !== 'function') return;
        void ca.call(renderer, scene, camera).then(() => { render(); warmUp.passes++; }).catch(() => undefined);
        return;
      }
      warmUp.programs = renderer.info.programs ? renderer.info.programs.length : 0;
      warmUp.ms += performance.now() - t0;
      console.info(`[warmup] ${why}: ${warmUp.programs} programs ready in ${Math.round(performance.now() - t0)} ms`);
    } catch (e) {
      console.warn('[warmup] shader precompile skipped', e);
    }
  }
  // "the GPU is working", sent before the compile starts (see the beat after it).
  bootSoftBeat();
  // ---------- the shell TEAR path's first-use build (the 0.4 s mid-run hitch) ----------------
  // docs/PERF-pass13.md: the only 0.3-0.4 s stall left in a throttled pile run is NOT a shader
  // compile and NOT the render at all. Measured at 4x CPU throttle on the iPhone proxy, Fargo
  // pile: a 372 ms frame whose `physics` section took 335 ms, of which the `damage` section
  // (`damageModel.step`, src/damage.ts) was **298.5 ms against a 0.1 ms p50** — one frame in
  // 400. Across that frame the renderer created **0 programs (0 gl.linkProgram), 0 textures
  // (0 texImage2D), 0 geometries** and the heap grew 9 MB, i.e. nothing was compiled or
  // uploaded: the fibre-glass shell (src/shellDamage.ts) built its tear. Forcing one panel
  // through the same entry point an impact uses costs **712 ms at 4x** (a full 8-panel tear
  // measured 808 ms inside the damage section), and it costs it again after a repair, so most
  // of it is per-tear geometry work that belongs to shellDamage.ts (reported, not fixed here —
  // it is not this file's module). What IS a one-off and can be moved behind the splash is the
  // FIRST tear's own additions: the crack mesh's material/program and the debris mesh's
  // buffers — pre-built here with a throwaway tear of one panel, then put back exactly as the
  // truck was built (`repairShell` restores every vertex, index and visibility, `settleShellDebris`
  // drops nothing: verified `__SHELL.summary()` == {damaged 0, gone 0, debris 0} after repair).
  const shellWarm = { ms: 0, ok: false, reason: '' };
  /** A neutral step input: the tear is built in `shellStep`, so the warm-up must run a few. */
  const shellWarmInput: any = {
    dt: 1 / 120, upY: 1, rollSin: 0, fwdY: 0, vy: 0, latMps: 0, fwdMps: 0, speedMps: 0,
    loaded: [1, 1, 1, 1], suspLen: [0.5, 0.5, 0.5, 0.5],
  };
  function warmShellTear(): void {
    try {
      const before = shellSummary();
      if (!before || (before as any).attached !== true) { shellWarm.reason = 'shell not attached'; return; }
      const worn = (before as any).damaged || 0;
      const t0 = performance.now();
      shellImpact('hood', 1);
      for (let i = 0; i < 4; i++) shellStep(shellWarmInput);
      settleShellDebris();
      repairShell();
      // the truck must be exactly as it arrived: an intact shell, no debris
      const after: any = shellSummary();
      shellWarm.ok = !!after && (after.damaged || 0) === 0 && (after.debris || 0) === 0;
      shellWarm.ms = Math.round((performance.now() - t0) * 10) / 10;
      bootStage(`shell tear warm (${Math.round(shellWarm.ms)} ms)`);
      console.info(`[warmup] shell tear path warm in ${Math.round(shellWarm.ms)} ms`,
        { ok: shellWarm.ok, wornBefore: worn, after: { damaged: after && after.damaged, debris: after && after.debris } });
    } catch (e) {
      shellWarm.reason = String(e);
      console.warn('[warmup] shell tear prewarm skipped', e);
    }
  }
  warmShellTear();
  // Draw the COARSE terrain index in this warm-up render: the `performance` preset's index
  // buffer is built at boot (captureTerrainIndex) but three only creates its GL buffer the first
  // time it is drawn — and that first draw is exactly the frame a ladder step lands on.
  applyTerrainLod(2);
  warmUpShaders('boot');
  applyTerrainLod(quality.terrainLod);
  // ---------- preset-step warm-up: a ladder step must cost nothing when it fires ----------
  // Both of these run once, here, behind the splash, and both exist so a later ladder step
  // allocates nothing:
  //   shadow  - one depth target per shadow size the ladder can reach. Built with an ORDINARY
  //             render(): quality.beginShadowWarm(size) parks the light on that size with
  //             `map = null`, render() lets three construct the target, endShadowWarm() captures
  //             it into the pool. (three's shadowMap.render() cannot be called on its own: it
  //             throws inside, after binding the new target, which left the renderer drawing
  //             into a shadow map — measured: getRenderTarget() stuck at 512x512.)
  //   shaders - the other tiers' program variants: 0 new programs on the phones (both tiers
  //             compile the same ones), it covers any preset that flips a material define.
  let presetWarm = { shadow: null as any, shaders: null as any, terrainLod: 0 };
  try {
    const t0 = performance.now();
    const sizes = quality.ladderShadowSizes();
    let targets = 0;
    let built = [];
    for (let i = 0; i < sizes.length; i++) {
      const tok = quality.beginShadowWarm(sizes[i]);
      if (!tok) continue;                       // already warm (this preset's own size)
      try { render(); } catch { /* ignore */ }
      const n = quality.endShadowWarm(tok);
      targets += n;
      if (n > 0) built.push(sizes[i]);
    }
    presetWarm.shadow = { sizes, targets, built, ms: Math.round((performance.now() - t0) * 10) / 10 };
    presetWarm.shaders = quality.prewarmShaderVariants(camera);
    presetWarm.terrainLod = quality.terrainLod;
    const ms = Math.round(performance.now() - t0);
    console.info('[warmup] preset step prewarmed', {
      shadowSizes: presetWarm.shadow.sizes, shadowTargets: presetWarm.shadow.targets,
      shadowBuilt: presetWarm.shadow.built, shadowMs: presetWarm.shadow.ms,
      shaderPrograms: presetWarm.shaders.compiled, shaderMs: presetWarm.shaders.ms,
      terrainIndexVariants: terrainIdx.half ? 2 : 1, ms,
    });
  } catch (e) {
    console.warn('[warmup] preset-step prewarm skipped', e);
  }
  bootSoftBeat();
  // The warm-up is a single synchronous block of shader compiles + texture uploads (measured 4.8 s
  // at 6x throttle here, and a phone's Metal/UPLOAD path is slower still). It reports nothing:
  // the assets it touches were all loaded long ago, so the last label on screen is "warming up
  // the lights…" — or, if a background GLB finished during it, that GLB. A soft beat either side
  // says "the GPU is working" (45 s ceiling), the hard beat after it is real progress, and the
  // yield lets the splash repaint and the watchdog tick on time.
  bootStage(`shaders up (${warmUp.programs} programs, ${Math.round(warmUp.ms)} ms)`);
  await yieldToUi();

  // ---------- run clock is owned by the Game object ----------
  let acc = 0;
  let lastTime = performance.now();

  // ---------- chase camera state ----------
  const camPos = new THREE.Vector3(0, 6, -16);
  const camLook = new THREE.Vector3(0, 2, -6);
  const tmpV = new THREE.Vector3();
  const tmpF = new THREE.Vector3();
  /** Decaying landing-impact shake (1 = as hard as it gets), driven from afterStep. */
  let camShake = 0;
  /** Smoothed speed-driven field of view. */
  let camFov = camera.fov;

  const _up = new THREE.Vector3();
  const _fwd = new THREE.Vector3();

  const _q = new THREE.Quaternion();
  const _bp = new THREE.Vector3();
  const _wp = new THREE.Vector3();

  /**
   * The one snapshot object. snapshot() runs once per physics STEP (2-4x a frame), and it used to
   * allocate a fresh object plus a closure for `contact.some(...)` every time — ~10 short-lived
   * objects per frame, which is exactly the kind of garbage that lands a major GC on the worst
   * frame of a run. Every field is written in place now; the only reader (`afterStep`) consumes
   * it immediately, so nothing can hold a stale copy.
   */
  const snapOut: TruckSnapshot = {
    x: 0, y: 0, z: 0, upY: 1, pitch: 0, yawRate: 0, speedMph: 0, yVel: 0,
    contact: [false, false, false, false], wheelTravelIn: [0, 0, 0, 0], grounded: false, angSpeed: 0,
  } as any;
  function snapshot(telIn?: TruckTelemetry): TruckSnapshot {
    // afterStep() has already read this step's telemetry; re-reading it here cost three more
    // arrays + an object per step (2 steps a frame on a phone). The caller passes it in.
    const tel = telIn ?? truck.telemetry();
    const bp = truck.body.GetPosition();
    const bq = truck.body.GetRotation();
    _q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    _up.set(0, 1, 0).applyQuaternion(_q);
    _fwd.set(0, 0, 1).applyQuaternion(_q);
    const av = truck.body.GetAngularVelocity();
    const lv = truck.body.GetLinearVelocity();
    const o = snapOut as any;
    o.x = bp.GetX(); o.y = bp.GetY(); o.z = bp.GetZ();
    o.upY = _up.y;
    o.pitch = Math.asin(Math.max(-1, Math.min(1, _fwd.y)));
    o.yawRate = av.GetX() * _up.x + av.GetY() * _up.y + av.GetZ() * _up.z;
    o.speedMph = tel.speedMph;
    // the SIGNED forward speed (m/s): `speedMph` is an absolute value, so the judges cannot tell
    // a nose-down stoppie rolling forward from the same attitude backing up — the moonwalk
    // (src/judging.ts, TH.MOONWALK_*) is the one move that hangs on the sign of this number.
    o.fwdMps = tel.fwdMps;
    o.yVel = lv.GetY();
    o.contact = tel.contact;
    o.wheelTravelIn = tel.suspIn;
    const c = tel.contact;
    o.grounded = !!(c && (c[0] || c[1] || c[2] || c[3]));
    // |angular velocity| in rad/s: the rollover rule uses it to tell a dead-rested truck apart
    // from one that is still rocking / tumbling (a slow tumble is not "finished")
    o.angSpeed = Math.hypot(av.GetX(), av.GetY(), av.GetZ());
    return o;
  }

  // ---------- driver assist: rocking, launch ramp, air pitch ----------
  /**
   * Assist state, carried between physics steps. Never written back into Inputs — only the
   * values handed to truck.drive() and the body torque change, so a human driver stays in
   * charge of steering, braking and the handbrake.
   */
  const assist = {
    /** True while the automatic forward/reverse rock is running. */
    rocking: false,
    /** Which leg of the rock we are on: +1 drives the way the driver asked, -1 backs up. */
    leg: 1 as number,
    /** Direction the driver asked for when the rock started (+1 forward, -1 reverse). */
    dir: 1 as number,
    /** Seconds spent in the current leg. */
    legT: 0,
    /** Seconds the driver has held throttle while the truck crawls along. */
    creepT: 0,
    /** Seconds the driver has held throttle at all (gates the progress check). */
    askingT: 0,
    /** Seconds since the last displacement check. */
    probeT: 0,
    /** Where the truck was at the last displacement check. */
    probeX: 0,
    probeZ: 0,
    /** True when the last displacement check found no real progress. */
    noProgress: false,
    /** Seconds since a wheel last touched anything (keeps the rock out of mid-air). */
    groundT: 0,
    /** Seconds the truck has been rolling above ROCK_FREE_SPEED during the current rock. */
    freeT: 0,
    /** Where the truck was when the current rock started. */
    rockX: 0,
    rockZ: 0,
    /** Horizontal direction the driver wanted when the rock started (unit, already signed). */
    heading: new THREE.Vector3(0, 0, 1),
    /** Seconds of quiet left after a successful escape (stops the rock re-firing at once). */
    holdoff: 0,
    /** Seconds into the current standing start. */
    launchT: 0,
    /** True once this throttle press has already had its standing-start ramp. */
    launchDone: false,
    /** Body +X in world space: the axis the air-pitch torque acts about. */
    torqueAxis: new THREE.Vector3(1, 0, 0),
    /** Pitch rate about the body's X axis at the last air-control step (rad/s). */
    airPitchRate: 0,
    /** True while the air-pitch torque is being applied. */
    airPitching: false,
  };
  /** Reused Jolt Vec3 for the air-pitch torque (WASM objects are far too costly per step). */
  let airTorqueVec: any = null;
  let rockCueOn = false;
  assistReady = true;      // `assist` exists from here on: resets may clear it

  /** Show or hide the 'ROCKING' banner without stomping on the replay banner. */
  function setRockCue(on: boolean) {
    if (on === rockCueOn) return; // DOM is only touched on a state change
    rockCueOn = on;
    if (replay.playing) return; // the replay owns #msg while it plays
    const msg = document.getElementById('msg');
    if (!msg) return;
    if (on) { msg.textContent = ROCK_CUE; msg.style.opacity = '1'; }
    else if (msg.textContent === ROCK_CUE) { msg.textContent = ''; msg.style.opacity = '0'; }
  }

  /**
   * The rollover grace window, on screen. The run only ends once a truck has been RESTED on its lid
   * for ROLLOVER_HOLD (or hung up off its wheels for HANG_UP_HOLD); until then the clock is still
   * the player's, so say so and count down what is left — a wheelie, a two-wheel save or a roof
   * touch that gets rocked back never shows this for long, and it reads as a warning, not a verdict.
   */
  let runBannerText = '';   // last rollover banner text written to #msg
  function updateRunBanner() {
    const ro = game.rollover;
    let text = '';
    if (game.phase === 'running') {
      if (ro.invertedT > 0.05) {
        text = `UPSIDE DOWN — ROCK IT BACK  ${Math.max(0, ROLLOVER_HOLD - ro.invertedT).toFixed(1)}s`;
      } else if (ro.hangT > 0.05) {
        text = `ON ITS SIDE — DRIVE OUT  ${Math.max(0, HANG_UP_HOLD - ro.hangT).toFixed(1)}s`;
      }
    }
    if (text === runBannerText) return;
    const prev = runBannerText;
    runBannerText = text;
    if (replay.playing || rockCueOn) return; // the rock cue / replay own #msg
    const msg = document.getElementById('msg');
    if (!msg) return;
    if (text) { msg.textContent = text; msg.style.opacity = '1'; }
    else if (prev && msg.textContent === prev) { msg.textContent = ''; msg.style.opacity = '0'; }
  }

  /** Drop all assist state; called whenever the clock is not running so nothing leaks phases. */
  function resetAssist() {
    assist.rocking = false;
    assist.leg = 1;
    assist.dir = 1;
    assist.legT = 0;
    assist.creepT = 0;
    assist.askingT = 0;
    assist.probeT = 0;
    assist.noProgress = false;
    assist.groundT = 0;
    assist.freeT = 0;
    assist.holdoff = 0;
    assist.launchT = 0;
    assist.launchDone = false;
    assist.airPitching = false;
    assist.airPitchRate = 0;
    setRockCue(false);
  }

  /**
   * The forward value handed to truck.drive(), after real-driver corrections:
   *  - standing start: throttle eases in over LAUNCH_RAMP_TIME so the tires hook up;
   *  - blocked: the truck rocks, alternating forward and reverse legs every
   *    ROCK_HALF_CYCLE seconds, until the driver lifts off or the truck rolls free.
   * Reverse and brake are passed through untouched.
   */
  function assistedForward(dt: number, inp: DriveInput, tel: TruckTelemetry, speedMps: number): number {
    const throttle = inp.forward;
    const throttleMag = Math.abs(throttle);
    const dir = throttle < 0 ? -1 : 1;
    const grounded = tel.contact.some((c) => c);
    let slipMax = 0;
    for (let i = 0; i < tel.wheelSlip.length; i++) {
      const s = tel.wheelSlip[i] ?? 0;
      if (s > slipMax) slipMax = s;
    }

    assist.holdoff = Math.max(0, assist.holdoff - dt);

    // ---- stuck detection ----
    // (a) throttle held, truck crawling, tires spinning: nosed into a car or digging a rut
    // (b) throttle held at walking pace for a while without wheelspin: hung up on the belly
    // (c) no ground covered: a truck bouncing on its springs against a car still reports a
    //     metre per second or two, so judge progress by displacement instead of speed
    //
    // THE POWER-BRAKE IS NOT A STUCK TRUCK. Brake AND throttle at a standstill is the deliberate
    // converter preload (docs/CONVERTER-PRELOAD.md): holding it for PRELOAD_MAX_HOLD (1.2 s) would
    // otherwise cross ROCK_CREEP_TIME (1.2 s) / ROCK_PROBE_GRACE and the rock assist would start
    // driving the truck forwards and backwards — destroying the very hold the driver asked for.
    // `asking` is the "the driver wants to move" test, and it is false while both pedals are down.
    const powerBrake = inp.brake >= 0.5 && throttleMag >= ROCK_THROTTLE_MIN
      && speedMps < POWER_BRAKE_ROCK_SPEED;
    const asking = throttleMag > ROCK_THROTTLE_MIN && !powerBrake;
    if (powerBrake && assist.rocking) {
      assist.rocking = false;
      assist.leg = 1;
      assist.creepT = 0;
      assist.askingT = 0;
      assist.freeT = 0;
      setRockCue(false);
    }
    const slipping = grounded && slipMax > ROCK_SLIP_MIN;
    const stalled = asking && speedMps < ROCK_STUCK_SPEED && slipping;
    const crawling = asking && speedMps < ROCK_CREEP_SPEED;
    assist.creepT = crawling ? assist.creepT + dt : 0;

    const bp = truck.body.GetPosition();
    if (asking) {
      assist.askingT += dt;
      assist.probeT += dt;
      if (assist.probeT >= ROCK_PROBE_TIME) {
        const moved = Math.hypot(bp.GetX() - assist.probeX, bp.GetZ() - assist.probeZ);
        assist.noProgress = moved < ROCK_PROBE_MIN_DIST;
        assist.probeX = bp.GetX();
        assist.probeZ = bp.GetZ();
        assist.probeT = 0;
      }
    } else {
      assist.askingT = 0;
      assist.probeT = 0;
      assist.noProgress = false;
      assist.probeX = bp.GetX();
      assist.probeZ = bp.GetZ();
    }
    if (grounded) assist.groundT = 0; else assist.groundT += dt;
    const noProgress = assist.noProgress
      && assist.askingT > ROCK_PROBE_GRACE
      && assist.groundT < ROCK_GROUND_GRACE;
    const stuck = stalled || assist.creepT > ROCK_CREEP_TIME || noProgress;

    // ---- rocking maneuver ----
    if (assist.rocking) {
      // the truck is free once it has rolled away in the direction the driver asked for: a
      // momentary speed spike, or sliding sideways along the obstacle, is not freedom
      assist.freeT = speedMps > ROCK_FREE_SPEED ? assist.freeT + dt : 0;
      const progress = (bp.GetX() - assist.rockX) * assist.heading.x
        + (bp.GetZ() - assist.rockZ) * assist.heading.z;
      const freed = assist.freeT > ROCK_FREE_TIME || progress > ROCK_FREE_DIST;
      // the sampled throttle trails the pedal by the input smoothing, so treat "lifted" and
      // "now asking for the other direction" as the driver taking over again
      const released = !asking || throttle * assist.dir < 0;
      if (freed || released) {
        // done: the truck is rolling again, or the driver took the throttle back
        assist.rocking = false;
        assist.leg = 1;
        assist.legT = 0;
        assist.creepT = 0;
        assist.askingT = 0;
        assist.freeT = 0;
        assist.holdoff = freed ? ROCK_HOLDOFF : 0;
        setRockCue(false);
      } else {
        assist.legT += dt;
        if (assist.legT >= ROCK_HALF_CYCLE) {
          assist.legT -= ROCK_HALF_CYCLE;
          assist.leg = -assist.leg; // forward leg <-> reverse leg
        }
        return assist.dir * assist.leg * ROCK_AMPLITUDE;
      }
    } else if (stuck && assist.holdoff <= 0) {
      assist.rocking = true;
      assist.dir = dir; // always start by driving the way the driver asked
      assist.leg = 1;
      assist.legT = 0;
      assist.creepT = 0;
      assist.askingT = 0;
      assist.freeT = 0;
      assist.rockX = bp.GetX();
      assist.rockZ = bp.GetZ();
      // remember which way the driver wanted to go, so progress can be measured along it
      const bq = truck.body.GetRotation();
      _q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
      assist.heading.set(0, 0, 1).applyQuaternion(_q);
      assist.heading.y = 0;
      if (assist.heading.lengthSq() < 1e-6) assist.heading.set(0, 0, 1);
      assist.heading.normalize().multiplyScalar(assist.dir);
      setRockCue(true);
      return assist.dir * ROCK_AMPLITUDE;
    }

    // ---- standing-start ramp (forward only: reverse and brake stay untouched) ----
    let fwd = throttle;
    if (throttle > 0.02) {
      if (!assist.launchDone) {
        if (speedMps < LAUNCH_STANDSTILL_SPEED) {
          assist.launchT += dt;
          const k = Math.min(1, assist.launchT / LAUNCH_RAMP_TIME);
          fwd *= k;
          if (k >= 1) assist.launchDone = true; // ramp finished for this press
        } else {
          assist.launchDone = true; // already rolling, nothing to smooth
        }
      }
    } else {
      assist.launchDone = false; // pedal released: the next press gets a fresh ramp
      assist.launchT = 0;
    }
    return fwd;
  }

  /**
   * Air pitch control. A raycast vehicle never sees the torque reaction of the spinning
   * wheels against the chassis, so a monster-truck driver's throttle/brake air control is
   * added as a body torque about the truck's own X axis: throttle lifts the nose, brake or
   * reverse drops it. The torque fades out as the pitch rate approaches AIR_PITCH_RATE_CAP,
   * so the assist can never tumble the truck on its own.
   */
  function applyAirPitch(dt: number, inp: DriveInput, tel: TruckTelemetry) {
    assist.airPitching = false;
    assist.airPitchRate = 0;
    // any wheel on the ground hands pitch control back to the tires
    if (tel.contact.some((c) => c)) return;

    const cmd = Math.max(-1, Math.min(1, inp.forward))
      - Math.max(0, Math.min(1, Math.max(inp.brake, inp.handbrake)));
    const mag = Math.abs(cmd);
    if (mag < AIR_PITCH_DEADZONE) return;

    const body = truck.body;
    const Jolt = ctx.Jolt;
    if (!body || !Jolt) return;
    const hasTorque = typeof body.AddTorque === 'function';
    const hasImpulse = typeof body.AddAngularImpulse === 'function';
    if (!hasTorque && !hasImpulse) return; // build without it: skip silently

    // body +X in world space (local +Z is the nose, +Y up); nose-up is a negative spin
    // about that axis, so a positive command (throttle) wants want = -1.
    const ax = assist.torqueAxis.set(1, 0, 0).applyQuaternion(truck.root.quaternion);
    if (ax.lengthSq() < 1e-6) return;
    ax.normalize();

    const want = -Math.sign(cmd);
    const av = body.GetAngularVelocity();
    const spinX = av.GetX() * ax.x + av.GetY() * ax.y + av.GetZ() * ax.z;
    assist.airPitchRate = spinX;
    const along = spinX * want; // > 0 while already pitching the way the driver asked
    if (along >= AIR_PITCH_RATE_CAP) return; // capped: the assist adds nothing more

    // fade to zero at the cap so the rate can never run away
    const headroom = 1 - along / AIR_PITCH_RATE_CAP;
    const tau = want * AIR_PITCH_TORQUE * mag * headroom;

    if (!airTorqueVec) airTorqueVec = new Jolt.Vec3(0, 0, 0);
    if (hasTorque) {
      airTorqueVec.Set(ax.x * tau, ax.y * tau, ax.z * tau);
      body.AddTorque(airTorqueVec);
    } else {
      // impulse form: an impulse of torque * dt is the same thing once per step
      airTorqueVec.Set(ax.x * tau * dt, ax.y * tau * dt, ax.z * tau * dt);
      body.AddAngularImpulse(airTorqueVec);
    }
    assist.airPitching = true;
  }

  function stepPhysics(dt: number) {
    const tStep = perf.sectionsOn ? performance.now() : 0;
    latchPrevTransform(truck);
    const inp = inputs.sample(dt);
    const tel = truck.telemetry();
    const speedMps = tel.speedMph * 0.44704;
    // The slab under a deep rut grips a little less than the loose dirt, per wheel.
    {
      const ww = truck.wheelWorlds;
      for (let i = 0; i < 4; i++) {
        const g = concreteGrip(arena.dirt.digAt(ww[i].x, ww[i].z));
        truck.setPatchGrip(i, g.long, g.lat);
      }
    }
    // signed: inputs.ts compares this against the reverse input (>0.8 m/s rolling forward → brake)
    inputs.lastSpeed = tel.fwdMps ?? speedMps;
    // Independent rear steer (A/D on the keyboard, the right stick on a pad): while it is held the
    // rear axle follows the driver's own command — steering the rear on its own, or counter-
    // steering the fronts for a crab walk — and the moment it is released the rear axle goes back
    // to the R-selected steer mode (FWD = straight, 4WS = counter-steer, CRAB = same way).
    {
      const rs = inp.rearSteer ?? 0;
      if (Math.abs(rs) > 0.02) {
        if (!rearSteerQuick) rearSteerQuick = true;
        truck.setRearSteer(rs);
      } else if (rearSteerQuick) {
        rearSteerQuick = false;
        truck.setRearSteer(null);
      }
    }
    // RACE START — THE ONE PLACE main.ts CHANGES FOR THE LIGHT START. A red light is a DRIVER'S
    // ACT: he holds the truck on the foot brake and can jump the green, and if the pedals are dead
    // until the green then nobody can ever red-light and Monster Jam's own rule ("leave the
    // starting line before the light turns green, resulting in disqualification") cannot exist.
    // So while a RACE heat is on the lights (game.raceMode && phase 'countdown'), a driver who ASKS
    // FOR THROTTLE gets his pedals and owns the consequence (src/racing.ts checkRedLight judges
    // it). A driver who touches nothing stays held exactly as before: with the pedals simply
    // opened, a truck on a slope grid (glendale-wf-racing's 0.35 grade) rolls off the line on its
    // own, and he has not asked for anything. FREESTYLE AND SKILLS ARE UNTOUCHED: raceMode is
    // false there, and so is `raceLights`.
    const raceLights = game.raceMode && game.phase === 'countdown';
    const pedalsLive = game.phase === 'running' || (raceLights && inp.forward > 0.05);
    if (pedalsLive) {
      // THE RII (src/rii.ts): with the ignition cut the driver's throttle is IGNORED — the truck
      // coasts, and he keeps the steering wheel and the brakes, exactly as the RII does in a real
      // truck ("it attempts to shut off the engine but it doesn't stop or 'brake the truck'").
      const riiCut = rii.cutsThrottle;
      // the assist only reshapes the drive values; inputs stays untouched for HUD and audio
      truck.drive(riiCut ? 0 : assistedForward(dt, inp, tel, speedMps), inp.right, inp.brake, inp.handbrake);
      applyAirPitch(dt, inp, tel);
      // A truck that ends up on its roof rolls off onto one side, chosen by the roll momentum it
      // arrived with. Nothing is applied while the truck is upright (src/rolloverAssist.ts).
      rolloverAssistStep(dt, truck, tel, terrainYAt, ctx.Jolt);
    } else {
      resetAssist();
      truck.drive(0, 0, 1, 1); // brakes held while the clock is not running
    }
    // RACE: the AI truck is driven into the SAME step as the player's (one Jolt world, one
    // fixed-step loop, real collisions between the two trucks).
    race.preStep(dt);
    // REAL RUTS: push this step's dirty rut rect into Jolt's live height field — ONE coalesced
    // HeightFieldShape::SetHeights, immediately BEFORE the step and never inside it (Jolt's own
    // rule for editing a shape that is in use). The cost and the bound/err state are measured
    // inside the call and read back through `arena.dirt.phys` (probed as __MJ.arena.dirt.phys).
    // The phone presets patch every second step (a rut does not need 120 Hz fidelity):
    // dustFullRate is the same per-preset flag the dust pool's update rate already rides.
    arena.dirt.syncCollider(arena.terrain, ctx.Jolt, ctx.jolt, dustFullRate ? 1 : 2);
    const tJolt = perf.sectionsOn ? performance.now() : 0;
    if (tStep > 0) perf.mark('stepPre', tJolt - tStep);
    ctx.jolt.Step(dt, 1);
    if (tJolt > 0) perf.mark('jolt', performance.now() - tJolt);
    readBodyTransform(truck);
    simClock += dt;
    physicsSteps++;
    // PERF: attribute the post-step block (dirt stamps, crush, damage, rules) separately from
    // the Jolt step itself — `physicsMs` still covers both.
    const tAfter = perf.sectionsOn ? performance.now() : 0;
    afterStep(dt);
    if (tAfter > 0) perf.mark('afterStep', performance.now() - tAfter);
  }

  // ---------- under-terrain safety net ----------
  /**
   * The dirt surface height under a world point. `arena.dirt.heightAt` is seated on exactly the
   * same terrain grid the Jolt height field is built from (probed: implied collider ground vs
   * heightAt agree to within 4 cm at 10 points across the field), and it returns 0 outside the
   * grid — where the height field is flat 0 too — so clamping at the stadium floor is safe.
   */
  function terrainYAt(x: number, z: number): number {
    let h = 0;
    try { h = arena.dirt.heightAt(x, z); } catch { h = 0; }
    return h > 0 ? h : 0;
  }

  /**
   * Jolt's HeightFieldShape is infinitely thin, so a body that ever gets *through* it (a big
   * landing straight onto a ramp face, a suspension snap, a hitching phone) falls forever: there
   * is nothing under the dirt but the flat stadium-floor box at y 0, and past the field edge
   * nothing at all. This is the last line of defence: if the chassis ever ends up more than
   * SAFETY_MARGIN below the surface it is LIFTED (not teleported) back onto it, counted in
   * `safetySnaps` and reported once per event.
   *
   * A lift is deliberately not a reset: the truck keeps its attitude and its horizontal
   * momentum, so a rolled truck stays rolled and keeps rolling instead of being stood back up
   * and thrown down the start line. `resetTruck()` is the only thing that teleports, and only a
   * run boundary (or an out-of-the-world recovery) calls it.
   */
  const SAFETY_MARGIN = 0.5;     // m below the dirt surface that counts as "fell through"
  const SAFETY_FLOOR_Y = -6;     // m — below the stadium floor and the safety box: out of the world
  /** Chassis-origin height above the surface for a truck that is NOT on its wheels (on the roof
   *  or on its side): half the parked chassis box, so the lift puts it down resting instead of
   *  dropping it from ride height. Measured on the settled inverted truck. */
  const SAFETY_INVERTED_LIFT = 0.95;

  function underTerrainSafety(): void {
    // MULTIPLAYER: a parked watcher's truck sits at y -600 on purpose — not a fall-through.
    if (playerHidden) return;
    const bp = truck.body.GetPosition();
    const x = bp.GetX(), y = bp.GetY(), z = bp.GetZ();
    const ground = terrainYAt(x, z);
    const outOfWorld = y < SAFETY_FLOOR_Y;
    if (!outOfWorld && y >= ground - SAFETY_MARGIN) return;

    safetySnaps++;
    const Jolt = ctx.Jolt;
    const bi = ctx.bodyInterface;
    const id = truck.body.GetID();

    // Which way is up right now? (body rotation, not the interpolated render one)
    const bq = truck.body.GetRotation();
    _q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    const upY = _up.set(0, 1, 0).applyQuaternion(_q).y;

    // Out of the world: back to the spawn pad, upright and at rest — that is a recovery.
    // Below the surface: lift in place, keep the attitude, keep the rolling momentum.
    const sp = arena.spawn;
    const tx = outOfWorld ? sp.x : x;
    const tz = outOfWorld ? sp.z : z;
    const rideY = Math.max(TRUCK.originHeight + SPAWN_RIDE_DROP, spawnClearance(currentTuning()));
    const lift = outOfWorld || upY > 0.5 ? rideY : SAFETY_INVERTED_LIFT;
    const ty = (outOfWorld ? sp.y : ground) + lift;
    const pos = new Jolt.RVec3(tx, ty, tz);
    try {
      const rot = outOfWorld ? Jolt.Quat.prototype.sIdentity()
        : new Jolt.Quat(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
      if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, rot, Jolt.EActivation_Activate);
      else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, rot, Jolt.EActivation_Activate); }
      if (outOfWorld) {
        truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
        truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
      } else {
        // only the downward part of the velocity is cancelled: the truck was going into the dirt
        const lv = truck.body.GetLinearVelocity();
        const vy = lv.GetY();
        truck.body.SetLinearVelocity(new Jolt.Vec3(lv.GetX(), vy > 0 ? vy : 0, lv.GetZ()));
      }
    } catch (e) {
      console.warn('[safety] could not lift the truck out of the terrain', e);
    }
    // snap the visual too: curr = body, prev = curr, so the interpolation cannot smear it back
    syncVisualToBody();
    if (assistReady) resetAssist();
    if (safetySnaps <= 5) {
      console.warn(`[safety] truck was ${(ground - y).toFixed(2)} m below the dirt at (${x.toFixed(1)}, ${z.toFixed(1)}) — lifted to y ${ty.toFixed(2)} (event ${safetySnaps}${outOfWorld ? ', out of world' : ''})`);
    }
  }

  /** Everything that reads the freshly stepped world: dirt ruts, crush cars, run rules. */
  function afterStep(dt: number) {
    underTerrainSafety();
    // NOTE: this telemetry() must stay a POST-step reading — the crush trigger and the rut
    // stamps below are driven by the contact/speed state the step just produced, so it may not
    // be replaced by the pre-step sample stepPhysics() already holds.
    const tel = truck.telemetry();
    lastStepTel = tel;
    const speedMps = tel.speedMph * 0.44704;
    const bp = truck.body.GetPosition();
    _bp.set(bp.GetX(), bp.GetY(), bp.GetZ());
    // refresh the body frame here: the wheel offsets below must use this step's rotation
    const bq = truck.body.GetRotation();
    _q.set(bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW());
    const lv = truck.body.GetLinearVelocity();
    const vxT = lv.GetX();
    const vzT = lv.GetZ();
    let puffs = 0;
    let eventPuffs = 0;
    // ---- ACTIVE DIRT (docs/GRAPHICS-DIRT.md §3) -------------------------------------------
    // Two per-wheel signals, both live for the first time:
    //
    //  tel.wheelSlipRatio[i]  the REAL slip ratio |omega*R - v| / max(3, v). `tel.wheelSlip` is
    //                         Jolt's own mLongitudinalSlip / mLateralSlip, which this binding
    //                         NEVER writes (measured 0.00 through a full-throttle launch), so the
    //                         old dig and roost were driven by a constant 0: a 12 mph cruise and a
    //                         4x-slip burnout dug the exact same flat 0.00022*stepScale furrow.
    //  truck.suspDiag         what the suspension just commanded on that corner (truck.ts):
    //                         gas (N — the load), stop (N s — the hard-stop impulse, 0 unless the
    //                         corner is ON a limit), shaftVel (m/s, + = compressing), frac (0..1
    //                         travel used), contact (0..1 blend), path (0..1 load path).
    //
    // No new draw calls and no new pools: every particle below goes into the existing 1 400-slot
    // dust pool through the existing cap (dust.capNow = pool x dustFraction: 700 on the iPhone
    // preset), and the event emitters stand down when the pool is busy so a bottom-out can never
    // starve the landing dust.
    const sd = truck.suspDiag;
    const poolRoom = dust.alive < dust.capNow * DUST_ROOM;
    const poolRoomEvent = dust.alive < dust.capNow * DUST_ROOM_EVENT;
    // tire stamps: wheel x/z comes from the body transform + the fixed hub offsets
    const tDirt = perf.sectionsOn ? performance.now() : 0;
    for (let i = 0; i < 4; i++) {
      if (!tel.contact[i]) continue;
      const sx = i % 2 === 0 ? 1 : -1;
      const sz = i < 2 ? 1 : -1;
      _wp.set(sx * TRUCK.track * 0.5, -0.7, sz * TRUCK.wheelbase * 0.5).applyQuaternion(_q).add(_bp);
      const groundY = Math.max(0.05, _wp.y - TRUCK.wheelRadius);
      const slip = tel.wheelSlipRatio[i] ?? 0;
      // 1.0 = this corner is carrying its share of a parked 5.4 t truck (the shock's own load).
      const load = Math.min(2.5, Math.max(0, (sd.gas[i] ?? 0) * WHEEL_LOAD_INV));
      const ct = sd.contact[i] ?? 1;             // 0..1 contact blend (airborne gate)
      const path = sd.path[i] ?? 1;              // 0..1 load path: a shock lying over carries nothing

      // --- 1. THE RUT: load-aware, slip-aware, and proportional to GROUND COVERED ---------
      // A tyre digs in proportion to the ground it works, not to the clock: `stepM` is the metres
      // it travelled this step and `scrubM` the metres of tyre surface scrubbed over the dirt
      // (slip ratio x the same speed denominator truck.ts used, so slip*denom IS |omega*R - v|, the
      // real slip SPEED in m/s). A parked truck works 0 m of dirt and leaves it alone — the old
      // per-step constant carved a flat 0.22 mm/step standing still, and once the collider follows
      // the rut that becomes a truck floating up on the berms it dug around itself (measured
      // +0.33 m of ride height after 250 idle steps).
      //   rolling (slip 0): DIG_ROLL_M of furrow per metre travelled, scaled by the load on the
      //                     corner, so an unloaded corner (a wheelie, a corner lifted by body roll)
      //                     barely marks the dirt.
      //   spinning        : DIG_SLIP_M per metre of SCRUB — a burnout carves a hole in a fraction
      //                     of a second while a 30 mph cruise leaves a 2 cm track.
      const vAbs = Math.abs(tel.fwdMps);
      const stepM = vAbs * dt;
      const scrubM = slip * Math.max(3, vAbs) * dt;
      const digRoll = DIG_ROLL_M * stepM * (0.30 + 0.70 * load);
      const digSlip = DIG_SLIP_M * scrubM * load;
      arena.dirt.stamp(_wp.x, _wp.z, digRoll + digSlip, 0.55);

      // --- 2. BOTTOM-OUT: the hard-stop IMPULSE, on its leading EDGE ---------------------
      // `stop` is 0 unless the corner is actually ON a limit and stays non-zero while it sits
      // there, so this is latched: a burst fires once when a corner arrives on its bump stop
      // (0 -> >0) and not again for STOP_COOLDOWN. That is the crisp "it landed" event, and it
      // cannot chatter the way a force threshold would.
      const stopNow = sd.stop[i] ?? 0;
      const onStop = stopNow > 0 ? 1 : 0;
      const stopEdge = onStop !== 0 && stopLatch[i] === 0 && stopCool[i] <= 0;
      stopLatch[i] = onStop;
      if (stopCool[i] > 0) stopCool[i] = Math.max(0, stopCool[i] - dt);
      if (stopEdge) {
        stopCool[i] = STOP_COOLDOWN;
        const hit = Math.min(1, stopNow * STOP_INV);
        // A real bottom-out digs a hole where it landed. The radius is one GRID CELL (0.5 m): the
        // mesh and the collider are sampled every 0.5 m, so a tighter stamp falls between samples
        // and writes almost nothing (measured: a 0.35 m radius bottom-out stamp put 7 mm into the
        // collider instead of 62 mm, because the nearest sample sat on the falloff's shoulder).
        arena.dirt.stamp(_wp.x, _wp.z, DIG_STOP_BASE + DIG_STOP * hit, 0.5);
        // ...and a wider, shallower dish under it, because ONE 0.5 m-radius stamp can land between
        // two 0.5 m samples and write only a few millimetres into the collider (measured: 10 mm
        // for a 5 136 N s landing). A hard landing compresses the ground over a couple of metres.
        arena.dirt.stamp(_wp.x, _wp.z, DIG_STOP_WIDE * hit, 1.1);
        if (poolRoomEvent && eventPuffs < MAX_EVENT_PUFFS) {
          eventPuffs++;
          // outboard direction: from the body centre out through that corner
          const oX = _wp.x - _bp.x, oZ = _wp.z - _bp.z;
          const oL = Math.sqrt(oX * oX + oZ * oZ) || 1;
          const ux = oX / oL, uz = oZ / oL;
          const n = 5 + Math.round(7 * hit);
          for (let k = 0; k < n; k++) {
            const a = Math.random() * Math.PI * 2;
            const dx = Math.cos(a), dz = Math.sin(a);
            const out = 1.1 + Math.random() * 1.8 + hit * 1.6;
            dust.emit(
              _wp.x + dx * 0.28, groundY + Math.random() * 0.14, _wp.z + dz * 0.28,
              vxT * 0.45 + (dx * 0.7 + ux * 0.7) * out,
              0.30 + Math.random() * 0.85 + hit * 1.35,
              vzT * 0.45 + (dz * 0.7 + uz * 0.7) * out,
              0.52 + Math.random() * 0.34 + hit * 0.5,
              0.60 + Math.random() * 0.5 + hit * 0.55,
            );
          }
        }
      }

      // --- 3. DIRT SHEETING OFF A COMPRESSED CORNER -------------------------------------
      // Only while the shaft is COMPRESSING (shaftVel > 0, low-passed at tau ~15-30 ms in
      // truck.ts so it cannot chatter) and weighted by how far into its travel the corner is: a
      // corner squashing into its bypass zones sheets dirt out and down off the fender line.
      const shaft = sd.shaftVel[i] ?? 0;
      const frac = sd.frac[i] ?? 0;
      const sheetAmt = shaft > 0 ? Math.min(1, shaft * frac * SHEET_GAIN) : 0;
      if (sheetAmt > SHEET_MIN && poolRoom && eventPuffs < MAX_EVENT_PUFFS
        && Math.random() < sheetAmt * stepScale) {
        eventPuffs++;
        const oX = _wp.x - _bp.x, oZ = _wp.z - _bp.z;
        const oL = Math.sqrt(oX * oX + oZ * oZ) || 1;
        const ux = oX / oL, uz = oZ / oL;
        const out = 0.9 + 1.9 * sheetAmt + Math.random() * 0.7;
        dust.emit(
          _wp.x + ux * 0.35 + (Math.random() - 0.5) * 0.3,
          groundY + 0.45 + Math.random() * 0.55,
          _wp.z + uz * 0.35 + (Math.random() - 0.5) * 0.3,
          vxT * 0.55 + ux * out + (Math.random() - 0.5) * 0.5,
          0.15 + Math.random() * 0.55 - sheetAmt * 0.25,
          vzT * 0.55 + uz * out + (Math.random() - 0.5) * 0.5,
          0.38 + Math.random() * 0.3 + sheetAmt * 0.35,
          0.55 + Math.random() * 0.45 + sheetAmt * 0.4,
        );
      }

      // --- 4. ROOST: the tyre throwing what it just dug up ------------------------------
      // Now genuinely slip-driven: a spinning tyre roosts hard, a rolling one at 30 mph throws
      // the light load-scaled plume it always did, and a corner with no weight on it (or a shock
      // lying on its side, path < 0.3) throws nothing.
      if (puffs >= maxPuffsPerStep) continue;
      if (slip <= ROOST_SLIP_MIN && speedMps <= ROOST_SPEED_MIN) continue;
      if (path < 0.3) continue;
      const strength = Math.min(1.6, Math.max(0, slip * ROOST_SLIP * ct
        + (speedMps > ROOST_SPEED_MIN ? ROOST_ROLL * ct : 0)
        + (load - 1) * ROOST_LOAD));
      for (let k = 0; k < puffPerWheel; k++) {
        dust.emit(
          _wp.x + (Math.random() - 0.5) * 0.5,
          groundY + Math.random() * 0.25,
          _wp.z + (Math.random() - 0.5) * 0.5,
          vxT * 0.28 + (Math.random() - 0.5) * 1.8,
          0.55 + Math.random() * 1.2 + strength * 1.1,
          vzT * 0.28 + (Math.random() - 0.5) * 1.8,
          0.55 + Math.random() * 0.45 + strength * 0.35,
          0.7 + Math.random() * 0.7,
        );
      }
      puffs++;
    }
    // PERF: the rut stamps and the crush update are attributed separately — `dirt` is the 4 tyre
    // stamps (+ the roost puffs), `crush` is arena.cars.update() (the wreck pooling, the contact
    // test, the impact impulse and the vertex-warp pass). They shared one section before, which
    // hid which of the two the crush-car pile was costing (docs/PERF-pass8.md).
    const tCrush0 = perf.sectionsOn ? performance.now() : 0;
    if (tDirt > 0) perf.mark('dirt', tCrush0 - tDirt);
    const crushEvents = arena.cars.update(dt, _bp, speedMps, crushWarp);
    if (tCrush0 > 0) perf.mark('crush', performance.now() - tCrush0);
    if (crushEvents > 0) {
      game.noteObstacles(crushEvents);
      audio.crush(crushEvents);          // the crunch of the sheet metal under the tyres
    }

    const snap = snapshot(tel);
    // Donut / cyclone smoke ring: puffs leave the four tyre corners tangentially in the spin's
    // sense, scaled by the measured yaw rate and slip (src/dust.ts emitSpinRing). Cheap: two
    // puffs per step at most, and it stands down above 80 % of the pool so a spin can never
    // starve the landing dust.
    {
      let sl = 0;
      // the REAL slip ratio (wheelSlip is Jolt's dead field — see the ACTIVE DIRT note above)
      for (let i = 0; i < 4; i++) sl += tel.wheelSlipRatio[i] ?? 0;
      dust.emitSpinRing(_bp.x, Math.max(0.05, _bp.y - TRUCK.originHeight), _bp.z,
        _fwd.x, _fwd.z, snap.yawRate, sl / 4, speedMps, dt);
    }
    // landing thump
    if (prevAirborne && snap.grounded) {
      const s = Math.min(1, Math.abs(prevYVel) / 11);
      if (s > 0.18) audio.impact(s);
      // GAMEPAD RUMBLE (src/gamepadRumble.ts): the SAME landing number that drives the thump, the
      // camera kick and the dust — plus the two things the motors need to say it well: how hard
      // the tyres were working (mean wheel slip -> the HIGH-motor chatter) and how far the
      // suspension had compressed (a chassis that has stopped hits harder than one still using its
      // travel). Edge-triggered on the landing EVENT, so washboard ground cannot fire it at all,
      // and the module's own refractory period is the second line of defence. Two tiny loops on a
      // landing only, one vibration call, and nothing at all on an ordinary frame.
      if (s >= RUMBLE_MIN_IMPACT) {
        let slip = 0, bottom = 0;
        for (let i = 0; i < 4; i++) {
          slip += tel.wheelSlipRatio[i] ?? 0;
          const trav = tel.suspIn[i] ?? 0;
          if (trav > bottom) bottom = trav;
        }
        rumble.landing(s, slip * 0.25, bottom / CHASSIS_TRAVEL_MAX_IN);
      }
      if (s > 0.04) {
        lastLandImpact = Math.max(lastLandImpact, s);
        camShake = Math.max(camShake, s); // camera kick, decays in updateCamera
        const n = Math.min(20, 12 + Math.round(8 * s));
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2 + Math.random() * 0.6;
          const r = 0.7 + Math.random() * 1.7;
          const out = 1.4 + Math.random() * 2.4 + s * 2.2;
          dust.emit(
            _bp.x + Math.cos(a) * r,
            Math.max(0.06, snap.y - TRUCK.originHeight + 0.1 + Math.random() * 0.35),
            _bp.z + Math.sin(a) * r,
            vxT * 0.35 + Math.cos(a) * out,
            0.9 + Math.random() * 1.8 + s * 1.6,
            vzT * 0.35 + Math.sin(a) * out,
            0.8 + Math.random() * 0.7 + s * 0.6,
            0.8 + Math.random() * 0.8,
          );
        }
      }
    }
    prevAirborne = !snap.grounded;
    prevYVel = snap.yVel;

    // ---- FOOTAGE: one push per fixed step, and a run boundary wipes the buffer -----------------
    // A new run starts at the countdown (Game.beginEvent sets `phase = 'countdown'`), so watching
    // the phase is all it takes to make the buffer hold exactly ONE run: "watch your run" plays
    // that run from its own start, and the menu / a previous run's test drive can never eat into
    // the 180 s the ring is sized for. One string compare and one Float32Array write per step.
    // THE STEP LENGTH RIDES THE PUSH (`dt`): one frame per STEP is 1/120 s or 1/60 s depending on
    // the preset, and the sim governor can change it MID-RUN — the footage's own clock is stamped
    // from it (src/fx.ts REPLAY_TIME_BYTES), so playback is 1x at any rate (it played at 2x at
    // 60 Hz before, which is the "the replay is at 2x speed when it says 1x" report).
    if (game.phase !== replayPhase) {
      if (game.phase === 'countdown') {
        replay.clear();
        // the spin integrator restarts with the footage, so a new run's wheel phase starts at 0
        replayWheelIn.spin[0] = replayWheelIn.spin[1] = replayWheelIn.spin[2] = replayWheelIn.spin[3] = 0;
      }
      replayPhase = game.phase;
    }
    // THE RUNNING GEAR + THE SOUND ride the same push: `netWheelOut` is the twelve Jolt getters
    // netplay already calls, the spin is INTEGRATED HERE on the fixed step (so the buffer holds an
    // absolute angle — see REPLAY_FRAME_FLOATS) and the rpm/throttle are the converters's own state.
    truck.netWheelOut(replayNet);
    replayWheelIn.wheelLost = replayNet.wheelLost;
    {
      const rs = replayWheelIn.spin, ro = replayNet.omega;
      rs[0] += ro[0] * dt; rs[1] += ro[1] * dt; rs[2] += ro[2] * dt; rs[3] += ro[3] * dt;
    }
    replay.push(_bp.x, _bp.y, _bp.z, _q.x, _q.y, _q.z, _q.w, replayWheelIn, tel.rpm, truck.lastInput.forward, dt);
    // ---- THE BODY'S DAMAGE RIDES THE SAME FRAME (the owner: "the state of the body is the same
    // throughout the run") ------------------------------------------------------------------------
    // The fibreglass shell's per-panel stage and wear goes in as ONE BYTE per panel (stage*16 +
    // wear*15 — the netplay wire's own packing, `peerPanelByte`), plus the 4-link's pull lever in
    // rad, plus a pose sample for every torn-off piece (15 Hz, and one at rest, then nothing).
    // 10 byte writes and no allocation per step; the pieces only cost anything while one is falling.
    // Read straight off the live shell, BEFORE this step's `damageModel.step()` advances it, so the
    // footage holds the state at the end of the previous step (1/120 s behind the pose — below one
    // recorded frame, and the same lag the pose itself has). The flat byte is the same instant:
    // bit i set once tyre i is popped and the wheel is still on.
    shellPanelBytes(replayPanelBytes);
    replay.pushShell(replayPanelBytes, damageModel.effects.linkSteer, replayFlatMask());
    if (shellDebrisSnapshot(replayDebris) > 0) {
      for (let i = 0; i < 8; i++) {
        const o = i * 9;
        if (replayDebris[o] < 0.5) continue;
        replay.pushDebris(i, replayDebris[o + 1], replayDebris[o + 2], replayDebris[o + 3],
          replayDebris[o + 4], replayDebris[o + 5], replayDebris[o + 6], replayDebris[o + 7],
          replayDebris[o + 8] > 0.5);
      }
    }
    const tProbe = perf.sectionsOn ? performance.now() : 0;
    const ps = probe.sample(dt, snap, tel);
    if (tProbe > 0) perf.mark('probe', performance.now() - tProbe);
    // ---- mechanical wear & failure (src/damage.ts) ----
    // One call per fixed step, from the POST-step state: the shock speeds and the wheel contacts
    // the step just produced, the rpm it ended on, and the throttle/steer the driver asked for.
    // Everything it writes lands on `truck.damage` (the levers) for the next step's drive().
    damageSnap.dt = dt;
    truck.damageSnapshot(damageSnap);
    // The A/D hold-to-engage quick turn owns the physics steer mode while it is held; the model
    // must not read that as the player slamming the 4WS button (it used to wear the tie rods).
    damageSnap.quickTurn = rearSteerQuick;
    const tDmg = perf.sectionsOn ? performance.now() : 0;
    damageModel.step(damageSnap);
    if (tDmg > 0) perf.mark('damage', performance.now() - tDmg);
    {
      const dmg = damageModel.effects;
      // MULTIPLAYER: while this device is WATCHING the other truck, the engine on the audio bus
      // is the peer's — our parked truck must not inject its own backfires or damage levers into
      // it (main.ts's audio block sets the peer's damage levels instead).
      if (!netplay.isWatching()) {
        // backfires are one-shots on the audio clock (the model re-decides every step)
        if (dmg.backfire > 0) audio.backfire(dmg.backfire, damageSnap.rpm);
        // the gear whine / misfire mix follows the wear, not the other way round
        audio.setDamage(dmg.grind, dmg.sputter);
      }
    }
    // ---- THE RII (src/rii.ts): the official's remote ignition interrupt ----
    // One keep-out test per fixed step, on the truck's own chassis origin: two Math.pow and a
    // hypot, no allocation, no raycast. Only a LIVE RUN counts — never the menu, the garage, the
    // countdown, a replay, a net watcher's parked truck or the boot — and only a truck on the
    // ground, so a truck flying over the corner line is never called while one that lands there is.
    {
      rii.step({
        x: _bp.x, y: _bp.y, z: _bp.z,
        groundY: terrainYAt(_bp.x, _bp.z),
        contact: !!(tel.contact[0] || tel.contact[1] || tel.contact[2] || tel.contact[3]),
        active: game.phase === 'running' && !replay.playing && !playerHidden && !netplay.isWatching(),
        hold: riiHoldNow(),
        dt,
      });
      // The kill rides the damage model's OWN stall lever (`DamageModel.killed` -> `effects.stalled`),
      // which is what src/truck.ts already turns into "no fuel, crank wound down, idle floor 0" — so
      // the engine dies through the real engine-off path and the audio falls with it. The starter is
      // pinned off inside the model, so it does NOT auto-recover the way a stall does.
      damageModel.killed = rii.killed;
      const ev = rii.takeEvents();
      if (ev & 1) audio.riiCue('warn');                       // the official's radio call
      if (ev & 2) audio.riiCue('kill');                       // the ignition cut
      if (ev & 4) {                                           // the driver's own hand on the starter
        audio.riiCue('starter');
        damageModel.riiRelease(RII.CRANK);
      }
    }
    const prevPhase = game.phase;
    game.update(dt, snap, resetTruck);
    // THE UPRIGHT INVARIANT at the flag: the truck is standing on its wheels when the clock starts.
    // (The race grid has its own assertion inside racing.ts, at grid arm and at lights-out.)
    if (prevPhase !== 'running' && game.phase === 'running') checkUpright('lights-out');
    // RACE: the heat clock, lane progress, finish plane and the racing HUD. Runs for every fixed
    // step in both the live loop and `__MJ.stepSim`, and does nothing when no race is on.
    race.postStep(dt);
  }

  // HUD nodes cached once: the old path ran 8 getElementById() lookups per frame.
  const hudEls: Record<string, HTMLElement | null> = {};
  function hudEl(id: string): HTMLElement | null {
    let el = hudEls[id];
    if (el === undefined) { el = document.getElementById(id); hudEls[id] = el; }
    return el;
  }
  /** Last values written, so a HUD tick that changed nothing writes nothing. */
  const hudLast: Record<string, string> = {};

  // ---- 2-WHEEL SKILLS HUD (src/skills.ts owns the panel; main only turns it on and feeds it) ----
  let skillsHudOn = false;
  let clockLblEl: HTMLElement | null = null;
  let clockLblCache = '';
  /** The `#clock .lbl` line under the big clock: 'Freestyle' normally, '2-Wheel Skills' in a run. */
  function setClockLabel(text: string): void {
    if (clockLblCache === text) return;
    clockLblCache = text;
    if (!clockLblEl) clockLblEl = document.querySelector('#clock .lbl');
    if (clockLblEl) clockLblEl.textContent = text;
  }

  function updateHud(tel: any, inp: any) {
    // THE RII NOTICE (src/rii.ts): the official's warning / ENGINE OFF / STARTER box. Painted on the
    // HUD tick (10 Hz) — text is written only when it changes and the bar is the one thing that
    // moves, so a 120 Hz step never touches the DOM. `__MJ.hudTick()` paints it headless too.
    paintRiiHud(rii.view());
    let el: HTMLElement | null;
    let v: string;
    v = tel.speedMph.toFixed(0);
    if (hudLast.spd !== v && (el = hudEl('spd'))) { hudLast.spd = v; el.textContent = v; }
    v = tel.rpm.toFixed(0);
    if (hudLast.rpm !== v && (el = hudEl('rpm'))) { hudLast.rpm = v; el.textContent = v; }
    v = tel.gear < 0 ? 'R' : tel.gear === 0 ? 'N' : String(tel.gear);
    if (hudLast.gear !== v && (el = hudEl('gear'))) { hudLast.gear = v; el.textContent = v; }
    // The rpm bar is a COMPOSITED update, not a layout one: index.html styles `.bar > i` at
    // width 0 %, and rewriting style.width every tick invalidated layout for the HUD row. The
    // element is stretched to the full track once and then scaled with transform: scaleX(),
    // which the compositor does on the GPU. The gradient lands on exactly the same pixels: a
    // width of k% painted the gradient across k% of the track, and scaleX(k) paints it across
    // the full track and squeezes it into the same k%.
    v = Math.min(100, Math.max(0, (tel.rpm / TRUCK.maxRPM) * 100)).toFixed(0);
    if (hudLast.rpmBar !== v && (el = hudEl('rpmBar'))) {
      hudLast.rpmBar = v;
      if (el.style.width !== '100%') {
        el.style.width = '100%';
        el.style.transformOrigin = 'left center';
      }
      el.style.transform = `scaleX(${(Number(v) / 100).toFixed(3)})`;
    }
    const avg = tel.suspIn.reduce((a: number, b: number) => a + b, 0) / 4;
    v = avg.toFixed(1);
    if (hudLast.susp !== v && (el = hudEl('susp'))) { hudLast.susp = v; el.textContent = v; }
    v = game.stats.airTime.toFixed(1);
    if (hudLast.airT !== v && (el = hudEl('airT'))) { hudLast.airT = v; el.textContent = v; }
    v = game.stats.maxAir.toFixed(1);
    if (hudLast.airBest !== v && (el = hudEl('airBest'))) { hudLast.airBest = v; el.textContent = v; }
    const t = Math.max(0, game.timer);
    // RACE owns the clock while a heat is on: the big #clock shows the race time, not 2:00.
    const raceTxt = race.clockText();
    v = raceTxt !== null ? raceTxt : (!Number.isFinite(t) ? '∞' : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`);
    if (hudLast.clockT !== v && (el = hudEl('clockT'))) { hudLast.clockT = v; el.textContent = v; }

    // ---- 2-WHEEL SKILLS (src/skills.ts): the live meters, and the score they are heading for ----
    // Only while a skills run is on (menu / freestyle / race: the panel is off and the badge back
    // to its '—'). `skillHudView` reads the tracker's snapshot; the projected /30 is the same
    // `scoreSkills` the flag will use, so the player watches the card they are building.
    const inSkills = game.skillsMode && game.phase !== 'menu';
    if (inSkills) {
      if (!skillsHudOn) {
        skillsHudOn = true;
        mountSkillHud();
        showSkillHud(true);
        setClockLabel('2-Wheel Skills · cap');
      }
      setSkillHud(skillHudView(game.skills));
      const live = scoreSkills(game.driverName, game.skills, { eventTime: SKILL_TIME, reason: 'clock' });
      v = live.qualified ? live.total.toFixed(1) : '—';
      if (hudLast.scoreN !== v && (el = hudEl('scoreN'))) { hudLast.scoreN = v; el.textContent = v; }
    } else if (skillsHudOn) {
      skillsHudOn = false;
      showSkillHud(false);
      setClockLabel('Freestyle');
      if (hudLast.scoreN !== '—' && (el = hudEl('scoreN'))) { hudLast.scoreN = '—'; el.textContent = '—'; }
    }
  }

  let menuAngle = 0;

  /**
   * HOW HIGH THE SEATS ARE UNDER A POINT, or -Infinity when the point is not over them.
   *
   * The chase lens trails 12.4 m behind the truck, so backing into the barrier wall puts it 10-13 m
   * INSIDE the seating bowl — where the stands are 10 m high and the lens is at 4.9 m, i.e. buried
   * in the seats (the user: "make it so that the camera never clips into the stands. Like rotate it
   * up or something if I back into the stands"). This is the analytic answer: the bowl is the
   * superellipse the seats are generated from (arena.cameraBowl, both Allegiant's hand-fitted
   * 42 x 68 one and every generated stadium's fit), so the height under a point is one bisection
   * over that curve — no raycast, no per-frame allocation, ~12 pow() calls and only when the lens
   * is actually outside the bowl line.
   */
  function standsFloorY(x: number, z: number): number {
    const bowl = arena.cameraBowl;
    if (!bowl) return -Infinity;
    const X = Math.abs(x - bowl.cx), Z = Math.abs(z - bowl.cz);
    // superellipse metric at the bowl line: <= 1 is still over the dirt/apron, nothing to clear
    if (Math.pow(X / bowl.a, bowl.n) + Math.pow(Z / bowl.b, bowl.n) <= 1) return -Infinity;
    // solve |X/(a+s)|^n + |Z/(b+s)|^n = 1 for s = metres outside the bowl line. Strictly decreasing
    // in s, so 12 bisection steps put s inside 64/4096 = 16 mm — a twentieth of a seat row.
    let lo = 0, hi = 64;
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) / 2;
      if (Math.pow(X / (bowl.a + mid), bowl.n) + Math.pow(Z / (bowl.b + mid), bowl.n) > 1) lo = mid;
      else hi = mid;
    }
    const s = (lo + hi) / 2;
    // the deck climbs one `rise` per `run` of depth from the first seat (y0 = the wall's top) all
    // the way out. Past the last row the linear form keeps over the upper-deck facade and roof
    // edge instead of levelling off under them — the lens can only ever need the near rows.
    return bowl.y0 + (s / bowl.run) * bowl.rise + CAM_STANDS_CLEAR;
  }

  /** Ease the lens home when the chase cam is not driving it. */
  function relaxFov(dt: number, target = CAM_FOV_REST) {
    camFov += (target - camFov) * (1 - Math.exp(-dt * 4));
    if (Math.abs(camera.fov - camFov) > 0.01) { camera.fov = camFov; camera.updateProjectionMatrix(); }
  }

  function updateCamera(dt: number, tel?: TruckTelemetry, speedHint?: number) {
    // A non-finite truck transform (a physics blow-up, an uncaught NaN upstream) must not reach
    // the lens: hold the last good pose and let sanitizeCamera()/resetTruck() clean up.
    if (!finiteVec(truck.root.position) || !finiteQuat(truck.root.quaternion)) {
      camera.up.set(0, 1, 0);
      camera.position.copy(camPos);
      camera.lookAt(camLook);
      return;
    }
    // MULTIPLAYER: while this device WATCHES the other one drive, the lens follows the ghost
    // truck instead of our own (which is parked out of the world). Same chase rig, same easing.
    const follow = camFollow && finiteVec(camFollow.position) && finiteQuat(camFollow.quaternion)
      ? camFollow : truck.root;
    if (game.phase === 'menu' && !camFollow) {
      // slow beauty orbit behind the event menu
      menuAngle += dt * 0.16;
      const p = truck.root.position;
      camera.position.set(p.x + Math.cos(menuAngle) * 15.5, p.y + 4.4, p.z + Math.sin(menuAngle) * 15.5);
      camera.lookAt(p.x, p.y + 1.1, p.z);
      relaxFov(dt);
      return;
    }
    if (camMode === 'free' && !camFollow) {
      camera.position.copy(freeCam.pos);
      camera.lookAt(freeCam.look);
      return;
    }
    if (camMode === 'drone' && !camFollow) {
      // SPECTATOR / DRONE camera (VR wave 2): a damped slow orbit around the truck, computed in
      // src/replayCam.ts and applied through the same pose helper the replay uses. A camera and
      // nothing else — the truck is still driven by the player's inputs, and every assist reads
      // the physics, not the lens.
      droneCam.update(dt, truck.root.position.x, truck.root.position.y, truck.root.position.z,
        standsFloorY(droneCam.pose.pos.x, droneCam.pose.pos.z));
      applyCameraPose(droneCam.pose, dt, 3);
      return;
    }
    const p = follow.position;
    tmpF.set(0, 0, 1).applyQuaternion(follow.quaternion);
    tmpF.y = 0;
    if (tmpF.lengthSq() < 1e-4) tmpF.set(0, 0, 1);
    tmpF.normalize();

    if (vr) vr.driverView(camMode === 'driver' && !camFollow, truck.root, dt);

    if (camMode === 'driver' && !camFollow) {
      // The VR seat, on a flat screen: the eye is CAB_EYE, low enough that the wheel,
      // the hands and the instrument cluster sit in the frame. Same cab mesh as the headset.
      tmpV.set(0, CAB_EYE_Y, CAB_EYE_Z).applyQuaternion(truck.root.quaternion).add(p);
      camera.position.copy(tmpV);
      camera.quaternion.copy(truck.root.quaternion);
      const flipD = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
      camera.quaternion.multiply(flipD);
      camera.rotation.x += 0.42;
      relaxFov(dt, 78);
      return;
    }

    if (camMode === 'onboard' && !camFollow) {
      // Driver's eye line: AT THE WINDSCREEN, above the dash and below the headliner (the shell
      // spans local y 0.41-1.90). The old eye (0, 1.58, 0.50) sat mid-cab, so the truck's own
      // roof/pillars/shell covered 60-70 % of the picture whatever the FOV — the lens looked
      // embedded in the body. 8 cm higher and 45 cm forward clears all of it: only the hood
      // shows along the bottom of the frame.
      tmpV.set(0, CAM_EYE_Y, CAM_EYE_Z).applyQuaternion(truck.root.quaternion).add(p);
      camera.position.copy(tmpV);
      camera.quaternion.copy(truck.root.quaternion);
      const flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
      camera.quaternion.multiply(flip);
      camera.rotation.x -= 0.06;
      // a WIDER lens from the driver's seat (the player asked to see more around them)
      relaxFov(dt, CAM_FOV_ONBOARD);
      return;
    }
    // Landscape (wide, short) viewports left the truck small in frame, so pull the chase camera
    // ~14% closer and a touch lower when the viewport is wider than it is tall. Portrait — and
    // every desktop window, which is also landscape — gets the same geometry scaled either way;
    // the truck stays comfortably in frame at both ends.
    // Touch only: a desktop window is landscape too and its framing was tuned as-is.
    // The landscape-and-touch test used to be read with `window.innerWidth` on EVERY frame: that
    // is a layout read, and by the time the camera runs the HUD has usually just written to the
    // DOM, so the frame paid for a style/layout flush in the middle of the render path (measured
    // updateCamera 0.26-0.72 ms/frame at 4x CPU throttle, most of it that flush). The answer only
    // changes when the viewport does, so it is computed in syncViewport() and cached here.
    const wideView = wideViewCached;
    const dist = CAM_DIST * (wideView ? 0.86 : 1);
    const height = CAM_HEIGHT * (wideView ? 0.90 : 1);
    tmpV.copy(p).addScaledVector(tmpF, -dist);
    tmpV.y = p.y + height;
    // ...and if that spot is inside the seating bowl, climb over it: the lens keeps looking at the
    // truck, so lifting it IS the "rotate up" the player asked for — and it lifts BEFORE the ease
    // so the move is smooth rather than a pop.
    const over = standsFloorY(tmpV.x, tmpV.z);
    if (over > tmpV.y) tmpV.y = over;
    const kPos = 1 - Math.exp(-dt * 3.2);
    camPos.lerp(tmpV, kPos);
    // look target: slightly ahead of the truck
    tmpV.copy(p).addScaledVector(tmpF, CAM_LOOK_AHEAD);
    tmpV.y = p.y + CAM_LOOK_Y;
    camLook.lerp(tmpV, 1 - Math.exp(-dt * 6.5));
    // HARD FLOOR: the eased position gets the same clearance, so no frame can be drawn with the
    // lens inside a seat even while it is still climbing out (the ease lags the target).
    const floorY = standsFloorY(camPos.x, camPos.z);
    if (camPos.y < floorY) camPos.y = floorY;
    camera.position.copy(camPos);
    camera.lookAt(camLook);

    // speed widens the lens: 58 deg at rest, ~67 flat out (watching: the ghost's speed)
    const speedMph = speedHint ?? (tel ?? truck.telemetry()).speedMph;
    const targetFov = CAM_FOV_BASE + Math.min(CAM_FOV_SPEED_CAP, Math.max(0, speedMph)) * CAM_FOV_SPEED_GAIN;
    camFov += (targetFov - camFov) * (1 - Math.exp(-dt * 3.0));
    if (Math.abs(camera.fov - camFov) > 0.01) { camera.fov = camFov; camera.updateProjectionMatrix(); }

    // landing kick: random jitter that dies away fast
    camShake *= Math.exp(-dt * CAM_SHAKE_DECAY);
    if (camShake > 0.002) {
      const amp = CAM_SHAKE_MAX * camShake;
      camera.position.x += (Math.random() - 0.5) * 2 * amp;
      camera.position.y += (Math.random() - 0.5) * 2 * amp;
      camera.position.z += (Math.random() - 0.5) * 2 * amp;
      camera.rotation.z += (Math.random() - 0.5) * 0.03 * camShake;
    } else if (camShake !== 0) {
      camShake = 0;
    }
  }

  // ---------- main loop ----------
  let lastNow = performance.now();
  let frameCount = 0;
  /** Frames whose body threw (the loop keeps running and still paints — see frame()). */
  let frameErrors = 0;
  /** Times the camera transform had to be rebuilt because it came out non-finite. */
  let cameraResets = 0;

  /** True when every component of a vector / quaternion is a real number. */
  function finiteVec(v: { x: number; y: number; z: number }): boolean {
    return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
  }
  function finiteQuat(q: { x: number; y: number; z: number; w: number }): boolean {
    return Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.z) && Number.isFinite(q.w);
  }

  /**
   * A non-finite camera is a black screen: one NaN in the view matrix makes every clip-space
   * position NaN, the rasteriser drops the whole scene and the bloom chain has nothing to read.
   * Nothing in the camera path is supposed to produce one (a crushed wreck, a NaN body transform
   * or a zero aspect could), so the last line of defence is to check the finished transform and
   * rebuild it from the last GOOD chase pose rather than render with it.
   */
  function sanitizeCamera(): void {
    // In VR the camera's local transform is written by three from the headset's view matrix every
    // frame and its parent is the rig, so none of this applies (and rebuilding it here would fight
    // the XR manager). The rig's own input is guarded where it is written (VrMode.updateRig).
    if (vr && vr.active) return;
    const p = camera.position, q = camera.quaternion;
    const ok = finiteVec(p) && finiteQuat(q)
      && Number.isFinite(camera.fov) && camera.fov > 1 && camera.fov < 179
      && Number.isFinite(camera.aspect) && camera.aspect > 0;
    if (ok) return;
    cameraResets++;
    if (!finiteVec(camPos)) camPos.set(0, CAM_HEIGHT, -CAM_DIST);
    if (!finiteVec(camLook)) camLook.set(0, CAM_LOOK_Y, 0);
    camera.up.set(0, 1, 0);
    camera.position.copy(camPos);
    camera.lookAt(camLook);
    if (!finiteQuat(camera.quaternion)) camera.quaternion.identity();
    if (!Number.isFinite(camFov)) camFov = CAM_FOV_BASE;
    camera.fov = camFov;
    camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    camera.updateProjectionMatrix();
    if (cameraResets <= 3) {
      console.warn(`[camera] non-finite camera transform (${cameraResets}x) — rebuilt from the last good chase pose`);
    }
  }

  // ============================================================================
  // REPLAY + SPECTATOR CAMERAS (VR wave 2) — see src/replayCam.ts for the math
  // ============================================================================

  /**
   * THE RUNTIME CONTRACT FOR THE VR SIDE (src/xr.ts / src/xrUi.ts read these at runtime; they
   * are plain data on `window.__MJ`, so the VR agent needs no import from this file):
   *
   *   __MJ.replayInfo()  -> { playing: boolean, slowmo: number, t: number, duration: number }
   *       playing   true while a replay is playing (the world is frozen, the replayed truck is
   *                 being posed from the recorded footage and the frame loop is in the replay path)
   *       slowmo    the replay's time scale: 1 | 0.5 | 0.25 (the LIVE sim is never slowed)
   *       t         footage seconds the playhead has reached (advances at slowmo x wall clock)
   *       duration  footage seconds this replay plays for (0 when no replay has been started)
   *   __MJ.replayTruck() -> { x: number, y: number, z: number, yawDeg: number } | null
   *       the REPLAYED truck's pose right now — world position (m) and heading in degrees
   *       (0 = facing +Z, the `__MJ.place()` convention, clockwise-positive from above) — or
   *       `null` when no replay is playing (so a VR head can follow it only while it exists).
   *   __MJ.replayPose()  -> { mode, pos: {x,y,z}, look: {x,y,z}, fov } | null
   *       the replay camera's world-space pose (position + look-at, metres / degrees). This is the
   *       same point the flat camera is put at, so a spectator head can ride it later: build the
   *       pose from these numbers instead of reading `camera.position` (which in VR is a LOCAL
   *       transform under the xrRig and must never be written by this file while presenting).
   *   __MJ.dronePose()   -> { on, mode, pos: {x,y,z}, look: {x,y,z}, fov } — the live drone camera.
   *
   * Both objects are freshly built on each call (they are probe/consumer calls, not per-frame
   * engine code): the replay path itself allocates nothing.
   */
  let replayBannerShown = '';
  /** The replay shot the banner was last built for — the DIRECTOR can change it behind our back. */
  let replayShotShown = '';
  /** The banner text the current replay wants (built ONCE per state change, never per frame). */
  let replayBannerWant = '';
  /** The one element the replay banner writes to (cached: no getElementById per frame). */
  let msgEl: HTMLElement | null = null;

  /**
   * The replay's on-screen banner: "REPLAY · ORBIT · 0.5x". Written ONLY when the text changes —
   * the old replay path assigned `textContent` every frame, which is a DOM write per frame.
   */
  function setReplayBanner(text: string): void {
    if (text === replayBannerShown) return;
    const prev = replayBannerShown;
    replayBannerShown = text;
    if (!msgEl) msgEl = document.getElementById('msg');
    if (!msgEl) return;
    if (text) { msgEl.textContent = text; msgEl.style.opacity = '1'; }
    // ...and only ever clear our OWN text (the rock cue / rollover banner may have taken #msg)
    else if (prev && msgEl.textContent === prev) { msgEl.textContent = ''; msgEl.style.opacity = '0'; }
  }
  /** The banner text for the current replay camera + speed. Called ONLY on a state change. */
  function replayBannerFor(): string {
    const speed = replay.slowmo === 1 ? '1x' : `${replay.slowmo}x`;
    return `REPLAY · ${REPLAY_CAM_LABEL[replayCam.mode]} · ${speed}`;
  }

  /**
   * Put the flat camera on a pose. THE ONE PLACE the replay / drone poses reach the lens, which is
   * what makes them VR-safe: while an immersive session is presenting, `camera` is a CHILD of the
   * xrRig and three writes its local transform from the headset every frame, so writing
   * position/lookAt here would fight the parent transform and the head. The pose is still
   * computed (and is still published through `__MJ.replayPose()` / `__MJ.dronePose()`), it just
   * does not touch the camera — the flat set-from-pose path is left exactly as it was.
   */
  function applyCameraPose(pose: CamPose, dt: number, fovRate = 4): void {
    if (vr && vr.active) return;
    camera.position.copy(pose.pos);
    camera.up.set(0, 1, 0);
    camera.lookAt(pose.look);
    camFov += (pose.fov - camFov) * (dt > 0 ? 1 - Math.exp(-dt * fovRate) : 1);
    if (Math.abs(camera.fov - camFov) > 0.01) { camera.fov = camFov; camera.updateProjectionMatrix(); }
  }

  /** Scratch frame for the trackside anchor (the middle of the shot) — allocated once. */
  const replayMid: ReplayFrame =
    { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1,
      panels: [0, 0, 0, 0, 0, 0, 0, 0], linkSteer: 0, debris: new Float32Array(64),
      susp: [0, 0, 0, 0], steer: [0, 0, 0, 0], spin: [0, 0, 0, 0], lost: 0, flat: 0, rpm: 0, throttle: 0 };

  /**
   * Start a replay (the 'V' key, `__MJ.startReplay(seconds)`). `replay.start()` decides whether
   * there is footage; on success the replay camera re-seeds: the heading filter is reset and the
   * TRACKSIDE vantage is anchored beside the MIDDLE of the footage, so the fence camera stands
   * where the action is (the jump) rather than where the truck happened to start.
   */
  function startReplay(seconds = 0): boolean {
    // `seconds <= 0` plays THE WHOLE RECORDED RUN (that is what the end-of-run WATCH REPLAY
    // wants); a positive number is an instant replay of the last N seconds (the 'V' key).
    if (!replay.start(seconds)) return false;
    // THE LIVE BODY, PUT BY BEFORE THE FOOTAGE REWINDS IT. The replay drives the ONE shell the
    // replayed truck has (src/shellDamage.ts `cur`), so the state it had at this instant is
    // captured here and handed back by restoreReplayBody() when the replay ends — the live state,
    // not the footage's end: an instant replay of the last 10 s ('V') ends long before the run does.
    replayLiveBody.ok = shellPanelBytes(replayLiveBody.panels);
    if (replayLiveBody.ok) {
      replayLiveBody.linkSteer = damageModel.effects.linkSteer;
      shellDebrisSnapshot(replayLiveBody.debris);
    }
    // THE LIVE TYRES, same reason: playback overwrites tireFlat / radiusScale so a scrub can show
    // a round carcass before the pop and a flat one after. A second startReplay while one is
    // already playing must not snapshot the playback values over the real ones.
    if (!replayLiveBody.flatSaved) {
      const e = damageModel.effects;
      const src = e.radiusScale, dst = replayLiveBody.radiusScale;
      dst[0] = src[0]; dst[1] = src[1]; dst[2] = src[2]; dst[3] = src[3];
      replayLiveBody.flat = replayFlatMask();
      replayLiveBody.flatSaved = true;
    }
    // the cue sheet the director cuts on, read out of the footage by Replay.start()
    replayCam.begin(replay.events, replay.eventCount, replay.duration);
    replayShotShown = replayCam.mode;
    const mid = replay.sampleAt(replay.duration * 0.5);
    if (mid) {
      replayMid.x = mid.x; replayMid.y = mid.y; replayMid.z = mid.z;
      replayMid.qx = mid.qx; replayMid.qy = mid.qy; replayMid.qz = mid.qz; replayMid.qw = mid.qw;
      replayCam.anchorFrom(replayMid);
    }
    // Put the pose on the FIRST frame right now (dt 0 advances the shot's clocks by nothing), so
    // `__MJ.replayPose()` is already the real shot the instant a replay starts — not the values
    // left over from the last one.
    const f0 = replay.sampleAt(0);
    if (f0) {
      replayMid.x = f0.x; replayMid.y = f0.y; replayMid.z = f0.z;
      replayMid.qx = f0.qx; replayMid.qy = f0.qy; replayMid.qz = f0.qz; replayMid.qw = f0.qw;
      replayCam.sample(replayMid, 0);
      const fl = standsFloorY(replayCam.pose.pos.x, replayCam.pose.pos.z);
      if (replayCam.pose.pos.y < fl) replayCam.pose.pos.y = fl;
    }
    replayBannerWant = replayBannerFor();   // one string per replay, not one per frame
    replayBannerShown = '';                 // force the banner to repaint with this replay's shot
    setReplayBanner(replayBannerWant);
    // THE SHOT'S MIX FROM THE FIRST FRAME (ramp 0: nothing to cross-fade from, the live mix it is
    // replacing is already gone by the time the first replayed frame renders). This also locks the
    // audio listener onto the replay camera, which pushReplayListener() then moves every frame.
    audio.setReplayShot(replayCam.mode, 0);
    return true;
  }

  /** Cycle the replay's slow motion: 1x → 0.5x → 0.25x → 1x. Replay only — the sim is untouched. */
  function cycleReplaySlowmo(): number {
    const s = replay.cycleSlowmo();
    replayBannerWant = replayBannerFor();
    if (replay.playing) setReplayBanner(replayBannerWant);
    return s;
  }

  /** Cycle the REPLAY camera shot (while a replay plays) — the CAMERA key's replay meaning. */
  function cycleReplayCam(): ReplayCamMode {
    const m = replayCam.cycle();
    replayBannerWant = replayBannerFor();
    setReplayBanner(replayBannerWant);
    return m;
  }

  /**
   * The LIVE spectator camera: the 'drone' camera mode. It is a camera and nothing else — the
   * truck is still driven by the player's inputs, every assist, the gearbox and the 4WS logic are
   * untouched (none of them read `camMode`). Switching it on parks the previous mode and puts the
   * drone behind the truck; switching it off restores that mode exactly.
   */
  function setDroneCam(on: boolean): boolean {
    if (on) {
      if (camMode === 'drone') return true;
      if (camMode !== 'free') dronePrevMode = camMode;
      camMode = 'drone';
      const p = truck.root.position;
      droneCam.begin(p.x, p.y, p.z, truckYawRad(), standsFloorY(p.x, p.z));
    } else if (camMode === 'drone') {
      camMode = dronePrevMode;
    }
    return camMode === 'drone';
  }
  function toggleDroneCam(): boolean { return setDroneCam(camMode !== 'drone'); }

  /** The truck's heading right now (rad, 0 = +Z) — the same read the replay camera's yaw uses. */
  function truckYawRad(): number {
    tmpF.set(0, 0, 1).applyQuaternion(truck.root.quaternion);
    return Math.atan2(tmpF.x, tmpF.z);
  }

  /** CPU ms spent inside render() on the last frame (perfMonitor reads it on the replay path). */
  let renderMsLast = 0;

  /**
   * PUT THE AUDIO LISTENER WHERE THE SHOT'S LENS STANDS.
   *
   * The owner's ask — "each camera angle should have unique audio based on where they are
   * located" — starts with the ear being AT the shot: the listener is the lens's own world pose
   * (position + forward), so the engine, the exhaust, the four tyre contacts and the crowd ring
   * all land at their real azimuth / elevation / distance FROM THAT SPOT. A `chase` ear 13 m back
   * and 2 m up hears the truck ahead of it at full level; a `wide` ear 50 m up in the stands gets
   * the panner's own -13 dB and the crowd ring around it.
   *
   * The per-shot `listenUp` / `listenFwd` are the DELIBERATE deviations, and every one of them is
   * documented in REPLAY_SHOT_MIX: the chase/follow lens floats 3.6 m / 2.9 m above the roof, so
   * the ear drops to the truck's own height (a microphone beside the truck, not a drone 4 m up);
   * the `low` / `wheel` ears drop to the dirt (a mic on the ground). Everything else sits exactly
   * on the lens.
   *
   * 9 scalars, no allocation, no node work: `audio.update()` pushes them into the Web Audio
   * listener on the same frame.
   */
  function pushReplayListener(mode: ReplayCamMode): void {
    const q = replayCam.pose;
    const px = q.pos.x, py = q.pos.y, pz = q.pos.z;
    let fx = q.look.x - px, fy = q.look.y - py, fz = q.look.z - pz;
    const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    const m = REPLAY_SHOT_MIX[mode];
    const lx = px + fx * m.listenFwd;
    const ly = py + m.listenUp + fy * m.listenFwd;
    const lz = pz + fz * m.listenFwd;
    audio.setReplayListener(lx, ly, lz, fx, fy, fz, 0, 1, 0);
  }

  /**
   * Bit i = tyre i is popped and the wheel is still on. The recorder writes this into the shell
   * byte, and startReplay saves the same mask so the live tyres can be put back.
   */
  function replayFlatMask(): number {
    const e = damageModel.effects;
    let m = 0;
    for (let i = 0; i < 4; i++) if (e.tireFlat[i] && !e.wheelLost[i]) m |= 1 << i;
    return m;
  }

  /**
   * Snap the drawn flat to this footage frame. Bit set → the pop's rolling radius; bit clear →
   * a round tyre. A pop is an event, so it never interpolates (same rule as the wheel-lost mask).
   */
  function applyReplayFlat(mask: number): void {
    const e = damageModel.effects;
    const flatR = DAMAGE.pop.flatRadius;
    const m = mask | 0;
    for (let i = 0; i < 4; i++) {
      const on = (m & (1 << i)) !== 0;
      e.tireFlat[i] = on;
      e.radiusScale[i] = on ? flatR : 1;
    }
  }

  /**
   * PUT THE TRUCK'S BODY INTO THE STATE THE FOOTAGE HAS AT THIS INSTANT.
   *
   * The replayed truck IS the hero truck, so it has ONE fibreglass shell (src/shellDamage.ts `cur`)
   * and this drives it. Three things:
   *
   *  1. `replayShellApply(fr.panels)` — per-panel stage and wear, EXACT and in BOTH directions. It
   *     only touches a panel whose state differs from the recording, so playing forward is the
   *     live path (setStage) at the moments the run crossed a stage, and a scrub BACK rebuilds the
   *     earlier panels through `restorePanel` (the shell can only move forward on its own).
   *  2. the torn-off pieces, at their recorded world poses (`replayDebrisApply`) — placed, never
   *     simulated, so a pause, a 0.25x replay or a scrub all show the piece where it was.
   *  3. the 4-link's pull lever — the one mechanical damage lever the replay DRAWING path reads
   *     (truck.ts poseChassisFromHubs skews the rear housing by `damage.linkSteer`, which is the
   *     live model's end-of-run value unless the replay writes it). Wheel loss already rides the
   *     recorded bitmask through ghostWheels().
   *
   * The shaft of the shell's own step is never run: the live sim is frozen while a replay plays,
   * so nothing advances the panels behind this.
   */
  function applyReplayBody(fr: ReplayFrame) {
    replayShellApply(fr.panels);
    const db = fr.debris;
    for (let i = 0; i < 8; i++) {
      const o = i * 8;
      if (db[o] < 0.5) continue;      // 1 = moving, 2 = at rest: 0 means the panel is still on
      replayDebrisApply(i, db[o + 1], db[o + 2], db[o + 3], db[o + 4], db[o + 5], db[o + 6], db[o + 7],
        db[o] > 1.5);
    }
    damageModel.effects.linkSteer = fr.linkSteer;
  }

  /**
   * HAND THE BODY BACK TO THE LIVE STATE — the one captured the instant the replay started.
   * Called from BOTH ways a replay ends (`endReplay()` and the footage running out inside
   * playReplayFrame), because a replay that ends by itself never reaches endReplay(): without this
   * the player is left with whatever panel state the last replayed frame had.
   */
  function restoreReplayBody(): void {
    // The tyres come back even when the shell capture failed: playback has already overwritten
    // them, and a replay that ends on a scrubbed playhead must not leave a flat (or a round)
    // carcass that the live truck did not have.
    if (replayLiveBody.flatSaved) {
      replayLiveBody.flatSaved = false;
      const e = damageModel.effects;
      const m = replayLiveBody.flat;
      const rs = replayLiveBody.radiusScale;
      for (let i = 0; i < 4; i++) {
        e.tireFlat[i] = (m & (1 << i)) !== 0;
        e.radiusScale[i] = rs[i];
      }
    }
    if (!replayLiveBody.ok) return;
    replayLiveBody.ok = false;
    replayShellApply(replayLiveBody.panels);
    const db = replayLiveBody.debris;
    for (let i = 0; i < 8; i++) {
      const o = i * 9;
      if (db[o] < 0.5) continue;
      replayDebrisApply(i, db[o + 1], db[o + 2], db[o + 3], db[o + 4], db[o + 5], db[o + 6], db[o + 7],
        db[o + 8] > 0.5);
    }
    damageModel.effects.linkSteer = replayLiveBody.linkSteer;
  }

  /**
   * One frame of the REPLAY: pose the truck from the recorded footage, compute the replay camera's
   * pose for it and put the flat camera there.
   *
   * The camera is NOT the chase rig: `replayCam.sample()` places it relative to the REPLAYED pose
   * (orbit / fixed trackside / the original chase orbit), and the live `camMode` and the chase
   * camera's own `camPos`/`camLook` state are never touched, so the moment the replay ends the
   * player's camera comes back exactly as it was.
   */
  function playReplayFrame(dt: number) {
    // the playhead is FOOTAGE SECONDS and `sample()` maps it to a frame through the footage's own
    // timeline (src/fx.ts indexAt): no rate is passed, because the recording knows what rate it was
    // recorded at — 120 Hz, 60 Hz, or both within one run.
    const fr = replay.sample(dt);
    if (!fr) {
      setReplayBanner('');
      // THE FOOTAGE RAN OUT: the mix goes back to the live one HERE too. A replay that ends by
      // itself never reaches endReplay(), so this is the only place that can unstick a shot
      // profile — leaving it on would keep the last shot's mix and listener forever.
      audio.setReplayShot(null);
      // ...and the BODY goes back to the live state for the same reason: the last replayed frame's
      // panels are not the truck's.
      restoreReplayBody();
      return;
    }
    // The DIRECTOR cuts on its own, so the banner has to follow a shot change it made — compare
    // the shot (a string identity test, no allocation) rather than rebuilding the text per frame.
    if (replayCam.mode !== replayShotShown) {
      replayShotShown = replayCam.mode;
      replayBannerWant = replayBannerFor();
      // ...and the CUT is where the shot's own mix is applied: engine/tyre/crowd levels, the
      // engine path's biquads, the crowd delays, the room and the behind-the-cab exhaust tap, plus
      // the listener lock. Once per cut — never per frame (audio.setReplayShot is a no-op if the
      // shot has not actually changed).
      audio.setReplayShot(replayCam.mode);
    }
    setReplayBanner(replayBannerWant);   // a comparison, not a DOM write, when nothing changed
    truck.root.position.set(fr.x, fr.y, fr.z);
    truck.root.quaternion.set(fr.qx, fr.qy, fr.qz, fr.qw);
    // A popped tyre snaps with the frame, in both directions. writeVisibleFlat runs inside
    // ghostWheels → poseChassisFromHubs (the call below, and that call is before syncWheelBatch),
    // so the mask has to land first or this frame draws the previous fold. Bit clear = round.
    applyReplayFlat(fr.flat);
    // ---- THE RUNNING GEAR (the player: "the wheels and suspension did not work") --------------
    // The SAME call the netplay ghost uses (src/netplay.ts applyGhost -> ghost.ghostWheels): the
    // four Jolt wheels get their recorded steer angle and spin angle, each drawn hub goes to its
    // recorded suspension length, and poseChassisFromHubs() then drives the axle rig, shock
    // shafts, bypasses, 4-links and steering rams off those hubs — so the legs and the wheels
    // replay exactly as they ran. Non-finite channels are ignored by ghostWheels, which is the
    // "leave that wheel alone" path for footage recorded without wheel data.
    {
      const pw = replayWheelPose, fs = fr.susp, ft = fr.steer, fn = fr.spin;
      for (let i = 0; i < 4; i++) { pw.suspM[i] = fs[i]; pw.steer[i] = ft[i]; pw.spin[i] = fn[i]; }
      pw.wheelLost = fr.lost;
      truck.ghostWheels(pw);
      // ---- ...AND THE DRAWN TYRES, WHICH ARE NOT THE HUB GROUPS -------------------------------
      // ghostWheels() writes the four hub GROUPS; since the wheel batching pass (src/truckMerge.ts
      // batchWheels) those groups carry NO drawn mesh — the tyre, rim and spindle are 4 Instanced-
      // Meshes parented to the truck root whose instanceMatrix is written ONLY by
      // syncWheelBatch() from the hub transforms. The live frame body calls it (see
      // `syncWheelBatch(); // hub instance matrices ...`), and the replay frame RETURNS from
      // stepFrame() long before that line, so the drawn tyres stayed at whatever pose the last
      // live frame left them in: measured over a 6.2 s replay, the hub group accumulated 9,578 deg
      // of the recorded spin while the DRAWN tyre accumulated 0.00 deg and sat up to 0.764 m off
      // its own hub — the reported "the tires do not turn in the replay and they disconnect from
      // the axle". The axle rig, shocks, 4-links and rams were never affected: those are drawn by
      // chassisDetail.update() inside poseChassisFromHubs(), which the ghost path does run.
      // Nothing else is needed and nothing else must be added here: this is the SAME call the live
      // frame makes, on the same (already-built) batch — it cannot touch the live truck, the AI or
      // the netplay ghost, because it only rewrites the four instance matrices from the hub
      // transforms that were just posed from the footage.
      syncWheelBatch();
    }
    // ---- ...AND THE BODY ITSELF: the shell's panels, the torn-off pieces and the 4-link skew ----
    // The truck you watch at time t is the truck that WAS there: fresh at the start, cracked and
    // holed where it was cracked and holed, a panel lying on the dirt from the moment it tore off.
    // Exact in both directions, so the transport's scrub and step work; see applyReplayBody().
    applyReplayBody(fr);
    // the shot's own time step: a 0.25x replay drifts and pans in slow motion with the truck
    const rdt = dt * replay.slowmo;
    replayCam.sample(fr, rdt);
    // ...and the lens stays out of the seating bowl, exactly like the live chase rig
    const floor = standsFloorY(replayCam.pose.pos.x, replayCam.pose.pos.z);
    if (replayCam.pose.pos.y < floor) replayCam.pose.pos.y = floor;
    applyCameraPose(replayCam.pose, dt);
    // THE EAR IS AT THE LENS. The listener follows the shot's own camera pose (not the frozen
    // chase rig), with the shot's documented height/offset — so the mix is placed where the shot
    // stands. audio.update() below pushes it into the Web Audio listener on this same frame.
    pushReplayListener(replayCam.mode);
    // ---- THE SOUND OF THE FOOTAGE, NOT OF THE FROZEN LIVE STATE ------------------------------
    // The frame loop returns long before the live audio block while a replay plays, so without
    // this the engine note just hangs on whatever the run ended on. Everything audio.update() is
    // handed here comes from the FOOTAGE: the recorded crank speed and pedal, and a road speed
    // measured from the recorded body displacement over the footage step (rdt) — so it follows the
    // picture at 1x, at 0.25x, and at a scrubbed playhead, and it stops dead on a paused one.
    if (rdt > 1e-6 && replayPrevT >= 0) {
      const dx = fr.x - replayPrevX, dy = fr.y - replayPrevY, dz = fr.z - replayPrevZ;
      const v = Math.sqrt(dx * dx + dy * dy + dz * dz) / rdt;
      // a seek jumps the playhead: a > 60 m/s "speed" is a scrub, not a truck — hold the last one
      if (v < 60) replayRoadSpeed = replayRoadSpeed + (v - replayRoadSpeed) * 0.35;
    }
    replayPrevX = fr.x; replayPrevY = fr.y; replayPrevZ = fr.z; replayPrevT = 1;
    {
      const rpm = Number.isFinite(fr.rpm) ? fr.rpm : replayTel.rpm;
      const throttle = Number.isFinite(fr.throttle) ? fr.throttle : 0;
      const susp = fr.susp;
      for (let i = 0; i < 4; i++) {
        const m = susp[i];
        if (Number.isFinite(m)) {
          replayTel.suspIn[i] = m / 0.0254;
          replayTel.contact[i] = m < REPLAY_DROOP_M;
        }
      }
      replayTel.rpm = rpm;
      replayTel.fwdMps = replayRoadSpeed;
      replayTel.speedMph = replayRoadSpeed * 2.2369362920544;
      audio.update(rpm, throttle, replayRoadSpeed, true, replayTel);
    }
    fireworks.update(rdt);
    dust.update(rdt, camera); // let the roost die off in the replay's own slow-motion time
    sanitizeCamera();
    render();
    frameCount++;
  }

  /**
   * One animation frame. The body is allowed to throw without taking the picture with it: the
   * rAF is re-armed at the TOP (so a throw can never stop the loop), and a throw still paints —
   * a skipped render leaves the last frame on screen, and on a stalled GPU that reads as the
   * screen freezing or going black. Anything that breaks is counted (`frameErrors`) and reported
   * once, so it shows up in the console and in `__MJ.state()` instead of being swallowed.
   */
  function frame() {
    // VR: an XRSession owns the frames now. The pending rAF callback returns without re-arming, so
    // the flat chain stops dead the moment a session starts and is re-armed by onLoop(false) when
    // the session ends (see the VR block near the bottom of this file).
    if (vrLoop) return;
    requestAnimationFrame(frame);
    try {
      stepFrame();
    } catch (e) {
      frameErrors++;
      if (frameErrors <= 5) console.error(`[frame] frame body threw (${frameErrors}x) — repainting without the update`, e);
      try {
        sanitizeCamera();
        render();
        frameCount++;
      } catch (e2) {
        if (frameErrors <= 5) console.error('[frame] repaint failed too', e2);
      }
    }
  }

  // ---------- HUD clock + shadow-motion probe (see the frame body) ----------
  /** HUD refresh rate (Hz). Overridable from `__MJ.setHudHz` for A/B measurements. */
  let hudHz = 10;
  let hudNext = 0;
  /** True when the HUD block is due this frame. */
  function hudDue(now: number): boolean {
    if (now < hudNext) return false;
    hudNext = now + 1000 / Math.max(1, hudHz);
    return true;
  }

  /** Chassis panel readout, reused every frame: the old path allocated 2 arrays + a closure
   *  per frame for `probe.latest.wheels.map(...)`. */
  const chassisIn = [0, 0, 0, 0];
  const chassisContact = [false, false, false, false];
  const chassisOut: any = { travelIn: chassisIn, contacts: chassisContact, articulationIn: 0, stuck: false, bottomOut: 0 };
  function chassisReadout(): any {
    const w: any[] = (probe.latest as any).wheels || [];
    for (let i = 0; i < 4; i++) {
      const wi = w[i];
      chassisIn[i] = wi ? Number(wi.compressionIn) || 0 : 0;
      chassisContact[i] = !!(wi && wi.contact);
    }
    chassisOut.articulationIn = probe.latest.articulationIn;
    chassisOut.stuck = probe.latest.stuck;
    chassisOut.bottomOut = probe.latest.bottomOut;
    return chassisOut;
  }

  /**
   * Did anything that casts a shadow move since the last frame? The shadow map is the single
   * biggest cost in the frame (241 of 490 draw calls, 694 k of 2.0 M triangles), and in the menu
   * — or with the truck parked — the depth pass redraws an identical map 60 times a second.
   * `quality.noteMotion(false)` lets it keep the map it already has.
   */
  const shadowMark = { x: NaN, y: NaN, z: NaN, qx: NaN, qy: NaN, qz: NaN, qw: NaN };
  const wreckMark: number[] = [];
  const NO_WRECKS: any[] = [];
  function worldCastsMoved(): boolean {
    const p = truck.root.position, q = truck.root.quaternion;
    let moved = false;
    if (!(Math.abs(p.x - shadowMark.x) < 0.01 && Math.abs(p.y - shadowMark.y) < 0.01 && Math.abs(p.z - shadowMark.z) < 0.01
      && Math.abs(q.x - shadowMark.qx) < 0.002 && Math.abs(q.y - shadowMark.qy) < 0.002
      && Math.abs(q.z - shadowMark.qz) < 0.002 && Math.abs(q.w - shadowMark.qw) < 0.002)) {
      moved = true;
      shadowMark.x = p.x; shadowMark.y = p.y; shadowMark.z = p.z;
      shadowMark.qx = q.x; shadowMark.qy = q.y; shadowMark.qz = q.z; shadowMark.qw = q.w;
    }
    // RACE: the AI truck casts a shadow too — a parked player must not freeze the depth map
    // while the opponent is still driving.
    if (race.castsMoved()) moved = true;
    // MULTIPLAYER: the remote ghost truck (netplay positions it, not the race AI).
    if (netplay.castsMoved()) moved = true;
    // wrecks move AND deform (crush) while the truck may be sitting still on top of one
    const cars: any = (arena as any).cars;
    const list: any[] = cars && Array.isArray(cars.list) ? cars.list : NO_WRECKS;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const g: any = c && c.group;
      if (!g || !g.matrixWorld) continue;
      const e = g.matrixWorld.elements;
      const sig = e[12] + e[13] * 3.1 + e[14] * 7.3 + (Number(c.crush) || 0) * 11.7 + (Number(c.deformed) || 0) * 5.3;
      const prev = wreckMark[i];
      if (prev === undefined || Math.abs(sig - prev) > 1e-4) { wreckMark[i] = sig; moved = true; }
    }
    return moved;
  }

  /** Frames since boot (parity drives the half-rate dust update). */
  let frameId = 0;
  /** The telemetry the last fixed step produced — reused by the frame body (see stepFrame). */
  let lastStepTel: TruckTelemetry | null = null;

  // ---------- draw-call pass: the four hubs, instanced (src/truckMerge.ts) ----------
  // truck.ts mounts the same Firestone wheel GLB on all four hubs as independent clones: 8
  // materials x 4 hubs = 32 draw calls in the colour pass and 32 in the depth pass, for one
  // wheel's worth of geometry under four different transforms. batchWheels() replaces them with
  // one InstancedMesh per wheel material (8 draws each pass) whose four instance matrices are
  // rewritten from the hub transforms every frame. It can only run once the GLB has replaced the
  // procedural tire (an async swap in truck.ts), so it is retried every ~0.5 s until it lands.
  // (declared near the top of main(): applyDetailBudget() reads it, and applyDetailBudget runs
  //  at boot BEFORE this point — a `let` here would be in its temporal dead zone.)
  wheelBatch = null;
  let wheelProbeFrame = -30;
  function syncWheelBatch(): void {
    if (!wheelBatch) {
      if (frameId - wheelProbeFrame < 30) return;      // ~0.5 s at 60 fps between retries
      wheelProbeFrame = frameId;
      // The detail budget first, the weld second: batchWheels only sees what is VISIBLE, so a
      // part the preset hides (the 94 k-triangle lug set on the low presets) must be hidden
      // BEFORE the classes are built — otherwise it ends up welded into the hub's single draw
      // and can never be dropped again. (Measured: without this the hub class carried 28 878
      // triangles x 4 = 115 512 at the Low preset instead of 5 454 x 4 = 21 816.)
      try { refreshSceneOpt(); applyDetailBudget(); } catch { /* cosmetic only */ }
      try {
        wheelBatch = batchWheels(truck.root);
      } catch (e) {
        console.warn('[merge] wheel batching left the hubs as they were', e);
        wheelProbeFrame = 1e9;                          // do not retry a failure every half second
        return;
      }
      if (!wheelBatch) return;
      // The batch replaced the four hubs' meshes with new InstancedMeshes (`<material>#inst`),
      // so the detail budget collected earlier is pointing at the meshes it just hid. Re-collect
      // and re-apply once, or the 94 k-triangle lug set would come back as an instanced draw.
      try { refreshSceneOpt(); applyDetailBudget(); } catch { /* cosmetic only */ }
    }
    wheelBatch.update();
  }

  // ---------- the second truck (AI opponent / multiplayer ghost) gets the same wheel batch ------
  // src/racing.ts builds a SECOND full truck with its own four unbatched hubs: 8 wheel materials
  // x 4 hubs = 32 draws in the colour pass and 32 in the depth pass, i.e. one wheel's worth of
  // geometry under four transforms — the exact cost batchWheels() removed from the player's truck
  // in the first pass. Measured with a ghost placed in view on the desktop `high` preset: a
  // visible ghost costs +96 draw calls / +579 k triangles, two thirds of a phone frame's entire
  // draw-call budget (docs/PERF-pass6.md §5). Same retry-once-per-half-second pattern as the
  // player's, because the converted wheel GLB replaces the procedural tyre asynchronously.
  let aiBatchTruck: any = null;
  let aiBatch: WheelBatch | null = null;
  let aiBatchProbe = -30;
  function syncAiBatch(): void {
    let root: any = null;
    try { root = race.aiTruck ? race.aiTruck.root : null; } catch { root = null; }
    if (!root) return;
    if (aiBatchTruck !== root) {                  // a new truck: drop the old batch and re-probe
      aiBatchTruck = root;
      aiBatch = null;
      aiBatchProbe = frameId - 31;
    }
    if (!aiBatch) {
      if (frameId - aiBatchProbe < 30) return;
      aiBatchProbe = frameId;
      try { aiBatch = batchWheels(root); } catch { aiBatchProbe = 1e9; return; }
      if (!aiBatch) return;
    }
    aiBatch.update();
  }

  function stepFrame() {
    const now = performance.now();
    pollViewport(now); // safety net: iOS can change the viewport with no JS event at all
    // GAMEPAD RUMBLE (src/gamepadRumble.ts): the ONE call this file makes for the motors per frame.
    // No vibration API is called here — it keeps the gates' clock, scans `navigator.getGamepads()`
    // on a 4-frame cadence to learn which pad the player is using, and diffs the audio one-shot
    // counters so a crush-car hit and a chassis bottom-out each make a pulse. `eventCounts()` hands
    // back one reused object, so this is two number reads and a compare on an ordinary frame.
    {
      const ecR = audio.eventCounts();
      rumble.frame(now, ecR.crush, ecR.bottomOut);
    }
    frameId++;
    perf.begin();
    let dt = (now - lastNow) / 1000;
    lastNow = now;
    // A tab switch / breakpoint / first frame can hand us a huge delta: believe at most
    // MAX_FRAME_DT of it so one stall cannot queue up a second of physics.
    if (!(dt > 0)) dt = 0;
    if (dt > MAX_FRAME_DT) dt = MAX_FRAME_DT;
    if (replay.playing) { playReplayFrame(Math.min(dt, 0.05)); perf.end(dt * 1000, renderMsLast, 0); return; }

    // ---- PAUSED: paint, simulate nothing ----------------------------------------------------
    // The whole frame body below this line advances the world, so NONE of it runs while frozen:
    // the accumulator is not fed (and was emptied by setPaused), the fixed-step loop is skipped
    // (so no `stepPhysics` at all → no Jolt step, no game clock / run timer / skills cap, no
    // `afterStep`, no damage, no crush, no ruts, no race `postStep` and no AI truck), `simBudget`
    // is not fed, the camera / dust / fireworks / wheel guard are not updated, the quality ladder
    // is not stepped, the HUD readout is not rewritten and the audio is not driven (the context
    // is suspended, see pauseAudio). `lastNow` was just refreshed above, so the wall clock spent
    // paused can never come back as a catch-up burst when the run resumes: a paused 5 s stays
    // 0.000 s of sim.
    if (paused) {
      pausedFrames++;
      sanitizeCamera();
      // Nothing that casts a shadow moved while frozen, so keep the depth map three would
      // otherwise re-render every frame (quality.noteMotion is not fed either). One redraw per
      // graphics preset — a preset change reallocates the map, so it has to be filled once.
      const sm = (renderer as any).shadowMap;
      if (sm) {
        const pres = quality.preset.name;
        if (pres !== pausedPreset) { pausedPreset = pres; sm.needsUpdate = true; }
        sm.autoUpdate = false;
      }
      const tPausedRender = performance.now();
      render();
      renderMsLast = performance.now() - tPausedRender;
      perf.markPhysics(0);
      perf.end(dt * 1000, renderMsLast, 0);
      frameCount++;
      return;
    }

    // ---- catch-up: keep real time, bounded by a wall-clock budget ----------------
    // Smoothed frame interval drives the physics budget: a frame that is already late may
    // spend more of itself on physics, and the budget decays back to the minimum as soon as
    // the frames recover. It takes the LARGER of the smoothed and this frame's own interval:
    // the EMA lags a sudden slowdown by ~10 frames, and measured at 4x CPU throttle the lag
    // alone cost 0.6 sim rate for the first 15 s of a run (frame 114 ms, EMA still 68 ms, so
    // the budget was 34 ms instead of 57). Purely a function of measured frame times, so
    // 60 fps and 120 Hz both settle on a budget that never interferes (they need 2 and 1
    // steps per frame, and a step costs 0.13 ms unthrottled).
    frameMsEma += (dt * 1000 - frameMsEma) * 0.1;
    const frameMsNow = Math.max(frameMsEma, dt * 1000);
    // ...and it may never exceed the preset's ceiling, but it must always cover what THIS frame
    // owes: `ceil(dt / FIXED_DT)` steps at the measured cost per step. Measured at 4x CPU
    // throttle on the phone proxies, one step costs 1.2-6 ms, so a 25-30 ms frame owes 3-4 steps
    // = up to 12 ms: a fixed 12 ms cap stopped those frames after 2 steps and threw the third
    // one's 8.3 ms of sim away (sim rate 0.88-0.95, the "slow motion" phone report). The debt
    // repayment beyond one extra step is what stays capped, so a stall can never spiral.
    // ...and (pass 6) a hard step cap per frame, because the debt spiral is a step-count loop and
    // not a millisecond one: a frame that arrived 40 ms late was handed a 6-step (19 ms) budget,
    // left 19 ms later than it arrived, and the next frame owed more steps again — the proxy
    // measured hitch records of 33-58 ms carrying 4-7 steps each. The old `frameMsNow * 0.5` share
    // term is exactly what handed the late frame that budget, so it is gone: the budget is the
    // preset's own ceiling (a phone frame owes 2 steps = 5 ms at 4x throttle, which fits) and the
    // step cap bounds what a stall can drag behind it. A frame that cannot afford its debt drops
    // the excess into `droppedTime` instead of queueing it.
    const stepCap = Math.min(MAX_STEPS_PER_FRAME, quality.maxStepsPerFrame);
    const owedSteps = Math.min(stepCap, Math.ceil(dt / fixedDt) + 1);
    const owedMs = stepMsEma > 0 ? owedSteps * stepMsEma * 1.25 : 0;
    const budgetMs = Math.min(PHYSICS_BUDGET_MAX_MS, Math.max(quality.physicsBudgetMs, owedMs));
    // ---- THE OWED STEPS ARE NOT OPTIONAL ---------------------------------------------------
    // `owedRaw` is how much sim time THIS frame's own wall-clock interval is worth: skipping one
    // of those steps is not "saving work", it is the slow motion the player sees. The budget above
    // is a CATCH-UP budget (it exists to stop a frame repaying more debt than it can afford), so
    // it may no longer cut a frame off before its own steps are done.
    //
    // Measured at 6x CPU throttle ploughing Fargo's crush pile: 113 of 476 frames ran FEWER steps
    // than their own interval was worth and threw 2.85 s of sim away — because one expensive step
    // (a crush contact spike: physics p95 34.8 ms against a 4.8 ms mean) blew the 24 ms budget and
    // the loop stopped after 1-2 of the 4 steps the frame owed. That is the bug report's "physics
    // goes slow motion until it gets caught up".
    //
    // What still bounds the loop:
    //   - `stepCap` (the preset's maxStepsPerFrame, 4 on the phones) — a hard count ceiling;
    //   - PHYSICS_SHARE_MAX of this frame's own interval — the frame may never spend more than
    //     half of itself on physics, whatever the debt says, so a device that genuinely cannot
    //     keep real time degrades to fewer steps instead of spiralling. A 1/60 s step costs the
    //     same as a 1/120 s one (Jolt's step is the contact solve, not the dt), so the share
    //     ceiling and the step cap together let 60 Hz hold real time on frames up to ~67 ms.
    const owedRaw = Math.ceil(dt / fixedDt);
    const shareCapMs = Math.min(PHYSICS_BUDGET_MAX_MS, Math.max(budgetMs, dt * 1000 * PHYSICS_SHARE_MAX));

    acc += dt;
    if (acc > MAX_ACC) {
      // Deliberate, counted time drop: we are further behind than MAX_ACC can repair.
      droppedTime += acc - MAX_ACC;
      acc = MAX_ACC;
    }
    const budgetStart = performance.now();
    let steps = 0;
    // The vertex-warp budget (arena.cars.update's `warp` flag) is spent on the FIRST sub-step of
    // the frame only: at 120 Hz a frame runs two steps, and spending the whole FRAME_VERTS budget
    // twice also marked the wreck geometry dirty twice, so the renderer re-uploaded it twice
    // (docs/PERF-pass8.md).
    crushWarp = true;
    while (acc >= fixedDt && steps < stepCap) {
      const spentBefore = performance.now() - budgetStart;
      if (spentBefore >= shareCapMs) break;                       // never more than half the frame
      if (steps > 0 && steps >= owedRaw && spentBefore >= budgetMs) break;   // catch-up needs budget
      stepPhysics(fixedDt);
      acc -= fixedDt;
      steps++;
      crushWarp = false;
      if (steps === 1) {
        ui.setCountdown(game.phase === 'countdown' ? game.countdown : 0);
      }
      // (the budget / share checks are at the TOP of the loop: the steps this frame's own
      //  interval is worth always run, only the catch-up beyond them needs the budget)
    }
    frameSteps = steps;
    framePhysicsMs = performance.now() - budgetStart;
    if (steps > 0) stepMsEma += (framePhysicsMs / steps - stepMsEma) * 0.2;
    frameBudgetMs = budgetMs;
    if (steps > frameStepsMax) frameStepsMax = steps;
    // ---- the sim-rate governor (src/simBudget.ts) ------------------------------------------
    // What it measures is the only thing the player feels: sim seconds per wall second. When that
    // drops below the line for a third of a second the device cannot keep real time at this step
    // rate, so the governor halves the rate (a 1/60 s step costs the same as a 1/120 s one and
    // covers twice the sim time, so the same 4-step cap now repays 67 ms of sim per frame instead
    // of 33 ms). When the rate has been clean for 3 s and physics is under 30 % of the frame it
    // climbs back. The change takes effect on the NEXT frame — never between two sub-steps.
    simBudget.frame(dt, steps * fixedDt, dt > 0 ? framePhysicsMs / (dt * 1000) : 0, steps >= stepCap);
    // Debt: carry what this frame could not afford into the next one, but never more than
    // CARRY_STEPS of it. The old rule threw the WHOLE remainder away ("no debt"), which is what
    // made the step cap above cost sim rate: at 4x CPU throttle a 35 ms frame owes 4.2 steps and
    // the cap lets it run 4, so 1.7 ms of sim was discarded and a 40 s run finished at 0.987.
    // Carrying up to CARRY_STEPS lets the next frames repay it at the same cap — the average demand
    // is 2.08 steps per frame against a cap of 4, so it always catches up — while the cap still
    // bounds what any single frame can spend. Anything beyond that is dropped and counted.
    // (pass 7) the carry is a TIME, not a step count: 12 x 1/120 = 0.1 s. At 60 Hz that is 6
    // steps, so a frame can still hand the same 100 ms of sim to the next one whatever the rate.
    const carryMax = CARRY_TIME_S;
    if (acc > carryMax) {
      const drop = acc - carryMax;
      acc = carryMax;
      droppedTime += drop;
    }

    // Interpolation alpha is clamped to [0, 1] (it is < 1 by construction after the drain):
    // the visual truck may lag the body by one sub-step, it can never be extrapolated past it.
    const alpha = acc <= 0 ? 0 : (acc >= fixedDt ? 1 : acc / fixedDt);
    applyInterpolatedTransform(truck, alpha);
    const tWheels = perf.sectionsOn ? performance.now() : 0;
    truck.updateWheels();
    if (tWheels > 0) perf.mark('wheels', performance.now() - tWheels);
    const tSync = perf.sectionsOn ? performance.now() : 0;
    syncWheelBatch();             // hub instance matrices from the transforms just written
    race.syncVisual(alpha);       // RACE: the AI truck's interpolated transform + wheels
    syncAiBatch();                // ...and the AI/ghost truck's batched hubs, same transforms
    const tNet = perf.sectionsOn ? performance.now() : 0;
    if (tSync > 0) perf.mark('syncWheels', tNet - tSync);
    netplay.tick(now);            // MULTIPLAYER: pose out, ghost in, beacons, watch HUD
    if (tNet > 0) perf.mark('netplay', performance.now() - tNet);
    arena.dirt.flush();
    const tGuard = perf.sectionsOn ? performance.now() : 0;
    wheelGuard.update(dt);        // no drawn tyre or shell corner below the dirt (rendering only)
    if (tGuard > 0) perf.mark('wheelGuard', performance.now() - tGuard);
    // The frame body reads the POST-step telemetry the last fixed step produced instead of taking
    // another truck.telemetry() (3 arrays + an object every call — a 2-step phone frame used to
    // make 7 of those reads: stepPhysics, afterStep and snapshot() per step plus this one; it is 4
    // now). Same numbers: the visual frame is drawn from the last step's state.
    const tel = lastStepTel ?? truck.telemetry();
    const tCam = perf.sectionsOn ? performance.now() : 0;
    // VR: the RIG carries the head instead. updateCamera() is skipped outright — in a session the
    // stereo camera's local transform is the headset's, the rig's is the truck's, and any chase /
    // onboard maths here would be overwritten by three's WebXRManager an instant later anyway.
    // (CAM_SHAKE_MAX is not applied in VR: see the comfort rules in src/xr.ts §3.)
    if (vr && vr.active) vr.updateRig(dt);
    else updateCamera(dt, tel, netplay.followSpeed());
    if (tCam > 0) perf.mark('camera', performance.now() - tCam);
    fireworks.update(dt);
    // dust is 1,400 point sprites updated on the CPU: half rate on the phone presets (the puffs
    // live 1-2 s, so a 30 Hz update is indistinguishable from 60 Hz and costs half the JS)
    if (dustFullRate || (frameId & 1) === 0) {
      const tDust = perf.sectionsOn ? performance.now() : 0;
      dust.update(dt, camera);
      if (tDust > 0) perf.mark('dust', performance.now() - tDust);
    }
    // Quality runs AFTER this frame's fixed physics steps are all done and BEFORE the render, so
    // a ladder step (which reallocates the shadow map and the composer's render targets) can
    // never land between two sub-steps of the same frame, and the decision is made from a
    // completed frame interval. `noteMotion` tells the manager whether anything that casts a
    // shadow moved this frame (a parked truck or the menu keeps the depth map it already has).
    // ---- wreck draw distance (phone presets) -----------------------------------------
    // Fourteen crush wrecks are 8 draws each (one per GLB material) in the colour pass and 8
    // more in the depth pass: 175 of the 252 draw calls measured at the menu camera. A wreck
    // 70-85 m from the camera is a couple of pixels behind the fence, so the phone presets stop
    // drawing it beyond that (the desktop preset keeps propCull 0 = everything, always).
    if (wreckCull > 0) {
      const cx = camera.position.x, cz = camera.position.z;
      const lim = wreckCull * wreckCull;
      const list = sceneOpt.wrecks;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const g = c.group;
        if (!g) continue;
        const gp = g.position;
        const dx = gp.x - cx, dz = gp.z - cz;
        const vis = dx * dx + dz * dz <= lim;
        if (g.visible !== vis) g.visible = vis;
        if (c.blob && c.blob.visible !== vis) c.blob.visible = vis;
      }
    }
    const tScen = perf.sectionsOn ? performance.now() : 0;
    quality.noteMotion(worldCastsMoved());
    quality.update(dt);
    // ---- wreck SHADOW casters: distance cull out of the depth pass (phone presets) ----------
    // Measured (docs/PERF-pass13.md): the depth pass on the Fargo pile frame is 94 of the frame's
    // 223 draw calls and 503 716 of its 1 122 717 triangles, and 120 wreck meshes are its
    // casters. Only the wrecks around the truck cast a shadow anyone can resolve on the phone's
    // 1024 px map (3.2x the texel density of the desktop's full-field map); the rest were drawing
    // a 4-6 px smudge that their own contact blob — already on screen, 8 calls / 16 tris for all
    // 19 — is drawing anyway. `shadowCullR` is `quality.shadowCullRadius`: the preset's
    // `shadowCull` clamped to the inscribed radius of the box the shadow camera renders, so this
    // can never un-cull a caster the light frustum already rejects. `high` keeps 0 (every caster,
    // the authored look) and the band is hysteretic so a wreck on the boundary cannot flap.
    // The flag flip is the ONLY thing this touches: colour pass, geometry, colliders and
    // propCull are untouched, and it happens on a band change only, so a steady frame costs a
    // distance test per wreck (17 wrecks, no allocation).
    if (shadowCullR > 0) {
      const anchor = quality.shadowAnchor();
      const list = sceneOpt.wrecks;
      const n = list.length;
      const off = shadowCullR, on = shadowCullR * SHADOW_CULL_ON;
      let flipped = false;
      for (let i = 0; i < n; i++) {
        const c = list[i];
        const g = c && c.group;
        if (!g) continue;
        const gp = g.position;
        const dx = gp.x - anchor.x, dz = gp.z - anchor.z;
        const d2 = dx * dx + dz * dz;
        const far = wreckShadowFar[i] === 1;
        // hysteresis: a casting wreck leaves at R, a culled one comes back at 0.8 R
        const wantFar = far ? d2 > on * on : d2 > off * off;
        if (wantFar === far) continue;
        wreckShadowFar[i] = wantFar ? 1 : 0;
        // only now walk the group (a band change, not a frame)
        g.traverse((o: any) => {
          if (!o.isMesh) return;
          if (!sceneOpt.authoredCast.has(o)) sceneOpt.authoredCast.set(o, o.castShadow === true);
          const want = wantFar ? false : sceneOpt.authoredCast.get(o) !== false;
          if (o.castShadow !== want) { o.castShadow = want; flipped = true; }
        });
      }
      // the map the last frame drew has the wrong caster set: fill one now (this also re-arms the
      // `shadowEvery` cadence), exactly what a detail-budget castShadow flip does
      if (flipped) quality.forceShadowUpdate();
    }
    if (tScen > 0) perf.mark('scenery', performance.now() - tScen);
    if (!hudDue(now)) {
      updateRunBanner();          // self-gated on a text change, so it stays per-frame
    } else {
      // ---- HUD: the frame's third renderer ----
      // Eight textContent writes + a style.width rewrite on a 390 px viewport cost 1.1 ms of
      // main-thread time per frame at 4x CPU throttle (measured, including one forced layout),
      // for numbers nobody can read at 60 Hz. The HUD is refreshed at HUD_HZ; the rpm bar is a
      // CSS transform so no layout is invalidated.
      const tHud0 = performance.now();
      ui.setChassis(chassisReadout());
      ui.setDamage(damageModel.hud());
      updateHud(tel, null);
      // VR: the same three numbers into the in-cab dash strip (src/xr.ts §4) — the DOM HUD is
      // invisible inside a headset. This is the ONLY thing the flat HUD tick gained, and it is a
      // boolean test plus three field writes when no session is running.
      if (vr && vr.active) vr.setDash(tel.speedMph, tel.gear, game.practice ? 'NO CLOCK' : clockMmSs(game.timer));
      updateRunBanner();
      syncPauseChrome();          // body.mj-run / body.mj-paused (the pause button) at the HUD's rate
      perf.markHud(performance.now() - tHud0);
    }
    const tAudio = perf.sectionsOn ? performance.now() : 0;
    // ---- MULTIPLAYER audio: the PEER's truck (src/netplay.ts, PROTO_VER 3) --------------------
    // `pa` is the peer's streamed state for this frame — rpm, throttle, road speed, gear, the
    // damage levers and the deltas of its one-shot counters — taken from the SAME play-out sample
    // the ghost is drawn from, so what you hear is in step with the truck you can see.
    const pa = netplay.audio();
    const paWatch = pa.on && pa.takeover;
    if (paWatch) {
      // WATCHING THEIR FREESTYLE RUN: our own truck is parked out of the world, so the engine you
      // hear IS theirs. The whole local engine — voice (worklet or native), recording bank, rev
      // limiter, exhaust pops, camera mix and the tyre/suspension world layer — is driven from
      // their streamed state. Nothing is double-voiced and no node is added.
      audio.setPeerFeed(true);      // the peer's 15 Hz rpm feed is slew-limited, not replayed raw
      audio.update(pa.rpm, pa.throttle, pa.speedMps, true, pa.extra);
      audio.setDamage(pa.grind, pa.sputter);
      // the crowd and the PA react to THEIR credited moves and THEIR run clock
      audio.setRun('running', pa.run, pa.clockLeft, '');
    } else {
      audio.setPeerFeed(false);     // our own engine is local and needs no peer-feed limiting
      audio.update(tel.rpm, game.phase === 'running' ? inputs.lastThrottle : 0, tel.speedMph * 0.44704, game.phase === 'running', tel);
      // NET RACE: our own engine keeps the mix and the peer is a second voice beside it, placed
      // by the ghost's distance from the camera (closer = louder, on top of 1/r-ish rolloff).
      let att = 0;
      if (pa.on) {
        const ghost = race.ensureGhost();
        if (ghost && ghost.root.visible) {
          const gp = ghost.root.position;
          // ...and WHERE it is: the same position the panner needs, so the other truck's engine
          // is a thing on the dirt at that spot (HRTF, ILD, ITD) instead of a centred double
          audio.setPeerPose(gp.x, gp.y, gp.z);
          const dx = gp.x - camera.position.x, dy = gp.y - camera.position.y, dz = gp.z - camera.position.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          peerDist = d;
          att = 1 / (1 + Math.pow(d / PEER_AUDIO_D0, 1.5));
        }
      }
      peerAtten = att;
      audio.setPeer(pa.on ? pa.rpm : 0, pa.throttle, PEER_VOICE_TRIM * att);
      if (pa.runEnded) {
        // the watched run just ended (their clock ran out, or their truck went over): the crowd
        // gets the same end-of-run reaction it would give our own run
        audio.setRun('ended', pa.run, 0, pa.endReason);
      } else {
        // The crowd and the PA react to the SAME telemetry the judges score on: the move log, the
        // clock and how the run ended. One call, reads by reference, allocates nothing.
        audio.setRun(game.phase, game.stats, game.timer, game.rollover.reason);
      }
    }
    // ---- the peer's hits, replayed as our own one-shots -------------------------------------
    // A counter delta on their side is a landing / bottom-out / crushed car / backfire here. In a
    // watch the camera IS on their truck, so full strength; in a race they are scaled by how far
    // away their truck is (and the truck's own one-shot budget still rate-limits the lot).
    if (pa.on) {
      const k = paWatch ? 1 : (0.35 + 0.65 * peerAtten) * (peerAtten > 0.02 ? 1 : 0);
      if (k > 0) {
        if (pa.land > 0) audio.impact(Math.min(1, Math.max(0.2, pa.landS)) * k);
        if (pa.bottomOut > 0) audio.bottomOut(Math.min(1, 0.45 + 0.55 * k));
        if (pa.crush > 0) audio.crush(pa.crush);
        if (pa.backfire > 0) audio.backfire(pa.backfire, pa.rpm);
      }
    }
    if (tAudio > 0) perf.mark('audio', performance.now() - tAudio);

    sanitizeCamera();
    const tRender = performance.now();
    render();
    const renderMs = performance.now() - tRender;
    renderMsLast = renderMs;
    if (perf.sampleGpu) {
      // gl.finish() blocks until the GPU has drained this frame: the only way to split
      // "CPU is late" from "GPU is late" without EXT_disjoint_timer_query. Sampled (not every
      // frame) because the sync point itself costs a pipeline flush.
      try {
        (renderer.getContext() as WebGL2RenderingContext).finish();
        perf.markGpu(performance.now() - tRender);
      } catch { /* ignore */ }
    }
    perf.markPhysics(framePhysicsMs);
    perf.end(dt * 1000, renderMs, steps);
    frameCount++;
  }

  // ---------- viewport tracking: the size pass every layout read goes through ----------
  let vpW = 0, vpH = 0, vpSrc = '', vpPasses = 0;
  let vpRaf = 0;
  let vpTimerIds: number[] = [];
  const VP_RECHECKS_MS = [100, 400];
  /** Recent size decisions (boot / start / rotate) — `__MJ.viewport()` reads this. */
  const vpLog: Array<{ at: number; reason: string; w: number; h: number; src: string; inner: string; aspect: number }> = [];

  /**
   * Size the drawing buffer, the post chain, the dust quads and the camera aspect to the REAL
   * viewport. Idempotent and cheap: it only writes when the measured size actually changed, so
   * firing it on every event (plus a periodic poll in the frame loop) cannot thrash.
   * `renderer.setSize(w, h, false)` keeps the canvas CSS-sized to #app — the element can never be
   * left at a stale pixel size even if the measurement were wrong, only the buffer aspect can,
   * and the delayed re-checks below settle that.
   */
  function syncViewport(reason = 'resize'): { w: number; h: number; src: string } {
    const m = measureViewport();
    vpSrc = m.src;
    vpPasses++;
    refreshWideView();
    if (m.w !== vpW || m.h !== vpH) {
      vpW = m.w; vpH = m.h;
      // VR: the XR layer owns the drawing buffer while a session is presenting (three sized the
      // canvas to the layer's framebuffer in setSession and restores it on 'end'), so a resize
      // event — a headset's own window chrome, a desktop window drag — must not resize it back.
      // The measurement is still recorded, so the flat size is right the moment the session ends.
      if (!(vr && vr.presenting)) renderer.setSize(m.w, m.h, false);
      // composer.setSize pushes the pixel-ratio-scaled size down to every pass (GTAO, bloom,
      // SMAA, the film grade); PostFx.setSize also keeps the AO depth texture at canvas size.
      if (composer && !(vr && vr.presenting)) {
        try {
          if (postFx) postFx.setSize(m.w, m.h, renderer.getPixelRatio());
          else {
            composer.setPixelRatio(renderer.getPixelRatio());
            composer.setSize(m.w, m.h);
          }
        } catch { /* ignore */ }
      }
      // quality owns the pixel ratio and the bloom target scale: re-run its pass so the mip sizes
      // follow the NEW logical size instead of the stale one. (Not in VR: applyScale() would call
      // renderer.setPixelRatio() and undo the layer's framebuffer size — the VR preset pins the
      // page scaler off for exactly this reason, see VR_PRESET in src/xr.ts.)
      if (!(vr && vr.presenting)) { try { quality.resync(); } catch { /* ignore */ } }
      dust.setViewport(m.h, renderer.getPixelRatio());
    }
    const want = m.w / Math.max(1, m.h);
    if (!Number.isFinite(camera.aspect) || Math.abs(camera.aspect - want) > 0.0005) {
      camera.aspect = want;
      camera.updateProjectionMatrix();
    }
    vpLog.push({
      at: Math.round(performance.now()), reason, w: m.w, h: m.h, src: m.src,
      inner: `${window.innerWidth}x${window.innerHeight}`, aspect: +want.toFixed(4),
    });
    if (vpLog.length > 60) vpLog.splice(0, vpLog.length - 60);
    return { w: m.w, h: m.h, src: m.src };
  }

  /**
   * Run the size pass now, on the next frame, and again at +100 ms and +400 ms: iOS Safari
   * settles its viewport metrics late (a rotation or a landscape launch can report the previous
   * orientation for a few hundred ms), so one read is not enough — and re-reading is the whole
   * fix for "start in landscape, the layout is wrong until you rotate to portrait and back".
   */
  function requestViewportSync(reason: string): void {
    syncViewport(reason);
    if (vpRaf) cancelAnimationFrame(vpRaf);
    vpRaf = requestAnimationFrame(() => { vpRaf = 0; syncViewport(`${reason}+raf`); });
    for (const id of vpTimerIds) clearTimeout(id);
    vpTimerIds = VP_RECHECKS_MS.map((ms) => window.setTimeout(() => syncViewport(`${reason}+${ms}ms`), ms) as unknown as number);
  }

  window.addEventListener('resize', () => requestViewportSync('resize'), { passive: true });
  // iOS fires orientationchange and often nothing else; screen.orientation.change covers the
  // standalone PWA, visualViewport.resize the Safari toolbar collapsing.
  window.addEventListener('orientationchange', () => requestViewportSync('orientationchange'), { passive: true });
  window.addEventListener('pageshow', () => requestViewportSync('pageshow'), { passive: true });
  window.addEventListener('load', () => requestViewportSync('load'), { passive: true });
  if (typeof window.visualViewport === 'object' && window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => requestViewportSync('visualViewport'), { passive: true });
  }
  try { (screen as any)?.orientation?.addEventListener?.('change', () => requestViewportSync('screen.orientation')); } catch { /* ignore */ }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) requestViewportSync('visible'); });
  // The boot pass: whatever was read while the splash was up is re-checked against the layout
  // that exists now that the page is interactive.
  requestViewportSync('boot');

  let vpPollAt = 0;
  /**
   * Cheap periodic re-measure (every ~0.5 s) from the frame loop. iOS can change the viewport
   * with NO JS event — a rotation that was animating while the tab was busy, the Safari toolbar
   * collapsing, a delayed layout after a landscape launch — and the player must never have to
   * rotate to portrait and back to get a correct layout.
   */
  function pollViewport(now: number): void {
    if (now - vpPollAt < 500) return;
    vpPollAt = now;
    const m = measureViewport();
    if (m.w !== vpW || m.h !== vpH) requestViewportSync('poll');
  }

  // ---------- track picker / debug handles ----------
  // The picker is a self-contained overlay (src/trackPicker.ts): it lists assets/tracks/index.json,
  // stores the choice under localStorage `mj-track-id` and reloads onto that track.
  TRACKS_HANDLE.active = track?.id ?? selectedTrackId();
  (window as any).__TRACKS = TRACKS_HANDLE;
  try { initTrackPicker(); } catch (e) { console.warn('[tracks] picker did not initialise', e); }

  // =============================================================================================
  // CAREER MODE — the three hooks src/careerUi.ts drives (`createCareerUi(hooks)`)
  // =============================================================================================
  // The engine (src/career.ts) is committed and DOM-free; the screens (src/careerUi.ts) are the
  // other agent's. THIS is the wiring between them and the real game: every competition is a real
  // run the player drives (a 60 s 2-Wheel Skills run, the judged 2:00 freestyle, or one heat of
  // the two-lane race against the opponent the engine drew), and what it measures goes straight
  // back to the career engine through the result the UI submits.
  //
  //   runCompetition(kind, ctx)  one real run, resolved when the flag drops, with `score` (/30) or
  //                              `won` + `timeMs`, the `damage` list of what FAILED during it, and
  //                              `dnf` when there is no score to report.
  //   loadTrack(trackId, name)   the level the event OPENS on (its first competition is 2-Wheel
  //                              Skills): one reload, resumed automatically.
  //   onClose()                  the overlay closed: the normal menu, career lock off, fresh truck.
  //
  // ---------------------------------------------------------------------------------------------
  // CAREER RESUME — how a track switch survives a reload
  // ---------------------------------------------------------------------------------------------
  // The arena, its colliders, its wrecks and its paint are built ONCE at boot (src/tracks.ts
  // selectTrack() writes localStorage['mj-track-id'] and reloads), so a career COMPETITION that is
  // not on the level this page was built on costs exactly one reload — and it must come back:
  //
  //   1. `runCompetition(kind)` resolves the level for THIS competition in `careerCompLevel()`
  //      (racing → the venue's racing level, freestyle → its freestyle level, 2-Wheel Skills → its
  //      skills level or its freestyle level when it has none). When it differs from
  //      `loadedTrackId()`, `careerSwitchTrack()` writes sessionStorage['mj-career-resume'] — with
  //      the competition in it — and calls selectTrack() → the page reloads. The promise it
  //      returned never settles: it dies with the page.
  //   2. The reloaded page reads that note ONCE, at boot (clearing it), and after the splash is
  //      down it creates the overlay — `createCareerUi(careerHooks)` — and calls `.open()` on it.
  //      The career save (localStorage['mj-career-v1']) carries the whole event AND the open
  //      competition, so the overlay lands back on the running event's board with every score
  //      already in it and that competition marked NEXT (the CTA reads `START DAY n · <kind>`).
  //      Nothing is re-run and no competition is repeated; the note's own kind/day travel with the
  //      `mj-career-resume` event so the board can say why the screen came back.
  //   3. The level is re-decided for EVERY competition: a 3-day event changes level up to 8 times
  //      (skills → racing → freestyle each day). Two competitions that resolve to the SAME level
  //      cost nothing — `careerCompLevel()` reports `switched: false` and the run starts on the
  //      level already loaded. That is what keeps the four WMT cities, whose skills has no level
  //      of its own, at 6 switches: day N's freestyle and day N+1's skills are the same arena.
  //   4. Anything else listening can use the `mj-career-resume` window event (detail = the note),
  //      and `__CAREER_HOOKS.resumeNote()` reports the note until it is consumed.

  /** sessionStorage: this reload was a career track switch, so the career overlay must re-open. */
  const CAREER_RESUME_KEY = 'mj-career-resume';
  interface CareerResumeNote {
    trackId: string; name: string; at: number;
    /** The competition the switch was FOR (the board's NEXT), when there was one. */
    kind?: string; day?: number; compIndex?: number; comp?: number; venueId?: string;
  }
  function writeCareerResume(note: CareerResumeNote): void {
    try { sessionStorage.setItem(CAREER_RESUME_KEY, JSON.stringify(note)); } catch { /* private mode */ }
  }
  function clearCareerResume(): void {
    try { sessionStorage.removeItem(CAREER_RESUME_KEY); } catch { /* ignore */ }
  }
  function readCareerResume(): CareerResumeNote | null {
    try {
      const raw = sessionStorage.getItem(CAREER_RESUME_KEY);
      if (!raw) return null;
      const n = JSON.parse(raw) as CareerResumeNote;
      return n && typeof n.trackId === 'string' && n.trackId ? n : null;
    } catch { return null; }
  }
  /** The note the boot BEFORE this one left behind (a career track switch), read once. */
  let careerResume: CareerResumeNote | null = readCareerResume();
  if (careerResume) clearCareerResume();
  // A career track switch owns this boot: the venue picker's RACE arm must never fire on it (and
  // a career event that is still in the save is not the menu's race to arm either). The picker
  // writes `mj-race-arm` before its own reload; the flag is consumed here, once.
  careerOwnsBoot = !!careerResume || careerMidEvent() || careerSaveMidEvent();
  raceArmCareerKnown = true;
  tryApplyRaceArm();

  // ---- WHO OWNS THIS BOOT: the player's rule is "stay in career mode until you exit it" ---------
  // Finishing an event must leave the player IN career mode: the overlay stays up (or re-opens),
  // the career lock stays on, and the single-player menu is never the screen until he closes it
  // himself (CLOSE / BACK / Escape). Two boots belong to the career:
  //
  //   1. a track switch (`mj-career-resume`): the event's venue is another level, so the page
  //      reloaded and the overlay must re-open on the running event;
  //   2. an event STILL IN THE SAVE with no note — a plain reload, an iOS tab restore, the tab
  //      being killed mid-event. There is no note then, and the shipped build left the player on
  //      the plain multiplayer/single-player menu with his event half-run: the boot's own
  //      `ui.showMenu(true)` put the mode menu on screen and the career lock was OFF (it only
  //      knows about a run in flight or an open overlay), so a tap on START opened the garage and
  //      started a single-player run on top of the career event — out of career mode, with a
  //      career event in the save and no way back except finding the CAREER tile.
  //
  // So for either boot the menu is put AWAY before it is ever painted (measured: the menu was on
  // screen for 123 ms in dev between `body.ready` and the overlay opening, seconds on a phone),
  // and the career lock is held (`careerBootHold`) until the overlay has had its chance to open.
  // His own exit is remembered for the tab, so an explicit CLOSE is not undone by the next reload.
  const CAREER_CLOSED_KEY = 'mj-career-closed-v1';
  /** Did the player close the career overlay himself in this tab? (written by src/careerUi.ts) */
  function careerClosedByPlayer(): boolean {
    try { return sessionStorage.getItem(CAREER_CLOSED_KEY) === '1'; } catch { return false; }
  }
  /** Is a career EVENT in the save right now? Storage-only: nothing has loaded the engine yet. */
  function careerSaveMidEvent(): boolean {
    try {
      const raw = localStorage.getItem(career.SAVE_KEY);
      if (!raw) return false;
      const s = JSON.parse(raw) as { v?: number; event?: unknown };
      return !!s && s.v === 1 && !!s.event;
    } catch { return false; }
  }
  /**
   * This boot belongs to the career ONLY when it is a track switch (`mj-career-resume`: the event's
   * venue is another level, so the page reloaded mid-event and the overlay must come straight back
   * on the running competition).
   *
   * IT USED TO ALSO RE-OPEN ON AN EVENT IN THE SAVE (careerSaveMidEvent), which meant every plain
   * reload - opening the app, refreshing the tab, an iOS tab restore - dropped the player straight
   * onto the CAREER page. The user: "When I reload the first thing that hits me is the career page
   * but I don't want that. I want it to be just the main menu." So a plain boot is the main menu
   * now; the CAREER tile is one tap away and resumes the event in the save exactly as before.
   */
  let careerBootOpen = !!careerResume;
  /** The menu is down and the career lock is on until the overlay has had its chance to open. */
  let careerBootHold = careerBootOpen;
  /** True while this boot itself has put the menu away (so it can be put back on a failure). */
  let careerBootMenuDown = false;
  if (careerBootOpen) {
    careerBootMenuDown = true;
    try { ui.showMenu(false); } catch { /* the overlay still opens */ }
    console.info(`[career] this boot belongs to the career (${careerResume ? `track switch to ${careerResume.trackId}` : 'event in the save'}) — the menu stays down until CLOSE`);
  }

  // ---- which level a career COMPETITION runs on -------------------------------------------------

  /** The track id this page was actually built on. */
  const loadedTrackId = (): string => (track?.id ?? trackId);
  /** The tracks-index row for an id (null when this build has no such level). */
  const trackRow = (id: string): TrackIndexRow | null => trackRows.find((r) => r.id === id) ?? null;
  /** True when the level has an AUTHORED racing.json — RACE is gated on it (the RACE pill too). */
  const trackCanRace = (id: string): boolean => !!trackRow(id)?.racing;

  type CareerKind = 'skills' | 'racing' | 'freestyle';

  /** A competition kind, defaulting to the running event's NEXT competition (headless checks). */
  function careerKind(k?: string): CareerKind {
    if (k === 'racing' || k === 'freestyle' || k === 'skills') return k;
    try {
      const next = String(career.progress().compKind || '');
      if (next === 'racing' || next === 'freestyle' || next === 'skills') return next;
    } catch { /* no career loaded */ }
    return 'skills';
  }

  /**
   * What the ENGINE says a competition runs on: `trackFor(kind)` for the running event — the
   * venue's own id per kind, where `skills` ALREADY falls back to the freestyle level for a venue
   * that has no skills level (`setTrackIndex()` clears `skillsTrackId` when that level is not in
   * index.json, so the fallback comes from the DATA and not from an assumption here). `requested`
   * (the ctx's trackId — the same engine id) is only the fallback when there is no event to ask.
   */
  function careerEngineTrackFor(kind: CareerKind, requested: string | null): string {
    try {
      const t = career.trackFor(kind);
      if (t) return String(t);
    } catch { /* no event in progress — the UI's own trackId is all there is */ }
    return String(requested || '').trim();
  }

  /**
   * A level that can actually RACE — used ONLY when the venue's racing id carries no authored
   * racing.json (RACE refuses to start without one). The level already loaded wins when it can
   * race (never a reload for nothing), then the venue's own ids, then any racing level on disk.
   * When there is none anywhere the requested level is returned and the race hook reports `dnf`
   * with the reason — a career is never dropped onto a 404 or onto a course that does not exist.
   */
  function careerRaceFallback(want: string, cur: string): { id: string; note: string } {
    const why = `${want} has no racing course`;
    const cands: string[] = [want];
    for (const k of ['racing', 'freestyle', 'skills'] as const) {
      try { const t = career.trackFor(k); if (t && !cands.includes(t)) cands.push(t); } catch { /* no event */ }
    }
    if (cur && !cands.includes(cur)) cands.push(cur);
    for (const c of cands.slice()) {
      if (c.endsWith('-freestyle')) {
        const twin = `${c.slice(0, -'-freestyle'.length)}-racing`;
        if (!cands.includes(twin)) cands.push(twin);
      }
    }
    if (cur && cur !== want && trackCanRace(cur)) return { id: cur, note: `racing needs an authored course — ${why}, staying on ${cur}` };
    for (const c of cands) if (c !== want && trackCanRace(c)) return { id: c, note: `racing needs an authored course — ${why} → ${c}` };
    const any = trackRows.find((r) => r.racing);
    if (any) return { id: any.id, note: `racing needs an authored course — ${why} → ${any.id}` };
    return { id: want, note: `no racing course on any level — the round will be lost on ${want}` };
  }

  /**
   * WHICH TRACK ONE COMPETITION RUNS ON — the level follows the COMPETITION, not the event:
   *   racing           → the venue's RACING level
   *   freestyle        → the venue's FREESTYLE level
   *   2-Wheel Skills   → the venue's SKILLS level, or its FREESTYLE level when it has none
   * (Sunrise 2026 and the World Finals carry a skills level; the four WMT cities do not, and the
   * engine hands back their freestyle id for `skills` — the fallback is read from the index data.)
   *
   * Never a level that is not in the tracks index: an id with no row leaves the page where it is
   * and says so — a reload onto a 404 would take the career with it. `switched` is true only when
   * the resolved level is NOT the one this page was built on, so two competitions that share a
   * level (skills and freestyle on a venue with no skills level — day N's freestyle and day N+1's
   * skills) cost NO reload at all.
   */
  function careerCompLevel(kind: CareerKind, requested: string | null): { kind: CareerKind; id: string; switched: boolean; note: string } {
    const cur = loadedTrackId();
    let want = careerEngineTrackFor(kind, requested);
    let note = '';
    if (!want) {
      want = cur;
      note = `no ${kind} level for this venue — staying on ${cur}`;
    } else if (want !== cur && !trackRow(want)) {
      note = `no level '${want}' on disk — staying on ${cur}`;
      want = cur;
    }
    if (kind === 'racing' && !trackCanRace(want)) {
      const alt = careerRaceFallback(want, cur);
      want = alt.id;
      if (alt.note) note = alt.note;
    }
    return { kind, id: want, switched: want !== cur, note };
  }

  /** Where the career is in the event: stamped into the resume note so the board lands on it. */
  function careerCompStamp(): { day?: number; compIndex?: number; comp?: number; venueId?: string } {
    try {
      const p: any = career.progress();
      const ev: any = career.eventView();
      return { day: p.day, compIndex: p.compIndex, comp: p.comp, venueId: String(ev?.venueId || '') };
    } catch { return {}; }
  }

  /** Switch level for ONE competition: remember WHICH competition it was for, then reload onto it. */
  function careerSwitchTrack(
    want: { id: string; note?: string }, trackName?: string, kind?: string,
    comp?: { day?: number; compIndex?: number; comp?: number; venueId?: string },
  ): void {
    writeCareerResume({
      trackId: want.id, name: String(trackName || want.id), at: Date.now(), kind,
      day: comp?.day, compIndex: comp?.compIndex, comp: comp?.comp, venueId: comp?.venueId,
    });
    console.info(`[career] track switch ${loadedTrackId()} → ${want.id}`
      + `${kind ? ` for ${kind}` : ''}${want.note ? ` (${want.note})` : ''} — reloading; the career overlay re-opens itself`);
    selectTrack(want.id);          // localStorage['mj-track-id'] + location.reload()
  }

  // ---- the damage rule: career damage is FORCED (`careerDamageForced`) -------------------------

  /**
   * The career's mechanical damage is always on: the run is driven with the damage model ENABLED
   * even when the player switched it off in SETTINGS, and the switch is put back exactly as it was
   * when the run ends. `saveDamageEnabled()` is deliberately never called here — the player's own
   * setting on disk is untouched, only the live model is overridden for the run.
   */
  let careerDamagePrev: boolean | null = null;
  function forceCareerDamage(on: boolean): boolean {
    if (on) {
      if (careerDamagePrev === null) careerDamagePrev = damageModel.enabled;
      if (!damageModel.enabled) damageModel.setEnabled(true);
    } else if (careerDamagePrev !== null) {
      const prev = careerDamagePrev;
      careerDamagePrev = null;
      if (damageModel.enabled !== prev) damageModel.setEnabled(prev);
    }
    return damageModel.enabled;
  }

  // ---- the run in flight -----------------------------------------------------------------------

  interface CareerRunResult {
    score?: number | null; won?: boolean; timeMs?: number;
    damage?: string[]; dnf?: boolean; note?: string;
  }
  interface CareerRunCtx {
    day?: number; round?: number; trackId?: string; trackName?: string; playerPos?: number; field?: number;
  }
  interface CareerPending {
    kind: 'skills' | 'freestyle' | 'racing';
    resolve: (r: CareerRunResult) => void;
    /** The damage bitmask when the run started: only what FAILS after it is reported. */
    damageBase: number;
    done: boolean;
  }
  // (`careerPending` itself is declared at the top of main() with the other two hook points,
  //  because `game.onChange` reads it at the run end — see the note there.)
  /** The overlay's api (`{ open, close, isOpen, refresh }`) once src/careerUi.ts has been created. */
  let careerUiApi: any = null;

  /** Force the hero truck to whatever the career says he is driving (blank shell -> team truck). */
  function careerForceTruck(): void {
    let id: string | null = null;
    try { id = String(career.playerView().truckId || '') || null; } catch { /* no career loaded */ }
    setSelectedTruckOverride(id);
    // the override notifies through the same listener path a garage pick takes, so the onTruckChange
    // handler above has already re-laid it; asking again here is a no-op when it agrees and covers
    // the case where the override did not change the resolved id (docs/ENGINE-LAYOUT-STALE.md).
    applyEngineLayout('career override');
  }

  /** The career's name for the player — his TEAM NAME — on the scorecard and the race HUD. */
  function careerDriverName(): string {
    try {
      const pv: any = career.playerView();
      const n = String(pv?.teamName || '').trim();
      if (n) return n.slice(0, 14).toUpperCase();
    } catch { /* no career loaded */ }
    return 'YOU';
  }

  /** What FAILED during this competition: the mask diff, by name (the shape reportDamage wants). */
  function careerRunDamage(base: number): string[] {
    try { return failedSubsystems(damageModel.failed() & ~base); } catch { return []; }
  }

  /**
   * Close the career run in flight: put the game back in a neutral state — a fresh truck on the
   * start line, the damage model zeroed for the next competition, the player's own damage setting
   * restored, the menu shut, the career flag off — and hand the result to the waiting hook.
   */
  function settleCareerRun(r: CareerRunResult): void {
    const p = careerPending;
    if (!p || p.done) return;
    p.done = true;
    careerPending = null;
    try { game.careerMode = false; } catch { /* ignore */ }
    try { game.raceMode = false; } catch { /* ignore */ }
    try { if (game.skillsMode) game.leaveSkills(); } catch { /* ignore */ }
    if (game.phase !== 'menu') game.phase = 'menu';
    forceCareerDamage(false);        // the SETTINGS switch goes back to what the player had
    resetTruck();                    // start line + a fresh truck (damage zeroed, 4-link straight)
    ui.hideScorecard();              // the local card's NEXT / MENU buttons are a door out of career
    ui.showMenu(false);              // the career overlay is the screen, never the menu
    p.resolve(r);
  }

  /**
   * A career skills / freestyle run reached the flag: score it from the judgement the Game just
   * produced. `qualified` is the game's own rule (30 s minimum for freestyle, 30 s for skills) —
   * an unqualified run is NO SCORE (`score: null` → the career scores it last), and a skills run
   * that rolled over keeps whatever it accrued above the minimum.
   */
  function careerRunFromJudgement(): boolean {
    const p = careerPending;
    const res = game.lastResult;
    if (!p || p.done || p.kind === 'racing' || !res) return false;
    const j: any = res.judgement || null;
    const total = j ? Number(j.total) : NaN;
    const scored = !!j && j.qualified === true && Number.isFinite(total);
    const score = scored ? Math.round(total * 10) / 10 : null;
    if (p.kind === 'freestyle' && score != null) {
      try { noteVenueBest(loadedTrackId(), score); } catch { /* the best is a courtesy, not the score */ }
    }
    settleCareerRun({
      score,
      damage: careerRunDamage(p.damageBase),
      // a skills / freestyle competition is never a "did not finish": a no-score run is `score:
      // null`, which the career engine scores as last place behind every scored truck
      dnf: false,
      note: scored ? '' : String((j && j.noScore) || res.detail || 'no score'),
    });
    return true;
  }
  careerOnRunEnd = () => careerRunFromJudgement();

  /** CAREER 'racing': ONE heat of the two-lane race against the opponent the engine drew. */
  async function careerStartRaceHeat(ctx: CareerRunCtx, p: CareerPending): Promise<void> {
    if (!trackCanRace(loadedTrackId())) {
      settleCareerRun({
        won: false, dnf: true, damage: [], note: 'no racing course on this track — the round is lost',
      });
      return;
    }
    let opp: any = null;
    let roundName = '';
    try {
      const b = career.bracket();
      opp = b?.opponent ?? null;
      roundName = String(b?.roundName || '');
    } catch { /* no bracket (the caller may be driving the hooks directly) */ }
    // the heat's result arrives here, once (Race.endHeat), before the heat is torn down
    race.onCareerFinish = (r) => {
      const cur = careerPending;
      if (!cur || cur.kind !== 'racing' || cur.done) return;
      const damage = careerRunDamage(cur.damageBase);
      race.stopCareerHeat();          // race mode off WITHOUT the menu coming up behind the career
      settleCareerRun({
        won: r.won,
        timeMs: r.timeMs != null ? Math.round(r.timeMs * 1000) : undefined,
        damage,
        dnf: r.dnf,                    // no time = a lost round (the career scores it last)
        note: r.dnf ? 'no time — did not finish the heat' : '',
      });
    };
    ui.showMenu(false);
    ui.hideScorecard();
    requestViewportSync('career-race');
    const res = await race.startCareerHeat({
      truckId: opp?.truckId ?? null,
      name: opp?.truckName || opp?.driver || 'Opponent',
      driver: opp?.driver || '',
      rating: Number(opp?.rating ?? 0.5),
      label: roundName || `ROUND ${Math.max(1, Number(ctx?.round) || 1)}`,
      driverName: careerDriverName(),
    });
    if (!res.ok) {
      race.onCareerFinish = null;
      settleCareerRun({
        won: false, dnf: true, damage: [], note: res.error || 'the race could not start',
      });
    }
    void p;
  }

  /**
   * `runCompetition(kind, ctx)` — ONE real competition. Nothing here is scripted or simulated: the
   * player drives the run, and the hook resolves when the flag drops.
   *
   *   'skills'     60 s 2-Wheel Skills (game.startSkills) → score is the skills judges' /30
   *   'freestyle'  the judged 2:00 freestyle (game.beginEvent) → score is the 3-judge /30
   *   'racing'     one heat of the two-lane race against ctx.round's opponent → won + timeMs
   *
   * `damage` is the list of subsystems that FAILED during this competition (a mask diff against
   * the moment it started) and is handed to the UI, which reports it to `career.reportDamage()`.
   */
  function careerRunCompetition(kind: 'skills' | 'freestyle' | 'racing', ctx: CareerRunCtx = {}): Promise<CareerRunResult> {
    // only the three competitions exist: anything else is refused here rather than silently run
    // as one of them (the career engine would survive it, the player would not)
    if (kind !== 'skills' && kind !== 'freestyle' && kind !== 'racing') {
      console.warn(`[career] unknown competition kind '${String(kind)}'`);
      return Promise.resolve({ score: null, dnf: true, note: `unknown competition '${String(kind)}'` });
    }
    // one competition at a time: a second call supersedes a stale one rather than hanging it
    if (careerPending) {
      const stale = careerPending;
      stale.done = true;
      careerPending = null;
      try { race.onCareerFinish = null; if (stale.kind === 'racing') race.stopCareerHeat(); } catch { /* ignore */ }
      stale.resolve({ score: null, dnf: true, note: 'superseded by the next competition' });
    }
    // THE TRACK FOR THIS COMPETITION: the level follows the competition kind — racing → the
    // venue's racing level, freestyle → its freestyle level, 2-Wheel Skills → its skills level (or
    // its freestyle level when the venue has none). If this page is built on another level the
    // switch is a reload and this promise dies with the page (see CAREER RESUME); the note carries
    // the competition so the board comes back on it.
    const want = careerCompLevel(kind, ctx?.trackId ?? null);
    if (want.switched) {
      careerSwitchTrack(want, ctx?.trackName, kind, careerCompStamp());
      return new Promise<CareerRunResult>(() => { /* the page is going away */ });
    }
    if (want.note) console.info(`[career] ${kind}: ${want.note}`);
    return new Promise<CareerRunResult>((resolve) => {
      const k: 'skills' | 'freestyle' | 'racing' = kind === 'racing' ? 'racing' : kind === 'freestyle' ? 'freestyle' : 'skills';
      // the career's own rule: mechanical damage is ON for the run (restored when it ends)
      forceCareerDamage(true);
      // and the truck is the career's truck — the blank shell until a team signs him
      careerForceTruck();
      // sound, exactly like the menu's own beginRun(): the graph is started/resumed so the player
      // hears the truck in his competition (a probe that never made a gesture still gets no sound —
      // the context stays locked, and the mute flag is honoured)
      try { audio.start(); audio.resume(); } catch { /* audio is optional */ }
      const pending: CareerPending = {
        kind: k, resolve, damageBase: damageModel.failed(), done: false,
      };
      careerPending = pending;
      ui.hideScorecard();
      if (k === 'racing') { void careerStartRaceHeat(ctx ?? {}, pending); return; }
      // skills / freestyle: the SAME Game machine the menu uses, with the menu and the scorecard
      // out of the way. The 3-2-1 countdown runs for real and the clock is the player's.
      ui.showMenu(false);
      requestViewportSync(k === 'skills' ? 'career-skills' : 'career-freestyle');
      resetTruck();
      const name = careerDriverName();
      game.careerMode = true;          // the career engine owns this score, not the local table
      if (k === 'skills') game.startSkills(name, false);
      else game.beginEvent([name], false);
    });
  }

  /**
   * `loadTrack(trackId, trackName)` — the level an event OPENS on: its first competition is
   * 2-Wheel Skills, so what the overlay primes is the venue's SKILLS level (its freestyle level
   * when it has none). Same rule as every other competition: nothing to do when the page is
   * already on that level, and no switch to a level that is not on disk (say so and stay).
   * Synchronous when no switch is needed.
   */
  function careerLoadTrack(trackId: string, trackName: string): Promise<void> | void {
    const want = careerCompLevel('skills', trackId);
    if (!want.switched) {
      if (want.note) console.info(`[career] loadTrack: ${want.note}`);
      return;
    }
    careerSwitchTrack(want, trackName, 'skills', careerCompStamp());
    return new Promise<void>(() => { /* the reload is the load */ });
  }

  /**
   * `onOpen()` — the career overlay just took the screen: the single-player menu goes DOWN. The
   * menu behind the career overlay is a door out of career mode (its START / mode tiles are one
   * tap from a single-player run) and it shows faintly through the overlay's near-opaque
   * backdrop. `onClose()` is what puts it back — the player's own exit and nothing else.
   */
  function careerOnOpen(): void {
    try { ui.showMenu(false); } catch { /* the overlay is the screen either way */ }
    careerForceTruck();                 // the hero wears the career's truck (blank shell -> team truck)
    requestViewportSync('career-open');
  }

  /**
   * `onClose()` — the overlay closed (CLOSE / BACK / Escape: THE PLAYER'S OWN EXIT, and the only
   * way out of career mode). Hand the game back to the normal menu: a competition that somehow
   * outlived the overlay is settled as a DNS so no hook is left hanging, the damage override is
   * released, the truck goes back on the start line, and the boot flags are dropped so a resume
   * note left in the tab can never re-open a career the player just closed.
   */
  function careerOnClose(): void {
    const p = careerPending;
    if (p && !p.done) {
      p.done = true;
      careerPending = null;
      try { race.onCareerFinish = null; if (p.kind === 'racing') race.stopCareerHeat(); } catch { /* ignore */ }
      p.resolve({ score: null, dnf: true, note: 'the career screen was closed' });
    }
    careerResume = null;
    careerBootOpen = false;
    careerBootHold = false;
    careerBootMenuDown = false;
    forceCareerDamage(false);
    setSelectedTruckOverride(null);      // hand the hero back to the garage pick
    try { game.careerMode = false; game.raceMode = false; if (game.skillsMode) game.leaveSkills(); } catch { /* ignore */ }
    game.phase = 'menu';
    resetTruck();
    ui.showMenu(true);
    requestViewportSync('career-close');
  }

  const careerHooks = {
    runCompetition: careerRunCompetition,
    loadTrack: careerLoadTrack,
    onOpen: careerOnOpen,
    onClose: careerOnClose,
  };
  (window as any).__CAREER_HOOKS = {
    ...careerHooks,
    /** The note the previous boot left (a track switch in flight), until it is consumed. */
    resumeNote: () => careerResume,
    /** The level decision for ONE competition kind WITHOUT switching (headless checks). The kind
     *  defaults to the running event's next competition; `id` is the requested track id. */
    compTrack: (kind?: string, id?: string | null) => careerCompLevel(careerKind(kind), id ?? null),
    /** The same decision for a requested track id (the pre-per-competition name, kept for probes). */
    eventTrack: (id: string | null, kind?: string) => careerCompLevel(careerKind(kind), id),
    loadedTrackId: () => loadedTrackId(),
    trackCanRace: (id: string) => trackCanRace(id),
    /** What `career.setTrackIndex()` bound at boot ({ bound, unbound } venue ids), or null. */
    trackBinding: () => careerTrackBinding,
    /** The index rows the page loaded (id / name / racing). */
    trackRows: () => trackRows.map((r) => ({ id: r.id, name: r.name, racing: !!r.racing })),
    /** The competition in flight (its kind and the damage mask it started from), or null. */
    pending: () => (careerPending ? { kind: careerPending.kind, damageBase: careerPending.damageBase } : null),
    /**
     * WHO OWNS THIS BOOT — for the "stay in career mode" checks: did this boot belong to the
     * career, is the career lock still held over the boot, did this boot put the menu away, and
     * did the player himself close the overlay in this tab?
     */
    boot: () => ({
      ownsBoot: careerBootOpen, hold: careerBootHold, menuDown: careerBootMenuDown,
      closedByPlayer: careerClosedByPlayer(), midEventSave: careerSaveMidEvent(),
      resumeNote: careerResume, menuBlock: (() => { try { return careerMenuBlock(); } catch { return ''; } })(),
    }),
    /** The damage override exactly as a career run applies it (for the SETTINGS A/B). */
    forceDamage: (on: boolean) => forceCareerDamage(!!on),
    damageOverride: () => ({ forced: careerDamagePrev, enabled: damageModel.enabled }),
    /** The failed-subsystem names for a mask (default: the live mask) — what a run reports. */
    failedNames: (mask?: number) => failedSubsystems(mask === undefined ? damageModel.failed() : mask),
    /** The career overlay's api (`{ open, close, isOpen, refresh }`), once it exists. */
    ui: () => careerUiApi,
    /** Re-open the career overlay now (the same path the reload-resume takes). */
    open: () => { try { careerUiApi?.open?.(); return true; } catch { return false; } },
    close: () => { try { careerUiApi?.close?.(); return true; } catch { return false; } },
  };
  // (`__MJ.career` is the same hook object, wired into the __MJ literal below — it has to be, the
  //  literal replaces the whole handle.)

  // ---- the career overlay itself (src/careerUi.ts) ---------------------------------------------
  // Loaded the same optional way as the garage / tuning panel (import.meta.glob in loadSibling),
  // so a build without src/careerUi.ts still boots and plays single-player. When this boot belongs
  // to the career (CAREER RESUME / WHO OWNS THIS BOOT above) the overlay is created and OPENED
  // again, and the single-player menu stays down — the player is never dropped on the mode menu
  // with an event half-run.
  /** Open the career overlay for a boot that belongs to the career. True when it opened. */
  function resumeCareerAtBoot(why: string): boolean {
    if (!careerBootOpen) return false;
    const note = careerResume;
    let ok = false;
    try {
      if (careerUiApi && typeof careerUiApi.open === 'function') { careerUiApi.open(); ok = true; }
    } catch (e) { console.warn('[career] could not re-open the career overlay', e); }
    if (ok) {
      careerResume = null;
      try { ui.showMenu(false); } catch { /* the overlay is the screen */ }
    }
    // anything else listening (the overlay keeps its own state; this is the belt to the braces)
    try { window.dispatchEvent(new CustomEvent('mj-career-resume', { detail: { ...(note || { trackId: '', name: '', at: Date.now() }), why } })); } catch { /* ignore */ }
    if (note) {
      console.info(`[career] resumed after the ${note.trackId} track switch`
        + `${note.kind ? ` for ${note.kind}${Number.isFinite(Number(note.day)) && Number(note.day) > 0 ? ` day ${note.day}` : ''}` : ''}`
        + ` (${why}, overlay ${ok ? 'open' : 'NOT opened'})`);
    } else {
      console.info(`[career] the running event was still in the save (${why}, overlay ${ok ? 'open' : 'NOT opened'})`);
    }
    return ok;
  }
  /**
   * The overlay has had its chance: let the career lock go, and put the menu back if this boot had
   * put it away and no overlay came up (a build without src/careerUi.ts, a module that threw) —
   * the player is never left on a blank screen, and a missing overlay never locks the menu.
   */
  function careerBootRelease(why: string): void {
    careerBootHold = false;
    if (!careerBootMenuDown || careerUiOpen()) return;
    careerBootMenuDown = false;
    try { ui.showMenu(true); } catch { /* the menu is the fallback, never a dead screen */ }
    console.warn(`[career] no career overlay (${why}) — the menu is back`);
  }
  async function wireCareerUi(): Promise<void> {
    const mod = await loadSibling('careerUi');
    const create = mod?.createCareerUi;
    if (typeof create !== 'function') {
      if (careerBootOpen) console.warn('[career] src/careerUi.ts is not in this build — the running event stays in the save');
      careerBootRelease('careerUi is not in this build');
      return;
    }
    try { careerUiApi = create(careerHooks) ?? null; } catch (e) {
      console.warn('[career] the career overlay did not initialise', e);
      careerBootRelease('the overlay threw on init');
      return;
    }
    if (careerBootOpen) resumeCareerAtBoot('reload');
    careerBootRelease('overlay wired');
  }

  /** Is the career overlay on screen? (src/careerUi.ts owns `window.__CAREER_UI`.) */
  function careerUiOpen(): boolean {
    try { return (window as any).__CAREER_UI?.isOpen?.() === true; } catch { return false; }
  }
  // THE CAREER LOCK: while a career competition owns the game the menu cannot start a run —
  // no practice, no fresh event, no re-run of a competition that is already in the books. It also
  // holds while a career boot is still opening its overlay (`careerBootHold`): the window between
  // the page coming up and the career screen painting is exactly when a tap on START used to slip
  // through and start a single-player run on top of a career event.
  careerMenuBlock = () => {
    if (careerPending) return 'a career competition is on the screen — finish it first';
    if (careerUiOpen()) return 'CAREER is open — close it to play single-player';
    if (careerBootHold) return 'the career is opening — one moment';
    return '';
  };
  /**
   * Does the career own the screen right now? A refused menu START raises the menu as its
   * feedback (the player pressed a button on it), but when the CAREER is the screen that menu
   * must stay down — `ui.showMenu(true)` behind the overlay is still the single-player menu
   * painted under a career screen (and it is what a later close would uncover).
   */
  function careerOwnsScreen(): boolean {
    return !!careerPending || careerUiOpen() || careerBootHold;
  }

  // ===========================================================================
  // PAUSE  —  the run freezes; the pause button opens a screen that reaches
  // every setting the game ships (src/pauseUi.ts owns that screen).
  // ===========================================================================
  //
  // WHAT A PAUSE STOPS (the paused branch at the top of stepFrame, and this state):
  //   · the fixed-step loop: no `stepPhysics` at all, so no Jolt step, no input sampling, no
  //     driver assist, no `afterStep` — which is where the game clock (`game.tick`), the run
  //     timer, the 60 s skills cap, the judges' move log, the damage model, the crush wrecks,
  //     the ruts and the race's own `postStep` / AI truck all live;
  //   · the accumulator: emptied on the way in AND out, and the frame's own delta is discarded
  //     while paused, so a pause of any length adds exactly 0 s of sim — and `lastNow` is
  //     refreshed on every paused frame, so the wall clock spent paused can never come back as a
  //     catch-up burst when the run resumes;
  //   · the sim-rate governor (`simBudget.frame`), the quality ladder (`quality.update`), the
  //     camera, the dust, the fireworks, the wheel guard and the shadow pass (the depth map is
  //     kept: nothing that casts a shadow moved);
  //   · the audio: `suspendForHide('pause')` fades the master to 0 and suspends the AudioContext
  //     (the same pair the page-lifecycle uses, so the engine, the tyres and the crowd all stop
  //     dead and the mute flag is never touched); the visibility/resume handlers are gated on
  //     `paused` so a tab switch while paused can never bring the sound back early.
  // WHAT IT DOES NOT DO: touch the truck's body, the camera pose, the saved data or the run's
  // score. RESUME continues from the same body position, velocity, gear and rpm — nothing is
  // re-derived or re-seeded.
  //
  // A live MULTIPLAYER match is the one thing that cannot pause (there is no protocol message to
  // freeze the peer, and the net clocks would drift): `canPause()` is false and the button hides.
  let paused = false;
  /** performance.now() when the current pause began; `pausedFor` is every pause so far (ms). */
  let pausedAt = 0;
  let pausedFor = 0;
  /** Frames painted while frozen (the paused branch of stepFrame) — the probe reads this. */
  let pausedFrames = 0;
  /** The quality preset the paused frames last saw: a preset change redraws the depth map once. */
  let pausedPreset = '';
  /** The last answer painted onto the chrome, so the 10 Hz check writes nothing when it matches. */
  let pauseChromeRun = false;
  let pauseChromePaused = false;
  let pauseUi: PauseApi | null = null;

  /** True while a MULTIPLAYER match is actually being played (not a lobby, not a pairing). */
  function netMatchLive(): boolean {
    try {
      const v = netplay.view();
      if (!v || v.state !== 'paired') return false;
      return v.phase === 'fs-run' || v.phase === 'fs-watch' || v.phase === 'race' || v.phase === 'race-round';
    } catch { return false; }
  }

  /**
   * The race's end-of-heat BRACKET overlay (src/raceHud.ts, z 52). While it is on screen the heat
   * is over and the bracket is the screen: there is nothing live to freeze (the Game's phase stays
   * 'running' in race mode, so the phase check alone would say "pausable").
   */
  function raceBracketUp(): boolean {
    try {
      const el = document.getElementById('mjRaceBracket');
      return !!el && getComputedStyle(el).display !== 'none';
    } catch { return false; }
  }

  /**
   * CAN THIS BE PAUSED? A run that is actually live: the 3-2-1 countdown and the run itself. The
   * menu, the scorecard, the bracket overlay, the garage, a replay and a live multiplayer match
   * are not pausable (the first five have nothing to freeze; the last one has a second device
   * that would keep driving).
   */
  function canPause(): boolean {
    if (paused) return true;                       // an open pause is always "paused"
    if (replay.playing || garageOpen) return false;
    if (document.body.classList.contains('mj-menu-open')) return false;
    if (game.phase !== 'running' && game.phase !== 'countdown') return false;
    if (netMatchLive()) return false;
    if (raceBracketUp()) return false;
    return true;
  }

  /** The master mute / suspend pair the page lifecycle uses, named for what a pause wants. */
  function pauseAudio(on: boolean): void {
    try {
      if (on) audio.suspendForHide('pause');
      else audio.resumeForShow('pause');
    } catch { /* audio is optional — a locked context is never created here */ }
  }

  /** `body.mj-run` (the pause button shows) and `body.mj-paused` (the button lights up). */
  function syncPauseChrome(): void {
    const run = canPause() || paused;
    if (run !== pauseChromeRun) {
      pauseChromeRun = run;
      document.body.classList.toggle('mj-run', run);
    }
    if (paused !== pauseChromePaused) {
      pauseChromePaused = paused;
      document.body.classList.toggle('mj-paused', paused);
    }
  }

  const clockMmSs = (t: number): string => {
    const s = Math.max(0, Math.round(Number.isFinite(t) ? t : 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  /**
   * The one line under PAUSED, plus what the exit row says. The career rule the user set is
   * spelled out here: there is no restart anywhere on this screen, and leaving a competition
   * forfeits it (never a quiet re-run).
   */
  function pauseContext(): PauseContext {
    const skills = !!game.skillsMode;
    const base = skills ? '2-WHEEL SKILLS' : game.raceMode ? 'RACE' : game.practice ? 'PRACTICE' : 'FREESTYLE';
    const mode = (game.careerMode ? 'CAREER · ' : '') + base;
    const driver = String(game.driverName || 'YOU');
    let clock = '';
    if (skills) clock = `${Math.round(game.skills.clockUsed)} s of ${SKILL_TIME} used`;
    else if (game.practice) clock = 'no clock';
    else clock = `${clockMmSs(game.timer)} left`;
    let note: string;
    if (skills) note = `Frozen. The ${SKILL_TIME} s cap is stopped where it stood and resumes with the run.`;
    else if (game.raceMode) note = 'Frozen. The heat clock, the AI truck and the bracket are stopped; RESUME puts you back on the same lap.';
    else if (game.careerMode) note = 'Frozen. Career has no restarts — RESUME continues this competition, leaving forfeits it.';
    else if (game.practice) note = 'Frozen. Nothing is simulated while paused: physics, timers and the engine are stopped.';
    else note = 'Frozen. Nothing is simulated while paused: physics, the run clock and the engine are stopped.';
    const career = !!careerPending;
    const quitLabel = career ? 'FORFEIT COMPETITION & LEAVE' : 'QUIT TO MAIN MENU';
    let quitNote: string;
    if (career) {
      quitNote = 'Career rule: no restarts. This competition is forfeited (a DNF), your season and every save stay as they are, and nothing is re-run behind you.';
    } else if (game.raceMode) {
      quitNote = 'The bracket is saved on this device: your place in it is kept and the menu can resume it.';
    } else if (skills) {
      quitNote = 'Leaves the skills run — the clock and the attempts so far go with it.';
    } else {
      quitNote = 'Back to the main menu: the truck returns to the start line and nothing is scored. Saves, the control map and the gearbox setting are kept.';
    }
    return { mode, driver, clock, note, quitLabel, quitNote };
  }

  /**
   * FREEZE / UNFREEZE. `why` only reaches the console log. Returns the state after the call: a
   * pause that `canPause()` refuses (the menu, a finished run) is not an error, it is a no-op.
   */
  function setPaused(on: boolean, why = 'user'): boolean {
    const want = on === true;
    if (want === paused) return paused;
    if (want && !canPause()) return false;
    paused = want;
    // The accumulator is emptied in BOTH directions: no sub-step owed before the pause is repaid
    // after it, and nothing that happened during the pause is ever queued for the sim.
    acc = 0;
    if (want) {
      pausedAt = performance.now();
      pausedFrames = 0;
      pausedPreset = '';
      pauseAudio(true);
      syncPauseChrome();
      pauseUi?.show(true);
      console.info(`[pause] paused (${why}) at sim ${simClock.toFixed(3)} s / ${physicsSteps} steps / ${game.phase}`);
    } else {
      const held = Math.max(0, performance.now() - pausedAt);
      pausedFor += held;
      // The frame that resumes must not see the paused wall clock as its own frame interval.
      lastNow = performance.now();
      acc = 0;
      pausedPreset = '';
      pauseAudio(false);
      syncPauseChrome();
      pauseUi?.show(false);
      console.info(`[pause] resumed after ${(held / 1000).toFixed(2)} s of wall clock — sim still ${simClock.toFixed(3)} s / ${physicsSteps} steps`);
    }
    return paused;
  }
  const togglePaused = (why = 'user'): boolean => setPaused(!paused, why);

  /**
   * LEAVE THE RUN FOR THE MAIN MENU. No page reload and no state surgery of our own: each mode
   * leaves through the teardown it already ships —
   *   · CAREER: the career overlay's own close (`careerOnClose`), which settles the competition in
   *     flight as a DNF, releases the damage and truck overrides, puts the hero back on the start
   *     line and shows the menu. The career save is not touched, and there is no path from here
   *     that would run the competition again.
   *   · RACE: `race.exit()` — parks the AI truck, drops the race HUD and the race guide, and calls
   *     its own `exitToMenu` (phase 'menu', truck on the start line, menu up). The bracket save in
   *     localStorage is deliberately left alone, so the player's place in it survives.
   *   · SKILLS: `game.leaveSkills()` + the skills HUD off (the same pair `__MJ.stopSkills` uses).
   *   · Everything else (freestyle / practice): phase back to 'menu', scorecard down, truck reset,
   *     menu up — byte for byte what the scorecard's own MENU button does.
   * Returns false when the owning screen refused to close (the player is left on the pause sheet
   * rather than dropped on a menu with a career still running behind it).
   */
  function quitToMenu(why = 'pause'): boolean {
    if (paused) setPaused(false, 'quit');
    const career = !!careerPending || careerUiOpen();
    if (career) {
      try { careerUiApi?.close?.(); } catch (e) { console.warn('[pause] the career overlay would not close', e); }
      if (careerOwnsScreen()) {
        console.warn('[pause] still in career hands — staying put (no forced quit)');
        syncPauseChrome();
        return false;
      }
      console.info(`[pause] left the career competition for the main menu (${why})`);
      requestViewportSync('pause-quit');
      return true;
    }
    if (game.raceMode) {
      try { race.exit(); } catch (e) { console.warn('[pause] race exit failed', e); }
    } else {
      if (game.skillsMode) {
        try { game.leaveSkills(); } catch { /* ignore */ }
        try { showSkillHud(false); } catch { /* ignore */ }
      }
      game.raceMode = false;
      game.phase = 'menu';
      try { ui.hideScorecard(); } catch { /* ignore */ }
      resetTruck();
      try { ui.showMenu(true); } catch { /* ignore */ }
      requestViewportSync('pause-quit');
    }
    netplay.close?.();
    console.info(`[pause] left the run for the main menu (${why})`);
    syncPauseChrome();
    return true;
  }

  /** The pause key/button path: pause when a run is live, resume when frozen, never both. */
  function pauseToggleFromUser(why: string): boolean {
    if (paused) return setPaused(false, why);
    if (!canPause()) return false;
    return setPaused(true, why);
  }

  // ---- the pause screen (src/pauseUi.ts) -----------------------------------------------------
  // Everything main.ts owns is handed over as a callback, so the sheet never re-implements a
  // setting: the graphics preset comes from quality.ts (saveGraphicsSetting — the same call the
  // tuning panel's row makes), the gearbox from shift.ts, the mute/damage/camera from here.
  pauseUi = mountPauseUi({
    onResume: () => { setPaused(false, 'resume'); },
    onQuit: () => { quitToMenu('pause-sheet'); },
    onTune: () => { void setTuningPanel(true); },
    onControls: () => { try { openControls(); } catch (e) { console.warn('[pause] controls screen failed', e); } },
    sound: {
      // the sheet's row reads "audible?" — audio.ts owns the flag, this inverts it once
      get: () => !audio.isMuted(),
      set: (on: boolean) => {
        audio.setMuted(!on);
        try { localStorage.setItem('mj-mute-v1', audio.isMuted() ? '1' : '0'); } catch { /* ignore */ }
        // the top-left mute button is the same switch: repaint it so the two never disagree
        const mb = document.getElementById('muteBtn');
        if (mb) {
          const m = audio.isMuted();
          mb.classList.toggle('muted', m);
          mb.setAttribute('aria-pressed', m ? 'true' : 'false');
          mb.innerHTML = m ? '&#128263;' : '&#128266;';
        }
        try { pauseUi?.refresh(); } catch { /* ignore */ }
      },
    },
    damage: {
      get: () => damageModel.enabled,
      set: (on: boolean) => { setDamageEnabled(!!on); try { pauseUi?.refresh(); } catch { /* ignore */ } },
    },
    camera: {
      get: () => camMode,
      toggle: () => { try { (inputs as any)['emit']?.('camera'); } catch { /* ignore */ } },
    },
    graphicsNow: () => quality.preset.name,
    context: pauseContext,
    // VR (src/xr.ts): the sheet offers ENTER VR only while the browser says an immersive-vr session
    // is available (the same gate the menu tile uses — see the VR block after this call). A row
    // that cannot do anything is never shown, which is why `supported()` is asked on every refresh.
    vr: {
      supported: () => !!(vr && vr.supported),
      active: () => !!(vr && vr.active),
      enter: () => { void enterVrFrom('pause-sheet'); },
    },
  });

  // ---- the pause BUTTON (index.html, 46 px, top-right; outside #touch so a pad never hides it) --
  {
    const btn = document.getElementById('pauseBtn');
    if (btn) {
      const fire = (e: Event) => {
        e.preventDefault();
        btn.classList.add('down');
        pauseToggleFromUser('button');
      };
      const release = () => btn.classList.remove('down');
      btn.addEventListener('pointerdown', fire);
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('pointerleave', release);
      btn.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pauseToggleFromUser('button'); }
      });
    }
  }

  // ---- Escape / P -----------------------------------------------------------------------------
  // A CAPTURE listener on window, so it runs BEFORE the bubble-phase handlers the tuning panel,
  // the CONTROLS screen, the career overlay, the garage and the venue picker install: when one of
  // those is on screen, Escape is theirs and this handler stands down (one key press can never
  // close a sub-panel AND resume the run at the same time).
  try {
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      const low = (k || '').toLowerCase();
      if (k !== 'Escape' && k !== 'Esc' && low !== 'p') return;
      if (isTypingTarget(e.target)) return;
      const tuningMod = siblingModules.get(SIBLING.tuningUi);
      // ask the MODULE whether its panel is up: the local `tuningPanelOpen` flag only tracks the
      // opens this file drove, and the panel's own CLOSE button / Escape closes it behind us
      const tuningUp = tuningMod ? panelIsOpen(tuningMod) : tuningPanelOpen;
      if (isControlsOpen() || tuningUp || careerUiOpen() || garageOpen || replay.playing) return;
      // P only pauses/resumes; Escape also resumes, and does nothing at all when there is no run
      if (k === 'Escape' || k === 'Esc') {
        if (!paused && !canPause()) return;
      }
      if (pauseToggleFromUser(k === 'Escape' || k === 'Esc' ? 'escape' : 'key-p')) e.preventDefault();
    }, true);
  } catch { /* no window: the button and the pad still work */ }

  // ---- gamepad: button 9 (START / OPTIONS) --------------------------------------------------
  // controlMap's Start binding is button 0 (shared with the handbrake) for the START edge, and the
  // rest of the defaults are 1/2/3 (steer mode / reset / camera), 4/5 (shift LB/RB) and 6/7
  // (LT/RT): 9 is free. If the player has remapped anything onto 9, this yields to that control
  // instead of stealing it (checked live against the store on every edge).
  const PAD_PAUSE_BUTTON = 9;
  let padPauseHeld = false;
  function padPauseTakenByControlMap(): boolean {
    try {
      for (const id of CONTROL_IDS) {
        const b = controlMapStore.binding(id);
        if (b && b.kind === 'button' && Number(b.index) === PAD_PAUSE_BUTTON) return true;
      }
    } catch { /* no store: the default is free */ }
    return false;
  }
  let padPausePoll: any = null;
  try {
    padPausePoll = setInterval(() => {
      const pad = (navigator as any).getGamepads?.()?.find?.((p: any) => p && p.connected) ?? null;
      const raw = pad && pad.buttons && pad.buttons[PAD_PAUSE_BUTTON] ? Number(pad.buttons[PAD_PAUSE_BUTTON].value) || 0 : 0;
      const down = raw > 0.5;
      if (down === padPauseHeld) return;
      padPauseHeld = down;
      if (!down) return;
      if (padPauseTakenByControlMap()) return;
      pauseToggleFromUser('pad-start');
    }, 60);
  } catch { padPausePoll = null; }

  // ===========================================================================
  // (end of PAUSE)
  // ===========================================================================

  // ===========================================================================
  // VR — the WebXR `immersive-vr` cockpit (src/xr.ts owns the rig, the session, the controllers
  //      and the VR quality tier; this is the wiring, and it is all of it)
  // ===========================================================================
  //
  // WHAT THE FLAT GAME PAYS FOR THIS: nothing per frame. `vr` is one object; `render()`,
  // `updateCamera()`'s call site, the HUD tick and `syncViewport()` each ask `vr && vr.active`
  // (a null check and a boolean) and take the same branch they always took. The rig Group and the
  // dash canvas are built ONCE here and are not in the scene graph until a session starts. There is
  // no `requestAnimationFrame` hook, no resize hook and no input hook in the flat path that was not
  // already there — the XR controllers write into `inputs.xr`, which src/inputs.ts reads only when
  // `xr.active` is true (false outside a session).
  //
  // THE FRAME LOOP, IN VR: three's WebXRManager owns it. `renderer.xr.setAnimationLoop(cb)` — NOT
  // `renderer.setAnimationLoop(cb)`, which would ALSO arm the renderer's internal window rAF loop
  // and tick the sim twice per vsync — is installed once, here, at boot: while no session is live
  // the manager's loop does not run at all, so this costs one stored function reference. When a
  // session starts, `setSession()` gives the manager's WebGLAnimation the XRSession as its rAF
  // context and the callback fires once per HEADSET frame with the XrFrame in hand. The flat
  // `requestAnimationFrame(frame)` chain stands down (`vrLoop`) for the duration and is re-armed
  // with a fresh wall clock when the session ends, so the seconds spent in the headset can never
  // be repaid as a catch-up burst of physics steps.
  vr = new VrMode({
    renderer, scene, camera, inputs, quality,
    truckRoot: truck.root,
    eyeY: CAM_EYE_Y,       // 1.63 m up in the truck's own frame — the seated driver's eye
    eyeZ: CAM_EYE_Z,       // 0.80 m forward — the same numbers the onboard camera uses
    onLoop(on: boolean) {
      vrLoop = on;
      if (!on) {
        // back to the flat loop: restart the wall clock so `dt` on the first flat frame is a frame,
        // not the whole time spent in the headset.
        lastNow = performance.now();
        requestAnimationFrame(frame);
      }
    },
    onSession(active: boolean) {
      try {
        document.body.classList.toggle('mj-vr', active);
        // the HUD is DOM and cannot show inside a headset: hiding it while presenting costs nothing
        // and stops the (invisible) 10 Hz DOM writes... it does NOT stop them: the HUD tick also
        // feeds the dash. It is left alone on purpose (see the HUD block in stepFrame).
        syncViewport(active ? 'vr-enter' : 'vr-exit');
        if (active) {
          // a session started from the MENU would leave the player sitting in the cab with the
          // menu open on a monitor they are not looking at: start an untimed practice run so
          // there is something to drive. A session started mid-run changes nothing at all.
          if (game.phase === 'menu' && !garageOpen && !careerOwnsScreen()) {
            const inputs2 = [...document.querySelectorAll<HTMLInputElement>('input.name')];
            const names = inputs2.map((i) => i.value.trim()).filter((n) => n.length > 0);
            if (names.length === 0) names.push('Driver 1');
            ui.showMenu(false);        // beginRun() does not close the menu — the START button does
            beginRun(names, true);
          }
        } else {
          // leaving VR restores the flat game exactly: the player's own camMode comes back (it was
          // never changed), the composer comes back (quality's own preset is re-applied by the
          // module), the HUD was never touched, and no run state was lost — the truck is where it
          // was, mid-run, with the same clock.
          try { quality.forceShadowUpdate(); } catch { /* ignore */ }
          // THE SIM RATE: a 72-90 Hz headset frame owes more catch-up sim than the step cap can
          // repay, so the sim-rate governor (src/simBudget.ts) may have legitimately throttled to
          // its 60 Hz floor while the session was live. Coming back to the flat game is a fresh
          // start, so the preset's own rate is re-armed FIRST (syncStepRate reads quality.stepHz,
          // which the preset override clearing has just put back to the player's own preset) and
          // the governor is reset onto it — the same state a boot gets, and it does not depend on
          // the order the preset listener ran in.
          try { syncStepRate(); applyStepRate(simBudget.reset()); } catch { /* ignore */ }
        }
        try { pauseUi?.refresh(); } catch { /* ignore */ }
      } catch (e) { console.warn('[vr] session transition cleanup skipped', e); }
    },
  });

  // ---- the XR frame loop ------------------------------------------------------------------------
  renderer.xr.setAnimationLoop((_time: number, frame: any) => {
    if (!vr || !vr.active) return;      // a stray tick after the session ended (see the note above)
    try {
      vr.readFrame(frame);              // the two hand controllers → inputs.xr (allocation-free)
      stepFrame();                      // the SAME frame body as the flat loop (render() takes the XR branch)
      vr.noteRendered();
    } catch (e) {
      frameErrors++;
      if (frameErrors <= 5) console.error(`[vr] XR frame body threw (${frameErrors}x)`, e);
    }
  });

  // ---- the entries: the menu tile and the pause-sheet row ---------------------------------------
  const vrEntries = mountVrEntries(vr, [
    { el: document.getElementById('vrBtn'), sub: document.getElementById('vrSub') },
  ]);

  /**
   * Enter VR from either entry. `requestSession` must be called from a user gesture, so this runs
   * straight out of the click handler (never from a timer).
   */
  function enterVrFrom(src: string): Promise<boolean> {
    if (!vr) return Promise.resolve(false);
    console.info(`[vr] session requested (${src})`);
    return vr.enter().then((r) => {
      if (!r.ok) console.warn(`[vr] could not enter VR from ${src}: ${r.reason}`);
      return r.ok;
    });
  }
  // the keyboard shortcut: 'X' (V is the replay, T the tuning panel, R the steer mode, C the
  // camera, G the gearbox, N neutral, Esc/P pause — X was free)
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.key || '').toLowerCase() !== 'x') return;
    if (isTypingTarget(e.target)) return;
    if (!vr) return;
    if (vr.active) { void vr.exit(); return; }
    if (!vr.supported) { console.info('[vr] no immersive-vr on this browser — X does nothing'); return; }
    void enterVrFrom('key');
  });

  // ===========================================================================
  // (end of VR)
  // ===========================================================================

  // ---------- debug / verification handle ----------
  (window as any).__MJ = {
    THREE, scene, camera, renderer, ctx, truck, inputs, game, ui, arena, quality, probe, dust,
    composer, bloomPass, smaaPass,
    /**
     * VR (src/xr.ts): the WebXR cockpit. `vr.status()` is everything the checks read — the rig's
     * pose against the truck's eye, the two eye cameras, the layer, the controller state, the
     * frame counters. `vrEnter()` is the same call the menu tile makes (and needs a user gesture on
     * a real browser, so the probes use the mock XR device; see docs/WEBXR-RESEARCH.md §7).
     */
    get vr() { return vr; },
    vrStatus() { return vr ? vr.status() : null; },
    vrEnter() { return vr ? vr.enter() : Promise.resolve({ ok: false, reason: 'no vr module' }); },
    vrExit() { return vr ? vr.exit() : Promise.resolve(false); },
    vrRecentre() { return vr ? vr.recentre() : false; },
    /** Re-run the `isSessionSupported('immersive-vr')` gate (a headset attached after boot). */
    vrRefresh() { return vrEntries.refresh(); },
    /**
     * THE BUILD STAMP (src/version.ts): { version, sha, shaShort, builtAt, buildNumber, dirty } —
     * the commit this bundle was built from. `__VERSION__` on the window is the same object.
     */
    version: BUILD_VERSION,
    /** Ask the published version.json whether a newer build exists (the boot check, on demand).
     *  Never throws: offline answers `{ ok: false }` and shows nothing. */
    versionCheck(opts?: { force?: boolean }) { return checkForUpdate(opts); },
    /**
     * The boot timeline (ms from module start, one entry per stage/asset) and the watchdog's own
     * state — what the boot-time checks read to prove no stage ever went quiet for too long.
     */
    boot() { return { ...bootState(), watchdog: bootGuard()?.state ?? null }; },
    /** RACE mode (src/racing.ts): the live race, its HUD (src/raceHud.ts) and the bracket. */
    race,
    /**
     * CAREER MODE: the hook object src/careerUi.ts drives (`runCompetition` / `loadTrack` /
     * `onClose`). The same object reference the overlay holds, so a probe can swap a hook and the
     * overlay calls the swap. (It used to be assigned onto `__MJ` BEFORE this literal replaced the
     * whole object, so `__MJ.career` was silently undefined.)
     */
    career: careerHooks,
    /** MULTIPLAYER (src/netplay.ts): the session, the lobby UI and the ghost. */
    net: netplay,
    /** Wheel guard factory for the AI truck (src/racing.ts asks for one when it builds it). */
    createAiWheelGuard(t: any) { return createWheelGuard(t, arena.dirt); },
    /** Frame-cost instrumentation (also on window.__PERF): frame p50/p95, CPU split, counters. */
    perf,
    /** HUD refresh rate in Hz (default 10). For A/B probes of the DOM cost. */
    setHudHz(n: number) { hudHz = Math.max(1, Number(n) || 10); hudNext = 0; return hudHz; },
    /** Scene optimizations this build applied: frozen matrices, truck parts on the low presets. */
    sceneOpt,
    /** The boot-time shell-tear warm-up: { ms, ok, reason } — the 0.4 s hitch probe hook. */
    shellWarm() { return { ...shellWarm }; },
    /** Wreck shadow-caster cull state for the live preset: radius (m), 0 = never cull. */
    shadowCull() { return { radius: shadowCullR, on: shadowCullR * SHADOW_CULL_ON, far: wreckShadowFar.slice(0, sceneOpt.wrecks.length) }; },
    /**
     * The GRAPHICS setting (SETTINGS panel): Auto / Low / Medium / High. `setGraphics` persists
     * it, re-resolves the preset and re-applies everything, exactly like tapping the panel.
     */
    graphics() {
      return {
        setting: quality.graphicsSetting,
        preset: quality.preset.name,
        pixelRatioCap: quality.preset.pixelRatioCap,
        stepHz: quality.stepHz,
        shadowEvery: quality.preset.shadowEvery,
        detailLod: quality.detailLod,
        ladderCeiling: quality.ladderState().ceiling,
      };
    },
    setGraphics(g: string) { const v = saveGraphicsSetting(g); return quality.graphicsSetting; },
    /** The sim rate the frame loop is stepping at right now (60 or 120 Hz) and the step length. */
    get stepHz() { return fixedHz; },
    /**
     * The sim-rate governor (src/simBudget.ts): its state, and `force(hz)` to pin the rate for a
     * probe (60 or 120; anything else is clamped to the preset's own rate).
     */
    simBudget: {
      state() { return simBudget.state(); },
      force(hz: number) { return simBudget.force(hz); },
      reset(hz?: number) { return simBudget.reset(hz); },
      cfg: simBudget.cfg,
    },
    get fixedDt() { return fixedDt; },
    /** How many crush wrecks were built with the Low preset's merged mesh. */
    get wrecksMerged() { return wrecksMerged(); },
    /** The track this page was built with (src/tracks.ts, assets/tracks/<id>/). */
    track, tracks: TRACKS_HANDLE,
    /** Live driver-assist state (rocking / launch ramp / air pitch). */
    assist,
    /** Current exposure / light rig (src/lighting.ts). */
    lightRig(): LightRig { return { ...lightRig }; },
    /** Re-tune the rig live (probes). Returns the rig that is now applied. */
    setLightRig(patch: Partial<LightRig> = {}): LightRig { return setLightRig(patch); },
    get postEnabled() { return composer !== null; },
    /** True when the bloom high-pass + OutputPass both carry the NaN scrub. */
    get postNaNGuard() { return postNaNGuard; },
    /**
     * The post-processing GRAPH (src/postFx.ts). Everything a graphics probe needs:
     *  - `post.gates` = the live per-pass gate table, `post.summary()` the enabled passes in order
     *  - `post.setTiming(true)` + `post.resetTimers()` + `post.passMs()` = per-pass ms, each pass
     *    bracketed by gl.finish() so the number is the pass's own GPU+CPU cost and not submission
     *  - `post.setTuning({...})` = live grade / AO tuning (numbers only, no allocation)
     *  - `post.enableSSR(true)` = load three's SSRPass on demand (it re-renders the scene twice)
     */
    post: postFx,
    /** Per-pass ms for the last measured window (see `post.setTiming`). */
    postMs() { return postFx ? postFx.passMs() : null; },
    /** Frames whose body threw (the loop repainted instead of dropping to black). */
    get frameErrors() { return frameErrors; },
    /** Times the camera transform came out non-finite and had to be rebuilt. */
    get cameraResets() { return cameraResets; },
    get dustAlive() { return dust.alive; },
    get lastLandImpact() { return lastLandImpact; },
    get rocking() { return assist.rocking; },
    get airPitching() { return assist.airPitching; },
    render,
    get frame() { return frameCount; },
    /** Seconds of simulated time stepped since boot — compare with performance.now() for pacing. */
    get simTime() { return simClock; },
    /** Total fixed physics steps since boot. */
    get physicsSteps() { return physicsSteps; },
    /** Accumulator seconds discarded by the per-frame step cap (should stay ~0). */
    get droppedTime() { return droppedTime; },
    /** Steps taken in the latest frame / the most in any frame since boot. */
    get steps() { return frameSteps; },
    get stepsMax() { return frameStepsMax; },
    /** Seconds of sim time queued but not yet stepped (the catch-up debt). */
    get pending() { return acc; },
    /** Physics wall clock spent last frame (ms), the budget it had, and the frame-time EMA. */
    get physicsMs() { return framePhysicsMs; },
    get budgetMs() { return frameBudgetMs; },
    get frameMs() { return frameMsEma; },
    /** Times the under-terrain safety net has fired (must stay 0). */
    get safetySnaps() { return safetySnaps; },
    /** The wheel guard (src/wheelGuard.ts): its lift and counters, for the headless checks. */
    wheelGuard,
    /**
     * GAMEPAD RUMBLE (src/gamepadRumble.ts). `state()` is everything the settings row and a probe
     * read (the level, the pads, which one is active, its actuator kind, and the counters);
     * `test(impact)` is ONE scripted landing through the real gates — pair it with `setClock(ms)`
     * for a deterministic refractory check; `log()` is the last effects that actually went out.
     */
    rumble: {
      state: () => rumble.state(),
      log: () => rumble.log(),
      pads: () => rumble.pads(),
      level: (v?: string) => (v === undefined ? rumble.level : rumble.setLevel(v)),
      setClock: (ms: number | null) => rumble.setClock(ms),
      test: (impact = 0.8, slip = 0, bottom = 0) => rumble.landing(impact, slip, bottom),
      /** The REAL per-frame call (stepFrame makes this one), for a probe that drives it by hand. */
      frame: (now = 0, crushCount = 0, bottomOutCount = 0) => rumble.frame(now, crushCount, bottomOutCount),
      crush: (n = 1) => rumble.crush(n),
      slam: () => rumble.slam(),
      reset: () => rumble.reset(),
      reload: () => rumble.reload(),
    },
    /** Shader warm-up bookkeeping (boot cost vs first-use compile stalls). */
    warmUp() { return { ...warmUp, preset: presetWarm }; },
    /** Renderer program/texture census — what the warm-up actually built. */
    programs() {
      const i: any = renderer.info;
      return { programs: i.programs ? i.programs.length : 0, textures: i.memory.textures, geometries: i.memory.geometries };
    },
    state() {
      const t = truck.telemetry();
      const p = truck.root.position;
      const q = truck.root.quaternion;
      const f = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
      return {
        pos: { x: p.x, y: p.y, z: p.z },
        fwd: { x: f.x, y: f.y, z: f.z },
        speedMph: t.speedMph, fwdMps: t.fwdMps, rpm: t.rpm, gear: t.gear,
        suspIn: t.suspIn, contact: t.contact, steerMode: truck.steerMode,
        timer: game.timer, airTime: game.stats.airTime, bestAir: game.stats.maxAir, camMode,
        fov: camera.fov, dust: dust.alive,
        phase: game.phase, stats: game.stats, lastResult: game.lastResult,
        rollover: { ...game.rollover },
        // THE RII (src/rii.ts): the official's kill switch, so a probe sees it on every state()
        rii: rii.snapshot(),
        // 2-WHEEL SKILLS: the mode flag and (only in a skills run) the measured snapshot
        skillsMode: game.skillsMode,
        skills: game.skillsMode ? game.skills.snapshot() : null,
        postNaNGuard, frameErrors, cameraResets, paused,
        rocking: assist.rocking, rockLeg: assist.leg, airPitching: assist.airPitching,
        airPitchRate: assist.airPitchRate,
      };
    },
    /**
     * THE RII (src/rii.ts): the official's remote ignition interrupt — live state, the keep-out
     * lines this track produced, the rule's numbers and the two binds, for the headless checks.
     */
    rii: {
      /** state, killed, d / stands / oob (metres inside the line), warnT, holdT, warns/kills/refires. */
      state() { return rii.snapshot(); },
      /** The keep-out this track produced: the bowl it came from and both inset lines. */
      zone() { return rii.zone; },
      /** The rule's own numbers: margins, grace, hold, crank, air gate. */
      rule: RII,
      /** Build a keep-out from raw data (probe: a bounds-only zone proves the no-stadium fallback). */
      build(bounds: any, stadium?: any) { return buildZone(bounds, stadium ?? null); },
      /** The re-fire binds, exactly as the notice names them. */
      binds: RII_BINDS,
      /** Clear the RII and its kill without waiting for a new run. */
      reset() { rii.reset(); damageModel.killed = false; return rii.snapshot(); },
      /** What the notice is showing right now (a probe that cannot read the DOM). */
      notice() {
        const v = rii.view();
        const el = document.getElementById('rii');
        return {
          state: v.state, rule: v.rule,
          graceLeft: +v.graceLeft.toFixed(2), holdT: +v.holdT.toFixed(2),
          cls: el ? el.className : '',
          text: ((document.getElementById('riiTitle')?.textContent) || '')
            + ' | ' + ((document.getElementById('riiSub')?.textContent) || ''),
        };
      },
      /** True while the driver's throttle is ignored (dead or cranking). */
      cutsThrottle() { return rii.cutsThrottle; },
    },
    /** The truck's mechanical wear & failure model (src/damage.ts): the seven subsystems. */
    damage: {
      /** Full snapshot: wear per subsystem, stages, counters, lever positions, failed bitmask. */
      state() { return damageModel.state(); },
      /** The failed-subsystem bitmask (`DAMAGE.bits`) and its names — what a career run reports. */
      failed() { return damageModel.failed(); },
      failedNames() { return failedSubsystems(damageModel.failed()); },
      /** Names for any mask (the career's per-competition diff: `after & ~before`). */
      names(mask: number) { return failedSubsystems(mask); },
      /** Zero every wear value and counter (a fresh truck — also straightens a bent 4-link). */
      reset() { damageModel.reset(); return damageModel.state(); },
      /** The SETTINGS switch: persists to localStorage `mj-damage-v1`; OFF = a new truck always. */
      setEnabled(on: boolean) { return setDamageEnabled(on); },
      get enabled() { return damageModel.enabled; },
      /** The one config object (thresholds, wear per event, effect ranges). */
      DAMAGE,
      /**
       * Stage a subsystem's wear directly (probe helper: skip the events, test the effects).
       * `index` picks the wheel for 'wheel' and the bend side for 'link' (0 = pulls LEFT,
       * 1 = pulls RIGHT).
       */
      forceWear(which: 'ring' | 'trans' | 'engine' | 'rear' | 'wheel' | 'tie' | 'link', value: number, index = 0) {
        damageModel.forceWear(which, value, index);
        return damageModel.state();
      },
      /** Compact HUD summary (10 pips + stages + the 4-link and which way it pulls). */
      hud() { return damageModel.hud(); },
      /** The numbers the last counted corner hit used (tuning probes only). */
      probe() { return { ...damageModel.probe }; },
      /** The live lever struct the truck reads (read-only by convention). */
      effects: damageModel.effects,
    },
    /** Run N real physics steps (input sampling + driver assist) and return the state. */
    stepAssisted(n: number) {
      // A PAUSED world does not step — the headless path answers exactly like the frame loop, so
      // a scripted check cannot move a frozen sim either.
      if (paused) return this.state();
      for (let i = 0; i < n; i++) stepPhysics(fixedDt);
      applyInterpolatedTransform(truck, 1);
      truck.updateWheels();
      netplay.tick(performance.now());
      wheelGuard.update(fixedDt);
      return this.state();
    },
    /** Run N fixed steps with a fixed input, synchronously (headless testing). */
    stepSim(n: number, input: { forward?: number; right?: number; brake?: number; handbrake?: number } = {}) {
      // PAUSED: the sim does not step, here either (same rule as the frame loop). The state comes
      // back unchanged so a scripted caller sees the freeze instead of a stale copy.
      if (paused) return this.state();
      const inp = { forward: input.forward ?? 0, right: input.right ?? 0, brake: input.brake ?? 0, handbrake: input.handbrake ?? 0 };
      crushWarp = true;              // the headless path always runs the crush warp pass
      for (let i = 0; i < n; i++) {
        latchPrevTransform(truck);
        truck.drive(inp.forward, inp.right, inp.brake, inp.handbrake);
        race.preStep(fixedDt);           // RACE: the AI truck is driven into the same step
        // the same coalesced SetHeights the live loop does, so a probe sees real ruts too
        arena.dirt.syncCollider(arena.terrain, ctx.Jolt, ctx.jolt, 1);
        ctx.jolt.Step(fixedDt, 1);
        readBodyTransform(truck);
        afterStep(fixedDt);              // ...and postStep() runs at its end, as in the live loop
      }
      applyInterpolatedTransform(truck, 1);
      truck.updateWheels();
      race.syncVisual(1);
      netplay.tick(performance.now());
      wheelGuard.update(fixedDt);
      return this.state();
    },
    reset: resetTruck,
    /**
     * THE UPRIGHT INVARIANT for the player's truck: the up-vector dot with world +Y read at every
     * placement and every lights-out since the last heat (floor 0.99 = inside 8 deg of vertical),
     * plus the last canonical spawn pose. The race grid has its own report on `__RACE.upright()`.
     */
    upright() {
      return {
        floor: 0.99,
        upY: +truckUpY(truck).toFixed(4),
        rootUpY: +upYOfQuat({ x: truck.root.quaternion.x, y: truck.root.quaternion.y, z: truck.root.quaternion.z, w: truck.root.quaternion.w }).toFixed(4),
        ok: truckUpY(truck) >= 0.99,
        spawn: lastSpawnPose ? { ...lastSpawnPose } : null,
        log: uprightLog.slice(-8).map((r) => ({ ...r })),
      };
    },
    /** The last pose the one canonical spawn helper wrote (truck.ts uprightSpawnPose). */
    spawn() { return lastSpawnPose ? { ...lastSpawnPose } : null; },
    /** Teleport the truck to a spot with a heading (degrees, 0 = +Z) and optional roll / pitch. */
    place(x: number, y: number, z: number, yawDeg = 0, rollDeg = 0, pitchDeg = 0) {
      const Jolt = ctx.Jolt;
      const bi = ctx.bodyInterface;
      const id = truck.body.GetID();
      const d2r = Math.PI / 180;
      // YXZ: yaw about world up, then roll about the body's Z, then pitch about its X. pitch 180
      // or roll 180 both lay the truck on its lid, which is what the rollover checks need.
      const q = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(pitchDeg * d2r, yawDeg * d2r, rollDeg * d2r, 'YXZ'));
      const jq = new Jolt.Quat(q.x, q.y, q.z, q.w);
      const pos = new Jolt.RVec3(x, y, z);
      if (bi.SetPositionAndRotation) bi.SetPositionAndRotation(id, pos, jq, Jolt.EActivation_Activate);
      else { bi.SetPosition(id, pos, Jolt.EActivation_Activate); bi.SetRotation(id, jq, Jolt.EActivation_Activate); }
      truck.body.SetLinearVelocity(new Jolt.Vec3(0, 0, 0));
      truck.body.SetAngularVelocity(new Jolt.Vec3(0, 0, 0));
      syncVisualToBody();          // no interpolation smear from the pre-teleport spot
    },
    setSteerMode(m: SteerMode) {
      steerModeIdx = steerModes.indexOf(m);
      truck.setSteerMode(m);
    },
    setCamera(m: 'chase' | 'onboard' | 'driver' | 'free' | 'drone', p?: number[], l?: number[]) {
      // 'drone' is the spectator camera (the same path the B key takes, so it parks the mode it
      // came from and seeds its orbit behind the truck).
      if (m === 'drone') { setDroneCam(true); return; }
      if (camMode === 'drone') camMode = dronePrevMode;
      camMode = m;
      if (p && l) { freeCam.pos.set(p[0], p[1], p[2]); freeCam.look.set(l[0], l[1], l[2]); }
    },
    press(key: string, down = true) { if (down) inputs.keys.add(key); else inputs.keys.delete(key); },
    /** Start an event programmatically (headless tests). */
    startEvent(names: string[], practice = false) {
      ui.showMenu(false);
      requestViewportSync('startEvent');
      resetTruck();
      game.beginEvent(names, practice);
      if (game.phase === 'countdown') game.countdown = 0.02;
    },
    /**
     * ---- 2-WHEEL SKILLS (src/skills.ts): the Skills Challenge ----
     *
     * `startSkills(driver, practice)` puts the game machine into skills mode: TWO attempts, each
     * any two-wheel move (the tracker NAMES the move it sees from the physics — there is no
     * picker), the live HUD, the skills judges scoring the moment the second attempt closes. It is
     * the SAME path the career mode calls (`__MJ.game.startSkills`), with the menu / truck reset /
     * viewport pass that every start in this build does. Returns the phase so a scripted caller can
     * assert the countdown.
     */
    startSkills(driver = 'YOU', practice = false) {
      ui.showMenu(false);
      ui.hideScorecard();          // a previous run's card must not sit over the new run
      requestViewportSync('startSkills');
      resetTruck();
      const phase = game.startSkills(String(driver || 'YOU'), !!practice);
      if (game.phase === 'countdown') game.countdown = 0.02;
      return { phase, skillsMode: game.skillsMode, timer: game.timer };
    },
    /** Leave skills mode without a flag (back to the menu). */
    stopSkills() {
      game.leaveSkills();
      showSkillHud(false);
      resetTruck();
      ui.showMenu(true);
      return { phase: game.phase, skillsMode: game.skillsMode };
    },
    /** The skills half of the debug surface: live meters, the rule, and the score of the run. */
    skills: {
      /** The tracker itself (`game.skills`) — the live counters. */
      get tracker() { return game.skills; },
      /** Everything measured so far, as the judges will read it. */
      snapshot() { return game.skills.snapshot(); },
      /** The three criteria (0..1) + the clean factor + the readable detail. */
      score() { return game.skills.score(); },
      /** The full 3-judge card right now (the same call `endRun` makes at the flag). */
      judge(driver?: string, reason: 'clock' | 'rollover' = 'clock') {
        return scoreSkills(driver || game.driverName, game.skills, { eventTime: SKILL_TIME, reason });
      },
      /** Thresholds, bars, criteria and judge weights — what the scorecard legend describes. */
      rule() {
        return { ...skillsRule(), thresholds: SK, eventTime: SKILL_TIME, attempts: SKILL_ATTEMPTS, maneuvers: SKILL_MANEUVERS };
      },
      /** The live HUD meters (what the panel on screen is showing). */
      hud() { return skillHudView(game.skills); },
      /**
       * End the section on the safety cap now (scripted tests: a full 60 s of stepping is not
       * needed). `seconds` fast-forwards the skills clock first, exactly like a real 60 s cap
       * would; the attempts already banked are what the judges get.
       */
      end(seconds = 0) {
        if (seconds > 0) game.skills.clockUsed = seconds;
        game.endRun('clock', 'safety cap');
        return game.lastResult ? game.lastResult.judgement.total : 0;
      },
    },
    /**
     * Refresh the HUD once, headless: the DOM readout must be current with the sim for the
     * scripted checks (with `requestAnimationFrame` frozen the frame loop's own HUD tick never
     * runs, so the panel would still be showing the previous run). `__MJ.stepSim` + this = a
     * live HUD without a frame loop.
     */
    hudTick() {
      try { updateHud(truck.telemetry(), null); } catch { /* never break a probe */ }
      return true;
    },
    /**
     * Render ONE frame, headless (the same funnel the loop uses). With `requestAnimationFrame`
     * frozen the canvas keeps its last frame, so a probe that steps the sim by hand calls this
     * before a screenshot: `__MJ.stepSim` + `hudTick` + `frameOnce` = a live picture with no loop.
     */
    frameOnce() {
      try { render(); } catch { /* never break a probe */ }
      return true;
    },
    /**
     * Live viewport state: what the size pass measured, what the canvas actually is (buffer +
     * CSS px), the camera aspect, and the last dozen decisions — the iOS landscape verification
     * reads this at boot, after START and after a rotate.
     */
    viewport() {
      const m = measureViewport();
      return {
        w: vpW, h: vpH, src: vpSrc, passes: vpPasses, measured: m,
        canvasBuffer: [renderer.domElement.width, renderer.domElement.height],
        canvasCss: [renderer.domElement.clientWidth, renderer.domElement.clientHeight],
        dpr: renderer.getPixelRatio(), aspect: +camera.aspect.toFixed(4),
        inner: [window.innerWidth, window.innerHeight],
        docEl: [document.documentElement.clientWidth, document.documentElement.clientHeight, document.documentElement.scrollWidth],
        log: vpLog.slice(-12),
      };
    },
    /** Force a viewport pass now (probes / headless checks). */
    syncViewport() { requestViewportSync('probe'); return { w: vpW, h: vpH, src: vpSrc }; },
    /** Hide/show the HUD + overlays for clean renders. */
    setUiVisible(v: boolean) {
      for (const id of ['hud', 'menu', 'scorecard', 'countdown', 'touch', 'hint', 'dmg', 'mjSkillHud', 'mj-pause', 'pauseBtn']) {
        const el = document.getElementById(id);
        if (el) el.style.display = v ? '' : 'none';
      }
    },
    nextDriver() { resetTruck(); game.nextDriver(); if (game.phase === 'countdown') game.countdown = 0.02; },
    /**
     * MULTIPLAYER audio as the last frame computed it: how loud the peer's truck is beside our
     * own engine (`att` 0..1 from its distance to the camera, `gain` the number handed to
     * audio.setPeer) and that distance in metres. Verification probe for the net race mix.
     */
    netAudio() {
      return { att: peerAtten, gain: PEER_VOICE_TRIM * peerAtten, dist: peerDist };
    },
    /**
     * PAUSE — the state the verification reads, plus the two ways in and out (`set` / `toggle`)
     * and the thumb (`tap`, which dispatches the same pointerdown the button listens for).
     * `tap` + real driving is how the freeze is checked: with the run paused, 2 s of wall clock
     * must move `simTime`, `physicsSteps`, `timer` and the truck by exactly nothing.
     */
    pause: {
      /** Everything a check needs: the flag, the frozen clocks, the accumulator, the sheet. */
      state() {
        return {
          paused,
          canPause: canPause(),
          /** ms of wall clock spent paused so far (all pauses), and the current pause's age. */
          pausedForMs: pausedFor,
          pausedHeldMs: paused ? Math.max(0, performance.now() - pausedAt) : 0,
          /** Frames painted while frozen. */
          pausedFrames,
          /** The clocks a pause must freeze (read them before and after 2 s of wall clock). */
          simTime: simClock,
          physicsSteps,
          frame: frameCount,
          timer: game.timer,
          phase: game.phase,
          skillsClock: game.skillsMode ? game.skills.clockUsed : null,
          /** Seconds of sim queued but not stepped — must stay 0 across a pause. */
          pending: acc,
          /** The pause sheet on screen, and the audio master the pause parked. */
          sheetOpen: !!pauseUi?.isOpen(),
          keys: ['Escape', 'p'],
          padButton: PAD_PAUSE_BUTTON,
        };
      },
      /** Freeze / unfreeze (`false` = resume). Returns the state after the call. */
      set(on: boolean, why = 'probe') { return setPaused(!!on, why); },
      toggle(why = 'probe') { return togglePaused(why); },
      /** LEAVE the run for the main menu (the same path the quit row takes). */
      quit(why = 'probe') { return quitToMenu(why); },
      /** The 46 px button, pressed the way a thumb presses it. */
      tap() {
        const el = document.getElementById('pauseBtn');
        if (!el) return false;
        try { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })); } catch { el.dispatchEvent(new Event('pointerdown')); }
        el.classList.remove('down');
        return true;
      },
      /** The overlay rows and their boxes (the layout checks read this). */
      sheet() {
        return {
          open: !!pauseUi?.isOpen(),
          rows: pauseUi ? pauseUi.boxes() : {},
          scroll: (() => {
            const b = document.getElementById('mj-pause-body');
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return {
              clientH: b.clientHeight, scrollH: b.scrollHeight, top: Math.round(r.top), bottom: Math.round(r.bottom),
              scrolls: b.scrollHeight > b.clientHeight + 1,
            };
          })(),
          button: (() => {
            const el = document.getElementById('pauseBtn');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { box: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
              w: Math.round(r.width), h: Math.round(r.height), shown: getComputedStyle(el).display !== 'none' };
          })(),
        };
      },
    },
    endRunNow(reason: 'clock' | 'rollover' = 'clock', detail = '') { game.endRun(reason, detail); },
    /** The live rollover rule: thresholds + where the clocks are (scripted checks read this). */
    runRule() {
      return {
        upY: ROLLOVER_UP_Y, speed: ROLLOVER_SPEED, spin: ROLLOVER_SPIN, hold: ROLLOVER_HOLD,
        hangUpY: HANG_UP_UP_Y, hangSpeed: HANG_UP_SPEED, hangSpin: HANG_UP_SPIN, hangHold: HANG_UP_HOLD,
        invertedT: game.rollover.invertedT, hangT: game.rollover.hangT, scareT: game.rollover.scareT,
        reason: game.rollover.reason, detail: game.rollover.detail, phase: game.phase, timer: game.timer,
      };
    },
    /**
     * ---- REPLAY + SPECTATOR CAMERAS (VR wave 2): THE RUNTIME CONTRACT ----------------------
     * The VR side (src/xr.ts / src/xrUi.ts) reads these at runtime; nothing here imports xr.ts.
     *
     *   replayInfo()  -> { playing: boolean, slowmo: number, t: number, duration: number }
     *                    playing  a replay is playing right now (the world is frozen and the
     *                             replayed truck is being posed from the footage)
     *                    slowmo   1 | 0.5 | 0.25 — the REPLAY's time scale, never the live sim's
     *                    t        footage seconds the playhead has reached
     *                    duration footage seconds this replay plays for (0 = nothing queued)
     *   replayTruck() -> { x: number, y: number, z: number, yawDeg: number } | null
     *                    the REPLAYED truck's world pose; heading in degrees, 0 = facing +Z (the
     *                    same convention `__MJ.place()` takes). null when no replay is playing.
     *   replayPose()  -> { mode, pos:{x,y,z}, look:{x,y,z}, fov } | null
     *                    the replay CAMERA's world pose (position + look-at) — a pose the VR head
     *                    can ride without ever reading `camera.position` (which in VR is local to
     *                    the xrRig). null when no replay is playing.
     *   dronePose()   -> { on, mode, pos:{x,y,z}, look:{x,y,z}, fov } — the live drone camera pose.
     *
     * Both objects are built fresh per call: these are consumer/probe calls, not per-frame engine
     * code (the replay path itself allocates nothing).
     */
    replayInfo() {
      return {
        playing: replay.playing,
        slowmo: replay.slowmo,
        t: +Math.min(replay.t, replay.duration || replay.t).toFixed(4),
        duration: +replay.duration.toFixed(4),
        /** the shot on screen right now, and whether the DIRECTOR is cutting (false = manual) */
        shot: replayCam.mode,
        auto: replayCam.auto,
      };
    },
    replayTruck() {
      if (!replay.playing) return null;
      const p = truck.root.position;
      const yaw = truckYawRad() * 180 / Math.PI;
      return { x: p.x, y: p.y, z: p.z, yawDeg: Math.round(yaw * 100) / 100 };
    },
    replayPose() {
      if (!replay.playing) return null;
      const q = replayCam.pose;
      return {
        mode: replayCam.mode,
        pos: { x: q.pos.x, y: q.pos.y, z: q.pos.z },
        look: { x: q.look.x, y: q.look.y, z: q.look.z },
        fov: +camFov.toFixed(2),
      };
    },
    dronePose() {
      const q = droneCam.pose;
      return {
        on: camMode === 'drone',
        mode: camMode,
        pos: { x: q.pos.x, y: q.pos.y, z: q.pos.z },
        look: { x: q.look.x, y: q.look.y, z: q.look.z },
        fov: q.fov,
      };
    },
    startReplay(seconds = 0) { return startReplay(seconds); },
    /**
     * THE REPLAYED TRUCK'S RUNNING GEAR AS IT IS DRAWN — the four wheel groups' local pose in the
     * truck's frame (the exact objects `ghostWheels()` writes: `position.y = -suspM` and the hub
     * quaternion that carries the recorded spin), plus the recorded frame at the playhead so a
     * probe can difference the two. Probe/consumer call (allocates a little), never per frame.
     */
    replayWheels() {
      if (!replay.playing) return null;
      const out: Array<{ y: number; q: number[]; susM: number; spin: number; steer: number }> = [];
      const rec = replay.sampleAt(replay.t);
      const groups: any[] = [];
      try {
        truck.root.traverse((o: any) => {
          const nm = String((o && o.name) || '');
          if (nm !== 'wheel-glb' && nm !== 'wheel-procedural') return;
          // the hub GROUP is the ancestor whose own parent is the truck root (ghostWheels writes
          // its position.y and readHubs() writes its quaternion)
          let g = o.parent;
          while (g && g.parent && g.parent !== truck.root) g = g.parent;
          if (g && groups.indexOf(g) < 0) groups.push(g);
        });
      } catch { /* not built yet */ }
      for (let i = 0; i < 4; i++) {
        const g = groups[i];
        out.push({
          y: g ? +g.position.y.toFixed(5) : NaN,
          q: g ? [g.quaternion.x, g.quaternion.y, g.quaternion.z, g.quaternion.w] : [0, 0, 0, 1],
          susM: rec ? rec.susp[i] : NaN,
          spin: rec ? rec.spin[i] : NaN,
          steer: rec ? rec.steer[i] : NaN,
        });
      }
      return out;
    },
    /**
     * THE REPLAYED TRUCK'S BODY AS IT IS DRAWN, against the footage it is drawn from — the probe
     * handle for the shell. `panels` is what the shell is showing right now (stage, wear, webs,
     * cut, cutArea per panel), `rec` is the SAME panel set read back out of the ring at the
     * playhead, and `debris` are the loose pieces the shell has with the recorded pose for each.
     * A probe differences the two: `panels[i].stage == rec[i].stage` and `|wear - wear| <= 1/15`
     * at every sampled playhead is what "the body at time t is the body that was there at t" means.
     * Also reports the ring's own size (bytes, bytes/frame) so a report can quote them.
     */
    replayBody() {
      const st = shellState();
      const rec = replay.sampleAt(replay.t);
      const dSt = shellDebrisState();
      return {
        playing: replay.playing,
        t: +replay.t.toFixed(4),
        duration: +replay.duration.toFixed(4),
        panels: st ? st.panels.map((p) => ({ id: p.id, stage: p.stage, wear: p.wear, webs: p.webs, cut: p.cut, cutArea: p.cutArea })) : [],
        rec: rec ? Array.from(rec.panels).map((b) => ({ stage: Math.floor(b / 16), wear: +(((b % 16) / 15).toFixed(4)) })) : [],
        recLinkSteer: rec ? +rec.linkSteer.toFixed(4) : 0,
        linkSteer: +damageModel.effects.linkSteer.toFixed(4),
        debris: dSt.map((d) => ({ panel: d.panel, x: d.x, y: d.y, z: d.z, settled: d.settled })),
        recDebris: rec ? Array.from({ length: 8 }, (_, i) => (rec.debris[i * 8] > 0.5
          ? { slot: i, x: +rec.debris[i * 8 + 1].toFixed(2), y: +rec.debris[i * 8 + 2].toFixed(2), z: +rec.debris[i * 8 + 3].toFixed(2) }
          : null)).filter((v) => v !== null) : [],
        footage: { frames: replay.frames, seconds: +replay.footageSec.toFixed(4), bytes: replay.bytes, bytesPerFrame: REPLAY_FRAME_FLOATS * 4 + REPLAY_SHELL_BYTES + REPLAY_TIME_BYTES },
      };
    },
    /**
     * THE FOOTAGE the ring buffer is holding right now (probe/UI): recorded frames, the seconds
     * they cover, the ring's capacity, the buffer's size in bytes and the cue sheet the director
     * cuts on. `events` are the detected air / land / fast / stop / reset cues, footage seconds
     * from the start of the run.
     */
    footage() {
      const ev: { t: number; kind: string; mag: number }[] = [];
      for (let i = 0; i < replay.eventCount; i++) {
        const e = replay.events[i];
        ev.push({ t: +e.t.toFixed(2), kind: e.kind, mag: +e.mag.toFixed(2) });
      }
      return {
        frames: replay.frames,
        // FOOTAGE seconds the ring holds: the sum of the step lengths it was recorded at, NOT
        // frames / 120 (that read 1.50 s for a 3.00 s run at 60 Hz — the same 2x the playback had)
        seconds: +replay.footageSec.toFixed(2),
        capacitySec: replay.capacitySec,
        bytes: replay.bytes,
        events: ev,
      };
    },
    /**
     * Advance the replay by `dt` seconds on the REAL replay path (headless: requestAnimationFrame
     * does not tick, so nothing would move the playhead otherwise). Renders one frame, exactly
     * like a live replay frame. Returns replayInfo() after the step.
     */
    replayFrame(dt = 1 / 60) { playReplayFrame(dt); return { playing: replay.playing, slowmo: replay.slowmo, t: replay.t, duration: replay.duration }; },
    /**
     * Run ONE live camera update — the same `updateCamera()` call stepFrame makes every frame.
     * Headless: requestAnimationFrame does not tick in the probe environment, so this is how a
     * script drives the chase / onboard / DRONE camera by hand. Returns what the lens now is.
     */
    cameraTick(dt = 1 / 60) {
      updateCamera(dt);
      const p = camera.position;
      return { mode: camMode, fov: +camera.fov.toFixed(2), x: p.x, y: p.y, z: p.z };
    },
    /** End a running replay now (the banner clears and the live camera comes straight back). */
    stopReplay() { if (replay.playing) endReplay(); return replay.playing; },
    /** Replay slow motion: 1 / 0.5 / 0.25 (the REPLAY's clock only — the sim is never slowed). */
    setSlowmo(v: number) { const s = replay.setSlowmo(v); replayBannerWant = replayBannerFor(); if (replay.playing) setReplayBanner(replayBannerWant); return s; },
    cycleSlowmo() { return cycleReplaySlowmo(); },
    /** The replay camera: which shot, the DIRECTOR switch, and the two ways to change it. */
    replayCam: {
      get mode() { return replayCam.mode; },
      modes: REPLAY_CAM_MODES.slice() as ReplayCamMode[],
      /** The DIRECTOR (auto cuts). false the moment the player picks a shot by hand. */
      get auto() { return replayCam.auto; },
      setAuto(on: boolean) { const r = replayCam.setAuto(on); if (replay.playing) { replayShotShown = replayCam.mode; replayBannerWant = replayBannerFor(); setReplayBanner(replayBannerWant); } return r; },
      set(m: ReplayCamMode) { const r = replayCam.set(m); replayBannerWant = replayBannerFor(); if (replay.playing) setReplayBanner(replayBannerWant); return r; },
      cycle() { return cycleReplayCam(); },
    },
    /** The SPECTATOR / drone camera (the live 'drone' camera mode). A camera, never autopilot. */
    drone: {
      get on() { return camMode === 'drone'; },
      set(on: boolean) { return setDroneCam(on); },
      toggle() { return toggleDroneCam(); },
      /** Retune the drone live (radius m, height m, drift rad/s) — probes and tuning. */
      tune(o: { radius?: number; height?: number; rate?: number } = {}) {
        if (typeof o.radius === 'number') droneCam.radius = Math.max(4, Math.min(60, o.radius));
        if (typeof o.height === 'number') droneCam.height = Math.max(1.5, Math.min(40, o.height));
        if (typeof o.rate === 'number') droneCam.rate = Math.max(-1, Math.min(1, o.rate));
        return { radius: droneCam.radius, height: droneCam.height, rate: droneCam.rate };
      },
    },
    replay, fireworks,
    /**
     * THE REPLAY TRANSPORT (the bar's buttons, the pad's Back / D-pad rows and the V/K/,/./M keys
     * all call the same functions — this is the probe handle for them, and the safe way to drive
     * a replay headlessly). `state()` is what src/replayUi.ts paints from.
     */
    replayTransport: {
      state: () => replayBarState(),
      /** START / STOP (V, the bar's chip, the scorecard's WATCH REPLAY). */
      toggle: () => { replayToggle(); return replay.playing; },
      /** WATCH THIS RUN (the end-of-run doorway) — whole run, never opens over an overlay. */
      watchRun: () => watchRunReplay(),
      end: () => endReplay(),
      /** PLAY / PAUSE — a paused replay keeps the world frozen (see replayPaused). */
      playPause: () => replayTogglePlay(),
      paused: () => replayPaused(),
      step: (dir: number) => replayStep(dir),
      seek: (seconds: number) => replaySeek(seconds),
      scrub: (frac: number) => replayScrub(frac),
      slowmo: () => replaySlowmoStep(),
      nextShot: () => { replayNextShot(); return replayCam.mode; },
      /** Every tappable control's box right now (id → [l,t,r,b]) — the layout probes read this. */
      boxes: () => replayBar.boxes(),
    },
    keyAction(a: 'steerMode' | 'camera' | 'reset') { inputs['emit'](a); },

    // ---- optional sibling systems: tuning store / panel, garage (headless hooks) ----
    /** Current tuning as the truck reports it (null when nothing was applied). */
    tuning() { return (truck as any).getTuning ? (truck as any).getTuning() : null; },
    /** Patch the live tune (store when present, else straight onto the truck); returns it. */
    applyTuning(patch: any = {}) {
      patchTuning(patch);
      return (truck as any).getTuning ? (truck as any).getTuning() : currentTuning();
    },
    /** Open the garage overlay; resolves true when it opened, false when unavailable. */
    openGarage(opts: any = {}) { return openGarageOverlay(opts); },
    openTuning() { return setTuningPanel(true); },
    closeTuning() { return setTuningPanel(false); },
    /** Which optional modules exist / have loaded, plus the two overlay flags. */
    get siblings() {
      const present = (k: SiblingKey) => typeof siblingLoaders[SIBLING[k]] === 'function';
      return {
        available: {
          tuning: present('tuning'), tuningUi: present('tuningUi'),
          garage: present('garage'), trucks: present('trucks'), careerUi: present('careerUi'),
        },
        loaded: {
          tuning: siblingModules.get(SIBLING.tuning) != null,
          tuningUi: siblingModules.get(SIBLING.tuningUi) != null,
          garage: siblingModules.get(SIBLING.garage) != null,
          trucks: siblingModules.get(SIBLING.trucks) != null,
          careerUi: siblingModules.get(SIBLING.careerUi) != null,
        },
        tuningStoreAttached: tuningStore != null,
        garageOpen,
        tuningPanelOpen,
      };
    },
  };

  // RACE handle for the headless checks: `window.__RACE = { start, state, bracket, skipToRound,
  // finishForTest, exit, rematch }`. It reaches the physics through __MJ.stepSim / __MJ.place, so
  // a scripted "player run" is the same fixed-step path the live loop uses.
  (window as any).__RACE = installRaceHandle(race, {
    stepSim: (n: number, input?: any) => (window as any).__MJ.stepSim(n, input),
    place: (x: number, y: number, z: number, yawDeg?: number) => (window as any).__MJ.place(x, y, z, yawDeg),
    groundY: (x: number, z: number) => terrainYAt(x, z),
  });

  // MULTIPLAYER handle for the two-device checks: `window.__NET`. Everything the lobby buttons do
  // is reachable here, so a scripted test drives exactly the same code the thumb does.
  (window as any).__NET = {
    api: netplay,
    session: netplay.session,
    open() { netplay.open(); return netplay.view(); },
    close() { netplay.close(); return netplay.view(); },
    host(code?: string) { netplay.session.host(code); netplay.open(); return netplay.view(); },
    join(code: string) { const ok = netplay.session.join(code); netplay.open(); return { ok, view: netplay.view() }; },
    setMode(m: 'freestyle' | 'race' | 'skills') { netplay.session.setMode(m); return netplay.view(); },
    start() { netplay.session.startMatch(); return netplay.view(); },
    next() { const ok = netplay.session.nextRound(); return { ok, view: netplay.view() }; },
    rematch() { netplay.session.rematch(); return netplay.view(); },
    leave() { netplay.session.leave(); return netplay.view(); },
    view() { return netplay.view(); },
    stats() { return netplay.stats(); },
    tick() { netplay.tick(performance.now()); return netplay.stats(); },
    resume() { const ok = netplay.resume(); return { ok, view: netplay.view() }; },
    // ---- THE N-PLAYER ROOM (additive; the 2-device calls above are unchanged) ----------------
    /** READY: join / leave the freestyle queue and the race seeding (the host is always ready). */
    ready(on = true) { netplay.session.setReady(on); return netplay.view().lobby; },
    /** The room as `__NET.view().lobby` shows it — roster, queue, /30 board, seed, bracket. */
    lobby() { return netplay.view().lobby; },
    /** Feed a message straight into the session, as the broker would (synthetic peers in tests). */
    inject(text: string) { (netplay.session as any).onText(text); return netplay.view().lobby; },
    /** End the local run right now (scripted freestyle/skills tests: a full run is not needed). */
    endRun(seconds = 0) {
      const g: any = game;
      // a 2-WHEEL SKILLS section's clock is the skills clock (src/skills.ts), not the run tracker's
      if (seconds > 0) {
        if (g.skillsMode) g.skills.clockUsed = seconds;
        else g.stats.clockUsed = seconds;
      }
      g.endRun('clock', 'time up');
      return netplay.view();
    },
  };

  // BUILD IDENTITY: paint the stamp on the menu + in the pause sheet, publish `__VERSION__`, then
  // (a beat after boot, on foreground, on reconnect) ask version.json whether a newer build is
  // published. Silent when it matches and silent when it fails — see src/version.ts.
  initVersion();

  // PWA service worker (needs HTTPS or localhost; LAN http dev stays offline-free)
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('[sw]', e));
  }

  // Everything between the warm-up and here is cheap (HUD, race handle, picker, audio wiring) but
  // it is the same synchronous run: one beat and one yield before the menu comes up, so the
  // watchdog gets a real 'menu ready' beat immediately before `done()` stops its clock.
  bootStage(`menu wired (${bootElapsed()} ms)`);
  await yieldToUi();
  document.body.classList.add('ready');
  progress(100, 'ready');
  // Tell the inline watchdog the game is up: it stops its clock, keeps the splash down (class +
  // display:none) and clears any boot banner. Keeping the classList line above as well means a
  // page served from an old cache without the watchdog still dismisses the splash.
  bootGuard()?.done();
  // A track that failed to build last boot dropped the game back to this one: say so, then forget
  // the note so the next reload is clean. The player can re-pick the failed track in TRACKS.
  const priorFail = readTrackFailure();
  clearTrackFailure();
  if (priorFail && priorFail.id !== (track?.id ?? trackId)) {
    bootGuard()?.banner(true, 'track failed to load',
      `${priorFail.id} could not be loaded, so ${track ? trackDisplayName(track, trackId) : trackId} is loaded instead. Pick it again in TRACKS to retry.`,
      priorFail.reason);
  }
  const hint = document.getElementById('hint');
  setTimeout(() => { if (hint) hint.style.opacity = '0.25'; }, 9000);

  /**
   * Await every TEXTURE the player can see on the track at spawn, then push each one onto the
   * GPU — all of it behind the splash, before the first frame.
   *
   * Two classes of texture arrive here:
   *   - the track's own surface maps (assets/tex/track/dirt_*.jpg, apron_*.jpg): they REPLACE the
   *     generic 1k sets the arena materials were seeded with, so before this the dirt on screen
   *     swapped texture a second or two after the splash came down (measured: the terrain mesh
   *     was still showing `brown_mud_diff_2k` when the player could see it, and the apron had no
   *     map at all);
   *   - the arena's shared PBR sets (dirt, concrete, steel, rubber — the stadium and the props).
   *
   * `renderer.initTexture(t)` forces the upload NOW (it calls three's `setTexture2D`, which
   * decodes and uploads the image synchronously) instead of leaving it to whichever material the
   * first frame happens to draw. That is the difference between "the texture has arrived" and
   * "the texture is on the GPU": a texture that is loaded but not yet uploaded still costs a
   * decode stall on the frame that first uses it, and a mesh the first frame culls would not have
   * its map ready when the camera swings onto it.
   *
   * Bounded on purpose: `awaitTrackMaps` / `awaitMaterialTextures` settle on a 404 as well (the
   * fallback map stays), so a missing JPEG is a warning, never a hung boot.
   */
  async function settleSpawnTextures(): Promise<number> {
    const beat = setInterval(() => {
      const t = trackMapProgress();
      const m = materialTextureProgress();
      const total = t.total + m.total;
      const pending = t.pending + m.pending;
      if (total > 0 && pending > 0) {
        const done = total - pending;
        bootBar(bootStageBase() + 3 * (done / total), `loading track textures ${done}/${total}…`);
      }
    }, 250);
    let ms = 0;
    const t0 = performance.now();
    try {
      await Promise.all([awaitTrackMaps(), awaitMaterialTextures()]);
    } finally {
      clearInterval(beat);
      ms = performance.now() - t0;
    }
    // the paint layer's atlases (its promise settled inside `arena.ready`): the same upload
    const decals: any = await arena.decals.catch(() => null);
    let uploaded = 0;
    const push = (t: any): void => {
      if (!t || !t.image) return;
      try { renderer.initTexture(t); uploaded++; } catch { /* an upload that fails is not a dead boot */ }
    };
    for (const t of trackMapList()) push(t);
    for (const t of materialTextureList()) push(t);
    const atlas = decals && Array.isArray(decals.atlasTextures) ? decals.atlasTextures : [];
    for (const t of atlas) push(t);
    console.info('[boot] spawn textures in and on the GPU', {
      uploaded, trackMaps: trackMapList().length, sceneSets: materialTextureList().length,
      atlases: atlas.filter((t: any) => !!t).length, waitedMs: Math.round(ms), atMs: bootElapsed(),
    });
    bootStage(`textures on the GPU (${uploaded} uploaded)`);
    return uploaded;
  }

  /**
   * The crush wrecks and the optional Cookies pack — 20 wrecked cars standing on the dirt the
   * menu camera orbits, so they are part of the boot now instead of an after-the-first-frame
   * pop-in. Their GLBs have been downloading since the top of main() and the arena already holds
   * the layout from the track's vehicles.json; `arena.wrecks.register` builds the wrecks with the
   * models in hand (the same call the arena makes inside `ready` when it is not deferred).
   *
   * A wreck or a pack that cannot be built is ONE console warning and a field without it — never
   * a failed boot.
   */
  async function attachWrecks(): Promise<{ wrecks: number; cookies: number; models: number }> {
    const out = { wrecks: 0, cookies: 0, models: 0 };
    try {
      const models = await carModelsPromise;
      out.models = models.length;
      bootStage(`wreck models in (${out.models})`);
      const wrecks = arena.wrecks.register(models);
      out.wrecks = wrecks.length;
      const cookies = await arena.wrecks.cookies;
      out.cookies = cookies.length;
      console.info('[boot] wrecks attached', {
        wrecks: out.wrecks, cookies: out.cookies, models: out.models, atMs: bootElapsed(),
      });
    } catch (e) {
      console.warn('[boot] the crush wrecks could not be built — the field plays without them', e);
    }
    return out;
  }

  // MULTIPLAYER: a pairing saved in sessionStorage means this page load was a track switch (the
  // guest following the host onto its track) or a tab restore — rejoin the same room.
  try { netplay.resume(); } catch (e) { console.warn('[net] could not resume the room', e); }

  // CAREER: build the overlay (src/careerUi.ts) now that the splash is down and the menu is live,
  // and — when this boot followed a career track switch — RE-OPEN it on the running event (see
  // CAREER RESUME above). Never awaited: a slow or missing module must not hold the first frame.
  void wireCareerUi().catch((e) => console.warn('[career] overlay wiring failed', e));

  // TUNING / SETTINGS: load the panel now that the menu is live, so its edge tab (Graphics,
  // Mechanical damage, ERASE CAREER DATA) is on the menu from the first frame instead of only
  // after the first 'T' or Garage → TUNE tap. Never awaited: the tab mounts itself when it lands.
  void loadSibling('tuningUi').catch(() => null);

  frame();
  // NOTHING IS DEFERRED PAST THE FIRST FRAME ANY MORE. The wrecks, the Cookies pack, the track's
  // paint layer and its dirt / apron maps are all awaited above and uploaded to the GPU before
  // the splash is lifted, so the first frame the player can see is the whole, painted track. What
  // still settles later is pure UI (the career overlay, the tuning panel), never on the critical
  // path, and the audio bank is decoded on the first gesture (no AudioContext before one).
}

main().catch((e) => {
  const failed = selectedTrackId();
  bootFail(e, failed);
  // A track that cannot be built must not brick the game: remember why, drop back to the shipped
  // track and reload once per tab. The next boot shows the note in the banner (see the tail of
  // main()), so the player is never left on a splash with nothing to tap.
  if (failed !== DEFAULT_TRACK_ID && !fallbackTried()) {
    markFallbackTried();
    rememberTrackFailure(failed, firstLine(e));
    setSelectedTrackId(DEFAULT_TRACK_ID);
    if (typeof location !== 'undefined') location.reload();
  }
});
