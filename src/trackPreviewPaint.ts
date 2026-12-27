/**
 * src/trackPreviewPaint.ts — the PAINT layer of the track-picker previews (src/trackPreview.ts).
 *
 * The preview cards used to show bare dirt relief + a stadium ring, so a racing layout and a
 * freestyle layout of the same place looked identical. This module puts the track's real paint
 * (the decal layer: logos, chalk lines, yellow/blue ramp decks, racing lanes) onto the preview
 * dirt, from the SAME data the game renders — `public/assets/tracks/<id>/decals.json` + the
 * atlas PNGs beside it, written by `tools/convert_decals.py` and consumed in game by
 * `src/trackDecals.ts`. No new assets, no re-bake.
 *
 * What it is, and is not:
 *
 *   CHEAP SUBSET.  src/trackDecals.ts builds ribbons for all 300-900 splines and merges them
 *   into 2 draw calls, one per atlas, draped on the full-resolution height field with a
 *   cross-road split (measured 46k-80k triangles). A 90 px thumbnail needs none of that:
 *     * only the PAINT FAMILY is drawn — tiles named paint / chalk / logo / star / water; the
 *       dirt/tyre-mark family (dirt, mttreads, facewear, tiretrack) is dropped. The paint
 *       family is what makes a layout recognisable; the dirt marks are dark and subtle and at
 *       thumbnail size they only smear the relief.
 *     * no resampling spine, no cross-road drape split: one ring per DecalRoad node (the level's
 *       own 1-5 m nodes), vertices draped on the DECIMATED preview grid (src/trackPreview.ts'
 *       own ~44-sample grid, sampled with the same diagonal split the preview mesh uses, so the
 *       paint lies exactly on the rendered surface). ~1.5k-3k triangles, hard-capped.
 *     * ONE texture per preview: the atlases the selected tiles actually live in are
 *       downscaled and composited into one <= 512 px sheet (an in-game atlas is 2048x1024 to
 *       2048x4096 = 8-32 MB of VRAM each; the composite is <= 1 MB). Tiles that live in an
 *       atlas which failed to load are dropped, exactly like the game's per-atlas fallback.
 *     * the BeamNG start/end fade is dropped (vertex alpha) so the colour attribute is 3 floats.
 *   ONE EXTRA DRAW CALL per preview (2 -> 3) and one small texture, cached across opens only
 *   for the parsed JSON (the GPU texture dies with the preview's renderer, which is disposed on
 *   close — see TrackPreviewStage.release()).
 *
 * COLOUR.  The tint is written into the vertex colours AS AUTHORED (sRGB numbers) and the atlas
 * texture is tagged SRGBColorSpace — the identical path src/trackDecals.ts takes in the game
 * (raw `materials[...].tint` into the `color` attribute, `tex.colorSpace = SRGBColorSpace`).
 * Do NOT convert the tint to linear here: the notes are explicit that the paint tint is already
 * sRGB and that multiplying it in linear space bleaches the arena.
 *
 * GRACEFUL.  No decals.json, a JSON that will not parse, no paint-family tiles, no atlas image,
 * a hung request (bounded by a timeout so a stalled card can never hold the load queue): every
 * one of those resolves to `null` and the card keeps exactly what it showed before — relief +
 * bowl. Nothing is thrown to the caller.
 */
import * as THREE from 'three';
import { decalsUrl } from './tracks';

// ---------------------------------------------------------------- budget + shape

/** Long side of the composited preview atlas, px. An in-game atlas is 2048 px on its short side
 *  and up to 4096 on its long one; 1/4 of that still gives every tile 32-128 px, which is more
 *  than a 90 px thumbnail can show, and costs <= 1 MB of VRAM instead of 8-32 MB. */
const PREVIEW_ATLAS_PX = 512;
/** Hard cap on one preview's paint geometry (the whole layer, all atlas groups merged). */
const MAX_TRIS = 26000;
/** Lift above the preview dirt, in preview units (the relief is already gain-exaggerated). */
const Y_OFFSET = 0.22;
/** Below this a paint ribbon covers less than a pixel of the thumbnail and the line (a 0.8 m
 *  chalk dash is 0.5 px on a 165 m arena drawn 110 px wide) simply disappears into the dirt's
 *  own mip. Widening it to span/80 keeps the LAYOUT readable, which is what the cards are for. */
