/**
 * Adaptive quality system for Monster Jam: The Real Finale.
 *
 * Self-contained: imports nothing at runtime (type-only `three` import), performs no
 * side effects at module load, and never throws at the renderer — every target is
 * optional and every call into three/parent objects is guarded.
 *
 * ---------------------------------------------------------------------------
 * Wiring (what the parent does, once, after the renderer + composer exist):
 *
 *   import { QualityManager, detectDevice, pickPreset, readQualityParam } from './quality';
 *
 *   // 1. cheapest: resolve the preset BEFORE the textures upload, so anisotropy
 *   //    never has to be patched on a live texture (see docs/PERF.md #8).
 *   const preset = pickPreset(detectDevice(), readQualityParam());
 *   const mats = await loadMaterials(renderer, scene, preset.anisotropy);
 *
 *   // 2. the manager itself:
 *   const quality = new QualityManager({
 *     renderer, composer, bloomPass, smaaPass,
 *     crowdInstances: [arena.crowd, clods],   // any InstancedMesh you want scaled
 *     dust,                                    // ignored unless it exposes a numeric cap
 *     shadowLights: [key],                     // lights whose shadow you own
 *     scene,                                   // optional: enables anisotropy + light discovery
 *   }, { urlParam: readQualityParam() });
 *
 *   // 3. once per frame, after render():
 *   quality.update(dt);
 *
 *   // 4. render funnel (optional but free perf: with bloom+smaa both off the composer
 *   //    is 2 fullscreen copies for nothing, so render straight to the canvas):
 *   if (quality.usePost && composer) composer.render(); else renderer.render(scene, camera);
 * ---------------------------------------------------------------------------
 */

import type * as THREE from 'three';
// The wreck-merge policy: src/crush.ts owns the merged wreck mesh and this module owns the
// preset that decides whether it is built. One-way (crush.ts imports nothing from here), and it
// is what lets `wreckMerge` be a PRESET FIELD rather than something main.ts has to push in:
// main.ts's applyDetailBudget() calls setWreckMerge(detailLod >= 2), which cannot say "on for
// balanced, off for high" — this can.
import { setWreckMergePolicy } from './crush';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type DeviceClass = 'desktop' | 'iphone' | 'mobile';

export type QualityName = 'high' | 'balanced' | 'performance';

export interface QualityPreset {
  name: string;             // 'high' | 'balanced' | 'performance'
  pixelRatioCap: number;    // 2 desktop, 2.5 iphone, 1 mobile
  shadowMapSize: number;    // 4096 | 2048 | 1024
  shadowsEnabled: boolean;
  bloom: boolean;
  bloomScale: number;       // applied to the bloom render target size and its strength
  smaa: boolean;
  /**
   * ---- the per-pass post gates (src/postFx.ts) ---------------------------------------------
   * The old `usePost` funnel was ONE boolean derived from bloom || smaa, so the whole composer
   * was all-or-nothing: the desktop ran it, both phone presets skipped it, and no effect could
   * be turned on for one tier alone. These are the per-pass gates that replace it, and
   * `usePost` is now their OR. Every one of them defaults to false on the phones.
   *
   *  gtao  Ground-truth ambient occlusion. Desktop `high` only: it is fed the composer's own
   *        depth texture (`PostFx` sets `GTAOPass.setGBuffer(depth, undefined)`), so it costs ZERO
   *        extra scene draw calls — but it is still 4 fullscreen passes, and the phone frame is
   *        submission-bound, so it stays off there.
   *  ssr   Screen-space reflections. OFF everywhere by default: `SSRPass` re-renders the whole
   *        scene twice before it ray-marches (beauty + a MeshNormalMaterial normal pass, and a
   *        third time for metalness in selective mode) and it is loaded through a dynamic import
   *        so the phone never even downloads it. Flip it on with `__MJ.post.enableSSR(true)`.
   *  film  The film grade: contrast + saturation (AgX is flatter than ACES), a lens vignette, film
   *        grain, and the 1-LSB triangular dither that kills the banding in the night bowl. One
   *        fullscreen pass on the display image.
   */
  gtao: boolean;
  ssr: boolean;
  film: boolean;
  /**
   * Half-res ray-marched bowl haze (dust + the truss-lamp shafts). Desktop `high` only.
   * The pass is not even constructed on the phone, and this gate stays false there so
   * `usePost` does not flip on.
   */
  volumetric: boolean;
  crowdFraction: number;    // 1 | 0.6 | 0.35 — applied to every InstancedMesh.count handed in
  anisotropy: number;       // 16 | 8 | 4
  dynamicResolution: boolean;
  minScale: number;         // dynamic-resolution range
  maxScale: number;
  /** Dust particle pool share (1 = the full pool). Handed to `dust.setCap(n)` when it exists. */
  dustFraction: number;
  /**
   * Key-light shadow pass levers. All four default to "the authored rig", so a preset that
   * leaves them at 1 / 1 / false / 1 renders exactly the shadows the arena was built with.
   *
   *  shadowFrustum  multiplier on the ortho extents (left/right/top/bottom). The authored
   *                 frustum covers the whole dirt field; a phone preset that follows the truck
   *                 gets MORE texel density out of the same map size and culls everything
   *                 outside the box out of the depth pass.
   *  shadowFar      multiplier on the shadow camera's far plane.
   *  shadowFollow   keep the frustum centred on the followed object (the truck) instead of the
   *                 field. The light DIRECTION is untouched (light + target move together), so
   *                 this can never change the shading, only which casters are in range.
   *  shadowEvery    re-render the shadow map every N frames (1 = every frame, as authored).
   */
  shadowFrustum: number;
  shadowFar: number;
  shadowFollow: boolean;
  shadowEvery: number;
  /**
   * Distance (m) from the shadow box's centre beyond which a crush wreck keeps its BLOB shadow
   * but stops being drawn into the depth pass. 0 = never cull (every caster draws, as authored).
   *
   * The depth pass is the phone frame's second-largest block: measured on the Fargo pile frame
   * with the truck standing in the cluster (390x844, `balanced`, 4x CPU throttle) the depth pass
   * is **94 of the frame's 223 draw calls and 503 716 of its 1 122 717 triangles**, and 120
   * wreck meshes are its casters. Inside 15 m of the truck the shadow is a legible truck-shaped
   * dark patch; at 20 m on a 1024 px depth map one wreck is a 4-6 px smudge that the wreck's own
   * contact blob (a 2-triangle quad that already ships for every wreck) is already drawing.
   * Read through `shadowCullRadius` — never this field — so the boundary stays inside the box
   * the live `shadowFrustum` actually renders.
   */
  shadowCull: number;
  /**
   * Wall-clock ceiling (ms) on the physics catch-up inside ONE frame. The step loop already
   * stops when the accumulator is empty; this is what keeps a late frame from spending its
   * whole remaining budget on catch-up steps and pushing the NEXT frame late too.
   *
   * `high` keeps the authored 120 ms (a 60 fps desktop takes its 2 steps in 0.3 ms and never
   * sees the cap). The phone presets take 6-8 ms: measured at 4x CPU throttle one 1/120 s step
   * costs ~1.0-2.5 ms inside a real frame, so 12 ms pays for the 2-3 steps a normal frame owes
   * AND a 5-step (42 ms) hitch frame — it only binds on frames that are already more than two
   * vsyncs late, which is where the old uncapped share (50 % of the frame, up to 120 ms) spent
   * 17-30 ms on catch-up and turned one hitch into a train of them. Measured: a 6 ms cap pushed
   * the sim rate to 0.90-0.95 on the 4x-throttled proxies (a step costs 2.5 ms in a heavy
   * frame, so the cap bound on ordinary frames); 12 ms holds sim 0.997-1.000.
   */
  physicsBudgetMs: number;
  /**
   * Terrain MESH level of detail (index stride: 1 = every vertex, 2 = every other row/col).
   * The collider is Jolt's height field built from the same heights and is NEVER touched by
   * this — only how many triangles the drawn dirt surface is made of. 2 = a quarter of the
   * triangles, on the weak-phone preset only.
   */
  terrainLod: number;
  /**
   * Distance (m) beyond which static props and crush wrecks are not drawn at all. 0 = never
   * cull (the desktop look: the whole field is always drawn).
   *
   * Measured on the iPhone proxy with the truck parked in `wmt-fargo-2026-freestyle`'s wreck
   * pile (390x844, camera 12.7 m behind the truck, docs/PERF-pass9.md): a wreck is **8-10 draw
   * calls** (one per GLB material plus its contact blob) and at **40 m from the camera it is 42
   * px tall** on the 844 px viewport (0.5 % of the frame). The fourteen wrecks in that frame
   * that sat past 40 m were **54 of its 170 draw calls** — more than the whole wreck merge saved
   * — and on the menu camera 36 of 115. The radius is what sets that: pass 8 kept it at 85 m
   * because a 68 m test on the STADIUM bound nothing (Allegiant's 20 wrecks are all inside 46 m
   * of its spawn camera), but the imported arenas scatter 24 wrecks across a 130 m field.
   */
  propCull: number;
  /**
   * Steady frame time (ms) above which the dynamic-resolution scaler may start dropping.
   *
   * It is per preset because what a drop BUYS is per device class: the phone frame is
   * draw-call bound (docs/PERF-pass5.md §3: `render()` CPU flat from 1.32 to 2.96 Mpx), so a
   * drop costs sharpness and returns ~0 ms — measured again in pass 6 by pinning the scale
   * (`__MJ.quality.setScalePin`): 1.0 -> 0.55 (36 % of the pixels) moved frame p50 by +0.3 ms
   * (worse, within noise) and `render()` by +1.1 ms on a busier view. So the phone scaler is only
   * allowed to move when the frame is genuinely broken (`dropMs` 30 = missing every other vsync,
   * where the preset LADDER takes over at 33 ms anyway), instead of hunting 2.5 -> 1.25 on a run
   * whose median frame is 17.6 ms. The desktop preset keeps the authored 22 ms line.
   */
  dropMs: number;
  /**
   * Fixed physics step rate (Hz) this preset steps the simulation at: 120 everywhere except the
   * weak-Android/`Low` preset, which steps at 60.
   *
   * Why 60 is the single biggest lever on a tablet: the sim is a Jolt step per 1/120 s, so a
   * 60 Hz rAF frame owes 2 steps, and a frame that arrives late owes 3, 4, 5… Measured on the
   * Galaxy-Tab-A8-class profile (1280x800 dpr 2, Android UA, 8-10x CPU throttle, 40 s drive):
   * `jolt.Step` was 9-14 ms of a 58-96 ms frame with a mean of 3.85-3.90 steps per frame, pinned
   * on the `maxStepsPerFrame` 4 cap for 84-94 % of frames — the sim only advanced 33 ms of game
   * time per frame however late the frame was, i.e. the game ran at 0.30-0.68x real speed. One
   * 1/60 s step is the SAME sim time per step as two 1/120 s steps, so the same 4-step cap now
   * covers a 67 ms frame instead of a 33 ms one, and the step cap stops being the thing that
   * sets the game's speed. Handling is kept by dt-scaling every per-step constant in
   * src/truck.ts (`setTruckStepDt`), verified against the 120 Hz path in docs/PERF-pass7.md.
   *
   * `high` and `balanced` keep 120 (the desktop and the iPhone numbers are unchanged).
   */
  stepHz: number;
  /**
   * Is the dynamic-resolution drop probe allowed on this preset?
   *
   * `performance` sets it false. Measured twice on the 1280x800 dpr 2 tablet profile at 8x and
   * 10x throttle: the scaler probes 1.0 -> 0.9 (1280x800 -> 1152x720) at 7.4-8.6 s, marks the
   * drop `futile`, hands the pixels back at 10.4-11.6 s — 2 scale changes and one visible
   * pop-and-restore per run for 0 ms of frame time, because the frame is CPU-submission bound
   * (docs/PERF-pass6.md §3.1, docs/PERF-pass7.md §1). With the probe off the scale never moves:
   * the picture stays at the preset's own pixel ratio and the run reports 0 scale changes.
   */
  scaleProbe: boolean;
  /**
   * Detail budget rung for the scene the preset may hide (0 = everything, as authored;
   * 1 = the phone budget; 2 = the Low budget: lens/bolts/lights/lexan, the rim hardware and the
   * hidden chassis primitives). Applied by main.ts's applyDetailBudget().
   */
  detailLod: number;
  /**
   * Weld the meshes of a crush wreck that are provably identical into one mesh (`mergeWreck` in
   * src/crush.ts). Decided when the wreck attaches, so a preset change applies to wrecks built
   * afterwards.
   *
   * Pass 9 measured what this can and cannot weld, and the answer changed the design:
   *
   *   - The pass-7/8 version welded a whole wreck into ONE vertex-coloured mesh, assuming the
   *     wreck materials carry no texture. They do: every opaque wreck material in the shipped
   *     packs has an albedo `map` and a normal map with `color: #ffffff` (the paint and the
   *     lettering ARE the texture). Merged that way the Fargo pile rendered **chalk white** —
   *     no yellow taxis, no black trim. Screenshots: docs/PERF-pass9.md §2. That mode is GONE.
   *   - The weld is now by identical shader input (same class, colour, metalness/roughness and
   *     the same texture objects), which cannot change the picture, and it takes a Crown Vic
   *     wreck from 13 meshes to 6 (the 4 wheels and the 4 brakes weld each to one, the roof
   *     light bar + lights pair weld to one). The `cvpi_*` wreck is 8 meshes of 8 different
   *     textured materials and welds to nothing.
   *
   * `high` keeps the authored meshes untouched (the desktop frame is not draw-call bound).
   */
  wreckMerge: boolean;
  /**
   * May the four batched hub InstancedMeshes (src/truckMerge.ts `batchWheels`) cast into the key
   * light's shadow depth pass? `high: true` (the authored look), `balanced`/`performance: false`.
   *
   * Measured on the iPhone proxy (390x844 dpr 2, iPhone UA, `balanced` pinned, chase cam,
   * docs/PERF-pass11.md): the wheel batch is **116 476 of the shadow pass's 152 504 triangles**
   * — 76 % of the depth pass is four tyres' worth of 12-lug spindle hardware and rim barrels,
   * redrawn every `shadowEvery` frame into a 1024 px map where the truck's own shadow is a
   * blob a few hundred pixels across. It costs exactly 2 draw calls (4 -> 2, the two hub classes
   * that cast) and 67 948 triangles of the depth pass per shadow frame; the COLOUR pass is
   * untouched (same meshes, same triangles, same pixels — a wheel does not stop being drawn).
   *
   * The flag is applied by main.ts's applyDetailBudget(): an exact restore from `authoredCast`
   * (so a step back to `high` puts the built flags back) plus `forceShadowUpdate()` so the depth
   * map is refilled rather than left holding the last no-wheel map. Nothing is rebuilt, nothing
   * is allocated: a preset step is a flag write per mesh.
   */
  wheelShadow: boolean;
  /**
   * Most fixed physics steps ONE frame may run, whatever the catch-up budget says.
   *
   * The catch-up loop is a positive feedback loop on a device that is behind: a frame that
   * arrives 30 ms late owes 4 steps, those 4 steps cost ~10 ms at 4x CPU throttle, so the frame
   * leaves 10 ms later than it arrived and the next one owes 5 — measured on the iPhone proxy as
   * hitch records of 33-58 ms carrying 4-7 steps each (docs/PERF-pass6.md §3). The budget above
   * (`physicsBudgetMs`, `owedSteps`) bounds the TIME; this bounds the STEP COUNT, which is what
   * actually makes the debt spiral. `high` keeps 32 (a desktop never runs more than 3); the phone
   * presets get 4, which covers any frame up to 33 ms — i.e. every frame a phone in good standing
   * ever produces — and lets a genuinely stalled frame give up the excess instead of dragging
   * three more steps behind it.
   */
  maxStepsPerFrame: number;
}

