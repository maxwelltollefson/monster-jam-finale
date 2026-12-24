import * as THREE from 'three';
import { TRUCK } from './truck';
import { attachShell, detachShell } from './shellDamage';
import {
  DEFAULT_TRUCK_ID,
  applyTruckSkin,
  disposeTruckBody,
  getSelectedTruckId,
  loadTruckBody,
  loadTruckCatalog,
  onTruckChange,
} from './trucks';
import type { TruckDef } from './trucks';

/**
 * Hero-body override. The truck picked in the garage (`mj-truck` → trucks.ts catalog) is loaded
 * as a GLB and mounted in place of the procedural shell:
 *
 *   root            body space: +Z forward, Y up, origin at TRUCK.originHeight above the ground
 *   └─ heroBody     the GLB, rocker at TRUCK.bodyBottom − TRUCK.originHeight
 *
 * Anything missing (catalog, per-truck body.glb, the legacy ./assets/models/hero/body.glb) is a
 * no-op: the procedural `shellGroup` stays visible and the truck drives exactly as authored.
 */
export interface HeroOpts {
  targetLength?: number;   // metres, bumper to tailgate (17 ft on a Monster Jam truck)
  rockerHeight?: number;   // ground height the bottom of the body should sit at
  yaw?: number;            // extra yaw (radians) if the source model faces the wrong way
  yOffset?: number;        // manual nudge after normalisation
  id?: string;             // force a truck id instead of the stored selection
  noLegacy?: boolean;      // skip the last-resort ./assets/models/hero/body.glb
}

/** Last-resort single-file override kept from the original pipeline. */
const LEGACY_DEF: TruckDef = {
  id: 'legacy-hero',
  name: 'Hero body',
  driver: '',
  body: './assets/models/hero/body.glb',
};

interface HeroState {
  root: THREE.Group;
  shellGroup: THREE.Group;
  /** GLB currently parented under root as 'heroBody'; null while the procedural shell is showing. */
  body: THREE.Object3D | null;
  /** Truck id whose GLB is on the truck (null = procedural shell). */
  appliedId: string | null;
  /** Body family the mounted GLB belongs to — lets a livery swap skip the remount. */
  appliedFamily: string | null;
  /** Outcome of the last settled request, so a repeat pick does not re-hit the network. */
  attemptId: string | null;
  attemptOk: boolean;
  /** Bumped per request: a superseded load never touches the truck. */
  token: number;
  pending: { id: string; promise: Promise<boolean> } | null;
}

let state: HeroState | null = null;
let listenerBound = false;

function findBody(root: THREE.Group): THREE.Object3D | null {
  for (const c of root.children) if (c.name === 'heroBody') return c;
  return null;
}

function ensureState(root: THREE.Group, shellGroup: THREE.Group): HeroState {
  if (state && state.root === root) {
    state.shellGroup = shellGroup;
    return state;
  }
  const body = findBody(root);
  // A body that is ALREADY mounted keeps its identity: without this, re-pointing at a truck
  // (racing.ts hands the singleton between the player and the second truck) threw the family
  // away and re-loaded/re-cloned the same GLB, when the cheap path is a livery swap on the body
  // that is already there (src/trucks.ts applyTruckSkin). The holder's userData is written by
  // normaliseBody() in trucks.ts.
  const ud = (body?.userData ?? null) as any;
  state = {
    root,
    shellGroup,
    body,
    appliedId: body ? String(ud?.truckId || '') || null : null,
    appliedFamily: body ? String(ud?.family ?? '') : null,
    attemptId: null,
    attemptOk: false,
    token: 0,
    pending: null,
  };
  return state;
}

/** Take the mounted body off the truck, freeing its geometries and textures. */
function unmountBody(st: HeroState): void {
  const old = st.body ?? findBody(st.root);
  st.body = null;
  st.appliedFamily = null;
  if (!old) return;
  // The damageable shell lives on the body (src/shellDamage.ts): it goes with it, so a body swap
  // starts intact and no debris outlives the panel it came from.
  detachShell(old);
  old.removeFromParent();
  disposeTruckBody(old);
}

