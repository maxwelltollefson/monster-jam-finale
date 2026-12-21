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
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import parse_ter as PT          # noqa: E402  (the verified .ter decode + crop maths)
import parse_level as PL        # noqa: E402  (the verified placement parse)

ENGINE = "numpy"                # --engine pure flips this (parse_ter's no-numpy path)

TRACKS_DIR = os.path.join(PROJECT, "public", "assets", "tracks")
LEGACY_DIR = os.path.join(PROJECT, "public", "assets", "track")
LEGACY_TEX = os.path.join(PROJECT, "public", "assets", "tex", "decals")
DOWNLOADS = os.environ.get("MJ_DOWNLOADS", "C:/Users/Leon/Downloads")
CACHE_DIR = os.path.join(HERE, ".cache", "tracks")
INDEX_PATH = os.path.join(TRACKS_DIR, "index.json")

CELL_LADDER = (0.5, 0.625, 0.75, 1.0, 1.25, 1.5, 2.0)   # all integer multiples of squareSize 0.125
VERT_BUDGET = 60000             # cols*rows: the shipped Allegiant grid is 42021 at 0.5 m
MARGIN = 2.0                    # metres of flat floor kept around the evidence footprint
CLUSTER_CELL = 8.0              # metres: ground-evidence clustering grid
CLUSTER_MIN = 2                 # evidence points a cluster cell needs to count
MAX_PROP_BYTES = 12 * 1024 * 1024    # a .dae bigger than this is level art, not a prop
MAX_PROP_TRIS = 25000                # a prop heavier than this is instanced 100x = too much
PROP_MAX_SIZE = 60.0                 # metres: a bigger model is scenery, not a prop
PROP_REACH = 8.0                     # metres a prop may stand outside the evidence footprint
BLENDER = os.environ.get(
    "BLENDER", "C:/Program Files/Blender Foundation/Blender 4.5/blender.exe")
IN_BLENDER = False
try:
    import bpy  # type: ignore  # noqa: F401
    IN_BLENDER = True
except Exception:
    pass

TER_RE = re.compile(r"^levels/([^/]+)/([^/]+)\.ter$", re.I)
TOKEN_RE = re.compile(r"[A-Z]+(?=[A-Z][a-z]|\d)|[A-Z]?[a-z]+|\d+")
# glTF export maps Blender (x, y, z) -> (x, z, -y); the same proper rotation takes a BeamNG
# matrix to three.js: three = M * beamng with M = [[1,0,0],[0,0,1],[0,-1,0]].
M_FRAME = ((1.0, 0.0, 0.0), (0.0, 0.0, 1.0), (0.0, -1.0, 0.0))


# --------------------------------------------------------------------------- small helpers

def kebab(name: str) -> str:
    return "-".join(t.lower() for t in TOKEN_RE.findall(name)) or name.lower()


def pretty(name: str) -> str:
    return " ".join(TOKEN_RE.findall(name)) or name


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
    max_h = float(tb["maxHeight"])
    pos = tuple(float(v) for v in (tb.get("position") or [0.0, 0.0, 0.0])[:3])
    _, data = PT.read_heights(zf, ter_name, size, engine)
    field = PT.Field(data, size, engine)
    scale = max_h / 65535.0
    s = PT.survey(field, scale)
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
    }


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
    if abs(factor - round(factor)) > 1e-9:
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


def choose_cell(bounds: tuple, square: float, budget: int = VERT_BUDGET):
    """Smallest cell from the ladder whose grid stays inside the vertex budget."""
    x0, x1, y0, y1 = bounds
    w, d = (x1 - x0) + 2 * MARGIN, (y1 - y0) + 2 * MARGIN
    for cell in CELL_LADDER:
        f = cell / square
        if abs(f - round(f)) > 1e-9:
            continue
        cols = int(math.ceil(w / cell)) + 2
        rows = int(math.ceil(d / cell)) + 2
        if cols * rows <= budget:
            return cell
    return CELL_LADDER[-1]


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
            # centre on the footprint and sit the base on z = 0 (-> y = 0 after the Y-up export)
            me.transform(Matrix.Translation((-(lo[0] + hi[0]) / 2.0, -(lo[1] + hi[1]) / 2.0, -lo[2])))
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