export interface QualityTargets {
  renderer: THREE.WebGLRenderer;
  composer?: any;
  bloomPass?: any;
  smaaPass?: any;
  /** The post-processing graph (src/postFx.ts): the per-pass gate table lives there. */
  postFx?: any;
  crowdInstances?: THREE.InstancedMesh[];
  dust?: { max?: number; setCap?: (n: number) => void };
  shadowLights?: THREE.Light[];
  // ---- optional extras; safe to omit -------------------------------------
  /** Enables anisotropy capping (materials traversal) and shadow-light discovery. */
  scene?: THREE.Scene;
  /** Explicit anisotropy targets. Textures that exceed the preset cap are lowered. */
  textures?: THREE.Texture[];
  /** Explicit anisotropy targets (any material slot listed in TEXTURE_SLOTS). */
  materials?: THREE.Material[];
  /**
   * The object the shadow frustum follows when the preset sets `shadowFollow` (the truck).
   * Only its world position is read, once per frame.
   */
  followTarget?: { getWorldPosition?: (v: any) => any; position?: any };
}

export interface QualityOptions {
  /** Value of `?q=` (or a full `?q=low` string, or a preset name). Omit to read location. */
  urlParam?: string | null;
  /**
   * True when the caller already passed `preset.anisotropy` into assets.ts at load time.
   * Then the live anisotropy pass is skipped entirely (it would otherwise force one
   * full texture re-upload per changed texture).
   */
  anisotropyAtLoad?: boolean;
  /** Set false to own resync() yourself instead of letting the manager listen for resize. */
  trackResize?: boolean;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

/** Tuned for an RTX-class desktop at 1440p-4K. */
const HIGH: QualityPreset = {
  name: 'high',
  pixelRatioCap: 2,
  shadowMapSize: 4096,
  shadowsEnabled: true,
  bloom: true,
  bloomScale: 1,
  smaa: true,
  // the desktop-only post effects (see the field docs on QualityPreset)
  gtao: true,
  ssr: false,
  film: true,
  volumetric: true,
  crowdFraction: 1,
  anisotropy: 16,
  dynamicResolution: true,
  minScale: 0.75,
  maxScale: 1,
  // authored: full shadow field — but the box FOLLOWS the truck at 0.62 of the field extents, so
  // the same 4096 px map puts 1.6x the texels on the truck (72 texels/m against 44.5) and the
  // far half of the arena drops out of the depth pass. See the shadow note in the report.
  dustFraction: 1,
  shadowFrustum: 0.62,
  shadowFar: 1,
  shadowFollow: true,
  shadowEvery: 1,
  physicsBudgetMs: 120,
  terrainLod: 1,
  propCull: 0,
  // the desktop keeps every caster in the depth pass — the authored look, untouched
  shadowCull: 0,
  // a desktop frame owes 2 steps and never sees the cap; keeps the authored catch-up intact
  maxStepsPerFrame: 32,
  dropMs: 22,
  // the authored 120 Hz sim, the resolution probe, and every part drawn: nothing is hidden
  stepHz: 120,
  scaleProbe: true,
  detailLod: 0,
  // the desktop keeps the authored per-material wreck look (8-13 draws a wreck is free there)
  wreckMerge: false,
  // ...and the authored shadow casters: the wheel batch casts exactly as it was built to
  wheelShadow: true,
};

/**
 * iPhone 17 Pro / Pro Max on iOS 26 — the phone preset.
 *
 * Profiled on the iPhone proxy (390x844 dpr 2, iPhone UA, CDP CPU throttle 4-6x, driving run):
 * the frame is DRAW-CALL bound, not fill bound. `render()` alone was ~14.5 ms of a 27.7 ms frame
 * at 4x and the `renderer.info` counters read 491 draw calls / 2.0 M triangles, of which the
 * shadow pass was 241 calls / 694 k triangles and the truck alone 175 calls. So the numbers
 * below cut draw calls and triangles first:
 *
 *  - pixelRatioCap 2.5 (pass 4: 2.0, before that 1.0): the phone panel is a dpr-3 460 ppi
 *    screen, so a 1.0 cap rendered 390x844 backing pixels and let the compositor upscale them
 *    3x — the "blocky PS2" look. 2.5 is 975x2110 (5/6 of native, +56 % pixels over pass 4) and is
 *    what the dynamic scaler holds; minScale 0.5 bottoms out at 1.25, still above the 1.0 that
 *    shipped before pass 4, so the ladder can never land anywhere worse than what shipped. Fill
 *    rate is not what costs the frame here: measured on the proxy, dpr 1.0 -> 2.0 moves frame p50
 *    by 0.0 ms and render() by -0.3 ms (see docs/PERF-pass4.md), and the pass-5 sweep to native
 *    3.0 (2.96 Mpx) moves `render()` by 0.0 ms too (docs/PERF-pass5.md §3).
 *  - bloom OFF: UnrealBloom is 5 fullscreen passes (downsample chain, upsample chain, composite)
 *    on top of the render, for a look the phone screen barely shows.
 *  - SMAA OFF: 3 more fullscreen passes. `render()` skips the whole composer when bloom and SMAA
 *    are both off, so the phone pays zero post copies. (The phone gets MSAA from the context
 *    instead — see the `antialias` decision in main.ts — which is resolved in tile memory on
 *    iOS and costs no fullscreen pass at all.)
 *  - shadowFollow + shadowFrustum 0.35 + shadowFar 0.85: the key light's authored ortho box
 *    covers the whole 80 x 130 m field, so EVERY caster was inside it and the depth pass
 *    redrew the whole arena every frame. A box that follows the truck at 0.35 of the extents
 *    (16 x 25 m) culls the far wrecks and props out of the depth pass and puts the same 1024 px
 *    map at 3x the texel density where the camera actually looks. The light DIRECTION is
 *    untouched (light + target translate together), so the shading is identical.
 *  - shadowEvery 4: the depth pass is redrawn every fourth frame (a 3-frame-lagged shadow is
 *    invisible at 60 fps), and not at all while nothing that casts has moved (see shadowFrame()).
 *  - shadowMapSize 1024: 4x cheaper to render into and sample than the desktop 2048.
 *  - crowdFraction 0.22 (was 0.35): the crowd is 56-triangle instanced spectators, ~236 k
 *    triangles at 0.35. main.ts also splits the InstancedMesh into 8 angular buckets with real
 *    bounding spheres so the frustum can drop the two thirds of the bowl behind the camera.
 *  - dustFraction 0.5: half the dust pool (the CSS/dust cap needs `setCap` in dust.ts, see the
 *    PATCHES note in docs/PERF.md — until then main.ts just updates the pool at half rate).
 *  - anisotropy 16: the arena sets (mud, concrete, steel) are loaded at the hardware max of 16
 *    and the dirt/apron maps are authored at 8, so a cap of 8 was throwing the arena
 *    detail away and a cap of 16 gives it back without touching the dirt. It is a sampler
 *    state, not a pass — the phone frame is submission-bound, so the extra taps cost ~0 ms.
 */
const BALANCED: QualityPreset = {
  name: 'balanced',
  /**
   * 2.5 (was 2.0, pass 4, and 1.0 before that). The phone panel is dpr 3, so this is 5/6 of
   * native: 975 x 2110 = 2.06 Mpx instead of 780 x 1688 = 1.32 Mpx (+56 % pixels).
   *
   * Swept at 2.0 / 2.25 / 2.5 / 2.75 / 3.0 on the iPhone proxy at dpr 3 (docs/PERF-pass5.md §3):
   * NOTHING on this instrument scales with the cap — `render()` CPU 5.8-6.1 ms at 4x and
   * 11.8-12.1 ms at 6x, the gl.finish() GPU time 5.9-6.5 ms, frame p50 16.8-16.9 ms at 4x with
   * sim rate 0.999-1.001 and ZERO dropped time, from 1.32 Mpx up to native 2.96 Mpx. The proxy's
   * GPU (RTX 2060 SUPER) is not fill-bound, so it can neither confirm nor rule out a fill cost on
   * an A19 — native 3.0 is therefore UNMEASURED, not disproven.
   *
   * 2.5 is the highest value that leaves margin against the one cost that is unmeasurable here:
   * the frame is 16.9 ms p50 / 25.2 p95 at 4x, and the dynamic scaler's floor (minScale 0.5) is
   * 1.25 — still above the 1.0 that shipped before pass 4, so a phone that cannot hold 2.5 lands
   * on a resolution that is crisper than the old default, and the ladder still has `performance`
   * (cap 1.0) below it. Going to native 3.0 is a one-line change here or `__MJ.quality
   * .setPresetOverride({ pixelRatioCap: 3 })` on a real device.
   */
  pixelRatioCap: 2.5,
  shadowMapSize: 1024,
  shadowsEnabled: true,
  bloom: false,
  bloomScale: 0.5,
  smaa: false,
  // No composer on the phone at all, exactly as before: every post gate is off, so `usePost`
  // stays false and `render()` goes straight to `renderer.render()`. No new draw calls, no new
  // fullscreen passes, no new programs.
  gtao: false,
  ssr: false,
  film: false,
  volumetric: false,
  crowdFraction: 0.22,
  /**
   * 16 (was 8). 40 live textures sat exactly on the cap of 8, including the arena sets
   * `loadMaterials` uploads at `min(16, maxAnisotropy)`. The dirt colour/normal/rough maps are
   * authored at 8 and stay at 8 (`min(authored, cap)`). No new draw, no new pass: the write is
   * `texParameterf`, and a dpr sweep on this preset already showed the frame is not fill-bound.
   */
  anisotropy: 16,
  dynamicResolution: true,
  /**
   * 0.5 -> 0.6 (pass 6). The scaler's floor is a FLOOR ON HOW FAR THE PICTURE MAY POP: at 2.5 cap
   * the old 0.5 let a phone land on dpr 1.25, i.e. a quarter of the pixels it started with, and
   * the frame it bought back was worth ~0 ms (the phone frame is submission-bound: docs/
   * PERF-pass5.md §3 swept 1.32 -> 2.96 Mpx with `render()` flat at 5.8-6.1 ms). 0.6 floors the
   * phone at dpr 1.5 = 585 x 1266, still 2.25x the pixels of the pre-pass-4 1.0 default.
   */
  minScale: 0.6,
  maxScale: 1,
  // ---- shadow-pass levers: see the block comment above for the measurements ----
  dustFraction: 0.5,
  shadowFrustum: 0.35,
  shadowFar: 0.85,
  shadowFollow: true,
  shadowEvery: 4,
  /** 12 ms. Raising it to 16 (tried in pass 6 to lift the 6x-throttled sim rate) made the FRAME
   *  worse — 37 ms p50 and sim 0.822 against 29.8 / 0.914 at 12 — because the extra steps pushed
   *  the next frame over: the budget was never the limit, the scene cost was. Kept at 12. */
  physicsBudgetMs: 12,
  terrainLod: 1,
  /** 28 m (was 40). On the Allegiant chase view at 390x844 the 40 m radius was not binding:
   *  every wreck in the colour pass sat inside it, and the frame was 58 colour draws of which
   *  the wrecks past 28 m of the camera were 6 (52 draws once they dropped, shadow pass 87 → 81).
   *  At 32 m the same frame lost 0 draws — those wrecks were already out of the frustum — so 28
   *  is the first radius that gives the calls back. The truck, the rut mesh and the decals are
   *  not in this list. A wreck at 28 m is ~60 px on the 844 px viewport (the old 40 m line was
   *  42 px). Colliders are untouched — `group.visible` only. */
  propCull: 28,
  /** 15 m of the shadow box centre (`shadowCullRadius` clamps it to the box itself, which at
   *  shadowFrustum 0.35 is 16.1 m of inscribed radius — so the value is the one that binds).
   *  Measured on the Fargo pile frame: the depth pass is 94 calls / 503 716 tris of the frame's
   *  223 / 1 122 717 and the wreck meshes are 120 of its casters; only 8 of the 17 visible
   *  wrecks are inside 15 m of the truck, so the rest keep their contact blob and leave the
   *  depth pass. Colours, geometry, colliders and the crush model are untouched. */
  shadowCull: 15,
  // The phone frame is submission-bound, not fill-bound: a resolution drop buys ~0 ms here (see
  // the field comment). Only a frame that is missing every other vsync may start the walk down.
  dropMs: 30,
  // 4 -> 8 (pass 8). The cap is the spiral-of-death guard, and it is no longer what bounds the
  // catch-up loop: `PHYSICS_SHARE_MAX` (half of the frame's own interval, measured) does that, and
  // the steps a frame's own interval is worth always run underneath it. At 4 the cap was the last
  // thing holding the sim back on the throttled proxies once a frame got long: measured ploughing
  // Fargo's crush pile at 6x CPU throttle, 202 of 553 frames ran 1-2 steps of the 4 a 100 ms frame
  // owes (sim rate 0.90, 2.8 s of the 30 s run never simulated). 8 steps = 67 ms of sim at 120 Hz
  // and 133 ms at 60 Hz, i.e. it covers the whole MAX_ACC backlog (250 ms) with room to spare.
  maxStepsPerFrame: 8,
  // the phone keeps the 120 Hz sim (its numbers were measured there and it holds sim 0.99-1.00);
  // the resolution probe still runs on it, and its detail budget is the pass-6 phone rung
  stepHz: 120,
  scaleProbe: true,
  detailLod: 1,
  // Weld a wreck's identical-material meshes (see the field comment: the vertex-colour weld of
  // pass 7/8 is gone — it whitewashed the textured packs). Measured on the Fargo pile frame in
  // pass 9: it takes the Crown Vic wrecks from 10 draw calls to 7 and leaves the cvpi ones at 8.
  wreckMerge: true,
  /** 116 476 of the depth pass's 152 504 triangles are the four batched wheels: off on the phone
   *  presets (the colour pass still draws every one of them — see the field comment). */
  wheelShadow: false,
};

/** Weak Android / ?q=performance / GRAPHICS = Low: no post at all, 1x pixels, a quarter of the
 *  crowd, 512 shadows, a 60 Hz simulation step and the Low detail budget. */
const PERFORMANCE: QualityPreset = {
  name: 'performance',
  pixelRatioCap: 1,
  shadowMapSize: 512,
  shadowsEnabled: true,
  bloom: false,
  bloomScale: 0.5,
  smaa: false,
  // same rule as `balanced`: no post chain, no AO on the weak-phone preset
  gtao: false,
  ssr: false,
  film: false,
  volumetric: false,
  crowdFraction: 0.18,
  anisotropy: 2,
  dynamicResolution: true,
  minScale: 0.45,
  maxScale: 1,
  dustFraction: 0.35,
  shadowFrustum: 0.45,
  shadowFar: 0.8,
  shadowFollow: true,
  shadowEvery: 4,
  physicsBudgetMs: 10,
  terrainLod: 2,
  /** 40 m, the same radius as balanced (pass 9). The weak-Android preset had 70 — a wreck is
   *  8-10 draws there too and the phone already had to come down to 40 (see the field comment). */
  propCull: 40,
  /** 12 m: a 512 px depth map makes a 15-20 m wreck shadow a 2-3 px smudge, and the tablet has
   *  half the texels of the phone's 1024 map. Same rule as balanced (`shadowCullRadius`). */
  shadowCull: 12,
  // 4 -> 8 (pass 8): same reason as `balanced` — the share ceiling bounds the loop now, and at 4
  // a 100 ms frame on the throttled tablet proxies could only advance 67 ms of sim (measured
  // 6x: sim rate 0.75-0.90 with the cap hit on 60-70 % of frames).
  maxStepsPerFrame: 8,
  dropMs: 22,
  // 60 Hz sim (the tablet lever — see the field comment), and no resolution probe: measured 2
  // scale changes for 0 ms, docs/PERF-pass7.md
  stepHz: 60,
  scaleProbe: false,
  detailLod: 2,
  wreckMerge: true,
  /** same rule as `balanced`, on a 512 px depth map where a wheel's shadow is a smudge */
  wheelShadow: false,
};

/** Exported read-only table; pickPreset() returns copies so callers cannot mutate it. */
export const QUALITY_PRESETS: Record<QualityName, QualityPreset> = {
  high: HIGH,
  balanced: BALANCED,
  performance: PERFORMANCE,
};

const DEVICE_DEFAULT: Record<DeviceClass, QualityName> = {
  desktop: 'high',
  iphone: 'balanced',
  mobile: 'performance',
};

// ---------------------------------------------------------------------------
// Adaptive-resolution tuning
// ---------------------------------------------------------------------------

/**
 * The anisotropy rule three applies (WebGLTextures.setTextureParameters): the parameter is only
 * written for a mipmapped texture with a linear minification filter, and three's own enum values
 * are inlined here because this module imports three for TYPES only.
 */
const ANISO_NEAREST_FILTER = 1003;          // THREE.NearestFilter
const ANISO_LINEAR_MIP_MIN = 1008;          // THREE.LinearMipmapLinearFilter
const ANISO_NEAREST_MIP_MIN = 1005;         // THREE.NearestMipmapLinearFilter

const DROP_MS = 22;        // smoothed frame time above this = we are missing frames
const RAISE_MS = 14;       // smoothed frame time below this = clear headroom
/**
 * The scaler's SECOND, slower average. `emaMs` (alpha 0.12, ~8 frames) is what the drop verdict
 * used to run on alone, and at 60 Hz it is a hair-trigger: on the iPhone proxy a run whose MEDIAN
 * frame was 17.6 ms with a 29 ms p95 crossed 22 ms for a third of a second and lost two thirds of
 * its resolution (2.5 -> 1.25 in 1.8 s, the "quality jumps"). `slowMs` (alpha 0.03, ~33 frames =
 * 0.6 s) has to be over the line AS WELL, so a burst has to genuinely last before anything moves.
 * The pixels it protects are worth ~0 ms on a submission-bound frame (docs/PERF-pass6.md §4), so
 * the scaler only moves for a device whose STEADY frame time is over budget.
 */
const SLOW_ALPHA = 0.03;
const DROP_HOLD = 1.2;     // s of sustained slowness before dropping (was 0.35)
const RAISE_HOLD = 1.5;    // s of sustained headroom before raising
const PROBE_HOLD = 6.0;    // s pinned to the display cadence before probing upward (was 4: the
                           // probe is the other half of the "quality jumps" — it climbed back into
                           // the same overload that had just dropped it, over and over)
const MAX_PROBE_HOLD = 60; // s — backoff ceiling after a failed probe (was 30: bounded to one
                           // resolution step per minute even in the worst case, so the probe that
                           // climbs back never turns into a visible periodic re-size)
const DROP_STEP = 0.1;
const DROP_STEP_BAD = 0.15; // per-step drop while the average is under 30 fps
/**
 * Ceiling on a single drop. Was 0.3: a phone that missed a few frames went 1.0 -> 0.7 -> 0.5 in two
 * frames, which is the pop the player sees. One change is now at most 3 grid points (0.15), and
 * two changes can never land closer together than SCALE_MIN_DWELL — a device that really cannot
 * hold the resolution walks down over ~9 s instead of snapping there, and stops the moment its
 * steady frame time comes back under the line.
 */
const DROP_STEP_MAX = 0.15;
const DROP_BAD_MS = 33;
const RAISE_STEP = 0.1;
const SCALE_GRID = 0.05;
const DROP_COOLDOWN = 0.35;
const RAISE_COOLDOWN = 0.8;
/**
 * s — minimum time between ANY two scaler changes (down or up). With DROP_STEP_MAX 0.15 a 2.5x
 * phone that is genuinely over budget lands on its floor over ~9 s of steady slowness instead of
 * 1.8 s of pops; a device that is only briefly slow does not move at all.
 */
const SCALE_MIN_DWELL = 3.0;
/**
 * "Does resolution even matter on this device?" — the scaler has to PROVE it before it hunts.
 *
 * The first drop is a probe: DROP_PROBE_STEP (2 grid points, dpr 2.5 -> 2.25) — small enough to
 * be invisible. After the dwell the scaler compares the steady frame time against the one it had
 * before the drop. Unless the drop bought at least DROP_PAYOFF of it, resolution is NOT the lever
 * (the frame is submission-bound, not fill-bound) so the pixels are handed back and the scaler
 * stops trying while the device stays over the line (the verdict is only forgiven once the frame
 * comes back under it).
 *
 * Why: on the iPhone proxy the phone frame is draw-call bound — `render()` CPU is flat from 1.32
 * to 2.96 Mpx (docs/PERF-pass5.md §3) — so every drop cost the player sharpness and bought no
 * frames, and the scaler kept walking to its floor (measured: 2.5 -> 1.25 in two pops over 1.8 s
 * on a run whose MEDIAN frame was 17.6 ms). On a genuinely fill-bound device the probe pays and
 * the scaler behaves as before.
 */
const DROP_PROBE_STEP = 0.1;
const DROP_PAYOFF = 0.04;       // 4 % of the steady frame time, or the drop was not worth it
const EMA_ALPHA = 0.12;        // ~8-frame running average (was 0.08 = ~12)
const WARMUP = 1.2;        // s skipped after a preset change (shader/texture hitches)
const CAPPED_TOL = 1.03;   // "within 3% of the display cadence" = locked, no dropped frames

// ---------------------------------------------------------------------------
// Preset ladder (the fps monitor)
//
// Dynamic resolution alone cannot fix a phone that is 3x over budget: it bottoms out at
// minScale and the frame time stays high. This is the coarse control above it — step the
// whole preset down when the measured frame time will not come back, and step it up again
// only when there is real, *sustained* headroom. Down is 2 s above 33 ms (under 30 fps);
// up is 5 s below 20 ms (over 50 fps). A step-up that is immediately followed by a step-down
// doubles the next wait, so a phone that thermals in and out settles instead of flapping.
// ---------------------------------------------------------------------------

/** Presets in ascending cost order. */
const LADDER: QualityName[] = ['performance', 'balanced', 'high'];

/**
 * The most expensive preset the fps ladder may EVER pick for a device.
 *
 * The ladder used to walk the whole array on every device, so an iPhone that had been stepped
 * down to `balanced` and then measured < 20 ms for 5 s promoted itself to `high` — the DESKTOP
 * preset (dpr 2, bloom + SMAA on, full-field shadows). Measured on the iPhone proxy at 4x CPU
 * throttle: the run went from 78 draw calls / 480 k triangles to 208 / 1.2 M, frame p50 21.3 ms,
 * and then the ladder dropped it again 10 s later — a self-inflicted hitch every dwell window.
 * A device is only ever allowed to ladder UP TO its own default preset; above that is the
 * player's explicit choice (`?q=`, the URL param).
 */
const LADDER_CEILING: Record<DeviceClass, QualityName> = {
  desktop: 'high',
  iphone: 'balanced',
  mobile: 'balanced',       // weak Android starts on `performance` and may recover to `balanced`
};
const LADDER_DROP_MS = 33;       // running-average frame time above this = missing 30 fps
const LADDER_DROP_HOLD = 1;      // s it must stay there before we step the preset down
const LADDER_UP_MS = 20;         // measured frame time below this = 50 fps or better
const LADDER_UP_HOLD = 8;        // s it must stay there before stepping back up (was 5: a
                                 // 5 s window let a device that had just been stepped DOWN
                                 // for being slow climb straight back on its first quiet
                                 // patch — the flap the numbers below exist to stop)
const LADDER_UP_HOLD_MAX = 120;  // s — ceiling after repeated failed step-ups (was 60)
const LADDER_FLAP_WINDOW = 25;   // s — a drop this soon after an up counts as flapping (was 12:
                                 // the old window could miss a device that took 13 s to
                                 // remember it was slow)
const LADDER_MIN_DWELL = 15;     // s — minimum time between two preset changes, either way
const LADDER_DROP_HOLD_MAX = 24; // s — ceiling for the back-off on the drop verdict
const LADDER_SETTLE = 60;        // s of no change before the back-offs are forgiven
/**
 * s — NO ladder verdict at all while the boot is still settling.
 *
 * This was the actual trigger in the 6x-throttle measurement: the ladder stepped
 * `balanced -> performance` at t = 4.5 s, i.e. off the BOOT (first frames, the wreck attach,
 * the deferred GLB programs), not off steady-state gameplay. Measured with the ladder on:
 * sim rate 0.887 over 40 s and a 4.3 s frame; with the ladder held out of it and nothing else
 * changed: 0.989 and a 117 ms worst frame. A device that is genuinely too slow is still above
 * 30 fps-missing a second later — 6 s costs it four seconds.
 */
const LADDER_BOOT_QUIET = 6;
/**
 * How many times the ladder may step UP before it stops trying for the rest of the session.
 * A step-up that is followed by a step-down inside LADDER_FLAP_WINDOW is a flap: each one
 * doubles the evidence required for the next up-step, and after this many the device has
 * demonstrated (twice over) that it cannot hold the richer preset, so the ladder stays where
 * the measurements put it instead of re-testing every minute for the life of the page.
 */
const LADDER_MAX_FLAPS = 2;

/** Material slots that can carry a texture worth capping. */
const TEXTURE_SLOTS = [
  'map', 'normalMap', 'bumpMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'envMap',
  'emissiveMap', 'alphaMap', 'lightMap', 'specularMap', 'specularColorMap',
  'specularIntensityMap', 'displacementMap', 'clearcoatMap', 'clearcoatRoughnessMap',
  'clearcoatNormalMap', 'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap',
  'thicknessMap', 'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
];

// ---------------------------------------------------------------------------
// Small helpers (pure)
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function num(v: any, fallback: number): number {
  return typeof v === 'number' && isFinite(v) ? v : fallback;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Wall clock for the warm-up timings (no dependency on three). */
function perfNow(): number {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  } catch { /* ignore */ }
  return Date.now();
}

// ---------------------------------------------------------------------------
// URL parameter
// ---------------------------------------------------------------------------

/** Read `?q=` (or `?quality=`) out of a query string, or out of `location.search`. */
export function readQualityParam(search?: string | null): string | null {
  let s: string | null = null;
  if (typeof search === 'string') s = search;
  else if (typeof location !== 'undefined' && typeof location.search === 'string') s = location.search;
  if (!s) return null;
  const q = s.indexOf('?');
  const body = q >= 0 ? s.slice(q + 1) : s;
  const parts = body.split('&');
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].split('=');
    const k = safeDecode(kv[0] || '').trim().toLowerCase();
    if (k === 'q' || k === 'quality' || k === 'perf') {
      const v = safeDecode((kv[1] || '').replace(/\+/g, ' ')).trim();
      return v ? v : null;
    }
  }
  return null;
}

