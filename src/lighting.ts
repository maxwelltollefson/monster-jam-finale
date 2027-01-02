/**
 * Stadium lighting rig — one place where the arena's exposure is decided.
 *
 * `src/arena.ts` builds the physical rig (a key directional + hemisphere fill + four warm spot
 * floods + a cool back/rim spot, all with the intensities it was authored with) and `src/assets.ts`
 * builds the HDRI `scene.environment`. Neither file knows about the others' contribution, so the
 * combined rig used to blow the Monster Jam dirt out to pale beige and clip the truck's white /
 * silver livery: measured from the chase camera a flat dirt patch read sRGB (137,128,120) against
 * a dirt texture whose own mean is (92,80,63), i.e. the light multiplied the albedo by 2.4x in
 * red and 3.8x in blue (the HDRI's diffuse irradiance at 0.55 plus a 2.7 key were doing the damage).
 *
 * This module rebalances the *same* lights from outside (no arena.ts edit): the rig below is the
 * single source of truth for exposure, light intensities, the HDRI's share and the post chain's
 * bloom. It is applied once at boot from main.ts and can be re-applied live through
 * `__MJ.setLightRig({...})` for tuning probes.
 *
 * Light->factor mapping (see `findRigLights`):
 *   - every DirectionalLight        -> `key`         (the shadow caster)
 *   - every HemisphereLight         -> `hemisphere`  (what the crowd and stands are lit by)
 *   - SpotLights whose colour is    -> `flood`       (the four warm pitch floods)
 *     warmer than neutral (r > b)
 *   - SpotLights cooler than neutral-> `rim`         (the cool back spot)
 */
import * as THREE from 'three';
import { detectDevice } from './quality';

export interface LightRig {
  /**
   * renderer.toneMappingExposure. NOTE the tone map moved from **ACES filmic to AgX**: ACES
   * multiplies the HDR buffer by `exposure / 0.6` inside its own curve while three's AgX
   * multiplies by `exposure` alone and then maps through a log2 range, so the two are NOT
   * comparable at the same number. AgX also lifts the shadows (measured on this game: a 0.02
   * linear patch reads 41/255 under AgX against 24/255 under ACES at the same exposure) and
   * rolls the highlights off instead of clipping them, which is the whole reason for the swap.
   * The value below was re-tuned against pixel means of the same camera pose (see the table in
   * docs/GRAPHICS-BASELINE.md §5 — the ACES baseline is dirt beside the truck (124,107,88)).
   */
  exposure: number;
  /** Key directional light intensity (candela-equivalent, three r155+ physical units). */
  key: number;
  /** Hemisphere fill: the only thing lifting the crowd, so it stays low for a night show. */
  hemisphere: number;
  /** Each warm pitch flood (four of them over the field). */
  flood: number;
  /** Cool back/rim spot. */
  rim: number;
  /** scene.environmentIntensity — the HDRI's share of every lit material (incl. truck paint/chrome). */
  environment: number;
  /**
   * The dirt's own IBL slice, absolute (not multiplied by `environment`). The HDRI is what makes
   * the truck's white/silver paint (metalness 1) read as metal, but the same neutral IBL was also
   * lifting the dirt and desaturating it — so the terrain gets the same PMREM texture as its own
   * `envMap` at this lower intensity. three needs the envMap to be set on the material for
   * `envMapIntensity` to be honoured at all (WebGLRenderer overwrites it with
   * `scene.environmentIntensity` whenever `material.envMap === null`).
   */
  dirtEnvironment: number;
  /** UnrealBloomPass. */
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  /**
   * Key light shadow map edge in pixels. Keep this <= the preset's value: the shadow frustum
   * covers the whole 80 x 130 m dirt field, so 2048 is 7 cm/texel against 3.5 cm at 4096 for a
   * quarter of the depth-target memory and shadow-pass fill.
   */
  shadowMapSize: number;
  /**
   * ---- the film grade (src/postFx.ts) -------------------------------------------------------
   * These live in the rig because they are part of the same decision as the exposure: AgX is a
   * flatter curve than ACES filmic, and the numbers below are what puts the blacks and the colour
   * back without giving up AgX's highlight rolloff. Desktop only — the phone renders straight to
   * the canvas and has no post chain at all.
   */
  filmContrast: number;
  filmSaturation: number;
  filmVignette: number;
  filmGrain: number;
  filmDither: number;
  /**
   * GTAO radius in metres. 1.35 reaches under the chassis and into the wheel wells; the tyre
   * contact is the inner part of that, not the whole effect. `gtaoBlend` is the composite.
   */
  gtaoRadius: number;
  gtaoBlend: number;
  /**
   * envMapIntensity for paint, chrome and clearcoat once they carry their own envMap.
   * `environment` is the scene-wide share (and what three stamps onto any material that has
   * no envMap of its own). Dirt is `dirtEnvironment` and is not punched.
   */
  heroEnvironment: number;
  /** Scale on the desktop bowl-haze pass. 0 disables the addition; the pass stays gated off on the phone. */
  hazeGain: number;
}

