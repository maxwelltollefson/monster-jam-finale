/**
 * src/trackPolish.ts — the per-track polish pass: what makes an imported level read like the
 * hand-tuned Allegiant arena instead of a raw import.
 *
 * Two jobs, both driven by measurements of the imported tracks:
 *
 * 1. PROP MATERIALS. Every prop model converted out of a BeamNG level arrives with the material
 *    the COLLADA file declares, and these levels declare almost nothing: `Ramps` / `Ramp_Mat` is
 *    `<diffuseColor>0.8 0.8 0.8</diffuseColor>` with an empty `<library_images/>` (verified in
 *    GlendaleWFCustomSkills.zip: `levels/.../RampPack/RampPack/Ramp_Rampbase_Medium.dae` has no
 *    <init_from> at all, and the level's own `main.materials.json` gives `Ramp_Mat` a flat
 *    diffuseColor and no map). So the per-track GLBs carry `baseColorFactor 0.8` grey,
 *    `metallicFactor 0.5`, `roughnessFactor 0.5` and NO texture — while Allegiant's three props
 *    (miniflip / pipe / trenchbox, converted from the same pack with textures) ship real dirt and
 *    steel maps.
 *
 *    A 0.8-grey, half-metal, untextured slab under the arena rig (key 2.4 + a 1.0 HDRI for
 *    everything except the dirt, which is capped at 0.16 by lighting.ts) reflects the HDRI and
 *    blows out to white with bloom on top: the "pale / blown out" read on the imported tracks.
 *    Measured on a straight-down view of Glendale before this pass: centre-of-frame mean
 *    luminance 156 (Allegiant 87, World Finals 25 83), 16 % of all pixels above 235.
 *
 *    `dressImportedProp()` fixes the materials in place: dust-toned diffuse albedo per material
 *    family (timber ramp bases, steel ramps, painted ramp decks, rubber tyre stacks, concrete
 *    trench shields), metalness 0 (BeamNG has no metalness — the 0.5 was the exporter's default,
 *    and it is what put the HDRI on the surface), and a matte roughness. Materials that already
 *    carry a texture map are never touched, so Allegiant and Allegiant Racing are unaffected.
 *
 * 2. PROP PLACEMENT. The imported `props.json` is the level's own TSStatic list, and a level
 *    keeps leftovers: Glendale lists 159 placements of which 117 sit entirely under the dirt the
 *    level itself sculpted over them (up to 10.49 m under, e.g. `ramp_rampbase_medium` at
 *    x 108.2 with y -0.10 under a 10.39 m bank). Drawing those costs a draw call, a collider and
 *    a chunk of the shadow budget for something nobody can see. `polishPropPlacement()` measures
 *    each placed prop's real world bounds against the terrain under it and either hides it
 *    (nothing above the dirt), seats it (its lowest point floats above the dirt — lowered until
 *    it touches), or leaves it alone (Allegiant's props are deliberately buried up to 1.96 m).
 */
import * as THREE from 'three';
import { TerrainGrid, terrainFootprint } from './trackTerrain';

/** A dust-toned replacement for an untextured prop material. Linear RGB. */
interface PropTint {
  /** linear albedo (r, g, b). */
  color: [number, number, number];
  roughness: number;
  metalness: number;
}

/**
 * Per material family. The colours are the arena's own palette: the dirt texture's mean is
 * sRGB (92, 80, 63) = linear (0.107, 0.081, 0.049), so a prop that reads as part of the same
 * field sits a little above it — dusty plywood, weathered steel, dirt-caked concrete — and well
 * below the 0.8 the level authors left on the surface.
 */
const TINTS: { match: RegExp; tint: PropTint }[] = [
  // rubber: the 8-pack tyre stacks and the MiniFlip's tyre mound
  { match: /tire|tyre|rubber/i, tint: { color: [0.022, 0.021, 0.021], roughness: 0.96, metalness: 0 } },
  // painted ramp decks (8Pack_Ramps_Blue / _Red, metalramp_blue / _red)
  { match: /ramps?_blue|blue.*ramp/i, tint: { color: [0.045, 0.085, 0.235], roughness: 0.72, metalness: 0 } },
  { match: /ramps?_red|red.*ramp/i, tint: { color: [0.265, 0.045, 0.038], roughness: 0.72, metalness: 0 } },
  // steel: the pipe, the metal ramp frames
  { match: /pipe|steel|metal/i, tint: { color: [0.165, 0.166, 0.172], roughness: 0.52, metalness: 0.15 } },
  // trench shields, concrete blocks
  { match: /trench|concrete|block|topper|dirt_/i, tint: { color: [0.215, 0.205, 0.185], roughness: 0.94, metalness: 0 } },
  // timber ramp bases (Ramps / Ramp_Mat / Ramp_Mat.00x): the bulk of Glendale's furniture
  { match: /ramp|wood|mat/i, tint: { color: [0.205, 0.158, 0.102], roughness: 0.92, metalness: 0 } },
];

/** Fallback: dirt-dusted grey — never the 0.8 the exporter left behind. */
const DEFAULT_TINT: PropTint = { color: [0.155, 0.132, 0.104], roughness: 0.92, metalness: 0 };

function tintFor(name: string): PropTint {
  for (const row of TINTS) if (row.match.test(name)) return row.tint;
  return DEFAULT_TINT;
}

