/**
 * src/trackPreview.ts — the rotating 3D previews in the track picker (src/trackPicker.ts).
 *
 * It mirrors the truck picker's turntable (src/garage.ts): its own WebGLRenderer, a small studio
 * rig, a turntable spin and one-at-a-time loading with full disposal on close — but for TWELVE
 * cards at once, so it is built for cost:
 *
 *   ONE RENDERER, ONE CANVAS.  A WebGL context per card would blow the browser's context limit
 *   (12 cards, ~16 contexts) and cost a GPU surface each. Instead a single transparent canvas sits
 *   over the picker's scroll list (`pointer-events:none`, so touch scrolling is untouched) and each
 *   visible card's preview is rendered into the slice of it that is over that card's thumbnail with
 *   `setViewport` + `setScissor` — one context, no readback, no per-card <canvas>, and the previews
 *   scroll with their rows because the slice is re-measured every frame.
 *
 *   ONE SCENE, ONE CAMERA, ONE SET OF LIGHTS.  Each card gets a `THREE.Group` (terrain mesh + a
 *   bowl silhouette); the group is the turntable. Per pass only that group is `visible`, the camera
 *   is framed to that track's footprint and the pass draws 2 meshes = 2 draw calls.
 *
 *   LAZY.  Nothing exists until the sheet is opened. meta.json + terrain.json are fetched ONLY for
 *   cards the IntersectionObserver says are on (or just off) screen, at most two at a time, then
 *   decimated to ~44 samples on the long axis (a few hundred verts, ~1.2 k tris) — no new assets,
 *   the real height relief and dirt colours come from the handshipped grid.
 *
 *   PAINT.  A card's bare dirt gave no clue what the layout was: a racing build and a freestyle
 *   build of the same place looked alike. So once a card's relief is up, src/trackPreviewPaint.ts
 *   drapes the track's DECAL layer onto it from the same files the game renders (`decals.json` +
 *   the atlas PNGs, `src/trackDecals.ts`) — logos, chalk lines, painted ramp decks, racing lanes —
 *   paint-family tiles only, one ring per spline node, ONE downscaled atlas sheet per card, and
 *   ONE extra draw call (2 -> 3 per pass). It arrives AFTER the relief (so a 4-10 MB atlas never
 *   delays the thumbnail) and its two loads share the same two-at-a-time gate. A track with no
 *   decals.json / no paint tiles / a dead atlas simply keeps its bare relief: nothing throws and
 *   no card can go blank.
 *
 *   THROTTLED.  rAF loop capped at ~24 fps for the spin (a scroll wakes every frame so the preview
 *   never trails its row), paused while the tab is hidden, and STOPPED on close — the picker calls
 *   `setActive(false)` / `release()`, which disposes every geometry, material and the renderer, so
 *   the preview costs zero frames and zero GPU memory while the player is driving.
 *
 *   REDUCED MOTION.  prefers-reduced-motion: reduce → a static hero angle, drawn once per layout
 *   change, no spin, no running loop.
 *
 *   `window.__TRACKS.previewState()` (trackPicker.ts) reports the live counters: frames, passes,
 *   draw calls per pass, ready/loading/failed slots.
 */
import * as THREE from 'three';
import { trackBase } from './tracks';
import {
  buildPreviewPaint, disposePaint, clearPaintCache, type PaintGrid, type PaintLayer,
} from './trackPreviewPaint';

const TARGET_FPS = 24;
const FRAME_MS = 1000 / TARGET_FPS;
/** Samples kept on the long axis of the height grid (decimation step is derived from it). */
const TARGET_SAMPLES = 44;
/** Vertical exaggeration, so 3-4 m of sculpted dirt reads at thumbnail size. */
const RELIEF_GAIN = 1.8;
/** Gentle turntable, ~19 s per revolution (the garage's truck spin, slowed for a landscape). */
const SPIN_RAD_PER_SEC = 0.33;
/** Where every preview starts (so a freshly built card is never edge-on). */
const HERO_YAW = 0.62;
/** Inset of the drawn picture inside the thumbnail panel: leaves the rounded frame visible. */
const INSET_PX = 2;
const CAM_FOV = 26;
const CAM_ELEV = 0.62;                    // rad, ~35.5° down onto the dirt
/** The bowl silhouette: the real stadium stand (src/stadium.ts proportions) — a 26-row stand is
 *  21.8 m tall and 25.5 m deep, and at thumbnail size anything smaller than that is only two or
 *  three pixels high and vanishes behind the dirt. */
