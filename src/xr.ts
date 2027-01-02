/**
 * xr.ts — THE VR COCKPIT: a seated WebXR `immersive-vr` session in the driver's seat of a real
 * Monster Jam truck.
 *
 * What the player asked for: "I would also like to support VR headsets with this so that you can go
 * first person and look around and it be really realistic", and then: "Make sure the cab is identical
 * to what a real monster truck looks like." Everything below is in service of one idea: **you are
 * sitting where the driver sits, in the cockpit those trucks actually have, at 1:1 metres, and your
 * own neck does the looking.**
 *
 * ---------------------------------------------------------------------------------------------
 * 1. THE RIG — where the stereo camera lives
 * ---------------------------------------------------------------------------------------------
 *   scene
 *     └─ xrRig        position = truck.root.position + truck.quaternion * eye
 *        │            quaternion = truck.root.quaternion * Ry(180°)   (the camera looks down -Z,
 *        │            the truck's nose is +Z, exactly the flip updateCamera()'s onboard branch does)
 *        ├─ xrYaw     the RECENTRE offset: Ry(-headYaw) so "straight ahead" is the truck's nose
 *        │   └─ camera  ← three's WebXRManager overwrites this camera's LOCAL transform with the
 *        │                raw head pose every frame (updateUserCamera), so the camera stays a child
 *        │                and the RIG is what moves: the truck's roll/pitch/jolt carries the head
 *        │                with it and the headset's 6DoF pose is applied inside that frame.
 *        │                (the helmet visor and the comfort vignette are children of the CAMERA —
 *        │                head-locked; and free in the flat game, where the camera has no parent and
 *        │                so its children are never in the scene graph)
 *        └─ cabBody   THE DIEGETIC CAB (src/xrCab.ts), authored in the TRUCK's body space:
 *                     position = (0, -eyeY, +eyeZ), rotation = Ry(180°) — the exact inverse of the
 *                     rig's own body→rig mapping, so every number in src/xrCab.ts is in the same
 *                     coordinates as src/chassisDetail.ts (the truck's own cockpit blockout).
 *
 * THE EYE IS NOT WHERE THE FLAT ONBOARD CAMERA IS, AND HERE IS WHY. The flat game's driver's eye is
 * CAM_EYE_Y = 1.63, CAM_EYE_Z = 0.80 (src/main.ts). It was tuned as a CAMERA — "the deepest eye
 * position the body allows without the cowl/roll-bar cutting the frame in half" — and measured
 * against the truck's own cockpit it is not a driving position at all:
 *   · the seat backrest's front face is at z = 0.34, so an eye at 0.80 floats 0.46 m in front of the
 *     seat (a seated eye is 0.20-0.28 m ahead of the seat back);
 *   · the steering wheel hub is at z = 0.76, i.e. 4 cm BEHIND an eye at 0.80 — the wheel is under
 *     your chin rather than in front of you;
 *   · the roll cage's roof rails are at y = 1.50-1.62, i.e. BELOW an eye at 1.63, so the roof tubes
 *     cross the windscreen at eye level. That is the "cutting the frame in half" the previous pass
 *     was fighting: the cage was not the problem, the eye height was.
 * The real driving position derived from those same numbers — and confirmed by the reference photos,
 * where the driver's helmet sits just under the bars with the wheel almost touching the chest — is
 * (0, 1.43, 0.52): 0.18 m ahead of the seat back, 0.14 m under the roof rails, 0.31 m from the wheel
 * hub, 0.51 m from the dash, 0.66 m from the pedals. That is CAB_EYE_Y / CAB_EYE_Z in src/xrCab.ts,
 * and the deltas below apply the difference to whatever eye main.ts passes — so the flat camera is
 * untouched (it keeps 1.63 / 0.80 for the onboard view) and VR sits in the seat.
 * The clean one-line version, for src/main.ts's `new VrMode({...})`: pass `eyeY: CAB_EYE_Y, eyeZ:
 * CAB_EYE_Z` (imported from src/xrCab.ts) instead of CAM_EYE_Y / CAM_EYE_Z; the deltas then
 * self-cancel (they are detected and not applied twice). See docs/VR-CAB-REFERENCE.md §11.
 *
 * SCALE IS 1:1 AND STAYS 1:1. The world is authored in metres. The head pose is added at scale 1,
 * the cab is real geometry at real distances, so a 1.7 m person in a 3.2 m-tall truck gets a
 * 3.2 m-tall view. The IPD is the headset's own; nothing here touches it.
 *
 * REFERENCE SPACE: `local`, because origin ≈ the viewer's head when the space was created, so "the
 * rig is at the driver's eye" is literally true and the head's translations are LEANING in the seat.
 * `local-floor` is the fallback (the rig then compensates with SEATED_HEAD_M).
 *
 * RECENTRE: the runtime's own recentring re-zeroes the reference space yaw and this module ALSO
 * re-zeros its own offset on the left thumbstick click: `recentre()` reads the head's yaw back out
 * of the camera's local quaternion and sets `xrYaw.rotation.y = -yaw`. It runs once automatically
 * on the first rendered XR frame after entering.
 *
 * ---------------------------------------------------------------------------------------------
 * 2. RENDERING — what is given up
 * ---------------------------------------------------------------------------------------------
 * `renderer.xr.enabled = true` at construction (it costs the flat path nothing: `isPresenting` is
 * false, so WebGLRenderer's XR branch is a flag test).
 *
 * THE FRAME LOOP: the flat loop stays `requestAnimationFrame(frame)` in src/main.ts. While a session
 * is live src/main.ts returns early from it and three drives the frames:
 * `renderer.xr.setAnimationLoop(cb)` — the WebXRManager's own loop, whose rAF context is the
 * XRSession, so `cb(time, xrFrame)` runs once per HEADSET frame. (NOT `renderer.setAnimationLoop`,
 * which also arms the renderer's internal window rAF loop and double-ticks the sim.)
 *
 * POST-PROCESSING IS BYPASSED IN VR: the composer renders to a single target and cannot be pointed
 * at the XR swapchain, and bloom + SMAA are ~20 fullscreen passes per eye. So while presenting,
 * `render()` in src/main.ts calls `renderer.render(scene, camera)`. What is lost: bloom (nothing
 * glows) and SMAA (the XR layer's own MSAA replaces it). What is NOT lost: the ACES tone map and the
 * sRGB encode (three applies both to the XR render target).
 *
 * ---------------------------------------------------------------------------------------------
 * 3. COMFORT — the seated-cockpit rules, and which ones this implementation keeps
 * ---------------------------------------------------------------------------------------------
 *   · SEATED, NO PLAYER LOCOMOTION. The rig is fixed to the truck's seat; the player's own
 *     locomotion is the truck's. No thumbstick teleport or smooth locomotion: it is not what a
 *     cockpit is.
 *   · NO ARTIFICIAL CAMERA SHAKE. The flat chase camera's landing kick (CAM_SHAKE_MAX = 0.16 m of
 *     random position jitter plus a roll jitter, decaying at 7/s) is Nausea Source #1 in a headset,
 *     so it is CUT TO ZERO in VR — the rig copies the truck's pose and nothing else. MEASURED: with
 *     the comfort shake at any value the eye's world position still follows the truck's rigid pose
 *     exactly (the option drives the CAB's rattle, never the view). What the player still gets is
 *     the honest one: the truck's real suspension jolt, which moves the camera because the truck
 *     moved.
 *   · NO FORCED CAMERA ROTATION. Nothing yaws, pitches, rolls or auto-centres the view. The
 *     harness G-lean pitches the CAB up to 3 deg under acceleration; the eye does not move.
 *   · ROLLOVER: the flat game's rollover assist writes a real body pose (physics, not camera), and
 *     the auto-RESET it can end in is a teleport — that is mapped to the right controller's B button
 *     so the reset is in the player's hands. An optional VIGNETTE fades in while the truck is
 *     genuinely on its side or its roof (src/xrComfort.ts).
 *   · ONE CAMERA ONLY: the driver's eye. The chase camera has no meaning in VR, so `camMode` is
 *     ignored while presenting and the player's flat choice is untouched.
 *
 * ---------------------------------------------------------------------------------------------
 * 4. THE CAB AND THE INSTRUMENTS
 * ---------------------------------------------------------------------------------------------
 * src/xrCab.ts builds the cockpit from docs/VR-CAB-REFERENCE.md: the merged shell, the steering wheel
 * that turns with the front steer, the dog-legged gear lever that moves with the gearbox, the
 * upright rear-steer handle that moves with the rear axle, the line-lock lever, the fire pull, the
 * extinguisher, the harness, the footwell and the two gloved fists on the wheel. Six meshes (see the
 * stats in `status().cab`), 1:1, VR only.
 *
 * The instrument panel REPLACES the old 4 Hz DOM-derived strip: a 0.46 x 0.23 m quad on the dash
 * with a 1024x512 CanvasTexture carrying an AutoMeter-style TACHOMETER (0-8000 rpm, the red zone
 * from the 7,600 rpm limiter and a flash when the limiter actually cuts), the digital speed, the
 * gear, the run clock, the steer mode + rear-axle readout, and the race banner (a 5-second penalty
 * for a missed ramp or an out-of-lane excursion, or the rollover prompt). It is repainted at
 * PANEL_HZ = 10 Hz MAX, never per frame, and only while a session is live. `?vrdash=0` (or
 * `__MJ.vr.setDash(false)`) turns the readout off; the flat game's own DOM HUD (#hud) is untouched.
 *
 * ---------------------------------------------------------------------------------------------
 * 5. INPUT — the two hand controllers, and the keyboard / pad that already work
 * ---------------------------------------------------------------------------------------------
 * Read once per XR frame from `session.inputSources` (no allocation: fixed scratch arrays) and
 * written into `inputs.xr` — the SAME Inputs object src/inputs.ts feeds from the keyboard, the
 * touch pad and the gamepad, so every assist, the gearbox, the reverse-lock and the 4WS logic are
 * untouched and behave identically.
 *
 *   LEFT  thumbstick X     front-axle steer        (the left stick of a pad, in VR)
 *   RIGHT thumbstick X     rear-axle steer         (the pad's right stick → Inputs.rearSteer)
 *   RIGHT trigger          throttle                (forward, 0..1)
 *   LEFT  trigger          brake → REVERSE         (forward -1, so the game's own lock-up-and-throw
 *                                                   into reverse sequence runs, exactly like 'S')
 *   either GRIP (squeeze)  handbrake
 *   LEFT  thumbstick click RECENTRE (re-zero the head yaw)
 *   LEFT  A/X (primary)    SHIFT UP                (the same src/shift.ts path the pad bumpers use)
 *   LEFT  B/Y (secondary)  SHIFT DOWN
 *   RIGHT thumbstick click cycle the steer mode (FWD / 4WS / CRAB)
 *   RIGHT B/Y (secondary)  RESET the truck (the 'R'/'reset' action)
 *   RIGHT A/X (primary)    toggle the instrument panel
 * ONE controller only: its trigger is the throttle, its stick steers the front axle, its grip is the
 * handbrake, its thumbstick click recentres.
 *
 * THE SHIFT PATH IS src/shift.ts'S OWN. `shiftUp()` / `shiftDown()` are the exact functions the pad
 * bumper path and the on-screen shifter call, so the dead time (GEAR_SWITCH_TIME + CLUTCH_RELEASE_
 * TIME = 0.07 + 0.06 s), the reverse gate and the box's own behaviour are identical. In MANUAL they
 * shift; in AUTO they do nothing, which is exactly what the keyboard's Q/E do. (The PAD bumpers also
 * wake a manual box on the first press, and that wake lives in a module-private function in
 * src/shift.ts that this file cannot call — the one-line export is reported rather than taken:
 * `export function padShift`. If a later pass exports it, this file already prefers it.)
 * Optional HAND STEERING (default OFF): hold a grip and roll the controller like a wheel. It reads
 * the controller's GRIP POSE out of the XrFrame (getPose(gripSpace, ref)) and converts the roll
 * about the rig's forward axis into the same `inputs.xr.steer` number, so the wheel mesh, the truck
 * and the assists all follow it.
 *
 * A CONNECTED GAMEPAD STILL WORKS IN VR: src/inputs.ts prefers the gamepad while it is producing
 * input and falls back to the VR controllers when it is idle.
 *
 * ---------------------------------------------------------------------------------------------
 * 6. PERFORMANCE — the VR tier, and what the cockpit costs
 * ---------------------------------------------------------------------------------------------
 * Entering VR applies a preset OVERRIDE through src/quality.ts (`setPresetOverride`, the manager's
 * own supported hook — the player's GRAPHICS setting is not modified, so leaving VR restores exactly
 * the preset they had):
 *
 *   bloom / smaa        off   — the composer is bypassed anyway
 *   shadowsEnabled      off   — the depth pass is the single biggest item in a flat frame
 *   crowdFraction       0.15  — 56-triangle instanced spectators, the biggest vertex load
 *   dustFraction        0.30  — the dust point sprites
 *   detailLod           2     — the Low rung
 *   propCull            40 m  — static props / wrecks beyond 40 m are not drawn
 *   stepHz              60    — half the physics bill per frame
 *   dynamicResolution   off   — the XR layer owns the resolution, not the page scaler
 *
 * ADAPTIVE RESOLUTION (§7 below) then trims the tier live from the measured frame time.
 *
 * NOTHING HERE COSTS THE FLAT PATH ANYTHING. Every allocation in this module happens in the
 * constructor (the rig, the cab meshes, the panel canvas/texture/material, the two overlays) — none
 * of them is in the scene until a session starts, and the overlays are children of a camera that has
 * no parent in the flat game. `readFrame()` and `noteRendered()` are only called from the XR loop;
 * `updateRig()` only from the presenting branch of src/main.ts's camera update; `setDash()` is three
 * field writes behind one boolean. No rAF hook, no resize hook and no input hook was added.
 *
 * ---------------------------------------------------------------------------------------------
 * 7. ADAPTIVE RESOLUTION — holding the headset's frame rate
 * ---------------------------------------------------------------------------------------------
 * MEASURED, and it decides the design: **three.js r187 cannot change the eye swapchain size during a
 * session.** `renderer.xr.setFramebufferScaleFactor()` warns "Cannot change framebuffer scale while
 * presenting" and returns (WebXRManager.js:290-294), and the manager caches its layer in closure
 * variables (`glBaseLayer` / `glProjLayer`) that `getBaseLayer()` returns — a fresh
 * `session.updateRenderState({ baseLayer: new XRWebGLLayer(...) })` is therefore seen by the runtime
 * and NOT by three, whose per-frame `getViewport()` would still come from the old layer. This module
 * PROBES that at runtime instead of trusting the note (see `tryLiveScale`): it swaps, checks whether
 * `renderer.xr.getBaseLayer()` followed, and reverts within the same frame if it did not.
 *
 * So the resolution scale is a PRE-SESSION lever, and the adaptive system uses the levers that DO
 * work live, in this order:
 *   1. FIXED FOVEATION (renderer.xr.setFoveation → the layer's `fixedFoveation`, read by the runtime
 *      every frame): 0.80 by default, trimmed up to 1.00 when the frame is over budget and down to
 *      0.60 when there is headroom. Free pixels, no reallocation, imperceptible in the periphery.
 *   2. THE VR PRESET (quality.setPresetOverride): crowdFraction 0.15 → 0.08, dustFraction 0.30 →
 *      0.15, propCull 40 → 25 m. Fewer draw calls, live.
 *   3. THE NEXT SESSION'S FRAMEBUFFER SCALE: the one lever that actually changes the pixel count is
 *      remembered. If the session ran over budget the learned scale (localStorage `mj-vr-fs-v1`)
 *      drops by 0.1 for the NEXT session; with headroom it climbs by 0.05 (clamped 0.60..1.00). On
 *      a real headset that means one re-entry to settle, and it never oscillates inside a run.
 * Hysteresis: a decision is taken no more often than ADAPT_MIN_CHANGE_MS (900 ms), only after
 * consecutive windows agree, and with separate down/up thresholds (over 82 % of the frame period,
 * headroom under 55 %) so it cannot hunt. Everything it did is on the probe: `status().adaptive`.
 *
 * ---------------------------------------------------------------------------------------------
 * 8. GATING — never a dead button
 * ---------------------------------------------------------------------------------------------
 * `probe()` asks `navigator.xr.isSessionSupported('immersive-vr')` and the VR entry is ONLY shown
 * when that resolves true; on iOS and on a desktop with no headset it resolves false, so the menu
 * tile stays hidden and the pause row is not offered. `requestSession` is only ever called from the
 * click handler itself, because entering VR must be a user gesture.
 */
