/**
 * xrUi.ts — WORLD-SPACE UI: the game's real screens as a panel you read and CLICK in a headset.
 *
 * WHY THIS EXISTS. Every screen in this game is DOM: the race BRACKET/RESULT card (src/raceHud.ts),
 * the netplay LOBBY (src/netplayUi.ts), the TRACK PICKER (src/trackPicker.ts), the PAUSE sheet
 * (src/pauseUi.ts) and the main MENU (index.html). A headset cannot see any of them, so before
 * this module VR could only ever be an untimed practice run — no AI to race, no bracket to win, no
 * second headset to play. This module puts those screens in the world, in front of the player, and
 * lets a controller ray click their buttons. Every button calls the SAME function the DOM button
 * calls (see `activate()`), and every screen reads the SAME live state (never a copy).
 *
 * ------------------------------------------------------------------------------------------------
 * 1. WHY NATIVE CANVAS PANELS, AND NOT A DOM→TEXTURE SNAPSHOT.  [MEASURED, this browser, this build]
 * ------------------------------------------------------------------------------------------------
 * The first candidate was to rasterise the real DOM overlay into a canvas (SVG foreignObject →
 * drawImage) so the existing UI markup and CSS could be reused verbatim. It was measured, and it
 * is dead twice over:
 *
 *   · `blob:` URL → **the canvas is TAINTED**. `getImageData()` throws SecurityError and, worse,
 *     `gl.texImage2D()` throws "Tainted canvases may not be loaded" — a tainted canvas cannot be a
 *     WebGL texture AT ALL, so this path cannot draw a panel, full stop. (Even a two-shape SVG
 *     taints through a blob URL: it is the blob, not the foreignObject.)
 *   · `data:` URL → not tainted, WebGL upload works, but **the game's own stylesheet rasterises to
 *     nothing**: inlining all 6 sheets (86.6 KB of cssText → a 218 KB data URL) and drawing the
 *     menu produces 0 pixels above luminance 40/255 and 4 distinct colours — a blank rectangle.
 *     Inlining `getComputedStyle()` on the same subtree instead (114 elements, 81 KB, 8.2 ms of
 *     style reads) is blank too (5 colours). Only a HAND-FILTERED subset of the CSS (21 KB, chosen
 *     by selector) renders at all — and it renders BROKEN: white tiles where the gradients were,
 *     the header invisible, the last tile clipped. So "reuse the real UI verbatim" is not a thing
 *     that can be had: the stylesheet has to be hand-edited either way, and once it is, it is no
 *     longer the real UI.
 *   · Cost: a snapshot is ~13 ms of raster (encode 0.1 + decode 12 + draw 1.3) plus ~6.5 ms of
 *     clone + XMLSerializer plus the CSS filtering — ≈ 20 ms of main-thread time, i.e. 1.4 frames
 *     of a 13.9 ms headset budget, and it can never run inside an XR frame.
 *   · The flat UI's `backdrop-filter: blur()`, CSS animations and `clamp()`/`vw` layout keyed to a
 *     phone viewport do not survive the crossing at all, and its 9-11 px type is unreadable when
 *     scaled to 1.5-2 m.
 *   Screenshot evidence: `scratch/mj/vr-ui/shots/dom_to_texture_AB.png`, numbers in
 *   docs/WEBXR-RESEARCH.md §10.
 *
 * So the panels are NATIVE 2D CANVAS, painted in the cab panel's own visual language (dark rounded
 * panels, the #ffd400 accent, the same font stack) at TYPE SIZES CHOSEN FOR THE DISTANCE:
 *
 *   canvas 1152 x 720 px  ·  quad 1.30 x 0.8125 m  ·  1.60 m in front of the eye, 0.13 m below it
 *   → 886 canvas px per metre → a 26 px label is a 29 mm glyph → **1.05 deg** at 1.60 m, a 46 px
 *     title is 1.86 deg. (A 1 deg glyph is the usual minimum for comfortable reading in a
 *     headset; the flat UI's 9 px text would be 0.36 deg here.)
 *   → the panel subtends 44 deg x 28 deg of the view — a big TV, centred, and the top edge is at
 *     +9.9 deg so the horizon and the stadium lights stay visible above it.
 *
 * ------------------------------------------------------------------------------------------------
 * 2. WHERE THE PANEL LIVES
 * ------------------------------------------------------------------------------------------------
 *   xrRig (truck pose + the seated eye)
 *     └─ xrYaw            the RECENTRE group (rotation.y = -headYaw)
 *         ├─ camera
 *         └─ xrUi (this)  position (0, -0.13, -1.60), rotation.x = -0.081 rad (tilted at the eye)
 *   Parented to xrYaw, so a `recentre()` (left thumbstick click, or the automatic one on the first
 *   rendered frame) puts the panel straight ahead of wherever the player is now looking: the panel
 *   is IN THE CAB'S FRAME, not on the player's face — it does not swim with the head.
 *   1.60 m ahead of the eye is 2.0 m ahead of the seat in the truck's own body space, i.e. well
 *   clear of the cockpit (the cab's own geometry ends at z = 1.0 m), AND the quad is drawn with
 *   `depthTest: false` + `renderOrder 900`, so no bodywork can ever cut through the panel.
 *   Flat game: the whole group is a child of xrYaw, which is a child of xrRig, which is not in the
 *   scene at all outside a session → `scene.children` is untouched and 0 draw calls are made.
 *
 * ------------------------------------------------------------------------------------------------
 * 3. THE POINTER: a ray, a hover, a click
 * ------------------------------------------------------------------------------------------------
 * Read from `frame.getPose(inputSource.targetRaySpace, refSpace)` once per XR frame. That space IS
 * the rig frame (three sets `camera.matrix = parent.matrixWorld⁻¹ * poseMatrix`, so the reference
 * space coincides with xrYaw — see docs/WEBXR-RESEARCH.md §4.2), so the ray/quad intersection is
 * plain arithmetic in xrYaw's local frame: NO Raycaster, NO matrix inversion, NO allocation.
 * A controller with no pose (hand tracking; visionOS's transient pointer; the mock, whose
 * `getPose()` answers null) falls back to the head's own gaze ray from the camera's local pose, and
 * `?vrui=0` turns the whole layer off.
 *   · HOVER  the button under the ray is redrawn highlighted (a repaint, at most 12 Hz, and only
 *            when the hovered button CHANGES).
 *   · CLICK  the pointer controller's trigger (xr-standard button 0) or any `selectstart` event.
 *            While the panel is open the pointer hand's throttle is suppressed (`blocksThrottle`)
 *            so clicking a button cannot also floor the truck; steering, brake and the other
 *            controller are untouched.
 *
 * ------------------------------------------------------------------------------------------------
 * 4. WHAT IT COSTS
 * ------------------------------------------------------------------------------------------------
 *   draw calls   1 quad + 1 pointer = **2 meshes → 4 draw calls per stereo frame** while the panel
 *                is open, 0 while it is closed, 0 in the flat game.
 *   texture      1152 x 720 RGBA CanvasTexture, uploaded only when it is repainted.
 *   repaint      ONLY when the screen's state key changes (polled at UI_HZ = 10 Hz) or the hovered
 *                button changes, hard-limited to one paint per 80 ms. Never per frame.
 *   per frame    the ray read + one plane intersection + one hit test over the recorded button
 *                rects: numbers only, no allocation (the module's only allocation happens on a
 *                repaint, which is a handful of small objects at ≤ 10 Hz).
 * `status()` publishes paints / hzPeak / lastPaintMs / buttons for the probes.
 *
 * ------------------------------------------------------------------------------------------------
 * 5. THE SCREENS AND WHAT THEIR BUTTONS CALL (never a second copy of the state)
 * ------------------------------------------------------------------------------------------------
 *   menu     the main menu's three mode pills + START + MULTIPLAYER / TRACKS / SKILLS.
 *            pills → `#modeEvent|#modePractice|#modeRace`.click(); START → `__MJ.startEvent()`
 *            (or `__RACE.start()` in RACE) — the game's own entry points, called instead of
 *            `#startBtn` ONLY because that button opens the truck-picker overlay, which is
 *            invisible in a headset. MULTIPLAYER → `__MJ.net.open()`, TRACKS → this module's
 *            venue list, SKILLS → `__MJ.startSkills()`.
 *   hub      the in-run panel: PAUSE → `__MJ.pause.set(true)`, MAIN MENU → `__MJ.pause.quit()`,
 *            ROOM → the netplay card, TRACKS → the venue list, SKILLS, INSTRUMENTS →
 *            `__MJ.vr.setDashVisible()`, RESUME → close the panel.
 *   bracket  the race RESULT/BRACKET card, mirroring `__MJ.race.bracketView()`: NEXT →
 *            `race.nextRound()`, NEW BRACKET → `race.startBracket({fresh:true})`, EXIT →
 *            `race.exit()` — the three calls src/raceHud.ts's own buttons make.
 *   net      the netplay lobby, mirroring `__NET.view()`: host / join / code / mode / start /
 *            next / rematch / leave — the `NetSession` methods src/netplayUi.ts's buttons call.
 *            JOIN opens a 32-key on-screen code pad (the code alphabet is the game's own).
 *   tracks   `__MJ.tracks.venues()` → `selectVenue(key)`, the track picker's own call (it stores
 *            the choice and reloads into that venue).
 *   pause    the PAUSE sheet's rows read straight out of the DOM (`label`, `value`) and tapped
 *            through `__PAUSE.tap(id)` — the same click the thumb makes — so the VR-COMFORT rows
 *            (shake / vignette / lean / seat / haptics / hand steer / visor / instrument panel /
 *            recentre / reset), the graphics pills, the gearbox, mute, damage, camera and QUIT are
 *            ALL reachable, and they can never disagree with the flat sheet.
 */
import * as THREE from 'three';

// ------------------------------------------------------------------------------------------------
// Geometry and rates
// ------------------------------------------------------------------------------------------------
/** The panel canvas, in pixels. 16:10, the same aspect the quad uses. */
export const UI_CANVAS_W = 1152;
export const UI_CANVAS_H = 720;
/** The quad, in metres. 886 canvas px per metre. */
export const UI_PANEL_W = 1.30;
export const UI_PANEL_H = (UI_PANEL_W * UI_CANVAS_H) / UI_CANVAS_W;
/** Where the panel sits in the xrYaw frame: 1.60 m ahead of the eye, 0.13 m below it. */
export const UI_DIST = 1.60;
export const UI_DROP = 0.13;
/** Tilt so the panel faces the eye (a quad's normal is +Z, the eye is above and behind). */
export const UI_TILT = Math.atan2(UI_DROP, UI_DIST);
/** The state-poll rate (Hz) and the hard floor between two repaints (ms). Never per frame. */
export const UI_HZ = 10;
// F-W2-1 (perf pass): a hover change repaints the whole 1152x720 canvas, and one upload is 3.3 MB -
// measured 5 paints in 366 ms of gaze churn = ~41 MB/s. 160 ms caps that at ~20 MB/s (a highlight
// that lags the ray by a sixth of a second is not perceptible), and a steady panel still costs 0.
const PAINT_MIN_MS = 160;

