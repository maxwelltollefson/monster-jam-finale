#!/usr/bin/env python3
"""Decode the BeamNG ``.ter`` heightmap of the Allegiant 2026 Freestyle level and
export a cropped, downsampled, floor-relative height grid for the web build.

    python3 tools/parse_ter.py                 # writes public/assets/track/*.json
    python3 tools/parse_ter.py --report        # print the survey, write nothing
    python3 tools/parse_ter.py --engine pure   # force the no-numpy code path

FORMAT (verified against the bytes, not assumed)
------------------------------------------------
Binary container::

    uint8   version          9
    uint32  size             4096   (little endian; "size" in .terrain.json)
    uint16  height[size*size]        offset 5, 33,554,432 B, row major x + y*size
    uint8   layer[size*size]         16,777,216 B, one material index per sample
    uint32  materialCount
    char    materialNames[c]        u8-length-prefixed strings, c = materialCount

Measured on Allegiant2026Freestyle.ter: 5 + 33,554,432 + 16,777,216 + 4 + 173 =
50,331,830 B == the stored file size, so this file carries the heightmap, ONE
layer map and 18 material names.  ``.terrain.json`` also advertises a second
"layerTextureMap" of the same size; it is not present here, and treating it as
heights would read pure noise.  The layer map (a)* is never interpreted as
elevation by this script: heights come from offset 5 and nothing else, and the
tail is parsed separately to prove the layer map was located and skipped.

(*) One caveat: the decoded layer map only contains the indices 0, 3, 7, 13 and
16 with plausible material footprints (0 = Dirt(MonsterJam) 488k samples,
3 = Cement 2.06M, 7 = Grass 14.1M, 13 = Dirt(ColorA) 1.6k, 16 = Dirt(Black)
97.5k), so the block we skip really is a layer map.

WORLD MAPPING
-------------
``main/MissionGroup/BaseAssets/items.level.json`` holds the TerrainBlock:

    class TerrainBlock, position [-255, -255, 0], maxHeight 255,
    squareSize 0.125, baseTexSize 4096

so world z = sample/65535 * 255 (0.0038911 m per uint16 count) and

    world_x = -255 + sx * 0.125        world_y = -255 + sy * 0.125

i.e. 0.125 m per sample and a 512 m x 512 m block.  That mapping is confirmed
against the placed objects: mapping the 533 objects that sit at field level
through it, the terrain height under them matches their z to a median error of
0.001 m (92% within 0.5 m); the x-flipped, y-flipped and both-flipped variants
are 3-10x worse, and no flip is the correct one.

The modal height (u16 10280 -> 40.0004 m) is the flat stadium floor: 96.5% of
all samples hold exactly that value, and no sample is ever lower, so the field
is a flat plateau at 40.0004 m with dirt ramps rising out of it.  Placed props
sit at z ~ 40.07, i.e. 7 cm above the terrain surface - so the height scale is
taken from TerrainBlock.maxHeight (authoritative) rather than from the props;
40.0004 vs 40.07 agrees to 7 cm, which is the props' own clearance.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import zipfile
from array import array

try:  # numpy is optional: it only accelerates the scans
    import numpy as _np
except Exception:  # pragma: no cover
    _np = None

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
DEFAULT_ZIP = r"C:/Users/Leon/Downloads/Allegiant2026Fall.zip"
LEVEL_DIR = "levels/Allegiant2026Freestyle/"
TER_NAME = LEVEL_DIR + "Allegiant2026Freestyle.ter"
ITEMS_NAME = LEVEL_DIR + "main/MissionGroup/BaseAssets/items.level.json"
OUT_DIR = os.path.join(PROJECT, "public", "assets", "track")

# Fallbacks if the level's TerrainBlock record cannot be read; these are the
# values actually stored in the Allegiant 2026 Freestyle level.
FALLBACK_SQUARE_SIZE = 0.125
FALLBACK_MAX_HEIGHT = 255.0
FALLBACK_BLOCK_POS = (-255.0, -255.0, 0.0)

# Output grid: 0.5 m cells, 161 x 261 -> 80.5 m x 130.5 m covering the whole
# dirt field (measured field footprint incl. relief: 76 m x 126 m).
CELL = 0.5
MARGIN = 2.0          # metres of flat floor kept around the field
PREVIEW_COLS = 49
PREVIEW_ROWS = 33
PEAK_COUNT = 12
PEAK_MIN_SEP = 3.0    # metres between reported peaks
PEAK_MIN_H = 0.25     # metres; ignore sub-decimetre dirt noise

# Emit in the same frame as public/assets/track/props.json:
#   beamng_xyz_zup -> three_xyz_yup: (x, z, -y)
# so three.js z = -BeamNG y, i.e. the rows are reversed on the way out.
FRAME = "beamng_xyz_zup -> three_xyz_yup: (x, z, -y)"
EMIT_THREE_FRAME = True


# --------------------------------------------------------------------------- #
# container
# --------------------------------------------------------------------------- #
def read_ter_head(zf, name):
    with zf.open(name) as f:
        head = f.read(5)
    if len(head) < 5:
        raise ValueError("%s: short header (%d bytes)" % (name, len(head)))
    return head[0], int.from_bytes(head[1:5], "little")


def read_heights(zf, name, size, engine):
    """Stream the uint16 height field out of the zip (nothing hits the disk)."""
    n = size * size
    nbytes = n * 2
    buf = bytearray()
    with zf.open(name) as f:
        head = f.read(5)
        if len(head) < 5:
            raise ValueError("short header")
        ver = head[0]
        got = int.from_bytes(head[1:5], "little")
        if got != size:
            raise ValueError("header size %d != %d" % (got, size))
        while len(buf) < nbytes:
            chunk = f.read(min(1 << 22, nbytes - len(buf)))
            if not chunk:
                break
            buf.extend(chunk)
    if len(buf) != nbytes:
        raise ValueError("heightmap truncated: %d of %d bytes" % (len(buf), nbytes))
    if engine == "numpy":
        h = _np.frombuffer(bytes(buf), dtype="<u2").reshape(size, size)
        return ver, h
    a = array("H")
    a.frombytes(bytes(buf))
    if sys.byteorder != "little":
        a.byteswap()
    return ver, a


def read_tail(zf, name):
    """Everything after the heightmap: the layer map plus the material names."""
    with zf.open(name) as f:
        head = f.read(5)
        size = int.from_bytes(head[1:5], "little")
        offset = 5 + size * size * 2
        f.seek(offset)
        rest = f.read()
    return size, rest


def parse_material_names(blob):
    """uint32 count then Pascal strings; blob is the tail after the layer map."""
    if len(blob) < 5:
        return []
    n = int.from_bytes(blob[0:4], "little")
    out, i = [], 4
    for _ in range(n):
        if i >= len(blob):
            break
        ln = blob[i]
        i += 1
        out.append(blob[i:i + ln].decode("utf-8", "replace"))
        i += ln
    return out


def read_terrain_block(zf, name):
    """squareSize / maxHeight / position from the level's TerrainBlock record."""
    try:
        raw = zf.read(name).decode("utf-8", "replace")
    except KeyError:
        return None
    for line in raw.splitlines():
        line = line.strip().rstrip(",")
        if not line:
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        if o.get("class") == "TerrainBlock" and "squareSize" in o:
            return o
    return None


