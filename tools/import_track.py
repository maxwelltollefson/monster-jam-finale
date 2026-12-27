#!/usr/bin/env python3
"""import_track.py - turn a BeamNG level .zip into a playable track, in one command.

    python tools/import_track.py --auto                 # import every new level zip in Downloads
    python tools/import_track.py <zip>                  # import all levels in one zip
    python tools/import_track.py <zip> --levels Foo     # just one level of it
    python tools/import_track.py --list                 # what is already imported
    python tools/import_track.py --adopt-legacy         # move the baked Allegiant track into the new layout

OUTPUT (one folder per level, so several levels can live side by side):

    public/assets/tracks/index.json               [{ id, name, date, bounds, source }]
    public/assets/tracks/<id>/meta.json           id, name, source, bounds, floor, cell, cols, rows, spawn
    public/assets/tracks/<id>/terrain.json        same schema as the original public/assets/track/terrain.json
    public/assets/tracks/<id>/props.json          TSStatic placements + DecalRoad splines (parse_level schema)
    public/assets/tracks/<id>/vehicles.json       spawned BeamNGVehicle placements (crush cars)
    public/assets/tracks/<id>/decals.json         atlas tiles + normalised DecalRoad ribbons
    public/assets/tracks/<id>/tex/atlas_*.png     the decal atlases this track paints with
    public/assets/tracks/<id>/props/*.glb         level-specific prop models converted from .dae

WHAT IT NEEDS FROM A LEVEL (all read straight out of the zip, nothing is extracted to disk except
the .dae files handed to Blender):

  * `levels/<Level>/<Level>.ter`              the heightmap (u8 version, u32 size, size^2 u16 heights)
  * `levels/<Level>/main/MissionGroup/**`     items.level.json (JSON-lines) placements
  * a `TerrainBlock` record in one of those groups, for squareSize / maxHeight / position

Everything else about a level is *measured*, never assumed:

  * the height scale is maxHeight/65535 from the level's own TerrainBlock (a level without a
    TerrainBlock record is refused: guessing a scale would silently flatten or exaggerate it);
  * the floor elevation is the modal height of the heightmap (the flat stadium floor the level is
    built on), which is also what the props and the decals are levelled against;
  * the play-area footprint is where the level puts its ground evidence - DecalRoad spline nodes,
    spawned vehicles and props - clustered on an 8 m grid and reduced to the densest connected
    cluster, so stray template/demo decals far outside the arena cannot stretch the grid. A level
    with no ground evidence at all falls back to the bounding box of the terrain relief;
  * the cell size is the smallest one from the ladder (0.5, 0.625, 0.75, 1.0, 1.25, 1.5, 2.0 m,
    all integer multiples of squareSize) whose grid stays inside the vertex budget, so a small
    stadium keeps the shipped 0.5 m resolution and a level twice as wide does not double the mesh;
  * the spawn point is the flattest node near the middle of the footprint.

The heightmap crop/downsample maths is parse_ter.py's (imported, not re-implemented), the placement
parse is parse_level.py's (imported, with its two level-specific knobs - the prop pack tag and the
decal group list - set per level), and the decal atlas is convert_decals.py's (imported, with its
paths and its material lookup pointed at this level).

PROPS: a TSStatic whose .dae is inside the zip and is small enough is converted to GLB with Blender
and placed. Anything the importer cannot do (a shape that is missing from the archive, one that is
too large to convert, a level with no TerrainBlock) is reported in the run summary and in
meta.json["report"], never silently dropped.
"""

from __future__ import annotations

import argparse
import collections
import heapq
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import parse_ter as PT          # noqa: E402  (the verified .ter decode + crop maths)
import parse_level as PL        # noqa: E402  (the verified placement parse)
import prop_origins as PO       # noqa: E402  (prop pivots: the .dae origin vs the GLB's)

ENGINE = "numpy"                # --engine pure flips this (parse_ter's no-numpy path)

TRACKS_DIR = os.path.join(PROJECT, "public", "assets", "tracks")
LEGACY_DIR = os.path.join(PROJECT, "public", "assets", "track")
LEGACY_TEX = os.path.join(PROJECT, "public", "assets", "tex", "decals")
DOWNLOADS = os.environ.get("MJ_DOWNLOADS", "C:/Users/Leon/Downloads")
CACHE_DIR = os.path.join(HERE, ".cache", "tracks")
INDEX_PATH = os.path.join(TRACKS_DIR, "index.json")

CELL_LADDER = (0.5, 0.625, 0.75, 1.0, 1.25, 1.5, 2.0)   # all integer multiples of squareSize 0.125
VERT_BUDGET = 60000             # cols*rows: the shipped Allegiant grid is 42021 at 0.5 m
#: Height range of a LEGACY (v8) .ter: those TerrainBlocks ship no `maxHeight` and their
#: position[2] is the world-z base (the pre-0.9 levels sit at z -79.3286). Measured off the
#: placements on World Finals 18/20 and Royal Farms Arena 2015 - see decode_terrain.
LEGACY_MAX_HEIGHT = 2048.0
MARGIN = 2.0                    # metres of flat floor kept around the evidence footprint
CLUSTER_CELL = 8.0              # metres: ground-evidence clustering grid
CLUSTER_MIN = 2                 # evidence points a cluster cell needs to count
MAX_PROP_BYTES = 12 * 1024 * 1024    # a .dae bigger than this is level art, not a prop
MAX_PROP_TRIS = 25000                # a prop heavier than this is instanced 100x = too much
PROP_MAX_SIZE = 60.0                 # metres: a bigger model is scenery, not a prop
PROP_REACH = 8.0                 # metres a prop may stand outside the evidence footprint
#: Metres above the terrain DIRECTLY UNDER a placement that still counts as a prop. Higher than
#: this it is level art: Royal Farms Arena 2015 stands 20 `ind_concretefloor_01` 27 m slabs 26 m
#: above a floor whose own relief peaks at 25.7 m (the arena roof), and the runtime polish LOWERS
#: what floats, which put six roof slabs flat on the dirt. Measured against the terrain under the
#: placement, not the floor, so a prop standing on a mound or stacked on another prop passes.
PROP_FLOAT_MAX = 8.0
# A SimGroup whose NAME is one of these is the level author's junk bin: the props in it are the
# ones the level does NOT draw (see group_is_hidden below).
HIDDEN_GROUP_RE = re.compile(r"^(hidden|hidden_?components|hidden_?objects|not_?used)$", re.I)
# Prop textures: the level's own main.materials.json names a colour map per material, and the
# DAE has no <library_images>, so a converted prop GLB arrives flat 0.8 grey. The post-pass wires
# that map in (see apply_level_textures); this is the longest side it is downscaled to.
PROP_TEX_MAX = 1024                  # px: a 4096 px trench-box map is 19 MB of PNG
PROP_TEX_CROP_MIN = 0.5              # crop an atlas tile when the mesh uses <= this share of it
BLENDER = os.environ.get(
    "BLENDER", "C:/Program Files/Blender Foundation/Blender 4.5/blender.exe")
IN_BLENDER = False
try:
    import bpy  # type: ignore  # noqa: F401
    IN_BLENDER = True
except Exception:
    pass

TER_RE = re.compile(r"^levels/([^/]+)/([^/]+)\.ter$", re.I)
# Tokens of a level name. The last alternative is what keeps a short CAPS token that is not
# followed by lowercase - `MJ_Detroit_2022F` -> MJ, Detroit, 2022, F. Without it the trailing
# letter was dropped, so `MJ_Detroit_2022F` and `MJ_Detroit_2022R` both kebabed to `detroit-2022`
# and the second import silently overwrote the first (one track on disk instead of two).
TOKEN_RE = re.compile(r"[A-Z]+(?=[A-Z][a-z]|\d)|[A-Z]?[a-z]+|\d+|[A-Z]+(?![a-z])")
# A level name ending in a lone layout letter, when the same zip ships the sibling layout:
# BeamNG's Monster Jam levels name the freestyle and racing layouts of one stadium `...F`/`...R`.
LAYOUT_INITIALS = {"F": "Freestyle", "R": "Racing"}
# glTF export maps Blender (x, y, z) -> (x, z, -y); the same proper rotation takes a BeamNG
# matrix to three.js: three = M * beamng with M = [[1,0,0],[0,0,1],[0,-1,0]].
M_FRAME = ((1.0, 0.0, 0.0), (0.0, 0.0, 1.0), (0.0, -1.0, 0.0))


# --------------------------------------------------------------------------- small helpers

def kebab(name: str) -> str:
    return "-".join(t.lower() for t in TOKEN_RE.findall(name)) or name.lower()


def pretty(name: str) -> str:
    # every token keeps its own casing except the first letter, so an all-lowercase level name
    # ('Atlanta2009freestyle') reads as a title ('Atlanta 2009 Freestyle') while 'Glendale WF
    # Custom Skills' keeps its 'WF' - the player reads this name in the picker and the HUD
    return " ".join(t[:1].upper() + t[1:] for t in TOKEN_RE.findall(name)) or name


def layout_initials(level_names) -> dict:
    """{level: (id, name)} for level names that end in a lone layout letter, sibling present.

    `MJ_Detroit_2022F` + `MJ_Detroit_2022R` are the freestyle and racing layouts of one stadium:
    the trailing letter is the LAYOUT, not part of the name, and it is only read as one when the
    same zip ships the other layout (so a level legitimately called `...X` keeps its letter).
    Expanding it into the id and the display name gives `mj-detroit-2022-freestyle`
    / 'MJ Detroit 2022 Freestyle' instead of two levels that both kebabed to `detroit-2022`
    (the second import silently overwrote the first) and a picker name of 'MJ Detroit 2022 F'.
    """
    names = list(level_names)
    out = {}
    for lvl in names:
        if len(lvl) < 2 or lvl[-1] not in LAYOUT_INITIALS:
            continue
        base, letter = lvl[:-1], lvl[-1]
        if not any(base + o in names for o in LAYOUT_INITIALS if o != letter):
            continue
        word = LAYOUT_INITIALS[letter]
        out[lvl] = ("%s-%s" % (kebab(base), word.lower()), "%s %s" % (pretty(base), word))
    return out


def r(v, n=4):
    v = round(float(v), n)
    return 0.0 if v == 0 else v


def log(msg: str) -> None:
    sys.stdout.write(msg + "\n")
    sys.stdout.flush()


def member_index(zf: zipfile.ZipFile) -> dict:
    return {n.lower(): n for n in zf.namelist()}


def resolve_in_zip(zf: zipfile.ZipFile, shape_name: str, level: str, idx: dict) -> str | None:
    """A TSStatic shapeName -> the zip entry that actually holds it.

    BeamNG shapeNames are case-insensitive and levels are copied around with stale prefixes
    (`/levels/worldfinals25freestyle/levels/WorldFinals25Racing/art/...`), so this tries the
    literal path, then the path with the level folder substituted, then the basename anywhere
    under `levels/`."""
    s = shape_name.replace("\\", "/").lstrip("/")
    cands = [s]
    if s.lower().startswith("levels/"):
        cands.append("levels/%s/%s" % (level, s.split("/", 2)[2]))
    else:
        cands.append("levels/%s/%s" % (level, s))
    for c in cands:
        hit = idx.get(c.lower())
        if hit:
            return hit
    base = os.path.basename(s).lower()
    hits = [n for k, n in idx.items() if k.endswith("/" + base) and k.startswith("levels/")]
    if hits:
        hits.sort(key=lambda n: (level.lower() not in n.lower(), len(n)))
        return hits[0]
    return None


# --------------------------------------------------------------------------- level discovery

def find_levels(zf: zipfile.ZipFile) -> list:
    """[(level name, .ter member)] for every level in the zip that has a MissionGroup."""
    names = zf.namelist()
    ters = {}
    for n in names:
        m = TER_RE.match(n)
        if m:
            ters[m.group(1)] = n
    out = []
    for lvl, ter in sorted(ters.items()):
        pre = "levels/%s/main/MissionGroup/" % lvl
        if any(n.startswith(pre) and n.endswith("items.level.json") for n in names):
            out.append((lvl, ter))
    return out


def find_terrain_block(zf: zipfile.ZipFile, level: str):
    """The level's TerrainBlock record (squareSize / maxHeight / position) and where it lives."""
    pre = "levels/%s/main/MissionGroup/" % level
    cands = [n for n in zf.namelist() if n.startswith(pre) and n.endswith("items.level.json")]
    cands.sort(key=lambda n: (n != pre + "BaseAssets/items.level.json", n))
    for c in cands:
        tb = PT.read_terrain_block(zf, c)
        if tb and "squareSize" in tb:
            return tb, c
    return None, None


# --------------------------------------------------------------------------- terrain

def decode_terrain(zf: zipfile.ZipFile, level: str, ter_name: str, engine: str = None) -> dict:
    """Header + heights + the level's own world mapping + the floor/relief survey."""
    engine = engine or ENGINE
    ver, size = PT.read_ter_head(zf, ter_name)
    tb, tb_member = find_terrain_block(zf, level)
    if tb is None:
        raise RuntimeError(
            "level %r has no TerrainBlock record in its MissionGroup (no squareSize/maxHeight "
            "to scale the heightmap with)" % level)
    square = float(tb["squareSize"])
    # A v9 TerrainBlock carries `maxHeight` (255) and sits at world z 0. The LEGACY v8 blocks
    # (World Finals 18 freestyle/crush/racing, World Finals 20 freestyle/racing, Royal Farms
    # Arena 2015) carry no `maxHeight` at all and park the block at z -79.3286, so the same
    # u16 reads as a different ELEVATION and as a different SPAN. Both were measured off the
    # placements, not guessed: props standing on each level's flat floor (u16 2528, the height
    # mode) sit at z -0.34 (Royal Farms) / -0.37 (WF20) and WF18's mode u16 2576 reads z 1.17
    # -> world z = position[2] + u16 * 2048/65535 to within 0.03 m on all three. With the v9
    # 255 m range the floor would land 79 m above every prop and the whole import would report
    # every TSStatic as `parked 79.3 m under the floor (not placed)`.
    legacy = tb.get("maxHeight") is None
    max_h = float(tb["maxHeight"]) if not legacy else LEGACY_MAX_HEIGHT
    pos = tuple(float(v) for v in (tb.get("position") or [0.0, 0.0, 0.0])[:3])
    z_base = pos[2] if legacy else 0.0
    _, data = PT.read_heights(zf, ter_name, size, engine)
    field = PT.Field(data, size, engine)
    scale = max_h / 65535.0
    s = PT.survey(field, scale)
    s["floor_m"] = z_base + s["floor_m"]
    s["peak_m"] = z_base + s["peak_m"]
    _, rest = PT.read_tail(zf, ter_name)
    layer = size * size
    tail = rest[layer:] if len(rest) >= layer else b""
    names = PT.parse_material_names(tail)
    return {
        "version": ver, "size": size, "engine": engine, "field": field,
        "square": square, "max_h": max_h, "pos": pos, "scale": scale,
        "floor_u16": s["floor_u16"], "floor_m": s["floor_m"], "peak_m": s["peak_m"],
        "bounds_any": s["bounds_any"], "bounds_ramp": s["bounds_ramp"],
        "materials": names, "terrainBlockMember": tb_member,
        "modes": s["modes"][:4],
        # a legacy v8 block carries no maxHeight and parks the block at a z base; both the floor
        # reference and the arena recovery below need to know which reader produced this terrain.
        "legacy": legacy, "z_base": z_base,
    }


def terrain_height_at(terrain: dict, x: float, y: float):
    """The level's own heightmap at a BeamNG (x, y), in metres above the floor (None off-block)."""
    f, size, sq = terrain["field"], terrain["size"], terrain["square"]
    pos, scale = terrain["pos"], terrain["scale"]
    sx = int(round((x - pos[0]) / sq))
    sy = int(round((y - pos[1]) / sq))
    if not (0 <= sx < size and 0 <= sy < size):
        return None
    v = f.data[sy][sx] if f.engine == "numpy" else f.data[sy * size + sx]
    return (float(v) - float(terrain["floor_u16"])) * scale


def ground_evidence(zf: zipfile.ZipFile, level: str, floor: float, tol: float = 2.5) -> list:
    """Every placement that says 'this is where the track is': decal nodes, spawned vehicles,
    and props sitting on the dirt. Level art (stadium shells, scoreboards, light towers) is
    excluded by height - nothing 20 m up in the air is part of the play area."""
    prefix = "levels/%s/main/MissionGroup/" % level
    report, bad = [], []
    pts = []
    for g in PL.level_groups(zf, prefix):
        objs, b = PL.read_group(zf, prefix, g, report)
        bad.extend(b)
        for o in objs:
            cls = o.get("class")
            if cls == "DecalRoad":
                for nd in (o.get("nodes") or []):
                    if isinstance(nd, (list, tuple)) and len(nd) >= 3:
                        pts.append((float(nd[0]), float(nd[1])))
            elif cls == "BeamNGVehicle":
                p = o.get("position") or []
                if len(p) >= 3:
                    pts.append((float(p[0]), float(p[1])))
            elif cls == "TSStatic":
                p = o.get("position") or []
                if len(p) >= 3 and abs(float(p[2]) - floor) <= tol:
                    pts.append((float(p[0]), float(p[1])))
    return pts


def footprint_bounds(pts, cell: float = CLUSTER_CELL, min_count: int = CLUSTER_MIN):
    """Densest connected cluster of ground evidence -> (x0, x1, y0, y1) in BeamNG metres.

    Occupancy is binned on a `cell` metre grid, cells holding fewer than `min_count` points are
    dropped (a lone template decal 40 m off the field), 8-neighbour flood fill picks the cluster
    with the most points, and the bounds are the extremes of the surviving points plus MARGIN."""
    if not pts:
        return None
    occ = collections.Counter(
        (math.floor(x / cell), math.floor(y / cell)) for x, y in pts)
    keep = {k for k, v in occ.items() if v >= min_count}
    if not keep:
        keep = set(occ)
    seen, best = set(), None
    for k in keep:
        if k in seen:
            continue
        comp, stack = [], [k]
        seen.add(k)
        while stack:
            cx, cy = stack.pop()
            comp.append((cx, cy))
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nb = (cx + dx, cy + dy)
                    if nb in keep and nb not in seen:
                        seen.add(nb)
                        stack.append(nb)
        n = sum(occ[c] for c in comp)
        if best is None or n > best[0]:
            best = (n, set(comp))
    comp = best[1]
    sel = [(x, y) for x, y in pts if (math.floor(x / cell), math.floor(y / cell)) in comp]
    xs = [p[0] for p in sel]
    ys = [p[1] for p in sel]
    return (min(xs), max(xs), min(ys), max(ys)), len(sel), len(pts)



# ---- LEGACY (v8 TerrainBlock) arena recovery ------------------------------------------------
# World Finals 18 / 20 and Royal Farms Arena 2015 are v8 levels: no `maxHeight` on the
# TerrainBlock, the block parked at z -79.3286, and a 614 m heightmap whose flat surroundings
# hold 83-98 % of the samples. Two things went wrong there, both measured off the level itself:
#
#   FLOOR.  decode_terrain takes the floor from the modal u16 of the WHOLE map. On World Finals
#   18 that mode is the ground OUTSIDE the stadium (1.1726 m, 313 816 m2 of it) while the arena
#   is a 1.5 m deep basin at -0.3274 m (25 228 m2). Every imported height was therefore 1.5 m
#   too low and floorWorldY was 1.5 m too high: the player's "World finals 18 is sunk into the
#   ground". The arena's own base plane is the modal u16 inside the ARENA, not inside the map.
#
#   FOOTPRINT.  The footprint was the densest 8 m connected cluster of ground evidence (a cell
#   needed CLUSTER_MIN points and only touching cells joined), so a level painted with long
#   sparse splines lost everything but its densest corner: World Finals 20 kept 443 of 864
#   evidence points - a 68x67 m crop for a 153x75 m field, with the decal mesh spanning
#   x -27..177 / z -46..237, i.e. 85 % of the level's paint drawn off the terrain mesh. World
#   Finals 18 racing cropped to x 461..568, y -84..193, a 107x277 m strip 100 m EAST of its
#   own stadium basin.
#
# The rule now: a legacy level's arena is the ENCLOSED BASIN its own ground evidence stands on
# (the stadium bowl is a closed region of the heightmap at one elevation; the surrounding plane
# is rejected because it covers most of the map), and if the level has no such basin the
# evidence is clustered with a gap tolerance instead of requiring touching dense cells. The
# floor then comes from the arena's own base plane. Non-legacy levels keep the old path.

BASIN_TOL = 0.35          # m: samples within this of the datum are the same surface
BASIN_CELL = 2.0          # m: coarse grid the basin flood fill runs on
BASIN_MAX_SHARE = 0.40    # a "basin" covering more of the map than this is just the base plane
BASIN_MIN_M2 = 2500.0       # m2: an arena is at least 50x50 m; a ramp top or a dirt pad is not
FLOOR_BAND = 0.60         # m: the arena base plane is the modal u16 within this of the crop min
EVIDENCE_GAP = 2          # empty cells a run of evidence may cross and still be one arena
MAX_ARENA_SHARE = 0.40    # same sanity cap for the linked-evidence fallback


