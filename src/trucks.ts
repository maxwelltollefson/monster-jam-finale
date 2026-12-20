import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * Truck catalog + hero-body loading.
 *
 * The truck bodies are Beam-Monsters shells converted to GLB by the asset pipeline:
 *   public/assets/models/trucks/<id>/body.glb
 *   public/assets/models/trucks/trucks.json   (catalog: [{ id, name, driver, body, skin, lengthM, tris, bytes }])
 *
 * CACHE BUSTING.  A body lives at a fixed path, so re-exporting it changes the bytes but not the
 * URL — and the service worker happily served the copy an installed PWA had cached on its first
 * visit (correct livery, wrong body, for ever).  `python tools/convert_trucks.py --catalog`
 * therefore writes every catalog `body` as `.../body.glb?v=<sha1 of the file>`, and public/sw.js
 * only serves a URL cache-first when it carries that `v=` stamp; anything else is network-first
 * with a cache fallback.  FALLBACK_TRUCKS below deliberately carries NO stamp: it is the path
 * used when the catalog itself could not be fetched, so its URLs must stay network-first rather
 * than risk pinning a stale hash.
 *
 * Everything in here degrades to a no-op when those files are absent: the catalog falls back to
 * FALLBACK_TRUCKS and loadTruckBody() returns null, so the procedural shell stays on the truck.
 */

/** Bumper-to-tailgate length (m) every hero body is normalised to — 17 ft Monster Jam shell. */
export const BODY_LENGTH_M = 5.18;

const CATALOG_URL = './assets/models/trucks/trucks.json';
const STORAGE_KEY = 'mj-truck';

export interface TruckDef {
  id: string;
  name: string;
  driver: string;
  /** Path relative to the site root, e.g. `assets/models/trucks/sonuvadigger/body.glb?v=1b39c9fac6`. */
  body: string;
  skin?: string;
  /** Every livery atlas baked into the GLB (custom bodies paint more than one). */
  skins?: string[];
  /** Content hash of body.glb, written by tools/convert_trucks.py --catalog. */
  hash?: string;
  lengthM?: number;
  tris?: number;
  bytes?: number;
}

export const DEFAULT_TRUCK_ID = 'sonuvadigger';

/** Menu content before (or without) the generated catalog. Mirrors trucks.json (tools/convert_trucks.py). */
export const FALLBACK_TRUCKS: TruckDef[] = [
  {
    id: 'sonuvadigger',
    name: 'Son-uva Digger',
    driver: 'Ryan Anderson',
    body: 'assets/models/trucks/sonuvadigger/body.glb',
    skin: 'BM_Skin_SonUvaDigger2024_b.color.dds',
    lengthM: 5.18,
  },
  {
    id: 'gravedigger',
    name: 'Grave Digger',
    driver: 'Dennis Anderson',
    body: 'assets/models/trucks/gravedigger/body.glb',
    skin: 'BM_Skin_GraveDigger36_DAnderson2021_b.color.dds',
    lengthM: 5.18,
  },
  {
    id: 'gravediggerlegend',
    name: 'Grave Digger the Legend',
    driver: 'Adam Anderson',
    body: 'assets/models/trucks/gravediggerlegend/body.glb',
    skin: 'BM_skin_GraveDiggerTheLegend2011_b.color.dds',
    lengthM: 5.18,
  },
  {
    id: 'megalodon',
    name: 'Megalodon',
    driver: 'Multiple drivers',
    body: 'assets/models/trucks/megalodon/body.glb',
    skin: 'BM_Skin_2017CustomShark_Megalodon.color.dds',
    lengthM: 5.18,
  },
  {
    id: 'dragon',
    name: 'Dragon',
    driver: 'Coty Saucier',
    body: 'assets/models/trucks/dragon/body.glb',
    skin: 'BM_Skin_Dragon.color.dds',
    lengthM: 5.18,
  },
  {
    id: 'zombie',
    name: 'Zombie',
    driver: 'Bari Musawwir',
    body: 'assets/models/trucks/zombie/body.glb',
    skin: 'BM_Skin_Zombie_b.color.dds',
    lengthM: 5.18,
  },
  {
    // FELD's custom dog body: the livery paints two atlases, the body and its tail.
    id: 'scoobydoo',
    name: 'Scooby-Doo!',
    driver: 'Multiple drivers',
    body: 'assets/models/trucks/scoobydoo/body.glb',
    skin: 'BM_Skin_ScoobyDoo_b.color.dds',
    skins: ['BM_Skin_ScoobyDoo_b.color.dds', 'BM_Skin_ScoobyDoo_Tail_b.color.dds'],
    lengthM: 5.18,
  },
];