/**
 * Tuned against pixel samples of the running dev build (the Monster Jam dirt texture mean is
 * sRGB (92,80,63)). Chase camera, truck on the central platform, 1920x1080, PIL means, before ->
 * after:
 *
 *   dirt beside the truck       (217,203,185) -> (124,107, 88)      linear 0.694 -> 0.206
 *   dirt on the centre platform (214,199,180) -> (119,101, 81)      [pure-dirt view]
 *   dirt on the south floor     (141,132,122) -> ( 89, 76, 62)      [pure-dirt view = the albedo]
 *   white/silver livery panels  (207,197,187) -> (136,127,122)
 *   pixels >= 250 in the truck   0.12 %       -> 0.07 %             (a 3 px chrome glint, max 254 -> 255
 *                                                                    on 107 px; the livery panels are 0.00 %)
 *   stands / roof band           (16, 14, 19) -> ( 13, 12, 17)      [still a dark night bowl]
 *
 * The split that does the work: `environment` is back at 1.0 so the metal livery, the crush cars
 * and the crowd get the HDRI they were authored against, while the dirt takes only
 * `dirtEnvironment` of it (0.16) — a rough diffuse material should be lit by the key and the
 * floods, not by a neutral HDRI, which is what used to wash it out to beige. The floods drop
 * 1500 -> 200 cd because they are what pushed the platform dirt (214) over the albedo, and the
 * key keeps its shadow-casting role at 2.4.
 *
 * Note on `hemisphere`: measured in this pipeline it is effectively inert (0 -> 20 moves the bowl
 * by 1/255 — its sky colour is linear 0.03/0.05/0.11 and the crowd's shaded instance colours are
 * darker still), so the crowd is lifted by the HDRI instead, and the 0.36 -> 0.30 here just keeps
 * the rig honest about what is actually lighting the stands.
 */
export const LIGHT_RIG: LightRig = {
  // 1.06 put this camera (10.5, 4.6, -23.5) at mean luma ~159 and parked the
  // right-hand dirt in the AgX shoulder. 0.62, with the floods back at authored
  // candela, lands that frame near 110 — still a night bowl, not a cave.
  // DESKTOP only. The phone has no film grade to pull that shoulder, so
  // applyLightRig substitutes PHONE_EXPOSURE / PHONE_KEY (see below).
  exposure: 0.62,
  // 3/4 key, not an overhead wash. aimSubjectKey() drops the elevation to ~34 deg so the
  // flank facing the camera takes the light and the far flank falls off; the ground only
  // sees the cosine, which is what lifts the body off the dirt.
  key: 4.4,
  // A little cool sky so the upper stands aren't a void. The ground colour is crushed so this
  // fill does not lift the wheel wells or wash out the key shadow.
  hemisphere: 0.16,
  // Authored candela (arena.ts ships 1500). 5200 washed the sideline dirt the
  // elevated camera looks across — a white third of the bowl, seats included via bloom.
  flood: 1400,
  // Cool edge light from the far side, aimed at body height. One spot, no shadow.
  rim: 1200,
  environment: 1.05,
  dirtEnvironment: 0.05,
  /** Paint / chrome / clearcoat only. Dirt stays on dirtEnvironment. */
  heroEnvironment: 2.8,
  // Threshold above 1 so only lamp faces and chrome glints bloom. 0.88 was catching
  // the lit dirt and the 0.38 radius smeared that into the right-hand stands.
  bloomStrength: 0.06,
  bloomRadius: 0.18,
  bloomThreshold: 1.15,
  // Never below the preset: applyLightRig only shrinks, and `high` is a 4096 map.
  shadowMapSize: 4096,
  // Split-tone grade (src/postFx.ts): toe crush on rubber, warm mid on the dirt, chroma
  // held in the paint. Pivot is 0.46 inside the shader, so this is not a flat 1.10.
  filmContrast: 1.18,
  filmSaturation: 1.16,
  filmVignette: 0.24,
  filmGrain: 0.014,
  filmDither: 0.004,
  // ~a chassis width, so the AO reaches under the body and into the wheel wells,
  // not just a tyre-radius kiss on the contact patch.
  gtaoRadius: 1.35,
  gtaoBlend: 1.05,
  /** Desktop bowl haze (half-res march). A hint of shafts, not a veil. Phone never builds the pass. */
  hazeGain: 0.20,
};