/**
 * THE PLAYER'S TRUCK, and only that one, gets a damageable shell.
 *
 * heroModel keeps ONE state and every truck calls tryHeroBody: the player's at boot, the AI
 * opponent's (src/racing.ts mountOpponent) and the net ghost's (applyTruckBodyTo). Only the
 * player's body is panelised (8 meshes + a crack mesh per cracked panel, see src/shellDamage.ts)
 * — the others keep their single merged shell. main.ts publishes the player's truck on
 * `__MJ.truck`, so identity is checked against it when it is there, and the first root a body
 * was ever mounted on is the fallback (main.ts builds the player's truck at boot, before
 * anything else can create one — see the `playerTruck` note in src/truck.ts).
 */
let firstRoot: THREE.Group | null = null;
function isPlayerRoot(root: THREE.Group): boolean {
  if (!firstRoot) firstRoot = root;
  try {
    const t = (window as any).__MJ?.truck?.root;
    if (t) return root === t;
  } catch { /* boot ordering: fall through to the first-root rule */ }
  return root === firstRoot;
}

/** Catalog row for an id, degrading to the default truck rather than to no truck. */
function pickDef(catalog: TruckDef[], id: string): TruckDef | null {
  const byId = (want: string) => catalog.find((d) => d.id === want) ?? null;
  const hit = byId(id);
  if (hit) return hit;
  const fallback = byId(DEFAULT_TRUCK_ID) ?? catalog[0] ?? null;
  if (fallback) console.info(`[hero] no truck '${id}' in the catalog — showing ${fallback.id} instead`);
  return fallback;
}

/**
 * Readability pass for a converted body, run once right after the GLB is mounted.
 *
 * The Beam-Monsters sources ship as showroom material: metalness 0.15 / roughness 0.45 /
 * envMapIntensity 1.0, authored for a studio render. Dropped into this scene — a 2.7
 * DirectionalLight, four 1500 cd SpotLights, a HemisphereLight, an HDRI at 0.55 and UnrealBloom
 * on top — every panel went to white and the skin's graphics washed out. These are painted
 * fibreglass shells, not chrome: drop the metalness, raise the roughness, and let the environment
 * through at half strength so the livery survives. No clearcoat on purpose — it is a race body,
 * not a show car, and a clearcoat lobe would put the hard highlight straight back.
 */
const BODY_MIN_ROUGHNESS = 0.55;   // was 0.45 (0.32 on the chassis, 0.08 on the Lexan)
const BODY_MAX_METALNESS = 0.05;   // was 0.15 on the body, 0.85 on bolts/chassis
const BODY_ENV_INTENSITY = 0.55;   // was 1.0

/** Lexan/glass/plexiglass panes: see-through at a glance instead of an opaque white sheet. */
const GLASS_NAME_RE = /lexan|glass|window/i;
/** …but "fiberglass" is the body shell itself, not a pane: it must stay opaque. */
const FIBREGLASS_RE = /fib(?:er|re)glass/i;
const GLASS_OPACITY = 0.35;
const GLASS_ROUGHNESS = 0.1;
/** Negative polygon offset wins the depth test: the pane is pulled towards the camera so it
 *  never trades places with the opaque body behind it. */
const GLASS_OFFSET_FACTOR = -1;
const GLASS_OFFSET_UNITS = -2;

/**
 * Two-sided shell — the z-fighting that covered the whole truck.
 *
 * Every Beam-Monsters body stores ONE surface TWICE: the painted outer face (`BM_Body_*`) and an
 * inner fibreglass liner, coincident to < 0.2 mm and facing opposite ways (measured on all six
 * bodies: 18.8 m² of paint against 18.8 m² of liner, area-weighted normal dot −1.000). Rendered
 * double-sided, both faces land in the same pixels at the same depth and the winner flips per
 * pixel — salt-and-pepper noise over every panel.
 *
 * tools/convert_trucks.py now backface-culls both slots and tags them through the glTF material
 * extras, which GLTFLoader hands us as `material.userData.mjTwoSidedShell` ("outer" | "inner").
 * But `dressMaterials()` in src/trucks.ts forces THREE.DoubleSide on every body material, which
 * puts the fight straight back, so re-assert FrontSide here, after the load. The liner also gets
 * a positive polygon offset and a later renderOrder: belt-and-braces for any path that still
 * draws both faces.
 */
