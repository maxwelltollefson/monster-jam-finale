/**
 * xrCab.ts — THE DIEGETIC CAB. A real Monster Jam cockpit, 1:1 metres, VR only.
 *
 * WHAT IT IS. The truck already has a cockpit blockout inside src/chassisDetail.ts (a seat, four
 * harness straps, a plain wheel on a column, two pedals, a flat dash panel with two round gauges).
 * It was built to read through the lexan windscreen at six metres, and it is merged into the truck's
 * shared static meshes, so it cannot be hidden in VR. This file is the INTERIOR you actually sit in:
 * the reference-driven version of that cockpit — the parts you can see and the five things that
 * MOVE.
 *
 * IT IS AUTHORED IN THE TRUCK'S BODY SPACE, NOT THE RIG'S. Every number below is in the same
 * coordinates as src/chassisDetail.ts (+Z the nose, +Y up, +X the driver's LEFT — `.L` in that file
 * is defined at +x, and an observer facing +Z with +Y up has +X on their left). The cab group is a
 * child of the VR rig carrying the body→rig flip and the eye offset (see VrMode.placeCab in
 * src/xr.ts), so:
 *   · the cab lands on the truck's own cockpit with no per-eye or per-frame arithmetic,
 *   · it sits correctly in STEREO at 1:1 (it is real geometry at real distances, and the eye is the
 *     rig origin, so the IPD the runtime puts in the two view matrices is all the parallax there is),
 *   · it is VR ONLY by construction: the rig is added to the scene when a session starts and
 *     removed when it ends, and it is never in the scene graph in the flat game.
 *
 * THE LAYOUT, AND WHERE EVERY PART CAME FROM, is docs/VR-CAB-REFERENCE.md — one section per part
 * with the photo/rulebook citation. The short version, with the numbers that matter:
 *
 *   eye              0 / 1.43 / 0.52      (VR_EYE_DY, VR_EYE_DZ in src/xr.ts — derived from the
 *                                          truck's own seat, headrest, wheel, cowl and roll cage)
 *   steering wheel   0.352 m dia, hub at (0, 1.24, 0.76), laid back 26 deg  [PHOTO: ~350-380 mm
 *                                          3-spoke, thick wrapped rim; MTRA rule 54 SFI 42.1 quick
 *                                          release; it COVERS the blockout wheel exactly]
 *   instrument panel 0.46 x 0.23 m at (0, 1.162, 0.919), tilted 16 deg up  [PHOTO: Holley EFI
 *                                          digital dash + AutoMeter analogue tach, 100 mm, chrome
 *                                          bezel, 0-10k, red needle]
 *   switch console   at (-0.32, 1.10, 0.92), the driver's RIGHT     [PHOTO: slanted sheet-metal
 *                                          box, red master cut-off + 5 labelled rockers]
 *   rear-steer grip  upright metal handle at (-0.255, 1.02, 0.84), the right hand  [TEXT: Autocar /
 *                                          Car and Driver — "an upright metal handle, topped with a
 *                                          small left-right toggle switch, which turns the rears"]
 *   gear lever       dog-legged, low right, knob at (-0.29, 1.04, 0.70)  [TEXT: Autocar "Low to my
 *                                          right is the dog-legged gearlever"]
 *   fire pull        red T-handle at (-0.19, 1.13, 0.90)            [RULE: MTRA 40 — the driver must
 *                                          be able to fire the system with his eyes closed, belted in]
 *   extinguisher     2.5 lb handheld at (-0.34, 0.82, 0.62)         [RULE: MTRA 28.B "within the
 *                                          driver's reach"; PHOTO: Motor Trend Bigfoot 18]
 *   pedals           the blockout's, at (0.11 / -0.03, 0.86, 0.86)  [TEXT: Autocar — a large brake
 *                                          and a floor-hinged throttle with a hook over the top]
 *   door bars        the cage's own (chassisDetail doorH1/doorH2, y = 0.96)  [RULE: MTRA 58 — one
 *                                          side bar no more than 50 mm below the window and one at
 *                                          floor height, both >= 50 mm tube]
 *   head bolsters    the blockout seat's shoulder wings (x = +-0.20) [TEXT: Autocar "large bolsters
 *                                          to the left and right of my head"]
 *   NO window net    the photo evidence is a polycarbonate door and MTRA relies on a containment
 *                    seat + H&N restraint instead of a net (docs/VR-CAB-REFERENCE.md §8).
 *
 * THE BUDGET. Five meshes for the whole cab plus the instrument panel = SIX draw calls per eye
 * (twelve per stereo frame — a stereo frame draws everything twice), and the triangle counts are in
 * `CabStats` and reported by `__MJ.vr.status().cab`. Everything static is merged into ONE mesh with
 * vertex colours and ONE MeshLambertMaterial (so the cockpit takes the stadium light like the rest
 * of the truck instead of glowing flat), and the only separate meshes are the parts that move:
 *
 *   cabStatic    the shell: dash pod, console, rockers, kill switch, junction boxes, toggles, fire
 *                pull, extinguisher, footwell, harness, loom, gate plates, tach bezel
 *   cabWheel     the steering wheel AND the two gloved fists on it (they turn with it, as a driver's
 *                hands do — no IK, one rigid mesh)
 *   cabShifter   the dog-legged gear lever
 *   cabRear      the upright rear-steer handle with its left-right toggle
 *   cabHandbrake the line-lock lever (see §9 of the reference: ASSUMED — no source shows one in a
 *                Monster Jam cockpit; it exists because the game has a handbrake input and VR has to
 *                show it)
 *   cabPanel     the instrument panel quad (CanvasTexture, src/xr.ts paints it)
 *
 * NOTHING HERE ALLOCATES PER FRAME. `update()` writes rotations on six objects and (when the lean or
 * the rattle is active) one composed matrix on the leaning group, out of scratch objects held on the
 * instance. No geometry is rebuilt, no vector is created.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// ------------------------------------------------------------------------------------------------
// The numbers that place the driver — shared with src/xr.ts so the eye and the cab cannot drift.
// ------------------------------------------------------------------------------------------------
/** Where the VR eye sits in the truck's body space (metres) — see docs/VR-CAB-REFERENCE.md §11. */
export const CAB_EYE_Y = 1.45;
export const CAB_EYE_Z = 0.42;

