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
 *    <init_from> at all). A 0.8-grey, half-metal, untextured slab under the arena rig (key 2.4 +
 *    a 1.0 HDRI for everything except the dirt, which is capped at 0.16 by lighting.ts) reflects
 *    the HDRI and blows out to white with bloom on top: the "pale / blown out" read on the
 *    imported tracks. Measured on a straight-down view of Glendale before this pass:
 *    centre-of-frame mean luminance 156 (Allegiant 87, World Finals 25 83), 16 % of all pixels
 *    above 235.
 *
 *    The levels DO say what their props look like: a `main.materials.json` beside the shape names
 *    the colour map (`DumpsterBanners` -> `MJ24BannersRed`, `Trench_Box_New_25_Blue` ->
 *    `Trench_Box_Blue_b.color`, `ConcreteBlock` -> `ConcreteBingBong`, `_8Pack_Ramps` ->
 *    `8Pack25_8Pack_Ramps_BaseColorBlue`). `tools/import_track.py`'s `apply_level_textures()`
 *    wires those maps INTO the prop GLB (`baseColorTexture` + sampler + the material's own
 *    alphaTest / doubleSided, `metallicFactor` 0; a banner sheet is cropped to the tile its quad
 *    samples). Las Vegas Freestyle Mania is the first level to take it: 17 of 17 prop models
 *    textured, 55 banner boards showing their real sponsor artwork instead of blank taupe.
 *
 *    `dressImportedProp()` is the FALLBACK, for a material the level defines no map for: it sets
 *    a dust-toned albedo per material family (timber ramp bases, steel ramps, painted ramp decks,
 *    rubber tyre stacks, concrete trench shields), metalness 0 (BeamNG has no metalness — the 0.5
 *    was the exporter's default, and it is what put the HDRI on the surface) and a matte
 *    roughness. Materials that already carry a texture map are never touched, so Allegiant,
 *    Allegiant Racing and every material the level's own material file covers are unaffected.
 *
 * 2. PROP PLACEMENT. The imported `props.json` is the level's own TSStatic list, and a level
 *    keeps leftovers: Glendale lists 159 placements of which 117 sit entirely under the dirt the
 *    level itself sculpted over them (up to 10.49 m under, e.g. `ramp_rampbase_medium` at
 *    x 108.2 with y -0.10 under a 10.39 m bank). Drawing those costs a draw call, a collider and
 *    a chunk of the shadow budget for something nobody can see. `polishPropPlacement()` measures
 *    each placed prop's real world bounds against the terrain under it and either hides it
 *    (nothing above the dirt), seats it (its lowest point floats above the dirt — lowered until
 *    it touches), or leaves it alone (Allegiant's props are deliberately buried up to 1.96 m).
 *
 *    THE LEVEL'S OWN HIDE MARKS WIN over both of those, and a level uses one of two. Glendale WF
 *    Custom Skills lists 160 TSStatics with `hidden: true` on 143 of them: 17 are its real
 *    furniture (11 ATLTrenchBoxColorB, 4 MJPipe, 1 MetalRamp26 and the stadium shell) and the
 *    143 are RampPack ramp pieces the level author hid. The level's ramps are the SCULPTED DIRT
 *    (its 470 DecalRoad splines paint the yellow/blue decks and the white curbing on it), and the
 *    hidden ramp pieces are the leftover forms: stretched 8-12x on one axis, poking up to 4 m out
 *    of the dirt they were replaced by, plus seven `ramp_rampbase_medium` at x 108.2 that stand
 *    12.6 m above the east bank as 52 m slabs. Measured on the rendered meshes against
 *    terrain.json, 151 of the 159 placements showed something above the dirt — 9 140 m2 of
 *    untextured taupe panel across the whole course (the "weird walls and stuff on the ramps"
 *    report).
 *
 *    Las Vegas Freestyle Mania hides them the other way: a SimGroup the author NAMED for the job.
 *    `MissionGroup/hidden/Blocks` (361 ConcreteBlockA slabs), `/hidden/TrenchBox` (19 trench
 *    boxes) and `/hidden/Dirt` (11 old dirt faces) hold 391 of its 463 TSStatics, while the live
 *    groups hold exactly ONE trench box, both 8-packs, both BKT inflatables and all 61 banners.
 *    `isRenderEnabled` is false on EVERY TSStatic in these files (463 of 463 on Vegas), so it
 *    cannot gate anything. The importer's `group_is_hidden()` (tools/import_track.py, mirrored by
 *    tools/polish_imported_props.py) matches a group NAME — `hidden`, `hiddencomponents`,
 *    `hidden_objects`, `not_used` — and marks those placements `levelHidden` with the path in
 *    `hiddenGroup`; the arena placed all 384 anyway, and they were the "flat taupe panels
 *    everywhere" the player reported (screenshots under scratch/mj/vegas-props/).
 *
 *    `polishPropPlacement({ levelHidden })` hides them before anything else looks at them: no
 *    draw, no collider, no shadow — and the arena's `props.levelHidden` counter says how many.
 *    Nine levels' props.json carry the flag and the rule fires on two of them (Glendale 143,
 *    Las Vegas 384), so the other seven keep exactly the props they had.
 */
