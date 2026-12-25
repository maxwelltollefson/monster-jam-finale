/**
 * xr.ts — THE VR COCKPIT: a seated WebXR `immersive-vr` session in the driver's seat.
 *
 * What the player asked for: "I would also like to support VR headsets with this so that you can go
 * first person and look around and it be really realistic."  Everything below is in service of one
 * idea: **you are sitting where the driver sits, at 1:1 metres, and your own neck does the looking.**
 *
 * ---------------------------------------------------------------------------------------------
 * 1. THE RIG — where the stereo camera lives
 * ---------------------------------------------------------------------------------------------
 * The flat game already has the driver's eye: `CAM_EYE_Y = 1.63`, `CAM_EYE_Z = 0.80` in
 * src/main.ts (metres up and forward in the TRUCK's own frame — the deepest eye position the body
 * allows without the cowl/roll-bar cutting the frame in half). VR uses THE SAME NUMBERS, because
 * that is the one place in the game that has been tuned to be a seated eye.
 *
 *   scene
 *     └─ xrRig        position = truck.root.position + truck.quaternion * (0, EYE_Y, EYE_Z)
 *        │            quaternion = truck.root.quaternion * Ry(180°)   (the camera looks down -Z,
 *        │            the truck's nose is +Z, exactly the flip updateCamera()'s onboard branch does)
 *        ├─ xrYaw     the RECENTRE offset: Ry(-headYaw) so "straight ahead" is the truck's nose
 *        │   └─ camera  ← three's WebXRManager overwrites this camera's LOCAL transform with the
 *        │                raw head pose every frame (updateUserCamera), so the camera stays a child
 *        │                and the RIG is what moves: the truck's roll/pitch/jolt carries the head
 *        │                with it and the headset's 6DoF pose is applied inside that frame.
 *        └─ dash      a 0.6 x 0.15 m diegetic strip panel (see §4)
 *
 * That hierarchy is the whole trick, and it is not obvious: three's `WebXRManager.updateCamera()`
 * makes the XR camera a CHILD of whatever the user camera's parent is —
 * `cameraXR.matrixWorld = parent.matrixWorld * cameraXR.matrix` — so parenting the flat camera to
 * a group is what turns "the head pose relative to the reference space" into "the head pose inside
 * the truck". The camera is re-parented on enter and un-parented on exit; while flat its parent is
 * null and src/main.ts's updateCamera() owns its world transform exactly as before.
 *
 * SCALE IS 1:1 AND STAYS 1:1. The world is authored in metres (the truck is ~5 m long, the tyres
 * are 0.8382 m in radius, a Monster Jam truck's roof is ~3.6 m). The rig's origin is the eye, the
 * head pose is added at scale 1, so a 1.7 m person in a 3.5 m-high cab gets a 3.5 m-high view —
 * no world scale factor, no IPD fudge. The IPD is the headset's own (the runtime puts it in the
 * two view matrices); nothing here touches it.
 *
 * REFERENCE SPACE: `local`, not `local-floor` (three's default is `local-floor`).
 *   - `local`        origin = where the viewer's head was when the space was created. The head pose
 *                    starts at ~(0,0,0), so "the rig is at the driver's eye" is literally true: the
 *                    eye lands on CAM_EYE_Y/CAM_EYE_Z and the head's translations are LEANING in
 *                    the seat. This is what a seated cockpit wants.
 *   - `local-floor`  origin = the real floor, the head sits ~1.2 m up when seated and ~1.7 m when
 *                    standing. Placing the rig at the eye would float the driver a metre out of
 *                    the roof; placing it on the chassis floor means the eye height follows the
 *                    player's real height and a standing player pokes through the roll cage.
 *   `local` is mandatory for `immersive-vr` sessions (WebXR Device API §"XRReferenceSpaceType"),
 *   so it is always available; `local-floor` is requested as an optional feature only as the
 *   fallback (see FLOOR_FALLBACK below) and the rig compensates with SEATED_HEAD_M.
 *
 * RECENTRE: XR runtime recentring (the long-press on the Quest's Oculus button, SteamVR's
 * "reset seated position") re-zeros the reference space's yaw, and this module ALSO re-zeros its
 * own yaw offset on the left thumbstick click, because a player who starts a session looking over
 * their left shoulder would otherwise drive looking sideways for the rest of the run:
 * `recentre()` reads the head's yaw back out of the camera's local quaternion (which the XR manager
 * wrote) and sets `xrYaw.rotation.y = -yaw`. It also runs once automatically on the first rendered
 * XR frame after entering.
 *
 * ---------------------------------------------------------------------------------------------
 * 2. RENDERING — what is given up
 * ---------------------------------------------------------------------------------------------
 * `renderer.xr.enabled = true` at construction (it costs the flat path nothing: `isPresenting` is
 * false, so WebGLRenderer's XR branches are a flag test).
 *
 * THE FRAME LOOP: the flat loop stays `requestAnimationFrame(frame)` in src/main.ts, untouched.
 * While a session is live, src/main.ts returns early from that loop and three drives the frames
 * instead: `renderer.xr.setAnimationLoop(cb)` — the WebXRManager's own loop, whose rAF context is
 * the XRSession (WebGLAnimation.setContext(session) in setSession), so `cb(time, xrFrame)` runs
 * once per HEADSET frame with the XrFrame in hand. (NOT `renderer.setAnimationLoop(cb)`: that one
 * also arms the renderer's internal WINDOW rAF loop and would double-tick the sim. Measured: the
 * two loops together produced 2 frames per vsync.)
 *
 * POST-PROCESSING IS BYPASSED IN VR, and this is the one visual thing that is lost. The flat
 * funnel is `composer.render()`: RenderPass → UnrealBloomPass (5 fullscreen passes over a 5-level
 * mip chain) → OutputPass → SMAAPass (3 fullscreen passes). In stereo that is ~20 fullscreen
 * passes x 2 eyes per headset frame, on a mobile GPU, at 72-90 Hz, and the composer renders to a
 * single target so it cannot be pointed at the swapchain at all. So while presenting, `render()`
 * in src/main.ts calls `renderer.render(scene, camera)` and the composer is not touched:
 *   · NO BLOOM. Nothing glows: the stadium lights' halos, the fireworks' bloom, the bright rim on
 *     the livery. (The fireworks themselves still draw — they just do not bloom.)
 *   · NO SMAA. The XR layer gets `antialias: true` from three's layer init (the context was
 *     created with `antialias` only on the phone presets), so what AA there is comes from the
 *     layer's own MSAA, not from SMAA's three passes.
 *   · The ACES tone map and the sRGB encode are NOT lost: three applies `renderer.toneMapping` and
 *     the render target's colourSpace (`renderer.outputColorSpace`) to the XR render target
 *     (`WebGLPrograms`: `currentRenderTarget.isXRRenderTarget === true`), which is the same thing
 *     the phone presets get from their no-post path. So the VR image is tonemapped and sRGB —
 *     it is the flat no-post image, in stereo, without the glow.
 *
 * ---------------------------------------------------------------------------------------------
 * 3. COMFORT — the seated-cockpit rules, and which ones this implementation keeps
 * ---------------------------------------------------------------------------------------------
 *   · SEATED, NO PLAYER TRANSLATION. The rig is fixed to the truck's seat; the player's own
 *     locomotion is the truck's. No thumbstick teleport/smooth-locomotion: disorienting at best,
 *     and it is not what a cockpit is.
 *   · NO ARTIFICIAL CAMERA SHAKE. The flat chase camera's landing kick (`CAM_SHAKE_MAX = 0.16` m
 *     of random position jitter plus a roll jitter, decaying at 7/s) is Nausea Source #1 in a
 *     headset, so it is CUT TO ZERO in VR: the rig copies the truck's pose only. What the player
 *     still gets is the honest one — the truck's real suspension jolt, which moves the camera
 *     because the truck moved. The landing is still audible (audio.impact is unchanged).
 *   · NO FORCED CAMERA ROTATION. The frame never yaws or pitches the view for the player: no
 *     camera-relative smoothing, no look-ahead, no auto-centring, no roll stabilisation. Every
 *     degree of rotation you see came from your own neck or from the truck's rigid body.
 *   · ROLLOVER: the flat game's rollover assist writes a real body pose (src/rolloverAssist.ts) —
 *     it is physics, not camera, so it is left alone; but the auto-RESET it can end in is a
 *     teleport, which in a headset is the one remaining comfort event. Driving the reset from the
 *     right controller's B button (see §5) puts it back in the player's hands.
 *   · ONE CAMERA ONLY: the onboard eye. The chase camera has no meaning in VR (it is a third-person
 *     rig), so `camMode` is ignored while presenting and the player's flat choice is untouched —
 *     leaving VR restores whatever they had.
 *   · THE HUD IS DOM, so it is invisible in a headset. See §4.
 *
 * ---------------------------------------------------------------------------------------------
 * 4. THE DASH — what the player can still see in the headset
 * ---------------------------------------------------------------------------------------------
 * The speed / gear / clock HUD is DOM (#hud in index.html) and a headset cannot show it. Since
 * those three numbers are the driver's only feedback, VR gets ONE cheap diegetic panel: a
 * 0.6 x 0.15 m plane parented to the rig (so it lives in the CAB, not on the player's face), 42 cm
 * below the eye and 85 cm ahead, textured from a 512x128 2D canvas redrawn at 4 Hz with
 * `42 MPH · GEAR 2 · 1:23`. Cost: one more draw call per eye and one small texture upload 4x/s.
 * It is unlit (MeshBasicMaterial, toneMapped:false) so it stays readable under the ACES tone map.
 * Everything else the flat HUD shows (the judge score, the chassis dots, the damage map, the
 * countdown, the banners) is BLIND IN VR and is a documented limit of this pass.
 * Turn the panel off with `?vrdash=0` (or `__MJ.vr.setDash(false)`).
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
 *   LEFT  Y/B (secondary)  cycle the steer mode (FWD / 4WS / CRAB)
 *   RIGHT B/Y (secondary)  RESET the truck (the 'R'/'reset' action)
 *   RIGHT A/X (primary)    toggle the dash panel
 * ONE controller only: its trigger is the throttle, its stick steers the front axle, its grip is
 * the handbrake, its thumbstick click recentres (so a single controller is drivable).
 *
 * A CONNECTED GAMEPAD STILL WORKS IN VR: src/inputs.ts prefers the gamepad while it is producing
 * input (the existing `padActive()` rule) and falls back to the VR controllers when it is idle, so
 * a wheel/pad on the desk keeps driving and the controllers take over when the pad goes quiet. The
 * keyboard and the touch pad are untouched and still work (touch is meaningless in a headset, the
 * keyboard is not).
 *
 * ---------------------------------------------------------------------------------------------
 * 6. PERFORMANCE — the VR tier (the make-or-break part)
 * ---------------------------------------------------------------------------------------------
 * A standalone headset renders TWO eyes at 72-90 Hz. The flat desktop frame measured here is ~196
 * draw calls / 1.10 M triangles at the chase camera and ~197 / 1.07 M onboard (764x429, post on,
 * 4096 shadow map); a phone frame is ~2x that in draw calls (the depth pass is 241 of 490 on the
 * iPhone proxy, docs/PERF-pass9.md). Doubling the COLOUR pass for two eyes and asking a Quest 3's
 * Adreno to do it 72 times a second from a 4096 shadow map is not a thing that works. So entering
 * VR applies a preset OVERRIDE through src/quality.ts (`setPresetOverride`, the manager's own
 * supported hook — the player's GRAPHICS setting is not modified, so leaving VR restores exactly
 * the preset they had):
 *
 *   bloom / smaa        off   — the composer is bypassed anyway (see §2)
 *   shadowsEnabled      off   — the depth pass is the single biggest item in a flat frame
 *   crowdFraction       0.15  — 56-triangle instanced spectators, the biggest vertex load
 *   dustFraction        0.30  — the dust point sprites
 *   detailLod           2     — the Low rung: tiny hardware, chassis cage, 94k-tri lug set, wreck bits
 *   propCull            40 m  — static props / wrecks beyond 40 m are not drawn
 *   stepHz              60    — one 1/60 s step is the same sim time per step as two 1/120 s steps
 *                               for the same cost, so the physics bill per frame halves
 *   dynamicResolution   off   — the XR layer owns the resolution, not the page scaler
 *
 * Plus the two XR-only levers, both set BEFORE the session is requested:
 *   renderer.xr.setFramebufferScaleFactor(V)  0.8 by default (?vrfs=0.6..1.0). V scales the eye
 *                                             swapchain: 0.8 is 64 % of the pixels of 1.0, which
 *                                             is the one lever that buys the most on a mobile GPU.
 *   renderer.xr.setFoveation(F)               1.0 = maximum fixed foveation (the runtime shades
 *                                             the periphery at a lower rate). three writes it to
 *                                             XRProjectionLayer.fixedFoveation, or to the
 *                                             non-standard XRWebGLLayer.fixedFoveation on the
 *                                             Quest runtime, whichever exists.
 *
 * NOTHING HERE COSTS THE FLAT PATH ANYTHING. Every allocation in this module (the rig groups, the
 * dash canvas/texture/material) happens in the constructor — one Group, one CanvasTexture and one
 * Mesh at boot, none of them in the scene until a session starts. There is no per-frame work in
 * the flat path at all: `readFrame()` is only called from the XR animation loop and `updateRig()`
 * only from the presenting branch of src/main.ts's camera update.
 *
 * ---------------------------------------------------------------------------------------------
 * 7. GATING — never a dead button
 * ---------------------------------------------------------------------------------------------
 * `probe()` asks `navigator.xr.isSessionSupported('immersive-vr')` and the VR entry is ONLY shown
 * when that resolves true. On iOS (every iOS browser: Safari, Chrome, Firefox — WebXR is not
 * implemented, and every browser on iOS is WebKit) and on a desktop with no headset attached it
 * resolves false, so the menu tile stays hidden and the pause row is not offered. `requestSession`
 * is only ever called from the click handler itself, because entering VR must be a user gesture.
 */