/** The steering wheel's centre and its laid-back tilt — the truck's own blockout numbers. */
export const CAB_WHEEL_Y = 1.24;
export const CAB_WHEEL_Z = 0.76;
export const CAB_WHEEL_TILT = -0.45;
/** Rim radius and tube (m): a 0.330 m racing wheel — the reference's 350-380 mm estimate, and
 *  EXACTLY the truck's own blockout wheel (0.165 + 0.016), so the VR rim encloses it with 2 mm of
 *  margin. The tube is 18 mm, not the 30 mm the first pass used: at 0.27 m from the eye a 36 mm tube
 *  already covers 7.6 deg of the view, and the first rim's 60 mm covered 13 deg — that band is the
 *  difference between seeing the instrument panel and not. */
const RIM_R = 0.165;
const RIM_T = 0.018;

/** The instrument panel's quad: size and placement (body space, metres).
 *
 *  ABOVE THE WHEEL'S RIM, ON A BRACKET, FACING THE DRIVER — which is where the reference says the
 *  Holley screen goes ("mounted above and behind the rim, clamped onto the horizontal roll bar"),
 *  and the only place it can be seen. MEASURED with a raycast over the panel's face (the harness's
 *  occlusion grid, 40 x 14 rays): anywhere below about 9 deg under the eye the steering wheel's hub
 *  and its upright spoke cover the CENTRE of the panel — at 0.40 m the hub alone is 16 deg wide and
 *  the spoke 9 deg, so a panel in the wheel's opening showed only 28 % of its face. The wheel on
 *  this truck is 0.33 m across with its hub at (0, 1.24, 0.76) and the eye at (0, 1.45, 0.42); its
 *  rim's top tube crosses the view 9.2-16.7 deg below the horizon. So the panel is mounted at
 *  1.425 m, i.e. from 3.3 deg above the horizon to 9.2 deg below it: its bottom edge sits exactly on
 *  the top of the rim's tube, and NOTHING crosses its face.
 *  The trade is stated plainly: the panel hides that 12 deg band of the world in the centre +-21
 *  deg of the view (the far wall at the horizon), which is what a dash-top screen costs.
 *
 *  The blockout dash panel and its two chrome gauges (y 1.03..1.25) are buried under the lower dash
 *  plate below this bracket, so only the real panel shows. */
export const CAB_PANEL_W = 0.42;
export const CAB_PANEL_H = 0.105;
const PANEL_POS = { x: 0, y: 1.425, z: 0.900 };
const PANEL_TILT = 0.052;

/** Colours (sRGB — three converts them into the working space on setHex).
 *  TUNED FOR THE HEADSET, NOT FOR A MONITOR: the first pass used near-black values (a 0x14 dash, a
 *  0x0e rim) and the harness showed the whole cockpit crushing to black — the arena is dark, the
 *  truck's shell is not, and a cockpit has to read at a glance. Everything is roughly 2.2x brighter
 *  than a "realistic" albedo would be, and the material carries a small emissive so a surface facing
 *  away from the lights is still a surface. */
const C = {
  dash: 0x2f343c, dashTop: 0x3b4149, panel: 0x1a1f26,
  steel: 0x8d949c, chrome: 0xd6dbe2, alu: 0xb4bac1, aluDark: 0x858c94,
  glove: 0x2e343c, gloveBack: 0x3a414a, cuff: 0x23272c,   // charcoal Nomex — a pale glove blew out to a white block
  rubber: 0x22262c, red: 0xd03024, redDark: 0xa02419,
  wire1: 0xc94436, wire2: 0xd9b334, wire3: 0x3f74c4,
  blue: 0x3a7de8, white: 0xe6eaf0, amber: 0xe09a22,
};

// ------------------------------------------------------------------------------------------------
// Geometry helpers. Every part is built at the origin, rotated, then translated — so a part reads
// as "a 20 mm tube from A to B", which is how the reference describes them.
// ------------------------------------------------------------------------------------------------
const _c = new THREE.Color();
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);