def _numpy_grid(terrain, cell=BASIN_CELL):
    """(world-z array, cell metres) - the level's elevation, subsampled. numpy only."""
    import numpy as _np
    field, size, sq = terrain["field"], terrain["size"], terrain["square"]
    step = max(1, int(round(cell / sq)))
    data = field.data
    if field.engine == "numpy":
        z = _np.asarray(data)[::step, ::step].astype(_np.float32)
    else:
        z = _np.asarray(data, dtype=_np.float32).reshape(size, size)[::step, ::step]
    return terrain["z_base"] + z * terrain["scale"], step * sq


def _flood8(mask, sy, sx):
    """The 8-connected component of `mask` holding (sy, sx), as a list of (y, x) cells."""
    h, w = mask.shape
    if not (0 <= sy < h and 0 <= sx < w) or not mask[sy, sx]:
        return []
    seen = {(sy, sx)}
    stack = [(sy, sx)]
    out = []
    while stack:
        y, x = stack.pop()
        out.append((y, x))
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                ny, nx = y + dy, x + dx
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and (ny, nx) not in seen:
                    seen.add((ny, nx))
                    stack.append((ny, nx))
    return out


def legacy_arena_basin(terrain, pts, core, z_at):
    """The enclosed basin the level's ground evidence stands on -> (bounds, note) or (None, why).

    Candidate datums are the modal elevations the evidence actually stands on; a datum whose
    region covers more than BASIN_MAX_SHARE of the map is the level's base plane (every legacy
    level has one), so it is skipped rather than cropping 614 m of flat nothing.
    """
    import numpy as _np
    if terrain["engine"] != "numpy":
        return None, "no numpy"
    Z, cz = _numpy_grid(terrain)
    pos = terrain["pos"]
    zs = [z_at(x, y) for x, y in pts]
    zs = [z for z in zs if z is not None]
    if not zs:
        return None, "no evidence sits on the heightmap"
    q = _np.round(_np.asarray(zs, dtype=_np.float64) * 10).astype(_np.int32)
    vals, cnts = _np.unique(q, return_counts=True)
    map_area = float(cz * cz * Z.size)
    cy = int((core[1] - pos[1]) / cz)
    cx = int((core[0] - pos[0]) / cz)
    best = None
    tried = []
    for i in _np.argsort(-cnts)[:4]:
        datum = float(vals[int(i)]) / 10.0
        mask = _np.abs(Z - datum) <= BASIN_TOL
        if not mask.size or not mask.any():
            continue
        if not (0 <= cy < mask.shape[0] and 0 <= cx < mask.shape[1] and mask[cy, cx]):
            idx = _np.argwhere(mask)
            k = int(_np.argmin((idx[:, 1] - cx) ** 2 + (idx[:, 0] - cy) ** 2))
            sy, sx = int(idx[k][0]), int(idx[k][1])
        else:
            sy, sx = cy, cx
        comp = _flood8(mask, sy, sx)
        area = len(comp) * cz * cz
        tried.append("%.2f m: %.0f m2 (%.0f %%)" % (datum, area, 100.0 * area / map_area))
        if area < BASIN_MIN_M2 or area > BASIN_MAX_SHARE * map_area:
            continue
        ys = [c[0] for c in comp]
        xs = [c[1] for c in comp]
        bb = (pos[0] + min(xs) * cz, pos[0] + max(xs) * cz,
              pos[1] + min(ys) * cz, pos[1] + max(ys) * cz)
        if best is None or area > best[0]:
            best = (area, bb, datum)
    if best is None:
        return None, "no enclosed basin (%s)" % "; ".join(tried)
    area, bb, datum = best
    return bb, "basin at %.2f m: %.0f m2, x %.1f..%.1f y %.1f..%.1f" % (
        datum, area, bb[0], bb[1], bb[2], bb[3])


def evidence_cluster_linked(pts, cell: float = CLUSTER_CELL, gaps: int = EVIDENCE_GAP):
    """Largest run of occupied evidence cells, letting a run cross `gaps` empty cells.

    footprint_bounds() needed CLUSTER_MIN points in a cell and joined only touching cells, so a
    layout painted with long sparse splines (a racing course, World Finals 20's dirt trails) kept
    only its densest corner.
    """
    if not pts:
        return None
    occ = collections.Counter((math.floor(x / cell), math.floor(y / cell)) for x, y in pts)
    keep = set(occ)
    seen, best = set(), None
    for k in keep:
        if k in seen:
            continue
        comp, stack = [], [k]
        seen.add(k)
        while stack:
            cx, cy = stack.pop()
            comp.append((cx, cy))
            for dx in range(-gaps, gaps + 1):
                for dy in range(-gaps, gaps + 1):
                    nb = (cx + dx, cy + dy)
                    if nb in keep and nb not in seen:
                        seen.add(nb)
                        stack.append(nb)
        n = sum(occ[c] for c in comp)
        if best is None or n > best[0]:
            best = (n, set(comp))
    comp = best[1]
    sel = [(x, y) for x, y in pts if (math.floor(x / cell), math.floor(y / cell)) in comp]
    xs = [p[0] for p in sel]
    ys = [p[1] for p in sel]
    return (min(xs), max(xs), min(ys), max(ys)), len(sel), len(pts)


def arena_floor_u16(terrain, bounds):
    """The arena's own base plane: the modal u16 inside `bounds` within FLOOR_BAND of its min.

    decode_terrain's floor is the modal u16 of the whole map, which on a legacy level is the
    ground OUTSIDE the stadium. Inside the arena the base plane is the lowest surface the dirt
    was sculpted up from, so it is the mode of the low band.
    """
    import numpy as _np
    if terrain["engine"] != "numpy":
        return None
    field, size, sq, pos = terrain["field"], terrain["size"], terrain["square"], terrain["pos"]
    x0, x1, y0, y1 = bounds
    sx0 = max(0, int((x0 - pos[0]) / sq))
    sx1 = min(size - 1, int((x1 - pos[0]) / sq))
    sy0 = max(0, int((y0 - pos[1]) / sq))
    sy1 = min(size - 1, int((y1 - pos[1]) / sq))
    if sx1 <= sx0 or sy1 <= sy0:
        return None
    data = _np.asarray(field.data)
    sub = data[sy0:sy1, sx0:sx1] if data.ndim == 2 else data.reshape(size, size)[sy0:sy1, sx0:sx1]
    lo = int(sub.min())
    band = int(round(FLOOR_BAND / terrain["scale"]))
    sel = sub[(sub >= lo) & (sub <= lo + band)]
    if not sel.size:
        return None
    vals, cnts = _np.unique(sel, return_counts=True)
    return int(vals[int(_np.argmax(cnts))])


def relief_bounds_world(terrain: dict):
    b = terrain["bounds_any"]
    if not b:
        return None
    pos, sq = terrain["pos"], terrain["square"]
    return (pos[0] + b[0] * sq, pos[0] + b[1] * sq, pos[1] + b[2] * sq, pos[1] + b[3] * sq)


def snap_axis(axis_base: float, lo_m: float, hi_m: float, cell: float):
    origin = axis_base + int(math.floor((lo_m - axis_base) / cell)) * cell
    n = int(math.ceil((hi_m - origin) / cell)) + 1
    return origin, n


def crop_terrain(terrain: dict, bounds: tuple, cell: float) -> dict:
    """parse_ter's crop + box-mean downsample + row flip, for an arbitrary footprint."""
    field, size, square = terrain["field"], terrain["size"], terrain["square"]
    pos, scale = terrain["pos"], terrain["scale"]
    floor_u16 = terrain["floor_u16"]
    factor = cell / square
    # relative tolerance: a cell is built as k * squareSize, so the division can be one ULP off
    # k (squareSize 0.129999995 in Atlanta 25 gives 4.000000000000001)
    if abs(factor - round(factor)) > 1e-6 * max(1.0, abs(factor)):
        raise RuntimeError("cell %g is not an integer multiple of squareSize %g" % (cell, square))
    factor = int(round(factor))
    pad = factor // 2

    x0, x1, y0, y1 = bounds
    lo_x, hi_x = x0 - MARGIN, x1 + MARGIN
    lo_y, hi_y = y0 - MARGIN, y1 + MARGIN
    origin_x, cols = snap_axis(pos[0], lo_x, hi_x, cell)
    origin_y, rows = snap_axis(pos[1], lo_y, hi_y, cell)

    sx0 = int(round((origin_x - pos[0]) / square))
    sy0 = int(round((origin_y - pos[1]) / square))
    sx1 = sx0 + cols * factor - 1
    sy1 = sy0 + rows * factor - 1
    # a footprint that reaches past the block is a real thing (a level can put a ramp on the rim);
    # clamp the crop to the heightmap instead of failing the whole import.
    clamped = False
    if sx0 - pad < 0 or sy0 - pad < 0 or sx1 + pad >= size or sy1 + pad >= size:
        sx0 = max(pad, sx0)
        sy0 = max(pad, sy0)
        sx1 = min(size - 1 - pad, sx1)
        sy1 = min(size - 1 - pad, sy1)
        cols = (sx1 - sx0 + 1) // factor
        rows = (sy1 - sy0 + 1) // factor
        clamped = True
    vals, w_, h_ = field.crop_counts(sx0 - pad, sx1 + pad, sy0 - pad, sy1 + pad)
    relief = (vals - float(floor_u16)) * scale if terrain["engine"] == "numpy" else \
        [(v - floor_u16) * scale for v in vals]
    heights = [round(v, 3) + 0.0 for v in
               PT.box_mean_downsample(relief, w_, h_, factor, cols, rows, pad, terrain["engine"])]
    if len(heights) != cols * rows:
        raise RuntimeError("downsample produced %d values, expected %d" % (len(heights), cols * rows))
    heights_out = PT.flip_rows(heights, cols, rows)
    origin_z_out = -(origin_y + (rows - 1) * cell)
    return {
        "cols": cols, "rows": rows, "cellX": cell, "cellZ": cell,
        "originX": r(origin_x), "originZ": r(origin_z_out),
        "heights": heights_out,
        "maxHeight": round(max(heights), 3), "minHeight": round(min(heights), 3),
        "floorWorldY": round(terrain["floor_m"], 4),
        "heightCell": cell, "clamped": clamped,
        "cropSamples": [sx0, sx1, sy0, sy1], "factor": factor,
        "originBeamNG": [r(origin_x), r(origin_y)],
        "boundsBeamNG": [r(origin_x), r(origin_x + (cols - 1) * cell),
                         r(origin_y), r(origin_y + (rows - 1) * cell)],
    }


def cell_ladder(square: float) -> tuple:
    """The cell rungs this level can actually use: CELL_LADDER snapped to whole heightmap samples.

    Every cell has to be an integer multiple of the level's own squareSize or parse_ter's
    box-mean downsample cannot be exact. For the shipped 0.125 m levels this is CELL_LADDER
    unchanged (0.5 .. 2.0 m = 4 .. 16 samples). Atlanta 25 is squareSize 0.129999995, where no
    rung of the 0.125 m ladder is a whole number of samples (0.5 / 0.13 = 3.85), so each rung is
    rounded UP to the next sample count (4 -> 0.52 m) instead of the level failing to import."""
    out = []
    for target in CELL_LADDER:
        k = max(1, int(math.ceil(target / square - 1e-9)))
        cell = k * square
        if not any(abs(cell - c) < 1e-9 for c in out):
            out.append(cell)
    return tuple(sorted(out))


def choose_cell(bounds: tuple, square: float, budget: int = VERT_BUDGET):
    """Smallest cell from the ladder whose grid stays inside the vertex budget."""
    x0, x1, y0, y1 = bounds
    w, d = (x1 - x0) + 2 * MARGIN, (y1 - y0) + 2 * MARGIN
    ladder = cell_ladder(square)
    for cell in ladder:
        f = cell / square
        if abs(f - round(f)) > 1e-6 * max(1.0, abs(f)):
            continue
        cols = int(math.ceil(w / cell)) + 2
        rows = int(math.ceil(d / cell)) + 2
        if cols * rows <= budget:
            return cell
    return ladder[-1]


# --------------------------------------------------------------------------- stadium fit
# STANDING RULE (user, Dec 2026): every track gets a stadium. src/stadium.ts builds it in the game
# from the track's own footprint; the numbers it needs are computed HERE, from the terrain that was
# just imported, so `--auto` + a reload gives a brand new upload a stadium with no code changes:

STADIUM_MARGIN = 2.5            # metres of apron between the dirt bounds and the bowl line
STADIUM_ORDER_LADDER = (4, 6, 8, 12, 16, 20, 24, 32, 48, 64)


def terrain_grid(doc: dict):
    """(cols, rows, cellX, cellZ, originX, originZ, bounds) from a terrain.json document."""
    cols, rows = int(doc["cols"]), int(doc["rows"])
    cellx = float(doc.get("cellX") or doc.get("cell") or 0.5)
    cellz = float(doc.get("cellZ") or doc.get("cell") or cellx)
    ox, oz = float(doc["originX"]), float(doc["originZ"])
    b = doc.get("bounds")
    if not (isinstance(b, dict) and all(k in b for k in ("minX", "maxX", "minZ", "maxZ"))):
        b = {"minX": ox, "maxX": r(ox + (cols - 1) * cellx),
             "minZ": oz, "maxZ": r(oz + (rows - 1) * cellz)}
    return cols, rows, cellx, cellz, ox, oz, b


def stadium_fit(bounds: dict, margin: float = STADIUM_MARGIN) -> dict:
    """Superellipse on the footprint centre, ordered so it ENCLOSES the whole dirt rectangle.

    The arena's soft boundary is the dirt rectangle, so the truck can reach any point of it: the
    bowl line has to sit outside every corner or the bowl would cut into drivable dirt. The order
    `n` is the smallest one whose outline does that, which is what turns a long footprint into a
    rounded rectangle (n 16-20) and a compact one into an ellipse-like bowl (n 4-8)."""
    cx = (bounds["minX"] + bounds["maxX"]) / 2.0
    cz = (bounds["minZ"] + bounds["maxZ"]) / 2.0
    hx = max(6.0, (bounds["maxX"] - bounds["minX"]) / 2.0)
    hz = max(6.0, (bounds["maxZ"] - bounds["minZ"]) / 2.0)
    a, b = hx + margin, hz + margin
    n = STADIUM_ORDER_LADDER[-1]
    for cand in STADIUM_ORDER_LADDER:
        if (hx / a) ** cand + (hz / b) ** cand <= 1.0:
            n = cand
            break
    return {"cx": r(cx, 3), "cz": r(cz, 3), "a": r(a, 3), "b": r(b, 3), "n": n, "margin": margin}


def stadium_block(doc: dict) -> dict:
    """meta.json["stadium"] - the bowl the game generates around this track (src/stadium.ts)."""
    fit = stadium_fit(terrain_grid(doc)[6])
    fit["kind"] = "superellipse"
    fit["generatedBy"] = "tools/import_track.py"
    fit["note"] = ("the arena builds this track's stadium from this block (src/stadium.ts): a "
                   "superellipse that encloses the dirt footprint, with `margin` metres of apron "
                   "between the dirt edge and the inner barrier.")
    return fit


def refresh_stadium() -> int:
    """Recompute meta.json["stadium"] for every track already on disk (no re-import, no conversion).

    The same block `--auto` writes for a new upload; it exists so the tracks imported before the
    stadium rule get their stadium without re-running the slow prop conversion."""
    n = 0
    if not os.path.isdir(TRACKS_DIR):
        return 0
    for name in sorted(os.listdir(TRACKS_DIR)):
        d = os.path.join(TRACKS_DIR, name)
        tpath, mpath = os.path.join(d, "terrain.json"), os.path.join(d, "meta.json")
        if not (os.path.isfile(tpath) and os.path.isfile(mpath)):
            continue
        doc = json.load(open(tpath, "r", encoding="utf-8"))
        meta = json.load(open(mpath, "r", encoding="utf-8"))
        if not doc.get("heights"):
            log("  %-28s no heights, skipped" % name)
            continue
        blk = stadium_block(doc)
        meta["stadium"] = blk
        with open(mpath, "w", encoding="utf-8") as fh:
            json.dump(meta, fh, indent=1)
            fh.write("\n")
        log("  %-28s stadium bowl: a %.2f  b %.2f  n %d  margin %.1f  (dirt half %.2f x %.2f)"
            % (name, blk["a"], blk["b"], blk["n"], blk["margin"],
               blk["a"] - blk["margin"], blk["b"] - blk["margin"]))
        n += 1
    log("stadium block written for %d track(s)" % n)
    return n


def pick_spawn(terrain_doc: dict) -> dict:
    """Flattest node near the middle of the footprint -> { x, y, z } in three.js metres."""
    cols, rows = terrain_doc["cols"], terrain_doc["rows"]
    cell = terrain_doc["cellX"]
    ox, oz = terrain_doc["originX"], terrain_doc["originZ"]
    h = terrain_doc["heights"]

    def at(i, j):
        return h[j * cols + i]

    cx, cz = ox + (cols - 1) * cell / 2.0, oz + (rows - 1) * cell / 2.0
    slope = []
    for j in range(1, rows - 1):
        for i in range(1, cols - 1):
            dx = (at(i + 1, j) - at(i - 1, j)) / (2 * cell)
            dz = (at(i, j + 1) - at(i, j - 1)) / (2 * cell)
            slope.append((math.hypot(dx, dz), at(i, j), ox + i * cell, oz + j * cell))
    if not slope:
        return {"x": r(cx), "y": 0.0, "z": r(cz)}
    heights = sorted(s[1] for s in slope)
    median = heights[len(heights) // 2]
    span = (cols * cell + rows * cell) / 2.0
    best = min(slope, key=lambda s: (
        s[0] * 8.0 + abs(s[1] - median) * 0.35
        + 0.12 * math.hypot(s[2] - cx, s[3] - cz) / max(1.0, span) * 10.0))
    return {"x": r(best[2]), "y": r(best[1], 3), "z": r(best[3])}


# --------------------------------------------------------------------------- placements

def parse_level_docs(zip_path: str, level: str, floor: float) -> tuple:
    """parse_level.py's parse_level(), with the two Allegiant-specific knobs set for this level.

    Knobs (module globals of parse_level, read at call time):
      * PROP_PACK_TAG  - the shape-name substring that marks a 'track prop'. Allegiant has the
                         MJTrackPropPack; other levels leave it at a tag that matches nothing so
                         the prop list comes from the conversion pass instead;
      * MAIN_DECAL_GROUPS - which groups hold the track's paint. Allegiant uses 'Freestyle Decals'
                         + 'Dirt Decals'; a level that paints from the MissionGroup root or from
                         'Track Paint Decals' has different names, so they are read off the level.
    `jbeam`/`jBeam` is also normalised: World Finals 25 spells it lowercase.
    """
    with zipfile.ZipFile(zip_path) as zf:
        prefix = "levels/%s/main/MissionGroup/" % level
        decal_groups, prop_groups = [], []
        for g in PL.level_groups(zf, prefix):
            objs, _ = PL.read_group(zf, prefix, g, [])
            if any(o.get("class") == "DecalRoad" for o in objs):
                decal_groups.append(g)
            if any(o.get("class") == "TSStatic" for o in objs):
                prop_groups.append(g)
    old_tag, old_groups, old_group = PL.PROP_PACK_TAG, PL.MAIN_DECAL_GROUPS, PL.read_group

    def read_group(zf, prefix, rel_group, report):
        objs, bad = old_group(zf, prefix, rel_group, report)
        for o in objs:
            if "jBeam" not in o and "jbeam" in o:
                o["jBeam"] = o["jbeam"]
        return objs, bad

    try:
        PL.MAIN_DECAL_GROUPS = tuple(decal_groups)
        PL.read_group = read_group
        props_doc, vehicles_doc, report, bad, counts = PL.parse_level(zip_path, level, floor)
    finally:
        PL.PROP_PACK_TAG, PL.MAIN_DECAL_GROUPS, PL.read_group = old_tag, old_groups, old_group
    return props_doc, vehicles_doc, report, bad, prop_groups


# --------------------------------------------------------------------------- props -> GLB

def shape_key(member: str) -> str:
    base = os.path.basename(member.replace("\\", "/"))
    if base.lower().endswith(".dae"):
        base = base[:-4]
    return re.sub(r"[^a-z0-9]+", "_", base.lower()).strip("_")


def group_is_hidden(rel_group: str) -> bool:
    """True when a MissionGroup path names a hide bin (`hidden`, `hidden/Blocks`, ...).

    A BeamNG level marks the TSStatics it no longer draws in one of two ways, and the level's
    own files are the only evidence for which:

      * `hidden: true` on the TSStatic — Glendale WF Custom Skills flags 143 leftover RampPack
        ramp pieces that way.
      * a SimGroup the author NAMED for the job — Las Vegas Freestyle Mania parks 361 concrete
        blocks (`hidden/Blocks`), 19 trench boxes (`hidden/TrenchBox`) and 11 old dirt faces
        (`hidden/Dirt`) under `MissionGroup/hidden/`, and leaves exactly ONE trench box, both
        8-packs, both BKT inflatables and all 61 banners in the live groups.

    `isRenderEnabled` is `false` on EVERY TSStatic in these files (463 of 463 on Vegas), so it
    cannot gate anything; the flag and the group name are the only two signals a level gives.
    Matching is on the group NAME, not on the path, so `hidden/Blocks` counts and so would
    `TrackProps/hidden` — a level that groups junk under a differently named folder simply gets
    no rule fired (the other eight imported tracks name their groups '', 'Track Props',
    'Dumpsters' and 'TrackProps', and none of them matches).
    """
    segs = [s.strip() for s in str(rel_group or "").split("/") if s.strip()]
    return any(HIDDEN_GROUP_RE.match(s) for s in segs)


def rot_to_three(rm) -> list | None:
    """BeamNG row-major rotationMatrix -> the same rotation in the three.js (x, z, -y) frame."""
    if not isinstance(rm, (list, tuple)) or len(rm) != 9:
        return None
    try:
        m = [float(v) for v in rm]
    except Exception:
        return None
    if any(v != v for v in m):
        return None
    R = [m[0:3], m[3:6], m[6:9]]
    # three_R = M * R * M^T
    def mul(a, b):
        return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]
    MT = [[M_FRAME[j][i] for j in range(3)] for i in range(3)]
    t = mul(mul(M_FRAME, R), MT)
    return [r(v, 6) for row in t for v in row]


