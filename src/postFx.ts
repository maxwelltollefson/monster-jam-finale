/**
 * The renderer's post-processing GRAPH (the thing that replaces the old `usePost` boolean).
 *
 * Until now `src/quality.ts`'s `usePost` was ONE boolean derived from `bloom || smaa`, so the
 * whole composer was either on (desktop `high`) or skipped (both phone presets) and there was no
 * way to turn a single effect on for a single tier. This module is the pass chain itself plus a
 * per-pass gate table; `quality.ts` owns the *policy* (which pass is on for which preset) and
 * pushes it here through `applyGates()`, which mutates booleans in place and allocates nothing —
 * a preset step is a reference swap, never a rebuild (see docs/GRAPHICS-BASELINE.md §8.11).
 *
 * Chain order (every pass is optional; `RenderPass` is the only one that must exist):
 *
 *   RenderPass  ->  GTAOPass  ->  UnrealBloomPass  ->  OutputPass  ->  SMAAPass  ->  FilmPass
 *                 (contact)       (HDR glow)          (AgX + sRGB)    (AA)         (grade +
 *                                                                                   dither)
 *
 * Why that order: everything before OutputPass runs on the **linear HDR** buffer (that is where
 * an AO multiply and an additive bloom belong); OutputPass is the tone map + sRGB encode; SMAA
 * and the film grade run on the **display** image, and the dither sits last so nothing re-quantises
 * the 8-bit output after it.
 *
 * ---- the NaN guard ------------------------------------------------------------------------
 * `src/main.ts` injects a GLSL `mjFinite3()` scrub into three's own post shader source strings
 * (one NaN texel in the HDR buffer becomes a full-screen black frame — see the long comment at
 * the top of `installNaNScrub`). That guard is text surgery on `gl_FragColor = <expr>;` in every
 * NON-raw ShaderMaterial of the chain. Two consequences this module is built around:
 *   - every pass added here is a normal three pass (non-raw ShaderMaterial, GLSL ES 3.00 with
 *     `isnan`/`isinf`), so the scrub reaches it; the only raw material in the chain is three's own
 *     OutputPass, which the scrub skips on purpose;
 *   - `installNaNScrub` now walks every pass and every material it can find (see main.ts), so a
 *     pass that is DISABLED at boot and enabled later is guarded too. `postNaNGuard` keeps
 *     reporting true.
 * The film shader below is additionally NaN-safe at source (it clamps its own output), because it
 * is the pass that writes the canvas when SMAA is off.
 *
 * ---- cost model (measured, docs/GRAPHICS-BASELINE.md §5) ---------------------------------
 * The phone frame is CPU-SUBMISSION bound at ~0.16 ms per draw call, so:
 *   - GTAO is fed the **depth texture of the composer's own read buffer** (`setGBuffer(depth,
 *     undefined)`), which means it renders ZERO extra scene geometry — it is 4 fullscreen quads
 *     and nothing else. The alternative (GTAOPass's own G-buffer) re-renders every opaque mesh
 *     with a MeshNormalMaterial override: +1 full scene pass.
 *   - SSRPass is NOT instantiated by default and is imported dynamically: it re-renders the whole
 *     scene twice (beauty + MeshNormalMaterial normals, and a third time for metalness in
 *     selective mode) before it does any ray marching. `enableSSR()` exists so the cost can be
 *     measured on demand (see `__MJ.post`), not because it ships on.
 *   - `usePost` is false on both phone presets, so none of this exists on the phone path.
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/** One boolean per effect. Mutated in place by `applyGates()` — never re-allocated. */
export interface PostGates {
  /** Ground-truth ambient occlusion (contact darkening) — desktop only. */
  gtao: boolean;
  /** Screen-space reflections — off by default (see the module header). */
  ssr: boolean;
  /** UnrealBloom's 5-pass glow chain on the HDR buffer. */
  bloom: boolean;
  /** The film grade: contrast/saturation, lens vignette, grain and the 1-LSB dither. */
  film: boolean;
  /** SMAA 1x (3 fullscreen passes) on the display image. */
  smaa: boolean;
  /** Half-res bowl haze (light shafts + dust). Desktop only; the pass is not constructed on the phone. */
  volumetric: boolean;
}