const SHELL_FLAG = 'mjTwoSidedShell';
const SHELL_OFFSET_FACTOR = 1;   // pushes the liner away from the camera
const SHELL_OFFSET_UNITS = 2;

function tuneHeroMaterials(body: THREE.Object3D): void {
  const seen = new Set<unknown>();
  body.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    let innerShell = false;
    for (const m of mats) {
      if (!m) continue;
      const name = String(m.name ?? '');
      // The shell role is per-mesh, not per-material: two panels can share one BM_Fiberglass
      // instance and both still have to draw after the painted shell.
      const flagged = m.userData ? m.userData[SHELL_FLAG] : undefined;
      const role = typeof flagged === 'string' ? flagged
        : (FIBREGLASS_RE.test(name) ? 'inner' : '');
      const isShell = role === 'outer' || role === 'inner';
      if (role === 'inner') innerShell = true;

      if (seen.has(m)) continue;            // a shared material only needs tuning once
      seen.add(m);
      if (typeof m.roughness === 'number') m.roughness = Math.max(m.roughness, BODY_MIN_ROUGHNESS);
      if (typeof m.metalness === 'number') m.metalness = Math.min(m.metalness, BODY_MAX_METALNESS);
      if (typeof m.envMapIntensity === 'number') m.envMapIntensity = BODY_ENV_INTENSITY;

      // --- two-sided shell: cull, and set the liner back -------------------
      if (isShell) {
        m.side = THREE.FrontSide;            // one face per pixel, from either side
        if (role === 'inner') {
          m.polygonOffset = true;
          m.polygonOffsetFactor = SHELL_OFFSET_FACTOR;
          m.polygonOffsetUnits = SHELL_OFFSET_UNITS;
        }
      }

      // --- lexan: transparent, and never coplanar ---------------------------
      if (GLASS_NAME_RE.test(name) && !FIBREGLASS_RE.test(name)) {
        m.transparent = true;
        m.opacity = GLASS_OPACITY;
        m.roughness = GLASS_ROUGHNESS;
        m.depthWrite = false;                 // panes must not occlude whatever is behind them
        m.polygonOffset = true;
        m.polygonOffsetFactor = GLASS_OFFSET_FACTOR;
        m.polygonOffsetUnits = GLASS_OFFSET_UNITS;
      }
      m.needsUpdate = true;
    }
    if (innerShell) o.renderOrder = Math.max(o.renderOrder ?? 0, 1);   // liner after the shell
  });
}