def yaw_of_rot3(rot3) -> float:
    """three.js rotation.y of a rot3 matrix (row0 = image of local +X)."""
    if not rot3:
        return 0.0
    fx, fz = rot3[0], rot3[2]
    return math.degrees(math.atan2(-fz, fx))


# --------------------------------------------------------------------------- blender half

def _gltf_export(out, **kw):
    props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())   # noqa: F821
    kw = {k: v for k, v in kw.items() if k in props}
    bpy.ops.export_scene.gltf(filepath=out, **kw)                             # noqa: F821


def _tris(me):
    return sum(len(p.vertices) - 2 for p in me.polygons)


def blender_convert_jobs(spec_path: str) -> None:
    """Run inside Blender: convert each .dae in the job list to a single-mesh GLB."""
    from mathutils import Matrix, Vector
    jobs = json.load(open(spec_path, "r", encoding="utf-8"))
    report = []
    for job in jobs:
        rec = {"key": job["key"], "dae": job["dae"], "out": job["out"], "ok": False}
        try:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.wm.collada_import(filepath=job["dae"])
            bpy.context.view_layer.update()
            scene = bpy.context.scene
            meshes = [o for o in scene.objects if o.type == "MESH" and len(o.data.polygons)]
            # BeamNG keeps its collision hulls in the same file as a 'Colmesh' node
            vis = [o for o in meshes
                   if not re.search(r"colmesh|collision|col-|col_|-col$", o.name, re.I)]
            if not vis:
                vis = meshes
            if not vis:
                raise RuntimeError("no visible mesh")
            # bake every world transform, then join into one object
            for o in vis:
                w = o.matrix_world.copy()
                o.parent = None
                o.matrix_world = w
                o.data.transform(w)
                o.matrix_world = Matrix.Identity(4)
            bpy.ops.object.select_all(action="DESELECT")
            for o in vis:
                o.select_set(True)
            bpy.context.view_layer.objects.active = vis[0]
            if len(vis) > 1:
                bpy.ops.object.join()
            keep = bpy.context.view_layer.objects.active
            for o in list(scene.objects):
                if o is not keep:
                    bpy.data.objects.remove(o, do_unlink=True)
            me = keep.data
            while len(me.uv_layers) > 1:
                me.uv_layers.remove(me.uv_layers[-1])
            if me.uv_layers:
                me.uv_layers[0].active_render = True
            tris_before = _tris(me)
            keep.data.update()
            lo = Vector((min(v.co[i] for v in me.vertices) for i in range(3)))
            hi = Vector((max(v.co[i] for v in me.vertices) for i in range(3)))
            # THE MODEL KEEPS ITS OWN PIVOT. This used to re-centre the mesh on its bounding box
            # and sit its base on z = 0, on the theory that props are placed "by their footprint
            # centre": the props.json `pos` is NOT that, it is the level's authored TSStatic
            # origin, i.e. the pivot the level placed the model by. Re-centring moves every prop
            # away from where the level put it by the difference between its pivot and its bbox
            # centre — which is 0 for a symmetric prop and huge for an asymmetric one. Measured
            # on the shipped GLBs (props_origin_shift() below, same measurement): the ATL
            # container boxes that carry the levels' `Trench_Box_Ramp_A/B` backflip ramps are
            # 0.83 m off (the ramp sticks out on one side, so the bbox centre is not the pivot),
            # Las Vegas's backflip dirt faces 53 m, Sunrise's funbox 1.25 m, the WMT lightstands
            # 1.09 m, the metal ramps 0.28 m, the pipes 0.25 m. Those GLBs were exported by the
            # re-centring version, so import_level() compensates the shipped data with
            # `props_origin_shift()` instead (pos -= R*S*shift) — see FIX_PROP_ORIGINS.
            me.transform(Matrix.Identity(4))
            for _ in range(4):
                tris = _tris(me)
                if tris <= job["max_tris"]:
                    break
                md = keep.modifiers.new(name="dec", type="DECIMATE")
                md.decimate_type = "COLLAPSE"
                md.ratio = max(0.02, (job["max_tris"] / float(tris)) * 0.985)
                md.use_collapse_triangulate = True
                bpy.context.view_layer.objects.active = keep
                bpy.ops.object.modifier_apply(modifier=md.name)
            size = [round(hi[i] - lo[i], 3) for i in range(3)]
            os.makedirs(os.path.dirname(job["out"]), exist_ok=True)
            _gltf_export(
                job["out"], export_format="GLB", export_apply=True, export_yup=True,
                export_texcoords=True, export_normals=True, export_tangents=False,
                export_materials="EXPORT", export_image_format="AUTO", export_image_quality=88,
                export_cameras=False, export_lights=False, export_extras=False,
                export_animations=False, export_skins=False, export_morph=False)
            rec.update({"ok": True, "tris": _tris(me), "trisBefore": tris_before,
                        # Blender (x, y, z) -> glTF (x, z, -y)
                        "sizeM": [size[0], size[2], size[1]], "objects": len(vis),
                        "bytes": os.path.getsize(job["out"]),
                        "materials": [m.name for m in me.materials if m]})
        except Exception as exc:                                    # noqa: BLE001
            rec["error"] = "%s: %s" % (type(exc).__name__, exc)
        report.append(rec)
    with open(spec_path + ".out", "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=1)


def run_blender(jobs: list, blender: str = BLENDER) -> list:
    """Convert a batch of DAEs in one Blender launch. Returns the per-job report."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    spec = os.path.join(CACHE_DIR, "convert_jobs.json")
    with open(spec, "w", encoding="utf-8") as fh:
        json.dump(jobs, fh, indent=1)
    for p in (spec + ".out",):
        if os.path.exists(p):
            os.remove(p)
    if not os.path.exists(blender):
        return [{"key": j["key"], "ok": False,
                 "error": "blender not found: %s (set BLENDER)" % blender} for j in jobs]
    cmd = [blender, "-b", "--factory-startup", "-P", os.path.abspath(__file__),
           "--", "--blender-convert", spec]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if not os.path.exists(spec + ".out"):
        log(p.stdout[-3000:])
        return [{"key": j["key"], "ok": False,
                 "error": "blender step failed (rc=%s)" % p.returncode} for j in jobs]
    return json.load(open(spec + ".out", "r", encoding="utf-8"))


# --------------------------------------------------------------------------- prop textures
# A converted prop arrives with the material its .dae declares, and these .dae files declare no
# <library_images> AT ALL: every prop GLB in the imported tracks is flat 0.8 grey with
# metallicFactor 0.5. trackPolish re-tones that per material family, but a banner with no
# artwork is still a blank board, and 55 of them ring the course (the "panels everywhere" read).
#
# The level does say what each material is: a `main.materials.json` beside the shape names the
# colour map. Las Vegas Freestyle Mania:
#     ConcreteBlock            -> colorMap ConcreteBingBong        (same folder)
#     DumpsterBanners          -> colorMap MJ24BannersRed          (2750x2750 sheet, 12 banners)
#     Trench_Box_New_25_Blue   -> colorMap /levels/.../Trench_Box_Blue_b.color  (4096x4096)
#     8Pack_Ramps / _8Pack_Tires -> 8Pack25_8Pack_Ramps_BaseColorBlue etc.
# This post-pass reads that file, resolves the map inside the same zip, and writes it INTO the
# GLB (baseColorTexture + sampler + the material's own alphaTest / doubleSided, metallicFactor 0
# because BeamNG has no metalness — the 0.5 was the exporter's default). It runs after Blender,
# so the geometry is exactly the geometry Blender produced.
#
# ATLAS TILES: a level packs its banners onto ONE sheet, and each banner quad samples 8-16 % of
# it. A material whose UVs cover at most PROP_TEX_CROP_MIN of the map is cropped to the rect it
# really samples and its UVs are re-based to 0..1, so the GLB carries its own artwork (~40 KB)
# instead of twelve copies of the whole sheet. UVs that run OUTSIDE 0..1 (the 8-pack ramps at u
# 1.63, the inflatable's plastic at -3.8..4.5) keep the whole map with a repeating sampler.
#
# Nothing here is per-track: a level with no main.materials.json beside its shapes, or a
# material name the file does not define, is left exactly as it was (trackPolish's tint then
# dresses it, as before), and a material that already carries a map is never touched.

_PROP_TEX_SLOTS = ("baseColorMap", "colorMap", "diffuseMap", "detailMap")
_TEX_EXT = (".png", ".jpg", ".jpeg", ".dds", ".tga", ".bmp")


def _glb_read(path: str):
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:4] != b"glTF":
        raise ValueError("not a GLB: %s" % path)
    off, js, bin_ = 12, None, b""
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<II", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == 0x4E4F534A:
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == 0x004E4942:
            bin_ = chunk
        off += 8 + clen
    if js is None:
        raise ValueError("GLB has no JSON chunk: %s" % path)
    return js, bytearray(bin_)


def _glb_write(path: str, js: dict, bin_: bytearray) -> None:
    jb = json.dumps(js, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    body = bytes(bin_) + b"\0" * ((4 - len(bin_) % 4) % 4)
    total = 12 + 8 + len(jb) + 8 + len(body)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<III", 0x46546C67, 2, total))
        fh.write(struct.pack("<II", len(jb), 0x4E4F534A))
        fh.write(jb)
        fh.write(struct.pack("<II", len(body), 0x004E4942))
        fh.write(body)


def _acc_view(js: dict, idx: int):
    """(byte offset, stride, count) of a float accessor inside the BIN chunk."""
    a = js["accessors"][idx]
    bv = js["bufferViews"][a["bufferView"]]
    off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = bv.get("byteStride") or 8
    return off, stride, a["count"]


def _uv_rect(js: dict, bin_: bytearray, acc: int):
    """(u0, v0, u1, v1) of a TEXCOORD_0 accessor."""
    off, stride, count = _acc_view(js, acc)
    us, vs = [], []
    for i in range(count):
        u, v = struct.unpack_from("<2f", bin_, off + i * stride)
        us.append(u)
        vs.append(v)
    if not us:
        return None
    return min(us), min(vs), max(us), max(vs)


def _uv_remap(js: dict, bin_: bytearray, acc: int, rect, box) -> None:
    """Re-base a TEXCOORD_0 accessor from atlas UV (`rect`) onto the cropped image (`box`).

    `box` is the crop rectangle in the atlas' own UV space (the sampled rect plus a small pad),
    so the affine map `(u - box0) / (box1 - box0)` lands the sampled rect inside 0..1 and leaves
    the pad at the image edges — the mesh samples exactly the pixels it sampled before.
    """
    off, stride, count = _acc_view(js, acc)
    u0, v0, u1, v1 = box
    du = max(1e-9, u1 - u0)
    dv = max(1e-9, v1 - v0)
    lo = [1e9, 1e9]
    hi = [-1e9, -1e9]
    for i in range(count):
        p = off + i * stride
        u, v = struct.unpack_from("<2f", bin_, p)
        nu, nv = (u - u0) / du, (v - v0) / dv
        struct.pack_into("<2f", bin_, p, nu, nv)
        lo[0] = min(lo[0], nu)
        lo[1] = min(lo[1], nv)
        hi[0] = max(hi[0], nu)
        hi[1] = max(hi[1], nv)
    a = js["accessors"][acc]
    if "min" in a and hi[0] >= lo[0]:
        a["min"] = [lo[0], lo[1]]
    if "max" in a and hi[0] >= lo[0]:
        a["max"] = [hi[0], hi[1]]


def level_materials(zf: zipfile.ZipFile, idx: dict, shape: str) -> dict:
    """The level's own material definitions beside `shape`: {name: {color, alphaTest, ...}}.

    Two conventions, both used by the WMT 2026 levels:
      * `main.materials.json` beside the shape names a colour map per material (the usual one);
      * a prop shipped as `<name>.dae` + `<name>.png` with NO material file at all — the artwork
        IS the prop (Nashville's brand boxes: 8 x 3 m slabs that rendered as flat taupe panels).
        That returns one wildcard entry `"*"` so every material in the GLB takes the image.
    """
    folder = shape.replace("\\", "/").lstrip("/").rsplit("/", 1)[0]
    member = idx.get((folder + "/main.materials.json").lower())
    if not member:
        return _sibling_tex_materials(idx, folder, shape)
    try:
        doc = json.loads(zf.read(member).decode("utf-8-sig", "replace"))
    except Exception:                                              # noqa: BLE001
        return _sibling_tex_materials(idx, folder, shape)
    if not isinstance(doc, dict):
        return _sibling_tex_materials(idx, folder, shape)
    out = {}
    for key, defn in doc.items():
        if not isinstance(defn, dict):
            continue
        stages = defn.get("Stages") or []
        stage = stages[0] if stages and isinstance(stages[0], dict) else {}
        raw = next((stage[k] for k in _PROP_TEX_SLOTS if stage.get(k)), None)
        if not raw:
            continue
        tex = resolve_level_tex(idx, folder, raw)
        if not tex:
            continue
        rec = {"color": tex, "source": str(raw)}
        if defn.get("alphaTest"):
            rec["alphaTest"] = True
            rec["alphaCutoff"] = max(0.01, min(0.99, float(defn.get("alphaRef") or 128) / 255.0))
        if defn.get("doubleSided"):
            rec["doubleSided"] = True
        rough = stage.get("roughnessFactor")
        if isinstance(rough, (int, float)) and 0.0 < float(rough) <= 1.0:
            rec["roughness"] = float(rough)
        for name in (key, defn.get("mapTo"), defn.get("name")):
            if name:
                out[str(name).lower()] = rec
    return out


def _sibling_tex_materials(idx: dict, folder: str, shape: str) -> dict:
    """`<name>.dae` + `<name>.png` in the same folder -> {"*": {color}} (see level_materials)."""
    stem = os.path.splitext(os.path.basename(shape.replace("\\", "/")))[0].lower()
    if not stem:
        return {}
    for k in sorted(idx):
        if not k.startswith(folder.lower().rstrip("/") + "/"):
            continue
        if os.path.splitext(os.path.basename(k))[0] != stem:
            continue
        if k.rsplit(".", 1)[-1].lower() not in ("png", "jpg", "jpeg", "dds", "tga", "bmp"):
            continue
        return {"*": {"color": idx[k], "source": "%s beside the shape" % os.path.basename(idx[k])}}
    return {}


def resolve_level_tex(idx: dict, folder: str, raw: str) -> str | None:
    """A material's colour-map reference -> the zip entry it resolves to."""
    s = str(raw).replace("\\", "/").strip()
    if not s:
        return None
    base = s.lstrip("/") if s.startswith("/") else folder.rstrip("/") + "/" + os.path.basename(s)
    cands = [base]
    if base.lower().endswith(_TEX_EXT):
        stem = os.path.splitext(base)[0]
        cands += [base + e for e in _TEX_EXT] + [stem + e for e in _TEX_EXT]
    else:
        cands += [base + e for e in _TEX_EXT]
    for c in cands:
        hit = idx.get(c.lower())
        if hit:
            return hit
    # a material may name the map by stem while the file lives elsewhere in the same folder
    stem = os.path.splitext(os.path.basename(base))[0].lower()
    for k, n in idx.items():
        if k.startswith(folder.lower() + "/") and os.path.splitext(os.path.basename(k))[0] == stem:
            return n
    return None


def _read_level_tex(zf: zipfile.ZipFile, member: str, box=None, max_px: int = PROP_TEX_MAX):
    """Decode a zip texture, optionally crop it (u0,v0,u1,v1 in 0..1), cap its size, encode.

    Returns (bytes, mime) or None when the file cannot be decoded (the prop is then left to
    trackPolish's tint, exactly as before this pass).
    """
    import io
    from PIL import Image
    data = zf.read(member)
    img = None
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except Exception:                                              # noqa: BLE001
        img = None
    if img is None and member.lower().endswith(".dds"):
        try:
            import convert_decals as CD                                  # BC1/BC2/BC3 decoder
            img = CD.decode_dds(data)
        except Exception:                                          # noqa: BLE001
            img = None
    if img is None:
        return None
    w, h = img.size
    if box:
        x0 = max(0, min(w - 1, int(round(box[0] * w))))
        y0 = max(0, min(h - 1, int(round(box[1] * h))))
        x1 = max(x0 + 1, min(w, int(round(box[2] * w))))
        y1 = max(y0 + 1, min(h, int(round(box[3] * h))))
        img = img.crop((x0, y0, x1, y1))
    if max(img.size) > max_px:
        f = max_px / float(max(img.size))
        img = img.resize((max(1, int(img.size[0] * f)), max(1, int(img.size[1] * f))),
                         Image.LANCZOS)
    alpha = img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info)
    if alpha:
        amin = img.convert("RGBA").getchannel("A").getextrema()[0]
        alpha = amin < 250
    buf = io.BytesIO()
    if alpha:
        img.convert("RGBA").save(buf, "PNG", optimize=True)
        return buf.getvalue(), "image/png"
    img.convert("RGB").save(buf, "JPEG", quality=88, subsampling=1)
    return buf.getvalue(), "image/jpeg"


def apply_level_textures(glb_path: str, mats: dict, zf: zipfile.ZipFile) -> dict:
    """Wire the level's own colour maps into a converted prop GLB (idempotent).

    `mats` is level_materials()' output for the .dae the GLB came from. Materials the level does
    not define, and materials that already carry a baseColorTexture, are left alone.
    """
    js, bin_ = _glb_read(glb_path)
    gmat = js.get("materials") or []
    prims = [pr for m in (js.get("meshes") or []) for pr in m.get("primitives") or []]
    out = {"wired": [], "skipped": [], "bytes": os.path.getsize(glb_path)}
    # per-GLB material name -> its UV rect across every primitive that uses it
    rects, accs = {}, {}
    for pr in prims:
        mi = pr.get("material")
        if mi is None or mi >= len(gmat):
            continue
        name = str(gmat[mi].get("name") or "").lower()
        acc = (pr.get("attributes") or {}).get("TEXCOORD_0")
        if acc is None:
            continue
        accs.setdefault(name, []).append(acc)
        r = _uv_rect(js, bin_, acc)
        if r is None:
            continue
        if name in rects:
            a, b = rects[name], r
            rects[name] = (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))
        else:
            rects[name] = r
    for mi, m in enumerate(gmat):
        name = str(m.get("name") or "").lower()
        pbr = m.setdefault("pbrMetallicRoughness", {})
        if pbr.get("baseColorTexture") is not None:
            out["skipped"].append(name + " (already textured)")
            continue
        rec = mats.get(name) or mats.get("*")
        if not rec:
            out["skipped"].append(name + " (the level defines no map)")
            continue
        rect = rects.get(name)
        box = None
        crop = False
        if rect and rect[0] >= -0.001 and rect[1] >= -0.001 and rect[2] <= 1.001 \
                and rect[3] <= 1.001:
            share = max(0.0, (rect[2] - rect[0]) * (rect[3] - rect[1]))
            if share <= PROP_TEX_CROP_MIN:
                # pad the crop by ~1 % so bilinear sampling at the tile edge cannot pull in the
                # neighbouring tile from the shared sheet
                padu = max(0.004, (rect[2] - rect[0]) * 0.01)
                padv = max(0.004, (rect[3] - rect[1]) * 0.01)
                box = (max(0.0, rect[0] - padu), max(0.0, rect[1] - padv),
                       min(1.0, rect[2] + padu), min(1.0, rect[3] + padv))
                crop = True
        enc = _read_level_tex(zf, rec["color"], box)
        if enc is None:
            out["skipped"].append(name + " (map could not be decoded)")
            continue
        blob, mime = enc
        while len(bin_) % 4:
            bin_.append(0)
        off = len(bin_)
        bin_ += blob
        js.setdefault("bufferViews", []).append(
            {"buffer": 0, "byteOffset": off, "byteLength": len(blob)})
        bv = len(js["bufferViews"]) - 1
        js.setdefault("images", []).append({"mimeType": mime, "bufferView": bv})
        img_i = len(js["images"]) - 1
        js.setdefault("samplers", []).append({
            "magFilter": 9729, "minFilter": 9987,
            "wrapS": 33071 if crop else 10497, "wrapT": 33071 if crop else 10497,
        })
        samp_i = len(js["samplers"]) - 1
        js.setdefault("textures", []).append({"sampler": samp_i, "source": img_i})
        pbr["baseColorTexture"] = {"index": len(js["textures"]) - 1}
        pbr.setdefault("baseColorFactor", [1.0, 1.0, 1.0, 1.0])
        pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
        pbr["metallicFactor"] = 0.0            # BeamNG has no metalness: 0.5 was the exporter's
        pbr["roughnessFactor"] = float(rec.get("roughness") or 0.85)
        if rec.get("alphaTest"):
            m["alphaMode"] = "MASK"
            m["alphaCutoff"] = round(rec["alphaCutoff"], 4)
        if rec.get("doubleSided"):
            m["doubleSided"] = True
        if crop and rect:
            for acc in accs.get(name, []):
                _uv_remap(js, bin_, acc, rect, box)
        out["wired"].append("%s <- %s%s" % (name, os.path.basename(rec["color"]),
                                            " (cropped tile)" if crop else ""))
    if out["wired"]:
        js["buffers"][0]["byteLength"] = len(bin_) + ((4 - len(bin_) % 4) % 4)
        _glb_write(glb_path, js, bin_)
        out["bytes"] = os.path.getsize(glb_path)
    return out