/**
 * Phone exposure and key. AgX on the desktop is followed by the film grade, which
 * crushes the shoulder; the phone renders the tone-mapped frame directly, so the
 * desktop key (4.4 at exposure 0.62) lifts the dirt and flattens the gelcoat.
 * These are what applyLightRig writes when detectDevice() is not desktop.
 * A live setLightRig() that moves off the authored desktop numbers is honoured
 * as given, so a probe can still sweep the phone.
 */
const PHONE_EXPOSURE = 0.50;
const PHONE_KEY = 5.4;
/**
 * Phone floods and hemisphere. Neither casts, so they fill the key shadow.
 * Desktop keeps the authored rig. On the phone the key has to be most of
 * the light on the dirt or the truck's shadow is a blush you cannot see.
 */
const PHONE_FLOOD = 160;
const PHONE_HEMI = 0.05;
/**
 * The cool rim is a spot, so it does not cast. At the desktop 1200 cd it
 * fills the dirt the key shadow lands on and the phone chase shows no truck
 * shadow at all. Keep a hint of an edge, not a second key.
 */
const PHONE_RIM = 180;
/**
 * envMapIntensity for the mounted hero's clearcoat on the phone. The boot-time
 * punch runs before the body exists, and tuneHero then writes 0.55 — with no
 * envMap of its own the gelcoat never gets the studio sheen the garage shows.
 * Below the desktop heroEnvironment (2.8), which would white the hood out here.
 */
const PHONE_HERO_ENV = 1.55;

function isPhoneClass(): boolean {
  try { return detectDevice() !== 'desktop'; } catch { return false; }
}

/** The lights this rig drives, resolved out of the scene graph. */
export interface RigLights {
  key: THREE.DirectionalLight[];
  hemisphere: THREE.HemisphereLight[];
  floods: THREE.SpotLight[];
  rim: THREE.SpotLight[];
}

/** Classify every light in the scene. Cheap enough to call on each apply (a handful of lights). */
export function findRigLights(scene: THREE.Scene): RigLights {
  const out: RigLights = { key: [], hemisphere: [], floods: [], rim: [] };
  scene.traverse((o: any) => {
    if (!o || o.isLight !== true) return;
    if (o.isDirectionalLight === true) { out.key.push(o); return; }
    if (o.isHemisphereLight === true) { out.hemisphere.push(o); return; }
    if (o.isSpotLight === true) {
      // warm (r > b) = pitch flood, cool (b > r) = the back/rim spot
      const c = o.color as THREE.Color;
      if (c.b > c.r) out.rim.push(o); else out.floods.push(o);
    }
  });
  return out;
}

/** Resize a light's shadow map at runtime. three re-allocates the depth target when map === null. */
function resizeShadowMap(light: THREE.Light, size: number): void {
  const sh: any = (light as any).shadow;
  if (!sh || !sh.mapSize || typeof sh.mapSize.set !== 'function') return;
  const n = Math.max(256, Math.floor(size));
  if (sh.mapSize.x === n && sh.mapSize.y === n) return;
  sh.mapSize.set(n, n);
  try {
    if (sh.map && typeof sh.map.dispose === 'function') sh.map.dispose();
  } catch { /* ignore */ }
  sh.map = null;          // forces a fresh render target at the new size
  sh.needsUpdate = true;
}

