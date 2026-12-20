/**
 * Garage — truck selection overlay with a live 3D turntable preview.
 *
 * Owns nothing but `#garage` (index.html) and its own dedicated WebGLRenderer on
 * `#garagePreview`, so the main game renderer / scene / window.__MJ are untouched.
 *
 * The sibling `src/trucks.ts` catalog is optional: it is pulled in lazily (and
 * defensively) so this module builds and runs — on a built-in 3-truck list and
 * `public/assets/models/trucks/<id>/body.glb` — whether or not it exists yet.
 *
 * Public API:
 *   openGarage(opts?: { onClose?: (id: string) => void }): Promise<void>
 *   closeGarage(): void
 *   window.__GARAGE = { open, close, state, select, lock }   (test handle)
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Structurally compatible with TruckDef from the sibling `src/trucks.ts`. */
export interface GarageTruckDef {
  id: string;
  name: string;
  driver: string;
  body: string;
  /** May already carry the catalog's `?v=<hash>` cache-bust stamp. */
  skin?: string;
  /** Content hash of body.glb (catalog `hash`), used to stamp a URL the catalog left bare. */
  hash?: string;
  lengthM?: number;
}

export interface OpenGarageOpts {
  /** Fired on every close (BACK or LOCK IN) with the truck the game should use. */
  onClose?: (id: string) => void;
}

interface TrucksModule {
  loadTruckCatalog?: () => Promise<GarageTruckDef[]> | GarageTruckDef[];
  getSelectedTruckId?: () => string | null | undefined;
  setSelectedTruckId?: (id: string) => void;
  onTruckChange?: (cb: (t: unknown) => void) => void;
  loadTruckBody?: (def: GarageTruckDef) => unknown;
}

type ModelSource = 'module' | 'glb' | 'placeholder';

interface ModelInstance {
  /** Holder that is parented to the turntable (model bottom at holder y = 0). */
  root: THREE.Object3D;
  dispose: () => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LS_KEY = 'mj-truck-id';
const DEFAULT_LENGTH_M = 5.18;
/** Deck height of the turntable platform: everything on it stands on y = DECK_Y. */
const DECK_Y = 0.18;
const PLATFORM_RADIUS = 3.05;
/** Yaw the turntable starts at so every truck enters on its hero 3/4 angle. */
const HERO_YAW = -0.62;
const TURNTABLE_RAD_PER_SEC = 0.42;
const MAX_MODEL_WAIT_MS = 6000;

// ---- preview wheels ---------------------------------------------------------
// The turntable shows the converted body, which is a shell with nothing under it. These four
// numbers are the real truck's geometry (mirrored from TRUCK in src/truck.ts — this module stays
// standalone on purpose, it must not drag the sim into its own renderer): track 2.7178 m,
// wheelbase 3.048 m, 66 in tire with its centre 0.8382 m off the ground, and the body's rocker
// lifted the same 1.80 m the game mounts it at. In holder space +Z is forward and y = 0 is the
// deck, so the tire that touches the deck is the tire the sim would roll on.
const PREVIEW_WHEEL = {
  halfTrack: 2.7178 / 2,   // 1.3589 m — wheel centres at x = ±1.3589
  halfBase: 3.048 / 2,     // 1.524 m  — wheel centres at z = ±1.524
  radius: 0.8382,          // wheel centre height above the deck
  width: 1.0922,
  rocker: 1.80,            // body bottom above the ground at ride height
};
/** The converted wheel: tire first (required), then the rim and the planetary hub. */
const PREVIEW_WHEEL_URLS = [
  './assets/models/tires/firestone.glb',
  './assets/models/tires/beadlock.glb',
  './assets/models/tires/hub.glb',
];

// Mirrors public/assets/models/trucks/trucks.json (tools/convert_trucks.py), used only when
// src/trucks.ts and the catalog are both unavailable. The F-150 that used to sit here had no
// livery in the pack and read as a bare shell, so Scooby-Doo! took its slot.
const FALLBACK_TRUCKS: GarageTruckDef[] = [
  {
    id: 'sonuvadigger', name: 'Son-uva Digger', driver: 'Ryan Anderson',
    body: 'assets/models/trucks/sonuvadigger/body.glb', skin: 'sonuvadigger', lengthM: 5.18,
  },
  {
    id: 'gravedigger', name: 'Grave Digger', driver: 'Dennis Anderson',
    body: 'assets/models/trucks/gravedigger/body.glb', skin: 'gravedigger', lengthM: 5.18,
  },
  {
    id: 'megalodon', name: 'Megalodon', driver: 'Multiple drivers',
    body: 'assets/models/trucks/megalodon/body.glb', skin: 'megalodon', lengthM: 5.18,
  },
  {
    id: 'scoobydoo', name: 'Scooby-Doo!', driver: 'Multiple drivers',
    body: 'assets/models/trucks/scoobydoo/body.glb', skin: 'scoobydoo', lengthM: 5.18,
  },
];

const STAT_LABELS = ['POWER', 'GRIP', 'AIR', 'SPEED'];

const TEXTURE_KEYS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap',
  'bumpMap', 'displacementMap', 'lightMap', 'specularMap', 'clearcoatMap', 'clearcoatNormalMap',
  'clearcoatRoughnessMap', 'sheenColorMap', 'transmissionMap', 'envMap',
];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const byId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

const delay = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

/** Escape text that comes from a catalog file before it goes into innerHTML. */
function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readStoredId(): string {
  try { return localStorage.getItem(LS_KEY) || ''; } catch { return ''; }
}

function writeStoredId(id: string): void {
  try { localStorage.setItem(LS_KEY, id); } catch { /* private mode — selection still lives in memory */ }
}