import * as THREE from 'three';
import type { Inputs } from './inputs';
import type { QualityManager } from './quality';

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

/** Framebuffer scale factor for the eye swapchain: `?vrfs=0.6..1.0` (default 0.8). */
const VR_FS_DEFAULT = 0.8;
/** Fixed foveation handed to the runtime: 1.0 = maximum perspective foveation. */
const VR_FOVEATION = 1.0;
/** Nominal seated eye height above the floor for the `local-floor` fallback (metres). */
const SEATED_HEAD_M = 1.20;
/** Dash panel: redraw rate (Hz) and its size/placement in the rig's own frame (metres). */
const DASH_HZ = 4;
const DASH_W = 0.60, DASH_H = 0.15;
const DASH_POS = { x: 0, y: -0.42, z: -0.85 };

export interface VrDeps {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  inputs: Inputs;
  quality: QualityManager;
  /** The truck's visual root — its pose is written by the game loop every frame. */
  truckRoot: THREE.Object3D;
  /** The seated driver's eye in the truck's frame, metres (CAM_EYE_Y / CAM_EYE_Z in main.ts). */
  eyeY: number;
  eyeZ: number;
  /** main.ts: the flat animation loop must stand down (true) / stand back up (false). */
  onLoop(on: boolean): void;
  /** main.ts: the session finished (or never started) — refresh anything UI-shaped. */
  onSession(active: boolean): void;
}