export interface RigTargets {
  renderer: THREE.WebGLRenderer;
  bloomPass?: { strength?: number; radius?: number; threshold?: number } | null;
  /** The terrain mesh material whose `envMapIntensity` carries the dirt's own IBL share. */
  dirtMaterial?: THREE.Material | null;
  /**
   * The post-processing graph (src/postFx.ts). The grade (contrast/saturation/vignette/grain/
   * dither) and the AO strength are part of the exposure decision, so `__MJ.setLightRig({...})`
   * re-tunes them live with the lights instead of needing a second probe handle.
   */
  postFx?: { setTuning?: (p: Record<string, number>) => any } | null;
}

/**
 * Push a rig onto the live scene: exposure, every light's intensity, the HDRI share, the bloom
 * settings and the key light's shadow map size. Idempotent, so it is safe to call per tune step.
 */
export function applyLightRig(
  scene: THREE.Scene, targets: RigTargets, rig: LightRig, lights?: RigLights,
): RigLights {
  const found = lights ?? findRigLights(scene);
  const r = targets.renderer;

  // Phone substitutes its own exposure and key unless a probe already moved
  // them off the authored desktop pair. Desktop high stays on rig.exposure / rig.key.
  const phone = isPhoneClass();
  const exposure = phone && rig.exposure === LIGHT_RIG.exposure ? PHONE_EXPOSURE : rig.exposure;
  const key = phone && rig.key === LIGHT_RIG.key ? PHONE_KEY : rig.key;
  const flood = phone && rig.flood === LIGHT_RIG.flood ? PHONE_FLOOD : rig.flood;
  const hemi = phone && rig.hemisphere === LIGHT_RIG.hemisphere ? PHONE_HEMI : rig.hemisphere;
  const rim = phone && rig.rim === LIGHT_RIG.rim ? PHONE_RIM : rig.rim;
  if (r) {
    r.toneMappingExposure = exposure;
    shadowRenderer = r;
  }

  for (const l of found.key) {
    l.intensity = key;
    // Only ever SHRINK the shadow map: quality.ts owns the ceiling (4096 / 2048 / 1024 per preset),
    // so a 1024 px 'performance' preset on a phone is never raised back to the desktop value here.
    const sh: any = (l as any).shadow;
    const cur = sh && sh.mapSize ? sh.mapSize.x : 0;
    resizeShadowMap(l, cur > 0 ? Math.min(rig.shadowMapSize, cur) : rig.shadowMapSize);
  }
  for (const l of found.hemisphere) {
    l.intensity = hemi;
    // Sky is a readable night blue (the stands' up-faces catch it). Ground is nearly black so
    // the underside of the chassis and the inner wheel wells are not filled back up.
    l.color.set(0x3d4e68);
    l.groundColor.set(0x040302);
  }
  for (const l of found.floods) {
    l.intensity = flood;
    // A pool under the lamp, not a cone aimed at the middle of the field. Home position is
    // captured once so a live re-tune cannot walk the lamp off the truss.
    const home = homePos(l);
    l.position.set(home.x, home.y, home.z);
    // Narrower than the 0.5 rad cone: that one reached the sideline dirt and the
    // lower seats, and at 5200 cd it clipped them. The pool stays on the infield.
    l.angle = 0.36;
    l.penumbra = 0.7;
    l.decay = 1.85;
    l.distance = 48;
    if (l.target) {
      // Toward the field centre (the authored aim is ~0.25 of the way out), not the
      // sideline the elevated camera frames on the right.
      l.target.position.set(home.x * 0.22, 0.35, home.z * 0.22);
      touchTarget(l.target);
    }
  }
  for (const l of found.rim) {
    l.intensity = rim;
    const home = homePos(l);
    // Low, from the authored side, skimming body height. Wide penumbra = an edge, not a spot.
    l.position.set(home.x, 11.5, home.z);
    l.angle = 0.62;
    l.penumbra = 0.9;
    l.decay = 1.35;
    l.distance = 80;
    if (l.target) {
      const a = homeTarget(l.target);
      l.target.position.set(a.x * 0.4, 2.7, a.z * 0.4);
      touchTarget(l.target);
    }
  }

  scene.environmentIntensity = rig.environment;
  // The terrain takes its own slice of the HDRI. three replaces `material.envMapIntensity` with
  // `scene.environmentIntensity` whenever the material has no envMap of its own, so the only way
  // to give the dirt a smaller share is to hand it the same PMREM texture as its own envMap.
  const dm: any = targets.dirtMaterial;
  if (dm && typeof dm === 'object' && 'envMapIntensity' in dm) {
    const env = scene.environment ?? null;
    if (dm.envMap !== env) {
      dm.envMap = env;
      dm.needsUpdate = true;              // envMap presence changes the shader defines
    }
    dm.envMapIntensity = rig.dirtEnvironment;
  }

  const b = targets.bloomPass;
  if (b && typeof b === 'object') {
    if (typeof b.strength === 'number') b.strength = rig.bloomStrength;
    if (typeof b.radius === 'number') b.radius = rig.bloomRadius;
    if (typeof b.threshold === 'number') b.threshold = rig.bloomThreshold;
  }

  // The grade and the AO strength ride with the rig: AgX's exposure and its contrast/saturation
  // compensation are one decision, and a probe that moves the exposure wants both to move.
  const fx = targets.postFx;
  if (fx && typeof fx.setTuning === 'function') {
    fx.setTuning({
      bloomStrength: rig.bloomStrength,
      filmContrast: rig.filmContrast,
      filmSaturation: rig.filmSaturation,
      filmVignette: rig.filmVignette,
      filmGrain: rig.filmGrain,
      filmDither: rig.filmDither,
      gtaoRadius: rig.gtaoRadius,
      gtaoBlend: rig.gtaoBlend,
      hazeGain: rig.hazeGain,
    });
  }
  const fxAny: any = targets.postFx;
  if (fxAny && typeof fxAny.syncHaze === 'function') fxAny.syncHaze(scene);
  return found;
}