def texture_track_props(track_id: str, out_dir: str, zip_path: str, shapes: dict) -> list:
    """Re-apply the level's own material maps to an already converted track's props/*.glb.

    `shapes` maps a prop model key to the level shapeName it was converted from (props.json's
    `model` -> `shape`), which is what locates the level's main.materials.json and its textures.
    Idempotent: a GLB that already carries baseColor textures is reported and left untouched.
    """
    report = []
    with zipfile.ZipFile(zip_path) as zf:
        idx = member_index(zf)
        cache = {}
        for key in sorted(shapes):
            glb = os.path.join(out_dir, "props", key + ".glb")
            if not os.path.exists(glb):
                continue
            shape = shapes[key]
            if shape not in cache:
                cache[shape] = level_materials(zf, idx, shape)
            mats = cache[shape]
            if not mats:
                report.append({"model": key, "wired": [], "skipped": ["no level materials"]})
                continue
            rec = apply_level_textures(glb, mats, zf)
            rec["model"] = key
            report.append(rec)
    return report


# --------------------------------------------------------------------------- decals

def convert_decals_for(zip_path: str, level: str, props_json: str, out_dir: str) -> dict:
    """Regenerate this track's decals.json + tex/ from its OWN level (delegates to convert_decals).

    convert_decals.convert_track() owns the DDS/BC3 decode, the atlas packing, the per-family
    sheet sizing, the material lookup across every level in the archive and the `source` string
    (which is derived from the zip + level that were really read, never hard-coded). Keeping ONE
    implementation is what stops a track from ending up with another level's paint, and it means
    `python tools/convert_decals.py --track <id>` reproduces exactly what the importer writes.
    """
    import convert_decals as CD
    res = CD.convert_track(os.path.basename(out_dir), out_dir=out_dir, zip_path=zip_path,
                           level=level, props_json=props_json)
    if res.get("ok") and res.get("droppedMaterials"):
        log("  decals: %d splines use materials this level does not define (%s) - skipped"
            % (res.get("droppedRoads", 0), ", ".join(res["droppedMaterials"])))
    return res


# --------------------------------------------------------------------------- racing layout
# Monster Jam racing is a two-lane loop: two trucks start side by side, run one lap round the
# course and finish back at the start/finish line. A BeamNG racing level carries all of that in
# its own MissionGroup, so racing.json is DERIVED from the level, never invented:
#
#   1. GATES.  `DragTriggersL` / `DragTriggersR` are BeamNGTrigger records named startTrig*,
#      prestageTrig*, falseStartTrig*, checkpoint1..N, finishTrig* and resetTrig*. A trigger's
#      `scale` is the box's FULL extent along its local axes (verified: startTrig is 1 m along
#      the direction of travel, 6 m across the lane, 8.46 m tall), so the thin axis is the
#      direction of travel and the long axis across the lane is the lane width. Plan centre in
#      the three.js frame is (x, -y) - the same swap the terrain uses.
#   2. OBSTACLES. A 0.5 m raster of what a truck cannot drive: terrain gradient above
#      RACE_SLOPE_MAX (a 1.9 m stadium wall is 13), the small chalk-outlined berms (closed
#      BM_Chalk_Real loops under RACE_BERM_AREA m2) and the terrain edge, plus every cell within
#      RACE_CLEAR_FLOOR metres of those (the truck is 1.9 m wide).
#   3. LANE EVIDENCE. The painted racing surface - DecalRoad ribbons at least RACE_PAINT_MIN_W
#      wide (BM_Paint_* / BM_Dirt_*); the thin ones are lane-edge lines and the 0.75 m chalk
#      lines are the berm outlines. Cost per metre = 1 + clearance term + distance-to-paint term,
#      so the route prefers painted dirt and stays off the walls.
#   4. ROUTE. Dijkstra through the level's OWN gate order: start gate, checkpoint 1..N, then back
#      to the start gate. Checkpoints sitting on top of each other are one gate (WF25 racing
#      reuses one gate, so its mission is 2 laps of the same loop). Each leg's cells are heavily
#      penalised for the following legs, so the loop runs OUT along one lane and BACK along the
#      other instead of retracing itself (~8 m apart), and each lane is confined to its own half
#      of the perpendicular bisector of the two start gates - that bisector is the level's own
#      mirror plane (x = 0 at Allegiant, z = -71 at World Finals 25).
#   5. FINISH. Monster Jam racing finishes where it starts, and the level agrees: its `finishTrig`
#      sits 31.5 m (Allegiant) / 36 m (World Finals 25) PAST the start gate along the direction of
#      travel - a BeamNG "just past the start" timing beam that cannot double-fire on the start
#      line. It is recorded as `finishBeam`; `finishLine` is the start/finish gate, the line the
#      trucks actually cross when the lap is done. One lap = `lapLength` metres.
#   6. VERIFY. Every waypoint is sampled against the imported terrain (min/max height, the
#      steepest step between two waypoints, the least clearance to an obstacle) and the block is
#      written into racing.json["verify"], so a future level with a broken gate or a berm the
#      planner should not cross is visible in the file instead of in the driving.

RACE_CELL = 0.5                # m: planning raster (the terrain grid is 0.5 m too)
RACE_SLOPE_MAX = 0.80          # terrain gradient a truck cannot climb (stadium stands: 13)
RACE_PAINT_MIN_W = 4.5         # m: wide ribbons are the racing surface, thin ones are edge lines
RACE_BERM_AREA_MAX = 100.0     # m2: small closed chalk loops are berms, big ones lane outlines
RACE_CLEAR_FLOOR = 1.4         # m: keep the lane this far off an obstacle
RACE_LEG_PENALTY = 10.0        # cost multiplier on the cells an earlier leg used
RACE_LEG_PENALTY_R = 12        # cells (6 m): the out and back legs end up ~8 m apart
RACE_GATE_R = 2.5              # m: checkpoints are passed through a disc this big at the centre
RACE_GATE_DEDUPE = 15.0        # m: checkpoints closer than this are the same gate
RACE_STEP = 2.0                # m: waypoint spacing
RACE_AXIS_MARGIN = 0.0         # m: hard floor on how close a lane may come to the mirror plane
RACE_AXIS_PENALTY = 2.0        # extra cost multiplier at the mirror plane: keeps the two lanes apart
RACE_AXIS_SCALE = 2.0          # m: e-fold distance of that penalty (bigger = the keep-apart reaches further)
RACE_SMOOTH = 2                # (a + 4b + c) / 6 passes over the resampled loop
# Minimum corner radius (m) of a lane. The truck's own lock is a 5.32 m turning circle
# (3.048 m wheelbase / tan(TRUCK.frontSteer 0.52)), so a polyline kink of 2 m radius is not
# drivable by anybody: the AI's pure pursuit blows it wide, loses the lane and its projected
# progress jumps (measured on Allegiant: a 108 deg kink at the last gate put the AI 17 m off its
# lane, crossing the finish plane in the middle of the arena). RACE_MIN_RADIUS sits above the
# truck's lock so the driver has room to be a driver, not a slot car.
RACE_MIN_RADIUS = 6.5          # m: corner radius the fillet aims for (truck lock is 5.32 m)
RACE_FILLET_PASSES = 400       # cap on the fillet's smoothing passes
RACE_FILLET_SHIFT = 6.0        # m: a fillet may not move a waypoint further than this
RACE_FILLET_DS = 2.5           # m: half-span of the curvature stencil (matches src/aiDriver.ts)
RACE_HEADINGS = ("start", "prestage", "falseStart", "checkpoint", "finish", "reset")


def racing_decals(zf: zipfile.ZipFile, level: str) -> list:
    """Every DecalRoad of the level as [(x, z) ...] plan polylines + width + material."""
    pre = "levels/%s/main/MissionGroup/" % level
    out = []
    for name in sorted(n for n in zf.namelist()
                       if n.startswith(pre) and n.endswith("items.level.json")):
        try:
            raw = zf.read(name).decode("utf-8", "replace")
        except Exception:                                           # noqa: BLE001
            continue
        group = name[len(pre):-len("/items.level.json")]
        if "example" in group.lower():
            continue            # the level's own template decals, not track paint
        for line in raw.splitlines():
            line = line.strip()
            if not line or '"DecalRoad"' not in line:
                continue
            try:
                doc = json.loads(line)
            except Exception:                                       # noqa: BLE001
                continue
            if doc.get("class") != "DecalRoad":
                continue
            nodes = doc.get("nodes") or []
            pts = [(float(n[0]), -float(n[1])) for n in nodes if len(n) >= 2]
            if len(pts) < 2:
                continue
            w = float(nodes[0][3]) if len(nodes[0]) > 3 else 1.0
            out.append({"group": group, "material": str(doc.get("material") or ""),
                        "width": w, "pts": pts})
    return out


def racing_triggers(zf: zipfile.ZipFile, level: str) -> dict:
    """{side: {"start": box, "finish": box, "cp": [(box, name) ...], ...}} from DragTriggersL/R.

    `box` = (cx, cz, halfX, halfZ) in the three.js plan frame. Returns {} for a level that has no
    DragTriggers group: that is what makes a level "not a racing level"."""
    pre = "levels/%s/main/MissionGroup/" % level
    idx = {n.lower(): n for n in zf.namelist()}
    out = {}
    for side, group in (("L", "DragTriggersL"), ("R", "DragTriggersR")):
        member = idx.get((pre + group + "/items.level.json").lower())
        if not member:
            continue
        try:
            raw = zf.read(member).decode("utf-8", "replace")
        except Exception:                                           # noqa: BLE001
            continue
        gates = {"cp": [], "other": []}
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                doc = json.loads(line)
            except Exception:                                       # noqa: BLE001
                continue
            pos = doc.get("position") or [0, 0, 0]
            sc = doc.get("scale") or [1, 1, 1]
            rm = doc.get("rotationMatrix") or [1, 0, 0, 0, 1, 0, 0, 0, 1]
            # column 0 = image of local x, column 1 = image of local y, then to (x, -y)
            ax = (rm[0], -rm[3]); ay = (rm[1], -rm[4])
            ex = abs(ax[0]) * float(sc[0]) / 2.0 + abs(ay[0]) * float(sc[1]) / 2.0
            ez = abs(ax[1]) * float(sc[0]) / 2.0 + abs(ay[1]) * float(sc[1]) / 2.0
            yaw = math.degrees(math.atan2(ax[1], ax[0]))
            box = (float(pos[0]), -float(pos[1]), ex, ez)
            nm = str(doc.get("name") or "")
            rec = {"name": nm, "box": box, "yawDeg": yaw, "class": doc.get("class")}
            if nm.startswith("startTrig"):
                gates["start"] = rec
            elif nm.startswith("finishTrig"):
                gates["finish"] = rec
            elif nm.startswith("checkpoint"):
                m = re.search(r"(\d+)", nm)
                gates["cp"].append((int(m.group(1)) if m else 99, rec))
            else:
                gates["other"].append(rec)
        if "start" not in gates:
            continue
        gates["cp"].sort(key=lambda t: t[0])
        gates["cp"] = [rec for _, rec in gates["cp"]]
        out[side] = gates
    return out


def _race_poly_area(pts: list) -> float:
    return abs(sum(pts[i][0] * pts[(i + 1) % len(pts)][1] - pts[(i + 1) % len(pts)][0] * pts[i][1]
                   for i in range(len(pts)))) / 2.0


def _race_raster_poly(mask, x0, z0, cell, pts) -> None:
    """Even-odd scanline fill of a closed plan polygon into a bool raster."""
    rows, cols = mask.shape
    n = len(pts)
    zs = [p[1] for p in pts]
    j0 = max(0, int((min(zs) - z0) / cell) - 1)
    j1 = min(rows - 1, int((max(zs) - z0) / cell) + 1)
    for j in range(j0, j1 + 1):
        cz = z0 + (j + 0.5) * cell
        xs = []
        for k in range(n):
            ax, az = pts[k]; bx, bz = pts[(k + 1) % n]
            if (az > cz) != (bz > cz):
                xs.append(ax + (bx - ax) * (cz - az) / (bz - az))
        xs.sort()
        for k in range(0, len(xs) - 1, 2):
            i0 = max(0, int((xs[k] - x0) / cell))
            i1 = min(cols - 1, int((xs[k + 1] - x0) / cell))
            if i1 >= i0:
                mask[j, i0:i1 + 1] = True


def _race_raster_seg(mask, x0, z0, cell, pts, half_w) -> None:
    rows, cols = mask.shape
    r2 = half_w * half_w
    for k in range(len(pts) - 1):
        ax, az = pts[k]; bx, bz = pts[k + 1]
        steps = max(1, int(math.hypot(bx - ax, bz - az) / (cell * 0.5)))
        for s in range(steps + 1):
            t = s / steps
            px = ax + (bx - ax) * t; pz = az + (bz - az) * t
            i0 = int((px - half_w - x0) / cell); i1 = int((px + half_w - x0) / cell)
            j0 = int((pz - half_w - z0) / cell); j1 = int((pz + half_w - z0) / cell)
            for j in range(max(0, j0), min(rows, j1 + 1)):
                cz = z0 + (j + 0.5) * cell
                for i in range(max(0, i0), min(cols, i1 + 1)):
                    cx = x0 + (i + 0.5) * cell
                    if (cx - px) ** 2 + (cz - pz) ** 2 <= r2:
                        mask[j, i] = True


def _race_chamfer(seed, cell):
    """3-4 chamfer distance (metres) from every cell to the nearest True cell of `seed`."""
    import numpy as np
    rows, cols = seed.shape
    d = np.where(seed, 0.0, 1e9).astype(np.float64)
    a, b = cell, cell * 1.41421356
    for _ in range(2):
        for j in range(rows):
            row = d[j]
            up = d[j - 1] if j else None
            for i in range(cols):
                v = row[i]
                if i:
                    w = row[i - 1] + a
                    if w < v:
                        v = w
                if up is not None:
                    w = up[i] + a
                    if w < v:
                        v = w
                    if i:
                        w = up[i - 1] + b
                        if w < v:
                            v = w
                    if i < cols - 1:
                        w = up[i + 1] + b
                        if w < v:
                            v = w
                row[i] = v
        for j in range(rows - 1, -1, -1):
            row = d[j]
            dn = d[j + 1] if j < rows - 1 else None
            for i in range(cols - 1, -1, -1):
                v = row[i]
                if i < cols - 1:
                    w = row[i + 1] + a
                    if w < v:
                        v = w
                if dn is not None:
                    w = dn[i] + a
                    if w < v:
                        v = w
                    if i < cols - 1:
                        w = dn[i + 1] + b
                        if w < v:
                            v = w
                    if i:
                        w = dn[i - 1] + b
                        if w < v:
                            v = w
                row[i] = v
    return d


def _race_dijkstra(cost, cell, start, goals):
    """8-connected Dijkstra from `start` to the cheapest cell of `goals`."""
    import numpy as np
    rows, cols = cost.shape
    goals = set(goals)
    dist = {start: 0.0}
    prev = {}
    pq = [(0.0, start)]
    found = None
    nb = ((-1, 0, 1.0), (1, 0, 1.0), (0, -1, 1.0), (0, 1, 1.0),
          (-1, -1, 1.41421356), (1, -1, 1.41421356), (-1, 1, 1.41421356), (1, 1, 1.41421356))
    while pq:
        d, cur = heapq.heappop(pq)
        if d > dist.get(cur, 1e18) + 1e-9:
            continue
        if cur in goals:
            found = cur
            break
        i, j = cur
        c0 = cost[j, i]
        for di, dj, step in nb:
            ii, jj = i + di, j + dj
            if ii < 0 or jj < 0 or ii >= cols or jj >= rows:
                continue
            c1 = cost[jj, ii]
            if not np.isfinite(c1):
                continue
            nd = d + step * cell * 0.5 * (c0 + c1)
            if nd < dist.get((ii, jj), 1e18) - 1e-9:
                dist[(ii, jj)] = nd
                prev[(ii, jj)] = cur
                heapq.heappush(pq, (nd, (ii, jj)))
    if found is None:
        return None
    path = [found]
    while path[-1] in prev:
        path.append(prev[path[-1]])
    path.reverse()
    return path


def _race_penalise(cost, path):
    import numpy as np
    c = cost.copy()
    rows, cols = c.shape
    r = RACE_LEG_PENALTY_R
    for (i, j) in path:
        j0, j1 = max(0, j - r), min(rows - 1, j + r)
        i0, i1 = max(0, i - r), min(cols - 1, i + r)
        for jj in range(j0, j1 + 1):
            row = c[jj]
            for ii in range(i0, i1 + 1):
                if np.isfinite(row[ii]):
                    v = row[ii] * RACE_LEG_PENALTY
                    row[ii] = v if v < 1e6 else 1e6
    return c


def _race_thin(pts, min_step):
    out = [pts[0]]
    for p in pts[1:]:
        if math.hypot(p[0] - out[-1][0], p[1] - out[-1][1]) >= min_step:
            out.append(p)
    return out


def _race_smooth(pts, iters):
    for _ in range(iters):
        n = len(pts)
        out = []
        for k in range(n):
            a = pts[(k - 1) % n]; b = pts[k]; c = pts[(k + 1) % n]
            out.append(((a[0] + 4.0 * b[0] + c[0]) / 6.0, (a[1] + 4.0 * b[1] + c[1]) / 6.0))
        pts = out
    return pts


def _race_resample(pts, step):
    """Resample a CLOSED plan polyline at a fixed arc step (first point repeated at the end)."""
    ring = pts[:-1] if math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-6 else pts[:]
    out = [ring[0]]
    acc = 0.0
    for k in range(len(ring)):
        a = ring[k]; b = ring[(k + 1) % len(ring)]
        L = math.hypot(b[0] - a[0], b[1] - a[1])
        if L < 1e-9:
            continue
        t = (step - acc) / L
        while t <= 1.0:
            out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
            t += step / L
        acc = (acc + L) % step
    out.append(out[0])
    return out


def _race_curvature(ring, ds=None):
    """Menger curvature (1/m) at every point of a CLOSED ring, stencil half-span `ds` metres.

    Matches src/aiDriver.ts `curvatureAt` (the same stencil the driver plans its speed with), so
    a lane this says is legal is a lane the driver can actually hold.
    """
    n = len(ring)
    if n < 3:
        return [0.0] * n
    k = max(1, int(round((RACE_FILLET_DS if ds is None else ds) / RACE_STEP)))
    out = []
    for i in range(n):
        ax, az = ring[(i - k) % n]
        bx, bz = ring[i]
        cx, cz = ring[(i + k) % n]
        abx, abz = bx - ax, bz - az
        bcx, bcz = cx - bx, cz - bz
        acx, acz = cx - ax, cz - az
        cross = abx * bcz - abz * bcx
        den = math.hypot(abx, abz) * math.hypot(bcx, bcz) * math.hypot(acx, acz)
        out.append(0.0 if den < 1e-6 else abs(2.0 * cross / den))
    return out


def _race_lane_radii(pts):
    """(tightest corner away from the gate, the gate corner) in metres, for a closed lane."""
    ring = pts[:-1] if len(pts) > 2 and math.hypot(pts[0][0] - pts[-1][0],
                                                    pts[0][1] - pts[-1][1]) < 1e-6 else pts
    k = _race_curvature(ring)
    if not k:
        return (float("inf"), float("inf"))
    gate = k[0]
    rest = max(k[1:]) if len(k) > 1 else 0.0
    return ((1.0 / rest) if rest > 1e-9 else float("inf"),
            (1.0 / gate) if gate > 1e-9 else float("inf"))


def _race_min_radius(pts, ds=None):
    """Smallest radius of curvature (m) on a lane polyline (closed, last point repeats the first)."""
    ring = pts[:-1] if len(pts) > 2 and math.hypot(pts[0][0] - pts[-1][0],
                                                    pts[0][1] - pts[-1][1]) < 1e-6 else pts
    k = _race_curvature(ring, ds)
    kmax = max(k) if k else 0.0
    return (1.0 / kmax) if kmax > 1e-9 else float("inf")