# --------------------------------------------------------------------------- decals

def convert_decals_for(zip_path: str, level: str, props_json: str, out_dir: str) -> dict:
    """Run convert_decals.py against this level's materials and write the atlas into the track.

    convert_decals is Allegiant-shaped: its source zip, its material json, its output paths and its
    base-map lookup table are module globals. They are pointed at this level here rather than
    re-implementing the DDS/BC3 decode and the atlas packer."""
    import convert_decals as CD
    tex_dir = os.path.join(out_dir, "tex")
    os.makedirs(tex_dir, exist_ok=True)
    decals_json = os.path.join(out_dir, "decals.json")
    mats_member = "levels/%s/art/decals/main.materials.json" % level
    with zipfile.ZipFile(zip_path) as zf:
        if mats_member not in zf.namelist():
            cands = [n for n in zf.namelist()
                     if n.lower().startswith("levels/%s/art/decals/" % level.lower())
                     and n.lower().endswith("main.materials.json")]
            if not cands:
                return {"ok": False, "error": "no decal materials json in the level"}
            mats_member = cands[0]
        idx = member_index(zf)

    # a decal material the level does not define cannot be decoded (BeamNG ships some of them in
    # the base game, e.g. EdgeBlend_*), so those splines are dropped from the converter's road list
    mats_def = json.loads(zipfile.ZipFile(zip_path).read(mats_member).decode("utf-8", "replace"))
    props_doc = json.load(open(props_json, "r", encoding="utf-8"))
    dropped_mats, kept_roads = set(), 0
    for key in ("decals", "decalsOther"):
        kept = []
        for e in props_doc.get(key, []):
            if e.get("decal") in mats_def:
                kept.append(e)
                kept_roads += 1
            else:
                dropped_mats.add(str(e.get("decal")))
        props_doc[key] = kept
    decal_props = props_json
    if dropped_mats:
        staged = os.path.join(CACHE_DIR, os.path.basename(out_dir))
        os.makedirs(staged, exist_ok=True)
        decal_props = os.path.join(staged, "props_for_decals.json")
        with open(decal_props, "w", encoding="utf-8") as fh:
            json.dump(props_doc, fh)
        log("  decals: %d splines use materials this level does not define (%s) - skipped"
            % (sum(1 for k in ("decals", "decalsOther") for e in
                   json.load(open(props_json, "r", encoding="utf-8")).get(k, [])
                   if e.get("decal") in dropped_mats), ", ".join(sorted(dropped_mats))))

    old = {k: getattr(CD, k) for k in
           ("ZIP_PATH", "PROPS_JSON", "OUT_TEX", "OUT_JSON", "MATERIALS_JSON",
            "MAP_SEARCH_DIRS", "MISSING_BASE_SUBSTITUTE", "ATLAS")}

    # convert_decals packs 4 x 2 tiles per sheet and names sheet 0 'paint', every other sheet
    # 'dirt' - fine for the 15 Allegiant tiles, but a level with more than 16 tiles would write two
    # sheets to the same filename. The rows per sheet are sized here from the level's own material
    # table (one sheet per family, never two families on one sheet), keeping both dims powers of two.
    fam_tiles = {}
    for name, mat in mats_def.items():
        st = (mat.get("Stages") or [{}])[0]
        key = (os.path.basename(str(st.get("baseColorMap") or st.get("colorMap") or "")),
               os.path.basename(str(st.get("opacityMap") or "")),
               "paint" if name.startswith(CD.PAINT_MATS) else "dirt")
        fam_tiles.setdefault(key[2], set()).add(key)
    need = max([len(v) for v in fam_tiles.values()] or [1])
    rows = 2 if need <= 8 else (4 if need <= 16 else 8)
    if need <= 8 * 4:
        CD.ATLAS = dict(old["ATLAS"], rows=rows)
    old_find, old_resolve = CD.Level.find, CD.Level.resolve
    notes = []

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
        for d in CD.MAP_SEARCH_DIRS:
            hit = self.resolve(d + basename)
            if hit:
                return "/" + hit
        return None

    try:
        CD.ZIP_PATH = zip_path
        CD.PROPS_JSON = decal_props
        CD.OUT_TEX = tex_dir
        CD.OUT_JSON = decals_json
        CD.MATERIALS_JSON = mats_member
        # every level in the archive can hold the art: World Finals 25 keeps the Freestyle
        # level's decal maps under WorldFinals25Racing/, so the search spans them all
        CD.MAP_SEARCH_DIRS = tuple(
            "levels/%s/%s" % (lv, d)
            for lv in sorted({n.split("/")[1] for n in zf.namelist()
                              if n.startswith("levels/") and n.count("/") >= 2},
                             key=lambda lv_: (lv_ != level, lv_))
            for d in ("art/decals/", "art/decals/BM_Paint_Side/", "art/decals/BM_Paint_Base/",
                      "art/decals/BM_Dirt_Smooth/", "art/decals/BM_Dirt_Track/",
                      "art/decals/BM_Dirt_MT_Treads/", "art/decals/BM_Dirt_Opacity/",
                      "art/decals/BM_Chalk_Real/", "art/decals/BM_Paint_Decals/",
                      "art/decals/BM_Water/", "art/terrains/Dirt/", "art/terrains/DirtColors/",
                      "art/terrains/")
        ) + old["MAP_SEARCH_DIRS"]
        # a base map the archive does not ship falls back to the monster-jam colour A tile
        subs = dict(old["MISSING_BASE_SUBSTITUTE"])
        subs.setdefault("BaseDirt_MonsterJam_B_ColorB.jpg", "BaseDirt_MonsterJam_B_ColorA.jpg")
        CD.MISSING_BASE_SUBSTITUTE = subs
        CD.Level.find, CD.Level.resolve = find, resolve
        argv, sys.argv = sys.argv, ["convert_decals.py"]
        try:
            CD.main()
        finally:
            sys.argv = argv
    except SystemExit as exc:
        return {"ok": False, "error": "convert_decals exited: %s" % exc}
    except Exception as exc:                                        # noqa: BLE001
        return {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    finally:
        CD.Level.find, CD.Level.resolve = old_find, old_resolve
        for k, v in old.items():
            setattr(CD, k, v)
    # the atlas urls are written for the shared tex dir; repoint them at this track's folder
    doc = json.load(open(decals_json, "r", encoding="utf-8"))
    for im in doc.get("atlas", {}).get("images", []):
        im["url"] = "./assets/tracks/%s/tex/%s" % (os.path.basename(out_dir), os.path.basename(im["url"]))
    os.makedirs(os.path.dirname(decals_json), exist_ok=True)
    with open(decals_json, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"))
    with open(os.path.join(tex_dir, "README.txt"), "w", encoding="utf-8") as fh:
        fh.write("decal atlases for this track, written by tools/import_track.py\n"
                 "(tools/convert_decals.py does the DDS decode + packing)\n")
    return {"ok": True, "roads": doc.get("roadCount"), "tiles": len(doc.get("tiles", [])),
            "droppedMaterials": sorted(dropped_mats),
            "images": [im["url"] for im in doc.get("atlas", {}).get("images", [])]}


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


# --------------------------------------------------------------------------- one level

def import_level(zip_path: str, level: str, ter_name: str, track_id: str | None,
                 do_props: bool = True, do_decals: bool = True, force: bool = False) -> dict:
    t0 = time.time()
    out_id = track_id or kebab(level)
    out_dir = os.path.join(TRACKS_DIR, out_id)
    summary = {"id": out_id, "level": level, "zip": os.path.basename(zip_path), "report": []}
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
        x0, x1, y0, y1 = cluster
        log("  footprint: x %.2f..%.2f  y %.2f..%.2f  (%.1f x %.1f m) - %s"
            % (x0, x1, y0, y1, x1 - x0, y1 - y0, fp_src))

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
                raw_placements.append({
                    "key": key, "member": member, "shape": shape, "pos": pos,
                    "rm": o.get("rotationMatrix"), "scale": PL.scale_of(o), "group": g,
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
        "says whether the arena should build static colliders from the mesh")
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
        "name": pretty(level),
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

    entry = {
        "id": out_id, "name": meta["name"], "date": meta["importedAt"][:10],
        "bounds": doc["bounds"], "source": os.path.basename(zip_path),
        # extra key so --auto knows WHICH level of the zip this row is (ids can be hand-picked,
        # e.g. the adopted Allegiant track is `allegiant2026`, not `allegiant-2026-freestyle`)
        "level": level,
    }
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
    log("  wrote %s  (%.1f kB terrain, %.1f kB props, %.1f kB vehicles)"
        % (out_dir, os.path.getsize(os.path.join(out_dir, "terrain.json")) / 1024.0,
           os.path.getsize(os.path.join(out_dir, "props.json")) / 1024.0,
           os.path.getsize(os.path.join(out_dir, "vehicles.json")) / 1024.0))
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
    merge_index({"id": out_id, "name": meta["name"], "date": meta["importedAt"][:10],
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
               do_props: bool = True, do_decals: bool = True, force: bool = False) -> list:
    out = []
    with zipfile.ZipFile(zip_path) as zf:
        found = find_levels(zf)
    if not found:
        log("  %s: no BeamNG level (levels/<Level>/<Level>.ter + main/MissionGroup)" % zip_path)
        return out
    multi = len(found) > 1
    for lvl, ter in found:
        if levels and lvl not in levels:
            continue
        tid = track_id
        if tid and multi:
            tid = "%s-%s" % (track_id, kebab(lvl))
        # a single-level zip named after the level drops the trailing event word -> shorter id
        if not tid:
            tid = kebab(lvl)
        out.append(import_level(zip_path, lvl, ter, tid, do_props, do_decals, force))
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
                   if (fn, l) not in have_levels and (fn, kebab(l)) not in have]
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


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="Import BeamNG level zips into public/assets/tracks/<id>/.")
    ap.add_argument("zip", nargs="?", help="level .zip to import")
    ap.add_argument("--auto", action="store_true",
                    help="import every level zip in %s that is not imported yet" % DOWNLOADS)
    ap.add_argument("--list", action="store_true", help="print the track index")
    ap.add_argument("--adopt-legacy", action="store_true",
                    help="copy the baked Allegiant track into tracks/allegiant2026")
    ap.add_argument("--stadium", action="store_true",
                    help="recompute meta.json[\"stadium\"] for every track already on disk")
    ap.add_argument("--levels", default=None, help="comma separated level names to import")
    ap.add_argument("--track-id", default=None, help="override the generated track id")
    ap.add_argument("--no-props", action="store_true", help="skip prop .dae -> .glb conversion")
    ap.add_argument("--no-decals", action="store_true", help="skip the decal atlas")
    ap.add_argument("--force", action="store_true", help="re-import even if already in the index")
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
    if a.adopt_legacy:
        adopt_legacy(a.force)
        print_index()
        return 0
    if a.stadium:
        refresh_stadium()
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
    res = import_zip(a.zip, levels, a.track_id, not a.no_props, not a.no_decals, a.force)
    print_index()
    return 1 if any(not r_.get("ok") for r_ in res) else 0


if __name__ == "__main__":
    argv = sys.argv
    if "--blender-convert" in argv:
        blender_convert_jobs(argv[argv.index("--blender-convert") + 1])
        sys.exit(0)
    sys.exit(main())