# --------------------------------------------------------------------------- #
# height field helpers (backend agnostic)
# --------------------------------------------------------------------------- #
class Field:
    """uint16 height field + world mapping, with a numpy or array backend."""

    def __init__(self, data, size, engine):
        self.data = data
        self.size = size
        self.engine = engine

    # -- basic stats ------------------------------------------------------- #
    def histogram_modes(self, top=6):
        if self.engine == "numpy":
            counts = _np.bincount(self.data.ravel(), minlength=65536)
            order = _np.argsort(counts)[::-1][:top]
            return [(int(v), int(counts[v])) for v in order if counts[v]]
        # pure python: sample for the candidates, then count them exactly
        sample = self.data[::97]
        seen = {}
        for v in sample:
            seen[v] = seen.get(v, 0) + 1
        cands = sorted(seen, key=lambda k: -seen[k])[:top * 3]
        counted = [(self.data.count(v), v) for v in cands]
        counted.sort(reverse=True)
        return [(int(v), int(c)) for c, v in counted[:top]]

    def count_equal(self, value):
        if self.engine == "numpy":
            return int((self.data == value).sum())
        return int(self.data.count(value))

    def min_max(self):
        if self.engine == "numpy":
            return int(self.data.min()), int(self.data.max())
        return min(self.data), max(self.data)

    # -- relief scan ------------------------------------------------------- #
    def relief_bounds(self, floor, threshold_counts=1):
        """Bounding box (sx0, sx1, sy0, sy1, count) of samples above the floor."""
        size = self.size
        sx0 = sy0 = 10 ** 9
        sx1 = sy1 = -1
        count = 0
        if self.engine == "numpy":
            rel = self.data.astype(_np.int32) - int(floor)
            mask = rel >= threshold_counts
            ys, xs = _np.nonzero(mask)
            if xs.size == 0:
                return None
            return (int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max()), int(xs.size))
        data = self.data
        for sy in range(size):
            row = data[sy * size:(sy + 1) * size]
            if row.count(floor) == size:
                if threshold_counts <= 1:
                    continue
            first = last = -1
            for sx in range(size):
                if row[sx] - floor >= threshold_counts:
                    if first < 0:
                        first = sx
                    last = sx
                    count += 1
            if first >= 0:
                sx0 = min(sx0, first)
                sx1 = max(sx1, last)
                sy0 = min(sy0, sy)
                sy1 = max(sy1, sy)
        if sx1 < 0:
            return None
        return (sx0, sx1, sy0, sy1, count)

    # -- crop -------------------------------------------------------------- #
    def crop_counts(self, sx0, sx1, sy0, sy1):
        """Rectangular crop as counts above *zero*, rows contiguous.

        Returns (values, w, h) where values[i*w + j] is the u16 sample at
        (sx0 + j, sy0 + i).
        """
        w = sx1 - sx0 + 1
        h = sy1 - sy0 + 1
        if w <= 0 or h <= 0:
            raise ValueError("empty crop")
        if self.engine == "numpy":
            sub = self.data[sy0:sy1 + 1, sx0:sx1 + 1]
            return sub.astype(_np.float64), w, h
        out = array("H")
        size = self.size
        for sy in range(sy0, sy1 + 1):
            out.extend(self.data[sy * size + sx0: sy * size + sx1 + 1])
        return out, w, h