def _race_respace(ring, m):
    """Re-space a closed ring to exactly `m` points evenly in arc length (ring[0] stays put)."""
    n = len(ring)
    if n < 2 or m < 2:
        return list(ring)
    cum = [0.0]
    for i in range(n):
        a = ring[i]
        b = ring[(i + 1) % n]
        cum.append(cum[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
    L = cum[-1]
    if L <= 1e-9:
        return list(ring)
    out = []
    j = 0
    for k in range(m):
        s = L * k / m
        while j + 1 < n and cum[j + 1] < s:
            j += 1
        a = ring[j]
        b = ring[(j + 1) % n]
        seg = cum[j + 1] - cum[j]
        t = 0.0 if seg < 1e-12 else (s - cum[j]) / seg
        out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
    return out


def _race_dist_to_ring(p, ring):
    """Distance (m) from a point to a closed polyline (point-to-segment, not point-to-vertex)."""
    best = 1e18
    n = len(ring)
    px, pz = p
    for i in range(n):
        ax, az = ring[i]
        bx, bz = ring[(i + 1) % n]
        vx, vz = bx - ax, bz - az
        L2 = vx * vx + vz * vz
        t = 0.0 if L2 < 1e-12 else max(0.0, min(1.0, ((px - ax) * vx + (pz - az) * vz) / L2))
        d = math.hypot(px - (ax + vx * t), pz - (az + vz * t))
        if d < best:
            best = d
    return best


def _race_fillet(pts, min_r=None, pin_first=True, max_shift=None):
    """Round every corner tighter than `min_r` metres so a truck can follow the lane.

    Each pass pulls the over-curved points towards the midpoint of their neighbours (the chord
    cut a driver makes at a corner), then re-spaces the ring evenly in arc length so the
    curvature stencil always measures the same arc span — without that re-space the points bunch
    up in the corners and the measured radius goes DOWN while the shape is being rounded.
    `pin_first` holds waypoint 0 — the start/finish gate — exactly where the gate put it, so the
    grid pose and the finish plane do not move. A point may never end up more than `max_shift`
    metres from the polyline the planner chose (measured to the ORIGINAL line, not by index: the
    re-space slides the indices along the loop, so an index comparison compares the wrong
    points and stalls the fillet), so a fillet can never re-route the lane into an obstacle.
    """
    min_r = RACE_MIN_RADIUS if min_r is None else min_r
    max_shift = RACE_FILLET_SHIFT if max_shift is None else max_shift
    if len(pts) < 9:
        return pts
    closed = math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-6
    ring = [tuple(p) for p in (pts[:-1] if closed else pts)]
    if len(ring) < 8:
        return pts
    ring = _race_resample(ring + [ring[0]], RACE_STEP)[:-1]
    m = len(ring)
    if m < 8:
        return pts
    orig = list(ring)
    limit = 1.0 / max(0.5, min_r)
    for _ in range(RACE_FILLET_PASSES):
        k = _race_curvature(ring)
        over = [i for i in range(m) if k[i] > limit and not (pin_first and i == 0)]
        if not over:
            break
        moved = False
        new = list(ring)
        for i in over:
            a = ring[(i - 1) % m]
            b = ring[(i + 1) % m]
            mx, mz = (a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5
            w = min(0.5, 0.12 + 0.5 * (k[i] * min_r - 1.0))
            nx = ring[i][0] + (mx - ring[i][0]) * w
            nz = ring[i][1] + (mz - ring[i][1]) * w
            if _race_dist_to_ring((nx, nz), orig) > max_shift:
                continue
            new[i] = (nx, nz)
            moved = True
        if not moved:
            break
        ring = _race_respace(new, m)
    return ring + [ring[0]] if closed else ring


def _race_heading(a, b) -> float:
    """Heading in degrees from a to b in the ENGINE's yaw convention (src/racing.ts headingOf).

    0 = +Z, 90 = +X, 180 = -Z, 270 = -X, because the truck's forward axis is local +Z and the
    game turns a truck with Euler(0, heading, 0): forward = (sin h, 0, cos h)."""
    return math.degrees(math.atan2(b[0] - a[0], b[1] - a[1])) % 360.0


def racing_layout(zf: zipfile.ZipFile, level: str, doc: dict, track_id: str,
                  log_fn=None) -> dict | None:
    """Derive the racing layout of one level, or None when the level is not a racing level."""
    import numpy as np
    say = log_fn or log
    gates = racing_triggers(zf, level)
    if len(gates) < 2:
        return None
    decals = racing_decals(zf, level)
    cols, rows, cellx, cellz, x0, z0, bounds = terrain_grid(doc)
    if abs(cellx - RACE_CELL) > 1e-6 or abs(cellz - RACE_CELL) > 1e-6:
        say("  racing: terrain cell %.3f x %.3f is not the %.1f m planning raster - skipped"
            % (cellx, cellz, RACE_CELL))
        return None
    cell = RACE_CELL
    h = np.array(doc["heights"], dtype=np.float32).reshape(rows, cols)
    gz, gx = np.gradient(h, cellx)
    slope = np.hypot(gx, gz)

    blocked = slope > RACE_SLOPE_MAX
    berms = 0
    for d in decals:
        if "chalk" not in d["material"].lower() or len(d["pts"]) < 4:
            continue
        if _race_poly_area(d["pts"]) > RACE_BERM_AREA_MAX:
            continue
        _race_raster_poly(blocked, x0, z0, cell, d["pts"])
        berms += 1
    blocked[0, :] = blocked[-1, :] = True
    blocked[:, 0] = blocked[:, -1] = True
    # `clr` is the distance to a REAL wall (steep terrain, a chalk berm, the terrain edge) and is
    # what the cost and the verification use; `blocked` additionally shaves RACE_CLEAR_FLOOR off
    # every wall so the planner cannot route a lane into it. One pass only: the 5 m racing lanes
    # are exactly 2.5 m from a wall, so a second pass would close them altogether.
    clr = _race_chamfer(blocked, cell)
    blocked = blocked | (clr < RACE_CLEAR_FLOOR)

    paint = np.zeros_like(blocked)
    for d in decals:
        mat = d["material"].lower()
        if d["width"] < RACE_PAINT_MIN_W:
            continue
        if not (mat.startswith("bm_paint") or mat.startswith("bm_dirt")):
            continue                        # chalk / water / edge blend are not racing surface
        _race_raster_seg(paint, x0, z0, cell, d["pts"], d["width"] / 2.0)
    dpaint = _race_chamfer(paint, cell)
    base_cost = 1.0 + 1.5 * np.exp(-clr / 2.0) + 1.2 * np.minimum(1.0, dpaint / 4.0)
    base_cost = np.where(blocked, np.inf, base_cost)

    def centre(i, j):
        return (x0 + (i + 0.5) * cell, z0 + (j + 0.5) * cell)

    def cell_of(x, z):
        return (int((x - x0) / cell), int((z - z0) / cell))

    def free_near(i, j, r=14):
        if 0 <= i < cols and 0 <= j < rows and not blocked[j, i]:
            return (i, j)
        best = None
        for dj in range(-r, r + 1):
            for di in range(-r, r + 1):
                ii, jj = i + di, j + dj
                if 0 <= ii < cols and 0 <= jj < rows and not blocked[jj, ii]:
                    dd = di * di + dj * dj
                    if best is None or dd < best[0]:
                        best = (dd, ii, jj)
        return (best[1], best[2]) if best else None

    def gate_disc(box, keep=None):
        cx, cz = box[0], box[1]
        r = RACE_GATE_R
        i0, j0 = cell_of(cx - r, cz - r)
        i1, j1 = cell_of(cx + r, cz + r)
        out = []
        for j in range(max(0, j0), min(rows, j1 + 1)):
            for i in range(max(0, i0), min(cols, i1 + 1)):
                if blocked[j, i] or (keep is not None and not keep[j, i]):
                    continue
                px, pz = centre(i, j)
                if (px - cx) ** 2 + (pz - cz) ** 2 <= r * r:
                    out.append((i, j))
        return out

    # the mirror plane: perpendicular bisector of the two start gates
    sL = gates["L"]["start"]["box"]; sR = gates["R"]["start"]["box"]
    mx, mz = (sL[0] + sR[0]) / 2.0, (sL[1] + sR[1]) / 2.0
    dxs, dzs = sR[0] - sL[0], sR[1] - sL[1]
    nlen = math.hypot(dxs, dzs) or 1.0
    nx, nz = dxs / nlen, dzs / nlen
    xs = x0 + (np.arange(cols) + 0.5) * cell
    zs = z0 + (np.arange(rows) + 0.5) * cell
    X, Z = np.meshgrid(xs, zs)
    side_s = (X - mx) * nx + (Z - mz) * nz

    lanes = []
    verify = {}
    for idx, side in enumerate(("L", "R")):
        g = gates[side]
        sign = -1.0 if ((g["start"]["box"][0] - mx) * nx + (g["start"]["box"][1] - mz) * nz) < 0 else 1.0
        keep = (side_s * sign) > RACE_AXIS_MARGIN
        # soft wall on the mirror plane: the two lanes must not share a line (without this the
        # loop's far turn of both lanes lands on the plane and the trucks collide there)
        axis_cost = base_cost * (1.0 + RACE_AXIS_PENALTY * np.exp(-np.abs(side_s) / RACE_AXIS_SCALE))
        cost = np.where(keep, axis_cost, np.inf)
        start_cell = free_near(*cell_of(g["start"]["box"][0], g["start"]["box"][1]))
        if start_cell is None or not keep[start_cell[1], start_cell[0]]:
            say("  racing %s: no free cell at the start gate - lane skipped" % side)
            continue
        # checkpoint gates that sit on top of each other are the same gate (a 2-lap mission)
        cp = []
        for rec in g["cp"]:
            b = rec["box"]
            if any(math.hypot(b[0] - k["box"][0], b[1] - k["box"][1]) < RACE_GATE_DEDUPE for k in cp):
                continue
            cp.append(rec)
        route = [("start", g["start"])] + [(rec["name"], rec) for rec in cp] \
            + [("start#lap", g["start"])]
        cells = [start_cell]
        cur = start_cell
        leg_len = []
        for nm, rec in route[1:]:
            goals = [c for c in gate_disc(rec["box"]) if keep[c[1], c[0]]]
            if not goals:
                say("  racing %s: gate %s has no drivable cell - skipped" % (side, nm))
                continue
            path = _race_dijkstra(cost, cell, cur, goals)
            if path is None:
                say("  racing %s: gate %s unreachable - skipped" % (side, nm))
                continue
            leg_len.append(len(path) * cell)
            cells += path[1:]
            cost = _race_penalise(cost, path)
            cur = path[-1]
        if len(cells) < 20:
            say("  racing %s: route has only %d cells - lane skipped" % (side, len(cells)))
            continue
        pts = [centre(i, j) for (i, j) in cells]
        pts = _race_thin(pts, 0.7)
        pts = _race_smooth(pts, RACE_SMOOTH)
        pts = _race_resample(pts, RACE_STEP)
        raw = [tuple(p) for p in pts]
        # a corner tighter than the truck's lock is not a lane, it is a wall the driver will run
        # into: round every kink below RACE_MIN_RADIUS (waypoint 0 stays exactly on the gate)
        pts = _race_fillet(pts)
        # smoothing/filletting can nudge a corner into the clearance band: put those back on a
        # free cell
        snapped = 0
        for k, p in enumerate(pts):
            ii, jj = cell_of(p[0], p[1])
            ii = min(max(ii, 0), cols - 1); jj = min(max(jj, 0), rows - 1)
            if blocked[jj, ii]:
                alt = free_near(ii, jj, 6)
                if alt is not None and keep[alt[1], alt[0]]:
                    pts[k] = centre(*alt)
                    snapped += 1
        # drop the doubled points a snap or the closure can leave (pure-pursuit fodder)
        clean = [pts[0]]
        for p in pts[1:-1]:
            if math.hypot(p[0] - clean[-1][0], p[1] - clean[-1][1]) >= 0.8:
                clean.append(p)
        clean.append(clean[0])
        pts = clean
        xy = [[r(v, 2) for v in p] for p in pts]

        # verification against the imported terrain + obstacle raster
        hh = []
        cl = []
        blocked_wp = 0
        for p in pts:
            ii, jj = cell_of(p[0], p[1])
            ii = min(max(ii, 0), cols - 1); jj = min(max(jj, 0), rows - 1)
            hh.append(float(h[jj, ii]))
            cl.append(float(clr[jj, ii]))
            if blocked[jj, ii]:
                blocked_wp += 1
        steps = [math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]) for k in range(len(pts) - 1)]
        grade = [abs(hh[k + 1] - hh[k]) / max(steps[k], 1e-6) for k in range(len(steps))]
        lap = sum(steps)
        # the level's own finish trigger: a wide timing plane, crossed once per lap
        fb = g.get("finish")
        beam_arc = None
        beam_xy = None
        if fb:
            bx, bz, bex, bez = fb["box"]
            thin_x = bex < bez          # thin axis = the direction the truck crosses it in
            for k in range(len(steps)):
                a, b = pts[k], pts[k + 1]
                hit = None
                if thin_x:
                    if (a[0] - bx) * (b[0] - bx) <= 0.0 and abs(bz - a[1]) <= bez + 0.5:
                        t = 0.5 if abs(b[0] - a[0]) < 1e-9 else (bx - a[0]) / (b[0] - a[0])
                        hit = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
                else:
                    if (a[1] - bz) * (b[1] - bz) <= 0.0 and abs(bx - a[0]) <= bex + 0.5:
                        t = 0.5 if abs(b[1] - a[1]) < 1e-9 else (bz - a[1]) / (b[1] - a[1])
                        hit = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
                if hit:
                    beam_xy = [r(hit[0], 2), r(hit[1], 2)]
                    beam_arc = sum(steps[:k]) + math.hypot(hit[0] - a[0], hit[1] - a[1])
                    break
        # the spawn heading is the lane's tangent about 4 m in (a curve, so not the 1st segment)
        head = _race_heading(pts[0], pts[min(2, len(pts) - 1)])
        start_box = g["start"]["box"]
        # the level's own travel direction for this gate (its thin axis), signed to agree with
        # the lane: the trucks cross a start/checkpoint trigger along its THIN axis
        thin_x = start_box[2] < start_box[3]
        gdir = (1.0, 0.0) if thin_x else (0.0, 1.0)
        ahead = pts[min(4, len(pts) - 1)]     # further along, to sign the gate direction
        if (ahead[0] - pts[0][0]) * gdir[0] + (ahead[1] - pts[0][1]) * gdir[1] < 0:
            gdir = (-gdir[0], -gdir[1])
        gate_head = math.degrees(math.atan2(gdir[0], gdir[1])) % 360.0
        lanes.append({
            "index": idx,
            "side": "left" if side == "L" else "right",
            "waypoints": xy,
            "start": [r(pts[0][0], 2), r(pts[0][1], 2), r(head, 1)],
            "gateHeadingDeg": r(gate_head, 1),
            "finish": [r(pts[0][0], 2), r(pts[0][1], 2)],
            "length": r(lap, 2),
            "closed": True,
            "width": r(max(start_box[2], start_box[3]) * 2.0, 2),
            "gates": [nm for nm, _ in route[1:]],
            "legLengths": [r(v, 1) for v in leg_len],
            "finishBeamCrossing": beam_xy,
            "finishBeamArc": None if beam_arc is None else r(beam_arc, 2),
        })
        verify["lane%d" % idx] = {
            "waypoints": len(pts),
            "lengthM": r(lap, 2),
            "terrainMinM": r(min(hh), 2), "terrainMaxM": r(max(hh), 2),
            "maxGrade": r(max(grade), 3),
            "minClearanceM": r(min(cl), 2),
            "blockedWaypoints": blocked_wp,
            # the fillet's own report: the tightest corner away from the gate (m), the gate
            # corner itself (pinned: the grid and the finish line are where the level put them)
            # and how many waypoints the fillet moved. A radius under RACE_MIN_RADIUS means the
            # fillet ran out of shift budget — visible in the file instead of in the driving.
            "minRadiusM": r(_race_lane_radii(pts)[0], 2),
            "gateCornerRadiusM": r(_race_lane_radii(pts)[1], 2),
            "filletedWaypoints": sum(1 for k2, p2 in enumerate(pts)
                                     if k2 < len(raw) and math.hypot(p2[0] - raw[k2][0],
                                                                     p2[1] - raw[k2][1]) > 0.05),
        }
        say("  racing lane %s: %d waypoints, loop %.1f m, gates %s, h %.2f..%.2f m, "
            "min clearance %.1f m, blocked %d"
            % (side, len(pts), lap, " -> ".join(nm for nm, _ in route[1:]),
               min(hh), max(hh), min(cl), blocked_wp))

    if len(lanes) < 2:
        return None

    def line_of(box):
        """The start/finish line across BOTH lanes: each lane's outer edge at its own gate.

        The gate box tells us the direction of travel (its thin axis); the line runs across the
        lane (the long axis) and covers both lanes, from the left lane's far edge to the right
        lane's, so one line is the start AND the lap gate for the whole bracket."""
        cx, cz, ex, ez = box
        thin_x = ex < ez                     # travel along x -> the line runs along z
        ends = []
        for side in ("L", "R"):
            bx, bz, bex, bez = gates[side]["start"]["box"]
            if thin_x:
                half = bez
                ends.append((bx, bz - half))
                ends.append((bx, bz + half))
            else:
                half = bex
                ends.append((bx - half, bz))
                ends.append((bx + half, bz))
        ends.sort(key=lambda p: (p[0], p[1]))
        if thin_x:
            lo = min(p[1] for p in ends); hi = max(p[1] for p in ends)
            return (cx, lo), (cx, hi)
        lo = min(p[0] for p in ends); hi = max(p[0] for p in ends)
        return (lo, cz), (hi, cz)

    sl = gates["L"]["start"]["box"]
    a, b = line_of(sl)
    # the line's heading is the LEVEL's gate direction (its thin axis); each lane's own `start`
    # heading is the direction the derived lane leaves the gate in, which can differ
    heading = lanes[0]["gateHeadingDeg"]
    lane_w = sum(ln["width"] for ln in lanes) / len(lanes)
    span = math.hypot(b[0] - a[0], b[1] - a[1])
    start_line = {"a": [r(a[0], 2), r(a[1], 2)], "b": [r(b[0], 2), r(b[1], 2)],
                  "headingDeg": r(heading, 1),
                  # `width` is the drawn span a->b (src/racing.ts builds its crossing plane with
                  # half = width / 2, so this is what makes the plane cover BOTH lanes) and
                  # `laneWidth` is one lane's width at the line, straight off the trigger scale
                  "width": r(span, 2),
                  "laneWidth": r(lane_w, 2),
                  "depthM": r(min(sl[2], sl[3]) * 2.0, 2),
                  "from": [gates["L"]["start"]["name"], gates["R"]["start"]["name"]]}
    finish_line = dict(start_line)
    finish_line["note"] = ("same gate as the start line: this level's own finishTrig is a BeamNG "
                          "timing beam %.1f m past the start gate, not the end of the lap"
                          % (lanes[0]["finishBeamArc"] or 0.0))

    lap_length = sum(ln["length"] for ln in lanes) / len(lanes)
    rdoc = {
        "id": track_id,
        "lanes": lanes,
        "startLine": start_line,
        "finishLine": finish_line,
        "lapLength": r(lap_length, 2),
        "laps": 1,
        "raceDistance": r(lap_length * 1, 2),
        "source": level,
        "method": ("derived from the level's own DragTriggersL/R gates (start -> checkpoint -> "
                   "start, one loop per lane) planned with Dijkstra over a 0.5 m raster of the "
                   "imported terrain (gradient > %.2f and the small chalk-outlined berms are "
                   "obstacles) with %s m of clearance and the wide painted DecalRoad ribbons as "
                   "the racing surface; waypoints every %.1f m, then every corner tighter than a "
                   "%.1f m radius filleted (chord-cut towards its neighbours) so the lane is "
                   "drivable by the truck's 5.3 m turning circle - the grid pose at waypoint 0 is "
                   "pinned to the gate and no point moves more than %.1f m"
                   % (RACE_SLOPE_MAX, RACE_CLEAR_FLOOR, RACE_STEP, RACE_MIN_RADIUS,
                      RACE_FILLET_SHIFT)),
        "convention": {
            "frame": "three.js plan: [x, z] with x right and z toward the viewer (BeamNG y = -z)",
            "headingDeg": ("the ENGINE's yaw, i.e. three.js Object3D.rotation.y in degrees, which is "
                           "what src/racing.ts headingOf() returns: 0 = +Z, 90 = +X, 180 = -Z, "
                           "270 = -X, forward = (sin h, 0, cos h) because the truck's forward axis "
                           "is its local +Z"),
            "start": ("[x, z, headingDeg] = the grid pose: headings equal to rotation.y, so "
                      "Euler(0, heading*PI/180, 0) faces the truck down the lane"),
            "waypoints": ("closed loop, one lap: waypoints[0] is the start/finish gate and the "
                          "last point repeats it (the closure is a full segment, so a path built "
                          "with closed = true is the whole lap)"),
            "finish": ("the same point as the start: a lap race finishes where it started. "
                       "`finish` is the lane's own finish point (the crossing of finishLine) for a "
                       "consumer that builds a per-lane plane; the level's own BeamNG finish "
                       "trigger is reported separately as finishBeam"),
            "width": ("startLine/finishLine `width` is the drawn span a->b in metres (a crossing "
                      "plane built with half = width/2 therefore spans both lanes); `laneWidth` is "
                      "one lane's width at the line, off the level's trigger scale"),
        },
        "gates": {
            side: {
                "start": {"name": gates[side]["start"]["name"],
                          "centre": [r(gates[side]["start"]["box"][0], 2),
                                     r(gates[side]["start"]["box"][1], 2)],
                          "halfExtents": [r(gates[side]["start"]["box"][2], 2),
                                          r(gates[side]["start"]["box"][3], 2)]},
                "checkpoints": [{"name": rec["name"],
                                 "centre": [r(rec["box"][0], 2), r(rec["box"][1], 2)]}
                                for rec in gates[side]["cp"]],
                "finishBeam": ({"name": gates[side]["finish"]["name"],
                                "centre": [r(gates[side]["finish"]["box"][0], 2),
                                           r(gates[side]["finish"]["box"][1], 2)],
                                "halfExtents": [r(gates[side]["finish"]["box"][2], 2),
                                                r(gates[side]["finish"]["box"][3], 2)]}
                               if gates[side].get("finish") else None),
            } for side in ("L", "R")
        },
        "spawns": [
            {"lane": ln["index"], "x": ln["start"][0], "z": ln["start"][1],
             "headingDeg": ln["start"][2], "gateHeadingDeg": ln["gateHeadingDeg"]}
            for ln in lanes
        ],
        "laneSeparationM": r(abs(math.hypot(sL[0] - sR[0], sL[1] - sR[1])), 2),
        "mirrorAxis": {"point": [r(mx, 2), r(mz, 2)], "dir": [r(nx, 4), r(nz, 4)]},
        "verify": dict(verify, berms=berms, raster=cell,
                       slopeMax=RACE_SLOPE_MAX, clearanceFloorM=RACE_CLEAR_FLOOR),
        "generatedBy": "tools/import_track.py",
    }
    return rdoc


def racing_debug_png(rdoc: dict, doc: dict, path: str) -> bool:
    """Top-down proof image: terrain greyscale + the two lanes + the start/finish lines."""
    try:
        from PIL import Image, ImageDraw
    except Exception:                                               # noqa: BLE001
        return False
    try:
        cols, rows, cellx, cellz, x0, z0, _b = terrain_grid(doc)
        px = 5.0
        W, H = int(cols * cellx * px), int(rows * cellz * px)
        img = Image.new("RGB", (W, H), (16, 16, 20))
        dr = ImageDraw.Draw(img)
        hmax = max(1e-6, max(doc["heights"]))

        def P(x, z):
            return ((x - x0) * px, (z - z0) * px)

        for j in range(rows):
            for i in range(cols):
                v = doc["heights"][j * cols + i]
                if v > 0.05:
                    g = int(40 + 170 * min(1.0, v / hmax))
                    dr.rectangle([P(x0 + i * cellx, z0 + j * cellz),
                                  P(x0 + (i + 1) * cellx, z0 + (j + 1) * cellz)], fill=(g, g, g))
        for k in range(int(math.ceil(x0 / 20) * 20), int(x0 + cols * cellx), 20):
            dr.line([P(k, z0), P(k, z0 + rows * cellz)], fill=(45, 45, 60))
            dr.text((P(k, z0)[0] + 2, 2), "%d" % k, fill=(130, 130, 190))
        for k in range(int(math.ceil(z0 / 20) * 20), int(z0 + rows * cellz), 20):
            dr.line([P(x0, k), P(x0 + cols * cellx, k)], fill=(45, 45, 60))
            dr.text((2, P(x0, k)[1] + 2), "%d" % k, fill=(130, 130, 190))
        sl = rdoc["startLine"]
        dr.line([P(*sl["a"]), P(*sl["b"])], fill=(255, 60, 220), width=3)
        fl = rdoc["finishLine"]
        dr.line([P(*fl["a"]), P(*fl["b"])], fill=(255, 220, 60), width=3)
        cols_ = [(120, 255, 160), (255, 170, 120)]
        for ln in rdoc["lanes"]:
            pts = [P(p[0], p[1]) for p in ln["waypoints"]]
            c = cols_[ln["index"] % 2]
            dr.line(pts, fill=c, width=3)
            dr.ellipse([pts[0][0] - 5, pts[0][1] - 5, pts[0][0] + 5, pts[0][1] + 5],
                       outline=(255, 255, 255), width=2)
            hd = math.radians(ln["start"][2])
            dr.line([pts[0], (pts[0][0] + math.sin(hd) * 30, pts[0][1] + math.cos(hd) * 30)],
                    fill=(255, 255, 255), width=2)
        dr.text((6, H - 14), "lane0 left (mint)  lane1 right (peach)  start/finish (magenta)  "
                             "heading arrow at spawn", fill=(220, 220, 220))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        img.save(path)
        return True
    except Exception:                                               # noqa: BLE001
        return False


def racing_lanes_are_authored(out_dir: str) -> bool:
    """True when this track already carries a hand-laid racing.json (method == 'authored').

    The two racing layouts are no longer derived: `tools/build_race_lanes.py` lays them out by
    hand as real Monster Jam two-lane one-lap sprints and writes `"method": "authored"`. The
    Dijkstra walk through the terrain raster produced a line that was connected and drivable
    and looked nothing like a racing route (the player could not follow it), so the derived
    planner must never run over a hand-authored layout - not on a re-import, not on
    `--racing --force`. `--force-racing` is the only way to put a derived layout back.
    """
    path = os.path.join(out_dir, "racing.json")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        return str(doc.get("method") or "").strip().lower() == "authored"
    except Exception:                                               # noqa: BLE001
        return False


def write_racing(out_dir: str, rdoc: dict | None, doc: dict | None = None,
                 debug: bool = True, force: bool = False) -> bool:
    path = os.path.join(out_dir, "racing.json")
    if not rdoc:
        return False
    if not force and racing_lanes_are_authored(out_dir):
        log("  racing.json is hand-authored (method 'authored') - left alone "
            "(tools/build_race_lanes.py owns it; --force-racing overrides)")
        return False
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(rdoc, fh, indent=1)
        fh.write("\n")
    if debug and doc is not None:
        racing_debug_png(rdoc, doc, os.path.join(CACHE_DIR, "%s-racing.png" % rdoc["id"]))
    return True


def refresh_racing(force: bool = False, force_authored: bool = False) -> int:
    """Re-derive racing.json for every racing track already on disk (no props, no decals)."""
    n = 0
    rows = read_index()
    if not os.path.isdir(TRACKS_DIR):
        return 0
    for name in sorted(os.listdir(TRACKS_DIR)):
        meta_path = os.path.join(TRACKS_DIR, name, "meta.json")
        ter_path = os.path.join(TRACKS_DIR, name, "terrain.json")
        if not (os.path.isfile(meta_path) and os.path.isfile(ter_path)):
            continue
        meta = json.load(open(meta_path, "r", encoding="utf-8"))
        zip_path = os.path.join(DOWNLOADS, str(meta.get("sourceZip") or ""))
        level = meta.get("sourceLevel")
        if not (level and os.path.isfile(zip_path)):
            continue
        if racing_lanes_are_authored(os.path.join(TRACKS_DIR, name)) and not force_authored:
            log("  %-28s racing.json is hand-authored - skipped "
                "(tools/build_race_lanes.py; --force-racing overrides)" % name)
            continue
        if not force and os.path.isfile(os.path.join(TRACKS_DIR, name, "racing.json")):
            log("  %-28s racing.json already there (use --force to rebuild)" % name)
            continue
        doc = json.load(open(ter_path, "r", encoding="utf-8"))
        with zipfile.ZipFile(zip_path) as zf:
            rdoc = racing_layout(zf, level, doc, name)
        if not rdoc:
            continue
        if not write_racing(os.path.join(TRACKS_DIR, name), rdoc, doc, force=force_authored):
            continue
        log("  %-28s racing.json: %d lanes, lap %.1f m"
            % (name, len(rdoc["lanes"]), rdoc["lapLength"]))
        for row in rows:
            if row.get("id") == name:
                row["racing"] = True
                row["racingLanes"] = len(rdoc["lanes"])
                row["lapLength"] = rdoc["lapLength"]
                row["laps"] = rdoc["laps"]
        n += 1
    if n:
        write_index(rows)
    log("%d racing layout%s rebuilt" % (n, "" if n == 1 else "s"))
    return n


# --------------------------------------------------------------------------- index / meta

def read_index() -> list:
    try:
        with open(INDEX_PATH, "r", encoding="utf-8") as fh:
            rows = json.load(fh)
        return [r_ for r_ in rows if isinstance(r_, dict) and r_.get("id")]
    except Exception:
        return []


def write_index(rows: list) -> None:
    os.makedirs(TRACKS_DIR, exist_ok=True)
    rows = sorted(rows, key=lambda r_: (r_.get("date") or "", r_["id"]))
    with open(INDEX_PATH, "w", encoding="utf-8") as fh:
        json.dump(rows, fh, indent=1)
        fh.write("\n")


def merge_index(entry: dict) -> list:
    rows = read_index()
    rows = [r_ for r_ in rows if r_["id"] != entry["id"]]
    rows.append(entry)
    write_index(rows)
    return rows


# --------------------------------------------------------------------------- row tags (picker)
# The track picker groups the index into WORLD FINALS / LARGE STADIUMS / SMALL ARENAS and shows
# ONE row per venue, so every index row carries three more fields (src/tracks.ts TrackIndexRow
# reads them as `venue?` / `tier?` / `mode?`):
#   venue  a key shared by the mode variants of ONE place ('sunrise-2026', 'wmt-tacoma-2026',
#          'allegiant-2026', 'detroit-2022', ...) — the picker collapses rows on it
#   tier   'world-finals' | 'stadium' | 'arena'
#   mode   'freestyle' | 'racing' | 'skills'
# MODES are read off the id's own suffix; a known id takes its venue + tier from TAG_TABLE (a
# hand-kept table, because a venue's real name is not derivable from a slug); anything else is
# derived: the venue is the id minus the mode suffix, and the tier from the DIRT FOOTPRINT AREA —
# an 8-truck arena bowl has ~6-10 k m2 of dirt, a stadium floor 11.5-29 k m2 (see the numbers in
# TAG_TABLE's comment).
TAG_MODE_SUFFIXES = ("freestyle", "racing", "skills")

#: id -> (venue, tier, mode). Footprint rect the tiers were decided on (m2):
#:   arenas   wmt-nashville 6.1 k · wmt-fargo 8.6 k · sunrise ~7-9 k · wmt-albuquerque / tacoma
#:   stadiums allegiant 11.5 k · atlanta-2009 13.9 k · detroit 13.8 k · world-finals-25 14.7 k ·
#:            glendale-wf 21.7 k · atlanta-2025 28.2 k · las-vegas 28.8 k
TAG_TABLE = {
    "allegiant2026":            ("allegiant-2026",   "stadium",      "freestyle"),
    "allegiant-2026-racing":    ("allegiant-2026",   "stadium",      "racing"),
    "world-finals-25-freestyle": ("world-finals-25", "world-finals", "freestyle"),
    "world-finals-25-racing":   ("world-finals-25", "world-finals", "racing"),
    "glendale-wf-custom-skills": ("glendale-wf",     "world-finals", "skills"),
    "glendale-wf-freestyle":    ("glendale-wf",      "world-finals", "freestyle"),
    "glendale-wf-racing":       ("glendale-wf",      "world-finals", "racing"),
    "atlanta-2009-freestyle":   ("atlanta-2009",     "stadium",      "freestyle"),
    "atlanta-2009-racing":      ("atlanta-2009",     "stadium",      "racing"),
    "atlanta-25-freestyle":     ("atlanta-2025",     "stadium",      "freestyle"),
    "atlanta-2025-racing":      ("atlanta-2025",     "stadium",      "racing"),
    "las-vegas-fs-mania":       ("las-vegas",        "stadium",      "freestyle"),
    "mj-detroit-2022-freestyle": ("detroit-2022",    "stadium",      "freestyle"),
    "mj-detroit-2022-racing":   ("detroit-2022",     "stadium",      "racing"),
    # the 2026 small arenas: the Sunrise arena (racing / freestyle / two-wheel-skills layouts) and
    # the four Winter Mayhem Tour city arenas (a freestyle and a racing layout each)
    "sunrise-2026-racing":      ("sunrise-2026",     "arena",        "racing"),
    "sunrise-2026-freestyle":   ("sunrise-2026",     "arena",        "freestyle"),
    "sunrise-2026-skills":      ("sunrise-2026",     "arena",        "skills"),
    "wmt-fargo-2026-freestyle": ("wmt-fargo-2026",   "arena",        "freestyle"),
    "wmt-fargo-2026-racing":    ("wmt-fargo-2026",   "arena",        "racing"),
    "wmt-nashville-2026-freestyle": ("wmt-nashville-2026", "arena",  "freestyle"),
    "wmt-nashville-2026-racing": ("wmt-nashville-2026", "arena",     "racing"),
    "wmt-albuquerque-2026-freestyle": ("wmt-albuquerque-2026", "arena", "freestyle"),
    "wmt-albuquerque-2026-racing": ("wmt-albuquerque-2026", "arena",  "racing"),
    "wmt-tacoma-2026-freestyle": ("wmt-tacoma-2026",  "arena",       "freestyle"),
    "wmt-tacoma-2026-racing":   ("wmt-tacoma-2026",   "arena",        "racing"),
    # Indy 2008 Custom (the RCA Dome arena — dirt footprint 9.2-9.4 k m2, arena) and Houston Fall
    # 2026 (16.98 k m2, stadium); each zip ships a Racing and a Freestyle level.
    "indy-2008-racing":         ("indy-2008",         "arena",        "racing"),
    "indy-2008-freestyle":      ("indy-2008",         "arena",        "freestyle"),
    "houston-26-fall-racing":   ("houston-26-fall",   "stadium",      "racing"),
    "houston-26-fall-freestyle": ("houston-26-fall",  "stadium",      "freestyle"),
    # World Finals 18 / 20 / 24 (each shipped a freestyle, a racing and/or a crush build; the WF24
    # zip holds both layouts, WF18 ships freestyle + freestyle-crush + racing as three archives).
    # Dirt footprint rect: WF24 11.4 k / 10.9 k m2, WF18 15.9 k / 15.9 k / 27.6 k m2 (the racing
    # level is a 271 m two-lane strip), WF20 3.9 k / 5.2 k m2 - an older, smaller floor, but the
    # venue is a World Finals, not an arena bowl, so the tier says so.
    "world-finals-24-freestyle": ("world-finals-24", "world-finals", "freestyle"),
    "world-finals-24-racing":   ("world-finals-24",  "world-finals",  "racing"),
    "world-finals-20-freestyle": ("world-finals-20", "world-finals", "freestyle"),
    "world-finals-20-racing":   ("world-finals-20",  "world-finals",  "racing"),
    "world-finals-18-freestyle": ("world-finals-18", "world-finals", "freestyle"),
    "world-finals-18-freestyle-crush": ("world-finals-18", "world-finals", "freestyle"),
    "world-finals-18-racing":   ("world-finals-18",  "world-finals",  "racing"),
    # 2026-12 custom batch: US Bank Stadium Minneapolis (stadium, 10.1-10.3 k m2), Tubernaut's
    # Birmingham 2027 (arena, 9.1 k m2), Royal Farms Arena 2015 (arena, 1.5 k m2) and Hampton
    # 2010 (arena, 3.0 k m2).
    "us-bank-minneapolis-2026-freestyle": ("us-bank-minneapolis-2026", "stadium", "freestyle"),
    "us-bank-minneapolis-2026-racing": ("us-bank-minneapolis-2026", "stadium", "racing"),
    "birmingham-2027-freestyle": ("birmingham-2027",  "arena",        "freestyle"),
    "birmingham-2027-racing":   ("birmingham-2027",   "arena",         "racing"),
    "royal-farms-arena-2015":   ("royal-farms-arena-2015", "arena",    "freestyle"),
    "hampton-2010":             ("hampton-2010",      "arena",        "freestyle"),
}

#: Dirt footprint rect (m2) at or below which a level the table does not know is an arena bowl.
ARENA_FOOTPRINT_MAX = 10000.0


def row_tags(track_id: str, footprint_area: float | None = None) -> dict:
    """`{venue, tier, mode}` for an index row — the fields the picker groups on."""
    if track_id in TAG_TABLE:
        venue, tier, mode = TAG_TABLE[track_id]
    else:
        mode = next((s for s in TAG_MODE_SUFFIXES if track_id.endswith("-" + s)), None) or "freestyle"
        venue = track_id[: -len(mode) - 1] if track_id.endswith("-" + mode) else track_id
        if footprint_area is None:
            tier = "stadium"
        else:
            tier = "arena" if footprint_area <= ARENA_FOOTPRINT_MAX else "stadium"
        log("  ! %s is not in TAG_TABLE: tagged venue=%s tier=%s mode=%s (add it to make it exact)"
            % (track_id, venue, tier, mode))
    return {"venue": venue, "tier": tier, "mode": mode}


def tag_rows(refresh: bool = True) -> int:
    """Idempotently (re)tag every row in index.json with venue/tier/mode. No re-import."""
    rows = read_index()
    changed = 0
    for row in rows:
        area = None
        if row["id"] not in TAG_TABLE:
            try:
                with open(os.path.join(TRACKS_DIR, row["id"], "meta.json"), "r", encoding="utf-8") as fh:
                    area = json.load(fh).get("footprintArea")
            except Exception:
                area = None
        tags = row_tags(row["id"], area)
        if any(row.get(k) != v for k, v in tags.items()):
            row.update(tags)
            changed += 1
        elif refresh:
            row.update(tags)
    write_index(rows)
    log("tagged %d index rows (%d changed): venue / tier / mode" % (len(rows), changed))
    for row in sorted(rows, key=lambda r_: (r_.get("tier") or "", r_.get("venue") or "", r_["id"])):
        log("  %-13s %-22s %-10s %s" % (row.get("tier"), row.get("venue"), row.get("mode"), row["id"]))
    return len(rows)


# --------------------------------------------------------------------------- one level

def import_level(zip_path: str, level: str, ter_name: str, track_id: str | None,
                 do_props: bool = True, do_decals: bool = True, force: bool = False,
                 name: str | None = None) -> dict:
    t0 = time.time()
    out_id = track_id or kebab(level)
    out_dir = os.path.join(TRACKS_DIR, out_id)
    summary = {"id": out_id, "level": level, "zip": os.path.basename(zip_path), "report": []}
    fp_area = None
    log("\n=== %s  (level %s, id %s)" % (os.path.basename(zip_path), level, out_id))
    with zipfile.ZipFile(zip_path) as zf:
        try:
            terrain = decode_terrain(zf, level, ter_name)
        except Exception as exc:                                    # noqa: BLE001
            log("  ! cannot import: %s" % exc)
            return {"ok": False, "error": str(exc), **summary}
        tb = terrain["size"]
        log("  .ter: version %d, %dx%d samples, squareSize %g m, maxHeight %g m, block at %s"
            % (terrain["version"], tb, tb, terrain["square"], terrain["max_h"], list(terrain["pos"])))
        log("  floor: u16 %d -> %.4f m ; peak %.3f m above it ; modes %s"
            % (terrain["floor_u16"], terrain["floor_m"], terrain["peak_m"],
               terrain["modes"][:2]))
        floor = round(terrain["floor_m"], 7)

        # ---- footprint: where the level puts its ground evidence -------------------
        ev = ground_evidence(zf, level, floor)
        fp = footprint_bounds(ev)
        if fp:
            cluster, kept, total = fp
            fp_src = ("%d of %d ground-evidence points (decal nodes + vehicles + props on the "
                      "floor), densest %g m cluster" % (kept, total, CLUSTER_CELL))
        else:
            cluster = relief_bounds_world(terrain)
            fp_src = "terrain relief bounds (no placements to read)"
        if cluster is None:
            log("  ! no footprint: the heightmap is flat and the level places nothing")
            return {"ok": False, "error": "no footprint", **summary}

        # ---- LEGACY v8 levels: recover the ARENA, not its paint scatter -------------------
        # See the note above legacy_arena_basin(). Two defects measured on World Finals 18/20:
        # the footprint was the densest 8 m cluster of ground evidence (World Finals 20 kept 443
        # of 864 points -> a 68x67 m crop for a 153x75 m field; World Finals 18 racing cropped to
        # a 107x277 m strip 100 m east of its own stadium), and the floor was the modal u16 of
        # the WHOLE map (World Finals 18: the ground outside the stadium, 1.5 m above the arena
        # -> every height 1.5 m too low, "sunk into the ground").
        if terrain.get("legacy"):
            z_at = lambda _x, _y: terrain_height_at(terrain, _x, _y)
            core = ((cluster[0] + cluster[1]) * 0.5, (cluster[2] + cluster[3]) * 0.5)
            basin, basin_note = legacy_arena_basin(terrain, ev, core, z_at)
            if basin is not None:
                cluster = basin
                fp_src = "legacy arena %s" % basin_note
            else:
                linked = evidence_cluster_linked(ev)
                map_span = terrain["size"] * terrain["square"]
                if linked and (linked[0][1] - linked[0][0]) * (linked[0][3] - linked[0][2]) \
                        <= MAX_ARENA_SHARE * map_span * map_span:
                    cluster = linked[0]
                    fp_src = ("%d of %d ground-evidence points, %d-cell gap link (%s)"
                              % (linked[1], linked[2], EVIDENCE_GAP, basin_note))
            log("  legacy arena: %s" % fp_src)
            f16 = arena_floor_u16(terrain, cluster)
            if f16 is not None:
                new_floor = terrain["z_base"] + f16 * terrain["scale"]
                if abs(new_floor - floor) >= 0.5:
                    log("  legacy floor: modal u16 of the map %d (%.4f m) is not the arena - the"
                        " arena's own base plane is u16 %d (%.4f m), heights rescaled"
                        % (terrain["floor_u16"], floor, f16, new_floor))
                    terrain["floor_u16"] = f16
                    terrain["floor_m"] = new_floor
                    floor = round(new_floor, 7)
        x0, x1, y0, y1 = cluster
        fp_area = round((x1 - x0) * (y1 - y0), 1)
        log("  footprint: x %.2f..%.2f  y %.2f..%.2f  (%.1f x %.1f m = %.0f m2) - %s"
            % (x0, x1, y0, y1, x1 - x0, y1 - y0, fp_area, fp_src))

    # ---- placements (parse_level.py) ------------------------------------------------
    props_doc, vehicles_doc, report, bad, prop_groups = parse_level_docs(zip_path, level, floor)
    log("  placements: %d DecalRoad splines, %d spawned vehicles, %d MJTrackPropPack props"
        % (props_doc["decalCount"], vehicles_doc["count"], props_doc["propCount"]))

    # ---- props: every TSStatic that can be a real prop, converted to GLB -------------
    # One record per INSTANCE (parse_level's otherTSStatic list is a summary), so each placement
    # keeps its own position, rotation and scale vector. A candidate has to survive four gates:
    #   in the archive      - a shapeName that resolves to a .dae inside the zip
    #   small enough        - the .dae is under MAX_PROP_BYTES (a 300 MB stadium shell is not a prop)
    #   converts            - Blender turns it into a GLB, and the mesh is a prop-sized thing
    #                         (tris <= MAX_PROP_TRIS, bbox <= PROP_MAX_SIZE m)
    #   on the track        - its base is not parked under the floor, and it stands within
    #                         PROP_REACH metres of the ground-evidence footprint
    # Everything that fails a gate is reported under meta.json["report"]["art"] with its reason.
    art, raw_placements = [], []
    with zipfile.ZipFile(zip_path) as zf:
        idx = member_index(zf)
        sizes = {}
        for g in prop_groups:
            objs, _ = PL.read_group(zf, "levels/%s/main/MissionGroup/" % level, g, [])
            for o in objs:
                if o.get("class") != "TSStatic":
                    continue
                shape = str(o.get("shapeName") or "")
                if PL.PROP_PACK_TAG in shape:
                    continue      # parse_level already lists it as a prop (shared prop-pack GLB)
                member = idx.get(shape.replace("\\", "/").lstrip("/").lower()) \
                    or resolve_in_zip(zf, shape, level, idx)
                if not member:
                    art.append({"shape": shape, "status": "missing from the archive"})
                    continue
                key = shape_key(member)
                size = sizes.setdefault(key, zf.getinfo(member).file_size)
                if size > MAX_PROP_BYTES:
                    art.append({"shape": shape, "status": "skipped: too large to convert",
                                "bytes": size})
                    continue
                pos = PL.to_three(o.get("position") or [0, 0, 0], floor)
                if pos[1] < -1.0:
                    art.append({"shape": shape, "status":
                                "parked %.1f m under the floor (not placed)" % -pos[1]})
                    continue
                out_x = pos[0] < x0 - PROP_REACH or pos[0] > x1 + PROP_REACH
                out_y = -pos[2] < y0 - PROP_REACH or -pos[2] > y1 + PROP_REACH
                if out_x or out_y:
                    art.append({"shape": shape, "status":
                                "%.0f m outside the footprint (level art, not placed)"
                                % max(0.0, x0 - PROP_REACH - pos[0], pos[0] - x1 - PROP_REACH,
                                      y0 - PROP_REACH + pos[2], -pos[2] - y1 - PROP_REACH)})
                    continue
                th = terrain_height_at(terrain, pos[0], -pos[2])
                if th is not None and pos[1] - th > PROP_FLOAT_MAX:
                    art.append({"shape": shape, "status":
                                "floats %.1f m above the terrain (level art, not placed)"
                                % (pos[1] - th)})
                    continue
                raw_placements.append({
                    "key": key, "member": member, "shape": shape, "pos": pos,
                    "rm": o.get("rotationMatrix"), "scale": PL.scale_of(o), "group": g,
                    # the level's own hide marks: `hidden: true` on the TSStatic (Glendale's 143
                    # leftover RampPack ramp pieces) OR a SimGroup the author named for the job
                    # (Las Vegas's `hidden/Blocks` + `hidden/TrenchBox` + `hidden/Dirt`, 391 of
                    # its 463 TSStatics). Every TSStatic in these files has isRenderEnabled:false,
                    # so those two are the only visibility signals there are — see
                    # group_is_hidden(). The arena hides these through
                    # trackPolish.polishPropPlacement({ levelHidden }) — no draw, no collider.
                    "levelHidden": bool(o.get("hidden", False)) or group_is_hidden(g),
                    "hiddenGroup": g if group_is_hidden(g) else None,
                })
    # A level that parks a whole prop set at one spot (36 light stands at exactly the same
    # position, rotation and scale, as Allegiant 2026 Racing does) would draw a pile in the middle
    # of the dirt. Four or more identical placements of the same model are treated as that pile:
    # dropped, reported, not placed.
    stacks = collections.Counter(
        (p_["key"], round(p_["pos"][0], 1), round(p_["pos"][1], 1), round(p_["pos"][2], 1),
         tuple(round(v, 2) for v in (rot_to_three(p_["rm"]) or [])),
         tuple(round(float(v), 2) for v in p_["scale"]))
        for p_ in raw_placements)
    piled = {k for k, n in stacks.items() if n >= 4}
    if piled:
        kept = []
        for p_ in raw_placements:
            sig = (p_["key"], round(p_["pos"][0], 1), round(p_["pos"][1], 1), round(p_["pos"][2], 1),
                   tuple(round(v, 2) for v in (rot_to_three(p_["rm"]) or [])),
                   tuple(round(float(v), 2) for v in p_["scale"]))
            if sig in piled:
                art.append({"shape": p_["shape"], "status":
                            "stacked: %d identical placements at one spot (level leftovers)"
                            % stacks[sig]})
                continue
            kept.append(p_)
        log("  props: %d identical pile placement(s) dropped (level leftovers)"
            % (len(raw_placements) - len(kept)))
        raw_placements = kept
    log("  props: %d TSStatic instance(s) in %d candidate model(s) after the size/position gates"
        % (len(raw_placements), len({p_["key"] for p_ in raw_placements})))
    n_level_hidden = sum(1 for p_ in raw_placements if p_.get("levelHidden"))
    if n_level_hidden:
        by_grp = collections.Counter(p_.get("hiddenGroup") for p_ in raw_placements
                                     if p_.get("hiddenGroup"))
        log("  props: %d of them are marked hidden in the level (not drawn, no collider: the level's"
            " own art supersedes them) — `levelHidden`, honoured by trackPolish.polishPropPlacement"
            % n_level_hidden)
        if by_grp:
            log("         %d by a hide SimGroup: %s"
                % (sum(by_grp.values()),
                   ", ".join("%s x%d" % (k, v) for k, v in by_grp.most_common())))

    glb_urls, glb_report = {}, []
    if do_props and raw_placements:
        staging = os.path.join(CACHE_DIR, out_id)
        os.makedirs(staging, exist_ok=True)
        glb_dir = os.path.join(out_dir, "props")
        os.makedirs(glb_dir, exist_ok=True)
        jobs = []
        with zipfile.ZipFile(zip_path) as zf:
            for key in sorted({p_["key"] for p_ in raw_placements}):
                member = sorted({p_["member"] for p_ in raw_placements if p_["key"] == key})[0]
                dae = os.path.join(staging, os.path.basename(member))
                if not os.path.exists(dae):
                    with open(dae, "wb") as fh:
                        fh.write(zf.read(member))
                jobs.append({"key": key, "dae": dae, "max_tris": MAX_PROP_TRIS,
                             "out": os.path.join(glb_dir, key + ".glb")})
        sidecar = os.path.join(staging, "glb_report.json")
        prev = {}
        if os.path.exists(sidecar):
            try:
                prev = {x["key"]: x for x in json.load(open(sidecar, "r", encoding="utf-8"))}
            except Exception:                                       # noqa: BLE001
                prev = {}
        for j in jobs:
            if os.path.exists(j["out"]) and not force:
                j["out_exists"] = True
        run = run_blender([j for j in jobs if not j.get("out_exists")])
        # THE LEVEL'S OWN COLOUR MAPS: the .dae has no images, its sibling main.materials.json
        # names one per material. Post-pass on the GLB Blender just wrote (see the note above
        # apply_level_textures): baseColorTexture + sampler, banner sheets cropped to the tile
        # each quad samples. A level whose shapes have no material file is left untouched.
        tex_notes = []
        shape_of_key = {p_["key"]: p_["shape"] for p_ in raw_placements}
        with zipfile.ZipFile(zip_path) as zt:
            tidx = member_index(zt)
            for j in jobs:
                if not os.path.exists(j["out"]):
                    continue
                matdefs = level_materials(zt, tidx, shape_of_key.get(j["key"], ""))
                if not matdefs:
                    continue
                try:
                    t = apply_level_textures(j["out"], matdefs, zt)
                except Exception as exc:                            # noqa: BLE001
                    art.append({"shape": j["key"],
                                "status": "prop texture pass failed: %s" % exc})
                    continue
                if t["wired"]:
                    tex_notes.append((j["key"], t["wired"], t["bytes"]))
        if tex_notes:
            log("  props: %d model(s) took the level's own colour maps (main.materials.json beside "
                "the shape):" % len(tex_notes))
            for key, wired, nbytes in sorted(tex_notes):
                log("         %-22s %-52s %6.0f KB" % (key, ", ".join(wired)[:52], nbytes / 1024.0))
        seen = {}
        for j in jobs:
            if j.get("out_exists"):
                rec = dict(prev.get(j["key"], {"key": j["key"]}))
                rec.update({"key": j["key"], "ok": True, "bytes": os.path.getsize(j["out"]),
                            "cached": True})
                seen[j["key"]] = rec
        for rec in run:
            seen[rec["key"]] = rec
        with open(sidecar, "w", encoding="utf-8") as fh:
            json.dump(list(seen.values()), fh, indent=1)
        for key, rec in sorted(seen.items()):
            glb_report.append(rec)
            if not rec.get("ok"):
                art.append({"shape": key, "status": "conversion failed: %s" % rec.get("error")})
                continue
            big = rec.get("sizeM") and max(rec["sizeM"]) > PROP_MAX_SIZE
            heavy = (rec.get("tris") or 0) > MAX_PROP_TRIS
            if big or heavy:
                art.append({"shape": key, "status":
                            "level art (%s tris, %s m) - converted, not placed"
                            % (rec.get("tris"), rec.get("sizeM"))})
                continue
            glb_urls[key] = "./assets/tracks/%s/props/%s.glb" % (out_id, key)
        # a model that converted but was then rejected as level art must not be left in the track
        keep_files = {os.path.basename(u) for u in glb_urls.values()}
        for fn in os.listdir(glb_dir):
            if fn.endswith(".glb") and fn not in keep_files:
                os.remove(os.path.join(glb_dir, fn))
    elif do_props:
        log("  no level-specific props to convert")

    # --no-props must still PLACE the props: their GLBs are already on disk from an earlier
    # conversion, so adopt them instead of dropping every placement out of props.json. Without
    # this a `--no-props` re-import silently emptied World Finals 18's prop list (the arena lost
    # its own art) even though the meshes were sitting right there in the track folder.
    if not do_props and raw_placements:
        glb_dir0 = os.path.join(out_dir, "props")
        adopted = []
        for key in sorted({p_["key"] for p_ in raw_placements}):
            fn = key + ".glb"
            path0 = os.path.join(glb_dir0, fn)
            if not os.path.exists(path0):
                continue
            glb_urls[key] = "./assets/tracks/%s/props/%s" % (out_id, fn)
            adopted.append({
                "key": key, "ok": True, "bytes": os.path.getsize(path0), "adopted": True,
                "dae": sorted({p_["member"] for p_ in raw_placements if p_["key"] == key})[0],
            })
        if adopted:
            glb_report = list(glb_report) + adopted
            log("  props: %d model(s) adopted from the GLBs a previous conversion left in"
                " props/ (--no-props)" % len(adopted))

    # ---- the grid covers the footprint AND every prop that will be placed in it -------
    placed = [p_ for p_ in raw_placements if p_["key"] in glb_urls]
    if placed:
        pxs = [p_["pos"][0] for p_ in placed]
        pys = [-p_["pos"][2] for p_ in placed]
        bounds = (min(x0, min(pxs)), max(x1, max(pxs)), min(y0, min(pys)), max(y1, max(pys)))
        if bounds != (x0, x1, y0, y1):
            log("  footprint grown to cover %d placed prop(s): x %.2f..%.2f  y %.2f..%.2f"
                % (len(placed), bounds[0], bounds[1], bounds[2], bounds[3]))
    else:
        bounds = (x0, x1, y0, y1)

    cell = choose_cell(bounds, terrain["square"])
    doc = crop_terrain(terrain, bounds, cell)
    doc["note"] = "%s terrain from BeamNG level %s" % (pretty(level), level)
    doc["frame"] = PT.FRAME
    doc["axes"] = ("Frame: %s. heights[row*cols+col] = metres above the stadium floor at "
                   "three.js (x, z) = (originX + col*cellX, originZ + row*cellZ); three.js y = "
                   "floorWorldY + height. BeamNG y = -three.js z." % PT.FRAME)
    doc["bounds"] = {"minX": doc["originX"], "maxX": r(doc["originX"] + (doc["cols"] - 1) * cell),
                     "minZ": doc["originZ"], "maxZ": r(doc["originZ"] + (doc["rows"] - 1) * cell)}
    doc["source"] = {
        "level": level, "file": "/" + ter_name, "terrainVersion": terrain["version"],
        "terrainSize": terrain["size"], "squareSize": terrain["square"],
        "maxHeight": terrain["max_h"], "blockPosition": list(terrain["pos"]),
        "metresPerU16Count": round(terrain["scale"], 7),
        "floorU16": terrain["floor_u16"], "floorMetres": round(terrain["floor_m"], 4),
        "cropSamples": doc["cropSamples"],
        "fieldBoundsBeamNG": {"x": [round(x0, 3), round(x1, 3)],
                              "y": [round(y0, 3), round(y1, 3)]},
        "materials": terrain["materials"],
        "footprint": fp_src,
        "vertexBudget": VERT_BUDGET,
    }
    log("  grid: %d x %d at %g m cells -> %d vertices, %d triangles (crop samples %s%s)"
        % (doc["cols"], doc["rows"], cell, doc["cols"] * doc["rows"],
           (doc["cols"] - 1) * (doc["rows"] - 1) * 2, doc["cropSamples"],
           ", clamped to the block" if doc["clamped"] else ""))
    log("  terrain height: min %.3f m, max %.3f m above the floor (relief %.3f m)"
        % (doc["minHeight"], doc["maxHeight"], doc["maxHeight"] - doc["minHeight"]))
    log("  three.js bounds: x %.2f..%.2f  z %.2f..%.2f"
        % (doc["bounds"]["minX"], doc["bounds"]["maxX"], doc["bounds"]["minZ"], doc["bounds"]["maxZ"]))
    spawn = pick_spawn(doc)
    log("  spawn: x %.2f z %.2f y %.3f (flattest node near the middle)"
        % (spawn["x"], spawn["z"], spawn["y"]))

    # ---- props.json entries -----------------------------------------------------------
    # Two sources, both kept: the level's own prop-pack placements (parse_level's `props`, which
    # keep their shared ./assets/models/track/<model>.glb and are what Allegiant's MiniFlip / Pipe
    # / TrenchBox are) and the level-specific TSStatics converted above.
    #
    # How far each converted model's GLB sits from the pivot its .dae was authored around (see
    # tools/prop_origins.py). Measured per model from the two files: the shipped GLB's bounds
    # against the .dae's own world bounds. Zero for a GLB from the fixed exporter.
    origin_shifts = {}
    with zipfile.ZipFile(zip_path) as zf:
        for key, url in glb_urls.items():
            rec = next((x for x in glb_report if x["key"] == key), None)
            member = (rec or {}).get("dae") or None
            if not member:
                continue
            try:
                db = PO.dae_visual_bounds(zf.read(member))
            except Exception:
                db = None
            if db is None:
                continue
            glb_path = os.path.join(out_dir, "props", os.path.basename(url))
            if not os.path.exists(glb_path):
                continue
            sh = PO.model_origin_shift(glb_path, db)
            if sh and max(abs(v) for v in sh) > 1e-4:
                origin_shifts[key] = sh
    if origin_shifts:
        log("  props: %d model(s) carry the old exporter's re-centred origin and are compensated "
            "(pos -= R*S*shift): %s"
            % (len(origin_shifts),
               ", ".join("%s %+.2f/%+.2f/%+.2f m" % (k, v[0], v[1], v[2])
                         for k, v in sorted(origin_shifts.items(),
                                            key=lambda kv: -max(abs(x) for x in kv[1])))))
    props = []
    for e in props_doc.get("props", []):
        e = dict(e)
        e.setdefault("collide", True)
        props.append(e)
    for p_ in placed:
        rec = next((x for x in glb_report if x["key"] == p_["key"]), None)
        rot3 = rot_to_three(p_["rm"])
        s = p_["scale"]
        uniform = abs(s[0] - s[1]) < 1e-6 and abs(s[1] - s[2]) < 1e-6
        e = {
            "id": p_["key"], "kind": p_["key"], "model": p_["key"],
            "pos": [r(v) for v in p_["pos"]],
            "yawDeg": None if rot3 is None else r(yaw_of_rot3(rot3), 2),
            "rot3": rot3, "scale": r(s[0]),
            "shape": p_["member"], "group": p_["group"],
            "url": glb_urls[p_["key"]], "collide": True,
        }
        if not uniform:
            e["scaleRaw"] = [r(v) for v in s]              # BeamNG order (x, y, z)
            e["scaleVec"] = [r(s[0]), r(s[2]), r(s[1])]    # three order (x, y, z)
        # THE PROP'S PIVOT. `pos` above is the level's TSStatic position, i.e. the pivot the .dae
        # was authored around — not the centre of its bounding box. The GLBs exported before
        # tools/prop_origins.py re-centred them, so the mesh sits `shift` away from that pivot;
        # `fixed_pos()` takes it back out of the placement origin (pos - R*S*shift) so the prop
        # is drawn and collided exactly where the level put it. A GLB from the fixed exporter
        # measures shift = 0 and nothing moves. See prop_origins.py for the measured table.
        shift = origin_shifts.get(p_["key"])
        if shift and max(abs(v) for v in shift) > 1e-4:
            e["pos"] = [r(v) for v in PO.fixed_pos(
                p_["pos"], rot3, s[0], e.get("scaleVec"), shift)]
            e["originFix"] = [r(v) for v in shift]
        if p_.get("levelHidden"):
            e["levelHidden"] = True                        # the level itself hides this placement
        if p_.get("hiddenGroup"):
            e["hiddenGroup"] = p_["hiddenGroup"]           # ... because it sits in a hide SimGroup
        if rec:
            e["tris"] = rec.get("tris")
            e["sizeM"] = rec.get("sizeM")
        props.append(e)

    # ---- write the track folder -------------------------------------------------------
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "terrain.json"), "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"))

    props_doc["props"] = props
    props_doc["propCount"] = len(props)
    props_doc["source"] = {"zip": os.path.basename(zip_path), "level": level,
                           "groupPrefix": "levels/%s/main/MissionGroup/" % level}
    props_doc["generatedBy"] = "tools/import_track.py (placements from tools/parse_level.py)"
    props_doc["convertedGlb"] = [x for x in glb_report if x.get("ok")]
    props_doc["propsNote"] = (
        "converted props carry a `url` (this track's props/ folder) and a `rot3` 3x3 rotation in "
        "the three.js frame plus a `scaleVec` when the level scales them non-uniformly; `collide` "
        "says whether the arena should build static colliders from the mesh; `levelHidden` means "
        "the level itself does NOT draw that placement — either the TSStatic carries hidden:true "
        "or it sits in a SimGroup the author named for the job (`hidden`, `hidden/Blocks`, ...), "
        "and `hiddenGroup` records that path; it is not part of the level's art (the level's "
        "sculpted dirt supersedes it), so it is neither drawn nor collided")
    with open(os.path.join(out_dir, "props.json"), "w", encoding="utf-8") as fh:
        json.dump(props_doc, fh, indent=1)
        fh.write("\n")
    with open(os.path.join(out_dir, "vehicles.json"), "w", encoding="utf-8") as fh:
        json.dump(vehicles_doc, fh, indent=1)
        fh.write("\n")

    # ---- decals ------------------------------------------------------------------------
    decal_res = {"ok": False, "error": "skipped"}
    if do_decals:
        decal_res = convert_decals_for(zip_path, level, os.path.join(out_dir, "props.json"), out_dir)
        if decal_res.get("ok"):
            log("  decals: %s DecalRoad splines -> %s tiles in %s atlases"
                % (decal_res.get("roads"), decal_res.get("tiles"), len(decal_res.get("images", []))))
        else:
            log("  ! decals skipped: %s" % decal_res.get("error"))

    # ---- meta ---------------------------------------------------------------------------
    props_ok = [x for x in glb_report if x.get("ok")]
    props_bad = [x for x in glb_report if x.get("ok") is False]
    if not do_props:
        art.append({"shape": "*", "status": "props skipped: --no-props"})
    meta = {
        "id": out_id,
        "name": name or pretty(level),
        "sourceZip": os.path.basename(zip_path),
        "sourceLevel": level,
        "importedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "floorElevation": floor,
        "cell": cell,
        "cols": doc["cols"], "rows": doc["rows"],
        "bounds": doc["bounds"],
        "spawn": spawn,
        "relief": {"min": doc["minHeight"], "max": doc["maxHeight"]},
        "terrainBlock": terrain["terrainBlockMember"],
        "squareSize": terrain["square"], "maxHeight": terrain["max_h"],
        # the stadium the game generates around this track (src/stadium.ts): fit + terrain edge
        "stadium": stadium_block(doc),
        "grid": {"cell": cell, "vertexBudget": VERT_BUDGET,
                 "cropSamples": doc["cropSamples"], "clamped": doc["clamped"]},
        # the dirt footprint rectangle's area: what the picker tier tag is decided from
        # (an 8-truck arena bowl is 6-10 k m2, a stadium floor 11.5-29 k m2)
        "footprintArea": fp_area,
        "counts": {"props": len(props), "propModels": len(glb_urls),
                   "vehicles": vehicles_doc["count"], "decals": decal_res.get("roads") or 0,
                   "decalTiles": decal_res.get("tiles") or 0},
        "report": {
            "footprint": fp_src,
            "propsConverted": [{"model": x["key"], "tris": x.get("tris"),
                                "sizeM": x.get("sizeM"), "bytes": x.get("bytes")}
                               for x in props_ok],
            "propsFailed": [{"model": x["key"], "error": x.get("error")} for x in props_bad],
            "art": art,
            "decals": {"ok": decal_res.get("ok"), "error": decal_res.get("error")},
        },
    }
    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=1)
        fh.write("\n")

    # ---- racing layout (only for a level that carries DragTriggersL/R gates) -------------
    # Written after the terrain, because the layout is planned OVER the imported heightmap; a
    # freestyle level has no DragTriggers group and simply gets no racing.json.
    racing_doc = None
    keep_authored = racing_lanes_are_authored(out_dir)
    if keep_authored:
        log("  racing.json is hand-authored (method 'authored') - lanes kept as they are "
            "(tools/build_race_lanes.py owns them)")
        racing_doc = json.load(open(os.path.join(out_dir, "racing.json"),
                                    "r", encoding="utf-8"))
    else:
        with zipfile.ZipFile(zip_path) as zf:
            racing_doc = racing_layout(zf, level, doc, out_id)
        if racing_doc:
            write_racing(out_dir, racing_doc, doc)
            log("  racing: %d lanes, lap %.1f m, %d waypoints per lane -> racing.json"
                % (len(racing_doc["lanes"]), racing_doc["lapLength"],
                   len(racing_doc["lanes"][0]["waypoints"])))

    entry = {
        "id": out_id, "name": meta["name"], "date": meta["importedAt"][:10],
        "bounds": doc["bounds"], "source": os.path.basename(zip_path),
        # extra key so --auto knows WHICH level of the zip this row is (ids can be hand-picked,
        # e.g. the adopted Allegiant track is `allegiant2026`, not `allegiant-2026-freestyle`)
        "level": level,
    }
    if racing_doc:
        entry["racing"] = True
        entry["racingLanes"] = len(racing_doc["lanes"])
        entry["lapLength"] = racing_doc["lapLength"]
        entry["laps"] = racing_doc["laps"]
    # the picker groups rows on venue / tier / mode (see TAG_TABLE above)
    entry.update(row_tags(out_id, fp_area))
    merge_index(entry)

    # ---- summary -------------------------------------------------------------------------
    log("  props: %d placements of %d converted models in %.1f s"
        % (len(props), len(glb_urls), time.time() - t0))
    for x in props_ok:
        log("    glb %-28s tris %6s  size %s m  %6.1f kB%s"
            % (x["key"], x.get("tris"), x.get("sizeM"), (x.get("bytes") or 0) / 1024.0,
               " (cached)" if x.get("cached") else ""))
    for x in props_bad:
        log("    ! %-28s %s" % (x["key"], x.get("error")))
    if art:
        by_status = collections.Counter(a["status"] for a in art)
        log("  not converted: " + ", ".join("%s x%d" % (k, v) for k, v in by_status.items()))
        for a in art[:12]:
            log("    - %-56s %s" % (os.path.basename(a["shape"]) or a["shape"], a["status"]))
        if len(art) > 12:
            log("    ... %d more (see meta.json report.art)" % (len(art) - 12))
    log("  vehicles: %d (%s)" % (vehicles_doc["count"],
                                 ", ".join("%s x%d" % (k, v or 0) for k, v in
                                           sorted(vehicles_doc.get("byModel", {}).items()))
                                 or "none in this level"))
    racing_size = (os.path.getsize(os.path.join(out_dir, "racing.json")) / 1024.0
                   if racing_doc else 0.0)
    log("  wrote %s  (%.1f kB terrain, %.1f kB props, %.1f kB vehicles%s)"
        % (out_dir, os.path.getsize(os.path.join(out_dir, "terrain.json")) / 1024.0,
           os.path.getsize(os.path.join(out_dir, "props.json")) / 1024.0,
           os.path.getsize(os.path.join(out_dir, "vehicles.json")) / 1024.0,
           ", %.1f kB racing" % racing_size if racing_doc else ""))
    return {"ok": True, "meta": meta, **summary}