/** First-seen world position of a light, so retunes don't compound. */
const lightHome = new WeakMap<THREE.Light, { x: number; y: number; z: number }>();
const targetHome = new WeakMap<THREE.Object3D, THREE.Vector3>();

function homePos(l: THREE.Light): { x: number; y: number; z: number } {
  let h = lightHome.get(l);
  if (!h) {
    h = { x: l.position.x, y: l.position.y, z: l.position.z };
    lightHome.set(l, h);
  }
  return h;
}

function homeTarget(t: THREE.Object3D): THREE.Vector3 {
  let v = targetHome.get(t);
  if (!v) {
    v = t.position.clone();
    targetHome.set(t, v);
  }
  return v;
}

/** Last renderer applyLightRig saw, so a shell that lands after boot can refresh the one shadow map. */
let shadowRenderer: THREE.WebGLRenderer | null = null;

function kickShadowMap(scene: THREE.Scene): void {
  const r: any = shadowRenderer;
  if (r && r.shadowMap) r.shadowMap.needsUpdate = true;
  scene.traverse((o: any) => {
    if (o && o.isDirectionalLight === true && o.shadow) o.shadow.needsUpdate = true;
  });
}

function touchTarget(t: THREE.Object3D): void {
  try {
    t.updateMatrix();
    t.matrixWorldNeedsUpdate = true;
    t.updateMatrixWorld(true);
  } catch { /* ignore */ }
}

/**
 * Point the key at a 3/4 angle and tighten its shadow, BEFORE QualityManager captures the
 * shadow-follow direction. Follow then tracks the truck without putting the sun back overhead.
 * One directional, one shadow map — spots never cast.
 */