export interface DressedStats {
  /** Materials whose albedo / metalness were replaced. */
  materials: number;
  /** Materials left alone because they already carry a texture map. */
  textured: number;
  /** Names of the materials that were replaced. */
  names: string[];
}

/**
 * Re-dress an imported prop's untextured materials in place. Idempotent: a material is tagged
 * with `userData.mjDressed` so a prop whose GLB is placed ten times is only touched once.
 */
export function dressImportedProp(root: THREE.Object3D): DressedStats {
  const stats: DressedStats = { materials: 0, textured: 0, names: [] };
  const seen = new Set<THREE.Material>();
  root.traverse((o: any) => {
    if (!o.isMesh) return;
    const mats: THREE.Material[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      const mat = m as THREE.MeshStandardMaterial;
      if (!mat || !(mat as any).isMeshStandardMaterial || seen.has(mat)) continue;
      seen.add(mat);
      if (mat.userData && mat.userData.mjDressed) continue;
      // anything with a colour map already looks like something: leave it exactly as it is
      if (mat.map) { stats.textured++; continue; }
      const tint = tintFor(`${mat.name || ''} ${o.name || ''}`);
      mat.color.setRGB(tint.color[0], tint.color[1], tint.color[2]);
      mat.roughness = tint.roughness;
      mat.metalness = tint.metalness;
      mat.envMapIntensity = 0.35;              // the dirt's own share (lighting.ts dirtEnvironment)
      mat.userData = { ...(mat.userData || {}), mjDressed: true, mjTint: tint.color.slice() };
      mat.needsUpdate = true;
      stats.materials++;
      stats.names.push(`${mat.name || '(unnamed)'}`);
    }
  });
  return stats;
}

export type PropPlacement = 'kept' | 'seated' | 'hidden';

export interface PlacementResult {
  action: PropPlacement;
  /** Terrain height at the prop's footprint centre (m). */
  ground: number;
  /** How far the prop was lowered to seat it (m), 0 when it was not moved. */
  dropped: number;
  /** Gap between the prop's lowest point and the dirt under it, before any move (m). */
  float: number;
  /** Prop top above the terrain at the centre (m), negative = buried. */
  proud: number;
  box: { min: [number, number, number]; max: [number, number, number] };
}

/**
 * Measure a placed prop against the terrain and settle it: hide what is entirely under the dirt,
 * lower what floats, leave everything else exactly where the level put it.
 *
 * `root` must already carry its final position / rotation / scale (its matrixWorld is read).
 */
export function polishPropPlacement(
  root: THREE.Object3D, grid: TerrainGrid,
  opts: { hideBelow?: number; seatGap?: number; sink?: number } = {},
): PlacementResult {
  const hideBelow = opts.hideBelow ?? 0.05;   // top this far under the dirt -> invisible, hide
  const seatGap = opts.seatGap ?? 0.04;       // floating by more than this -> seat it
  const sink = opts.sink ?? 0.02;             // seat this far into the dirt, never hovering

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const res: PlacementResult = {
    action: 'kept', ground: 0, dropped: 0, float: 0, proud: 0,
    box: {
      min: [box.min.x, box.min.y, box.min.z],
      max: [box.max.x, box.max.y, box.max.z],
    },
  };
  if (!Number.isFinite(box.min.x) || !Number.isFinite(box.max.x)) return res;

  const cx = (box.min.x + box.max.x) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  const halfX = Math.min(40, (box.max.x - box.min.x) / 2);
  const halfZ = Math.min(40, (box.max.z - box.min.z) / 2);
  const fp = terrainFootprint(grid, cx, cz, halfX, halfZ, 3);
  res.ground = fp.centre;
  res.proud = box.max.y - fp.centre;
  res.float = box.min.y - fp.min;

  if (res.proud <= -hideBelow) {
    // nothing of it stands above the dirt the level sculpted over it
    root.visible = false;
    res.action = 'hidden';
    return res;
  }
  if (res.float > seatGap) {
    // hovering: drop it until its lowest point is `sink` into the lowest dirt under it
    const drop = res.float + sink;
    root.position.y -= drop;
    root.updateMatrixWorld(true);
    res.dropped = drop;
    res.action = 'seated';
  }
  return res;
}

/**
 * Floodlight (and rim) layout for a field of this size. The Allegiant rig places its four warm
 * pitch floods at (+-26, 30, +-16) over an 80 x 130 m field; the same fractions of the half
 * extents keep that relationship on any track, at the SAME 30 m height so the illuminance the
 * ground receives is the rig that was tuned on Allegiant. `scale` is the factor the light's own
 * reach (SpotLight.distance) and the rim offset grow by on a bigger field.
 */
export function floodLayout(b: { minX: number; maxX: number; minZ: number; maxZ: number }): {
  spots: [number, number, number][]; target: [number, number]; scale: number;
} {
  const spanX = Math.max(20, b.maxX - b.minX);
  const spanZ = Math.max(20, b.maxZ - b.minZ);
  const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
  // Allegiant: half extents 40 x 65 m, floods at 0.65 of the x half and 0.246 of the z half.
  const fx = 0.65 * (spanX / 2), fz = 0.246 * (spanZ / 2);
  const h = 30;
  const scale = Math.max(1, Math.min(2.6, Math.max(spanX, spanZ) / 130));
  return {
    spots: [
      [cx - fx, h, cz - fz], [cx + fx, h, cz - fz],
      [cx - fx, h, cz + fz], [cx + fx, h, cz + fz],
    ],
    target: [cx, cz],
    scale,
  };
}