# --------------------------------------------------------------------------- legacy adopt

def adopt_legacy(force: bool = False) -> dict:
    """Move the already-baked Allegiant track into public/assets/tracks/allegiant2026/.

    The baked terrain/props/vehicles/decals in public/assets/track were verified against the
    level, so they are copied as-is (not re-derived); only the atlas urls are repointed and the
    meta.json the picker needs is written."""
    out_id = "allegiant2026"
    out_dir = os.path.join(TRACKS_DIR, out_id)
    src_json = {n: os.path.join(LEGACY_DIR, n + ".json")
                for n in ("terrain", "props", "vehicles", "decals")}
    for n, p in src_json.items():
        if not os.path.exists(p):
            raise SystemExit("adopt-legacy: missing %s" % p)
    os.makedirs(os.path.join(out_dir, "tex"), exist_ok=True)
    for n, p in src_json.items():
        shutil.copy2(p, os.path.join(out_dir, n + ".json"))
    for fn in sorted(os.listdir(LEGACY_TEX)):
        if fn.lower().endswith(".png"):
            shutil.copy2(os.path.join(LEGACY_TEX, fn), os.path.join(out_dir, "tex", fn))
    dec_path = os.path.join(out_dir, "decals.json")
    doc = json.load(open(dec_path, "r", encoding="utf-8"))
    for im in doc.get("atlas", {}).get("images", []):
        im["url"] = "./assets/tracks/%s/tex/%s" % (out_id, os.path.basename(im["url"]))
    with open(dec_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"))
    terr = json.load(open(os.path.join(out_dir, "terrain.json"), "r", encoding="utf-8"))
    props = json.load(open(os.path.join(out_dir, "props.json"), "r", encoding="utf-8"))
    veh = json.load(open(os.path.join(out_dir, "vehicles.json"), "r", encoding="utf-8"))
    # NOT pick_spawn(): the arena has always started the truck on the flat top of the central
    # platform at (0, -12), which was verified flat across the whole 3.05 m wheelbase. The
    # picker/loader reads this value, so shipping the verified one keeps the Allegiant spawn
    # exactly where it was.
    spawn = {"x": 0.0, "y": 0.0, "z": -12.0}
    meta = {
        "id": out_id,
        "name": "Allegiant 2026 Freestyle",
        "sourceZip": "Allegiant2026Fall.zip",
        "sourceLevel": "Allegiant2026Freestyle",
        "importedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "floorElevation": terr.get("floorWorldY", 40.0),
        "cell": terr["cellX"], "cols": terr["cols"], "rows": terr["rows"],
        "bounds": {"minX": terr["originX"], "maxX": terr["originX"] + (terr["cols"] - 1) * terr["cellX"],
                   "minZ": terr["originZ"], "maxZ": terr["originZ"] + (terr["rows"] - 1) * terr["cellZ"]},
        "spawn": spawn,
        "relief": {"min": terr.get("minHeight"), "max": terr.get("maxHeight")},
        "counts": {"props": props.get("propCount", 0), "vehicles": veh.get("count", 0),
                   "decals": doc.get("roadCount", 0), "decalTiles": len(doc.get("tiles", []))},
        "spawnNote": "verified arena spawn (flat top of the central platform)",
        "adoptedFrom": "public/assets/track (baked by parse_ter.py / parse_level.py / convert_decals.py)",
        # the fit is written for every track so the practice is uniform; the arena keeps its own
        # hand-fitted Allegiant bowl (buildAllegiantStadium) and ignores this block for `allegiant2026`
        "stadium": stadium_block(terr),
        "report": {"note": "copied as baked; props keep the shared ./assets/models/track/*.glb path"},
    }
    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=1)
        fh.write("\n")
    merge_index({**row_tags(out_id), "id": out_id, "name": meta["name"], "date": meta["importedAt"][:10],
                 "bounds": meta["bounds"], "source": meta["sourceZip"],
                 "level": meta["sourceLevel"]})
    log("adopted the baked Allegiant track -> %s (spawn x %.2f z %.2f)" % (out_dir, spawn["x"], spawn["z"]))
    return meta


