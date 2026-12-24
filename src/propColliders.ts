/**
 * Static colliders for the authored MJTrackPropPack props on the Allegiant track
 * (public/assets/models/track/{miniflip,pipe,trenchbox}.glb, placed from props.json).
 *
 * Those three TSStatics are the only real track furniture in the level and until now they
 * were dressing only: the truck drove straight through the MiniFlip's tyre crest, the pipe
 * and the trench box. This module turns each placed GLB into Jolt static bodies built from
 * the mesh that is actually drawn, so the collider and the art cannot drift apart:
 *
 *   - `MeshShapeSettings` (trimesh) for shells that a convex hull cannot represent:
 *     the MiniFlip's concave kicker face and the open steel trench shield. A hull of the
 *     trench box is a solid block whose invisible side walls stand ~1 m proud of the ridge,
 *     which the truck would drive up; the authored shell is exact.
 *   - `ConvexHullShapeSettings` for the solid parts (the MiniFlip tyre stack, the pipe, the
 *     dirt topper). A hull contains every vertex, so its surface is always at or above the
 *     visual mesh and never dips into it; Jolt's 5 cm convex radius rounds the ridges so the
 *     truck slides over the crest instead of catching on it.
 *
 * Geometry is transformed into WORLD space with the placed object's own matrixWorld (the
 * prop's position / yaw / uniform scale, including any node transforms inside the GLB) and
 * the body is created at the identity transform. Measured against jolt-physics 1.1.2: a
 * ConvexHullShape stores its vertices relative to its own center of mass and reports that
 * as GetCenterOfMass(), so an identity body puts the hull exactly where the input vertices
 * were - no COM compensation is needed (verified in the live game: a sphere dropped on the
 * pipe crown rests with its bottom at 0.950 m against a 0.955 m crown, and one dropped on
 * the trench box's steel rim rests at exactly 3.048 m, the mesh top).
 *
 * Agreement between the collider surface and the mesh that is drawn, read back out of Jolt
 * with ShapeGetTriangles and sampled on a 0.1 m grid over each prop's footprint (__MJ probe):
 *   pipe      0 mm mean / 0 mm worst (hull of a cylinder is the cylinder; 168/168 cells)
 *   trenchbox 12 mm mean / 80 mm worst - the Dirt_Topper hull bridges the dips in the dirt
 *             mound; the steel Trench_Box_A trimesh is exact; top 3.416 vs 3.414 drawn
 *   miniflip  9 mm mean at the crest, top 1.793 vs 1.793 drawn; the Tires hull is rounded by
 *             the convex radius by 4 mm in 5 of 596 cells (never more)
 *
 * The props are sunk in the sculpted terrain by design (see the note in arena.ts: the
 * MiniFlip's top edge is level with the plateau, the pipe lies half buried at the platform
 * lip, the trench box is 1.96 m into the south ridge). The collider is sunk with them - that
 * is correct, not a bug: the height field is the ground there and the collider only adds the
 * part of the prop that stands proud of the dirt. Nothing is nudged "up" to make the prop
 * feel bigger than it looks: the MiniFlip is buried up to its tyre crest (0.85 m2 of its
 * footprint stands proud of the dirt, max 0.13 m), the pipe 0.16 m, the trench box 1.45 m.
 */
import * as THREE from 'three';
import { LAYER_NON_MOVING, PhysicsCtx } from './physics';

export type PropColliderKind = 'trimesh' | 'hull';