/** Paint a whole geometry one colour (a per-vertex attribute, so it can share one material). */
function tint(g: THREE.BufferGeometry, hex: number, shade = 1): THREE.BufferGeometry {
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  _c.setHex(hex);
  const r = _c.r * shade, gg = _c.g * shade, b = _c.b * shade;
  for (let i = 0; i < n; i++) { arr[i * 3] = r; arr[i * 3 + 1] = gg; arr[i * 3 + 2] = b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

/** A box, optionally rotated (radians, XYZ) and translated. */
function box(w: number, h: number, d: number, hex: number, shade = 1,
  x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  tint(g, hex, shade);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return g;
}

/** A cylinder along +Y by default; `rx/ry/rz` orient it, then translate. */
function cyl(rTop: number, rBot: number, h: number, seg: number, hex: number, shade = 1,
  x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rTop, rBot, h, seg);
  tint(g, hex, shade);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return g;
}

/** A tube (a cylinder spanning two points) — a post, a handle, a cable. */
function tube(ax: number, ay: number, az: number, bx: number, by: number, bz: number,
  r: number, seg: number, hex: number, shade = 1): THREE.BufferGeometry {
  _v0.set(ax, ay, az);
  _v1.set(bx, by, bz);
  const len = _v0.distanceTo(_v1) || 0.001;
  const g = new THREE.CylinderGeometry(r, r, len, seg);
  tint(g, hex, shade);
  _v1.sub(_v0).normalize();
  _q.setFromUnitVectors(_up, _v1);
  g.applyQuaternion(_q);
  g.translate((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
  return g;
}

function sphere(r: number, seg: number, rings: number, hex: number, x: number, y: number, z: number,
  shade = 1): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(r, seg, rings);
  tint(g, hex, shade);
  g.translate(x, y, z);
  return g;
}

/** A sphere squashed into an ellipsoid (palm, heel). `scale` keeps the normals. */
function ellipsoid(rx: number, ry: number, rz: number, seg: number, rings: number, hex: number,
  x: number, y: number, z: number, shade = 1): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(1, seg, rings);
  tint(g, hex, shade);
  g.scale(rx, ry, rz);
  g.translate(x, y, z);
  return g;
}

/**
 * One gloved finger curled over the near face of the rim tube. `y` is the station along the rim
 * (wheel local, before the other hand is turned around).
 *
 * From the flat driver camera the far side of the tube (+Z) is hidden behind the rim. The face
 * you actually see is inward and toward -Z, so the finger runs from the palm across that face
 * and the tip hooks toward the hub. Four of those, with a gap between them, read as digits;
 * a curl on the hidden side fused into one mitt.
 */
function gloveFinger(y: number, rad: number, curl: number): THREE.BufferGeometry[] {
  const yaw = Math.atan2(y, RIM_R);
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const x0 = c * RIM_R, y0 = s * RIM_R;
  const P = (out: number, along: number, z: number): THREE.Vector3 => new THREE.Vector3(
    x0 + out * c - along * s,
    y0 + out * s + along * c,
    z,
  );
  const knuckle = P(-0.006, -0.004, -0.016);
  const mid = P(-0.020, 0.008 + curl * 0.01, -0.028);
  const tip = P(-0.040, 0.016 + curl * 0.012, -0.018);
  const curve = new THREE.CatmullRomCurve3([knuckle, mid, tip], false, 'catmullrom', 0.45);
  const g = new THREE.TubeGeometry(curve, 5, rad, 6, false);
  tint(g, C.glove, 1);
  return [
    g,
    sphere(rad * 1.05, 6, 4, C.gloveBack, knuckle.x, knuckle.y, knuckle.z, 1),
    sphere(rad * 0.95, 6, 4, C.glove, tip.x, tip.y, tip.z, 0.94),
  ];
}

/** Merge a part list into one geometry (position/normal/uv/color on every part). */
function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false);
  if (!g) throw new Error('xrCab: merge failed');
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

/** The matrix of the instrument panel (used to seat the tach bezel on the canvas layout). */
function panelMatrix(): THREE.Matrix4 {
  _e.set(PANEL_TILT, Math.PI, 0, 'XYZ');
  _q.setFromEuler(_e);
  _v0.set(PANEL_POS.x, PANEL_POS.y, PANEL_POS.z);
  return new THREE.Matrix4().compose(_v0, _q, _s);
}

// ------------------------------------------------------------------------------------------------
// THE PARTS
// ------------------------------------------------------------------------------------------------

/** The instrument panel quad and its housing (the pod also hides the blockout dash panel). */
function buildDash(parts: THREE.BufferGeometry[]): void {
  // The pod: a tilted black box that swallows the blockout's flat dash panel + its two chrome
  // gauges (0.52 x 0.22 x 0.03 at 0, 1.14, 0.95 and two r=0.038 discs at y 1.16), so that only the
  // real instrument panel is visible.
  //
  // THE SIGN MATTERS: this box is rotated by PANEL_TILT about X ONLY, so its +Z normal points DOWN
  // and FORWARD (0, -sin, +cos) — the face toward the driver is its local -Z face. The panel quad
  // carries the extra Ry(180) of the canvas flip, so its normal is (0, +sin, -cos), i.e. -Z of the
  // pod. The pod's centre is therefore the panel's centre pushed 38 mm along the PANEL's normal
  // (3 mm of clearance), which is (0, -0.0112, +0.0363) — a MINUS in y.
  const cxp = PANEL_POS.x + 0.000, cyp = PANEL_POS.y - 0.0020, czp = PANEL_POS.z + 0.0300;
  // the bracket box the screen is clamped to (0.46 x 0.135 x 0.05)
  parts.push(box(0.46, 0.135, 0.05, C.dash, 1, cxp, cyp, czp, PANEL_TILT));
  // a small hood over the top of the screen, as on the reference's bracketed screen
  parts.push(box(0.48, 0.012, 0.075, C.dashTop, 1, cxp, cyp + 0.076, czp + 0.012, PANEL_TILT));
  // the bracket's arm down to the dash, so the screen is not floating
  parts.push(box(0.10, 0.16, 0.035, C.steel, 0.55, cxp, cyp - 0.145, czp - 0.020, PANEL_TILT));
  // THE LOWER DASH PLATE: the blockout dash panel (y 1.03..1.25) and its two chrome gauges
  // (y 1.12..1.20) live down here, so this plate buries them and reads as the dash face.
  parts.push(box(0.56, 0.36, 0.07, C.dash, 0.82, 0, 1.080, 0.955));
  parts.push(box(0.58, 0.014, 0.09, C.dashTop, 1, 0, 1.258, 0.950));

  // Everything on the panel's FACE is authored in the panel's own local frame (x right, y up, z out
  // of the screen) and then pushed through the panel's matrix, so a canvas anchor and the geometry
  // that sits on it can never drift apart.
  const PM = panelMatrix();
  const onFace: THREE.BufferGeometry[] = [];
  // the AutoMeter tach's chrome bezel ring, seated on the canvas layout (see src/xr.ts drawPanel)
  const ring = new THREE.TorusGeometry(0.0439, 0.0042, 6, 20);
  tint(ring, C.chrome);
  ring.translate(TACH_LOCAL_X, TACH_LOCAL_Y, 0.005);
  onFace.push(ring);
  // the screen's own bezel: a thin frame round the left two-thirds of the panel
  const sw = SCREEN_LOCAL_W * 0.5, sh = SCREEN_LOCAL_H * 0.5;
  onFace.push(box(SCREEN_LOCAL_W, 0.008, 0.006, C.steel, 0.8, SCREEN_LOCAL_X, SCREEN_LOCAL_Y + sh, 0.004));
  onFace.push(box(SCREEN_LOCAL_W, 0.008, 0.006, C.steel, 0.8, SCREEN_LOCAL_X, SCREEN_LOCAL_Y - sh, 0.004));
  onFace.push(box(0.008, SCREEN_LOCAL_H, 0.006, C.steel, 0.8, SCREEN_LOCAL_X - sw, SCREEN_LOCAL_Y, 0.004));
  onFace.push(box(0.008, SCREEN_LOCAL_H, 0.006, C.steel, 0.8, SCREEN_LOCAL_X + sw, SCREEN_LOCAL_Y, 0.004));
  for (const g of onFace) { g.applyMatrix4(PM); parts.push(g); }
}