async function runApply(st: HeroState, wantId: string, opts: HeroOpts): Promise<boolean> {
  const token = ++st.token;
  const bodyOpts = { targetLength: opts.targetLength, yaw: opts.yaw };

  const catalog = await loadTruckCatalog();
  const def = pickDef(catalog, wantId);
  if (token !== st.token) return false;

  // Livery swap on the body that is already mounted.  Bodies are shared per family now, so a
  // pick that stays on the same family (60 trucks ride on 7 bodies) needs no remount at all:
  // re-paint the skin slot and keep the geometry, which is instant and does not pop.
  if (def && st.body && st.appliedFamily && st.appliedFamily === (def.family ?? '')) {
    const applied = await applyTruckSkin(st.body, def, bodyOpts);
    if (token !== st.token) return false;
    st.appliedId = def.id;
    st.attemptId = wantId;
    st.attemptOk = applied.length > 0;
    console.info(
      `[hero] livery ${def.id} on the mounted ${st.appliedFamily} body: ` +
      (applied.map((a) => `${a.material} <- ${a.url.split('/').pop()}`).join(', ') || 'no slot matched'),
    );
    return st.attemptOk;
  }

  let body: THREE.Object3D | null = def ? await loadTruckBody(def, bodyOpts) : null;
  let viaLegacy = false;
  if (!body && !opts.noLegacy) {
    body = await loadTruckBody(LEGACY_DEF, bodyOpts);
    viaLegacy = !!body;
  }

  if (token !== st.token) {          // a newer pick won the race — throw this one away
    if (body) disposeTruckBody(body);
    return false;
  }

  unmountBody(st);
  st.attemptId = wantId;

  if (!body) {
    st.attemptOk = false;
    st.appliedId = null;
    st.shellGroup.visible = true;    // no usable GLB: the procedural shell is the truck
    return false;
  }

  const rocker = opts.rockerHeight ?? TRUCK.bodyBottom;
  body.name = 'heroBody';
  body.position.set(0, rocker - TRUCK.originHeight + (opts.yOffset ?? 0), 0);
  tuneHeroMaterials(body);           // showroom materials -> something this light rig can show
  st.root.add(body);
  st.body = body;
  st.appliedId = def?.id ?? wantId;
  st.appliedFamily = def?.family ?? '';
  st.attemptOk = true;
  st.shellGroup.visible = false;     // procedural shell out, converted body in
  // Damageable fibreglass shell (src/shellDamage.ts): the painted outer skin is split into the
  // roof / hood / fenders / doors / rear quarters so a rollover can crack it, hole it and tear a
  // panel off. The player's truck only — the AI and the net ghost keep the merged shell.
  if (isPlayerRoot(st.root)) {
    try { attachShell(body, st.root); } catch (e) { console.warn('[hero] shell panelise skipped', e); }
  }
  const skinUrls = Array.isArray((body.userData as any)?.mjSkin) ? (body.userData as any).mjSkin : [];
  console.info(
    `[hero] body ${st.appliedId}${viaLegacy ? ' (legacy hero/body.glb)' : ''} mounted, ` +
    `family ${st.appliedFamily || '?'}, livery ${skinUrls.length ? skinUrls.map((u: string) => u.split('/').pop()).join(' + ') : 'baked'}, ` +
    `rocker ${rocker.toFixed(2)} m, length ${(opts.targetLength ?? 5.18).toFixed(2)} m`,
  );
  return true;
}

/**
 * Hot-swap the hero body to the currently selected truck (garage pick, or `opts.id`).
 * Safe to call repeatedly and concurrently: the newest request wins, earlier loads are dropped.
 * Returns true when a GLB body is mounted, false when the procedural shell is what you get.
 */
export async function applySelectedTruck(
  root: THREE.Group, shellGroup: THREE.Group, opts: HeroOpts = {},
): Promise<boolean> {
  const st = ensureState(root, shellGroup);
  bindSelection();

  const wantId = String(opts.id ?? getSelectedTruckId() ?? DEFAULT_TRUCK_ID).trim().toLowerCase() || DEFAULT_TRUCK_ID;

  if (st.attemptId === wantId) return st.attemptOk;              // same request already settled
  if (st.pending && st.pending.id === wantId) return st.pending.promise;

  const promise = runApply(st, wantId, opts).finally(() => {
    if (st.pending && st.pending.promise === promise) st.pending = null;
  });
  st.pending = { id: wantId, promise };
  return promise;
}

/**
 * Called by truck.ts right after the truck is built: mounts the selected truck's converted body
 * (or leaves the procedural shell) and watches the selection so a garage pick swaps the body
 * without a page reload.
 */
export async function tryHeroBody(
  root: THREE.Group, shellGroup: THREE.Group, opts: HeroOpts = {},
): Promise<boolean> {
  ensureState(root, shellGroup);
  bindSelection();
  return applySelectedTruck(root, shellGroup, opts);
}

/**
 * Put ONE truck id on ONE truck root — the multiplayer ghost (src/netplay.ts).
 *
 * The other device picks its own truck, so the ghost truck has to wear THAT body and livery, not
 * the one the local garage picked. This re-points the hero-body singleton at `root` (the module
 * keeps one state, src/heroModel.ts) and then runs the normal pick path: same body family -> a
 * livery swap on the mounted body, different family -> that family's shared GLB cloned from its
 * cached prototype, painted with this truck's skin. Nothing here loads per pose packet; the
 * caller (racing.ts applyGhostBody) calls it ONCE per truck change.
 *
 * Callers MUST hand the singleton back to the player's truck afterwards.
 */
export async function applyTruckBodyTo(
  root: THREE.Group, shellGroup: THREE.Group, id: string, opts: HeroOpts = {},
): Promise<boolean> {
  ensureState(root, shellGroup);
  bindSelection();
  return applySelectedTruck(root, shellGroup, { ...opts, id });
}