const BOWL_ROWS = 26;
const BOWL_RISE = 0.84;
const BOWL_RUN = 0.98;
const BOWL_SEG = 40;
const MAX_SIMULTANEOUS_LOADS = 2;
const CACHE_MAX = 32;

// ---------------------------------------------------------------- the decoded (cheap) grid

interface StadiumSpec { cx: number; cz: number; a: number; b: number; n: number; margin: number }

/** A decimated height grid — a few hundred floats, kept in memory across opens (no GPU). */
interface PreviewData {
  n: number; m: number;                 // samples along x (cols) and z (rows)
  x0: number; z0: number; dx: number; dz: number;
  heights: Float32Array;                // n*m, metres above the stadium floor
  minH: number; maxH: number;
  halfX: number; halfZ: number;
  cx: number; cz: number;               // dirt footprint centre (world)
  stadium: StadiumSpec;
}

const dataCache = new Map<string, PreviewData>();
const dataPending = new Map<string, Promise<PreviewData | null>>();

function stadiumFromMeta(meta: any, fb: StadiumSpec): StadiumSpec {
  const s = meta && meta.stadium;
  if (!s || typeof s !== 'object') return fb;
  const num = (v: any): number => (Number.isFinite(Number(v)) ? Number(v) : NaN);
  const cx = num(s.cx), cz = num(s.cz), a = num(s.a), b = num(s.b);
  if (!Number.isFinite(cx) || !Number.isFinite(cz) || !(a > 0) || !(b > 0)) return fb;
  const n = Number.isFinite(num(s.n)) && num(s.n) >= 2 ? Math.min(num(s.n), 64) : 8;
  const margin = Number.isFinite(num(s.margin)) ? num(s.margin) : 2.5;
  return { cx, cz, a, b, n, margin };
}

async function fetchJson(url: string): Promise<any | null> {
  try {
    const res = await fetch(url);
    if (!res || !res.ok) return null;
    return await res.json();
  } catch { return null; }
}

/**
 * Fetch a track's own grid + stadium block and decimate it. Cached (the decimated copy is a few
 * hundred floats); a failure returns null and the card keeps its placeholder — the row still works.
 */
function loadPreviewData(id: string): Promise<PreviewData | null> {
  const hit = dataCache.get(id);
  if (hit) return Promise.resolve(hit);
  const pending = dataPending.get(id);
  if (pending) return pending;
  const base = trackBase(id);
  const job = (async (): Promise<PreviewData | null> => {
    const [ter, meta] = await Promise.all([
      fetchJson(`${base}/terrain.json`),
      fetchJson(`${base}/meta.json`),
    ]);
    if (!ter || !ter.heights || typeof ter.heights.length !== 'number') return null;
    const cols = Number(ter.cols) | 0, rows = Number(ter.rows) | 0;
    const cellX = Number(ter.cellX) || 1, cellZ = Number(ter.cellZ) || 1;
    const originX = Number(ter.originX) || 0, originZ = Number(ter.originZ) || 0;
    const heights = ter.heights as ArrayLike<number>;
    if (!(cols > 1 && rows > 1) || heights.length < cols * rows) return null;

    const step = Math.max(1, Math.ceil(Math.max(cols, rows) / TARGET_SAMPLES));
    const ci: number[] = [];
    for (let i = 0; i < cols; i += step) ci.push(i);
    if (ci[ci.length - 1] !== cols - 1) ci.push(cols - 1);
    const rj: number[] = [];
    for (let j = 0; j < rows; j += step) rj.push(j);
    if (rj[rj.length - 1] !== rows - 1) rj.push(rows - 1);

    const n = ci.length, m = rj.length;
    const dec = new Float32Array(n * m);
    let minH = Number.POSITIVE_INFINITY, maxH = Number.NEGATIVE_INFINITY;
    for (let j = 0; j < m; j++) {
      const row = rj[j] * cols;
      for (let i = 0; i < n; i++) {
        const raw = Number(heights[row + ci[i]]);
        const h = Number.isFinite(raw) ? raw : 0;
        dec[j * n + i] = h;
        if (h < minH) minH = h;
        if (h > maxH) maxH = h;
      }
    }
    if (!Number.isFinite(minH) || !Number.isFinite(maxH)) { minH = 0; maxH = 0; }

    const x0 = originX + ci[0] * cellX, x1 = originX + ci[n - 1] * cellX;
    const z0 = originZ + rj[0] * cellZ, z1 = originZ + rj[m - 1] * cellZ;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const halfX = Math.max((x1 - x0) / 2, 1), halfZ = Math.max((z1 - z0) / 2, 1);
    const margin = 2.5;
    const fallback: StadiumSpec = {
      cx, cz, a: halfX + margin, b: halfZ + margin, n: 8, margin,
    };
    const data: PreviewData = {
      n, m,
      x0, z0,
      dx: n > 1 ? (x1 - x0) / (n - 1) : cellX,
      dz: m > 1 ? (z1 - z0) / (m - 1) : cellZ,
      heights: dec, minH, maxH, halfX, halfZ, cx, cz,
      stadium: stadiumFromMeta(meta, fallback),
    };
    if (dataCache.size >= CACHE_MAX) dataCache.clear();
    dataCache.set(id, data);
    return data;
  })().catch(() => null);
  dataPending.set(id, job);
  void job.then(() => { dataPending.delete(id); });
  return job;
}

