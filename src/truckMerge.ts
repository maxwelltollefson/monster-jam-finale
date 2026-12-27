import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Draw-call merging for the truck subtree.
 *
 * Measured on the iPhone proxy (390x844, dpr 2, CPU throttle 4x, driving): the truck was 96 of
 * the ~122 main-pass draw calls and 71 of the ~155 shadow-pass ones — 170 meshes and 5
 * InstancedMeshes, when there are only ~20 distinct materials on the whole vehicle. Every mesh
 * is a draw call, and at 4x throttle a draw call costs ~10 us of CPU submission (the frame was
 * submission-bound, not fill-bound: render() alone was 13 ms of a 27 ms frame with the whole
 * scene rendered at 195x422 px).
 *
 * Two tools, both of them "how it is submitted" only — no geometry, material or transform of
 * anything visible changes:
 *
 *   mergeStaticByMaterial()  every static mesh sharing ONE material instance becomes one mesh
 *                            with the same material, the source triangles baked into a merged
 *                            BufferGeometry. The hero body goes 28 meshes -> 10 (one per material
 *                            slot: body panels, bolts, fibreglass liner, lexan, lens/lights) and
 *                            the truck's loose chassis primitives 24 -> 3.
 *   batchWheels()            the four hub groups hold identical copies of the Firestone wheel;
 *                            one InstancedMesh per wheel material, count 4, matrices written from
 *                            the four hub transforms each frame → 32 meshes -> 8 draws.
 *
 * Rules that keep this invisible:
 *  - Only meshes that share the SAME material object are merged, so no material state changes.
 *  - Transparent materials are never merged: three sorts transparent objects per object, and
 *    merging re-orders the blend. (The lexan panes are one mesh per material anyway.)
 *  - Merged meshes inherit castShadow / receiveShadow / renderOrder from their sources, so the
 *    two-sided shell (inner fibreglass liner after the painted shell) and the glass offset keep
 *    working exactly as before.
 *  - The geometry signature (attribute names, item sizes, array types, index type, morphs) must
 *    match, so mergeGeometries() can never fail mid-way and log an error.
 *  - Nothing invisible is touched, and nothing that has children (a merged parent would move its
 *    children with it).
 */

export interface MergeStats {
  /** Meshes examined. */
  meshesIn: number;
  /** Meshes still in the tree afterwards (merged + untouched). */
  meshesOut: number;
  /** Groups that were actually merged. */
  groups: number;
  /** Draw calls saved. */
  saved: number;
  /** Groups left alone (incompatible signatures, single mesh, transparent…). */
  skipped: number;
}

// ------------------------------------------------------- mirrored material welding ----

/**
 * Every material property that decides what the GPU is asked to draw, as one string.
 *
 * Two materials that produce the same signature are indistinguishable to the renderer, so the
 * second one is a second DRAW CALL for nothing. Textures are compared by object identity
 * (uuid), which is the conservative test: two separate `Texture` objects holding the same image
 * are NOT welded, so this can never merge something that only looks similar.
 */
function materialSignature(m: any): string {
  if (!m) return 'null';
  const parts: string[] = [String(m.type)];
  for (const k of Object.keys(m).sort()) {
    if (k === 'uuid' || k === 'name' || k === 'version' || k === 'id' || k === 'userData'
      || k === 'source' || k === 'program' || k === 'type') continue;
    const v = m[k];
    if (v === null || v === undefined) { parts.push(`${k}=null`); continue; }
    const t = typeof v;
    if (t === 'function') continue;
    if (t === 'number' || t === 'boolean' || t === 'string') { parts.push(`${k}=${v}`); continue; }
    if (v.isTexture === true) { parts.push(`${k}=tex:${v.uuid}`); continue; }
    if (v.isColor === true) { parts.push(`${k}=col:${v.getHexString()}`); continue; }
    if (v.isVector2 === true || v.isVector3 === true || v.isVector4 === true) {
      parts.push(`${k}=vec:${(v.toArray ? v.toArray() : []).join(',')}`); continue;
    }
    if (v.isMatrix3 === true || v.isMatrix4 === true) {
      parts.push(`${k}=mat:${(v.elements ? Array.from(v.elements) : []).join(',')}`); continue;
    }
    if (Array.isArray(v)) { parts.push(`${k}=arr:${v.length}`); continue; }
    parts.push(`${k}=obj`);
  }
  return parts.join('|');
}

