/**
 * src/crowd.ts - the two halves of the venue crowd and the thing that makes it move.
 *
 * The bowl (src/stadium.ts) decides WHERE people sit; this module decides what they look like and
 * how they behave. Two renderers, one set of uniforms:
 *
 *   NEAR   rows 0..NEAR_ROWS        instanced 56-triangle actors (torso + shoulders + head + legs +
 *                                   two arms) lights by the arena's own PBR rig, i.e. they take
 *                                   the key light, the floods and the fog like any other surface.
 *                                   One InstancedMesh per 45 degree sector, frustum culled on its
 *                                   own sphere, so the frustum drops the sectors behind the camera
 *                                   and QualityManager's `crowdFraction` still thins them.
 *
 *   FAR    every row above + the     ONE InstancedBufferGeometry of camera-facing billboards,
 *          upper deck               2 triangles and 2 texture lookups each, an atlas of figure
 *                                   silhouettes, one draw call for the whole rim of the building.
 *                                   2 tris x ~6k instances = 12k triangles for the entire upper
 *                                   bowl, which is where 3/4 of the spectators actually are.
 *
 * ANIMATION is entirely in the vertex shaders: one InstancedBufferAttribute (`aReact` / `iData`)
 * carries each spectator's own phase, eagerness, bowl angle and a light seed, and five shared
 * uniforms drive them. Nothing per-instance is ever written from JS after the build - the driver
 * below only writes five floats a frame (plus the LED ribbon's texture offset), so the crowd costs
 * no CPU per frame and no allocation.
 *
 * WHAT DRIVES IT (`startCrowdVitals`, the venue reaction bus):
 *   - the judges' credited move log (`__MJ.game.stats.moves`, with `family` and `tier`) - the same
 *     feed the audio crowd reacts to, so the stands stand up on the same event the roar lands on;
 *   - air time (the truck's height) as ANTICIPATION: the crowd leans in while the truck is still
 *     in the air, before the move is credited;
 *   - "the wave": when nothing is happening, a Mexican wave travels round the bowl every 45-110 s;
 *   - phone lights: a twinkle in the far rows that thickens with the reaction level.
 */
import * as THREE from 'three';

// ---------------------------------------------------------------- shared uniforms

export interface CrowdUniforms {
  uTime: { value: number };
  /** 0..1 - how much of the building is on its feet right now. */
  uStand: { value: number };
  /** Amplitude of the travelling wave (0 = none). */
  uWaveAmp: { value: number };
  /** Bowl angle (radians) of the wave's crest. */
  uWaveTheta: { value: number };
  /** Phone-light density 0..1. */
  uFlash: { value: number };
  /** 0..1 - how big the applause claps/bobs are (a follow-through on a big move). */
  uHype: { value: number };
}

export function makeCrowdUniforms(): CrowdUniforms {
  return {
    uTime: { value: 0 },
    uStand: { value: 0.06 },
    uWaveAmp: { value: 0 },
    uWaveTheta: { value: 0 },
    uFlash: { value: 0.06 },
    uHype: { value: 0 },
  };
}

