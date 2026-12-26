# WebXR research: first-person VR in the driver's seat

This pass **implements** WebXR `immersive-vr` support (it is not research-only): the code is
`src/xr.ts` (the cockpit), the wiring in `src/main.ts`, one extra input source in `src/inputs.ts`,
a VR preset applied through `src/quality.ts`, a menu tile in `index.html` and a row in
`src/pauseUi.ts`. Every number below is tagged:

* **[PUB]** — published with a named source (URL in §9).
* **[DER]** — derived here from published numbers; the arithmetic is shown.
* **[EST]** — estimate with stated assumptions.
* **[MEASURED]** — measured on this machine, this build, with the harness in §6.
* **[UNVERIFIED]** — cited somewhere but not independently confirmed.

Code references are read-only (`src/main.ts`, HEAD `cc62519`). The constants this document is
written against are the seated eye **`CAM_EYE_Y = 1.63` / `CAM_EYE_Z = 0.80`**, the landing-shake
ceiling **`CAM_SHAKE_MAX = 0.16`** and the onboard lens **`CAM_FOV_ONBOARD = 80`**.

---

## 0. Summary table

| what | the answer | how solid |
|---|---|---|
| what the player asked for | "go first person and look around and it be really realistic" | — |
| what was built | a seated stereo rig on the driver's eye at **1:1 metres**; the headset's own 6DoF head pose is the look-around; the truck's rigid body carries the camera | §4 |
| entry | **VR COCKPIT** tile in the menu (only when the browser says it can), the **X** key, and a row in the pause sheet | §4.8 |
| which headsets work today | Meta Quest Browser (2/3/3S/Pro), PICO Browser, Chrome on Android XR, **Safari on Apple Vision Pro** (`immersive-vr` only), Chrome/Edge on a PC with a PC-VR runtime (SteamVR / Meta Horizon Link), Wolvic | [PUB] |
| which do **not** | **every iOS/iPadOS browser** (Safari, Chrome, Firefox — there is no WebXR Device API on iOS), desktop Safari (off by default), Firefox (support removed) | [PUB] |
| HTTPS | **required**: `navigator.xr` does not even exist outside a secure context | [PUB] |
| frame budget | 72 Hz = **13.9 ms**/frame, 90 Hz = **11.1 ms**, 120 Hz = **8.3 ms** — for **two eyes** | [PUB] |
| flat desktop frame here | 194-196 draw calls, **1.09-1.10 M** triangles, **2.0-2.8 ms** `render()` | [MEASURED] |
| VR frame here (both eyes, VR tier) | 276-406 draw calls, **1.52-1.81 M** triangles, **2.8-3.6 ms** `render()` | [MEASURED] |
| what the flat path paid for all of this | **0 draw calls, 0 triangles, 0 ms**: `scene.children` unchanged (86), the rig and the dash are not in the scene graph outside a session | [MEASURED] |
| what is lost in VR | **bloom** (nothing glows), **SMAA** (the XR layer's own MSAA replaces it, and only on the phone-class context), the DOM HUD (replaced by a 4 Hz diegetic dash strip: speed / gear / clock) | §4.4, §5 |
| **the game's screens in the headset** | **every one that matters**: the race RESULT/BRACKET card, the netplay LOBBY (host / join / code / mode / START / NEXT / REMATCH / LEAVE), the VENUE PICKER, the PAUSE + VR-COMFORT sheet and the MAIN MENU — world-space panels you click with a controller ray, **1.30 × 0.81 m at 1.60 m**, 26 px type = **1.05 deg**, repainted only on a state change (**0.15 paints/s idle**), **+4 draw calls / +28 triangles / +0.115 ms** per stereo frame | §10 |
| comfort | no artificial camera shake (**`CAM_SHAKE_MAX` is cut to zero**), no forced rotation, no player locomotion, seated only | §3 |
| recentre | reference space **`local`** (not `local-floor`) + a yaw re-zero on the left thumbstick click | §4.3 |
| IPD / scale | untouched: the world stays 1:1 in metres, the IPD comes from the headset's own view matrices (mock: 63 mm) | §4.2 |

The one-line answer: **you sit where the driver sits, your own neck does the looking, the truck is
the vehicle — and the flat game (the phone, the whole reason this build is careful) pays nothing
for it.**

---

## 1. What actually runs WebXR `immersive-vr` today

### 1.1 The ones that work

| device / browser | `immersive-vr` | notes | how solid |
|---|---|---|---|
| **Meta Quest Browser** (Quest 2 / 3 / 3S / Pro) | yes | the reference implementation: VR, passthrough AR, hands, planes, anchors, layers | [PUB] caniuse + platform trackers |
| **PICO Browser** (Pico 4 / 4 Ultra) | yes | Chromium-based, hand input, WebXR + Pico's mixed-reality API | [PUB] |
| **Chrome on Android XR** (Galaxy XR and friends) | yes | hands are the default input | [PUB] |
| **Safari on Apple Vision Pro** (visionOS) | yes, **`immersive-vr` only** | no `immersive-ar`; input is gaze + pinch, and **`inputSources` is empty until you pinch** | [PUB] WebKit blog |
| **Chrome / Edge on Windows (or Linux/macOS) with a PC headset** | yes | needs an active **OpenXR runtime** — SteamVR, or the Meta Horizon Link app; Chrome has shipped WebXR since 79 | [PUB] caniuse |
| Wolvic (several standalone headsets) | yes | Firefox-lineage browser that kept WebXR | [PUB] |
| Valve Steam Frame | beta | Chromium 157+ in the SteamOS beta channel | [PUB], secondary |

The practical consequence for this game: **a Quest 3 running the built-in Quest Browser is the
target**, because that is the only headset with a browser and a pair of tracked controllers that a
player already owns. PICO and Android XR behave the same way (Chromium + the `xr-standard`
gamepad mapping this pass reads, §4.6).

### 1.2 The ones that do not

* **iOS and iPadOS — every browser.** There is no WebXR Device API on iOS: caniuse lists "Safari on
  iOS" as **not supported** in every release through 27.x, and Chrome/Firefox on iOS are WebKit
  shells, so they inherit the gap. [PUB] This is the single most important line in this document,
  because the game is a phone game: an iPhone player must keep getting *exactly* the game they have
  and must never see a VR button.
* **Safari on macOS** — WebXR is present but **disabled by default**. [PUB] caniuse
* **Firefox** — the WebXR implementation was **removed**; it is not available on desktop or Android.
  [PUB] caniuse ("Disabled by default" through 165)
* **Desktop Chrome with no headset attached** — `navigator.xr` exists (localhost and HTTPS are
  secure contexts) but `isSessionSupported('immersive-vr')` resolves **false**. [MEASURED] on this
  machine: `isSessionSupported` answered `false`, and that is exactly the case the gate in §4.8
  handles.
* **Apple Vision Pro — you can look around, but you cannot drive with your hands.** `immersive-vr`
  runs, but visionOS provides input as a `transient-pointer` that only appears *while* you pinch,
  and there are no controller gamepads at all. [PUB] WebKit blog. So the game's controller path
  (§4.6) finds no `gamepad` and falls back to the keyboard / a Bluetooth pad — see §5.

### 1.3 HTTPS is not optional

`navigator.xr` is a **secure-context-only** API: MDN marks both `isSessionSupported()` and
`requestSession()` "available only in secure contexts (HTTPS)". [PUB] The game ships as a GitHub
Pages PWA, which is HTTPS already; `http://localhost:8777` is treated as a secure context by
Chromium, which is why the dev server can be used for the verification in §6.

Two more gates a deployer should know about:

* `requestSession()` needs **transient activation** (a click). The W3C algorithm rejects the promise
  otherwise, so the entry is a button and never a timer or a keypress handled somewhere else.
  [PUB] spec §requestSession. The **X** shortcut still calls `enter()` from inside a real key event,
  which is a user gesture too.
* an **iframe** needs `allow="xr-spatial-tracking"`; without it `isSessionSupported()` rejects with
  a `SecurityError`. [PUB] MDN. The game has no iframes.

---

## 2. The frame budget of a standalone headset

### 2.1 The numbers that bite

| refresh | ms per frame | source |
|---|---|---|
| 72 Hz | **13.9 ms** | [PUB] Meta "Missed frames and frame recovery" |
| 90 Hz | **11.1 ms** | [PUB] |
| 120 Hz | **8.3 ms** | [PUB] |

That budget is for **both eyes, the shadow pass if any, the physics, the HUD, the audio, the
compositor's own work** and everything else. A standalone Quest 3 runs a mobile Adreno GPU off a
battery; the desktop frame this game ships at the `high` preset is not a candidate.

**Pixels.** Meta publishes the render-scale table: Quest 3 has a 2064×2208 panel per eye, its
**render scale 1.0 is 1680×1760 per eye**, and **render scale 0.8 gives 1344×1408 per eye**. [PUB]
Arithmetic:

* Quest 3 at render scale 0.8: 1344 × 1408 = 1.89 Mpx **per eye** → **3.78 Mpx per frame** [DER]
* the flat window this harness measures at: 764 × 429 = **0.33 Mpx** [MEASURED]
* → **VR renders ~11.5× the pixels of the flat window, 72 times a second** (272 Mpx/s) [DER]

### 2.2 What the game costs on the flat path today

Measured with the harness in §6.2 (`__MJ.render()` × 20-30 with `gl.finish()`; desktop `high`
preset, 764×429, dpr 1, bloom+SMAA on, 4096² shadow map):

| frame | draw calls | triangles | `render()` ms |
|---|---|---|---|
| menu orbit | 326 | 1.72 M | 3.1 [MEASURED, before this pass] |
| chase, on the truck | **196** | **1.10 M** | 2.70 [MEASURED, before] |
| onboard, driver's eye | 197 | 1.07 M | 2.63 [MEASURED, before] |
| chase, on the truck | 194 | 1.09 M | 2.46-2.85 [MEASURED, after] |
| onboard, driver's eye | 195 | 1.06 M | 2.05-2.21 [MEASURED, after] |

(The two "after" rows are this build; the ±2 calls / ±1 % triangles spread is the truck sitting a
few centimetres differently after the same 180 physics steps, not a code difference — the scene
graph has the same 86 children and the VR rig is not one of them.)

Docs/PERF-pass9.md records the phone proxy at **490 draw calls / 2.0 M triangles of which the
shadow depth pass is 241 calls / 694 k triangles**. Doubling the *colour* pass for stereo out of
that is what has to be avoided — so the shadow pass and the crowd are the first things the VR tier
gives up.

### 2.3 The VR tier (what is turned off, and why)

Entering VR applies a **preset override** through `src/quality.ts`'s own `setPresetOverride()` —
the manager's supported probe hook — so the player's GRAPHICS setting is never modified and
leaving VR restores exactly the preset they had:

| lever | flat `high` | VR | why |
|---|---|---|---|
| composer (bloom + OutputPass + SMAA) | on | **off** | ~20 fullscreen passes per eye per frame; and the composer renders to one target it cannot point at the XR swapchain (§4.4) |
| shadow map | 4096², every frame | **off** | the single biggest item in a flat frame (241 of 490 draws, 694 k of 2.0 M triangles on the proxy) |
| crowd instances | 1.0 (12 k spectators) | **0.15** | 56-triangle instanced spectators are the biggest vertex load in the scene |
| dust pool | 1.0 | **0.30** | 1,400 point sprites, and there are now two eyes drawing them |
| detail budget (`detailLod`) | 0 | **2** | the `Low` rung: tiny hardware, chassis cage, the 94 k-triangle lug set, wreck micro-parts |
| prop / wreck cull | never | **40 m** | a wreck 40 m out is a few pixels; each one is 8-10 draw calls |
| terrain mesh LOD | every vertex | every other | a quarter of the dirt triangles |
| sim step rate | 120 Hz | **60 Hz** | a 1/60 s step covers the same sim time as two 1/120 s steps **for the same cost** (docs/PERF-pass7.md), so the physics bill per frame halves |
| dynamic resolution | on | **off** | the XR layer owns the resolution; the page scaler must not fight it |

Two XR-only levers, both set **before** `requestSession` (three reads them once, in `setSession`):

* **`renderer.xr.setFramebufferScaleFactor(0.8)`** — `?vrfs=0.5..1.0` overrides it. Meta's WebXR
  performance guide names exactly this lever and calls 0.8-0.9 "a substantial reduction in
  fragments … at the cost of losing some visual sharpness". [PUB]
* **`renderer.xr.setFoveation(1.0)`** — maximum **fixed foveated rendering**: the runtime shades the
  periphery of each eye buffer at a lower rate. three writes it to `XRProjectionLayer.fixedFoveation`
  or to the Quest runtime's `XRWebGLLayer.fixedFoveation`, whichever exists. [PUB] Meta's docs
  describe FFR as "nearly imperceptible" in the periphery for a large GPU saving.

### 2.4 What a Quest 3 should actually get

[EST], from the numbers above:

* **Geometry**: 276-406 draw calls and 1.5-1.8 M triangles per frame (both eyes) measured here; the
  same scene on a Quest renders at 1344×1408/eye instead of the 1152×1267/eye the mock asked for
  (+30 % pixels). A Quest 3 has no shadow pass in this tier, no post, a 15 % crowd and the Low
  detail rung.
* **CPU submission**: the desktop harness spends 2.8-3.6 ms of *CPU* in `render()` for those calls
  on a 2060 SUPER; an XR2 Gen 2 submits the same call list more slowly per call. This is the part
  most likely to bind, and the reason the tier cuts draw calls (crowd, prop cull, shadow pass)
  rather than pixels.
* **Verdict**: playable at **72 Hz** is the realistic expectation; 90 Hz is possible with
  `?vrfs=0.6`. If it misses, the levers in order of value are `?vrfs`, then more `propCull`, then
  `crowdFraction` — all three are one-line changes in `VR_PRESET` (`src/xr.ts`).
* **Do not** expect 120 Hz. Three's own docs and Meta's both say to request the higher rates only
  if the content can hold them. [PUB]

---

## 3. Comfort: the seated-cockpit rules

> **UPDATED (VR-OVER pass).** Two things in this section have moved on, and they are measured in
> **docs/VR-CAB-REFERENCE.md** §11 and §13:
> * the VR eye is no longer the flat camera's 1.63 / 0.80. That position is not a driving position
>   against the truck's own cockpit (0.46 m in front of the seat back, the wheel hub 0.04 m behind
>   the eye plane, the roll-cage roof BELOW the eye line). The cockpit eye is **0 / 1.45 / 0.42** —
>   `CAB_EYE_Y` / `CAB_EYE_Z` in `src/xrCab.ts`, applied by `src/xr.ts` and self-cancelling if
>   main.ts passes them. The flat camera keeps its own numbers.
> * there is now an **optional vignette** (rollovers only), an **optional helmet visor overlay**, a
>   **harness G-lean** (the CAB pitches up to 3 deg; the eye never moves), a **cab rattle** on impacts
>   and a **seated-height trim** — all individually switchable and persisted in `mj-vr-comfort-v1`.
> The rule itself is unchanged and is now a measurement: the eye still gets **zero** artificial
> camera shake at any comfort setting.


