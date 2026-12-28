#!/usr/bin/env python3
"""convert_decals.py - Allegiant 2026 decal paint: level textures + DecalRoad splines -> public/assets.

Two outputs:

  public/assets/tex/decals/atlas_*.png   RGBA decal atlases (albedo x baseColorFactor, with the
                                         material's opacity map in the alpha channel - the mask IS
                                         the shape of the paint), each tile downscaled to 512 px
                                         and packed into 2048 x 1024 POT sheets so the whole track's
                                         paint is 2 draw calls.
  public/assets/tex/decals/tiles/*.png   the same 15 tiles as individual files with readable names
                                         (chalk_real, paint_side2, dirt_splatterb, mttreads, ...).
                                         Nothing loads these - they exist so the art can be
                                         inspected / diffed without opening an atlas.
  public/assets/track/decals.json        every DecalRoad of the Freestyle + Dirt + Chalk/Paint/
                                         Decals groups, normalised for src/trackDecals.ts: nodes,
                                         per-node widths, textureLength, start/end fade, draw
                                         priority, and which atlas tile + tint each material uses.

Why an atlas + a tint: the level uses 29 decal material names but only 15 distinct
(baseColorMap, opacityMap) pairs - the only thing separating BM_Paint_Side2 from
BM_Paint_Side2_ColorA is `baseColorFactor`. So one tile per pair is baked as
`base * factor_of_the_most_used_variant`, and every variant is applied at runtime as a vertex
colour = the linear-light ratio of the two target colours. That is exactly what BeamNG does per
material, for 2 draw calls instead of 29.

Source art lives in `levels/Allegiant2026Racing/art/decals/` - the Freestyle level shares the
Racing decal tree and its own `art/decals/` only holds the main.materials.json that binds
material names to maps. Notes on what is actually in the archive (measured, not assumed):

  * The colour maps ship as BC3/DXT5 DDS behind a DX10 header (dxgi 78) and the opacity maps as
    BC3 too (dxgi 98/99); Pillow cannot read those, so a small vectorised BC1/BC2/BC3 decoder is
    included here. Source sizes are 1024-4096, everything is downscaled.
  * Several materials point at `.data.png` opacity maps that the archive only ships as
    `.data.dds`; Level.resolve() retries the other extensions and reports the substitution.
  * `BaseDirt_MonsterJam_B_ColorB/C.jpg` (the base colour of BM_Dirt_ColorB / BM_Dirt_ColorC)
    is NOT in the archive at all - those two reuse the ColorA tile with a factor-ratio tint.
  * BeamNG maps a DecalRoad as U across the road width (0..1) and V along the road, tiling once
    per `textureLength` metres. Verified from the masks: every opacity map fades to ~0 at its
    left/right edges (mean 0.09 vs 0.55 in the middle) and is flat top-to-bottom
    (0.507 / 0.492 / 0.484), i.e. it is a soft *band* that runs along the road.

SINGLE-TRACK MODE (what `import_track.py --auto` calls, and what to re-run by hand):

  python tools/convert_decals.py --track world-finals-25-racing
  python tools/convert_decals.py --track world-finals-25-racing --zip C:/x/WorldFinals25.zip \\
                                 --level WorldFinals25Racing
  python tools/convert_decals.py --all-tracks       # every imported track

  convert_track() re-reads the track's own props.json (its DecalRoad splines) and its own
  levels/<Level>/art/decals/main.materials.json out of the source archive named in
  props.json["source"]["zip"], and writes public/assets/tracks/<id>/decals.json + tex/. That is
  the ONLY supported way to regenerate a track's paint: the atlas, the tile table and the road
  list must all come from the same level, and `source` records which one that was (an earlier
  build wrote a hard-coded Allegiant string into every track, which made the World Finals 25
  tracks look like copies of the Allegiant paint in `git diff` / a grep).

Usage:
  python tools/convert_decals.py                 # write atlases + decals.json (legacy Allegiant)
  python tools/convert_decals.py --json          # machine-readable report on stdout
  MJ_ZIP=<path> python tools/convert_decals.py   # override the source archive

LANE-MARKING PAINT (`--chalk-color` / `--no-chalk-color`, recorded in decals.json -> chalkColor):

  Royal Farms 2015, World Finals 18, World Finals 20 and Birmingham 2027 paint their lane markings
  with a PURE WHITE texture (`chalk_marking_d.dds` is 247/251/247; WF20 has no chalk material at
  all, only a 0.63-grey dirt trail) and their levels ship no colour decal material whatsoever,
  unlike Allegiant 2026 / World Finals 25 / US Bank Minneapolis whose tables carry
  BM_Paint_*_ColorA/B/C/Purple. `--chalk-color` therefore gives those venues' lane markings the
  REFERENCE VENUES' OWN PAINT: the four borrowed artworks below are cropped out of the already
  converted reference atlases (allegiant2026: paint_base2_colora / paint_base2_colorb /
  paint_base_colorc / chalk_real - genuinely red, blue, yellow and white art, at its own mottled
  alpha), the ribbon is drawn at the reference band width (5.0 m colour, 0.76 m white) and the
  reference start/end fade, with NO runtime tint: the colour is in the art, exactly as it is on
  the reference venues. An earlier approach tinted the venue's own white chalk instead; the
  player rejected it ("the red reads orange, the blue reads periwinkle, the yellow is cream and
  does not read at all, the marks are 1.4 m ribbons"). The rule, its thresholds, the borrowed
  art (measured off the donor atlas), the widths and every synthetic material are written into
  decals.json; `--no-chalk-color` reverts it. See the "chalk colour" section below.
"""
import argparse
import io
import json
import math
import os
import re
import struct
import sys
import zipfile

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
OUT_TEX = os.path.join(REPO, "public", "assets", "tex", "decals")
OUT_JSON = os.path.join(REPO, "public", "assets", "track", "decals.json")
PROPS_JSON = os.path.join(REPO, "public", "assets", "track", "props.json")
ZIP_PATH = os.environ.get("MJ_ZIP", "C:/Users/Leon/Downloads/Allegiant2026Fall.zip")

MATERIALS_JSON = "levels/Allegiant2026Freestyle/art/decals/main.materials.json"

# The decal material table actually used. None = read MATERIALS_JSON out of the archive. A level
# may split its table across files (Atlanta 2009 keeps the dirt marks in art/decals/main.materials.json
# and its paint in art/decals/TrackPaint/main.materials.json), so convert_track() hands main() a
# merged dict here instead of a second code path.
MATERIALS_TABLE = None

# Provenance. `source` in decals.json is DERIVED from these (never a literal), so a track's file
# can never claim another level's art. convert_track() fills both per track; the legacy
# single-level path leaves them None and level_of() reads the level out of MATERIALS_JSON.
SOURCE_ZIP = None
SOURCE_LEVEL = None

TRACKS_DIR = os.path.join(REPO, "public", "assets", "tracks")
CACHE_DIR = os.path.join(HERE, ".cache", "tracks")
DOWNLOADS = "C:/Users/Leon/Downloads"

ATLAS = {"tile": 512, "cols": 4, "rows": 2, "pad": 4}   # 4 x 2 tiles of 512 -> 2048 x 1024 sheet
TILE_CONTENT = ATLAS["tile"] - 2 * ATLAS["pad"]          # 504 px of art + a 4 px clamped gutter

# A sheet stays 2048 px wide (an atlas is one GPU upload, and 2048 is the width every preset's
# anisotropy / mip chain is happy with). How many tiles the level's splines actually use decides
# the rest: see choose_layout().
SHEET_WIDTH = 2048
# Tile sizes tried, largest first, for a family whose tiles fit: the paint family is the art with
# edges in it (the Monster Jam logo, chalk, the coloured swaths), so it is the one worth the
# pixels; the dirt family is grunge and stays at 512.
PAINT_TILE_MAX = 1024
PAINT_TILE_MAX_COUNT = 6        # cols = 2048/1024 = 2 -> 6 tiles = 3 rows = 2048 x 3072

# Base maps the level references but the archive does not ship -> stand-in.
MISSING_BASE_SUBSTITUTE = {
    "BaseDirt_MonsterJam_B_ColorB.jpg": "BaseDirt_MonsterJam_B_ColorA.jpg",
    "BaseDirt_MonsterJam_B_ColorC.jpg": "BaseDirt_MonsterJam_B_ColorA.jpg",
}

# Paint / chalk / branding / water / star stamps are the "paint" family: they must read on top of
# the dirt marks, so they land in atlas 0 (renderOrder 2) and draw after atlas 1.
#
# `BM_Star` was the known ordering bug: World Finals 25 names its star stamps `BM_StarPaint` and
# Allegiant's is `BM_StarPaint` too, while World Finals 24 calls the same stamps `BM_Star_WF`.
# None of them started with one of the four original prefixes, so every star stamp landed in the
# under-layer and drew BENEATH the paint swaths it is supposed to sit on top of. `Paint_` /
# `chaulk2` / `ChaulkLine` were wrong the same way on the legacy levels (a chalk line that draws
# under the dirt marks), and Hampton's painted ramp decks (`HamptonRamp1..4`) too.
PAINT_MATS = ("BM_Paint_", "BM_Chalk_", "BM_MonsterJamLogo", "BM_Water_", "BM_Star",
              "Paint_", "Chalk", "Chaulk", "chalk", "chaulk", "HamptonRamp")
# ...and the under-layer is the grunge family: tyre marks, dirt wear, dirt road beds, the
# invisible road collider. Everything unmatched is treated as PAINT (the upper layer), because a
# material this converter has never seen is far more likely to be a marking than a tyre mark,
# and drawing a marking under the grunge is exactly the failure this ordering exists to avoid.
DIRT_MATS = ("BM_Dirt", "BM_MTtreads", "BM_TireTreads", "BM_FaceWear", "BM_LinedRockyDirt",
             "BM_DirtTop", "BM_DirtSideFade", "Utah_dirt", "dirtroad", "AsphaltRoad",
             "road_invisible")

# Base-game materials a level references that NO archive in the set defines (BeamNG ships the
# material datablock, not the level). Verified by scanning every zip in Downloads for a
# definition: ChaulkLine, Grid512_Green_Mat and DefaultDecalRoadMaterial appear only as the
# `material` value of a DecalRoad and are defined in no `.materials.json` / `.cs` anywhere.
# Where the ART for one of them does exist in the level's own tree it is borrowed instead of
# dropping the spline: Royal Farms 2015 (49 splines) and World Finals 18 Racing (22, up to 82 m
# long) both lose their chalk lines otherwise, and both levels ship `chalk_marking_d.dds` - the
# very map the same levels' `chaulk2` uses at alpha 0.686.
MISSING_MAT_SUBSTITUTE = {
    "ChaulkLine": {
        "base": "chalk_marking_d.dds", "factor": [1.0, 1.0, 1.0], "opacityFactor": 0.686,
        "note": "ChaulkLine is a base-game material (no definition in any archive) -> "
                "chalk_marking_d.dds from this level at alpha 0.686",
    },
}

# Where a map's basename may live. The material json paths are authoritative; this is only the
# fallback search for when the referenced file is missing and its sibling is shipped elsewhere.
MAP_SEARCH_DIRS = (
    "levels/Allegiant2026Racing/art/decals/BM_Paint_Side/",
    "levels/Allegiant2026Racing/art/decals/BM_Paint_Base/",
    "levels/Allegiant2026Racing/art/decals/BM_Dirt_Smooth/",
    "levels/Allegiant2026Racing/art/decals/BM_Dirt_Track/",
    "levels/Allegiant2026Racing/art/decals/BM_Dirt_MT_Treads/",
    "levels/Allegiant2026Racing/art/decals/BM_Dirt_Opacity/",
    "levels/Allegiant2026Racing/art/decals/BM_Chalk_Real/",
    "levels/Allegiant2026Racing/art/decals/BM_Paint_Decals/",
    "levels/Allegiant2026Racing/art/decals/BM_Water/",
    "levels/Allegiant2026Racing/art/terrains/Dirt/",
    "levels/Allegiant2026Racing/art/terrains/DirtColors/",
    "levels/Allegiant2026Freestyle/art/terrains/DirtColors/",
    "levels/Allegiant2026Freestyle/art/terrains/Dirt/",
)

# --------------------------------------------------------------------------- DDS ----

_DXGI_RGBA = {28, 29}            # R8G8B8A8_UNORM / _SRGB
_DXGI_BGRA = {87, 88, 90, 91}    # B8G8R8A8 variants
_DXGI_BC1 = {70, 71, 72}
_DXGI_BC2 = {73, 74, 75}
_DXGI_BC3 = {76, 77, 78}
_DXGI_BC4 = {79, 80, 81}                      # BC4_TYPELESS / _UNORM / _SNORM (1 channel)


def _bc1_as_bc3(blocks):
    """BC1/DXT1 blocks (8 bytes: c0, c1, 32-bit indices) -> the 16-byte BC3 colour layout
    `_decode_bc_color` reads (colour at 8..11, indices at 12..15). BC1's 2-bit palette is the
    same table, so the colour half of a BC3 block is all a DXT1 texture carries."""
    out = np.zeros((blocks.shape[0], 16), np.uint8)
    out[:, 8:12] = blocks[:, 0:4]
    out[:, 12:16] = blocks[:, 4:8]
    return out


def _rgb565(v):
    r = ((v >> 11) & 0x1F).astype(np.float32)
    g = ((v >> 5) & 0x3F).astype(np.float32)
    b = (v & 0x1F).astype(np.float32)
    out = np.empty(v.shape + (3,), np.float32)
    out[..., 0] = r * (255.0 / 31.0)
    out[..., 1] = g * (255.0 / 63.0)
    out[..., 2] = b * (255.0 / 31.0)
    return out