/** Map a raw `?q=` value onto a preset name (tolerant of aliases and junk). */
export function normalizeQualityName(raw?: string | null): QualityName | null {
  if (!raw) return null;
  let v = String(raw).trim().toLowerCase();
  // tolerate a whole query string being passed in ("?q=low")
  if (v.indexOf('=') >= 0 || v.indexOf('?') >= 0) {
    const parsed = readQualityParam(v);
    if (!parsed) return null;
    v = parsed.trim().toLowerCase();
  }
  if (!v) return null;
  if (v === 'auto' || v === 'default' || v === 'detect' || v === 'on' || v === '1') return null;
  if (v === 'high' || v === 'ultra' || v === 'max' || v === 'best' || v === 'quality' || v === 'full' || v === '2') return 'high';
  if (v === 'balanced' || v === 'medium' || v === 'med' || v === 'mid' || v === 'normal' || v === 'meduim') return 'balanced';
  if (v === 'performance' || v === 'perf' || v === 'low' || v === 'lowest' || v === 'lite' || v === 'fast' || v === 'potato' || v === 'min' || v === 'verylow' || v === '0') return 'performance';
  return null;
}

// ---------------------------------------------------------------------------
// The GRAPHICS setting (SETTINGS panel, src/tuningUi.ts) — Auto / Low / Medium / High
//
// A player-facing override that outranks the device-class pick and the fps ladder's CEILING.
// It is the same three presets the game already ships, named for a player instead of for a
// profile:  Auto = whatever detectDevice() picks (today's behaviour, and the default),  Low =
// `performance` (1x pixels, 60 Hz sim, Low detail budget),  Medium = `balanced` (the phone
// preset),  High = `high` (the desktop preset).
//
// Precedence: `?q=` (an explicit URL request, what the probes use) > this setting > device class.
// The ladder still runs above it — with the choice as its CEILING, so a player who forced High
// on a tablet can still be stepped DOWN if the device cannot hold it, but a player who forced
// Low is never promoted out of it (Low is the bottom rung, so the ladder is fully pinned).
// Nothing here imports three or touches the DOM: localStorage access is guarded, so a page with
// no storage (or a private mode that throws) just reads 'auto'.
// ---------------------------------------------------------------------------

export type GraphicsSetting = 'auto' | 'low' | 'medium' | 'high';

/** localStorage key. Same string the panel writes and main.ts reads at boot. */
export const GRAPHICS_KEY = 'mj-graphics-v1';

/** The four choices, in the order the SETTINGS panel draws them. */
export const GRAPHICS_OPTIONS: GraphicsSetting[] = ['auto', 'low', 'medium', 'high'];

/** Player-facing label per choice. */
export const GRAPHICS_LABELS: Record<GraphicsSetting, string> = {
  auto: 'Auto', low: 'Low', medium: 'Medium', high: 'High',
};

/** Which preset a choice forces; null = let the device class decide. */
const GRAPHICS_PRESET: Record<GraphicsSetting, QualityName | null> = {
  auto: null, low: 'performance', medium: 'balanced', high: 'high',
};

/** Tolerate anything in storage (or a probe) and land on a real choice. */
export function normalizeGraphics(raw?: string | null): GraphicsSetting {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'low' || v === 'performance' || v === 'perf' || v === '0') return 'low';
  if (v === 'medium' || v === 'med' || v === 'balanced' || v === 'mid' || v === 'normal' || v === '1') return 'medium';
  if (v === 'high' || v === 'ultra' || v === 'max' || v === '2') return 'high';
  return 'auto';
}

/** The stored choice ('auto' when there is no storage or nothing is saved). */
export function loadGraphicsSetting(): GraphicsSetting {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      return normalizeGraphics(localStorage.getItem(GRAPHICS_KEY));
    }
  } catch { /* private mode / no storage: the device default */ }
  return 'auto';
}

/** Preset a choice pins the game to (null for Auto = the device-class pick). */
export function graphicsToQuality(g: GraphicsSetting | string | null | undefined): QualityName | null {
  return GRAPHICS_PRESET[normalizeGraphics(g)] ?? null;
}

/** Fired after saveGraphicsSetting() wrote a NEW value (main.ts re-applies the preset). */
let graphicsListener: ((g: GraphicsSetting) => void) | null = null;
export function onGraphicsSettingChange(fn: ((g: GraphicsSetting) => void) | null): void {
  graphicsListener = typeof fn === 'function' ? fn : null;
}

/**
 * Persist a choice and tell whoever is listening (main.ts owns the live QualityManager, so it
 * is the one that actually re-applies). Returns the value that is now in effect.
 */
export function saveGraphicsSetting(next: GraphicsSetting | string | null | undefined): GraphicsSetting {
  const g = normalizeGraphics(next);
  try {
    if (typeof localStorage !== 'undefined' && localStorage) localStorage.setItem(GRAPHICS_KEY, g);
  } catch { /* ignore — the session still gets the value through the listener below */ }
  if (graphicsListener) {
    try { graphicsListener(g); } catch { /* never let a listener break a settings change */ }
  }
  return g;
}

// ---------------------------------------------------------------------------
// Device detection
// ---------------------------------------------------------------------------