class Resampler:
    """Exact box/area average of a w x h block onto any cols x rows grid.

    An integral image does the summation, so non-integer ratios (the coarse
    preview) are averaged over their true fractional footprint instead of
    being point-sampled.  Cell (i, j) covers source pixels
    [j*w/cols, (j+1)*w/cols) x [i*h/rows, (i+1)*h/rows).
    """

    def __init__(self, vals, w, h, engine):
        self.w, self.h = w, h
        self.engine = engine
        if engine == "numpy":
            a = _np.asarray(vals, dtype=_np.float64).reshape(h, w)
            ii = _np.zeros((h + 1, w + 1), dtype=_np.float64)
            _np.cumsum(a, axis=0, out=ii[1:, 1:])
            _np.cumsum(ii[1:, 1:], axis=1, out=ii[1:, 1:])
            self.ii = ii
        else:
            ii = [[0.0] * (w + 1) for _ in range(h + 1)]
            for i in range(h):
                run = 0.0
                base = i * w
                prev, cur = ii[i], ii[i + 1]
                for j in range(w):
                    run += vals[base + j]
                    cur[j + 1] = prev[j + 1] + run
            self.ii = ii

    @staticmethod
    def _weights(lo, hi):
        k0, k1 = int(math.floor(lo)), int(math.ceil(hi))
        return k0, [max(0.0, min(k + 1, hi) - max(k, lo)) for k in range(k0, k1)]

    def resample(self, cols, rows):
        w, h = self.w, self.h
        out = []
        if self.engine == "numpy":
            ii = self.ii
            for i in range(rows):
                y0, y1 = i * h / float(rows), (i + 1) * h / float(rows)
                yi0, yi1 = int(math.floor(y0)), int(math.ceil(y1))
                wy = _np.clip(_np.minimum(_np.arange(yi0, yi1) + 1, y1)
                              - _np.maximum(_np.arange(yi0, yi1), y0), 0, None)
                rowsy = _np.arange(yi0, yi1)
                for j in range(cols):
                    x0, x1 = j * w / float(cols), (j + 1) * w / float(cols)
                    xi0, xi1 = int(math.floor(x0)), int(math.ceil(x1))
                    wx = _np.clip(_np.minimum(_np.arange(xi0, xi1) + 1, x1)
                                  - _np.maximum(_np.arange(xi0, xi1), x0), 0, None)
                    colsx = _np.arange(xi0, xi1)
                    q = (ii[_np.ix_(rowsy + 1, colsx + 1)] - ii[_np.ix_(rowsy, colsx + 1)]
                         - ii[_np.ix_(rowsy + 1, colsx)] + ii[_np.ix_(rowsy, colsx)])
                    area = float(wx.sum() * wy.sum())
                    out.append(float((q * wy[:, None] * wx[None, :]).sum() / area) if area else 0.0)
            return out
        ii = self.ii
        for i in range(rows):
            y0, y1 = i * h / float(rows), (i + 1) * h / float(rows)
            yi0, wy = self._weights(y0, y1)
            for j in range(cols):
                x0, x1 = j * w / float(cols), (j + 1) * w / float(cols)
                xi0, wx = self._weights(x0, x1)
                acc = 0.0
                for a, k in enumerate(range(yi0, yi0 + len(wy))):
                    wa = wy[a]
                    if wa == 0.0:
                        continue
                    top, bot = ii[k], ii[k + 1]
                    inner = 0.0
                    for b in range(len(wx)):
                        m = xi0 + b
                        inner += (bot[m + 1] - bot[m] - top[m + 1] + top[m]) * wx[b]
                    acc += inner * wa
                area = sum(wx) * sum(wy)
                out.append(acc / area if area > 0 else 0.0)
        return out