/** The type sizes, in canvas px, and what they come to on the eye at 1.60 m. */
const F_BRAND = 18, F_TITLE = 44, F_SUB = 22, F_BTN = 26, F_BTNS = 17, F_ROW = 24, F_HEAT = 19, F_SMALL = 16, F_KEY = 30;
/** `deg(px)` = the glyph's angular height at UI_DIST, from a canvas font size. */
export function uiTextDeg(px: number): number {
  const m = (px * UI_PANEL_W) / UI_CANVAS_W;         // glyph height in metres
  return Math.round(((m / UI_DIST) * (180 / Math.PI)) * 100) / 100;
}

const ACCENT = '#ffd400';
const ACCENT_DIM = '#ffb020';
const OK = '#5ee07f';
const BAD = '#ff7b7b';
const CYAN = '#9be8ff';

export type VrUiScreen = 'none' | 'hub' | 'menu' | 'bracket' | 'net' | 'netJoin' | 'tracks' | 'pause';
type SubScreen = 'none' | 'net' | 'netJoin' | 'tracks';

/** One clickable rect, in canvas pixels. Rebuilt on each paint; never per frame. */
interface Btn {
  id: string;
  label: string;
  x: number; y: number; w: number; h: number;
  kind: 'primary' | 'ghost' | 'row' | 'pill' | 'key' | 'tab';
  on?: boolean;
  dis?: boolean;
}

export interface VrUiDeps {
  /** The user camera — its LOCAL pose is the head pose in the xrYaw frame (the gaze fallback). */
  camera: THREE.Camera;
  /** The renderer's XR reference space (three's own), or null. */
  getReferenceSpace(): any;
  /** Woken when the panel is interacted with (the haptics tick uses it). */
  onUsed?(): void;
}

const MJ = (): any => (window as any).__MJ || null;
const PAUSE_H = (): any => (window as any).__PAUSE || null;

/** Scratch — nothing in `frame()` allocates. */
const _q = new THREE.Quaternion();
const _d = new THREE.Vector3();
const _o = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _hit = new THREE.Vector3();

/** The panel's own frame in xrYaw space (it is only ever positioned/tilted, so no matrix math). */
const P0X = 0, P0Y = -UI_DROP, P0Z = -UI_DIST;
const CS = Math.cos(UI_TILT), SN = Math.sin(UI_TILT);   // up (0, CS, SN) · right (1,0,0) · normal (0,-SN,CS)

// ------------------------------------------------------------------------------------------------
export class VrUiLayer {
  /** The group the rig parents (xrYaw). */
  readonly group = new THREE.Group();

  /** True while the panel is on screen. */
  visible = false;
  /** The screen being shown right now. */
  screen: VrUiScreen = 'none';
  /** The id of the button under the pointer, or ''. */
  hover = '';
  /** True while the pointer hand's trigger must NOT reach the truck as throttle. */
  blocksThrottle = false;
  /** A one-line hint for the in-cab instrument panel (shown until the panel is first opened). */
  hintText = 'RIGHT A · PANEL';

  // ---- published numbers -----------------------------------------------------------------
  private readonly stats = {
    paints: 0, hzPeak: 0, lastPaintMs: 0, clicks: 0, hoverChanges: 0,
    poseFrames: 0, gazeFrames: 0, misses: 0, since: 0, winStart: 0, winCount: 0, lastKey: '',
  };

  private mesh: THREE.Mesh | null = null;
  private rayMesh: THREE.Mesh | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private texture: THREE.CanvasTexture | null = null;

  private buttons: Btn[] = [];
  private open = false;
  private suppress = false;
  private sub: SubScreen = 'none';
  private lastModal: VrUiScreen = 'none';
  private modalNow: VrUiScreen = 'none';
  private dirty = true;
  private paintAt = 0;
  private pollAt = 0;
  private lastDown = false;
  private enabled = true;

  // ---- per-screen state that is NOT the game's (only the join code being typed, a page index)
  private joinCode = '';
  private trackPage = 0;
  private venues: Array<{ key: string; name: string; tier: string; racing?: string; skills?: string }> = [];
  private venuesAt = 0;
  private venuesLoading = false;
  private pausePage = 0;

  // ---- ray (in the xrYaw frame) -----------------------------------------------------------
  private rayValid = false;
  private raySrc: 'controller' | 'gaze' | 'none' = 'none';
  private rayLen = 0;

  constructor(private d: VrUiDeps) {
    if (typeof location !== 'undefined') {
      try { if (new URLSearchParams(location.search).get('vrui') === '0') this.enabled = false; } catch { /* ignore */ }
    }
    this.group.name = 'xrUi';
    this.group.position.set(P0X, P0Y, P0Z);
    this.group.rotation.x = -UI_TILT;
    this.build();
  }