function hash32(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic PRNG so a truck's stat bars never change between sessions. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two accent hues derived from the truck id — used by the card strip and the placeholder. */
function accentHues(id: string): { h1: number; h2: number } {
  const h = hash32(id || 'truck');
  const h1 = h % 360;
  const h2 = (h1 + 28 + ((h >>> 9) % 54)) % 360;
  return { h1, h2 };
}

const cssHsl = (h: number, s: number, l: number) => `hsl(${h.toFixed(0)}, ${s}%, ${l}%)`;
const threeHsl = (h: number, s: number, l: number) => new THREE.Color().setHSL(h / 360, s, l);

function sanitizeDef(raw: any): GarageTruckDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.truckId ?? raw.slug ?? '').trim();
  if (!id) return null;
  const name = String(raw.name ?? raw.title ?? raw.label ?? id).trim();
  const driver = String(raw.driver ?? raw.driverName ?? '').trim();
  const body = String(raw.body ?? raw.bodyStyle ?? '').trim();
  const lenRaw = Number(raw.lengthM ?? raw.length ?? DEFAULT_LENGTH_M);
  return {
    id,
    name: name || id,
    driver,
    body,
    skin: raw.skin != null ? String(raw.skin) : undefined,
    hash: raw.hash != null ? String(raw.hash) : undefined,
    lengthM: Number.isFinite(lenRaw) && lenRaw > 0 ? lenRaw : DEFAULT_LENGTH_M,
  };
}

/** POWER / GRIP / AIR / SPEED bars: stable per truck, nudged by its real wheelbase. */
function statsFor(def: GarageTruckDef): { label: string; v: number }[] {
  const rnd = mulberry32(hash32(`${def.id}|${def.body || ''}`));
  const len = Number.isFinite(def.lengthM) && def.lengthM ? (def.lengthM as number) : DEFAULT_LENGTH_M;
  const lenBias = clamp((len - DEFAULT_LENGTH_M) / 0.8, -1, 1) * 0.05; // long trucks carry speed, short ones turn
  const vals = [
    0.62 + rnd() * 0.36 - lenBias,
    0.56 + rnd() * 0.4 + lenBias * 0.7,
    0.58 + rnd() * 0.4,
    0.6 + rnd() * 0.38 + lenBias,
  ];
  return STAT_LABELS.map((label, i) => ({ label, v: clamp(vals[i], 0.34, 0.99) }));
}

// ---------------------------------------------------------------------------
// Optional sibling modules (never fatal when missing)
// ---------------------------------------------------------------------------

let trucksModule: TrucksModule | null = null;
let trucksProbed = false;
let trucksProbedAt = 0;

/**
 * Pull in `src/trucks.ts` if it exists. `import.meta.glob` keeps the reference
 * optional: tsc stays clean and a missing file just yields an empty map.
 */
async function loadTrucksModule(force = false): Promise<TrucksModule | null> {
  if (trucksModule || trucksProbed) {
    if (!force) return trucksModule;
    if (trucksProbedAt && Date.now() - trucksProbedAt < 10000) return trucksModule;
  }
  trucksProbed = true;
  trucksProbedAt = Date.now();

  const map = import.meta.glob('./trucks.ts') as Record<string, () => Promise<any>>;
  const key = Object.keys(map)[0];
  if (key) {
    try {
      const mod = (await map[key]()) as TrucksModule;
      if (mod && typeof mod.loadTruckCatalog === 'function') { trucksModule = mod; return trucksModule; }
    } catch (e) {
      console.warn('[garage] src/trucks.ts failed to load — using the built-in list', e);
    }
  }
  // Dev escape hatch: the glob map is captured when this file is transformed, so a
  // trucks.ts that appeared later is picked up through the dev server instead.
  try {
    const spec: string = '/src/trucks.ts'; // kept in a variable: tsc must not resolve it
    const mod = (await import(/* @vite-ignore */ spec)) as TrucksModule;
    if (mod && typeof mod.loadTruckCatalog === 'function') trucksModule = mod;
  } catch { /* not there yet */ }
  return trucksModule;
}

/** Lazy tuning panel (src/tuningUi.ts), optional like the catalog. */
async function openTuningPanelIfAvailable(): Promise<boolean> {
  const call = (mod: any): boolean => {
    if (mod && typeof mod.openTuningPanel === 'function') { mod.openTuningPanel(); return true; }
    if (mod && mod.default && typeof mod.default.openTuningPanel === 'function') {
      mod.default.openTuningPanel();
      return true;
    }
    return false;
  };
  const map = import.meta.glob('./tuningUi.ts') as Record<string, () => Promise<any>>;
  const key = Object.keys(map)[0];
  if (key) {
    try { if (call(await map[key]())) return true; } catch (e) { console.warn('[garage] tuning panel failed to load', e); }
  }
  try {
    const spec: string = '/src/tuningUi.ts'; // same reason as above
    return call(await import(/* @vite-ignore */ spec));
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Three.js helpers (all of them are private to the garage's own scene)
// ---------------------------------------------------------------------------

function toObject3D(v: any): THREE.Object3D | null {
  if (!v) return null;
  if (v.isObject3D) return v;
  if (v.scene && v.scene.isObject3D) return v.scene;
  if (v.object && v.object.isObject3D) return v.object;
  if (v.root && v.root.isObject3D) return v.root;
  return null;
}

/**
 * Clone a model that belongs to someone else (the sibling catalog may cache and
 * hand out live instances): geometry/textures stay shared, materials are cloned
 * so the studio rig can tune them — and dispose them — without touching the game.
 */
function cloneForGarage(obj: THREE.Object3D): THREE.Object3D {
  let copy: THREE.Object3D;
  try { copy = obj.clone(true); } catch { return obj; }
  copy.traverse((o: any) => {
    if (!o.isMesh || !o.material) return;
    const cloneMat = (m: any) => {
      try { return m && typeof m.clone === 'function' ? m.clone() : m; } catch { return m; }
    };
    if (Array.isArray(o.material)) o.material = o.material.map(cloneMat);
    else o.material = cloneMat(o.material);
  });
  return copy;
}

function disposeObject(obj: THREE.Object3D, opts: { geometry: boolean; material: boolean; textures: boolean }): void {
  obj.traverse((o: any) => {
    if (opts.geometry && o.geometry && typeof o.geometry.dispose === 'function') {
      try { o.geometry.dispose(); } catch { /* already gone */ }
    }
    if (!opts.material || !o.material) return;
    const mats: any[] = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      if (opts.textures) {
        for (const k of TEXTURE_KEYS) {
          const t = m[k];
          if (t && typeof t.dispose === 'function') { try { t.dispose(); } catch { /* ignore */ } }
        }
      }
      if (typeof m.dispose === 'function') { try { m.dispose(); } catch { /* ignore */ } }
    }
  });
}

/** Probe + parse a GLB, so a missing file is one quiet failure instead of a parse error. */
async function loadGLB(url: string): Promise<THREE.Object3D> {
  let head: Response;
  try { head = await fetch(url, { method: 'HEAD', cache: 'no-store' }); } catch { throw new Error(`fetch failed: ${url}`); }
  if (!head.ok) throw new Error(`HTTP ${head.status}: ${url}`);
  const ct = (head.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('text/plain')) throw new Error(`not a model: ${url}`);
  const gltf = await new GLTFLoader().loadAsync(url);
  const root = (gltf as any).scene || (gltf as any).scenes?.[0];
  if (!root) throw new Error(`empty gltf: ${url}`);
  return root as THREE.Object3D;
}

// ---- preview wheels ---------------------------------------------------------
// The turntable shows the converted body, which is a shell with nothing under it: these add the
// four converted wheels at the truck's real track, wheelbase and ride height so the preview
// reads as a complete monster truck instead of a floating panel van.

let wheelProtoPromise: Promise<THREE.Object3D | null> | null = null;

/** The converted wheel, built once per page and cloned per corner. Null = the tire GLB is missing. */
function loadPreviewWheel(): Promise<THREE.Object3D | null> {
  if (!wheelProtoPromise) {
    wheelProtoPromise = (async () => {
      const proto = new THREE.Group();
      proto.name = 'garageWheelProto';
      let tire = false;
      for (const url of PREVIEW_WHEEL_URLS) {
        try {
          const part = await loadGLB(url);
          part.traverse((o: any) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = false; } });
          proto.add(part);
          if (/firestone/i.test(url)) tire = true;
        } catch { /* an optional dress part — the wheel is still a wheel without it */ }
      }
      return tire ? proto : null;
    })();
  }
  return wheelProtoPromise;
}

