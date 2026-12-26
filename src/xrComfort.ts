/**
 * xrComfort.ts — THE VR COMFORT SWITCHES, and the two head-locked overlays that go with them.
 *
 * Every option here is INDIVIDUALLY switchable, persisted in localStorage the way the rest of the
 * game's settings are (`mj-shift-v1`, `mj-damage-v1`, `mj-graphics-v1`), and overridable from the
 * URL for the probes (`?vrshake=0.4&vrvig=0&vrlean=0&vrseat=0.05&vrhaptics=0&vrsteer=1&vrvisor=0`).
 * URL beats the store, the store beats the defaults — the same precedence src/quality.ts uses.
 *
 * WHAT IS DEFAULT, AND WHY (see docs/VR-CAB-REFERENCE.md §comfort):
 *
 *   shake     0.5   impact shake scale, 0..1. CONFIRMED BY MEASUREMENT: VR applies ZERO artificial
 *                   camera shake — the rig copies the truck's pose and nothing else, so the eye
 *                   never gets the flat chase camera's 0.16 m of random jitter (that is Nausea
 *                   Source #1 in a headset). This number therefore scales the DIEGETIC half: how
 *                   much the CAB rattles on a landing or a crush hit. A rattle of the cockpit
 *                   relative to the eye is not view motion — the horizon does not move — so it can
 *                   be turned up without touching the comfort rule. 0.5 = a visible, useful thump.
 *   vignette  on    a soft edge vignette that fades in ONLY when the truck is genuinely on its side
 *                   or its roof (|roll| > 45 deg or |pitch| > 50 deg) and fades out again; the rest
 *                   of the time the quad is not drawn at all (costs nothing). It is the one
 *                   documented comfort lever this cockpit does not get for free from a seated pose.
 *   lean      on    the harness G-lean: the cab pitches up to 3 deg with sustained acceleration and
 *                   tips forward under braking. A driver's head stays level while the vehicle
 *                   squats; because the eye is anchored to the rig, the honest way to show it is to
 *                   pitch the CAB, not the view. It is a diegetic cue, never view rotation.
 *   seat      0     seated eye height offset in metres (-0.12 .. +0.12). The VR eye sits at the
 *                   position the truck's own seat, headrest, steering wheel, cowl and roll cage were
 *                   built for (see VR_EYE_DY / VR_EYE_DZ in src/xr.ts); this is the player's own trim
 *                   on top of it, for a shorter or taller driver.
 *   haptics   on    the controller actuators (src/xrHaptics.ts).
 *   handSteer off   hand steering: hold a grip and rotate the controller like a wheel. OFF by
 *                   default because it needs the controller's grip POSE every frame (not every
 *                   runtime exposes it) and because the thumbstick already steers; measured in
 *                   docs/VR-CAB-REFERENCE.md §hand-steering.
 *   visor     on    the helmet. The reference pictures show the driver in a full-face helmet, so in
 *                   first person you are looking out of one: a thin dark frame at the edge of the
 *                   view plus the chin bar at the bottom. Head-locked (a child of the camera), so it
 *                   has no stereo parallax and cannot move against the world.
 */
import * as THREE from 'three';

export interface VrComfortState {
  /** Impact shake scale 0..1 — the CAB's rattle (the eye never gets artificial jitter in VR). */
  shake: number;
  /** Rollover / big-rotation comfort vignette. */
  vignette: boolean;
  /** Harness G-lean: cab pitch under sustained acceleration. */
  lean: boolean;
  /** Seated eye height offset, metres. */
  seat: number;
  /** Controller haptics master switch. */
  haptics: boolean;
  /** Hand steering (hold a grip, rotate the controller). */
  handSteer: boolean;
  /** Helmet visor / chin bar overlay. */
  visor: boolean;
}

export const VR_COMFORT_KEY = 'mj-vr-comfort-v1';

/** The shipped defaults — documented in docs/VR-CAB-REFERENCE.md and the pause sheet's VR section. */
export const VR_COMFORT_DEFAULTS: VrComfortState = {
  shake: 0.50, vignette: true, lean: true, seat: 0, haptics: true, handSteer: false, visor: true,
};