import * as THREE from 'three';
import { TerrainGrid, terrainFootprint, terrainHeightAt } from './trackTerrain';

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

/** Why a placement was hidden. */
export type PropHideReason = '' | 'level-hidden' | 'buried';

export interface PlacementResult {
  action: PropPlacement;
  /** Which rule decided the action ('' = nothing to do). */
  reason: PropHideReason;
  /** Terrain height at the prop's footprint centre (m). */
  ground: number;
  /** How far the prop was lowered to seat it (m), 0 when it was not moved. */
  dropped: number;
  /** Gap between the prop's lowest point and the dirt under it, before any move (m). */
  float: number;
  /** Prop top above the terrain at the centre (m), negative = buried. */
  proud: number;
  box: { min: [number, number, number]; max: [number, number, number] };
  /**
   * MATERIALS on this prop whose OWN geometry the level's sculpted dirt has swallowed — the
   * COLLIDER BUILDER MUST MAKE NO JOLT BODY FOR THESE, and for no others (`rampBurial` below).
   * Empty for every prop the rule does not fire on.
   *
   * It is a per-MATERIAL list, never a per-prop switch: the ATL container box the ramp hangs off
   * is a real, solid, landable object and keeps its body, and so does the dirt pile on its lid.
   */
  skipMats: string[];
  /**
   * How much of the prop's own ramp face the level's sculpted dirt has swallowed, 0..1, measured
   * over its `/ramp/i` material's vertices. -1 when the prop carries no such material (nothing
   * was measured). Only ever computed for the container-box models — see `CONTAINER_PART`.
   */
  rampBuried: number;
}