import * as THREE from 'three';
import type { Inputs } from './inputs';
import type { QualityManager } from './quality';
import { VrCab, CAB_EYE_Y, CAB_EYE_Z } from './xrCab';
import { VrUiLayer } from './xrUi';
import {
  VrHaptics, HAPTIC_RPM, HAPTIC_KICK, HAPTIC_IMPACT, HAPTIC_RUMBLE, HAPTIC_SLIP,
  HAPTIC_NAMES, HAND_LEFT, HAND_RIGHT, HAND_BOTH,
} from './xrHaptics';
import {
  buildOverlays, loadVrComfort, saveVrComfort, readVrComfortParams, sanitizeComfort,
  VR_COMFORT_DEFAULTS, SEAT_LIMIT,
} from './xrComfort';
import type { VrComfortState, VrOverlays } from './xrComfort';
import * as ShiftMod from './shift';

// ------------------------------------------------------------------------------------------------
// The VR quality tier — see §6. Every field is a QualityPreset field (src/quality.ts).
// ------------------------------------------------------------------------------------------------
export const VR_PRESET: Record<string, any> = {
  bloom: false,
  smaa: false,
  shadowsEnabled: false,
  crowdFraction: 0.15,
  dustFraction: 0.30,
  detailLod: 2,
  propCull: 40,
  stepHz: 60,
  maxStepsPerFrame: 8,
  dynamicResolution: false,
  scaleProbe: false,
  terrainLod: 1,
  anisotropy: 8,
  // the page's pixel ratio is irrelevant while presenting (the XR layer sizes the swapchain) —
  // pinned to 1 so a preset change cannot make the flat path pay for a re-size on the way out
  pixelRatioCap: 1,
};

/** The tightened tier the adaptive system drops to when the frame rate is not holding (§7). */
const VR_PRESET_TIGHT: Record<string, any> = {
  ...VR_PRESET, crowdFraction: 0.08, dustFraction: 0.15, propCull: 25,
};

/** Framebuffer scale factor for the eye swapchain: `?vrfs=0.6..1.0` (default 0.8). */
const VR_FS_DEFAULT = 0.8;
const VR_FS_MIN = 0.6;
const VR_FS_MAX = 1.0;
/** localStorage key for the learned framebuffer scale (§7). */
const VR_FS_KEY = 'mj-vr-fs-v1';
/** Fixed foveation: the live adaptive lever. */
const VR_FOVEATION_DEFAULT = 0.80;
const VR_FOVEATION_MIN = 0.60;
const VR_FOVEATION_MAX = 1.00;
/** Nominal seated eye height above the floor for the `local-floor` fallback (metres). */
const SEATED_HEAD_M = 1.20;

/** The instrument panel's repaint rate (Hz). Never per frame. */
const PANEL_HZ = 10;
const PANEL_W = 1024, PANEL_H = 256;

/** The engine's limiter (src/truck.ts TRUCK.limiter) — the tach's red zone. */
const RPM_LIMITER = 7600;
const RPM_SCALE_MAX = 8000;

/** Adaptive resolution: how often a decision may be taken, and the hysteresis band. */
const ADAPT_WINDOW_MS = 700;
const ADAPT_MIN_CHANGE_MS = 900;
/** Grace at the start of a session before the scaler may spend anything: the first seconds are
 *  shader compiles and boot noise, and the perf pass measured it burning FIVE levers (foveation to
 *  1.0, vr-tight, nextScale 0.6) in an unstressed window where 2 of 2,645 frames were over budget,
 *  leaving nothing for the throttled run that came later. */
const ADAPT_WARMUP_MS = 6000;
const ADAPT_OVER = 0.82;      // work > 82 % of the frame period = over budget
const ADAPT_HEADROOM = 0.55;  // work < 55 % = room to spend

/** The flat game's driver's eye (src/main.ts CAM_EYE_Y / CAM_EYE_Z) — what `deps.eyeY/eyeZ` are. */
const FLAT_EYE_Y = 1.63;
const FLAT_EYE_Z = 0.80;

export interface VrDeps {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  inputs: Inputs;
  quality: QualityManager;
  /** The truck's visual root — its pose is written by the game loop every frame. */
  truckRoot: THREE.Object3D;
  /** The flat game's camera eye in the truck's frame, metres (CAM_EYE_Y / CAM_EYE_Z in main.ts). */
  eyeY: number;
  eyeZ: number;
  /** main.ts: the flat animation loop must stand down (true) / stand back up (false). */
  onLoop(on: boolean): void;
  /** main.ts: the session finished (or never started) — refresh anything UI-shaped. */
  onSession(active: boolean): void;
}

/** Scratch: nothing in this module allocates per frame. */
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _e2 = new THREE.Euler(0, 0, 0, 'YXZ');
const _q2 = new THREE.Quaternion();
const _nose = new THREE.Vector3();
const _upY = new THREE.Vector3(0, 1, 0);

const clamp1 = (v: number) => (v > 1 ? 1 : v < -1 ? -1 : v);
const clampN = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
/** Thumbstick deadzone with a rescale, so a resting stick reads exactly 0. */
function dead(v: number, dz: number): number {
  if (!Number.isFinite(v)) return 0;
  const a = Math.abs(v);
  if (a <= dz) return 0;
  return Math.sign(v) * ((a - dz) / (1 - dz));
}

/** `?vrfs=0.7` — the eye swapchain scale (clamped 0.6..1.0), or -1 when the param is absent. */
function readFsParam(): number {
  try {
    const q = new URLSearchParams(location.search).get('vrfs');
    if (q === null) return -1;
    const v = Number(q);
    if (!Number.isFinite(v)) return -1;
    return clampN(v, VR_FS_MIN, VR_FS_MAX);
  } catch { return -1; }
}

/** `?vrdash=0` — the in-cab instrument panel off. */
function readDashParam(): boolean {
  try { return new URLSearchParams(location.search).get('vrdash') !== '0'; } catch { return true; }
}

/** The learned framebuffer scale from a previous session (§7), or -1 for none. */
function loadLearnedFs(): number {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return -1;
    const raw = localStorage.getItem(VR_FS_KEY);
    if (!raw) return -1;
    const v = Number(raw);
    return Number.isFinite(v) ? clampN(v, VR_FS_MIN, VR_FS_MAX) : -1;
  } catch { return -1; }
}

function saveLearnedFs(v: number): void {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return;
    localStorage.setItem(VR_FS_KEY, String(Math.round(v * 1000) / 1000));
  } catch { /* private mode */ }
}

// ------------------------------------------------------------------------------------------------
/** The VR mode: detection, the rig, the cab, the session, the controllers, the panel, haptics. */
export class VrMode {
  /** True while an XR session is presenting (three's own `xr.isPresenting` is the authority). */
  presenting = false;
  /** True when `navigator.xr.isSessionSupported('immersive-vr')` resolved true. */
  supported = false;
  /** Set once the support probe has answered (true or false). */
  probed = false;

  /** Published for the probes: how the session went, what the headset gave us. */
  readonly stats = {
    enters: 0, exits: 0, fails: 0, frames: 0,
    referenceSpace: '', framebufferScale: 0, foveation: 0,
    lastFramesMs: 0, frameMsEma: 0, slowFrames: 0,
  };

  /** The comfort switches (src/xrComfort.ts) — mutable at runtime from the pause sheet. */
  comfort: VrComfortState;

  private rig: THREE.Group;
  private yaw: THREE.Group;
  private cab: VrCab | null = null;
  private overlays: VrOverlays | null = null;
  private haptics = new VrHaptics();
  private truck: any = undefined;
  /** WORLD-SPACE UI (src/xrUi.ts): the game's screens as a panel you click with a controller ray. */
  private ui: VrUiLayer | null = null;
  private replayFollowing = false;
  private uiWarned = false;
  /** The sibling replay handle, read at RUNTIME through `window.__MJ` (no compile-time import). */
  private rpPlaying = false;
  private rpTruck: any = null;
  private lastIvMs = 0;