export function aimSubjectKey(scene: THREE.Scene): void {
  // The depth pass otherwise draws only the back faces of a FrontSide shell. Those
  // faces sit on the far side of the body, past the dirt, so the ground beside the
  // tires compares as lit and the chase view has no truck shadow. Draw the faces
  // the key actually sees. The painted shell is attached when the body GLB lands,
  // which can be after this call, so keep stamping until it shows up.
  const stampShadowSide = (): boolean => {
    let shell = false;
    scene.traverse((o: any) => {
      if (!o || o.isMesh !== true || o.castShadow !== true) return;
      if (typeof o.name === 'string' && o.name.indexOf('shellSkin:paint') === 0) shell = true;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (m && m.shadowSide == null) m.shadowSide = THREE.FrontSide;
      }
    });
    return shell;
  };
  if (stampShadowSide()) kickShadowMap(scene);
  else {
    let tries = 0;
    const again = () => {
      if (stampShadowSide()) { kickShadowMap(scene); return; }
      if (++tries > 150) return;
      setTimeout(again, 100);
    };
    setTimeout(again, 100);
  }
  scene.traverse((o: any) => {
    if (!o || o.isDirectionalLight !== true) return;
    // Chase sits 12 m behind a +Z truck and the phone wheels do not cast, so a
    // sun in front of the truck throws the body shadow straight back under the
    // chassis — the dirt beside the tires stays lit. Put the key on the left,
    // about 48° up, so that one shadow falls just outside the tires,
    // where the chase lens actually sees dirt. A little +Z keeps the near flank lit.
    const tx = 0, ty = 1.7, tz = -12;
    const horiz = 16;
    const rise = 18;
    const ux = -0.95, uz = 0.28; // light stands -X / slight +Z; shadow falls +X, beside the tires
    const ul = Math.hypot(ux, uz);
    o.target.position.set(tx, ty, tz);
    o.position.set(tx + (ux / ul) * horiz, ty + rise, tz + (uz / ul) * horiz);
    touchTarget(o.target);
    const sh = o.shadow;
    if (sh) {
      // Tight depth range so a small bias actually holds the contact on the dirt
      // instead of lifting it off (the old 170 m far made -0.00045 a blur).
      sh.camera.near = 4;
      sh.camera.far = 72;
      sh.camera.updateProjectionMatrix();
      // One texel of PCF on the phone's 1024 map (about 3 cm). radius 0 was a
      // hairline the chase lens lost; 1.35 on the old 170 m range smeared the
      // contact off the dirt. Bias stays under a centimetre so the shadow sits
      // on the ground instead of floating.
      sh.radius = 1;
      sh.bias = -0.00012;
      sh.normalBias = 0.002;
    }
  });
}

const BOWL_FOG_MARKER = 'mjHeightFog';

/**
 * Analytic height fog, in three's own fog chunks so every lit material (phone included) gets it
 * and no fullscreen pass is added. A dust layer on the floor, clearing toward the roof.
 * Call once, before the first shader compile.
 */
export function installHeightFog(scene: THREE.Scene): void {
  const chunk = THREE.ShaderChunk as unknown as Record<string, string>;
  if (!chunk.fog_fragment || chunk.fog_fragment.indexOf(BOWL_FOG_MARKER) < 0) {
    chunk.fog_pars_vertex = /* glsl */`
#ifdef USE_FOG
	varying float vFogDepth;
	varying vec3 vFogWorldPos;
#endif
`;
    chunk.fog_vertex = /* glsl */`
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	vec4 mjFogWP = vec4( transformed, 1.0 );
	#ifdef USE_BATCHING
		mjFogWP = batchingMatrix * mjFogWP;
	#endif
	#ifdef USE_INSTANCING
		mjFogWP = instanceMatrix * mjFogWP;
	#endif
	vFogWorldPos = ( modelMatrix * mjFogWP ).xyz;
#endif
`;
    chunk.fog_pars_fragment = /* glsl */`
#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec3 vFogWorldPos;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
#endif
`;
    chunk.fog_fragment = /* glsl */`
#ifdef USE_FOG
	// ${BOWL_FOG_MARKER}: integrate exp(-(y - base) / H) along the view ray.
	// fogDensity is scene.fog (FogExp2). Clears above the bowl, holds on the dirt.
	float mjH = 5.5;
	float mjBase = 0.25;
	float h0 = cameraPosition.y - mjBase;
	float h1 = vFogWorldPos.y - mjBase;
	float dh = h1 - h0;
	float ray = length( vFogWorldPos - cameraPosition );
	float rho = fogDensity * 1.25;
	float tau;
	if ( abs( dh ) < 0.02 ) {
		tau = rho * exp( -max( h0, 0.0 ) / mjH ) * ray;
	} else {
		tau = rho * ray * mjH * ( exp( -h0 / mjH ) - exp( -h1 / mjH ) ) / dh;
	}
	float fogFactor = clamp( 1.0 - exp( -max( tau, 0.0 ) ), 0.0, 0.55 );
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
#endif
`;
  }
  // Warm dust, not the old purple-grey wash. Density is low: ~8% at the truck, ~25% down the floor.
  scene.fog = new THREE.FogExp2(0x2e261c, 0.0063);
}