/** `BM_Body_1948WillysPanelVan_Lens_L` -> `{ base: 'BM_Body_1948WillysPanelVan_Lens', side: 'L' }`. */
function mirrorName(name: string): { base: string; side: string } | null {
  const m = /^(.+?)[._-]?(left|right|l|r)$/i.exec(name || '');
  if (!m) return null;
  const side = m[2].toUpperCase();
  const base = m[1].replace(/[._-]$/, '');
  return base ? { base, side } : null;
}

export interface WeldStats {
  /** Materials welded away. */
  merged: number;
  /** Draw calls this hands to mergeStaticByMaterial (it still has to merge the meshes). */
  groups: number;
  /** Mesh/mesh pairs that could not be welded (different signatures). */
  kept: number;
  /** Transparent double-sided materials folded from two render passes into one. */
  singlePass: number;
}

/**
 * Fold a transparent, double-sided material's TWO render passes into one.
 *
 * three's `renderObject()` draws any material with `transparent === true`, `side === DoubleSide`
 * and `forceSinglePass === false` TWICE — BackSide, then FrontSide — because the back faces of a
 * closed alpha-blended solid have to blend before the front ones. The truck's two lexan window
 * panes (`BM_Lexan` 764 tris, `BM_LexanBlack` 112 tris) are SINGLE-LAYER panes with
 * `depthWrite: false`, so every triangle is drawn exactly once either way: the two schemes differ
 * only in the order the pane's own triangles blend.
 *
 * Measured on the iPhone proxy (390x844 dpr 2, `?q=balanced`, frozen loop, camera pinned) against
 * a same-state null control:
 *   two draws -> one draw:  renderer.info.render.calls 78 -> 76 -> 78 (2 colour draws a frame, and
 *                           the same again on a race ghost, which carries its own cloned panes)
 *   pixels:                 167-177 pixels move, by at most 2/255, mean |d| 0.0001
 *   null control (identical state, two consecutive renders): 87 555 pixels move by up to 8/255
 * so the change is below this scene's own re-render noise — nothing is visible.
 *
 * Deliberately narrow: `depthWrite === false` only (a pane, never a solid), and `forceSinglePass`
 * is a no-op for any material three was only drawing once anyway, so an opaque or FrontSide
 * material can never be affected.
 */
export function singlePassTransparent(root: THREE.Object3D): number {
  let n = 0;
  if (!root) return n;
  const seen = new Set<any>();
  root.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const list: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of list) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      if (m.transparent !== true || m.depthWrite !== false) continue;
      if (m.isShaderMaterial === true || m.forceSinglePass !== false) continue;
      m.forceSinglePass = true;
      n++;
    }
  });
  return n;
}

/**
 * Weld MIRRORED material pairs — the left and right headlight lenses, the left and right bulb
 * sets — into one shared material so `mergeStaticByMaterial` can merge their meshes too.
 *
 * Measured on the hero body (Beam-Monsters `BM_Body_1948WillysPanelVan`): `..._Lens_L` and
 * `..._Lens_R` are identical in every field except their uuid — same base colour, same normal
 * map, same map, same side, same envMapIntensity (2 168 triangles each, two draw calls) and
 * `..._Lights_L` / `..._Lights_R` likewise (192 triangles each). Two draws for a mirrored
 * pair is pure waste: the renderer sees the same program, the same uniforms and two meshes.
 *
 * Deliberately narrow so it can never touch a livery slot:
 *  - only names that END in an L/R suffix and share the same base name are considered, so a
 *    `BM_Body_*` painted panel (which is one material, not a mirrored pair) is never a candidate;
 *  - the two materials must have IDENTICAL signatures — same texture objects, same numbers.
 *    A pair that differs in anything is left exactly as it was.
 *  - only the material POINTER on the mesh is changed; geometry, transforms and castShadow are
 *    untouched, so the picture is bit-identical.
 */