/** One process-wide listener: a garage pick re-applies onto the truck being driven. */
function bindSelection(): void {
  if (listenerBound) return;
  listenerBound = true;
  onTruckChange(() => {
    const st = state;
    if (!st) return;
    void applySelectedTruck(st.root, st.shellGroup);
  });
}

// ------------------------------------------------------------------ test handle ----

/**
 * WHAT IS ON THE TRUCK RIGHT NOW — the readback the headless checks assert on instead of
 * guessing from a screenshot: which truck id the mounted GLB belongs to, the body family, the
 * holder/geometry name, the livery URLs that were painted on and which material slot carries
 * which map.
 *
 * The selection side of it (the career override) lives in src/trucks.ts; this is only the
 * rendered result.  Nothing here runs per frame — it walks the mounted body when called.
 */
export interface HeroBodyState {
  /** True when a GLB body is parented under the truck root (the procedural shell is hidden). */
  mounted: boolean;
  /** Truck id whose body is on the truck right now (null = the procedural shell is the truck).
   *  This is the APPLIED id: within one body family a pick is a livery swap on the mounted GLB
   *  (src/heroModel.ts runApply), so the geometry outlives the id and `builtFor` differs. */
  id: string | null;
  /** Which truck the mounted geometry was BUILT for (`truckBody:<id>` holder) — it stays put
   *  across a same-family livery swap, so this is not the same thing as `id`. */
  builtFor: string | null;
  /** Body family of the mounted GLB (`ford`, `willys`, …). */
  family: string | null;
  /** Holder name written by trucks.ts normaliseBody: `truckBody:<id>`. */
  holder: string;
  /** Body GLB URL the holder was built from (stamped with the content hash). */
  bodyUrl: string;
  /** Livery URLs painted onto it (`applyTruckSkin` → holder.userData.mjSkin). */
  skin: string[];
  /** Material slot → the map it carries (`livery: true` = a livery JPEG, not a baked map). */
  materials: Array<{ name: string; map: string | null; livery: boolean }>;
  meshes: number;
  tris: number;
  /** Last settled request, and whether it mounted. */
  attemptId: string | null;
  attemptOk: boolean;
  /** A load in flight for this id (null = none). */
  pending: string | null;
  /** Where the position of the body sits (rocker height) — the mount offset in metres. */
  y: number;
}

export function heroBodyState(): HeroBodyState | null {
  const st = state;
  if (!st) return null;
  const body = st.body ?? findBody(st.root);
  const ud: any = (body as any)?.userData ?? {};
  const skin: string[] = Array.isArray(ud?.mjSkin) ? ud.mjSkin.map((u: unknown) => String(u)) : [];
  const materials: Array<{ name: string; map: string | null; livery: boolean }> = [];
  const seen = new Set<string>();
  let meshes = 0;
  let tris = 0;
  body?.traverse((o: any) => {
    if (!o.isMesh) return;
    meshes++;
    const g: any = o.geometry;
    const count = g?.index ? g.index.count : (g?.attributes?.position?.count ?? 0);
    tris += Math.floor(count / 3);
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      const name = String(m.name ?? '');
      if (seen.has(name)) continue;
      seen.add(name);
      const map = m.map ? String(m.map.name || '(unnamed map)') : null;
      materials.push({ name, map, livery: !!map && skin.includes(map) });
    }
  });
  return {
    mounted: !!body,
    id: body ? (st.appliedId ?? (String(ud?.truckId ?? '') || null)) : null,
    builtFor: body ? (String(ud?.truckId ?? '') || null) : null,
    family: body ? (st.appliedFamily ?? (String(ud?.family ?? '') || null)) : null,
    holder: String(body?.name ?? ''),
    bodyUrl: String(ud?.bodyUrl ?? ''),
    skin,
    materials,
    meshes,
    tris,
    attemptId: st.attemptId,
    attemptOk: st.attemptOk,
    pending: st.pending?.id ?? null,
    y: body ? Number(body.position.y) : 0,
  };
}

if (typeof window !== 'undefined') {
  (window as any).__HERO = {
    /** What body/livery is on the player truck right now. */
    state: () => heroBodyState(),
  };
}