/**
 * A prop MATERIAL whose own geometry the level's sculpted dirt has swallowed gets NO collider
 * body — that material only. Never the whole prop.
 *
 * The imported BeamNG Monster Jam levels bury their ramp furniture in the dirt they sculpted in
 * its place, and the level agrees with that. `ATLTrenchBoxColorA/B.dae` — the
 * `atltrenchboxcolora/b` props on glendale-wf-freestyle / -racing / -custom-skills,
 * atlanta-25-freestyle and atlanta-2025-racing (40 placements) — is three materials:
 *
 *   `TrenchBoxColorB`       the container body        (this is the box you hit and land on)
 *   `DirtTrenchBoxColorB`   the dirt pile on its lid  (the landing surface)
 *   `Trench_Box_Ramp_B`     the backflip ramp leaning on the box's +z side (47 deg, 3.27 m wide)
 *
 * Measured on the shipped data for glendale-wf-freestyle's two backflip ramps — the ones at
 * (75.16, -93.15) and (75.13, -163.07), 0.43 m of seat applied — against terrain.json:
 *
 *   material                vertices above the dirt   convex hull above the dirt
 *   Trench_Box_Ramp_B            7.3 %                 worst +0.08 / +0.09 m, 1.1-1.5 % of
 *                                                      cells over 5 cm (it is FLUSH with the dirt)
 *   TrenchBoxColorB             79.3 %                 +2.59 m (top 3.17 vs a 2.13 m dirt crest:
 *                                                      1.04 m proud, more where the mound falls
 *                                                      away — a flat-topped, vertical-walled slab)
 *   DirtTrenchBoxColorB        100.0 %                 +1.96 m (top 3.47)
 *
 * The sculpted dirt IS the ramp: the level painted its yellow/blue decks on the terrain and
 * filled in the metal piece, so the metal ramp's own body can add nothing the dirt does not
 * already do — a body there is an INVISIBLE surface over the launch face (the truck launches off
 * the dirt and lands on something it cannot see). That is the whole of this rule: 86-100 % of
 * the ramp material's vertices are under the terrain, so the ramp material gets no body.
 *
 * The REST of the prop is a real object and keeps its bodies. Skipping the whole prop (what this
 * rule used to do at 75 % buried) took the container box out of the world with it and the player
 * drove straight through a shipping container: "the shipping containers or boxes that were on the
 * backflip ramps are no longer real objects that interact with the truck."
 *
 * The rule is deliberately narrow — it needs BOTH a `/ramp/i` material buried in the dirt AND a
 * `/trench/i` container body on the same prop. That is what separates these boxes from the props
 * that look similar and must keep every collider they have: the 8-pack ramps (`8pack_blue`,
 * `8packnew`, `miniflip`) also have their `8Pack_Ramps*` material underground, but what stands
 * proud of the dirt there is the tyre stack the truck rides over, and Allegiant's `miniflip` /
 * `trenchbox` (the reference arena, deliberately buried up to 1.96 m) carry no trench+ramp pair
 * at all. A trench box whose ramp is NOT buried (under BURIED_RAMP) keeps its ramp body too —
 * measured on the shipped data, atlanta-2025-racing's `atltrenchboxcolora` lands just under the
 * line (0.75 to two decimals) and keeps all three of its bodies, ramp included.
 */
const RAMP_PART = /ramp/i;
const CONTAINER_PART = /trench/i;
/** Share of a ramp MATERIAL's own geometry that has to be under the dirt before it gets no body. */
const BURIED_RAMP = 0.75;
/** Vertices measured per ramp mesh (one Glendale trench-box ramp has 2 479; a 600-point subsample
 *  read 0.72-0.74 on the two backflip ramps and missed the very rule this is here to fire). */
const RAMP_SAMPLES = 8000;

/**
 * Measure a placed prop against the terrain and settle it: hide what is entirely under the dirt,
 * lower what floats, leave everything else exactly where the level put it.
 *
 * `root` must already carry its final position / rotation / scale (its matrixWorld is read).
 *
 * `levelHidden` is the level's own hide mark on the TSStatic it came from — either
 * `hidden: true` or the SimGroup an author parked it in (`hidden`, `hidden/Blocks`, ...) — and it
 * comes FIRST: a level hides a placement it does not draw, and those are exactly the pieces the
 * level has already superseded with its sculpted dirt (see the note above
 * `polishPropPlacement`).
 */