  // ---- the instrument panel ----
  private panelCanvas: HTMLCanvasElement | null = null;
  private panelCtx: CanvasRenderingContext2D | null = null;
  private panelTexture: THREE.CanvasTexture | null = null;
  private dashOn = readDashParam();
  /** Flat DRIVER camera has the cab parented to the truck. Never true while a session is presenting. */
  private flatDriver = false;
  private panelAt = 0;
  private panelDraws = 0;
  private panelHzPeak = 0;
  private panelWinStart = 0;
  private panelWinCount = 0;

  // ---- the numbers the panel shows (written by setDash at the HUD's rate, and by the tick) ----
  private hudSpeed = 0;
  private hudGear = 1;
  private hudClock = '--:--';
  private telRpm = 0;
  private telGear = 1;
  private telSpeed = 0;
  private telSlip = 0;
  private telSurface = 0;
  private telContact = 0;
  private limiterCut = false;
  private steerMode = 'FWD';
  private banner = '';
  private penalty = '';
  private prevGear = 0;

  // ---- the eye ----
  private eyeBaseY: number;
  private eyeBaseZ: number;
  private eyeY: number;
  private eyeZ: number;
  /** The eye the cab was last placed for (so `placeBody` runs only when it changes). */
  private cabEyeY = -1;
  private cabEyeZ = -1;

  private session: any = null;
  private refSpaceType: any = 'local';
  private floorOffset = 0;
  /** Head yaw to zero on the next rig update (the auto-recentre on the first rendered frame). */
  private autoZero = true;
  private rendered = 0;
  private lastFrameT = 0;

  // ---- controller edge state (fixed size, no allocation) ----
  private prevBtn = new Uint8Array(12);
  private prevBtn2 = new Uint8Array(12);
  private xrSteer = 0; private xrRear = 0; private xrFwd = 0; private xrHb = 0;
  private leftSrc: any = null;
  private rightSrc: any = null;
  private shiftDir = 0;
  private shiftAccepted = false;
  private shiftAt = 0;
  private shiftCalls = 0;

  // ---- hand steering (optional) ----
  private handSteerActive = false;
  private handRoll0 = 0;
  private handAngle = 0;
  private handSteerPoseOK = false;
  private lastFrame: any = null;

  // ---- frame timing / adaptive resolution ----
  private frameStartMs = 0;
  private workMs = 0;
  private workEma = 0;
  private intervalEma = 0;
  /** Wall clock before which the scaler makes no decisions (ADAPT_WARMUP_MS). */
  private adaptWarmUntil = 0;
  private minIntervalMs = 0;
  private adaptAt = 0;
  private adaptLastChange = 0;
  private adaptOverStreak = 0;
  private adaptUnderStreak = 0;
  private foveation = VR_FOVEATION_DEFAULT;
  private tierTight = false;
  private learnedFs = -1;
  private liveScaleOK: number | null = null;   // null = untried, 0 = unsupported, 1 = supported
  private readonly adaptive = {
    enabled: true, decisions: 0, changes: 0, scale: 0,
    foveation: VR_FOVEATION_DEFAULT, tier: 'vr', nextScale: 0, liveSwap: 'untried', workMs: [] as number[],
    overBudget: 0, lastTargetMs: 0, lastWorkMs: 0,
  };

  // ---- impact / landing detection (from the truck's own pose + telemetry) ----
  private prevPos = new THREE.Vector3();
  private havePrev = false;
  private prevSpeed = 0;
  private peakDownVy = 0;
  private prevSpeedMph = 0;
  private prevContact = 4;
  private wasAirborne = false;
  private lastImpact = 0;
  private leanNow = 0;
  private rattle = 0;
  private vigNow = 0;

  // ---- the DOM banner elements (looked up once; 3 textContent reads per tick) ----
  private elMsg: HTMLElement | null = null;
  private elBanner: HTMLElement | null = null;
  private elPen: HTMLElement | null = null;
  /** The flat HUD clock (`#clock .t`), copied onto the cluster while the driver camera is up. */
  private elClock: Element | null = null;
  private domAt = 0;

  constructor(private d: VrDeps) {
    this.comfort = readVrComfortParams(loadVrComfort());
    this.learnedFs = loadLearnedFs();

    // the eye: the cab's own driving position, adjusted from whatever main.ts passed (see §1)
    const alreadyCockpit = Math.abs(d.eyeY - CAB_EYE_Y) < 0.02 && Math.abs(d.eyeZ - CAB_EYE_Z) < 0.02;
    this.eyeBaseY = d.eyeY + (alreadyCockpit ? 0 : CAB_EYE_Y - FLAT_EYE_Y);
    this.eyeBaseZ = d.eyeZ + (alreadyCockpit ? 0 : CAB_EYE_Z - FLAT_EYE_Z);
    this.eyeY = this.eyeBaseY;
    this.eyeZ = this.eyeBaseZ;

    this.rig = new THREE.Group();
    this.rig.name = 'xrRig';
    this.rig.matrixAutoUpdate = true;
    this.yaw = new THREE.Group();
    this.yaw.name = 'xrYaw';
    this.rig.add(this.yaw);

    this.buildPanel();
    this.buildCab();
    this.overlays = buildOverlays(d.camera);

    // THE WORLD-SPACE UI (src/xrUi.ts): one quad parented under xrYaw, so it is in the cab's frame
    // (a recentre puts it straight ahead) and is not in the scene graph at all while flat.
    try {
      this.ui = new VrUiLayer({
        camera: d.camera,
        getReferenceSpace: () => this.d.renderer.xr.getReferenceSpace(),
        onUsed: () => {
          // a click on a UI button: one short pulse on the pointer hand (the actuator gate in
          // src/xrHaptics.ts still owns the rate, so this can never chatter)
          try { this.haptics.fire(HAPTIC_SLIP, 0.35, 40, HAND_RIGHT, performance.now()); } catch { /* nicety */ }
        },
      });
    } catch (e) {
      console.warn('[vr] the world-space UI could not be built — VR runs without the panels', e);
      this.ui = null;
    }

    // renderer.xr.enabled is a flag test in WebGLRenderer.render() — with isPresenting false the
    // flat path takes exactly the branch it took before. It must be set before any session.
    d.renderer.xr.enabled = true;
    d.renderer.xr.setReferenceSpaceType('local');
  }

  // ------------------------------------------------------------------ the cab
  private buildCab(): void {
    try {
      const cab = new VrCab(this.panelTexture);
      this.cab = cab;
      cab.setPanelVisible(false);            // not presenting yet
      this.rig.add(cab.body);
      this.placeCab(true);
    } catch (e) {
      console.warn('[vr] the cab could not be built — the cockpit will run without it', e);
      this.cab = null;
    }
  }

  /** Keep the cab in the truck's body space for the current eye (cheap; only on a change). */
  private placeCab(force = false): void {
    if (!this.cab) return;
    if (!force && this.cabEyeY === this.eyeY && this.cabEyeZ === this.eyeZ) return;
    this.cabEyeY = this.eyeY;
    this.cabEyeZ = this.eyeZ;
    this.cab.placeBody(this.eyeY, this.eyeZ);
  }

  /**
   * Flat DRIVER camera: the same cab the headset sits in, parented to the truck so the
   * instrument panel, the wheel and the hands are in frame. VR owns the cab while a
   * session is up; this only runs on the flat path.
   */
  driverView(on: boolean, truckRoot: THREE.Object3D | null, dt: number): void {
    // A live session owns the cab (it is parented to the rig). Reparenting it here would pull
    // the cockpit off the headset.
    if (this.active) return;
    const cab = this.cab;
    if (!cab) return;
    if (on && truckRoot) {
      this.flatDriver = true;
      if (cab.body.parent !== truckRoot) {
        cab.body.position.set(0, 0, 0);
        cab.body.rotation.set(0, 0, 0);
        cab.body.updateMatrix();
        truckRoot.add(cab.body);
      }
      cab.body.visible = true;
      cab.setPanelVisible(this.dashOn);
      // The HUD tick only calls setDash while presenting, so the flat path paints its own cluster.
      this.tick(performance.now());
      const tl = this.d.inputs;
      const truck = (window as any).__MJ?.truck;
      const li = truck && truck.lastInput ? truck.lastInput : null;
      const steer = li && typeof li.right === 'number' ? li.right : tl.xr.steer;
      const hb = li && typeof li.handbrake === 'number' ? li.handbrake : 0;
      const gear = ShiftMod.shiftIsManual() ? ShiftMod.shiftGear() : this.telGear;
      cab.update(dt, steer, gear, tl.lastRearSteerOut, hb, 0, 0);
    } else if (this.flatDriver || (cab.body.parent && cab.body.parent !== this.rig)) {
      this.flatDriver = false;
      cab.setPanelVisible(false);
      cab.body.visible = false;
      if (cab.body.parent !== this.rig) {
        this.rig.add(cab.body);
        this.placeCab(true);
      }
    }
  }

  // ------------------------------------------------------------------ the instrument panel
  private buildPanel(): void {
    try {
      const c = document.createElement('canvas');
      c.width = PANEL_W; c.height = PANEL_H;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      this.panelCanvas = c;
      this.panelCtx = ctx;
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      tex.anisotropy = 4;
      this.panelTexture = tex;
      this.drawPanel();            // paint it once so the texture is never empty
    } catch { /* a canvas-less shim: VR runs without the panel */ }
  }