export interface PostTuning {
  /** The authored bloom strength (LIGHT_RIG.bloomStrength). The preset scales it by bloomScale. */
  bloomStrength: number;
  bloomScale: number;
  gtaoRadius: number;
  gtaoScale: number;
  gtaoBlend: number;
  gtaoSamples: number;
  gtaoDistanceExponent: number;
  gtaoThickness: number;
  filmContrast: number;
  filmSaturation: number;
  filmVignette: number;
  filmGrain: number;
  filmDither: number;
  hazeGain: number;
}

/**
 * The film grade. Runs on the display-referred image (after OutputPass), so every number here is
 * in sRGB-space units:
 *   uContrast    pivot 0.5 contrast about mid grey. AgX's shoulder is flatter than ACES filmic
 *                (measured: 0.02 linear reads 41/255 under AgX against 24/255 under ACES), so a
 *                little contrast puts the blacks back without touching the highlight rolloff that
 *                is the reason for the swap.
 *   uSaturation  same story in colour: AgX desaturates less than ACES in the highlights and more
 *                in the toe.
 *   uVignette    0.16 = the corners fall to ~0.84 of the centre — a lens, not a tunnel.
 *   uGrain       film grain, weighted towards the shadows (1-l) so the lit dirt stays clean; it is
 *                what stops the flat dark bowl reading as a poster.
 *   uDither      triangular noise of ~1 LSB. This is the banding fix: 8-bit quantisation of a
 *                smooth dark gradient (the stands, the fog, the sky) is what draws contour lines,
 *                and dithering them below the quantisation step is the only real cure.
 */
const FILM_SHADER = {
  name: 'MJFilmShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uContrast: { value: 1.06 },
    uSaturation: { value: 1.06 },
    uVignette: { value: 0.16 },
    uGrain: { value: 0.010 },
    uDither: { value: 0.0035 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }
  `,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uContrast;
    uniform float uSaturation;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uDither;
    varying vec2 vUv;

    float mjHash( vec2 p ) {
      vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
      p3 += dot( p3, p3.yzx + 33.33 );
      return fract( ( p3.x + p3.y ) * p3.z );
    }

    void main() {
      vec4 src = texture2D( tDiffuse, vUv );
      vec3 c = clamp( src.rgb, 0.0, 1.0 );
      float l0 = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );

      // Only the true blacks (tyre rubber, the well). A dark livery sits above this,
      // so the key can still model the body.
      float toe = smoothstep( 0.0, 0.08, l0 );
      c *= mix( 0.78, 1.0, toe );

      float l1 = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
      float shW = 1.0 - smoothstep( 0.0, 0.22, l1 );
      float midW = smoothstep( 0.14, 0.32, l1 ) * ( 1.0 - smoothstep( 0.55, 0.82, l1 ) );
      // Cool the crushed black (rubber), warm the mid (dirt). Paint highlights are above midW.
      c *= mix( vec3( 1.0 ), vec3( 0.82, 0.88, 1.06 ), shW * 0.45 );
      c *= mix( vec3( 1.0 ), vec3( 1.06, 1.01, 0.92 ), midW * 0.35 );

      c = clamp( ( c - 0.46 ) * uContrast + 0.46, 0.0, 1.0 );
      float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
      float sat = mix( uSaturation, uSaturation * 1.12, smoothstep( 0.35, 0.72, l ) );
      c = mix( vec3( l ), c, sat );

      vec2 q = vUv - 0.5;
      c *= 1.0 - uVignette * dot( q, q ) * 2.2;

      // Grain and dither stay in the shadows — banding lives there, the lit dirt does not need it.
      float n1 = mjHash( gl_FragCoord.xy + uTime * 61.7 );
      float n2 = mjHash( gl_FragCoord.yx - uTime * 37.1 );
      float tri = ( n1 + n2 ) - 1.0;
      c += tri * ( uDither + uGrain * ( 1.0 - smoothstep( 0.15, 0.55, l ) ) );

      gl_FragColor = vec4( clamp( c, 0.0, 1.0 ), src.a );
    }
  `,
};