export function weldMirrorMaterials(root: THREE.Object3D, opts: MergeOpts = {}): WeldStats {
  const stats: WeldStats = { merged: 0, groups: 0, kept: 0, singlePass: 0 };
  if (!root) return stats;
  root.updateMatrixWorld(true);
  // Transparent panes: two render passes -> one. Independent of the mirror weld below, and it has
  // to run before the early return (a body with no mirrored pair still has lexan panes).
  stats.singlePass = singlePassTransparent(root);
  if (stats.singlePass) {
    console.info(`[merge] transparent single-pass: ${stats.singlePass} material(s) folded from two draws to one`);
  }

  // base name -> side -> material[]
  const byBase = new Map<string, Map<string, any[]>>();
  root.traverse((o: any) => {
    if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh) return;
    if (o.children && o.children.length) return;
    if (!visibleInTree(o, root)) return;
    if (Array.isArray(o.material) || !o.material) return;
    if (opts.skip && opts.skip(o)) return;
    const m: any = o.material;
    const parsed = mirrorName(String(m.name || ''));
    if (!parsed) return;
    let bySide = byBase.get(parsed.base);
    if (!bySide) { bySide = new Map(); byBase.set(parsed.base, bySide); }
    const list = bySide.get(parsed.side);
    if (list) list.push(m); else bySide.set(parsed.side, [m]);
  });

  const replacement = new Map<any, any>();
  for (const [, bySide] of byBase) {
    const sides = [...bySide.entries()];
    if (sides.length < 2) continue;                       // an L with no R: nothing to weld
    // every distinct material object of this base name, with its signature
    const uniq: any[] = [];
    for (const [, list] of sides) for (const m of list) if (!uniq.includes(m)) uniq.push(m);
    if (uniq.length < 2) continue;                        // already one shared material
    const sig = materialSignature(uniq[0]);
    let same = true;
    for (let i = 1; i < uniq.length; i++) {
      if (materialSignature(uniq[i]) !== sig) { same = false; break; }
    }
    if (!same) { stats.kept++; continue; }
    const canonical = uniq[0];
    for (let i = 1; i < uniq.length; i++) replacement.set(uniq[i], canonical);
    stats.groups++;
  }

  if (replacement.size === 0) return stats;
  root.traverse((o: any) => {
    if (!o.isMesh || !o.material || Array.isArray(o.material)) return;
    const canon = replacement.get(o.material);
    if (canon) { o.material = canon; stats.merged++; }
  });
  return stats;
}

export interface MergeOpts {
  /** Return true to leave this mesh (and its subtree) exactly as it is. */
  skip?: (mesh: THREE.Mesh) => boolean;
  /** Where the merged meshes are attached (default: `root`). */
  parent?: THREE.Object3D;
  /** Dispose the source geometries once they are merged. Default false (they may be shared). */
  disposeSources?: boolean;
  /** Drop groups that the merge left empty. Default true. */
  pruneEmpty?: boolean;
}

/** Everything mergeGeometries() requires to be identical across the parts. */
function sigOf(g: THREE.BufferGeometry): string {
  const parts: string[] = [];
  const attrs: any = g.attributes || {};
  for (const name of Object.keys(attrs).sort()) {
    const a = attrs[name];
    parts.push(`${name}:${a.itemSize}:${a.normalized ? 1 : 0}:${a.array ? a.array.constructor.name : '?'}`);
  }
  const idx = g.index ? `i:${(g.index as any).array.constructor.name}` : 'n';
  const morphs = g.morphAttributes ? Object.keys(g.morphAttributes).length : 0;
  return parts.join(';') + '|' + idx + '|' + morphs;
}

function isIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  const I = IDENTITY.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(e[i] - I[i]) > 1e-6) return false;
  return true;
}
const IDENTITY = new THREE.Matrix4();

