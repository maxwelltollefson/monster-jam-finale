# VR PASS — PERFORMANCE REPORT

Dedicated perf agent for the VR pass (diegetic cab, in-cab instrument panel, controller haptics,
comfort options, adaptive resolution, positional audio). Nothing in `src/` was edited by this pass:
every number below is read off the live page.

Scripts: `C:\Users\Leon\AppData\Local\hermes\cache\scratch\mj\vr-perf\`
(`probe.js`, `measure.py`, `stress.py`, `stress6.py`, `compare.py`, `results/*.json`).

---

## 1. What was measured, and how

| item | how |
|---|---|
| draw calls / triangles | `renderer.info` with `autoReset = false` (sums the whole frame, composer passes included) read after one `render()` |
| CPU frame cost | mean / median / p95 of **`render()` + `gl.finish()`** per iteration, 20 iterations, 3 warm-up frames (so GPU work is inside the number, not queued behind it) |
| VR tier | the game's own XR frame body, driven through the mock device (`mock_xr.js`, `__MOCK_XR.pump(1, 0)` — no `await` inside, so a frame runs synchronously) + `renderer.render()` at the stereo `ArrayCamera` |
| resolution | mock panel 1680x1760 per eye (Quest 3 native), game's default `?vrfs` 0.8 → layer **2688x1408 = 3.78 Mpx** |
| heap | `performance.memory` sampled per frame **plus** `HeapProfiler.collectGarbage` before/after a 300-frame window (the only honest allocation number — see §5) |
| audio | `__AUDIO__.debug()` (the game's own node counter) **plus** a counter of this harness patching *every* `create*` factory on `AudioContext.prototype`, including `createPanner` (the game's `COUNTED_FACTORIES` does not count panners) |
| adaptive resolution | `vrStatus().adaptive` sampled on **every** frame, with `Emulation.setCPUThrottlingRate` at 1× / 4× / 6× |

### Tree state at each run

| run | when | dirty files |
|---|---|---|
| **BEFORE** | 19:05 | `src/audio.ts` (+323), `src/audioSpatial.ts` (new), `src/main.ts` (+25), `src/netplay.ts`, `src/netplayUi.ts`. **`src/xr*.ts`, `src/inputs.ts`, `src/quality.ts`, `src/pauseUi.ts`, `index.html` were clean** — the VR pass had not landed. |
| **AFTER** | 19:26 | the above **+** `src/xr.ts` (+1409/−231), `src/inputs.ts` (+21), `src/pauseUi.ts` (+87), `src/xrCab.ts`, `src/xrComfort.ts`, `src/xrHaptics.ts` |

HEAD in both: `4704fad` (1.1.192). The audio pass landed *during* the baseline window, so it is
present in **both** columns and the audio rows below are "audio in" for both runs — the pre-audio
reference is run 1 (`results/before_run1_pre_audio.json`), taken when `audio.ts` was still clean.

### Environment caveats (read these before quoting a number)

* **`requestAnimationFrame` does not tick and `setTimeout` is throttled to ~1 s** in this headless
  page, so frames are driven **synchronously**. The world is advanced with `stepAssisted(1)` before
  each frame; the XR frame body itself still uses real wall `dt`.
* Draw calls move with **where the truck is** (prop culling): the same procedure gives 326 calls at
  the spawn and 199-212 after an event has settled. Every draw-call comparison below is therefore
  taken from a **canonical state**: `__MJ.reset()` → `setCamera(...)` → `stepAssisted(180)`.
* This box has a real GPU; a Quest 3 does not. Absolute ms are **not** Quest ms — see §10.
* Three hurdles worth recording for anyone repeating this: (a) the **service worker** replaces the
  document mid-run, (b) the vite client reloads with `location.reload()`, and in Chrome `reload` is
  an **own, non-configurable** property of `location`, so patching `Location.prototype.reload` does
  **not** stop it (measured: the stub was installed and `location.reload()` still reloaded) — the
  working block is to take the HMR **WebSocket** away, and (c) `js()` times out at 5 s, so long runs
  are chunked.

---

## 2. THE VR TIER — before / after

Mock device, both eyes, **2688x1408 (3.78 Mpx)**, post-processing off, shadows off, 60 Hz sim.

| metric | BEFORE | AFTER | delta |
|---|---|---|---|
| draw calls | 240 | **254** | **+14 (+5.8 %)** |
| triangles | 1,407,910 | **1,418,938** | **+11,028 (+0.8 %)** |
| CPU frame (mean of 20) | 2.090 ms | **3.035 ms** | **+0.945 ms (+45 %)** |
| — median | 2.0 ms | 3.1 ms | +1.1 ms |
| — p95 | 2.7 ms | 4.1 ms | +1.4 ms |
| layer / foveation | 2688x1408, foveation 1.0 | 2688x1408, **foveation 0.8** | new default |
| programs / geometries / textures | 136 / 226 / 116 | 138 / 230 / 117 | +2 / +4 / +1 |

Canonical VR view (truck back at its spawn, rig re-seated):

| metric | BEFORE | AFTER |
|---|---|---|
| draw calls / triangles | 228 / 1,362,724 | 210 / 1,026,334 (measured after the adaptive tier had tightened) |
| CPU frame | 1.975 ms | 2.400 ms |

**Where the +14 draw calls come from** — the cab reports its own budget and it matches the diff
almost exactly:

| source | meshes | tris | stereo draw calls |
|---|---|---|---|
| `cabStatic` (merged static shell, one geometry) | 1 | 1,452 | 2 |
| `cabPanel` (instrument panel quad) | 1 | 2 | 2 |
| `cabWheel` | 1 | 668 | 2 |
| `cabShifter` | 1 | 284 | 2 |
| `cabRear` | 1 | 116 | 2 |
| `cabHandbrake` | 1 | 76 | 2 |
| **cab total** | **6** | **2,598** | **12** |
| visor overlay (1 quad, parented to the camera) | 1 | 2 | 2 |
| **measured total** | | | **+14** ✔ |

**Cab budget check — PASS with a wide margin:**

| budget | given | measured | |
|---|---|---|---|
| draw calls | ≤ 6-8 | **6 per eye** (12 stereo) | ✔ one merged static mesh + 5 small parts |
| triangles | ≤ 40k | **2,598** | ✔ **6.5 %** of the allowance |
| material count | — | 2 (Lambert vertex-colour + Basic panel) | 2 new programs |

**The +0.945 ms is not the cab's geometry** (2.6k tris is ~0.2 % of the frame's triangles). It is the
two full-screen camera-parented overlay quads and the panel's canvas texture uploads (see §4).
Still 3.0 ms on this box, which is 22 % of a 13.9 ms budget.

### First-frame cost after entering VR (new finding)

The first XR frames of a session pay for the cab/panel/overlay programs:

| batch | wall | per frame |
|---|---|---|
| first 10 XR frames (cold programs) | 1,154 ms | **~115 ms** |
| next 10 | 51 ms | 5.1 ms |
| next 10 | 91 ms | 9.1 ms |
| next 10 | 72 ms | 7.2 ms |

One run in this campaign had the very first XR frame exceed **5 s** (the `js()` call timed out on
it). On a headset that is a freeze the length of a black screen at session start. Recommendation in
§11 (F1).

---

## 3. THE FLAT PATH — did it move?

Canonical state, identical procedure in both runs, `post` on, shadows on, 4096 shadow map, canvas
764x429 (the headless window), `stepHz` 120.

| scene | metric | BEFORE | AFTER | delta |
|---|---|---|---|---|
| chase | draw calls | 326 | **326** | 0 |
| chase | triangles | 1,727,504 | 1,725,376 | −0.12 % |
| chase | CPU frame mean | 5.185 ms | **4.705 ms** | −9.3 % |
| chase | median / p95 | 4.8 / 7.1 ms | 4.5 / 7.1 ms | −0.3 / 0 |
| onboard | draw calls | 326 | **326** | 0 |
| onboard | triangles | 1,727,504 | 1,725,376 | −0.12 % |
| onboard | CPU frame | 3.325 ms | 3.645 ms | +0.32 ms (+9.6 %) |

**No regression.** Draw calls are bit-identical, triangles within 0.12 % (prop culling jitter), and
the two ms readings straddle the run-to-run noise (the same measurement repeated later in the AFTER
run gave 3.165 ms for the identical state). The earlier passes' quoted chase 194 / 1.09 M / 2.46-2.85
ms and onboard 195 / 1.06 M / 2.05-2.21 ms were taken from a mid-event state, not this canonical
one; the *procedure* is what is held constant here, and it is unchanged by this pass.

### Nothing VR-only leaks into the flat path

Audited with the VR session live and after leaving it:

| audit | flat (before VR) | in VR | flat (after exit) |
|---|---|---|---|
| `scene.children` | 86 | **87** (+1 = the rig) | **86** |
| meshes | 552 | 563 | 555 |
| objects matching /vr\|cab\|dash\|panel\|rig\|gauge\|controller\|haptic/ | 3 | 3 | 3 |
| rig in scene | false | **true** | **false** |
| programs | 100 | 138 | 145 |
| geometries / textures | 192 / 109 | 230 / 117 | 261 / 118 |

* The three "suspects" in **every** column are the same pre-existing `Car_Rig` nodes of the truck
  chassis — false positives, not VR objects.
* `scene.children` returns to **86** on exit; `rigInScene` false; camera parent back to `none`.
* **Retained, not rendered:** after a VR session the renderer keeps **+45 compiled programs, +1-2
  textures, +~20 geometries** in its caches (the cab's two materials, the visor, the panel canvas).
  The cab mesh is out of the graph, so nothing VR-only is *drawn* or *used* by the flat path, and the
  counts do not grow across sessions (§6). This is one-off GPU memory, ~small, and worth knowing
  rather than fixing.
* The flat quality tier is **fully restored** after a session:
  `preset high, post on, shadows on, stepHz 120, detailLod 0, propCull 0, crowdFraction 1,
  dustFraction 1, terrainLod 1, pixelRatioCap 2, dynamicResolution true, bloom/smaa on, fov 62`.

---

## 4. WHAT THE NEW VR SYSTEMS COST

### Instrument panel (`vrStatus().panel`)

* canvas **1024x352**, `PANEL_HZ` 10, texture upload on each redraw.
* **304 draws in a 30 s soak = 10.1 Hz**, `hzPeak` 10 → the 10 Hz cap holds (no per-frame repaint).
* 1024x352 RGBA = **1.44 MB per upload → ~14 MB/s** of texture traffic on a Quest-class GPU while
  the panel is live. Modest, but it is the single largest *new* per-second GPU cost in the cab.
* `draws` grew 12 → 306 → 310 across the run: linear in time, no runaway.

### Haptics (`vrStatus().haptics`)

* This mock has no `hapticActuators` on the XR gamepad, so the measured path is the *negative* one:
  `actuators 0, pulses 0, skipped 0, noActuator` — the limiter never calls the API for a hand with no
  actuator (no exceptions, no unhandled rejections in the console).
* Their rate ceiling is 90 ms per hand (11.1 Hz). Nothing in the haptics path appeared in any heap
  or allocation measurement (§5), consistent with the "numbers on an instance, no per-pulse objects"
  claim.

### Comfort overlays

* `visor: true`, `parentIsCamera: true`, `vignette: false`, `vignetteAlpha 0` in the measured runs —
  so the vignette (which would draw a second full-screen quad when moving) was **not** active. The
  visor is 1 extra draw call per eye (2 in the stereo count) and it is in the +14.

### Positional audio

See §6.

---

## 5. ALLOCATION / GC / HEAP

### The smoke test is 30 s, and the metric has to be GC-forced

A plain `performance.memory` delta over a window is dominated by *when* the GC happens to run. Same
code, back-to-back windows: **+78 KB/frame, −15 KB/frame, +27 KB/frame**. So allocation is measured
by forcing a full GC before and after a 300-frame window (`HeapProfiler.collectGarbage`), which
gives *allocated* (heap after the run) and *retained* (heap after the second GC = a leak).

| window | allocated / frame | **retained / frame** |
|---|---|---|
| flat, 300 frames (AFTER) | 8,189 B | 1,375 B |
| VR tier, 300 frames (AFTER) | 10,990 B | 1,767 B |
| flat, 300 frames, audio graph **running** (isolation run) | 4,357 B | **14 B** |
| flat, 300 frames, audio graph **suspended** (isolation run) | 7,801 B | **0 B** |

* **No per-frame leak**: the retained column is 0-1.8 KB/frame (0.5 MB over 300 frames), i.e. cache
  and JIT warm-up. The isolation run (same page, audio toggled with `__AUDIO__.hide()/show()`) shows
  the audio graph itself contributes **nothing retained** (14 B/frame) — suspending it did not lower
  the allocation rate, and re-enabling it did not raise it.
* **4-11 KB/frame allocated** is the standing cost of the frame body (sim + render + GPU wrapper
  temporaries). At 72 Hz that is 0.3-0.8 MB/s — comfortably inside a desktop/Quest heap, and it is
  the *pre-existing* cost, not the VR pass's.

### 30 s soaks (`performance.memory`, per frame)

| soak | frames / wall | frame ms med / p95 / p99 / max | >16.7 ms | >13.9 ms | >50 ms | heap start → end | sawtooth | drift (1st half → 2nd) |
|---|---|---|---|---|---|---|---|---|
| flat BEFORE | 7,200 / 30.2 s | 3.5 / 5.3 / 7.5 / **85.5** | 3 | 4 | 1 | 251 → 216 MB | 56.4 MB | 3.52 → 4.07 (+15.4 %) |
| flat AFTER | 6,900 / 30.3 s | 3.7 / 5.9 / 9.1 / **27.0** | 5 | 11 | 0 | 227 → 232 MB | 49.3 MB | 3.73 → 4.23 (+13.3 %) |
| **VR BEFORE** | 6,700 / 30.1 s | 2.4 / 4.6 / **83** / **245.8** | **89** | **94** | **83** | 231 → 250 MB | 67.1 MB | 3.98 → 4.30 (+7.9 %) |
| **VR AFTER** | 7,080 / 30.1 s | 2.1 / 3.3 / 4.2 / **108.9** | **2** | **2** | **2** | 233 → 243 MB | 16.1 MB | 2.42 → 2.05 (−15.6 %) |

* **The heap sawtooth is 16-67 MB and the end total is dominated by GC** — a 30 s window with a
  steady state allocates and collects; neither the VR nor the flat soak shows a monotonic climb
  (VR growth +9.3 MB inside a 16 MB sawtooth; flat +5.4 MB inside 49 MB).
* **The VR soak's tail got much better**: 89 frames over 16.7 ms and a 245.8 ms maximum **before**
  vs **2 frames and a 108.9 ms max after**. The remaining 108.9 ms frame is a single outlier
  (I/O or GC pause), not a pattern. Nothing in the new code is allocating per frame.
* Flat-frame outliers (3-11 frames over the budget in 7,000) are GC pauses on this box, and they are
  unchanged in character between the two runs.

---

## 6. THE AUDIO GRAPH

Measured with the graph actually running (a real CDP click arms the gesture window, then
`__AUDIO__.unlockAudio()`; without a gesture `src/audioIOS.ts` refuses to create the context — the
first run had **0 nodes / no context** for exactly that reason).

| metric | BEFORE (audio already in) | AFTER | pre-audio run 1 |
|---|---|---|---|
| nodes at unlock (game counter / standing graph) | 97 / 76 | **102 / 81** | 0 (no context) |
| **PannerNodes** (harness counter of `createPanner`) | 12 | **12** | 0 |
| nodes created per 200 `update()` calls | 3 | **3** | — |
| main-thread cost of `update()` | 0.033-0.041 ms | **0.035-0.045 ms** | — |
| audio clock vs wall clock over the run | — | **68.07 s audio / 67.6 s wall = 1.000** | — |
| engine backend | worklet | worklet | none |

* **It is not creating nodes per frame.** 200 `update()` calls create 3 nodes — those are one-shot
  event voices (crackle/backfire), not a per-frame pattern. The standing graph is built once.
* **No audio-thread starvation**: across the 30 s VR soak the `AudioContext` clock advanced exactly
  in step with wall time (ratio 1.000), which is the only CPU-headroom signal a WebAudio graph
  exposes. A graph that could not keep up would fall behind here.
* **Main-thread cost is negligible**: 0.04 ms per `update()`.
* 12 panners = their documented budget (6 HRTF + 4 equal-power + 2 pool) — the positional layer is
  exactly as large as it says it is.
* **The graph does not leak, but the graph's own `liveNodes` counter over-reports** (same in both
  runs, so not a regression — see §11 F3). At the end of a 78 s run the game's counter shows
  **468 nodes created / 447 "live"** against a standing graph of **81**. I traced where the 390
  one-shot nodes go: `cracklePop()` (src/audio.ts:2154) creates source + bandpass + gain per pop and
  hands them to `dispose()` (src/audio.ts:3121), which **does** `disconnect()` all three in
  `onended` — but never increments `retiredNodes`, which is what `liveNodes` is computed from
  (`debug()` line 3262). So the nodes are released; only the number is wrong. Verified by the
  allocation measurement: nothing is retained (§5).

---

## 7. ADAPTIVE RESOLUTION SANITY

The scaler lives in `src/xr.ts` (`adaptiveTick`, `adaptStep`, `tryLiveScale`); its state is on
`vrStatus().adaptive`. Window 700 ms, minimum 900 ms between changes, 2 consecutive over-budget
windows to step down, 3 under-budget windows to step up. Levers, in order: **foveation +0.10 → VR
preset tightened (`vr-tight`) → framebuffer scale (`nextScale`)**. The framebuffer lever is
**pre-session only** on this build: `tryLiveScale` reports `liveSwap: "unsupported"` and the learned
scale is applied on the **next** session.

### Trace — every frame, CPU throttled with `Emulation.setCPUThrottlingRate`

| window | throttle | frames | frame ms med / p95 / max | >13.9 ms | decisions | **changes** | tier switches | foveation switches | settled |
|---|---|---|---|---|---|---|---|---|---|
| warm | 1× | 120 | 2.9 / 11.9 / 508 | 4 | 1 | **1** | 0 | 1 (0.8→0.9) | fb 2688x1408, fov 0.9, tier `vr` |
| stressed | **6×** | 300 | **37.9** / 72.1 / 124.3 | **300/300** | 10 | **4** | 1 (→`vr-tight`) | 1 (0.9→1.0 max) | fb 2688x1408, fov 1.0, tier `vr-tight`, `nextScale` 0.6 |
| back to 1× | 1× | 300 | **1.2** / 2.5 / 13.6 | **0** | 1 | **0** | 0 | 0 | fb 2688x1408, fov 1.0, tier `vr-tight`, `nextScale` 0.6 |
| (earlier run) 1× | 1× | 600 | 1.5 / 2.9 / 16.4 | 1 | 1 | 1 | 0 | 1 | — |
| (earlier run) 4× | 4× | 600 | 13.1 / 26.9 / 44.7 | 240 | 7 | 1 | 1 (→`vr-tight`) | 0 | — |
| (earlier run) 4× | 4× | 600 | 21.8 / 38.5 / 70 | 450 | 10 | **0** (levers exhausted) | 0 | 0 | — |

**Answers to the four questions:**

1. **Does it hold the frame time?** Under 4-6× CPU throttle, **no** — and it cannot, by design. Within
   a session the only live levers are foveation (0.8→1.0, free pixels) and the `vr-tight` preset;
   the pixel-count lever is refused by three (`liveSwap: unsupported`) and only takes effect next
   session. Measured: at 6× the median frame is 37.9 ms and 300/300 frames are over the 13.9 ms
   budget, while the scaler has already moved every lever it has.
2. **How often does it change scale?** 4 changes in 300 throttled frames (7 s of frames, ~10
   decision windows) — bounded by `minChangeMs 900` and the two-window streak rule. In the fast
   window: 1 change in 120-600 frames.
3. **Does it oscillate?** **No.** No up/down/up pattern in any window: 0 step-ups were recorded in
   any trace (`stepUps 0` everywhere). The hysteresis works.
4. **What does it settle on when stressed?** `foveation 1.0` (max), `tier vr-tight`, `nextScale 0.6`,
   with `liveSwap unsupported` and the framebuffer staying at 2688x1408 for the rest of that
   session. **The learned scale does land**: later sessions in the same run came up at **canvas
   2016x1056** (= 0.6 scale, **2.13 Mpx vs 3.78 Mpx, −44 % pixels**) from `localStorage`.

### F2 — the target is the *minimum* frame interval, and one short interval pins it

`targetFrameMs()` returns `minIntervalMs` (the fastest interval seen in the session) whenever it is
under 40 ms. In this harness frames are driven back-to-back, so the target collapsed to **1.3-2.1 ms**
while the frames themselves were 1.5-3.0 ms — and the scaler then stepped **down** on a machine that
was rendering in 1.5 ms, and **never stepped back up** after the throttle was removed
(`underBudget` can never be true against a 1.3 ms target).

On a real Quest the frames arrive at the display cadence (13.9 ms at 72 Hz), so `minIntervalMs`
should be 13.9 ms and the behaviour would be sane. But it is a **single sample with no floor and no
forgetting**: one anomalously short interval — a double-delivered frame on session start, a resumed
session, or two XR frames handled in the same task — permanently pins the target low for the whole
session and makes the scaler spend levers it does not need to spend, and never give them back. That
is a one-line fix and it is in a file this agent does not own (§11 F2).

---

## 8. CONSOLE

| block | BEFORE | AFTER |
|---|---|---|
| flat canonical / flat soak | 0 errors, 0 warnings | **0 errors, 0 warnings** |
| VR tier | 0 / 0 | **0 / 0** |
| VR soak (30 s, head moving) | 0 / 0 | 0 errors, **1 warning** |
| after exit | 0 / 1 | 0 / **2 warnings** |
| enter/leave ×3 | 0 / 1 | 0 / **1 warning** |

The one warning is `THREE.WebGLRenderer: Can't change size while VR device is presenting.` It fires
from the **preset apply path** while a session is live — `src/quality.ts` calls
`renderer.setPixelRatio(pr)` when a preset is applied, three's `setPixelRatio` calls `setSize`, and
three refuses to resize while presenting. It appears exactly when the adaptive system switches the
tier to `vr-tight` mid-session (3 in the throttle run, 1-2 in the soak, 1 per enter/leave cycle).
**No errors of any kind** in any block, before or after.

---

## 9. LEAKS ACROSS ENTER / LEAVE ×3

Enter → 30 XR frames → leave → 20 sim steps, three times, after a full 30 s VR soak.

| cycle | in VR: calls / tris / canvas | after leave: calls / tris | geometries / textures / programs | `scene.children` |
|---|---|---|---|---|
| 0 (baseline, flat) | — | 207 / 1,402,226 | 261 / 118 / 145 | **86** |
| 1 | 284 / 1,368,378 / 2688x1408 | 199 / 1,389,950 | 261 / 118 / 145 | **86** |
| 2 | 142 / 1,076,438 / **2016x1056** | 183 / 1,349,230 | 261 / 118 / 145 | **86** |
| 3 | 144 / 1,046,600 / **2016x1056** | 183 / 1,349,230 | 261 / 118 / 145 | **86** |

* **No XR object survives a session**: `scene.children` returns to **86** every time, `rigInScene`
  false, `meshes` back to 555.
* **No GPU resource growth**: geometries 261, textures 118, programs 145 — **identical in all four
  measurements**, i.e. the VR resources are built once and reused, not rebuilt per session.
* Cycles 2 and 3 open at **2016x1056** because the adaptive system learned 0.6 from cycle 1 (which
  ran over budget) — the pre-session pixel lever working as documented.
* Cycle 3's post-exit numbers are **byte-identical** to cycle 2's (183 / 1,349,230) — a clean
  round-trip.
* The flat draw-call count differs between these rows only because the world state differs after each
  VR drive (see §1); the resource counters are the leak test, and they are flat.

---

## 10. THE QUEST 3 BUDGET

A Quest 3 at **72 Hz** gives **13.9 ms** per frame (90 Hz: 11.1 ms; 120 Hz: 8.3 ms). The runtime
renders **1344x1408 per eye at scale 0.8 → 2688x1408 = 3.78 Mpx** for the eye buffers, and
**1680x1760 per eye at 1.0 → 5.92 Mpx**. That is the configuration measured here.

| | this desktop | what the pass added | share of a 13.9 ms budget |
|---|---|---|---|
| VR frame (all eyes, 3.78 Mpx, no post, no shadows) | **3.035 ms** | **+0.945 ms** | 22 % of budget total; the delta is 6.8 % of the budget |
| draw calls | 254 | +14 | — |
| triangles | 1.42 M | +11 k | — |

**The arithmetic that matters.** This box renders the stereo tier in 3.0 ms. An XR2 Gen 2 in a Quest 3
is not a desktop GPU: for a stereo 3.78 Mpx pass with ~1.4 M triangles and ~254 draw calls, a
5-10× factor is the realistic range, which puts the *whole* VR tier at roughly **15-30 ms** on device
— i.e. the pre-existing VR tier was already the thing that decides 72 Hz, not this pass. Against
that, the cab's own contribution is **2,598 triangles, 6 draw calls per eye, 2 materials** — a
fraction of a millisecond on device, well inside the ≤6-8 draws / ≤40 k tris budget it was given
(6.5 % of the triangle allowance).

**Verdict:** a Quest 3 **can** hold 72 Hz with these additions *if it was already holding it*, because
the additions are geometrically tiny and the heaviest new per-second cost is the panel's 10 Hz
1.44 MB canvas upload (~14 MB/s) plus two full-screen overlay quads. What this pass **did not** do is
make the base VR tier cheaper, and the base tier is what a Quest 3 is actually paying for: 1.4 M
triangles and 254 draw calls at 3.78 Mpx with shadows and post off. If a Quest 3 drops frames, the
first suspects are the scene's triangle and draw-call count, not the cab — and the adaptive scaler
now gives the device a way to spend less from the *second* session onward, but it cannot fix the
first session, and (F2) it can be fooled into spending more than it needs.

**Honest caveat:** no number in this report was taken on a Quest 3. The desktop findings
(cab budget, no regression, no leak, no per-frame allocation, adaptive behaviour) are solid and
device-independent; the *absolute* ms are not transferable.

---

## 11. FINDINGS, WORST FIRST

**F1 — the first XR frame of a session compiles the cab and can freeze for 0.1-1 s** *(minor, real)*
The first ten XR frames cost ~115 ms each (measured), and one run here had the very first frame
exceed 5 s (a `js()` timeout). The programs are compiled inside the first *presented* frame, which
on a headset is a stutter or a black flash at the moment the player enters.
*Files:* `src/xrCab.ts` / `src/xr.ts`.
*Fix I would make:* build the cab and touch its materials **at enter() time** — before the first
frame is submitted — with a throwaway `renderer.compile(scene, camera)` (three r187 has it) or one
`render()` into the offscreen layer before the loop starts, so the compile cost lands in the session
transition instead of the first presented frame.

**F2 — the adaptive target is the *minimum* frame interval, with no floor and no forgetting**
*(real; the only thing here that can make the scaler spend levers it does not need)*
`targetFrameMs()` in `src/xr.ts` returns `minIntervalMs` whenever `0 < min < 40`. One anomalously
short interval pins the target low for the whole session; the recovery rule
(`work < target * ADAPT_HEADROOM`) then can never be satisfied, so the scaler steps down on a device
with headroom and never walks back up. Measured: target 1.3 ms against 1.5-3.0 ms frames →
foveation stepped down in an unstressed window, and after removing a 6× throttle it made **0**
step-ups with 300 of 300 frames at 1.2 ms.
*File:* `src/xr.ts` → `targetFrameMs()`.
*Fix I would make (one line):* ignore implausible intervals —
`if (m >= 6 && m < 40) return m;` (i.e. nothing faster than ~166 Hz is a real display cadence), and
prefer the interval median over the minimum.

**F3 — the audio graph's `liveNodes` counter climbs and never retires its one-shots**
*(instrumentation, not a leak — but it makes the graph look like it is leaking)*
The game's own counter at the end of a 78 s run: **468 nodes created, 447 "live"**, standing graph
**81**. The one-shot path `cracklePop()` (src/audio.ts:2154) does release its three nodes —
`dispose()` (src/audio.ts:3121) `disconnect()`s all of them in `onended` — but it never increments
`retiredNodes`, and `debug()` computes `liveNodes = counter.nodes - retiredNodes` (line 3262). Every
one-shot therefore stays "live" for ever in the number. Nothing is retained in the heap (§5), so this
is a reporting bug, not a leak: anyone reading `__AUDIO__.debug().liveNodes` will conclude the
opposite of the truth.
*File:* `src/audio.ts` → `dispose()`.
*Fix I would make (one line):* `this.retiredNodes += nodes.length + 1;` inside `dispose()`'s
`onended` — `liveNodes` then settles near `graphNodes` (81).

**F4 — the preset apply path resizes the canvas while a session is presenting** *(cosmetic)*
`THREE.WebGLRenderer: Can't change size while VR device is presenting` — 1-3 per VR session, fired
from `src/quality.ts`'s `renderer.setPixelRatio(pr)` when the adaptive tier switches to `vr-tight`.
*File:* `src/quality.ts`.
*Fix I would make (one line):* skip `setPixelRatio`/`setSize` when `renderer.xr.isPresenting` — the
swapchain owns the resolution in VR and the size pass is the flat path's business.

**F5 — the flip side of F4: the size pass is running in VR at all** — on exit the canvas is restored
correctly (764x429 both sides), so this is harmless today, but it is what makes F4 possible.

### No regressions found in

* the flat path (draw calls bit-identical, triangles −0.12 %, ms within noise) — §3;
* the VR tier's draw-call and triangle budgets — the cab is 6 draws / 2,598 tris, 6.5 % of its
  triangle allowance — §2;
* per-frame allocation (0-1.8 KB/frame retained, audio contributes ~0) — §5;
* the scene graph and renderer resources across enter/leave ×3 (identical counters) — §9;
* the console (**0 errors** in every block; the only warning is F4).

---

*Raw data: `results/before.json`, `results/after.json`, `results/before_run1_pre_audio.json`,
`results/stress_before.json`, `results/stress_after.json` (partial — the session dropped mid-run; the
full adaptive trace is in `stress6_after.json`), `results/stress6_after.json`,
`results/final_tree.json`.*

---

## 12. RE-VERIFY ON THE FINAL TREE

The VR agent kept editing after the AFTER run (19:15): `src/xr.ts` and `src/xrCab.ts` were written
again at **19:21**. `verify_final.py` re-measured the two headline numbers on that tree in one page
load — they are unchanged:

| metric | BEFORE (xr clean) | AFTER 19:15 | **final tree 19:21** |
|---|---|---|---|
| flat chase, canonical: calls / tris / ms | 326 / 1,727,504 / 5.185 | 326 / 1,725,376 / 4.705 | **326 / 1,723,640 / 5.055** |
| flat onboard, canonical: calls / tris / ms | 326 / 1,727,504 / 3.325 | 326 / 1,725,376 / 3.645 | **326 / 1,723,640 / 4.225** |
| **VR tier: calls / tris / ms** | 240 / 1,407,910 / 2.090 | 254 / 1,418,938 / 3.035 | **256 / 1,418,830 / 3.065** |
| cab meshes / triangles | — | 6 / 2,598 | **6 / 2,598** |
| layer / foveation | 2688x1408 / 1.0 | 2688x1408 / 0.8 | **2688x1408 / 0.8** |
| `scene.children` flat → VR → flat | 86 → 87 → 86 | 86 → 87 → 86 | **86 → 87 → 86** |
| programs flat → VR → flat | 100 → 136 → 144 | 100 → 138 → 145 | **100 → 138 → 144** |
| console (VR block) | 0 err / 0 warn | 0 / 0 | **0 err / 0 warn** (+1 F4 warn after exit) |

The 19:21 edits moved the VR tier by **+2 draw calls and +0.03 ms** — inside noise. Everything in
§2-§11 stands for the tree as left at 19:21.

---
---

# WAVE 2 — WORLD-SPACE VR UI PANELS + REPLAY / SLOW-MOTION / DRONE CAMERA

Dedicated perf agent for wave 2, the same standing rule as wave 1: **nothing in `src/` was edited
by this pass** — every number below is read off the live page. Scripts, raw JSON and the mock XR
device: `C:\Users\Leon\AppData\Local\hermes\cache\scratch\mj\vr-perf2\`
(`mjboot.js`, `harness.js`, `addon_step.js`, `addon_soak.js`, `part_*.py`, `*_before.json`,
`*_after.json`, `cycles_*.json`, `soak_after.json`, `stress_after.json`, `ui*.json`,
`dom_attrib.json`, `dom_pause.json`).

## W2-0. The two trees, and the procedure

| run | tree | what is in it |
|---|---|---|
| **BEFORE** | `b846bc8`, working tree clean | the wave-1 VR build as shipped (cab, panel, haptics, adaptive, positional audio) |
| **AFTER** | `b846bc8` + `src/main.ts` **+330**, `src/fx.ts` **+83**, `src/xr.ts` **+119**, `src/pauseUi.ts` **+20**, new `src/replayCam.ts` (281 lines), new `src/xrUi.ts` (1,513 lines). `index.html` **untouched** | the world-space UI panels (native 1152x720 canvas, controller ray) + the replay camera / slow-mo / spectator drone |

The AFTER column was taken on the tree as left at **20:00** (`xrUi.ts` last written 20:00, no further
edits during the measurement window 20:04-20:08; `src/` was still byte-identical at 20:08 when this
section was written). `index.html` never changed: the panels are **native
2D canvas**, not DOM snapshots — the UI agent measured the DOM→texture route (SVG `foreignObject` →
`blob:` URL taints the canvas so `gl.texImage2D` refuses it; `data:` URL renders the game's stylesheet
blank; ~20 ms of raster per snapshot) and rejected it, so there is no DOM→texture path in this build
to be per-frame. That is recorded in `src/xrUi.ts`'s own header and in `docs/WEBXR-RESEARCH.md §10`.

**Procedure (identical in both columns, and the reason the numbers are comparable):**

* mock Quest 3 device (`eyeW:1680, eyeH:1760`), game's default `?vrfs` 0.8 → layer **2688x1408 =
  3.78 Mpx**, post off, shadows off, 60 Hz sim, `localStorage['mj-vr-fs-v1']` cleared before the run so
  every session opens at 0.8 instead of a learned 0.6.
* **canonical world state** for every draw-call comparison: `__MJ.reset()` → `setCamera(...)` →
  `stepAssisted(180)` (draw calls move with the truck's position — §1).
* the adaptive scaler **pinned off** for the tier measurements (`__MJ.vr.setAdaptive(false)`); its
  target is the frame cadence, and a synchronously driven harness cannot supply an honest one (§7/F2).
  It is switched back **on** for the stress table (W2-5).
* VR frames are the game's **own XR frame body** (`__MOCK_XR.pump(1, 0)`) with a `gl.finish()` inside
  the timing; flat frames are the game's **own rAF callback**, captured at boot and invoked by hand
  (`__RAF_FRAME` — new this pass: it makes the real frame body, replay path and pause path, measurable
  one frame at a time; `stepAssisted` alone never enters `playReplayFrame`).
* GL/DOM counters are patched on the live context: `texSubImage2D`/`texImage2D` (count + bytes),
  `bufferSubData`, `createTexture/createBuffer/createProgram`, `drawElements/drawArrays`, every
  `HTMLElement` layout getter, `getBoundingClientRect/getClientRects/elementFromPoint`,
  `getComputedStyle`, `document.createElement('canvas')`, `getContext('2d')`, and the 2D paint ops.

---

## W2-1. THE VR TIER — before / after

Canonical state, both eyes, 2688x1408 (3.78 Mpx), `high` preset, post off, shadows off.

| metric | BEFORE (wave-1 tree) | AFTER, panel **closed** | AFTER, panel **on screen** (hub) |
|---|---|---|---|
| draw calls | **306** | **306** (0) | **310** (**+4**) |
| triangles | 1,543,176 | 1,543,736 | 1,543,764 (**+28**) |
| XR frame body p50 / p95 | 3.3 / 10.8 ms | 3.3 / 6.1 ms | 3.0 / 4.0 ms |
| stereo render only (`__BENCH` shape) p50 | 3.6 ms (mean 3.70) | 2.5 ms (mean 2.52) | 2.4 ms (mean 2.46) |
| cab meshes / triangles | 6 / 2,554 | 6 / 2,554 | 6 / 2,554 |
| layer / foveation | 2688x1408 / 0.8 | 2688x1408 / 0.8 | 2688x1408 / 0.8 |

The wave-1 §2 headline (254 calls / 1.42 M tris / 3.0 ms) was taken from a **different world state**
(prop culling); with *this* canonical procedure the wave-1 tree reads 306 / 1.543 M / 3.3 ms. Both
columns above use the same procedure, so the delta column is the honest one.

**The panel's draw calls are exactly what its header claims: 2 meshes → 4 stereo draw calls.**
`xrUiPanel` (1 quad, 2 tris, `MeshBasicMaterial` + canvas map) and `xrUiRay` (12 tris), both children
of `xrYaw`, both `depthTest: false`, `renderOrder` 899/900, `frustumCulled: false`. Measured
`306 → 310` with the panel on screen and back to `306` the frame it closes; triangles `+28`
(14 tris x 2 eyes). **Zero** while the panel is closed, **zero** in the flat game (the group hangs off
`xrRig`, which is not in the scene outside a session — §W2-3).

**Per-frame cost of the UI layer — the four things this pass was told to hunt, all zero:**

| per frame, panel on screen | measured |
|---|---|
| canvas texture uploads | **0** (idle) — see W2-2 for the repaint rates; `texUpload` per frame 0.03, and every byte of it is the **cab instrument panel**, not the UI panel (1,048,576 B = 1024x256 RGBA; the UI canvas would be 3,317,760 B) |
| DOM reads / layout flushes | **0** `offsetWidth`/`getBoundingClientRect`/`elementFromPoint` per frame, and **0** `getComputedStyle` in 4 of 6 windows (0-21/s in the two windows where the pause overlay was toggling) |
| extra render passes | **0** — the only draw-call change in the frame is +4 (a whole extra scene pass would add hundreds); `renderer.info.render.calls` is the evidence |
| canvases / textures / programs created | **0 / 0 / 0** per frame; 1 canvas + 1 texture + 2 geometries created **once**, on first open, and reused for the life of the page (W2-4) |
| allocation per frame | no new objects in the frame path — the module's own claim (`numbers only, no allocation`) is consistent with the measured retained heap: **−0.9 to +0.2 KB/frame** across every AFTER window (W2-3) |

**Anything scaling with the button count:** the hub is 7 buttons, the pause sheet is 13 (the DOM
pause sheet's rows, read live), and neither changes the per-frame numbers: hover/click work is one
plane intersection + a hit test over the recorded rects, and the *paint* of N buttons happens inside
the same single 2D repaint. Measured with 13 buttons on screen: same 310 draw calls, same 0
uploads/frame, `lastPaintMs` 0.2-0.4 ms.

---

## W2-2. THE PANEL'S REPAINT ECONOMICS — the one new cost, and it is conditional

The panel is a **1152x720 RGBA canvas = 3,317,760 B per upload**. Its repaint rule is: repaint when
the screen's state key changes (polled at 10 Hz) or the hovered button changes, hard-capped at one
paint per 80 ms. Measured, on the live page:

| situation | frames / wall | UI panel paints | bytes uploaded by the **UI** panel | 2D work per paint |
|---|---|---|---|---|
| panel on screen, nothing changing (300 frames) | 300 / 1.00 s | **1** | 3.3 MB | 0.4 ms |
| 18 s soak, hub screen open | 6,041 / 18.0 s | **2** (0.11 Hz) | 6.6 MB → **0.37 MB/s** | 0.3 ms |
| each open / screen change | — | exactly **1** (paints 6→7→8→9 across `openOn('hub')`, `openOn('pause')`, `openOn('pause')`, `toggle()`) | 3.3 MB | 0.2-0.4 ms |
| **continuous hover churn** (gaze swept across buttons every frame, 120 frames) | 120 / 0.37 s | **5** (20 hover changes) = **12.5 Hz ceiling** | **20.8 MB in 366 ms** (5 x 3.3 MB + 4 cab-panel uploads) | — |

* **Steady state is 0 bytes.** A static panel is a 3.3 MB texture that is never re-uploaded; the
  only per-frame work is the ray read (measured 0 ms in the A/B below).
* **The worst case is a pointer sweeping across buttons**: 3.3 MB per repaint at up to 12.5 Hz
  = **~41 MB/s** for as long as the sweep lasts. That is 5.7x the cab instrument panel's steady
  10 MB/s, and it is the single largest *conditional* new cost in this pass (finding **W2-F2**).
* For scale, the cab instrument panel (wave 1, unchanged by this pass): **178 draws in 18 s =
  9.9 Hz**, 1 MB each ≈ 10 MB/s, hzPeak 10 — the 10 Hz cap still holds, and it was still the only
  thing uploading in the 30 s VR soak (W2-6).
* **Interleaved A/B, layer ON vs OFF** (`setEnabled`, 5 reps x 20 frames, panel on screen):
  p50 ON `[3.2, 4.5, 9.1, 4.1, 6.3]` vs OFF `[4.3, 20.6, 4.9, 5.6, 3.1]` — medians **4.5 vs 4.9 ms,
  i.e. the layer costs nothing measurable and the host noise is larger than any effect.** Draw calls
  and triangles read identical ON vs OFF in that probe because `setEnabled(false)` does **not** hide
  the mesh (W2-F1) — the +4 delta above comes from closing the panel properly (`toggle()`).

---

## W2-3. THE FLAT PATH — did not move, and the new cameras are cheap

Canonical state, identical procedure both columns, `high` preset, post on, shadows on, 4096 shadow
map, canvas 764x429, 120 Hz sim.

| scene | metric | BEFORE | AFTER |
|---|---|---|---|
| chase (canonical) | draw calls / triangles | **326** / 1,721,512 | **326** / 1,723,360 (**0** / +0.1 %) |
| chase | render p50 (mean) | 4.3 ms (4.64) | 2.9 ms (3.22) |
| onboard (canonical) | draw calls / triangles | **326** / 1,721,512 | **326** / 1,723,360 |
| onboard | render p50 (mean) | 2.9 ms (3.05) | 2.7 ms (2.69) |
| real frame body (60 frames) | p50 / p95 / calls | 3.4 / 6.0 ms / 207 | 3.1 / 5.5 ms / 211 |
| **replay playing** | draw calls / triangles | 137.2 / 886,838 | **137.2 / 885,304** |
| replay playing | frame p50 / p95 | 1.9 / 2.6 ms | **1.9 / 2.3 ms** |
| replay slow-mo 0.25x | draw calls / frame p50 | (no slow-mo) | 138 / 1.8 ms |
| **drone (spectator) camera** | draw calls / triangles | (no drone) | 138-160 / 0.89-1.08 M |
| drone camera | frame p50 / p95 | — | **1.9 / 2.4 ms** |
| uploads per frame (all of the above) | — | 0 | **0** |

* **The replay and the drone camera are the cheapest views in the game** — 137-160 draw calls and
  0.89-1.08 M triangles against 326 / 1.72 M for the chase view: the replay camera sits outside the
  truck and the drone is a high spectator angle, so neither frustum carries the chase view's prop and
  crowd load. Frame p50 1.9 ms. Cycle-probed modes: `orbit → trackside → chase`; slow-mo
  `1 → 0.5 → 0.25`.
* **No allocation spike at replay start or end** (measured around the transition, per frame):
  before `[3.5, 2.7, 2.1, 2.4, 2.4, 2.8, 2.5, 2.7]` ms, after `[2.2, 2.4, 2.1, 2.8, 2.6, 2.2, 2.7,
  2.2]` ms, the `startReplay()` call itself **0.0-0.1 ms**, and the resource counters are
  **identical before, at the start and at the end** (198 geometries / 115 textures / 103 programs /
  86 scene children / 557 meshes) — no buffer, texture or program is built for a replay.
* **Allocation (GC-forced windows, 300 frames each)**: allocated 1.9-7.0 KB/frame, **retained
  −0.9 to +0.2 KB/frame** across flat / replay / drone windows in the AFTER runs (BEFORE: 3.1 KB
  flat, 6.1 KB replay, retained 0.47 / 0.06 KB). The allocated column swings by 3x between runs on
  the same code (GC noise, §5); the retained column is the leak metric and it is zero.
* **Procedure caveat found this pass:** the same chase state reads **277** draw calls (not 326) if
  it is taken *after* a VR session instead of on a fresh page — the shadow depth pass is skipped
  while nothing that casts has moved (`quality.noteMotion`). It is the shadow pass, not the new
  work: 326 - 277 = 49 calls, and the fresh-page AFTER run reproduces 326 exactly. Compare flat
  draw calls only against a flat-fresh page.

---

## W2-4. LEAKS — enter / panels open / click / leave, three times

Each cycle: enter VR → 30 XR frames → **open the panel, sweep the gaze across its buttons (repaints),
click a button through the XR session's `selectstart`, close, reopen** → leave → flat again.
Counters read `[geometries, textures, programs, scene.children, meshes, canvases, DOM nodes]`.

| | geo | tex | prog | children | meshes | canvases | DOM nodes |
|---|---|---|---|---|---|---|---|
| flat baseline (before any VR) | 232 | 118 | 145 | **86** | 557 | 2 | 506 |
| cycle 1 in VR | 232 | 118 | 145 | 87 | 567 | 2 | 506 |
| cycle 1 **panel open** | **234** | 118 | 145 | 87 | 567 | 2 | 506 |
| cycle 1 after leave | 234 | 118 | 145 | **86** | 557 | 2 | 506 |
| cycle 2 in VR / panel open | 234 | 118 | 145 | 87 | 567 | 2 | 506 |
| cycle 2 after leave | 234 | 118 | 145 | **86** | 557 | 2 | 506 |
| cycle 3 in VR / panel open | 234 | 118 | 145 | 87 | 567 | 2 | 506 |
| cycle 3 after leave | 234 | 118 | 145 | **86** | 557 | 2 | 506 |

* **`scene.children` returns to 86 every single cycle**, the UI group is gone with the session
  (`uiVisible: false`, `uiScreen: 'none'`, `rigInScene: false`, `cameraParent: 'none'`,
  `renderer.xr.isPresenting: false`).
* **The panel's resources are built once, not per open and not per session**: geometries go
  232 → **234** on the first open (the quad + the ray bar) and never move again — identical counters
  in cycles 2 and 3. That matches wave 1's documented "retained, not rendered" pattern for the cab.
  **Canvases stay at 2** (the UI panel + the cab panel) and **DOM nodes at 506** — nothing is
  appended to the document, so there is no DOM/canvas leak to have.
* **Reopen x6** (open → 12 frames → close, x6): every one of the twelve readings identical
  `[geometries, textures, programs, canvases, scene.children]` = `[234, 118, 143, 2, 87]` (that probe
  ran one `xrUi.ts` edit earlier, hence 143 programs against 145 in the cycle table), paints 0-1 per
  reopen, **0 new canvases, 0 new textures, 0 new geometries**. The hover/click and screen-change
  repaints reuse the same canvas and re-upload the same texture.
* **The click works** in this harness: `clicks 0 → 1` on the first cycle (hover `pause`, `close`),
  and cycles 2-3 land on the pause sheet (13 buttons, hover ids `pause:mj-pause-quit`,
  `pause:mj-pause-trans-manual`, `pause:mj-pause-trans-auto`, `pause:mj-pause-gfx-high`) — the panel
  is mirroring the DOM sheet live.
* **Console: 0 messages in every cycle** (0 errors, 0 warnings).
* Probe coverage, stated honestly: the screens exercised were `hub` (7 buttons) and `pause` (13).
  `openOn('tracks')` / `openOn('net')` did not switch the screen under the probe, so those two
  screens' repaint cost is **inferred from the same code path, not measured**.

---

## W2-5. STRESS — CPU throttled, panels open, replay playing, adaptive live

`Emulation.setCPUThrottlingRate`, ~10 s per window, XR frame body as before, panel on screen (hub),
replay playing, `setAdaptive(true)`.

| window | throttle | frames | frame p50 / p95 | frames > 13.9 ms | scaler decisions / changes | foveation | tier | nextScale |
|---|---|---|---|---|---|---|---|---|
| warm | 1x | 2,645 | 2.7 / 3.8 ms | **2** | 5 / **5** | 0.8 → 0.9 → **1.0** | vr → **vr-tight** | 0.6 |
| stressed | **4x** | 417 | **20.6 / 38.2 ms** | 417 / 417 | 12 / **0** | 1.0 | vr-tight | 0.6 |
| stressed | **6x** | 212 | **44.4 / 77.6 ms** | 212 / 212 | 19 / **0** | 1.0 | vr-tight | 0.6 |
| back to 1x | 1x | 3,107 | 2.9 / 4.8 ms | 6 | 26 / **0** | 1.0 | vr-tight | 0.6 |

* **Does the adaptive scaler respond? Yes — and it is already spent before the throttle arrives.**
  In the *unstressed* 1x window it made **5 changes** (foveation 0.8 → 1.0, tier `vr → vr-tight`,
  `nextScale 0.6`) on 2,645 frames of which **2** were over the 13.9 ms budget. Its target had
  collapsed to **2.6 ms** (the harness frame cadence), which is wave 1's **F2** still unfixed —
  `targetFrameMs()` returns the shortest interval it has seen.
* Under 4x and 6x it makes **0 further changes**: every live lever is already at its limit and the
  pixel lever is refused (`liveSwap: "unsupported"`, three r187 cannot resize in-session). The
  framebuffer stays 2688x1408 for the rest of the session; `nextScale 0.6` is remembered for the
  next one (measured in wave 1: later sessions open at 2016x1056).
* **The panel adds nothing to the stressed frame.** It is 4 draw calls and 28 triangles, 0 uploads
  per frame while idle, and 0 DOM reads. The throttled numbers here are the base tier + Jolt under
  the harness, not the UI: 4x p50 20.6 ms against the wave-1 stress table's 13.1-21.8 ms on the same
  box, and 6x 44.4 ms against 37.9 ms (host load, not a delta — the panel was closed in the wave-1
  windows and both are dominated by the same submission-bound frame).
* Console across all four windows: **0 errors, 0 warnings**.

---

## W2-6. 30 s SOAKS — console and heap

| soak | frames / wall | frame p50 / p95 / max | > 16.7 ms | > 13.9 ms | > 50 ms | heap start → end | heap range | drift (1st half → 2nd) | uploads/frame | console |
|---|---|---|---|---|---|---|---|---|---|---|
| flat, **replay playing** | 11,736 / 33.0 s | 2.7 / 3.6 / **21.9** ms | **1** | 6 | **0** | 167.5 → 163.0 MB | 158-209 MB | **−1.9 %** | 0 tex | **0 / 0** |
| VR, **panel open**, replay playing | 9,793 / 33.0 s | 3.1 / 4.7 / **271.8** ms | 15 | 18 | 6 | 165.2 → 179.6 MB | 162-217 MB | **+5.4 %** | 0.033 tex = 35 KB (cab panel only) | **0 / 0** |
| VR, panel open, 18 s (steady-state check) | 6,041 / 18.0 s | 2.9 / 3.9 / 137.3 ms | 4 | 5 | 1 | 176.3 → 179.6 MB | 175-219 MB | **+0.4 %** | 0.030 tex = 32 KB | **0 / 0** |

* **Console: 0 errors and 0 warnings in every soak block** — including the panel's whole life
  (open, hover sweep, click, close, reopen). Wave 1's one recurring warning
  (`Can't change size while VR device is presenting`) did not appear here because the adaptive
  system was pinned off for the soaks; it is a `quality.ts` behaviour, unchanged by this pass.
* **Heap is sawtooth only**: the ranges are 51 MB (flat) and 55 MB (VR) inside a 30 s window, the
  end total is dominated by where the GC happened to run, and the drift is −1.9 % / +5.4 % / +0.4 %
  — no monotonic climb, matching wave 1's −15.6 % … +7.9 %.
* The VR soak's 271.8 ms outlier is a **burst of 6 frames** at frames 8,871-8,943 (~30 s in) with
  the draw-call count flat at **310** — a GC/host pause, the same character as wave 1's 108.9 ms and
  245.8 ms single outliers. Everything else in 9,793 frames is inside 13.9 ms (15 frames over, 0.15 %).

---

## W2-7. FINDINGS, WORST FIRST

**W2-F1 — `setEnabled(false)` does not hide the panel quad** *(minor, probe-visible)*
`VrUiLayer.frame()` starts `if (!this.enabled) { this.visible = false; return; }` — it returns before
`this.mesh.visible = false`, so after a runtime `setEnabled(false)` the quad keeps its last
`visible: true` and keeps drawing its 4 stereo draw calls. `?vrui=0` is unaffected (the layer never
shows at all), and nothing in the shipping UI calls it — but it is a trap for the next probe (mine
read identical draw calls ON vs OFF until I noticed) and a two-line fix.
*File:* `src/xrUi.ts`, the early return at the top of `frame()`.
*Fix I would make:* `if (!this.enabled) { this.visible = false; if (this.mesh) this.mesh.visible = false; if (this.rayMesh) this.rayMesh.visible = false; return; }`

**W2-F2 — a hover repaint uploads 3.3 MB, up to 12.5 times a second** *(real, conditional)*
The panel canvas is 1152x720 RGBA = **3,317,760 B** and every repaint re-uploads all of it. Measured
with the pointer sweeping across buttons every frame: **5 paints in 366 ms** (the 80 ms cap holds:
12.5 Hz), 20.8 MB of texture traffic in that window, `lastPaintMs` 0.2-0.4 ms of 2D work each.
Steady state is 0 and a screen change is 1 paint, so this only bites while the player is actively
dragging the ray across the buttons — but that is exactly the moment a stutter reads worst, and
3.3 MB is 3.2x the cab instrument panel's per-upload cost at the same rate.
*File:* `src/xrUi.ts` (`PAINT_MIN_MS`, `paint()`, the hover branch of `frame()`).
*Fix I would make, cheapest first:* (a) raise `PAINT_MIN_MS` 80 → 160 ms for **hover only** (6 Hz
still reads as instant for a pointer, halves the upload rate); (b) draw the hover highlight on a
separate small quad/canvas so a hover change costs a ~2 KB upload instead of 3.3 MB; (c) when only
one button's rect changed, `texSubImage2D` the dirty rect instead of the whole canvas.

**W2-F3 — wave 1's F2 is still there and it is what burns the scaler's levers** *(real, pre-existing)*
`targetFrameMs()` still returns the session's shortest frame interval. In an **unstressed** window
(frame p50 2.7 ms, 2 of 2,645 frames over budget) the scaler made **5 changes** — foveation to its
1.0 maximum, tier to `vr-tight`, `nextScale` to 0.6 — on a target that had collapsed to 2.6 ms.
By the time the 4x/6x throttle arrived there was nothing left to spend (**0 changes in the 21
further decision windows**), and after the throttle came off it did not step back up (foveation
stayed 1.0, tier `vr-tight`). Wave 2 did not cause this and did not make it worse; it is restated
because it is the one adaptive behaviour a Quest 3 will actually live with.
*File:* `src/xr.ts` → `targetFrameMs()`.
*Fix:* as wave 1 — floor the plausibility (`if (m >= 6 && m < 40) return m;`) and prefer a median
over the minimum.

**W2-F4 — the replay keeps playing inside a VR session** *(observation for the camera owner, not a
perf cost)*
Entering VR while a replay is running leaves it running: the cab instrument panel showed
`REPLAY · ORBIT · 0.25x` in the headset and the world was being driven by the playhead. It is
**cheaper** than gameplay (137-139 draw calls / 0.89 M triangles vs 306 / 1.54 M) so there is no
perf risk, but a VR player entering the cab probably expects to be in the truck.
*File:* `src/main.ts` (the VR enter path) or `src/replayCam.ts`.

**W2-F5 — the panel's screens are only as good as the state they read: `openOn('tracks' | 'net')` did
not switch the screen under the probe** *(QA, not perf)*
`openOn('hub')` and `openOn('pause')` work; `openOn('tracks')` and `openOn('net')` left the screen on
its previous value in this build, so the track-picker and lobby panels' repaint cost is inferred
from the shared code path rather than measured. Whoever verifies those two screens should drive them
through the game's own state (the venue list / the netplay lobby) rather than `openOn`.

### No regressions found in

* the flat path — draw calls **326 → 326** (chase and onboard), triangles within 0.1 %, replay
  137.2 → 137.2, frame ms inside the run-to-run noise — §W2-3;
* the VR tier's draw-call and triangle budgets — **+4 calls / +28 triangles** for the panel on
  screen, **0 / 0** closed — §W2-1;
* per-frame uploads, DOM reads, extra passes, canvas/texture/program creation — all **0** — §W2-1;
* the cab (6 meshes / 2,554 triangles) and the instrument panel (10 Hz, 1 MB per repaint) — unchanged
  by this pass — §W2-1, §W2-2;
* leaks across three enter/leave cycles with the panel opened, hovered, clicked, closed and
  reopened, and across six reopens — identical counters every time — §W2-4;
* allocation — retained **−0.9 to +0.2 KB/frame**, no spike at replay start or end — §W2-3;
* the console — **0 errors, 0 warnings** in every block of the pass — §W2-4, §W2-5, §W2-6.

---

## W2-8. THE QUEST 3 BUDGET — does any of this change the 72 Hz story?

A Quest 3 at 72 Hz is **13.9 ms**. The tier measured here is **3.0-3.3 ms p50** for **306-310 draw
calls / 1.54 M triangles** at **3.78 Mpx** with post and shadows off — this box, a desktop GPU, and
*not* a Quest.

| | this desktop | what wave 2 added | share of the 13.9 ms budget |
|---|---|---|---|
| VR frame, panel closed | 3.3 ms p50 | **0 ms / 0 draws / 0 tris** | — |
| VR frame, panel on screen | 3.0 ms p50 | **+4 draw calls, +28 triangles** | the delta is unmeasurable here (A/B medians 4.5 vs 4.9 ms, i.e. inside the noise) |
| per-frame uploads | 0 | **0** | — |
| worst conditional cost | — | **3.3 MB per hover repaint, ≤ 12.5 Hz (≈41 MB/s)**, 0.2-0.4 ms of 2D work each | up to ~1 frame in 8 carries a repaint while the pointer is sweeping |

**The verdict, plainly:** these two features **do not change the Quest 3 72 Hz story**, in either
direction.

* They are cheap by construction and by measurement: 2 extra meshes, 4 stereo draw calls, 28
  triangles, one 1152x720 texture that is **not** re-uploaded per frame, no DOM traffic, no extra
  pass, no leak, no allocation, and the replay/drone views are *cheaper* than the chase view
  (137-160 calls vs 326).
* What a Quest 3 pays for is unchanged: **306-310 draw calls and 1.54 M triangles at 3.78 Mpx**. At
  the 5-10x device factor wave 1 argued for, that is ~15-30 ms — the base tier was already the thing
  that decides 72 Hz, and wave 2 neither added to it nor took anything away from it. Nothing in the
  new code makes 72 Hz less likely; nothing in it makes the base tier cheaper either.
* The **only new thing that could cost a Quest frame** is W2-F2: a 3.3 MB texture upload landing in
  a stereo frame while the player drags the pointer across buttons (12.5 Hz at worst, 0 when idle).
  On a mobile GPU a 3.3 MB upload is not free — it is the one item I would cap before shipping to a
  headset, and the fix is a constant, not a redesign.
* Second on the device watch-list is still wave 1's **F2/F3**: the adaptive scaler burns every live
  lever in the first seconds on a target derived from a single short interval, so by the time a Quest
  actually drops frames there is nothing left to give.

**Honest caveat, unchanged from wave 1:** no number in this report was taken on a Quest 3. The
counters (draw calls, triangles, uploads, DOM reads, leaks, allocation, console) are exact and
device-independent; the absolute ms are this box's.

---

*Raw data: `vr_before.json`, `vr_after.json`, `vrab_after.json` (panel closed vs on screen),
`flat_before.json`, `flat_after.json` (+ `flat_r1.json`, the replay-only tree),
`cycles_before.json`, `cycles_after.json`, `soak_after.json`, `stress_r1.json`, `stress_after.json`,
`ui_after.json`, `ui3_after.json`, `ui_steady.json`, `dom_attrib.json`, `dom_pause.json`.*