  /**
   * Paint the instrument panel: the reference's own layout — a Holley-style digital screen on the
   * left (the driver's left, which is canvas-left after the quad's flip) and the AutoMeter analogue
   * TACHOMETER on the right, with the race banner along the bottom. Called at PANEL_HZ at most.
   */
  private drawPanel(): void {
    const ctx = this.panelCtx;
    if (!ctx) return;
    const now = performance.now();
    // ---- panel frame ----
    ctx.fillStyle = '#0d1218';
    ctx.fillRect(0, 0, PANEL_W, PANEL_H);
    ctx.strokeStyle = 'rgba(120,255,140,0.12)';
    ctx.lineWidth = 3;
    ctx.strokeRect(3, 3, PANEL_W - 6, PANEL_H - 6);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // ---- TOP STRIP: the race banner (a 5-second penalty / missed ramp, or the rollover prompt) ----
    const ban = this.banner || (this.penalty ? `PENALTY ${this.penalty}` : '');
    ctx.fillStyle = ban ? 'rgba(210,138,26,0.26)' : 'rgba(20,26,34,0.6)';
    this.roundRect(ctx, 8, 6, PANEL_W - 16, 40, 9);
    ctx.fill();
    ctx.strokeStyle = ban ? 'rgba(255,180,60,0.85)' : 'rgba(120,140,160,0.25)';
    ctx.lineWidth = 2;
    this.roundRect(ctx, 8, 6, PANEL_W - 16, 40, 9);
    ctx.stroke();
    ctx.font = 'bold 27px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = ban ? '#ffc061' : 'rgba(150,170,190,0.45)';
    // with nothing to announce, the strip carries the one-line hint for the world-space UI panel
    // (src/xrUi.ts) — until the player has opened it once; then it goes back to the brand
    ctx.fillText(ban || (this.ui && this.ui.hintText) || 'MONSTER JAM', PANEL_W / 2, 27);

    // ---- LEFT: the Holley-style digital screen (gear, speed, rpm, clock, steer mode) ----
    const sx0 = 12, sy0 = 50, sw = 576, sh = 200;
    ctx.fillStyle = '#101722';
    this.roundRect(ctx, sx0, sy0, sw, sh, 12);
    ctx.fill();
    ctx.strokeStyle = 'rgba(110,170,240,0.55)';
    ctx.lineWidth = 3;
    this.roundRect(ctx, sx0, sy0, sw, sh, 12);
    ctx.stroke();

    const speed = Math.round(this.hudSpeed);
    const gear = Math.round(this.hudGear);
    const gearLabel = gear < 0 ? 'R' : gear === 0 ? 'N' : String(gear);

    ctx.font = 'bold 20px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = 'rgba(150,190,235,0.66)';
    ctx.fillText('GEAR', sx0 + 68, sy0 + 24);
    ctx.fillText('MPH', sx0 + 218, sy0 + 24);
    ctx.fillText('RPM', sx0 + 348, sy0 + 24);
    ctx.fillText('TIME', sx0 + 506, sy0 + 24);
    // the two big numbers
    ctx.font = 'bold 104px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = gear < 0 ? '#ffb04a' : '#5aa9ff';
    ctx.fillText(gearLabel, sx0 + 68, sy0 + 92);
    ctx.fillStyle = '#f2f6fb';
    ctx.fillText(String(speed), sx0 + 218, sy0 + 92);
    // rpm + the clock
    ctx.font = 'bold 46px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = this.limiterCut ? '#ff5a4a' : '#9dffb0';
    ctx.fillText(String(Math.round(this.telRpm)), sx0 + 348, sy0 + 84);
    ctx.font = 'bold 28px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = '#f2f6fb';
    ctx.fillText(this.hudClock, sx0 + 506, sy0 + 82);
    // the steer mode pill + the rear-axle readout
    const mode = String(this.steerMode || 'FWD').toUpperCase();
    const rear = Math.round(this.d.inputs.lastRearSteerOut * 100);
    ctx.font = 'bold 22px "Segoe UI", Arial, sans-serif';
    const pillW = 104, pillH = 38, pillX = sx0 + 10, pillY = sy0 + 148;
    ctx.fillStyle = mode === 'FWD' ? 'rgba(90,120,150,0.45)' : 'rgba(255,150,40,0.34)';
    this.roundRect(ctx, pillX, pillY, pillW, pillH, 9);
    ctx.fill();
    ctx.strokeStyle = mode === 'FWD' ? 'rgba(140,175,210,0.5)' : 'rgba(255,170,60,0.85)';
    ctx.lineWidth = 2;
    this.roundRect(ctx, pillX, pillY, pillW, pillH, 9);
    ctx.stroke();
    ctx.fillStyle = mode === 'FWD' ? '#c9d6e4' : '#ffc061';
    ctx.fillText(mode, pillX + pillW / 2, pillY + pillH / 2 + 2);
    ctx.fillStyle = 'rgba(140,175,210,0.30)';
    ctx.fillRect(sx0 + 250, pillY + 17, 200, 4);
    ctx.fillStyle = rear === 0 ? 'rgba(140,175,210,0.45)' : '#ffc061';
    const cxr = sx0 + 350;
    ctx.fillRect(Math.min(cxr, cxr + rear), pillY + 8, Math.abs(rear), 22);
    ctx.fillStyle = 'rgba(150,190,235,0.75)';
    ctx.fillText('REAR', sx0 + 206, pillY + 19);
    ctx.fillText(`${rear > 0 ? '+' : ''}${rear}`, sx0 + 490, pillY + 19);

    // ---- RIGHT: the analogue TACHOMETER (0-8000 rpm, red zone from the 7,600 limiter) ----
    const cx = 800, cy = 140, R = 96;
    const a0 = Math.PI * 5 / 6;              // 150 deg — 0 rpm
    const sweep = Math.PI * 4 / 3;           // 240 deg
    const angOf = (rpm: number): number => a0 + clampN(rpm / RPM_SCALE_MAX, 0, 1) * sweep;
    ctx.beginPath();
    ctx.arc(cx, cy, R + 11, 0, Math.PI * 2);
    ctx.fillStyle = this.limiterCut ? '#3a1008' : '#101722';
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#a8b0b8';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, R - 3, a0, a0 + sweep);
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(70,86,102,0.85)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, R - 3, angOf(RPM_LIMITER), a0 + sweep);
    ctx.lineWidth = 10;
    ctx.strokeStyle = this.limiterCut ? '#ff3b2b' : '#d13a2c';
    ctx.stroke();
    const live = clampN(this.telRpm, 0, RPM_SCALE_MAX);
    ctx.beginPath();
    ctx.arc(cx, cy, R - 3, a0, angOf(live));
    ctx.lineWidth = 8;
    ctx.strokeStyle = live >= RPM_LIMITER ? '#ff5a4a' : '#39d353';
    ctx.stroke();
    for (let i = 0; i <= 32; i++) {
      const rpm = (RPM_SCALE_MAX / 32) * i;
      const a = angOf(rpm);
      const major = i % 4 === 0;
      const r1 = R - 12, r2 = major ? R - 28 : R - 20;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
      ctx.lineWidth = major ? 3 : 1.4;
      ctx.strokeStyle = rpm >= RPM_LIMITER ? '#ff8a7a' : (major ? '#e6ecf2' : 'rgba(180,196,210,0.6)');
      ctx.stroke();
      if (major) {
        const rt = R - 42;
        ctx.font = 'bold 26px "Segoe UI", Arial, sans-serif';
        ctx.fillStyle = rpm >= RPM_LIMITER ? '#ff8a7a' : '#e6ecf2';
        ctx.fillText(String(i / 4), cx + Math.cos(a) * rt, cy + Math.sin(a) * rt + 2);
      }
    }
    ctx.font = 'bold 15px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = 'rgba(180,196,210,0.75)';
    ctx.fillText('RPM x1000', cx, cy + 36);
    ctx.font = 'bold 16px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = this.limiterCut ? '#ff5a4a' : 'rgba(180,196,210,0.6)';
    ctx.fillText(this.limiterCut ? 'LIMITER' : `REDLINE ${RPM_LIMITER}`, cx, cy + 58);
    const an = angOf(live);
    ctx.beginPath();
    ctx.moveTo(cx - Math.cos(an) * 12, cy - Math.sin(an) * 12);
    ctx.lineTo(cx + Math.cos(an) * (R - 16), cy + Math.sin(an) * (R - 16));
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#ff3b2b';
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.arc(cx, cy, 8, 0, Math.PI * 2);
    ctx.fillStyle = '#c8ccd2';
    ctx.fill();