A monster truck cockpit is the easiest possible VR content: the player is **sitting**, the vehicle
does the moving, and the view never needs to be steered. This pass keeps five rules:

1. **Seated, no player locomotion.** No thumbstick teleport, no smooth locomotion. The player's own
   body is the seat; the truck is the only thing that translates.
2. **No artificial camera shake.** The flat chase camera's landing kick is `CAM_SHAKE_MAX = 0.16` m
   of random position jitter plus a roll jitter, decaying at `CAM_SHAKE_DECAY = 7`/s. That is
   Nausea Source #1 in a headset, so **VR applies none of it** — the rig copies the truck's pose and
   nothing else. What the player still gets is the honest one: the truck's real suspension jolt,
   which moves the camera because the truck moved, and the impact is still audible
   (`audio.impact()` is untouched).
3. **No forced camera rotation.** Nothing yaws, pitches, rolls or auto-centres the view. Every degree
   of rotation you see came from your neck or from the truck's rigid body. (The flat onboard camera's
   `-0.06` rad down-tilt at the windscreen is **not** applied in VR either — that is a fixed
   artificial pitch.)
4. **One camera, and it is the driver's.** `camMode` is ignored while presenting: the chase camera
   is a third-person rig with no meaning here. The player's flat choice is untouched and comes back
   when they leave.
