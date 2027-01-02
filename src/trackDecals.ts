import * as THREE from 'three';
import { TerrainGrid, terrainHeightAt } from './trackTerrain';
import { bootBar, bootBarPct, bootBytes, bootStageBase } from './bootProgress';

// ---------------------------------------------------------------- track paint ----
//
// The Allegiant 2026 Freestyle level paints its whole track with 516 BeamNG `DecalRoad` splines
// (Freestyle Decals, Dirt Decals, Chalk Lines, Paint, Decals/*, WaterDecals): tyre marks, dirt
// splatters, coloured paint swaths, chalk boundary lines and the Monster Jam logo. Every one of
// them is a polyline with a width, a material and a `textureLength`; nothing was rendering them.
//
// This module turns each spline into a RIBBON that is draped onto the real terrain height field
// and merged per atlas, so the entire paint layer of the track is 2 draw calls:
//
//   atlas 0 "paint"  chalk_real, monsterjamlogo, paint_base*, paint_side*, water_*
//   atlas 1 "dirt"   dirt_colora, dirt_smooth, dirt_splatter*, dirt_track, mttreads*
//
// The textures and the normalised road list come from tools/convert_decals.py (public/assets/
// tex/decals/atlas_*.png + public/assets/track/decals.json). Each tile already carries the
// material's opacity mask in its alpha channel - that mask is the shape of the paint - and the
// per-material `baseColorFactor` is applied as a vertex colour (see the converter's header for
// why: it collapses 29 materials into 15 tiles).
//
// Implementation notes that matter:
//   * UVs follow BeamNG: U across the road width (0..1), V along the road, one tile per
//     `textureLength` metres. With an atlas, V has to wrap INSIDE the tile, so the ribbon is
//     split at every tile boundary (a vertex ring is emitted twice, ending the old tile at v=1
//     and starting the new one at v=0) - otherwise a single quad would smear the whole tile.
//   * Vertices are draped onto the terrain height field - and each quad is split ACROSS the
//     road until its own patch of dirt is flat to within `DRAPE_EPS`. BeamNG projects a decal
//     onto the height map, so a 12 m wide swath follows a ramp crest exactly; a single quad
//     stamped with its four corner heights does not (measured on Las Vegas FS Mania: a 2-vertex
//     ribbon buried 18 % of the whole paint layer, the 13 m Monster Jam logo 69 % of itself,
//     up to 3.1 m of dirt over the paint - that is the "blocky, not overlayed properly" look,
//     the dirt slices the paint into stripes). Measured after the split, on the shipped
//     geometry: 4.0 % of the layer still under the dirt, 2.5 % inside the arena, worst 0.6 m.
//     What is left is the 3 m cliff at the field rim, where any chord across a heightfield
//     step is a wall, not paint.
//     polygonOffset(-1,-2) plus depthWrite false keeps the ribbons off the terrain's depth values.
//   * The dirt atlas has a lower renderOrder than the paint atlas, so paint and chalk always
//     blend on top of the tyre marks, exactly like BeamNG's renderPriority ordering.
//   * The atlas is sampled with the same anisotropy the dirt map is authored at (8): the paint
//     is a ground-hugging surface seen at grazing angles, where anisotropy 4 blurred it into
//     exactly the blocky mip smear the user reported. The quality preset still caps it down.
//   * Triangle budget: the cross split costs geometry. Measured on the shipped buffers -
//     Allegiant 20,604 -> 46,246 triangles, World Finals 25 23,488 -> 63,932, Las Vegas
//     31,358 -> 80,418 (119,666 vertices) - all still 2 draw calls and 0 splines skipped.
//     `maxTriangles` (default 90k per atlas) is the safety valve: a road that does not fit is
//     rolled back whole and counted in `skipped`.
//   * What the split buys, measured on the shipped geometry against terrain.json with the same
//     sampler before and after: Las Vegas went from 18.8 % of the paint layer under the dirt
//     (in-arena 9.5 %, worst 3.1 m) to 4.0 % (in-arena 2.5 %, worst 0.6 m). The residual is the
//     3 m cliff at the field rim, where paint crossing a heightfield step is a wall, not paint.

const DECALS_URL = './assets/track/decals.json';