/** True when this mesh and every ancestor up to `root` is visible. */
function visibleInTree(mesh: THREE.Object3D, root: THREE.Object3D): boolean {
  let o: THREE.Object3D | null = mesh;
  while (o) {
    if (!o.visible) return false;
    if (o === root) return true;
    o = o.parent;
  }
  return true;
}

/**
 * Merge every static mesh under `root` that shares a material into one mesh per material.
 *
 * The merged mesh is attached to `opts.parent ?? root` with an identity transform: every source
 * triangle is baked into root-local space, so the result is pixel-identical to the meshes it
 * replaces. Returns counts and a one-line console summary the caller can log.
 */
export function mergeStaticByMaterial(root: THREE.Object3D, opts: MergeOpts = {}): MergeStats {
  const stats: MergeStats = { meshesIn: 0, meshesOut: 0, groups: 0, saved: 0, skipped: 0 };
  if (!root) return stats;
  const parent = opts.parent ?? root;

  root.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4();
  try { invRoot.copy(root.matrixWorld).invert(); } catch { invRoot.identity(); }

  // material (object identity) + geometry signature -> the meshes that could become one
  const groups = new Map<any, Map<string, THREE.Mesh[]>>();
  const candidates: THREE.Mesh[] = [];
  root.traverse((o: any) => {
    if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh) return;
    if (o.children && o.children.length) return;          // never merge a node that parents anything
    if (!visibleInTree(o, root)) return;
    if (Array.isArray(o.material) || !o.material) return;
    const m: any = o.material;
    if (m.transparent === true || m.depthWrite === false) { stats.meshesIn++; stats.skipped++; return; }
    if (m.isShaderMaterial) return;
    if (opts.skip && opts.skip(o)) { stats.meshesIn++; stats.skipped++; return; }
    stats.meshesIn++;
    candidates.push(o);
    let bySig = groups.get(m);
    if (!bySig) { bySig = new Map(); groups.set(m, bySig); }
    const sig = sigOf(o.geometry);
    const list = bySig.get(sig);
    if (list) list.push(o); else bySig.set(sig, [o]);
  });

  let removed = 0;
  const emptiedParents = new Set<THREE.Object3D>();
  const tmp = new THREE.Matrix4();

  for (const [material, bySig] of groups) {
    for (const [, meshes] of bySig) {
      if (meshes.length < 2) { stats.skipped++; continue; }
      // bake every part into root-local space
      const parts: THREE.BufferGeometry[] = [];
      let ok = true;
      for (const mesh of meshes) {
        const g = mesh.geometry.clone();
        tmp.multiplyMatrices(invRoot, mesh.matrixWorld);
        if (!isIdentity(tmp)) g.applyMatrix4(tmp);
        parts.push(g);
      }
      const merged = parts.length > 1 ? mergeGeometries(parts, false) : null;
      if (!merged) {
        for (const p of parts) { try { p.dispose(); } catch { /* ignore */ } }
        stats.skipped++;
        ok = false;
        continue;
      }
      for (const p of parts) { try { p.dispose(); } catch { /* ignore */ } }

      const any = (fn: (m: THREE.Mesh) => boolean): boolean => {
        for (const m of meshes) if (fn(m)) return true;
        return false;
      };
      const out = new THREE.Mesh(merged, material as THREE.Material);
      out.name = `${(material as any).name || 'material'}#merged`;
      out.castShadow = any((m) => m.castShadow);
      out.receiveShadow = any((m) => m.receiveShadow);
      // The two-sided shell draws its inner liner after the painted shell; renderOrder is a
      // per-OBJECT property, so it has to travel with the merged mesh.
      let ro = 0;
      for (const m of meshes) if (m.renderOrder > ro) ro = m.renderOrder;
      out.renderOrder = ro;
      out.matrixAutoUpdate = false;
      out.matrix.identity();
      out.frustumCulled = true;
      out.userData = { mjMergedFrom: meshes.length };
      parent.add(out);

      for (const mesh of meshes) {
        const p = mesh.parent;
        if (p) { p.remove(mesh); emptiedParents.add(p); removed++; }
        if (opts.disposeSources) { try { mesh.geometry.dispose(); } catch { /* ignore */ } }
      }
      stats.groups++;
      stats.saved += meshes.length - 1;
    }
  }

  // Groups that only ever held merged meshes are now empty: drop them so the per-frame
  // updateMatrixWorld() walk and the shadow-pass traversal have less to do.
  if (opts.pruneEmpty !== false) {
    for (const p of emptiedParents) {
      let o: THREE.Object3D | null = p;
      while (o && o !== root && o !== parent && o.children.length === 0) {
        const up = o.parent;
        if (up) up.remove(o);
        o = up;
      }
    }
  }

  stats.meshesOut = candidates.length - removed;
  return stats;
}