# --------------------------------------------------------------------------- driver

def zip_is_level(zf: zipfile.ZipFile) -> bool:
    try:
        names = zf.namelist()
    except Exception:
        return False
    return any(TER_RE.match(n) for n in names)


def import_zip(zip_path: str, levels: list | None = None, track_id: str | None = None,
               do_props: bool = True, do_decals: bool = True, force: bool = False,
               name: str | None = None) -> list:
    out = []
    with zipfile.ZipFile(zip_path) as zf:
        found = find_levels(zf)
    if not found:
        log("  %s: no BeamNG level (levels/<Level>/<Level>.ter + main/MissionGroup)" % zip_path)
        return out
    picking = [l for l, _ in found if not levels or l in levels]
    # `multi` is about THIS import, not the zip: an explicit `--track-id Y` on a zip that ships
    # two levels, imported one at a time with `--levels X --track-id Y`, must land on `Y` — the
    # per-level suffix is only for a call that really imports several levels at once (and would
    # otherwise write two levels into one directory).
    multi = len(picking) > 1
    if name and len(picking) != 1:
        raise SystemExit("--name names ONE track, but this import covers %d levels (%s) - the "
                         "display name of each comes from its level name"
                         % (len(picking), ", ".join(picking) or "none"))
    named = layout_initials([l for l, _ in found])

    def id_of(lvl):
        tid = track_id
        if tid and multi:
            tid = "%s-%s" % (track_id, kebab(lvl))
        return tid or (named.get(lvl, (None, None))[0] or kebab(lvl))

    # Two levels of one zip that resolve to ONE id would mean the second import overwrites the
    # first - that is exactly what happened to MJ_Detroit_2022F/R before the layout letter was
    # kept (both kebabed to `detroit-2022`, one track left on disk, nothing said). Refuse instead.
    clash = {}
    for lvl, _ter in found:
        if levels and lvl not in levels:
            continue
        clash.setdefault(id_of(lvl), []).append(lvl)
    clash = {k: v for k, v in clash.items() if len(v) > 1}
    if clash:
        raise SystemExit(
            "import_track: %s has %d levels that resolve to the SAME track id: %s - the second "
            "import would silently overwrite the first. Import them one at a time with --levels "
            "and an explicit --track-id."
            % (os.path.basename(zip_path), len(clash),
               "; ".join("%s <- %s" % (k, ", ".join(v)) for k, v in sorted(clash.items()))))
    for lvl, ter in found:
        if levels and lvl not in levels:
            continue
        out.append(import_level(zip_path, lvl, ter, id_of(lvl), do_props, do_decals, force,
                                name or named.get(lvl, (None, None))[1]))
    return out


