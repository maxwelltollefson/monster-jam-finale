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

export interface LightRig {
  /** renderer.toneMappingExposure. ACES filmic lives in OutputPass, so this scales the HDR buffer. */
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
  exposure: 0.98,
  key: 2.40,
  hemisphere: 0.30,
  flood: 200,
  rim: 200,
  environment: 1.0,
  dirtEnvironment: 0.16,
  bloomStrength: 0.16,
  bloomRadius: 0.62,
  bloomThreshold: 0.95,
  shadowMapSize: 2048,
};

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

  if (r) r.toneMappingExposure = rig.exposure;

  for (const l of found.key) {
    l.intensity = rig.key;
    // Only ever SHRINK the shadow map: quality.ts owns the ceiling (4096 / 2048 / 1024 per preset),
    // so a 1024 px 'performance' preset on a phone is never raised back to the desktop value here.
    const sh: any = (l as any).shadow;
    const cur = sh && sh.mapSize ? sh.mapSize.x : 0;
    resizeShadowMap(l, cur > 0 ? Math.min(rig.shadowMapSize, cur) : rig.shadowMapSize);
  }
  for (const l of found.hemisphere) l.intensity = rig.hemisphere;
  for (const l of found.floods) l.intensity = rig.flood;
  for (const l of found.rim) l.intensity = rig.rim;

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
  return found;
}