// ------------------------------------------------------- boot: the paint is part of it ----
//
// THE ATLAS PNGs ARE ON THE CRITICAL PATH. This layer used to be built inside the arena's
// `ready` but NOT awaited by the boot (main.ts passed `deferDecals`), so the player went into the
// menu and could start a run with the track still unpainted: the paint appeared whenever the
// 4-11 MB of atlas PNGs (per track, in assets/tracks/<id>/tex/atlas_*.png) happened to land —
// measured 700 ms after the splash on a warm desktop load, seconds on a cold phone link. The
// user's report was exactly that: "I can load into the game before the texture of the paint for
// the track loads in".
//
// So the download is now:
//   * STARTED EARLY (`preloadTrackDecals`, called from main.ts while the arena is still
//     building) so it overlaps terrain.json, the props and the colliders instead of queueing
//     behind them;
//   * READ AS A STREAM, so the splash can show real byte progress ("loading track paint 2/2 —
//     47 %") and the watchdog gets a hard beat per percent — a stalled request still banners at
//     its 15 s quiet window;
//   * DECODED (await img.decode()) and, in main.ts, uploaded to the GPU (`renderer.initTexture`)
//     before the boot declares itself ready;
//   * AWAITED by the boot through `arena.ready` (main.ts passes `deferDecals: false`).
//
// A FAILED ATLAS IS NOT A FAILED BOOT: one atlas that 404s loses that atlas' ribbons, logs one
// `[decals] ` warning and the rest of the track still paints; a bad decals.json drops the paint
// layer to the same warning (arena catches it) and the game plays on bare dirt.

/** How far the splash's bar may travel while the paint streams, from wherever the boot is. */
const BAR_SPAN = 6;

/** How long to wait for the browser's own pre-decode before using the element as-is (ms). */
const DECODE_WAIT_MS = 250;

interface DecalPreload {
  doc: Promise<DecalDoc>;
  textures: Promise<(THREE.Texture | null)[]>;
}
/** One preload per decals.json (module-level, so main.ts' early start and the arena's build
 *  share ONE download). */
const preloads = new Map<string, DecalPreload>();

/**
 * Fetch decals.json and the atlas PNGs, reporting into the splash. Returns immediately; the
 * promises live in `preloads` for `buildTrackDecals` to pick up. Never rejects — a failure is
 * reported by `buildTrackDecals` when it consumes the doc.
 */
export function preloadTrackDecals(url: string = DECALS_URL, label = 'loading track paint'): void {
  ensurePreload(url, label);
}

function ensurePreload(url: string, label = 'loading track paint'): DecalPreload {
  const hit = preloads.get(url);
  if (hit) return hit;
  const doc = (async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`[decals] ${url} -> ${res.status} ${res.statusText}`);
    return (await res.json()) as DecalDoc;
  })();
  // the paint stage: how many bytes of the atlas set have landed, across all atlases. The bar
  // moves inside a 6-point window from wherever the boot currently is (it never goes backwards:
  // bootBar() is monotonic), so the splash visibly creeps while 8-15 MB of PNG stream in.
  const sizes: number[] = [];
  const loaded: number[] = [];
  let lastShare = -1;
  let lastAt = 0;
  const report = (i: number, got: number, total: number): void => {
    sizes[i] = total;
    loaded[i] = got;
    let sumTotal = 0, sumLoaded = 0;
    for (let k = 0; k < sizes.length; k++) {
      const s = sizes[k] || 0;
      sumTotal += s;
      sumLoaded += Math.min(loaded[k] || 0, s || loaded[k] || 0);
    }
    const pct = sumTotal > 0 ? Math.min(1, sumLoaded / sumTotal) : 0;
    const share = Math.round(pct * 100);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // one update per whole percent, at most ~8 a second: the label names the percent the player
    // is waiting on, and every one of them is a HARD beat (bytes really landed) so a slow stream
    // can never be mistaken for a hang while a stalled one stops beating altogether
    if (share === lastShare || now - lastAt < 120) return;
    lastShare = share;
    lastAt = now;
    bootBar(bootStageBase() + BAR_SPAN * pct, `${label} · ${share} %`);
  };
  const textures = doc.then((d) => Promise.all(d.atlas.images.map((im, i) =>
    decodeAtlasTexture(im.url, (got, total) => report(i, got, total))
      .then((tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 8;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        return tex as THREE.Texture | null;
      })
      .catch((e) => {
        // ONE clear line per lost atlas. This atlas' ribbons are dropped; the track still paints
        // with the other one and the boot completes.
        console.warn('[decals] atlas texture failed, that part of the paint layer is skipped', {
          url: im.url, error: String((e && (e.message || e)) || e).slice(0, 200),
        });
        return null;
      }))));
  const entry: DecalPreload = { doc, textures };
  preloads.set(url, entry);
  return entry;
}