/**
 * Rubber-on-dirt feel — MEASURED, not guessed. Jolt combines friction geometrically, so 0.8 on a
 * 0.5 terrain = 0.63 and 0.35 on the same terrain = 0.41.
 *
 * A prop is a STATIC body (infinite mass), so the ONLY thing that decides how much of the truck's
 * speed survives a clip is how much of the impact the tangential friction can turn into a drag on
 * the chassis. The momentum pass measured the clip case (Glendale A trench box, 30 mph, a rear-right
 * corner 8 cm of overlap, 120 Hz): with 0.8 the truck came out of the clip with 25.6 % of its speed
 * at +0.3 s, with 0.05 it kept 37 % and the graze went 41.8 -> 53.5 % at +1 s — the friction on the
 * immovable prop was eating the momentum the truck should have carried THROUGH the hit.
 *
 * The props are painted plywood, steel plate and dirt berms, not rubber: the normal reaction still
 * stops a dead-square hit (the impulse is normal-direction and friction-independent — measured, the
 * square hit is unchanged), the friction only decides whether a GLANCING hit drags or glances. A
 * real monster truck's tyre on a painted ramp face is worth far less than a rubber-on-rubber 0.8.
 *
 * Grips that were re-checked with the lower number and are unchanged (see the momentum report):
 * a wheel-on-prop climb, landing on a container lid, driving over a crush car.
 */
export const PROP_FRICTION = 0.35;
/** No bounce: the props are dirt and steel, not trampolines. */
export const PROP_RESTITUTION = 0.0;

/**
 * Collider rule per model, keyed on the glTF material name (lowercased). Anything not listed
 * gets a convex hull per material, which is the safe default: a hull can only ever add
 * surface, never remove it.
 */
const PROP_RULES: Record<string, { trimesh?: string[] }> = {
  // 8Pack_Ramps_Red: a concave transition (1.05 m rise over 0.98 m run, steepening to 45 deg).
  // Its hull would cut the corner by ~15 cm, so the kicker face is a trimesh; the 13 740-tri
  // tyre stack behind it (8Pack_Tires) is a solid mound and is hulled.
  miniflip: { trimesh: ['8pack_ramps_red'] },
  // Trench_Box_A is an open steel shield with a buried skirt: a trimesh keeps it hollow.
  // Dirt_Topper (the dirt mounded over the fill) is a solid and is hulled.
  trenchbox: { trimesh: ['trench_box_a'] },
};

/** One Jolt static body built from one material of one GLB. */
export interface PropColliderPart {
  /** glTF material the geometry came from. */
  material: string;
  kind: PropColliderKind;
  /** triangles in the source mesh for this material. */
  sourceTris: number;
  /** vertices handed to Jolt (hulls: deduplicated to 1 mm). */
  points: number;
  /** world-space bounds of the geometry. */
  min: [number, number, number];
  max: [number, number, number];
  /** Jolt body handle and its BodyID, for the probes (bodyInterface.RemoveBody(id)). */
  body: any;
  bodyId: any;
}

/** Everything one authored prop contributed. */
export interface PropColliderInfo {
  model: string;
  pos: [number, number, number];
  yawDeg: number;
  scale: number;
  /** Total source triangles across every part. */
  sourceTris: number;
  parts: PropColliderPart[];
  /**
   * Materials of this prop that deliberately got NO body (`spec.skip`, see `buriedRampPartsSkipped`).
   * Empty for every prop where the rule does not fire.
   */
  skipped: string[];
  /** Highest world y any collider vertex reaches (the visual top of the prop). */
  topY: number;
  minY: number;
}

interface Soup {
  material: string;
  /** world-space positions, 3 floats per vertex. */
  positions: number[];
  /** triangle indices into `positions`. */
  indices: number[];
}