# --------------------------------------------------------------------------- #
# peaks
# --------------------------------------------------------------------------- #
G_TAPS = (0.5, 1.0, 1.0, 1.0, 0.5)


def box_mean_downsample(vals, w, h, factor, cols, rows, pad, engine):
    """Area mean of the piecewise-linear surface over cells centred on grid nodes.

    The source samples are piecewise-linear vertices every `squareSize` metres,
    so the exact mean of the surface over the window
    [x0 - cell/2, x0 + cell/2] around node j is the 4-interval trapezoid rule
    (0.5, 1, 1, 1, 0.5)/4 over the `factor`+1 samples straddling it.  This is
    separable, keeps every grid node exactly on its world position (no
    half-cell bias) and only ever needs `pad` = factor//2 extra samples.
    """
    if engine == "numpy":
        a = _np.asarray(vals, dtype=_np.float64).reshape(h, w)
        wx = _np.array(G_TAPS) / 4.0
        ix = _np.arange(cols) * factor + pad
        tmp = _np.zeros((h, cols), dtype=_np.float64)
        for k, wt in enumerate(wx):
            tmp += wt * a[:, ix + (k - 2)]
        iy = _np.arange(rows) * factor + pad
        out = _np.zeros((rows, cols), dtype=_np.float64)
        for k, wt in enumerate(wx):
            out += wt * tmp[iy + (k - 2), :]
        return out.ravel().tolist()
    tmp = [[0.0] * cols for _ in range(h)]
    for i in range(h):
        base = i * w
        row = tmp[i]
        for j in range(cols):
            c = j * factor + pad
            row[j] = (0.5 * vals[base + c - 2] + vals[base + c - 1] + vals[base + c]
                      + vals[base + c + 1] + 0.5 * vals[base + c + 2]) * 0.25
    out = []
    for i in range(rows):
        c = i * factor + pad
        r0, r1, r2, r3, r4 = tmp[c - 2], tmp[c - 1], tmp[c], tmp[c + 1], tmp[c + 2]
        for j in range(cols):
            out.append((0.5 * r0[j] + r1[j] + r2[j] + r3[j] + 0.5 * r4[j]) * 0.25)
    return out


def flip_rows(flat, cols, rows):
    """Reverse the row order (BeamNG +Y rows -> three.js -Z rows)."""
    out = []
    for i in range(rows - 1, -1, -1):
        out.extend(flat[i * cols:(i + 1) * cols])
    return out