    if (this.panelTexture) this.panelTexture.needsUpdate = true;
    this.panelDraws++;
    this.panelWinCount++;
    if (now - this.panelWinStart >= 1000) {
      if (this.panelWinCount > this.panelHzPeak) this.panelHzPeak = this.panelWinCount;
      this.panelWinStart = now;
      this.panelWinCount = 0;
    }
  }

  /** A rounded rectangle path (a 2D-canvas helper; the VR panel is the only caller). */
  private roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** The flat HUD tick (10 Hz) hands the numbers over; the panel itself repaints at PANEL_HZ. */
  setDash(speedMph: number, gear: number, clock: string): void {
    this.hudSpeed = speedMph;
    this.hudGear = gear;
    this.hudClock = clock;
    if (!this.presenting) return;
    this.tick(performance.now());
  }

  setDashVisible(on: boolean): boolean {
    this.dashOn = on === true;
    if (this.cab) this.cab.setPanelVisible(this.dashOn && (this.presenting || this.flatDriver));
    return this.dashOn;
  }

  /** The instrument panel's own toggle, for the pause sheet / probes. */
  get dashVisible(): boolean { return this.dashOn; }

  /**
   * RIGHT A/X — open / close the WORLD-SPACE UI (src/xrUi.ts). This is the panel that makes the
   * whole game playable in a headset: the race bracket, the netplay lobby, the venue picker, the
   * pause/comfort sheet and the main menu. The instrument panel's own toggle moved to the pause
   * sheet's VR section (and `?vrdash=0` / `setDashVisible()` still work).
   */
  toggleUiPanel(): boolean {
    if (!this.ui) return false;
    this.ui.toggle();
    return this.ui.visible;
  }

  // ------------------------------------------------------------------ gating
  /**
   * Ask the browser whether `immersive-vr` is available. Never throws, never rejects: a browser
   * without `navigator.xr` (every iOS browser) answers false without a network or a permission.
   */
  async probe(): Promise<boolean> {
    const xr: any = (navigator as any).xr;
    if (!xr || typeof xr.isSessionSupported !== 'function') { this.supported = false; this.probed = true; return false; }
    try {
      this.supported = (await xr.isSessionSupported('immersive-vr')) === true;
    } catch { this.supported = false; }
    this.probed = true;
    return this.supported;
  }

  /** Is a session live right now? (three's flag, so the renderer and this module agree.) */
  get active(): boolean { return this.presenting && this.d.renderer.xr.isPresenting === true; }

  // ------------------------------------------------------------------ enter / leave
  /**
   * Enter VR. MUST be called from a user gesture (a click): `requestSession('immersive-vr')` is
   * rejected without one. Resolves to { ok, reason } and never throws.
   */
  async enter(): Promise<{ ok: boolean; reason: string }> {
    if (this.presenting) return { ok: true, reason: 'already' };
    const xr: any = (navigator as any).xr;
    if (!xr) { this.stats.fails++; return { ok: false, reason: 'no navigator.xr' }; }
    if (!this.supported) { const ok = await this.probe(); if (!ok) { this.stats.fails++; return { ok: false, reason: 'immersive-vr not supported' }; } }

    const renderer = this.d.renderer;
    // Both of these must be set BEFORE the session: setSession() reads them once. The framebuffer
    // scale is the one resolution lever three supports — `?vrfs=` wins, else the scale the adaptive
    // system learned from the last session, else the default.
    const fsParam = readFsParam();
    const fs = fsParam > 0 ? fsParam : (this.learnedFs > 0 ? this.learnedFs : VR_FS_DEFAULT);
    renderer.xr.setFramebufferScaleFactor(fs);
    this.refSpaceType = 'local';
    renderer.xr.setReferenceSpaceType('local');

    let session: any = null;
    try {
      session = await xr.requestSession('immersive-vr', {
        optionalFeatures: ['local-floor'],
      });
    } catch (e: any) {
      this.stats.fails++;
      return { ok: false, reason: `requestSession failed: ${e && e.message ? e.message : e}` };
    }

    try {
      this.session = session;
      session.addEventListener('end', this.onEnded);
      await renderer.xr.setSession(session);
    } catch (e: any) {
      // `local` is mandatory for immersive-vr, but a runtime that refuses it gets one more try on
      // `local-floor`, with the rig compensating for the floor origin (SEATED_HEAD_M).
      try {
        session = await xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor'] });
        this.session = session;
        session.addEventListener('end', this.onEnded);
        this.refSpaceType = 'local-floor';
        this.floorOffset = SEATED_HEAD_M;
        renderer.xr.setReferenceSpaceType('local-floor');
        await renderer.xr.setSession(session);
      } catch (e2: any) {
        this.stats.fails++;
        try { session && session.end && session.end(); } catch { /* ignore */ }
        this.session = null;
        this.floorOffset = 0;
        return { ok: false, reason: `setSession failed: ${e2 && e2.message ? e2.message : e2}` };
      }
    }

    // ---- the rig goes into the scene, the flat camera into the rig, the cab into the rig ----
    renderer.xr.setFoveation(this.foveation);
    this.d.scene.add(this.rig);
    if (this.cab) {
      this.flatDriver = false;
      if (this.cab.body.parent !== this.rig) this.rig.add(this.cab.body);
      this.cab.body.visible = true;
      this.cab.setPanelVisible(this.dashOn);
      this.placeCab(true);
    }
    this.yaw.add(this.d.camera);          // three overwrites the camera's local pose every frame
    this.d.camera.matrixAutoUpdate = true;
    // the world-space UI goes on the RIG (the cab's frame), so a RECENTRE puts the panel straight
    // ahead: recentre() zeroes the head's yaw by turning xrYaw, and a panel parented to xrYaw would
    // turn with it (measured: it stayed 33.7 deg off the recentred view). On the rig — the truck's
    // own frame — the panel sits down the nose, which is exactly where the recentred camera looks.
    if (this.ui) { this.ui.attach(this.rig); }
    // a runtime's own `select` (a hand-tracking pinch, or a controller's trigger on a runtime that
    // reports the standard events) clicks the button under the ray: the gamepad edge in readFrame
    // is the primary path, this is the belt for the runtimes that only fire the event
    try {
      session.addEventListener('selectstart', () => { try { this.ui?.onSelect(); } catch { /* ignore */ } });
    } catch { /* a runtime without the event: the trigger edge still clicks */ }
    // F1 (perf pass): the cab + panel shader programs used to compile INSIDE the first presented
    // frame - measured ~115 ms x 10 frames, once over 5 s on a cold cache, i.e. a visible hitch the
    // moment you put the headset on. Compile them here, before the first frame is presented, while
    // nothing is being drawn yet.
    try {
      const r: any = this.d.renderer;
      if (typeof r.compile === 'function') r.compile(this.d.scene, this.d.camera);
    } catch { /* the hitch is only a hitch */ }
    this.presenting = true;
    this.adaptWarmUntil = (typeof performance !== 'undefined' ? performance.now() : 0) + ADAPT_WARMUP_MS;
    this.rendered = 0;
    this.autoZero = true;
    this.prevBtn.fill(0); this.prevBtn2.fill(0);
    this.xrSteer = this.xrRear = this.xrFwd = this.xrHb = 0;
    this.stats.enters++;
    this.stats.referenceSpace = String(this.refSpaceType);
    this.stats.framebufferScale = fs;
    this.stats.foveation = renderer.xr.getFoveation ? renderer.xr.getFoveation() || this.foveation : this.foveation;

    // the VR quality tier (the player's own GRAPHICS setting is NOT touched)
    try { this.d.quality.setPresetOverride(this.tierTight ? VR_PRESET_TIGHT : VR_PRESET); } catch (e) { console.warn('[vr] preset override skipped', e); }

    // the controllers feed the SAME Inputs object as the pad/keyboard
    this.d.inputs.xr.active = true;

    // adaptive-resolution state for this session
    this.adaptive.scale = fs;
    this.adaptive.nextScale = fs;
    this.adaptive.foveation = this.foveation;
    this.adaptive.changes = 0;
    this.adaptive.decisions = 0;
    this.adaptive.workMs.length = 0;
    this.adaptive.overBudget = 0;
    this.adaptive.tier = this.tierTight ? 'vr-tight' : 'vr';
    this.adaptOverStreak = 0;
    this.adaptUnderStreak = 0;
    this.adaptLastChange = 0;
    this.adaptAt = 0;
    this.liveScaleOK = null;
    this.workEma = 0;
    this.intervalEma = 0;
    this.minIntervalMs = 0;
    this.frameStartMs = 0;
    this.lastFrameT = 0;
    this.panelWinStart = performance.now();
    this.panelWinCount = 0;
    this.panelHzPeak = 0;
    this.panelAt = 0;
    this.havePrev = false;
    this.peakDownVy = 0;
    this.prevGear = 0;

    // the DOM banner elements (a session may start mid-run; look them up now)
    try {
      this.elMsg = document.getElementById('msg');
      this.elBanner = document.getElementById('mjRaceBanner');
      this.elPen = document.getElementById('rhYouPen');
      this.domAt = 0;
    } catch { /* ignore */ }

    this.d.onLoop(true);
    this.updateRig(0);
    this.d.onSession(true);
    return { ok: true, reason: 'ok' };
  }

  /** Leave VR: `session.end()` fires the 'end' event, and onEnded() does the restoring. */
  async exit(): Promise<boolean> {
    const s = this.session;
    if (!s) return false;
    try { await s.end(); } catch (e) { console.warn('[vr] session.end failed', e); this.onEnded(); }
    return true;
  }

  /** The session ended — from `exit()`, the headset's own menu, or the runtime taking it away. */
  private onEnded = (): void => {
    if (!this.presenting && !this.session) return;
    this.session = null;
    this.presenting = false;
    // NB: the XR animation-loop callback installed by src/main.ts (`renderer.xr.setAnimationLoop`)
    // is deliberately NOT cleared here. three's WebXRManager stops its own loop when the session
    // ends, so a stale callback can never tick — and clearing it would break the NEXT session
    // (measured: a failed first `requestSession` cleared the callback and every later session then
    // rendered nothing at all).
    // the camera comes back out of the rig: with no parent it is the flat camera again
    try { this.yaw.remove(this.d.camera); } catch { /* ignore */ }
    try { this.ui?.detach(); } catch { /* ignore */ }
    try { this.rig.removeFromParent(); } catch { /* ignore */ }
    if (this.cab) this.cab.setPanelVisible(false);
    this.d.inputs.xr.active = false;
    this.d.inputs.xr.forward = 0; this.d.inputs.xr.steer = 0;
    this.d.inputs.xr.rearSteer = 0; this.d.inputs.xr.handbrake = 0;
    this.d.inputs.xr.shiftUp = false; this.d.inputs.xr.shiftDown = false;
    this.haptics.clear();
    this.leftSrc = null; this.rightSrc = null;
    this.handSteerActive = false;
    try { this.d.quality.setPresetOverride(null); } catch { /* ignore */ }
    try { this.overlays?.setVignette(0); } catch { /* ignore */ }
    this.vigNow = 0;
    // remember what the session learned about the resolution (see §7)
    if (this.adaptive.nextScale > 0 && Math.abs(this.adaptive.nextScale - this.stats.framebufferScale) > 0.02) {
      this.learnedFs = this.adaptive.nextScale;
      saveLearnedFs(this.learnedFs);
    }
    this.floorOffset = 0;
    this.stats.exits++;
    this.d.onLoop(false);
    this.d.onSession(false);
  };

  // ------------------------------------------------------------------ controllers
  /**
   * Read the session's input sources into `inputs.xr`. Called once per XR frame, before the frame
   * body — allocation-free (fixed scratch arrays, index math only).
   */
  readFrame(frame: any): void {
    const s = this.session;
    const ins = this.d.inputs;
    this.lastFrame = frame;
    const nowMs = performance.now();
    this.frameStartMs = nowMs;
    // ---- the frame interval (the headset's own cadence) ----
    if (this.lastFrameT > 0) {
      const iv = nowMs - this.lastFrameT;
      this.lastIvMs = iv;
      if (iv > 0 && iv < 200) {
        this.intervalEma = this.intervalEma === 0 ? iv : this.intervalEma * 0.85 + iv * 0.15;
        if (this.minIntervalMs === 0 || iv < this.minIntervalMs) this.minIntervalMs = iv;
      }
    }
    this.lastFrameT = nowMs;
    if (!s) return;

    // NO ALLOCATION: XRInputSourceArray has a length and is indexable, so it is walked by index.
    const sources: any = s.inputSources;
    const n = sources && typeof sources.length === 'number' ? sources.length : 0;
    let left: any = null, right: any = null, solo: any = null;
    for (let i = 0; i < n; i++) {
      const src = sources[i];
      if (!src || !src.gamepad) continue;
      if (src.handedness === 'left' && !left) left = src;
      else if (src.handedness === 'right' && !right) right = src;
      else if (!solo) solo = src;
    }
    if (!left && !right) { if (solo) { left = solo; right = null; } }
    if (!left && !right) {
      // no tracked controller this frame (hand tracking, or the controllers went to sleep)
      ins.xr.active = false;
      ins.xr.forward = 0; ins.xr.steer = 0; ins.xr.rearSteer = 0; ins.xr.handbrake = 0;
      ins.xr.shiftUp = false; ins.xr.shiftDown = false;
      this.leftSrc = null; this.rightSrc = null;
      this.haptics.clear();
      this.tick(nowMs);
      return;
    }

    // ---- the haptic actuators (bound once per input source, not per frame) ----
    if (left !== this.leftSrc) { this.leftSrc = left; if (left) this.haptics.bind(left.handedness || 'left', left); }
    if (right !== this.rightSrc) { this.rightSrc = right; if (right) this.haptics.bind(right.handedness || 'right', right); }

    const lg = left ? left.gamepad : null;
    const rg = right ? right.gamepad : null;
    const twoHanded = !!(lg && rg);

    // ---- sticks (xr-standard: axes[2],[3] are the thumbstick; a pad with only 2 axes puts it at 0,1)
    const stickX = (g: any): number => {
      if (!g || !g.axes) return 0;
      const i = g.axes.length >= 4 ? 2 : 0;
      return dead(Number(g.axes[i]) || 0, 0.12);
    };
    const btn = (g: any, i: number): number => {
      if (!g || !g.buttons || i >= g.buttons.length) return 0;
      const b = g.buttons[i];
      if (!b) return 0;
      const v = typeof b.value === 'number' ? b.value : (b.pressed ? 1 : 0);
      return Number.isFinite(v) ? v : 0;
    };

    let steer = 0, rear = 0, fwd = 0, hb = 0;
    if (twoHanded) {
      steer = stickX(lg);
      rear = stickX(rg);
      fwd = btn(rg, 0) - btn(lg, 0);        // right trigger throttle, left trigger brake/reverse
      hb = Math.max(btn(lg, 1), btn(rg, 1));
    } else {
      const g = lg || rg;
      steer = stickX(g);                    // one controller: its stick steers the front axle
      fwd = btn(g, 0);
      hb = btn(g, 1);
    }

    // ---- optional HAND STEERING: roll the controller like a wheel while a grip is held ----
    if (this.comfort.handSteer) {
      const hs = this.readHandSteer(frame, left, right, lg, rg);
      if (hs !== null) steer = hs;
    }

    this.xrSteer = steer; this.xrRear = rear; this.xrFwd = clamp1(fwd); this.xrHb = hb;

    // ---- THE WORLD-SPACE UI (src/xrUi.ts) --------------------------------------------------
    // Once per XR frame, before the input write: it reads the pointer's target-ray pose, hits the
    // panel, updates the hover and turns a trigger edge into a click on the button under the ray.
    // `blocksThrottle` is true only while the pointer hand's trigger is held with the panel up, so
    // clicking a button cannot also floor the truck (steering, brake and the other hand are
    // untouched). Allocation-free: the module's only allocation is on a repaint.
    if (this.ui) {
      try {
        this.ui.frame(frame, nowMs, left, right, this.yaw.rotation.y);
        if (this.ui.blocksThrottle) fwd = 0;
      } catch (e) {
        if (!this.uiWarned) { this.uiWarned = true; console.warn('[vr] the world-space UI threw', e); }
      }
    }
    this.xrFwd = clamp1(fwd);

    ins.xr.active = true;
    ins.xr.forward = this.xrFwd;
    ins.xr.steer = this.xrSteer;
    ins.xr.rearSteer = this.xrRear;
    ins.xr.handbrake = this.xrHb;

    // ---- edge-triggered actions ----
    // A = primary (index 4), B = secondary (index 5), thumbstick press = index 3.
    const lgA = btn(lg, 4) > 0.5, lgB = btn(lg, 5) > 0.5, lgS = btn(lg, 3) > 0.5;
    const rgA = btn(rg, 4) > 0.5, rgB = btn(rg, 5) > 0.5, rgS = btn(rg, 3) > 0.5;
    const L = ((lgA ? 1 : 0) | (lgB ? 2 : 0) | (lgS ? 4 : 0));
    const R = ((rgA ? 1 : 0) | (rgB ? 2 : 0) | (rgS ? 4 : 0));
    const pL = this.prevBtn[0], pR = this.prevBtn2[0];
    this.prevBtn[0] = L; this.prevBtn2[0] = R;
    const hitL = L & ~pL, hitR = R & ~pR;
    ins.xr.shiftUp = false;
    ins.xr.shiftDown = false;
    if (hitL & 4) this.recentre();                  // left thumbstick click → recentre
    if (hitR & 4) ins.emitAction('steerMode');      // right thumbstick click → steer mode
    if (hitR & 2) ins.emitAction('reset');          // right B/Y → reset the truck
    if (hitR & 1) this.toggleUiPanel();             // right A/X → THE WORLD-SPACE UI PANEL
    if (hitL & 1) { ins.xr.shiftUp = true; this.vrShift(1, nowMs); }     // left A/X → shift up
    if (hitL & 2) { ins.xr.shiftDown = true; this.vrShift(-1, nowMs); }  // left B/Y → shift down

    // ---- THE REPLAY: pose the rig here while a replay is playing -----------------------------
    // src/main.ts's replay path returns from the frame body BEFORE its `vr.updateRig(dt)` call
    // site, so without this the rig would freeze on the last live pose for the whole replay
    // (measured: 16 m behind the re-played truck). The contract's own `replayInfo()` is the
    // signal, and it is only ever called behind a typeof check — no handle, no change.
    if (this.pollReplay()) {
      const dt = this.lastIvMs > 0 && this.lastIvMs < 400 ? this.lastIvMs / 1000 : 0;
      this.updateRig(dt, true);
    }

    // ---- the 10 Hz cockpit tick (panel + haptics + telemetry) ----
    this.tick(nowMs);
  }

  /**
   * THE VR GEAR SHIFT. `src/shift.ts` owns the box, the gate and the dead time; the pad's bumpers
   * reach it through that module's own `padShift(dir)` (module-private today). So: use `padShift`
   * when a later pass exports it — the identical path, including the session-only AUTO wake — and
   * otherwise call the same `shiftUp()` / `shiftDown()` the pad, the keyboard's E/Q and the on-screen
   * shifter all call. In MANUAL that shifts with the normal 0.13 s dead time; in AUTO it is a no-op,
   * exactly like the keyboard's E/Q (the pad's own AUTO wake is the one thing that cannot be reached
   * from outside that module — see the note in this file's header).
   */
  private vrShift(dir: 1 | -1, nowMs: number): void {
    const mod: any = ShiftMod as any;
    let accepted = false;
    this.shiftCalls++;
    try {
      if (typeof mod.padShift === 'function') {
        mod.padShift(dir);
        accepted = true;
      } else if (dir > 0) {
        accepted = ShiftMod.shiftUp() === true;
      } else {
        accepted = ShiftMod.shiftDown() === true;
      }
    } catch (e) {
      console.warn('[vr] shift failed', e);
    }
    this.shiftDir = dir;
    this.shiftAccepted = accepted;
    this.shiftAt = nowMs;
  }

  /**
   * HAND STEERING (optional, default off). Hold a grip (index 1) on either controller and roll the
   * hand about the forward axis; the roll from the moment of the grab is the steering angle, +-100
   * deg = full lock. Returns null when it is not active (so the thumbstick steers).
   *
   * The pose comes from `frame.getPose(inputSource.gripSpace, refSpace)` — the WebXR-supported way
   * to read a controller's ORIENTATION (the gamepad only carries buttons and axes). A runtime that
   * cannot give a grip pose (or a session with hand tracking) answers null, `handSteerPoseOK` stays
   * false, and the option quietly does nothing.
   */
  private readHandSteer(frame: any, left: any, right: any, lg: any, rg: any): number | null {
    const src = left || right;
    const g = lg || rg;
    if (!src || !g || !src.gripSpace || !frame || typeof frame.getPose !== 'function') {
      this.handSteerActive = false;
      this.handSteerPoseOK = false;
      return null;
    }
    const held = !!(g.buttons && g.buttons[1] && ((g.buttons[1].value || 0) > 0.5 || g.buttons[1].pressed === true));
    if (!held) { this.handSteerActive = false; return null; }
    const ref = this.d.renderer.xr.getReferenceSpace();
    if (!ref) return null;
    let pose: any = null;
    try { pose = frame.getPose(src.gripSpace, ref); } catch { pose = null; }
    if (!pose || !pose.transform || !pose.transform.orientation) {
      this.handSteerPoseOK = false;
      return null;
    }
    const o = pose.transform.orientation;
    // the hand's up-vector, in the reference space, then into the rig's frame (undo the recentre
    // yaw) so that "forward" is the truck's nose
    _q2.set(o.x, o.y, o.z, o.w);
    _v3.set(0, 1, 0).applyQuaternion(_q2);
    const roll = Math.atan2(-_v3.x, _v3.y) - this.yaw.rotation.y;
    this.handSteerPoseOK = true;
    if (!this.handSteerActive) {
      this.handSteerActive = true;
      this.handRoll0 = roll;
      this.handAngle = 0;
    }
    // unwrap to the nearest turn so it cannot spin
    let dd = roll - this.handRoll0;
    while (dd > Math.PI) dd -= Math.PI * 2;
    while (dd < -Math.PI) dd += Math.PI * 2;
    this.handAngle = clampN(-dd / 1.745, -1, 1);       // 100 deg of roll = full lock
    return Math.abs(this.handAngle) > 0.06 ? this.handAngle : 0;
  }

  // ------------------------------------------------------------------ the 10 Hz cockpit tick
  /**
   * Everything that must not run per frame: the telemetry read, the panel repaint, the haptics, the
   * banner text and the adaptive-resolution window. Called from readFrame (once per XR frame, which
   * then rate-limits itself) and from setDash (main.ts's 10 Hz HUD tick) — so it runs at 10 Hz.
   */
  private tick(nowMs: number): void {
    // Flat driver view paints the same cluster; haptics and the VR scaler stay session-only.
    const flat = this.flatDriver && !this.presenting;
    if (!this.presenting && !flat) return;
    if (nowMs - this.panelAt < 1000 / PANEL_HZ) return;
    this.panelAt = nowMs;

    // ---- one telemetry read per tick: rpm, gear, contact, slip, what the tyres are on ----
    if (this.truck === undefined) {
      this.truck = (window as any).__MJ?.truck || null;    // main.ts's debug handle (see §1 note)
    }
    const truck = this.truck;
    let gear = Math.round(this.hudGear);
    let speedMph = this.hudSpeed;
    let contacted = 4;
    if (truck) {
      try {
        const tel = truck.telemetry();
        this.telRpm = tel.rpm;
        this.telSlip = tel.slipMax;
        this.telSurface = tel.surfaceMask;
        this.telSpeed = tel.speedMph;
        this.telGear = tel.gear;
        gear = tel.gear;
        speedMph = tel.speedMph;
        const ct = tel.contact;
        contacted = 0;
        if (ct) for (let i = 0; i < ct.length; i++) if (ct[i]) contacted++;
        this.limiterCut = truck.limiterCut === true;
        if (truck.steerMode) this.steerMode = String(truck.steerMode);
      } catch { /* no telemetry: the setDash numbers are still there */ }
    }
    this.telContact = contacted;
    this.telGear = gear;
    // Flat path has no setDash() (main only calls it while presenting), so the cluster's
    // speed and gear come straight off the telemetry this tick just read.
    if (flat) {
      this.hudSpeed = speedMph;
      this.hudGear = gear;
    }

    // ---- the DOM banners (3 textContent reads at 2.5 Hz; the elements are found once) ----
    if (nowMs - this.domAt > 400) {
      this.domAt = nowMs;
      try {
        if (!this.elMsg) this.elMsg = document.getElementById('msg');
        if (!this.elBanner) this.elBanner = document.getElementById('mjRaceBanner');
        if (!this.elPen) this.elPen = document.getElementById('rhYouPen');
        if (flat) {
          if (!this.elClock) this.elClock = document.querySelector('#clock .t');
          const clockTxt = this.elClock && this.elClock.textContent ? this.elClock.textContent.trim() : '';
          if (clockTxt) this.hudClock = clockTxt;
        }
        const m = this.elMsg && this.elMsg.textContent ? this.elMsg.textContent.trim() : '';
        let b = '';
        if (this.elBanner && this.elBanner.classList.contains('on') && this.elBanner.textContent) {
          b = this.elBanner.textContent.trim();
        }
        const penRaw = this.elPen && this.elPen.textContent ? this.elPen.textContent.trim() : '';
        const pen = penRaw && /[0-9]/.test(penRaw) ? penRaw : '';
        this.banner = b || m;
        this.penalty = pen;
      } catch { /* no DOM: the panel shows the fallback line */ }
    }

    // ---- the haptics and the VR scaler: a headset session only. The flat driver camera must
    //      not touch either (the scaler moves the quality preset). ----
    if (this.presenting) {
      this.hapticTick(nowMs, gear, speedMph, contacted);
      this.adaptiveTick(nowMs);
    }

    // ---- the panel ----
    if (this.dashOn) this.drawPanel();
  }

  /**
   * The haptic channels, from the tick's numbers. Everything here is coalesced by the actuator gate
   * in src/xrHaptics.ts (one pulse per hand per 90 ms), so nothing can fire at frame rate.
   */
  private hapticTick(nowMs: number, gear: number, speedMph: number, contacted: number): void {
    const h = this.haptics;
    h.enabled = this.comfort.haptics;
    if (!h.enabled || !h.hasActuator) {
      this.prevSpeedMph = speedMph;
      this.prevContact = contacted;
      this.prevGear = gear;
      return;
    }
    const rpm = this.telRpm;

    // ---- a gear change: the 0.13 s shift window, felt as a hard short kick on both hands ----
    if (this.prevGear !== 0 || gear !== 0) {
      if (this.prevGear !== gear && this.prevGear !== 0) h.kick(nowMs, 1);
    }
    this.prevGear = gear;

    // ---- landings, from the truck's own vertical speed and wheel contact ----
    const airborne = contacted === 0 ? true : (this.wasAirborne && contacted < 2);
    let impact = 0;
    if (this.wasAirborne && contacted >= 3) {
      // touchdown: intensity from the vertical speed we measured on the way down
      impact = clampN(this.peakDownVy / 9.0, 0.15, 1);
      this.peakDownVy = 0;
    }
    this.wasAirborne = airborne;
    this.prevContact = contacted;

    // ---- a crush/wreck hit: road speed lost inside one tick, with the wheels still down ----
    // NOT when the driver is on the brakes: a hard stop is not an impact, and without this guard
    // every reverse-lock (which slams the brakes to 1) thumped the hands.
    const lost = this.prevSpeedMph - speedMph;
    const braking = !!(this.truck && this.truck.lastInput && this.truck.lastInput.brake > 0.3);
    if (lost > 4 && !airborne && !braking) {
      impact = Math.max(impact, clampN(lost / 26, 0.15, 1));
    }
    if (impact > 0.14) {
      h.impact(impact, nowMs);
      this.lastImpact = impact;
      // the same event rattles the cab (the diegetic half — see src/xrComfort.ts)
      if (this.comfort.shake > 0) this.rattle = Math.max(this.rattle, impact * 0.016 * this.comfort.shake);
    }
    this.prevSpeedMph = speedMph;

    // ---- a wheel on a crush car's sheet metal: the sustained wreck rumble ----
    let onWreck = false;
    for (let i = 0; i < 4; i++) {
      const surface = (this.telSurface >> (i * 2)) & 3;
      if (surface === 2) { onWreck = true; break; }
    }
    if (onWreck && contacted > 0) h.rumble(nowMs);

    // ---- tyre spin: the driven tyres slipping under power ----
    if (this.telSlip > 0.45 && this.d.inputs.lastThrottle > 0.25) {
      h.slip(nowMs, clampN((this.telSlip - 0.45) / 1.2, 0, 1));
    }

    // ---- the engine buzz: continuous, low, tempo from the revs (last, so an event takes the slot) ----
    if (h.rpmDue(rpm)) {
      h.fire(HAPTIC_RPM, VrHaptics.rpmIntensity(rpm), 90, HAND_BOTH, nowMs);
    }
  }

  // ------------------------------------------------------------------ adaptive resolution
  /**
   * The measured frame work (ms) and the adaptive decision. See §7: the swapchain cannot be resized
   * inside a session by three r187, so the live levers are foveation and the VR preset, and the
   * pixel count is learned for the next session.
   */
  private adaptiveTick(nowMs: number): void {
    if (nowMs - this.adaptAt < ADAPT_WINDOW_MS) return;
    this.adaptAt = nowMs;
    if (!this.adaptive.enabled) return;
    const work = this.workEma;
    const target = this.targetFrameMs();
    this.adaptive.lastWorkMs = Math.round(work * 100) / 100;
    this.adaptive.lastTargetMs = Math.round(target * 100) / 100;
    // a short trace for the probe (the last 40 windows; ~28 s)
    this.adaptive.workMs.push(Math.round(work * 100) / 100);
    if (this.adaptive.workMs.length > 40) this.adaptive.workMs.shift();
    if (work <= 0 || target <= 0) return;

    // warm-up grace: nothing is decided while the headset is still compiling shaders
    if (nowMs < this.adaptWarmUntil) { this.adaptOverStreak = 0; this.adaptUnderStreak = 0; return; }

    const over = work > target * ADAPT_OVER;
    const under = work < target * ADAPT_HEADROOM;
    if (over) this.adaptive.overBudget++;
    this.adaptOverStreak = over ? this.adaptOverStreak + 1 : 0;
    this.adaptUnderStreak = under ? this.adaptUnderStreak + 1 : 0;

    // hysteresis: two windows must agree, and no change inside ADAPT_MIN_CHANGE_MS of the last one
    const cooled = nowMs - this.adaptLastChange >= ADAPT_MIN_CHANGE_MS;
    if (over && this.adaptOverStreak >= 2 && cooled) {
      this.adaptStep(-1, nowMs);
      this.adaptOverStreak = 0;
    } else if (under && this.adaptUnderStreak >= 3 && cooled) {
      this.adaptStep(+1, nowMs);
      this.adaptUnderStreak = 0;
    }
  }

  /** The headset's frame period: the fastest interval seen (a dropped frame is a multiple of it). */
  private targetFrameMs(): number {
    // FLOOR (found by the perf pass): the minimum observed interval is noise-prone — ONE short
    // interval (1.3 ms measured against 1.5-3.0 ms frames) pinned the target and the adaptive system
    // then stepped DOWN on a machine that had headroom, with no way back up. Ignore anything under
    // 6 ms (a frame cannot be faster than that anyway) and prefer the median when we have one.
    const m = this.minIntervalMs;
    if (m >= 6 && m < 40) return m;
    const iv = this.intervalEma;
    if (iv > 0 && iv < 60) return iv;
    return 1000 / 72;
  }

  /** One adaptive step: -1 = spend less (over budget), +1 = spend more (headroom). */
  private adaptStep(dir: number, nowMs: number): void {
    this.adaptive.decisions++;
    if (dir < 0) {
      // 1. foveation up (free pixels)
      if (this.foveation < VR_FOVEATION_MAX - 0.001) {
        this.foveation = clampN(this.foveation + 0.10, VR_FOVEATION_MIN, VR_FOVEATION_MAX);
        this.applyFoveation();
        this.adaptLastChange = nowMs;
        this.adaptive.changes++;
        return;
      }
      // 2. the VR preset tightened
      if (!this.tierTight) {
        this.tierTight = true;
        try { this.d.quality.setPresetOverride(VR_PRESET_TIGHT); } catch { /* ignore */ }
        this.adaptive.tier = 'vr-tight';
        this.adaptLastChange = nowMs;
        this.adaptive.changes++;
        return;
      }
      // 3. the pixel count: try to change it live, else remember it for the NEXT session
      const next = clampN(this.adaptive.nextScale - 0.10, VR_FS_MIN, VR_FS_MAX);
      if (next < this.adaptive.nextScale - 0.001) {
        this.adaptive.nextScale = next;
        this.tryLiveScale(next);
        this.adaptLastChange = nowMs;
        this.adaptive.changes++;
      }
      return;
    }
    // headroom: walk back up in the reverse order
    if (this.tierTight) {
      this.tierTight = false;
      try { this.d.quality.setPresetOverride(VR_PRESET); } catch { /* ignore */ }
      this.adaptive.tier = 'vr';
      this.adaptLastChange = nowMs;
      this.adaptive.changes++;
      return;
    }
    if (this.foveation > VR_FOVEATION_MIN + 0.001) {
      this.foveation = clampN(this.foveation - 0.05, VR_FOVEATION_MIN, VR_FOVEATION_MAX);
      this.applyFoveation();
      this.adaptLastChange = nowMs;
      this.adaptive.changes++;
      return;
    }
    const next = clampN(this.adaptive.nextScale + 0.05, VR_FS_MIN, VR_FS_MAX);
    if (next > this.adaptive.nextScale + 0.001) {
      this.adaptive.nextScale = next;
      this.tryLiveScale(next);
      this.adaptLastChange = nowMs;
      this.adaptive.changes++;
    }
  }

  private applyFoveation(): void {
    try {
      this.d.renderer.xr.setFoveation(this.foveation);
      this.stats.foveation = this.foveation;
      this.adaptive.foveation = this.foveation;
    } catch { /* ignore */ }
  }

  /**
   * TRY IT, AND BELIEVE THE RESULT: build a second XR layer at `scale`, hand it to the session, and
   * check whether three's WebXRManager followed (it caches its layer in a closure, so
   * `getBaseLayer()` still returns the OLD one). If it did not, put the old layer straight back and
   * remember that a live swap does not work on this build — which is the documented answer for
   * three r187 (see §7).
   */
  private tryLiveScale(scale: number): void {
    if (this.liveScaleOK === 0) { this.adaptive.liveSwap = 'unsupported'; return; }
    const s = this.session;
    const gl = this.d.renderer.getContext();
    const Layer: any = (window as any).XRWebGLLayer;
    if (!s || !gl || typeof Layer !== 'function' || typeof s.updateRenderState !== 'function') {
      this.liveScaleOK = 0;
      this.adaptive.liveSwap = 'unsupported';
      return;
    }
    const old = s.renderState ? s.renderState.baseLayer : null;
    try {
      const layer = new Layer(s, gl, { alpha: true, antialias: true, depth: true, stencil: true, framebufferScaleFactor: scale });
      s.updateRenderState({ baseLayer: layer });
      const followed = this.d.renderer.xr.getBaseLayer() === layer;
      if (followed && s.renderState && s.renderState.baseLayer === layer) {
        this.liveScaleOK = 1;
        this.adaptive.liveSwap = 'ok';
        this.adaptive.scale = scale;
        return;
      }
      // three did not follow: revert in the same frame so nothing renders through the wrong layer
      if (old) s.updateRenderState({ baseLayer: old });
      this.liveScaleOK = 0;
      this.adaptive.liveSwap = 'unsupported';
    } catch {
      try { if (old) s.updateRenderState({ baseLayer: old }); } catch { /* ignore */ }
      this.liveScaleOK = 0;
      this.adaptive.liveSwap = 'unsupported';
    }
  }

  // ------------------------------------------------------------------ the replay contract
  /**
   * THE SIBLING PASS'S REPLAY HANDLE, read at RUNTIME ONLY:
   *   __MJ.replayInfo()  -> { playing, slowmo, t, duration }
   *   __MJ.replayTruck() -> { x, y, z, yawDeg } | null   (the RE-PLAYED truck's pose)
   * Nothing here imports or assumes it: an optional call behind a typeof check, and a handle that
   * is not there answers "not playing". While it reports a replay in flight the rig rides the
   * re-played truck instead of the live one — the player asked for the replay, so the replay is
   * what the head follows (and the world-space UI, and the cab, ride the rig).
   * MEASURED GOTCHA (`src/main.ts`): the replay path returns from the frame body BEFORE the
   * `vr.updateRig(dt)` call site, so during a replay main.ts never poses the rig — it would freeze
   * on the last live pose (measured: the rig 16 m behind the replayed truck). That is why
   * `readFrame()` re-poses the rig itself while a replay is playing: one call site either way, no
   * double update, and the live path in main.ts is untouched.
   */
  private pollReplay(): boolean {
    this.rpPlaying = false;
    this.rpTruck = null;
    try {
      const h: any = (window as any).__MJ;
      if (!h || typeof h.replayInfo !== 'function') return false;
      const info = h.replayInfo();
      if (!info || info.playing !== true) return false;
      this.rpPlaying = true;
      this.rpTruck = typeof h.replayTruck === 'function' ? h.replayTruck() : null;
      return true;
    } catch { return false; }
  }

  // ------------------------------------------------------------------ the rig
  /**
   * Put the rig on the driver's eye. Called once per frame from src/main.ts INSTEAD of
   * updateCamera() while presenting (the flat camera is not driven at all in VR — three writes the
   * camera's local pose from the headset, and this is the parent it is written into).
   */
  updateRig(dt: number, replayPolled = false): void {
    const root = this.d.truckRoot;
    const p = root.position, q = root.quaternion;
    // the seated-height trim (src/xrComfort.ts) moves the eye, and the cab with it
    const eyeY = this.eyeBaseY + this.comfort.seat;
    if (eyeY !== this.eyeY) { this.eyeY = eyeY; this.placeCab(); }

    // ---- THE REPLAY CONTRACT (see pollReplay) ------------------------------------------------
    if (!replayPolled) this.pollReplay();
    const rpT: any = this.rpPlaying ? this.rpTruck : null;
    const following = !!(rpT
      && Number.isFinite(rpT.x) && Number.isFinite(rpT.y) && Number.isFinite(rpT.z));
    this.replayFollowing = following;

    // the pose the rig copies: the live truck, or the re-played one
    if (following) {
      _q2.setFromAxisAngle(_upY, ((Number(rpT.yawDeg) || 0) * Math.PI) / 180);
      _v3.set(Number(rpT.x), Number(rpT.y), Number(rpT.z));
    } else {
      _q2.copy(q);
      _v3.copy(p);
    }

    if (Number.isFinite(_v3.x) && Number.isFinite(_v3.y) && Number.isFinite(_v3.z)
      && Number.isFinite(_q2.x) && Number.isFinite(_q2.y) && Number.isFinite(_q2.z) && Number.isFinite(_q2.w)) {
      // the eye offset in the truck's own frame, then the truck's pose
      _v.set(0, this.eyeY + this.floorOffset, this.eyeZ).applyQuaternion(_q2).add(_v3);
      this.rig.position.copy(_v);
      this.rig.quaternion.copy(_q2).multiply(_flip);
      this.rig.updateMatrix();
      // a non-finite truck pose keeps the last good rig pose instead of throwing the head into NaN
    }
    // recentre: zero the head's yaw once we have a real head pose to read (the first rendered frame)
    if (this.autoZero && this.rendered > 0) { this.autoZero = false; this.recentre(); }
    // frame-time bookkeeping (the headset's own cadence — 72/80/90 Hz is what this sees)
    if (dt > 0) {
      const ms = dt * 1000;
      this.stats.lastFramesMs = Math.round(ms * 10) / 10;
      this.stats.frameMsEma = Math.round((this.stats.frameMsEma * 0.9 + ms * 0.1) * 10) / 10;
      if (ms > 22) this.stats.slowFrames++;
    }

    // ---- the truck's own motion, for the G-lean and the landing impact (no physics read) ----
    // (not while a replay is being followed: the rig is riding a pose, not the live body)
    if (!following && this.havePrev && dt > 0 && dt < 0.2) {
      _v2.copy(p).sub(this.prevPos);
      _nose.set(0, 0, 1).applyQuaternion(q);
      const fwdMps = _v2.dot(_nose) / dt;
      const accel = (fwdMps - this.prevSpeed) / dt;
      this.prevSpeed = fwdMps;
      const vy = _v2.y / dt;
      if (vy < 0 && -vy > this.peakDownVy) this.peakDownVy = -vy;
      // the harness G-lean: 5 m/s^2 (half a g) is the full 3 degrees
      const leanTarget = this.comfort.lean ? clampN(-accel * 0.0104, -0.052, 0.052) : 0;
      this.leanNow += (leanTarget - this.leanNow) * Math.min(1, dt * 5);
    }
    this.prevPos.copy(p);
    this.havePrev = true;

    // ---- the cab ----
    const cab = this.cab;
    if (cab) {
      if (this.truck === undefined) this.truck = (window as any).__MJ?.truck || null;
      const tl = this.truck && this.truck.lastInput ? this.truck.lastInput : null;
      const steer = tl && typeof tl.right === 'number' ? tl.right : this.d.inputs.xr.steer;
      const hb = tl && typeof tl.handbrake === 'number' ? tl.handbrake : 0;
      // THE GEAR THE SHIFTER DRAWS: in MANUAL it is src/shift.ts's own selected gear (no allocation
      // and no lag — the lever answers on the frame the shift is requested); in AUTO the box decides
      // for itself, so it is the gear the telemetry read last reported (one 10 Hz tick of lag, which
      // is invisible on a lever).
      const gear = ShiftMod.shiftIsManual() ? ShiftMod.shiftGear() : this.telGear;
      cab.update(dt, steer, gear, this.d.inputs.lastRearSteerOut, hb, this.leanNow, this.rattle);
      this.rattle *= 0.86;
      if (this.rattle < 0.00005) this.rattle = 0;
    }

    // ---- the comfort overlays (head-locked children of the camera) ----
    const ov = this.overlays;
    if (ov) {
      if (ov.visorOn !== this.comfort.visor) ov.setVisor(this.comfort.visor);
      // the rollover vignette: only when the truck is genuinely on its side or its roof
      const v = this.comfort.vignette ? VrMode.vignetteTarget(q) : 0;
      // smooth it so it fades in and out instead of popping
      const cur = this.vigNow;
      this.vigNow = cur + (v - cur) * Math.min(1, dt > 0 ? dt * (v > cur ? 10 : 4) : 1);
      if (this.vigNow < 0.004) this.vigNow = 0;
      ov.setVignette(this.vigNow);
    }
  }

  /** Re-zero the head yaw: whatever way you are looking now becomes "down the nose". */
  recentre(): boolean {
    if (!this.presenting) return false;
    _e.setFromQuaternion(this.d.camera.quaternion, 'YXZ');
    this.yaw.rotation.y = -_e.y;
    this.yaw.updateMatrix();
    return true;
  }

  /**
   * Called by src/main.ts AFTER an XR frame has rendered: it is the flag that says "there is a real
   * head pose in the camera now" (the auto-recentre waits for it) and the frame counter both the fps
   * readout and the mock-XR checks use. ALSO THE ONE PLACE THE FRAME COST IS MEASURED: the gap from
   * readFrame() to here is the CPU work of the frame (the sim, the HUD, the render submission),
   * which is what the adaptive system watches.
   */
  noteRendered(): void {
    this.rendered++;
    this.stats.frames = this.rendered;
    const nowMs = performance.now();
    const w = this.frameStartMs > 0 ? nowMs - this.frameStartMs : 0;
    if (w > 0 && w < 500) {
      this.workMs = w;
      this.workEma = this.workEma === 0 ? w : this.workEma * 0.8 + w * 0.2;
    }
  }

  /**
   * THE COMFORT VIGNETTE'S TARGET for a truck orientation, 0..1. Roll past 45 deg or pitch past
   * 50 deg fades it in over the next 12 deg. A static so the probes can exercise the rollover
   * trigger without rolling the truck — Jolt's WASM binding exposes GetRotation() but no setter,
   * so a scripted rollover is not possible in the harness.
   */
  static vignetteTarget(q: THREE.Quaternion): number {
    _e2.setFromQuaternion(q, 'YXZ');
    const roll = Math.abs(_e2.z), pitch = Math.abs(_e2.x);
    return clampN(Math.max((roll - 0.78) / 0.35, (pitch - 0.87) / 0.35), 0, 1);
  }

  // ------------------------------------------------------------------ comfort
  /** Apply a comfort change (the pause sheet and the probes land here). Persists. */
  setComfort(patch: Partial<VrComfortState>): VrComfortState {
    const next = sanitizeComfort({ ...this.comfort, ...patch });
    this.comfort = next;
    saveVrComfort(next);
    this.placeCab();
    this.haptics.enabled = next.haptics;
    if (this.overlays) {
      this.overlays.setVisor(next.visor);
      this.overlays.resize(this.d.camera.fov);
    }
    if (!next.vignette) { this.vigNow = 0; this.overlays?.setVignette(0); }
    if (!next.handSteer) { this.handSteerActive = false; this.handAngle = 0; }
    return next;
  }

  /** Put every comfort switch back to its shipped default (the pause sheet's RESET row). */
  resetComfort(): VrComfortState { return this.setComfort({ ...VR_COMFORT_DEFAULTS }); }

  // ------------------------------------------------------------------ probes
  /** Everything the mock-XR / real-headset checks read. */
  status(): Record<string, any> {
    const cam = this.d.camera, xr = this.d.renderer.xr;
    const xc: any = xr.getCamera();
    const rs: any = this.session && this.session.renderState ? this.session.renderState : null;
    const layer: any = rs && rs.baseLayer ? rs.baseLayer : null;
    const cab = this.cab;
    return {
      probed: this.probed, supported: this.supported, presenting: this.presenting,
      active: this.active, referenceSpace: this.stats.referenceSpace, floorOffset: this.floorOffset,
      rig: { pos: this.rig.position.toArray().map((v) => Math.round(v * 1000) / 1000), inScene: !!this.rig.parent },
      yaw: Math.round(this.yaw.rotation.y * 1000) / 1000,
      cameraParent: cam.parent === this.yaw ? 'xrYaw' : (cam.parent ? cam.parent.name || 'other' : 'none'),
      cameraWorld: cam.getWorldPosition(_v).toArray().map((v) => Math.round(v * 1000) / 1000),
      cameraLocal: cam.position.toArray().map((v) => Math.round(v * 1000) / 1000),
      /** The eye the rig is placed on, in the truck's body space (metres). */
      eye: {
        depsY: Math.round(this.d.eyeY * 1000) / 1000, depsZ: Math.round(this.d.eyeZ * 1000) / 1000,
        vrY: Math.round(this.eyeY * 1000) / 1000, vrZ: Math.round(this.eyeZ * 1000) / 1000,
        cabBuiltForY: CAB_EYE_Y, cabBuiltForZ: CAB_EYE_Z,
      },
      eyes: xc && xc.cameras ? xc.cameras.length : 0,
      eyeX: xc && xc.cameras && xc.cameras.length === 2
        ? Math.round((xc.cameras[1].position.x - xc.cameras[0].position.x) * 1000) / 1000 : 0,
      fovDeg: Math.round(cam.fov * 10) / 10,
      canvas: `${this.d.renderer.domElement.width}x${this.d.renderer.domElement.height}`,
      layer: layer ? { fbW: layer.framebufferWidth, fbH: layer.framebufferHeight, foveation: (layer as any).fixedFoveation } : null,
      framebufferScale: this.stats.framebufferScale, foveation: this.stats.foveation,
      views: xc && xc.cameras ? xc.cameras.length : 0, frames: this.stats.frames,
      frameMs: this.stats.lastFramesMs, frameMsEma: this.stats.frameMsEma, slowFrames: this.stats.slowFrames,
      dash: this.dashOn, flatDriver: this.flatDriver,
      dashInRig: !!(cab && cab.panel.parent === cab.panel.parent && cab.body.parent === this.rig),
      panel: {
        on: this.dashOn, hz: PANEL_HZ, draws: this.panelDraws, hzPeak: this.panelHzPeak,
        size: `${PANEL_W}x${PANEL_H}`, hasTexture: !!this.panelTexture,
        rpm: Math.round(this.telRpm), limiter: this.limiterCut, speedMph: Math.round(this.hudSpeed),
        gear: this.telGear, clock: this.hudClock, steerMode: this.steerMode,
        rearSteer: Math.round(this.d.inputs.lastRearSteerOut * 100) / 100, banner: this.banner,
        penalty: this.penalty,
      },
      cab: cab ? {
        meshes: cab.stats.meshes, tris: cab.stats.tris, perMesh: cab.stats.perMesh,
        inRig: !!cab.body.parent && cab.body.parent === this.rig,
        bodyPos: cab.body.position.toArray().map((v) => Math.round(v * 1000) / 1000),
        bodyRotY: Math.round(cab.body.rotation.y * 1000) / 1000,
        panelVisible: cab.panel.visible,
        pose: cab.wheelPose(),
        visible: cab.body.visible,
      } : null,
      haptics: this.haptics.status(),
      adaptive: {
        enabled: this.adaptive.enabled, scale: this.adaptive.scale, foveation: this.adaptive.foveation,
        tier: this.adaptive.tier, nextScale: Math.round(this.adaptive.nextScale * 1000) / 1000,
        decisions: this.adaptive.decisions, changes: this.adaptive.changes,
        liveSwap: this.adaptive.liveSwap, learnedFs: this.learnedFs,
        workMs: this.adaptive.workMs.slice(-40), lastWorkMs: this.adaptive.lastWorkMs,
        lastTargetMs: this.adaptive.lastTargetMs, overBudget: this.adaptive.overBudget,
        windowMs: ADAPT_WINDOW_MS, minChangeMs: ADAPT_MIN_CHANGE_MS,
      },
      comfort: { ...this.comfort, defaults: { ...VR_COMFORT_DEFAULTS } },
      overlays: {
        visor: !!this.overlays && this.overlays.visorOn,
        vignette: this.overlays ? this.overlays.vignetteOn : false,
        vignetteAlpha: Math.round(this.vigNow * 100) / 100,
        parentIsCamera: !!this.overlays && this.overlays.visor.parent === this.d.camera,
      },
      impact: {
        last: Math.round(this.lastImpact * 100) / 100,
        peakDownVy: Math.round(this.peakDownVy * 100) / 100,
        rattle: Math.round(this.rattle * 10000) / 10000,
      },
      shift: {
        manual: ShiftMod.shiftIsManual(), gear: ShiftMod.shiftGear(),
        dir: this.shiftDir, accepted: this.shiftAccepted, at: this.shiftAt, calls: this.shiftCalls,
        hasPadShiftExport: typeof (ShiftMod as any).padShift === 'function',
      },
      handSteer: {
        on: this.comfort.handSteer, active: this.handSteerActive,
        poseOK: this.handSteerPoseOK, angle: Math.round(this.handAngle * 1000) / 1000,
      },
      controller: {
        active: this.d.inputs.xr.active, forward: this.xrFwd, steer: this.xrSteer,
        rearSteer: this.xrRear, handbrake: this.xrHb,
        shiftUp: this.d.inputs.xr.shiftUp, shiftDown: this.d.inputs.xr.shiftDown,
      },
      /** THE WORLD-SPACE UI (src/xrUi.ts): which screen, the pointer, the buttons, the cost. */
      ui: this.ui ? this.ui.status() : null,
      /** the sibling pass's replay handle, if it is there: are we riding the re-played truck? */
      replay: { following: this.replayFollowing, hasHandle: typeof (window as any).__MJ?.replayInfo === 'function' },
      stats: { ...this.stats },
    };
  }

  /**
   * The XR frame the mock device handed this module, so a test harness can attach controller GRIP
   * poses to it (the mock's own `getPose` answers null). Probe only — nothing in the game reads it.
   */
  get debugFrame(): any { return this.lastFrame; }
  /** The cab's live control state (probe only). */
  cabPose(): Record<string, number> | null { return this.cab ? this.cab.wheelPose() : null; }
  /** Force a panel repaint (probe only). */
  repaintPanel(): boolean { if (!this.panelCtx) return false; this.drawPanel(); return true; }
  /** Probe: the world-space UI layer's status (the same object as `status().ui`). */
  uiStatus(): Record<string, any> | null { return this.ui ? this.ui.status() : null; }
  /** Probe: the world-space UI's canvas (read its pixels back, never used by the game). */
  uiCanvas(): HTMLCanvasElement | null { return this.ui ? this.ui.canvasEl : null; }
  /** Probe: the world-space UI's paint counter. */
  get uiPaints(): number { return this.ui ? this.ui.paintCount : 0; }
  /** Probe: toggle the world-space UI panel exactly as the right A button does. */
  uiToggle(): boolean { return this.toggleUiPanel(); }
  /** Turn the adaptive system off / on (probe only). */
  setAdaptive(on: boolean): boolean { this.adaptive.enabled = on === true; return this.adaptive.enabled; }
  /** The haptic channel vocabulary (probe only). */
  static hapticNames(): readonly string[] { return HAPTIC_NAMES; }
}