/**
 * Classify the device for QUALITY purposes only — this never picks a rendering
 * engine (WebGL2 vs WebGPU is three's business) and never changes gameplay.
 *
 * Heuristics: iOS WebKit UA (iPhone/iPod/iPad, including iPadOS 13+ which reports a
 * Macintosh UA but has >1 touch point), then other mobile UAs / navigator.userAgentData
 * .mobile, then a coarse-pointer + small-screen fallback for browsers that hide
 * their UA (in-app WebViews, privacy browsers).
 */
export function detectDevice(): DeviceClass {
  const nav: any = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav) return 'desktop';

  const ua = String(nav.userAgent || '');
  const platform = String(nav.platform || '');
  const touch = num(nav.maxTouchPoints, 0);

  // ---- iOS family (all WebKit, all Safari-capped, all share the quality profile) ----
  if (/iPhone|iPod/i.test(ua)) return 'iphone';
  if (/iPad/i.test(ua)) return 'iphone';
  // iPadOS 13+ reports "MacIntel"/"Macintosh" — no Mac has a touch screen
  if (/Mac/i.test(platform) && touch > 1) return 'iphone';

  // ---- other mobile ----
  const uaMobile = /Android|Mobile|Silk|Kindle|Opera Mini|IEMobile|BlackBerry|Windows Phone|webOS/i.test(ua);
  const dataMobile = nav.userAgentData && nav.userAgentData.mobile === true;
  if (uaMobile || dataMobile) return 'mobile';

  // ---- heuristic fallback: touch-first + small screen ----
  try {
    let shortSide = 0;
    if (typeof screen !== 'undefined') {
      const sw = num(screen.width, 0);
      const sh = num(screen.height, 0);
      if (sw > 0 && sh > 0) shortSide = Math.min(sw, sh);
    }
    if (shortSide <= 0 && typeof window !== 'undefined') {
      shortSide = Math.min(num(window.innerWidth, 0), num(window.innerHeight, 0));
    }
    if (touch > 1 && shortSide > 0 && shortSide <= 900) return 'mobile';
    // coarse pointer + no hover on a small viewport = phone/tablet
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const coarse = window.matchMedia('(pointer: coarse)').matches;
      const hover = window.matchMedia('(hover: hover)').matches;
      if (coarse && !hover && shortSide > 0 && shortSide <= 900) return 'mobile';
    }
  } catch {
    /* ignore — fall through to desktop */
  }

  return 'desktop';
}

/** Resolve a preset for a device, honouring `?q=high|balanced|performance` (and aliases) and,
 *  under it, the persisted GRAPHICS setting (Auto = the device-class pick). */
export function pickPreset(device: DeviceClass, urlParam?: string | null, graphics?: string | null): QualityPreset {
  const wanted = normalizeQualityName(urlParam);
  if (wanted) return { ...QUALITY_PRESETS[wanted] };
  const forced = graphicsToQuality(graphics !== undefined && graphics !== null ? graphics : loadGraphicsSetting());
  if (forced) return { ...QUALITY_PRESETS[forced] };
  const name = DEVICE_DEFAULT[device] || 'high';
  return { ...QUALITY_PRESETS[name] };
}

// ---------------------------------------------------------------------------
// QualityManager
// ---------------------------------------------------------------------------

export class QualityManager {
  preset: QualityPreset;
  device: DeviceClass;

  private readonly t: QualityTargets;
  private readonly opts: QualityOptions;

  /** What the caller asked for (explicit name or URL value); null = device default. */
  private requested: string | null;
  /** Probe-only field override applied on top of every picked preset (see setPresetOverride). */
  private presetOverride: Record<string, any> | null = null;
  /** The player's GRAPHICS setting (SETTINGS panel). 'auto' = the device-class pick. */
  private graphics: GraphicsSetting = 'auto';

  // --- applied state -------------------------------------------------------
  private baseDpr = 1;
  private targetScale = 1;
  private appliedScale = 1;
  private appliedPr = 0;
  private appliedShadowSize = 0;

  // --- adaptive state -----------------------------------------------------
  private emaMs = 16.7;
  /** Second, slower average (SLOW_ALPHA): the drop verdict needs BOTH over DROP_MS. */
  private slowMs = 16.7;
  private vsyncMs = 16.7;
  private slowTime = 0;
  private fastTime = 0;
  private pinnedTime = 0;
  private cooldown = 0;
  private warmup = WARMUP;
  private probeHold = PROBE_HOLD;
  private clock = 0;
  private lastRaiseClock = -1e9;
  private frames = 0;
  /** How many times the dynamic-resolution scaler has moved the scale since boot (0 = stable). */
  private scaleChanges = 0;
  /** Drop-probe state machine: idle -> probing -> paid | futile (see DROP_PROBE_STEP). */
  private dropState: 'idle' | 'probing' | 'paid' | 'futile' = 'idle';
  private dropProbeMs = 0;      // the steady frame time the probe drop started from
  private dropProbeFrom = 0;    // the scale it started from (handed back when it does not pay)
  /** Clock (s) of the last dynamic-resolution change — the scaler's own dwell timer. */
  private scaleChangedAt = -1e9;

  // --- preset ladder state (the fps monitor) -------------------------------
  /** Accumulated s the frame time has stayed above LADDER_DROP_MS / below LADDER_UP_MS. */
  private ladderSlow = 0;
  private ladderFast = 0;
  /** How long the frame time must stay under LADDER_UP_MS before stepping up (backs off). */
  private ladderUpHold = LADDER_UP_HOLD;
  /** Mirror of ladderUpHold for the drop verdict: a step-down that was immediately followed by
   *  a step-up doubles the time the next drop has to be sustained for. */
  private ladderDropHold = LADDER_DROP_HOLD;
  private ladderUpClock = -1e9;
  private ladderDownClock = -1e9;
  /** True while the ladder itself is changing the preset (never counts as a user choice). */
  private inLadder = false;
  /** True when the preset was chosen explicitly (`?q=` or applyPreset(name)): ladder stays out. */
  private userForced = false;
  /** Clock (s) of the last ladder- or user-driven preset change — enforces LADDER_MIN_DWELL. */
  private ladderChangedAt = -1e9;
  /** How many times the ladder has changed the preset since boot (0 preset changes = no flap). */
  private ladderChanges = 0;
  /** Step-ups that were followed by a step-down inside LADDER_FLAP_WINDOW (see LADDER_MAX_FLAPS). */
  private ladderFlaps = 0;

  // --- captured shadow rig (once per light) --------------------------------
  /** The authored ortho extents of every shadow camera we own, so a preset can scale them. */
  private shadowCamOrig = new Map<any, { left: number; right: number; top: number; bottom: number; near: number; far: number }>();
  /**
   * Pre-allocated shadow depth targets, per light, keyed by their edge in px.
   *
   * A preset change used to dispose `shadow.map` and let three build a new depth target on the
   * next render (framebuffer + depth texture + the allocation that goes with them, on the frame
   * of the step). Every size this device's ladder can reach is now built ONCE behind the splash
   * (beginShadowWarm / endShadowWarm around a normal boot render) and a preset step only
   * re-points `shadow.map` at the matching target.
   */
  private shadowPool = new WeakMap<object, Map<number, any>>();
  /** The anisotropy each texture was authored with, so a step back up can restore it. */
  private anisoAuthored = new WeakMap<object, number>();
  /** shadowMap.enabled/autoUpdate/needsUpdate saved across a beginShadowWarm/endShadowWarm pair. */
  private shadowWarmSaved: { enabled: boolean; autoUpdate: boolean; needsUpdate: boolean } | null = null;
  /** TEXTURE_MAX_ANISOTROPY_EXT writes done (probe-visible: no re-upload on a preset step). */
  private anisoWrites = 0;
  /** The authored light/target positions + the direction between them (follow mode). */
  private shadowRigOrig = new Map<any, { pos: Float32Array; targetPos: Float32Array; dir: Float32Array; span: number }>();
  /** Frames since the shadow map was last re-rendered (the `shadowEvery` cadence). */
  private shadowTick = 0;
  /** True when the caller says nothing that casts a shadow has moved this frame. */
  private motion: boolean = true;
  /** True while the shadow map is being kept from an idle frame (menu / parked truck). */
  private shadowIdle = false;
  /** Called after every preset change (main.ts re-applies its detail budget from here). */
  private presetListener: (() => void) | null = null;

  // --- captured originals -------------------------------------------------
  private lights: THREE.Light[] | null = null;
  private lightOrig: boolean[] = [];
  private crowdOrig: number[] = [];
  private dustOrig: number | null = null;
  private bloomBaseStrength = NaN;

  // --- resize -------------------------------------------------------------
  private resizeHandler: (() => void) | null = null;
  private resyncQueued = false;

  constructor(targets: QualityTargets, opts: QualityOptions = {}) {
    this.t = (targets || ({} as QualityTargets));
    this.opts = opts || {};
    this.device = detectDevice();
    this.requested = opts && opts.urlParam !== undefined && opts.urlParam !== null
      ? String(opts.urlParam)
      : readQualityParam();
    // An explicit `?q=` means the player picked the preset: the fps ladder must not fight it.
    this.userForced = normalizeQualityName(this.requested) !== null;
    // ...and the GRAPHICS setting is the other player-facing override (see the GRAPHICS block).
    this.graphics = loadGraphicsSetting();
    this.preset = this.resolvePreset();
    this.applyPreset();
    this.attachResize();
    // The wreck-merge policy: src/crush.ts asks this manager, at the moment it BUILDS a wreck,
    // whether to weld its meshes into one vertex-coloured mesh (see `wreckMerge` in the preset).
    // Registered here rather than pushed from main.ts so the decision is a preset field — reading
    // `this` lazily means a ladder step, a GRAPHICS change and `setPresetOverride` all reach it.
    setWreckMergePolicy(() => this.wreckMerge);
  }

  // ------------------------------------------------------------------ apply

  /**
   * Apply a preset (by name) or re-apply the current one (no argument).
   * Resizes the pixel ratio, shadow maps, bloom/SMAA, crowd counts and anisotropy.
   */
  applyPreset(name?: string): void {
    if (name !== undefined && name !== null && String(name).trim() !== '') {
      this.requested = String(name);
      // An explicit request (player, probe, URL) outranks the fps ladder.
      if (!this.inLadder) this.userForced = true;
    }
    this.preset = this.resolvePreset();
    const p = this.preset;

    // fresh adaptive state: a preset change always starts at the full scale
    this.targetScale = 1;
    this.slowTime = 0;
    this.fastTime = 0;
    this.pinnedTime = 0;
    this.cooldown = 0.5;
    this.warmup = WARMUP;
    this.probeHold = PROBE_HOLD;
    // the slow average restarts from the fast one: a preset change WARMUP-skips the next second,
    // and carrying the pre-change average across it would decide the new tier from the old one's
    // frame time.
    this.slowMs = this.emaMs;
    this.scaleChangedAt = this.clock;
    this.dropState = 'idle';
    this.dropProbeMs = 0;
    this.ladderSlow = 0;
    this.ladderFast = 0;

    this.applyShadows();
    this.applyShadowCamera();
    this.applyShadowCadence(true);
    this.applyPost();
    this.applyCrowd();
    this.applyDust();
    this.applyAnisotropy();
    this.applyScale(true);
    if (this.presetListener) {
      try { this.presetListener(); } catch { /* never let a listener break a preset change */ }
    }
  }

  /** Shadow map size + castShadow + shadowMap.enabled. */
  private applyShadows(): void {
    const p = this.preset;
    const size = Math.max(256, Math.floor(num(p.shadowMapSize, 2048)));
    const lights = this.collectLights();

    for (let i = 0; i < lights.length; i++) {
      const l: any = lights[i];
      const sh: any = l && l.shadow;
      if (!sh) continue;

      if (this.lightOrig[i] === undefined) this.lightOrig[i] = l.castShadow === true;
      const wasCasting = this.lightOrig[i] === true;
      l.castShadow = p.shadowsEnabled !== false && wasCasting;

      if (!wasCasting) continue;
      this.applyShadowSize(l, sh, size);
    }
    if (lights.length > 0) this.appliedShadowSize = size;

    const r: any = this.t.renderer;
    if (r && r.shadowMap) {
      // only touch the global switch when we actually own a shadow light, or when the
      // preset wants shadows off (so a preset switch back on still works)
      if (lights.length > 0 || p.shadowsEnabled === false) {
        r.shadowMap.enabled = p.shadowsEnabled !== false;
      }
    }
  }

  /**
   * Point a light's shadow at the depth target for `size`.
   *
   * NO ALLOCATION when `size` has been prewarmed: the target is swapped in by reference and
   * three sees `shadow.map.width === shadow.mapSize` so it never calls setSize(). Only a size
   * that has never been seen (a probe's custom preset, or a target the pool has not met yet)
   * falls back to the old dispose-and-rebuild path — and the target three then builds is
   * captured into the pool for next time.
   */
  private applyShadowSize(l: any, sh: any, size: number): void {
    let pool = this.shadowPool.get(l);
    if (!pool) { pool = new Map(); this.shadowPool.set(l, pool); }
    // whatever is live right now belongs to the pool, keyed by its own edge
    const cur = sh.map;
    if (cur && typeof cur.width === 'number' && cur.width > 0) pool.set(cur.width, cur);
    if (sh.mapSize && typeof sh.mapSize.set === 'function') {
      if (sh.mapSize.x !== size || sh.mapSize.y !== size) sh.mapSize.set(size, size);
    }
    const warm = pool.get(size);
    if (warm && sh.map !== warm) {
      sh.map = warm;                     // reference swap: no dispose, no FBO rebuild
      sh.needsUpdate = true;             // the target may hold an older frame
      return;
    }
    if (warm) return;                    // already pointing at it
    // unknown size: the old path. `map = null` is what makes three build a new depth target.
    if (cur && typeof cur.dispose === 'function') {
      try { cur.dispose(); } catch { /* ignore */ }
    }
    sh.map = null;
    sh.needsUpdate = true;
  }

  /**
   * Build ONE depth target for every shadow size this device's ladder can reach, behind the
   * splash, so a preset step later never allocates a framebuffer or a depth texture.
   *
   * THREE PARTS, because the render has to be an ORDINARY `renderer.render()` from the frame
   * funnel. three's `shadowMap.render()` cannot be called on its own: `currentRenderState` is a
   * WebGLRenderer module-level that only `render()` sets, so calling it directly throws
   * "Cannot read properties of null (reading 'state')" — AFTER it has created and bound the new
   * depth target, which leaves the renderer with a shadow map as its current render target
   * (measured: `renderer.getRenderTarget()` = 512x512 for the rest of the session, and every
   * later screenshot of a frozen frame came back black).
   *
   *   tok = quality.beginShadowWarm(size)   // park the light on `size` with map = null
   *   render()                              // ANY normal render: three builds the target
   *   n   = quality.endShadowWarm(tok)      // capture it into the pool, put the light back
   */
  beginShadowWarm(size: number): { size: number; lights: any[]; saved: any[] } | null {
    const r: any = this.t.renderer;
    const sm: any = r && r.shadowMap;
    if (!sm) return null;
    const lights = this.collectLights();
    if (lights.length === 0) return null;
    const tok = { size, lights, saved: [] as any[] };
    for (let i = 0; i < lights.length; i++) {
      const l: any = lights[i];
      const sh: any = l && l.shadow;
      if (!sh || !sh.mapSize) continue;
      let pool = this.shadowPool.get(l);
      if (!pool) { pool = new Map(); this.shadowPool.set(l, pool); }
      const savedMap = sh.map;
      if (savedMap && typeof savedMap.width === 'number' && savedMap.width > 0) pool.set(savedMap.width, savedMap);
      if (pool.has(size)) continue;                     // already warm: nothing to build
      tok.saved.push({
        l, sh, mapSize: num(sh.mapSize.x, 0) || size, map: savedMap,
        autoUpdate: sh.autoUpdate, needsUpdate: sh.needsUpdate,
      });
      sh.mapSize.set(size, size);
      sh.map = null;                                    // three builds a fresh target on next render
      sh.needsUpdate = true;
    }
    if (tok.saved.length === 0) return null;            // nothing to do for this size
    this.shadowWarmSaved = { enabled: sm.enabled, autoUpdate: sm.autoUpdate, needsUpdate: sm.needsUpdate };
    sm.enabled = true;
    sm.autoUpdate = true;
    sm.needsUpdate = true;
    return tok;
  }