/** Canvas-layout anchors, in the panel's local frame. MUST match the layout in src/xr.ts
 *  drawPanel(): a 1024x256 canvas mapped to a 0.42 x 0.105 m quad, with the tach dial's centre at
 *  canvas (800, 140) and the digital screen's rect at canvas x 12..588, y 50..250. */
const TACH_LOCAL_X = +0.1242;
const TACH_LOCAL_Y = -0.0049;
const SCREEN_LOCAL_X = -0.0870;
const SCREEN_LOCAL_Y = -0.0090;
const SCREEN_LOCAL_W = 0.2363;
const SCREEN_LOCAL_H = 0.0820;

/** The switch console on the driver's right: red master cut-off + five rockers. */
function buildConsole(parts: THREE.BufferGeometry[]): void {
  const cx = -0.32, cy = 1.10, cz = 0.92, rx = 0.22, ry = 0.50;
  // the fabricated sheet-metal box, slanted and yawed toward the driver
  parts.push(box(0.17, 0.24, 0.11, C.dash, 1, cx, cy, cz, rx, ry, 0));
  // a bracket back to the dash so it is not floating
  parts.push(box(0.05, 0.05, 0.16, C.steel, 0.55, cx - 0.02, cy - 0.02, cz - 0.10, 0, ry, 0));
  // the face frame
  parts.push(box(0.155, 0.215, 0.008, C.panel, 1, cx + 0.001, cy + 0.002, cz + 0.056, rx, ry, 0));

  // ---- the red master cut-off: a rotary switch with a red lever, at the top of the plate ----
  const topY = cy + 0.078;
  parts.push(cyl(0.024, 0.026, 0.020, 12, C.redDark, 1, cx + 0.001, topY, cz + 0.062, rx + Math.PI / 2, ry, 0));
  parts.push(box(0.014, 0.052, 0.022, C.red, 1, cx + 0.001, topY, cz + 0.076, rx + 0.55, ry, 0));
  parts.push(box(0.030, 0.010, 0.010, C.white, 0.9, cx + 0.045, topY, cz + 0.062, rx, ry, 0));  // the ON/OFF mark

  // ---- the rocker bank: STARTER / IGNITION-FUEL / LIGHTS / ACCU / COOLING ----
  for (let i = 0; i < 5; i++) {
    const yy = cy + 0.040 - i * 0.038;
    parts.push(box(0.034, 0.024, 0.010, C.rubber, 1, cx + 0.001, yy, cz + 0.062, rx, ry, 0));       // base
    parts.push(box(0.026, 0.017, 0.012, i === 0 ? C.red : C.white, 1, cx + 0.001, yy, cz + 0.068, rx + 0.22, ry, 0)); // rocker
  }
}

/** The two junction boxes under the dash: bat-handle toggles and the blue button. */
function buildJunctionBoxes(parts: THREE.BufferGeometry[]): void {
  const xs = [0.075, -0.075];
  for (let i = 0; i < 2; i++) {
    const x = xs[i], y = 1.012, z = 0.905;
    parts.push(box(0.055, 0.070, 0.050, C.dash, 1.1, x, y, z, PANEL_TILT * 0.5, 0, 0));
    // the bat handle: a tall silver toggle
    parts.push(tube(x, y + 0.010, z + 0.022, x, y + 0.052, z + 0.038, 0.0045, 6, C.chrome));
    parts.push(sphere(0.0075, 6, 4, C.chrome, x, y + 0.055, z + 0.039));
  }
  // the round blue push button on the right-hand box
  parts.push(cyl(0.010, 0.010, 0.010, 10, C.blue, 1, -0.075, 0.990, 0.932, Math.PI / 2 + PANEL_TILT * 0.5, 0, 0));
}

/** The fire-system pull: a red T-handle on a cable, on the dash pod's right-hand end (MTRA 40:
 *  the driver must be able to fire the system with his eyes closed, belted in). */
function buildFirePull(parts: THREE.BufferGeometry[]): void {
  // on the lower dash plate's face, to the driver's right of centre: a T-handle on a stem
  // pointing back at the driver, with its cable dropping into the dash
  const x = -0.215, y = 1.175, z = 0.921;
  parts.push(box(0.040, 0.040, 0.014, C.dash, 1.3, x, y, z + 0.004));        // the collar it sits in
  parts.push(tube(x, y, z, x, y, z - 0.030, 0.005, 6, C.steel));            // the stem
  parts.push(box(0.062, 0.012, 0.014, C.red, 1, x, y, z - 0.036));          // the T handle
  parts.push(tube(x, y - 0.004, z + 0.010, x + 0.02, y - 0.07, z + 0.04, 0.0035, 5, C.steel, 0.8)); // cable
}