let fallbackWheelGeo: THREE.BufferGeometry | null = null;
let fallbackWheelMat: THREE.MeshStandardMaterial | null = null;

/** Fallback corner: one dark cylinder of the same size, axle on X like the GLB wheel. */
function makeFallbackWheel(): THREE.Object3D {
  if (!fallbackWheelGeo) {
    fallbackWheelGeo = new THREE.CylinderGeometry(
      PREVIEW_WHEEL.radius, PREVIEW_WHEEL.radius, PREVIEW_WHEEL.width, 28, 1,
    );
    fallbackWheelGeo.rotateZ(Math.PI / 2);   // cylinder Y axis -> X: the wheel space the GLB uses
    fallbackWheelMat = new THREE.MeshStandardMaterial({ color: 0x0b0c0f, metalness: 0.05, roughness: 0.92 });
  }
  const tire = new THREE.Mesh(fallbackWheelGeo, fallbackWheelMat as THREE.Material);
  tire.castShadow = true;
  return tire;
}

/**
 * Give a mounted body its wheels: four corners at x = ±1.3589, z = ±1.524, centres 0.8382 m above
 * the deck (so the tires stand on it), and the body lifted by the 1.80 m the game mounts its rocker
 * at. Shared geometry/materials, so this costs four object nodes, not four models.
 */
async function attachPreviewWheels(holder: THREE.Object3D): Promise<void> {
  if (holder.getObjectByName('garageWheels')) return;

  let proto: THREE.Object3D | null = null;
  try { proto = await loadPreviewWheel(); } catch { proto = null; }

  const wheels = new THREE.Group();
  wheels.name = 'garageWheels';
  const corners: [number, number][] = [[1, 1], [-1, 1], [1, -1], [-1, -1]];   // x, z signs
  for (const [sx, sz] of corners) {
    const wheel = proto ? proto.clone(true) : makeFallbackWheel();
    if (sx < 0) wheel.rotation.y = Math.PI;   // rim face + hub point outboard on both sides
    wheel.position.set(sx * PREVIEW_WHEEL.halfTrack, PREVIEW_WHEEL.radius, sz * PREVIEW_WHEEL.halfBase);
    wheels.add(wheel);
  }

  // Lift everything already in the holder (the body) to its in-game ride height before the
  // wheels go in, so the wheels are not lifted with it.
  for (const child of holder.children) child.position.y += PREVIEW_WHEEL.rocker;
  holder.add(wheels);
}

/** Shadow flags + studio tweaks. Only ever called on objects/materials we own. */
function prepareForStage(obj: THREE.Object3D): void {
  obj.traverse((o: any) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = false; // the deck catches the shadow; self-shadowing only adds acne
    const mats: any[] = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    let innerShell = false;
    for (const m of mats) {
      if (!m) continue;
      if (typeof m.envMapIntensity === 'number') m.envMapIntensity = 1.0;
      // Converted bodies are usually single-sided shells — but the Beam-Monsters bodies are
      // two-sided ON PURPOSE: the painted face and the fibreglass liner are one surface stored
      // twice, coincident to < 0.2 mm and facing opposite ways. Forcing DoubleSide on that pair
      // is the z-fighting the garage preview showed on every panel. The converter backface-culls
      // both slots and flags them through the material extras; honour that and only fall back to
      // DoubleSide for the parts it left alone.
      const shell = m.userData ? m.userData.mjTwoSidedShell : undefined;
      const role = typeof shell === 'string' ? shell
        : (/fib(?:er|re)glass/i.test(String(m.name ?? '')) ? 'inner' : '');
      if (m.side !== undefined) {
        m.side = role === 'outer' || role === 'inner' ? THREE.FrontSide : THREE.DoubleSide;
      }
      if (role === 'inner') {              // belt-and-braces if anything still draws both faces
        innerShell = true;
        m.polygonOffset = true;
        m.polygonOffsetFactor = 1;
        m.polygonOffsetUnits = 2;
      }
    }
    if (innerShell) o.renderOrder = Math.max(o.renderOrder ?? 0, 1);   // liner after the shell
  });
}