/**
 * One atlas PNG: streamed (so the splash can count bytes), then decoded through an
 * HTMLImageElement.
 *
 * NOT an ImageBitmap on purpose: three uploads an ImageBitmap with UNPACK_FLIP_Y_WEBGL ignored
 * (the WebGL spec excludes it for that source type), and this layer's UVs depend on three's
 * flipY upload — the same path `THREE.TextureLoader` uses. `img.decode()` is awaited so the
 * pixels are decoded BEFORE the GPU upload instead of stalling a later frame.
 */
async function decodeAtlasTexture(
  url: string, onBytes: (loaded: number, total: number) => void,
): Promise<THREE.Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${res.statusText}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const parts: BlobPart[] = [];
  let loaded = 0;
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      parts.push(value as unknown as BlobPart);
      loaded += value.byteLength;
      bootBytes(url, loaded);              // soft beat + the boot's byte counter
      onBytes(loaded, total);              // hard beat + the visible bar when the % moves
    }
  } else {
    const buf = await res.arrayBuffer();
    parts.push(buf);
    loaded = buf.byteLength;
    bootBytes(url, loaded);
    onBytes(loaded, total);
  }
  const blob = new Blob(parts, { type: res.headers.get('content-type') || 'image/png' });
  const objUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(`${url}: the atlas image could not be decoded`));
      img.src = objUrl;
    });
    if (typeof img.decode === 'function') {
      // BOUNDED, not awaited: on a page that is still fetching ~100 other resources, an image
      // element that is not in the document can leave img.decode() pending FOREVER — measured
      // here: both atlases reached `onload` (2048x1024) and `decode()` never settled, so the
      // boot sat at its last percent ("loading track paint · 83 %") on a promise that never
      // resolved. The element holds its pixels after onload regardless; the thing that really
      // has to happen is the GPU upload, and main.ts forces that with renderer.initTexture.
      // So give the pre-decode a moment and move on.
      await Promise.race([
        img.decode().catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, DECODE_WAIT_MS)),
      ]);
    }
    return new THREE.Texture(img);
  } finally {
    // the element keeps its pixels; the blob URL has done its job
    try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ }
  }
}

/** Flatness tolerance of one ribbon quad (m): split it across the width until its own patch of
 *  dirt is inside this. 2 cm is below the paint's own texel size (0.6-2.5 cm) at every range the
 *  chase camera sees, so the split never shows as a crease. */
const DRAPE_EPS = 0.02;
/** Never split a strip narrower than this (m) - a 0.8 m chalk line is one strip, and below the
 *  0.75 m terrain cell a finer strip follows nothing the height map has. */
const DRAPE_MIN_STRIP = 0.75;
/** ...and never into more than this many strips per spine quad. */
const DRAPE_MAX_STRIPS = 16;
const DRAPE_MAX_DEPTH = Math.log2(DRAPE_MAX_STRIPS);

/**
 * Paint ribbons are draped once, on the undug height field. A rut dug under them leaves that
 * sheet as a lid: the camera sees flat paint and only the berms poke through. `followPaintHeight`
 * drops just the vertices in the dirty rect onto the new triangles and fades the ones in the
 * floor, so the ripped paint does not hide the concrete. No extra draw call.
 */
const PAINT_CELL = 2;
interface PaintSheet {
  pos: Float32Array;
  col: Float32Array;
  posAttr: THREE.BufferAttribute;
  colAttr: THREE.BufferAttribute;
  alpha0: Float32Array;
  /** 0..1, how much a tyre has already rubbed this vertex out. Stays after the truck leaves. */
  wear: Float32Array;
  /** 1 once the vertex has been kicked sideways so a scuffed line looks broken, not just faint. */
  torn: Uint8Array;
  ox: number;
  oz: number;
  cols: number;
  rows: number;
  cell: number;
  head: Int32Array;
  next: Int32Array;
  lift: number;
}
let paintSheets: PaintSheet[] = [];

/** 0 on undug / berm, 1 once the floor is deep enough that the paint should be gone. */
const paintFade = (dig: number): number => {
  const t = (dig - 0.045) / 0.12;
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const s = t * t * (3 - 2 * t);
  return s;
};