  // ==============================================================================================
  // Scene objects
  // ==============================================================================================
  private build(): void {
    try {
      const c = document.createElement('canvas');
      c.width = UI_CANVAS_W; c.height = UI_CANVAS_H;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      this.canvas = c; this.ctx = ctx;
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      tex.anisotropy = 4;
      this.texture = tex;
      this.mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(UI_PANEL_W, UI_PANEL_H),
        new THREE.MeshBasicMaterial({ map: tex, depthTest: false, depthWrite: false, toneMapped: false }),
      );
      this.mesh.name = 'xrUiPanel';
      this.mesh.renderOrder = 900;
      this.mesh.frustumCulled = false;
      this.mesh.visible = false;
      this.group.add(this.mesh);

      // the pointer: a thin bar (a 1-px GL line is nearly invisible in a headset)
      const rg = new THREE.BoxGeometry(0.006, 1, 0.006);
      rg.translate(0, 0.5, 0);                     // grow from the controller, not from the middle
      this.rayMesh = new THREE.Mesh(rg, new THREE.MeshBasicMaterial({
        color: 0xffd400, depthTest: false, depthWrite: false, toneMapped: false,
        transparent: true, opacity: 0.85,
      }));
      this.rayMesh.name = 'xrUiRay';
      this.rayMesh.renderOrder = 899;
      this.rayMesh.frustumCulled = false;
      this.rayMesh.visible = false;
      this.group.add(this.rayMesh);

      this.paint(performance.now(), true);         // never an empty texture
    } catch { /* no canvas: the layer is inert, the cab still runs */ }
  }

  /** Put the layer under the rig's recentre group (VrMode calls this on enter). */
  attach(parent: THREE.Object3D): void {
    if (this.group.parent !== parent) parent.add(this.group);
    this.stats.winStart = performance.now();
    this.stats.winCount = 0;
    this.dirty = true;
  }

  /** Take it out again (session ended). */
  detach(): void {
    this.group.removeFromParent();
    this.visible = false;
    this.screen = 'none';
    this.hover = '';
    this.blocksThrottle = false;
    if (this.mesh) this.mesh.visible = false;
    if (this.rayMesh) this.rayMesh.visible = false;
    this.open = false;
    this.suppress = false;
    this.sub = 'none';
    this.lastModal = 'none';
    this.lastDown = false;
    this.rayValid = false;
  }

  setEnabled(on: boolean): boolean {
    this.enabled = on === true;
    // F-W2-2 (perf pass): disabling used to leave the quad in the scene - frame() returned before
    // it ever wrote mesh.visible, so a runtime toggle kept its 4 draws. Hide it here, now.
    if (!this.enabled) {
      this.visible = false;
      if (this.mesh) this.mesh.visible = false;
      if (this.rayMesh) this.rayMesh.visible = false;
    }
    return this.enabled;
  }

  // ==============================================================================================
  // The per-frame entry point (called from VrMode.readFrame — allocation-free)
  // ==============================================================================================
  frame(frame: any, nowMs: number, left: any, right: any, yawRad = 0): void {
    if (!this.enabled) { this.visible = false; return; }

    // ---- 1. which screen?  (a 10 Hz poll; a change forces a repaint) ------------------------
    let k = '';
    if (nowMs - this.pollAt >= 1000 / UI_HZ || this.stats.lastKey === '') {
      this.pollAt = nowMs;
      const scr = this.computeScreen();
      if (scr !== this.screen) { this.screen = scr; this.dirty = true; }
      k = this.stateKey(scr);
      if (k !== this.stats.lastKey) { this.stats.lastKey = k; this.dirty = true; }
      this.pollVenues();
    }
    const showing = this.screen !== 'none';
    if (showing !== this.visible) this.visible = showing;
    if (this.mesh) this.mesh.visible = showing;

    // ---- 2. the pointer ray ----------------------------------------------------------------
    const ptr = right || left || null;
    this.rayValid = false;
    this.raySrc = 'none';
    if (showing) {
      // the controller first, the head's gaze as the fallback
      const src = ptr && ptr.targetRaySpace ? ptr : null;
      const ref = src ? this.d.getReferenceSpace() : null;
      if (src && ref && frame && typeof frame.getPose === 'function') {
        let pose: any = null;
        try { pose = frame.getPose(src.targetRaySpace, ref); } catch { pose = null; }
        const t = pose && pose.transform;
        if (t && t.position && t.orientation) {
          _o.set(Number(t.position.x) || 0, Number(t.position.y) || 0, Number(t.position.z) || 0);
          _q.set(Number(t.orientation.x) || 0, Number(t.orientation.y) || 0,
            Number(t.orientation.z) || 0, Number(t.orientation.w) || 1);
          _d.set(0, 0, -1).applyQuaternion(_q);
          if (Number.isFinite(_d.x) && Number.isFinite(_o.x)) { this.rayValid = true; this.raySrc = 'controller'; this.stats.poseFrames++; }
        }
      }
      if (!this.rayValid) {
        // GAZE: the camera's LOCAL pose is the head in the xrYaw frame (three writes it every frame)
        const cam = this.d.camera;
        _o.copy(cam.position);
        _d.set(0, 0, -1).applyQuaternion(cam.quaternion);
        this.rayValid = true; this.raySrc = 'gaze'; this.stats.gazeFrames++;
      }
      // THE FRAME THE PANEL LIVES IN IS THE RIG'S, NOT xrYaw's. A pose from the runtime is in the
      // REFERENCE SPACE, which is xrYaw's frame (three writes `camera.matrix = parent⁻¹ * pose`), and
      // the panel is a child of the RIG so that a recentre — which turns xrYaw — brings it straight
      // back in front of the player. xrYaw = rig · Ry(yaw), so the rig-frame ray is the ref-space ray
      // turned by -yaw: eight flops, no matrix, no allocation.
      if (yawRad !== 0) {
        const c = Math.cos(-yawRad), s = Math.sin(-yawRad);
        const ox = _o.x, oz = _o.z, dx = _d.x, dz = _d.z;
        _o.x = ox * c + oz * s; _o.z = -ox * s + oz * c;
        _d.x = dx * c + dz * s; _d.z = -dx * s + dz * c;
      }
    }

    // ---- 3. the hit test (numbers only) -----------------------------------------------------
    let hit = '';
    if (showing && this.rayValid) {
      // plane: (X - P0) · N = 0 with N = (0, -SN, CS)
      const denom = -SN * _d.y + CS * _d.z;
      if (denom < -1e-6 || denom > 1e-6) {
        const t = ((-SN * (P0Y - _o.y)) + (CS * (P0Z - _o.z))) / denom;
        if (t > 0.08 && t < 6) {
          _hit.copy(_d).multiplyScalar(t).add(_o);
          const rx = _hit.x - P0X, ry = _hit.y - P0Y, rz = _hit.z - P0Z;
          const u = rx;                              // · right (1,0,0)
          const v = ry * CS + rz * SN;               // · up (0, CS, SN)
          if (u >= -UI_PANEL_W / 2 && u <= UI_PANEL_W / 2 && v >= -UI_PANEL_H / 2 && v <= UI_PANEL_H / 2) {
            const cx = (u / UI_PANEL_W + 0.5) * UI_CANVAS_W;
            const cy = (0.5 - v / UI_PANEL_H) * UI_CANVAS_H;
            hit = this.hitTest(cx, cy);
          }
          this.rayLen = t;
          this.placeRay(_o, _d, t);
        } else { this.rayLen = 0; this.stats.misses++; if (this.rayMesh) this.rayMesh.visible = false; }
      } else { this.rayLen = 0; this.stats.misses++; if (this.rayMesh) this.rayMesh.visible = false; }
    } else if (this.rayMesh) {
      this.rayMesh.visible = false;
    }
    if (this.rayMesh && showing && this.rayLen > 0) this.rayMesh.visible = true;

    if (hit !== this.hover) { this.hover = hit; this.dirty = true; this.stats.hoverChanges++; }

    // ---- 4. the click: the pointer controller's trigger, or a UI-layer select --------------
    const g = ptr ? ptr.gamepad : null;
    let down = false;
    if (showing && g && g.buttons && g.buttons[0]) {
      const b = g.buttons[0];
      const v = typeof b.value === 'number' ? b.value : (b.pressed ? 1 : 0);
      down = (Number.isFinite(v) ? v : 0) > 0.5;
    }
    if (this.selectPulse) { down = true; this.selectPulse = false; }
    const edge = down && !this.lastDown;
    this.lastDown = down;
    this.blocksThrottle = showing && down;
    if (edge && this.hover) this.activate(this.hover);

    // ---- 5. repaint, at most once per PAINT_MIN_MS, only when something changed ------------
    if (this.dirty) this.paint(nowMs, false);
  }

  /** A `selectstart` from the runtime (a real headset fires this; the mock does not). */
  private selectPulse = false;
  onSelect(): boolean {
    if (!this.visible) return false;
    this.selectPulse = true;
    return true;
  }

  /** Put the pointer bar on the ray (start → hit point). */
  private placeRay(o: THREE.Vector3, dir: THREE.Vector3, len: number): void {
    const m = this.rayMesh;
    if (!m) return;
    m.position.copy(o);
    _q.setFromUnitVectors(_up, dir);
    m.quaternion.copy(_q);
    m.scale.set(1, Math.max(0.02, len), 1);
  }

  private hitTest(cx: number, cy: number): string {
    const arr = this.buttons;
    for (let i = arr.length - 1; i >= 0; i--) {
      const b = arr[i];
      if (b.dis) continue;
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) return b.id;
    }
    return '';
  }

  /** Open / close the panel from the controller button. */
  toggle(): void {
    const showing = this.screen !== 'none';
    if (showing) {
      this.open = false;
      this.suppress = this.modalNow !== 'none';    // hide even a screen the game is demanding
      this.sub = 'none';
    } else {
      this.open = true;
      this.suppress = false;
    }
    this.dirty = true;
    this.stats.winStart = performance.now();
    this.stats.winCount = 0;
    if (this.hintText) this.hintText = '';
    this.d.onUsed?.();
  }

  /** Force a screen open (probes / the hub's own buttons). */
  openOn(scr: SubScreen | 'hub'): boolean {
    if (scr === 'hub') { this.open = true; this.suppress = false; this.sub = 'none'; }
    else { this.sub = scr; this.open = true; this.suppress = false; }
    this.dirty = true;
    return true;
  }

  // ==============================================================================================
  // Which screen the game is demanding right now
  // ==============================================================================================
  private modalScreen(): VrUiScreen {
    try {
      // 1. the race RESULT / BRACKET card (src/raceHud.ts toggles `#mjRaceBracket.on`)
      const br = document.getElementById('mjRaceBracket');
      if (br && br.classList.contains('on')) return 'bracket';
      // 2. the PAUSE sheet (src/pauseUi.ts — `__PAUSE.isOpen()` is the sheet's own flag)
      const p = PAUSE_H();
      if (p && typeof p.isOpen === 'function' && p.isOpen()) return 'pause';
      // 3. the netplay lobby (src/netplayUi.ts shows `#mjNet` unless the player is driving —
      //    the same rule: the lobby is "open" for the choice screen AND for a live room)
      const net = MJ()?.net;
      const v = net && typeof net.view === 'function' ? net.view() : null;
      if (v && v.open) {
        const driving = v.state === 'paired' && (v.phase === 'fs-run' || v.phase === 'race');
        if (!driving) return 'net';
      }
      // 4. the main menu
      if (document.body.classList.contains('mj-menu-open')) return 'menu';
    } catch { /* a missing module simply has no screen */ }
    return 'none';
  }

  private computeScreen(): VrUiScreen {
    const modal = this.modalNow = this.modalScreen();
    if (modal !== this.lastModal) { this.lastModal = modal; this.suppress = false; }
    if (this.sub !== 'none') {
      if (this.sub === 'netJoin' && modal !== 'net') this.sub = 'none';     // the room went away
      else return this.sub;
    }
    if (modal !== 'none' && !this.suppress) return modal;
    return this.open ? 'hub' : 'none';
  }

  private pollVenues(): void {
    if (this.venues.length || this.venuesLoading) return;
    const h = MJ()?.tracks;
    if (!h || typeof h.venues !== 'function') return;
    this.venuesLoading = true;
    try {
      void h.venues().then((list: any[]) => {
        if (Array.isArray(list) && list.length) {
          this.venues = list.map((v) => ({ key: v.key, name: v.name, tier: v.tier, racing: v.racing, skills: v.skills }));
          this.venuesAt = performance.now();
          this.dirty = true;
        }
      }).catch(() => { /* the screen says "no venue list" */ }).then(() => { this.venuesLoading = false; });
    } catch { this.venuesLoading = false; }
  }

  // ==============================================================================================
  // THE STATE KEY: one string per screen, built from the SAME state the DOM reads. A change
  // repaints; nothing else does.
  // ==============================================================================================
  private stateKey(scr: VrUiScreen): string {
    try {
      switch (scr) {
        case 'none': return 'none';
        case 'menu': return 'm|' + this.domKey(['menuTrack', 'startBtn', 'modeEvent', 'modePractice', 'modeRace', 'raceWhy']);
        case 'hub': {
          const st = MJ()?.pause?.state?.() || {};
          const v = MJ()?.net?.view?.() || null;
          return `h|${st.phase}|${st.paused ? 1 : 0}|${st.canPause ? 1 : 0}|${v ? v.state + v.code + v.open : '-'}|${MJ()?.vr?.dashOn}`;
        }
        case 'bracket': return 'b|' + this.bracketKey();
        case 'net': {
          const v = MJ()?.net?.view?.() || null;
          if (!v) return 'n|-';
          return ['n', v.state, v.phase, v.role, v.code, v.peerName, v.mode, v.trackName, v.peerLost ? 1 : 0,
            v.canStart ? 1 : 0, v.round, v.wins?.host, v.wins?.guest, v.status, v.hint,
            v.fs ? `${v.fs.winner}:${v.fs.host?.total}:${v.fs.guest?.total}` : '',
            v.raceRound ? `${v.raceRound.round}:${v.raceRound.winner}` : '',
            v.raceOver ? v.raceOver.winner : ''].join('|');
        }
        case 'netJoin': return 'j|' + this.joinCode + '|' + ((MJ()?.net?.view?.()?.status) || '');
        case 'tracks': return 't|' + this.trackPage + '|' + this.venues.length + '|' + (MJ()?.track?.id || '') + '|' + (MJ()?.tracks?.current?.() || '');
        case 'pause': return 'p|' + this.pausePage + '|' + this.domKey(['mj-pause-resume', 'mj-pause-quit', 'mj-pause-sub', 'mj-pause-sound',
          'mj-pause-damage', 'mj-pause-camera', 'mj-pause-gfx', 'mj-pause-trans', 'mj-pause-vr',
          'mj-pause-vr-shake', 'mj-pause-vr-vignette', 'mj-pause-vr-lean', 'mj-pause-vr-seat',
          'mj-pause-vr-haptics', 'mj-pause-vr-handsteer', 'mj-pause-vr-visor', 'mj-pause-vr-dash']);
        default: return 'x';
      }
    } catch { return 'err'; }
  }

  private domKey(ids: string[]): string {
    const out: string[] = [];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) { out.push('-'); continue; }
      out.push((el.className || '') + ':' + (el.textContent || '').trim().slice(0, 40) + ':' + ((el as any).disabled ? 1 : 0) + ':' + (el.hidden ? 1 : 0));
    }
    return out.join('~');
  }

  private bracketKey(): string {
    const b = this.bracketView();
    if (!b) return 'none';
    let s = `${b.headline}|${b.sub}|${b.roundIdx}|${b.playerOut ? 1 : 0}|${b.done ? 1 : 0}|${b.champion}|${b.playerWon ? 1 : 0}`;
    for (const r of b.rounds) {
      s += '#' + r.name + (r.current ? '*' : '');
      for (const h of r.heats) s += ',' + h.a + ':' + h.b + ':' + (h.timeA == null ? '-' : h.timeA.toFixed(2)) + ':' + (h.timeB == null ? '-' : h.timeB.toFixed(2)) + ':' + h.winner;
    }
    return s;
  }

  private bracketView(): any {
    try {
      const r: any = (window as any).__RACE;
      if (r && typeof r.bracket === 'function') return r.bracket();
      const race = MJ()?.race;
      if (race && typeof race.bracketView === 'function') return race.bracketView();
    } catch { /* no race module */ }
    return null;
  }

  // ==============================================================================================
  // PAINT
  // ==============================================================================================
  private paint(nowMs: number, force: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (!force && nowMs - this.paintAt < PAINT_MIN_MS) return;
    this.paintAt = nowMs;
    this.dirty = false;
    const t0 = performance.now();
    this.buttons.length = 0;

    // ---- the frame everything sits in ----
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.fillStyle = '#06080d';
    ctx.fillRect(0, 0, UI_CANVAS_W, UI_CANVAS_H);
    // the card: the same dark rounded sheet the DOM overlays use
    this.rr(ctx, 6, 6, UI_CANVAS_W - 12, UI_CANVAS_H - 12, 22);
    ctx.fillStyle = '#0a0d14';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.stroke();

    let title = 'MONSTER JAM', sub = '', brand = 'Monster Jam · VR';
    try {
      switch (this.screen) {
        case 'menu': this.paintMenu(ctx); break;
        case 'hub': this.paintHub(ctx); break;
        case 'bracket': this.paintBracket(ctx); break;
        case 'net': this.paintNet(ctx); break;
        case 'netJoin': this.paintNetJoin(ctx); break;
        case 'tracks': this.paintTracks(ctx); break;
        case 'pause': this.paintPause(ctx); break;
        default: break;
      }
    } catch (e) {
      // a screen that cannot be painted must never take the XR frame down with it
      this.text(ctx, 'screen error', 60, 360, `bold ${F_SUB}px "Segoe UI", Arial, sans-serif`, BAD, 'left');
    }
    ctx.restore();
    if (this.texture) this.texture.needsUpdate = true;

    // ---- the numbers the probes read ----
    this.stats.paints++;
    this.stats.lastPaintMs = Math.round((performance.now() - t0) * 100) / 100;
    this.stats.winCount++;
    if (nowMs - this.stats.winStart >= 1000) {
      if (this.stats.winCount > this.stats.hzPeak) this.stats.hzPeak = this.stats.winCount;
      this.stats.winStart = nowMs;
      this.stats.winCount = 0;
    }
  }

  // ---------------------------------------------------------------- the header / footer chrome
  private header(ctx: CanvasRenderingContext2D, brand: string, title: string, sub: string, tone = '#ffffff'): number {
    this.text(ctx, brand.toUpperCase(), 52, 52, `bold ${F_BRAND}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.45)', 'left', 3);
    const fit = this.fit(ctx, title, UI_CANVAS_W - 104, F_TITLE, 900);
    this.text(ctx, fit, 52, 100, `900 ${F_TITLE}px "Segoe UI", Arial, sans-serif`, tone, 'left');
    if (sub) this.text(ctx, this.trim(ctx, sub, UI_CANVAS_W - 104, F_SUB, 600), 52, 142, `600 ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.62)', 'left');
    ctx.strokeStyle = 'rgba(255,255,255,0.09)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(52, 168); ctx.lineTo(UI_CANVAS_W - 52, 168);
    ctx.stroke();
    return 186;
  }

  private footer(ctx: CanvasRenderingContext2D, txt: string): void {
    if (!txt) return;
    this.text(ctx, this.trim(ctx, txt.toUpperCase(), UI_CANVAS_W - 104, F_SMALL, 700), 52, UI_CANVAS_H - 40,
      `bold ${F_SMALL}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.34)', 'left', 1.6);
  }

  // ---------------------------------------------------------------- primitives
  private rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  private text(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, font: string, color: string,
    align: CanvasTextAlign = 'left', spacing = 0): void {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    if (spacing > 0 && 'letterSpacing' in ctx) (ctx as any).letterSpacing = `${spacing}px`;
    ctx.fillText(s, x, y);
    if (spacing > 0 && 'letterSpacing' in ctx) (ctx as any).letterSpacing = '0px';
  }

  /** Trim a string to fit `maxW` at `size` (paint-time only — never per frame). */
  private trim(ctx: CanvasRenderingContext2D, s: string, maxW: number, size: number, weight: number): string {
    ctx.font = `${weight} ${size}px "Segoe UI", Arial, sans-serif`;
    if (ctx.measureText(s).width <= maxW) return s;
    let lo = 0, hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1;
    }
    return lo <= 0 ? '' : s.slice(0, lo) + '…';
  }

  /** Same, but shrinks the font first (for a headline that must not be truncated). */
  private fit(ctx: CanvasRenderingContext2D, s: string, maxW: number, size: number, weight: number): string {
    for (let sz = size; sz >= 18; sz -= 2) {
      ctx.font = `${weight} ${sz}px "Segoe UI", Arial, sans-serif`;
      if (ctx.measureText(s).width <= maxW) return s;
    }
    return this.trim(ctx, s, maxW, 18, weight);
  }

  /**
   * A button: draws it AND records its rect, so the hit test can never drift from the pixels.
   * Returns the rect so callers can lay out relative to it.
   */
  private btn(ctx: CanvasRenderingContext2D, id: string, label: string, x: number, y: number, w: number, h: number,
    kind: Btn['kind'] = 'ghost', opts: { on?: boolean; dis?: boolean; sub?: string } = {}): Btn {
    const b: Btn = { id, label, x, y, w, h, kind, on: opts.on, dis: opts.dis };
    this.buttons.push(b);
    this.drawBtn(ctx, b, opts.sub);
    return b;
  }

  private drawBtn(ctx: CanvasRenderingContext2D, b: Btn, sub?: string): void {
    const hov = this.hover === b.id && !b.dis;
    // a ROW is drawn by row() itself (label left, value right, its own hover/danger paint) — the
    // button record is all drawBtn has to contribute
    if (b.kind === 'row') return;
    ctx.save();
    if (b.kind === 'primary') {
      const g = ctx.createLinearGradient(b.x, b.y, b.x + b.w, b.y);
      g.addColorStop(0, hov ? '#ffe35a' : ACCENT);
      g.addColorStop(1, hov ? '#ffa32b' : '#ff8a00');
      this.rr(ctx, b.x, b.y, b.w, b.h, 14);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.lineWidth = hov ? 4 : 0;
      ctx.strokeStyle = '#fff6c0';
      if (hov) ctx.stroke();
    } else if (b.kind === 'pill' || b.kind === 'tab') {
      this.rr(ctx, b.x, b.y, b.w, b.h, 14);
      if (b.on) {
        const g = ctx.createLinearGradient(b.x, b.y, b.x + b.w, b.y + b.h);
        g.addColorStop(0, '#7b2cff'); g.addColorStop(1, '#2a6bff');
        ctx.fillStyle = g; ctx.fill();
      } else {
        ctx.fillStyle = hov ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.07)';
        ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = hov ? ACCENT : 'rgba(255,255,255,0.22)'; ctx.stroke();
      }
      if (hov) { ctx.lineWidth = 4; ctx.strokeStyle = ACCENT; this.rr(ctx, b.x, b.y, b.w, b.h, 14); ctx.stroke(); }
    } else if (b.kind === 'key') {
      this.rr(ctx, b.x, b.y, b.w, b.h, 12);
      ctx.fillStyle = hov ? 'rgba(255,212,0,0.30)' : 'rgba(255,255,255,0.09)';
      ctx.fill();
      ctx.lineWidth = hov ? 4 : 2;
      ctx.strokeStyle = hov ? ACCENT : 'rgba(255,255,255,0.24)';
      ctx.stroke();
    } else {
      this.rr(ctx, b.x, b.y, b.w, b.h, 14);
      ctx.fillStyle = hov ? 'rgba(255,212,0,0.16)' : 'rgba(255,255,255,0.07)';
      ctx.fill();
      ctx.lineWidth = hov ? 4 : 2;
      ctx.strokeStyle = hov ? ACCENT : 'rgba(255,255,255,0.22)';
      ctx.stroke();
    }
    if (b.dis) { ctx.globalAlpha = 0.34; }

    const size = b.kind === 'key' ? F_KEY : (b.kind === 'tab' ? F_BTNS + 1 : F_BTN);
    const color = b.kind === 'primary' ? '#14110a' : '#ffffff';
    const hasSub = !!sub;
    const ty = b.y + b.h / 2 - (hasSub ? 10 : 0);
    const label = this.trim(ctx, b.label, b.w - 28, size, 900);
    this.text(ctx, label, b.x + b.w / 2, ty, `900 ${size}px "Segoe UI", Arial, sans-serif`, b.kind === 'primary' ? '#14110a' : color, 'center', b.kind === 'primary' ? 1.2 : 1.2);
    if (hasSub) {
      this.text(ctx, this.trim(ctx, sub!, b.w - 28, F_BTNS, 600), b.x + b.w / 2, ty + 26,
        `600 ${F_BTNS}px "Segoe UI", Arial, sans-serif`, b.kind === 'primary' ? 'rgba(20,17,10,0.72)' : 'rgba(255,255,255,0.5)', 'center');
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- a full-width row with a value
  private row(ctx: CanvasRenderingContext2D, id: string, label: string, value: string, x: number, y: number, w: number, h: number,
    opts: { on?: boolean; dis?: boolean; danger?: boolean } = {}): void {
    const b = this.btn(ctx, id, label, x, y, w, h, 'row', opts);
    const hov = this.hover === id && !b.dis;
    ctx.save();
    if (opts.danger) {
      this.rr(ctx, x, y, w, h, 12);
      ctx.fillStyle = hov ? 'rgba(255,90,70,0.34)' : 'rgba(255,90,70,0.16)';
      ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,120,100,0.55)'; ctx.stroke();
    }
    // the label was centred by drawBtn — rows are label-left / value-right, so redraw it
    this.rr(ctx, x, y, w, h, 12);
    ctx.fillStyle = opts.danger ? (hov ? 'rgba(255,90,70,0.34)' : 'rgba(255,90,70,0.16)')
      : (hov ? 'rgba(255,212,0,0.16)' : 'rgba(255,255,255,0.07)');
    ctx.fill();
    ctx.lineWidth = hov ? 3 : 2;
    ctx.strokeStyle = hov ? ACCENT : (opts.on ? 'rgba(57,211,83,0.55)' : 'rgba(255,255,255,0.22)');
    ctx.stroke();
    const valW = Math.min(120, w * 0.28);
    const lw = w - valW - 40;
    this.text(ctx, this.trim(ctx, label.toUpperCase(), lw, F_ROW, 800), x + 20, y + h / 2,
      `800 ${F_ROW}px "Segoe UI", Arial, sans-serif`, opts.danger ? '#ffd7d2' : '#ffffff', 'left', 0.6);
    this.text(ctx, this.trim(ctx, value.toUpperCase(), valW, F_ROW - 2, 900), x + w - 20, y + h / 2,
      `900 ${F_ROW - 2}px "Segoe UI", Arial, sans-serif`,
      opts.danger ? '#ffd7d2' : (opts.on ? OK : 'rgba(255,255,255,0.78)'), 'right');
    ctx.restore();
  }

  // ==============================================================================================
  // SCREEN: the main menu (mirrors #menu — the pills, the CTA and the tiles)
  // ==============================================================================================
  private paintMenu(ctx: CanvasRenderingContext2D): void {
    const track = (document.getElementById('menuTrack')?.textContent || '').trim();
    this.header(ctx, 'Monster Jam · The Real Finale', 'MAIN MENU', track);

    // ---- the three mode pills, read from the DOM so the wording can never drift ----
    const pills: Array<[string, string, string]> = [
      ['mode:event', 'modeEvent', 'event'], ['mode:practice', 'modePractice', 'practice'], ['mode:race', 'modeRace', 'race'],
    ];
    const pw = (UI_CANVAS_W - 104 - 2 * 16) / 3;
    let y = 196;
    for (let i = 0; i < pills.length; i++) {
      const [id, domId, mode] = pills[i];
      const el = document.getElementById(domId);
      const on = !!el && (el.classList.contains('on') || el.getAttribute('aria-pressed') === 'true');
      const dis = !!el && (el as any).disabled === true || (el ? el.classList.contains('off') : false);
      const label = el ? (el.querySelector('b')?.textContent || el.textContent || mode).trim().toUpperCase() : mode.toUpperCase();
      const sub = el ? (el.querySelector('i')?.textContent || '').trim() : '';
      this.btn(ctx, id, label, 52 + i * (pw + 16), y, pw, 96, 'pill', { on, dis, sub });
    }
    y += 112;

    // ---- START: the game's own entry point, not the DOM button (that opens the truck picker,
    //      which is a monitor overlay) ----
    const startEl = document.getElementById('startBtn');
    const startDead = !startEl || (startEl as any).disabled === true
      || startEl.classList.contains('off') || startEl.getAttribute('aria-disabled') === 'true';
    const raceArmed = this.raceSelected();
    const domLabel = (startEl?.textContent || 'START').trim().toUpperCase();
    const startLabel = raceArmed ? (domLabel.indexOf('RACE') >= 0 ? domLabel : 'START RACE') : domLabel;
    this.btn(ctx, raceArmed ? 'start:race' : 'start', startLabel, 52, y, UI_CANVAS_W - 104, 92, 'primary', { dis: startDead });
    y += 108;
    // the menu's own note line (a locked layout explains itself here: "RACE only on this layout" /
    // "No race course on this venue") — shown whenever the DOM is showing it
    const why = document.getElementById('raceWhy');
    if (why && !why.hidden) {
      this.text(ctx, this.trim(ctx, (why.textContent || '').trim(), UI_CANVAS_W - 104, F_SMALL + 2, 700), 52, y + 4,
        `bold ${F_SMALL + 2}px "Segoe UI", Arial, sans-serif`, ACCENT_DIM, 'left');
      y += 32;
    }

    // ---- the tiles that have a screen in the headset ----
    const tiles: Array<[string, string, string]> = [
      ['multi', 'MULTIPLAYER', 'pair a device'], ['tracks', 'TRACKS', 'change venue'], ['skills', 'SKILLS', '2-wheel challenge'],
    ];
    const tw = (UI_CANVAS_W - 104 - 2 * 16) / 3;
    const ty = Math.max(y + 10, 430);
    const canSkills = typeof MJ()?.startSkills === 'function';
    for (let i = 0; i < tiles.length; i++) {
      const [id, label, sub] = tiles[i];
      this.btn(ctx, id, label, 52 + i * (tw + 16), ty, tw, 96, 'ghost',
        { sub, dis: id === 'skills' && !canSkills });
    }

    this.footer(ctx, 'career · garage · tuning open on the monitor  ·  right A closes the panel');
  }

  private raceSelected(): boolean {
    try {
      const el = document.getElementById('modeRace');
      if (el) return el.classList.contains('on') || el.getAttribute('aria-pressed') === 'true';
    } catch { /* ignore */ }
    return false;
  }

  private practiceSelected(): boolean {
    try {
      const el = document.getElementById('modePractice');
      if (el) return el.classList.contains('on') || el.getAttribute('aria-pressed') === 'true';
    } catch { /* ignore */ }
    return false;
  }

  /** The driver names the menu's own inputs hold (the same query main.ts makes). */
  private driverNames(): string[] {
    const out: string[] = [];
    try {
      document.querySelectorAll<HTMLInputElement>('input.name').forEach((i) => {
        const v = i.value.trim();
        if (v) out.push(v);
      });
    } catch { /* ignore */ }
    if (!out.length) out.push('Driver 1');
    return out;
  }

  // ==============================================================================================
  // SCREEN: the in-run hub
  // ==============================================================================================
  private paintHub(ctx: CanvasRenderingContext2D): void {
    const st = MJ()?.pause?.state?.() || {};
    const v = MJ()?.net?.view?.() || null;
    const g = MJ()?.state?.() || {};
    const inRoom = !!v && v.state !== 'closed';
    const mode = inRoom ? 'MULTIPLAYER · ' + (v.code ? `MJ-${v.code}` : v.state.toUpperCase())
      : (st.phase === 'countdown' ? 'COUNTDOWN' : st.phase === 'running' ? 'RUNNING' : String(st.phase || '').toUpperCase());
    this.header(ctx, 'VR Cockpit', inRoom ? 'MULTIPLAYER ROOM' : 'PAUSED / MENU', mode || 'free run');

    const W = UI_CANVAS_W - 104;
    const half = (W - 16) / 2;
    let y = 196;
    const canPause = !!st.canPause && !st.paused;

    this.btn(ctx, 'pause', canPause ? 'PAUSE' : 'PAUSE (NOT HERE)', 52, y, half, 92, 'primary', { dis: !canPause });
    this.btn(ctx, 'menu', 'MAIN MENU', 52 + half + 16, y, half, 92, 'ghost', { dis: inRoom });
    y += 108;

    this.btn(ctx, inRoom ? 'room' : 'net', inRoom ? 'ROOM · CODE / MODE / LEAVE' : 'MULTIPLAYER', 52, y, half, 92, 'ghost');
    this.btn(ctx, 'tracks', 'TRACKS', 52 + half + 16, y, half, 92, 'ghost');
    y += 108;

    const vr = MJ()?.vr;
    const dashOn = !!(vr && vr.dashOn !== false);
    this.btn(ctx, 'skills', 'SKILLS', 52, y, half, 92, 'ghost', { dis: typeof MJ()?.startSkills !== 'function' });
    this.btn(ctx, 'dash', 'INSTRUMENTS', 52 + half + 16, y, half, 92, 'ghost', { on: dashOn, sub: dashOn ? 'on' : 'off' });
    y += 108;

    this.btn(ctx, 'close', 'RESUME · CLOSE PANEL', 52, y, W, 88, 'ghost');

    this.footer(ctx, `right A toggles this panel  ·  ${g.phase || ''} ${g.camMode || ''}`.trim());
  }

  // ==============================================================================================
  // SCREEN: the race RESULT / BRACKET card (mirrors src/raceHud.ts showBracket)
  // ==============================================================================================
  private paintBracket(ctx: CanvasRenderingContext2D): void {
    const b = this.bracketView();
    if (!b) { this.header(ctx, 'Monster Jam · Racing', 'BRACKET', 'no bracket loaded'); return; }
    const won = !!b.playerWon;
    const tone = won ? ACCENT : (b.playerOut ? BAD : '#ffffff');
    this.header(ctx, 'Monster Jam · Racing', b.headline || 'BRACKET', b.sub || '', tone);

    // ---- the three rounds, side by side ----
    const colW = (UI_CANVAS_W - 104 - 2 * 14) / 3;
    const top = 190;
    const cv = this.canvas;
    for (let ri = 0; ri < b.rounds.length && ri < 3; ri++) {
      const r = b.rounds[ri];
      const x = 52 + ri * (colW + 14);
      this.text(ctx, this.trim(ctx, r.name.toUpperCase(), colW, F_BRAND, 800), x + 4, top + 6,
        `bold ${F_BRAND}px "Segoe UI", Arial, sans-serif`, r.current ? ACCENT : 'rgba(255,255,255,0.62)', 'left', 2);
      let hy = top + 26;
      for (const h of r.heats) {
        const hh = 66;
        const mine = h.isPlayerHeat;
        this.rr(ctx, x, hy, colW, hh, 10);
        ctx.fillStyle = mine ? 'rgba(255,212,0,0.12)' : 'rgba(255,255,255,0.045)';
        ctx.fill();
        ctx.lineWidth = mine ? 2.5 : 1.5;
        ctx.strokeStyle = mine ? 'rgba(255,212,0,0.45)' : 'rgba(255,255,255,0.10)';
        ctx.stroke();
        this.text(ctx, h.label, x + 9, hy + 13, `bold 13px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.42)', 'left', 1.4);
        for (let s = 0; s < 2; s++) {
          const slot = s === 0 ? h.a : h.b;
          const time = s === 0 ? h.timeA : h.timeB;
          const t = slot >= 0 ? b.trucks[slot] : null;
          const isWin = h.winner != null && h.winner === slot;
          const isLoss = h.winner != null && h.winner !== slot;
          const col = isWin ? (t && t.isPlayer ? ACCENT : OK) : (isLoss ? 'rgba(255,255,255,0.36)' : (t && t.isPlayer ? ACCENT : 'rgba(255,255,255,0.86)'));
          const nm = t ? t.name : '—';
          const tm = time != null ? time.toFixed(2) : '';
          const sy = hy + 32 + s * 18;
          this.text(ctx, (isWin ? '✓ ' : '  ') + this.trim(ctx, nm, colW - 78, F_HEAT, isWin ? 900 : 700), x + 9, sy,
            `${isWin ? 900 : 700} ${F_HEAT}px "Segoe UI", Arial, sans-serif`, col, 'left');
          if (tm) this.text(ctx, tm, x + colW - 10, sy, `600 ${F_HEAT - 2}px "Segoe UI", Arial, sans-serif`, col, 'right');
        }
        hy += hh + 8;
      }
    }

    // ---- the buttons: the same three calls raceHud's own listeners make ----
    const backToMenu = !!b.done || !!b.playerOut;
    const nextLabel = backToMenu ? 'BACK TO MENU' : String(b.nextLabel || (b.roundIdx >= b.rounds.length - 1 ? 'RUN THE FINAL' : 'NEXT ROUND'));
    const by = UI_CANVAS_H - 148;
    const W = UI_CANVAS_W - 104;
    this.btn(ctx, 'br:next', nextLabel, 52, by, W * 0.42, 84, 'primary');
    this.btn(ctx, 'br:rematch', 'NEW BRACKET', 52 + W * 0.42 + 14, by, W * 0.29, 84, 'ghost');
    this.btn(ctx, 'br:exit', 'EXIT', 52 + W * 0.71 + 28, by, W * 0.29 - 14, 84, 'ghost');

    this.footer(ctx, won ? 'bracket champion — NEW BRACKET starts a fresh one'
      : (b.champion != null ? 'bracket decided' : 'your heats are driven on the track · the rest are simulated'));
    void cv;
  }

  // ==============================================================================================
  // SCREEN: the netplay lobby (mirrors src/netplayUi.ts bodyHtml)
  // ==============================================================================================
  private paintNet(ctx: CanvasRenderingContext2D): void {
    const net = MJ()?.net;
    const v = net && typeof net.view === 'function' ? net.view() : null;
    if (!v) { this.header(ctx, 'Monster Jam · two devices', 'MULTIPLAYER', 'netplay is not in this build'); return; }
    const iAmHost = v.role === 'host';

    // ---- closed: the choice screen ----
    if (v.state === 'closed') {
      this.header(ctx, 'Monster Jam · two devices', 'MULTIPLAYER', v.trackName ? `Track: ${v.trackName}` : '');
      const W = UI_CANVAS_W - 104;
      this.btn(ctx, 'net:host', 'HOST A MATCH', 52, 210, W, 100, 'primary');
      this.btn(ctx, 'net:joinopen', 'JOIN WITH A CODE', 52, 326, W, 100, 'ghost');
      this.text(ctx, 'One device hosts and gets a 4-character pairing code;', 52, 460,
        `600 ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.6)', 'left');
      this.text(ctx, 'the other types it in on the SAME track.', 52, 494,
        `600 ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.6)', 'left');
      this.btn(ctx, 'close', 'CLOSE', 52, 550, W, 84, 'ghost');
      this.footer(ctx, v.status || 'not in a room');
      return;
    }

    // ---- hosting / joining ----
    if (v.state === 'hosting' || v.state === 'joining') {
      const hd = v.state === 'hosting';
      this.header(ctx, 'Monster Jam · two devices', hd ? 'HOSTING' : 'JOINING',
        hd ? 'your pairing code' : 'looking for the room…', hd ? CYAN : '#ffffff');
      const code = `MJ-${v.code || '????'}`;
      this.rr(ctx, 52, 200, UI_CANVAS_W - 104, 170, 18);
      ctx.fillStyle = 'rgba(0,194,255,0.10)'; ctx.fill();
      ctx.setLineDash([10, 8]);
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,194,255,0.5)'; ctx.stroke();
      ctx.setLineDash([]);
      this.text(ctx, code, UI_CANVAS_W / 2, 285, `900 92px "Segoe UI", Arial, sans-serif`, CYAN, 'center', 6);
      this.text(ctx, hd ? 'Tell the other device these four characters.' : 'Make sure the host device is on the HOST screen.',
        52, 404, `600 ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.62)', 'left');
      this.btn(ctx, 'net:leave', hd ? 'CANCEL' : 'CANCEL JOIN', 52, 460, UI_CANVAS_W - 104, 92, 'ghost');
      this.footer(ctx, (v.status || '') + (v.hint ? ` · ${v.hint}` : ''));
      return;
    }

    // ---- paired ----
    const phase = v.phase || 'lobby';
    const title = phase === 'fs-done' ? 'FREESTYLE RESULT' : phase === 'race-over' ? 'MATCH RESULT'
      : phase === 'race-round' ? `ROUND ${v.round}` : 'LOBBY';
    this.header(ctx, 'Monster Jam · two devices', title,
      `${iAmHost ? 'HOST' : 'GUEST'} · MJ-${v.code} · vs ${v.peerName || 'PEER'} · ${v.trackName || '—'}`,
      phase === 'fs-done' || phase === 'race-over' || phase === 'race-round' ? ACCENT : '#ffffff');

    const W = UI_CANVAS_W - 104;
    const half = (W - 16) / 2;
    let y = 196;

    if (phase === 'lobby') {
      // ---- mode ----
      const lock = !iAmHost;
      this.btn(ctx, 'net:mode:freestyle', 'FREESTYLE', 52, y, half, 96, 'pill',
        { on: v.mode === 'freestyle', dis: lock, sub: lock ? 'host picks' : 'run 2:00 then swap' });
      this.btn(ctx, 'net:mode:race', 'RACE · BEST OF 3', 52 + half + 16, y, half, 96, 'pill',
        { on: v.mode === 'race', dis: lock || v.raceOk === false, sub: lock ? 'host picks' : 'both trucks, at once' });
      y += 116;
      if (iAmHost) {
        this.btn(ctx, 'net:start', 'START MATCH', 52, y, W, 100, 'primary', { dis: !v.canStart });
      } else {
        this.btn(ctx, 'net:waiting', `WAITING FOR ${(v.peerName || 'HOST').toUpperCase()}…`, 52, y, W, 100, 'ghost', { dis: true });
      }
      y += 118;
      this.btn(ctx, 'net:leave', 'LEAVE ROOM', 52, y, W, 84, 'ghost');
      this.footer(ctx, (v.status || '') + (v.rttMs ? `  ·  RTT ${v.rttMs} ms` : ''));
      return;
    }

    if (phase === 'fs-done' && v.fs) {
      const f = v.fs;
      const mine = iAmHost ? 'host' : 'guest';
      const wonIt = f.winner === mine;
      const head = f.winner === 'draw' ? 'DEAD HEAT' : wonIt ? 'YOU WIN' : `${(v.peerName || 'PEER').toUpperCase()} WINS`;
      this.text(ctx, head, UI_CANVAS_W / 2, y + 14, `900 40px "Segoe UI", Arial, sans-serif`, wonIt ? ACCENT : '#ffffff', 'center');
      y += 56;
      const side = (label: string, r: any, win: boolean, x: number) => {
        this.rr(ctx, x, y, half, 130, 14);
        ctx.fillStyle = win ? 'rgba(255,212,0,0.10)' : 'rgba(255,255,255,0.05)'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = win ? 'rgba(255,212,0,0.6)' : 'rgba(255,255,255,0.12)'; ctx.stroke();
        this.text(ctx, this.trim(ctx, label.toUpperCase(), half - 24, F_SMALL, 800), x + half / 2, y + 26,
          `bold ${F_SMALL}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.62)', 'center', 1.4);
        const pts = r && r.qualified ? r.total.toFixed(1) : '0.0';
        this.text(ctx, pts, x + half / 2, y + 72, `900 46px "Segoe UI", Arial, sans-serif`, win ? ACCENT : '#ffffff', 'center');
        this.text(ctx, '/30', x + half / 2, y + 108, `bold ${F_SMALL}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.5)', 'center');
      };
      side(`${v.myName || 'YOU'} (you)`, iAmHost ? f.host : f.guest, wonIt, 52);
      side(v.peerName || 'PEER', iAmHost ? f.guest : f.host, !wonIt && f.winner !== 'draw', 52 + half + 16);
      y += 150;
      this.btn(ctx, 'net:rematch', 'REMATCH', 52, y, half, 96, 'primary', { dis: !!v.peerLost });
      this.btn(ctx, 'net:leave', 'LEAVE', 52 + half + 16, y, half, 96, 'ghost');
      this.footer(ctx, v.peerLost ? 'peer disconnected — the rematch needs both trucks' : (v.status || ''));
      return;
    }

    if (phase === 'race-round' && v.raceRound) {
      const r = v.raceRound;
      const mine = iAmHost ? 'host' : 'guest';
      const myT = iAmHost ? r.hostTime : r.guestTime;
      const peerT = iAmHost ? r.guestTime : r.hostTime;
      const head = r.winner === 'draw' ? `ROUND ${r.round} — DEAD HEAT`
        : r.winner === mine ? `ROUND ${r.round} — YOU WIN` : `ROUND ${r.round} — YOU LOSE`;
      this.text(ctx, head, UI_CANVAS_W / 2, y + 14, `900 40px "Segoe UI", Arial, sans-serif`, r.winner === mine ? ACCENT : '#ffffff', 'center');
      y += 56;
      const fmt = (t: any) => (t == null ? 'DNF' : `${Number(t).toFixed(2)} s`);
      const box = (label: string, val: string, win: boolean, x: number) => {
        this.rr(ctx, x, y, half, 110, 14);
        ctx.fillStyle = win ? 'rgba(255,212,0,0.10)' : 'rgba(255,255,255,0.05)'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = win ? 'rgba(255,212,0,0.6)' : 'rgba(255,255,255,0.12)'; ctx.stroke();
        this.text(ctx, label.toUpperCase(), x + half / 2, y + 26, `bold ${F_SMALL}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.62)', 'center', 1.4);
        this.text(ctx, val, x + half / 2, y + 70, `900 42px "Segoe UI", Arial, sans-serif`, win ? ACCENT : '#ffffff', 'center');
      };
      box('you', fmt(myT), r.winner === mine, 52);
      box(v.peerName || 'PEER', fmt(peerT), r.winner !== mine && r.winner !== 'draw', 52 + half + 16);
      y += 130;
      this.text(ctx, `ROUNDS WON — YOU ${iAmHost ? v.wins.host : v.wins.guest} · ${(v.peerName || 'PEER').toUpperCase()} ${iAmHost ? v.wins.guest : v.wins.host}`,
        UI_CANVAS_W / 2, y, `bold ${F_SMALL + 2}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.7)', 'center', 1.2);
      y += 34;
      if (iAmHost) this.btn(ctx, 'net:next', 'NEXT ROUND', 52, y, half, 96, 'primary', { dis: !!v.peerLost });
      else this.btn(ctx, 'net:waiting', `WAITING FOR ${(v.peerName || 'HOST').toUpperCase()}…`, 52, y, half, 96, 'ghost', { dis: true });
      this.btn(ctx, 'net:leave', 'LEAVE', 52 + half + 16, y, half, 96, 'ghost');
      this.footer(ctx, v.status || '');
      return;
    }

    if (phase === 'race-over' && v.raceOver) {
      const o = v.raceOver;
      const mine = iAmHost ? 'host' : 'guest';
      const wonIt = o.winner === mine;
      this.text(ctx, wonIt ? 'YOU WIN THE MATCH' : `${(v.peerName || 'PEER').toUpperCase()} WINS THE MATCH`,
        UI_CANVAS_W / 2, y + 24, `900 42px "Segoe UI", Arial, sans-serif`, wonIt ? ACCENT : '#ffffff', 'center');
      this.text(ctx, `ROUNDS — YOU ${iAmHost ? o.wins.host : o.wins.guest} · ${(v.peerName || 'PEER').toUpperCase()} ${iAmHost ? o.wins.guest : o.wins.host}`,
        UI_CANVAS_W / 2, y + 80, `bold ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.7)', 'center');
      y += 120;
      this.btn(ctx, 'net:rematch', 'REMATCH', 52, y, half, 100, 'primary', { dis: !!v.peerLost });
      this.btn(ctx, 'net:leave', 'LEAVE', 52 + half + 16, y, half, 100, 'ghost');
      this.footer(ctx, v.peerLost ? 'peer disconnected' : (v.status || ''));
      return;
    }

    // ---- mid-match: the slim card with the one escape ----
    const line = phase === 'fs-run' ? (v.turn === v.role ? 'YOUR RUN — GO!' : `WATCHING ${(v.peerName || 'PEER').toUpperCase()}`)
      : phase === 'fs-watch' ? `WATCHING ${(v.peerName || 'PEER').toUpperCase()}` : 'RACING';
    this.text(ctx, line, UI_CANVAS_W / 2, 240, `900 40px "Segoe UI", Arial, sans-serif`, ACCENT, 'center');
    this.btn(ctx, 'net:leave', 'LEAVE MATCH', 52, 330, W, 100, 'ghost');
    this.footer(ctx, v.status || '');
  }

  // ==============================================================================================
  // SCREEN: the join code pad (the code alphabet is the game's own)
  // ==============================================================================================
  private paintNetJoin(ctx: CanvasRenderingContext2D): void {
    const v = MJ()?.net?.view?.() || {};
    this.header(ctx, 'Monster Jam · two devices', 'ENTER THE CODE', 'the host\'s screen shows it as MJ-XXXX');
    const code = (this.joinCode + '____').slice(0, 4);

    // the four slots
    const sw = (UI_CANVAS_W - 104 - 3 * 14) / 4;
    for (let i = 0; i < 4; i++) {
      const x = 52 + i * (sw + 14);
      this.rr(ctx, x, 176, sw, 76, 14);
      ctx.fillStyle = i < this.joinCode.length ? 'rgba(0,194,255,0.14)' : 'rgba(255,255,255,0.05)'; ctx.fill();
      ctx.lineWidth = 2.5; ctx.strokeStyle = i < this.joinCode.length ? 'rgba(0,194,255,0.6)' : 'rgba(255,255,255,0.18)'; ctx.stroke();
      this.text(ctx, code[i], x + sw / 2, 216, `900 46px "Segoe UI", Arial, sans-serif`,
        i < this.joinCode.length ? CYAN : 'rgba(255,255,255,0.22)', 'center', 2);
    }

    // the keypad: the alphabet src/netplay.ts's randomCode/normCode uses
    const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const cols = 8, rows = 4;
    const kw = (UI_CANVAS_W - 104 - (cols - 1) * 10) / cols;
    const kh = 56;
    const ky0 = 264;
    for (let i = 0; i < ALPHA.length; i++) {
      const cx = i % cols, cy = (i / cols) | 0;
      const x = 52 + cx * (kw + 10), y = ky0 + cy * (kh + 6);
      this.btn(ctx, 'key:' + ALPHA[i], ALPHA[i], x, y, kw, kh, 'key', { dis: this.joinCode.length >= 4 });
    }
    const bw = (UI_CANVAS_W - 104 - 14) / 2;
    const by = ky0 + rows * (kh + 6) + 6;
    this.btn(ctx, 'key:DEL', 'DELETE', 52, by, bw, 70, 'ghost');
    this.btn(ctx, 'net:join', 'JOIN MATCH', 52 + bw + 14, by, bw, 70, 'primary', { dis: this.joinCode.length !== 4 });
    this.btn(ctx, 'net:joinback', 'BACK TO LOBBY', 52, by + 80, UI_CANVAS_W - 104, 62, 'ghost');
    this.footer(ctx, v.status || 'type the four characters the host\'s screen shows');
  }

  // ==============================================================================================
  // SCREEN: the venue picker (src/trackPicker.ts owns the list and the switch)
  // ==============================================================================================
  private paintTracks(ctx: CanvasRenderingContext2D): void {
    const cur = (() => { try { return MJ()?.tracks?.current?.() || ''; } catch { return ''; } })();
    this.header(ctx, 'Monster Jam · venue', 'SELECT VENUE', 'press a place — the page reloads into it');
    const perPage = 10;
    const pages = Math.max(1, Math.ceil(this.venues.length / perPage));
    if (this.trackPage >= pages) this.trackPage = pages - 1;
    if (this.trackPage < 0) this.trackPage = 0;
    const W = UI_CANVAS_W - 104;
    const half = (W - 14) / 2;
    const rh = 76;
    const start = this.trackPage * perPage;
    const page = this.venues.slice(start, start + perPage);
    if (!page.length) {
      this.text(ctx, this.venuesLoading ? 'reading the track list…' : 'no venue list on this build',
        UI_CANVAS_W / 2, 280, `600 ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.6)', 'center');
    }
    for (let i = 0; i < page.length; i++) {
      const v = page[i];
      const col = i % 2, row = (i / 2) | 0;
      const x = 52 + col * (half + 14);
      const y = 190 + row * (rh + 10);
      const tag = v.tier === 'world-finals' ? 'WORLD FINALS' : v.tier === 'arena' ? 'ARENA' : 'STADIUM';
      const on = cur && v.key === cur;
      this.btn(ctx, 'track:' + v.key, v.name.toUpperCase(), x, y, half, rh, 'ghost',
        { on, sub: tag + (v.racing ? ' · races' : '') + (v.skills ? ' · skills' : '') });
    }
    const by = UI_CANVAS_H - 150;
    this.btn(ctx, 'tracks:prev', '◀ PREV', 52, by, (W - 2 * 14) / 3, 76, 'ghost', { dis: this.trackPage <= 0 });
    this.text(ctx, `${this.trackPage + 1} / ${pages}`, 52 + W / 2, by + 38, `bold ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.6)', 'center');
    this.btn(ctx, 'tracks:next', 'NEXT ▶', 52 + (W - 2 * 14) / 3 * 2 + 28, by, (W - 2 * 14) / 3, 76, 'ghost', { dis: this.trackPage >= pages - 1 });
    this.btn(ctx, 'close', 'CLOSE', 52, by + 88, W, 66, 'ghost');
    this.footer(ctx, this.venues.length ? `${this.venues.length} places on this device` : 'reading the track list…');
  }

  // ==============================================================================================
  // SCREEN: the PAUSE sheet — its rows read out of the DOM, its taps go through __PAUSE.tap()
  // ==============================================================================================
  private paintPause(ctx: CanvasRenderingContext2D): void {
    const sub = (document.getElementById('mj-pause-sub')?.textContent || '').trim();
    this.header(ctx, 'Monster Jam · paused', 'PAUSED', sub);

    const W = UI_CANVAS_W - 104;
    const half = (W - 14) / 2;
    // the two tabs: the run's rows and the VR comfort rows (they do not fit on one panel)
    const tw = (W - 14) / 2;
    this.btn(ctx, 'pause:page:0', 'RUN', 52, 182, tw, 62, 'tab', { on: this.pausePage === 0 });
    this.btn(ctx, 'pause:page:1', 'VR COMFORT', 52 + tw + 14, 182, tw, 62, 'tab', { on: this.pausePage === 1 });

    const label = (id: string): string => {
      const el = document.getElementById(id);
      if (!el) return '';
      const l = el.querySelector('.pjLbl');
      return ((l ? l.textContent : el.textContent) || '').trim();
    };
    const value = (id: string): string => {
      const el = document.getElementById(id);
      if (!el) return '';
      const v = el.querySelector('.pjTxt');
      if (v) return (v.textContent || '').trim();
      return (el.textContent || '').trim();
    };
    const shown = (id: string): boolean => {
      const el = document.getElementById(id);
      return !!el && !el.hidden && el.style.display !== 'none';
    };

    let y = 258;
    const cellW = (W - 12) / 2;
    if (this.pausePage === 0) {
      // RESUME — the sheet's own primary row
      if (shown('mj-pause-resume')) { this.btn(ctx, 'pause:mj-pause-resume', 'RESUME', 52, y, W, 76, 'primary'); }
      y += 84;
      // the three switches, two to a row
      const rows: string[] = ['mj-pause-sound', 'mj-pause-damage', 'mj-pause-camera'];
      let i = 0;
      for (const id of rows) {
        if (!shown(id)) continue;
        const col = i % 2, rowI = (i / 2) | 0;
        const val = value(id);
        this.row(ctx, 'pause:' + id, label(id) || id, val, 52 + col * (cellW + 12), y + rowI * 64, cellW, 58,
          { on: val === 'ON' || val === 'CHASE' || val === 'ONBOARD' });
        i++;
      }
      y += Math.ceil(Math.max(1, i) / 2) * 64 + 8;
      // the graphics + transmission segments (a row of pills each)
      for (const pre of ['mj-pause-gfx', 'mj-pause-trans']) {
        const seg = document.getElementById(pre);
        if (!seg) continue;
        const kids = Array.from(seg.querySelectorAll('button'));
        if (!kids.length) continue;
        const bw = (W - (kids.length - 1) * 10) / kids.length;
        for (let k = 0; k < kids.length; k++) {
          const b = kids[k];
          this.btn(ctx, 'pause:' + b.id, (b.textContent || '').trim().toUpperCase(), 52 + k * (bw + 10), y, bw, 58, 'pill',
            { on: b.classList.contains('on') });
        }
        y += 64;
      }
      const quitLabel = label('mj-pause-quit') || 'QUIT TO MAIN MENU';
      this.row(ctx, 'pause:mj-pause-quit', quitLabel, 'EXIT', 52, Math.min(y + 4, UI_CANVAS_H - 112), W, 64, { danger: true });
    } else {
      const rows: Array<[string, string]> = [
        ['mj-pause-vr-shake', 'VR IMPACT SHAKE'], ['mj-pause-vr-vignette', 'VR ROLLOVER VIGNETTE'],
        ['mj-pause-vr-lean', 'VR HARNESS G-LEAN'], ['mj-pause-vr-seat', 'VR SEATED HEIGHT'],
        ['mj-pause-vr-haptics', 'VR CONTROLLER HAPTICS'], ['mj-pause-vr-handsteer', 'VR HAND STEERING'],
        ['mj-pause-vr-visor', 'VR HELMET VISOR'], ['mj-pause-vr-dash', 'VR INSTRUMENT PANEL'],
      ];
      let count = 0;
      for (const [id] of rows) {
        if (!shown(id)) continue;
        const col = count % 2, rowI = (count / 2) | 0;
        const val = value(id);
        this.row(ctx, 'pause:' + id, label(id) || id, val, 52 + col * (cellW + 12), y + rowI * 64, cellW, 58,
          { on: val === 'ON' });
        count++;
      }
      y += Math.ceil(Math.max(0, count) / 2) * 64 + 8;
      // the two actions
      const hw = (W - 12) / 2;
      if (shown('mj-pause-vr-recentre')) this.btn(ctx, 'pause:mj-pause-vr-recentre', 'RECENTRE NOW', 52, y, hw, 66, 'ghost');
      if (shown('mj-pause-vr-reset')) this.btn(ctx, 'pause:mj-pause-vr-reset', 'RESET VR COMFORT', 52 + hw + 12, y, hw, 66, 'ghost');
      if (!count) {
        this.text(ctx, 'no VR comfort rows in this build', UI_CANVAS_W / 2, 320, `600 ${F_SUB}px "Segoe UI", Arial, sans-serif`, 'rgba(255,255,255,0.6)', 'center');
      }
    }
    this.footer(ctx, 'every row taps the same button the flat sheet has  ·  right A also resumes');
  }

  // ==============================================================================================
  // ACT — every button lands on the function the DOM button calls
  // ==============================================================================================
  private activate(id: string): void {
    this.stats.clicks++;
    this.d.onUsed?.();
    const mj = MJ();
    try {
      // ---- the pause sheet's two tabs (they are not DOM ids: `pause:page:0|1`) ----
      if (id === 'pause:page:0' || id === 'pause:page:1') {
        this.pausePage = id.slice(-1) === '1' ? 1 : 0;
        this.dirty = true;
        this.paint(performance.now(), true);
        return;
      }
      if (id.startsWith('key:')) {
        const k = id.slice(4);
        if (k === 'DEL') this.joinCode = this.joinCode.slice(0, -1);
        else if (this.joinCode.length < 4) this.joinCode += k;
        this.dirty = true;
        return;
      }
      if (id.startsWith('pause:')) {
        const domId = id.slice(6);
        const p = PAUSE_H();
        if (p && typeof p.tap === 'function') p.tap(domId);
        else { const el = document.getElementById(domId) as HTMLElement | null; el && el.click(); }
        // RESUMING from the sheet closes the panel with it (the player is back in the run)
        if (domId === 'mj-pause-resume') this.open = false;
        this.dirty = true;
        return;
      }
      if (id.startsWith('track:')) {
        const key = id.slice(6);
        const h = mj?.tracks;
        if (h && typeof h.selectVenue === 'function') h.selectVenue(key);
        this.sub = 'none';
        this.dirty = true;
        return;
      }
      switch (id) {
        // ---- the main menu (src/main.ts + src/ui.ts own every one of these) ----
        case 'mode:event': this.clickDom('modeEvent'); break;
        case 'mode:practice': this.clickDom('modePractice'); break;
        case 'mode:race': this.clickDom('modeRace'); break;
        case 'start': {
          const names = this.driverNames();
          if (typeof mj?.startEvent === 'function') mj.startEvent(names, this.practiceSelected());
          this.open = false; this.sub = 'none';        // the run starts — get the panel out of the way
          break;
        }
        case 'start:race': {
          const r: any = (window as any).__RACE;
          if (r && typeof r.start === 'function') void r.start();
          this.open = false; this.sub = 'none';
          break;
        }
        case 'skills': if (typeof mj?.startSkills === 'function') mj.startSkills(this.driverNames()[0] || 'YOU', false); this.open = false; this.sub = 'none'; break;
        case 'multi': if (mj?.net?.open) mj.net.open(); break;
        case 'net': if (mj?.net?.open) mj.net.open(); this.sub = 'none'; break;
        case 'room': this.sub = 'net'; break;
        case 'tracks': this.sub = 'tracks'; break;
        case 'menu': this.toMenu(); break;
        case 'pause': if (mj?.pause?.set) mj.pause.set(true, 'vr-panel'); break;
        case 'dash': {
          const vr = mj?.vr;
          if (vr && typeof vr.setDashVisible === 'function') vr.setDashVisible(!vr.dashOn);
          break;
        }
        case 'close': {
          if (this.screen === 'net') {
            // the lobby's own CLOSE (src/netplayUi.ts's closeLobby): a host/join that is still
            // hunting for a room is torn down, a paired room is left alone, the screen closes
            const net = mj?.net;
            try {
              const v = net?.view?.();
              if (v && (v.state === 'hosting' || v.state === 'joining')) net.session?.leave();
              net?.close?.();
            } catch { /* the panel still closes */ }
            this.sub = 'none';
          } else this.toggle();
          break;
        }

        // ---- the race RESULT / BRACKET card. The card's own button is clicked when it is on
        //      screen (that IS the listener the flat UI runs: hooks.onNextRound/onExit/onRematch);
        //      the direct calls are the belt for when the DOM button is not there. ONE of the two,
        //      never both — measured: doing both advanced the bracket two rounds (roundIdx 0 → 2).
        case 'br:next': {
          if (this.clickDom('brNext')) break;
          const race = mj?.race, b = this.bracketView();
          if (b && (b.done || b.playerOut)) { if (race && typeof race.exit === 'function') race.exit(); }
          else if (race && typeof race.nextRound === 'function') void race.nextRound();
          break;
        }
        case 'br:rematch': {
          if (this.clickDom('brRematch')) break;
          const race = mj?.race;
          if (race && typeof race.startBracket === 'function') void race.startBracket({ fresh: true });
          break;
        }
        case 'br:exit': {
          if (this.clickDom('brExit')) break;
          const race = mj?.race;
          if (race && typeof race.exit === 'function') race.exit();
          break;
        }

        // ---- the netplay lobby (the NetSession methods src/netplayUi.ts calls) ----
        case 'net:host': { const s = mj?.net?.session; if (s) s.host(); mj?.net?.open?.(); break; }
        case 'net:joinopen': this.joinCode = ''; this.sub = 'netJoin'; break;
        case 'net:joinback': this.sub = 'none'; break;
        case 'net:join': {
          const code = this.joinCode;
          this.sub = 'none';
          const r: any = (window as any).__NET;
          if (r && typeof r.join === 'function') r.join(code);
          else { mj?.net?.session?.join(code); mj?.net?.open?.(); }
          break;
        }
        case 'net:mode:freestyle': { mj?.net?.session?.setMode('freestyle'); break; }
        case 'net:mode:race': { mj?.net?.session?.setMode('race'); break; }
        case 'net:start': { mj?.net?.session?.startMatch(); break; }
        case 'net:next': { mj?.net?.session?.nextRound(); break; }
        case 'net:rematch': { mj?.net?.session?.rematch(); break; }
        case 'net:leave': { mj?.net?.session?.leave(); break; }
        case 'net:waiting': break;

        // ---- the venue list ----
        case 'tracks:prev': this.trackPage = Math.max(0, this.trackPage - 1); break;
        case 'tracks:next': this.trackPage++; break;
        default: break;
      }
    } catch (e) {
      console.warn('[vr-ui] action failed:', id, e);
    }
    this.dirty = true;
    this.paint(performance.now(), true);
  }

  private clickDom(id: string): boolean {
    const el = document.getElementById(id) as HTMLElement | null;
    if (!el) return false;
    try { el.click(); return true; } catch { return false; }
  }

  /** Back to the real main menu: the game's own teardown, or the menu overlay if it refuses. */
  private toMenu(): void {
    const mj = MJ();
    const v = mj?.net?.view?.() || null;
    if (v && v.state === 'paired') return;                 // a live room is not abandoned from here
    try {
      const st = mj?.pause?.state?.() || {};
      if (st.canPause && mj?.pause?.quit) { mj.pause.quit('vr-panel'); return; }
    } catch { /* fall through */ }
    try { mj?.ui?.showMenu?.(true); } catch { /* ignore */ }
  }

  // ==============================================================================================
  // PROBES
  // ==============================================================================================
  status(): Record<string, any> {
    const px = UI_PANEL_W / UI_CANVAS_W;
    return {
      enabled: this.enabled, visible: this.visible, screen: this.screen, hover: this.hover,
      open: this.open, sub: this.sub, modal: this.modalNow, suppress: this.suppress,
      hint: this.hintText, blocksThrottle: this.blocksThrottle,
      panel: {
        dist: UI_DIST, drop: UI_DROP, tiltDeg: Math.round((UI_TILT * 180 / Math.PI) * 100) / 100,
        w: UI_PANEL_W, h: Math.round(UI_PANEL_H * 10000) / 10000,
        canvas: [UI_CANVAS_W, UI_CANVAS_H], pxPerM: Math.round(1 / px),
        angW: Math.round(2 * Math.atan((UI_PANEL_W / 2) / UI_DIST) * 180 / Math.PI * 10) / 10,
        angH: Math.round(2 * Math.atan((UI_PANEL_H / 2) / UI_DIST) * 180 / Math.PI * 10) / 10,
        textDeg: { btn: uiTextDeg(F_BTN), title: uiTextDeg(F_TITLE), row: uiTextDeg(F_ROW), small: uiTextDeg(F_SMALL) },
        meshes: [this.mesh ? 1 : 0, this.rayMesh ? 1 : 0].reduce((a, b) => a + b, 0),
        inGroup: this.group.children.length,
        groupPos: this.group.position.toArray().map((v) => Math.round(v * 1000) / 1000),
        groupRotX: Math.round(this.group.rotation.x * 1000) / 1000,
      },
      ray: { valid: this.rayValid, src: this.raySrc, len: Math.round(this.rayLen * 1000) / 1000,
        o: [Math.round(_o.x * 1000) / 1000, Math.round(_o.y * 1000) / 1000, Math.round(_o.z * 1000) / 1000],
        d: [Math.round(_d.x * 1000) / 1000, Math.round(_d.y * 1000) / 1000, Math.round(_d.z * 1000) / 1000] },
      buttons: this.buttons.map((b) => ({ id: b.id, x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h), dis: !!b.dis, on: !!b.on })),
      paints: this.stats.paints, hzPeak: this.stats.hzPeak, lastPaintMs: this.stats.lastPaintMs,
      clicks: this.stats.clicks, hoverChanges: this.stats.hoverChanges,
      poseFrames: this.stats.poseFrames, gazeFrames: this.stats.gazeFrames, misses: this.stats.misses,
      hz: UI_HZ, minPaintMs: PAINT_MIN_MS,
      joinCode: this.joinCode, trackPage: this.trackPage, pausePage: this.pausePage,
      venues: this.venues.length,
      key: this.stats.lastKey.slice(0, 120),
    };
  }

  /** The canvas, for a probe that wants to read the pixels back (never used by the game). */
  get canvasEl(): HTMLCanvasElement | null { return this.canvas; }
  /** Probe: the paint counter as a number (so a probe can count frames without diffing status). */
  get paintCount(): number { return this.stats.paints; }
}