/**
 * Stand the model on the holder's floor, centred on the turntable axis, long axis
 * on +Z and scaled to the truck's real length. Same orientation heuristics the
 * game uses for converted bodies (src/heroModel.ts).
 */
function normalizeInto(obj: THREE.Object3D, holder: THREE.Group, def: GarageTruckDef): void {
  const len = Number.isFinite(def.lengthM) && def.lengthM && (def.lengthM as number) > 0
    ? (def.lengthM as number) : DEFAULT_LENGTH_M;
  const targetLen = clamp(len, 3.2, 9);

  obj.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(obj);
  let size = box.getSize(new THREE.Vector3());
  if (!Number.isFinite(size.x) || !Number.isFinite(size.y) || !Number.isFinite(size.z)) {
    holder.add(obj);
    return;
  }

  if (size.y > size.x * 1.35 && size.y > size.z * 1.35) {
    obj.rotation.x -= Math.PI / 2; // export arrived on its nose
    obj.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(obj);
    size = box.getSize(new THREE.Vector3());
  }
  if (size.x > size.z) {
    obj.rotation.y += Math.PI / 2; // put the long axis on +Z
    obj.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(obj);
    size = box.getSize(new THREE.Vector3());
  }

  const longAxis = size.z > 1e-3 ? size.z : Math.max(size.x, size.y, 1e-3);
  const scale = targetLen / longAxis;
  if (Number.isFinite(scale) && scale > 0 && scale < 1e6) {
    const centre = box.getCenter(new THREE.Vector3());
    obj.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
    obj.scale.multiplyScalar(scale);
    obj.position.multiplyScalar(scale);
  }
  holder.add(obj);
}

function makeModelInstance(obj: THREE.Object3D, def: GarageTruckDef, own: boolean): ModelInstance {
  const holder = new THREE.Group();
  holder.name = 'garageTruck';
  prepareForStage(obj);
  normalizeInto(obj, holder, def);
  return {
    root: holder,
    dispose: () => {
      holder.remove(obj);
      // Geometry/textures are only ours when we loaded or built them ourselves —
      // an external instance would otherwise lose its buffers out from under the game.
      disposeObject(obj, { geometry: own, material: true, textures: own });
    },
  };
}

/** Never leave the stage empty: a blocky monster truck in the truck's own accent colour. */
function makePlaceholder(def: GarageTruckDef): THREE.Object3D {
  const { h1, h2 } = accentHues(def.id);
  const g = new THREE.Group();
  g.name = 'placeholderTruck';

  const paint = new THREE.MeshStandardMaterial({ color: threeHsl(h1, 0.78, 0.46), metalness: 0.55, roughness: 0.3 });
  const stripe = new THREE.MeshStandardMaterial({ color: threeHsl(h2, 0.85, 0.52), metalness: 0.45, roughness: 0.35 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x14161c, metalness: 0.5, roughness: 0.55 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0a1220, metalness: 0.9, roughness: 0.16 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x0b0c0f, metalness: 0.05, roughness: 0.92 });
  const rim = new THREE.MeshStandardMaterial({ color: 0xb9c0cc, metalness: 0.95, roughness: 0.24 });

  const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    g.add(m);
    return m;
  };

  add(new THREE.BoxGeometry(1.7, 0.34, 4.3), dark, 0, 1.5, 0);              // chassis rails
  add(new THREE.BoxGeometry(2.15, 0.95, 3.5), paint, 0, 2.15, 0.1);         // body shell
  add(new THREE.BoxGeometry(2.2, 0.22, 3.3), stripe, 0, 2.3, 0.1);          // flank stripe
  add(new THREE.BoxGeometry(1.85, 0.75, 1.5), paint, 0, 2.9, -0.35);        // cab
  add(new THREE.BoxGeometry(2.0, 0.5, 1.2), paint, 0, 2.7, 1.2);            // bed
  add(new THREE.BoxGeometry(1.7, 0.5, 0.12), glass, 0, 2.95, 0.44);         // wind screen

  const wheels: [number, number][] = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  for (const [sx, sz] of wheels) {
    const tire = add(new THREE.CylinderGeometry(0.86, 0.86, 0.74, 26), rubber, sx * 1.2, 0.86, sz * 1.42);
    tire.rotation.z = Math.PI / 2;
    const hub = add(new THREE.CylinderGeometry(0.33, 0.33, 0.78, 18), rim, sx * 1.2, 0.86, sz * 1.42);
    hub.rotation.z = Math.PI / 2;
  }
  return g;
}