5. **The reset is in the player's hands.** `src/rolloverAssist.ts` writes a real body pose (physics,
   not camera, so it is left alone), but the auto-RESET that can end a rollover is a teleport — a
   comfort event. VR maps it to **right B**, so the player triggers it when they want it.

What is *not* done, and why: no vignette/tunnelling, no snap-turn (there is nothing to turn — the
head does it), no height/scale fudging, no "comfort mode" with a reduced FOV.

---

## 4. What was built

### 4.1 Files and entry points

| file | what it does here |
|---|---|
| `src/xr.ts` **(new)** | the whole cockpit: gating, the rig, the session, the controllers, the dash strip, the VR preset, the probes (`VrMode`, `mountVrEntries`, `VR_PRESET`) |
| `src/xrUi.ts` **(new, VR wave 2)** | the WORLD-SPACE UI: one quad in the cabin frame, the five screens, the pointer ray, the hover and the click — the bracket, the netplay lobby (+ its keypad), the venue picker, the pause/comfort sheet and the main menu (§10) |
| `src/main.ts` | one `if (vr && vr.active)` in `render()`, the camera-update call site, `sanitizeCamera()`, the HUD tick and `syncViewport()`; the `VrMode` construction, the XR frame loop, the button wiring, `__MJ.vr*` |
| `src/inputs.ts` | `inputs.xr` (five numbers, written once per XR frame) + `emitAction()`, and the "which pad is driving?" rule in `sample()` |
| `index.html` | the `#vrBtn` tile (hidden by default) + the CSS that keeps TUNING's full-width row |
| `src/pauseUi.ts` | the `VR cockpit` row and the **VR COMFORT** section, shown only when `supported()`; VR wave 2 adds the **`VR instrument panel`** row (the toggle right A used to be) and forwards the `vr` hook that `mountPauseUi()` used to drop (without it the comfort rows were built but never painted — a column of empty boxes) |
| `src/quality.ts` | **unchanged** — the VR tier rides its existing `setPresetOverride()` hook |
| `src/simBudget.ts` | one clamp fix, see §4.9 |
| `docs/WEBXR-RESEARCH.md` | this file |

### 4.2 The rig — where the stereo camera lives

```
scene
  └─ xrRig          position = truck.root.position + truck.quaternion * (0, 1.63, 0.80)
     │              quaternion = truck.root.quaternion * Ry(180°)
     ├─ xrYaw       the RECENTRE offset: Ry(-headYaw)
     │   └─ camera  three writes this camera's LOCAL pose from the headset every frame
     └─ xrDash      0.6 x 0.15 m diegetic panel (§4.7)
```

That hierarchy is the whole trick, and it is three-specific: `WebXRManager.updateCamera()` makes
the XR camera a child of whatever the user camera's **parent** is
(`cameraXR.matrixWorld = parent.matrixWorld * cameraXR.matrix`), so parenting the flat camera to a
group is what turns "the head pose relative to the reference space" into "the head pose inside the
truck". The camera is re-parented on enter and un-parented on exit; while flat its parent is `null`
and `updateCamera()` owns its world transform exactly as before.

* **The eye is `CAM_EYE_Y = 1.63` / `CAM_EYE_Z = 0.80`** — the same numbers the onboard camera uses,
  deliberately reused: they are the deepest eye position that the cab's own bodywork allows without
  the cowl and roll bar cutting the frame in half (the tuning is documented at the constants).
* **The yaw flip** is `Ry(180°)`, the same flip `updateCamera()`'s onboard branch applies, because
  the camera looks down its own **-Z** while the truck's nose is **+Z**. [MEASURED] with a straight
  head the camera's world forward dots the truck's forward at **1.0000**.
* **Scale is 1:1 and stays 1:1.** The world is authored in metres (the truck is ~5 m, tyre radius
  0.8382 m, roof ~3.6 m). The rig's origin is the eye and the head pose is added at scale 1, so a
  1.7 m person in a 3.5 m-high cab gets a 3.5 m-high view. **No world scale factor.** Nothing here
  touches the IPD either: it comes from the two view matrices the runtime hands over.
  [MEASURED] the mock's 63 mm IPD showed up as **0.063 m** between the two eye cameras.
* **Non-finite guard**: `updateRig()` keeps the last good rig pose if the truck's transform is not
  finite (the same invariant `sanitizeCamera()` enforces for the flat camera, which is skipped in VR).

### 4.3 Reference space and recentre

**`local`, not `local-floor`** (three's default is `local-floor`):

| | origin | the eye ends up |
|---|---|---|
| **`local`** (used) | where your head was when the space was created | **on `CAM_EYE_Y/Z`**; the head's translations are *leaning in the seat* |
| `local-floor` | the real floor | ~1.2 m up if seated, ~1.7 m if standing — the eye height follows the player's real height and a standing player pokes through the roll cage |

`local` is the baseline reference space for immersive sessions, so it is always there. The pass
still requests `local-floor` as an **optional feature** and falls back to it (with the rig dropped by
`SEATED_HEAD_M = 1.20` m) if a runtime refuses `local` — one retry, then the pass gives up cleanly.

**Recentre.** The XR runtime's own recentring (long-press the Oculus button / SteamVR's reset seated
position) re-zeros the reference space, and this pass *also* re-zeros its own yaw offset, because a
player who starts a session looking over their left shoulder would otherwise drive looking sideways
for the rest of the run:

* `VrMode.recentre()` reads the head's yaw back out of the camera's **local** quaternion (which
  three just wrote — the local pose *is* the raw head pose in the reference space, so there is no
  feedback loop) and sets `xrYaw.rotation.y = -yaw`.
* It runs **automatically on the first rendered XR frame** after entering, and on **left thumbstick
  click** at any time.
* [MEASURED] with the head yawed 35° left, `recentre()` moved the yaw offset 0 → **-0.61 rad** and
  the camera's world forward snapped back to **0.995** of the truck's forward.

### 4.4 Rendering: the XR camera, the composer bypassed, what is lost

* `renderer.xr.enabled = true` at construction. In `WebGLRenderer.render()` that is a flag test, so
  the flat path takes exactly the branch it took before.
* While presenting, `render()` in `src/main.ts` calls **`renderer.render(scene, camera)`** and the
  composer is not touched. three swaps in the WebXRManager's own `ArrayCamera` (one
  `PerspectiveCamera` per view, each carrying the headset's **projection matrix** and viewport) and
  draws the scene once per eye into the layer's viewport. Per-eye views are the WebXR default
  layout: one framebuffer, left eye on the left, right eye on the right. [PUB] MDN.
* **Lost: bloom.** Nothing glows — no stadium-light halos, no bloom on the fireworks or the
  livery rim. (The fireworks still draw.)
* **Lost: SMAA.** The XR layer gets `antialias: attributes.antialias` from the **context**, which
  this game creates with MSAA only on the phone-class presets — so a Quest (Android UA → phone
  class) gets the layer's own 4× MSAA in place of SMAA's three passes, and a desktop gets neither.
  [MEASURED] on this desktop the context reports `antialias: false`, so its XR layer init carries
  `antialias: false`.