def _decode_bc_color(blocks):
    """blocks: (n, 16) uint8 -> (n, 4, 4, 4) float32 RGBA (colour part; alpha 255)."""
    n = blocks.shape[0]
    c0v = blocks[:, 8].astype(np.uint16) | (blocks[:, 9].astype(np.uint16) << 8)
    c1v = blocks[:, 10].astype(np.uint16) | (blocks[:, 11].astype(np.uint16) << 8)
    e0 = _rgb565(c0v)
    e1 = _rgb565(c1v)
    four = (c0v > c1v)[:, None].astype(np.float32)
    e2 = four * ((2.0 * e0 + e1) / 3.0) + (1.0 - four) * ((e0 + e1) / 2.0)
    e3 = four * ((e0 + 2.0 * e1) / 3.0)
    pal = np.stack([e0, e1, e2, e3], axis=1)            # (n,4,3)

    idx_bits = (blocks[:, 12].astype(np.uint32)
                | (blocks[:, 13].astype(np.uint32) << 8)
                | (blocks[:, 14].astype(np.uint32) << 16)
                | (blocks[:, 15].astype(np.uint32) << 24))
    out = np.empty((n, 16, 4), np.float32)
    ar = np.arange(n)
    for k in range(16):
        sel = ((idx_bits >> (2 * k)) & 3).astype(np.int64)
        out[:, k, :3] = pal[ar, sel]
    out[..., 3] = 255.0
    return out.reshape(n, 4, 4, 4)


def _decode_bc3_alpha(blocks):
    """BC3/DXT5 alpha: 8-bit block selectors, 16 x 3-bit indices -> (n,16) float32."""
    n = blocks.shape[0]
    a0 = blocks[:, 0].astype(np.float32)
    a1 = blocks[:, 1].astype(np.float32)
    six = a0 > a1                                   # 8-value ramp vs 6-value + 0/255 ramp
    pal = np.zeros((n, 8), np.float32)
    pal[:, 0] = a0
    pal[:, 1] = a1
    for i in range(1, 7):
        t = i / 7.0
        pal[:, 1 + i] = np.where(six, a0 * (1 - t) + a1 * t, 0.0)
    for i in range(1, 5):
        t = i / 5.0
        pal[:, 1 + i] = np.where(six, pal[:, 1 + i], a0 * (1 - t) + a1 * t)
    pal[:, 7] = np.where(six, pal[:, 7], 255.0)

    bits = (blocks[:, 2].astype(np.uint64)
            | (blocks[:, 3].astype(np.uint64) << 8)
            | (blocks[:, 4].astype(np.uint64) << 16)
            | (blocks[:, 5].astype(np.uint64) << 24)
            | (blocks[:, 6].astype(np.uint64) << 32)
            | (blocks[:, 7].astype(np.uint64) << 40))
    out = np.empty((n, 16), np.float32)
    ar = np.arange(n)
    for k in range(16):
        sel = ((bits >> np.uint64(3 * k)) & np.uint64(7)).astype(np.int64)
        out[:, k] = pal[ar, sel]
    return out