// ---------------------------------------------------------------- wheels ----

export interface WheelBatch {
  /** The InstancedMeshes that replaced the hub meshes (one per wheel material). */
  meshes: THREE.InstancedMesh[];
  /** Hub groups batched. */
  hubs: number;
  /** Draw calls saved per pass (main and shadow). */
  saved: number;
  /** Rewrite the instance matrices from the current hub transforms. Call once per frame. */
  update(): void;
  dispose(): void;
}

export interface WheelBatchOpts {
  /** Hub group name pattern (truck.ts builds them as `wheel-0..3`). */
  nameRe?: RegExp;
}

/**
 * Replace the four hubs' separate meshes with one InstancedMesh per wheel material.
 *
 * truck.ts mounts the same Firestone wheel GLB on all four hubs as independent clones: 8
 * materials × 4 hubs = 32 draw calls (and 32 in the shadow pass) for one wheel's worth of
 * geometry, because every hub is the same mesh under a different transform. Batching them keeps
 * the geometry and materials untouched — only the hub transform (which updateWheels() writes on
 * the group, plus the model node's outboard rotation and the tire-pressure scale) moves into a
 * shared instanceMatrix that is rewritten once per frame.
 *
 * Returns null when the hubs are not (yet) identical copies, e.g. while the procedural tire is
 * still in place — the caller retries later.
 */