/** The 2.5 lb handheld extinguisher, low on the driver's right, inside reach (MTRA 28.B). */
function buildExtinguisher(parts: THREE.BufferGeometry[]): void {
  const x = -0.34, y = 0.82, z = 0.62;
  parts.push(cyl(0.036, 0.036, 0.24, 12, C.red, 1, x, y, z));            // the bottle
  parts.push(cyl(0.030, 0.036, 0.022, 12, C.red, 0.9, x, y + 0.131, z)); // the shoulder
  parts.push(cyl(0.014, 0.014, 0.045, 8, C.steel, 1, x, y + 0.166, z));  // the valve body
  parts.push(box(0.058, 0.010, 0.014, C.rubber, 1, x, y + 0.186, z + 0.012)); // the squeeze lever
  parts.push(cyl(0.011, 0.011, 0.012, 8, C.white, 1, x + 0.020, y + 0.164, z, 0, 0, Math.PI / 2)); // gauge
  // the clamp bracket onto the frame
  parts.push(box(0.086, 0.020, 0.030, C.aluDark, 1, x, y + 0.055, z - 0.012));
  parts.push(box(0.086, 0.020, 0.030, C.aluDark, 1, x, y - 0.055, z - 0.012));
  parts.push(tube(x - 0.048, y - 0.07, z - 0.03, x - 0.052, y + 0.07, z - 0.03, 0.006, 6, C.steel, 0.8));
}

/** The footwell: aluminium diamond-plate floor and the firewall behind the dash (MTRA 42). */
function buildFootwell(parts: THREE.BufferGeometry[]): void {
  parts.push(box(0.56, 0.018, 0.42, C.alu, 0.85, 0, 0.725, 0.86));        // the floor plate
  parts.push(box(0.58, 0.34, 0.020, C.aluDark, 0.75, 0, 0.925, 1.005));   // the firewall
  // two of the raised tread lozenges, so the plate reads as diamond plate rather than a slab
  for (let i = 0; i < 6; i++) {
    parts.push(box(0.060, 0.006, 0.014, C.alu, 1.15, -0.22 + (i % 3) * 0.22, 0.735, 0.74 + Math.floor(i / 3) * 0.24, 0, Math.PI / 4, 0));
  }
}

/** The harness over the blockout's own straps: two shoulders, two laps, the cam lock (MTRA 44). */
function buildHarness(parts: THREE.BufferGeometry[]): void {
  for (const s of [1, -1]) {
    // shoulder straps: down and forward from the harness bar over the shoulders
    parts.push(box(0.05, 0.020, 0.30, C.rubber, 1.35, s * 0.095, 1.155, 0.455, 0.75, 0, 0));
    // lap belts: in from the hips to the cam lock
    parts.push(box(0.20, 0.020, 0.05, C.rubber, 1.35, s * 0.135, 1.005, 0.555, 0, s * -0.45, 0));
  }
  // the cam lock
  parts.push(box(0.095, 0.055, 0.030, C.steel, 1.1, 0, 1.000, 0.578));
}

/** The wiring loom from the dash to the console (the photos are full of exposed colour cables). */
function buildLoom(parts: THREE.BufferGeometry[]): void {
  const hexes = [C.wire1, C.wire2, C.wire3];
  for (let i = 0; i < 3; i++) {
    const o = (i - 1) * 0.011;
    parts.push(tube(-0.235, 1.075 + o, 0.905, -0.285, 1.045 + o, 0.885, 0.0045, 5, hexes[i], 0.9));
    parts.push(tube(-0.10, 1.028 + o * 0.5, 0.912, -0.055, 1.010 + o * 0.5, 0.925, 0.0035, 5, hexes[(i + 1) % 3], 0.9));
  }
}

/** The static bases the moving controls sit in. */
function buildControlBases(parts: THREE.BufferGeometry[]): void {
  // gear lever gate plate + boot ring, low on the driver's right
  parts.push(box(0.13, 0.012, 0.16, C.steel, 0.7, -0.30, 0.782, 0.655));
  parts.push(cyl(0.040, 0.048, 0.030, 10, C.rubber, 1.2, -0.30, 0.792, 0.640));
  // the rear-steer handle's pivot block
  parts.push(box(0.070, 0.045, 0.070, C.steel, 0.7, -0.255, 0.858, 0.840));
  parts.push(cyl(0.014, 0.014, 0.086, 8, C.chrome, 1, -0.255, 0.862, 0.840, 0, 0, Math.PI / 2));
  // the line-lock lever's pivot
  parts.push(box(0.060, 0.040, 0.060, C.steel, 0.7, 0.12, 0.778, 0.560));
  // the steering column's lower half (the blockout draws the upper half; this ties them together)
  parts.push(tube(0, 1.09, 0.775, 0, 0.99, 0.83, 0.021, 8, C.steel, 0.85));
}

// ------------------------------------------------------------------------------------------------
// THE MOVING PARTS
// ------------------------------------------------------------------------------------------------