  /** Capture the targets `beginShadowWarm` built (via a normal render) and restore the lights. */
  endShadowWarm(tok: { size: number; lights: any[]; saved: any[] } | null): number {
    const r: any = this.t.renderer;
    const sm: any = r && r.shadowMap;
    const prev = this.shadowWarmSaved;
    this.shadowWarmSaved = null;
    if (!tok) return 0;
    let built = 0;
    for (let i = 0; i < tok.saved.length; i++) {
      const s = tok.saved[i];
      const pool = this.shadowPool.get(s.l);
      if (s.sh.map && s.sh.map.width === tok.size) {
        if (pool) pool.set(tok.size, s.sh.map);
        built++;
      }
      s.sh.mapSize.set(s.mapSize, s.mapSize);
      s.sh.map = s.map || (pool ? pool.get(s.mapSize) : null) || null;
      s.sh.needsUpdate = true;
      if (s.autoUpdate !== undefined) s.sh.autoUpdate = s.autoUpdate;
    }
    if (sm) {
      sm.enabled = prev ? prev.enabled : true;
      sm.autoUpdate = prev ? prev.autoUpdate : true;
      sm.needsUpdate = true;                            // the live map must be redrawn next frame
    }
    return built;
  }

  /**
   * Every shadow map edge the fps ladder could ask for from the preset that is live now: this
   * preset, plus every preset the ladder may step to (its own LADDER_CEILING, and the user's
   * explicit choice never ladders at all).
   */
  ladderShadowSizes(): number[] {
    const sizes: number[] = [];
    const add = (name: string) => {
      const pre = QUALITY_PRESETS[name as QualityName];
      if (!pre) return;
      const s = Math.max(256, Math.floor(num(pre.shadowMapSize, 2048)));
      if (sizes.indexOf(s) < 0) sizes.push(s);
    };
    add(this.preset.name);
    if (!this.userForced) {
      const i = LADDER.indexOf(this.preset.name as QualityName);
      const ceiling = LADDER.indexOf(this.ceilingFor());
      if (i >= 0) {
        for (let k = 0; k < LADDER.length; k++) {
          if (k <= i || k <= ceiling) add(LADDER[k]);
        }
      }
    }
    return sizes;
  }

  /**
   * Warm the other ladder-reachable tiers' shader programs behind the splash...
   *
   * ...but only the tiers that can actually compile anything. Measured first: `balanced` and
   * `performance` are both shadows-on, bloom-off, SMAA-off, so they compile the SAME programs —
   * `renderer.info.programs` reads 49 before and 49 after a step (and 78 -> 78 with the boot
   * warm-up below). The only preset field that can change a materials DEFINE is `shadowsEnabled`
   * (three rebuilds every material program when `shadowMap.enabled` flips); bloom/SMAA are the
   * composer's own passes, whose programs the first post-processed frame at boot compiles, and
   * `terrainLod` / `propCull` / `crowdFraction` / `dustFraction` / `anisotropy` / `pixelRatioCap`
   * change no program at all.
   *
   * So the loop below compiles only when a reachable tier differs from the live one in
   * `shadowsEnabled`, and it is a no-op (0 programs, ~0 ms) for every shipped preset pair. Doing
   * an unconditional `renderer.compile()` for the other tiers cost 46 ms of boot and 27 extra
   * programs on the phones for free — `compile()` walks objects the detail budget has hidden and
   * the frame never draws.
   */
  prewarmShaderVariants(camera?: any): { compiled: number; ms: number; tiers: string[] } {
    const t0 = perfNow();
    const r: any = this.t.renderer;
    const scene: any = this.t.scene;
    const out = { compiled: 0, ms: 0, tiers: [] as string[] };
    if (!r || !scene || typeof r.compile !== 'function' || !camera) return out;
    const before = r.info && r.info.programs ? r.info.programs.length : 0;
    const live = this.preset;
    const ceiling = LADDER.indexOf(this.ceilingFor());
    const cur = LADDER.indexOf(live.name as QualityName);
    const savedShadow = r.shadowMap ? r.shadowMap.enabled : undefined;
    for (let k = 0; k < LADDER.length; k++) {
      const name = LADDER[k];
      if (name === live.name) continue;
      if (k > Math.max(ceiling, cur >= 0 ? cur : 0)) continue;      // unreachable on this device
      const pre = QUALITY_PRESETS[name as QualityName];
      if (!pre) continue;
      // the ONLY preset field that changes a material program
      if ((pre.shadowsEnabled !== false) === (live.shadowsEnabled !== false)) continue;
      try {
        if (r.shadowMap) r.shadowMap.enabled = pre.shadowsEnabled !== false;
        this.preset = { ...pre };
        r.compile(scene, camera);
        out.tiers.push(name);
      } catch { /* ignore */ }
    }
    // restore
    this.preset = live;
    if (r.shadowMap && savedShadow !== undefined) r.shadowMap.enabled = savedShadow;
    if (out.tiers.length > 0) {
      try { if (this.presetListener) this.presetListener(); } catch { /* ignore */ }
    }
    const after = r.info && r.info.programs ? r.info.programs.length : 0;
    out.compiled = Math.max(0, after - before);
    out.ms = Math.round((perfNow() - t0) * 10) / 10;
    return out;
  }

  /**
   * Scale the shadow camera's ortho box + far plane from the preset, and (when the preset asks
   * for it) park that box on the followed object. The light DIRECTION never changes: the light
   * and its target are translated together, so the shading is bit-identical to the authored rig
   * — only which casters are inside the depth pass changes.
   *
   * Why this is the biggest single phone lever on the shadow pass: the authored frustum covers
   * the whole 80 x 130 m dirt field (left/right +-46, top/bottom +-72, far 170), so every one of
   * the ~390 shadow casters is inside it and the depth pass redraws the entire arena every
   * frame. A phone preset with shadowFollow + shadowFrustum 0.35 renders a 32 x 50 m box around
   * the truck instead: the same 1024 px map then has 3.2x the texel density (a crisper truck
   * shadow than the full-field 2048 desktop map) for a fraction of the casters.
   */
  private applyShadowCamera(): void {
    const p = this.preset;
    const lights = this.collectLights();
    if (lights.length === 0) return;
    const k = clamp(num(p.shadowFrustum, 1), 0.05, 4);
    const farK = clamp(num(p.shadowFar, 1), 0.1, 4);
    const follow = p.shadowFollow === true;

    for (let i = 0; i < lights.length; i++) {
      const l: any = lights[i];
      const sh: any = l && l.shadow;
      const cam: any = sh && sh.camera;
      if (!cam) continue;

      let orig = this.shadowCamOrig.get(l);
      if (!orig) {
        orig = {
          left: num(cam.left, -46), right: num(cam.right, 46),
          top: num(cam.top, 72), bottom: num(cam.bottom, -72),
          near: num(cam.near, 1), far: num(cam.far, 170),
        };
        this.shadowCamOrig.set(l, orig);
      }

      const wantL = orig.left * k, wantR = orig.right * k;
      const wantT = orig.top * k, wantB = orig.bottom * k;
      const wantNear = orig.near;
      const wantFar = orig.far * farK;
      if (cam.left !== wantL || cam.right !== wantR || cam.top !== wantT || cam.bottom !== wantB
        || cam.near !== wantNear || cam.far !== wantFar) {
        cam.left = wantL; cam.right = wantR; cam.top = wantT; cam.bottom = wantB;
        cam.near = wantNear; cam.far = wantFar;
        try { cam.updateProjectionMatrix(); } catch { /* ignore */ }
      }

      // ---- origin rig (for follow mode) ----
      let rig = this.shadowRigOrig.get(l);
      if (!rig) {
        const tp: any = l.target;
        const lp = l.position;
        const tpos = tp && tp.position ? tp.position : { x: 0, y: 0, z: 0 };
        const dx = tpos.x - lp.x, dy = tpos.y - lp.y, dz = tpos.z - lp.z;
        const span = Math.hypot(dx, dy, dz) || 1;
        rig = {
          pos: new Float32Array([lp.x, lp.y, lp.z]),
          targetPos: new Float32Array([tpos.x, tpos.y, tpos.z]),
          dir: new Float32Array([dx / span, dy / span, dz / span]),
          span,
        };
        this.shadowRigOrig.set(l, rig);
      }
      if (!follow) this.parkShadowRig(l, rig, rig.targetPos[0], rig.targetPos[1], rig.targetPos[2]);
    }
    if (!follow) this.updateShadowCamera();
  }

  /** Translate a light + its target so the shadow box is centred on (x, y, z), direction kept. */
  private parkShadowRig(l: any, rig: { dir: Float32Array; span: number; pos: Float32Array; targetPos: Float32Array }, x: number, y: number, z: number): void {
    // The contact shadow lands down-light of the root, not on it. A phone box only
    // ±16 m wide clips that blob off the map when the sun is low, and the dirt then
    // has no truck shadow at all. Shift the box a couple of metres along the ray.
    const hx = rig.dir[0], hz = rig.dir[2];
    const hlen = Math.hypot(hx, hz) || 1;
    const shift = 4.6;
    x += (hx / hlen) * shift;
    z += (hz / hlen) * shift;
    // the box's centre, recorded for `shadowAnchor()` (the distance cull in main.ts reads it)
    this.shadowCentre.x = x; this.shadowCentre.y = y; this.shadowCentre.z = z;
    const dx = rig.dir[0], dy = rig.dir[1], dz = rig.dir[2];
    const span = rig.span;
    const wantLX = x - dx * span, wantLY = y - dy * span, wantLZ = z - dz * span;
    if (Math.abs(l.position.x - wantLX) > 1e-4 || Math.abs(l.position.y - wantLY) > 1e-4 || Math.abs(l.position.z - wantLZ) > 1e-4) {
      l.position.set(wantLX, wantLY, wantLZ);
    }
    const t: any = l.target;
    if (!t) return;
    const tp = t.position;
    if (tp && (Math.abs(tp.x - x) > 1e-4 || Math.abs(tp.y - y) > 1e-4 || Math.abs(tp.z - z) > 1e-4)) {
      tp.set(x, y, z);
    }
    // The target is NOT in the scene graph (the arena adds only the light), so nothing else
    // refreshes its world matrix — without this the shadow camera keeps looking at (0, 0, 0)
    // and the frustum never follows. updateMatrix() first: a parked target (matrixAutoUpdate
    // false) would otherwise hand updateMatrixWorld the stale matrix.
    try {
      if (typeof t.updateMatrix === 'function') t.updateMatrix();
      t.matrixWorldNeedsUpdate = true;
      if (typeof t.updateMatrixWorld === 'function') t.updateMatrixWorld(true);
    } catch { /* ignore */ }
  }

  /** Per-frame follow: keep the (scaled) shadow box on the follow target. */
  private updateShadowCamera(): void {
    if (this.preset.shadowFollow !== true) return;
    const tgt: any = this.t.followTarget;
    if (!tgt) return;
    const pos = tgt.position;
    if (!pos || !isFinite(pos.x) || !isFinite(pos.y) || !isFinite(pos.z)) return;
    const lights = this.collectLights();
    for (let i = 0; i < lights.length; i++) {
      const l: any = lights[i];
      const rig = this.shadowRigOrig.get(l);
      if (!rig) continue;
      this.parkShadowRig(l, rig, pos.x, pos.y, pos.z);
    }
  }

  /**
   * Tell the manager whether anything that casts a shadow moved this frame. When nothing did
   * (the menu's beauty orbit, a parked truck) the whole depth pass is skipped: measured 241 of
   * the frame's 490 draw calls and 694 k of its 2.0 M triangles. Default true, so a caller that
   * never calls this keeps the authored per-frame updates.
   */
  noteMotion(moving: boolean): void {
    this.motion = moving !== false;
  }

  /** Register a callback fired after every preset change (used for the truck detail budget). */
  setPresetListener(fn: (() => void) | null): void {
    this.presetListener = typeof fn === 'function' ? fn : null;
  }

  /** `shadowEvery` cadence: re-render the depth pass every N frames instead of every frame. */
  private applyShadowCadence(force = false): void {
    const r: any = this.t.renderer;
    if (!r || !r.shadowMap) return;
    const every = Math.max(1, Math.floor(num(this.preset.shadowEvery, 1)));
    if (this.preset.shadowsEnabled === false) return;
    if (every <= 1) {
      // back to the authored behaviour
      r.shadowMap.autoUpdate = true;
      r.shadowMap.needsUpdate = false;
      return;
    }
    if (force) {
      r.shadowMap.autoUpdate = false;
      r.shadowMap.needsUpdate = true;
      this.shadowTick = 0;
    }
  }

  /**
   * Patch the live preset's fields (probe hook: the pixel-ratio sweep drives `pixelRatioCap`
   * through this). `null` clears it. Only the fields the caller passes are overridden, on top
   * of whatever pickPreset() returns, so a step through the ladder keeps the patch.
   */
  setPresetOverride(patch: Record<string, any> | null): void {
    this.presetOverride = patch && typeof patch === 'object' ? { ...patch } : null;
    try { this.applyPreset(); } catch { /* ignore */ }
  }

  /** The preset the current request/device resolves to, with any probe override applied. */
  private resolvePreset(): QualityPreset {
    const base = pickPreset(this.device, this.requested, this.graphics);
    return this.presetOverride ? { ...base, ...this.presetOverride } as QualityPreset : base;
  }

  /**
   * What the player's GRAPHICS setting currently says ('auto' = the device-class pick).
   * The SETTINGS panel shows the preset this ends up as (see featureState().preset).
   */
  get graphicsSetting(): GraphicsSetting {
    return this.graphics;
  }

  /**
   * The most expensive preset the fps ladder may step UP to: the GRAPHICS choice when the player
   * made one, else the device class's own default (see LADDER_CEILING).
   */
  private ceilingFor(): QualityName {
    const forced = graphicsToQuality(this.graphics);
    if (forced) return forced;
    return LADDER_CEILING[this.device] ?? 'high';
  }

  /**
   * Change the GRAPHICS setting live (SETTINGS panel / `__MJ.setGraphics`). Re-resolves and
   * re-applies the preset — pixel ratio, shadow map, shadow cadence, crowd, dust, anisotropy,
   * detail budget (through the preset listener) — and restarts the ladder's dwell window so a
   * verdict taken against the old preset cannot move the new one.
   *
   * Ignored while an explicit `?q=` is in the URL: that is the probe's override and outranks
   * the panel.
   */
  setGraphics(next: GraphicsSetting | string | null | undefined): GraphicsSetting {
    const g = normalizeGraphics(next);
    this.graphics = g;
    if (!this.userForced) {
      this.ladderSlow = 0;
      this.ladderFast = 0;
      this.ladderChangedAt = this.clock;
      this.applyPreset();
    }
    return g;
  }

  /** One call per frame (from update()): advance the shadow cadence + follow the truck. */
  private shadowFrame(): void {
    const r: any = this.t.renderer;
    if (!r || !r.shadowMap) return;
    if (this.preset.shadowsEnabled === false) { r.shadowMap.autoUpdate = true; return; }
    const every = Math.max(1, Math.floor(num(this.preset.shadowEvery, 1)));
    // A following frustum has to be moved every frame (the light itself does not move the
    // shading: direction is preserved) — the cadence below decides when the map is redrawn.
    if (this.preset.shadowFollow === true) this.updateShadowCamera();

    if (this.motion === false) {
      // nothing that casts a shadow moved: keep the last depth map (the menu, a parked truck).
      // One redraw when we first go idle, so the map matches the settled scene.
      r.shadowMap.autoUpdate = false;
      if (!this.shadowIdle) {
        this.shadowIdle = true;
        r.shadowMap.needsUpdate = true;
        this.shadowTick = 0;
      }
      return;
    }
    this.shadowIdle = false;
    if (every > 1) {
      r.shadowMap.autoUpdate = false;
      this.shadowTick++;
      if (this.shadowTick >= every) {
        this.shadowTick = 0;
        r.shadowMap.needsUpdate = true;
      }
    } else {
      r.shadowMap.autoUpdate = true;
    }
  }