function makePlatformTexture(): THREE.Texture {
  const s = 512;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d')!;
  const r = s / 2;

  const base = g.createRadialGradient(r, r, r * 0.04, r, r, r);
  base.addColorStop(0, '#1d2130');
  base.addColorStop(0.68, '#13161f');
  base.addColorStop(0.92, '#0a0c12');
  base.addColorStop(1, '#05060a');
  g.fillStyle = base;
  g.fillRect(0, 0, s, s);

  // brushed rings
  for (let i = 1; i <= 7; i++) {
    g.beginPath();
    g.arc(r, r, r * (i / 7.9), 0, Math.PI * 2);
    g.strokeStyle = `rgba(255,255,255,${(0.06 - i * 0.005).toFixed(3)})`;
    g.lineWidth = 1.5;
    g.stroke();
  }

  // gold outer ring
  g.beginPath();
  g.arc(r, r, r * 0.945, 0, Math.PI * 2);
  g.strokeStyle = 'rgba(255,190,80,.55)';
  g.lineWidth = 5;
  g.stroke();

  // tick marks so the turntable spin reads
  g.save();
  g.translate(r, r);
  for (let i = 0; i < 48; i++) {
    g.rotate((Math.PI * 2) / 48);
    const long = i % 6 === 0;
    g.beginPath();
    g.moveTo(r * 0.79, 0);
    g.lineTo(r * (long ? 0.9 : 0.86), 0);
    g.strokeStyle = long ? 'rgba(255,205,95,.5)' : 'rgba(255,255,255,.15)';
    g.lineWidth = long ? 3 : 2;
    g.stroke();
  }
  g.restore();

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Soft black radial blob that grounds the truck on the deck. */
function makeShadowBlobTexture(): THREE.Texture {
  const s = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d')!;
  const r = s / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, 'rgba(0,0,0,0.82)');
  grad.addColorStop(0.45, 'rgba(0,0,0,0.5)');
  grad.addColorStop(0.78, 'rgba(0,0,0,0.15)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Studio floor that fades to fully transparent at its edge (the canvas is alpha). */
function makeFloorTexture(): THREE.Texture {
  const s = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d')!;
  const r = s / 2;
  const grad = g.createRadialGradient(r, r, r * 0.08, r, r, r);
  grad.addColorStop(0, 'rgba(38,45,64,0.92)');
  grad.addColorStop(0.34, 'rgba(24,29,43,0.6)');
  grad.addColorStop(0.62, 'rgba(13,16,25,0.26)');
  grad.addColorStop(1, 'rgba(6,8,12,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ---------------------------------------------------------------------------
// Model acquisition
// ---------------------------------------------------------------------------

async function acquireModel(def: GarageTruckDef): Promise<{ instance: ModelInstance; source: ModelSource }> {
  const mod = trucksModule;

  // 1) the catalog's own loader (knows about skins, cached bodies, …)
  if (mod && typeof mod.loadTruckBody === 'function') {
    try {
      const got: any = await mod.loadTruckBody(def);
      if (typeof got === 'string' && got) {
        const scene = await loadGLB(got);
        return { instance: makeModelInstance(scene, def, true), source: 'glb' };
      }
      const obj = toObject3D(got);
      if (obj) return { instance: makeModelInstance(cloneForGarage(obj), def, false), source: 'module' };
    } catch (e) {
      console.warn('[garage] loadTruckBody failed — falling back to the GLB on disk', e);
    }
  }

  // 2) the body on disk: the catalog's own path first, then the conventional location
  for (const url of bodyUrls(def)) {
    try {
      const scene = await loadGLB(url);
      return { instance: makeModelInstance(scene, def, true), source: 'glb' };
    } catch { /* try the next candidate */ }
  }

  // 3) never leave the stage empty
  return { instance: makeModelInstance(makePlaceholder(def), def, true), source: 'placeholder' };
}

/** Candidate body URLs: `def.body` when it is a model path, else `assets/models/trucks/<id>/body.glb`. */
function bodyUrls(def: GarageTruckDef): string[] {
  const urls: string[] = [];
  const stamp = (u: string): string =>
    /[?&]v=/.test(u) || !def.hash ? u : u + (u.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(def.hash);
  const raw = String(def.body ?? '').trim();
  if (raw && /\.(glb|gltf)(\?|#|$)/i.test(raw)) urls.push(stamp(asUrl(raw)));
  const id = String(def.id ?? '').trim();
  if (id) {
    const guess = stamp(`./assets/models/trucks/${id}/body.glb`);
    if (!urls.includes(guess)) urls.push(guess);
  }
  return urls;
}

/** A catalog path relative to the site root → a URL that works from the page. */
function asUrl(p: string): string {
  const s = p.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('//') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) return s;
  return './' + s;
}

// ---------------------------------------------------------------------------
// Garage
// ---------------------------------------------------------------------------

class Garage {
  // DOM
  private overlay: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private listEl: HTMLElement | null = null;
  private spinEl: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private mounted = false;
  private sizeHooked = false;

  // three (garage's own renderer — never touches window.__MJ)
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private turntable: THREE.Group | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private model: THREE.Object3D | null = null;
  private modelDispose: (() => void) | null = null;
  private modelId = '';
  private modelSource: ModelSource = 'placeholder';
  private resizeObs: ResizeObserver | null = null;

  // state
  private isOpen = false;
  private catalog: GarageTruckDef[] = [];
  private catalogSource: 'none' | 'module' | 'fallback' = 'none';
  private cards = new Map<string, HTMLElement>();
  private lockedId = '';
  private pendingId = '';
  private onCloseCb: ((id: string) => void) | null = null;
  private loadToken = 0;
  private subscribed = false;
  private toastTimer = 0;

  // loop
  private raf = 0;
  private running = false;
  private lastT = 0;
  private frames = 0;

  // ---------------------------------------------------------------- DOM wiring

  /** Idempotent: binds the overlay, the menu button and the hotkeys. */
  mount(): void {
    if (this.mounted) return;
    this.mounted = true;
    this.overlay = byId('garage');
    this.canvas = byId<HTMLCanvasElement>('garagePreview');
    this.listEl = byId('garageList');
    this.spinEl = byId('garageSpin');
    this.toastEl = byId('garageToast');

    byId('garageBtn')?.addEventListener('click', () => { void openGarage(); });
    byId('garageBack')?.addEventListener('click', () => this.back());
    byId('garageSelect')?.addEventListener('click', () => this.commit());
    byId('garageTune')?.addEventListener('click', () => { void this.openTune(); });

    // The garage is modal: swallow hotkeys on the way down so W/S/A/D/C/V/R never
    // reach the sim underneath. keyup is deliberately NOT swallowed — a key held
    // when the garage opened still gets released in inputs.ts.
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.isOpen) return;
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); this.back(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); this.step(1); return; }
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
  };

  // ---------------------------------------------------------------- catalog

  private defOf(id: string): GarageTruckDef | undefined {
    for (const t of this.catalog) if (t.id === id) return t;
    return undefined;
  }

  private async ensureCatalog(): Promise<void> {
    if (this.catalogSource === 'module' && this.catalog.length) { this.syncUi(); return; }

    const mod = await loadTrucksModule(this.catalogSource !== 'module');
    let list: GarageTruckDef[] = [];
    let source: 'module' | 'fallback' = 'fallback';

    if (mod && typeof mod.loadTruckCatalog === 'function') {
      try {
        const got: any = await mod.loadTruckCatalog();
        const raw: any[] = Array.isArray(got) ? got : Array.isArray(got?.trucks) ? got.trucks : [];
        const seen = new Set<string>();
        for (const r of raw) {
          const d = sanitizeDef(r);
          if (!d || seen.has(d.id)) continue;
          seen.add(d.id);
          list.push(d);
        }
        if (list.length) source = 'module';
      } catch (e) {
        console.warn('[garage] loadTruckCatalog failed — using the built-in list', e);
      }
    }
    if (!list.length) {
      list = FALLBACK_TRUCKS.map(sanitizeDef).filter((d): d is GarageTruckDef => !!d);
      source = 'fallback';
    }

    this.catalog = list;
    this.catalogSource = source;

    // which truck is actually in the game right now?
    let sel = '';
    if (mod && typeof mod.getSelectedTruckId === 'function') {
      try { sel = String(mod.getSelectedTruckId() ?? ''); } catch { /* ignore */ }
    }
    if (!this.defOf(sel)) sel = readStoredId();
    if (!this.defOf(sel)) sel = this.catalog[0].id;
    this.lockedId = sel;
    this.pendingId = sel;

    this.subscribeModule(mod);
    this.renderList();
    this.syncUi();
  }

  private subscribeModule(mod: TrucksModule | null): void {
    if (this.subscribed || !mod || typeof mod.onTruckChange !== 'function') return;
    this.subscribed = true;
    try {
      mod.onTruckChange((t: unknown) => {
        const id = typeof t === 'string' ? t : (t as any)?.id;
        if (!id || !this.defOf(String(id))) return;
        this.lockedId = String(id);
        this.syncUi();
      });
    } catch (e) { console.warn('[garage] onTruckChange unavailable', e); }
  }

  // ---------------------------------------------------------------- list UI

  private renderList(): void {
    const list = this.listEl;
    if (!list) return;
    list.innerHTML = '';
    this.cards.clear();

    for (const t of this.catalog) {
      const { h1, h2 } = accentHues(t.id);
      const stats = statsFor(t);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'gCard';
      card.dataset.id = t.id;
      card.style.setProperty('--c1', cssHsl(h1, 85, 58));
      card.style.setProperty('--c2', cssHsl(h2, 92, 54));
      card.setAttribute('aria-pressed', 'false');
      card.innerHTML =
        `<span class="gTag">LOCKED IN</span>` +
        `<span class="gCardTop">` +
          `<span class="gName">${esc(t.name)}</span>` +
          `<span class="gDriver">${esc(t.driver || '—')}</span>` +
        `</span>` +
        `<span class="gStats">` +
          stats.map((s) =>
            `<span class="gStat"><span class="gStatL">${esc(s.label)}</span>` +
            `<span class="gStatBar"><i data-w="${(s.v * 100).toFixed(0)}"></i></span></span>`).join('') +
        `</span>`;
      card.addEventListener('click', () => this.previewById(t.id));
      list.appendChild(card);
      this.cards.set(t.id, card);
    }

    // let the bars grow in once the cards are in the layout
    requestAnimationFrame(() => {
      list.querySelectorAll<HTMLElement>('.gStatBar > i').forEach((bar) => {
        const w = bar.dataset.w;
        if (w) bar.style.width = `${w}%`;
      });
    });
  }

  private syncUi(): void {
    for (const [id, card] of this.cards) {
      const on = id === this.pendingId;
      card.classList.toggle('on', on);
      card.classList.toggle('locked', id === this.lockedId);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const pick = this.defOf(this.pendingId);
    const locked = this.defOf(this.lockedId);
    setText('garageTruckName', pick ? pick.name : '—');
    setText('garageTruckDriver', pick ? pick.driver || '—' : '—');
    setText('garageLockedName', locked ? locked.name : '—');
    setText('garagePickName', pick ? pick.name : '—');
  }

  /** Highlight a truck (and swap the preview when the garage is showing it). */
  previewById(id: string, load = true): boolean {
    if (!this.defOf(id)) return false;
    if (this.pendingId !== id) {
      this.pendingId = id;
      this.syncUi();
      const card = this.cards.get(id);
      if (card && typeof card.scrollIntoView === 'function') {
        try { card.scrollIntoView({ block: 'nearest' }); } catch { /* older browsers */ }
      }
    }
    if (load && this.isOpen && this.renderer) void this.loadAndShow(id);
    return true;
  }

  private step(dir: number): void {
    if (!this.catalog.length) return;
    const i = this.catalog.findIndex((t) => t.id === this.pendingId);
    const n = this.catalog.length;
    const next = this.catalog[((i < 0 ? 0 : i) + dir + n) % n];
    if (next) this.previewById(next.id);
  }

  private back(): void {
    this.pendingId = this.lockedId || this.pendingId;
    this.syncUi();
    this.close();
  }

  /** Lock in: persist the previewed truck and return to the menu. */
  private commit(): void {
    const id = this.pendingId || this.lockedId;
    if (!id) { this.close(); return; }
    this.lockedId = id;
    writeStoredId(id);
    const mod = trucksModule;
    if (mod && typeof mod.setSelectedTruckId === 'function') {
      try { mod.setSelectedTruckId(id); } catch (e) { console.warn('[garage] setSelectedTruckId failed', e); }
    }
    this.syncUi();
    this.close();
  }

  private async openTune(): Promise<void> {
    let ok = false;
    try { ok = await openTuningPanelIfAvailable(); } catch (e) { console.warn('[garage] tuning panel failed', e); }
    if (!ok) this.flash('tuning panel not available');
  }

  private setSpinner(on: boolean): void {
    this.spinEl?.classList.toggle('on', on);
  }

  private flash(msg: string): void {
    const el = this.toastEl;
    if (!el) return;
    el.textContent = msg;
    el.classList.add('on');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = 0;
      el.classList.remove('on');
    }, 1900);
  }

  // ---------------------------------------------------------------- open / close

  async open(opts: OpenGarageOpts = {}): Promise<void> {
    this.mount();
    this.onCloseCb = typeof opts.onClose === 'function' ? opts.onClose : null;
    const overlay = this.overlay;
    if (!overlay) { console.warn('[garage] #garage overlay is missing from the document'); return; }
    if (this.isOpen) { this.syncUi(); return; }

    this.isOpen = true;
    overlay.classList.remove('hidden');

    await this.ensureCatalog();

    if (this.buildScene()) {
      this.hookSize();
      this.resize();
      this.start();
    } else {
      this.setSpinner(false);
      this.flash('3D preview unavailable');
    }

    // Await the first truck (bounded) so `await openGarage()` really has a model on
    // the turntable; a slow or missing body must not hang the caller.
    if (this.renderer) {
      await Promise.race([this.loadAndShow(this.pendingId), delay(MAX_MODEL_WAIT_MS)]);
    }
  }

  close(): void {
    this.stop();
    if (this.toastTimer) { clearTimeout(this.toastTimer); this.toastTimer = 0; }
    this.toastEl?.classList.remove('on');
    this.spinEl?.classList.remove('on');
    this.overlay?.classList.add('hidden');
    if (!this.isOpen) return;
    this.isOpen = false;
    const cb = this.onCloseCb;
    this.onCloseCb = null;
    if (cb) {
      try { cb(this.lockedId || this.pendingId); } catch (e) { console.warn('[garage] onClose threw', e); }
    }
  }

  lockById(id: string): boolean {
    if (!this.previewById(id, false)) return false;
    this.commit();
    return true;
  }

  debugState(): Record<string, unknown> {
    return {
      open: this.isOpen,
      selected: this.pendingId,
      locked: this.lockedId,
      truckOnTurntable: this.modelId,
      modelSource: this.modelSource,
      hasModel: !!this.model,
      catalogSource: this.catalogSource,
      trucks: this.catalog.map((t) => t.id),
      webgl: !!this.renderer,
      rendering: this.running,
      frames: this.frames,
    };
  }

  // ---------------------------------------------------------------- three scene

  private buildScene(): boolean {
    if (this.renderer) return true;
    const canvas = this.canvas;
    if (!canvas) return false;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch (e) {
      console.warn('[garage] could not create a preview renderer', e);
      return false;
    }

    try {
      renderer.setClearColor(0x000000, 0);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.12;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    } catch (e) { console.warn('[garage] renderer setup issue', e); }

    const scene = new THREE.Scene();

    // Studio IBL with no HDRI download: RoomEnvironment baked into a PMREM cubemap.
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const room = new RoomEnvironment();
      const rt = pmrem.fromScene(room, 0.04);
      this.envRT = rt;
      scene.environment = rt.texture;
      scene.environmentIntensity = 0.85;
      try { room.dispose(); } catch { /* r187 disposes its own materials */ }
      pmrem.dispose();
    } catch (e) { console.warn('[garage] studio environment unavailable', e); }

    const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 200);
    camera.position.set(0, 2.1, 9);

    // ---- 3-point rig -------------------------------------------------------
    const key = new THREE.DirectionalLight(0xfff1dc, 2.7);
    key.position.set(4.4, 6.6, 5.2);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    const sc = key.shadow.camera;
    sc.left = -5.5; sc.right = 5.5; sc.top = 6.5; sc.bottom = -4.5; sc.near = 0.5; sc.far = 26;
    sc.updateProjectionMatrix();
    key.shadow.bias = -0.0006;
    key.shadow.normalBias = 0.028;
    key.shadow.radius = 3;
    key.target.position.set(0, 1.0, 0);
    scene.add(key);
    scene.add(key.target);

    const fill = new THREE.DirectionalLight(0xa8c6ff, 0.9);
    fill.position.set(-5.6, 2.8, 4.4);
    scene.add(fill);

    const rim = new THREE.DirectionalLight(0xffb066, 1.6);
    rim.position.set(-2.6, 3.6, -6.4);
    scene.add(rim);

    const hemi = new THREE.HemisphereLight(0x9fc0ff, 0x0a0c12, 0.42);
    scene.add(hemi);

    const spot = new THREE.SpotLight(0xfff4e4, 60, 30, 0.52, 0.72, 2);
    spot.position.set(0.6, 9.2, 1.6);
    spot.target.position.set(0, 1.0, 0);
    scene.add(spot);
    scene.add(spot.target);

    // ---- studio floor + turntable -----------------------------------------
    const floorMat = new THREE.MeshStandardMaterial({
      map: makeFloorTexture(),
      transparent: true,
      depthWrite: false,
      roughness: 0.9,
      metalness: 0.0,
    });
    const floor = new THREE.Mesh(new THREE.CircleGeometry(11, 64), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.002;
    floor.renderOrder = -1;
    scene.add(floor);

    const turntable = new THREE.Group();
    turntable.name = 'turntable';
    scene.add(turntable);

    // deck (spins) — the top cap is textured, the rim stays dark metal
    const deckTex = makePlatformTexture();
    const deckSide = new THREE.MeshStandardMaterial({ color: 0x0d1016, roughness: 0.42, metalness: 0.75 });
    const deckTop = new THREE.MeshStandardMaterial({ map: deckTex, color: 0xffffff, roughness: 0.46, metalness: 0.6 });
    const deckBottom = new THREE.MeshStandardMaterial({ color: 0x080a0e, roughness: 0.9, metalness: 0.2 });
    const deck = new THREE.Mesh(
      new THREE.CylinderGeometry(PLATFORM_RADIUS, PLATFORM_RADIUS, DECK_Y, 64, 1),
      [deckSide, deckTop, deckBottom],
    );
    deck.position.y = DECK_Y / 2;
    deck.receiveShadow = true;
    deck.castShadow = false;
    turntable.add(deck);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(PLATFORM_RADIUS - 0.02, 0.028, 8, 120),
      new THREE.MeshStandardMaterial({ color: 0x120d05, emissive: 0xffab3d, emissiveIntensity: 1.5, roughness: 0.3, metalness: 0.5 }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = DECK_Y - 0.01;
    turntable.add(ring);

    // soft contact blob under the truck (static, so the spin reads against it)
    const blob = new THREE.Mesh(
      new THREE.PlaneGeometry(7.6, 7.6),
      new THREE.MeshBasicMaterial({
        map: makeShadowBlobTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.85,
      }),
    );
    blob.rotation.x = -Math.PI / 2;
    blob.position.y = DECK_Y + 0.004;
    blob.renderOrder = 1;
    scene.add(blob);

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.turntable = turntable;
    return true;
  }

  private hookSize(): void {
    if (this.sizeHooked) return;
    this.sizeHooked = true;
    const host = this.canvas?.parentElement ?? this.canvas;
    if (host && typeof ResizeObserver !== 'undefined') {
      this.resizeObs = new ResizeObserver(() => { if (this.isOpen) this.resize(); });
      try { this.resizeObs.observe(host); } catch { /* ignore */ }
    }
    window.addEventListener('resize', () => { if (this.isOpen) this.resize(); }, { passive: true });
    window.addEventListener('orientationchange', () => { if (this.isOpen) this.resize(); }, { passive: true });
  }

  private resize(): void {
    const r = this.renderer;
    const cam = this.camera;
    const canvas = this.canvas;
    if (!r || !cam || !canvas) return;
    const host = canvas.parentElement ?? canvas;
    const w = Math.max(1, Math.round(host.clientWidth || canvas.clientWidth || 640));
    const h = Math.max(1, Math.round(host.clientHeight || canvas.clientHeight || 420));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    r.setSize(w, h, false); // CSS keeps the canvas filling the stage
    cam.aspect = w / h;
    cam.updateProjectionMatrix();
    if (this.model) this.frameModel(this.model);
    if (this.isOpen && !this.running) this.start();
  }

  /** Pull the camera back just far enough that the truck fits at any aspect ratio. */
  private frameModel(root: THREE.Object3D): void {
    const cam = this.camera;
    if (!cam) return;
    root.updateMatrixWorld(true);
    let box: THREE.Box3;
    try { box = new THREE.Box3().setFromObject(root); } catch { return; }
    if (!Number.isFinite(box.max.y) || box.isEmpty()) return;

    const topY = Math.max(box.max.y, 1.4);
    const halfH = Math.max(-box.min.x, box.max.x, -box.min.z, box.max.z, 1.0);
    const centerY = topY * 0.5;
    const pad = 1.18;

    const vFov = THREE.MathUtils.degToRad(cam.fov);
    const aspect = Math.max(cam.aspect || 1, 0.25);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const distV = (topY * 0.5 * pad) / Math.tan(vFov / 2);
    const distH = (halfH * pad) / Math.tan(hFov / 2);
    const dist = Math.max(distV, distH, 5.4);

    const elev = 0.17;
    cam.position.set(0, centerY + Math.sin(elev) * dist, Math.cos(elev) * dist);
    cam.lookAt(0, centerY, 0);
    cam.near = Math.max(0.1, dist * 0.05);
    cam.far = Math.max(60, dist * 14);
    cam.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------- model swap

  private async loadAndShow(id: string): Promise<void> {
    const def = this.defOf(id);
    if (!def || !this.turntable) return;
    if (this.model && this.modelId === id) { this.setSpinner(false); return; }

    const token = ++this.loadToken;
    this.setSpinner(true);

    let instance: ModelInstance | null = null;
    let source: ModelSource = 'placeholder';
    try {
      const res = await acquireModel(def);
      instance = res.instance;
      source = res.source;
    } catch (e) {
      console.warn('[garage] truck model failed — the placeholder stands in', e);
    }
    if (token !== this.loadToken) { instance?.dispose(); return; } // a newer pick won
    if (!instance) {
      instance = makeModelInstance(makePlaceholder(def), def, true);
      source = 'placeholder';
    }
    // The placeholder already has its own blocky wheels; a real body gets the converted ones.
    if (source !== 'placeholder' && instance) {
      try {
        await attachPreviewWheels(instance.root);
      } catch (e) { console.warn('[garage] wheels failed — showing the body on its own', e); }
      if (token !== this.loadToken) { instance.dispose(); return; }
    }
    this.swapModel(instance, def, source);
    this.setSpinner(false);
  }

  private swapModel(instance: ModelInstance, def: GarageTruckDef, source: ModelSource): void {
    const tt = this.turntable;
    if (!tt) { instance.dispose(); return; }
    if (this.model) {
      tt.remove(this.model);
      try { this.modelDispose?.(); } catch (e) { console.warn('[garage] model dispose failed', e); }
      this.model = null;
      this.modelDispose = null;
      this.modelId = '';
    }
    instance.root.position.y = DECK_Y; // holder floor sits on the deck
    this.model = instance.root;
    this.modelDispose = instance.dispose;
    this.modelId = def.id;
    this.modelSource = source;
    tt.add(instance.root);
    tt.rotation.y = HERO_YAW; // every truck enters on the same hero angle
    this.frameModel(instance.root);
  }

  // ---------------------------------------------------------------- render loop

  private start(): void {
    if (this.running || !this.renderer) return;
    this.running = true;
    this.lastT = performance.now();
    const loop = (t: number): void => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const now = typeof t === 'number' && t > 0 ? t : performance.now();
      let dt = (now - this.lastT) / 1000;
      this.lastT = now;
      if (!(dt > 0)) dt = 0.016;
      dt = Math.min(dt, 0.05);
      this.advance(dt);
      this.draw();
    };
    this.raf = requestAnimationFrame(loop);
  }

  private stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private advance(dt: number): void {
    if (this.turntable) this.turntable.rotation.y += TURNTABLE_RAD_PER_SEC * dt;
  }

  private draw(): void {
    if (!this.renderer || !this.scene || !this.camera) return;
    this.renderer.render(this.scene, this.camera);
    this.frames++;
  }
}

function setText(id: string, text: string): void {
  const el = byId(id);
  if (el) el.textContent = text;
}

// ---------------------------------------------------------------------------
// Public API + self-wiring
// ---------------------------------------------------------------------------

const garage = new Garage();
let booted = false;

export async function openGarage(opts: OpenGarageOpts = {}): Promise<void> {
  boot();
  await garage.open(opts);
}

export function closeGarage(): void {
  boot();
  garage.close();
}

function boot(): void {
  if (booted || typeof document === 'undefined') return;
  booted = true;
  garage.mount();
  (window as any).__GARAGE = {
    open: openGarage,
    close: closeGarage,
    state: () => garage.debugState(),
    select: (id: string) => garage.previewById(id),
    lock: (id: string) => garage.lockById(id),
  };
}

// index.html loads this module directly, so wire the menu button here.
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => boot(), { once: true });
  } else {
    boot();
  }
}