const MIN_WIDTH_PX = 80;
/** A request that never settles must not pin the preview's load queue. */
const JSON_TIMEOUT_MS = 12000;
const IMG_TIMEOUT_MS = 15000;
/** Parsed decals.json documents kept in memory (30-125 kB each; no GPU cost). */
const DOC_CACHE_MAX = 8;

/** Tiles that ARE the paint: logos, chalk, painted decks, lanes, puddles. */
const PAINT_TILE = /paint|chalk|logo|star|water/i;
/** ...minus the dirt/tyre-mark family, which is noise at thumbnail size. */
const DIRT_TILE = /dirt|tread|facewear|tire/i;

// ---------------------------------------------------------------- decals.json shape

interface DecalAtlasImage { url: string; w: number; h: number }
interface DecalTile { name: string; atlas: number; col: number; row: number; px?: number }
interface DecalMat { tile: number; tint: number[] }
interface DecalRoad { m: string; p?: number; t: number | null; f?: number[]; w: number[]; n: number[]; g?: string }
interface DecalDoc {
  atlas: { tile: number; cols: number; rows: number; pad: number; images: DecalAtlasImage[] };
  tiles: DecalTile[];
  materials: Record<string, DecalMat>;
  roads: DecalRoad[];
}

/** The decimated preview grid (positions as src/trackPreview.ts builds them). */
export interface PaintGrid {
  n: number; m: number;
  x0: number; z0: number; dx: number; dz: number;
  heights: Float32Array;
  /** Relief gain the preview mesh applies to the heights. */
  gain: number;
  /** World centre the preview mesh subtracts (so paint and dirt share one origin). */
  cx: number; cz: number;
}

export interface PaintLayerStats {
  /** Paint-family splines that produced geometry. */
  roads: number;
  /** Paint-family splines in the document (roads - drawn = dropped as outside the footprint). */
  total: number;
  verts: number;
  tris: number;
  /** Atlases composited into the preview sheet. */
  atlases: number;
  /** Pixel size of the preview atlas (`WxH`). */
  px: string;
  /** Tile names that made it onto the sheet. */
  tiles: string[];
}

export interface PaintLayer {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshLambertMaterial;
  stats: PaintLayerStats;
}

// ---------------------------------------------------------------- the JSON (cached, small)

const docCache = new Map<string, Promise<DecalDoc | null>>();

function fetchJsonTimed(url: string): Promise<any | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: any): void => { if (done) return; done = true; resolve(v); };
    const timer = setTimeout(() => finish(null), JSON_TIMEOUT_MS);
    fetch(url)
      .then((res) => (res && res.ok ? res.json() : null))
      .then((j) => { clearTimeout(timer); finish(j); })
      .catch(() => { clearTimeout(timer); finish(null); });
  });
}

/** The track's decal document, fetched once and kept (parsed JSON only, no GPU). */
function decalDoc(id: string): Promise<DecalDoc | null> {
  const hit = docCache.get(id);
  if (hit) return hit;
  const job = fetchJsonTimed(decalsUrl(id)).then((j) => {
    const doc = j as DecalDoc | null;
    if (!doc || !doc.atlas || !Array.isArray(doc.tiles) || !doc.materials || !Array.isArray(doc.roads)) {
      docCache.delete(id);                       // a miss is not cached: a retry may succeed
      return null;
    }
    if (docCache.size >= DOC_CACHE_MAX) docCache.clear();
    return doc;
  }).catch(() => { docCache.delete(id); return null; });
  docCache.set(id, job);
  return job;
}

// ---------------------------------------------------------------- one preview atlas sheet

interface Rect { u0: number; u1: number; v0: number; v1: number }

function loadImageTimed(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: HTMLImageElement | null): void => { if (done) return; done = true; resolve(v); };
    const timer = setTimeout(() => finish(null), IMG_TIMEOUT_MS);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => { clearTimeout(timer); finish(img); };
    img.onerror = () => { clearTimeout(timer); finish(null); };
    img.src = url;
  });
}

interface Sheet { canvas: HTMLCanvasElement; w: number; h: number; rects: (Rect | null)[]; atlases: number[] }

/**
 * Downscale the atlases the selected tiles live in and pack them side by side in ONE canvas, so
 * the whole paint layer is one texture and one draw call. Returns null when no atlas decoded
 * (then the card keeps its bare relief).
 */