def _decode_bc2_alpha(blocks):
    """BC2/DXT3 alpha: 4-bit explicit alpha, 16 x 4-bit -> (n,16)."""
    vals = blocks[:, :8].reshape(-1, 8)
    out = np.empty((blocks.shape[0], 16), np.float32)
    for k in range(16):
        nib = (vals[:, k // 2] >> (4 * (k % 2))) & 0x0F
        out[:, k] = nib.astype(np.float32) * (255.0 / 15.0)
    return out


def _blocks_to_image(px, w, h):
    """(nb, 4, 4, C) block grid -> (h, w, C)."""
    nby, nbx = h // 4, w // 4
    img = px.reshape(nby, nbx, 4, 4, px.shape[-1]).transpose(0, 2, 1, 3, 4)
    return img.reshape(h, w, px.shape[-1])


def decode_dds(data):
    """Decode a DDS blob (raw RGBA or BC1/BC2/BC3, DX10 header or legacy fourcc) -> PIL RGBA.

    The level's decal maps ship as DX10 BC3 (texconv writes dxgi 78 for the colour maps and
    98/99 for the data maps; all three are exactly 1 byte/pixel BC3 blocks, which the payload
    size confirms) and Pillow cannot read those, hence the block decoder above.
    """
    if data[:4] != b"DDS ":
        raise ValueError("not a DDS")
    height, width = struct.unpack("<II", data[12:20])
    pfflags = struct.unpack("<I", data[80:84])[0]
    fourcc = data[84:88]
    off = 128
    dxgi = None
    if fourcc == b"DX10":
        dxgi = struct.unpack("<I", data[128:132])[0]
        off = 148
    payload = data[off:]

    if dxgi is None and not (pfflags & 0x4):
        arr = np.frombuffer(payload[:width * height * 4], np.uint8).reshape(height, width, 4)
        return Image.fromarray(arr[..., [2, 1, 0, 3]].copy(), "RGBA")
    if dxgi in _DXGI_RGBA:
        arr = np.frombuffer(payload[:width * height * 4], np.uint8).reshape(height, width, 4)
        return Image.fromarray(arr.copy(), "RGBA")
    if dxgi in _DXGI_BGRA:
        arr = np.frombuffer(payload[:width * height * 4], np.uint8).reshape(height, width, 4)
        return Image.fromarray(arr[..., [2, 1, 0, 3]].copy(), "RGBA")

    if fourcc == b"DXT1" or dxgi in _DXGI_BC1:
        kind, bsz = "bc1", 8
    elif fourcc == b"DXT3" or dxgi in _DXGI_BC2:
        kind, bsz = "bc2", 16
    elif fourcc == b"DXT5" or dxgi in _DXGI_BC3:
        kind, bsz = "bc3", 16
    elif fourcc in (b"BC4U", b"BC4S", b"ATI1") or dxgi in _DXGI_BC4:
        kind, bsz = "bc4", 8
    else:
        px = width * height                        # BC3 = 1 B/px, BC1 = 0.5 B/px
        if len(payload) >= px:
            kind, bsz = "bc3", 16
        elif len(payload) >= px // 2:
            kind, bsz = "bc1", 8
        else:
            raise NotImplementedError(f"unsupported DDS (fourcc={fourcc!r} dxgi={dxgi})")

    nb = (width // 4) * (height // 4)
    need = nb * bsz
    if len(payload) < need:
        # a truncated payload is not a decodable texture - say so instead of raising a reshape
        # error from inside numpy (the caller then degrades that one tile)
        raise ValueError("DDS %dx%d %s needs %d payload bytes, has %d"
                         % (width, height, kind, need, len(payload)))
    # A file may carry a full mip chain (BC4 4096x4096 is 8.4 MB + mips = 11.2 MB); the atlas only
    # ever wants the top level, which is the first nb blocks.
    blk = np.frombuffer(payload[:need], np.uint8).reshape(nb, bsz)
    if kind == "bc4":
        # one channel, same 8-byte ramp layout as BC3's alpha half: use it as grey + alpha so
        # alpha_of() (which prefers the alpha channel when it varies) reads the mask
        a = _decode_bc3_alpha(blk).reshape(nb, 4, 4)
        img = _blocks_to_image(np.stack([a, a, a, a], axis=-1), width, height)
    else:
        rgba = _decode_bc_color(_bc1_as_bc3(blk) if kind == "bc1" else blk)
        if kind == "bc2":
            rgba[..., 3] = _decode_bc2_alpha(blk).reshape(nb, 4, 4)
        elif kind == "bc3":
            rgba[..., 3] = _decode_bc3_alpha(blk).reshape(nb, 4, 4)
        img = _blocks_to_image(rgba, width, height)
    return Image.fromarray(np.clip(img + 0.5, 0, 255).astype(np.uint8), "RGBA")


# ------------------------------------------------------------------ image helpers ----

def srgb_to_lin(c):
    c = np.asarray(c, np.float32)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(c):
    c = np.clip(np.asarray(c, np.float32), 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


class Level:
    """Lazy, cached reader for the level zip (nothing is extracted to disk)."""

    def __init__(self, z, mats):
        self.z = z
        self.names = {n.lower(): n for n in z.namelist()}
        self.cache = {}
        self.notes = []
        self.mats = mats

    def resolve(self, path):
        """Level asset path -> zip entry name, retrying the extensions the archive really uses."""
        p = path.lstrip("/")
        stem, ext = os.path.splitext(p)
        tries = [p]
        for e in (".dds", ".png", ".jpg", ".jpeg", ".data.png", ".color.png"):
            if e != ext.lower():
                tries.append(stem + e)
        for t in tries:
            hit = self.names.get(t.lower())
            if hit:
                if t != p:
                    self.notes.append(f"{os.path.basename(p)} -> {os.path.basename(hit)} (extension retry)")
                return hit
        return None

    def find(self, basename):
        """Locate a map by basename anywhere in the decal / dirt art tree."""
        for d in MAP_SEARCH_DIRS:
            hit = self.resolve(d + basename)
            if hit:
                return "/" + hit
        return None

    def load(self, path):
        """HxWx4 float32 0..1 array, straight from the archive."""
        key = path.lower()
        if key in self.cache:
            return self.cache[key]
        zname = self.resolve(path)
        if zname is None:
            raise KeyError(path)
        raw = self.z.read(zname)
        if zname.lower().endswith(".dds"):
            im = decode_dds(raw)
        else:
            im = Image.open(io.BytesIO(raw))
            im.load()
        arr = np.asarray(im.convert("RGBA"), np.uint8).astype(np.float32) / 255.0
        self.cache[key] = arr
        return arr

    def load_by_name(self, basename):
        path = self.find(basename)
        if path is None:
            raise KeyError(basename)
        return self.load(path)


def alpha_of(arr):
    """Opacity map value: the alpha channel when it carries data, else luminance."""
    if arr.shape[2] == 4 and float(arr[..., 3].std()) > 0.01:
        return arr[..., 3]
    return np.clip(0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2], 0.0, 1.0)


def resize(arr, size):
    """Lanczos resize of a float 0..1 HxWxC array to (size, size)."""
    if arr.shape[0] == size and arr.shape[1] == size:
        return arr
    chans = []
    for c in range(arr.shape[2]):
        im = Image.fromarray(np.clip(arr[..., c] * 255.0 + 0.5, 0, 255).astype(np.uint8), "L")
        chans.append(np.asarray(im.resize((size, size), Image.LANCZOS), np.float32) / 255.0)
    return np.stack(chans, axis=-1)


# ------------------------------------------------------------------- materials ----

def read_materials(z):
    doc = MATERIALS_TABLE if MATERIALS_TABLE is not None else json.loads(
        z.read(MATERIALS_JSON).decode("utf-8", "replace"))
    out = {}
    for name, m in doc.items():
        st = (m.get("Stages") or [{}])[0]
        factor = st.get("baseColorFactor") or st.get("diffuseColor") or [1, 1, 1, 1]
        # The 4th component of baseColorFactor/diffuseColor IS the material's opacity, exactly as
        # it is in a legacy Torque script. Reading only the RGB left Hampton 2010's
        # BM_Dirt_SplatterB (27 splines) and BM_Paint_Side_ColorC drawn at alpha 1.0 when the
        # level asks for 0.0588 - a 17x-too-opaque dirt patch instead of a faint smudge. An
        # explicit `opacityFactor` still wins; a 4th component ABOVE 1 (BM_MonsterJamLogo /
        # BM_StarPaint ship 1.1765 = "more opaque than opaque") cannot make a ribbon opaque twice,
        # so it is left alone.
        op = st.get("opacityFactor")
        fv = [float(x) for x in factor]
        if op is None and len(fv) >= 4 and 0.0 <= fv[3] < 0.999:
            op = fv[3]
        out[name] = {
            "base": st.get("baseColorMap") or st.get("colorMap") or None,
            "opacity": st.get("opacityMap") or None,
            "factor": [float(x) for x in factor[:3]],
            "opacityFactor": float(1.0 if op is None else op),
            "alphaRef": m.get("alphaRef"),
            "note": m.get("note"),
        }
    return out


#: `singleton Material(Name : Parent) { key = value; ... };` — Torque's material script syntax.
CS_MATERIAL_RE = re.compile(
    r"singleton\s+Material\s*\(\s*\"?([A-Za-z0-9_.\-]+)\"?\s*(?::\s*[A-Za-z0-9_]+)?\s*\)\s*\{(.*?)\}\s*;",
    re.S)


def cs_materials(text):
    """A Torque material script -> the same table shape read_materials() reads.

    A LEGACY level binds its DecalRoad materials in SCRIPT, not in a `*.materials.json`:
    World Finals 18 (freestyle 3 103 splines, racing 2 859), World Finals 20 (155) and Royal
    Farms Arena 2015 (65) define `chaulk2`, `Utah_dirt_road`, `dirtroad_tracks`, `Utah_dirt_trail`
    only in `levels/<Level>/art/road/materials.cs`, and their `art/decals/*.materials.json` (where
    one exists at all) holds SHAPE materials instead. Only the fields read_materials() consumes are
    translated: `diffuseMap[0]` -> colorMap, `diffuseColor[0]` -> baseColorFactor (a flat colour
    with no map is a real case — `chaulk2` is 0.996 white with no map at all), plus opacityMap.
    Bare filenames resolve later through LevelView.find(), which searches the level's own tree
    first, so the script's relative paths need no rewriting here.
    """
    out = {}
    for m in CS_MATERIAL_RE.finditer(text or ""):
        name, body = m.group(1), m.group(2)
        st = {}
        # Torque spells a material's colour map two ways and a level uses one or the other:
        # `diffuseMap[0]` (modern) and `colorMap[0]` (what the LEGACY v8 road materials use -
        # World Finals 18's `chaulk2` = chalk_marking_d.dds, `Utah_dirt_road` =
        # dirtroad_tracks_d.dds, `Utah_dirt_road1` = Utah_dirt_road_d.dds). Reading only
        # `diffuseMap` left all three with NO map, so 3 085 of WF18's 3 101 splines collapsed
        # into one flat white swatch at the material's 0.686 alpha - a white sheet on the
        # level's white floor, i.e. "there is no paint on World Finals 18". Every one of those
        # maps IS in the zip, beside the script.
        dm = (re.search(r"diffuseMap\s*\[\s*0\s*\]\s*=\s*\"([^\"]+)\"", body)
              or re.search(r"colorMap\s*\[\s*0\s*\]\s*=\s*\"([^\"]+)\"", body))
        if dm:
            st["colorMap"] = dm.group(1)
        dc = re.search(r"diffuseColor\s*\[\s*0\s*\]\s*=\s*\"([^\"]+)\"", body)
        if dc:
            try:
                nums = [float(x) for x in dc.group(1).split()][:4]
            except ValueError:
                nums = []
            if len(nums) >= 3:
                st["baseColorFactor"] = (nums[:3] + [1.0])
                # The 4th component IS the opacity: every flat `translucent = "1"` material in
                # these levels is `... 0.68599999` (chaulk2, Utah_dirt_road, dirtroad_tracks).
                if len(nums) == 4 and nums[3] < 1.0 and \
                        re.search(r"translucent\s*=\s*\"?1", body):
                    st["opacityFactor"] = max(0.0, nums[3])
        om = re.search(r"(?:opacityMap|alphaMap)\s*\[\s*0\s*\]\s*=\s*\"([^\"]+)\"", body)
        if om:
            st["opacityMap"] = om.group(1)
        out[name] = {"name": name, "mapTo": "unmapped_mat", "Stages": [st]}
    return out


def borrow_mask(mask_basename):
    """A mask no archive ships, borrowed from an already-imported track's tile.

    `convert_decals` writes one reference PNG per tile to
    `public/assets/tracks/<id>/tex/tiles/<tile>.png` with the material's opacity mask in the ALPHA
    channel, and each track's decals.json names the mask file that tile was built from. So a
    mask the current level's archive does not ship can be recovered from a track that does ship
    it - the art is the same across Monster Jam levels: World Finals 24's `BM_Dirt_Red` points at
    `DirtyDirt1_o.data.png`, which is in NO archive here, while the colour map it masks
    (`BaseDirt_MonsterJam_B_Blue.png`) belongs to the BaseDirt family every Minneapolis /
    Birmingham / Hampton tile masks with `BaseDirt_O.data.png`. Without this those 14 splines draw
    as a hard-edged opaque slab.
    Returns (png path, "<track id>:<tile>") or None.
    """
    base = mask_basename.lower()
    for d in sorted(os.listdir(TRACKS_DIR)) if os.path.isdir(TRACKS_DIR) else []:
        j = os.path.join(TRACKS_DIR, d, "decals.json")
        if not os.path.isfile(j):
            continue
        try:
            doc = json.load(open(j, "r", encoding="utf-8"))
        except Exception:                                           # noqa: BLE001
            continue
        for t in doc.get("tiles", []):
            if (t.get("mask") or "").lower() == base:
                p = os.path.join(TRACKS_DIR, d, "tex", "tiles", str(t.get("name")) + ".png")
                if os.path.isfile(p):
                    return p, "%s:%s" % (d, t.get("name"))
    return None


#: Opacity maps the level asks for that no archive in the set ships, mapped to the mask FILE of the
#: same art family that other levels do ship (see borrow_mask).
MISSING_OPACITY_SUBSTITUTE = {
    "DirtyDirt1_o.data.png": "BaseDirt_O.data.png",
}


def family_of(name):
    if name.startswith(PAINT_MATS):
        return "paint"
    if name.startswith(DIRT_MATS):
        return "dirt"
    return "paint"                  # an unknown material draws on top of the grunge, never under it


def read_roads(props):
    """Both DecalRoad lists, reduced to what the ribbon builder needs (three-space, Y-up)."""
    roads = []
    for key in ("decals", "decalsOther"):
        for e in props[key]:
            nodes = e["nodes"]
            n = len(nodes)
            widths = e.get("widths")
            if not widths or len(widths) != n:       # props.json stores them only when they vary
                widths = [e["scale"]] * n
            fade = e.get("startEndFade") or [0.0, 0.0]
            roads.append({
                "m": e["decal"],
                "p": 50 if e.get("renderPriority") is None else e["renderPriority"],
                "t": e.get("textureLength"),
                "f": [round(float(fade[0]), 3), round(float(fade[1]), 3)],
                "w": [round(float(x), 3) for x in widths],
                "n": [round(float(v), 3) for pt in nodes for v in pt[:3]],
                "g": e["group"],
            })
    return roads


# ---------------------------------------------------------------------- atlases ----

def build_groups(roads, mats, lv):
    """Bucket the materials used by the roads into (base map, opacity map) groups."""
    counts = {}
    for r in roads:
        counts[r["m"]] = counts.get(r["m"], 0) + 1

    groups = {}
    for name, cnt in counts.items():
        m = mats.get(name)
        if m is None:
            g = groups.setdefault(("?", "?", family_of(name)), {"mats": {}, "note": "no material definition"})
            g["mats"][name] = cnt
            continue
        base, note = None, None
        if m["base"]:
            bname = os.path.basename(m["base"])
            hit = lv.resolve(m["base"])
            if hit is None:
                sub = MISSING_BASE_SUBSTITUTE.get(bname)
                if sub is not None:
                    note = f"{bname} is not in the archive -> {sub}"
                    hit = lv.find(sub)
                if hit is None:
                    loose = lv.find(bname)          # the same map shipped elsewhere in the archive
                    if loose is not None:
                        note = f"{bname} -> {os.path.basename(loose)} (found elsewhere in the archive)"
                        hit = loose
                if hit is None:
                    # A map the archive does not ship at all. Degrade THIS one tile to its flat
                    # baseColorFactor instead of failing the whole paint layer: Atlanta 2009 and
                    # Atlanta 25 both reference decal art that only exists in the base game, and
                    # one absent map used to abort all 410 / 641 splines of the level.
                    note = f"{bname} is not in the archive -> flat baseColorFactor"
            base = hit.lstrip("/") if hit else None
        opac = None
        if m["opacity"]:
            opac = lv.find(os.path.basename(m["opacity"]))
            if opac is None:
                # the mask ships in no archive - borrow the same-family mask from an already
                # imported track's tile (MISSING_OPACITY_SUBSTITUTE) rather than drawing opaque
                sub_name = MISSING_OPACITY_SUBSTITUTE.get(os.path.basename(m["opacity"]))
                hit = borrow_mask(sub_name) if sub_name else None
                if hit:
                    opac = "@tile:" + hit[0]
                    note = (note + "; " if note else "") + \
                           "%s is in no archive -> mask borrowed from %s (%s)" % (
                               os.path.basename(m["opacity"]), hit[1], sub_name)
                else:
                    note = note or f"{os.path.basename(m['opacity'])} is not in the archive -> opaque"
            else:
                opac = opac.lstrip("/")
        key = (base, opac, family_of(name))
        g = groups.setdefault(key, {"mats": {}, "note": m.get("note")})
        if g["note"] is None:
            g["note"] = note or m.get("note")
        g["mats"][name] = cnt

    def order(item):
        (_base, _opac, fam), g = item
        default = max(g["mats"].items(), key=lambda kv: (kv[1], kv[0]))[0]
        return (0 if fam == "paint" else 1, default)

    return sorted(groups.items(), key=order)


#: A variant whose baseColorFactor needs a tint ratio further than this from the tile's baked
#: default gets its OWN tile instead. The runtime tint is a single linear-light multiplier on an
#: 8-bit tile, so it can only stretch so far: World Finals 24 bakes BM_Dirt_Face_alt (a red
#: 0.59,0.009,0.009) and then tints BM_Dirt_Face (blue 0.030,0.248,0.495) by
#: [0.012, 50.8, 64.0] - the blue channel blew through the 64x safety cap, so the blue dirt face
#: painted ~8x too dark in sRGB, and the same for BM_Dirt_Face_Black and Paint_Dirt_Side. Baking
#: that variant its own tile makes the colour exact at the cost of one more slot.
TINT_SPLIT = 3.0


def split_extreme_tints(groups, mats):
    """Give every variant whose factor is >TINT_SPLIT away from its tile's default its own tile."""
    out, moved = [], 0
    for key, g in groups:
        base, opac, fam = key
        if base == "?" or len(g["mats"]) < 2:
            out.append((key, g))
            continue
        default = max(g["mats"].items(), key=lambda kv: (kv[1], kv[0]))[0]
        fd = mats[default]["factor"]
        stay, extra = {}, []
        for m, cnt in g["mats"].items():
            fv = mats[m]["factor"]
            ratio = 1.0
            for c in range(3):
                hi, lo = max(fv[c], fd[c]), min(fv[c], fd[c])
                if hi > 1e-6:
                    ratio = max(ratio, hi / max(lo, 1e-6) if lo > 0.002 else hi / 0.002)
            if ratio > TINT_SPLIT:
                extra.append((m, cnt))
            else:
                stay[m] = cnt
        if not extra:                       # nothing to split: keep the group exactly as it was
            out.append((key, g))
            continue
        if stay:                            # the mild variants keep sharing the baked tile
            out.append((key, {"mats": stay, "note": g.get("note")}))
        for m, cnt in extra:                # ...and each extreme one gets a tile of its own
            out.append(((base, opac, fam) + (m,),
                        {"mats": {m: cnt},
                         "note": (g.get("note") or "") +
                                 ("; " if g.get("note") else "") +
                                 "own tile: tint ratio from %s exceeds %.0fx" % (default, TINT_SPLIT)}))
            moved += 1
    out.sort(key=lambda item: (0 if item[0][2] == "paint" else 1,
                               max(item[1]["mats"].items(), key=lambda kv: (kv[1], kv[0]))[0]))
    return out


def compose_tile(lv, key, default_mat, factor, tile_px=None):
    """One RGBA tile: base * baseColorFactor (multiplied in gamma/sRGB space, see below)
    with the opacity mask as alpha. Returns (tile, mean_base_rgb)."""
    base_path, opac_path, _fam = key[:3]
    m = lv.mats[default_mat]
    tile_px = tile_px or ATLAS["tile"]
    content = tile_px - 2 * ATLAS["pad"]

    base = None
    if base_path:
        base = lv.load(base_path)
        rgb = resize(base, content)[..., :3]
    else:
        rgb = np.ones((content, content, 3), np.float32)

    if opac_path:
        if opac_path.startswith("@tile:"):
            # a mask borrowed from another track's reference tile: it lives in that PNG's alpha
            tbl = Image.open(opac_path[len("@tile:"):])
            tbl.load()
            arr = np.asarray(tbl.convert("RGBA"), np.float32) / 255.0
            mask = resize(np.dstack([arr[..., 3]] * 3), content)[..., 0]
        else:
            mask = resize(np.dstack([alpha_of(lv.load(opac_path))] * 3), content)[..., 0]
        alpha = np.clip(mask, 0.0, 1.0) * m["opacityFactor"]
    elif base is not None and float(base[..., 3].std()) > 0.01:
        # no opacityMap: the colour map's own alpha channel is the shape (BM_MonsterJamLogo)
        alpha = resize(np.dstack([base[..., 3]] * 3), content)[..., 0]
    else:
        # A material with NO map at all is a flat colour (legacy `chaulk2`, `Utah_dirt_road`,
        # `dirtroad_tracks` — the 4th diffuseColor component, 0.686, is its opacity). Drawn
        # opaque, World Finals 18's 2 863 chalk splines became a solid white sheet over the dirt.
        alpha = np.ones((content, content), np.float32) * float(m.get("opacityFactor") or 1.0)

    # The factor is applied to the texture's stored (sRGB) values, not in linear light. That is
    # what the level's numbers only make sense under: BM_Dirt_Track (base 0.683) * 0.51 lands
    # within 0.01 of the shipped dirt albedo (0.364/0.314/0.248) and BM_Chalk_Real (0.845) * 0.85
    # comes out at 0.72 = chalk white, while BM_Paint_Side (0.83) * 0.175 comes out dark.
    # Multiplying in linear light instead left every dirt/paint decal 3x brighter than the dirt
    # and bleached the whole arena white (measured: ground pixel 0.45 -> 0.78 sRGB).
    out_rgb = np.clip(rgb * np.array(factor, np.float32), 0.0, 1.0)
    tile = np.dstack([out_rgb, np.clip(alpha, 0.0, 1.0)]).astype(np.float32)
    p = ATLAS["pad"]           # clamped gutter: keeps mip levels from bleeding the next tile in
    return np.pad(tile, ((p, p), (p, p), (0, 0)), mode="edge"), rgb.reshape(-1, 3).mean(axis=0)


def choose_layout(groups):
    """Per-family atlas geometry: (tile px, cols, rows) for the tiles the splines really use.

    Two things were wrong with the old layout. It sized `rows` from the level's WHOLE material
    table instead of from the (base map, opacity map) pairs the level's DecalRoads use, so Las
    Vegas FS Mania - 8 tiles, 5 paint + 3 dirt - got two 2048 x 2048 sheets with 68 % of the
    pixels empty; and a tile is one 512 px square of art no matter how few of them there are, so
    with the sheet already paid for there was nothing to spend the spare pixels on.

    Now: cols = SHEET_WIDTH // tile (never a wider sheet), rows = ceil(n / cols), and the paint
    family - the logo, the chalk, the coloured swaths, the art with edges in it - takes 1024 px
    tiles whenever its tiles still fit that 2048-wide sheet (<= PAINT_TILE_MAX_COUNT of them).
    Anything with more tiles (Allegiant, World Finals 25, Atlanta) keeps exactly the sheet it
    has today: 512 px tiles, 4 columns, rows = pow2(ceil(n / 4)).
    """
    counts = {}
    for key, _g in groups:
        fam = key[2]
        counts[fam] = counts.get(fam, 0) + 1
    plan = {}
    for fam, n in counts.items():
        tile = ATLAS["tile"]
        if fam == "paint" and n <= PAINT_TILE_MAX_COUNT:
            tile = PAINT_TILE_MAX
        cols = max(1, SHEET_WIDTH // tile)
        rows = max(1, -(-n // cols))
        if tile == 512:                     # keep the old power-of-two row count for 512 sheets
            rows = 1
            while rows * cols < n:
                rows *= 2
        plan[fam] = (tile, cols, rows)
    return plan


# -------------------------------------------------------------- chalk colour ----
# WHY THIS EXISTS. Four imported venues draw their lane markings with a material whose texture is
# *pure white*, and their level ships no colour decal material at all (measured, not assumed):
#
#   royal-farms-arena-2015   ChaulkLine  = art/road/chalk_marking_d.dds, 247/251/247 RGB
#   world-finals-18-*        chaulk2 / ChaulkLine = the same white chalk_marking_d.dds
#   world-finals-20-*        Utah_dirt_trail, drawn [0.626 0.622 0.626] - its only thin line
#                            material; the level has no chalk material whatsoever
#   birmingham-2027-*        BM_Chalk_Real, drawn [0.715 0.715 0.715] over BM_Paint_Side2_D.jpg
#
# The modern venues read as coloured because their material tables ALSO carry
# BM_Paint_*_ColorA / _ColorB / _ColorC / _ColorPurple swaths (Allegiant 2026, World Finals 25,
# US Bank Minneapolis). These four have none, so a floor full of white chalk is all they can draw.
#
# So this is a DELIBERATE, DOCUMENTED STYLISATION: recolour the venue's lane markings - the thin,
# straight, long runs on the arena floor - with colours MEASURED off paint art the game already
# ships and already draws (the donor swatches below; nothing here is a hand-typed colour or a new
# texture), and leave every other spline - dirt swaths, tread marks, asphalt road surfaces, the
# short chalk dabs of the floor art, everything painted on a ramp - exactly as the level asks.
#
# THE RULE (chalk_marks(); a pure function of the spline data - no randomness, no per-frame or
# per-run state, so re-running the converter reproduces the same file byte for byte):
#   1 MARKING = mean width <= 1.2 m (a paint LINE: every swath and road surface in these levels is
#               2-15 m wide), straightness (end to end / arc length) >= 0.75 (a run, not the curls
#               of the floor logo art), mean height <= the venue's own floor + 2 m (the floor is
#               the 10th percentile of all its spline heights - the ramps and berms are above it),
#               and length >= max(6 m, 15 % of the venue's longest such floor line) - the 15 %
#               is what makes the rule size-relative: World Finals 18's floor lines are 160 m and
#               its threshold lands at 24 m, Royal Farms' longest is 10 m and its threshold at 6 m.
#               At most CHALK_MAX_MARKS of them (longest first, ties broken on the centroid).
#   2 FRAME   = the markings' length-weighted centre, and the lane direction from a doubled-angle
#               average of their segment headings (so a line's direction and its reverse count the
#               same and the axis never flips between runs); the lateral axis is the perpendicular.
#   3 COLOUR  = a marking that crosses the venue's centre line (spans it by more than S on BOTH
#               sides) is a cross-floor run -> ColorC (yellow). Otherwise its centroid's lateral
#               offset from the centre decides: beyond -S -> ColorA (red), beyond +S -> ColorB
#               (blue), inside S -> left WHITE (that is the centre/boundary run). S is 10 % of the
#               markings' lateral half-span, never less than 4 m.
#
# The recolour costs no atlas pixels: the road's `m` is repointed at a synthetic material
# ("BM_Chalk_Real@ColorA") that shares the SAME atlas tile and only carries a different linear-light
# tint, which is exactly how the modern venues tint their ColorA/B/C variants of one tile. The
# src/trackDecals.ts + src/trackPreviewPaint.ts look both up by name through
# `doc.materials[road.m]`, so nothing in the renderer changes.
#
# It is recorded in decals.json -> "chalkColor" (rule, scalars, buckets, the measured palette and
# every synthetic material's tint), which makes it auditable, and `convert_decals.py --track <id>
# --no-chalk-color` reverts the track to the level's own white chalk. It is sticky: a track that
# already records the rule keeps it when regenerated without a flag, so `--all-tracks` cannot
# silently undo it.
CHALK_RULE = "chalk-paint-v5"
CHALK_MAX_W = 1.2               # m - a paint line, not a swath
CHALK_MIN_LEN = 6.0             # m - a stroke, not a dab
CHALK_LEN_FRAC = 0.15           # ...and at least 15 % of the venue's longest floor line
CHALK_MIN_STRAIGHT = 0.75       # end-to-end / arc length
CHALK_FLOOR_BAND = 2.0          # m above the venue's floor level that still counts as the floor
CHALK_SIDE_FRAC = 0.10          # lateral offset that counts as "off the centre line"
CHALK_SIDE_MIN = 4.0            # m - floor on that threshold
CHALK_MAX_MARKS = 48            # cap on recoloured splines per venue

#: DASH CHAINS (rule v2 - the v1 length test alone cannot see a dashed lane). royal-farms-arena-2015
#: is 49 ChaulkLine splines and almost all of them are SHORT DASHES (1.08 m x 0.5 m strokes 0.5 m
#: apart, plus a few 2.3-3.4 m ones), so the v1 length test caught 6 of the 49 and the arena floor
#: read white. A run of collinear dashes IS a lane, so the dashes are chained into RUNS first and
#: the run - not the dash - carries the colour: one lane, one colour, dashes and gaps alike.
CHALK_CHAIN_MAX_DASH = 3.5       # m - longer than this is a lane, not a dash (the per-spline rule
                                 # takes over at CHALK_MIN_LEN = 6 m, so the two never overlap)
CHALK_CHAIN_MIN_STRAIGHT = 0.9   # a dash is a straight stroke
CHALK_CHAIN_ANGLE = 6.0          # deg - neighbouring dashes agree on heading this closely (over a
                                 # 1-3 m stroke the heading is noisy; the lateral test below is
                                 # what actually keeps a run straight)
CHALK_CHAIN_LAT = 1.0            # m - every endpoint of one dash lies within this of the other's
                                 # axis line, and the two midpoints within this of each other
CHALK_CHAIN_GAP = 1.25           # m - widest gap between two consecutive dashes
CHALK_CHAIN_OVERLAP = 0.6        # m - adjacent dashes may overlap by this much
CHALK_CHAIN_MIN_DASHES = 2       # a run is at least this many dashes (royal-farms' side lanes are
                                 # two 2.3-3.4 m strokes laid end to end)
CHALK_CHAIN_MIN_LEN = 3.0        # m - end to end, the gaps included
CHALK_CHAIN_BAND = 3.0           # m above the floor: royal-farms' sculpted track rises 2.5 m, so the
                                 # +2 m floor band of the per-spline test is too tight for its dashes
CHALK_CHAIN_SIDE_MIN = 1.0       # m - the run-relative floor on the centre band (see chain_runs)

#: GHOSTED CHALK (kept as the RECORD of why a white-chalk venue reads as no paint at all).
#: The renderer applies BeamNG's per-road start/end fade as VERTEX ALPHA:
#:     alpha = min(1, s / f0) * min(1, (total - s) / f1)        (src/trackDecals.ts fadeAlpha)
#: so a road shorter than its own fade can NEVER reach full strength. royal-farms-arena-2015
#: authors 5-15 m (and 100/30 m) fades on 1.08-10.11 m chalk: measured peak vertex alpha 0.0061
#: to 0.1135 (26 of 26 markings, mean 0.0215), so the ribbon drew at 0.5-8.6 % opacity over the
#: dirt - the white lane's pixels read (174,156,121) against a dirt of (147,128,106), i.e. the
#: centre lane the level asks for was simply not there. A venue qualifies as GHOSTED when EVERY
#: marking draws below CHALK_FADE_CLIP of its ink; it is recorded in decals.json, and every
#: recoloured marking (ghosted or not) gets the reference fade instead (see CHALK_PAINT_FADE).
CHALK_FADE_CLIP = 0.5            # a marking that never draws above this fraction of its ink
CHALK_RUN_WIDTH = 1.4            # m - the OLD ribbon width the tinted-chalk rule used (record only)

#: THE REFERENCE PAINT RECIPE (rule v5 - the player's "make them look consistent").
#:
#: Measured, not invented. Across the 14 modern venues the player calls correct (allegiant2026,
#: world-finals-24/25 x2, us-bank-minneapolis-2026 x2, glendale-wf-custom-skills, las-vegas-fs-
#: mania, wmt-nashville/tacoma, sunrise-2026, houston-26-fall, allegiant-2026-racing):
#:
#:   * A COLOURED LANE IS A 5 m PAINT BAND. 615 BM_Paint_*_ColorA/B/C spline nodes: width p10/p50/
#:     p90 = 3.1 / 5.0 / 7.0 m (ColorA median 5.0, ColorB 5.0, ColorC 6.0); length p10/p50/p90 =
#:     2.9 / 6.6 / 16.7 m; L/w p05 = 0.43, i.e. the art really does include bands wider than they
#:     are long, so no width cap is needed. Start/end fade median 0.5-1.0 m.
#:   * ITS COLOUR IS IN THE ART, NOT IN A TINT. The reference materials that draw the
#:     red/blue/yellow lanes carry tint [1.0, 1.0, 1.0] over a tile whose PIXELS are coloured
#:     (allegiant2026 atlas, alpha>0.5 median RGB, alpha mean / max):
#:         paint_base2_colora  (99, 25, 17)  sat 0.83   alpha 0.53 / 1.00   BM_Paint_Base2_ColorA
#:         paint_base2_colorb  (43, 55, 81)  sat 0.47   alpha 0.53 / 1.00   BM_Paint_Base2_ColorB
#:         paint_base_colorc  (137,110, 35)  sat 0.75   alpha 0.53 / 1.00   BM_Paint_Base_ColorC
#:     That alpha is the level's own Dirt_Blend_O mask: a soft mottled band (0.09 at the U edges,
#:     0.55 through the middle, flat along V), so the dirt shows through the paint by ~half.
#:   * THE WHITE LANE IS CHALK, 0.76 m WIDE, NOT A BAND. BM_Chalk_Real across those venues: width
#:     median 0.72-0.80 m (mean 0.76), fade 0.15-1.0 m, tile chalk_real (186,186,186) at alpha
#:     0.49 mean / 0.92 max. Rendered in game it reads (198,188,189)..(204,201,209), sat 0.04-0.06.
#:
#: So the four white-chalk venues get exactly that: their marking splines are repointed at the
#: borrowed reference artwork above (cropped out of the donor's shipped atlas tile-for-tile, in
#: the donor's own atlas slot size), drawn at CHALK_PAINT_WIDTH / CHALK_WHITE_WIDTH with the
#: reference fade, at the ART's own alpha, and with tint [1,1,1] - no recolouring at all. What
#: stays from the old rule is the geometry: which splines are lane markings (chalk_marks()), the
#: lane frame and which lane is red/blue/left.
CHALK_PAINT_ARTS = {
    # bucket -> the reference material whose artwork is borrowed (and the tile it lives in)
    "ColorA": {"donor": "allegiant2026", "tile": "paint_base2_colora",
               "material": "BM_Paint_Base2_ColorA"},
    "ColorB": {"donor": "allegiant2026", "tile": "paint_base2_colorb",
               "material": "BM_Paint_Base2_ColorB"},
    "ColorC": {"donor": "allegiant2026", "tile": "paint_base_colorc",
               "material": "BM_Paint_Base_ColorC"},
    "white": {"donor": "allegiant2026", "tile": "chalk_real", "material": "BM_Chalk_Real"},
}
CHALK_PAINT_WIDTH = 5.0          # m - the reference colour band (615 nodes, p50; p25 4, p90 7)
CHALK_WHITE_WIDTH = 0.76         # m - the reference chalk lane (BM_Chalk_Real, median 0.72-0.80)
CHALK_PAINT_FADE = 1.0           # m - the reference band's start/end fade (median)
CHALK_WHITE_FADE = 0.5           # m - the reference chalk lane's fade (median 0.15-1.0)
CHALK_FADE_CAP_FRAC = 0.25       # fade is capped at this fraction of the road, so peak alpha = 1
#: WHITE-LANE ALPHA GAIN. The reference venues reach their white lane by STACKING chalk: allegiant
#: 2026 draws 80 BM_Chalk_Real splines and World Finals 25 61-64, in dashes that overlap, so two or
#: three 0.49-alpha chalk bands land on the same pixels and the lane reads (198,188,189) at sat
#: 0.05. These four venues have 1-3 chalk splines and nothing to stack, so the same tile drawn once
#: read (164,145,126) at sat 0.23 - a warm smear of the dirt under it, not a white lane. The gain
#: is the single-ribbon alpha that reproduces the reference's white (measured in game: borrowed
#: chalk_real at alpha x 1.9 -> see decals.json chalkColor.paint.white.alphaGain).
CHALK_WHITE_ALPHA_GAIN = 1.9
BORROW_KEY = "@reference:"       # a group whose art is cropped out of a reference venue's atlas

#: The RENDERED appearance the audit aims at, in sRGB /255: the reference venues' own lane pixels,
#: measured in game in a top-down free-camera frame 13 m above the floor (764x429, fov 78, 5x5
#: medians at the projected spine samples, same-frame dirt control). This replaces the old
#: swatch/tint oracle: with the colour in the borrowed art there is no tint to solve, so the only
#: meaningful target is the pixel the reference lanes actually draw.
#:     venue                      ColorA            ColorB            ColorC          white
#:     allegiant2026              166,106,102       133,113, 94*      144, 98, 77*    198,188,189
#:     world-finals-25-freestyle  189,120,118       111,115,150       198,197,189*    178,162,190
#:     (* the patch a bucket's densest local cluster of splines lands on; a reference venue with
#:      two or three bands of one colour and a cluttered floor gives a noisy single patch, so the
#:      hue family + saturation + the band geometry are the invariant, not the exact triple.)
REF_LANE_RENDERED = {
    "ColorA": {"rgb": [178, 113, 110], "hue": 2.7, "sat": 0.38,
               "venues": {"allegiant2026": [166, 106, 102],
                          "world-finals-25-freestyle": [189, 120, 118]}},
    "ColorB": {"rgb": [111, 115, 150], "hue": 234.0, "sat": 0.26,
               "venues": {"allegiant2026": [133, 113, 94],
                          "world-finals-25-freestyle": [111, 115, 150]}},
    "ColorC": {"rgb": [171, 148, 133], "hue": 35.0, "sat": 0.22,
               "venues": {"allegiant2026": [144, 98, 77],
                          "world-finals-25-freestyle": [198, 197, 189]}},
    "white": {"rgb": [188, 175, 190], "hue": 314.0, "sat": 0.06,
              "venues": {"allegiant2026": [198, 188, 189],
                         "world-finals-25-freestyle": [178, 162, 190]}},
}

CHALK_COLOR = None              # None = inherit from the track's existing decals.json (sticky)


def _road_geometry(r):
    """Length / width / height / straightness / centroid of one road's spline."""
    n = r["n"]
    pts = [(n[i], n[i + 2]) for i in range(0, len(n), 3)]
    if len(pts) < 2:
        return None
    L = sum(math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
    if L <= 1e-6:
        return None
    ys = [n[i + 1] for i in range(0, len(n), 3)]
    w = r.get("w") or []
    return {"pts": pts, "L": L, "w": (sum(w) / len(w)) if w else 0.0,
            "y": sum(ys) / len(ys), "straight": math.dist(pts[0], pts[-1]) / L,
            "cx": sum(p[0] for p in pts) / len(pts), "cz": sum(p[1] for p in pts) / len(pts)}


def _axis(pts):
    """(ux, uz) unit heading of a polyline from end to end (a line's direction and its reverse count
    the same, so callers compare headings through abs(dot))."""
    dx, dz = pts[-1][0] - pts[0][0], pts[-1][1] - pts[0][1]
    d = math.hypot(dx, dz)
    return (dx / d, dz / d) if d > 1e-9 else (0.0, 0.0)


def _base_material(name):
    """'ChaulkLine@ColorA' -> 'ChaulkLine': a dash chains only to its own material's dashes."""
    return str(name or "").split("@")[0]


def chain_runs(gs, floor_y):
    """(runs, pool size). Group the venue's thin straight DASHES into collinear RUNS.

    A dash is a thin (<= CHALK_MAX_W) straight (>= CHALK_CHAIN_MIN_STRAIGHT) stroke no longer than
    CHALK_CHAIN_MAX_DASH, within CHALK_CHAIN_BAND of the venue's floor. Two dashes are joined when
    they carry the same material, their headings agree within CHALK_CHAIN_ANGLE, each one's midpoint
    lies within CHALK_CHAIN_LAT of the other's axis line, and the gap along that axis is between
    -CHALK_CHAIN_OVERLAP and CHALK_CHAIN_GAP (so a run is monotonic: dashes in a row, end to end,
    not a fork or a hatch). Runs of >= CHALK_CHAIN_MIN_DASHES dashes whose end-to-end extent
    (the gaps included - that is the lane's length) is >= CHALK_CHAIN_MIN_LEN are returned with
    their own axis, centroid, extent, ink and member roads. Pure function of the spline data."""
    pool = []
    for r, g in gs:
        if (g["w"] > CHALK_MAX_W or g["straight"] < CHALK_CHAIN_MIN_STRAIGHT
                or g["L"] <= 1e-3 or g["L"] > CHALK_CHAIN_MAX_DASH
                or g["y"] > floor_y + CHALK_CHAIN_BAND):
            continue
        u = _axis(g["pts"])
        if u == (0.0, 0.0):
            continue
        a = g["pts"][0][0] * u[0] + g["pts"][0][1] * u[1]
        b = g["pts"][-1][0] * u[0] + g["pts"][-1][1] * u[1]
        pool.append({"r": r, "g": g, "u": u, "fam": _base_material(r.get("m")),
                     "lo": min(a, b), "hi": max(a, b),
                     "mid": ((g["pts"][0][0] + g["pts"][-1][0]) * 0.5,
                             (g["pts"][0][1] + g["pts"][-1][1]) * 0.5)})
    parent = list(range(len(pool)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    cosang = math.cos(math.radians(CHALK_CHAIN_ANGLE))
    for i in range(len(pool)):
        p = pool[i]
        for j in range(i + 1, len(pool)):
            q = pool[j]
            if p["fam"] != q["fam"]:
                continue
            if abs(p["u"][0] * q["u"][0] + p["u"][1] * q["u"][1]) < cosang:
                continue
            ok = True
            for x, y in ((p, q), (q, p)):
                for pt in (y["mid"], y["g"]["pts"][0], y["g"]["pts"][-1]):
                    dv = (pt[0] - x["mid"][0], pt[1] - x["mid"][1])
                    if abs(-x["u"][1] * dv[0] + x["u"][0] * dv[1]) > CHALK_CHAIN_LAT:
                        ok = False
                        break
                if not ok:
                    break
            if not ok:
                continue
            # gap between the two spans along p's axis (negative when they overlap)
            qp = [pt[0] * p["u"][0] + pt[1] * p["u"][1]
                  for pt in (q["g"]["pts"][0], q["g"]["pts"][-1])]
            gap = max(min(qp) - p["hi"], p["lo"] - max(qp))
            if gap > CHALK_CHAIN_GAP or gap < -CHALK_CHAIN_OVERLAP:
                continue
            ra, rb = find(i), find(j)
            if ra != rb:
                parent[max(ra, rb)] = min(ra, rb)

    groups = {}
    for i, p in enumerate(pool):
        groups.setdefault(find(i), []).append(p)
    runs = []
    for mem in groups.values():
        if len(mem) < CHALK_CHAIN_MIN_DASHES:
            continue
        # the run's own axis: length-weighted doubled-angle average of its dashes' headings
        sc = ss = 0.0
        for p in mem:
            d = p["g"]["L"]
            sc += d * (p["u"][0] ** 2 - p["u"][1] ** 2)
            ss += d * (2.0 * p["u"][0] * p["u"][1])
        th = 0.5 * math.atan2(ss, sc)
        u = (math.cos(th), math.sin(th))
        # monotonic order along the run axis, ties broken on the centroid
        mem.sort(key=lambda p: (round(p["mid"][0] * u[0] + p["mid"][1] * u[1], 3),
                                round(p["mid"][0], 3), round(p["mid"][1], 3)))
        proj = [pt[0] * u[0] + pt[1] * u[1] for p in mem
                for pt in (p["g"]["pts"][0], p["g"]["pts"][-1])]
        extent = max(proj) - min(proj)
        if extent < CHALK_CHAIN_MIN_LEN:
            continue
        ink = sum(p["g"]["L"] for p in mem)
        runs.append({"u": u, "L": extent, "ink": ink, "dashes": len(mem),
                     "cx": sum(p["mid"][0] * p["g"]["L"] for p in mem) / ink,
                     "cz": sum(p["mid"][1] * p["g"]["L"] for p in mem) / ink,
                     "pts": [pt for p in mem for pt in p["g"]["pts"]],
                     "roads": [p["r"] for p in mem],
                     "mat": _base_material(mem[0]["r"].get("m"))})
    # longest first, ties broken on the centroid: the cap never depends on list order
    runs.sort(key=lambda t: (-round(t["L"], 6), round(t["cx"], 3), round(t["cz"], 3)))
    return runs[:CHALK_MAX_MARKS], len(pool)


def _lane_frame(items, weight):
    """(centre x, centre z, lateral axis) of a set of lane markings: length-weighted centroid plus
    the doubled-angle lane direction of their segments, so the axis cannot flip."""
    tot = sum(weight(g) for g in items)
    cx = sum(g["cx"] * weight(g) for g in items) / tot
    cz = sum(g["cz"] * weight(g) for g in items) / tot
    sc = ss = 0.0
    for g in items:
        pts = g["pts"]
        for i in range(len(pts) - 1):
            dx = pts[i + 1][0] - pts[i][0]
            dz = pts[i + 1][1] - pts[i][1]
            d = math.hypot(dx, dz)
            if d < 1e-9:
                continue
            a = math.atan2(dz, dx)
            sc += d * math.cos(2 * a)
            ss += d * math.sin(2 * a)
    th = 0.5 * math.atan2(ss, sc)               # lane direction (mod pi)
    return cx, cz, (-math.sin(th), math.cos(th)), th


def _bucket(g, o, S, lat, ctr_lat):
    """ColorC / ColorA / ColorB / white for one lane marking at lateral offset o."""
    proj = [p[0] * lat[0] + p[1] * lat[1] for p in g["pts"]]
    if min(proj) < ctr_lat - S and max(proj) > ctr_lat + S:
        return "ColorC"             # a run that crosses the centre line = third colour
    if o <= -S:
        return "ColorA"             # the lane on one side
    if o >= S:
        return "ColorB"             # the lane on the other side
    return "white"                  # centre / boundary run - left chalk white


def chalk_marks(roads):
    """(assignment by id(road) -> swatch key, meta). Which splines are lane markings and which
    swatch each one gets - see the chalk-colour notes above for the rule and why it is a pure
    function of the spline data."""
    gs = [(r, _road_geometry(r)) for r in roads]
    gs = [(r, g) for r, g in gs if g]
    ys = sorted(g["y"] for _r, g in gs)
    floor_y = ys[int(0.10 * (len(ys) - 1))] if ys else 0.0
    scal = {"floorY": round(floor_y, 3), "maxWidth": CHALK_MAX_W, "minStraight": CHALK_MIN_STRAIGHT,
            "floorBand": CHALK_FLOOR_BAND, "lenFrac": CHALK_LEN_FRAC, "minLen": CHALK_MIN_LEN,
            "sideFrac": CHALK_SIDE_FRAC, "sideMin": CHALK_SIDE_MIN, "maxMarks": CHALK_MAX_MARKS}
    thin = [(r, g) for r, g in gs
            if g["w"] <= CHALK_MAX_W and g["straight"] >= CHALK_MIN_STRAIGHT
            and g["y"] <= floor_y + CHALK_FLOOR_BAND and g["L"] > 1e-3]
    lmax = max((g["L"] for _r, g in thin), default=0.0)
    lmin = max(CHALK_MIN_LEN, CHALK_LEN_FRAC * lmax)
    marks = [(r, g) for r, g in thin if g["L"] >= lmin]
    # longest first, ties broken on the rounded centroid so the order never depends on list order
    marks.sort(key=lambda t: (-round(t[1]["L"], 6), round(t[1]["cx"], 3), round(t[1]["cz"], 3)))
    marks = marks[:CHALK_MAX_MARKS]
    runs, dash_pool = chain_runs(gs, floor_y)
    scal.update({"floorLines": len(thin), "longestFloorLine": round(lmax, 3),
                 "lenThreshold": round(lmin, 3), "chainedDashes": dash_pool,
                 "chainMaxDash": CHALK_CHAIN_MAX_DASH, "chainAngleDeg": CHALK_CHAIN_ANGLE,
                 "chainLat": CHALK_CHAIN_LAT, "chainGap": CHALK_CHAIN_GAP,
                 "chainMinDashes": CHALK_CHAIN_MIN_DASHES, "chainMinLen": CHALK_CHAIN_MIN_LEN,
                 "chainSideMin": CHALK_CHAIN_SIDE_MIN, "runs": len(runs)})
    if not marks and not runs:
        return {}, {"rule": CHALK_RULE, "scalars": scal, "splines": 0, "recoloured": 0,
                    "note": "no lane marking on this venue's floor - nothing to recolour"}

    # The venue frame comes from the long lines when the venue has them (exactly as rule v1), and
    # from the dash runs only when a venue's floor art is nothing but dashes.
    if marks:
        cx, cz, lat, th = _lane_frame([g for _r, g in marks], lambda g: g["L"])
    else:
        cx, cz, lat, th = _lane_frame(runs, lambda g: g["L"])
    ctr_lat = cx * lat[0] + cz * lat[1]
    scal.update({"centre": [round(cx, 2), round(cz, 2)], "laneAngleDeg": round(math.degrees(th), 2)})

    assign, buckets, run_recs = {}, {}, []
    if marks:
        offs = [((g["cx"] - cx) * lat[0] + (g["cz"] - cz) * lat[1]) for _r, g in marks]
        half = max(abs(o) for o in offs) or 1.0
        S = max(CHALK_SIDE_MIN, CHALK_SIDE_FRAC * half)
        scal["sideThreshold"] = round(S, 2)
        for (r, g), o in zip(marks, offs):
            k = _bucket(g, o, S, lat, ctr_lat)
            buckets[k] = buckets.get(k, 0) + 1
            # `white` is assigned too (rule v5): the centre/boundary lane keeps the reference
            # venue's WHITE chalk art (0.76 m, 0.49 alpha) instead of this venue's ghosted chalk.
            assign[id(r)] = k
    if runs:
        # A run is classified in the same frame by the same rule; only the centre band is measured
        # against the runs themselves (a venue whose whole chalk pattern is 5 m wide cannot be
        # judged against a 4 m band - every dash would land on the centre line and stay white).
        offs = [((g["cx"] - cx) * lat[0] + (g["cz"] - cz) * lat[1]) for g in runs]
        half = max(abs(o) for o in offs) or 1.0
        Sr = max(CHALK_CHAIN_SIDE_MIN, CHALK_SIDE_FRAC * half)
        scal["runSideThreshold"] = round(Sr, 2)
        for g, o in zip(runs, offs):
            k = _bucket(g, o, Sr, lat, ctr_lat)
            for r in g["roads"]:
                buckets[k] = buckets.get(k, 0) + 1
                assign[id(r)] = k
            run_recs.append({"bucket": k, "dashes": g["dashes"], "len": round(g["L"], 2),
                             "ink": round(g["ink"], 2), "lateral": round(o, 2),
                             "centre": [round(g["cx"], 2), round(g["cz"], 2)],
                             "headingDeg": round(math.degrees(math.atan2(g["u"][1], g["u"][0])), 1),
                             "material": g["mat"]})
        scal["runSplines"] = sum(g["dashes"] for g in runs)
    meta = {"rule": CHALK_RULE, "scalars": scal, "splines": len(marks), "recoloured": len(assign),
            "buckets": dict(sorted(buckets.items()))}
    if run_recs:
        meta["runs"] = sorted(run_recs, key=lambda d: (d["bucket"], -d["len"],
                                                       d["centre"][0], d["centre"][1]))
        meta["runBuckets"] = dict(sorted(
            {k: sum(1 for d in run_recs if d["bucket"] == k) for k in {d["bucket"] for d in run_recs}
             }.items()))
    return assign, meta


def _borrow_paint_tile(bucket, tile_px):
    """The reference venue's OWN paint art for one bucket, cropped out of its shipped atlas.

    Returns (tile_with_gutter, base_mean_rgb, record) - record carries the donor, the source tile
    name and the art's measured colour/alpha, so decals.json says exactly what was borrowed.
    `tile_px` is the slot this venue's sheet gives the tile; the donor art is resampled to it.
    """
    art = CHALK_PAINT_ARTS.get(bucket)
    if art is None:
        return None, None, {"error": "no reference art for bucket %s" % bucket}
    d = os.path.join(TRACKS_DIR, art["donor"])
    j = os.path.join(d, "decals.json")
    if not os.path.isfile(j):
        return None, None, {"error": "donor %s has no decals.json" % art["donor"]}
    try:
        doc = json.load(open(j, "r", encoding="utf-8"))
        tl = next((t for t in doc["tiles"] if t["name"] == art["tile"]), None)
        if tl is None:
            return None, None, {"error": "%s has no tile %s" % (art["donor"], art["tile"])}
        im = doc["atlas"]["images"][tl["atlas"]]
        sheet = np.asarray(Image.open(os.path.join(d, "tex", os.path.basename(im["url"])))
                           .convert("RGBA"), np.float32) / 255.0
        px = tl.get("px") or doc["atlas"]["tile"]
        dpad = doc["atlas"]["pad"]
        crop = sheet[tl["row"] * px + dpad:(tl["row"] + 1) * px - dpad,
                     tl["col"] * px + dpad:(tl["col"] + 1) * px - dpad]
        content = tile_px - 2 * ATLAS["pad"]
        rgb = resize(crop[..., :3], content)
        alpha = resize(np.dstack([crop[..., 3]] * 3), content)[..., 0]
        if bucket == "white":
            alpha = np.clip(alpha * CHALK_WHITE_ALPHA_GAIN, 0.0, 1.0)
        art_rgba = np.clip(np.dstack([rgb, alpha]), 0.0, 1.0).astype(np.float32)
    except Exception as exc:                                        # noqa: BLE001
        return None, None, {"error": "%s: %s" % (type(exc).__name__, exc)}
    w = art_rgba[..., 3]
    ink = w > 0.5
    rgb_ink = art_rgba[..., :3][ink] if ink.any() else art_rgba[..., :3].reshape(-1, 3)
    rec = {
        "bucket": bucket,
        "donor": "%s:%s" % (art["donor"], art["material"]),
        "donorTile": art["tile"],
        "donorPx": int(px),
        "artRgb": [int(round(float(x) * 255)) for x in np.median(rgb_ink, axis=0)],
        "artAlphaMean": round(float(w.mean()), 3),
        "artAlphaMax": round(float(w.max()), 3),
        "inkFrac": round(float(ink.mean()), 3),
        "tint": [1.0, 1.0, 1.0],
        "alphaGain": CHALK_WHITE_ALPHA_GAIN if bucket == "white" else 1.0,
        "why": "the reference venue's own paint art: the colour is in the pixels, not a tint",
    }
    p_ = ATLAS["pad"]
    tile = np.pad(art_rgba, ((p_, p_), (p_, p_), (0, 0)), mode="edge")
    return tile, art_rgba[..., :3].reshape(-1, 3).mean(axis=0), rec


def _fade_peak(r):
    """The strongest vertex alpha the renderer's start/end fade can give this road.

    Mirrors src/trackDecals.ts fadeAlpha(): alpha = min(1, s/f0) * min(1, (total-s)/f1), whose
    maximum over the road is min(1, L/2/f0) * min(1, L/2/f1) (at the middle). A road whose fade is
    longer than half its length therefore never draws at full strength."""
    g = _road_geometry(r)
    if not g:
        return 0.0
    f = r.get("f") or [0.0, 0.0]
    peak = 1.0
    for k in range(2):
        fk = float(f[k]) if len(f) > k and f[k] else 0.0
        if fk > 0.0:
            peak *= min(1.0, 0.5 * g["L"] / fk)
    return peak


def apply_chalk_color(roads, mat_table, tile_lin, borrow_tiles=None, plan=None):
    """Repoint the venue's lane markings at the REFERENCE PAINT ART and return the `chalkColor`
    record for decals.json.

    What changes on each marking road: its material name becomes `<orig>@<bucket>`, which resolves
    to a BORROWED reference tile (the donor's own colour art, tint [1,1,1], the donor's own
    mottled alpha), its ribbon width becomes the reference band width (5.0 m colour / 0.76 m
    white) and its start/end fade becomes the reference fade capped at a quarter of its own
    length (so peak vertex alpha is 1.0 - the authored 5-100 m fades on 1-10 m chalk were what
    made royal-farms' white lanes invisible). Nothing about the lane ASSIGNMENT changes: which
    splines are markings and which lane is red/blue/left is still chalk_marks().
    """
    if plan is None:
        assign, meta = chalk_marks(roads)
    else:
        assign, meta = plan
    if not assign:
        return meta
    borrow_tiles = borrow_tiles or {}
    peaks = {id(r): _fade_peak(r) for r in roads if assign.get(id(r))}
    ghosted = bool(peaks) and all(p < CHALK_FADE_CLIP for p in peaks.values())
    arts, mats_made, missing = {}, {}, []
    width_of, fade_of = {}, {}
    for road in roads:
        k = assign.get(id(road))
        if not k:
            continue
        orig = road["m"]
        tile = borrow_tiles.get(k)
        if tile is None or tile.get("tile") is None:
            missing.append("%s (%s)" % (k, (tile or {}).get("error", "no borrowed tile")))
            continue
        name = "%s@%s" % (orig, k)
        if name not in mat_table:
            mat_table[name] = {"tile": tile["tile"], "tint": [1.0, 1.0, 1.0]}
            mats_made[name] = {"of": orig, "tile": tile["tile"], "tint": [1.0, 1.0, 1.0],
                               "art": tile["artRgb"], "artAlphaMean": tile["artAlphaMean"],
                               "donor": tile["donor"], "donorTile": tile["donorTile"]}
        road["m"] = name
        w_ref = CHALK_WHITE_WIDTH if k == "white" else CHALK_PAINT_WIDTH
        f_ref = CHALK_WHITE_FADE if k == "white" else CHALK_PAINT_FADE
        w_old = list(road.get("w") or [])
        road["w"] = [round(max(float(x), w_ref), 3) for x in (w_old or [w_ref])]
        g = _road_geometry(road)
        L = g["L"] if g else 0.0
        f_new = round(min(f_ref, CHALK_FADE_CAP_FRAC * L), 3) if L > 0 else 0.0
        old_f = list(road.get("f") or [0.0, 0.0])
        road["f"] = [f_new, f_new]
        width_of[k] = (w_ref, sorted({float(x) for x in road["w"]}))
        fade_of.setdefault(k, []).append(f_new)
        arts.setdefault(k, {"bucket": k, "artRgb": tile["artRgb"],
                            "artAlphaMean": tile["artAlphaMean"], "artAlphaMax": tile["artAlphaMax"],
                            "alphaGain": tile.get("alphaGain", 1.0), "inkFrac": tile["inkFrac"],
                            "donor": tile["donor"], "donorTile": tile["donorTile"],
                            "widthM": w_ref, "fadeM": f_ref, "tint": [1.0, 1.0, 1.0]})
    used = {}
    for road in roads:
        if "@" in str(road["m"]):
            used[road["m"]] = used.get(road["m"], 0) + 1
    meta["recoloured"] = sum(used.values())
    meta["paint"] = dict(sorted(arts.items()))
    meta["materials"] = dict(sorted(mats_made.items()))
    meta["ghostFade"] = {
        "detected": bool(ghosted),
        "clipThreshold": CHALK_FADE_CLIP,
        "peakAlphaBefore": round(min(peaks.values()), 4) if peaks else None,
        "peakAlphaBeforeMax": round(max(peaks.values()), 4) if peaks else None,
        "meanPeakAlphaBefore": round(sum(peaks.values()) / len(peaks), 4) if peaks else None,
        "fadeSetTo": {k: [min(v), max(v)] for k, v in sorted(fade_of.items())},
        "fadeCapFrac": CHALK_FADE_CAP_FRAC,
        "widthSetTo": {k: v[0] for k, v in sorted(width_of.items())},
        "why": ("every marking drew below %g of its ink (the level authored 5-100 m start/end "
                "fades on 1-10 m chalk), so the white lanes were a 0.5-8.6 %% veil over the dirt"
                % CHALK_FADE_CLIP) if ghosted else
               "the venue's markings already drew at full ink; the fade is still normalised to the "
               "reference (<= %.2f m, and never more than %.0f %% of the road)"
               % (CHALK_PAINT_FADE, 100 * CHALK_FADE_CAP_FRAC),
        "renderTarget": {k: list(v["rgb"]) for k, v in sorted(REF_LANE_RENDERED.items())},
        "renderTargetNote": "the reference venues' own rendered lane pixels (top-down frame, 13 m "
                            "above the floor, same-frame dirt control) - the oracle the audit uses",
    }
    if missing:
        meta["skipped"] = sorted(set(missing))
    return meta


# ------------------------------------------------------------------------ main ----

def level_of(member):
    """levels/<Level>/art/... -> <Level>."""
    parts = (member or "").split("/")
    if len(parts) > 2 and parts[0].lower() == "levels":
        return parts[1]
    return "?"


def source_desc(zip_path=None, level=None):
    """The `source` string written into decals.json, derived from what was actually read."""
    zb = os.path.basename(zip_path or ZIP_PATH)
    lvl = level or SOURCE_LEVEL or level_of(MATERIALS_JSON)
    return "%s levels/%s/main/MissionGroup/*/items.level.json (DecalRoad)" % (zb, lvl)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true", help="machine-readable report on stdout")
    ap.add_argument("--track", metavar="ID",
                    help="regenerate one track: public/assets/tracks/<ID>/{decals.json,tex/}")
    ap.add_argument("--all-tracks", action="store_true",
                    help="regenerate every track under public/assets/tracks/")
    ap.add_argument("--zip", help="source archive (default: the one props.json names)")
    ap.add_argument("--level", help="BeamNG level inside the archive (default: props.json's)")
    ap.add_argument("--chalk-color", action="store_true",
                    help="tint this track's lane markings with the shipped ColorA/B/C paint art "
                         "(see the chalk-colour notes; recorded in decals.json -> chalkColor)")
    ap.add_argument("--no-chalk-color", action="store_true",
                    help="revert to the level's own white chalk and drop the chalkColor record")
    args = ap.parse_args()

    if args.track or args.all_tracks:
        ids = [args.track] if args.track else sorted(
            d for d in os.listdir(TRACKS_DIR)
            if os.path.isfile(os.path.join(TRACKS_DIR, d, "props.json"))
            and os.path.isfile(os.path.join(TRACKS_DIR, d, "decals.json")))
        reports = []
        for tid in ids:
            rep = convert_track(tid, zip_path=args.zip, level=args.level,
                                quiet=args.json,
                                chalk_color=True if args.chalk_color
                                else (False if args.no_chalk_color else None))
            reports.append(rep)
            if not args.json:
                if rep.get("ok"):
                    print("%-30s %4d splines, %2d tiles, %d atlases  <- %s"
                          % (tid, rep["roads"], rep["tiles"], len(rep["images"]),
                             rep["source"]))
                    cc = rep.get("chalkColor")
                    if cc:
                        sc = cc.get("scalars") or {}
                        print("%-30s chalk %s: %d lane markings + %d dash runs (%d dashes) "
                              "recoloured -> %d splines %s"
                              % ("", cc.get("rule"), cc.get("splines") or 0, sc.get("runs") or 0,
                                 sc.get("runSplines") or 0, cc.get("recoloured"),
                                 json.dumps(cc.get("buckets") or {})))
                else:
                    print("%-30s FAILED: %s" % (tid, rep.get("error")))
        if args.json:
            print(json.dumps(reports, indent=1))
        return

    z = zipfile.ZipFile(ZIP_PATH)
    props = json.load(open(PROPS_JSON, "r", encoding="utf-8"))
    mats = read_materials(z)
    lv = Level(z, mats)

    roads = read_roads(props)
    roads.sort(key=lambda r: (r["p"], r["m"]))         # draw order: dirt first, paint/chalk last
    groups = build_groups(roads, mats, lv)
    groups = split_extreme_tints(groups, mats)

    # THE REFERENCE PAINT TILES (see the chalk-colour notes). Decided BEFORE the sheet geometry so
    # the borrowed art gets atlas slots of its own, and sticky: with no explicit flag a track that
    # already records a chalkColor rule keeps it, so `--all-tracks` cannot silently undo it.
    want_chalk = CHALK_COLOR
    if want_chalk is None and os.path.isfile(OUT_JSON):
        try:
            want_chalk = "chalkColor" in json.load(open(OUT_JSON, "r", encoding="utf-8"))
        except Exception:                                           # noqa: BLE001
            want_chalk = False
    chalk_plan, borrow_buckets = None, []
    if want_chalk:
        chalk_plan = chalk_marks(roads)
        borrow_buckets = sorted({b for b in chalk_plan[0].values() if b in CHALK_PAINT_ARTS})
        if borrow_buckets:
            ins = 0
            for gi, (gkey, _gg) in enumerate(groups):
                if gkey[2] == "paint":
                    ins = gi + 1
            groups = groups[:ins] + [
                ((BORROW_KEY + b, None, "paint"),
                 {"mats": {}, "note": "reference paint art borrowed from %s:%s"
                                      % (CHALK_PAINT_ARTS[b]["donor"],
                                         CHALK_PAINT_ARTS[b]["material"])})
                for b in borrow_buckets] + groups[ins:]

    t = ATLAS["tile"]

    # Sheet geometry per material family, from the tiles this level's splines actually use.
    plan = choose_layout(groups)

    # one atlas per material family, so a family's tiles never share a sheet with the other one
    placements, a, slot, cur_fam = [], 0, 0, None
    atlas_plan = []                      # (tile px, cols, rows) per atlas, in atlas order
    for key, _g in groups:
        fam = key[2]
        tile_px, cols, rows = plan[fam]
        slots = cols * rows
        if cur_fam is not None and (fam != cur_fam or slot >= slots):
            a, slot = a + 1, 0
        if cur_fam != fam:
            atlas_plan.append((tile_px, cols, rows))
        cur_fam = fam
        placements.append((a, slot % cols, slot // cols))
        slot += 1
    atlas_count = max(1, max(p[0] for p in placements) + 1)
    while len(atlas_plan) < atlas_count:                # a family with no group still gets a slot
        atlas_plan.append(atlas_plan[-1] if atlas_plan else (t, ATLAS["cols"], ATLAS["rows"]))
    sheets = [np.zeros((rows * tp, cols * tp, 4), np.float32)
              for tp, cols, rows in atlas_plan]
    nominal_tile = max(tp for tp, _c, _r in atlas_plan)   # what atlas.tile will say

    tiles, mat_table, report_tiles = [], {}, []
    tile_lin = {}                       # tile index -> the linear-light mean the tile is drawn at
    borrow_tiles = {}                   # bucket -> {tile: index, ...the art's measured record}
    for i, (key, g) in enumerate(groups):
        a, col, row = placements[i]
        tp = atlas_plan[a][0]
        borrowed = str(key[0]).startswith(BORROW_KEY)
        if borrowed:
            bucket = key[0][len(BORROW_KEY):]
            tile, base_mean, brec = _borrow_paint_tile(bucket, tp)
            default, factor = bucket, [1.0, 1.0, 1.0]
            if tile is None:                    # no donor art: a blank slot, and the roads stay
                tile = np.zeros((tp, tp, 4), np.float32)   # on the venue's own chalk
                base_mean = np.zeros(3, np.float32)
                report_tiles.append({"tile": "ref_" + bucket, "atlas": a, "col": col, "row": row,
                                     "px": tp, "default": bucket, "base": None, "mask": None,
                                     "meanAlpha": 0.0, "meanRgb": [0.0, 0.0, 0.0],
                                     "note": brec.get("error"), "materials": {}})
                tiles.append({"name": "ref_" + bucket, "atlas": a, "col": col, "row": row,
                              "px": tp, "base": None, "mask": None, "default": bucket,
                              "note": brec.get("error")})
                tile_lin[i] = [0.0, 0.0, 0.0]
                borrow_tiles[bucket] = dict(brec, tile=i)
                sheets[a][row * tp:(row + 1) * tp, col * tp:(col + 1) * tp] = tile
                continue
            brec["tile"] = i
            borrow_tiles[bucket] = brec
        else:
            default = max(g["mats"].items(), key=lambda kv: (kv[1], kv[0]))[0]
            factor = mats[default]["factor"]
            tile, base_mean = compose_tile(lv, key, default, factor, tile_px=tp)
        tile_lin[i] = [float(srgb_to_lin(np.clip(base_mean[c] * factor[c], 0.0, 1.0)))
                       for c in range(3)]

        sheets[a][row * tp:(row + 1) * tp, col * tp:(col + 1) * tp] = tile

        base_b = None if borrowed else (os.path.basename(key[0]) if key[0] else None)
        mask_b = None if borrowed else (os.path.basename(key[1]) if key[1] else None)
        name = ("ref_" + CHALK_PAINT_ARTS[str(key[0][len(BORROW_KEY):])]["tile"]) if borrowed \
            else default.replace("BM_", "").lower()
        rec = {"name": name, "atlas": a, "col": col, "row": row}
        if tp != nominal_tile:                  # only written when it differs from atlas.tile, so
            rec["px"] = tp                      # a level whose tiles are all the same size keeps
        rec.update({"base": base_b, "mask": mask_b, "default": default, "note": g.get("note")})
        tiles.append(rec)
        report_tiles.append({
            "tile": name, "atlas": a, "col": col, "row": row, "px": tp, "default": default,
            "base": base_b, "mask": mask_b,
            "meanAlpha": round(float(tile[..., 3].mean()), 4),
            "meanRgb": [round(float(tile[..., c].mean()), 4) for c in range(3)],
            "note": g.get("note"), "materials": g["mats"],
        })

        for mname in ({} if borrowed else g["mats"]):
            f = mats[mname]["factor"]
            # the tile stores srgb(base * factor_default); the variant has to end up at
            # srgb(base * factor_var) after the vertex colour is applied in LINEAR light, so the
            # tint is the linear-light ratio of the two target colours (mean-matched on the base)
            tint = []
            for c in range(3):
                want = float(srgb_to_lin(np.clip(base_mean[c] * f[c], 0.0, 1.0)))
                have = float(srgb_to_lin(np.clip(base_mean[c] * factor[c], 0.0, 1.0)))
                tint.append(min(64.0, want / have) if have > 1e-5 else 1.0)
            mat_table[mname] = {"tile": i, "tint": [round(x, 4) for x in tint]}

    os.makedirs(OUT_TEX, exist_ok=True)
    tile_dir = os.path.join(OUT_TEX, "tiles")
    os.makedirs(tile_dir, exist_ok=True)
    images = []
    for a, sheet in enumerate(sheets):
        fn = f"atlas_{'paint' if a == 0 else 'dirt'}.png"
        arr = np.clip(sheet * 255.0 + 0.5, 0, 255).astype(np.uint8)
        Image.fromarray(arr, "RGBA").save(os.path.join(OUT_TEX, fn), optimize=True)
        images.append({"url": f"./assets/tex/decals/{fn}",
                       "w": int(sheet.shape[1]), "h": int(sheet.shape[0])})

    # the same tiles again, one file per material group, for eyeballing / diffing the art.
    # Half size on purpose: these are reference copies nothing loads, so they stay small.
    p = ATLAS["pad"]
    tile_files = []
    for i, (key, g) in enumerate(groups):
        a, col, row = placements[i]
        tname = tiles[i]["name"]
        tp = atlas_plan[a][0]
        sub = sheets[a][row * tp:(row + 1) * tp, col * tp:(col + 1) * tp].copy()
        sub = np.clip(sub[p:-p, p:-p], 0.0, 1.0)
        half = resize(sub, (sub.shape[0]) // 2)
        Image.fromarray(np.clip(half * 255.0 + 0.5, 0, 255).astype(np.uint8), "RGBA").save(
            os.path.join(tile_dir, f"{tname}.png"), optimize=True)
        tile_files.append(f"tiles/{tname}.png")

    # The lane-marking recolour (see the chalk-colour notes above). Sticky: with no explicit flag a
    # track that already records the rule keeps it, so `--all-tracks` cannot silently undo it.
    chalk_meta = None
    if want_chalk and chalk_plan:
        chalk_meta = apply_chalk_color(roads, mat_table, tile_lin, borrow_tiles, chalk_plan)

    # `tile`/`cols`/`rows` describe the biggest atlas, and every tile also carries its own `px`
    # (a family with few tiles gets 1024 px art where another gets 512). The renderer reads
    # `px` with `atlas.tile` as the fallback, so an older decals.json still loads unchanged.
    doc = {
        "source": source_desc(),
        "generatedBy": "tools/convert_decals.py",
        "atlas": {"tile": max(tp for tp, _c, _r in atlas_plan),
                  "cols": max(c for _tp, c, _r in atlas_plan),
                  "rows": max(r for _tp, _c, r in atlas_plan),
                  "pad": ATLAS["pad"], "images": images},
        "tileFiles": tile_files,
        "tiles": tiles,
        "materials": mat_table,
        "roadCount": len(roads),
        "roads": roads,
    }
    if chalk_meta:
        doc["chalkColor"] = chalk_meta
    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with open(OUT_JSON, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"))

    used_mats = {}
    for r in roads:
        used_mats[r["m"]] = used_mats.get(r["m"], 0) + 1
    report = {
        "roads": len(roads),
        "atlases": images,
        "tileFiles": tile_files,
        "tiles": report_tiles,
        "materialRoadCounts": used_mats,
        "notes": sorted(set(lv.notes)),
        "jsonBytes": os.path.getsize(OUT_JSON),
    }
    if args.json:
        print(json.dumps(report, indent=1))
        return

    print(f"decals.json: {len(roads)} DecalRoad splines, {len(tiles)} tiles in {len(images)} atlases "
          f"({report['jsonBytes'] / 1024:.0f} KB)")
    for im in images:
        print(f"  {im['url']}  {im['w']}x{im['h']}")
    print("\ntiles (mean alpha ~0 would mean a blank decal):")
    for rt in report_tiles:
        print(f"  [{rt['atlas']}:{rt['col']},{rt['row']}] {rt['tile']:<22s} mean_alpha={rt['meanAlpha']:<7} "
              f"rgb={rt['meanRgb']}  {sum(rt['materials'].values()):>3} roads  {rt['base'] or '-'} + {rt['mask'] or '-'}")
        if rt["note"]:
            print(f"       note: {rt['note']}")
    print(f"\n{len(tile_files)} individual tiles written to public/assets/tex/decals/tiles/ "
          f"(reference copies; the renderer only loads the atlases)")
    print("\nmaterials -> tile / tint:")
    for name in sorted(mat_table):
        m = mat_table[name]
        print(f"  {name:<26s} tile {m['tile']:>2}  tint={m['tint']}  x{used_mats[name]}")
    if report["notes"]:
        print("\nsubstitutions:")
        for n in report["notes"]:
            print("  " + n)


# ------------------------------------------------------------------ one track ----
# The per-track path. Everything below used to live in import_track.convert_decals_for; it moved
# here so that "regenerate a track's paint" is ONE function that the importer calls and a human
# can re-run, and so the `source` string is always derived from the level that was really read.

def _find_zip(zip_name):
    """The archive props.json names, in Downloads or beside the repo."""
    if os.path.isabs(zip_name) and os.path.isfile(zip_name):
        return zip_name
    for d in (DOWNLOADS, REPO, HERE):
        p = os.path.join(d, zip_name)
        if os.path.isfile(p):
            return p
    raise FileNotFoundError("source archive not found: %s" % zip_name)


def convert_track(track_id, out_dir=None, zip_path=None, level=None, props_json=None,
                  quiet=False, chalk_color=None):
    """Regenerate public/assets/tracks/<track_id>/{decals.json,tex/} from its OWN source level.

    Reads the track's props.json (its DecalRoad splines, already normalised by the importer), the
    level's levels/<Level>/art/decals/main.materials.json out of the source archive, and every
    map those materials name (searching all levels in the archive, because a level may keep its
    art in a sibling level's tree). Writes decals.json with exactly the schema the renderer
    expects plus the atlas PNGs and the individual reference tiles.

    The spline list is filtered to materials the level actually defines - BeamNG ships a few
    (EdgeBlend_*) in the base game, so those roads cannot be decoded and are dropped and
    reported rather than failing the run.

    Returns { ok, roads, tiles, images, droppedMaterials, source, notes, error? }.
    """
    out_dir = out_dir or os.path.join(TRACKS_DIR, track_id)
    props_json = props_json or os.path.join(out_dir, "props.json")
    decals_json = os.path.join(out_dir, "decals.json")
    tex_dir = os.path.join(out_dir, "tex")

    if not os.path.isfile(props_json):
        return {"ok": False, "error": "no props.json in %s" % out_dir}
    props_doc = json.load(open(props_json, "r", encoding="utf-8"))
    src = props_doc.get("source") or {}
    if not zip_path:
        if not src.get("zip"):
            return {"ok": False, "error": "props.json names no source zip"}
        zip_path = _find_zip(src["zip"])
    level = level or src.get("level")
    if not level:
        return {"ok": False, "error": "props.json names no source level"}

    zf = zipfile.ZipFile(zip_path)
    names = zf.namelist()
    mats_member = "levels/%s/art/decals/main.materials.json" % level
    if mats_member not in names:
        cands = [n for n in names
                 if n.lower().startswith("levels/%s/art/decals/" % level.lower())
                 and n.lower().endswith("main.materials.json")]
        # A missing json is NOT fatal any more: a LEGACY level (World Finals 18/20, Royal Farms
        # Arena 2015) binds its DecalRoad materials in Torque script, and its art/decals tree may
        # hold shape materials only — the table below is filled from the scripts before the
        # splines are filtered.
        mats_member = cands[0] if cands else ""
    idx = {n.lower(): n for n in names}
    mats_def = json.loads(zf.read(mats_member).decode("utf-8", "replace")) if mats_member else {}

    # A level can split its decal material table over several files: Atlanta 2009 keeps the dirt
    # marks in art/decals/main.materials.json and the painted surfaces in
    # art/decals/TrackPaint/main.materials.json, so reading only the first one drops every
    # BM_TrackPaint_* spline as "material the level does not define". Fill the table in from the
    # level's other decal tables for the materials the splines actually use (and only those, so a
    # track whose primary table is complete - Allegiant, World Finals 25 - converts unchanged).
    extra_tables = [n for n in names
                    if n.lower().startswith("levels/%s/art/decals/" % level.lower())
                    and n.lower().endswith("main.materials.json") and n != mats_member]
    used_mats = {e.get("decal") for key in ("decals", "decalsOther")
                 for e in props_doc.get(key, [])}
    lacking = sorted(m for m in used_mats if m and m not in mats_def)
    if lacking and extra_tables:
        for mem in sorted(extra_tables, key=len):
            try:
                tbl = json.loads(zf.read(mem).decode("utf-8", "replace"))
            except Exception:                                       # noqa: BLE001
                continue
            if not isinstance(tbl, dict):
                continue
            for m in list(lacking):
                if m in tbl:
                    mats_def[m] = tbl[m]
                    lacking.remove(m)
            if not lacking:
                break

    # The tables above are JSON; a LEGACY level binds DecalRoad materials in Torque SCRIPT
    # (`levels/<Level>/art/road/materials.cs`), which is the ONLY place World Finals 18's `chaulk2`
    # (2 863 splines) / `Utah_dirt_road`, World Finals 20's `Utah_dirt_trail` (148) and Royal
    # Farms' `dirtroad_tracks` (16) are defined. Fill what is still missing from every `.cs` in the
    # level - again only the materials the splines use - or a legacy level loses its whole paint
    # layer as "material the level does not define".
    lacking = sorted(m for m in used_mats if m and m not in mats_def)
    if lacking:
        for mem in names:
            if not (mem.lower().startswith("levels/%s/" % level.lower())
                    and mem.lower().endswith(".cs")):
                continue
            try:
                tbl = cs_materials(zf.read(mem).decode("utf-8", "replace"))
            except Exception:                                       # noqa: BLE001
                continue
            for m in list(lacking):
                if m in tbl:
                    mats_def[m] = tbl[m]
                    lacking.remove(m)
            if not lacking:
                break
    if not mats_def:
        return {"ok": False, "error": "no decal materials in the level "
                                      "(no *.materials.json and no material script defines one)"}
    # Last resort for a base-game material the level references and nothing defines but whose ART
    # this level does ship (MISSING_MAT_SUBSTITUTE). Without this Royal Farms 2015 loses 49 of its
    # 65 splines and World Finals 18 Racing 22 of 2 859 - both are the level's CHALK LINES, and the
    # chalk map is sitting right there in the same archive.
    for m in sorted(m for m in used_mats if m and m not in mats_def):
        sub = MISSING_MAT_SUBSTITUTE.get(m)
        if not sub:
            continue
        mats_def[m] = {
            "name": m, "mapTo": "unmapped_mat", "note": sub["note"],
            "Stages": [{"colorMap": sub["base"], "baseColorFactor": list(sub["factor"]),
                        "opacityFactor": float(sub.get("opacityFactor", 1.0))}],
        }
    dropped_mats, dropped_roads, kept_roads = {}, 0, 0
    for key in ("decals", "decalsOther"):
        kept = []
        for e in props_doc.get(key, []):
            if e.get("decal") in mats_def:
                kept.append(e)
                kept_roads += 1
            else:
                dm = str(e.get("decal"))
                dropped_mats[dm] = dropped_mats.get(dm, 0) + 1
                dropped_roads += 1
        props_doc[key] = kept
    if not kept_roads:
        # Nothing to paint: say so with the counts instead of letting the atlas sizing run on an
        # empty road list (max() of an empty sequence) and report a traceback.
        return {"ok": False, "droppedMaterials": sorted(dropped_mats),
                "droppedRoads": dropped_roads, "roads": 0,
                "error": "no DecalRoad spline uses a material this level defines "
                         "(%d dropped: %s)" % (dropped_roads, ", ".join(sorted(dropped_mats)[:6])
                                               or "unnamed material")}
    decal_props = props_json
    if dropped_mats:
        staged = os.path.join(CACHE_DIR, os.path.basename(out_dir))
        os.makedirs(staged, exist_ok=True)
        decal_props = os.path.join(staged, "props_for_decals.json")
        with open(decal_props, "w", encoding="utf-8") as fh:
            json.dump(props_doc, fh)
        if not quiet:
            print("  decals: %d splines use materials this level does not define (%s) - skipped"
                  % (dropped_roads, ", ".join(sorted(dropped_mats))))

    old = {k: globals()[k] for k in
           ("ZIP_PATH", "PROPS_JSON", "OUT_TEX", "OUT_JSON", "MATERIALS_JSON",
            "MAP_SEARCH_DIRS", "MISSING_BASE_SUBSTITUTE", "ATLAS",
            "SOURCE_ZIP", "SOURCE_LEVEL", "MATERIALS_TABLE", "CHALK_COLOR")}

    # The sheet geometry is chosen inside main() from the tiles the level's DecalRoads actually
    # use (convert_decals.choose_layout): sizing `rows` from the level's whole material table -
    # what this did - gave Las Vegas FS Mania's 8 tiles a 4 x 4 sheet with 68 % of it empty, and
    # left no budget for bigger tiles on the few-tile levels. ATLAS stays the fallback for an
    # empty family and for the legacy single-level path.
    old_find, old_resolve = Level.find, Level.resolve

    def resolve(self, path):
        p = path.lstrip("/")
        stem, ext = os.path.splitext(p)
        tries = [p]
        for e in (".dds", ".png", ".jpg", ".jpeg", ".data.png", ".color.png", ".data.dds",
                  ".color.jpg", ".normal.png", ".normal.dds"):
            if e != ext.lower():
                tries.append(stem + e)
        for t in tries:
            hit = idx.get(t.lower())
            if hit:
                if t != p:
                    self.notes.append("%s -> %s (extension retry)"
                                      % (os.path.basename(p), os.path.basename(hit)))
                return hit
        return None

    def find(self, basename):
        """Locate a map by basename anywhere under levels/, retrying the extension.

        The material jsons name the map the level *wants* (Dirt_Blend_O.data.png); the archive
        ships some of them as `.data.dds` and some in a sibling level's art tree (World Finals 25
        keeps the Freestyle level's decal art in WorldFinals25Racing/), so the match is on the
        basename stem, preferring this level's own tree."""
        b = basename.lower()
        stem = os.path.splitext(b)[0]
        exact = [n for k, n in idx.items() if k.endswith("/" + b) and k.startswith("levels/")]
        if exact:
            exact.sort(key=lambda n: (level.lower() not in n.lower(), len(n)))
            return "/" + exact[0]
        loose = [n for k, n in idx.items()
                 if k.startswith("levels/") and k.endswith("/" + stem + os.path.splitext(k)[1])]
        if loose:
            loose.sort(key=lambda n: (level.lower() not in n.lower(),
                                      "decal" not in n.lower(), len(n)))
            self.notes.append("%s -> %s (extension retry)" % (os.path.basename(basename),
                                                             os.path.basename(loose[0])))
            return "/" + loose[0]
        for d in MAP_SEARCH_DIRS:
            hit = self.resolve(d + basename)
            if hit:
                return "/" + hit
        return None

    notes = []
    try:
        globals().__setitem__("ZIP_PATH", zip_path)
        globals().__setitem__("PROPS_JSON", decal_props)
        globals().__setitem__("OUT_TEX", tex_dir)
        globals().__setitem__("OUT_JSON", decals_json)
        globals().__setitem__("MATERIALS_JSON", mats_member)
        globals().__setitem__("MATERIALS_TABLE", mats_def)
        globals().__setitem__("SOURCE_ZIP", zip_path)
        globals().__setitem__("SOURCE_LEVEL", level)
        globals().__setitem__("CHALK_COLOR", chalk_color)
        globals().__setitem__("ATLAS", dict(old["ATLAS"]))
        # every level in the archive can hold the art: World Finals 25 keeps the Freestyle
        # level's decal maps under WorldFinals25Racing/, so the search spans them all
        globals().__setitem__("MAP_SEARCH_DIRS", tuple(
            "levels/%s/%s" % (lv, d)
            for lv in sorted({n.split("/")[1] for n in names
                              if n.startswith("levels/") and n.count("/") >= 2},
                             key=lambda lv_: (lv_ != level, lv_))
            for d in ("art/decals/", "art/decals/BM_Paint_Side/", "art/decals/BM_Paint_Base/",
                      "art/decals/BM_Dirt_Smooth/", "art/decals/BM_Dirt_Track/",
                      "art/decals/BM_Dirt_MT_Treads/", "art/decals/BM_Dirt_Opacity/",
                      "art/decals/BM_Chalk_Real/", "art/decals/BM_Paint_Decals/",
                      "art/decals/BM_Water/", "art/terrains/Dirt/", "art/terrains/DirtColors/",
                      "art/terrains/")
        ) + old["MAP_SEARCH_DIRS"])
        # a base map the archive does not ship falls back to the monster-jam colour A tile
        subs = dict(old["MISSING_BASE_SUBSTITUTE"])
        subs.setdefault("BaseDirt_MonsterJam_B_ColorB.jpg", "BaseDirt_MonsterJam_B_ColorA.jpg")
        globals().__setitem__("MISSING_BASE_SUBSTITUTE", subs)
        Level.find, Level.resolve = find, resolve
        argv, sys.argv = sys.argv, ["convert_decals.py"]
        try:
            main()
        finally:
            sys.argv = argv
    except SystemExit as exc:
        return {"ok": False, "error": "convert_decals exited: %s" % exc}
    except Exception as exc:                                        # noqa: BLE001
        return {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    finally:
        Level.find, Level.resolve = old_find, old_resolve
        for k, v in old.items():
            globals().__setitem__(k, v)

    # the atlas urls are written for the shared tex dir; repoint them at this track's folder
    doc = json.load(open(decals_json, "r", encoding="utf-8"))
    for im in doc.get("atlas", {}).get("images", []):
        im["url"] = "./assets/tracks/%s/tex/%s" % (os.path.basename(out_dir),
                                                   os.path.basename(im["url"]))
    # what the level references and this track does NOT draw, by material, so a missing material is
    # readable from the data instead of needing a re-run of the converter (`dropped` was absent
    # before, so 'the paint is not all the way there' had no answer in decals.json at all)
    if dropped_mats:
        doc["dropped"] = dict(sorted(dropped_mats.items()))
    os.makedirs(os.path.dirname(decals_json), exist_ok=True)
    with open(decals_json, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"))
    with open(os.path.join(tex_dir, "README.txt"), "w", encoding="utf-8") as fh:
        fh.write("decal atlases for this track, written by tools/import_track.py\n"
                 "(tools/convert_decals.py does the DDS decode + packing)\n")
    return {"ok": True, "roads": doc.get("roadCount"), "tiles": len(doc.get("tiles", [])),
            "droppedMaterials": sorted(dropped_mats), "droppedRoads": dropped_roads,
            "keptRoads": kept_roads, "source": doc.get("source"),
            "chalkColor": doc.get("chalkColor"),
            "images": [im["url"] for im in doc.get("atlas", {}).get("images", [])]}


if __name__ == "__main__":
    main()