/** How far the seated height offset may be trimmed either way (metres). */
export const SEAT_LIMIT = 0.12;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const num = (v: any, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const bool = (v: any, d: boolean): boolean => (typeof v === 'boolean' ? v : d);

/** Coerce anything into a legal comfort state (so a hand-edited save or a junk URL cannot break VR). */
export function sanitizeComfort(raw: any): VrComfortState {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    shake: clamp(num(r.shake, VR_COMFORT_DEFAULTS.shake), 0, 1),
    vignette: bool(r.vignette, VR_COMFORT_DEFAULTS.vignette),
    lean: bool(r.lean, VR_COMFORT_DEFAULTS.lean),
    seat: clamp(num(r.seat, VR_COMFORT_DEFAULTS.seat), -SEAT_LIMIT, SEAT_LIMIT),
    haptics: bool(r.haptics, VR_COMFORT_DEFAULTS.haptics),
    handSteer: bool(r.handSteer, VR_COMFORT_DEFAULTS.handSteer),
    visor: bool(r.visor, VR_COMFORT_DEFAULTS.visor),
  };
}

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return null;
    return localStorage;
  } catch { return null; }
}

/** The saved state (defaults when there is no save, or the save is corrupt). */
export function loadVrComfort(): VrComfortState {
  const s = storage();
  if (!s) return { ...VR_COMFORT_DEFAULTS };
  try {
    const raw = s.getItem(VR_COMFORT_KEY);
    if (!raw) return { ...VR_COMFORT_DEFAULTS };
    return sanitizeComfort(JSON.parse(raw));
  } catch { return { ...VR_COMFORT_DEFAULTS }; }
}

export function saveVrComfort(state: VrComfortState): VrComfortState {
  const clean = sanitizeComfort(state);
  const s = storage();
  if (s) { try { s.setItem(VR_COMFORT_KEY, JSON.stringify(clean)); } catch { /* private mode */ } }
  return clean;
}

/**
 * Fold the URL overrides over a state: `?vrshake=0.4 ?vrvig=0|1 ?vrlean=0|1 ?vrseat=0.05
 * ?vrhaptics=0 ?vrsteer=1 ?vrvisor=0`. Called once at boot; a probe reloads with the params it
 * wants rather than mutating a live session.
 */
export function readVrComfortParams(state: VrComfortState): VrComfortState {
  let q: URLSearchParams | null = null;
  try { q = new URLSearchParams(location.search); } catch { q = null; }
  if (!q) return state;
  const flag = (name: string): boolean | null => {
    const v = q!.get(name);
    if (v === null) return null;
    return v !== '0' && v !== 'false';
  };
  const n = (name: string): number | null => {
    const v = q!.get(name);
    if (v === null) return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
  };
  const out = { ...state };
  const sh = n('vrshake'); if (sh !== null) out.shake = sh;
  const vg = flag('vrvig'); if (vg !== null) out.vignette = vg;
  const ln = flag('vrlean'); if (ln !== null) out.lean = ln;
  const st = n('vrseat'); if (st !== null) out.seat = st;
  const hp = flag('vrhaptics'); if (hp !== null) out.haptics = hp;
  const hs = flag('vrsteer'); if (hs !== null) out.handSteer = hs;
  const vs = flag('vrvisor'); if (vs !== null) out.visor = vs;
  return sanitizeComfort(out);
}

// ------------------------------------------------------------------------------------------------
// THE TWO HEAD-LOCKED OVERLAYS.
//
// Both are quads that hang off the CAMERA (not the rig), which is what makes them head-locked: three
// writes the headset pose into the camera's local transform every frame, so a child of the camera
// rides the face exactly — no stereo parallax (which is correct: they ARE on your face), and no
// motion against the world. They are also invisible in the flat game for free: with no session the
// camera has no parent, is not in the scene graph, so its children are never rendered and cost the
// flat path literally nothing.
//
// A quad, not a post effect: the VR tier has NO post-processing (src/xr.ts §2), the composer cannot
// be pointed at the XR swapchain at all, so an overlay has to be geometry. Two triangles each,
// depthTest off + a high renderOrder so they paint over the world, and the vignette is hidden
// (visible=false) unless the truck is on its side — so the ordinary frame pays for ONE quad.
// ------------------------------------------------------------------------------------------------
export interface VrOverlays {
  visor: THREE.Mesh;
  vignette: THREE.Mesh;
  /** Set the vignette's strength 0..1 (0 hides the mesh entirely, so it draws nothing). */
  setVignette(a: number): void;
  setVisor(on: boolean): void;
  /** Recompute the quad size for the headset's field of view (cheap; called on a FOV change). */
  resize(fovDeg: number): void;
  readonly vignetteOn: boolean;
  readonly visorOn: boolean;
}

const OVERLAY_Z = -0.20;        // metres in front of the eye — beyond the 0.1 m XR near plane
const OVERLAY_PAD = 1.18;       // 18 % overscan so a wider runtime FOV still leaves no gap