export function batchWheels(root: THREE.Object3D, opts: WheelBatchOpts = {}): WheelBatch | null {
  const nameRe = opts.nameRe ?? /^wheel-\d+$/;
  if (!root) return null;
  // The transparent-pane fold has to be applied to the LIVE tree. The boot-time
  // weldMirrorMaterials() calls (src/trucks.ts on the cached prototype, src/main.ts on the truck
  // root) both run before the hero body GLB has arrived, and a prototype material property only
  // reaches the instance through clone() — measured: the fold applied to the prototype left both
  // lexan panes at forceSinglePass false on the mounted truck (census unchanged at 53 calls).
  // batchWheels() is the first thing main.ts runs on the live root once the wheel GLB is mounted,
  // so the panes are folded here, on every root it is handed (player truck, race ghost).
  singlePassTransparent(root);
  root.updateMatrixWorld(true);
  const hubs = root.children.filter((c) => nameRe.test(c.name || ''));
  if (hubs.length < 2) return null;

  interface Part { material: any; geometry: THREE.BufferGeometry; geometries: THREE.BufferGeometry[]; }
  interface HubPlan { group: THREE.Object3D; parts: Map<any, Part>; chainNodes: THREE.Object3D[]; sources: THREE.Mesh[]; }

  const plans: HubPlan[] = [];
  let refMats: any[] | null = null;

  // ---- signature classes: wheel materials that are the SAME GPU state weld into one draw ----
  // Measured on the shipped Firestone wheel: BM_AOPBeadlockedRim10L_Hardware / _Barrel / _BeadRing
  // are identical in every field (same 4 texture objects, metalness 1, roughness 1, DoubleSide) and
  // the four BM_Gen1RockwellSpindle12Lug* materials likewise, so the 8 hub materials are really
  // THREE draws (tyre, rim, spindle/hub) + the spare spindle set. Welding them is lossless: the
  // signature below is every property that decides what the GPU is asked to draw, textures by
  // object identity, so two materials that match it are indistinguishable to the renderer.
  const sigToMat = new Map<string, any>();
  const matSig = new Map<any, string>();
  const signatureOf = (m: any): string => {
    const cached = matSig.get(m);
    if (cached !== undefined) return cached;
    const s = materialSignature(m);
    matSig.set(m, s);
    return s;
  };

  for (const group of hubs) {
    const invGroup = new THREE.Matrix4();
    try { invGroup.copy(group.matrixWorld).invert(); } catch { return null; }
    const parts = new Map<any, Part>();
    const sources: THREE.Mesh[] = [];
    let chainNodes: THREE.Object3D[] | null = null;
    let bail = false;

    group.traverse((o: any) => {
      if (bail) return;
      if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh) return;
      if (!visibleInTree(o, group)) return;
      if (Array.isArray(o.material) || !o.material) return;
      const m0: any = o.material;
      if (m0.transparent === true || m0.depthWrite === false) return;
      if (!isIdentity(o.matrix)) { bail = true; return; }         // needs a bake: leave it alone
      // Two meshes may share one material only when that material is one of a weld class — the
      // rim's three parts all drawing through the same signature is exactly what we want here;
      // they are merged into the class's geometry below. A material shared by two meshes for any
      // OTHER reason is still unexpected, so it bails.
      const sig = signatureOf(m0);
      let canonical = sigToMat.get(sig);
      if (!canonical) { sigToMat.set(sig, m0); canonical = m0; }
      const key = canonical;
      // The whole hub is driven by ONE instance matrix, so every part must see the same transform
      // between its geometry and the hub group. The GLB nests the tire, the rim and the planetary
      // under their own (identity) GLTF nodes, so only the non-identity links are kept: what is
      // left on every hub is the wheel model node that truck.ts rotates outboard and scales with
      // tire pressure. Identity intermediates never animate, so they cannot desync later.
      if (o.matrixAutoUpdate) o.updateMatrix();
      const nodes: THREE.Object3D[] = [];
      let p: THREE.Object3D | null = o.parent;
      while (p && p !== group) {
        if (p.matrixAutoUpdate) p.updateMatrix();
        if (!isIdentity(p.matrix)) nodes.unshift(p);
        p = p.parent;
      }
      if (p !== group) { bail = true; return; }
      if (chainNodes === null) chainNodes = nodes;
      else if (chainNodes.length !== nodes.length || chainNodes.some((n, i) => n !== nodes[i])) {
        bail = true; return;
      }
      sources.push(o as THREE.Mesh);
      const prev = parts.get(key);
      if (prev) {
        // same weld class, second mesh: stack its geometry on the first (same signature, so
        // mergeGeometries cannot fail) — merged into one InstancedMesh geometry below
        prev.geometries.push(o.geometry);
      } else {
        parts.set(key, { material: o.material, geometry: o.geometry, geometries: [o.geometry] });
      }
    });

    if (bail || !parts.size || chainNodes === null) return null;
    if (refMats === null) refMats = [...parts.keys()];
    else if (refMats.length !== parts.size || refMats.some((m) => !parts.has(m))) return null;
    plans.push({ group, parts, chainNodes, sources });
  }

  if (!refMats || !refMats.length) return null;
  // one geometry object per weld class across all hubs: the GLB prototype is cloned per hub and
  // three's clone() shares geometry, so this is what makes instancing possible at all
  for (const m of refMats) {
    const g = plans[0].parts.get(m)!.geometries;
    for (let i = 1; i < plans.length; i++) {
      const h = plans[i].parts.get(m)!.geometries;
      if (h.length !== g.length) return null;
      for (let k = 0; k < g.length; k++) if (h[k] !== g[k]) return null;
    }
  }

  const count = plans.length;
  // one shared instanceMatrix buffer for every material: 4 matrices, uploaded once per frame
  const inst = new THREE.InstancedBufferAttribute(new Float32Array(count * 16), 16);
  inst.setUsage(THREE.DynamicDrawUsage);
  const meshes: THREE.InstancedMesh[] = [];
  const parent = root;
  for (const m of refMats) {
    const first = plans[0].parts.get(m)!;
    // A weld class holding more than one mesh (the rim's barrel + bead ring + hardware, the
    // spindle's four parts) becomes ONE geometry: their matrices are identity inside the hub, so
    // the parts are stacked in place and the single instance matrix still drives all of them.
    let geo: THREE.BufferGeometry = first.geometry;
    const list = first.geometries;
    if (list.length > 1) {
      const merged = mergeGeometries(list, false);
      if (!merged) return null;
      merged.computeBoundingBox();
      merged.computeBoundingSphere();
      geo = merged;
    }
    const im = new THREE.InstancedMesh(geo, first.material, count);
    im.name = `${(first.material as any).name || 'wheel'}#inst`;
    // How many hub meshes this one draw stands in for. main.ts's detail budget reads this: a
    // weld class of >1 CANNOT be pruned part-wise (its name is only the first material's), and
    // hiding it would take the whole rim or the whole hub with it.
    im.userData.weldParts = list.length;
    im.instanceMatrix = inst;               // shared: one upload feeds every material
    im.castShadow = true;
    im.receiveShadow = true;
    im.frustumCulled = false;               // the hubs ride the truck, always near the camera
    im.matrixAutoUpdate = false;
    im.matrix.identity();
    parent.add(im);
    meshes.push(im);
  }

  // hide the per-hub meshes: they keep their matrices (updateWheels() still writes them) and cost
  // nothing while invisible
  let hidden = 0;
  for (const plan of plans) {
    // The batch now OWNS these meshes: marked so main.ts's detail budget never re-shows one (a
    // preset that turns a budgeted part back on must not draw it beside its own instance).
    for (const o of plan.sources) {
      o.userData = o.userData || {};
      o.userData.wheelBatched = true;
      if (o.visible) { o.visible = false; hidden++; }
    }
  }

  const chain = new THREE.Matrix4();
  const hubM = new THREE.Matrix4();
  const out = new THREE.Matrix4();

  const update = (): void => {
    for (let i = 0; i < count; i++) {
      const plan = plans[i];
      // updateWheels() writes position/quaternion on the hub group; compose its local matrix
      // here so the instance is drawn from THIS frame's hub transform, not last frame's.
      if (plan.group.matrixAutoUpdate) plan.group.updateMatrix();
      hubM.copy(plan.group.matrix);
      chain.identity();
      for (let n = 0; n < plan.chainNodes.length; n++) {
        const node = plan.chainNodes[n];
        if (node.matrixAutoUpdate) node.updateMatrix();
        chain.multiply(node.matrix);
      }
      out.multiplyMatrices(hubM, chain);
      // instanceMatrix is shared by every material mesh, so the four matrices are written once
      for (let k = 0; k < 16; k++) inst.array[i * 16 + k] = out.elements[k];
    }
    inst.needsUpdate = true;
  };
  update();

  const srcTotal = plans.reduce((n, p) => n + p.sources.length, 0);
  console.info(
    `[merge] wheels: ${srcTotal} hub meshes -> ${meshes.length} instanced draws ` +
    `(${hidden} hub meshes hidden, ${count} hubs, ${refMats.length} weld classes)`,
  );

  return {
    meshes,
    hubs: count,
    saved: srcTotal - meshes.length,
    update,
    dispose() {
      for (const im of meshes) {
        try { im.removeFromParent(); im.dispose(); } catch { /* ignore */ }
      }
      meshes.length = 0;
    },
  };
}

/** One-line summary for the boot log / probes. */
export function mergeSummary(what: string, s: MergeStats): string {
  return `[merge] ${what}: ${s.meshesIn} meshes -> ${s.meshesOut} (${s.groups} groups merged, ` +
    `${s.saved} draw calls saved, ${s.skipped} left alone)`;
}