* **Not lost: the tone map and the sRGB encode.** three applies `renderer.toneMapping` and the
  render target's colourSpace to the XR render target
  (`currentRenderTarget.isXRRenderTarget === true` in `WebGLPrograms`), which is exactly what the
  phone presets get from their no-post path. So the VR image is the flat no-post image, in stereo,
  without the glow.
* **Bonus, not a bug:** fixed foveation only applies when rendering straight into the eye buffer;
  an intermediate target (post) cancels it. Bypassing the composer is what makes `setFoveation()`
  worth anything. [PUB]

### 4.5 The frame loop

The flat loop stays `requestAnimationFrame(frame)` — untouched. While a session is live, `frame()`
returns on its first line (`vrLoop`) without re-arming, and three drives the frames instead:

```
renderer.xr.setAnimationLoop(cb)      // WebXRManager's loop, NOT renderer.setAnimationLoop()
```

* `renderer.xr.setAnimationLoop(cb)` only stores the callback on the WebXRManager; its loop's rAF
  context is the **XRSession** (`WebGLAnimation.setContext(session)` in `setSession`), so `cb(time,
  xrFrame)` fires once per **headset** frame with the `XRFrame` in hand. It is installed once at
  boot and costs one stored function reference while flat.
* **`renderer.setAnimationLoop(cb)` would be wrong**: it also arms the renderer's internal *window*
  rAF loop and the sim would tick twice per vsync. [MEASURED] the two loops together produce 2
  frames per vsync.
* The callback does `vr.readFrame(frame)` (controllers) then the **same `stepFrame()`** the flat
  loop runs — one frame body, so the HUD tick, the quality ladder, the audio, the netplay and the
  assists behave identically in VR.
* Leaving VR re-arms `requestAnimationFrame(frame)` with a **fresh wall clock** (`lastNow`), so the
  seconds spent in the headset can never come back as a catch-up burst of physics steps.

### 4.6 Input: the controller mapping

Read once per XR frame from `session.inputSources` (fixed scratch arrays, no allocation) and written
into **`inputs.xr`** — the same `Inputs` object the keyboard, the touch pad and the gamepad fill —
so every assist, the gearbox, the reverse lock and the 4WS logic are untouched.