/** The steering wheel + the two gloved fists on it — ONE rigid mesh, turns about its own axis. */
function buildWheel(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // the rim
  const rim = new THREE.TorusGeometry(RIM_R, RIM_T, 12, 32);
  tint(rim, C.rubber);
  parts.push(rim);
  // NO CENTRE DISC. The hub below already encloses the blockout's hub (r 0.05 x 40 mm), so a disc
  // here bought nothing but occlusion: at 0.40 m from the eye a 55 mm disc covers 16 deg of the
  // view, straight over the instrument panel. The three spokes' inner ends sit on the hub instead.
  // three spokes at 90 / 210 / 330 — the blockout's own spoke angles, 42 mm wide so they cover the
  // blockout's 28 mm spokes at rest, and 30 mm thick over its 12 mm
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + Math.PI / 2;
    const sp = box(0.042, 0.118, 0.030, C.rubber, 1.25, 0, 0.113, 0, 0, 0, a);
    parts.push(sp);
  }
  // the hub and the quick-release boss behind it (MTRA 54: SFI 42.1 disconnect)
  parts.push(cyl(0.058, 0.052, 0.062, 12, C.steel, 1, 0, 0, -0.010, Math.PI / 2, 0, 0));
  parts.push(cyl(0.032, 0.032, 0.026, 10, C.chrome, 1, 0, 0, 0.030, Math.PI / 2, 0, 0));

  // ---- the gloves. Nine and three, so they frame the cluster instead of covering it.
  // Wheel local, before the second hand is turned around: +X out along the rim, +Y toward the
  // top of the wheel, -Z toward the driver. Each glove is a palm, a thumb lying across the
  // INSIDE of the tube, and four separate fingers curled over the near face. `sy` pre-flips Y on
  // the second hand so the rotateZ(π) that carries it to nine-o'clock does not point its thumb
  // at the floor — both thumbs stay toward the top of the wheel, short of the cluster.
  for (const s of [1, -1]) {
    const sy = s;
    const hand: THREE.BufferGeometry[] = [];
    // palm on the near side of the rim; the thin axis is the depth so it reads as a hand, not a ball
    hand.push(ellipsoid(0.022, 0.050, 0.014, 12, 8, C.glove, RIM_R + 0.006, -0.006 * sy, -0.020, 1));
    hand.push(ellipsoid(0.016, 0.014, 0.011, 8, 6, C.gloveBack, RIM_R + 0.004, -0.034 * sy, -0.024, 0.96));
    const fingers: Array<[number, number, number]> = [
      [0.040, 0.0070, 0.15],
      [0.012, 0.0076, 0.28],
      [-0.016, 0.0072, 0.05],
      [-0.042, 0.0062, -0.15],
    ];
    for (const [y, rad, curl] of fingers) {
      for (const g of gloveFinger(y * sy, rad, curl)) hand.push(g);
    }
    // thumb across the inside of the rim, pad toward the hub, tip up the tube — short of the cluster
    const t0 = new THREE.Vector3(RIM_R - 0.004, 0.008 * sy, -0.012);
    const t1 = new THREE.Vector3(RIM_R - 0.024, 0.030 * sy, -0.024);
    const t2 = new THREE.Vector3(RIM_R - 0.038, 0.050 * sy, -0.016);
    const thumb = new THREE.TubeGeometry(new THREE.CatmullRomCurve3([t0, t1, t2]), 5, 0.012, 6, false);
    tint(thumb, C.glove, 1);
    hand.push(thumb);
    hand.push(sphere(0.014, 7, 5, C.glove, t2.x, t2.y, t2.z, 0.92));
    // a short cuff, not a forearm stick
    hand.push(tube(RIM_R - 0.002, -0.012 * sy, -0.044, RIM_R + 0.004, -0.020 * sy, -0.078, 0.017, 7, C.cuff, 1));
    hand.push(sphere(0.015, 6, 4, C.cuff, RIM_R + 0.004, -0.020 * sy, -0.078, 0.9));
    if (s < 0) for (const h of hand) h.rotateZ(Math.PI);
    for (const h of hand) parts.push(h);
  }
  return merge(parts);
}

/** The dog-legged gear lever: two segments and a ball knob, pivoting about the gate's X axis. */
function buildShifter(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(tube(0, 0, 0, 0, 0.105, 0, 0.011, 8, C.chrome, 0.95));          // the lower leg
  parts.push(tube(0, 0.105, 0, 0.004, 0.245, -0.055, 0.011, 8, C.chrome, 0.95)); // the dog-leg
  parts.push(sphere(0.029, 10, 8, C.rubber, 0.004, 0.262, -0.060));          // the knob
  parts.push(cyl(0.019, 0.019, 0.014, 10, C.steel, 1, 0.004, 0.240, -0.054)); // collar under the knob
  // the reverse-lockout ring under the knob (Powerglide lever, see the reference)
  parts.push(cyl(0.030, 0.030, 0.008, 10, C.steel, 0.8, 0.003, 0.214, -0.048));
  return merge(parts);
}

/** The upright rear-steer handle: a post, a grip, and the left-right toggle on top. */
function buildRearHandle(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(tube(0, 0, 0, 0, 0.150, 0, 0.014, 8, C.steel, 0.95));           // the upright
  parts.push(box(0.052, 0.100, 0.040, C.rubber, 1, 0, 0.185, 0));            // the grip
  parts.push(box(0.070, 0.014, 0.030, C.steel, 0.9, 0, 0.240, 0));           // the toggle plate on top
  parts.push(tube(0, 0.246, 0, 0.030, 0.256, 0.006, 0.006, 6, C.chrome));    // the toggle lever itself
  parts.push(sphere(0.008, 6, 4, C.chrome, 0.032, 0.257, 0.007));
  return merge(parts);
}

/** The line-lock lever (ASSUMED — see docs/VR-CAB-REFERENCE.md §9). */
function buildHandbrake(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(tube(0, 0, 0, 0, 0.150, 0.030, 0.010, 8, C.steel, 0.95));
  parts.push(box(0.040, 0.085, 0.034, C.rubber, 1, 0, 0.175, 0.036));
  parts.push(cyl(0.014, 0.014, 0.010, 8, C.red, 1, 0, 0.225, 0.040));        // the red release button
  return merge(parts);
}