/** Equirect that reads as a night bowl: dark roof, a stand band, rig-light blooms along the rim. */
export function applyNightBackdrop(scene: THREE.Scene): void {
  const cv = document.createElement('canvas');
  cv.width = 1024;
  cv.height = 512;
  const g = cv.getContext('2d');
  if (!g) return;
  const sky = g.createLinearGradient(0, 0, 0, 512);
  sky.addColorStop(0.0, '#07080e');
  sky.addColorStop(0.28, '#101624');
  sky.addColorStop(0.46, '#1a2233');
  sky.addColorStop(0.58, '#2a241c');
  sky.addColorStop(0.70, '#120e12');
  sky.addColorStop(1.0, '#08070a');
  g.fillStyle = sky;
  g.fillRect(0, 0, 1024, 512);
  // stand silhouette band
  g.fillStyle = '#0c1018';
  for (let i = 0; i < 28; i++) {
    const x = (i + 0.5) * (1024 / 28);
    g.fillRect(x - 14, 268, 22, 78);
    g.fillStyle = i % 3 === 0 ? '#141a28' : '#0c1018';
  }
  // rig lights along the rim
  const lamps = [80, 210, 340, 512, 690, 830, 960];
  for (const x of lamps) {
    const glw = g.createRadialGradient(x, 250, 2, x, 258, 70);
    glw.addColorStop(0, 'rgba(180, 140, 90, 0.35)');
    glw.addColorStop(0.25, 'rgba(120, 80, 40, 0.12)');
    glw.addColorStop(1, 'rgba(20, 14, 10, 0)');
    g.fillStyle = glw;
    g.fillRect(x - 80, 180, 160, 160);
  }
  // a little haze sitting in the bowl
  const hz = g.createLinearGradient(0, 300, 0, 430);
  hz.addColorStop(0, 'rgba(70, 52, 36, 0)');
  hz.addColorStop(0.5, 'rgba(90, 64, 40, 0.28)');
  hz.addColorStop(1, 'rgba(20, 14, 12, 0)');
  g.fillStyle = hz;
  g.fillRect(0, 280, 1024, 160);
  const tex = new THREE.CanvasTexture(cv);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  const prev: any = scene.background;
  scene.background = tex;
  scene.backgroundIntensity = 1;
  scene.backgroundBlurriness = 0;
  if (prev && prev.isTexture === true && prev !== tex) {
    try { prev.dispose(); } catch { /* ignore */ }
  }
}

/**
 * The generated seat decks are albedo ~0.01, so a night hemisphere cannot draw a row on them.
 * A small cool emissive (the venue's own spill) makes the bowl read as stands, not a void.
 * Matched by the authored hex, once. Does not touch the truck, the dirt or the rubber.
 */
export function lightTheBowl(scene: THREE.Scene): void {
  const seen = new Set<THREE.Material>();
  scene.traverse((o: any) => {
    const mats = o && o.material;
    const list: any[] = Array.isArray(mats) ? mats : mats ? [mats] : [];
    if (o && o.name === 'stadium-apron') {
      for (const m of list) {
        if (m && m.color) { m.color.set(0x4e4942); m.needsUpdate = true; }
      }
    }
    for (const m of list) {
      if (!m || seen.has(m) || !m.color || typeof m.color.getHex !== 'function') continue;
      seen.add(m);
      const role0 = m.userData && m.userData.mjBowlRole;
      const hex = m.color.getHex();
      let role: string | null = typeof role0 === 'string' ? role0 : null;
      if (hex === 0x1b2330 || role === 'seat') {
        m.color.set(0x243044);
        if ('emissive' in m) { m.emissive.set(0x101828); m.emissiveIntensity = 0.32; }
        role = 'seat';
      } else if (hex === 0x2b3038 || role === 'aisle') {
        m.color.set(0x323844);
        if ('emissive' in m) { m.emissive.set(0x0c1018); m.emissiveIntensity = 0.18; }
        role = 'aisle';
      } else if (hex === 0x2a2f37 || role === 'wall') {
        m.color.set(0x2e343c);
        if ('emissive' in m) { m.emissive.set(0x0a0e14); m.emissiveIntensity = 0.12; }
        role = 'wall';
      } else if (hex === 0x232b36 || role === 'roof') {
        // The roof's authored emissive (0.9) was a flat white ceiling. Keep a little so it
        // isn't a hole, not enough to light the bowl.
        if ('emissive' in m) { m.emissive.set(0x0c1218); m.emissiveIntensity = 0.22; }
        role = 'roof';
      } else {
        continue;
      }
      m.userData = m.userData || {};
      m.userData.mjBowlLit = 1;
      m.userData.mjBowlRole = role;
      m.needsUpdate = true;
    }
  });
}