/** Shared GLSL: the angular distance helper (short way round the bowl) and the flash roll. */
const GLSL_COMMON = /* glsl */`
float mjAngDiff(float a, float b) {
  return mod(a - b + 3.14159265, 6.2831853) - 3.14159265;
}
// One phone-light roll per instance, re-drawn ~0.8 times a second.
float mjFlashRoll(float t, float seed, float density) {
  float bucket = floor(t * 0.8 + seed * 43.0);
  float r = fract(sin(bucket * 12.9898 + seed * 78.233) * 43758.5453);
  return step(1.0 - density * 0.10, r);
}
// 0..1 stand-up amount for a spectator at bowl angle \`ang\`.
float mjReact(float ang, float eager, float t, float stand, float waveAmp, float waveTheta, float hype) {
  float band = exp(-pow(mjAngDiff(ang, waveTheta) / 0.40, 2.0));
  float react = stand * (0.45 + 0.55 * eager) + waveAmp * band * (0.55 + 0.45 * eager);
  react += hype * 0.22 * (sin(t * 6.2 + eager * 12.6) * 0.5 + 0.5);
  return clamp(react, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------- the near actors

const PART_BODY = 0;
const PART_ARM = 1;
const PART_FLASH = 2;
const PART_LEGS = 3;

/** Triangles one near actor costs. */
export const NEAR_ACTOR_TRIS = 58;

/**
 * One spectator in 58 triangles, origin on the deck at the seat, +Z facing the field:
 * legs (stays put), torso, shoulders, octahedron head, two arms hanging from the shoulders (which
 * the vertex shader rotates up when the stand cheers) and a 2-triangle quad that only appears when
 * that spectator's phone light fires.
 *
 * `aPart` tells the vertex shader which piece it is looking at; `color` is the clothes (white =
 * take the per-instance colour) with skin tones on the head.
 */
export function nearActorGeometry(): THREE.BufferGeometry {
  const parts: { g: THREE.BufferGeometry; part: number; skin?: boolean }[] = [];

  const legs = new THREE.BoxGeometry(0.34, 0.30, 0.46);
  legs.translate(0, 0.15, 0.15);
  parts.push({ g: legs, part: PART_LEGS });

  // Narrower torso, wider shoulders, a bigger head: at a trackside camera (~12-18 m, ~50 px
  // tall) a cube reads as a seat and this silhouette reads as a person.
  const torso = new THREE.BoxGeometry(0.36, 0.54, 0.24);
  torso.translate(0, 0.56, 0.0);
  parts.push({ g: torso, part: PART_BODY });

  const shoulders = new THREE.BoxGeometry(0.58, 0.12, 0.22);
  shoulders.translate(0, 0.86, 0.0);
  parts.push({ g: shoulders, part: PART_BODY });

  const head = new THREE.OctahedronGeometry(0.172, 0);
  head.scale(0.92, 1.24, 0.86);
  head.translate(0, 1.10, 0.03);
  parts.push({ g: head, part: PART_BODY, skin: true });

  for (const sx of [-1, 1]) {
    const arm = new THREE.BoxGeometry(0.11, 0.40, 0.13);
    arm.translate(sx * 0.27, 0.68, 0.02);
    parts.push({ g: arm, part: PART_ARM });
  }

  // the phone light: a small quad in the local XY plane, at head height. Collapsed to zero area by
  // the shader unless this spectator is flashing.
  const fq = new THREE.PlaneGeometry(0.26, 0.26);
  fq.translate(0, 1.02, 0.06);
  parts.push({ g: fq, part: PART_FLASH });

  const baked = parts.map((p) => {
    const g = p.g.index ? p.g.toNonIndexed() : p.g;
    return { g, part: p.part, skin: p.skin === true };
  });
  const total = baked.reduce((a, b) => a + b.g.getAttribute('position').count, 0);
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const uv = new Float32Array(total * 2);
  const col = new Float32Array(total * 3);
  const part = new Float32Array(total);
  let o = 0;
  for (const b of baked) {
    const p = b.g.getAttribute('position');
    const n = b.g.getAttribute('normal');
    const t = b.g.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      pos[(o + i) * 3] = p.getX(i); pos[(o + i) * 3 + 1] = p.getY(i); pos[(o + i) * 3 + 2] = p.getZ(i);
      if (n) { nor[(o + i) * 3] = n.getX(i); nor[(o + i) * 3 + 1] = n.getY(i); nor[(o + i) * 3 + 2] = n.getZ(i); }
      if (t) { uv[(o + i) * 2] = t.getX(i); uv[(o + i) * 2 + 1] = t.getY(i); }
      // clothes are white (= the instance colour); heads are skin
      col[(o + i) * 3] = b.skin ? 1.15 : 1.0;
      col[(o + i) * 3 + 1] = b.skin ? 0.82 : 1.0;
      col[(o + i) * 3 + 2] = b.skin ? 0.66 : 1.0;
      part[o + i] = b.part;
    }
    o += p.count;
    b.g.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aPart', new THREE.BufferAttribute(part, 1));
  g.computeBoundingSphere();
  return g;
}

/**
 * The near-actor material: `mats.crowd3d` (MeshStandardMaterial, vertex colours) patched through
 * onBeforeCompile so it keeps the arena's PBR lighting, shadows and fog, and adds the stand-up /
 * lean / arms-up / phone-light behaviour. One program, one material.
 */
export function nearActorMaterial(base: THREE.MeshStandardMaterial, u: CrowdUniforms): THREE.MeshStandardMaterial {
  const mat = base.clone();
  mat.name = 'crowd3d-reactive';
  // The stands are in shadow under the roof. A little fill keeps a coloured shirt and a skin
  // head from disappearing into the seat, without a second light or a second draw.
  mat.roughness = 0.62;
  mat.metalness = 0.0;
  mat.emissive = new THREE.Color(0x3a332c);
  mat.emissiveIntensity = 0.85;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = u.uTime;
    shader.uniforms.uStand = u.uStand;
    shader.uniforms.uWaveAmp = u.uWaveAmp;
    shader.uniforms.uWaveTheta = u.uWaveTheta;
    shader.uniforms.uFlash = u.uFlash;
    shader.uniforms.uHype = u.uHype;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aPart;
        attribute vec4 aReact;      // phase, eagerness, bowl angle, light seed
        uniform float uTime;
        uniform float uStand;
        uniform float uWaveAmp;
        uniform float uWaveTheta;
        uniform float uFlash;
        uniform float uHype;
        ${GLSL_COMMON}`,
      )
      .replace(
        '#include <color_vertex>',
        `#include <color_vertex>
        #ifdef USE_COLOR
          vColor.rgb = mix(vColor.rgb, vec3(7.0, 6.6, 5.6), mjFlashRoll(uTime, aReact.w, uFlash) * step(1.5, aPart));
        #endif`,
      )
      .replace(
        '#include <begin_vertex>',
        `vec3 transformed = vec3( position );
        {
          float react = mjReact(aReact.z, aReact.y, uTime, uStand, uWaveAmp, uWaveTheta, uHype);
          float idly = sin(uTime * (0.9 + aReact.x * 1.7) + aReact.x * 6.2831) * 0.5 + 0.5;
          float stand = react + 0.05 * idly;
          if (aPart > 1.5) {
            // the phone light: collapsed to nothing unless it is this spectator's turn
            transformed = mjFlashRoll(uTime, aReact.w, uFlash) > 0.5
              ? vec3(position.x, position.y, position.z)
              : vec3(0.0);
          } else if (aPart > 0.5 && aPart < 1.5) {
            // an arm: rotate it about the shoulder, up and slightly out, as the stand cheers
            float a = 2.6 * stand;
            float sgn = sign(position.x);
            vec2 p = vec2(abs(position.x) - 0.27, position.y - 0.88);
            float ca = cos(a), sa = sin(a);
            vec2 q = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
            transformed.x = sgn * (abs(q.x) + 0.27);
            transformed.y = q.y + 0.88 + stand * 0.30;
            transformed.z = position.z - stand * 0.04;
          } else if (aPart > 2.5) {
            // legs stay planted on the deck
            transformed.y += 0.0;
          } else {
            transformed.y += stand * 0.30;
            transformed.z -= stand * 0.05;
          }
        }`,
      );
  };
  mat.customProgramCacheKey = () => 'mj-near-crowd-v1';
  return mat;
}