function indexPaintSheet(geo: THREE.BufferGeometry, lift: number): void {
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const colAttr = geo.getAttribute('color') as THREE.BufferAttribute;
  posAttr.setUsage(THREE.DynamicDrawUsage);
  colAttr.setUsage(THREE.DynamicDrawUsage);
  const pos = posAttr.array as Float32Array;
  const col = colAttr.array as Float32Array;
  const n = posAttr.count;
  const alpha0 = new Float32Array(n);
  const wear = new Float32Array(n);
  const torn = new Uint8Array(n);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    alpha0[i] = col[i * 4 + 3];
    const x = pos[i * 3], z = pos[i * 3 + 2];
    if (x < minX) minX = x;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (z > maxZ) maxZ = z;
  }
  const cell = PAINT_CELL;
  const ox = minX - cell;
  const oz = minZ - cell;
  const cols = Math.max(1, Math.ceil((maxX - ox) / cell) + 2);
  const rows = Math.max(1, Math.ceil((maxZ - oz) / cell) + 2);
  const head = new Int32Array(cols * rows);
  head.fill(-1);
  const next = new Int32Array(n);
  next.fill(-1);
  for (let i = 0; i < n; i++) {
    const cx = Math.floor((pos[i * 3] - ox) / cell);
    const cz = Math.floor((pos[i * 3 + 2] - oz) / cell);
    if (cx < 0 || cz < 0 || cx >= cols || cz >= rows) continue;
    const c = cz * cols + cx;
    next[i] = head[c];
    head[c] = i;
  }
  paintSheets.push({
    pos, col, posAttr, colAttr, alpha0, wear, torn, ox, oz, cols, rows, cell, head, next, lift,
  });
}

function pushRanges(attr: THREE.BufferAttribute, verts: number[], item: number): void {
  if (!verts.length) return;
  let start = verts[0];
  let end = verts[0];
  const flush = (): void => {
    attr.addUpdateRange(start * item, (end - start + 1) * item);
  };
  for (let k = 1; k < verts.length; k++) {
    const v = verts[k];
    if (v <= end + 8) end = v;
    else { flush(); start = v; end = v; }
  }
  flush();
}

/**
 * Re-seat ribbon vertices inside the world rect onto the live dirt (rut included).
 * Only the buckets the rect touches are walked — not the whole track, not every frame
 * unless a rut is actually dirty. `sample` is the drawn triangle, not the original drape.
 */
export function followPaintHeight(
  minX: number, maxX: number, minZ: number, maxZ: number,
  sample: (x: number, z: number) => { y: number; dig: number },
): void {
  if (!paintSheets.length) return;
  const pad = 1;
  const x0 = minX - pad, x1 = maxX + pad, z0 = minZ - pad, z1 = maxZ + pad;
  for (let s = 0; s < paintSheets.length; s++) {
    const sh = paintSheets[s];
    let i0 = Math.floor((x0 - sh.ox) / sh.cell);
    let i1 = Math.floor((x1 - sh.ox) / sh.cell);
    let j0 = Math.floor((z0 - sh.oz) / sh.cell);
    let j1 = Math.floor((z1 - sh.oz) / sh.cell);
    if (i0 < 0) i0 = 0;
    if (j0 < 0) j0 = 0;
    if (i1 >= sh.cols) i1 = sh.cols - 1;
    if (j1 >= sh.rows) j1 = sh.rows - 1;
    if (i1 < i0 || j1 < j0) continue;
    const touched: number[] = [];
    const pos = sh.pos, col = sh.col;
    for (let j = j0; j <= j1; j++) {
      const row = j * sh.cols;
      for (let i = i0; i <= i1; i++) {
        for (let v = sh.head[row + i]; v >= 0; v = sh.next[v]) {
          const x = pos[v * 3], z = pos[v * 3 + 2];
          if (x < x0 || x > x1 || z < z0 || z > z1) continue;
          const sm = sample(x, z);
          const y = sm.y + sh.lift;
          let w = sh.wear[v];
          // Any real tyre mark rubs the chalk. A cruise scuffs it. A deep rut takes it out.
          if (sm.dig > 0.008) {
            const hit = Math.min(0.78, 0.36 + sm.dig * 3.0);
            if (hit > w) w = hit;
            sh.wear[v] = w;
          }
          if (w >= 0.22 && sh.torn[v] === 0) {
            sh.torn[v] = 1;
            pos[v * 3] += (((v * 17) % 9) - 4) * 0.016;
            pos[v * 3 + 2] += (((v * 13) % 9) - 4) * 0.016;
          }
          const a = sh.alpha0[v] * (1 - Math.max(paintFade(sm.dig), w));
          const ySame = Math.abs(pos[v * 3 + 1] - y) < 0.004;
          const aSame = Math.abs(col[v * 4 + 3] - a) < 0.015;
          if (ySame && aSame) continue;
          pos[v * 3 + 1] = y;
          col[v * 4 + 3] = a;
          touched.push(v);
        }
      }
    }
    if (!touched.length) continue;
    touched.sort((p, q) => p - q);
    pushRanges(sh.posAttr, touched, 3);
    pushRanges(sh.colAttr, touched, 4);
    sh.posAttr.needsUpdate = true;
    sh.colAttr.needsUpdate = true;
  }
}