/**
 * three overwrites `envMapIntensity` with `scene.environmentIntensity` whenever `envMap` is
 * null, so the paint's authored 3.0 never landed. Hand the hero metals their own envMap at
 * `heroEnvironment` and leave the dirt on the low slice applyLightRig already set.
 */
export function punchHeroReflections(root: THREE.Object3D, env: THREE.Texture | null, intensity: number): number {
  if (!env) return 0;
  const seen = new Set<THREE.Material>();
  let n = 0;
  root.traverse((o: any) => {
    const mats = o && o.material;
    const list: any[] = Array.isArray(mats) ? mats : mats ? [mats] : [];
    for (const m of list) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      if (!('envMapIntensity' in m) || !('metalness' in m)) continue;
      // dirt (and anything else deliberately on a low slice) stays put
      if (m.envMap && typeof m.envMapIntensity === 'number' && m.envMapIntensity <= 0.2) continue;
      const metal = typeof m.metalness === 'number' ? m.metalness : 0;
      const rough = typeof m.roughness === 'number' ? m.roughness : 1;
      const coat = typeof m.clearcoat === 'number' ? m.clearcoat : 0;
      if (metal < 0.28 && coat < 0.25) continue;
      if (rough > 0.75 && coat < 0.25) continue;
      if (m.envMap !== env) {
        m.envMap = env;
        m.needsUpdate = true;
      }
      m.envMapIntensity = intensity;
      n++;
    }
  });
  return n;
}

/**
 * The hero GLB mounts after punchHeroReflections (boot punches the scene, then the
 * body arrives async). On the phone, hand that body the stadium env so the clearcoat
 * lobe the garage already shows has something to reflect, and keep the intensity
 * under the desktop punch so the hood stays paint.
 */
function bindLiveHeroEnv(body: THREE.Object3D): void {
  if (!isPhoneClass()) return;
  let node: THREE.Object3D | null = body;
  let scene: THREE.Scene | null = null;
  while (node) {
    if ((node as THREE.Scene).isScene) { scene = node as THREE.Scene; break; }
    node = node.parent;
  }
  const env = scene?.environment ?? null;
  if (!env) return;
  const seen = new Set<THREE.Material>();
  body.traverse((o: any) => {
    const mats = o && o.material;
    const list: any[] = Array.isArray(mats) ? mats : mats ? [mats] : [];
    for (const m of list) {
      if (!m || seen.has(m) || !m.userData || m.userData.mjPbr !== true) continue;
      seen.add(m);
      const coat = typeof m.clearcoat === 'number' ? m.clearcoat : 0;
      if (coat < 0.25) continue;
      if (m.envMap !== env) {
        m.envMap = env;
        m.needsUpdate = true;
      }
      m.envMapIntensity = PHONE_HERO_ENV;
    }
  });
}

/** heroModel names the mounted GLB 'heroBody' and adds it after tuneHeroMaterials. */
function installHeroEnvHook(): void {
  const proto = THREE.Object3D.prototype as any;
  if (proto.__mjHeroEnv) return;
  const orig = proto.add;
  if (typeof orig !== 'function') return;
  proto.add = function (this: THREE.Object3D, ...objs: THREE.Object3D[]) {
    const ret = orig.apply(this, objs);
    for (const o of objs) {
      if (o && o.name === 'heroBody') {
        const body = o;
        queueMicrotask(() => { try { bindLiveHeroEnv(body); } catch { /* ignore */ } });
      }
    }
    return ret;
  };
  proto.__mjHeroEnv = 1;
}
installHeroEnvHook();