/** Walks a placed prop and collects its triangles in world space, grouped by material. */
function collectByMaterial(root: THREE.Object3D): Soup[] {
  const soups = new Map<string, Soup>();
  const v = new THREE.Vector3();

  const soupFor = (material: string): Soup => {
    let s = soups.get(material);
    if (!s) { s = { material, positions: [], indices: [] }; soups.set(material, s); }
    return s;
  };

  root.updateWorldMatrix(true, true);
  root.traverse((o: any) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geo = mesh.geometry as THREE.BufferGeometry;
    const pos = geo.getAttribute('position');
    if (!pos || pos.count === 0) return;
    const mats: THREE.Material[] = Array.isArray(mesh.material) ? mesh.material : [mesh.material as THREE.Material];
    const index = geo.getIndex();
    const m = mesh.matrixWorld;

    // three's GLTFLoader makes one Mesh per glTF primitive with a single material, so the
    // common case is one group covering the whole geometry. Multi-material geometries carry
    // `groups` with a materialIndex; honour those when they are there.
    const ranges: { material: string; start: number; count: number }[] = [];
    const total = index ? index.count : pos.count;
    if (Array.isArray(mesh.material) && geo.groups && geo.groups.length) {
      for (const g of geo.groups) {
        const mat = mats[g.materialIndex ?? 0] || mats[0];
        ranges.push({ material: (mat && mat.name) || `mat${g.materialIndex ?? 0}`, start: g.start, count: Math.min(g.count, total - g.start) });
      }
    } else {
      const mat = mats[0];
      ranges.push({ material: (mat && mat.name) || mesh.name || 'mesh', start: 0, count: total });
    }

    for (const r of ranges) {
      if (r.count < 3) continue;
      const soup = soupFor(r.material);
      const remap = new Map<number, number>();
      const put = (src: number): number => {
        let k = remap.get(src);
        if (k === undefined) {
          k = soup.positions.length / 3;
          remap.set(src, k);
          const si = index ? index.getX(src) : src;
          v.fromBufferAttribute(pos as any, si).applyMatrix4(m);
          soup.positions.push(v.x, v.y, v.z);
        }
        return k;
      };
      for (let i = 0; i + 2 < r.count; i += 3) {
        const a = put(r.start + i), b = put(r.start + i + 1), c = put(r.start + i + 2);
        if (a === b || b === c || a === c) continue;          // degenerate, Jolt rejects these
        soup.indices.push(a, b, c);
      }
    }
  });

  return [...soups.values()].filter((s) => s.indices.length >= 3);
}