| input (`xr-standard` mapping) | what it does |
|---|---|
| **LEFT thumbstick X** | front-axle steer |
| **RIGHT thumbstick X** | rear-axle steer (the pad's right stick → `Inputs.rearSteer`) |
| **RIGHT trigger** (button 0) | throttle |
| **LEFT trigger** (button 0) | brake, then **reverse** — the game's own lock-up-and-throw-into-reverse sequence, exactly like `S` |
| **either GRIP** (button 1) | handbrake |
| **LEFT thumbstick click** (button 3) | **recentre** |
| **LEFT Y/B** (button 5) | cycle the steer mode (FWD / 4WS / CRAB) |
| **RIGHT B/Y** (button 5) | **RESET the truck** |
| **RIGHT A/X** (button 4) | **OPEN / CLOSE THE WORLD-SPACE UI PANEL** (the bracket, the lobby, the venue picker, the pause + VR-comfort sheet, the menu — §10). It was the instrument-panel toggle; that switch is now the pause sheet's **VR INSTRUMENT PANEL** row (and `?vrdash=0` / `__MJ.vr.setDashVisible()`) |

* **One controller only** (the other asleep, or a single-controller runtime): its trigger is the
  throttle, its stick steers the front axle, its grip is the handbrake, its stick click recentres.
* **No controller at all** (hand tracking, or visionOS's transient pointer): `inputs.xr.active`
  goes false and the keyboard / a Bluetooth pad drive, unchanged.
* **A connected gamepad still works in VR.** `src/inputs.ts` prefers the gamepad while it is
  *producing input* (the existing `padActive()` rule: connected AND it moved in the last 10 s), and
  the VR controllers take over the moment it goes quiet — so a wheel or pad on the desk keeps
  driving a session.
* [MEASURED] through the real `Inputs.sample()` path: right trigger → `forward 1` → **21 mph**;
  left stick 1.0 → `right 1`; right stick −1.0 → `rearSteer -1`; grip → `brake 1 / handbrake 1`;
  left trigger → `forward -1` → **gear -1** (reverse engaged); left B → the `steerMode` action
  (`4WS` on the HUD); right B → the `reset` action; one controller at 0.8/0.5 → `forward 0.8,
  right 0.43`; controllers dropped → `xr.active false`, keyboard `forward 1`.

### 4.7 The in-headset dash strip

> **SUPERSEDED (VR-OVER pass).** The 0.6 x 0.15 m strip at 4 Hz described below has been replaced by a
> real in-cab instrument panel — a 0.42 x 0.105 m quad on the dash carrying a 1024 x 256 CanvasTexture
> at 10 Hz with an analogue tachometer (red zone from the 7,600 rpm limiter), digital speed, gear,
> run clock, steer mode, the rear-axle readout and the race banner. See **docs/VR-CAB-REFERENCE.md**
> §7 and §11. The rest of this section (why the HUD is invisible in a headset, and `?vrdash=0`)
> still holds.


The speed / gear / clock HUD is DOM (`#hud` in `index.html`) and **a headset cannot show it**, so
those three numbers — the driver's only feedback — go to one cheap diegetic panel instead:

* a **0.6 × 0.15 m** plane parented to `xrYaw` (so it lives in the CAB, not on the player's face),
  42 cm below the eye and 85 cm ahead, like an instrument cluster behind the wheel;
* one **512×128 2D canvas** redrawn at **4 Hz** (`42 MPH · GEAR 2 · 1:23`), `MeshBasicMaterial`
  with `toneMapped: false` so it stays readable under ACES;
* cost: **one draw call per eye** and one small texture upload 4x/s — and nothing at all while flat,
  because the mesh is not in the scene graph;
* `?vrdash=0` (or right **A**) turns it off. [MEASURED] after a session: the canvas shows 12,732
  lit pixels, its texture version had incremented 17 times.

Everything else the flat HUD draws — judge score, chassis dots, damage map, countdown, banners — is
**blind in VR** (§5). The game's *screens* are a different matter: since VR wave 2 the bracket, the
netplay lobby, the venue picker, the pause + comfort sheet and the main menu are **world-space
panels** (§10).

### 4.8 Gating: never a dead button

* `mountVrEntries()` paints **nothing** until `navigator.xr.isSessionSupported('immersive-vr')`
  resolves true. The `#vrBtn` tile is `hidden` + `display:none` in CSS, the pause-sheet row is
  hidden on every `refresh()`, and the **X** key is inert (one console line).
* `requestSession()` is only ever called from the click handler (transient activation, §1.3).
* `__MJ.vrRefresh()` re-runs the probe — a headset attached after boot, and the verification script's
  way of testing the positive gate.
* [MEASURED] desktop, no headset: `supported: false`, tile `hidden`, `display: none`,
  class `mjTile mj-vr-off`, no pause row in the DOM, `vrEnter()` refused with
  `"immersive-vr not supported"`. With the mock present: tile visible, `display: flex`.

### 4.9 Leaving VR — what is restored

`session.end()` (or the headset's own Quit) fires `'end'`, and `VrMode.onEnded()` restores:

| what | after the session [MEASURED] |
|---|---|
| the camera | parent `none` — the flat camera again, `camMode` still `chase` (whatever it was) |
| the rig | detached from the scene (`getObjectByName('xrRig')` → null) |
| the composer | back on: `usePost: true` |
| the quality preset | the player's own (`high`), `shadows: true` / 4096², `crowd 1`, `detailLod 0`, `propCull 0` |
| the sun/rate | **`stepHz: 120`**, `fixedDt 0.00833` — see the note below |
| the canvas | back to the flat size (764×429) — three restores it on `'end'` |
| the inputs | `inputs.xr.active: false` |
| the HUD | `display: block`, untouched |
| the run | `phase: running`, the truck exactly where it was, the clock where it was |
| the loop | flat frames resume (`__MJ.frame` 36 → 54 on the next forced frame) |

**The one fix this needed outside the VR files:** `src/simBudget.ts`'s `setMaxHz()` clamped the new
rate against *the current* `maxHz`, so the rate could only ever go **down** — once the VR tier had
set 60 Hz, `maxHz` stayed 60 and leaving VR left the desktop preset stepping the sim at 60 Hz
forever. [MEASURED] `setPresetOverride({stepHz:60})` → `setPresetOverride(null)` left
`simBudget.state().maxHz 60` while `quality.stepHz` read 120. The clamp now uses the config
ceiling, and `onSession(false)` re-arms the preset's rate and resets the governor (it may have
legitimately throttled during 72 Hz frames). Side effect, worth knowing: switching GRAPHICS from
**Low** to **High** in the pause sheet now really returns the sim to 120 Hz too.

---

## 5. What it cannot do (known limits)

> **UPDATED (VR WAVE 2 — the world-space UI, §10).** Limits **1, 2, 6 and 7** below are no longer
> true, and the sentences that stated them are kept only so the change is legible:
> * **the UI is no longer blind.** The race RESULT/BRACKET card, the netplay LOBBY (host, join with a
>   code, the room code, mode, START / NEXT ROUND / REMATCH / LEAVE, the peer-waiting state), the
>   VENUE PICKER, the PAUSE + VR-COMFORT sheet and the MAIN MENU are **world-space panels** you read
>   and click with a controller ray (§10). A **race bracket can be played start to finish in the
>   headset** (measured: quarterfinal → semifinal → final → champion card → back to the menu, all by
>   clicking the panel), and a **two-headset match is playable** — the lobby renders the code, and a
>   guest can type it on a 32-key on-screen pad.
> * **you can pause in the headset** (hub → PAUSE), change every VR comfort switch from the sheet
>   itself, and switch the instrument panel off (its own toggle moved into the sheet).
> * **you are not dropped into practice**: right A → MAIN MENU reaches the real menu, and the menu's
>   pills, START and the game's own entry points are all on the panel.
> * still flat-only: the **career season card**, the **garage** (the truck picker) and the **tuning
>   panel** — three screens that are a 3D preview and 40 sliders, not a list of buttons. Their *runs*
>   are visible in VR; their *cards* are on the monitor, and the panel says so on its footer rather
>   than offering a button that leads into an invisible screen.

1. **The HUD is still DOM** — speed / gear / clock survive on the in-cab instrument panel; the judge
   score, the chassis articulation, the damage map and the countdown do **not** (they are numbers and
   a truck diagram, not a screen you click). The *screens* are in the headset now; the *instrument
   readouts* are still the cab's own.
2. **A screen takes up to ~180 ms to appear on the panel.** The panel polls its state at **10 Hz**
   and repaints at most once per 80 ms, so a screen change is on the panel within two frames of the
   poll — not the same frame the DOM would redraw in. It is a menu: it reads as a fast fade, not a lag.
3. **No bloom.** The single visual downgrade (§4.4).
4. **No MR / passthrough.** `immersive-vr` only; the session is opaque.
5. **No hand tracking, and no driving on Apple Vision Pro without a pad.** visionOS has no
   controller gamepads (`transient-pointer`, empty `inputSources` until you pinch [PUB]), so the
   controller path finds nothing and the truck needs a keyboard or a Bluetooth pad. On such a runtime
   the panel's pointer falls back to the **head gaze** ray and a `selectstart` click (the fallback is
   implemented and switchable; it has not been tried on a Vision Pro — none here).
6. **Career, garage and tuning stay on the monitor** (see the note above): their cards are not
   world-space panels yet.
7. **Not every state of the netplay lobby is exercised on real hardware, only on the mock.** Host,
   join-and-type-a-code, the choice / hosting / joining screens, mode select and the mid-match card
   are measured end to end; a real two-headset pairing still needs two headsets.
8. **The VR frame rate cannot be verified on this machine.** No headset is attached; everything in
   §2.4 is an estimate from measured desktop numbers plus Meta's published budgets.
9. **`local-floor` is a fallback, not a mode.** If a runtime refuses `local`, the rig compensates
   with a fixed 1.20 m seated height, so a standing player would sit high.

---

## 6. Verification without a headset: the mock XR device

### 6.1 What the mock is

`scratch/mj/vr/mock_xr.js` — injected into the page by the verification script and **only** by the
verification script. It is not imported by any source file, it is not in the build, and there is no
code path in the game that can reach it. It stands in for exactly what `WebXRManager` touches:

* `navigator.xr.isSessionSupported` / `requestSession`;
* an `XRSession`: `inputSources`, `requestReferenceSpace`, `updateRenderState`, `renderState`,
  `addEventListener`, `end()`, and **its own `requestAnimationFrame` queue — pumped by hand**, which
  is what makes the test deterministic in a headless browser where `window.requestAnimationFrame`
  does not tick at all;
* an `XRWebGLLayer` whose **`framebuffer` is `null`** — the default framebuffer, i.e. the canvas's
  drawing buffer, so the stereo render is readable with `gl.readPixels()` and visible to a
  screenshot. It honours `framebufferScaleFactor`, like a real runtime;
* an `XRFrame.getViewerPose()` that builds **two views with real per-eye projection + view
  matrices** from a head pose (yaw / pitch / roll / x / y / z) and a 63 mm IPD, plus `getPose()` →
  null (which `WebXRController.update()` handles).

Two things have to be arranged for it, and both are worth knowing for anyone hand-rolling a mock:

* **`window.XRWebGLBinding` must be undefined before the page boots**, or three takes its
  `XRWebGLProjectionLayer` path, which needs real binding textures. The harness does it with
  `Page.addScriptToEvaluateOnNewDocument`.
* **`gl.makeXRCompatible()` must be stubbed** — the real one rejects with an `InvalidStateError`
  against a mock session (measured), and three calls it whenever the context has no `xrCompatible`
  attribute.

### 6.2 What it proved

| claim | the evidence [MEASURED] |
|---|---|
| the gate is honest with no headset | `supported: false`, tile `hidden`/`display:none`/`mj-vr-off`, no pause row, X inert, `enter()` → `"immersive-vr not supported"` |
| the gate opens for a headset | with the mock: `supported: true`, tile `display: flex` at the menu |
| entering is a click, and the session starts | a real `click_at_xy` on the tile → `presenting: true`, `refSpaces: ['local']`, `updateRenderState(['baseLayer'])`, `fixedFoveation: 1` |
| the layer honours the scale factor | `framebufferWidth 2304` × `framebufferHeight 1267` = **2 × 1152 × 1267** for `?vrfs=0.8` of a 1440×1584 mock panel |
| **two eyes, different views** | `eyes: 2`, eye X separation **0.063 m**; left-half vs right-half pixel hashes differ in every frame tested; the column luminance signatures differ from column 4 onward (parallax) |
| **the head's look-around moves the view** | head yaw +35°, pitch −6°, roll 3°, lean 6 / 8 / −15 cm → the image hash changes, and the view rotates to the other side of the stadium (screenshots `xr_stereo_forward.png` / `xr_stereo_right.png`) |
| **the seated position is on the truck** | rig position vs `truck.position + q·(0, 1.63, 0.80)`: **0.0006 m**; camera world vs rig: the 0.032 m left-eye offset; camera world forward · truck forward = **1.0000** |
| the rig rides the truck | the truck settles / drives and the rig's world position tracks it (4.375 → 4.541 m in y as the suspension settled) |
| recentre re-zeroes the head | yaw 0 → **−0.61 rad**, then the camera's forward · truck forward = **0.995** |
| the controllers drive the *real* game | see the list at the end of §4.6 (21 mph on the trigger, gear −1 on the left trigger, 4WS + reset on the face buttons) |
| the keyboard still works in VR | `inputs.xr.active false` → `w` gives `drive.forward 1` |
| the dash renders | `xrDash` in the rig, 512×128 canvas, 12,732 lit pixels, texture version 17 after ~4 s |
| **leaving restores the flat game** | the table in §4.9, read out of the live objects |
| **the world-space UI (VR wave 2)** | a whole race bracket played by clicking the panel, the netplay lobby hosted and joined through the on-screen keypad, the venue picker reloading the page, the comfort switches changed from the sheet itself, the panel following a recentre (33.8 deg → 2.9 deg) and `scene.children` 34 → 35 → 34 across enter/leave — all of it in **§10.6**, numbers in **§10.5** |

Screenshots: the mock renders the stereo pair into the canvas, so `capture_screenshot()` during a
session shows the **side-by-side stereo image** (with the DOM HUD drawn across it — which is exactly
why the HUD is a limit). `scratch/mj/vr/xr_stereo_forward.png` and `xr_stereo_right.png`.

Note for anyone re-running it: `gl.readPixels()` on the canvas only returns the stereo image **in
the same task as the render** (the drawing buffer is not preserved). Pump a frame and read in one
`js()` call; a screenshot in between returns zeros. Timers are also throttled to ~1 Hz in a hidden
tab, so pumps use `ms = 0` and the real frame interval comes from the gaps between calls.

---

## 7. Testing on real hardware

### Quest 2 / 3 / 3S / Pro (the target)

1. **Get it on HTTPS.** The PWA ships from GitHub Pages, so cut a build and let Pages publish it
   (`npm run build`, then the repo's Pages workflow). The URL must be `https://…` — WebXR does not
   exist over plain HTTP.
2. In the headset, open the **Meta Quest Browser** and type the Pages URL (or install the PWA and
   launch it from the Apps library).
3. Wait for the boot (~9 s on a desktop; longer on a headset the first time — the track textures
   and wrecks are cached after the first visit).
4. The menu now has a **VR COCKPIT** tile (blue icon, `X` on a keyboard). Tap it. The browser may
   ask to allow an immersive session the first time — allow it.
5. You are sitting in the driver's seat of an **untimed practice run**: look around, lean, drive.
   The monitor keeps mirroring the same run (side-by-side stereo).
6. Controllers: **right trigger** throttle, **left trigger** brake → reverse, **left stick** steer,
   **right stick** rear axle, **grip** handbrake, **left stick click** recentre, **left Y** steer
   mode, **right B** reset the truck, **right A** the world-space UI panel (§10: the bracket, the
   netplay lobby, the venue picker, the pause + comfort sheet, the menu — a pointer ray comes out of
   the right controller and the trigger clicks).
   (A Bluetooth gamepad paired to the headset takes over while you use it.)
7. Leave with the headset's own menu button → Quit / Exit VR. The session ends, the flat game is
   exactly where you left it — same run, same clock, chase camera, full HUD, bloom back on.
8. What to check: the frame rate (the runtime's own counter, or `__MJ.vrStatus().frameMs` in a
   remote-inspected console), that the seat is where you expect it, that the truck's jolt moves you
   but never shakes you, and that the dash strip is readable.
9. If it is slow: `?vrfs=0.6` (fewer pixels), then lower `crowdFraction` / raise `propCull` in
   `VR_PRESET`. If it is blurry rather than slow, `?vrfs=1.0`.

### PC VR (SteamVR / Index / Vive / Quest over Link)

1. Start the headset's **OpenXR runtime** first — SteamVR, or the Meta Horizon Link app for a Quest
   over Link/Air Link. Without an active runtime `isSessionSupported('immersive-vr')` is false and
   the tile stays hidden. [PUB]
2. Open the same HTTPS URL in **Chrome or Edge** on that PC (Chrome 79+ ships WebXR).
3. Click **VR COCKPIT** (the page must finish booting first). The session goes to the headset.
4. Same mapping (the `xr-standard` controller layout is what Index/Vive/Touch all report through
   WebXR's gamepad API).

### What cannot be tested without a headset

The headset's own resolution choices, its per-frame compositor cost, real 6DoF tracking latency, the
comfort verdict, and foveation's actual effect — none of which the mock can produce. Everything
else in this document is measured.

---

## 8. VR vs flat, in one table

| | flat, `high` preset | flat, phone preset (`balanced`, docs) | **VR tier** |
|---|---|---|---|
| canvas / swapchain | 764×429 | 390×844 dpr 2.5 | 2304×1267 (2 × 1152×1267) [MEASURED] |
| pixels per frame | 0.33 Mpx | ~2.0 Mpx | **2.9 Mpx** [MEASURED] (3.78 Mpx on a Quest 3 at scale 0.8) [DER] |
| draw calls | 194-196 | ~490 | **276-406** [MEASURED] |
| triangles | 1.09-1.10 M | ~2.0 M | **1.52-1.81 M** [MEASURED] |
| shadow pass | 4096², per frame | 1024², every 4th | **none** |
| post passes | 20-ish fullscreen | none | **none** |
| `render()` on this machine | 2.0-2.8 ms | ~14.5 ms | **2.8-3.6 ms** [MEASURED] |
| frame budget | 16.7 ms (60 Hz) | 16.7 ms | **13.9 ms (72 Hz) / 11.1 ms (90 Hz)** [PUB] |
| sim step | 120 Hz | 120 Hz | **60 Hz** |
| what the flat path pays for VR | — | — | **0** [MEASURED] |

---

## 9. Sources

Platform and API claims:

1. W3C, **WebXR Device API** (Candidate Recommendation) — `isSessionSupported`, `requestSession`
   and its transient-activation requirement, the reference-space types, the per-eye view and
   projection matrices. https://immersive-web.github.io/webxr/ · https://www.w3.org/TR/webxr/
2. MDN, **XRSystem.isSessionSupported()** — resolves false when the mode is unsupported; **secure
   context only**. https://developer.mozilla.org/en-US/docs/Web/API/XRSystem/isSessionSupported
3. MDN, **XRSystem.requestSession()** — the `immersive-vr` mode definition; `optionalFeatures`
   (used here for `local-floor`). https://developer.mozilla.org/en-US/docs/Web/API/XRSystem/requestSession
4. MDN, **WebXR Device API** — secure context; "Each of these two images is rendered into a single
   framebuffer, with the left eye's rendered image on the left and the right eye's viewpoint
   rendered into the right half". https://developer.mozilla.org/en-US/docs/Web/API/WebXR_Device_API
5. **caniuse, WebXR Device API** — Chrome/Edge 79+ partial, Safari (macOS) disabled by default,
   **Safari on iOS not supported**, Firefox disabled by default through 165.
   https://caniuse.com/webxr
6. WebKit blog, **Introducing Natural Input for WebXR in Apple Vision Pro** — WebXR in visionOS
   (flag-gated in Safari 17.4/visionOS 1.1 at the time of writing), `transient-pointer` input,
   `inputSources` empty until the user pinches.
   https://webkit.org/blog/15162/introducing-natural-input-for-webxr-in-apple-vision-pro/
7. Meta Horizon OS Developers, **WebXR performance optimization workflow** — 72 FPS = 13.7 ms,
   90 FPS = 11.1 ms; `setFramebufferScaleFactor` in three.js; fixed foveated rendering;
   "Setting the framebuffer resolution to 0.8 or 0.9 will result in a substantial reduction in
   fragments that need to be rendered, at the cost of losing some visual sharpness".
   https://developers.meta.com/vr/documentation/web/webxr-perf-workflow/
8. Meta Horizon OS Developers, **Missed frames and frame recovery** — 72/90/120 Hz refresh →
   13.9 / 11.1 / 8.3 ms per frame; enable FFR for GPU savings; "Only request higher refresh rates
   if your application can sustain them". https://developers.meta.com/vr/documentation/unity/os-missed-frames/
9. Meta Horizon OS Developers, **Render scale** — Quest 3 panel 2064×2208 per eye, render scale 1.0
   = 1680×1760 per eye, scale 0.8 = 1344×1408 per eye. https://developers.meta.com/vr/essentials/render-scale/
10. three.js r187 source, read for this pass: `src/renderers/webxr/WebXRManager.js`
    (`setSession`, `updateCamera`, `updateUserCamera`, `setFoveation`, `setFramebufferScaleFactor`,
    the `local-floor` default), `src/renderers/WebGLRenderer.js` (`setAnimationLoop`, the XR camera
    swap in `render()`), `src/renderers/webgl/WebGLPrograms.js` (`isXRRenderTarget` → tone mapping +
    output colour space), `src/renderers/webxr/WebXRController.js` (null `getPose` handling).

In-repo numbers quoted: `docs/PERF-pass7.md` (a 1/60 s step costs the same as a 1/120 s step, so
halving the rate halves the physics bill), `docs/PERF-pass9.md` (the iPhone proxy frame: 490 draw
calls / 2.0 M triangles, the shadow pass 241 calls / 694 k triangles), `src/main.ts`
(`CAM_EYE_Y/Z`, `CAM_SHAKE_MAX`, `CAM_FOV_ONBOARD`), `src/simBudget.ts` (the governor this pass
found the clamp bug in).

---

## 10. The world-space UI layer (VR wave 2): the game's screens, in the headset, clickable

Everything the flat game does lives in the DOM, and a headset cannot see the DOM. So before this
pass VR could only ever be an **untimed practice run**: no AI to race, no bracket to win, no second
headset to play against. This section is the layer that fixes that — `src/xrUi.ts`, one quad in the
world, five screens, and a controller ray.

### 10.1 The approach: NATIVE CANVAS PANELS, chosen by measurement

The two candidates were (a) rasterise the real DOM overlay into a canvas texture (SVG
`foreignObject` → `drawImage`) so the existing markup and CSS could be reused verbatim, and (b)
repaint each screen natively on a canvas in the cab panel's own style. **(a) was measured first and
it is dead twice over** [MEASURED, this browser, this build, `scratch/mj/vr-ui/dom_snap.js`]:

| candidate (a) | result |
|---|---|
| `foreignObject` through a **`blob:`** URL | **the canvas is TAINTED**: `getImageData()` throws `SecurityError` and `gl.texImage2D()` throws *"Tainted canvases may not be loaded"* → it can never be a WebGL texture. Even a two-shape SVG taints through a blob URL, so it is the blob and not the foreignObject |
| `foreignObject` through a **`data:`** URL | not tainted, WebGL upload works — but **the game's own stylesheet rasterises to nothing**: all 6 sheets inlined (86.6 KB of `cssText` → a **218 KB** data URL) draws the menu as **0 pixels above luminance 40/255, 4 distinct colours** (a blank rectangle). Inlining `getComputedStyle()` on the same subtree instead (114 elements, 81 KB, 8.2 ms of style reads) is blank too (5 colours). Only a **hand-filtered** CSS subset (21 KB, chosen by selector) renders at all — and it renders **broken**: white tiles where the gradients were, an invisible header, the last tile clipped (`scratch/mj/vr-ui/shots/dom_to_texture_AB.png`) |
| cost per snapshot (the working subset) | encode 0.1 + **decode 12.0** + draw 1.3 = **~13.4 ms** of raster, plus ~6.5 ms of clone + `XMLSerializer` and the CSS filtering → **≈ 20 ms of main-thread time**, i.e. 1.4 frames of a 13.9 ms headset budget, and it can never run inside an XR frame |
| what does not survive | `backdrop-filter: blur()` (the lobby, the bracket and the pause sheets all use it), CSS animations, `clamp()`/`vw` layout keyed to a 390 px phone viewport, and the 9-11 px type — which is **0.36 deg** at 1.6 m, unreadable |

So the promise of (a) — *reuse the real UI verbatim* — is not available under any variant: the
stylesheet has to be hand-edited either way, and once it is, it is no longer the real UI. The panels
are therefore **native 2D canvas**, in the cab panel's own visual language (dark rounded sheets, the
`#ffd400` accent, the same font stack), at type sizes chosen for the distance.

### 10.2 Geometry, and why the type is legible

```
canvas 1152 x 720 px   ·   quad 1.30 x 0.8125 m   ·   centre 1.60 m ahead of the eye, 0.13 m below
```

* **886 canvas px per metre.** A 26 px button label is a 29 mm glyph on the eye → **1.05 deg**; a
  46 px title is **1.78 deg**; a 24 px row is 0.97 deg. (1 deg is the usual minimum for comfortable
  reading in a headset. The flat UI's 9 px text would be 0.36 deg here — which is why nothing from
  the DOM's type scale was reused.)
* The panel subtends **44.2 deg x 28.5 deg** of the view, and its top edge is at **+9.9 deg**, so the
  horizon and the stadium lights stay visible above it.
* `xrUi` is parented to **`xrRig`** (the truck's own frame) at local `(0, -0.13, -1.60)`, tilted
  `-0.081 rad` so it faces the eye, with `depthTest: false` + `renderOrder 900` so no bodywork can
  ever cut through it. 1.60 m ahead of the eye is 2.0 m ahead of the seat, clear of the cockpit.
* **It follows the recentre** — and it does so for a reason worth recording: `recentre()` zeroes the
  head's yaw by turning **`xrYaw`**, so a panel parented to `xrYaw` turns *with* it. Measured with
  the head yawed 0.61 rad (35 deg): a panel under `xrYaw` stayed **33.8 deg off** the recentred view;
  on the rig it lands at **2.9 deg** (`dot 0.9987`, 1.545 m away), the residual being the head's own
  pitch and roll. The pointer ray is compensated for the same offset: the runtime's pose is in the
  REFERENCE SPACE (= `xrYaw`'s frame, because three writes `camera.matrix = parent⁻¹ * pose`), so the
  rig-frame ray is the pose ray turned by `-yaw` — eight flops, no matrix.

### 10.3 The pointer: a ray, a hover, a click

`frame.getPose(inputSource.targetRaySpace, referenceSpace)` once per XR frame, then **one plane
intersection and one hit test over the recorded button rects** — numbers only, no `Raycaster`, no
matrix inversion, no allocation. The hovered button is redrawn highlighted; the pointer hand's
trigger (or a runtime `selectstart`) clicks it. While the panel is open the pointer hand's
**throttle is suppressed** (`blocksThrottle`) so clicking cannot also floor the truck; steering,
brake and the other hand are untouched. [MEASURED] panel closed, right trigger 1.0 →
`controller.forward 1`; the same trigger with the panel open → **0**, `blocksThrottle: true`, and
normal again the moment it is released. A controller with no pose (hand tracking, visionOS's
transient pointer, and the mock — whose `getPose()` answers null) falls back to the **head gaze**
ray. `?vrui=0` switches the whole layer off.

### 10.4 The screens, and what every button calls

| screen | when it is shown | its buttons call |
|---|---|---|
| **bracket** | `#mjRaceBracket.on` — the game's own "the result card is up" | `#brNext` / `#brRematch` / `#brExit` **clicked through the DOM** (the exact listeners `src/raceHud.ts` installs: `race.nextRound()`, `race.startBracket({fresh:true})`, `race.exit()`), with the direct call as the belt when the button is not there |
| **net** | `__NET.view().open` and not driving — the same rule `src/netplayUi.ts` uses | `session.host()`, `session.join(code)`, `session.setMode(...)`, `session.startMatch()`, `session.nextRound()`, `session.rematch()`, `session.leave()`, and the lobby's own CLOSE (`netplay.close()` plus the leave a hunting host would do) |
| **netJoin** | the JOIN pad | a 32-key on-screen keypad over `src/netplay.ts`'s own `CODE_ALPHABET` (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`), 4 slots, DELETE, JOIN MATCH |
| **tracks** | the hub/menu's TRACKS row | `__MJ.tracks.venues()` for the list, `__MJ.tracks.selectVenue(key)` to switch (the picker's own call — it stores the choice and **reloads the page into that venue**) |
| **pause** | `__PAUSE.isOpen()` | every row is read **out of the DOM** (label, value) and tapped through **`__PAUSE.tap(id)`** — the same click a thumb makes — so RESUME, the VR-COMFORT rows (shake / vignette / lean / seat / haptics / hand steering / visor / instrument panel / recentre / reset), the graphics and gearbox pills and QUIT can never disagree with the flat sheet |
| **menu** | the DOM menu is up (`body.mj-menu-open`) | `#modeEvent` / `#modePractice` / `#modeRace` clicked, then START → `__MJ.startEvent(names, practice)` (or `__RACE.start()` on the RACE arm — the game's own entry points, used **instead of** `#startBtn` only because that button opens the truck picker, a monitor overlay); MULTIPLAYER → `net.open()`; TRACKS; SKILLS → `__MJ.startSkills()` |
| **hub** | right A in a run with nothing demanding the screen | PAUSE → `__MJ.pause.set(true)`, MAIN MENU → `__MJ.pause.quit()`, MULTIPLAYER / ROOM, TRACKS, SKILLS, INSTRUMENTS → `__MJ.vr.setDashVisible()`, RESUME → close |

Nothing reads a copy of any state: every screen builds its key from the live objects (`__RACE.bracket()`,
`__NET.view()`, `__MJ.pause.state()`, `__PAUSE.isOpen()`, the DOM's own menu pills and pause rows) and
repaints only when that key changes. **No dead buttons**: a pill that is `.off`/`aria-disabled` is
drawn disabled, and the three screens that are still monitor-only (career, garage, tuning) are named
on the footer rather than offered.

### 10.5 What it costs [MEASURED, the mock device, 2304x1267 stereo]

| metric | value |
|---|---|
| draw calls, panel closed → open | 102 → **106** (**+4** = 2 meshes x 2 eyes) |
| triangles, panel closed → open | 999,498 → 999,526 (**+28** = 2 + 12 per eye) |
| ms per stereo frame, closed → open | 1.145 → **1.260** (**+0.115 ms**) |
| the two meshes | `xrUiPanel` 2 tris, `xrUiRay` 12 tris — both `MeshBasicMaterial`, `depthTest:false` |
| texture | one **1152x720** `CanvasTexture`, sRGB, no mipmaps, uploaded **only on a repaint** |
| repaint rate, nothing changing | **1 paint in 6.87 s = 0.15/s** (the 10 Hz state poll; the paint is hard-limited to one per 80 ms) |
| repaint while the ray moves over 5 buttons | 5 paints for 5 hover changes, **0.4 ms** each |
| allocation, 300 XR frames, panel open + hovering | 491 B/frame retained (**no per-frame allocation** in the layer; the same window with the panel closed measured 512 B/frame) |
| **the flat path** | `?vrui=1` vs `?vrui=0` on the same canonical state: **118 / 118 draw calls, 572,408 / 572,408 triangles**, 2.06 vs 1.92 ms, `scene.children` 34 vs 34, one constructor paint on a canvas that is not in the scene |
| in the scene graph | flat: not there (`xrUi` is a child of `xrRig`, which is only added during a session) — `scene.children` **34 → 35 → 34** across enter/leave |
| console | **0 errors, 0 warnings** over the whole verification run (hooked `console.error`/`console.warn`, `window.onerror`, `unhandledrejection`) |

### 10.6 What the mock-XR verification proved [MEASURED]

Every click below went through the real path: a controller **target-ray pose** → ray/plane hit →
hover → trigger edge → the game's own function.

* **a whole race bracket in the headset.** RACE pill → the venue's racing build loads → START RACE →
  heat 1 (QUARTERFINALS, "NEXT: JCB Digatron IN THE SEMIFINALS", `roundIdx` 0) → **NEXT** →
  heat 2 (SEMIFINALS, `roundIdx` **1**, the semis resolved) → **NEXT** → the final → the champion card
  ("WINNER · BRACKET CHAMPION", champion Son-uva Digger, `done: true`) → **BACK TO MENU** → the race
  went `idle`, the menu came back. *(A double-call bug was found and fixed here: clicking the DOM
  button AND calling the API advanced the bracket two rounds — `roundIdx` 0 → 2. One of the two now,
  never both.)*
* **the netplay lobby.** MULTIPLAYER → the choice screen → **HOST A MATCH** → state `hosting`, code
  **9RBN** on the panel and the same `MJ-9RBN` in the DOM's own `#nCode` → CANCEL → **JOIN WITH A
  CODE** → typed the four characters on the keypad with the ray → JOIN → state `joining`, role
  `guest`, code 45Q7 → CLOSE → the lobby shut and the menu came back.
* **the venue picker.** 14 venues, 10 per page, the current one marked, PREV disabled on page 1 →
  clicked *Glendale WF* → **the page reloaded into `glendale-wf-freestyle`** and `mj-track-id` holds it.
* **the pause / VR-comfort sheet.** hub → PAUSE → the sheet opened and the panel switched to it →
  VR COMFORT tab → **VR rollover vignette ON → OFF** (`__MJ.vr.comfort.vignette` false, `mj-vr-comfort-v1`
  false, the flat sheet's own row reads "OFF"), haptics ON → OFF, **seated height 0 → +4 cm**,
  **instrument panel ON → OFF → ON** (`cab.panelVisible` followed), RECENTRE, RESET — and RESUME
  returned to the run with the panel closed.
* **the main menu.** hub → MAIN MENU → `phase: 'menu'`, `body.mj-menu-open`; on the racing layout the
  panel shows EVENT/PRACTICE disabled, RACE armed, START RACE enabled (the pill states come from the
  DOM, so a locked layout can never offer a mode it cannot run).
* **recentre.** See §10.2 — 33.8 deg → 2.9 deg, and the ray still hit the button afterwards.
* **leaving VR** — `scene.children` 35 → 34, `xrRig` and `xrUi` out of the graph, `ui.visible` false,
  camera parent `none`.

### 10.7 The replay contract (the sibling pass's handle, read at runtime only)

`src/xr.ts` reads `__MJ.replayInfo()` / `__MJ.replayTruck()` **at runtime, behind a `typeof` check —
there is no import and no compile-time dependency**. When it reports a replay in flight the rig rides
the **re-played** truck instead of the live one, so a replay is watched from the cab it happened in
(and the panel and the cab ride the rig with it). [MEASURED] with the handle present: `following: true`,
the rig at the replay truck's eye **within 2.7 mm** of `replayTruck() + q*(0,1.45,0.42)`, tracking to
3.6 mm on the next sample.

**One gotcha, found by measuring:** `src/main.ts`'s replay path `return`s from the frame body
*before* its `vr.updateRig(dt)` call site, so during a replay main.ts never poses the rig — measured:
the rig sat **16.3 m** behind the re-played truck. `src/xr.ts` therefore re-poses the rig itself from
`readFrame()` while `replayInfo().playing` is true. One call site or the other (the live path in
main.ts is untouched and no double update happens), but it is the one place where the VR module works
around another file's control flow — the alternative is a one-line move of the `updateRig` call above
the replay branch in `src/main.ts`.

### 10.8 What this pass did NOT do

* **Career, garage and tuning are still monitor-only** (§5 note). The career season card alone is a
  2 591-line state machine; it is a screen with its own navigation, not a list of buttons.
* **No on-screen keyboard beyond the pairing code** — the tray of 32 keys is exactly the code
  alphabet; the driver names are still the menu's own inputs.
* **The panel is one screen at a time.** Two panels side by side (the bracket *and* the lobby) are not
  a thing, and nothing is draggable: the panel is anchored in the cab's frame at a fixed distance,
  and recentring is how you move it.
* **No gaze-dwell clicking.** The gaze fallback still needs a `select`; there is no timer.