async function composeSheet(doc: DecalDoc, used: number[]): Promise<Sheet | null> {
  const imgs = doc.atlas.images;
  const loaded = await Promise.all(used.map((a) => {
    const im = imgs[a];
    if (!im || !im.url) return Promise.resolve({ a, img: null as HTMLImageElement | null });
    return loadImageTimed(im.url).then((img) => ({ a, img }));
  }));
  const good = loaded.filter((x) => !!x.img);
  if (!good.length) return null;

  // scale so the COMPOSITED sheet's long side stays inside PREVIEW_ATLAS_PX
  const sumW = good.reduce((s, x) => s + (imgs[x.a].w || 0), 0) || 1;
  const maxH = Math.max(...good.map((x) => imgs[x.a].h || 0)) || 1;
  const s = Math.min(PREVIEW_ATLAS_PX / sumW, PREVIEW_ATLAS_PX / maxH);
  const offX = new Map<number, number>();
  let w = 0;
  for (const g of good) {
    offX.set(g.a, w);
    w += Math.max(1, Math.round((imgs[g.a].w || 0) * s));
  }
  const h = Math.max(1, Math.round(maxH * s));

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(4, w);
  canvas.height = Math.max(4, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  for (const g of good) {
    const im = imgs[g.a];
    ctx.drawImage(g.img as HTMLImageElement, offX.get(g.a) || 0, 0,
      Math.max(1, Math.round(im.w * s)), Math.max(1, Math.round(im.h * s)));
  }

  // tile index -> its UV rect inside the COMPOSITE (V flipped: three uploads the canvas flipped)
  const pad = doc.atlas.pad || 0;
  const rects: (Rect | null)[] = doc.tiles.map((t) => {
    const im = imgs[t.atlas];
    const off = offX.get(t.atlas);
    if (!im || off === undefined) return null;            // that atlas failed to load
    const px = t.px ?? doc.atlas.tile;                    // older files have no per-tile px
    const x0 = off + (t.col * px + pad) * s;
    const x1 = off + ((t.col + 1) * px - pad) * s;
    const y0 = (t.row * px + pad) * s;
    const y1 = ((t.row + 1) * px - pad) * s;
    return {
      u0: x0 / canvas.width, u1: x1 / canvas.width,
      v0: 1 - y1 / canvas.height, v1: 1 - y0 / canvas.height,
    };
  });
  return { canvas, w: canvas.width, h: canvas.height, rects, atlases: good.map((g) => g.a) };
}

// ---------------------------------------------------------------- the ribs

interface Ring { x: number; z: number; w: number; rx: number; rz: number; s: number }

/**
 * One ring per DecalRoad node, with the miter-corrected lateral src/trackDecals.ts uses, so a
 * ribbon has the game's width and corner mitres. No resampling: the level's nodes are 1-5 m
 * apart and the preview's own grid cell is ~3 m.
 */
function ringsOf(road: DecalRoad, minW: number): Ring[] {
  const N = Math.min(road.w ? road.w.length : 0, Math.floor((road.n ? road.n.length : 0) / 3));
  if (N < 2) return [];
  const xs: number[] = [], zs: number[] = [];
  for (let i = 0; i < N; i++) { xs.push(Number(road.n[i * 3])); zs.push(Number(road.n[i * 3 + 2])); }
  const segT: Array<[number, number]> = [];
  for (let i = 0; i + 1 < N; i++) {
    const dx = xs[i + 1] - xs[i], dz = zs[i + 1] - zs[i];
    const L = Math.hypot(dx, dz);
    segT.push(L > 1e-6 ? [dx / L, dz / L] : [1, 0]);
  }
  const nodeT: Array<[number, number]> = [];
  for (let i = 0; i < N; i++) {
    const a = segT[Math.max(0, i - 1)], b = segT[Math.min(segT.length - 1, i)];
    let tx = a[0] + b[0], tz = a[1] + b[1];
    const L = Math.hypot(tx, tz) || 1;
    nodeT.push([tx / L, tz / L]);
  }
  const rings: Ring[] = [];
  let s = 0;
  for (let i = 0; i < N; i++) {
    const w = Math.max(minW, Number(road.w[i]) || 0);
    rings.push({ x: xs[i], z: zs[i], w, rx: -nodeT[i][1], rz: nodeT[i][0], s });
    if (i + 1 < N) s += Math.hypot(xs[i + 1] - xs[i], zs[i + 1] - zs[i]);
  }
  return rings;
}

/** Insert a ring exactly at every tile boundary so no quad straddles a V wrap (same rule as the
 *  game's splitAtTileBounds: without it a single quad smears the whole tile along the road). */
function splitAtTileBounds(rings: Ring[], tl: number): Ring[] {
  if (rings.length < 2) return rings;
  const out: Ring[] = [rings[0]];
  for (let i = 1; i < rings.length; i++) {
    const a = out[out.length - 1], b = rings[i];
    let k = Math.floor(a.s / tl) + 1;
    while (k * tl < b.s - 1e-6) {
      const sB = k * tl;
      const u = (sB - a.s) / Math.max(1e-6, b.s - a.s);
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

interface Acc {
  pos: number[]; uv: number[]; col: number[]; idx: number[];
  verts: number; tris: number; roads: number;
}

/**
 * Height sampler for the preview's decimated grid, matching the preview MESH (it triangulates
 * every cell along the a-d diagonal - see buildTerrainGeometry), so a ribbon vertex lands on the
 * rendered surface instead of on the bilinear patch above or below it.
 */
function makeSampler(g: PaintGrid): (wx: number, wz: number) => number {
  const { n, m, x0, z0, dx, dz, heights } = g;
  return (wx: number, wz: number): number => {
    if (!(n >= 2 && m >= 2)) return 0;
    let fx = (wx - x0) / dx, fz = (wz - z0) / dz;
    if (!(fx >= 0)) fx = 0; else if (fx > n - 1) fx = n - 1;
    if (!(fz >= 0)) fz = 0; else if (fz > m - 1) fz = m - 1;
    const i = Math.min(n - 2, Math.floor(fx)), j = Math.min(m - 2, Math.floor(fz));
    const u = fx - i, v = fz - j;
    const a = heights[j * n + i], b = heights[j * n + i + 1];
    const c = heights[(j + 1) * n + i], d = heights[(j + 1) * n + i + 1];
    return (u + v <= 1)
      ? a + u * (b - a) + v * (c - a)
      : d + (1 - u) * (c - d) + (1 - v) * (b - d);
  };
}

function buildGeometry(doc: DecalDoc, grid: PaintGrid, sheet: Sheet): Acc | null {
  const acc: Acc = { pos: [], uv: [], col: [], idx: [], verts: 0, tris: 0, roads: 0 };
  const sampleY = makeSampler(grid);
  // the preview footprint in world coordinates (what the decimated grid actually covers)
  const bx0 = grid.x0 - 2, bx1 = grid.x0 + (grid.n - 1) * grid.dx + 2;
  const bz0 = grid.z0 - 2, bz1 = grid.z0 + (grid.m - 1) * grid.dz + 2;
  const span = Math.max(bx1 - bx0, bz1 - bz0);
  const minW = span / MIN_WIDTH_PX;
  const xoff = -grid.cx, zoff = -grid.cz;

  for (const road of doc.roads) {
    if (acc.tris >= MAX_TRIS) break;
    const mat = doc.materials[road.m];
    const tile = mat ? doc.tiles[mat.tile] : null;
    if (!mat || !tile) continue;
    if (!PAINT_TILE.test(tile.name) || DIRT_TILE.test(tile.name)) continue;
    const rect = sheet.rects[mat.tile];
    if (!rect) continue;                                  // its atlas failed to load
    const rings = ringsOf(road, minW);
    if (rings.length < 2) continue;
    const tl = road.t && road.t > 0.2 ? road.t : 10;      // BeamNG's documented default
    const split = splitAtTileBounds(rings, tl);
    const uSpan = rect.u1 - rect.u0, vSpan = rect.v1 - rect.v0;
    const cr = mat.tint?.[0] ?? 1, cg = mat.tint?.[1] ?? 1, cb = mat.tint?.[2] ?? 1;

    const emitRun = (a: number, b: number): number => {
      if (b <= a) return 0;
      const base = acc.verts;
      for (let k = a; k <= b; k++) {
        const r = split[k];
        const v = rect.v1 - (r.s / tl - Math.floor(r.s / tl)) * vSpan;
        const hw = r.w * 0.5;
        const lx = r.x - r.rx * hw, lz = r.z - r.rz * hw;
        const ux = r.x + r.rx * hw, uz = r.z + r.rz * hw;
        acc.pos.push(lx + xoff, sampleY(lx, lz) * grid.gain + Y_OFFSET, lz + zoff);
        acc.pos.push(ux + xoff, sampleY(ux, uz) * grid.gain + Y_OFFSET, uz + zoff);
        acc.uv.push(rect.u0, v, rect.u1, v);
        acc.col.push(cr, cg, cb, cr, cg, cb);             // tint as authored (sRGB), like the game
        acc.verts += 2;
      }
      for (let j = 0; j + 1 < b - a + 1; j++) {
        const aL = base + j * 2, aR = aL + 1, bL = aL + 2, bR = aL + 3;
        acc.idx.push(aL, aR, bL, aR, bR, bL);             // CCW from above -> faces the camera
      }
      return (b - a) * 2;
    };

    // keep only the runs inside the preview footprint: paint that lives out in the stands has no
    // dirt under it here (the preview grid is the cropped arena, not the whole level)
    let runStart = -1, added = 0;
    for (let i = 0; i <= split.length; i++) {
      const r = split[i];
      const inside = !!r && r.x >= bx0 && r.x <= bx1 && r.z >= bz0 && r.z <= bz1;
      if (inside && runStart < 0) runStart = i;
      if (!inside && runStart >= 0) { added += emitRun(runStart, i - 1); runStart = -1; }
    }
    acc.tris += added;
    if (added > 0) acc.roads++;
  }
  if (!acc.tris || !acc.verts) return null;
  return acc;
}

// ---------------------------------------------------------------- the entry point

/**
 * Build one preview's paint layer: the track's paint-family decal ribbons draped on the preview's
 * own decimated dirt, textured from a downscaled composite of the atlases they live in.
 * Resolves to `null` for every failure mode (missing/!json decals, no paint tiles, dead atlas,
 * budget) — the card then keeps its bare relief, exactly as it did before paint existed.
 */
export async function buildPreviewPaint(id: string, grid: PaintGrid): Promise<PaintLayer | null> {
  if (typeof document === 'undefined') return null;
  const doc = await decalDoc(id);
  if (!doc) return null;

  // which atlases does the paint family actually use on this track?
  const usedSet = new Set<number>();
  for (const road of doc.roads) {
    const mat = doc.materials[road.m];
    const tile = mat ? doc.tiles[mat.tile] : null;
    if (!mat || !tile) continue;
    if (PAINT_TILE.test(tile.name) && !DIRT_TILE.test(tile.name)) usedSet.add(tile.atlas);
  }
  if (!usedSet.size) return null;
  const used = Array.from(usedSet).sort((a, b) => a - b);

  const sheet = await composeSheet(doc, used);
  if (!sheet) return null;

  const acc = buildGeometry(doc, grid, sheet);
  if (!acc) return null;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(acc.pos, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uv, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(acc.col, 3));
  geometry.setIndex(acc.verts > 65535
    ? new THREE.Uint32BufferAttribute(acc.idx, 1)
    : new THREE.Uint16BufferAttribute(acc.idx, 1));
  geometry.computeBoundingSphere();

  const texture = new THREE.CanvasTexture(sheet.canvas);
  texture.colorSpace = THREE.SRGBColorSpace;              // the atlas is authored sRGB
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;

  const material = new THREE.MeshLambertMaterial({
    map: texture,
    transparent: true,           // the opacity mask is the tile's alpha channel
    depthWrite: false,           // paint never occludes the dirt it lies on
    alphaTest: 0.006,            // discards the near-zero tail: the same threshold as the game
    vertexColors: true,          // rgb = the material's tint, raw (see the colour note above)
    side: THREE.FrontSide,
    polygonOffset: true,         // sit on the dirt's depth values without touching its material
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
  });

  const tiles: string[] = [];
  for (let i = 0; i < doc.tiles.length && tiles.length < 12; i++) {
    if (sheet.rects[i]) tiles.push(doc.tiles[i].name);
  }
  return {
    geometry,
    material,
    stats: {
      roads: acc.roads,
      total: doc.roads.length,
      verts: acc.verts,
      tris: acc.tris,
      atlases: sheet.atlases.length,
      px: `${sheet.w}x${sheet.h}`,
      tiles,
    },
  };
}

/** Drop everything a paint layer owns (geometry, material and its atlas texture). */
export function disposePaint(layer: PaintLayer | null): void {
  if (!layer) return;
  try { layer.geometry.dispose(); } catch { /* ignore */ }
  try {
    const t = layer.material.map;
    if (t) t.dispose();
  } catch { /* ignore */ }
  try { layer.material.dispose(); } catch { /* ignore */ }
}

/** Forget the parsed decal documents (the picker's close path — no GPU held here, just memory). */
export function clearPaintCache(): void {
  docCache.clear();
}