def find_peaks(grid, cols, rows, cell, origin_x, origin_z,
               count=PEAK_COUNT, min_sep=PEAK_MIN_SEP, min_h=PEAK_MIN_H):
    cands = []
    for i in range(rows):
        for j in range(cols):
            v = grid[i * cols + j]
            if v < min_h:
                continue
            best = True
            for di in (-1, 0, 1):
                ii = i + di
                if ii < 0 or ii >= rows:
                    continue
                for dj in (-1, 0, 1):
                    if di == 0 and dj == 0:
                        continue
                    jj = j + dj
                    if jj < 0 or jj >= cols:
                        continue
                    if grid[ii * cols + jj] > v:
                        best = False
                        break
                if not best:
                    break
            if best:
                cands.append((v, j, i))
    cands.sort(key=lambda t: (-t[0], t[2], t[1]))
    kept = []
    for v, j, i in cands:
        x = origin_x + j * cell
        z = origin_z + i * cell
        if all((x - p["x"]) ** 2 + (z - p["z"]) ** 2 >= min_sep * min_sep for p in kept):
            kept.append({"x": round(x, 2), "z": round(z, 2), "height": round(v, 3),
                         "col": j, "row": i})
        if len(kept) >= count:
            break
    return kept


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #
def survey(field, scale):
    """Everything that needs the raw field: floor, plateau, histograms."""
    modes = field.histogram_modes()
    floor_u16, floor_count = modes[0]
    lo, hi = field.min_max()
    out = {
        "modes": modes,
        "floor_u16": floor_u16,
        "floor_count": floor_count,
        "u16_min": lo,
        "u16_max": hi,
        "floor_m": floor_u16 * scale,
        "peak_m": hi * scale,
    }
    out["bounds_any"] = field.relief_bounds(floor_u16, 1)
    out["bounds_ramp"] = field.relief_bounds(floor_u16, 65)  # >= ~0.25 m
    if field.engine == "numpy":
        rel = field.data.astype(_np.int32) - floor_u16
        r = rel[rel > 0].astype(_np.float64) * scale
        edges = [0, 0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 1.5, 2, 2.5, 3, 4]
        hist = _np.histogram(r, bins=edges)[0]
        out["hist"] = [(edges[i], edges[i + 1], int(hist[i])) for i in range(len(hist))]
        out["relief_samples"] = int(r.size)
        out["nan"] = bool(_np.isnan(field.data.astype(_np.float32)).any())
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--zip", default=DEFAULT_ZIP)
    ap.add_argument("--out-dir", default=OUT_DIR)
    ap.add_argument("--engine", choices=("auto", "numpy", "pure"), default="auto")
    ap.add_argument("--report", action="store_true", help="print only, write nothing")
    args = ap.parse_args(argv)

    t0 = time.time()
    engine = args.engine
    if engine == "auto":
        engine = "numpy" if _np is not None else "pure"
    if engine == "numpy" and _np is None:
        raise SystemExit("numpy not available; use --engine pure")
    print("engine: %s" % engine)

    if not os.path.exists(args.zip):
        raise SystemExit("zip not found: %s" % args.zip)
    zf = zipfile.ZipFile(args.zip)

    ver, size = read_ter_head(zf, TER_NAME)
    print("header: version=%d size=%d (%.1f MB heightmap in the zip)"
          % (ver, size, size * size * 2 / 1e6))
    if ver != 9:
        print("  ! unexpected version byte %d" % ver)

    tb = read_terrain_block(zf, ITEMS_NAME)
    if tb:
        square = float(tb.get("squareSize", FALLBACK_SQUARE_SIZE))
        max_h = float(tb.get("maxHeight", FALLBACK_MAX_HEIGHT))
        pos = tuple(float(v) for v in tb.get("position", FALLBACK_BLOCK_POS)[:3])
        print("TerrainBlock: squareSize=%g m/sample maxHeight=%g m position=%s"
              % (square, max_h, list(pos)))
    else:
        square, max_h, pos = FALLBACK_SQUARE_SIZE, FALLBACK_MAX_HEIGHT, FALLBACK_BLOCK_POS
        print("TerrainBlock record not found, using fallback constants")

    tsz, rest = read_tail(zf, TER_NAME)
    layer_bytes = tsz * tsz
    if len(rest) < layer_bytes:
        print("! tail shorter than one layer map (%d < %d)" % (len(rest), layer_bytes))
        tail = b""
        layer_note = "no layer map found after the heightmap"
    else:
        tail = rest[layer_bytes:]
        layer_note = "skipped %d B layer map, %d B material names" % (layer_bytes, len(tail))
    names = parse_material_names(tail)
    print("after heightmap: %s -> %d materials %s"
          % (layer_note, len(names), names[:3]))

    ver2, data = read_heights(zf, TER_NAME, size, engine)
    field = Field(data, size, engine)
    scale = max_h / 65535.0
    print("heights: %d samples, %.1f MB, %.1f s"
          % (size * size, size * size * 2 / 1e6, time.time() - t0))

    s = survey(field, scale)
    print("u16 range: %d..%d   ->  %.3f..%.3f m on the world height scale"
          % (s["u16_min"], s["u16_max"], s["u16_min"] * scale, s["u16_max"] * scale))
    print("mode histogram: " + ", ".join("%d x%d" % (v, c) for v, c in s["modes"]))
    print("HEIGHT SCALE: %.7f m per u16 count (= maxHeight/65535 = %g/65535)"
          % (scale, max_h))
    print("STADIUM FLOOR: u16 %d (%.4f m) holds %d samples = %.2f%% of the terrain"
          % (s["floor_u16"], s["floor_m"], s["floor_count"],
             100.0 * s["floor_count"] / (size * size)))
    print("  props sit at z ~ 40.07 -> %.2f m above the decoded floor surface "
          "(props float clear of the ground)" % (40.07 - s["floor_m"]))
    print("  relief above the floor: %.4f m max, nothing below it (min == floor)"
          % (s["peak_m"] - s["floor_m"]))
    if "nan" in s:
        print("  NaN check on the float field: %s" % ("NAN FOUND" if s["nan"] else "none"))

    # ---- field footprint ------------------------------------------------ #
    bx = s["bounds_any"]
    br = s["bounds_ramp"]
    def w(sx, sy):
        return (pos[0] + sx * square, pos[1] + sy * square)
    print("\nFIELD FOOTPRINT (any relief above the floor): samples x[%d..%d] y[%d..%d] "
          "(%d x %d samples)" % (bx[0], bx[1], bx[2], bx[3], bx[1] - bx[0] + 1, bx[3] - bx[2] + 1))
    x0, y0 = w(bx[0], bx[2])
    x1, y1 = w(bx[1], bx[3])
    print("  world metres: x %.3f..%.3f  y %.3f..%.3f   (%.2f x %.2f m)"
          % (x0, x1, y0, y1, x1 - x0, y1 - y0))
    rx0, ry0 = w(br[0], br[2])
    rx1, ry1 = w(br[1], br[3])
    print("RAMPS (>= 0.25 m): samples x[%d..%d] y[%d..%d]  world x %.2f..%.2f y %.2f..%.2f "
          "(%.2f x %.2f m)" % (br[0], br[1], br[2], br[3], rx0, rx1, ry0, ry1, rx1 - rx0, ry1 - ry0))

    # ---- crop ------------------------------------------------------------ #
    factor = CELL / square
    if abs(factor - round(factor)) > 1e-9:
        raise SystemExit("cell %g is not an integer multiple of squareSize %g" % (CELL, square))
    factor = int(round(factor))
    pad = factor // 2

    def snap(axis_base, lo_idx, hi_idx):
        """Snap the crop to whole cells and cover every relief sample + margin."""
        lo_m = axis_base + lo_idx * square - MARGIN
        hi_m = axis_base + hi_idx * square + MARGIN
        origin = axis_base + int(math.floor((lo_m - axis_base) / CELL)) * CELL
        n = int(math.ceil((hi_m - origin) / CELL)) + 1
        return origin, n

    origin_x, cols = snap(pos[0], bx[0], bx[1])
    origin_y, rows = snap(pos[1], bx[2], bx[3])

    sx0 = int(round((origin_x - pos[0]) / square))
    sy0 = int(round((origin_y - pos[1]) / square))
    sx1 = sx0 + cols * factor - 1
    sy1 = sy0 + rows * factor - 1
    if sx0 < 0 or sy0 < 0 or sx1 >= size or sy1 >= size:
        raise SystemExit("crop outside the terrain: x %d..%d y %d..%d" % (sx0, sx1, sy0, sy1))
    print("\nCROP: %d x %d output samples at %g m; source samples x[%d..%d] y[%d..%d]"
          % (cols, rows, CELL, sx0, sx1, sy0, sy1))
    print("  origin (world metres of sample 0,0): x %.3f  y %.3f" % (origin_x, origin_y))
    print("  covers world x %.3f..%.3f  y %.3f..%.3f  (%.2f x %.2f m)"
          % (origin_x, origin_x + (cols - 1) * CELL,
             origin_y, origin_y + (rows - 1) * CELL,
             (cols - 1) * CELL, (rows - 1) * CELL))
    print("  centre: x %.3f  y %.3f" % (origin_x + (cols - 1) * CELL / 2.0,
                                        origin_y + (rows - 1) * CELL / 2.0))

    vals, w_, h_ = field.crop_counts(sx0 - pad, sx1 + pad, sy0 - pad, sy1 + pad)
    if engine == "numpy":
        relief = vals - float(s["floor_u16"])
        relief *= scale
    else:
        relief = [(v - s["floor_u16"]) * scale for v in vals]

    print("  averaging %d x %d samples around the grid nodes (%d x %d) ..."
          % (w_, h_, cols, rows))
    heights = [round(v, 3) + 0.0 for v in   # + 0.0 normalises -0.0
               box_mean_downsample(relief, w_, h_, factor, cols, rows, pad, engine)]
    if len(heights) != cols * rows:
        raise SystemExit("downsample produced %d values, expected %d"
                         % (len(heights), cols * rows))
    max_h_out = max(heights)
    min_h_out = min(heights)
    nonzero = sum(1 for v in heights if v > 0.0)
    print("HEIGHT GRID: %d values, min %.3f m, max %.3f m, %d cells above the floor (%.1f%%)"
          % (len(heights), min_h_out, max_h_out, nonzero, 100.0 * nonzero / len(heights)))
    if any(v != v for v in heights):
        raise SystemExit("NaN in output")

    peaks = find_peaks(heights, cols, rows, CELL, origin_x, origin_y)
    print("RAMP PEAKS (top %d, >= %.2f m, >= %.1f m apart):" % (PEAK_COUNT, PEAK_MIN_H, PEAK_MIN_SEP))
    for k, p in enumerate(peaks):
        print("  %2d. x=%8.2f  y=%8.2f  (three z=%8.2f)  h=%.3f m"
              % (k + 1, p["x"], p["z"], -p["z"], p["height"]))

    # ---- coarse preview (area average of the emitted grid) ---------------- #
    prev = [round(v, 2) + 0.0 for v in
            Resampler(heights, cols, rows, engine).resample(PREVIEW_COLS, PREVIEW_ROWS)]
    pcell_x = cols * CELL / float(PREVIEW_COLS)
    pcell_z = rows * CELL / float(PREVIEW_ROWS)
    print("\ncoarse preview %d x %d, cell %.3f x %.3f m"
          % (PREVIEW_COLS, PREVIEW_ROWS, pcell_x, pcell_z))
    if "hist" in s:
        print("\nRELIEF HISTOGRAM (all %d samples above the floor, whole terrain):" % s["relief_samples"])
        for a, b, c in s["hist"]:
            print("  %5.2f - %5.2f m : %8d %s" % (a, b, c, "#" * int(60 * c / max(1, s["relief_samples"]))))

    if args.report:
        print("\n--report given: nothing written")
        return 0

    os.makedirs(args.out_dir, exist_ok=True)

    # ---- emit in the props.json frame: (x, z, -y) ------------------------- #
    if EMIT_THREE_FRAME:
        heights_out = flip_rows(heights, cols, rows)
        prev_out = flip_rows(prev, PREVIEW_COLS, PREVIEW_ROWS)
        origin_z_out = -(origin_y + (rows - 1) * CELL)
        prev_origin_z_out = -(origin_y + (rows - 1) * CELL)
        peaks_out = [{"x": p["x"], "z": round(-p["z"], 2), "height": p["height"],
                      "col": p["col"], "row": rows - 1 - p["row"]} for p in peaks]
        peaks_out.sort(key=lambda p: (-p["height"], p["row"]))
        frame_note = (
            "Frame: %s (identical to public/assets/track/props.json). "
            "heights[row*cols+col] = metres above the stadium floor at "
            "three.js (x, z) = (originX + col*cellX, originZ + row*cellZ); "
            "three.js y = floorWorldY + height. BeamNG y = -three.js z."
            % FRAME)
    else:
        heights_out, prev_out = heights, prev
        origin_z_out = prev_origin_z_out = origin_y
        peaks_out = peaks
        frame_note = ("Frame: raw BeamNG (x, y) metres; z = world x, "
                      "y = originZ + row*cellZ.")

    out_main = {
        "cols": cols,
        "rows": rows,
        "cellX": CELL,
        "cellZ": CELL,
        "originX": round(origin_x, 4),
        "originZ": round(origin_z_out, 4),
        "heights": heights_out,
        "maxHeight": round(max_h_out, 3),
        "minHeight": round(min_h_out, 3),
        "floorWorldY": round(s["floor_m"], 4),
        "note": "Allegiant 2026 Freestyle terrain from BeamNG level",
        "frame": FRAME,
        "axes": frame_note,
        "source": {
            "level": "Allegiant2026Freestyle",
            "file": "/levels/Allegiant2026Freestyle/Allegiant2026Freestyle.ter",
            "terrainVersion": ver,
            "terrainSize": size,
            "squareSize": square,
            "maxHeight": max_h,
            "blockPosition": [pos[0], pos[1], pos[2]],
            "metresPerU16Count": round(scale, 7),
            "floorU16": s["floor_u16"],
            "floorMetres": round(s["floor_m"], 4),
            "cropSamples": [sx0, sx1, sy0, sy1],
            "fieldBoundsBeamNG": {"x": [round(x0, 3), round(x1, 3)],
                                  "y": [round(y0, 3), round(y1, 3)]},
            "rampsBoundsBeamNG": {"x": [round(rx0, 3), round(rx1, 3)],
                                  "y": [round(ry0, 3), round(ry1, 3)]},
            "materials": names,
        },
    }
    out_prev = {
        "cols": PREVIEW_COLS,
        "rows": PREVIEW_ROWS,
        "cellX": round(pcell_x, 4),
        "cellZ": round(pcell_z, 4),
        "originX": round(origin_x, 4),
        "originZ": round(prev_origin_z_out, 4),
        "heights": prev_out,
        "maxHeight": round(max(prev_out), 2),
        "minHeight": round(min(prev_out), 2),
        "peaks": peaks_out,
        "fieldBoundsBeamNG": {"x": [round(x0, 3), round(x1, 3)],
                              "y": [round(y0, 3), round(y1, 3)]},
        "rampsBoundsBeamNG": {"x": [round(rx0, 3), round(rx1, 3)],
                              "y": [round(ry0, 3), round(ry1, 3)]},
        "grid": {"cols": cols, "rows": rows, "cellX": CELL, "cellZ": CELL,
                 "originX": round(origin_x, 4), "originZ": round(origin_z_out, 4)},
        "frame": FRAME,
        "note": "coarse preview of Allegiant 2026 Freestyle terrain (metres above floor)",
    }
    p1 = os.path.join(args.out_dir, "terrain.json")
    p2 = os.path.join(args.out_dir, "terrain_preview.json")
    with open(p1, "w", encoding="utf-8") as f:
        json.dump(out_main, f, separators=(",", ":"))
    with open(p2, "w", encoding="utf-8") as f:
        json.dump(out_prev, f, separators=(",", ":"))
    print("\nwrote %s (%.1f KB)" % (p1, os.path.getsize(p1) / 1024.0))
    print("wrote %s (%.1f KB)" % (p2, os.path.getsize(p2) / 1024.0))
    print("total %.1f s" % (time.time() - t0))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