/** Scratch: nothing in this module allocates per frame. */
const _v = new THREE.Vector3();
const _flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _e = new THREE.Euler(0, 0, 0, 'YXZ');

const clamp1 = (v: number) => (v > 1 ? 1 : v < -1 ? -1 : v);
/** Thumbstick deadzone with a rescale, so a resting stick reads exactly 0. */
function dead(v: number, dz: number): number {
  if (!Number.isFinite(v)) return 0;
  const a = Math.abs(v);
  if (a <= dz) return 0;
  return Math.sign(v) * ((a - dz) / (1 - dz));
}

/** `?vrfs=0.7` — the eye swapchain scale (clamped 0.5..1.0). */
function readFsParam(): number {
  try {
    const q = new URLSearchParams(location.search).get('vrfs');
    if (q === null) return VR_FS_DEFAULT;
    const v = Number(q);
    if (!Number.isFinite(v)) return VR_FS_DEFAULT;
    return Math.min(1, Math.max(0.5, v));
  } catch { return VR_FS_DEFAULT; }
}

/** `?vrdash=0` — the diegetic dash strip off. */
function readDashParam(): boolean {
  try { return new URLSearchParams(location.search).get('vrdash') !== '0'; } catch { return true; }
}

// ------------------------------------------------------------------------------------------------
/** The VR mode: detection, the rig, the session, the controllers, the dash. */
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

  private rig: THREE.Group;
  private yaw: THREE.Group;
  private dashMesh: THREE.Mesh | null = null;
  private dashCanvas: HTMLCanvasElement | null = null;
  private dashCtx: CanvasRenderingContext2D | null = null;
  private dashTexture: THREE.CanvasTexture | null = null;
  private dashOn = readDashParam();
  private dashAt = 0;
  private dashText = '';
  private dashSpeed = 0;
  private dashGear = 1;
  private dashClock = '--:--';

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

  constructor(private d: VrDeps) {
    this.rig = new THREE.Group();
    this.rig.name = 'xrRig';
    this.rig.matrixAutoUpdate = true;
    this.yaw = new THREE.Group();
    this.yaw.name = 'xrYaw';
    this.rig.add(this.yaw);
    this.buildDash();
    // renderer.xr.enabled is a flag test in WebGLRenderer.render() — with isPresenting false the
    // flat path takes exactly the branch it took before. It must be set before any session.
    d.renderer.xr.enabled = true;
    d.renderer.xr.setReferenceSpaceType('local');
  }

  // ------------------------------------------------------------------ the dash panel
  private buildDash(): void {
    try {
      const c = document.createElement('canvas');
      c.width = 512; c.height = 128;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      this.dashCanvas = c;
      this.dashCtx = ctx;
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      this.dashTexture = tex;
      const mat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, fog: false, depthWrite: false });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(DASH_W, DASH_H), mat);
      mesh.position.set(DASH_POS.x, DASH_POS.y, DASH_POS.z);
      mesh.name = 'xrDash';
      mesh.castShadow = false; mesh.receiveShadow = false;
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.dashMesh = mesh;
      this.drawDash();          // paint it once so the texture is never empty
    } catch { /* a canvas-less shim: VR runs without the dash */ }
  }

  private drawDash(): void {
    const ctx = this.dashCtx;
    if (!ctx) return;
    ctx.fillStyle = '#07090e';
    ctx.fillRect(0, 0, 512, 128);
    ctx.strokeStyle = 'rgba(120,255,140,0.35)';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 504, 120);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const mph = Math.round(this.dashSpeed);
    const gear = Math.round(this.dashGear);
    ctx.font = 'bold 62px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = '#9dffb0';
    ctx.fillText(`${mph}`, 96, 66);
    ctx.font = 'bold 30px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = 'rgba(157,255,176,0.75)';
    ctx.fillText('MPH', 96, 108);
    ctx.font = 'bold 44px "Segoe UI", Arial, sans-serif';
    ctx.fillStyle = '#f4f6fb';
    ctx.fillText(`GEAR ${gear}`, 268, 52);
    ctx.fillText(this.dashClock, 268, 100);
    if (this.dashText) {
      ctx.font = 'bold 20px "Segoe UI", Arial, sans-serif';
      ctx.fillStyle = 'rgba(244,246,251,0.55)';
      ctx.fillText(this.dashText, 448, 116);
    }
    if (this.dashTexture) this.dashTexture.needsUpdate = true;
  }

  /** main.ts's HUD tick (10 Hz) hands the numbers over; the panel itself redraws at 4 Hz. */
  setDash(speedMph: number, gear: number, clock: string): void {
    this.dashSpeed = speedMph;
    this.dashGear = gear;
    this.dashClock = clock;
    if (!this.presenting || !this.dashOn) return;
    const now = performance.now();
    if (now - this.dashAt < 1000 / DASH_HZ) return;
    this.dashAt = now;
    this.drawDash();
  }

  setDashVisible(on: boolean): boolean {
    this.dashOn = on === true;
    if (this.dashMesh) this.dashMesh.visible = this.dashOn && this.presenting;
    return this.dashOn;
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
    // Both of these must be set BEFORE the session: setSession() reads them once.
    const fs = readFsParam();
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

    // ---- the rig goes into the scene, the flat camera into the rig ----
    renderer.xr.setFoveation(VR_FOVEATION);
    this.d.scene.add(this.rig);
    if (this.dashMesh) { this.yaw.add(this.dashMesh); this.dashMesh.visible = this.dashOn; }
    this.yaw.add(this.d.camera);          // three overwrites the camera's local pose every frame
    this.d.camera.matrixAutoUpdate = true;
    this.presenting = true;
    this.rendered = 0;
    this.autoZero = true;
    this.prevBtn.fill(0); this.prevBtn2.fill(0);
    this.xrSteer = this.xrRear = this.xrFwd = this.xrHb = 0;
    this.stats.enters++;
    this.stats.referenceSpace = String(this.refSpaceType);
    this.stats.framebufferScale = fs;
    this.stats.foveation = renderer.xr.getFoveation ? renderer.xr.getFoveation() || VR_FOVEATION : VR_FOVEATION;

    // the VR quality tier (the player's own GRAPHICS setting is NOT touched)
    try { this.d.quality.setPresetOverride(VR_PRESET); } catch (e) { console.warn('[vr] preset override skipped', e); }

    // the controllers feed the SAME Inputs object as the pad/keyboard
    this.d.inputs.xr.active = true;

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
    // ends, so a stale callback can never tick — and clearing it would break the NEXT session,
    // because nothing re-installs it (measured: a failed first `requestSession` cleared the
    // callback and every later session then rendered nothing at all).
    // the camera comes back out of the rig: with no parent it is the flat camera again
    try { this.yaw.remove(this.d.camera); } catch { /* ignore */ }
    try { if (this.dashMesh) this.yaw.remove(this.dashMesh); } catch { /* ignore */ }
    try { this.rig.removeFromParent(); } catch { /* ignore */ }
    this.d.inputs.xr.active = false;
    this.d.inputs.xr.forward = 0; this.d.inputs.xr.steer = 0;
    this.d.inputs.xr.rearSteer = 0; this.d.inputs.xr.handbrake = 0;
    try { this.d.quality.setPresetOverride(null); } catch { /* ignore */ }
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
    if (!s) return;
    // NO ALLOCATION: XRInputSourceArray has a length and is indexable, so it is walked by index
    // (an Array.prototype.slice per frame was the one allocation this module had, and a per-frame
    // allocation in a 72-90 Hz loop is exactly the thing the flat path's own rules forbid).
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
      return;
    }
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
    this.xrSteer = steer; this.xrRear = rear; this.xrFwd = clamp1(fwd); this.xrHb = hb;
    ins.xr.active = true;
    ins.xr.forward = this.xrFwd;
    ins.xr.steer = this.xrSteer;
    ins.xr.rearSteer = this.xrRear;
    ins.xr.handbrake = this.xrHb;

    // ---- edge-triggered actions: thumbstick clicks and the two face buttons ----
    // A = primary (index 4), B = secondary (index 5), thumbstick press = index 3.
    const lgA = btn(lg, 4) > 0.5, lgB = btn(lg, 5) > 0.5, lgS = btn(lg, 3) > 0.5;
    const rgA = btn(rg, 4) > 0.5, rgB = btn(rg, 5) > 0.5, rgS = btn(rg, 3) > 0.5;
    const L = ((lgA ? 1 : 0) | (lgB ? 2 : 0) | (lgS ? 4 : 0));
    const R = ((rgA ? 1 : 0) | (rgB ? 2 : 0) | (rgS ? 4 : 0));
    const pL = this.prevBtn[0], pR = this.prevBtn2[0];
    this.prevBtn[0] = L; this.prevBtn2[0] = R;
    const hitL = L & ~pL, hitR = R & ~pR;
    if (hitL & 4) this.recentre();                  // left thumbstick click → recentre
    if (hitL & 2) ins.emitAction('steerMode');      // left B/Y → steer mode
    if (hitR & 2) ins.emitAction('reset');          // right B/Y → reset the truck
    if (hitR & 1) this.setDashVisible(!this.dashOn); // right A/X → dash panel
  }

  // ------------------------------------------------------------------ the rig
  /**
   * Put the rig on the driver's eye. Called once per frame from src/main.ts INSTEAD of
   * updateCamera() while presenting (the flat camera is not driven at all in VR — three writes the
   * camera's local pose from the headset, and this is the parent it is written into).
   */
  updateRig(dt: number): void {
    const root = this.d.truckRoot;
    const p = root.position, q = root.quaternion;
    if (Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
      && Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.z) && Number.isFinite(q.w)) {
      // the eye offset in the truck's own frame (CAM_EYE_Y / CAM_EYE_Z), then the truck's pose
      _v.set(0, this.d.eyeY + this.floorOffset, this.d.eyeZ).applyQuaternion(q).add(p);
      this.rig.position.copy(_v);
      this.rig.quaternion.copy(q).multiply(_flip);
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
   * head pose in the camera now" (the auto-recentre waits for it) and the frame counter both the
   * fps readout and the mock-XR checks use. No arguments and no allocation — the eye count, the
   * fov and the framebuffer size are READ when a probe asks (see status()).
   */
  noteRendered(): void {
    this.rendered++;
    this.stats.frames = this.rendered;
  }

  // ------------------------------------------------------------------ probes
  /** Everything the mock-XR / real-headset checks read. */
  status(): Record<string, any> {
    const cam = this.d.camera, xr = this.d.renderer.xr;
    const xc: any = xr.getCamera();
    const rs: any = this.session && this.session.renderState ? this.session.renderState : null;
    const layer: any = rs && rs.baseLayer ? rs.baseLayer : null;
    return {
      probed: this.probed, supported: this.supported, presenting: this.presenting,
      active: this.active, referenceSpace: this.stats.referenceSpace, floorOffset: this.floorOffset,
      rig: { pos: this.rig.position.toArray().map((v) => Math.round(v * 1000) / 1000), inScene: !!this.rig.parent },
      yaw: Math.round(this.yaw.rotation.y * 1000) / 1000,
      cameraParent: cam.parent === this.yaw ? 'xrYaw' : (cam.parent ? cam.parent.name || 'other' : 'none'),
      cameraWorld: cam.getWorldPosition(_v).toArray().map((v) => Math.round(v * 1000) / 1000),
      cameraLocal: cam.position.toArray().map((v) => Math.round(v * 1000) / 1000),
      eyes: xc && xc.cameras ? xc.cameras.length : 0,
      eyeX: xc && xc.cameras && xc.cameras.length === 2
        ? Math.round((xc.cameras[1].position.x - xc.cameras[0].position.x) * 1000) / 1000 : 0,
      fovDeg: Math.round(cam.fov * 10) / 10,
      canvas: `${this.d.renderer.domElement.width}x${this.d.renderer.domElement.height}`,
      layer: layer ? { fbW: layer.framebufferWidth, fbH: layer.framebufferHeight, foveation: (layer as any).fixedFoveation } : null,
      framebufferScale: this.stats.framebufferScale, foveation: this.stats.foveation,
      views: xc && xc.cameras ? xc.cameras.length : 0, frames: this.stats.frames,
      frameMs: this.stats.lastFramesMs, frameMsEma: this.stats.frameMsEma, slowFrames: this.stats.slowFrames,
      dash: this.dashOn, dashInRig: !!(this.dashMesh && this.dashMesh.parent === this.yaw),
      controller: { active: this.d.inputs.xr.active, forward: this.xrFwd, steer: this.xrSteer, rearSteer: this.xrRear, handbrake: this.xrHb },
      stats: { ...this.stats },
    };
  }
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