  /** Ask three for a fresh shadow map on the next render (e.g. leaving the menu). */
  forceShadowUpdate(): void {
    const r: any = this.t.renderer;
    if (r && r.shadowMap) r.shadowMap.needsUpdate = true;
    this.shadowTick = 0;
    this.shadowIdle = false;
  }

  /** bloom / SMAA toggles and the bloom strength + target-size scale. */
  private applyPost(): void {
    const p = this.preset;
    const bloom: any = this.t.bloomPass;
    if (bloom && typeof bloom === 'object') {
      if (isNaN(this.bloomBaseStrength)) {
        this.bloomBaseStrength = num(bloom.strength, NaN);
      }
      const scale = num(p.bloomScale, 1) > 0 ? num(p.bloomScale, 1) : 1;
      if (!isNaN(this.bloomBaseStrength)) {
        bloom.strength = this.bloomBaseStrength * scale;
      }
      bloom.enabled = p.bloom !== false;
    }
    const smaa: any = this.t.smaaPass;
    if (smaa && typeof smaa === 'object') {
      smaa.enabled = p.smaa !== false;
    }
    // ---- the per-pass gate table (src/postFx.ts) -------------------------------------------
    // Same policy, pushed in one call: booleans and numbers, so a preset step (the fps ladder,
    // the GRAPHICS setting) cannot allocate or rebuild a render target.
    const fx: any = this.t.postFx;
    if (fx && typeof fx.applyGates === 'function') {
      try {
        fx.applyGates({
          gtao: p.gtao === true,
          ssr: p.ssr === true,
          bloom: p.bloom !== false,
          film: p.film === true,
          smaa: p.smaa !== false,
          volumetric: p.volumetric === true,
          bloomScale: num(p.bloomScale, 1),
        });
      } catch { /* never let a gate break a preset step */ }
    }
  }

  /**
   * InstancedMesh.count = floor(original * crowdFraction), original captured once.
   * The far bowl is one InstancedBufferGeometry (not an InstancedMesh) so the same
   * fraction has to land on `geometry.instanceCount`, or the upper deck stays at
   * desktop density on the phone. Seats are stride-ordered so the prefix that
   * survives is still a full ring, not the first corner of each sector.
   */
  private applyCrowd(): void {
    const list = this.t.crowdInstances;
    if (!Array.isArray(list)) return;
    const f = clamp(num(this.preset.crowdFraction, 1), 0, 1);
    for (let i = 0; i < list.length; i++) {
      const m: any = list[i];
      if (!m) continue;
      if (m.isInstancedMesh === true) {
        const c = Math.floor(num(m.count, 0));
        if (this.crowdOrig[i] === undefined) this.crowdOrig[i] = c;
        const orig = this.crowdOrig[i];
        const next = Math.max(0, Math.min(orig, Math.floor(orig * f)));
        if (m.count !== next) m.count = next;
        continue;
      }
      const geo: any = m.geometry;
      if (!geo || geo.isInstancedBufferGeometry !== true || typeof geo.instanceCount !== 'number') continue;
      if (this.crowdOrig[i] === undefined) this.crowdOrig[i] = Math.floor(geo.instanceCount);
      const orig = this.crowdOrig[i];
      const next = Math.max(0, Math.min(orig, Math.floor(orig * f)));
      if (geo.instanceCount !== next) geo.instanceCount = next;
    }
  }

  /** Dust pool cap, when the object exposes one (dust.ts currently does not — see PERF.md). */
  private applyDust(): void {
    const d: any = this.t.dust;
    if (!d || typeof d !== 'object') return;
    // dustFraction when the preset has one, else the crowd fraction (older presets/probes)
    const f = clamp(num(this.preset.dustFraction, num(this.preset.crowdFraction, 1)), 0, 1);
    const cur = num(d.max, NaN);
    if (this.dustOrig === null && !isNaN(cur)) this.dustOrig = cur;
    const cap = this.dustOrig === null ? NaN : Math.max(0, Math.round(this.dustOrig * f));
    if (typeof d.setCap === 'function') {
      if (!isNaN(cap)) {
        try { d.setCap(cap); } catch { /* ignore */ }
      }
      return;
    }
    if (!isNaN(cap) && d.max !== cap) {
      try { d.max = cap; } catch { /* readonly in practice: ignore */ }
    }
  }

  /**
   * Cap texture anisotropy at preset.anisotropy (never raise it above what the asset was
   * authored with).
   *
   * THE LADDER-STEP STUTTER LIVED HERE. three applies TEXTURE_MAX_ANISOTROPY_EXT only inside
   * `uploadTexture()`, and `anisotropy` is part of three's texture CACHE KEY
   * (`WebGLTextures.getTextureCacheKey`), so changing it on a live texture means a brand new GL
   * texture and a full image upload — `needsUpdate = true` was the only lever. Measured on the
   * iPhone proxy at 6x CPU throttle, `balanced -> performance` (cap 8 -> 2, 26 textures above
   * the new cap): 26 `texSubImage2D` calls costing **4.2 s of GL time inside one frame**, a
   * 4.4 s frame interval and a sim rate of 0.15 across the step window.
   *
   * The parameter itself is a two-instruction sampler state write. So: write it directly through
   * three's own state cache (`renderer.state.bindTexture` + `gl.texParameterf`), keep
   * `texture.anisotropy` in sync for any LATER real upload, and update three's cached value
   * (`properties.get(tex).__currentAnisotropy`) so the next upload does not think it is stale.
   * Nothing is re-uploaded, nothing is reallocated: the pass costs one texParameterf per texture
   * (~0.01 ms) instead of 160 ms of image traffic each.
   *
   * The authored value is remembered per texture, so stepping the preset back up RESTORES the
   * ground detail. The old pass was a one-way ratchet: after one step to `performance` the dirt
   * stayed at anisotropy 2 for the rest of the session whatever the ladder did afterwards.
   */
  private applyAnisotropy(): void {
    if (this.opts.anisotropyAtLoad === true) return;
    let cap = Math.max(1, Math.floor(num(this.preset.anisotropy, 16)));
    const r: any = this.t.renderer;
    let hwMax = 16;
    try {
      if (r && r.capabilities && typeof r.capabilities.getMaxAnisotropy === 'function') {
        const maxA = r.capabilities.getMaxAnisotropy();
        if (typeof maxA === 'number' && maxA >= 1) hwMax = Math.floor(maxA);
      }
    } catch { /* ignore */ }
    cap = Math.min(cap, hwMax);

    const textures = this.collectTextures();
    for (let i = 0; i < textures.length; i++) {
      const t: any = textures[i];
      if (!t || typeof t.anisotropy !== 'number') continue;
      let orig = this.anisoAuthored.get(t);
      if (orig === undefined) {
        orig = Math.max(1, Math.floor(t.anisotropy));
        this.anisoAuthored.set(t, orig);
      }
      const want = Math.min(orig, cap);
      if (t.anisotropy === want) continue;
      t.anisotropy = want;
      // render targets (the PMREM env map, the bloom mips) never carry the extension in a way
      // three samples differently, and they are not uploaded from an image at all
      if (t.isRenderTargetTexture === true) continue;
      if (!this.setAnisotropyOnGPU(t, want, hwMax)) {
        // No direct-GL path: the texture has no GL object yet. If its IMAGE has not arrived
        // either, do nothing at all — the loader marks it for upload when it lands and it then
        // uploads with `t.anisotropy` (already the capped value). Marking an image-less texture
        // is what produced 22 "Texture marked for update but no image data found" warnings on
        // every phone boot, for textures that were going to upload correctly anyway.
        if (t.image) t.needsUpdate = true;
      }
    }
  }