/** The decimated grid handed to the paint layer: same origin, same gain, same heights. */
function paintGridOf(d: PreviewData): PaintGrid {
  return {
    n: d.n, m: d.m, x0: d.x0, z0: d.z0, dx: d.dx, dz: d.dz,
    heights: d.heights, gain: RELIEF_GAIN, cx: d.cx, cz: d.cz,
  };
}

// ---------------------------------------------------------------- the meshes

const DIRT_LOW = new THREE.Color(0x4a3826);
const DIRT_HIGH = new THREE.Color(0xb08a58);
// The bowl reads at 80 px only if it is lighter than the panel behind it: the first pass used
// near-black values and the stands vanished into the backdrop, so the preview looked like dirt
// floating on a plate.
const BOWL_FOOT = new THREE.Color(0x333b4a);
const BOWL_RIM = new THREE.Color(0x8b97ac);
const APRON = new THREE.Color(0x1b2029);

/** The dirt: the real relief, decimated, with a height-driven dirt ramp and a darker edge. */
function buildTerrainGeometry(d: PreviewData): THREE.BufferGeometry {
  const { n, m, heights } = d;
  const count = n * m;
  const pos = new Float32Array(count * 3);
  const col = new Float32Array(count * 3);
  const span = d.maxH - d.minH;
  const c = new THREE.Color();
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < n; i++) {
      const k = j * n + i;
      const x = d.x0 + i * d.dx - d.cx;
      const z = d.z0 + j * d.dz - d.cz;
      const h = heights[k] || 0;
      pos[k * 3] = x;
      pos[k * 3 + 1] = h * RELIEF_GAIN;
      pos[k * 3 + 2] = z;
      const f = span > 0.25 ? Math.min(1, Math.max(0, (h - d.minH) / span)) : 0.4;
      c.copy(DIRT_LOW).lerp(DIRT_HIGH, f * f * 0.85 + f * 0.15);
      // the pad edge falls away into the apron, so the dirt reads as a bounded arena
      const edge = Math.max(Math.abs(x) / d.halfX, Math.abs(z) / d.halfZ);
      const dim = edge > 0.88 ? 1 - Math.min(0.32, (edge - 0.88) * 2.4) : 1;
      col[k * 3] = c.r * dim;
      col[k * 3 + 1] = c.g * dim;
      col[k * 3 + 2] = c.b * dim;
    }
  }
  const idx = new Uint32Array(Math.max(0, (n - 1) * (m - 1) * 6));
  let t = 0;
  for (let j = 0; j < m - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const a = j * n + i, b = a + 1, cc = a + n, dd = cc + 1;
      idx[t++] = a; idx[t++] = cc; idx[t++] = b;
      idx[t++] = b; idx[t++] = cc; idx[t++] = dd;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();
  return g;
}