// ------------------------------------------------------------------ helpers ----

/** Resolve a catalog path to a URL that works from the page (dev server or a sub-path deploy). */
function assetUrl(p: string): string {
  const s = String(p ?? '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('//') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) {
    return s;
  }
  return './' + s;
}

/**
 * URL of the truck's body GLB, stamped with a content hash whenever one is known.
 *
 * A stamped URL is immutable — the service worker answers it from the cache without asking, so a
 * truck loads instantly on the second visit and a re-exported body (new hash, new URL) can never
 * be confused with the cached one.  The catalog already stamps its own rows; a def that arrived
 * without a stamp (the built-in fallback list, or a hand-written catalog row) gets the hash from
 * `def.hash`, or failing that nothing at all — an unstamped URL is network-first in the worker,
 * which is slower but never stale.
 */
function bodyUrl(def: TruckDef): string {
  const url = assetUrl(def?.body ?? '');
  if (!url) return '';
  if (/[?&]v=/.test(url)) return url;
  const v = String(def.hash ?? '').trim();
  if (!v) return url;
  return url + (url.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(v);
}

/** Ids are compared slug-style: lowercase, no whitespace or punctuation. */
function slug(v: unknown): string {
  return String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '');
}

/** Validate one catalog row; returns null for anything unusable. */
function toDef(raw: any): TruckDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = slug(raw.id ?? raw.truckId ?? raw.slug);
  if (!id) return null;

  let body = String(raw.body ?? raw.glb ?? raw.model ?? '').trim();
  // a row that names the truck but omits `body` still resolves via the directory convention
  if (!body && (raw.name || raw.driver)) body = `assets/models/trucks/${id}/body.glb`;
  if (!body) return null;

  const def: TruckDef = {
    id,
    name: String(raw.name ?? raw.title ?? id).trim() || id,
    driver: String(raw.driver ?? '').trim(),
    body,
  };
  if (typeof raw.skin === 'string' && raw.skin.trim()) def.skin = raw.skin.trim();
  else if (Array.isArray(raw.skin)) {
    const list = raw.skin.map((s: unknown) => String(s ?? '').trim()).filter(Boolean);
    if (list.length) { def.skin = list[0]; def.skins = list; }
  }
  if (Array.isArray(raw.skins)) {
    const list = raw.skins.map((s: unknown) => String(s ?? '').trim()).filter(Boolean);
    if (list.length) { def.skins = list; if (!def.skin) def.skin = list[0]; }
  }
  const hash = raw.hash ?? raw.v ?? raw.rev;
  if (typeof hash === 'string' && hash.trim()) def.hash = hash.trim();
  const len = Number(raw.lengthM ?? raw.length);
  if (Number.isFinite(len) && len > 0) def.lengthM = len;
  const tris = Number(raw.tris);
  if (Number.isFinite(tris) && tris > 0) def.tris = tris;
  const bytes = Number(raw.bytes);
  if (Number.isFinite(bytes) && bytes > 0) def.bytes = bytes;
  return def;
}