// ------------------------------------------------------------------------------------------------
// THE CAB
// ------------------------------------------------------------------------------------------------
export interface CabStats {
  /** Triangles in the whole cab, both eyes counted once (the same geometry is drawn in each eye). */
  tris: number;
  /** Meshes (draw calls per eye). */
  meshes: number;
  /** Per-part triangle counts. */
  perMesh: Record<string, number>;
}

export class VrCab {
  /** Everything above the leaning group: parented to the VR rig in body space. */
  readonly body = new THREE.Group();
  /** The group that carries the G-lean and the impact rattle (pivots about the eye). */
  private readonly lean = new THREE.Group();
  readonly wheel: THREE.Mesh;
  readonly shifter: THREE.Mesh;
  readonly rear: THREE.Mesh;
  readonly handbrake: THREE.Mesh;
  readonly staticMesh: THREE.Mesh;
  /** The instrument panel quad — src/xr.ts owns its material's map. */
  readonly panel: THREE.Mesh;
  readonly stats: CabStats;

  private readonly mat: THREE.MeshLambertMaterial;
  private readonly matPanel: THREE.MeshBasicMaterial;

  // ---- live control state (no allocation: plain numbers on the instance) ----
  private steerNow = 0;        // rad, the wheel's own rotation
  private gearNow = 1;         // the gear the shifter is drawn in
  private shiftT = 1;          // 0..1 animation of the lever between gears
  private shiftFrom = 1;
  private rearNow = 0;         // rad
  private hbNow = 0;           // rad
  private leanNow = 0;         // rad
  private shakeAmp = 0;        // metres, decays
  private shakeT = 0;          // s, the rattle's own clock
  private readonly eyeP = new THREE.Vector3();

  constructor(panelTexture: THREE.Texture | null) {
    this.mat = new THREE.MeshLambertMaterial({
      vertexColors: true, emissive: new THREE.Color(0x1b1e22),
    });
    this.matPanel = new THREE.MeshBasicMaterial({
      map: panelTexture, toneMapped: false, fog: false,
    });

    // ---- static shell ----
    const parts: THREE.BufferGeometry[] = [];
    buildDash(parts);
    buildConsole(parts);
    buildJunctionBoxes(parts);
    buildFirePull(parts);
    buildExtinguisher(parts);
    buildFootwell(parts);
    buildHarness(parts);
    buildLoom(parts);
    buildControlBases(parts);
    const staticGeo = merge(parts);

    this.staticMesh = new THREE.Mesh(staticGeo, this.mat);
    this.staticMesh.name = 'cabStatic';

    // ---- the instrument panel ----
    this.panel = new THREE.Mesh(new THREE.PlaneGeometry(CAB_PANEL_W, CAB_PANEL_H), this.matPanel);
    this.panel.name = 'cabPanel';
    this.panel.position.set(PANEL_POS.x, PANEL_POS.y, PANEL_POS.z);
    this.panel.rotation.set(PANEL_TILT, Math.PI, 0, 'XYZ');
    this.panel.castShadow = false;
    this.panel.receiveShadow = false;

    // ---- the moving parts ----
    this.wheel = new THREE.Mesh(buildWheel(), this.mat);
    this.wheel.name = 'cabWheel';
    this.wheel.position.set(0, CAB_WHEEL_Y, CAB_WHEEL_Z);
    this.wheel.rotation.set(CAB_WHEEL_TILT, 0, 0);

    this.shifter = new THREE.Mesh(buildShifter(), this.mat);
    this.shifter.name = 'cabShifter';
    this.shifter.position.set(-0.30, 0.80, 0.640);

    this.rear = new THREE.Mesh(buildRearHandle(), this.mat);
    this.rear.name = 'cabRear';
    this.rear.position.set(-0.255, 0.862, 0.840);

    this.handbrake = new THREE.Mesh(buildHandbrake(), this.mat);
    this.handbrake.name = 'cabHandbrake';
    this.handbrake.position.set(0.12, 0.780, 0.560);

    for (const m of [this.staticMesh, this.panel, this.wheel, this.shifter, this.rear, this.handbrake]) {
      m.castShadow = false;
      m.receiveShadow = false;
      m.matrixAutoUpdate = m === this.wheel || m === this.shifter || m === this.rear
        || m === this.handbrake || m === this.panel;
      this.lean.add(m);
    }
    this.lean.matrixAutoUpdate = false;       // written per frame by update() (see the header)
    this.body.add(this.lean);

    const perMesh: Record<string, number> = {};
    let tris = 0;
    for (const m of [this.staticMesh, this.panel, this.wheel, this.shifter, this.rear, this.handbrake]) {
      const g = m.geometry as THREE.BufferGeometry;
      const idx = g.getIndex();
      const n = idx ? idx.count / 3 : g.attributes.position.count / 3;
      perMesh[m.name] = n;
      tris += n;
    }
    this.stats = { tris, meshes: 6, perMesh };
  }

  /** The panel's material (src/xr.ts sets/clears its map with `?vrdash=0`). */
  get panelMaterial(): THREE.MeshBasicMaterial { return this.matPanel; }
  /** The panel's texture slot. */
  setPanelTexture(tex: THREE.Texture | null): void {
    this.matPanel.map = tex;
    this.matPanel.needsUpdate = true;
  }
  setPanelVisible(on: boolean): void { this.panel.visible = on === true; }

  /**
   * Put the cab in the truck's body space under the VR rig: the rig's origin is the EYE, so the
   * cab carries the 180 deg nose flip and the negative eye offset. `eyeY`/`eyeZ` are the eye in body
   * space (they change when the seated-height trim does).
   */
  placeBody(eyeY: number, eyeZ: number): void {
    this.body.position.set(0, -eyeY, eyeZ);
    this.body.rotation.set(0, Math.PI, 0);
    this.eyeP.set(0, eyeY, eyeZ);
    this.body.updateMatrix();
  }