def imported_levels() -> set:
    """{(zip basename, level)} for every track folder already on disk, read from its meta.json.

    This is the honest key: a track id can be hand-picked (`--track-id`, or the adopted
    `allegiant2026` which is Allegiant2026Freestyle), so the level name in the meta is what says
    which level of which zip is already in the game."""
    out = set()
    if not os.path.isdir(TRACKS_DIR):
        return out
    for name in os.listdir(TRACKS_DIR):
        meta_path = os.path.join(TRACKS_DIR, name, "meta.json")
        if not os.path.isfile(meta_path):
            continue
        try:
            meta = json.load(open(meta_path, "r", encoding="utf-8"))
        except Exception:                                           # noqa: BLE001
            continue
        if meta.get("sourceZip") and meta.get("sourceLevel"):
            out.add((meta["sourceZip"], meta["sourceLevel"]))
    return out


def auto_import(do_props: bool = True, do_decals: bool = True, force: bool = False) -> list:
    have_levels = imported_levels()
    have = {(r_.get("source"), r_.get("id")) for r_ in read_index()}
    log("scanning %s for BeamNG level zips ..." % DOWNLOADS)
    results = []
    zips = sorted(f for f in os.listdir(DOWNLOADS) if f.lower().endswith(".zip"))
    skipped = 0
    for fn in zips:
        path = os.path.join(DOWNLOADS, fn)
        try:
            with zipfile.ZipFile(path) as zf:
                if not zip_is_level(zf):
                    skipped += 1
                    continue
                found = find_levels(zf)
        except Exception as exc:                                    # noqa: BLE001
            log("  skip %s (%s)" % (fn, exc))
            continue
        if not found:
            skipped += 1
            continue
        pending = [(l, t) for l, t in found
                   if (fn, l) not in have_levels
                   and (fn, (layout_initials([x for x, _ in found]).get(l, (None, None))[0]
                             or kebab(l))) not in have]
        if not pending and not force:
            log("  %-40s already imported (%d level%s)"
                % (fn, len(found), "" if len(found) == 1 else "s"))
            continue
        log("  %-40s %d level%s to import: %s"
            % (fn, len(pending), "" if len(pending) == 1 else "s",
               ", ".join(l for l, _ in pending)))
        results.extend(import_zip(path, [l for l, _ in pending], None, do_props, do_decals, force))
    log("\n%d level zips in %s, %d imported now, %d not level archives"
        % (len(zips), DOWNLOADS, len(results), skipped))
    return results


def print_index() -> None:
    rows = read_index()
    if not rows:
        log("no tracks imported yet (run: python tools/import_track.py --auto)")
        return
    log("%-28s %-30s %-10s %s" % ("id", "name", "date", "bounds (x, z)"))
    for r_ in rows:
        b = r_.get("bounds") or {}
        log("%-28s %-30s %-10s x %.0f..%.0f  z %.0f..%.0f  <- %s"
            % (r_["id"], r_.get("name", ""), r_.get("date", ""),
               b.get("minX", 0), b.get("maxX", 0), b.get("minZ", 0), b.get("maxZ", 0),
               r_.get("source", "")))


def refresh_prop_textures(track_id: str | None = None) -> int:
    """Re-run the level-materials -> prop-texture pass on tracks already on disk.

    The same code path a fresh import takes (`apply_level_textures`), driven from props.json's
    own `model` -> `shape` pairs and the track's source zip, so `python tools/import_track.py
    --retexture` is the re-runnable repair for a track whose prop GLBs were converted before the
    pass existed. Idempotent: a GLB that already carries its baseColor map is left alone.
    """
    rows = read_index()
    ids = [track_id] if track_id else [r_["id"] for r_ in rows]
    for tid in ids:
        out_dir = os.path.join(TRACKS_DIR, tid)
        pp = os.path.join(out_dir, "props.json")
        if not os.path.exists(pp):
            log("  %s: no props.json - skipped" % tid)
            continue
        props = json.load(open(pp, "r", encoding="utf-8"))
        meta = {}
        mp = os.path.join(out_dir, "meta.json")
        if os.path.exists(mp):
            meta = json.load(open(mp, "r", encoding="utf-8"))
        shapes = {}
        for e in props.get("props", []):
            model = str(e.get("model") or "")
            shape = str(e.get("shape") or "")
            if model and shape and model not in shapes:
                shapes[model] = shape
        if not shapes:
            log("  %s: no converted props with a source shape - skipped" % tid)
            continue
        zip_name = meta.get("sourceZip") or (props.get("source") or {}).get("zip")
        zpath = os.path.join(DOWNLOADS, str(zip_name)) if zip_name else None
        if not zpath or not os.path.exists(zpath):
            log("  %s: source zip not found (%s) - skipped" % (tid, zip_name))
            continue
        rep = texture_track_props(tid, out_dir, zpath, shapes)
        wired = [r_ for r_ in rep if r_.get("wired")]
        log("  %s: %d of %d prop model(s) carry the level's own colour map"
            % (tid, len(wired), len(rep)))
        for r_ in rep:
            if r_.get("wired"):
                log("      %-22s %-64s %7.0f KB"
                    % (r_["model"], ", ".join(r_["wired"])[:64], (r_.get("bytes") or 0) / 1024.0))
            elif r_.get("skipped"):
                log("      %-22s (left untextured: %s)"
                    % (r_["model"], ", ".join(r_["skipped"])))
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="Import BeamNG level zips into public/assets/tracks/<id>/.")
    ap.add_argument("zip", nargs="?", help="level .zip to import")
    ap.add_argument("--auto", action="store_true",
                    help="import every level zip in %s that is not imported yet" % DOWNLOADS)
    ap.add_argument("--list", action="store_true", help="print the track index")
    ap.add_argument("--retexture", nargs="?", const="", default=None, metavar="TRACK_ID",
                    help="re-apply the level's own main.materials.json colour maps to the prop "
                         "GLBs of one track (or all of them) already on disk")
    ap.add_argument("--adopt-legacy", action="store_true",
                    help="copy the baked Allegiant track into tracks/allegiant2026")
    ap.add_argument("--stadium", action="store_true",
                    help="recompute meta.json[\"stadium\"] for every track already on disk")
    ap.add_argument("--tag-rows", action="store_true",
                    help="(re)write the picker's venue / tier / mode fields on every index row "
                         "(idempotent, no re-import — TAG_TABLE owns the ids it knows)")
    ap.add_argument("--racing", action="store_true",
                    help="(re)derive racing.json for every racing track already on disk "
                         "(terrain + the level's DragTriggers only; --force rebuilds existing)")
    ap.add_argument("--levels", default=None, help="comma separated level names to import")
    ap.add_argument("--track-id", default=None, help="override the generated track id")
    ap.add_argument("--name", default=None,
                    help="display name for a single-track import (default: the level name as "
                         "written, e.g. ATL25FS -> 'ATL 25')")
    ap.add_argument("--no-props", action="store_true", help="skip prop .dae -> .glb conversion")
    ap.add_argument("--no-decals", action="store_true", help="skip the decal atlas")
    ap.add_argument("--force", action="store_true", help="re-import even if already in the index")
    ap.add_argument("--force-racing", action="store_true",
                    help="replace a hand-authored racing.json with a derived one "
                         "(tools/build_race_lanes.py owns the authored lanes)")
    ap.add_argument("--engine", choices=("auto", "numpy", "pure"), default="auto")
    a = ap.parse_args(argv)

    if a.engine != "auto":
        # parse_ter picks its backend from numpy's presence; force it when asked
        global ENGINE
        if a.engine == "pure":
            PT._np = None
            ENGINE = "pure"
        else:
            ENGINE = "numpy"

    if a.list:
        print_index()
        return 0
    if a.retexture is not None:
        return refresh_prop_textures(a.retexture or None)
    if a.adopt_legacy:
        adopt_legacy(a.force)
        print_index()
        return 0
    if a.stadium:
        refresh_stadium()
        return 0
    if a.tag_rows:
        tag_rows()
        print_index()
        return 0
    if a.racing:
        refresh_racing(a.force, a.force_racing)
        print_index()
        return 0
    if a.auto:
        res = auto_import(not a.no_props, not a.no_decals, a.force)
        print_index()
        bad = [r_ for r_ in res if not r_.get("ok")]
        return 1 if bad else 0
    if not a.zip:
        ap.print_help()
        return 2
    if not os.path.exists(a.zip):
        raise SystemExit("zip not found: %s" % a.zip)
    levels = [s.strip() for s in a.levels.split(",")] if a.levels else None
    res = import_zip(a.zip, levels, a.track_id, not a.no_props, not a.no_decals, a.force, a.name)
    print_index()
    return 1 if any(not r_.get("ok") for r_ in res) else 0


if __name__ == "__main__":
    argv = sys.argv
    if "--blender-convert" in argv:
        blender_convert_jobs(argv[argv.index("--blender-convert") + 1])
        sys.exit(0)
    sys.exit(main())