export function polishPropPlacement(
  root: THREE.Object3D, grid: TerrainGrid,
  opts: { hideBelow?: number; seatGap?: number; sink?: number; levelHidden?: boolean } = {},
): PlacementResult {
  const hideBelow = opts.hideBelow ?? 0.05;   // top this far under the dirt -> invisible, hide
  const seatGap = opts.seatGap ?? 0.04;       // floating by more than this -> seat it
  const sink = opts.sink ?? 0.02;             // seat this far into the dirt, never hovering

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const res: PlacementResult = {
    action: 'kept', reason: '', ground: 0, dropped: 0, float: 0, proud: 0,
    box: {
      min: [box.min.x, box.min.y, box.min.z],
      max: [box.max.x, box.max.y, box.max.z],
    },
    skipMats: [], rampBuried: -1,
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

  if (opts.levelHidden) {
    // the level hid this placement: it is not part of the level's art, so it is neither drawn
    // nor collided (the level's own dirt is the ramp there)
    root.visible = false;
    res.action = 'hidden';
    res.reason = 'level-hidden';
    return res;
  }
  if (res.proud <= -hideBelow) {
    // nothing of it stands above the dirt the level sculpted over it
    root.visible = false;
    res.action = 'hidden';
    res.reason = 'buried';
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
  // Which MATERIALS of the prop the dirt has swallowed, measured LAST so it describes the prop's
  // final placement (a seated prop sits lower than the level's own numbers). See BURIED_RAMP
  // above: this is a list of materials the collider builder skips, never a whole-prop switch —
  // the container box and the dirt pile on its lid keep their bodies and stay real obstacles.
  const burial = rampBurial(root, grid);
  res.rampBuried = burial.share;
  res.skipMats = burial.skip;
  return res;
}

/** One ramp material's burial against the terrain, and the rule's verdict for it. */
interface RampBurial {
  /** Share of the prop's ramp geometry that is under the terrain, 0..1; -1 = nothing measured. */
  share: number;
  /** The ramp MATERIAL names whose own share is >= BURIED_RAMP: no body for these, and only these. */
  skip: string[];
}

/**
 * Measure a container-with-a-ramp's ramp MATERIAL(S) against the terrain and name the ones the
 * dirt has swallowed (see BURIED_RAMP above).
 *
 * Per material, because that is the granularity the collider is built at: `propColliders.ts`
 * makes one Jolt body per glTF material, so dropping a buried `/ramp/i` face is a matter of not
 * building THAT body. World-space vertex positions are read off each mesh's own matrixWorld, the
 * same geometry propColliders.ts builds its bodies from. Every vertex of the ramp material is
 * measured (up to RAMP_SAMPLES) — a subsample swings these props by 12 points, which is the
 * difference between the backflip ramp and the two east-bank boxes on Glendale.
 *
 * -1 / [] for anything that is not a container-with-a-ramp: the prop needs BOTH a `/trench/i`
 * body AND a `/ramp/i` face (see BURIED_RAMP).
 */
function rampBurial(root: THREE.Object3D, grid: TerrainGrid): RampBurial {
  let container = false;
  let ramp = false;
  const per = new Map<string, { under: number; total: number }>();
  const v = new THREE.Vector3();
  root.updateMatrixWorld(true);
  root.traverse((o: any) => {
    if (!o.isMesh || !o.geometry) return;
    const mats: THREE.Material[] = Array.isArray(o.material) ? o.material : [o.material];
    const names = mats.map((m) => (m && m.name) || '');
    for (const n of names) {
      if (CONTAINER_PART.test(n)) container = true;
      if (RAMP_PART.test(n)) ramp = true;
    }
    const name = names.find((n) => RAMP_PART.test(n));
    if (!name) return;                        // not a ramp material: nothing to measure here
    const pos = o.geometry.getAttribute('position');
    if (!pos || !pos.count) return;
    // three's GLTFLoader builds one Mesh per glTF primitive, so a mesh carries ONE material and
    // its vertex count is that material's vertex count.
    const acc = per.get(name) || { under: 0, total: 0 };
    per.set(name, acc);
    const step = Math.max(1, Math.floor(pos.count / RAMP_SAMPLES));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos as any, i).applyMatrix4(o.matrixWorld);
      acc.total++;
      if (v.y <= terrainHeightAt(grid, v.x, v.z) + 0.02) acc.under++;
    }
  });
  if (!container || !ramp || !per.size) return { share: -1, skip: [] };

  let under = 0, total = 0;
  const skip: string[] = [];
  for (const [name, acc] of per) {
    under += acc.under;
    total += acc.total;
    if (acc.total > 0 && acc.under / acc.total >= BURIED_RAMP) skip.push(name);
  }
  return { share: total ? under / total : -1, skip };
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