  /** Which hand is on the wheel (which is what the steer angle already is). */
  /**
   * Per-frame update. All numbers in, no allocation out.
   *
   *   steer       -1..1 the truck's own front-axle command (truck.lastInput.right)
   *   gear        the gear the box is in (telemetry.gear) — drives the lever
   *   rearSteer   -1..1 the rear-axle command (inputs.lastRearSteerOut)
   *   handbrake   0..1
   *   lean        radians of cab pitch (the harness G-lean; 0 = off)
   *   shake       metres of rattle (from an impact; decays here)
   *   dt          seconds
   */
  update(dt: number, steer: number, gear: number, rearSteer: number, handbrake: number,
    lean: number, shake: number): void {
    const d = dt > 0.05 ? 0.05 : dt;
    // ---- the wheel: a real 0.35 m wheel is about 1.4 turns lock to lock, i.e. +-2.2 rad ----
    const target = (steer > 1 ? 1 : steer < -1 ? -1 : steer) * 2.2;
    this.steerNow += (target - this.steerNow) * Math.min(1, d * 14);
    this.wheel.rotation.z = this.steerNow;

    // ---- the gear lever: R / N / 1 / 2 are four gate positions along the throw ----
    const g = Math.round(gear);
    if (g !== this.gearNow) {
      this.shiftFrom = this.gearNow;
      this.gearNow = g;
      this.shiftT = 0;
    }
    if (this.shiftT < 1) this.shiftT = Math.min(1, this.shiftT + d * 9);
    const a0 = gateAngle(this.shiftFrom), a1 = gateAngle(this.gearNow);
    const t = this.shiftT < 1 ? this.shiftT * this.shiftT * (3 - 2 * this.shiftT) : 1;
    this.shifter.rotation.x = a0 + (a1 - a0) * t;

    // ---- the rear-steer handle: the toggle goes the way the rear axle is commanded ----
    const rt = (rearSteer > 1 ? 1 : rearSteer < -1 ? -1 : rearSteer) * 0.24;
    this.rearNow += (rt - this.rearNow) * Math.min(1, d * 12);
    this.rear.rotation.z = -this.rearNow;

    // ---- the line-lock lever ----
    const hbv = handbrake > 1 ? 1 : handbrake < 0 ? 0 : handbrake;
    this.hbNow += (hbv - this.hbNow) * Math.min(1, d * 12);
    this.handbrake.rotation.x = -this.hbNow * 0.42;

    // ---- the leaning group: the harness G-lean + the impact rattle, pivoting about the EYE so the
    //      horizon never moves (see the header of src/xrComfort.ts) ----
    this.leanNow += (lean - this.leanNow) * Math.min(1, d * 6);
    if (shake > this.shakeAmp) this.shakeAmp = shake;
    this.shakeAmp *= Math.max(0, 1 - d * 6.5);         // the flat camera's own 7/s decay
    if (this.shakeAmp < 0.0005) this.shakeAmp = 0;
    this.shakeT += d;
    if (this.leanNow === 0 && this.shakeAmp === 0) {
      // nothing to do: the identity matrix is all this frame needs
      if (this.lean.position.x !== 0 || this.lean.position.y !== 0 || this.lean.position.z !== 0
        || this.lean.quaternion.w !== 1) {
        this.lean.position.set(0, 0, 0);
        this.lean.quaternion.identity();
        this.lean.updateMatrix();
      }
      return;
    }
    // the rattle: two out-of-phase sines, tiny (<= 4 mm + 1.2 deg) — a cockpit that thumps, not a
    // camera that jolts
    const s = this.shakeAmp;
    const ry = Math.sin(this.shakeT * 46.0) * 0.020 * s;
    const rp = Math.sin(this.shakeT * 61.0 + 1.1) * 0.012 * s;
    const rz = Math.sin(this.shakeT * 53.0 + 2.3) * 0.010 * s;
    _e.set(this.leanNow + rp, ry, rz, 'XYZ');
    _q.setFromEuler(_e);
    // rotate about the eye: M = T(p) R T(-p)
    _v0.copy(this.eyeP).applyQuaternion(_q);
    this.lean.quaternion.copy(_q);
    this.lean.position.copy(this.eyeP).sub(_v0);
    this.lean.updateMatrix();
  }

  /** Where the wheel's rim top is, for the probe that checks the seating position (body space). */
  wheelPose(): Record<string, number> {
    return {
      steerRad: Math.round(this.steerNow * 1000) / 1000,
      wheelZ: Math.round(this.wheel.rotation.z * 1000) / 1000,
      gear: this.gearNow, shifterX: Math.round(this.shifter.rotation.x * 1000) / 1000,
      rearRad: Math.round(this.rear.rotation.z * 1000) / 1000,
      handbrakeX: Math.round(this.handbrake.rotation.x * 1000) / 1000,
      leanRad: Math.round(this.leanNow * 1000) / 1000,
      shakeAmp: Math.round(this.shakeAmp * 10000) / 10000,
    };
  }

  dispose(): void {
    this.staticMesh.geometry.dispose();
    this.wheel.geometry.dispose();
    this.shifter.geometry.dispose();
    this.rear.geometry.dispose();
    this.handbrake.geometry.dispose();
    this.panel.geometry.dispose();
    this.mat.dispose();
    this.matPanel.dispose();
  }
}

/** The four gate positions' lever angles (rad about the pivot's X axis). */
function gateAngle(g: number): number {
  if (g <= -1) return -0.30;      // R: hauled back
  if (g === 0) return -0.12;      // N
  if (g === 2) return 0.18;       // 2nd: pushed forward
  return 0.02;                    // 1st
}