export interface TrackDecalOpts {
  /** The shared terrain grid: ribbons are draped onto it, so pass it AFTER terrain.json loaded. */
  grid: TerrainGrid;
  /** Road list written by tools/convert_decals.py. */
  url?: string;
  /** Height above the terrain surface (metres) - keeps the ribbons clear of the dirt mesh. */
  yOffset?: number;
  /** Hard cap on one atlas' triangles (the layer is 2 atlases). */
  maxTriangles?: number;
  /** Target spine sample spacing in metres. */
  step?: number;
  /** Anisotropy for the atlas (the dirt map is authored at 8; the quality preset caps it). */
  anisotropy?: number;
  /** Log a one-line summary (default true). */
  log?: boolean;
}

export interface TrackDecalResult {
  group: THREE.Group;
  meshes: THREE.Mesh[];
  /** The atlas textures that made it in (null per atlas that failed) — main.ts uploads these. */
  atlasTextures: (THREE.Texture | null)[];
  /** Splines that produced geometry. */
  roads: number;
  /** Splines dropped because they were degenerate or over budget. */
  skipped: number;
  triangles: number;
  vertices: number;
  /** Draw calls this layer adds (one per atlas that got geometry). */
  drawCalls: number;
  byAtlas: { url: string; roads: number; triangles: number }[];
}

interface DecalDoc {
  atlas: {
    tile: number; cols: number; rows: number; pad: number;
    images: { url: string; w: number; h: number }[];
  };
  tiles: { name: string; atlas: number; col: number; row: number; px?: number }[];
  materials: Record<string, { tile: number; tint: number[] }>;
  roadCount: number;
  roads: { m: string; p: number; t: number | null; f: number[]; w: number[]; n: number[]; g: string }[];
}

/** One spine sample of a ribbon: world x/z, full width, unit lateral ("right"), arc length. */
interface Ring { x: number; z: number; w: number; rx: number; rz: number; s: number; }

interface Acc {
  pos: number[]; nrm: number[]; uv: number[]; col: number[];
  idx: number[]; verts: number; tris: number; roads: number;
}

/**
 * Build the track's paint layer and add it to the scene. Safe to call once; returns counts so
 * the headless checks can assert the paint actually landed.
 */