  /**
   * Write TEXTURE_MAX_ANISOTROPY_EXT on an already-uploaded texture, through three's own state
   * cache so the renderer's binding table stays truthful. Returns false when there is no GL
   * texture to talk to (the caller then falls back to a re-upload).
   *
   * `state.bindTexture` is what keeps the cache honest: three compares its cached binding per
   * texture unit, so binding through it means the next draw that wants a different texture
   * rebinds as usual. A bare `gl.bindTexture` would desync the cache and sample the wrong image.
   */
  private setAnisotropyOnGPU(t: any, value: number, hwMax: number): boolean {
    const r: any = this.t.renderer;
    if (!r) return false;
    let gl: any = null;
    try { gl = typeof r.getContext === 'function' ? r.getContext() : null; } catch { /* ignore */ }
    const state: any = r.state;
    const props: any = r.properties;
    if (!gl || !state || typeof state.bindTexture !== 'function' || !props || typeof props.get !== 'function') return false;

    // three's own gate: anisotropy only applies to a mipmapped, linear-minified texture.
    // Anything else ignores the parameter, so there is nothing to write AND nothing to re-upload
    // (the old code re-uploaded these too).
    if (t.magFilter === ANISO_NEAREST_FILTER) return true;
    if (t.minFilter !== ANISO_LINEAR_MIP_MIN && t.minFilter !== ANISO_NEAREST_MIP_MIN) return true;

    let ext: any = null;
    try {
      if (r.extensions && typeof r.extensions.has === 'function'
        && r.extensions.has('EXT_texture_filter_anisotropic') === true) {
        ext = r.extensions.get('EXT_texture_filter_anisotropic');
      }
    } catch { /* ignore */ }
    if (!ext) return true;                       // the device has no anisotropic filtering at all

    const tp = props.get(t);
    const glTex = tp && tp.__webglTexture;
    if (!glTex) return false;                    // not uploaded yet: let three do it

    let target = gl.TEXTURE_2D;
    if (t.isCubeTexture === true) target = gl.TEXTURE_CUBE_MAP;
    else if (t.isDataArrayTexture === true || t.isCompressedArrayTexture === true) target = gl.TEXTURE_2D_ARRAY;
    else if (t.isData3DTexture === true) target = gl.TEXTURE_3D;

    try {
      state.bindTexture(target, glTex, gl.TEXTURE0);
      gl.texParameterf(target, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(value, hwMax));
      tp.__currentAnisotropy = value;            // what three would have cached on upload
      this.anisoWrites++;
      return true;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ scale

  /**
   * Push the current scale to the renderer and keep the composer (and its bloom
   * render targets) in sync. Cheap and idempotent when nothing changed.
   */
  private applyScale(force = false): void {
    const r: any = this.t.renderer;
    if (!r) return;
    const p = this.preset;

    const lo = Math.min(num(p.minScale, 0.5), num(p.maxScale, 1));
    const hi = Math.max(num(p.minScale, 0.5), num(p.maxScale, 1));
    const scale = clamp(this.targetScale, lo, hi);
    this.targetScale = scale;
    this.appliedScale = scale;

    const raw = this.deviceDpr();
    this.baseDpr = Math.min(raw, Math.max(0.5, num(p.pixelRatioCap, 1)));
    const pr = Math.max(0.35, this.baseDpr * scale);

    if (!force && Math.abs(pr - this.appliedPr) < 0.005) return;
    this.appliedPr = pr;

    // F4 (perf pass): setPixelRatio resizes the drawing buffer, and three refuses that while an
    // XR session is presenting ("Can't change size while VR device is presenting" - the only
    // warning in a whole VR session). Skip it in VR: the headset's size is the layer's, not ours.
    let xrPresenting = false;
    try { xrPresenting = !!(r && (r as any).xr && (r as any).xr.isPresenting); } catch { xrPresenting = false; }
    try {
      if (!xrPresenting && typeof r.setPixelRatio === 'function') r.setPixelRatio(pr);
    } catch { /* ignore */ }

    const c: any = this.t.composer;
    if (!c) return;
    const vp = this.viewport(r);
    try {
      // EffectComposer.setPixelRatio() resizes its buffers and pushes the effective
      // size to every pass; setSize() then re-affirms the logical size.
      if (typeof c.setPixelRatio === 'function') c.setPixelRatio(pr);
      if (typeof c.setSize === 'function' && vp.w > 0 && vp.h > 0) c.setSize(vp.w, vp.h);
    } catch { /* ignore */ }
    this.syncBloomSize(vp.w, vp.h, pr);
  }

  /** Re-apply the bloom target scale (composer.setSize resets it to full size). */
  private syncBloomSize(w: number, h: number, pr: number): void {
    const bloom: any = this.t.bloomPass;
    if (!bloom || typeof bloom.setSize !== 'function') return;
    const s = num(this.preset.bloomScale, 1);
    if (!(s > 0) || s >= 0.999) return;
    if (!(w > 0 && h > 0 && pr > 0)) return;
    const ew = Math.max(2, Math.round(w * pr * s));
    const eh = Math.max(2, Math.round(h * pr * s));
    try { bloom.setSize(ew, eh); } catch { /* ignore */ }
  }

  /**
   * Adaptive resolution. Feed it the same dt the frame loop uses (once per frame,
   * after render()).
   *
   *  - smoothed frame time > 22 ms  -> scale -= 0.1 (0.15 while under 30 fps)
   *  - smoothed frame time < 14 ms  -> scale += 0.1
   *  - locked to the display cadence (a 60 Hz vsync never reports <14 ms) -> slow probe
   *    upward every 4 s, backing off when a probe is followed by a drop.
   */
  update(dt: number): void {
    if (typeof dt !== 'number' || !isFinite(dt) || dt <= 0) return;
    const ms = dt * 1000;
    this.frames++;
    // shadow-pass cadence + follow frustum: every frame, whatever else the ladder is doing
    this.shadowFrame();
    this.clock += Math.min(dt, 1);

    // tab switch / breakpoint / giant stall: do not let it poison the average
    if (ms > 250) {
      this.slowTime = 0;
      this.fastTime = 0;
      this.pinnedTime = 0;
      return;
    }

    if (this.frames === 1) { this.emaMs = ms; this.slowMs = ms; }
    else {
      this.emaMs += (ms - this.emaMs) * EMA_ALPHA;
      this.slowMs += (ms - this.slowMs) * SLOW_ALPHA;
    }

    // estimate the display cadence from the fastest intervals we see
    if (this.frames === 1) this.vsyncMs = ms;
    else if (ms < this.vsyncMs) this.vsyncMs += (ms - this.vsyncMs) * 0.25;
    else this.vsyncMs += (ms - this.vsyncMs) * 0.0015;
    this.vsyncMs = clamp(this.vsyncMs, 4, 40);

    if (this.warmup > 0) { this.warmup -= dt; return; }

    // ---- fps monitor: step the whole preset down/up (see the LADDER block above) ----
    if (this.updateLadder(dt)) return;

    const p = this.preset;
    if (p.dynamicResolution === false) { this.slowTime = 0; this.fastTime = 0; this.pinnedTime = 0; return; }
    // No resolution probe on a preset whose frame is submission-bound (see QualityPreset.scaleProbe):
    // the scaler never moves — 0 scale changes, no pop, the picture stays at the preset's own dpr.
    if (p.scaleProbe === false) { this.slowTime = 0; this.fastTime = 0; this.pinnedTime = 0; return; }

    if (this.cooldown > 0) {
      this.cooldown -= dt;
      this.slowTime = 0;
      this.fastTime = 0;
      this.pinnedTime = 0;
      return;
    }

    const locked = this.emaMs <= this.vsyncMs * CAPPED_TOL;   // no missed frames at the refresh cap
    // The line itself is per preset (see QualityPreset.dropMs): 22 ms on the desktop presets,
    // 30 ms on the phone, whose frame is draw-call bound and gains nothing from fewer pixels.
    const dropMs = Math.max(DROP_MS, num(p.dropMs, DROP_MS));
    // A drop needs BOTH averages over the line (see SLOW_ALPHA): `emaMs` alone crosses 22 ms in a
    // one-second burst on a phone whose median frame is 17.6 ms.
    const slowNow = this.emaMs > dropMs && this.slowMs > dropMs;
    // ...and the mirror for the probe: only climb when the steady average has real headroom, not
    // merely when the last few frames were quick.
    const quietNow = this.slowMs < dropMs;

    if (slowNow) {
      this.slowTime += dt;
      this.fastTime = Math.max(0, this.fastTime - dt);
      this.pinnedTime = 0;
    } else if (this.emaMs < RAISE_MS) {
      this.fastTime += dt;
      this.slowTime = Math.max(0, this.slowTime - dt);
      this.pinnedTime += dt;
    } else if (locked) {
      this.pinnedTime += dt;
      this.slowTime = Math.max(0, this.slowTime - dt * 0.5);
      this.fastTime = Math.max(0, this.fastTime - dt * 0.5);
    } else {
      // The dead band between "on the display cadence" and "missing frames". A 60 Hz phone spends
      // most of its life here: emaMs 17.2-22 ms, where `emaMs < RAISE_MS` (14 ms) can never be
      // true (the vsync floor IS ~16.7 ms) and `locked` is a hair's breadth away. The old code
      // zeroed pinnedTime here, so ONE burst of hitch frames that dropped the scale could never be
      // recovered from — the probe path was unreachable for the rest of the session and a phone
      // that had been knocked to 1.8x stayed at 1.8x. Count the band as half-rate quiet time: the
      // probe comes back 8 s after the last rough patch, and a probe that is wrong doubles the
      // wait (MAX_PROBE_HOLD), so the scaler settles instead of flapping.
      this.pinnedTime += dt * 0.5;
      this.slowTime = Math.max(0, this.slowTime - dt * 0.5);
      this.fastTime = Math.max(0, this.fastTime - dt * 0.5);
    }

    // Minimum dwell: nothing moves inside SCALE_MIN_DWELL of the last change. A scaler that can
    // change twice in two seconds IS the "quality jumps" — a 3 s gap costs a genuinely slow device
    // nothing (it walks to its floor in ~9 s) and stops a borderline one from hunting.
    const dwelled = this.clock - this.scaleChangedAt >= SCALE_MIN_DWELL;

    if (dwelled && this.slowTime >= DROP_HOLD) {
      // ---- does resolution even matter here? (see DROP_PROBE_STEP) ----
      if (this.dropState === 'probing') {
        const gain = this.dropProbeMs > 0 ? 1 - this.slowMs / this.dropProbeMs : 0;
        // A drop "pays" only if it both bought real frame time AND put the steady frame back
        // under the line. The second half is what makes the test robust on a noisy host: a
        // CPU-bound device at 37 ms stays at 37 ms whatever the pixel count, so it can never
        // pass, and it is handed its pixels back instead of walking to a 0.45 scale floor
        // (measured at 6x CPU throttle: 2.5 -> 0.45 in five pops, frame time unchanged).
        const paid = gain >= DROP_PAYOFF && this.slowMs < dropMs;
        if (!paid) {
          // the probe drop bought nothing: hand the pixels back and stop hunting
          this.dropState = 'futile';
          const back = this.dropProbeFrom;
          this.dropProbeMs = 0;
          this.slowTime = 0;
          if (back > this.targetScale) this.setScale(back, RAISE_COOLDOWN, true);
          return;
        }
        this.dropState = 'paid';
      }
      if (this.dropState === 'futile') {
        // A futile verdict is sticky while the device stays over the line. Retrying whenever the
        // frame is still slow is what made the scaler FLAP: at 6x CPU throttle the probe was not
        // paid, the pixels were handed back... and 3 s later the frame was still over the line, so
        // it probed again — 12-13 scale changes in a 40 s run. It is only forgiven once the device
        // has actually come back under the line (something changed: a lighter scene, a cooler
        // phone), so the second probe happens in a state the first one never saw.
        if (this.slowMs < dropMs) { this.dropState = 'idle'; }
        else { this.slowTime = 0; return; }
      }
      if (this.dropState === 'idle') {
        // first drop = a two-grid-point probe, invisible on a 2.5x phone
        this.dropState = 'probing';
        this.dropProbeMs = this.slowMs;
        this.dropProbeFrom = this.targetScale;
        this.setScale(this.targetScale - DROP_PROBE_STEP, DROP_COOLDOWN, false);
        return;
      }
      // ...and once a drop has proven it pays, the bigger proportional step (never more than
      // DROP_STEP_MAX, so the picture steps down instead of popping).
      const over = this.emaMs / dropMs;                  // 1.0 = exactly on the line
      let step = DROP_STEP * (1 + (over - 1) * 5);
      if (this.emaMs > DROP_BAD_MS) step = Math.max(step, DROP_STEP_BAD);
      step = clamp(step, DROP_STEP, DROP_STEP_MAX);
      this.setScale(this.targetScale - step, DROP_COOLDOWN, false);
      return;
    }
    if (dwelled && this.fastTime >= RAISE_HOLD && quietNow) {
      this.setScale(this.targetScale + RAISE_STEP, RAISE_COOLDOWN, true);
      return;
    }
    // The probe does NOT require `locked` any more. `vsyncMs` is estimated from the fastest
    // intervals the page ever sees, and under a CPU throttle (or any jittery frame) that estimate
    // sits BELOW the real cadence — 12.4-13.3 ms on a 17.3 ms host, measured — so `emaMs <=
    // vsyncMs * 1.03` was never true on a 60 Hz phone and the probe path was dead code: a phone
    // that had been knocked down a step could never climb back for the rest of the session.
    // What the probe actually needs to know is that the frame is not over budget, which is
    // exactly `quietNow`; a probe that turns out to be wrong is paid for by probeHold doubling
    // (see setScale) and by the dwell above, so the climb still cannot flap.
    if (dwelled && quietNow && this.pinnedTime >= this.probeHold) {
      // Probe upward only if there is somewhere to go: at maxScale the call would be a no-op and
      // pinnedTime would never re-arm (see setScale), so re-arm it here instead.
      const hi = Math.max(num(p.minScale, 0.5), num(p.maxScale, 1));
      if (this.targetScale < hi) this.setScale(this.targetScale + RAISE_STEP, RAISE_COOLDOWN, true);
      else this.pinnedTime = 0;
    }
  }

  /**
   * The fps monitor. Steps the whole preset down when the measured frame time has been above
   * LADDER_DROP_MS for LADDER_DROP_HOLD, and back up when it has been below LADDER_UP_MS for
   * the (backing-off) ladderUpHold. Returns true when it changed the preset this frame — the
   * caller then skips the resolution logic, because applyPreset() has just reset it.
   *
   * Never fires when the player chose a preset explicitly (?q= or applyPreset(name)).
   */
  private updateLadder(dt: number): boolean {
    if (this.userForced) return false;
    if (this.frames < 30) return false;                 // no verdict from the first frames
    const i = LADDER.indexOf(this.preset.name as QualityName);
    if (i < 0) return false;                            // a custom preset: hands off
    // never promote a device past its own default preset (see LADDER_CEILING)
    const ceiling = LADDER.indexOf(this.ceilingFor());
    const ms = this.emaMs;

    // Boot quiet: the first seconds of a page are the slowest ones there will ever be (first
    // frames, the deferred wreck attach, the GLB programs compiling behind the splash), and a
    // 1 s dip above 33 ms inside that window used to step the preset down for good. Measured at
    // 6x CPU throttle: the ladder fired at t = 4.5 s off exactly this, and the step was a 4.3 s
    // frame. Nothing is decided until the game has been running for LADDER_BOOT_QUIET.
    if (this.clock < LADDER_BOOT_QUIET) {
      this.ladderSlow = 0;
      this.ladderFast = 0;
      return false;
    }

    // Dwell: a preset change costs a hitch of its own. Nothing is decided inside
    // LADDER_MIN_DWELL of the last change — without this a phone that sits right on the 33 ms
    // line can step down, recover for two seconds and step down again, and the "fix" becomes
    // the stutter.
    if (this.clock - this.ladderChangedAt < LADDER_MIN_DWELL) {
      this.ladderSlow = 0;
      this.ladderFast = 0;
      return false;
    }

    // Forgiveness: after a long quiet spell the back-offs go back to their defaults, so a phone
    // that has genuinely recovered is not stuck waiting a minute for its next verdict.
    if (this.clock - Math.max(this.ladderUpClock, this.ladderDownClock, this.ladderChangedAt) >= LADDER_SETTLE) {
      this.ladderUpHold = LADDER_UP_HOLD;
      this.ladderDropHold = LADDER_DROP_HOLD;
    }

    if (ms > LADDER_DROP_MS) {
      this.ladderSlow += dt;
      this.ladderFast = 0;
    } else if (ms < LADDER_UP_MS) {
      this.ladderFast += dt;
      this.ladderSlow = Math.max(0, this.ladderSlow - dt * 0.5);
    } else {
      // in the band between: both counters decay, nothing is decided
      this.ladderSlow = Math.max(0, this.ladderSlow - dt * 0.5);
      this.ladderFast = Math.max(0, this.ladderFast - dt * 0.5);
    }

    if (this.ladderSlow >= this.ladderDropHold) {
      this.ladderSlow = 0;
      if (i > 0) {
        // a step-up that is followed by a step-down this soon was a bad call: wait longer next time
        if (this.clock - this.ladderUpClock < LADDER_FLAP_WINDOW) {
          this.ladderFlaps++;
          this.ladderUpHold = Math.min(LADDER_UP_HOLD_MAX, this.ladderUpHold * 2);
          this.ladderDropHold = Math.min(LADDER_DROP_HOLD_MAX, this.ladderDropHold * 2);
        }
        this.ladderDownClock = this.clock;
        this.applyLadder(LADDER[i - 1]);
        return true;
      }
      return false;                                     // already on the cheapest preset
    }

    if (this.ladderFast >= this.ladderUpHold) {
      this.ladderFast = 0;
      if (this.ladderFlaps >= LADDER_MAX_FLAPS) return false;   // proven: it cannot hold it
      if (i < LADDER.length - 1 && i < ceiling) {
        // and the mirror: a step-up this soon after a step-down will not be believed either
        if (this.clock - this.ladderDownClock < LADDER_FLAP_WINDOW) {
          this.ladderDropHold = Math.min(LADDER_DROP_HOLD_MAX, this.ladderDropHold * 2);
        }
        this.ladderUpClock = this.clock;
        this.applyLadder(LADDER[i + 1]);
        return true;
      }
      return false;                                     // already on the richest preset
    }
    return false;
  }

  /** Apply a ladder-chosen preset without counting it as a user request. */
  private applyLadder(name: QualityName): void {
    this.ladderChangedAt = this.clock;      // starts the dwell window
    this.ladderChanges++;
    this.inLadder = true;
    try { this.applyPreset(name); } catch { /* never let the ladder break the frame */ }
    this.inLadder = false;
    // applyPreset clears `requested` -> keep the ladder honest about what is applied
    this.requested = name;
  }

  /** Move the render scale onto the quantised grid, clamp it, and push it to the GPU. */
  private setScale(next: number, cooldown: number, raise: boolean): void {
    if (this.scalePin !== null) return;            // pinned by a probe: the scaler may not move it
    const p = this.preset;
    const lo = Math.min(num(p.minScale, 0.5), num(p.maxScale, 1));
    const hi = Math.max(num(p.minScale, 0.5), num(p.maxScale, 1));
    let s = Math.round(clamp(next, lo, hi) / SCALE_GRID) * SCALE_GRID;
    s = clamp(s, lo, hi);

    // Nothing to do (already on the grid point, or clamped at the floor/ceiling): return BEFORE
    // touching the timers. The old order reset `cooldown`/`slowTime`/`pinnedTime` on a no-op, so
    // a phone that sat at the floor with a late frame re-armed the cooldown every frame and could
    // never reach the raise path again — one transient dip cost it the resolution for good.
    if (Math.abs(s - this.targetScale) < 1e-4) return;

    this.slowTime = 0;
    this.fastTime = 0;
    this.pinnedTime = 0;
    this.cooldown = Math.max(this.cooldown, cooldown);

    if (raise) {
      this.lastRaiseClock = this.clock;
    } else if (this.clock - this.lastRaiseClock < 6) {
      // dropping right after a raise means the probe was wrong: wait longer next time
      this.probeHold = Math.min(MAX_PROBE_HOLD, Math.max(PROBE_HOLD, this.probeHold * 2));
    } else {
      this.probeHold = PROBE_HOLD;
    }

    this.targetScale = s;
    this.scaleChanges++;
    this.scaleChangedAt = this.clock;
    try { this.applyScale(); } catch { /* never let quality scaling break the frame */ }
  }

  /** Re-apply everything after the parent changed the canvas size or pixel ratio. */
  resync(): void {
    try { this.applyScale(true); } catch { /* ignore */ }
  }

  /**
   * Pin or unpin the dynamic-resolution scale (probe hook — `__MJ.quality.setScalePin(1)` holds
   * the full pixel ratio for an A/B of what the resolution actually costs; `null` hands it back
   * to the scaler). Does not touch the ladder.
   */
  setScalePin(scale: number | null): number {
    this.scalePin = scale === null ? null : clamp(num(scale, 1), 0.05, 2);
    if (this.scalePin !== null) {
      this.targetScale = this.scalePin;
      try { this.applyScale(true); } catch { /* ignore */ }
    } else {
      this.scaleChangedAt = this.clock;      // dwell restarts so the scaler cannot pounce
    }
    return this.scale;
  }
  private scalePin: number | null = null;

  get scale(): number {
    return this.appliedScale > 0 ? this.appliedScale : this.targetScale;
  }

  get fps(): number {
    return this.emaMs > 0 ? 1000 / this.emaMs : 0;
  }

  /** Effective pixel ratio currently on the renderer. */
  get pixelRatio(): number {
    return this.appliedPr > 0 ? this.appliedPr : this.baseDpr;
  }

  /**
   * True when at least one fullscreen post effect is still enabled. When it is false
   * the parent can render straight to the canvas and skip the composer round trip.
   *
   * The OR of every per-pass gate (src/postFx.ts). On both phone presets bloom, SMAA, GTAO, SSR
   * and the film grade are all false, so this stays exactly as false as it was when it was
   * `bloom || smaa` — the phone still renders straight to the canvas and pays nothing.
   */
  get usePost(): boolean {
    const p = this.preset;
    return p.bloom !== false || p.smaa !== false || p.gtao === true || p.ssr === true || p.film === true || p.volumetric === true;
  }

  /** Hand the manager the object the shadow frustum should follow (call once the truck exists). */
  setFollowTarget(target: QualityTargets['followTarget']): void {
    this.t.followTarget = target;
    this.updateShadowCamera();
    // The depth target may already have been filled while the truck was not in the
    // scene (menu idle freezes the map). One redraw puts the truck into it.
    this.forceShadowUpdate();
  }

  /** Physics catch-up ceiling for this preset (ms per frame). */
  get physicsBudgetMs(): number {
    const v = num(this.preset.physicsBudgetMs, 120);
    return Math.max(1, Math.min(500, v));
  }

  /** Most fixed steps one frame may run on this preset (the catch-up spiral guard). */
  get maxStepsPerFrame(): number {
    const v = Math.floor(num(this.preset.maxStepsPerFrame, 32));
    return Math.max(1, Math.min(500, v));
  }

  /** Fixed physics step rate for this preset, Hz (120, or 60 on the Low preset). */
  get stepHz(): number {
    const v = Math.floor(num(this.preset.stepHz, 120));
    return v === 60 ? 60 : 120;
  }

  /** Fixed physics step length in seconds (1/120 or 1/60) — what the frame loop steps. */
  get fixedDt(): number {
    return 1 / this.stepHz;
  }

  /** Detail budget rung for this preset (0 = every part, 1 = phone, 2 = Low). */
  get detailLod(): number {
    const v = Math.floor(num(this.preset.detailLod, 0));
    return v >= 2 ? 2 : v >= 1 ? 1 : 0;
  }

  /** True when the dynamic-resolution probe is allowed on this preset. */
  get scaleProbe(): boolean {
    return this.preset.scaleProbe !== false;
  }

  /**
   * The display cadence the scaler measured (ms) — the frame the loop should aim at. Used by
   * main.ts to cap the physics catch-up at "what is left of one vsync", so a late frame repays
   * one extra step instead of a burst.
   */
  get frameTargetMs(): number {
    const v = this.vsyncMs > 0 ? this.vsyncMs : 16.7;
    return Math.max(6, Math.min(40, v));
  }

  /** Terrain mesh index stride for this preset (1 = full, 2 = half resolution mesh). */
  get terrainLod(): number {
    const v = Math.floor(num(this.preset.terrainLod, 1));
    return v >= 2 ? 2 : 1;
  }

  /** Distance (m) beyond which static props / wrecks are not drawn; 0 = never cull. */
  get propCull(): number {
    return Math.max(0, num(this.preset.propCull, 0));
  }

  /** Centre of the shadow box as `parkShadowRig` last set it (a live reference: read only). */
  private shadowCentre = { x: 0, y: 0, z: 0 };
  /**
   * World-space centre of the shadow box: the follow target when the preset follows the truck,
   * else the light's parked target. Returned by reference (no allocation) — read x/z, never keep.
   */
  shadowAnchor(): { x: number; y: number; z: number } {
    return this.shadowCentre;
  }

  /**
   * The radius (m) the wreck shadow-caster cull uses for the LIVE preset, or 0 for "cull
   * nothing" (desktop `high`).
   *
   * DERIVED, not a free-standing number: the preset's `shadowCull` is clamped to the inscribed
   * radius of the ortho box the shadow camera is actually rendering — the authored extents
   * (left/right/top/bottom) scaled by the preset's own `shadowFrustum`. A caster outside that box
   * throws no shadow at all, so a bigger radius could only un-cull objects three's own frustum
   * test already rejects; and a preset that shrinks its frustum automatically shrinks the cull
   * with it (`balanced`: shadowFrustum 0.35 x authored +-46 m = 16.1 m inscribed, so its 15 m is
   * what binds; `performance`: 0.45 x 46 = 20.7 m, its 12 m binds).
   *
   * Read by `main.ts` (applyDetailBudget) on every preset change — never recomputed per frame.
   */
  get shadowCullRadius(): number {
    const want = Math.max(0, num(this.preset.shadowCull, 0));
    if (!(want > 0)) return 0;
    const k = clamp(num(this.preset.shadowFrustum, 1), 0.05, 4);
    let inscribed = Infinity;
    this.shadowCamOrig.forEach((orig: any) => {
      const hx = Math.min(Math.abs(num(orig.left, -46)), Math.abs(num(orig.right, 46))) * k;
      const hz = Math.min(Math.abs(num(orig.top, 72)), Math.abs(num(orig.bottom, -72))) * k;
      inscribed = Math.min(inscribed, Math.min(hx, hz));
    });
    return isFinite(inscribed) ? Math.min(want, inscribed) : want;
  }

  /**
   * True when this preset draws a crush wreck as ONE merged vertex-coloured mesh instead of one
   * mesh per GLB material. Read by src/crush.ts through the policy this manager registers in its
   * constructor (a preset field, so `setPresetOverride({ wreckMerge })` is the probe hook).
   *
   * It is NOT a `detailLod` rung: the merge is a material change to the wreck look, and the two
   * budgets would have tied it to the Low preset's hidden parts for no reason.
   */
  get wreckMerge(): boolean {
    return this.preset.wreckMerge === true;
  }

  /**
   * True when the batched hub meshes keep casting into the shadow depth pass (desktop `high`).
   * False on the phone presets: the wheel batch is 116 476 of the depth pass's 152 504 triangles
   * for 2 draw calls (see `QualityPreset.wheelShadow`). Read by main.ts applyDetailBudget(),
   * which writes `castShadow` on the live batch meshes and restores their authored flags on a
   * step back up. A missing field means "as authored" (`!== false`), so a partial override
   * (`setPresetOverride({ detailLod: 2 })`) can never silently stop the wheels casting.
   */
  get wheelShadow(): boolean {
    return this.preset.wheelShadow !== false;
  }

  /** Effective key-light shadow map edge in px (0 = shadows off / none owned). */
  shadowSize(): number {
    if (this.preset.shadowsEnabled === false) return 0;
    return this.appliedShadowSize > 0 ? this.appliedShadowSize : Math.floor(num(this.preset.shadowMapSize, 0));
  }

  /** Every per-feature switch the manager currently owns — for `__PERF` and probes. */
  featureState(): Record<string, any> {
    const p = this.preset;
    return {
      preset: p.name,
      pixelRatioCap: p.pixelRatioCap,
      /** The ratio the renderer is actually drawing at, and the dynamic scale on top of it. */
      pixelRatio: Math.round(this.pixelRatio * 1000) / 1000,
      scale: Math.round(this.scale * 1000) / 1000,
      shadows: p.shadowsEnabled !== false,
      shadowMapSize: this.shadowSize(),
      shadowFrustum: p.shadowFrustum,
      shadowFar: p.shadowFar,
      shadowFollow: p.shadowFollow === true,
      shadowEvery: p.shadowEvery,
      bloom: p.bloom !== false,
      bloomScale: p.bloomScale,
      smaa: p.smaa !== false,
      gtao: p.gtao === true,
      ssr: p.ssr === true,
      film: p.film === true,
      volumetric: p.volumetric === true,
      crowdFraction: p.crowdFraction,
      dustFraction: p.dustFraction,
      anisotropy: p.anisotropy,
      physicsBudgetMs: p.physicsBudgetMs,
      terrainLod: p.terrainLod,
      propCull: p.propCull,
      /** Fixed physics step rate + step length the frame loop is stepping at (60/120 Hz). */
      stepHz: this.stepHz,
      fixedDt: Math.round(this.fixedDt * 100000) / 100000,
      /** Detail budget rung main.ts applies (0 = everything drawn, 2 = the Low budget). */
      detailLod: this.detailLod,
      /** True when wrecks are built as one merged vertex-coloured mesh (src/crush.ts). */
      wreckMerge: this.wreckMerge,
      /** False = the batched hub meshes are cut out of the shadow depth pass (116 476 tris). */
      wheelShadow: this.wheelShadow,
      /** False = the dynamic-resolution scaler is pinned off on this preset (0 scale changes). */
      scaleProbe: p.scaleProbe !== false,
      /** The GRAPHICS setting ('auto' = the device-class pick) and what it forced. */
      graphics: this.graphics,
      graphicsPreset: graphicsToQuality(this.graphics),
      /** The preset the player is actually looking at, and the ladder's ceiling for it. */
      activePreset: p.name,
      ladderCeiling: this.ceilingFor(),
      /** Probe-visible proof that a preset step allocates nothing (see docs/PERF-pass5.md). */
      anisotropyWrites: this.anisoWrites,
      shadowPool: this.shadowPoolSizes(),
      /** The dynamic-resolution scaler's own decision state (why it moved, or did not). */
      emaMs: Math.round(this.emaMs * 100) / 100,
      slowMs: Math.round(this.slowMs * 100) / 100,
      vsyncMs: Math.round(this.vsyncMs * 100) / 100,
      scalePin: this.scalePin,
      /** 'futile' = a probe drop bought <4 % of frame time, so the scaler stopped hunting. */
      dropState: this.dropState,
      dropMs: this.preset.dropMs,
      minScale: this.preset.minScale,
      maxStepsPerFrame: this.maxStepsPerFrame,
      scaleChanges: this.scaleChanges,
      scaleChangedAt: Math.round(this.scaleChangedAt * 100) / 100,
      slowTime: Math.round(this.slowTime * 100) / 100,
      fastTime: Math.round(this.fastTime * 100) / 100,
      pinnedTime: Math.round(this.pinnedTime * 100) / 100,
      probeHold: Math.round(this.probeHold * 100) / 100,
      cooldown: Math.round(this.cooldown * 100) / 100,
    };
  }

  /** The shadow map sizes that have a warm depth target right now (per light, union). */
  shadowPoolSizes(): number[] {
    const out: number[] = [];
    const lights = this.collectLights();
    for (let i = 0; i < lights.length; i++) {
      const pool = this.shadowPool.get(lights[i] as any);
      if (!pool) continue;
      pool.forEach((_v, k) => { if (out.indexOf(k) < 0) out.push(k); });
    }
    return out.sort((a, b) => a - b);
  }

  stats(): { device: DeviceClass; preset: string; scale: number; fps: number; drawMs: number } {
    return {
      device: this.device,
      preset: this.preset.name,
      scale: Math.round(this.scale * 1000) / 1000,
      fps: Math.round(this.fps * 10) / 10,
      // smoothed frame interval: the CPU+GPU cost of one frame as observed at the
      // requestAnimationFrame cadence (there is no GPU timer without EXT_disjoint_timer_query)
      drawMs: Math.round(this.emaMs * 100) / 100,
    };
  }

  /** Fps-monitor state for probes: what it is watching and what it may still do. */
  ladderState(): {
    preset: string; userForced: boolean; slowS: number; fastS: number;
    upHoldS: number; dropHoldS: number; canStepDown: boolean; canStepUp: boolean; dpr: number;
    dwellLeftS: number; changes: number; flaps: number; bootQuietLeftS: number;
    ceiling: string; graphics: string;
  } {
    const i = LADDER.indexOf(this.preset.name as QualityName);
    return {
      preset: this.preset.name,
      userForced: this.userForced,
      slowS: Math.round(this.ladderSlow * 100) / 100,
      fastS: Math.round(this.ladderFast * 100) / 100,
      upHoldS: this.ladderUpHold,
      dropHoldS: this.ladderDropHold,
      canStepDown: !this.userForced && i > 0,
      canStepUp: !this.userForced && i >= 0 && i < LADDER.length - 1
        && i < LADDER.indexOf(this.ceilingFor())
        && this.ladderFlaps < LADDER_MAX_FLAPS,
      dpr: Math.round(this.pixelRatio * 1000) / 1000,
      dwellLeftS: Math.max(0, Math.round((LADDER_MIN_DWELL - (this.clock - this.ladderChangedAt)) * 10) / 10),
      changes: this.ladderChanges,
      flaps: this.ladderFlaps,
      bootQuietLeftS: Math.max(0, Math.round((LADDER_BOOT_QUIET - this.clock) * 10) / 10),
      /** Where the ladder may not climb past (the GRAPHICS choice, else the device class). */
      ceiling: this.ceilingFor(),
      graphics: this.graphics,
    };
  }

  /** Drop the resize listener. Call before discarding the manager. */
  dispose(): void {
    const w: any = typeof window !== 'undefined' ? window : null;
    if (this.resizeHandler && w && typeof w.removeEventListener === 'function') {
      try { w.removeEventListener('resize', this.resizeHandler); } catch { /* ignore */ }
    }
    this.resizeHandler = null;
  }

  // ------------------------------------------------------------------ helpers

  private deviceDpr(): number {
    const w: any = typeof window !== 'undefined' ? window : null;
    const d = w ? num(w.devicePixelRatio, 1) : 1;
    return d > 0 ? d : 1;
  }

  /**
   * Logical (CSS pixel) viewport, matching what main.ts passes to setSize(). The layout size of
   * `#app` (fixed, inset 0) wins over the JS geometry getters: iOS Safari reports the PREVIOUS
   * orientation through innerWidth/innerHeight for a while after a landscape launch or a rotation,
   * and composer buffers sized from that reading stayed portrait-sized on a landscape screen.
   */
  private viewport(r: any): { w: number; h: number } {
    const app = typeof document !== 'undefined' ? document.getElementById('app') : null;
    if (app && app.clientWidth > 0 && app.clientHeight > 0) {
      return { w: Math.round(app.clientWidth), h: Math.round(app.clientHeight) };
    }
    const w: any = typeof window !== 'undefined' ? window : null;
    const vv: any = w && typeof w.visualViewport === 'object' ? w.visualViewport : null;
    let lw = vv ? num(vv.width, 0) : 0;
    let lh = vv ? num(vv.height, 0) : 0;
    if (lw <= 0 || lh <= 0) {
      lw = w ? num(w.innerWidth, 0) : 0;
      lh = w ? num(w.innerHeight, 0) : 0;
    }
    const el: any = r && r.domElement;
    if ((lw <= 0 || lh <= 0) && el && num(el.width, 0) > 0 && num(el.height, 0) > 0) {
      const pr = r && typeof r.getPixelRatio === 'function' ? num(r.getPixelRatio(), 1) : 1;
      lw = num(el.width, 0) / (pr > 0 ? pr : 1);
      lh = num(el.height, 0) / (pr > 0 ? pr : 1);
    }
    return { w: Math.round(lw), h: Math.round(lh) };
  }

  /** Lights we may adjust: the explicit list, else any shadow-casting light in the scene. */
  private collectLights(): THREE.Light[] {
    if (this.lights) return this.lights;
    const out: THREE.Light[] = [];
    const given = this.t.shadowLights;
    if (Array.isArray(given)) {
      for (let i = 0; i < given.length; i++) {
        const l: any = given[i];
        if (l && l.isLight === true && l.shadow) out.push(l as THREE.Light);
      }
    }
    const scene: any = this.t.scene;
    if (out.length === 0 && scene && typeof scene.traverse === 'function') {
      scene.traverse((o: any) => {
        if (o && o.isLight === true && o.shadow && o.castShadow === true) out.push(o as THREE.Light);
      });
    }
    this.lights = out;
    return out;
  }

  /** Every texture reachable from the explicit lists and/or the scene graph. */
  private collectTextures(): THREE.Texture[] {
    const seen = new Set<any>();
    const out: any[] = [];
    const add = (t: any) => {
      if (t && t.isTexture === true && !seen.has(t)) { seen.add(t); out.push(t); }
    };
    const addMaterial = (m: any) => {
      if (!m || typeof m !== 'object') return;
      if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) addMaterial(m[i]); return; }
      for (let i = 0; i < TEXTURE_SLOTS.length; i++) add(m[TEXTURE_SLOTS[i]]);
    };

    if (Array.isArray(this.t.textures)) {
      for (let i = 0; i < this.t.textures.length; i++) add(this.t.textures[i]);
    }
    if (Array.isArray(this.t.materials)) addMaterial(this.t.materials);

    const scene: any = this.t.scene;
    if (scene && typeof scene.traverse === 'function') {
      scene.traverse((o: any) => {
        if (o && o.isMesh === true && o.material) addMaterial(o.material);
      });
      if (scene.background && scene.background.isTexture === true) add(scene.background);
      if (scene.environment && scene.environment.isTexture === true) add(scene.environment);
    }
    return out as THREE.Texture[];
  }

  private attachResize(): void {
    if (this.opts.trackResize === false) return;
    const w: any = typeof window !== 'undefined' ? window : null;
    if (!w || typeof w.addEventListener !== 'function') return;
    const handler = () => {
      if (this.resyncQueued) return;
      this.resyncQueued = true;
      const run = () => {
        this.resyncQueued = false;
        try { this.applyScale(true); } catch { /* ignore */ }
      };
      // run after every other resize listener (main.ts re-syncs the composer itself)
      try {
        if (typeof w.requestAnimationFrame === 'function') w.requestAnimationFrame(() => run());
        else setTimeout(run, 0);
      } catch {
        run();
      }
    };
    this.resizeHandler = handler;
    try { w.addEventListener('resize', handler, { passive: true } as any); }
    catch { try { w.addEventListener('resize', handler); } catch { /* ignore */ } }
  }
}