/** A radial dark vignette: clear in the middle, opaque at the edges. */
function vignetteTexture(): THREE.CanvasTexture | null {
  try {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    const g = ctx.createRadialGradient(128, 128, 54, 128, 128, 132);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.42)');
    g.addColorStop(1, 'rgba(0,0,0,1)');
    ctx.clearRect(0, 0, 256, 256);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    return tex;
  } catch { return null; }
}

/**
 * The inside of a full-face helmet: a dark frame round the eye port, the chin bar across the
 * bottom, and a faint tint. Drawn in one 512x512 canvas with an alpha channel so the middle of the
 * view is untouched.
 */
function visorTexture(): THREE.CanvasTexture | null {
  try {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 512;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, 512, 512);
    // the eye port: a rounded rectangle that is clear in the middle
    const px = 34, py = 26, pw = 512 - px * 2, ph = 512 * 0.70;
    ctx.save();
    // everything outside the eye port is the helmet's dark interior
    ctx.beginPath();
    ctx.rect(0, 0, 512, 512);
    ctx.moveTo(px, py);
    ctx.arcTo(px + pw, py, px + pw, py + ph, 90);
    ctx.arcTo(px + pw, py + ph, px, py + ph, 90);
    ctx.arcTo(px, py + ph, px, py, 90);
    ctx.arcTo(px, py, px + pw, py, 90);
    ctx.closePath();
    ctx.fillStyle = 'rgba(6,7,10,0.94)';
    ctx.fill('evenodd');
    ctx.restore();
    // the eye-port rim: a soft inner shadow so the port does not read as a paper cut-out
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.arcTo(px + pw, py, px + pw, py + ph, 90);
    ctx.arcTo(px + pw, py + ph, px, py + ph, 90);
    ctx.arcTo(px, py + ph, px, py, 90);
    ctx.arcTo(px, py, px + pw, py, 90);
    ctx.closePath();
    ctx.lineWidth = 26;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.stroke();
    // visor tint inside the port
    ctx.fillStyle = 'rgba(18,26,34,0.10)';
    ctx.fill();
    ctx.restore();
    // the chin bar: a band across the bottom of the port
    const chY = py + ph;
    const grad = ctx.createLinearGradient(0, chY - 40, 0, 512);
    grad.addColorStop(0, 'rgba(6,7,10,0)');
    grad.addColorStop(0.35, 'rgba(6,7,10,0.9)');
    grad.addColorStop(1, 'rgba(6,7,10,1)');
    ctx.fillStyle = grad;
    ctx.fillRect(px - 30, chY - 40, pw + 60, 512 - chY + 40);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    return tex;
  } catch { return null; }
}

export function buildOverlays(camera: THREE.PerspectiveCamera): VrOverlays {
  const mk = (tex: THREE.Texture | null, name: string, order: number): THREE.Mesh => {
    const mat = new THREE.MeshBasicMaterial({
      map: tex || null, transparent: true, depthTest: false, depthWrite: false,
      toneMapped: false, fog: false, opacity: 1,
    });
    if (!tex) mat.color.setHex(0x000000);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    mesh.name = name;
    mesh.position.set(0, 0, OVERLAY_Z);
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = false;
    camera.add(mesh);
    return mesh;
  };
  const visor = mk(visorTexture(), 'xrVisor', 1001);
  const vignette = mk(vignetteTexture(), 'xrVignette', 1000);
  let vig = 0;
  let visorOn = false;
  const api: VrOverlays = {
    visor, vignette,
    get vignetteOn() { return vignette.visible; },
    get visorOn() { return visorOn; },
    setVignette(a: number) {
      const v = clamp(a, 0, 1);
      vig = v;
      if (v <= 0.001) { vignette.visible = false; return; }
      vignette.visible = true;
      (vignette.material as THREE.MeshBasicMaterial).opacity = v;
    },
    setVisor(on: boolean) {
      visorOn = on === true;
      visor.visible = visorOn;
    },
    resize(fovDeg: number) {
      const f = clamp(num(fovDeg, 100), 40, 150) * Math.PI / 180;
      const h = 2 * Math.abs(OVERLAY_Z) * Math.tan(f / 2) * OVERLAY_PAD;
      const w = h * 1.35;                       // covers a 1.35:1 eye aspect with room to spare
      visor.scale.set(w, h, 1);
      vignette.scale.set(w * 1.15, h * 1.15, 1);
      void vig;
    },
  };
  api.resize(100);
  return api;
}