/** Unique points of a soup on a 1 mm grid — three repeats a position per normal / uv seam. */
function uniquePoints(s: Soup): Float32Array {
  const seen = new Set<string>();
  const out: number[] = [];
  const p = s.positions;
  for (let i = 0; i < p.length; i += 3) {
    const key = `${Math.round(p[i] * 1000)},${Math.round(p[i + 1] * 1000)},${Math.round(p[i + 2] * 1000)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p[i], p[i + 1], p[i + 2]);
  }
  return Float32Array.from(out);
}

/** Max convex hull input; the three props here top out at ~1 500 unique points. */
const MAX_HULL_POINTS = 8000;

/**
 * A collider part thinner than this VERTICALLY is a flat plate, not an obstacle — it gets no
 * body at all.
 *
 * Measured on `wmt-fargo-2026-freestyle` (docs/PERF-pass9.md §4): 75 of its 110 prop colliders
 * were `mjlogoblackbanner` placements — 4 triangles, 8 hull points, **0.01-0.02 m thick** (the
 * level's branding quads, some lying on the dirt, some seated on a ledge at y 1.46). They are
 * 68 % of the level's prop body count and can only ever be a 1-2 cm step in the surface the
 * truck is already standing on: the height field under them is the ground, and a plate that thin
 * is a decal with a collider. Same family on Las Vegas (21), Tacoma (24) and Albuquerque (10).
 *
 * Everything that IS an obstacle stays: measured on the same level's props, the thinnest real
 * ones are the pipes at 0.34 m and the light-stand feet at 0.26 m — an order of magnitude above
 * this line. A ramp plate is thin but its bounding box is tall (a 1 m rise over 1 m of run has a
 * 1 m vertical extent), so it is kept, which is why the test is the vertical extent and not the
 * triangle count or the model name.
 */
const FLAT_PLATE_M = 0.05;

/** How many flat-plate parts have been skipped (see FLAT_PLATE_M) — read by the boot log. */
let flatSkipped = 0;
/** Flat plates the collider builder has skipped since boot (no body was made for them). */
export function flatPlatesSkipped(): number { return flatSkipped; }

/**
 * How many collider parts have been skipped because the level's own sculpted dirt has swallowed
 * that MATERIAL's geometry (`spec.skip` — the ATL container boxes' buried `Trench_Box_Ramp_A/B`
 * backflip face, measured in trackPolish.ts BURIED_RAMP). Read by the boot log as
 * `props.buriedRampSkipped`: it counts PARTS, not props — the props themselves are still placed,
 * drawn and collided, just without that one body.
 */
let buriedSkipped = 0;
/** Collider parts skipped since boot because their geometry is under the terrain. */
export function buriedRampPartsSkipped(): number { return buriedSkipped; }

function makeShapeSettings(Jolt: any, kind: PropColliderKind, s: Soup): { settings: any; points: number } | null {
  if (kind === 'trimesh') {
    const verts = new Jolt.VertexList();
    verts.reserve(s.positions.length / 3);
    for (let i = 0; i < s.positions.length; i += 3) {
      verts.push_back(new Jolt.Float3(s.positions[i], s.positions[i + 1], s.positions[i + 2]));
    }
    const tris = new Jolt.IndexedTriangleList();
    tris.reserve(s.indices.length / 3);
    for (let i = 0; i < s.indices.length; i += 3) {
      tris.push_back(new Jolt.IndexedTriangle(s.indices[i], s.indices[i + 1], s.indices[i + 2], 0, 0));
    }
    return { settings: new Jolt.MeshShapeSettings(verts, tris, new Jolt.PhysicsMaterialList()), points: s.positions.length / 3 };
  }

  const uniq = uniquePoints(s);
  if (uniq.length / 3 < 4) return null;
  const stride = Math.max(1, Math.ceil(uniq.length / 3 / MAX_HULL_POINTS));
  const pts = new Jolt.ArrayVec3();
  pts.reserve(Math.ceil(uniq.length / 3 / stride));
  for (let i = 0; i < uniq.length; i += 3 * stride) pts.push_back(new Jolt.Vec3(uniq[i], uniq[i + 1], uniq[i + 2]));
  const settings = new Jolt.ConvexHullShapeSettings();
  settings.mPoints = pts;
  // Jolt insets the hull by the convex radius and puts a rounded margin back: flat faces stay
  // exactly on the authored planes, edges and ridges round off (at most 5 cm), so nothing can
  // catch on a lip and the hull can never sit below the mesh it was built from.
  settings.mMaxConvexRadius = 0.05;
  settings.mHullTolerance = 1e-3;
  return { settings, points: pts.size() };
}

function kindFor(model: string, material: string): PropColliderKind {
  const rule = PROP_RULES[model.toLowerCase()];
  const list = rule && rule.trimesh;
  if (list && list.includes(material.toLowerCase())) return 'trimesh';
  return 'hull';
}

/**
 * Builds one Jolt static body per material of a placed prop, straight from the rendered mesh.
 * `root` must already be in the scene and positioned (its matrixWorld is what gets read).
 * Never throws: a shape Jolt rejects is warned about and skipped, so the arena still boots.
 *
 * `spec.skip` names MATERIALS of this prop that must get no body (the level's own sculpted dirt
 * has swallowed them — see `buriedRampPartsSkipped` and trackPolish.ts BURIED_RAMP). It is a
 * per-material filter: every other material on the same prop is built exactly as before, so a
 * container box with a buried ramp face is still a solid, landable object.
 */
export function addPropColliders(
  ctx: PhysicsCtx,
  root: THREE.Object3D,
  spec: { model: string; pos: [number, number, number]; yawDeg: number; scale: number; skip?: string[] },
): PropColliderInfo | null {
  const { Jolt, bodyInterface } = ctx;
  let soups: Soup[];
  try {
    soups = collectByMaterial(root);
  } catch (err) {
    console.warn('[props] could not read the mesh for', spec.model, err);
    return null;
  }
  if (!soups.length) {
    console.warn('[props] no triangles to collide', spec.model);
    return null;
  }

  const parts: PropColliderPart[] = [];
  const skipped: string[] = [];
  // material names are matched case-insensitively (a level's skin table and its compiled shape
  // disagree on case), like kindFor()
  const skipSet = new Set((spec.skip || []).map((n) => String(n).toLowerCase()));
  let sourceTris = 0;
  let topY = -Infinity, minY = Infinity;

  for (const soup of soups) {
    const kind = kindFor(spec.model, soup.material);
    sourceTris += soup.indices.length / 3;
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < soup.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const val = soup.positions[i + k];
        if (val < min[k]) min[k] = val;
        if (val > max[k]) max[k] = val;
      }
    }
    topY = Math.max(topY, max[1]);
    minY = Math.min(minY, min[1]);

    // The level's sculpted dirt has swallowed THIS material (trackPolish.ts BURIED_RAMP: the ATL
    // container box's Trench_Box_Ramp_A/B face, 80-100 % of it under the terrain, its own convex
    // hull within 8-12 cm of the dirt). The dirt IS the ramp there, so a body for this material
    // is an invisible surface over the launch face — no body for it, and only for it: the
    // container body and the dirt pile on its lid on this same prop still collide.
    if (skipSet.has(soup.material.toLowerCase())) { buriedSkipped++; skipped.push(soup.material); continue; }

    // A plate 1-2 cm thick is a decal, not an obstacle (see FLAT_PLATE_M): no body for it. A prop
    // whose parts are ALL flat returns null, so the caller places the artwork with no collider.
    if (max[1] - min[1] < FLAT_PLATE_M) { flatSkipped++; continue; }

    try {
      const built = makeShapeSettings(Jolt, kind, soup);
      if (!built) { console.warn('[props] nothing to build for', spec.model, soup.material); continue; }
      const result = built.settings.Create();
      if (!result.IsValid()) {
        console.warn('[props] Jolt rejected the shape for', spec.model, soup.material, kind);
        continue;
      }
      const shape = result.Get();
      const bcs = new Jolt.BodyCreationSettings(
        shape, new Jolt.RVec3(0, 0, 0), Jolt.Quat.prototype.sIdentity(),
        Jolt.EMotionType_Static, LAYER_NON_MOVING,
      );
      bcs.mFriction = PROP_FRICTION;
      bcs.mRestitution = PROP_RESTITUTION;
      const body = bodyInterface.CreateBody(bcs);
      bodyInterface.AddBody(body.GetID(), Jolt.EActivation_DontActivate);
      parts.push({
        material: soup.material, kind,
        sourceTris: soup.indices.length / 3, points: built.points,
        min, max, body, bodyId: body.GetID(),
      });
    } catch (err) {
      console.warn('[props] collider build failed for', spec.model, soup.material, err);
    }
  }

  if (!parts.length) return null;
  return {
    model: spec.model, pos: spec.pos, yawDeg: spec.yawDeg, scale: spec.scale,
    sourceTris, parts, skipped, topY, minY,
  };
}

/** One-line summary for the boot log / arena.propInfo. */
export function describePropColliders(info: PropColliderInfo): string {
  const parts = info.parts
    .map((p) => `${p.material}:${p.kind}(${p.sourceTris} tris, ${p.points} pts)`)
    .join(' + ');
  const skipped = info.skipped.length ? ` [no body: ${info.skipped.join(', ')} — buried in the dirt]` : '';
  return `${info.model} @ (${info.pos[0]}, ${info.pos[1]}, ${info.pos[2]}) yaw ${info.yawDeg} x${info.scale}: `
    + `${parts}${skipped} -> y ${info.minY.toFixed(3)}..${info.topY.toFixed(3)}`;
}