// ---------------------------------------------------------------- the far impostors

const ATLAS_COLS = 4;
const ATLAS_ROWS = 1;
const TILE_W = 64;
const TILE_H = 128;

/**
 * The impostor atlas: four figure silhouettes (seated, standing, arms up, one arm up) drawn once on
 * a canvas. 256 x 128 px - 128 KB of VRAM for the whole upper bowl.
 */
export function crowdAtlasTexture(): THREE.Texture {
  const W = TILE_W * ATLAS_COLS, H = TILE_H * ATLAS_ROWS;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  if (c) {
    c.clearRect(0, 0, W, H);
    for (let i = 0; i < ATLAS_COLS; i++) {
      const x0 = i * TILE_W;
      // pose 0 seated, 1 standing, 2 both arms up, 3 one arm up. The BODY is mid-grey (it gets
      // multiplied by the clothes colour) and the HEAD is near-white, which the fragment shader
      // reads as a mask and paints skin - so a far stand reads as dark bodies with lit heads in
      // rows, which is exactly what a real crowd looks like from 80 m. A uniformly bright figure
      // just reads as noise.
      const top = i === 0 ? 44 : 26;          // head top
      const sh = top + 20;                    // shoulder line
      // legs / lap
      c.fillStyle = 'rgba(120,120,120,0.95)';
      c.beginPath();
      c.moveTo(x0 + 19, sh + 16);
      c.lineTo(x0 + 45, sh + 16);
      c.lineTo(x0 + 50, 126);
      c.lineTo(x0 + 14, 126);
      c.closePath();
      c.fill();
      // torso: a trapezoid, brighter at the shoulders
      const grd = c.createLinearGradient(0, sh, 0, 126);
      grd.addColorStop(0, 'rgba(205,205,205,1)');
      grd.addColorStop(1, 'rgba(110,110,110,0.95)');
      c.fillStyle = grd;
      c.beginPath();
      c.moveTo(x0 + 21, sh);
      c.lineTo(x0 + 43, sh);
      c.lineTo(x0 + 47, 100);
      c.lineTo(x0 + 17, 100);
      c.closePath();
      c.fill();
      // arms
      c.strokeStyle = 'rgba(175,175,175,0.98)';
      c.lineWidth = 7;
      c.lineCap = 'round';
      if (i === 2) {
        c.beginPath(); c.moveTo(x0 + 22, sh + 4); c.lineTo(x0 + 12, top - 6); c.stroke();
        c.beginPath(); c.moveTo(x0 + 42, sh + 4); c.lineTo(x0 + 52, top - 6); c.stroke();
      } else if (i === 3) {
        c.beginPath(); c.moveTo(x0 + 22, sh + 4); c.lineTo(x0 + 20, sh + 26); c.stroke();
        c.beginPath(); c.moveTo(x0 + 42, sh + 4); c.lineTo(x0 + 50, top - 6); c.stroke();
      } else {
        c.beginPath(); c.moveTo(x0 + 22, sh + 4); c.lineTo(x0 + 17, sh + 26); c.stroke();
        c.beginPath(); c.moveTo(x0 + 42, sh + 4); c.lineTo(x0 + 47, sh + 26); c.stroke();
      }
      // head: pure white in the atlas so the fragment shader recognises it and paints skin
      c.fillStyle = 'rgba(255,255,255,1)';
      c.beginPath();
      c.ellipse(x0 + 32, top + 8, 9.5, 11, 0, 0, Math.PI * 2);
      c.fill();
    }
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

export interface ImpostorData {
  /** World position of each seat. */
  offsets: Float32Array;   // 3 per instance
  /** scale (m), shade 0..1, bowl angle (rad), light seed 0..1. */
  data: Float32Array;      // 4 per instance
  /** Clothes colour. */
  colors: Float32Array;    // 3 per instance
}

/**
 * The far-crowd material: one draw call for the entire upper bowl. Billboards are built in view
 * space (cheap, and at 25 m+ indistinguishable from a spherical billboard), the atlas tile is
 * picked by the reaction level so a whole block of the stand raises its arms together, and the
 * fog / tone mapping match the rest of the scene ("the far tier has to sit in the same air as the
 * near tier or the bowl reads as two pictures glued together").
 */
export function impostorMaterial(atlas: THREE.Texture, u: CrowdUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    name: 'crowd-impostor',
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uAtlas: { value: null },
        uTime: { value: 0 },
        uStand: { value: 0 },
        uWaveAmp: { value: 0 },
        uWaveTheta: { value: 0 },
        uFlash: { value: 0.06 },
        uHype: { value: 0 },
        uTint: { value: new THREE.Color(1, 1, 1) },
      },
    ]),
    vertexShader: /* glsl */`
      attribute vec3 iOffset;
      attribute vec4 iData;      // scale, shade, bowl angle, light seed
      attribute vec3 iColor;
      uniform float uTime;
      uniform float uStand;
      uniform float uWaveAmp;
      uniform float uWaveTheta;
      uniform float uFlash;
      uniform float uHype;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vFlash;
      varying float vShade;
      #include <common>
      #include <fog_pars_vertex>
      ${GLSL_COMMON}
      void main() {
        float ang = iData.z;
        float eager = fract(iData.w * 7.31);
        float react = mjReact(ang, eager, uTime, uStand, uWaveAmp, uWaveTheta, uHype);
        float scale = iData.x;
        float h = mix(0.60, 0.86, react) * scale;
        float w = 0.44 * scale;
        float bob = react * (0.05 * sin(uTime * 5.5 + iData.w * 31.0));
        vec4 mvPosition = viewMatrix * vec4(iOffset.x, iOffset.y + h * 0.5 + bob, iOffset.z, 1.0);
        mvPosition.xy += vec2(position.x * w, position.y * h);
        gl_Position = projectionMatrix * mvPosition;
        // atlas tile from the reaction: seated / standing / both arms up / one arm up
        float tile = react > 0.62 ? 2.0 : (react > 0.30 ? 1.0 : (iData.y > 0.72 ? 3.0 : 0.0));
        vUv = vec2((uv.x + tile) / ${ATLAS_COLS}.0, uv.y);
        // the impostor is UNLIT, so its colour has to carry the arena's own light: the clothes
        // colours are linear albedos (0.02-0.1) and a bare albedo renders as a black dot.
        vColor = iColor * (0.72 + 0.55 * iData.y) * 3.15;
        vShade = 0.80 + 0.20 * uv.y + 0.30 * react;
        vFlash = mjFlashRoll(uTime, iData.w, uFlash) * step(0.55, fract(iData.w * 13.7));
        // height fog (lighting.ts) reads transformed out of three's fog chunk. This billboard
        // never goes through begin_vertex, so the seat position stands in for it.
        vec3 transformed = iOffset;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uAtlas;
      uniform vec3 uTint;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vFlash;
      varying float vShade;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec4 t = texture2D(uAtlas, vUv);
        if (t.a < 0.35) discard;
        // the atlas head is near-white: paint it skin so a block of them reads as people
        float head = smoothstep(0.80, 0.97, t.r);
        vec3 body = t.rgb * vColor * uTint * vShade;
        vec3 skin = vec3(2.05, 1.62, 1.30) * uTint;
        vec3 col = mix(body, skin, head);
        col = mix(col, vec3(6.0, 5.6, 4.8), vFlash);
        gl_FragColor = vec4(col, 1.0);
        #include <fog_fragment>
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    side: THREE.DoubleSide,
    fog: true,
  });
  mat.uniforms.uAtlas.value = atlas;
  mat.uniforms.uTime = u.uTime;
  mat.uniforms.uStand = u.uStand;
  mat.uniforms.uWaveAmp = u.uWaveAmp;
  mat.uniforms.uWaveTheta = u.uWaveTheta;
  mat.uniforms.uFlash = u.uFlash;
  mat.uniforms.uHype = u.uHype;
  return mat;
}

/** The quad every impostor is drawn as: unit billboard, 2 triangles. */
function impostorQuad(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([
    -0.5, -0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 0,
  ], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  g.setIndex([0, 2, 1, 1, 2, 3]);
  return g;
}

export function buildImpostors(data: ImpostorData, mat: THREE.Material, name: string): THREE.Mesh {
  const n = data.data.length / 4;
  const base = impostorQuad();
  const geo = new THREE.InstancedBufferGeometry();
  geo.index = base.index;
  geo.setAttribute('position', base.getAttribute('position'));
  geo.setAttribute('uv', base.getAttribute('uv'));
  geo.setAttribute('iOffset', new THREE.InstancedBufferAttribute(data.offsets, 3));
  geo.setAttribute('iData', new THREE.InstancedBufferAttribute(data.data, 4));
  geo.setAttribute('iColor', new THREE.InstancedBufferAttribute(data.colors, 3));
  geo.instanceCount = n;
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = name;
  mesh.matrixAutoUpdate = false;
  mesh.frustumCulled = false;      // one draw call for the whole rim; 2 tris each, so culling it per sector is not worth a draw
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = -1;
  return mesh;
}

// ---------------------------------------------------------------- the reaction driver

/** What `startCrowdVitals` needs to read off `__MJ` (all null-checked: it runs before `__MJ` exists). */
export interface VitalsExtras {
  /** Called with the frame's dt so the LED ribbon can scroll and anything else can animate. */
  onFrame?: (dt: number, now: number) => void;
}

/**
 * The venue reaction bus. ONE requestAnimationFrame callback that writes five uniforms (and, if it
 * was given one, the LED scroll) - no allocation, no traversal of the crowd, no per-instance work
 * ever again. It reads the same game state the audio crowd's `setRun` reads, so the picture and the
 * sound react to the same credited move:
 *
 *   `__MJ.game.stats.moves`  credited moves (family + tier) -> a stand-up impulse scaled by tier
 *   `__MJ.truck.root.position.y`                             -> anticipation while the truck is in the air
 *   `__MJ.game.phase`                                        -> the run gate (idle fidget between runs)
 *   `__MJ.game.timer`                                        -> the last 10 seconds lift the building
 */
export function startCrowdVitals(u: CrowdUniforms, extras: VitalsExtras = {}): { stop(): void; state(): unknown; tick(): void } {
  let raf = 0;
  let last = (typeof performance !== 'undefined' ? performance.now() : 0);
  const t0 = last;
  let movesSeen = -1;
  let stand = 0.06;
  let hype = 0;
  let waveT = -1;
  let waveAmp = 0;
  let waveTheta = 0;
  let nextWave = 26 + Math.random() * 20;
  let flash = 0.06;
  let stopped = false;
  let yawRate = 0;
  let airNow = 0;
  let prevFx = 0;
  let prevFz = 1;
  let haveYaw = false;
  // a small deterministic-ish LCG so the wave timing never repeats exactly
  let rndState = 0x9e3779b9;
  const rnd = () => {
    rndState = (rndState * 1664525 + 1013904223) & 0x7fffffff;
    return rndState / 0x7fffffff;
  };

  const tick = () => {
    if (stopped) return;
    raf = requestAnimationFrame(tick);
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    const t = (now - t0) / 1000;

    let kick = 0;
    let air = 0;
    let live = 0;
    try {
      const mj: any = (window as any).__MJ;
      const game: any = mj && mj.game;
      if (game) {
        const moves = game.stats && game.stats.moves;
        if (moves) {
          const n = moves.length;
          if (movesSeen < 0) movesSeen = n;
          else if (n > movesSeen) {
            for (let i = Math.max(movesSeen, n - 4); i < n; i++) {
              const tier = Number(moves[i] && moves[i].tier);
              if (Number.isFinite(tier)) kick = Math.max(kick, Math.min(1, (tier - 0.65) / 1.25));
            }
            // a fresh run resets the log
            movesSeen = n;
          } else if (n < movesSeen) {
            movesSeen = n;
          }
        }
        const phase = String(game.phase || '');
        live = phase === 'running' || phase === 'countdown' ? 1 : 0;
        const timer = Number(game.timer);
        if (live && Number.isFinite(timer) && timer < 10) kick = Math.max(kick, 0.35 + 0.25 * (1 - timer / 10));
        if (phase === 'ended') kick = Math.max(kick, 0.5);
        const root = mj.truck && mj.truck.root;
        if (root && root.position) {
          const y = Number(root.position.y) || 0;
          let down = 0;
          const tel = mj.truck.telemetry && mj.truck.telemetry();
          if (tel && tel.contact) {
            for (let i = 0; i < 4; i++) if (tel.contact[i]) down++;
          }
          // Rest ride is ~1.6 m. Any wheel-up jump counts, not only a 4 m moonshot — the near
          // rows have to change pose on the air the camera can actually see.
          const lifted = down === 0 && y > 2.05;
          air = lifted ? Math.min(1, 0.7 + Math.max(0, y - 2.3) / 6) : Math.min(1, Math.max(0, (y - 3.6) / 4.5));
          const q = root.quaternion;
          if (q && dt > 1e-4) {
            const fx = 2 * (q.x * q.z + q.w * q.y);
            const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
            const len = Math.hypot(fx, fz) || 1;
            const nx = fx / len, nz = fz / len;
            if (haveYaw) {
              const cross = prevFx * nz - prevFz * nx;
              const dot = Math.min(1, Math.max(-1, prevFx * nx + prevFz * nz));
              yawRate = Math.atan2(cross, dot) / dt;
            }
            prevFx = nx; prevFz = nz; haveYaw = true;
          }
        }
      }
    } catch { /* the crowd must never be the thing that throws */ }

    // ---- stand-up envelope: an impulse from a credited move, then a slow settle to idle -------
    if (kick > 0) {
      stand = Math.max(stand, 0.30 + 0.70 * kick);
      hype = Math.max(hype, kick);
    }
    air = Math.min(air, 0.85);
    const target = Math.max(0.06 + 0.05 * live, air * 0.55);
    stand += (Math.max(target, 0) - stand) * Math.min(1, dt * (stand > target ? 1.6 : 6.0));
    hype *= Math.exp(-dt * 0.9);
    // Hold the pose for as long as the truck is actually airborne or yawing. The decay above
    // would otherwise pull a one-frame impulse straight back to idle before a screenshot lands.
    const yawAbs = Math.abs(yawRate);
    if (yawAbs > 0.5) {
      const yk = Math.min(1, (yawAbs - 0.5) / 1.5);
      stand = Math.max(stand, 0.5 + 0.46 * yk);
      hype = Math.max(hype, 0.4 + 0.55 * yk);
    }
    if (air > 0.35) {
      stand = Math.max(stand, 0.58 + 0.38 * air);
      hype = Math.max(hype, 0.45 * air);
    }
    airNow = air;

    // ---- the wave: only when nothing else is happening ---------------------------------------
    if (waveT < 0) {
      nextWave -= dt;
      if (nextWave <= 0 && stand < 0.30) {
        waveT = 0;
        waveTheta = rnd() * Math.PI * 2;
        nextWave = 45 + rnd() * 65;
      }
    } else {
      waveT += dt;
      waveTheta += dt * 1.25;                       // ~5 s a revolution round the bowl
      waveAmp = waveT < 1.2 ? waveT / 1.2 * 0.85 : Math.max(0, 0.85 - (waveT - 1.2) * 0.19);
      if (waveAmp <= 0.001 || stand > 0.55) { waveT = -1; waveAmp = 0; }
    }

    // ---- phone lights thicken with the mood --------------------------------------------------
    const flashTarget = 0.05 + 0.30 * stand + 0.25 * air;
    flash += (flashTarget - flash) * Math.min(1, dt * 2.5);

    u.uTime.value = t;
    u.uStand.value = stand;
    u.uWaveAmp.value = waveAmp;
    u.uWaveTheta.value = waveTheta;
    u.uFlash.value = flash;
    u.uHype.value = hype;

    if (extras.onFrame) extras.onFrame(dt, t);
  };
  raf = requestAnimationFrame(tick);

  return {
    stop() { stopped = true; if (raf) cancelAnimationFrame(raf); },
    /** One sample. The rAF loop calls this; a frozen page (screenshots) can call it too. */
    tick,
    state() {
      return {
        stand, waveAmp, waveTheta, waveT, flash, hype, moves: Math.max(0, movesSeen),
        nextWave, running: !stopped, yawRate, air: airNow,
      };
    },
  };
}