/** Catalog entries first (their order), then any built-in truck the catalog does not cover. */
function mergeWithFallback(catalog: TruckDef[]): TruckDef[] {
  const out: TruckDef[] = [];
  const seen = new Set<string>();
  for (const d of catalog) {
    if (!d || seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  for (const d of FALLBACK_TRUCKS) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push({ ...d });
  }
  return out;
}

// ------------------------------------------------------------------ catalog ----

let catalogPromise: Promise<TruckDef[]> | null = null;

async function fetchCatalog(): Promise<TruckDef[]> {
  let rows: TruckDef[] = [];
  try {
    const res = await fetch(CATALOG_URL, { cache: 'no-cache' });
    // a dev server SPA fallback answers 200 + index.html for a missing catalog: parse, don't trust res.ok
    const text = await res.text();
    const json: any = JSON.parse(text);
    const raw: any[] = Array.isArray(json) ? json
      : Array.isArray(json?.trucks) ? json.trucks
        : Array.isArray(json?.items) ? json.items
          : Array.isArray(json?.bodies) ? json.bodies
            : [];
    for (const r of raw) {
      const d = toDef(r);
      if (d) rows.push(d);
    }
  } catch (e) {
    console.info('[trucks] catalog not available yet — using the built-in list', e);
  }
  const merged = mergeWithFallback(rows);
  if (rows.length) console.info(`[trucks] catalog loaded: ${rows.length} generated, ${merged.length} in menu`);
  return merged;
}

/**
 * Fetch + validate `./assets/models/trucks/trucks.json` and merge it over FALLBACK_TRUCKS.
 * Never rejects and never returns an empty list; the result is cached for the page session
 * (callers get a private copy they may sort/mutate).
 */
export async function loadTruckCatalog(): Promise<TruckDef[]> {
  if (!catalogPromise) {
    catalogPromise = fetchCatalog().catch((e) => {
      console.info('[trucks] catalog failed — using the built-in list', e);
      return mergeWithFallback([]);
    });
  }
  const list = await catalogPromise;
  return list.slice();
}

// ---------------------------------------------------------------- selection ----

let cachedSelected: string | null = null;
const listeners: Array<(id: string) => void> = [];

/** Selected truck id: localStorage `mj-truck`, else DEFAULT_TRUCK_ID. */
export function getSelectedTruckId(): string {
  if (cachedSelected) return cachedSelected;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const id = slug(raw);
    if (id) {
      cachedSelected = id;
      return id;
    }
  } catch { /* storage blocked (private mode / sandboxed iframe): session default */ }
  return DEFAULT_TRUCK_ID;
}

/** Persist the selection and notify listeners. No-op notify when the id did not change. */
export function setSelectedTruckId(id: string): void {
  const next = slug(id) || DEFAULT_TRUCK_ID;
  const prev = getSelectedTruckId();
  cachedSelected = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch { /* ignore */ }
  if (next === prev) return;
  for (const cb of listeners.slice()) {
    try { cb(next); } catch (e) { console.warn('[trucks] selection listener threw', e); }
  }
}

/** Subscribe to selection changes (the truck id is passed). */
export function onTruckChange(cb: (id: string) => void): void {
  if (typeof cb !== 'function') return;
  if (!listeners.includes(cb)) listeners.push(cb);
}

// --------------------------------------------------------------- body models ----

/** Texture slots the normaliser touches (anisotropy 8 on every map the GLB ships). */
const TEX_SLOTS = [
  'map', 'alphaMap', 'aoMap', 'bumpMap', 'displacementMap', 'emissiveMap', 'envMap',
  'lightMap', 'metalnessMap', 'normalMap', 'roughnessMap', 'specularMap', 'specularIntensityMap',
  'specularColorMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap',
  'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap',
  'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
];

export interface TruckBodyOpts {
  /** Bumper-to-tailgate length in metres (default BODY_LENGTH_M = 5.18). */
  targetLength?: number;
  /** Extra yaw (rad) if a source model faces backwards. */
  yaw?: number;
  /** Anisotropy applied to every texture (default 8). */
  anisotropy?: number;
}

/** Shadows on, two-sided, crisp textures. */
function dressMaterials(root: THREE.Object3D, anisotropy: number): void {
  root.traverse((o: any) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = true;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      // A two-sided shell (outer skin + inner liner coincident in the source) must stay single-sided per
      // face or the two surfaces z-fight in the same pixels — the converter tags each material slot.
      const shell = m.userData && m.userData.mjTwoSidedShell;
      if ('side' in m) m.side = shell ? THREE.FrontSide : THREE.DoubleSide;
      for (const k of TEX_SLOTS) {
        const t = m[k];
        if (t && t.isTexture) t.anisotropy = anisotropy;
      }
      m.needsUpdate = true;
    }
  });
}