export interface PostFxOptions {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  width: number;
  height: number;
  pixelRatio: number;
  /** Build the AO pass + attach a depth texture to the composer's buffers (desktop only). */
  withAo: boolean;
  /** Half-res ray-marched bowl haze. Desktop only — not constructed on the phone, so no pass there. */
  withVolumetric?: boolean;
  /** UnrealBloom's authored strength / radius / threshold (from LIGHT_RIG). */
  bloom: { strength: number; radius: number; threshold: number };
  tuning?: Partial<PostTuning>;
}

/** Per-pass CPU+GPU timer: `gl.finish()` before and after each pass (a probe, not the frame). */
interface PassTimer {
  label: string;
  pass: any;
  orig: (r: any, w: any, rd: any, dt: number, mask: boolean) => void;
}

const DEFAULT_TUNING: PostTuning = {
  bloomStrength: 0.16,
  bloomScale: 1,
  gtaoRadius: 0.55,
  gtaoScale: 1.45,
  gtaoBlend: 1.05,
  gtaoSamples: 16,
  gtaoDistanceExponent: 0.85,
  gtaoThickness: 2.6,
  filmContrast: 1.06,
  filmSaturation: 1.06,
  filmVignette: 0.16,
  filmGrain: 0.010,
  filmDither: 0.0035,
  hazeGain: 1,
};

const HAZE_MARCH = {
  uniforms: {
    tDepth: { value: null as THREE.Texture | null },
    uProjInv: { value: new THREE.Matrix4() },
    uCamWorld: { value: new THREE.Matrix4() },
    uCamPos: { value: new THREE.Vector3() },
    uLampPos: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
    uLampDir: { value: [new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, -1, 0)] },
    uLampColor: { value: [new THREE.Color(1, 0.85, 0.55), new THREE.Color(1, 0.85, 0.55), new THREE.Color(1, 0.85, 0.55), new THREE.Color(1, 0.85, 0.55)] },
    uGain: { value: 1 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }
  `,
  fragmentShader: /* glsl */`
    uniform sampler2D tDepth;
    uniform mat4 uProjInv;
    uniform mat4 uCamWorld;
    uniform vec3 uCamPos;
    uniform vec3 uLampPos[4];
    uniform vec3 uLampDir[4];
    uniform vec3 uLampColor[4];
    uniform float uGain;
    varying vec2 vUv;

    void main() {
      float depth = texture2D( tDepth, vUv ).x;
      vec4 ndc = vec4( vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0 );
      vec4 view = uProjInv * ndc;
      view.xyz /= max( abs( view.w ), 1e-6 );
      vec3 hit = ( uCamWorld * vec4( view.xyz, 1.0 ) ).xyz;
      vec3 ro = uCamPos;
      vec3 rd = hit - ro;
      float maxT = length( rd );
      if ( depth > 0.9995 ) maxT = 42.0;
      maxT = clamp( maxT, 0.5, 64.0 );
      rd /= max( length( rd ), 1e-3 );
      const int STEPS = 10;
      float dt = maxT / float( STEPS );
      vec3 acc = vec3( 0.0 );
      float t = dt * 0.5;
      for ( int i = 0; i < STEPS; i++ ) {
        vec3 p = ro + rd * t;
        float h = exp( -max( p.y - 0.15, 0.0 ) / 6.0 );
        vec3 beams = vec3( 0.0 );
        for ( int L = 0; L < 4; L++ ) {
          vec3 toP = p - uLampPos[L];
          float along = dot( toP, uLampDir[L] );
          vec3 radial = toP - uLampDir[L] * along;
          // Narrow shafts. /22 reached ~10 m off-axis and, times dt on a 60 m ray,
          // filled the old 0.08 cap across the whole right third of the elevated view.
          float beam = exp( -dot( radial, radial ) / 7.0 ) * exp( -max( along, 0.0 ) / 12.0 );
          beam *= smoothstep( -0.5, 2.5, along );
          beams += uLampColor[L] * beam;
        }
        // Per metre, and small: a 60 m look must add a veil, not a white floor.
        // The analytic height fog already recedes the bowl; this is only the shafts.
        acc += ( vec3( 0.00045, 0.00038, 0.00030 ) * h + beams * 0.0014 ) * dt;
        t += dt;
      }
      gl_FragColor = vec4( clamp( acc * uGain, 0.0, 0.018 ), 1.0 );
    }
  `,
};

const HAZE_COMP = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tHaze: { value: null as THREE.Texture | null },
  },
  vertexShader: HAZE_MARCH.vertexShader,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform sampler2D tHaze;
    varying vec2 vUv;
    void main() {
      vec4 src = texture2D( tDiffuse, vUv );
      vec3 h = texture2D( tHaze, vUv ).rgb;
      gl_FragColor = vec4( clamp( src.rgb + h, 0.0, 8.0 ), src.a );
    }
  `,
};