/**
 * Wire the VR entry buttons and keep them honest: `shown` is the ONLY thing that makes a VR entry
 * visible, and it is only true when the browser says an `immersive-vr` session is available. A
 * click starts the session (a user gesture is required, which is why the handler is on the button
 * and not on a timer or a keypress swallowed elsewhere).
 */
export function mountVrEntries(
  vr: VrMode,
  entries: Array<{ el: HTMLElement | null; sub?: HTMLElement | null }>,
): { refresh(): Promise<boolean> } {
  const paint = (on: boolean) => {
    for (const e of entries) {
      if (!e.el) continue;
      if ('hidden' in e.el) (e.el as any).hidden = !on;
      e.el.classList.toggle('mj-vr-off', !on);
      e.el.setAttribute('aria-hidden', on ? 'false' : 'true');
      if (e.sub) e.sub.textContent = on ? 'Seated cockpit · head tracking' : 'No headset browser';
    }
  };
  const bind = (el: HTMLElement | null) => {
    if (!el) return;
    el.addEventListener('click', (ev) => {
      ev.preventDefault();
      void vr.enter().then((r) => {
        if (!r.ok) {
          console.warn('[vr] could not start a session:', r.reason);
          try { window.dispatchEvent(new CustomEvent('mj-vr-fail', { detail: r })); } catch { /* ignore */ }
        }
      });
    });
  };
  for (const e of entries) bind(e.el);
  const refresh = async (): Promise<boolean> => {
    const on = await vr.probe();
    paint(on);
    return on;
  };
  paint(false);
  void refresh();
  return { refresh };
}

/** The haptic channel codes, exported so a probe can name them (they are the panel's vocabulary). */
export const VR_HAPTIC_CHANNELS = { HAPTIC_RPM, HAPTIC_KICK, HAPTIC_IMPACT, HAPTIC_RUMBLE, HAPTIC_SLIP };
/** The hand bitmask bits used by src/xrHaptics.ts. */
export const VR_HAND_BITS = { HAND_LEFT, HAND_RIGHT, HAND_BOTH };
/** The seated-height trim's limit, re-exported for the pause sheet. */
export const VR_SEAT_LIMIT = SEAT_LIMIT;