/**
 * Longest horizontal axis → +Z (body space: +Z is forward), length → 5.18 m,
 * centred on X/Z, bottom face on y = 0. Returns a holder at identity transform.
 */
function normaliseBody(model: THREE.Object3D, def: TruckDef, opts: TruckBodyOpts): THREE.Object3D | null {
  const target = Math.max(0.5, Number(opts.targetLength) > 0 ? Number(opts.targetLength) : BODY_LENGTH_M);

  let meshes = 0;
  model.traverse((o: any) => { if (o.isMesh) meshes++; });
  if (!meshes) return null;                       // empty GLB: never hide the procedural shell for it

  model.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(model);
  if (box.isEmpty()) return null;
  let size = box.getSize(new THREE.Vector3());

  // some exports arrive standing on the nose (length on +Y): lay them down first
  if (size.y > size.x * 1.35 && size.y > size.z * 1.35 && size.y > 2.0) {
    model.rotation.x -= Math.PI / 2;
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
  }

  // put the long horizontal axis on +Z
  if (size.x > size.z) {
    model.rotation.y += Math.PI / 2;
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
  }
  if (opts.yaw) {
    model.rotation.y += opts.yaw;
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model);
    size = box.getSize(new THREE.Vector3());
  }

  const span = size.z;
  if (!Number.isFinite(span) || span < 1e-4) return null;
  const scale = target / span;
  if (!Number.isFinite(scale) || scale <= 0) return null;

  // rotate/scale live on the model, so the sort-out offset is applied in parent space and scaled with it
  const centre = box.getCenter(new THREE.Vector3());
  model.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
  model.scale.multiplyScalar(scale);
  model.position.multiplyScalar(scale);
  model.updateMatrixWorld(true);

  const holder = new THREE.Group();
  holder.name = `truckBody:${def?.id ?? ''}`;
  holder.userData = { truckId: def?.id ?? '', lengthM: target, sourceLengthM: span, sourceScale: scale };
  holder.add(model);
  dressMaterials(holder, Number(opts.anisotropy) > 0 ? Number(opts.anisotropy) : 8);
  return holder;
}

/**
 * Load one truck body GLB and normalise it to hero-body space.
 * Returns null on any failure (missing file, bad GLB, empty scene) so callers keep the procedural shell.
 */
export async function loadTruckBody(def: TruckDef, opts: TruckBodyOpts = {}): Promise<THREE.Object3D | null> {
  const url = bodyUrl(def);
  if (!url) return null;

  let model: THREE.Object3D | null = null;
  try {
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync(url);
    model = gltf.scene ?? gltf.scenes?.[0] ?? null;
  } catch (e) {
    console.info(`[trucks] no body model for ${def?.id ?? '?'} (${url}) — keeping the procedural shell`);
    return null;
  }
  if (!model) return null;

  try {
    const holder = normaliseBody(model, def, opts);
    if (!holder) {
      console.info(`[trucks] body for ${def?.id ?? '?'} has no usable geometry — keeping the procedural shell`);
      disposeTruckBody(model);
    }
    return holder;
  } catch (e) {
    console.warn(`[trucks] could not normalise ${url}`, e);
    disposeTruckBody(model);
    return null;
  }
}

/** Free geometries, materials and textures of a body returned by loadTruckBody(). */
export function disposeTruckBody(obj: THREE.Object3D | null | undefined): void {
  if (!obj) return;
  obj.traverse((o: any) => {
    if (o.isMesh) {
      try { o.geometry?.dispose?.(); } catch { /* ignore */ }
      const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        for (const k of TEX_SLOTS) {
          const t = m[k];
          if (t && t.isTexture) { try { t.dispose(); } catch { /* ignore */ } }
        }
        try { m.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (o.isSkinnedMesh && o.skeleton) { try { o.skeleton.dispose?.(); } catch { /* ignore */ } }
  });
  try { obj.removeFromParent(); } catch { /* ignore */ }
}