export async function buildTrackDecals(
  scene: THREE.Scene, opts: TrackDecalOpts,
): Promise<TrackDecalResult> {
  const grid = opts.grid;
  const yOffset = opts.yOffset ?? 0.04;
  const maxTris = opts.maxTriangles ?? 90000;
  const step = opts.step ?? 0.9;
  const aniso = opts.anisotropy ?? 8;
  const url = opts.url ?? DECALS_URL;
  paintSheets = [];

  // decals.json + the atlas PNGs come from the shared preload (main.ts starts it while the
  // arena is still building, so this is usually a promise that is already settling). The doc is
  // required — without it there is no paint layer at all and the caller logs it. The TEXTURES are
  // not: an atlas that failed is null here, its ribbons are dropped and the other atlas still
  // paints the track.
  const pre = ensurePreload(url);
  const doc = await pre.doc;
  const textures = await pre.textures;
  for (const t of textures) {
    if (!t) continue;
    t.anisotropy = aniso;
    t.needsUpdate = true;
  }

  const tile = doc.atlas.tile;
  const pad = doc.atlas.pad;
  // tile index -> the UV rectangle of its art inside its atlas sheet, V flipped for three.
  // `px` is the tile's own pixel size: a level with few (base, opacity) pairs packs 1024 px art
  // into the same 2048-wide sheet, older decals.json files have no px and fall back to the
  // sheet's nominal tile size.
  const rect: { atlas: number; u0: number; u1: number; v0: number; v1: number }[] = doc.tiles.map((tl) => {
    const im = doc.atlas.images[tl.atlas];
    const px = tl.px ?? tile;
    const x0 = tl.col * px + pad, x1 = (tl.col + 1) * px - pad;
    const y0 = tl.row * px + pad, y1 = (tl.row + 1) * px - pad;
    return {
      atlas: tl.atlas,
      u0: x0 / im.w, u1: x1 / im.w,
      v0: 1 - y1 / im.h, v1: 1 - y0 / im.h,
    };
  });

  const accs: Acc[] = doc.atlas.images.map(() => ({
    pos: [], nrm: [], uv: [], col: [], idx: [], verts: 0, tris: 0, roads: 0,
  }));

  let skipped = 0;
  for (const road of doc.roads) {
    const mat = doc.materials[road.m];
    const tr = mat ? rect[mat.tile] : null;
    const acc = tr ? accs[tr.atlas] : null;
    if (!mat || !tr || !acc) { skipped++; continue; }

    const rings = spine(road, step);
    if (rings.length < 2) { skipped++; continue; }
    const total = rings[rings.length - 1].s;
    if (total < 0.05) { skipped++; continue; }

    // V tiling: one tile per textureLength metres; a road that does not set textureLength gets
    // BeamNG's documented default (10 m - "textureLength: Length in meters before the material
    // texture repeats", default 10.0), not a width-derived guess: the level's explicit values
    // are 8-15 m on 5-12 m wide swaths, i.e. the texture is stretched ALONG the road on purpose.
    const tl = road.t && road.t > 0.2 ? road.t : 10;
    const split = splitAtTileBounds(rings, tl);

    // A road that does not fit the budget is rolled back whole (the cross split makes the
    // triangle count a result of the drape, not a formula, so it is measured, not predicted).
    const mark = { pos: acc.pos.length, nrm: acc.nrm.length, uv: acc.uv.length,
      col: acc.col.length, idx: acc.idx.length, verts: acc.verts, tris: acc.tris };

    const [f0, f1] = [road.f?.[0] ?? 0, road.f?.[1] ?? 0];
    const cr = mat.tint[0], cg = mat.tint[1], cb = mat.tint[2];

    // rings already carry U across the width and V inside one tile; every spine quad is draped
    // on its own (the V wrap is guaranteed by splitAtTileBounds), split across the width until
    // the dirt under it is flat to DRAPE_EPS
    for (let i = 0; i + 1 < split.length; i++) {
      drapeQuad(acc, split[i], split[i + 1], tl, tr, cr, cg, cb, grid, yOffset, total, f0, f1);
    }
    if (acc.tris > maxTris) {
      acc.pos.length = mark.pos; acc.nrm.length = mark.nrm; acc.uv.length = mark.uv;
      acc.col.length = mark.col; acc.idx.length = mark.idx;
      acc.verts = mark.verts; acc.tris = mark.tris;
      skipped++;
      continue;
    }
    acc.roads++;
  }

  const group = new THREE.Group();
  group.name = 'trackDecals';
  const meshes: THREE.Mesh[] = [];
  const byAtlas: TrackDecalResult['byAtlas'] = [];
  let triangles = 0, vertices = 0, roads = 0;

  for (let a = 0; a < accs.length; a++) {
    const acc = accs[a];
    if (acc.verts === 0) continue;
    // no texture for this atlas (it failed to load): its ribbons are dropped rather than drawn
    // white, and the warning was already logged once by the preload
    if (!textures[a]) { skipped += acc.roads; continue; }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(acc.nrm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(acc.col, 4));   // rgb = tint, a = fade
    geo.setIndex(acc.verts > 65535 ? new THREE.Uint32BufferAttribute(acc.idx, 1)
                                   : new THREE.Uint16BufferAttribute(acc.idx, 1));
    geo.computeBoundingSphere();
    // A rut drops these verts by up to ~0.3 m. The sphere was fit to the undug drape.
    if (geo.boundingSphere) geo.boundingSphere.radius += 0.55;
    indexPaintSheet(geo, yOffset);

    const mat = new THREE.MeshStandardMaterial({
      map: textures[a],
      transparent: true,
      depthWrite: false,
      // the mask is in the alpha channel: discarding the near-zero tail saves a lot of fill
      alphaTest: 0.006,
      vertexColors: true,
      roughness: 0.94,
      metalness: 0.0,
      side: THREE.FrontSide,
      // sit on top of the terrain's depth values without touching the terrain material
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `trackDecals:${a}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    // atlas 0 is the paint/chalk family: draw it after the dirt marks so paint reads on top
    mesh.renderOrder = a === 0 ? 2 : 1;
    mesh.frustumCulled = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
    meshes.push(mesh);
    triangles += acc.tris;
    vertices += acc.verts;
    roads += acc.roads;
    byAtlas.push({ url: doc.atlas.images[a].url, roads: acc.roads, triangles: acc.tris });
  }

  scene.add(group);
  const result: TrackDecalResult = {
    group, meshes, atlasTextures: textures.slice(), roads, skipped, triangles, vertices,
    drawCalls: meshes.length, byAtlas,
  };
  // debug / verification handle (the headless checks read this)
  (globalThis as any).__MJ_DECALS = result;
  if (opts.log !== false) {
    console.info(`[decals] ${roads} paint splines, ${meshes.length} draw calls, `
      + `${triangles} tris, ${vertices} verts, ${skipped} skipped`
      + `${textures.some((t) => !t) ? ' (an atlas texture failed)' : ''}`);
  }
  // the paint is on the track: beat the watchdog with the real result, so the failure text (if
  // anything after this hangs) names the paint layer honestly
  bootBar(bootBarPct() + 1, `track paint in (${roads} splines, ${meshes.length} draw calls)`);
  return result;
}

// ------------------------------------------------------------------- geometry ----

/** Resample a DecalRoad polyline into evenly spaced rings with miter-corrected lateral vectors. */
function spine(road: { n: number[]; w: number[] }, step: number): Ring[] {
  const N = Math.min(road.w.length, Math.floor(road.n.length / 3));
  if (N < 2) return [];
  const xs: number[] = [], zs: number[] = [];
  for (let i = 0; i < N; i++) { xs.push(road.n[i * 3]); zs.push(road.n[i * 3 + 2]); }

  // per-segment unit direction, then a per-node tangent = normalised average of its two segments
  const segT: [number, number][] = [];
  for (let i = 0; i + 1 < N; i++) {
    const dx = xs[i + 1] - xs[i], dz = zs[i + 1] - zs[i];
    const L = Math.hypot(dx, dz);
    segT.push(L > 1e-6 ? [dx / L, dz / L] : [1, 0]);
  }
  const nodeT: [number, number][] = [];
  for (let i = 0; i < N; i++) {
    const a = segT[Math.max(0, i - 1)], b = segT[Math.min(segT.length - 1, i)];
    let tx = a[0] + b[0], tz = a[1] + b[1];
    const L = Math.hypot(tx, tz) || 1;
    nodeT.push([tx / L, tz / L]);
  }

  const rings: Ring[] = [];
  let s = 0;
  for (let i = 0; i + 1 < N; i++) {
    const x0 = xs[i], z0 = zs[i], x1 = xs[i + 1], z1 = zs[i + 1];
    const w0 = road.w[i], w1 = road.w[i + 1];
    const t0 = nodeT[i], t1 = nodeT[i + 1];
    const L = Math.hypot(x1 - x0, z1 - z0);
    if (L < 1e-4) continue;
    const segs = Math.max(1, Math.ceil(L / step));
    for (let k = 0; k < segs; k++) {
      const u = k / segs;
      let tx = t0[0] + (t1[0] - t0[0]) * u, tz = t0[1] + (t1[1] - t0[1]) * u;
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl; tz /= tl;
      rings.push({
        x: x0 + (x1 - x0) * u, z: z0 + (z1 - z0) * u,
        w: w0 + (w1 - w0) * u,
        rx: -tz, rz: tx,                       // lateral = tangent x up
        s,
      });
      s += L / segs;
    }
  }
  if (!rings.length) return [];
  const i = N - 1;
  rings.push({ x: xs[i], z: zs[i], w: road.w[i], rx: -nodeT[i][1], rz: nodeT[i][0], s });
  return rings;
}

/** Insert a ring exactly at every tile boundary so no triangle straddles a V wrap. */
function splitAtTileBounds(rings: Ring[], tl: number): Ring[] {
  const out: Ring[] = [rings[0]];
  for (let i = 1; i < rings.length; i++) {
    const a = out[out.length - 1], b = rings[i];
    let k = Math.floor(a.s / tl) + 1;
    while (k * tl < b.s - 1e-6) {
      const sB = k * tl;
      const u = (sB - a.s) / (b.s - a.s);
      let rx = a.rx + (b.rx - a.rx) * u, rz = a.rz + (b.rz - a.rz) * u;
      const L = Math.hypot(rx, rz) || 1;
      rx /= L; rz /= L;
      out.push({
        x: a.x + (b.x - a.x) * u, z: a.z + (b.z - a.z) * u,
        w: a.w + (b.w - a.w) * u, rx, rz, s: sB,
      });
      k++;
    }
    out.push(b);
  }
  return out;
}

/** Emit one spine quad (rings A..B) draped onto the terrain, split across the road until the
 *  dirt under it is flat to DRAPE_EPS. Vertices are per quad (a quad that splits needs its own
 *  grid), which is ~1.2 vertices per triangle - the vertex buffer is still a few MB. */
function drapeQuad(
  acc: Acc, A: Ring, B: Ring, tl: number,
  tr: { u0: number; u1: number; v0: number; v1: number },
  cr: number, cg: number, cb: number,
  grid: TerrainGrid, yOffset: number, total: number, f0: number, f1: number,
): void {
  const vSpan = tr.v1 - tr.v0;
  const uSpan = tr.u1 - tr.u0;
  const width = 0.5 * (A.w + B.w);
  // V inside the tile. BeamNG is a D3D engine: its v = distance/textureLength with v = 0 at the
  // FIRST node sampling the image's TOP row. three.js uploads with flipY, so the tile's top edge
  // is `tr.v1`: the spline start must use v1 and walk DOWN to v0 (or every directional decal is
  // mirrored along the road - Las Vegas's Monster Jam logo came out with its triangle apex at the
  // spline start = upside down).
  const vA = tr.v1 - clamp01(A.s / tl - Math.floor(A.s / tl)) * vSpan;
  const vB = tr.v1 - clamp01(B.s / tl - Math.floor(B.s / tl)) * vSpan;
  const aA = fadeAlpha(A.s, total, f0, f1);
  const aB = fadeAlpha(B.s, total, f0, f1);
  // deepest split that still leaves DRAPE_MIN_STRIP wide strips (and DRAPE_MAX_STRIPS at most)
  const maxStrips = Math.min(DRAPE_MAX_STRIPS, Math.max(1, Math.floor(width / DRAPE_MIN_STRIP)));
  const maxDepth = Math.min(DRAPE_MAX_DEPTH, Math.log2(Math.max(1, 2 ** Math.floor(Math.log2(maxStrips)))));

  // lateral position of parameter t (0 = left edge, 1 = right edge) on a ring
  const px = (r: Ring, t: number): number => r.x + r.rx * r.w * (t - 0.5);
  const pz = (r: Ring, t: number): number => r.z + r.rz * r.w * (t - 0.5);
  const hAt = (r: Ring, t: number): number => terrainHeightAt(grid, px(r, t), pz(r, t));

  // Cross-section columns of this quad, left to right: t plus the dirt height at both rings.
  // The recursion fills them; neighbours share the column they have in common, so a quad that
  // splits into M strips is 2(M+1) vertices, not 4M.
  const ct: number[] = [], chA: number[] = [], chB: number[] = [];

  const split = (t0: number, t1: number, hA0: number, hA1: number, hB0: number, hB1: number,
    depth: number): void => {
    if (depth < maxDepth) {
      // the bilinear patch of the 4 corners predicts the centre and both edge midpoints; if the
      // dirt there is further off than DRAPE_EPS, this quad still spans a crease -> split it
      const tm = 0.5 * (t0 + t1);
      const hAm = hAt(A, tm), hBm = hAt(B, tm);
      const devA = Math.abs(hAm - 0.5 * (hA0 + hA1));
      const devB = Math.abs(hBm - 0.5 * (hB0 + hB1));
      const cxp = 0.25 * (px(A, t0) + px(A, t1) + px(B, t0) + px(B, t1));
      const czp = 0.25 * (pz(A, t0) + pz(A, t1) + pz(B, t0) + pz(B, t1));
      const devC = Math.abs(terrainHeightAt(grid, cxp, czp) - 0.25 * (hA0 + hA1 + hB0 + hB1));
      if (Math.max(devA, devB, devC) > DRAPE_EPS) {
        split(t0, tm, hA0, hAm, hB0, hBm, depth + 1);
        split(tm, t1, hAm, hA1, hBm, hB1, depth + 1);
        return;
      }
    }
    ct.push(t0); chA.push(hA0); chB.push(hB0);
  };

  const hA0 = hAt(A, 0), hA1 = hAt(A, 1), hB0 = hAt(B, 0), hB1 = hAt(B, 1);
  split(0, 1, hA0, hA1, hB0, hB1, 0);
  ct.push(1); chA.push(hA1); chB.push(hB1);

  const n = ct.length;
  if (n < 2) return;
  const base = acc.verts;
  for (let j = 0; j < n; j++) {
    const t = ct[j], u = tr.u0 + t * uSpan;
    // +right at ring A, +right at ring B -> the strip winding below faces up
    acc.pos.push(px(A, t), chA[j] + yOffset, pz(A, t));
    acc.pos.push(px(B, t), chB[j] + yOffset, pz(B, t));
    acc.nrm.push(0, 1, 0, 0, 1, 0);
    acc.uv.push(u, vA, u, vB);
    // BeamNG's start/end fade, applied as vertex alpha
    acc.col.push(cr, cg, cb, aA, cr, cg, cb, aB);
  }
  for (let j = 0; j + 1 < n; j++) {
    const aL = base + j * 2, bL = aL + 1, aR = aL + 2, bR = aL + 3;
    acc.idx.push(aR, bR, aL, bR, bL, aL);
  }
  acc.verts += n * 2;
  acc.tris += (n - 1) * 2;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** BeamNG's start/end fade as a vertex alpha in 0..1. */
function fadeAlpha(s: number, total: number, f0: number, f1: number): number {
  let a = 1;
  if (f0 > 0) a *= Math.min(1, s / f0);
  if (f1 > 0) a *= Math.min(1, (total - s) / f1);
  return a;
}