/**
 * Desktop-only bowl haze. Marches 10 steps at half resolution (the shafts are soft anyway) and
 * adds the result onto the HDR buffer. No scene draw, no shadow, and the pass object is not
 * constructed on the phone.
 */
class BowlHazePass {
  enabled = false;
  needsSwap = true;
  clear = false;
  renderToScreen = false;
  private readonly half: THREE.WebGLRenderTarget;
  private readonly marchMat: THREE.ShaderMaterial;
  private readonly compMat: THREE.ShaderMaterial;
  private readonly marchQuad: FullScreenQuad;
  private readonly compQuad: FullScreenQuad;
  private readonly cam: THREE.Camera;

  constructor(camera: THREE.Camera, width: number, height: number) {
    this.cam = camera;
    this.half = new THREE.WebGLRenderTarget(Math.max(2, width >> 1), Math.max(2, height >> 1), {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
    });
    this.marchMat = new THREE.ShaderMaterial({
      name: 'MJBowlHazeMarch',
      uniforms: HAZE_MARCH.uniforms,
      vertexShader: HAZE_MARCH.vertexShader,
      fragmentShader: HAZE_MARCH.fragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.marchMat.toneMapped = false;
    this.compMat = new THREE.ShaderMaterial({
      name: 'MJBowlHazeComp',
      uniforms: HAZE_COMP.uniforms,
      vertexShader: HAZE_COMP.vertexShader,
      fragmentShader: HAZE_COMP.fragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.compMat.toneMapped = false;
    this.marchQuad = new FullScreenQuad(this.marchMat);
    this.compQuad = new FullScreenQuad(this.compMat);
  }

  setGain(g: number): void {
    this.marchMat.uniforms.uGain.value = g;
  }

  /** Four warm floods. Missing lamps are parked far away so they contribute nothing. */
  setLamps(lamps: { pos: THREE.Vector3; dir: THREE.Vector3; color: THREE.Color }[]): void {
    const pos = this.marchMat.uniforms.uLampPos.value as THREE.Vector3[];
    const dir = this.marchMat.uniforms.uLampDir.value as THREE.Vector3[];
    const col = this.marchMat.uniforms.uLampColor.value as THREE.Color[];
    for (let i = 0; i < 4; i++) {
      const L = lamps[i];
      if (L) {
        pos[i].copy(L.pos);
        dir[i].copy(L.dir);
        col[i].copy(L.color);
      } else {
        pos[i].set(0, -500, 0);
        dir[i].set(0, -1, 0);
        col[i].set(0, 0, 0);
      }
    }
  }

  setSize(width: number, height: number): void {
    this.half.setSize(Math.max(2, Math.round(width * 0.5)), Math.max(2, Math.round(height * 0.5)));
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: any, readBuffer: any): void {
    const cam = this.cam as THREE.PerspectiveCamera;
    if (typeof cam.updateMatrixWorld === 'function') cam.updateMatrixWorld();
    const u = this.marchMat.uniforms;
    u.tDepth.value = readBuffer.depthTexture ?? null;
    if (cam.projectionMatrixInverse) u.uProjInv.value.copy(cam.projectionMatrixInverse);
    u.uCamWorld.value.copy(cam.matrixWorld);
    u.uCamPos.value.copy(cam.position);

    const oldAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.half);
    renderer.clear(true, false, false);
    this.marchQuad.render(renderer);

    const dest = this.renderToScreen ? null : writeBuffer;
    renderer.setRenderTarget(dest);
    if (!this.renderToScreen) renderer.clear(true, false, false);
    this.compMat.uniforms.tDiffuse.value = readBuffer.texture;
    this.compMat.uniforms.tHaze.value = this.half.texture;
    this.compQuad.render(renderer);
    renderer.autoClear = oldAuto;
  }
}

export class PostFx {
  readonly composer: EffectComposer;
  readonly renderPass: RenderPass;
  readonly bloomPass: UnrealBloomPass;
  readonly outputPass: OutputPass;
  readonly smaaPass: SMAAPass;
  readonly filmPass: ShaderPass;
  readonly gtaoPass: GTAOPass | null = null;
  /** Half-res bowl haze. Null on the phone (never constructed). */
  readonly hazePass: BowlHazePass | null = null;
  /** Loaded on demand by `enableSSR()`; null until then (never on the phone path). */
  ssrPass: any = null;

  readonly gates: PostGates = { gtao: false, ssr: false, bloom: false, film: false, smaa: false, volumetric: false };
  tuning: PostTuning;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.Camera;
  /** Depth texture shared by BOTH composer buffers, so GTAO can read the scene depth with no
   *  extra scene pass. Desktop only (the phone never runs the composer). */
  private readonly aoDepth: THREE.DepthTexture | null = null;
  private bloomBase: number;
  private readonly timers: PassTimer[] = [];
  private timing = false;
  private tAcc: Record<string, number> = {};
  private tN: Record<string, number> = {};
  private frames = 0;

  constructor(opts: PostFxOptions) {
    const { renderer, scene, camera, width, height, pixelRatio } = opts;
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.tuning = { ...DEFAULT_TUNING, ...(opts.tuning ?? {}) };
    this.bloomBase = opts.bloom.strength;

    const composer = new EffectComposer(renderer);
    this.composer = composer;
    this.renderPass = new RenderPass(scene, camera);
    composer.addPass(this.renderPass);

    // Depth for GTAO and the haze march. One texture, both composer targets, no extra scene pass.
    const wantDepth = opts.withAo === true || opts.withVolumetric === true;
    if (wantDepth) {
      const dpr = pixelRatio;
      const dt = new THREE.DepthTexture(Math.max(1, Math.round(width * dpr)), Math.max(1, Math.round(height * dpr)));
      dt.format = THREE.DepthFormat;
      dt.type = THREE.UnsignedIntType;
      dt.minFilter = THREE.NearestFilter;
      dt.magFilter = THREE.NearestFilter;
      if (composer.renderTarget1) composer.renderTarget1.depthTexture = dt;
      if (composer.renderTarget2) composer.renderTarget2.depthTexture = dt;
      this.aoDepth = dt;
    }

    // ---- 0. bowl haze (half-res march) — right after the scene, while that depth is the scene's
    if (opts.withVolumetric === true) {
      try {
        const haze = new BowlHazePass(camera, Math.max(2, Math.round(width * pixelRatio)), Math.max(2, Math.round(height * pixelRatio)));
        haze.enabled = false;
        haze.setGain(this.tuning.hazeGain);
        composer.addPass(haze as any);
        this.hazePass = haze;
      } catch (e) {
        console.warn('[post] bowl haze unavailable', e);
      }
    }

    // ---- 1. GTAO (contact AO) — fed the composer's own depth, so NO extra scene render --------
    if (opts.withAo && this.aoDepth) {
      const dt = this.aoDepth;
      const gtao = new GTAOPass(scene, camera, width, height);
      gtao.output = GTAOPass.OUTPUT.Default;
      gtao.setGBuffer(dt, undefined);
      const nrt: any = (gtao as any).normalRenderTarget;
      if (nrt && typeof nrt.dispose === 'function') { try { nrt.dispose(); } catch { /* ignore */ } }
      (gtao as any).normalRenderTarget = undefined;
      gtao.updateGtaoMaterial({
        radius: this.tuning.gtaoRadius,
        distanceExponent: this.tuning.gtaoDistanceExponent,
        thickness: this.tuning.gtaoThickness,
        scale: this.tuning.gtaoScale,
        samples: this.tuning.gtaoSamples,
        distanceFallOff: 0.55,
        screenSpaceRadius: false,
      });
      gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, radiusExponent: 1, rings: 2, samples: 16 });
      gtao.blendIntensity = this.tuning.gtaoBlend;
      gtao.enabled = false;
      // Half-res AO. gtaoScale is the occlusion multiplier, NOT the buffer size (it used to be
      // both, and 1.15 clamped the buffer to full res).
      const rawSetSize = gtao.setSize.bind(gtao);
      gtao.setSize = (w: number, h: number) => {
        rawSetSize(Math.max(64, Math.round(w * 0.5)), Math.max(64, Math.round(h * 0.5)));
      };
      composer.addPass(gtao);
      this.gtaoPass = gtao;
    }

    // ---- 2. bloom (linear HDR) ---------------------------------------------------------------
    const bloom = new UnrealBloomPass(
      new THREE.Vector2(width, height),
      opts.bloom.strength, opts.bloom.radius, opts.bloom.threshold,
    );
    composer.addPass(bloom);
    this.bloomPass = bloom;

    // ---- 3. tone map + sRGB encode -----------------------------------------------------------
    // OutputPass reads `renderer.toneMapping` / `renderer.outputColorSpace`, so the AgX swap is a
    // renderer setting, not a pass change.
    this.outputPass = new OutputPass();
    composer.addPass(this.outputPass);

    // ---- 4. SMAA (display-referred) ----------------------------------------------------------
    this.smaaPass = new SMAAPass();
    composer.addPass(this.smaaPass);

    // ---- 5. film grade + dither (last: nothing re-quantises the 8-bit output after it) -------
    const film = new ShaderPass(FILM_SHADER as any);
    film.enabled = false;
    this.filmPass = film;
    composer.addPass(film);
    this.pushFilmTuning();

    composer.setPixelRatio(pixelRatio);
    composer.setSize(width, height);

    // per-pass timers (one boolean check per pass per frame; only `gl.finish()` when measuring)
    this.timer('render', this.renderPass);
    if (this.hazePass) this.timer('haze', this.hazePass);
    if (this.gtaoPass) this.timer('gtao', this.gtaoPass);
    this.timer('bloom', this.bloomPass);
    this.timer('output', this.outputPass);
    this.timer('smaa', this.smaaPass);
    this.timer('film', this.filmPass);
  }

  /**
   * Push the gate table onto the passes. ALLOCATION-FREE: booleans and numbers only, so a preset
   * step (the fps ladder, the GRAPHICS setting) cannot allocate a single object or rebuild a
   * render target — the same rule `quality.ts` enforces for shadow maps and terrain indices.
   * Returns true when at least one pass is enabled (i.e. the composer is worth running at all).
   */
  applyGates(patch: Partial<PostGates> & { bloomScale?: number; bloomStrength?: number }): boolean {
    const g = this.gates;
    if (patch.gtao !== undefined) g.gtao = patch.gtao === true;
    if (patch.ssr !== undefined) g.ssr = patch.ssr === true;
    if (patch.bloom !== undefined) g.bloom = patch.bloom === true;
    if (patch.film !== undefined) g.film = patch.film === true;
    if (patch.smaa !== undefined) g.smaa = patch.smaa === true;
    if (patch.volumetric !== undefined) g.volumetric = patch.volumetric === true && this.hazePass !== null;
    if (patch.bloomScale !== undefined) {
      const s = patch.bloomScale > 0 ? patch.bloomScale : 1;
      this.tuning.bloomScale = s;
    }
    if (patch.bloomStrength !== undefined) {
      this.tuning.bloomStrength = patch.bloomStrength;
      this.bloomBase = patch.bloomStrength;
    }

    if (this.gtaoPass) this.gtaoPass.enabled = g.gtao && this.gtaoPass !== null;
    this.bloomPass.enabled = g.bloom;
    this.bloomPass.strength = this.bloomBase * (this.tuning.bloomScale > 0 ? this.tuning.bloomScale : 1);
    this.smaaPass.enabled = g.smaa;
    this.filmPass.enabled = g.film;
    if (this.ssrPass) this.ssrPass.enabled = g.ssr;
    if (this.hazePass) this.hazePass.enabled = g.volumetric;

    return g.gtao || g.bloom || g.film || g.smaa || g.ssr || g.volumetric;
  }

  /** True when any pass is on — the replacement for `quality.usePost`. */
  get anyEnabled(): boolean {
    const g = this.gates;
    return g.gtao || g.bloom || g.film || g.smaa || g.ssr || g.volumetric;
  }

  /** Live re-tune (probes + LIGHT_RIG). Numbers only, no allocation. */
  setTuning(patch: Partial<PostTuning>): PostTuning {
    const t = this.tuning;
    if (patch.gtaoRadius !== undefined) t.gtaoRadius = patch.gtaoRadius;
    if (patch.gtaoScale !== undefined) t.gtaoScale = patch.gtaoScale;
    if (patch.gtaoBlend !== undefined) t.gtaoBlend = patch.gtaoBlend;
    if (patch.gtaoSamples !== undefined) t.gtaoSamples = patch.gtaoSamples;
    if (patch.gtaoDistanceExponent !== undefined) t.gtaoDistanceExponent = patch.gtaoDistanceExponent;
    if (patch.gtaoThickness !== undefined) t.gtaoThickness = patch.gtaoThickness;
    if (patch.filmContrast !== undefined) t.filmContrast = patch.filmContrast;
    if (patch.filmSaturation !== undefined) t.filmSaturation = patch.filmSaturation;
    if (patch.filmVignette !== undefined) t.filmVignette = patch.filmVignette;
    if (patch.filmGrain !== undefined) t.filmGrain = patch.filmGrain;
    if (patch.filmDither !== undefined) t.filmDither = patch.filmDither;
    if (patch.hazeGain !== undefined) t.hazeGain = patch.hazeGain;
    if (patch.bloomScale !== undefined) t.bloomScale = patch.bloomScale;

    if (this.gtaoPass) {
      this.gtaoPass.updateGtaoMaterial({
        radius: t.gtaoRadius, distanceExponent: t.gtaoDistanceExponent,
        thickness: t.gtaoThickness, scale: t.gtaoScale, samples: t.gtaoSamples,
      });
      this.gtaoPass.blendIntensity = t.gtaoBlend;
    }
    this.pushFilmTuning();
    if (this.hazePass) this.hazePass.setGain(t.hazeGain);
    this.bloomPass.strength = this.bloomBase * (t.bloomScale > 0 ? t.bloomScale : 1);
    return { ...t };
  }

  private pushFilmTuning(): void {
    const u: any = (this.filmPass as any).uniforms;
    if (!u) return;
    const t = this.tuning;
    if (u.uContrast) u.uContrast.value = t.filmContrast;
    if (u.uSaturation) u.uSaturation.value = t.filmSaturation;
    if (u.uVignette) u.uVignette.value = t.filmVignette;
    if (u.uGrain) u.uGrain.value = t.filmGrain;
    if (u.uDither) u.uDither.value = t.filmDither;
  }

  /** The composer's own buffers carry the depth GTAO samples; keep them the size of the canvas. */
  setSize(width: number, height: number, pixelRatio?: number): void {
    const pr = pixelRatio ?? this.renderer.getPixelRatio();
    this.composer.setPixelRatio(pr);
    this.composer.setSize(width, height);
  }

  /**
   * SSR, loaded on demand. three's SSRPass re-renders the scene (beauty + normals, + metalness in
   * selective mode) before it ray-marches, so it is a desktop-only, opt-in effect: this returns
   * once the pass is in the chain, at the head of the HDR section (it must read the un-bloomed
   * beauty buffer).
   */
  async enableSSR(on = true): Promise<boolean> {
    if (!on) { if (this.ssrPass) this.ssrPass.enabled = false; return false; }
    if (!this.ssrPass) {
      try {
        const mod: any = await import('three/examples/jsm/postprocessing/SSRPass.js');
        const SSRP = mod.SSRPass;
        const pass = new SSRP({
          renderer: this.renderer, scene: this.scene, camera: this.camera,
          width: Math.max(64, this.composer.readBuffer?.width ?? 512),
          height: Math.max(64, this.composer.readBuffer?.height ?? 512),
        });
        pass.opacity = 0.5;
        pass.maxDistance = 6;
        pass.thickness = 0.02;
        pass.blur = true;
        pass.output = 1; // SSRPass.OUTPUT.Default
        const at = this.gtaoPass ? 2 : 1;
        this.composer.passes.splice(at, 0, pass);
        const pr = this.renderer.getPixelRatio();
        const size = this.renderer.getSize(new THREE.Vector2());
        pass.setSize(size.x * pr, size.y * pr);
        this.ssrPass = pass;
        this.timer('ssr', pass);
      } catch (e) {
        console.warn('[post] SSRPass unavailable', e);
        return false;
      }
    }
    this.ssrPass.enabled = true;
    this.gates.ssr = true;
    return true;
  }

  /**
   * Point the haze march at the warm floods. Called from applyLightRig after the cones are aimed,
   * so the shafts sit on the pools. No-op on the phone (no pass).
   */
  syncHaze(scene: THREE.Scene): void {
    if (!this.hazePass) return;
    const lamps: { pos: THREE.Vector3; dir: THREE.Vector3; color: THREE.Color }[] = [];
    scene.traverse((o: any) => {
      if (!o || o.isSpotLight !== true) return;
      const c = o.color as THREE.Color;
      if (!(c && c.r > c.b)) return;
      const dir = new THREE.Vector3();
      if (o.target) dir.subVectors(o.target.position, o.position);
      if (dir.lengthSq() < 1e-6) dir.set(0, -1, 0);
      dir.normalize();
      lamps.push({ pos: o.position.clone(), dir, color: c.clone() });
    });
    this.hazePass.setLamps(lamps.slice(0, 4));
  }

  /** Render one frame through the graph. */
  render(): void {
    // The film grain advances with wall time, not with the sim: it is a lens effect.
    const u: any = (this.filmPass as any).uniforms;
    if (u && u.uTime) u.uTime.value = (performance.now() * 0.001) % 1000;
    this.composer.render();
    this.frames++;
  }

  // ---------------------------------------------------------------- per-pass measurement ----
  private timer(label: string, pass: any): void {
    const orig = pass.render.bind(pass);
    const self = this;
    pass.render = function (r: any, w: any, rd: any, dt: number, mask: boolean): void {
      if (!self.timing) { orig(r, w, rd, dt, mask); return; }
      const gl = r.getContext();
      gl.finish();
      const t0 = performance.now();
      orig(r, w, rd, dt, mask);
      gl.finish();
      self.tAcc[label] = (self.tAcc[label] || 0) + (performance.now() - t0);
      self.tN[label] = (self.tN[label] || 0) + 1;
    };
    this.timers.push({ label, pass, orig });
  }

  /** Zero the per-pass accumulators. */
  resetTimers(): void {
    this.tAcc = {};
    this.tN = {};
  }

  /** Turn the per-pass timers on/off (each enabled pass is bracketed by gl.finish()). */
  setTiming(on: boolean): void {
    this.timing = on === true;
  }

  /** Average ms per pass since the last resetTimers(). */
  passMs(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const k of Object.keys(this.tAcc)) {
      const n = this.tN[k] || 0;
      out[k] = n > 0 ? +(this.tAcc[k] / n).toFixed(3) : 0;
    }
    return out;
  }

  /** A snapshot for the probes. */
  summary(): Record<string, any> {
    const g = this.gates;
    return {
      enabled: { ...g },
      anyEnabled: this.anyEnabled,
      order: (this.composer.passes as any[]).map((p) => p?.constructor?.name ?? 'pass'),
      active: (this.composer.passes as any[]).filter((p) => p && p.enabled !== false).map((p) => p?.constructor?.name ?? 'pass'),
      hasAoDepth: this.aoDepth !== null,
      aoScale: this.tuning.gtaoScale,
      frames: this.frames,
    };
  }
}

/**
 * Build the graph. `withAo` is a boot-time decision (a desktop-only allocation): the phone path
 * never runs the composer at all, so it never needs the depth texture or the AO buffers.
 */
export function createPostFx(opts: PostFxOptions): PostFx {
  return new PostFx(opts);
}