/** The stadium, cut down to what a thumbnail needs: a floor pad + one sloped stand ring. */
function buildBowlGeometry(d: PreviewData): THREE.BufferGeometry {
  const s = d.stadium;
  const e = 2 / s.n;
  const ox = s.cx - d.cx, oz = s.cz - d.cz;
  const ringPt = (t: number, out: number, y: number): [number, number, number] => {
    const c = Math.cos(t), sn = Math.sin(t);
    const px = Math.sign(c) * Math.pow(Math.abs(c), e) * (s.a + out);
    const pz = Math.sign(sn) * Math.pow(Math.abs(sn), e) * (s.b + out);
    return [ox + px, y, oz + pz];
  };
  const run = BOWL_ROWS * BOWL_RUN;
  const rise = BOWL_ROWS * BOWL_RISE;
  const ex = s.a + run + 2, ez = s.b + run + 2;
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const push = (p: [number, number, number], c: THREE.Color): number => {
    pos.push(p[0], p[1], p[2]);
    col.push(c.r, c.g, c.b);
    return pos.length / 3 - 1;
  };

  // floor pad under everything (closes the apron gap between the dirt rectangle and the bowl)
  const fy = -0.06;
  const f0 = push([ox - ex, fy, oz - ez], APRON);
  const f1 = push([ox + ex, fy, oz - ez], APRON);
  const f2 = push([ox - ex, fy, oz + ez], APRON);
  const f3 = push([ox + ex, fy, oz + ez], APRON);
  idx.push(f0, f2, f1, f1, f2, f3);

  // stand: one sloped ring from the bowl line up to the rim
  const base = pos.length / 3;
  for (let i = 0; i <= BOWL_SEG; i++) {
    const t0 = (i / BOWL_SEG) * Math.PI * 2;
    push(ringPt(t0, -0.4, 0), BOWL_FOOT);
    push(ringPt(t0, run, rise), BOWL_RIM);
  }
  for (let i = 0; i < BOWL_SEG; i++) {
    const a = base + i * 2, b = a + 1, c2 = a + 2, d2 = a + 3;
    // Inward-facing winding: the stands are seen from INSIDE the bowl, so (a, c2, b) puts the
    // front face toward the dirt. The other order culled the whole ring and the preview read as
    // a dirt slab floating on a plate.
    idx.push(a, c2, b, c2, d2, b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- the stage

type PaintState = 'none' | 'queued' | 'loading' | 'ready' | 'failed';

interface Slot {
  id: string;
  row: HTMLElement;
  thumb: HTMLElement;
  visible: boolean;
  state: 'idle' | 'queued' | 'loading' | 'ready' | 'error';
  yaw: number;
  group: THREE.Group | null;
  /** The decal paint layer: arrives after the relief, and 'none' covers every graceful skip. */
  paint: PaintState;
  paintTris: number;
}

export interface TrackPreviewStats {
  active: boolean;
  running: boolean;
  reduced: boolean;
  frames: number;
  passes: number;
  drawCalls: number;
  drawCallsPerPass: number;
  slots: number;
  visible: number;
  ready: number;
  loading: number;
  failed: number;
  /** Cards whose paint (decal) layer is in, still fetching, skipped, or failed. */
  painted: number;
  paintPending: number;
  paintSkipped: number;
  paintFailed: number;
  paintTris: number;
  /** What the ONE shared renderer currently holds (three's own counters): the VRAM a probe can
   *  watch. `geometries` = dirt + bowl + paint per ready card, `textures` = one atlas sheet per
   *  painted card. Both drop to 0 when the sheet closes and the renderer is disposed. */
  gpuGeometries: number;
  gpuTextures: number;
  canvas: string;
  pixels: string;
  fps: number;
  renderer: boolean;
}

class TrackPreviewStage {
  private card: HTMLElement | null = null;
  private list: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private material: THREE.MeshLambertMaterial | null = null;
  private io: IntersectionObserver | null = null;
  private slots: Slot[] = [];
  private active = false;
  private running = false;
  private raf = 0;
  private lastDraw = 0;
  private lastT = 0;
  private lastLayout = '';
  private cssW = 0;
  private cssH = 0;
  private slotsDirty = true;
  private frames = 0;
  private passes = 0;
  private drawCalls = 0;
  private fps = 0;
  private fpsT = 0;
  private fpsN = 0;
  private bootCost = 0;
  private loadingNow = 0;
  /** The paint layer's own two-at-a-time gate: a 4-10 MB atlas must never queue behind itself. */
  private paintQueue: Array<{ slot: Slot; group: THREE.Group }> = [];
  private paintNow = 0;
  private reduced = false;
  private hooksOn = false;

  // ---- lifecycle

  mount(card: HTMLElement, list: HTMLElement): void {
    if (this.card === card && this.list === list) return;
    this.card = card;
    this.list = list;
    this.hook();
    // Reduced motion has no loop, so a scroll has to ask for its redraw (throttled to one frame).
    try {
      list.addEventListener('scroll', () => {
        if (!this.active || !this.reduced) return;
        if (this.scrollRaf) return;
        this.scrollRaf = requestAnimationFrame(() => { this.scrollRaf = 0; this.drawOnce(); });
      }, { passive: true });
    } catch { /* ignore */ }
  }

  private scrollRaf = 0;

  private hook(): void {
    if (this.hooksOn) return;
    this.hooksOn = true;
    try {
      this.reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch { this.reduced = false; }
    // (the tick already stands down while the tab is hidden — no listener needed)
  }

  /** Build (once) the shared renderer + the canvas that sits over the scroll list. */
  private ensureGL(): boolean {
    if (this.renderer) return true;
    const card = this.card;
    if (!card || !this.list) return false;
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let canvas: HTMLCanvasElement;
    let renderer: THREE.WebGLRenderer;
    try {
      canvas = document.createElement('canvas');
      canvas.className = 'mj-tr-preview';
      canvas.setAttribute('aria-hidden', 'true');
      renderer = new THREE.WebGLRenderer({
        canvas, alpha: true, antialias: false, powerPreference: 'high-performance',
      });
    } catch (e) {
      console.warn('[trackPreview] WebGL unavailable — the cards keep their placeholder', e);
      return false;
    }
    const st = canvas.style;
    st.position = 'absolute';
    st.display = 'block';
    st.pointerEvents = 'none';
    st.zIndex = '2';
    st.left = '0px'; st.top = '0px'; st.width = '0px'; st.height = '0px';
    card.appendChild(canvas);

    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.autoClear = false;             // one explicit clear per frame, then one pass per card
    renderer.shadowMap.enabled = false;     // no shadows: not readable at 90 px, not affordable

    const scene = new THREE.Scene();
    // Studio rig, cheaper than a PMREM environment: a soft sky fill plus a warm key.
    const hemi = new THREE.HemisphereLight(0xbcd6ff, 0x241a10, 1.05);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfff2dc, 2.35);
    key.position.set(-0.45, 1.0, 0.55);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x9fc0ff, 0.55);
    fill.position.set(0.7, 0.35, -0.5);
    scene.add(fill);

    const camera = new THREE.PerspectiveCamera(CAM_FOV, 4 / 3, 1, 4000);
    const material = new THREE.MeshLambertMaterial({
      vertexColors: true, flatShading: false, side: THREE.FrontSide,
    });

    this.canvas = canvas;
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.material = material;
    this.bootCost = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return true;
  }

  /** Give the stage the cards that exist right now (call after the list is rebuilt). */
  setSlots(list: Array<{ id: string; row: HTMLElement; thumb: HTMLElement }>): void {
    this.dropSlots();
    this.slots = list.map((s) => ({
      id: s.id, row: s.row, thumb: s.thumb, visible: false, state: 'idle' as Slot['state'],
      yaw: HERO_YAW, group: null, paint: 'none' as PaintState, paintTris: 0,
    }));
    this.slotsDirty = true;
    this.observe();
  }

  private observe(): void {
    if (this.io) { try { this.io.disconnect(); } catch { /* ignore */ } this.io = null; }
    const root = this.list;
    if (!root || typeof IntersectionObserver === 'undefined') {
      for (const s of this.slots) s.visible = true;      // no observer: everything is "on screen"
      return;
    }
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const row = en.target as HTMLElement;
        const slot = this.slots.find((s) => s.row === row);
        if (!slot) continue;
        slot.visible = en.isIntersecting;
        if (slot.visible) this.want(slot);              // lazy: only now is anything fetched
        this.slotsDirty = true;
      }
    }, { root, rootMargin: '160px 0px 160px 0px', threshold: 0 });
    for (const s of this.slots) { try { this.io.observe(s.row); } catch { /* ignore */ } }
  }

  /** Fetch + build one card's meshes (queued; at most two downloads in flight). */
  private want(slot: Slot): void {
    if (slot.state === 'idle' || slot.state === 'error') {
      slot.state = 'queued';
      this.pump();
    }
  }

  private pump(): void {
    if (this.loadingNow >= MAX_SIMULTANEOUS_LOADS) return;
    const next = this.slots.find((s) => s.state === 'queued' && s.visible);
    if (!next) return;
    next.state = 'loading';
    this.loadingNow++;
    next.thumb.setAttribute('data-prev', 'loading');
    void loadPreviewData(next.id).then((data) => {
      this.loadingNow--;
      if (!data) {
        next.state = 'error';
        next.thumb.setAttribute('data-prev', 'error');
        this.pump();
        return;
      }
      if (!this.slots.includes(next)) { this.pump(); return; }   // the list was rebuilt meanwhile
      if (!this.ensureGL() || !this.scene || !this.material) { next.state = 'error'; this.pump(); return; }
      if (next.state !== 'loading') { this.pump(); return; }
      try {
        const group = new THREE.Group();
        group.name = `preview:${next.id}`;
        const terrain = new THREE.Mesh(buildTerrainGeometry(data), this.material);
        terrain.frustumCulled = false;
        const bowl = new THREE.Mesh(buildBowlGeometry(data), this.material);
        bowl.frustumCulled = false;
        group.add(terrain, bowl);
        group.rotation.y = next.yaw;
        group.visible = false;
        this.scene.add(group);
        next.group = group;
        next.state = 'ready';
        next.thumb.setAttribute('data-prev', 'ready');
        this.queuePaint(next, group);          // the paint layer follows, off the critical path
      } catch (e) {
        next.state = 'error';
        next.thumb.setAttribute('data-prev', 'error');
        console.warn(`[trackPreview] ${next.id}: mesh build failed`, e);
      }
      this.slotsDirty = true;
      this.pump();
    });
  }

  /**
   * Queue one card's paint layer. It runs AFTER the relief is on screen (a track's atlas is
   * 1.6-10 MB of PNG — waiting for it would hold the thumbnail), through its own at-most-two
   * gate, and its failure is invisible: the card keeps the bare relief it already showed.
   */
  private queuePaint(slot: Slot, group: THREE.Group): void {
    slot.paint = 'queued';
    slot.thumb.setAttribute('data-paint', 'loading');
    this.paintQueue.push({ slot, group });
    this.pumpPaint();
  }

  private pumpPaint(): void {
    while (this.paintNow < MAX_SIMULTANEOUS_LOADS && this.paintQueue.length) {
      const job = this.paintQueue.shift();
      if (!job) break;
      const { slot, group } = job;
      const data = dataCache.get(slot.id);
      if (!data || slot.group !== group || !group.parent) { slot.paint = 'none'; continue; }
      this.paintNow++;
      slot.paint = 'loading';
      void buildPreviewPaint(slot.id, paintGridOf(data))
        .then((layer: PaintLayer | null) => {
          const alive = !!this.scene && slot.group === group && !!group.parent;
          if (layer && alive) {
            const mesh = new THREE.Mesh(layer.geometry, layer.material);
            mesh.name = `previewPaint:${slot.id}`;
            mesh.frustumCulled = false;            // the group is a turntable: culling never helps
            mesh.renderOrder = 3;                  // after the dirt (0) and the bowl (0)
            mesh.userData.ownMaterial = true;      // dropSlots() disposes it AND its atlas texture
            group.add(mesh);
            slot.paint = 'ready';
            slot.paintTris = layer.stats.tris;
            slot.thumb.setAttribute('data-paint', 'ready');
            this.slotsDirty = true;
            if (this.active && this.reduced) this.drawOnce();
          } else {
            if (layer) disposePaint(layer);        // closed, rebuilt, or nothing to paint
            slot.paint = 'none';
            slot.thumb.setAttribute('data-paint', 'none');
          }
        })
        .catch(() => {
          slot.paint = 'failed';
          slot.thumb.setAttribute('data-paint', 'failed');
        })
        .then(() => { this.paintNow--; this.pumpPaint(); });
    }
  }

  // ---- on/off

  setActive(on: boolean): void {
    if (on) {
      this.active = true;
      if (!this.ensureGL()) { this.active = false; return; }   // no WebGL: the cards keep their placeholder
      if (this.canvas) this.canvas.style.display = 'block';    // a hidden canvas keeps stale pixels
      if (this.reduced) { this.drawOnce(); return; }           // static angle: no loop at all
      this.start();
      return;
    }
    this.active = false;
    this.stop();
    // Nothing may linger over the place panel: the last picture is dropped with the loop.
    if (this.canvas) this.canvas.style.display = 'none';
  }

  private start(): void {
    if (this.running || this.reduced) return;
    if (!this.ensureGL()) return;
    this.running = true;
    this.lastT = 0;
    this.lastDraw = 0;
    this.lastLayout = '';
    const loop = (t: number): void => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      this.tick(typeof t === 'number' && t > 0 ? t : performance.now());
    };
    this.raf = requestAnimationFrame(loop);
  }

  private stop(): void {
    this.running = false;
    if (this.raf) { try { cancelAnimationFrame(this.raf); } catch { /* ignore */ } }
    this.raf = 0;
  }

  /** Stop + dispose everything GPU-side. Called when the sheet closes. */
  release(): void {
    this.active = false;
    this.stop();
    this.dropSlots();
    clearPaintCache();                       // parsed decals.json (CPU only, but why keep it)
    if (this.io) { try { this.io.disconnect(); } catch { /* ignore */ } this.io = null; }
    const r = this.renderer;
    if (this.material) { try { this.material.dispose(); } catch { /* ignore */ } }
    this.material = null;
    if (this.scene) {
      try { this.scene.clear(); } catch { /* ignore */ }
      this.scene = null;
    }
    this.camera = null;
    if (r) {
      try { r.dispose(); } catch { /* ignore */ }
      try { r.forceContextLoss(); } catch { /* ignore */ }
    }
    this.renderer = null;
    if (this.canvas && this.canvas.parentElement) {
      try { this.canvas.parentElement.removeChild(this.canvas); } catch { /* ignore */ }
    }
    this.canvas = null;
    this.cssW = 0;
    this.cssH = 0;
    this.lastLayout = '';
    this.frames = 0;
    this.passes = 0;
    this.drawCalls = 0;
  }

  private dropSlots(): void {
    this.paintQueue = [];
    for (const s of this.slots) {
      if (s.group) {
        const g = s.group;
        for (const child of g.children) {
          const mesh = child as THREE.Mesh;
          try { mesh.geometry?.dispose(); } catch { /* ignore */ }
          // The shared relief material is NOT ours to dispose here (every other card still uses
          // it, and release() owns it). The paint layer's own material, and the atlas texture
          // hanging off it, ARE: without this a closed sheet would leave its textures on the GPU.
          if (mesh.userData && mesh.userData.ownMaterial) {
            try {
              const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
              for (const m of mats as THREE.Material[]) {
                const map = (m as THREE.MeshLambertMaterial).map;
                if (map) map.dispose();
                m.dispose();
              }
            } catch { /* ignore */ }
          }
        }
        try { g.removeFromParent(); } catch { /* ignore */ }
        s.group = null;
      }
      if (s.thumb && (s.thumb.getAttribute('data-prev') === 'ready' || s.thumb.getAttribute('data-prev') === 'loading')) {
        s.thumb.setAttribute('data-prev', 'idle');
      }
      if (s.thumb) s.thumb.setAttribute('data-paint', 'none');
      s.paint = 'none';
      s.paintTris = 0;
    }
    this.slots = [];
  }

  invalidate(): void { this.lastLayout = ''; if (this.active && this.reduced) this.drawOnce(); }

  // ---- the throttled loop

  private tick(now: number): void {
    if (!this.active) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const layout = this.measure(now);
    const changed = layout !== this.lastLayout;
    if (changed || now - this.lastDraw >= FRAME_MS) this.draw(now, layout);
  }

  /** Sync the canvas to the list rect; returns the layout signature (rects of the visible cards). */
  private measure(now: number): string {
    const card = this.card, list = this.list, canvas = this.canvas;
    if (!card || !list || !canvas) return '';
    const lr = list.getBoundingClientRect();
    if (!(lr.width > 8 && lr.height > 8)) return '';         // list hidden (place step, closed sheet)
    const cr = card.getBoundingClientRect();
    const left = lr.left - (cr.left + card.clientLeft);
    const top = lr.top - (cr.top + card.clientTop);
    const w = Math.round(lr.width), h = Math.round(lr.height);
    if (w !== this.cssW || h !== this.cssH) {
      this.cssW = w; this.cssH = h;
      canvas.style.left = `${Math.round(left)}px`;
      canvas.style.top = `${Math.round(top)}px`;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      if (this.renderer) this.renderer.setSize(w, h, false);
    } else {
      canvas.style.left = `${Math.round(left)}px`;
      canvas.style.top = `${Math.round(top)}px`;
    }
    let sig = `${w}x${h}:${Math.round(lr.top)}:${Math.round(lr.left)}`;
    for (const s of this.slots) {
      if (!s.visible) continue;
      const tr = s.thumb.getBoundingClientRect();
      sig += `|${Math.round(tr.left)},${Math.round(tr.top)},${Math.round(tr.width)}`;
    }
    if (now - this.fpsT > 1000) {
      this.fps = this.fpsN;
      this.fpsT = now;
      this.fpsN = 0;
    }
    return sig;
  }

  private drawOnce(): void {
    if (!this.active) return;
    const layout = this.measure(performance.now());
    this.draw(performance.now(), layout);
  }

  /** One frame: clear the sheet of glass, then a scissored pass per visible card. */
  private draw(now: number, layout: string): void {
    const r = this.renderer, scene = this.scene, cam = this.camera, list = this.list;
    if (!r || !scene || !cam || !list || !layout) { this.lastLayout = layout; this.lastDraw = now; return; }
    const lr = list.getBoundingClientRect();
    const dt = this.lastT ? Math.min((now - this.lastT) / 1000, 0.1) : 0;
    this.lastT = now;

    // Collect the passes FIRST: with nothing ready on screen there is nothing to clear either.
    const jobs: Array<{ s: Slot; g: THREE.Group; x: number; y: number; w: number; h: number }> = [];
    for (const s of this.slots) {
      const g = s.group;
      if (!g || !s.visible) continue;
      const tr = s.thumb.getBoundingClientRect();
      if (tr.width < 8 || tr.height < 8) continue;
      // the picture rect, inset inside the rounded panel, clipped to the scroll viewport
      const x0 = Math.max(0, tr.left - lr.left + INSET_PX);
      const y0 = Math.max(0, tr.top - lr.top + INSET_PX);
      const x1 = Math.min(lr.width, tr.right - lr.left - INSET_PX);
      const y1 = Math.min(lr.height, tr.bottom - lr.top - INSET_PX);
      const w = Math.floor(x1 - x0), h = Math.floor(y1 - y0);
      if (w < 6 || h < 6) continue;                       // scrolled out of the list viewport
      jobs.push({ s, g, x: Math.floor(x0), y: Math.floor(lr.height - y1), w, h });
    }
    if (!jobs.length) { this.lastLayout = layout; this.lastDraw = now; return; }

    r.setScissorTest(false);
    r.clear();
    r.setScissorTest(true);

    for (const job of jobs) {
      for (const o of this.slots) if (o.group) o.group.visible = o.group === job.g;
      this.frame(job.s, job.w / job.h);
      if (!this.reduced) job.s.yaw = (job.s.yaw + SPIN_RAD_PER_SEC * dt) % (Math.PI * 2);
      job.g.rotation.y = job.s.yaw;
      r.setViewport(job.x, job.y, job.w, job.h);          // GL counts y from the bottom
      r.setScissor(job.x, job.y, job.w, job.h);
      r.render(scene, cam);
      this.passes++;
      this.drawCalls += r.info.render.calls;
    }
    this.frames++;
    this.fpsN++;
    this.lastLayout = layout;
    this.lastDraw = now;
  }

  /** Frame the shared camera on this card's dirt footprint (aspect = the picture slice). */
  private frame(slot: Slot, aspect: number): void {
    const cam = this.camera;
    if (!cam) return;
    const data = dataCache.get(slot.id);
    const half = data ? Math.max(data.halfX, data.halfZ) : 60;
    const a = Math.max(0.35, Math.min(4, aspect || 1));
    if (Math.abs(cam.aspect - a) > 0.001) { cam.aspect = a; cam.updateProjectionMatrix(); }
    const vfov = (cam.fov * Math.PI) / 180;
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * a);
    const f = Math.min(vfov, hfov);
    const dist = (half * 1.08) / Math.sin(f / 2);
    const y = dist * Math.sin(CAM_ELEV);
    cam.position.set(0, y, dist * Math.cos(CAM_ELEV));
    cam.lookAt(0, data ? (data.maxH * RELIEF_GAIN) * 0.25 : 0, 0);
    cam.near = Math.max(0.5, dist * 0.15);
    cam.far = dist * 4 + 800;
    cam.updateProjectionMatrix();
  }

  stats(): TrackPreviewStats {
    const visible = this.slots.filter((s) => s.visible).length;
    const ready = this.slots.filter((s) => s.state === 'ready').length;
    const loading = this.slots.filter((s) => s.state === 'loading' || s.state === 'queued').length;
    const failed = this.slots.filter((s) => s.state === 'error').length;
    const painted = this.slots.filter((s) => s.paint === 'ready').length;
    const paintPending = this.slots.filter((s) => s.paint === 'queued' || s.paint === 'loading').length;
    const paintFailed = this.slots.filter((s) => s.paint === 'failed').length;
    const paintSkipped = ready - painted - paintPending - paintFailed;
    let paintTris = 0;
    for (const s of this.slots) paintTris += s.paintTris;
    return {
      active: this.active,
      running: this.running,
      reduced: this.reduced,
      frames: this.frames,
      passes: this.passes,
      drawCalls: this.drawCalls,
      drawCallsPerPass: this.passes ? Math.round((this.drawCalls / this.passes) * 100) / 100 : 0,
      slots: this.slots.length,
      visible,
      ready,
      loading,
      failed,
      painted,
      paintPending,
      paintSkipped: Math.max(0, paintSkipped),
      paintFailed,
      paintTris,
      gpuGeometries: this.renderer ? this.renderer.info.memory.geometries : 0,
      gpuTextures: this.renderer ? this.renderer.info.memory.textures : 0,
      canvas: `${this.cssW}x${this.cssH}`,
      pixels: this.canvas
        ? `${this.canvas.width}x${this.canvas.height} @${this.renderer ? this.renderer.getPixelRatio().toFixed(2) : '-'}`
        : 'none',
      fps: this.fps,
      renderer: !!this.renderer,
    };
  }

  /** Milliseconds `ensureGL()` spent creating the renderer (paid once, on first open). */
  glCost(): number { return Math.round(this.bootCost * 100) / 100; }
}

export const trackPreview = new TrackPreviewStage();
export { TrackPreviewStage };
