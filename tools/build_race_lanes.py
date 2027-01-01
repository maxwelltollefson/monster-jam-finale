#!/usr/bin/env python3
"""Author the RACE lanes of the racing tracks, and prove them on a top-down map.

The lanes in `public/assets/tracks/<id>/racing.json` used to be DERIVED: a Dijkstra walk
through a 0.5 m traversability raster of the imported terrain. That produced a line that is
technically connected and technically drivable, and looks nothing like a Monster Jam racing
route - the player drove it and said it is "not even close to the correct path".

So the racing line is now AUTHORED, the way a track builder lays it out:

  * a closed two-lane loop on the drivable dirt, walked round the field the way Monster Jam
    racing actually runs: a real start/finish straight with both lanes side by side, sweepers
    at the ends, the long leg of the field used for the long straight, and the route taken
    through the big open lanes rather than threaded between obstacles;
  * corners with a radius the truck can hold under power (>= 8-12 m, truck lock is 5.32 m);
  * lanes 6-8 m apart centre to centre, sampled every 2 m;
  * the sculpted dirt ramps / jumps are left as optional features in the OPEN area beside the
    lane, never a lane that has to fly over a ramp the AI cannot land.

The one piece of track that IS part of the route rather than an option is World Finals 25's west
bank: the level paints its own dirt racing surface up it and puts checkpoint 2 at x = -45 on the
way in, so the race climbs it (see the layout note and `lane_profile`). A bank has to be taken
DIAGONALLY - the grade a truck pulls is the along-path component of the terrain gradient, and the
component across the lane is the lean that rolls it, so `verify` reports both, plus the same pair
measured only on the raised part of the lane.

Usage (from the repo root):

    python tools/build_race_lanes.py map                # top-down maps of both racing tracks
    python tools/build_race_lanes.py map --lanes        # ... with the racing.json lanes on top
    python tools/build_race_lanes.py build              # write racing.json for both tracks
    python tools/build_race_lanes.py verify             # re-check what is on disk

The maps go to the scratch folder (default below, override with --out) and are drawn from:
  * terrain.json  : shaded relief of the imported dirt heightmap + contour rings
  * props.json    : the track's own props, drawn as their footprint boxes
  * vehicles.json : the crush cars / buses the level places
  * meta.json     : the stadium bowl fit (a superellipse around the dirt rectangle)
  * racing.json   : the lanes (only with --lanes, or after `build`)

Nothing here touches the game: the importer (`tools/import_track.py`) calls
`racing_lanes_are_authored()` and leaves an authored layout alone, so a re-import cannot
overwrite a hand-laid route.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TRACKS = os.path.join(REPO, "public", "assets", "tracks")
DEFAULT_OUT = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")),
                           "hermes", "cache", "scratch", "mj", "raceline")

RACING_TRACKS = ("allegiant-2026-racing", "world-finals-25-racing",
                 "mj-detroit-2022-racing", "atlanta-2009-racing",
                 "atlanta-25-freestyle", "las-vegas-fs-mania",
                 # the 2026 arena batch: Sunrise's Racing layout carries no DragTriggers at all, so
                 # it has no derived course to fall back on — this authored oval IS its course.
                 "sunrise-2026-racing",
                 # the four Winter Mayhem Tour city arenas: the derived loops were undrivable
                 # (sub-3 m corners, one lane 30 m against the other's 103 m), so each is an
                 # authored two-lane straight sprint on its longest clean flat lane.
                 "wmt-fargo-2026-racing", "wmt-nashville-2026-racing",
                 "wmt-albuquerque-2026-racing", "wmt-tacoma-2026-racing",
                 # the 2026-12 import batch #2: Indy 2008 (the RCA Dome arena) ships no DragTriggers
                 # at all, and Houston 2026 Fall's own gates define an OPEN mirror pair.
                 "indy-2008-racing", "houston-26-fall-racing",
                 # the 2026-12 import batch #3: the four older World Finals levels (18 / 20 / 24),
                 # US Bank Minneapolis 2026 and Birmingham 2027 - five racing layouts that shipped
                 # with NO racing.json at all, so RACE was off at those venues.
                 "world-finals-24-racing", "world-finals-20-racing", "world-finals-18-racing",
                 "us-bank-minneapolis-2026-racing", "birmingham-2027-racing")

# The shared MJTrackPropPack meshes the arena loads for a prop whose own row carries no `url`
# (src/arena.ts TRACK_BASE = ./assets/models/track/): model -> its glb bbox (x, y, z) in metres.
# Measured from the accessors of public/assets/models/track/{pipe,trenchbox,miniflip}.glb.
SHARED_MODEL_BOX = {"pipe": (4.59, 0.34, 0.34), "trenchbox": (6.12, 3.42, 6.31),
                    "miniflip": (4.06, 1.80, 2.11)}
# ... and the models that folder actually holds (a placement naming anything else gets no mesh
# and no collider, so it is not a prop at all - see prop_boxes).
_SHARED_DIR = os.path.join(REPO, "public", "assets", "models", "track")
SHARED_MODELS = {"%s" % f[:-4] for f in os.listdir(_SHARED_DIR) if f.endswith(".glb")} \
    if os.path.isdir(_SHARED_DIR) else set()

# --------------------------------------------------------------------------- terrain grid


class Terrain:
    """The imported heightmap: heights[row*cols + col] at (originX + col*cellX, originZ + row*cellZ)."""

    def __init__(self, track_id: str):
        self.id = track_id
        d = json.load(open(os.path.join(TRACKS, track_id, "terrain.json"), "r", encoding="utf-8"))
        self.doc = d
        self.cols = int(d["cols"])
        self.rows = int(d["rows"])
        self.cellx = float(d["cellX"])
        self.cellz = float(d["cellZ"])
        self.x0 = float(d["originX"])
        self.z0 = float(d["originZ"])
        self.h = d["heights"]
        self.minX = self.x0
        self.maxX = self.x0 + (self.cols - 1) * self.cellx
        self.minZ = self.z0
        self.maxZ = self.z0 + (self.rows - 1) * self.cellz
        self.hmax = float(max(self.h))

    def height(self, x: float, z: float) -> float:
        """Bilinear height at (x, z); clamps at the grid edge."""
        fx = (x - self.x0) / self.cellx
        fz = (z - self.z0) / self.cellz
        i = min(max(int(math.floor(fx)), 0), self.cols - 2)
        j = min(max(int(math.floor(fz)), 0), self.rows - 2)
        tx = min(max(fx - i, 0.0), 1.0)
        tz = min(max(fz - j, 0.0), 1.0)
        c = self.cols
        h00 = self.h[j * c + i]
        h10 = self.h[j * c + i + 1]
        h01 = self.h[(j + 1) * c + i]
        h11 = self.h[(j + 1) * c + i + 1]
        return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz

    def grade(self, x: float, z: float, d: float = 0.75) -> float:
        """Steepest gradient (m per m) around (x, z), central differences."""
        gx = (self.height(x + d, z) - self.height(x - d, z)) / (2 * d)
        gz = (self.height(x, z + d) - self.height(x, z - d)) / (2 * d)
        return math.hypot(gx, gz)

    def bounds(self):
        return (self.minX, self.maxX, self.minZ, self.maxZ)


def modal_floor(T: "Terrain") -> float:
    """The floor level of a heightmap: its modal height, in 0.05 m bins.

    An arena's imported floor is not always 0 (Fargo's is a raised plateau at +1.50 m, Tacoma's
    sits at +0.05), so "how high is this ramp" only means something relative to the level the
    trucks drive on. Measuring from the modal height picks that level out of the grid itself
    rather than from a guess.
    """
    bins = {}
    for v in T.h:
        k = round(v / 0.05)
        bins[k] = bins.get(k, 0) + 1
    return round(max(bins.items(), key=lambda kv: kv[1])[0] * 0.05, 2)


def load_json(track_id: str, name: str):
    p = os.path.join(TRACKS, track_id, name)
    if not os.path.isfile(p):
        return None
    return json.load(open(p, "r", encoding="utf-8"))


# --------------------------------------------------------------------------- footprints


def prop_boxes(track_id: str) -> list:
    """Every prop of the track as a plan box: {id, x, z, sx, sz, yaw, h, y, top}.

    A placement the arena will NOT PLACE is skipped: src/arena.ts loads a prop's own `url`, or
    else the shared `assets/models/track/<model>.glb`, and drops the placement (no mesh, no
    collider) when neither exists. Fargo lists 8packramp, 8packtires and mjtires, which are in
    neither - the live arena reports 133 placements of 136 and the three never appear - so a lane
    must not be routed around a box that is not in the game.
    """
    doc = load_json(track_id, "props.json") or {}
    out = []
    for e in doc.get("props") or []:
        pos = e.get("pos") or [0, 0, 0]
        sz = e.get("sizeM")
        yaw = float(e.get("yawDeg") or 0.0)
        sc = e.get("scale") or 1.0
        if isinstance(sc, (int, float)):
            scv = (float(sc), float(sc), float(sc))
        else:
            scv = (float(sc[0]), float(sc[1]), float(sc[2]))
        model = str(e.get("model") or "")
        if not e.get("url") and model not in SHARED_MODELS:
            continue
        if e.get("levelHidden") is True or e.get("hidden") is True:
            # the level does not draw it, so the arena builds no collider for it either
            # (src/trackPolish.ts polishPropPlacement: `levelHidden` -> no draw, no collider)
            continue
        if sz:
            sx, sy, szm = float(sz[0]) * scv[0], float(sz[1]) * scv[1], float(sz[2]) * scv[2]
        elif model in SHARED_MODEL_BOX:
            # the level gives no size: the shared MJTrackPropPack mesh in
            # public/assets/models/track/<model>.glb does (these are the props the arena loads
            # from that folder when props.json has no per-track url), and its real bounds are
            # what the collider is built from. A 4.59 x 0.34 m pipe is not a 3 x 4 m wall.
            bx, by, bz = SHARED_MODEL_BOX[model]
            sx, sy, szm = bx * scv[0], by * scv[1], bz * scv[2]
        else:
            sx, sy, szm = 3.0 * scv[0], 1.0 * scv[1], 4.0 * scv[2]
        out.append({"id": str(e.get("id") or e.get("model") or "prop"), "kind": "prop",
                    "x": float(pos[0]), "z": float(pos[2]), "sx": sx, "sz": szm,
                    "yaw": math.radians(yaw), "h": sy, "y": float(pos[1]),
                    "top": float(pos[1]) + sy})
    return out


def wall_vs_bump(T: "Terrain", boxes: list) -> tuple:
    """Split the solid props into WALLS and BUMPS by how far they stand above the dirt.

    A prop is only something a truck "cannot drive through" if it actually stands up out of
    the ground: the level plants its MJTrackPropPack furniture half-buried (`Fargo`'s two pipes
    sit at the lip of the 0.91 m table-top, 0.13 m UNDER the dirt and 0.02 m proud of it; the
    collider is a Jolt mesh the truck rolls over like a kerb, not a wall). `src/crush.ts`
    already draws that line for the crush cars; this is the same line for a static prop:
    0.5 m of the collider above the dirt under it, measured against the terrain grid, which is
    about the radius of the truck's 0.84 m wheel. Anything lower is reported separately as
    `minLowPropM` so a lane that rolls over a buried pipe is not read as "driven through a
    prop".
    """
    walls, bumps = [], []
    for b in boxes:
        proud = b.get("top", b["y"] + b["h"]) - T.height(b["x"], b["z"])
        (walls if proud >= 0.5 else bumps).append(b)
    return walls, bumps


def _hidden_props(track_id: str) -> set:
    """Indices of the props the level hides (`levelHidden` / `hidden` in props.json).

    The arena builds a collider only for the props it draws, so a hidden prop is not a wall and
    must not count against a lane's clearance. (src/trackPolish.ts, same filter.) Kept for
    reference: `prop_boxes` applies the same rule itself, so its list is already the placed,
    visible props and its indices are not the props.json indices.
    """
    doc = load_json(track_id, "props.json") or {}
    out = set()
    for i, e in enumerate(doc.get("props") or []):
        if e.get("levelHidden") is True or e.get("hidden") is True:
            out.add(i)
    return out


def vehicle_boxes(track_id: str) -> list:
    """Crush cars / buses: a 5.2 x 2.1 m plan box at each vehicle's pose."""
    doc = load_json(track_id, "vehicles.json") or {}
    lst = doc if isinstance(doc, list) else (doc.get("vehicles") or [])
    out = []
    for i, e in enumerate(lst):
        pos = e.get("pos") or [0, 0, 0]
        var = str(e.get("variant") or "car")
        long_ = 11.5 if "bus" in var or "fire" in var else 5.2
        wide = 2.6 if "bus" in var or "fire" in var else 2.1
        sc = float(e.get("scale") or 1.0) if isinstance(e.get("scale"), (int, float)) else 1.0
        out.append({"id": "%s#%d" % (var, i), "kind": "car", "x": float(pos[0]), "z": float(pos[2]),
                    "sx": wide * sc, "sz": long_ * sc, "yaw": math.radians(float(e.get("yawDeg") or 0.0)),
                    "h": 1.6, "y": float(pos[1])})
    return out


def decal_ribbons(track_id: str) -> list:
    """The level's own painted ground: [{m, w, pts, g}] from decals.json.

    `m` is the material: BM_Paint_* / BM_Dirt_Track / BM_Dirt_Smooth ribbons 5-8 m wide are the
    painted RACING SURFACE the level author laid out, BM_Paint_Side* the lane edges, BM_Chalk_Real
    the 0.8 m chalk lines (berm outlines), BM_MTtreads the monster-truck tread marks.
    `n` is a flat [x, y, z] node list in the three.js frame (z = -BeamNG y).
    """
    d = load_json(track_id, "decals.json") or {}
    out = []
    for e in d.get("roads") or []:
        n = e.get("n") or []
        pts = [(float(n[i]), float(n[i + 2])) for i in range(0, len(n) - 2, 3)]
        if len(pts) < 2:
            continue
        w = e.get("w") or [1.0, 1.0]
        out.append({"m": str(e.get("m") or ""), "g": str(e.get("g") or ""),
                    "w": float(w[0] or 1.0), "pts": pts})
    return out


def paint_kind(m: str) -> str:
    """Classify a decal material: 'surface' (drivable racing paint), 'edge', 'chalk', 'tread'.

    `track` is the level author's OWN named racing-lane paint (Atlanta 2009`s
    BM_TrackPaint_ATL09RacingLaneA/B, ...BusStack, ...Stepup): a literal paint-out of the
    lane, so it is drawn as its own class and never merged with the generic dirt swaths.
    """
    if m.lower().startswith("bm_chalk"):
        return "chalk"
    if m.startswith("BM_MTtreads"):
        return "tread"
    if m.startswith("BM_TrackPaint"):
        return "track"
    if m.startswith("BM_Paint_Side"):
        return "edge"
    if m.startswith("BM_Paint_Base") or m in ("BM_Dirt_Track", "BM_Dirt_Smooth"):
        return "surface"
    return "other"


def level_gates(track_id: str) -> dict:
    """The level's own DragTriggersL/R gates, straight from the source zip (cached).

    Returns {side: {start: rec, finish: rec, cp: [rec ...]}} with rec = {name, box=(cx, cz, hx, hz)}.
    These are the level author's own course markers: the authored lanes must pass through them
    in order, which is what makes a route "the level's route" rather than a guess.

    A level may have DragTriggers gates WITHOUT a start trigger (atlanta-25's drag strip has
    checkpoints + the finish beam but no startTrig, so import_track.racing_triggers - which
    decides "is this a racing level" by the start gate - skips the whole group). The gates are
    still the level author's own course markers, so they are read here in their own right and
    only the keys that exist are kept.
    """
    cache = os.path.join(DEFAULT_OUT, "_gates_%s.json" % track_id)
    if os.path.isfile(cache):
        try:
            return json.load(open(cache, "r", encoding="utf-8"))
        except Exception:                                           # noqa: BLE001
            pass
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import zipfile
        import import_track as it
        meta = load_json(track_id, "meta.json") or {}
        zp = os.path.join(it.DOWNLOADS, str(meta.get("sourceZip") or ""))
        level = meta.get("sourceLevel")
        if not (level and os.path.isfile(zp)):
            return {}
        with zipfile.ZipFile(zp) as zf:
            raw = _drag_triggers(zf, str(level))
    except Exception as e:                                          # noqa: BLE001
        print("  gates: %s" % e)
        return {}
    out = {}
    for side, g in raw.items():
        rec = {}
        if "start" in g:
            rec["start"] = {"name": g["start"]["name"], "box": list(g["start"]["box"])}
        if "finish" in g:
            rec["finish"] = {"name": g["finish"]["name"], "box": list(g["finish"]["box"])}
        rec["cp"] = [{"name": c["name"], "box": list(c["box"])} for c in g.get("cp") or []]
        out[side] = rec
    os.makedirs(DEFAULT_OUT, exist_ok=True)
    json.dump(out, open(cache, "w", encoding="utf-8"), indent=1)
    return out


def _drag_triggers(zf, level: str) -> dict:
    """Every DragTriggersL/R trigger of a level, start gate optional (see level_gates)."""
    import re
    pre = "levels/%s/main/MissionGroup/" % level
    idx = {n.lower(): n for n in zf.namelist()}
    out = {}
    for side, group in (("L", "DragTriggersL"), ("R", "DragTriggersR")):
        member = idx.get((pre + group + "/items.level.json").lower())
        if not member:
            continue
        gates = {"cp": []}
        for line in zf.read(member).decode("utf-8", "replace").splitlines():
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
            ax = (rm[0], -rm[3])
            ay = (rm[1], -rm[4])
            ex = abs(ax[0]) * float(sc[0]) / 2.0 + abs(ay[0]) * float(sc[1]) / 2.0
            ez = abs(ax[1]) * float(sc[0]) / 2.0 + abs(ay[1]) * float(sc[1]) / 2.0
            box = (float(pos[0]), -float(pos[1]), ex, ez)
            nm = str(doc.get("name") or "")
            rec = {"name": nm, "box": box}
            if nm.startswith("startTrig"):
                gates["start"] = rec
            elif nm.startswith("finishTrig"):
                gates["finish"] = rec
            elif nm.startswith("checkpoint"):
                m = re.search(r"(\d+)", nm)
                num = int(m.group(1)) if m else 99
                gates["cp"].append((num, rec))
        if not gates["cp"] and "start" not in gates and "finish" not in gates:
            continue
        gates["cp"].sort(key=lambda t: t[0])
        gates["cp"] = [rec for _, rec in gates["cp"]]
        out[side] = gates
    return out


def gates_block(track_id: str) -> dict:
    """The racing.json `gates` block (the level's own markers) in the shipped shape."""
    out = {}
    for side, rec in (level_gates(track_id) or {}).items():
        d = {}
        if rec.get("start"):
            b = rec["start"]["box"]
            d["start"] = {"name": rec["start"]["name"], "centre": [round(b[0], 2), round(b[1], 2)],
                          "halfExtents": [round(b[2], 2), round(b[3], 2)]}
        d["checkpoints"] = []
        for i, c in enumerate(rec.get("cp") or []):
            b = c["box"]
            d["checkpoints"].append({"name": c["name"], "centre": [round(b[0], 2), round(b[1], 2)]})
        if rec.get("finish"):
            b = rec["finish"]["box"]
            d["finishBeam"] = {"name": rec["finish"]["name"], "centre": [round(b[0], 2), round(b[1], 2)],
                               "halfExtents": [round(b[2], 2), round(b[3], 2)]}
        out[side] = d
    return out


def box_corners(b):
    cx, cz, c, s = b["x"], b["z"], math.cos(b["yaw"]), math.sin(b["yaw"])
    hx, hz = b["sx"] / 2.0, b["sz"] / 2.0
    return [(cx + c * dx - s * dz, cz + s * dx + c * dz)
            for dx, dz in ((-hx, -hz), (hx, -hz), (hx, hz), (-hx, hz))]


# --------------------------------------------------------------------------- map render


def render_map(track_id: str, out_path: str, lanes: bool = True, px_per_m: float = 8.0,
               extra_polylines: list | None = None, title: str | None = None,
               paint: bool = True, gates: bool = True, window: tuple | None = None) -> str:
    """Top-down shaded-relief map of one racing track with the lanes drawn on it.

    `window` = (minX, maxX, minZ, maxZ) crops the view: a 465 m drag strip (atlanta-25) is
    unreadable as one PNG, so it is looked at in tiles.
    """
    from PIL import Image, ImageDraw, ImageFont

    T = Terrain(track_id)
    meta = load_json(track_id, "meta.json") or {}
    props = prop_boxes(track_id)
    cars = vehicle_boxes(track_id)
    rdoc = load_json(track_id, "racing.json") if lanes else None

    x0, x1, z0, z1 = T.bounds()
    pad = 6.0
    if window:
        x0, x1 = max(x0, float(window[0])), min(x1, float(window[1]))
        z0, z1 = max(z0, float(window[2])), min(z1, float(window[3]))
        pad = 0.0
    x0 -= pad; x1 += pad; z0 -= pad; z1 += pad
    W = int(round((x1 - x0) * px_per_m))
    H = int(round((z1 - z0) * px_per_m))

    def P(x, z):
        return ((x - x0) * px_per_m, (z - z0) * px_per_m)

    img = Image.new("RGB", (W, H), (18, 18, 22))
    draw = ImageDraw.Draw(img)

    # ---- shaded relief of the dirt, one pixel at a time (bilinear sample + NW light)
    hmax = max(1e-6, T.hmax)
    light = (-0.62, -0.62, 0.48)
    ln = math.sqrt(sum(v * v for v in light))
    light = tuple(v / ln for v in light)
    px = img.load()
    for py in range(H):
        zz = z0 + (py + 0.5) / px_per_m
        for pxi in range(W):
            xx = x0 + (pxi + 0.5) / px_per_m
            if not (T.minX <= xx <= T.maxX and T.minZ <= zz <= T.maxZ):
                continue
            h = T.height(xx, zz)
            d = 0.4
            gx = (T.height(xx + d, zz) - T.height(xx - d, zz)) / (2 * d)
            gz = (T.height(xx, zz + d) - T.height(xx, zz - d)) / (2 * d)
            nx, ny, nz = -gx, 1.0, -gz
            n = math.sqrt(nx * nx + ny * ny + nz * nz)
            lam = max(0.0, (nx * light[0] + ny * light[1] + nz * light[2]) / n)
            # base tint: dirt brown, brighter as the relief rises
            t = min(1.0, h / hmax)
            base = (78 + 55 * t, 62 + 48 * t, 44 + 34 * t)
            k = 0.42 + 0.78 * lam
            px[pxi, py] = (min(255, int(base[0] * k)), min(255, int(base[1] * k)),
                           min(255, int(base[2] * k)))

    # ---- contour rings every 0.5 m so the ramps / jumps / banks read clearly
    step = 0.5
    for py in range(0, H - 1, 2):
        zz = z0 + (py + 0.5) / px_per_m
        for pxi in range(0, W - 1, 2):
            xx = x0 + (pxi + 0.5) / px_per_m
            if not (T.minX <= xx <= T.maxX and T.minZ <= zz <= T.maxZ):
                continue
            h = T.height(xx, zz)
            h2 = T.height(xx + 0.5, zz + 0.5)
            if math.floor(h / step) != math.floor(h2 / step):
                r, g, b = px[pxi, py]
                px[pxi, py] = (min(255, int(r * 0.72)), min(255, int(g * 0.72)), min(255, int(b * 0.78)))

    # ---- 10 m grid + labels
    try:
        font = ImageFont.truetype("C:/Windows/Fonts/arial.ttf", 13)
        fsm = ImageFont.truetype("C:/Windows/Fonts/arial.ttf", 11)
        fbig = ImageFont.truetype("C:/Windows/Fonts/arialbd.ttf", 17)
    except Exception:                                               # noqa: BLE001
        font = fsm = fbig = ImageFont.load_default()

    gx0 = math.ceil(x0 / 10.0) * 10.0
    gz0 = math.ceil(z0 / 10.0) * 10.0
    k = gx0
    while k <= x1:
        a = P(k, z0); b = P(k, z1)
        draw.line([a, b], fill=(70, 70, 92), width=1)
        draw.text((a[0] + 2, 3), "%d" % k, fill=(150, 150, 200), font=fsm)
        draw.text((a[0] + 2, H - 16), "%d" % k, fill=(150, 150, 200), font=fsm)
        k += 10.0
    k = gz0
    while k <= z1:
        a = P(x0, k); b = P(x1, k)
        draw.line([a, b], fill=(70, 70, 92), width=1)
        draw.text((3, a[1] + 1), "%d" % k, fill=(150, 150, 200), font=fsm)
        draw.text((W - 34, a[1] + 1), "%d" % k, fill=(150, 150, 200), font=fsm)
        k += 10.0

    # ---- the drivable rectangle (soft boundary limit = dirt edge inset by the truck reach)
    reach = 2.4
    lim = [(T.minX + reach, T.minZ + reach), (T.maxX - reach, T.minZ + reach),
           (T.maxX - reach, T.maxZ - reach), (T.minX + reach, T.maxZ - reach)]
    draw.line([P(*p) for p in lim] + [P(*lim[0])], fill=(120, 200, 255), width=2)
    draw.line([P(T.minX, T.minZ), P(T.maxX, T.minZ), P(T.maxX, T.maxZ), P(T.minX, T.maxZ),
               P(T.minX, T.minZ)], fill=(90, 130, 165), width=1)

    # ---- stadium bowl fit (superellipse): the inner barrier the truck must stay off
    st = meta.get("stadium") or {}
    if st.get("a") and st.get("b"):
        cx, cz, a, bb, n = st["cx"], st["cz"], st["a"], st["b"], st.get("n", 16)
        pts = []
        for i in range(181):
            t = 2 * math.pi * i / 180
            ct, s = math.cos(t), math.sin(t)
            pts.append(P(cx + a * math.copysign(abs(ct) ** (2.0 / n), ct),
                         cz + bb * math.copysign(abs(s) ** (2.0 / n), s)))
        draw.line(pts, fill=(210, 120, 255), width=2)

    # ---- the level's own painted racing surface (decals.json): the strongest evidence of the
    # route the level author laid out
    if paint:
        ribbons = decal_ribbons(track_id)
        order = {"surface": 0, "track": 1, "tread": 2, "edge": 3, "chalk": 4, "other": 5}
        for r in sorted(ribbons, key=lambda r: order[paint_kind(r["m"])]):
            k = paint_kind(r["m"])
            if k == "other":
                continue
            pts = [P(*p) for p in r["pts"]]
            if k == "surface":
                draw.line(pts, fill=(30, 110, 210), width=max(2, int(r["w"] * px_per_m)), joint="curve")
            elif k == "track":
                # the level's own named racing-lane paint: bright teal, labelled
                draw.line(pts, fill=(0, 235, 200), width=max(2, int(r["w"] * px_per_m)), joint="curve")
                c = pts[len(pts) // 2]
                draw.text((c[0] + 4, c[1] - 6), r["m"].replace("BM_TrackPaint_", "")[:16],
                          fill=(0, 255, 220), font=fsm)
            elif k == "tread":
                draw.line(pts, fill=(190, 90, 220), width=max(2, int(r["w"] * px_per_m * 0.7)),
                          joint="curve")
            elif k == "edge":
                draw.line(pts, fill=(235, 235, 235), width=max(1, int(r["w"] * px_per_m * 0.25)),
                          joint="curve")
            elif k == "chalk":
                draw.line(pts, fill=(150, 150, 150), width=1)

    # ---- the level's own course gates (DragTriggersL/R): start / checkpoints / finish beam
    if gates:
        g = level_gates(track_id)
        for side, rec in g.items():
            for k, col in (("start", (255, 60, 220)), ("finish", (60, 220, 255))):
                r = rec.get(k)
                if not r:
                    continue
                cx, cz, hx, hz = r["box"]
                draw.rectangle([P(cx - hx, cz - hz), P(cx + hx, cz + hz)], outline=col, width=3)
                draw.text((P(cx - hx, cz - hz)[0], P(cx - hx, cz - hz)[1] - 13), r["name"],
                          fill=col, font=fsm)
            for i, r in enumerate(rec.get("cp") or []):
                cx, cz, hx, hz = r["box"]
                col = (120, 255, 120)
                draw.rectangle([P(cx - hx, cz - hz), P(cx + hx, cz + hz)], outline=col, width=2)
                draw.text((P(cx - hx, cz - hz)[0], P(cx - hx, cz - hz)[1] - 12), r["name"],
                          fill=col, font=fsm)

    # ---- props + crush cars
    for b in props:
        cs = [P(*p) for p in box_corners(b)]
        draw.line(cs + [cs[0]], fill=(255, 120, 60), width=2)
        c = P(b["x"], b["z"])
        draw.text((c[0] - 22, c[1] - 6), b["id"][:14], fill=(255, 190, 140), font=fsm)
        draw.text((c[0] - 22, c[1] + 6), "%.1f x %.1f m" % (b["sx"], b["sz"]),
                  fill=(220, 160, 120), font=fsm)
    for b in cars:
        cs = [P(*p) for p in box_corners(b)]
        draw.line(cs + [cs[0]], fill=(240, 230, 90), width=1)
        c = P(b["x"], b["z"])
        draw.ellipse([c[0] - 2, c[1] - 2, c[0] + 2, c[1] + 2], fill=(240, 230, 90))

    # ---- extra user polylines (scratch sketching)
    for name, pts, col in (extra_polylines or []):
        draw.line([P(*p) for p in pts], fill=col, width=2)

    # ---- the lanes
    if rdoc:
        cols = [(120, 255, 160), (255, 170, 120)]
        for ln in rdoc.get("lanes") or []:
            wp = ln.get("waypoints") or []
            pts = [P(p[0], p[1]) for p in wp]
            idx = int(ln.get("index", 0))
            c = cols[idx % 2]
            draw.line(pts, fill=c, width=3)
            # direction ticks every ~10 waypoints
            for i in range(0, len(pts) - 1, 5):
                draw.ellipse([pts[i][0] - 2, pts[i][1] - 2, pts[i][0] + 2, pts[i][1] + 2], fill=c)
            if pts:
                draw.ellipse([pts[0][0] - 6, pts[0][1] - 6, pts[0][0] + 6, pts[0][1] + 6],
                             outline=(255, 255, 255), width=2)
                st_ = ln.get("start") or [0, 0, 0]
                hd = math.radians(float(st_[2]))
                draw.line([pts[0], (pts[0][0] + math.sin(hd) * 34, pts[0][1] + math.cos(hd) * 34)],
                          fill=(255, 255, 255), width=2)
        sl = rdoc.get("startLine")
        if sl:
            draw.line([P(*sl["a"]), P(*sl["b"])], fill=(255, 70, 220), width=4)
        fl = rdoc.get("finishLine")
        if fl:
            draw.line([P(*fl["a"]), P(*fl["b"])], fill=(255, 225, 70), width=2)

    # ---- title + legend
    name = title or "%s  ·  relief %.2f m  ·  dirt x %.1f..%.1f  z %.1f..%.1f" % (
        track_id, T.hmax, T.minX, T.maxX, T.minZ, T.maxZ)
    draw.rectangle([0, H - 40, W, H], fill=(10, 10, 14))
    draw.text((8, H - 34), name, fill=(240, 240, 240), font=font)
    draw.text((8, H - 18),
              "grid 10 m · cyan box = drivable limit (dirt - 2.4 m) · violet = stadium bowl fit · "
              "orange = prop · yellow = crush car · blue = dirt/paint surface · teal = level's own "
              "TrackPaint lane · mint/peach = lane 0/1 · magenta = start · yellow line = finish",
              fill=(180, 180, 190), font=fsm)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    img.save(out_path)
    return out_path


# --------------------------------------------------------------------------- cli


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["map", "build", "verify", "allowance"], nargs="?", default="map")
    ap.add_argument("--out", default=DEFAULT_OUT, help="folder for the map PNGs")
    ap.add_argument("--lanes", action="store_true", help="draw the racing.json lanes on the map")
    ap.add_argument("--no-gates", action="store_true",
                    help="skip the level's own DragTriggers gates")
    ap.add_argument("--no-paint", action="store_true",
                    help="skip the level's own painted racing surface (decals.json)")
    ap.add_argument("--px", type=float, default=8.0, help="pixels per metre")
    ap.add_argument("--track", default=None, help="one track id only")
    ap.add_argument("--window", default=None,
                    help="crop the map view: minX,maxX,minZ,maxZ (for the long drag strip)")
    ap.add_argument("--no-index", action="store_true",
                    help="build command: do not rewrite public/assets/tracks/index.json "
                         "(the racing fields are reported instead, for a caller that edits it)")
    a = ap.parse_args(argv)
    tracks = [a.track] if a.track else list(RACING_TRACKS)
    window = tuple(float(v) for v in a.window.split(",")) if a.window else None

    if a.cmd == "map":
        for t in tracks:
            p = os.path.join(a.out, "flat_%s%s%s.png" % (
                t, "" if a.lanes else "-noplan",
                "" if not window else "_%g_%g" % (window[0], window[1])))
            print("map ->", render_map(t, p, lanes=a.lanes, px_per_m=a.px, paint=not a.no_paint,
                                      gates=not a.no_gates, window=window))
        return 0

    if a.cmd == "build":
        return build_tracks(tracks, index=not a.no_index)
    if a.cmd == "allowance":
        # every racing.json that SHIPS (the tool's own RACING_TRACKS table is behind two of them)
        return report_allowance([a.track] if a.track else None)
    return verify_tracks(tracks, a.out)


def verify_tracks(tracks, out_dir) -> int:
    rc = 0
    for t in tracks:
        ok = verify_one(t)
        rc |= 0 if ok else 1
    return rc


def verify_one(track_id: str) -> bool:
    rdoc = load_json(track_id, "racing.json")
    if not rdoc:
        print("!! %s: no racing.json" % track_id)
        return False
    T = Terrain(track_id)
    # the same split build_one makes: WALLS gate minClearanceM, the level's own flush/buried
    # furniture is reported separately (wall_vs_bump)
    walls, bumps = wall_vs_bump(T, prop_boxes(track_id))
    boxes = walls
    print("%s: method=%s lap=%.1f m lanes=%d" % (track_id, rdoc.get("method"),
                                                 rdoc.get("lapLength", 0.0),
                                                 len(rdoc.get("lanes") or [])))
    for ln in rdoc.get("lanes") or []:
        wp = ln["waypoints"]
        st = lane_stats(T, boxes, wp)
        pr = lane_profile(T, wp)
        low = min([box_distance(b, x, z) for b in bumps for x, z in wp] or [999.0])
        print("  lane %s: %d wp, len %.1f m, h %.2f..%.2f, max grade %.3f, min radius %.2f m, "
              "min prop clearance %.2f m (low props %.2f m), off-dirt %d"
              % (ln.get("index"), len(wp), st["length"], st["hmin"], st["hmax"], st["maxGrade"],
                 st["minRadius"], st["minClear"], low, st["offDirt"]))
        print("          along-path grade: climbs %+.3f, drops %+.3f, leans %.3f  |  up on the "
              "bank (h >= %.1f m, peak %.2f m): climbs %+.3f, drops %+.3f, leans %.3f"
              % (pr["climbGrade"], pr["descentGrade"], pr["crossSlopeMax"], 3.0,
                 pr["bankPeakHeightM"], pr["bankClimbGrade"], pr["bankDescentGrade"],
                 pr["bankCrossSlopeMax"]))
    return True


def lane_stats(T: Terrain, boxes: list, wp: list) -> dict:
    """The same numbers the importer's `verify` block writes."""
    length = 0.0
    hmin = 1e9
    hmax = -1e9
    max_grade = 0.0
    min_clear = 1e9
    off_dirt = 0
    for i, p in enumerate(wp):
        x, z = float(p[0]), float(p[1])
        h = T.height(x, z)
        hmin = min(hmin, h)
        hmax = max(hmax, h)
        max_grade = max(max_grade, T.grade(x, z))
        if not (T.minX + 1.5 <= x <= T.maxX - 1.5 and T.minZ + 1.5 <= z <= T.maxZ - 1.5):
            off_dirt += 1
        for b in boxes:
            min_clear = min(min_clear, box_distance(b, x, z))
        if i:
            q = wp[i - 1]
            length += math.hypot(x - float(q[0]), z - float(q[1]))
    return {"length": length, "hmin": hmin, "hmax": hmax, "maxGrade": max_grade,
            # 999 is the "none in reach" sentinel build_one already uses for minCrushCarM and
            # minLowPropM: an empty wall list left 1e9, which read as a clearance in the JSON.
            "minClear": min(min_clear, 999.0), "minRadius": min_radius(wp), "offDirt": off_dirt}


def lane_profile(T: Terrain, wp: list, bank_h: float = 3.0) -> dict:
    """How the lane actually RIDES the dirt: the along-path grade and the cross-slope.

    `lane_stats.maxGrade` is the terrain's steepest LOCAL gradient at a waypoint, which on a bank
    is the fall line - the slope only the lane that drives straight up it has to pull. What a
    truck feels is the component ALONG the lane (the grade it climbs / drops) and the component
    ACROSS it (the lean that rolls it). Both are measured here from the resampled waypoints, and
    repeated for the part of the lane that is up on the raised bank (terrain >= `bank_h`), which
    is where the grade matters.
    """
    pts = [(float(p[0]), float(p[1])) for p in wp]
    n = len(pts)
    climb, desc, cross = 0.0, 0.0, 0.0
    b_climb, b_desc, b_cross, b_peak = 0.0, 0.0, 0.0, 0.0
    for i, (x, z) in enumerate(pts):
        a, b = pts[max(0, i - 1)], pts[min(n - 1, i + 1)]
        dx, dz = b[0] - a[0], b[1] - a[1]
        ln = math.hypot(dx, dz) or 1.0
        ux, uz = dx / ln, dz / ln
        d = 0.75
        gx = (T.height(x + d, z) - T.height(x - d, z)) / (2 * d)
        gz = (T.height(x, z + d) - T.height(x, z - d)) / (2 * d)
        along = gx * ux + gz * uz
        side = abs(gx * -uz + gz * ux)
        climb, desc, cross = max(climb, along), min(desc, along), max(cross, side)
        if T.height(x, z) >= bank_h:
            b_climb, b_desc = max(b_climb, along), min(b_desc, along)
            b_cross = max(b_cross, side)
            b_peak = max(b_peak, T.height(x, z))
    return {
        "climbGrade": round(climb, 3),
        "descentGrade": round(desc, 3),
        "crossSlopeMax": round(cross, 3),
        "bankClimbGrade": round(b_climb, 3),
        "bankDescentGrade": round(b_desc, 3),
        "bankCrossSlopeMax": round(b_cross, 3),
        "bankPeakHeightM": round(b_peak, 2),
        "bankNote": "the part of the lane more than %.1f m above the field (the raised bank)" % bank_h,
    }


def lane_jumps(T: "Terrain", floor: float, wp: list, thr: float = 0.30) -> list:
    """Every contiguous run of the lane whose dirt stands `thr` m above the modal floor.

    The proof that a racing line goes OVER a jump rather than beside it: what the truck's own
    centreline reads on the installed heightmap. Each run carries the apex (m above the floor),
    the waypoint it sits on, the run's length along the lane (waypoints are `step` m apart) and
    how many of those metres are above 0.5 m - a 1.7 m table-top and a 0.4 m ripple both read,
    and the numbers say which is which.
    """
    pts = [(float(p[0]), float(p[1])) for p in wp]
    if len(pts) < 2:
        return []
    step = sum(math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
               for i in range(1, len(pts))) / max(1, len(pts) - 1)
    out = []
    run = None
    for i, (x, z) in enumerate(pts):
        h = T.height(x, z) - floor
        if h >= thr:
            if run is None:
                run = {"i0": i, "apex": h, "at": [round(x, 2), round(z, 2)], "n": 0, "high": 0}
            run["n"] += 1
            if h > run["apex"]:
                run["apex"], run["at"] = h, [round(x, 2), round(z, 2)]
            if h >= 0.5:
                run["high"] += 1
        elif run is not None:
            run["i1"] = i - 1
            out.append(run)
            run = None
    if run is not None:
        run["i1"] = len(pts) - 1
        out.append(run)
    res = []
    for r in out:
        res.append({
            "apexAboveFloorM": round(r["apex"], 2),
            "apexAt": r["at"],
            "runM": round(r["n"] * step, 1),
            "metresAbove0p5M": round(r["high"] * step, 1),
            "from": [round(pts[r["i0"]][0], 2), round(pts[r["i0"]][1], 2)],
            "to": [round(pts[r["i1"]][0], 2), round(pts[r["i1"]][1], 2)],
        })
    return res


def lane_jump_rules(T: "Terrain", floor: float, wp: list, lane_width: float,
                    thr: float = 0.30, step: float = 0.25, grid_guard: float = 6.0,
                    min_run: float = 4.0, min_apex: float = 0.60, max_lap_frac: float = 0.5) -> list:
    """THE MANDATORY OBSTACLES OF ONE LANE, in arc-length metres — the runtime's `lanes[].jumps`.

    MONSTER JAM'S RULE (docs/MONSTER-JAM-RACING-RULES.md §2): the BKT tyres have to go up the ramp
    and into the two white lines; if BOTH FRONT TYRES do not make it between those lines the run
    is assessed a FIVE-SECOND PENALTY, added to the time at the finish, and it can happen more
    than once ("you could be assessed 10 seconds worth of penalties out here"). The lane cannot
    be asked to judge that without knowing WHERE its ramps are, so this emits the list.

    HOW IT IS MEASURED. It is the same 0.30 m threshold and the same 0.25 m walk that
    `lane_jumps()` / `lane_ramp_turns()` already use (the dirt under the lane's own centreline at
    or above `floor + 0.30 m`), re-walked with cumulative ARC LENGTH so each entry carries `s0`,
    `s1` and `apexS` in the `s` the runtime already projects a truck onto. `s1` is the far edge of
    the run: the penalty is judged when the truck's `s` passes it, so a truck that clips the toe
    and slides off the side is still caught, and one that lands past the ramp and drives on is the
    real "missed the ramp" case.

    THREE KINDS OF RUN ARE NOT AN OBSTACLE AND ARE NOT EMITTED (each one measured on a shipped
    layout, and each would otherwise fire on a truck that did nothing wrong):
      - the GRID PAD: a run that starts within `grid_guard` (6 m, a truck length) of the lap start.
        The trucks are PLACED there (`allegiant` s 0..2.5, `nashville` s 0..5.25, `tacoma`
        s 2.75..7.75 are the start pads of those tracks); you cannot miss the patch of dirt you
        are standing on. Fargo's north table-top starts at s 8.0 and IS kept.
      - the ARENA PAD: a run covering more than half the lap. `las-vegas-fs-mania`'s lane sits on
        the level's own 1.17 m arena pad, so its "run" is 122.2 m of a 122.24 m lap — that is the
        floor of the course, not a jump.
      - a RIPPLE / A WHOOP: a run shorter than `min_run` (4 m) or lower than `min_apex` (0.60 m)
        is not a ramp and has no painted lines to be inside. THIS FILTER IS WHERE THE MEASUREMENT
        EARNED ITS PLACE: `indy-2008-racing`'s six "jumps" per lane are its rim whoops (0.48-0.59 m
        high, 2.5-3.2 m long) and `atlanta-2009-racing`'s is a 0.68 m ridge 2.2 m long. Judged as
        mandatory ramps, indy's fired FOUR 5-second penalties on the SHIPPED AI in a single clean
        heat — it runs 1.65-1.86 m off its own centreline through the last two whoops (measured),
        which puts its outer front tyre 0.01-0.22 m outside a lane-edge line. A rule that fires on
        the shipped AI is a rule with the wrong definition, not a rule: neither track's racing line
        crosses a ramp at all, so both ship `jumps: []` and the rule is inert there.

    `halfWidthM` is the half-width of the JUDGED face: the lane's own `width / 2` (6.0 m -> 3.0 m).
    The real white-line spacing is not published, so the paint is modelled as the lane-wide face and
    the runtime requires BOTH FRONT TYRES (|lat| + TRUCK.track/2, 1.3589 m) inside it — the
    analytical equivalent of the confirmed rule. `faceM` is what the dirt itself measures at the
    apex (walking out along the normal until the ground drops 0.35 m below the apex), reported for
    the record only: it reads 0.5-14 m on the same tracks (an apex on a hillside measures 0.75 m on
    one side), so it is not a line anybody can judge.
    """
    pts = [(float(p[0]), float(p[1])) for p in wp]
    if len(pts) < 2:
        return []
    q = resample(pts, step)
    cum = [0.0]
    for i in range(1, len(q)):
        cum.append(cum[-1] + math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]))
    total = cum[-1]
    half = round(float(lane_width) / 2.0, 2)

    def face_at(ax: float, az: float, nx: float, nz: float, apex_h: float) -> float:
        """Half-width of the crest at the apex: out along the normal until the dirt drops 0.35 m."""
        def out(sign: float) -> float:
            d = 0.0
            while d < 14.0:
                d += 0.25
                if T.height(ax + sign * nx * d, az + sign * nz * d) - floor < apex_h - 0.35:
                    return d - 0.25
            return 14.0
        return round(min(out(1.0), out(-1.0)), 2)

    out = []
    i, n = 0, len(q) - 1
    while i <= n:
        if T.height(q[i][0], q[i][1]) - floor >= thr:
            j = i
            while j + 1 <= n and T.height(q[j + 1][0], q[j + 1][1]) - floor >= thr:
                j += 1
            s0, s1 = cum[i], cum[j]
            k = max(range(i, j + 1), key=lambda m: T.height(q[m][0], q[m][1]))
            apex_h = T.height(q[k][0], q[k][1]) - floor
            ax, az = q[k]
            a = q[max(0, k - 1)]
            c = q[min(n, k + 1)]
            dx, dz = c[0] - a[0], c[1] - a[1]
            ln = math.hypot(dx, dz) or 1.0
            nx, nz = dz / ln, -dx / ln
            if (s0 >= grid_guard - 1e-6 and (s1 - s0) >= min_run
                    and apex_h >= min_apex and (s1 - s0) <= total * max_lap_frac):
                out.append({
                    "s0": round(s0, 2),
                    "s1": round(s1, 2),
                    "apexS": round(cum[k], 2),
                    "apexM": round(apex_h, 2),
                    "halfWidthM": half,
                    "faceM": face_at(ax, az, nx, nz, apex_h),
                    "runM": round(s1 - s0, 2),
                    "from": [round(q[i][0], 2), round(q[i][1], 2)],
                    "to": [round(q[j][0], 2), round(q[j][1], 2)],
                    "apexAt": [round(ax, 2), round(az, 2)],
                })
            i = j + 1
        else:
            i += 1
    return out


# ------------------------------------------------- THE OUT-OF-LANE TURN ALLOWANCE ---
# THE ONE NUMBER THIS TOOL AND src/racing.ts MUST AGREE ON. The judge's out-of-lane threshold is
# no longer a constant: it is a function of how tight the lane is at each metre (`halfWidth + 2 m`
# on a straight, more in a corner — a racing line runs wide at the exit and cuts the apex on the
# inside, and the user's report was "you kinda have to go wide on them, or sometimes you can cut
# them a little short"). `src/racing.ts buildTurnAllowance()` computes it at lane load from the
# SHIPPED waypoints; the functions below are the same arithmetic in Python, so `verify` / this
# report can print the table the game actually enforces WITHOUT the racing.json files having to
# carry the array (they do not, and the 10 files that are not byte-stable on a rebuild stay
# untouched).
TURN_LOCK_RADIUS_M = 3.048 / math.tan(0.52)     # TRUCK.wheelbase / tan(TRUCK.frontSteer) = 5.32 m
OUT_OF_LANE_MARGIN_M = 2.0                      # src/racing.ts OUT_OF_LANE_MARGIN_M
TURN_ALLOW_DS = 0.5                             # src/racing.ts TURN_ALLOW_DS
_CURV_SPAN = 2.0                                # AI_TUNING.curvSpan
_CURV_SMOOTH = 1.0                              # AI_TUNING.curvSmooth
_CURV_MIN_RADIUS = 2.6                          # AI_TUNING.minRadius


def _runtime_path(wp: list, laps: int = 1, closed: bool = None) -> tuple:
    """`buildLaneRuns()`'s path: the closed decision, the closing segment, the lap unroll."""
    pts = [(float(p[0]), float(p[1])) for p in wp]
    lap = [(a[0], a[1]) for a in pts]
    lap_len = sum(math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
                  for i in range(1, len(pts)))
    if closed is None:
        gap = math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1])
        closed = gap < max(6.0, lap_len * 0.08)
    base = list(lap)
    if closed and math.hypot(base[0][0] - base[-1][0], base[0][1] - base[-1][1]) > 1e-3:
        base = base + [base[0]]
    n = max(1, int(laps)) if closed else 1
    full = list(base)
    for _ in range(1, n):
        full = full + (base[1:] if closed else base)
    cum = [0.0]
    for i in range(1, len(full)):
        cum.append(cum[-1] + math.hypot(full[i][0] - full[i - 1][0], full[i][1] - full[i - 1][1]))
    return full, cum, cum[-1], closed, n


def _point_at(pts: list, cum: list, total: float, s: float) -> tuple:
    s = min(max(s, 0.0), total)
    k = 1
    while k < len(cum) - 1 and cum[k] < s:
        k += 1
    seg = cum[k] - cum[k - 1]
    t = 0.0 if seg <= 1e-9 else (s - cum[k - 1]) / seg
    return (pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t,
            pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t)


def lane_turn_allowance(wp: list, lane_width: float = 6.0, laps: int = 1, closed: bool = None) -> dict:
    """THE OUT-OF-LANE ALLOWANCE ALONG ONE LANE, exactly as `src/racing.ts buildTurnAllowance()`
    computes it: `halfWidth + 2.0 + swing(R)` where `swing = min(halfWidth, halfWidth * Rv / R)`,
    R from the lane model's own curvature (0.5 m samples, Menger over +-2 m, moving average over
    +-1 m, two passes, clamped to 1/minRadius 2.6 m) and Rv the truck's full-lock radius 5.32 m.

    Returns {ds, base, max, allow[], corners[]}; `corners` are the s ranges where the swing is
    worth >= 5 cm, with the tightest radius in each. Read-only: nothing here touches a file.
    """
    pts, cum, total, is_closed, n_laps = _runtime_path(wp, laps, closed)
    ds = TURN_ALLOW_DS
    hw = float(lane_width) / 2.0
    base = hw + OUT_OF_LANE_MARGIN_M
    n = max(3, int(math.ceil(total / ds)) + 1)
    xs = [0.0] * n
    zs = [0.0] * n
    for i in range(n):
        xs[i], zs[i] = _point_at(pts, cum, total, min(total, i * ds))
    span = max(1, int(round(_CURV_SPAN / ds)))
    k = [0.0] * n
    for i in range(n):
        a, b = max(0, i - span), min(n - 1, i + span)
        abx, abz = xs[i] - xs[a], zs[i] - zs[a]
        bcx, bcz = xs[b] - xs[i], zs[b] - zs[i]
        acx, acz = xs[b] - xs[a], zs[b] - zs[a]
        den = math.hypot(abx, abz) * math.hypot(bcx, bcz) * math.hypot(acx, acz)
        k[i] = (-2.0 * (abx * bcz - abz * bcx)) / den if den > 1e-6 else 0.0
    sm = max(1, int(round(_CURV_SMOOTH / ds)))
    for _ in range(2):
        acc = [0.0] * n
        for i in range(n):
            lo, hi = max(0, i - sm), min(n - 1, i + sm)
            acc[i] = sum(k[lo:hi + 1]) / (hi - lo + 1)
        k = acc
    kmax = 1.0 / max(1.0, _CURV_MIN_RADIUS)
    allow = []
    for i in range(n):
        ak = min(kmax, abs(k[i]))
        allow.append(base + min(hw, hw * TURN_LOCK_RADIUS_M * ak))
    # the s ranges where the swing is worth naming
    corners = []
    start = -1
    for i in range(n + 1):
        over = i < n and allow[i] > base + 0.05
        if over and start < 0:
            start = i
        elif not over and start >= 0:
            seg = allow[start:i]
            j = start + seg.index(max(seg))
            corners.append({
                "s0": round(start * ds, 2), "s1": round((i - 1) * ds, 2),
                "maxAllowM": round(max(seg), 2), "atS": round(j * ds, 2),
                "minR": round(1.0 / abs(k[j]), 2) if abs(k[j]) > 1e-9 else None,
            })
            start = -1
    return {"ds": ds, "base": round(base, 2), "max": round(max(allow), 2), "allow": allow,
            "corners": corners, "length": round(total, 2), "closed": is_closed, "laps": n_laps}


def report_allowance(tracks=None) -> int:
    """`allowance` command: print the out-of-lane allowance table the RUNTIME will judge with.

    Reads the SHIPPED racing.json files (never writes): this is the audit trail for the rule, so
    it must print what ships, not what the spec table would build.
    """
    ids = list(tracks) if tracks else sorted(
        d for d in os.listdir(TRACKS) if os.path.isfile(os.path.join(TRACKS, d, "racing.json")))
    print("%-27s %-4s %7s %7s %7s %7s  %s" %
          ("track", "lane", "len", "straight", "max", "worstR", "corners (s0..s1 @ max, R)"))
    for tid in ids:
        doc = load_json(tid, "racing.json")
        if not doc:
            print("%-27s (no racing.json)" % tid)
            continue
        for li, lane in enumerate(doc.get("lanes", [])):
            a = lane_turn_allowance(lane["waypoints"], float(lane.get("width", 6.0)),
                                    int(doc.get("laps", 1)), lane.get("closed"))
            worst = min((c["minR"] for c in a["corners"] if c["minR"]), default=None)
            cs = " ".join("%.0f..%.0f@%.2f%s" % (c["s0"], c["s1"], c["maxAllowM"],
                                                 (",R%.1f" % c["minR"]) if c["minR"] else "")
                          for c in a["corners"])
            print("%-27s %-4d %7.1f %7.2f %7.2f %7s  %s" %
                  (tid, li, a["length"], a["base"], a["max"],
                   ("%.2f" % worst) if worst else "-", cs or "(straight all the way)"))
    return 0


def corner_arc_boxes(o: dict, dx: float = 0.0, dz: float = 0.0) -> list:
    """The four CORNER-ARC regions of an oval, as (x0, x1, z0, z1) plan boxes.

    A rounded rectangle is STRAIGHT everywhere except inside these four quarter-discs, so a
    point of a lane inside one of them is IN A TURN and a point outside all four is ON A
    STRAIGHT. This is read off the authored a0/a1/s1/s2/R rather than off a heading flag, which
    is what lets the ramp report say "this crossing is on the straight, 4.0 m past the corner"
    instead of only "the loop is straight here". Lane 1's boxes are shifted with its lane.
    """
    a0, a1 = float(o["a0"]) + dx, float(o["a1"]) + dx
    s1, s2 = float(o["s1"]) + dz, float(o["s2"]) + dz
    R = float(o["R"])
    return [(a0 - R, a0, s1, s1 + R), (a0 - R, a0, s2 - R, s2),
            (a1, a1 + R, s1, s1 + R), (a1, a1 + R, s2 - R, s2)]


def lane_ramp_turns(T: "Terrain", floor: float, wp: list, boxes: list,
                    thr: float = 0.15, step: float = 0.25) -> dict:
    """WHERE ALONG THE LAP each ramp is crossed, and how much STRAIGHT it has either side.

    The user's rule for an arena oval is "hit the ramps on the straights, not in the turns", and
    a heading flag cannot prove it: a 12 m corner's heading has already settled 3 m past the arc
    and the ramp's toe can still be inside the truck's wheelbase. So this walks the lane at
    `step` m, marks every sample inside a corner arc (`corner_arc_boxes`), and reports for every
    run of dirt at or above `thr` m: the apex, the arc position `sAlongLapM`, whether the run is
    in a TURN or on a STRAIGHT, and the metres of straight between the corner arc and the run
    (`straightBeforeM` / `straightAfterM`). A run that overlaps an arc reports `inTurn: true`,
    which is the failure this exists to catch.
    """
    pts = [(float(p[0]), float(p[1])) for p in wp]
    if len(pts) < 4:
        return {"arcsM": [], "runs": []}
    q = resample(pts, step)
    cum = [0.0]
    for i in range(1, len(q)):
        cum.append(cum[-1] + math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]))
    total = cum[-1]

    def in_turn(x: float, z: float) -> bool:
        for x0, x1, z0, z1 in boxes:
            if x0 <= x <= x1 and z0 <= z <= z1:
                return True
        return False

    arcs = []
    i, n = 0, len(q) - 1
    while i < n:
        if in_turn(q[i][0], q[i][1]):
            j = i
            while j + 1 < n and in_turn(q[j + 1][0], q[j + 1][1]):
                j += 1
            arcs.append((cum[i], cum[j]))
            i = j + 1
        else:
            i += 1

    runs = []
    i = 0
    while i < n:
        if T.height(q[i][0], q[i][1]) - floor >= thr:
            j = i
            while j + 1 < n and T.height(q[j + 1][0], q[j + 1][1]) - floor >= thr:
                j += 1
            k = max(range(i, j + 1), key=lambda m: T.height(q[m][0], q[m][1]))
            s0, s1 = cum[i], cum[j]
            # the walk wraps round a CLOSED lap: the arc "before" the run may be the last one
            before = [hi for lo, hi in arcs if hi <= s0 + 1e-6]
            prev_end = max(before) if before else (arcs[-1][1] - total)
            after = [lo for lo, hi in arcs if lo >= s1 - 1e-6]
            next_start = min(after) if after else (arcs[0][0] + total)
            apex_turn = in_turn(q[k][0], q[k][1])
            overlaps = any(in_turn(q[m][0], q[m][1]) for m in range(i, j + 1))
            roll = 0.0
            if 0 < k < len(q) - 1:
                ax, az = q[k - 1]
                bx, bz = q[k + 1]
                dx, dz = bx - ax, bz - az
                ln = math.hypot(dx, dz) or 1.0
                nx, nz = dz / ln, -dx / ln
                half = 1.3589                       # TRUCK.track / 2, the two wheel lines
                x, z = q[k]
                roll = abs((T.height(x - nx * half, z - nz * half) -
                            T.height(x + nx * half, z + nz * half)) / (2.0 * half))
            runs.append({
                "apexAboveFloorM": round(T.height(q[k][0], q[k][1]) - floor, 2),
                "apexAt": [round(q[k][0], 2), round(q[k][1], 2)],
                "sAlongLapM": round(cum[k], 1),
                "inTurn": bool(overlaps),
                "apexInTurn": bool(apex_turn),
                "straightBeforeM": round(s0 - prev_end, 2),
                "straightAfterM": round(next_start - s1, 2),
                "runM": round(s1 - s0, 2),
                "from": [round(q[i][0], 2), round(q[i][1], 2)],
                "to": [round(q[j][0], 2), round(q[j][1], 2)],
                "crestRollM": round(roll, 3),
            })
            i = j + 1
        else:
            i += 1
    return {"arcsM": [[round(a, 1), round(b, 1)] for a, b in arcs], "runs": runs}


def box_distance(b: dict, x: float, z: float) -> float:
    """Distance from (x, z) to a prop's plan box (negative inside)."""
    c, s = math.cos(b["yaw"]), math.sin(b["yaw"])
    dx, dz = x - b["x"], z - b["z"]
    lx = c * dx + s * dz
    lz = -s * dx + c * dz
    ox = abs(lx) - b["sx"] / 2.0
    oz = abs(lz) - b["sz"] / 2.0
    if ox <= 0 and oz <= 0:
        return max(ox, oz)
    return math.hypot(max(ox, 0.0), max(oz, 0.0))


def min_radius(wp: list, ds: float = 2.5) -> float:
    """Smallest corner radius of the polyline (the AI's 3-point stencil, ds either side)."""
    pts = [(float(p[0]), float(p[1])) for p in wp]
    if len(pts) < 4:
        return 999.0
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    total = cum[-1]
    if total < 3 * ds:
        return 999.0

    def at(s: float):
        s = min(max(s, 0.0), total)
        k = 1
        while k < len(cum) - 1 and cum[k] < s:
            k += 1
        seg = cum[k] - cum[k - 1]
        t = 0.0 if seg <= 1e-9 else (s - cum[k - 1]) / seg
        return (pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t,
                pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t)

    best = 1e9
    s = ds
    while s <= total - ds:
        ax, az = at(s - ds)
        bx, bz = at(s)
        cx, cz = at(s + ds)
        lab = math.hypot(bx - ax, bz - az)
        lbc = math.hypot(cx - bx, cz - bz)
        lac = math.hypot(cx - ax, cz - az)
        area2 = abs((bx - ax) * (cz - az) - (cx - ax) * (bz - az))
        if area2 > 1e-7 and lab > 1e-6 and lbc > 1e-6 and lac > 1e-6:
            best = min(best, (lab * lbc * lac) / (2.0 * area2))
        s += 0.25
    return best if best < 1e8 else 999.0


# --------------------------------------------------------------------------- laying a lane
#
# A lane is defined the way a track builder draws one: from the grid pose, a list of straight
# runs and turns of an explicit radius (see `turtle_path`). Every arc is a true circular arc, so
# the corner radii in `verify` are the radii that were authored, not an artefact of the
# sampling - and the route is a racing line, not a polygon drawn round the props.


def turtle_path(pose: tuple, cmds: list, step: float = 0.25) -> list:
    """Lay a lane the way a track builder does: straight runs and arcs of an explicit radius.

    pose : (x, z, headingDeg) - the engine's yaw convention (0 = +Z, 90 = +X, 180 = -Z)
    cmds : [("S", metres), ("T", headingChangeDeg, radiusM), ...]; a positive heading change
           turns the way the game's own yaw numbers go (0 -> 90 -> 180 -> 270), so the list
           below reads exactly like the headings in racing.json.
    Every arc is a true circular arc of exactly that radius, which is what makes the corner
    radii in `verify` trustworthy instead of a property of the sampling.
    """
    x, z, h = float(pose[0]), float(pose[1]), float(pose[2])
    pts = [(x, z)]
    for cmd in cmds:
        if cmd[0] == "S":
            d = float(cmd[1])
            n = max(1, int(math.ceil(d / step)))
            for _ in range(n):
                hx = math.radians(h)
                x += math.sin(hx) * (d / n)
                z += math.cos(hx) * (d / n)
                pts.append((x, z))
        elif cmd[0] == "T":
            ang = float(cmd[1])
            r = float(cmd[2])
            if r <= 0.0 or abs(ang) < 1e-6:
                continue
            n = max(2, int(math.ceil(abs(math.radians(ang)) * r / step)))
            da = ang / n
            for _ in range(n):
                hx = math.radians(h + 0.5 * da)           # midpoint heading of the step
                x += math.sin(hx) * abs(math.radians(da)) * r
                z += math.cos(hx) * abs(math.radians(da)) * r
                h += da
                pts.append((x, z))
        else:
            raise ValueError("unknown lane command %r" % (cmd,))
    return pts


def resample(pts: list, step: float = 2.0) -> list:
    """Re-space an open polyline to `step` metres, keeping the first and last point exactly."""
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    total = cum[-1]
    if total < step:
        return [pts[0], pts[-1]]
    n = max(1, int(round(total / step)))
    out = []
    k = 1
    for j in range(n + 1):
        s = total * j / n
        while k < len(cum) - 1 and cum[k] < s:
            k += 1
        seg = cum[k] - cum[k - 1]
        t = 0.0 if seg <= 1e-9 else (s - cum[k - 1]) / seg
        out.append((pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t,
                    pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t))
    out[0] = pts[0]
    out[-1] = pts[-1]
    return out


def mirror_points(pts: list, axis: str, at: float) -> list:
    """Mirror a plan polyline about the plane x = at or z = at."""
    if axis == "x":
        return [(-x + 2.0 * at, z) for x, z in pts]
    return [(x, -z + 2.0 * at) for x, z in pts]


def offset_points(pts: list, d: float) -> list:
    """Offset a plan polyline sideways by `d` metres: positive d = the driver's RIGHT.

    This is how a real two-lane stadium race is laid out: TWO LANES SIDE BY SIDE on the SAME
    course, `d` metres apart centre to centre, the second lane the first one shifted along its
    own normal. On a field that is 54 m deep (atlanta-25) or that has a 55 x 46 m prop in the
    middle (atlanta-2009) a mirror pair of circuits 30 m apart does not fit; two lanes 8 m
    apart do, and the two trucks then race wheel to wheel the whole way round.
    """
    n = len(pts)
    out = []
    for i, (x, z) in enumerate(pts):
        a = pts[max(0, i - 1)]
        b = pts[min(n - 1, i + 1)]
        dx, dz = b[0] - a[0], b[1] - a[1]
        L = math.hypot(dx, dz) or 1.0
        rx, rz = dz / L, -dx / L                  # the driver's right (see the module's yaw frame)
        out.append((x + rx * d, z + rz * d))
    return out


def rotate_closed(pts: list, frac: float) -> list:
    """Start a CLOSED polyline `frac` of the way round instead of at its first point.

    A Monster Jam two-truck race starts the trucks on OPPOSITE SIDES of the track, not side by
    side on one line: lane 1 is the SAME closed loop driven from the far side, so its waypoints
    are the loop rotated half a lap (`frac` 0.5) and it still ends on its own first point. The
    returned polyline is re-spaced to the same 2 m step as lane 0 and its last point is exactly
    its first, so `closed: true` still means what it says.
    """
    if not pts or frac % 1.0 == 0.0:
        return list(pts)
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    total = cum[-1]
    if total <= 0.0:
        return list(pts)
    s = (frac % 1.0) * total
    k = 1
    while k < len(cum) - 1 and cum[k] < s:
        k += 1
    seg = cum[k] - cum[k - 1]
    t = 0.0 if seg <= 1e-9 else (s - cum[k - 1]) / seg
    sx = pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t
    sz = pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t
    out = [(sx, sz)]
    n = len(pts) - 1                          # pts[n] closes the loop: it IS pts[0]
    for i in list(range(k, n)) + list(range(0, k)):
        if math.hypot(pts[i][0] - sx, pts[i][1] - sz) < 1e-6:
            continue
        out.append(pts[i])
    out.append((sx, sz))
    return out


def heading_of(a, b) -> float:
    """The engine's yaw (0 = +Z, 90 = +X), i.e. atan2(dx, dz) in degrees."""
    return math.degrees(math.atan2(b[0] - a[0], b[1] - a[1]))


def heading360(a, b) -> float:
    """`heading_of` wrapped to [0, 360). A rounding slip just under zero comes back as 360.0
    through the modulo (0 deg is what it means), so anything within 0.05 deg of a full turn is
    reported as 0.0 - a lane start of 360.0 deg reads like a different heading in the JSON."""
    h = (heading_of(a, b) + 360.0) % 360.0
    return 0.0 if h >= 359.95 else h


# --------------------------------------------------------------------------- the two layouts
#
# The two routes, as turtle commands from the level's own grid pose. Everything else is the
# level's own data: the start gate position and heading, the mirror plane, the checkpoint doors,
# the drivable dirt and the props all come from the files, so a re-import of the same level
# reproduces the same field.

LAYOUTS = {
    # ------------------------------------------------------------------ the 2026-12 import batch #3
    # THE FIVE RACING LAYOUTS THAT SHIPPED WITH NO racing.json (World Finals 18 / 20 / 24, US Bank
    # Minneapolis 2026, Birmingham 2027) - RACE was off at all five venues. NONE of the five levels
    # carries a DragTriggers group, so there is no start gate, mirror plane or checkpoint door to
    # read: every route below is authored from the imported terrain (a 1 m drivability scan of
    # relief <= 0.40 m over the modal floor, local grade <= 0.22, 2.4 m off every standing prop and
    # 1.6 m off every crush car) and the lanes are then measured back in `verify`.
    #
    # WORLD FINALS 24 (Monster_Jam_World_Finals_24.zip). AUTHORED TO THE WORLD FINALS 25 SHAPE, on
    # the owner's instruction "WF 24 racing should be almost identical in route to WF 25": the two
    # grids in the EAST corners of the field, a long straight WEST, two corners with the SECOND one
    # CLIMBING THE WEST BANK, then the return leg back EAST over the central table-top to a FINISH
    # on the back straight - and lane 1 the mirror image about the field's symmetry plane.
    #
    # WHAT THE FLOOR IS (measured): bounds x -90..66, z -34.5..42, modal floor 1.17 m (313 x 154
    # samples at 0.5 m), drivable dirt to x -87..61.5 / z -30..38. The symmetry plane is z = 3.5 -
    # h(x,z) - h(x, 7-z) over 9425 points: RMS 0.034 m, max 0.61 m, where the old spec's z = 3.0
    # reads RMS 0.384 m / max 8.24 m (half a metre off the level's own plane, and a mirror pair has
    # to land on symmetric dirt). Its WEST BANK is World Finals 25's feature: a 10.56 m crest at
    # x -86..-84 (9.4 m above the floor, running N-S from z -24 to 30), a clean ramp face from
    # x -52 up to the crest with a 0.38-0.42 fall line and a 2.37 m shelf at its foot (x -66..-44,
    # z -1..7) - WF25's bank is 10.19 m with a 0.40-0.44 fall line. THE CENTRAL RELIEF the return
    # leg crosses is a 3.09 m table-top, flat from x -26 to -16, with a 0.21-0.30 climb off the
    # floor at x -33..-27 and a 0.10 grade descent from x -15 to +6. The rest of the floor is the
    # three island groups (x -31.5..9.5 / 18.5..32.5 south and north of the plane) and two 1.78 m
    # tables at the east end (x 56.5..59.5) - which is why the two long E-W bands (z -30..-21 and
    # z 30..38) are the only full-length straights on the level.
    # THE GRIDS: WF25's two east corners are dead flat; WF24's are not. Swept over the tyre
    # envelope (9 samples, 4.7 x 3.8 m) the flattest MIRROR PAIR in the two east corners is
    # (55.5, -27.5) / (55.5, 34.5) at 0.14 / 0.25 m - both inside the 0.35 m flat-grid rule, 4.5 m
    # inside the east dirt edge and clear of the 1.78 m tables. The 11 crush cars (3 at the east
    # edge x 58-64, 4 on the bank, 4 on the east islands) are all outside the lanes.
    "world-finals-24-racing": {
        "mirror": ("z", 3.5),
        # 7.0 m of paint: the corridor at the straight is 10 m (dirt edge z -30.5 to the island toe
        # at z -20.5) and WF25 carries 7.17. The jump rule judges the FRONT TYRES (+-1.3589 m)
        # against halfWidth = lane_width/2, so the old 6.0 m lane left the AI 1.64 m of centreline
        # margin at a ramp exit and a fast heat booked a 5 s missed-ramp there.
        "lane_width": 7.0,
        "pose": (55.5, -27.5, 270.0),
        "cmds": [("S", 117.5), ("T", 90.0, 16.0), ("T", 90.0, 10.0), ("S", 110.0)],
        "start_line": {"a": [55.5, -27.5], "b": [55.5, 34.5], "headingDeg": 270.0, "width": 68.0,
                       "from": ["authored"]},
        "finish_line": {"a": [42.0, 8.5], "b": [42.0, -1.5], "headingDeg": 90.0, "width": 22.0},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "route": "World Finals 24 Racing (Monster_Jam_World_Finals_24.zip): the World Finals 25 "
                 "route, re-authored on this level's own terrain. A 156 x 76 m floor (x -90..66, "
                 "z -34.5..42, modal floor 1.17 m, drivable dirt x -87..61.5 / z -30..38) with a "
                 "10.56 m WEST BANK (crest x -86..-84, N-S z -24..30, ramp face from x -52, fall "
                 "line 0.38-0.42), a 3.09 m CENTRAL TABLE-TOP on the mirror plane (flat x -26..-16, "
                 "spanning x -31.5..9.5 / z -20.5..27.5) and two 1.78 m tables at the east end. "
                 "THE TWO GRIDS SIT IN THE EAST CORNERS, ONE EACH SIDE: lane 0 at (55.5, -27.5) "
                 "heading WEST, lane 1 the mirror about z 3.5 at (55.5, 34.5) - 62 m apart, an "
                 "authored start line across both (this level has no DragTriggers at all). Lane 0: "
                 "117.5 m of straight west along z -27.5 down the clean south band, a 16 m radius "
                 "90 degree corner, a 10 m radius 90 degree corner CLIMBING THE WEST BANK to "
                 "(-78, -11.5) - 7.37 m above the field, i.e. 6.2 m above the 1.17 m floor, on the "
                 "level's own bank (along-path climb 0.295, lane heading north across the fall "
                 "line) - then EAST along z -1.5 down off the bank, over the CENTRAL TABLE-TOP "
                 "(apex 3.09 m at x -26..-16) and FINISH on the back straight at (42, -1.5). Lane "
                 "1 is the exact mirror about z 3.5: its straight is at z 34.5, its bank climb at "
                 "(-78, 18.5), its return leg at z 8.5 and its finish at (42, 8.5). MEASURED: "
                 "lanes 268.30 / 268.29 m (congruent to 1 cm - the mirror makes them so), 135 "
                 "waypoints each, min radius 9.05 / 8.97 m against the 5.32 m truck lock and the "
                 "8.0 m target, 0 off-dirt both lanes, terrain 1.17-7.37 / 1.14-7.37 m, "
                 "along-path climb +0.295 / drop -0.322 / lean 0.394 on BOTH lanes (the terrain's "
                 "own fall line is 0.394), crush-car clearance 2.94 / 2.31 m, 999 solid-prop "
                 "clearance (propCount 0 - the level places no standing prop), grids 0.14 / 0.25 m "
                 "of tyre-envelope relief (src/racing.ts's own gridSlot reads 0.197 / 0.27, shift 0: "
                 "the authored slots are kept, no walk to flat), lanes 10.0 m apart at the closest "
                 "and 62.0 m at the "
                 "grids. verify.laneJumps finds the two features the route is meant to cross: "
                 "6.22 m over a 60.1 m run with its apex at (-78, -12) (the west bank) and 1.94 m "
                 "over a 36.0 m run with its apex at (-18, -1.5) (the central table-top). WHERE IT "
                 "STILL DIFFERS FROM WF25: the lap is 268.3 m against 273.7 m because WF24's bank "
                 "is 8 m closer to the east end; the corner radii are 16 + 10 rather than WF25's "
                 "14 + 10 because WF24's bank top is narrower, so the climb needs the wider entry "
                 "to stay 2.9 m clear of the level's own crush car on the bank shoulder at "
                 "(-72.9, -14.2); and the grids carry 0.14 / 0.25 m of relief against WF25's "
                 "0.002 / 0.007 m (WF24's east corners are not dead flat).",
    },
    # WORLD FINALS 20 (WorldFinals20Racing.zip). NO LONGER AN OVAL: the user's instruction is
    # "WF 20 racing should not be an overall. You start on top of the hill then mirror image all
    # the way", and the level agrees - its own racing photos show TWO START GANTRIES side by side
    # on the crest of a raised start hill, one truck under each, then a broad descent. So this is
    # a MIRROR PAIR that GRIDS ON THE HILLTOP. Measured geometry the route is built on:
    #   - floor 91 x 75 m at a 0.00 m modal floor (the drivable dirt runs x 28..182, z 56..130);
    #   - the middle mound is x 104..144, z 68..118. Its FLAT TOP is the 2.00 m shelf at
    #     x 124..136, z 84..88 (north) and z 98..102 (south) - 0.005 m of relief under a truck's
    #     9-sample tyre envelope, which is where the grid goes. On top of it stands a 4.58 m peak
    #     at (132, 92..96) whose fall line is 1.16 GRADE: a wall, not a ramp. No truck can grid
    #     or drive the crest (relief over the tyre envelope reads > 2 m there), so the grid is put
    #     on the flat shelf 8 m off the peak - as close to the top as the hill can be descended;
    #   - the mound's own flanks: the WEST one is a long gentle ramp (2.00 m down to 0.00 over
    #     18 m, along-path grade 0.155) and the EAST one is the steep chute (2.00 m in 8-9 m,
    #     fall line 0.388);
    #   - its symmetry plane is z = 93.42: scanning h(x,z) - h(x, 2c-z) over x 84..170,
    #     z 57..131 gives rms 0.344 / 0.330 / 0.321 / 0.319 / 0.324 at c = 92.8 / 93.0 / 93.2 /
    #     93.42 / 93.6, and 93.42 is also the level's own stadium + spawn centre (z 93.418);
    #   - 10 prop placements, of which 8 are container_01_b buried at y -9.8 (x 172..178) and 2
    #     are wheelloader buckets at (182.7, 127.4) and (179.3, 130.7): nothing stands anywhere
    #     near either lane, and the level places 0 crush cars.
    # COURSE (lane 0; lane 1 is the exact mirror about z 93.42): grid on the shelf at
    # (133, 86) heading EAST, U-turn - 9 m across the shelf then DOWN the steep east chute, a
    # 12 m radius 180 deg sweeper at the east end (apex x 167.0), 65 m west along the north band
    # (z 62), a 12 m radius sweeper at the west end (apex x 78.0), then 34 m east along z 86 UP
    # the gentle west ramp to the FINISH back on the hilltop at (124, 86). Lane 1 grids at
    # (133, 100.84), uses the south band (z 124.84) and finishes at (124, 100.84): the two grid
    # slots are 14.84 m apart, side by side under the two gantries of the photo.
    # MEASURED: lanes 196.31 / 196.31 m, h 0.00..2.00 m, fall-line grade 0.388 / 0.389, along-path
    # drop -0.388 / climb +0.155, cross-slope 0.089 / 0.118, min radius 10.53 / 10.53 m,
    # 46.06 / 15.84 m clear of the nearest standing prop, 0 off-dirt waypoints. (It replaces the
    # ARENA OVAL that used to ring the mound - closed lap 203.3 m, straights at x 99 / 150,
    # grids half a lap apart - which is what "should not be an overall" turned down.)
    "world-finals-20-racing": {
        "mirror": ("z", 93.42),
        "mirror_note": "the mound's and the level's own symmetry plane. h(x,z) - h(x, 2c-z) over "
                       "x 84..170, z 57..131: rms 0.344 (c 92.8), 0.330 (93.0), 0.321 (93.2), "
                       "0.319 (93.42), 0.324 (93.6); 93.42 is also the level's stadium + spawn "
                       "centre (z 93.418), and both lanes measure the same length to the "
                       "centimetre (196.31 m) and the same height range (0.00..2.00 m), which is "
                       "the proof the reflection lands on identical terrain",
        "lane_width": 6.0,
        "pose": (133.0, 86.0, 90.0),
        "cmds": [("S", 22.0), ("T", 180.0, 12.0), ("S", 65.0), ("T", 180.0, 12.0), ("S", 34.0)],
        "start_line": {"a": [133.0, 86.0], "b": [133.0, 100.84], "headingDeg": 90.0, "width": 24.84,
                       "from": ["authored"]},
        "finish_line": {"a": [124.0, 86.0], "b": [124.0, 100.84], "headingDeg": 90.0, "width": 24.0},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "route": "World Finals 20 Racing (WorldFinals20Racing.zip): a MIRROR two-lane course that "
                 "STARTS ON TOP OF THE MIDDLE HILL - the shape the level's own racing photos show "
                 "(two separate start gantries side by side on the crest, one truck under each, "
                 "then a broad descent chute) and what the user asked for (\"you start on top of "
                 "the hill then mirror image all the way\"). THE HILL, MEASURED: the floor is "
                 "91 x 75 m at a 0.00 m modal floor and the mound is x 104..144, z 68..118, with "
                 "a flat 2.00 m top shelf at x 124..136, z 84..88 and z 98..102 (0.005 m of "
                 "relief under a truck's tyre envelope) and a 4.58 m peak at (132, 92..96) on top "
                 "of it. That peak's fall line is 1.16 GRADE and the relief under a grid slot "
                 "there is over 2 m, so the crest itself cannot be gridded or driven: the two "
                 "trucks start on the flat shelf 8 m below the peak, which is as close to the top "
                 "as the hill can be descended. The mound's symmetry plane is z = 93.42 (terrain "
                 "rms 0.319 m over x 84..170, the best of 92.8..93.6, and the level's own stadium "
                 "+ spawn centre is z 93.418), so lane 1 is lane 0's EXACT MIRROR about it. THE "
                 "COURSE: both grids on the shelf at (133, 86) and (133, 100.84), 14.84 m apart, "
                 "both heading 90; 9 m across the shelf, then DOWN the mound's east flank - the "
                 "steep chute, 2.00 -> 0.00 m in 8 m, fall line 0.388 - a 12 m radius 180 deg "
                 "sweeper at the east end (apex x 167.0, z 74.8), 65 m west along the north band "
                 "at z 62, a 12 m radius sweeper at the west end (apex x 78.0, z 74.7), then 34 m "
                 "east along z 86 UP the mound's gentle west ramp (0.00 -> 2.00 m over 16 m, "
                 "climb +0.155) to the FINISH back on the hilltop at (124, 86), 9 m west of the "
                 "start line. Lane 1 does the same about z 93.42: grid (133, 100.84), south band "
                 "at z 124.84, sweeper apexes at z 112.1, finish (124, 100.84). MEASURED: lanes "
                 "196.31 / 196.31 m (congruent to 1 cm), h 0.00..2.00 m, fall-line grade 0.388 / "
                 "0.389 (the descent), along-path drop -0.388, climb +0.155, cross-slope 0.089 / "
                 "0.118, min radius 10.53 / 10.53 m against the 5.32 m truck lock, 46.06 / 15.84 "
                 "m clear of the nearest standing prop, 0 off-dirt waypoints, the two lanes never "
                 "closer than 14.84 m, grid relief 0.005 / 0.033 m (a flat grid, no slope flag). "
                 "The one mandatory-obstacle entry per lane is the closing hill climb (s "
                 "182.5..196.3, 2.00 m apex, 3.0 m half-width); the hilltop start run is dropped "
                 "by the grid guard, as the dirt a truck is standing on cannot be missed. Nothing "
                 "stands in the way: 10 prop placements, 8 container_01_b buried at y -9.8 "
                 "(x 172..178) and 2 wheelloader buckets at x 179..183, and 0 crush cars. This "
                 "REPLACES the ARENA OVAL that used to ring the mound (closed lap 203.3 m, "
                 "straights at x 99 / 150, grids half a lap apart), which the user turned down.",
    },
    # WORLD FINALS 18 (WorldFinals18Racing.zip) - RE-AUTHORED. The previous entry laid its loop
    # at x 520..564, z -30..78, which is 60-100 m OFF THE MAP: the imported terrain is
    # x 214.6..458.5, z 28.6..160.9 (272 x 148 cells at 0.90 m) and `verify` reads EVERY waypoint
    # off-dirt (159 / 137). The truck spawned on the flat y-0 safety box in empty space, so the
    # race never ran - that is the "completely broken" report.
    # THE REAL FLOOR (measured off terrain.json, modal floor 0.00 m): dirt x 265..455, z 31..159,
    # dead-flat bowl - the drivable flat is x 272..428, z 45..143 - with ONE sculpted island in
    # the middle (x 288.4..373.0, z 67.3..120.4, apex 3.50 m at (343.3, 91.6)), an 11.7 x 69.3 m
    # jump shelf east of it (x 389.2..400.9, z 60.1..129.4, 0.41 m shelf carrying a 1.91 m
    # table-top at z 91.6..97.9 and the level's container1.dae at (393.9, 93.4)), a 1.64 m ridge
    # on the west dirt edge (x 260.5..265.9, z 69.1..119.5) and the stadium bowl rising to 5.47 m
    # all round (north z < 44, south z > 146, east x > 430).
    # THE LEVEL'S OWN LANES: two mirror-symmetric pyrotechnic boxes (BeamNGTrigger fire_trigger1/2)
    # span z 56.38..64.88 on the north straight and z 122.90..131.40 on the south, i.e. exactly
    # two 4.2 m lanes at z 58.5 + 62.7 and z 125.0 + 129.2 - the 4.2 m pair this spec lays. Its
    # crowdcheer triggers sit at (291.4, 60.6) and (286.6, 127.6), the same two lines.
    # SO THE COURSE IS THE LEVEL'S OWN SHAPE: a CLOSED ARENA OVAL round the island, straights on
    # those two trigger lines, ends at x 278 (the 12 m west corridor) and x 424 (the open east
    # apron, clear of the 0.41-1.91 m jump shelf at x 389..401 - at x 424 the arcs sweep past it,
    # so the 0.41 m shelf crossings sit ON the straights, 3.25 / 4.5 m clear of the corner arcs,
    # rather than inside them as they were at x 418). grid 0.0 = the level's two lanes start SIDE
    # BY SIDE on the gate, as its two-lane fireworks pair do; the START == FINISH gate stands in
    # the north straight at (320, 58.5), inside the level's own pyrotechnic zone, heading EAST.
    "world-finals-18-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,
        "oval": {"axis": "x", "a0": 298.0, "a1": 404.0, "s1": 58.5, "s2": 125.0, "R": 20.0,
                 "shift": [0.0, 4.2], "gate_at": [320.0, 58.5], "grid": 0.0},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "turn_report": True,
        "lane_mode_note": "oval: one CLOSED loop round the level's central island, two lanes 4.2 m "
                          "apart side by side the whole way round (lane 1 = the same loop "
                          "translated +4.2 m in z, so both lanes are the same length to the "
                          "centimetre). `grid` is 0.0, NOT the arena default 0.5: the two trucks "
                          "GRID SIDE BY SIDE on the one START/FINISH gate, which is what this "
                          "level's own fire_trigger1/2 boxes describe (z 56.38..64.88 north and "
                          "z 122.90..131.40 south = two 4.2 m lanes at 58.5 / 62.7 and 125.0 / "
                          "129.2). Anything in verify.grid or convention.waypoints that says "
                          "lane 1 grids half a lap away is the tool's stock oval boilerplate and "
                          "does not apply to this layout. The lanes are COLLINEAR on the two end "
                          "legs (a pure z translation) because the west corridor is only 12 m "
                          "wide - the same trade world-finals-20-racing makes.",
        "method_note": "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam "
                       "two-lane ARENA OVAL: ONE closed loop laid as two straights and four 20 m "
                       "corners round the level's own sculpted island, with lane 1 the same loop "
                       "translated 4.2 m in z (the lane spacing the level's own firework boxes "
                       "measure), so both lanes are the same length and the two trucks start side "
                       "by side on one START/FINISH gate. `lanes[].closed` is true and "
                       "src/racing.ts unrolls it `laps` times from each lane's own grid pose. The "
                       "drivable dirt, the grades, the corner radii, the shelf crossings and the "
                       "prop clearance are measured back into verify. tools/import_track.py will "
                       "not replace a layout whose method is 'authored', so a re-import cannot "
                       "undo this route.",
        "route": "World Finals 18 Racing (WorldFinals18Racing.zip): a two-lane CLOSED ARENA OVAL "
                 "round the level's central island - the level's own racing shape. THE FIX: the "
                 "loop this file used to carry sat at x 520..564, z -30..78, which is 60-100 m "
                 "off the map (the imported terrain is x 214.6..458.5, z 28.6..160.9), so `verify` "
                 "read every waypoint off-dirt (159 / 137) and the truck spawned in empty space on "
                 "the flat safety box. THE FLOOR, measured off terrain.json at a 0.00 m modal "
                 "floor: dirt x 265..455, z 31..159; flat drivable dirt x 272..428, z 45..143; ONE "
                 "sculpted island in the middle (x 288.4..373.0, z 67.3..120.4, apex 3.50 m at "
                 "(343.3, 91.6)); an 11.7 x 69.3 m jump shelf east of it (x 389.2..400.9, z "
                 "60.1..129.4 - a 0.41 m shelf carrying a 1.91 m table-top at z 91.6..97.9 and the "
                 "level's container1.dae at (393.9, 93.4)); a 1.64 m ridge on the west dirt edge "
                 "(x 260.5..265.9, z 69.1..119.5); and the stadium bowl rising to 5.47 m all round "
                 "(north of z 44, south of z 146, east of x 430). THE COURSE: straights at z 58.5 "
                 "and z 125.0, ends at x 278 and x 424, four 20 m corners - a 146 x 66.5 m oval of "
                 "one 390.5 m lap of 196 waypoints per lane. Lane 0's START == FINISH gate is in "
                 "the north straight at (320, 58.5) heading EAST, inside the level's own "
                 "pyrotechnic zone; lane 1 is the same loop translated +4.2 m in z, so it grids "
                 "SIDE BY SIDE with lane 0 at (320, 62.7) on the same gate (`grid` 0.0). WHY "
                 "THOSE LINES: the level's own BeamNGTrigger boxes fire_trigger2 / fire_trigger1 "
                 "span z 56.38..64.88 and z 122.90..131.40 - exactly two 4.2 m lanes at 58.5 / "
                 "62.7 and 125.0 / 129.2 - and its crowdcheer triggers sit at (291.4, 60.6) and "
                 "(286.6, 127.6); the loop is laid on them. The island's 3.50 m mound, the 1.91 m "
                 "table-top and the container are INSIDE the loop, the arena rule (big ramps are "
                 "optional features, never forced): the only dirt the lanes climb is the 0.41 m "
                 "shelf at each end of the east jump strip, mirrored north and south, and both "
                 "crossings are ON the straights (verify.laneRampTurns: inTurn false, "
                 "straightBeforeM 3.25 / 4.5 m and 98.99 m, crest roll 0.003 / 0.14 m). MEASURED "
                 "(see verify): lanes 390.46 m BOTH (196 waypoints each, equal to the centimetre "
                 "- lane 1 is a translation, not an offset), 0 off-dirt waypoints, min radius "
                 "17.43 m against the 5.32 m truck lock and the 8.0 m target, relief 0.00..0.40 "
                 "m, max grade 0.242 / 0.239, along-path climb +0.223 / +0.141 and drop -0.164 / "
                 "-0.226, cross-slope (lean) 0.092 / 0.160, lane separation 4.2 m everywhere, 999 "
                 "solid-prop and 999 crush-car clearance (this level places no prop and no crush "
                 "car at all). The shelf crossings are 2-3.5 m runs of 0.4 m, i.e. ripples under "
                 "lane_jump_rules' 4 m / 0.6 m ramp test, so both lanes ship 0 mandatory-obstacle "
                 "rules; the 3.50 m island mound, the 1.91 m table-top and the container stay "
                 "inside the loop.",
    },
    # US BANK MINNEAPOLIS 2026 (MinneapolisCustom2026.zip). 135 x 82 m of dirt (x -49..72,
    # z -53..25) at a 1.60 m modal floor, NO standing prop (propCount 0) and 12 crush cars.
    # THE FLOOR, MEASURED off that 1.60 m modal height (a 0.3 m and a 0.5 m feature scan find the
    # same FOUR blobs and nothing else):
    #   * TWO BIG SCULPTED RAMP COMPLEXES = the infield: 4.02 m apex at (-16.5, -4.5) (747 m2,
    #     x -27..11, z -12.5..12.5) and 2.35 m at (38, -29) (714 m2, x 11..42.5, z -38.5..-11);
    #   * TWO SMALL TABLE-TOP RAMPS, the only table-tops in the level, one outboard of them on
    #     each flank, point symmetric about (10.625, -13.25) (0.5 m from the arena's own centre
    #     marker at (11.5, -15)):
    #       EAST  apex 0.57 m at (41.5, -3.0), plateau x 39..45 / z -4..1   (6.0 x 5.0 m, 32 m2)
    #       WEST  apex 0.57 m at (-20.0, -25.5), plateau x -23.5..-18 / z -26.5..-21.5 (same)
    #     Both are 10.5 m long in x and 6 m across in z, a symmetric table-top: up in 5 m at
    #     0.15 grade, ~5 m of flat top, down at 0.15.
    # THOSE TWO are what the owner means ("go over the two smaller table top ramps on the
    # outside"): they are the SMALL ones (0.57 m against the complexes' 4.02 m and 2.35 m) and
    # the OUTBOARD pair - each sits on the outer flat apron beyond a complex, 28-32 m inside the
    # dirt edge, not on the level's rim.
    # WHY THERE IS NO ROUNDED-RECTANGLE OVAL HERE (measured, not assumed): the two crests are
    # 22.5 m apart in z (z -2 and z -24.5, so R <= 11) and 62.75 m apart in x, so an axis-aligned
    # oval's two straights would both have to span x -20.75..42 - and the 2.35 m complex fills
    # x 14..41 at z -24.5 while the 4.02 m one fills x -27..11 at z -2. Putting a crest on a
    # corner arc instead forces the other straight across the same complexes at any R.
    # SO: the loop is an AUTHORED turtle route and lane 1 is its 180 deg rotation about the
    # midpoint of the two crests (`point_mirror`, the atlanta-2025 shape). The lanes are
    # CONGRUENT - the same 299.39 m lap, lane balance 1.000, none of the 0.882 offset-pair
    # penalty the old layout had to hide behind a 0.70x AI budget - and THE GRID IS ON THE TWO
    # RAMPS, ONE TRUCK EACH SIDE: lane 0 on the EAST crest at (42, -2) heading EAST, lane 1 on
    # the WEST crest at (-20.75, -24.5) heading WEST, 66.66 m apart. Each truck then drives one
    # lap round the OUTSIDE of the floor (both lanes are the same loop, half a lap apart) and
    # finishes back on its own ramp.
    # MEASURED: lanes 299.39 / 299.39 m, relief -0.01..0.56 m (every waypoint on dirt, dead flat
    # except the two ramps), max grade 0.178, along-path climb 0.152 / drop -0.145, min radius
    # 8.84 / 8.76 m against the 5.32 m truck lock, 0 bad waypoints, 999 m from any solid prop
    # (the level stands none up), 2.17 m from the nearest crush car, crests 0.56 m above the
    # floor at (42, -2) and (-20.75, -24.5) - the grid points themselves.
    "us-bank-minneapolis-2026-racing": {
        "lane_width": 6.0,
        "lane_mode": "mirror",
        "point_mirror": (10.625, -13.25),
        # THE GRID POSE IS THE EAST TABLE-TOP CREST, heading EAST. Lane 1 is this route rotated
        # 180 deg about (10.625, -13.25), so it grids ON THE WEST CREST at (-20.75, -24.5) heading
        # WEST. Both grid slots are flat enough for src/racing.ts's 0.35 m grid rule: the tyre
        # envelope under them reads 0.152 m and 0.181 m of relief, 0.56 m above the floor.
        "pose": (42.0, -2.0, 90.0),
        # One closed lap: off the EAST ramp east along z -2, 12 m corner north up x 62, 11 m corner
        # west along z -46 (the north of the floor), 10 m corner south down x 10.625 (the notch
        # between the two complexes), 10 m corner west along z -24.5 and OVER THE WEST TABLE-TOP,
        # 12 m corner south down x -40.75, 11 m corner east along z 19.5 (the south of the floor),
        # 10 m corner north up x 10.625, 10 m corner east along z -2 and OVER THE EAST TABLE-TOP,
        # back to the grid. The two `T -90` corners are the S-jogs the complexes force.
        "cmds": [("S", 8.0), ("T", 90.0, 12.0), ("S", 21.0), ("T", 90.0, 11.0), ("S", 30.375),
                 ("T", 90.0, 10.0), ("S", 1.5), ("T", -90.0, 10.0), ("S", 29.375),
                 ("T", 90.0, 12.0), ("S", 21.0), ("T", 90.0, 11.0), ("S", 30.375),
                 ("T", 90.0, 10.0), ("S", 1.5), ("T", -90.0, 10.0), ("S", 21.375)],
        # ONE gate, at the EAST ramp, across the lane: start and finish are the same line for lane
        # 0 (its own grid), lane 1 crosses it half a lap in (s 149.7 - outside the 90 % progress
        # gate, so it cannot steal a heat) and finishes on its own end plane on the WEST ramp.
        "start_line": {"a": [42.0, -9.0], "b": [42.0, 5.0], "headingDeg": 90.0, "width": 14.0,
                       "from": ["authored"]},
        "finish_line": {"a": [42.0, -9.0], "b": [42.0, 5.0], "headingDeg": 90.0, "width": 14.0},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "lane_mode_note": "point mirror: ONE authored closed loop; lane 1 = lane 0 rotated 180 deg "
                          "about (10.625, -13.25), the midpoint of the two table-top crests, so "
                          "the lanes are CONGRUENT (299.39 m each, lane balance 1.000) and the two "
                          "grid slots sit ON THE TWO RAMPS on opposite sides of the floor (66.66 m "
                          "apart, headings 90 and 270). Both trucks drive the SAME loop half a lap "
                          "apart - the arena-oval geometry - so a parked player sits on the AI's "
                          "line; that is expected here, not a lane collision",
        "method_note": "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam two-lane "
                       "LAP: ONE closed circuit laid as straight runs and arcs of an explicit radius "
                       "and resampled every 2 m, with lane 1 that circuit rotated 180 deg about the "
                       "midpoint of the level's two table-top ramps. The two lanes are therefore the "
                       "same length to the centimetre: the trucks START ON THE TWO RAMPS, one each "
                       "side, and drive the same lap round the outside of the floor half a lap "
                       "apart. Each lane is an OPEN path whose last waypoint is its own grid pose "
                       "again, so one lap is its race distance; the drivable dirt, the two ramp "
                       "crests, the grades, the corner radii and the clearances are all measured "
                       "back into verify. tools/import_track.py will not replace a layout whose "
                       "method is 'authored', so a re-import cannot undo this route.",
        "route": "US Bank Minneapolis 2026 Racing (MinneapolisCustom2026.zip): THE OWNER'S COURSE - "
                 "start ON THE TWO SMALL TABLE-TOP RAMPS, one truck each side, then go around the "
                 "outside of the floor. The level is 135 x 82 m of dirt (x -49..72, z -53..25) at a "
                 "1.60 m modal floor, with no standing prop at all (propCount 0) and 12 crush cars. "
                 "THE FLOOR, MEASURED (0.3 m and 0.5 m feature scans agree, and find nothing else): "
                 "the infield is TWO sculpted ramp complexes - 4.02 m apex at (-16.5, -4.5), 747 m2, "
                 "x -27..11 / z -12.5..12.5, and 2.35 m at (38, -29), 714 m2, x 11..42.5 / "
                 "z -38.5..-11 - and the ONLY TWO TABLE-TOPS in the level stand outboard of them, "
                 "one on each flank, point symmetric about (10.625, -13.25): EAST, apex 0.57 m at "
                 "(41.5, -3.0), plateau x 39..45 / z -4..1 (6.0 x 5.0 m); WEST, apex 0.57 m at "
                 "(-20.0, -25.5), plateau x -23.5..-18 / z -26.5..-21.5 (6.0 x 5.0 m). Those two "
                 "are the ramps the owner means: they are the SMALL ones (0.57 m against 4.02 m and "
                 "2.35 m) and the OUTBOARD pair, 28-32 m inside the dirt edge. An axis-aligned "
                 "rounded rectangle cannot take both (the crests are 22.5 m apart in z and 62.75 m "
                 "in x, so both straights would have to span x -20.75..42, where the 2.35 m complex "
                 "fills x 14..41 at z -24.5 and the 4.02 m one fills x -27..11 at z -2), so the "
                 "loop is an authored turtle route and lane 1 is its 180 deg rotation (`point "
                 "mirror`): lane 0 grids ON THE EAST CREST at (42, -2) heading EAST, lane 1 ON THE "
                 "WEST CREST at (-20.75, -24.5) heading WEST, 66.66 m apart. THE LAP (one, closed): "
                 "east along z -2, a 12 m corner north up x 62, an 11 m corner west along z -46 "
                 "across the north of the floor, a 10 m corner south down x 10.625 (the notch "
                 "between the two complexes), a 10 m corner west along z -24.5 and UP AND OVER THE "
                 "WEST TABLE-TOP, a 12 m corner south down x -40.75, an 11 m corner east along "
                 "z 19.5 across the south of the floor, a 10 m corner north up x 10.625 and a 10 m "
                 "corner east along z -2 and UP AND OVER THE EAST TABLE-TOP, back to the grid. Both "
                 "crests are crossed square and dead centre: the lane's relief profile over the "
                 "EAST ramp along z -2 is 0.00 m at x 36, 0.20 at 38, 0.35 at 39, 0.48 at 40, 0.55 "
                 "at 41, 0.57 at 41.5, then 0.56, 0.53, 0.47, 0.35, 0.20, 0.06 down to 0.00 at 47.5 "
                 "- a 10.5 m long symmetric table-top; over the WEST ramp along z -24.5 it is 0.00 "
                 "at x -26, 0.21 at -24.5, 0.36 at -23.5, 0.47 at -22.5, 0.55 at -21, 0.56 at "
                 "-20.5..-20, then 0.52, 0.41, 0.27, 0.12, 0.00 at -15: the same table-top. "
                 "MEASURED: lanes 299.39 / 299.39 m (congruent - a point mirror, lane balance "
                 "1.000), relief -0.01..0.56 m with every one of the 151 waypoints per lane on dirt "
                 "and flat except the two ramps, max grade 0.178, along-path climb 0.152 / drop "
                 "-0.145 (that is the ramp faces, nothing else), min radius 8.84 / 8.76 m against "
                 "the 5.32 m truck lock, 0 bad waypoints, 999 m from any SOLID prop (the level "
                 "stands none up; the nearest low furniture is 11.43 m off, minLowPropM), 2.17 m "
                 "from the nearest crush car - the wreck at (7.7, 1.5) on the 4.02 m complex's east "
                 "flank beside the notch leg, a free body the truck drives over and one the lane's "
                 "6 m width clears by 1.25 m at the truck's flank. The three ramp runs over 0.30 m "
                 "measure 4.0 + 4.0 m over the EAST ramp (split by the grid sitting on its apex) "
                 "and 6.0 m over the WEST one, apex 0.56 m at (42, -2) and (-20.75, -24.5); "
                 "lane_jump_rules filters all three as ripples (0.56 m is under the 0.6 m obstacle "
                 "threshold), so lanes[].jumps is empty - the ramps are driven, not judged. "
                 "START and FINISH are the ONE authored gate at the EAST ramp (this level brings no "
                 "DragTriggers at all, gates {}): lane 0 crosses it at its own grid, lane 1 crosses "
                 "it half a lap in at s 149.7 (outside the 90 % progress gate) and finishes on its "
                 "own end plane on the WEST ramp. This REPLACES the 362.5 / 319.8 m offset loop "
                 "round the north half of the floor (x -34..54, z -44..17, min radius 11.98 / 7.44, "
                 "cross-slope grade 0.191, 9.36 m crush-car clearance, AI 28.11 s at a 0.70x "
                 "corner budget), which never touched either table-top.",
    },
    # BIRMINGHAM 2027 (Tubernaut's Custom MJ Birmingham 2027.zip). 128 x 78.5 m at a 0.25 m modal
    # floor; six standing props and four crush cars, all of them OUTSIDE the loop (nearest prop
    # 3.40 m from lane 0). The flattest floor of the batch: every waypoint of both lanes is
    # within 0.001 m of the modal floor. Offset two-lane loop round the rectangle x -18..76,
    # z -9..57 (94 x 66 m, four 12 m corners). The finish is at x 58, 64 m into the closing leg.
    "birmingham-2027-racing": {
        "lane_width": 6.0,
        "lane_mode": "offset",
        "pose": (-12.0, -9.0, 90.0),
        "cmds": [("S", 76.0), ("T", -90.0, 12.0), ("S", 42.0), ("T", -90.0, 12.0), ("S", 70.0),
                 ("T", -90.0, 12.0), ("S", 42.0), ("T", -90.0, 12.0), ("S", 64.0)],
        "lane_offsets": (3.4, -3.4),
        "start_line": {"a": [-12.0, -18.0], "b": [-12.0, 0.0], "headingDeg": 90.0, "width": 18.0,
                       "from": ["authored"]},
        "finish_line": {"a": [58.0, -24.0], "b": [58.0, 6.0], "headingDeg": 90.0, "width": 30.0},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "route": "Tubernaut's MJ Birmingham 2027 Racing (Tubernaut's Custom MJ Birmingham 2027.zip): "
                 "a two-lane OFFSET loop round the whole floor. The level is 128 x 78.5 m at a "
                 "0.25 m modal floor - the flattest of the batch, every waypoint of both lanes "
                 "within 0.001 m of the modal floor - with six standing props (3.40 m from the "
                 "nearest lane) and four crush cars (3.94 m). The rounded rectangle is x -18..76, "
                 "z -9..57 (94 x 66 m, four 12 m corners): START at (-12, -9) heading EAST, the "
                 "76 m north straight, the east sweeper, the 42 m south leg, the west sweeper, the "
                 "70 m south straight, 42 m north, and the FINISH at x 58 on the start straight - "
                 "64 m into the closing leg, a separate line from the start. Both lanes follow that "
                 "centreline 6.8 m either side. MEASURED: lanes 390.5 / 347.8 m (the inside lane "
                 "is 4*pi*3.4 m shorter; src/racing.ts scales the AI's speed by "
                 "aiLane/playerLane), relief 0.00 m, grade 0.000, min radius 12.22 / 7.44 m "
                 "against the 5.32 m truck lock, 3.40 / 10.20 m clear of the nearest standing "
                 "prop, 0 bad waypoints.",
    },
    # ------------------------------------------------------------------ the 2026-12 import batch #2
    # INDY 2008 (the RCA Dome arena, Indy2008Custom.zip). An ARENA OVAL ROUND THE ISLAND, the
    # Sunrise shape, and the floor decides every number:
    #   * the drivable dirt is 69 x 125 m - x -17.5..51.5, z -55..70, rounded at the south-east and
    #     south-west corners, with the arena's entry stub x -12..-5.5 running north to z -63. Its
    #     modal floor is 0.20 m; outside it the terrain is 0.00 (the apron under the dirt).
    #   * ONE sculpted ramp island sits in the middle: relief x 1..40.5, z -27..40.5, apex 2.77 m at
    #     (7, -20) on the north-west block and 2.41 m at (14.5, 35.5) on the south one. The level
    #     paints its own ramp art with the RCADomeRamp1..6 decals, ALL with their RUN ALONG X
    #     (Ramp1 x 17.1..29.4 at z -20.4, 16.6 m wide; Ramp2 x 0.2..12 at z -17.8; Ramp3 x 6.7..27.6
    #     at z 6.3; Ramp4 x 4.5..27.7 at z 33.4; Ramp5 x -8.5..1.2 at z -11.4; Ramp6 x 26.5..33.1 at
    #     z 25.5), i.e. the island is built to be jumped travelling EAST-WEST.
    #   * it paints the racing loop round that island too (decals.json BM_Dirt_Smooth 10.3 m wide:
    #     a west leg at x -12, an east leg at x 44.7..46.6, a north loop at z -40..-48 and a south
    #     one at z 53..60) and its corridor width is what sets the oval: the west apron is
    #     17.5 m (x -17.5..0) and the east one 11 m (x 40.5..51.5), and the east one is PINCHED at
    #     z 19..29 by the island's east lobe (to x 40.5, apex 1.49 at (29.5, 25.5), decal Ramp6).
    # THE LANE PAIR IS SHIFTED ALONG THE STRAIGHT (`shift: [0, -6]`, a pure Z translation, the
    # sunrise/nashville method): the lanes are COLLINEAR on the two long N-S legs - lane 1 is 6 m
    # further along the same line - and 6 m apart side by side on the two E-W legs. That is what
    # makes the 11 m east corridor usable: it has to hold ONE lane (its 3.81 m tyre envelope), not
    # two. A 4.2 m sideways shift was measured and rejected: x 45 + 4.2 = 49.2 is 1.6 m outside the
    # soft boundary's resistance band (its inner edge is x 47.6).
    # WHERE EACH LEG MEASURED (wheel lines at +-1.3589 m, max |left-right| and the 9-sample tyre
    # envelope): west x -12 -> roll 0.02 m; x -8 is flat at its CENTRE but its right wheel line
    # rides the 1.02 m Ramp5 flank (roll 0.84, rejected); east x 42 -> roll 0.60 (the lobe's east
    # flank), x 44 -> 0.09, x 45 -> 0.00; north leg z -28 -> roll 0.54 (Ramp2's north toe), z -30
    # -> 0.01, z -40 -> 0.00; south leg z 42 -> 0.31, z 44 -> 0.03, z 56 -> 0.00.
    # WHAT THE LANES DRIVE OVER: the level's own six 0.4-0.6 m rim whoops, three on each straight
    # (west leg: (-12,-24.9), (-12,-8.0), (-12,-4.0); east leg: (45,17.0), (45,21.0), (45,36.9)),
    # which is exactly where the level paints its lanes - BM_Dirt_Smooth runs over all of them. The
    # big island jumps are left as OPTIONAL features inside the loop, as the arena rule asks.
    # THE DIRECTION is the arena's own: its entry road (BM_Water_B / BM_Dirt_Smooth at x -9.5,
    # z -69.5..-32.8) comes in from the north and joins the track at the north end of the WEST leg,
    # so the loop runs SOUTH down the west leg, east along the south leg, north up the east leg and
    # west along the north leg. `dir: -1` (the mirror of it) is the alternative if the user wants
    # the race the other way round.
    # THE GATE STANDS IN THE MIDDLE OF THE 72 m WEST STRAIGHT at (-12, 8) - the loop's straightest
    # and flattest section - so lane 1, half a lap round and 6 m along, grids at (45, 2): the two
    # grids are 57.3 m apart on OPPOSITE SIDES of the island with headings 180 deg apart.
    # NO PROPS at all on this level (propCount 0), so minClearanceM is 999 and the only obstacles
    # are its 36 crush cars: the loop clears the nearest by 4.54 m (lane 0) / 2.57 m (lane 1) - a
    # row of them stands at z -31..-35 north of the island, and that row is why lane 1's north leg
    # is at z -46 and not at the z -34 a +6 m shift would have put it on (0.75 m from
    # legran_body_sedan#32). Every number is measured in verify.
    "indy-2008-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,
        "oval": {"axis": "z", "a0": -29.5, "a1": 44.5, "s1": -10.0, "s2": 45.5, "R": 12.0,
                 "shift": [0.0, -6.0], "gate_at": [-10.0, 8.0], "grid": 0.5},
        "laps": 2,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "lane_mode_note": "oval: one closed loop round the island. Lane 1 is the SAME loop rotated half a lap "
                          "(opposite sides of the track, start line == finish line) and translated 6 m ALONG "
                          "the two long N-S straights (shift [0,-6], a pure Z translation), so the lanes are "
                          "COLLINEAR on those straights - lane 1 is 6 m further along the same line - and 6 m "
                          "apart side by side on the two E-W legs. That is what the 11 m east corridor needs: "
                          "it holds ONE lane (3.81 m of tyre envelope), not two (sunrise/nashville method).",
        "route": "ROUND 2, the user's own drawn loop: west straight s1 -12 -> -9.4, east s2 45 -> 46.5, "
                 "north end z -40 -> -41.5, south end z 56 -> 56.5, the gate walks onto the new west "
                 "straight at (-9.4, 8.0). THE ORIGINAL AUTHORING NOTE FOLLOWS. "
                 "Indy2008Custom (the zip's RACING layout; the art folder is the RCA Dome, and the "
                 "freestyle build is Indy2008CustomFS) ships NO DragTriggers group at all, so "
                 "nothing can be derived and the whole course is authored. THE FLOOR: 69 x 125 m "
                 "of dirt (x -17.5..51.5, z -55..70, rounded at the south corners) at a 0.20 m "
                 "modal floor, an entry stub x -12..-5.5 running north to z -63, and ONE sculpted "
                 "RAMP ISLAND in the middle (relief x 1..40.5, z -27..40.5; 2.77 m apex at (7,-20) "
                 "on the north-west block, 2.41 m at (14.5,35.5) on the south one, 1.66 m on the "
                 "north-east block, 1.49 m on the east lobe at (29.5,25.5), a 1.03 m central "
                 "plateau and a 1.02 m kicker at (-5,-13)). The level's RCADomeRamp1..6 decals "
                 "give every one of those ramps a run ALONG X, and its BM_Dirt_Smooth paint (10.3 "
                 "m wide) lays the racing loop AROUND the island: a west leg at x -12, an east leg "
                 "at x 44.7..46.6, a north loop at z -40..-48 and a south one at z 53..60. THE "
                 "AUTHORED COURSE IS THAT LOOP: a CLOSED oval round the island, x -12..45 and z "
                 "-40..56, four 12 m corners, one 285.3 m lap run 2 times. Lane 0: START/FINISH IN "
                 "THE MIDDLE OF THE 72 m WEST STRAIGHT at (-12, 8.0) heading SOUTH (dir +1, the "
                 "arena's own entry road arrives at the north end of this leg), 67.4 m down the "
                 "west leg over the level's three rim whoops (0.47/0.41/0.47 m at z -23.9, -8.0 "
                 "and -4.0), a 12 m corner at the south-west end, 33 m EAST along z 56, a 12 m "
                 "corner, NORTH up the east leg at x 45 over its three whoops (0.50/0.52/0.48 m at "
                 "z 17, 21 and 37), a 12 m corner, and 33 m WEST along z -40. Lane 1 is the SAME "
                 "loop rotated half a lap and translated 6 m SOUTH (`shift: [0,-6]`, a pure Z "
                 "translation, so the lanes are COLLINEAR on both N-S legs and 6 m apart side by "
                 "side on the two E-W legs), so it GRIDS ON THE OPPOSITE SIDE at (45, 2.0) "
                 "heading NORTH: the two grids are 57.3 m apart, both on dead-flat dirt, and the "
                 "two lanes are the same length to 0.2 m (285.3 / 285.1). The 11 m east corridor "
                 "is what forces the shift ALONG the straight and it is also why the east leg is "
                 "at x 45 and not at the x 49.2 a 4.2 m sideways shift would have put lane 1 on "
                 "(1.6 m outside the soft boundary's resistance band). THE ISLAND'S BIG JUMPS ARE "
                 "OPTIONAL FEATURES INSIDE THE LOOP, as the arena rule asks; the only ramps the "
                 "lanes cross are the level's own 0.4-0.6 m rim whoops, which its paint runs over. "
                 "MEASURED: min radius 10.72 / 10.72 m against the 5.32 m truck lock and the 8.0 "
                 "m target, worst wheel-line roll 0.02 / 0.05 m, worst tyre-envelope relief 0.49 "
                 "/ 0.53 m (a whoop itself), cross-slope 0.008 / 0.020, 0 boundary-band waypoints, "
                 "0 off-dirt, 999 solid-prop clearance (this level places no prop at all) with the "
                 "nearest of its 36 crush cars 4.54 / 2.57 m away. Every number is measured in "
                 "verify, including verify.laneJumps and verify.rampClimb.",
    },
    # HOUSTON 2026 FALL (Reliant Stadium, Houston26Fall.zip). THIS ONE HAS ITS OWN GATES, and they
    # are the whole layout: DragTriggersL/R bring startTrigL (-38.24, -14.81) and startTrigR
    # (-38.24, +15.04) - side by side, 29.85 m apart, mirror images about z = 0.115 - plus a SHARED
    # finishTrigL/R beam at x = 0.637 spanning z -17.5..+17.5, and three checkpoint doors per lane
    # (cp1L (10.48,-19.13) crossed along Z, cp2L (-31.41, z -13.07..-3.07) and cp3L (0.64, z
    # -38.79..-23.79) crossed along X). Start and finish are different lines, so this is an OPEN
    # two-lane course with the lanes MIRRORED, the Allegiant / World Finals 25 / Fargo shape - not
    # an arena oval. THE DIRECTION IS THE LEVEL'S: its resetTrigL sits 5.7 m WEST of the start gate
    # and its prestageTrigL just east of it, the same reset-behind-the-line arrangement that puts
    # atlanta-2025's lane heading west off its own gates, so the trucks launch EAST.
    # THE FLOOR: 155 x 117 m of dead-flat dirt (x -81.25..73.75, z -46.25..70.6, modal floor 0.00)
    # with three sculpted features in the L half (the R half is their mirror): the WEST COMPLEX
    # (x -28.8..-1.2, z -25..0; along z -14.81 a 1.59 m and a 2.06 m crest with a 1.20 m saddle
    # between, 0.43 grade up and -0.37 down; along z -10 a 1.51 m TABLE-TOP with a 12 m flat top
    # from x -21 to -9), the EAST BLOCK (x 11.2..30, z -25..-3.8, up to 1.80 m) and a lone 0.73 m
    # mound at (4,-19.5). The level paints its 10 m BM_Dirt_Track ribbon along z -14.9 and z -30.5
    # and its BM_Paint_Base2 bands over both blocks, i.e. the start straight and the return leg are
    # the level's own.
    # THE COURSE (lane 0 = the L lane, lane 1 = its mirror about z 0.115 = the R lane, which starts
    # at the level's own startTrigR to the centimetre): START on startTrigL at (-38.24, -14.81)
    # heading EAST, 36.9 m along z -14.81 OVER THE WEST COMPLEX (its 2.06 m crest at x -18.3 - the
    # jump is taken SQUARE, both axles straight, the ramp's own run along x), then a 10 m radius
    # turn north, a second 10 m turn west, 43.7 m WEST along z -34.81 through the cp3L door at
    # x 0.64, a 13.4 m radius 180 degree hairpin at the west end (its westernmost point
    # (-58.4, -21.4)), then 45.6 m EAST along z -8.01 through the cp2L door at x -31.41 and OVER
    # the 1.51 m TABLE-TOP (its 12 m flat top from x -21 to -9) to the FINISH on the level's own
    # finishTrigL/R plane at x 0.64. The turn north at x -1.3 crosses the cp1L door SQUARE at
    # (6.9, -19.13) - the door is 14 m wide in x and 2.5 m deep in z, i.e. built to be crossed
    # north-south. EVERY ONE OF THE LEVEL'S GATES IS CROSSED: L.start, L.cp1, L.cp2, L.cp3 on lane
    # 0 and R.start, R.cp1, R.cp2, R.cp3 on lane 1 (verify.lane0/1.levelGates). MEASURED: lanes
    # 199.7 / 199.7 m (a mirror is congruent - equal to the centimetre), min radius 9.05 / 9.08 m
    # against the 5.32 m truck lock, worst wheel-line roll 0.18 / 0.33 m, cross-slope 0.032 /
    # 0.055, 0 off-dirt, 0 boundary-band waypoints, 50.3 / 50.0 m clear of the nearest solid prop
    # (this level's only standing props are its two trenchboxramps at the far east end, x 56), and
    # the nearest crush car 9.96 / 2.50 m away. The two lanes run 30 m apart the whole way (the
    # mirror plane is between the level's two start gates), so the trucks never share a line.
    "houston-26-fall-racing": {
        "lane_mode": "mirror",
        "mirror": ("z", 0.115),
        "lane_width": 6.0,
        # ROUND 2 (the user's own drawing of the route): each lane is a C - a 11.5 m HAIRPIN at
        # the WEST END and two legs that run all the way to the EAST edge of the floor. Lane 0:
        # grid at the east end of the z -7.5 leg heading WEST, 68.5 m to the hairpin centre
        # (-32.5, -19), TURN RIGHT 180 deg at 11.5 m radius (apex at x -44), then 68.5 m back
        # EAST along z -30.5 to the FINISH at the east end. Lane 1 is the mirror about z 0.115,
        # so its legs are z +7.7 and +30.6 - the two lanes grid 15.2 m apart side by side and
        # finish 61 m apart, and NEVER share a line.
        # ROUND 3: the user asked for the DIRECTION REVERSED. Same C, driven the other way round:
        # lane 0 now GRIDS at the east end of the z -30.5 leg heading WEST, 68.5 m to the hairpin
        # centre (-32.5, -19), TURN LEFT 180 deg at 11.5 m radius (apex x -44, sweeping south
        # through +z), then 68.5 m back EAST along z -7.5 to the FINISH at x 36. Lane 1 mirrors
        # about z 0.115 (legs z +30.6 -> +7.7), so the two lanes grid 61.2 m apart and finish
        # 15.2 m apart side by side.
        "ai": {"cornerGScale": 0.8,
               "note": "measured: the stock corner budget (0.66 g) sends the AI 7.3 m off the lane "
                       "through the west hairpin (it lands from the rim whoop, understeers and "
                       "slides across the infield, 7.6 s per lap off-line); at 0.8x it holds the "
                       "arc, worst deviation 2.8 m, and the lap is FASTER (16.0 s vs 16.8 s)"},
        "pose": (36.0, -30.5, 270.0),
        "cmds": [("S", 72.5), ("T", 180.0, 11.5), ("S", 72.5)],
        "start_line": {"a": [36.0, -30.5], "b": [36.0, 30.73], "headingDeg": 270.0,
                       "width": 71.23, "from": ["authored"]},
        "finish_line": {"a": [36.0, -7.5], "b": [36.0, 7.73], "headingDeg": 90.0, "width": 25.23},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "route": "ROUND 3 (direction reversed on the user's request; the SHAPE is unchanged from "
                 "round 2): the same C driven the other way - grid on the z -30.5 leg heading WEST, "
                 "hairpin at the west end, return EAST along z -7.5. "
                 "ROUND 2, the user's own drawing: each lane is a C - an 11.5 m HAIRPIN at the WEST END "
                 "and two legs running all the way to the EAST edge. Lane 0: grid (36, -7.5) heading WEST, "
                 "68.5 m to the hairpin centre (-32.5, -19), TURN RIGHT 180 deg at 11.5 m radius (apex "
                 "x -44), 68.5 m back EAST along z -30.5 to the finish at the east end (x 36). Lane 1 is "
                 "the mirror about z 0.115 -> legs z +7.7 and +30.6. The level's own startTrigL/R and "
                 "finishTrig beams are NO LONGER the race gates: the start and finish lines are authored "
                 "at the east end (x 36). THE ORIGINAL AUTHORING NOTE FOLLOWS. "
                 "Houston26Fall (the zip's RACING layout, 'Houston, TX - Monster Jam Fall 2026 - "
                 "Racing', Reliant Stadium; the freestyle build is Houston26FallFS) BRINGS ITS OWN "
                 "GATES and they are the layout: startTrigL (-38.24, -14.81) and startTrigR "
                 "(-38.24, +15.04), side by side 29.85 m apart and mirror images about z = 0.115, a "
                 "SHARED finishTrigL/R beam at x 0.637 spanning z -17.5..+17.5 and three "
                 "checkpoint doors per lane (cp1L (10.48, -19.13) 14 x 2.5 m crossed along z, cp2L "
                 "(-31.41, z -13.07..-3.07) and cp3L (0.64, z -38.79..-23.79) crossed along x). "
                 "Start and finish are different lines, so the course is OPEN and the lanes are "
                 "MIRROR IMAGES about z 0.115 (the mirror of the L lane starts on startTrigR to "
                 "the centimetre): lane 0 is the L lane, lane 1 the R lane, and they run 30 m "
                 "apart the whole way. THE FLOOR is 155 x 117 m of dead-flat dirt (x -81.25..73.75, "
                 "z -46.25..70.6, modal floor 0.00) with the WEST COMPLEX (x -28.8..-1.2, z -25..0: "
                 "a 1.59 m and a 2.06 m crest along z -14.81 with a 1.20 m saddle between, 0.43 "
                 "grade up and -0.37 down, and a 1.51 m TABLE-TOP with a 12 m flat top along z "
                 "-10), the EAST BLOCK (x 11.2..30, z -25..-3.8, to 1.80 m) and a lone 0.73 m "
                 "mound at (4, -19.5); the south half mirrors the north. LANE 0: START on "
                 "startTrigL inside the level's own 10 m BM_Dirt_Track ribbon at z -14.9, heading "
                 "EAST, 36.9 m along z -14.81 over the west complex - the 2.06 m crest at x -18.3 "
                 "is taken SQUARE, both axles straight, which is the ramp's own run (the level's "
                 "BM_Paint_Base2 band covers x -30.5..-10 there) - a 10 m radius turn north "
                 "through the cp1L door at (6.9, -19.13), a second 10 m turn west onto the 43.7 m "
                 "straight at z -34.81 (the level's own BM_Dirt_Track ribbon at z -30.5), the cp3L "
                 "door at x 0.64, a 13.4 m radius 180 degree hairpin at the west end (westernmost "
                 "point (-58.4, -21.4)), then 45.6 m EAST along z -8.01 through the cp2L door at "
                 "x -31.41 and over the 1.51 m table-top (12 m flat top, x -21..-9) to the FINISH "
                 "on the level's own finishTrigL/R plane at x 0.64, 39.6 m east of the start line "
                 "(the beam is crossed 39 m into the lap the first time, so it is not the finish "
                 "then: the runtime's progress gate is 90 % of the lane). MEASURED: lanes 199.7 / "
                 "199.7 m, min radius 9.05 / 9.08 m against the 5.32 m truck lock, worst "
                 "wheel-line roll 0.18 / 0.33 m, cross-slope 0.032 / 0.055, 0 off-dirt, 0 "
                 "boundary-band waypoints, 50.3 / 50.0 m solid-prop clearance, nearest crush car "
                 "9.96 / 2.50 m. Every number is measured in verify, including verify.laneJumps.",
    },
    # ------------------------------------------------------------------ the 2026 arena batch
    # Sunrise 2026 Racing: THE LOOP GOES ROUND THE ISLAND - the level's own racing shape. The floor
    # is a 97 x 35.5 m pad with ONE sculpted island in the middle (x -10.5..14.5, z -106.4..-86.0
    # at its widest: a 1.47 m plateau on the centre block, 1.98 m on the west lobe, 0.87 m on the
    # east one) and the level paints its racing surface AROUND it: decals.json BM_Dirt_Track /
    # BM_Dirt_Smooth ribbons 6-8 m wide lay a west straight at x -32..-24, an east straight at
    # x 26..36, a north connector at z -108.5..-110 and a south connector at z -83. The oval below
    # IS that loop: N-S straights on the two flat aprons at x -30.85 / 26.65 (lane 0) and
    # x -26.65 / 30.85 (lane 1), four 9.5 m corners, and the north and south legs crossing the
    # island's rim at z -108.2 / -84.0.
    #
    # THE GATE MOVED TO THE MIDDLE OF THE SOUTH STRAIGHT (round 4). The user: "The sunrise oval is
    # now correct but the start position is 90 degrees off from where it should be. The start and
    # finish position should be in the middle of the straight not in the middle of the corner."
    # The oval itself is UNCHANGED (same a/s/R/shift, same 57.5 x 24.2 m rounded rectangle, same
    # two straights and four corners): only the gate walked a quarter lap round from the middle of
    # the WEST END (-30.85, -97.4) to the middle of the 38.5 m SOUTH STRAIGHT at (-2.1, -84.0).
    # That west end is not really a straight at all - the apron leg is 5.2 m of straight between
    # two 9.5 m arcs, so a gate 1.3 m along it sat in the middle of the rounded end, which is what
    # the user was looking at. The long straights are the two rim legs: `gate_at` rotates the
    # closed loop so the middle of the south one is waypoint 0, and lane 1 - the same loop rotated
    # HALF A LAP - then grids at (2.1, -108.2), the middle of the OPPOSITE straight, which is
    # exactly what an opposite-side start on a symmetric oval means. The gate plane across both
    # lanes is perpendicular to the direction of travel there (the lanes are COLLINEAR on the rim
    # legs: `shift` is a +X translation and the rim runs along X, so the two crossings are the same
    # point 4.2 m apart along the line; the plane is x = 0.0 and both trucks cross it).
    #
    # WHAT THE RIM ACTUALLY MEASURES (this is the objection the last pass ran into, re-measured).
    # src/arena.ts's soft boundary puts the full-resistance limit 2.4 m in from the dirt edge with a
    # 3.5 m band inside it, so the BAND-FREE dirt round the island is:
    #     north rim   z -107.6 .. -106.0   = 1.6 m  (island foot to band edge, at x -5.5..6.5)
    #     south rim   z  -86.0 ..  -83.9   = 2.1 m  (at x -2..7.5)
    #     west apron  x -39.6 .. -11.5     = 28.1 m
    #     east apron  x   15.5 ..  45.6    = 30.1 m
    # A lane pair 4.2 m apart needs 4.2 + 3.81 = 8.01 m of dirt for the two tyre envelopes, and the
    # whole north rim - limit line (-111.1) to island foot (-106.0) - is only 5.1 m, the south rim
    # (-86.0 to -80.4) 5.6 m. So the pair CANNOT sit side by side on either rim, and that is why
    # the previous pass gave up on the island and put a 2 x 80 m oval on the west apron. THAT WAS
    # THE WRONG CONCLUSION: it measured the two lanes STACKED AT ONE POINT. On a circuit round the
    # island the pair only has to be side by side where the dirt is wide (the two aprons, 28-30 m)
    # and `shift` is a pure +X translation, so on the two rim legs the lanes are COLLINEAR - lane 1
    # is 4.2 m further along the same rim line, not 4.2 m across it. Both trucks still drive the
    # same 146.7 m loop, they are 4.2 m apart on both aprons, and the two grids are 89.6 m apart
    # on the middle of the two OPPOSITE straights. Measured: the grid footprint relief is 0.049 m
    # on lane 0 (the island's south toe under the outside tyre) and 0.000 m on lane 1, so
    # src/racing.ts keeps both authored slots; envelope relief never exceeds 0.11 m anywhere on the
    # lap, neither lane's CENTRE line ever leaves the flat dirt or crosses the limit line, and the
    # north leg sits 0.6 m inside the resistance band (worst pull 2.9 m/s2, mean 0.85 m/s2).
    "sunrise-2026-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,
        # axis z: the two STRAIGHTS are the N-S legs on the flat aprons (5.2 m of straight, or the
        # 38.5 m rim legs - see `gate_at`), so a0/a1 are the z extent of the whole loop and s1/s2
        # the x of the two aprons. The gate now stands in the MIDDLE OF THE SOUTH RIM STRAIGHT.
        "oval": {"axis": "z", "a0": -98.7, "a1": -93.5, "s1": -30.85, "s2": 26.65, "R": 9.5,
                 "shift": 4.2, "gate_at": [-2.1, -84.0], "grid": 0.5},
        "laps": 2,
        "meta": True,
        "grade_report": True,
        "route": "Sunrise2026 (the zip's RACING layout - info.json 'Sunrise, FL - Racing - 2026 Custom'; the art folder is Amerant Bank Arena) has NO DragTriggers group at all, so nothing can be derived and the whole course is authored. Floor: a 97 x 35.5 m dirt pad (x -45.5..51.5, z -113.5..-78) with ONE sculpted island in the middle - x -10.5..14.5, z -106.4..-86.0 at its widest, a 1.47 m plateau over the centre block, 1.98 m on the west lobe and 0.87 m on the east, carrying the level's 8-pack blue ramp, tires, pipes and one crush car - and dead-flat dirt (h = 0.00) everywhere else. THE COURSE LAPS THE ISLAND, on the loop the level itself paints: its decals.json BM_Dirt_Track / BM_Dirt_Smooth ribbons (6-8 m wide) lay a west straight at x -32..-24, an east straight at x 26..36, a north connector at z -108.5..-110 and a south connector at z -83. Lane 0 is that loop: START/FINISH IN THE MIDDLE OF THE SOUTH STRAIGHT at (-2.1, -84.0) heading east, the 38.5 m south rim leg to x 17.15, a 9.5 m radius south-east corner, NORTH up the east apron at x 26.65, a 9.5 m north-east corner, WEST along the north rim at z -108.2, a 9.5 m north-west corner, SOUTH down the west apron at x -30.85, a 9.5 m south-west corner and back to the gate - one CLOSED lap of 146.75 m, run 2 times (293.5 m). Lane 1 is the same loop 4.2 m EAST, rotated half a lap, so it grids at (2.1, -108.2) heading west: THE MIDDLE OF THE OPPOSITE STRAIGHT, 73.38 m round the lap from lane 0's slot. THE GATE IS AT THE MIDDLE OF A STRAIGHT NOW, NOT AT THE END OF THE OVAL. It used to stand at (-30.85, -97.4), 1.3 m into the apron leg - which is only 5.2 m of straight between two 9.5 m arcs, so the gate sat in the middle of the rounded end; the user: 'The sunrise oval is now correct but the start position is 90 degrees off from where it should be. The start and finish position should be in the middle of the straight not in the middle of the corner.' A QUARTER LAP ROUND, ONTO THE 38.5 m RIM LEG, AND NOTHING ELSE MOVED: same a0/a1/s1/s2/R/shift, same 57.5 x 24.2 m rounded rectangle, same two straights and four corners, same 146.75 m lap. THE PAIR IS 4.2 m APART ON THE TWO APRONS (28.1 / 30.1 m of flat dirt) AND COLLINEAR ON THE TWO RIM LEGS: `shift` is a pure +X translation and the rim runs along X, so on a rim leg the two lanes are the SAME line 4.2 m apart along it, and the gate across both lanes is one plane (x = 0.0) perpendicular to the direction of travel that both trucks cross. Measured: the grid footprint relief is 0.049 m on lane 0 (the island's south toe under the outside tyre) and 0.000 m on lane 1, so src/racing.ts keeps both authored slots and the grid shift is 0 m; the envelope relief never exceeds 0.11 m anywhere on the lap; both lane centres stay on dead-flat dirt (h 0.00 at every waypoint, max grade 0.000) and 5.3 m inside the dirt edge; the north leg sits 0.6 m inside the resistance band (worst pull 2.9 m/s2, mean 0.85 m/s2 over the lap); the corners are 9.5 m authored (8.39 / 8.45 m sampled) against the 5.32 m truck lock; the solid-prop clearance is 999 / 999 because this floor has NO wall prop at all - its 6 placements are flush with the island top, 3.30 / 3.27 m from the lanes - with the one crush car 4.20 / 6.77 m away. NO RAMP ON EITHER SIDE, and that is the floor rather than a choice: outside the island the terrain is exactly 0.00 m at every one of its 14040 height samples, so the level has no jump-like feature except the island itself. AI over the full 293.5 m: 31.96 / 31.97 / 32.03 s, 0 resposts, upY min 0.966, devMean 1.05 m, devMax 2.83 m. KNOWN, MEASURED, NOT FIXED: the lanes ARE the same line on the two rim legs, so the AI's line runs through the player's grid slot - a player held on the brake ON the gate is rammed 12 s into the heat (measured 40.62 s with 2 respots, one DNF and 52.03 s with 1 respot in 3 runs with the player parked there); with the player off its slot the AI is clean. Every number is measured in verify."
                 "Custom'; the art folder is Amerant Bank Arena) has NO DragTriggers group at all, "
                 "so nothing can be derived and the whole course is authored. Floor: a 97 x 35.5 m "
                 "dirt pad (x -45.5..51.5, z -113.5..-78) with ONE sculpted island in the middle "
                 "- x -10.5..14.5, z -106.4..-86.0 at its widest, a 1.47 m plateau over the "
                 "centre block, 1.98 m on the west lobe and 0.87 m on the east, carrying the "
                 "level's 8-pack blue ramp, tires, pipes and one crush car - and dead-flat dirt "
                 "(h = 0.00) everywhere else. THE COURSE LAPS THE ISLAND, on the loop the level "
                 "itself paints: its decals.json BM_Dirt_Track / BM_Dirt_Smooth ribbons (6-8 m "
                 "wide) lay a west straight at x -32..-24, an east straight at x 26..36, a north "
                 "connector at z -108.5..-110 and a south connector at z -83. Lane 0 is that "
                 "loop: START/FINISH on the flat WEST APRON at (-30.85, -97.4) heading south, "
                 "5.2 m of straight into a 9.5 m radius south-west corner, EAST along the south "
                 "rim at z -84.0, a 9.5 m south-east corner, NORTH up the east apron at x 26.65, "
                 "a 9.5 m north-east corner, WEST along the north rim at z -108.2, and a 9.5 m "
                 "north-west corner back to the gate - one CLOSED lap of 146.98 m, run 2 times "
                 "(293.96 m). Lane 1 is the same loop 4.2 m EAST, rotated half a lap, so it grids "
                 "on the OPPOSITE SIDE at (30.85, -94.8) heading north: the two grids are 61.75 m "
                 "apart at 179.7 deg and the lanes are the same length to 0.40 m (146.98 / "
                 "146.78). THE PAIR IS 4.2 m APART ON THE TWO APRONS, where there is 28-30 m of "
                 "flat dirt, and COLLINEAR ON THE TWO RIM LEGS: the north rim is 5.1 m wide (the "
                 "boundary's limit line at -111.1 to the island's foot at -106.0) and the south "
                 "rim 5.6 m, neither of which can hold two 3.81 m trucks side by side - the "
                 "previous pass measured exactly that and wrongly gave up on the island, because "
                 "it measured the two lanes STACKED AT ONE POINT. A pure +X shift puts them on "
                 "the same rim line 4.2 m apart ALONG it instead, so both trucks still drive the "
                 "same lap and the pair is side by side on both straights and at the gate. "
                 "Measured: the tyre envelope never sees more than 0.11 m of relief (the island's "
                 "south toe under the outside tyre on the south leg, 1.6 deg of lean), both "
                 "lane centres stay off the island and inside the limit line for the whole lap, "
                 "both grid slots are 0.000 m flat so src/racing.ts keeps the authored slots "
                 "(grid shift 0 m), the corners are 9.5 m (8.41 / 8.40 m sampled) against the "
                 "5.32 m truck lock, and the solid-prop clearance is 999 / 999 because this "
                 "floor has NO wall prop at all - all 6 placements are flush with the island top "
                 "and 3.30 / 3.27 m from the lanes - with its one crush car 4.29 / 6.81 m away. "
                 "NO RAMP ON EITHER SIDE, and that is the floor rather than a choice: outside the "
                 "island the terrain is exactly 0.00 m at every one of its 14040 height samples, "
                 "so the level has no jump-like feature except the island itself - whose east and "
                 "west flanks are 0.33 grade and drivable while its north and south faces are "
                 "1.4-1.5 grade, a wall that IS the rim's inner edge. AI over the full 293.6 m: "
                 "31.85 / 31.91 / 31.88 s, 0 respots, upY min 0.962. Every number is measured in "
                 "verify.",
    },
    # ------------------------------------------------------------------ the WMT 2026 city arenas
    # Four tight indoor arenas (Fargo's floor is a 82 x 130 m raised plateau with 3.5 m of relief,
    # the other three are 57-64 m deep with a sculpted infield of 0.5-1.75 m mounds). A stadium
    # oval does NOT fit any of them: a grid search over every oval the terrain allows found no
    # candidate with positive prop clearance (measured: best clearances -0.96 m at Nashville,
    # -0.23 m at Tacoma - the lanes run through the 8-pack ramps and the tech-official posts).
    # What DOES fit, and what the runtime itself fell back to on Tacoma
    # (`straight-sprint-long-axis`), is a two-lane straight sprint: hence `lane_mode: offset`, one
    # straight `cmds: [("S", len)]`, lanes 6 m apart. Each sprint below is the LONGEST straight
    # pair found inside the level's flat, prop-clear dirt (full sweep of both axes, 2 m steps).
    # EVERY WMT ARENA IS A CLOSED TWO-LANE OVAL: `lane_mode: "oval"` lays one loop out of two
    # straights and four corners (`oval_loop`), lane 1 is that same loop translated sideways by
    # `shift` AND started half a lap round on the opposite side of the arena (`grid` 0.5 - a
    # Monster Jam race starts the trucks on opposite sides), and `laps` of the loop make the heat.
    # `start` is the fraction of the first straight the start/finish line sits at, away from the
    # corner. The straights are placed ON the level's own dirt ramps where the floor allows and
    # every number below is measured back into verify by the build.
    #
    # WHAT EACH ONE COULD TAKE (measured, `sweep3.py` / `search_one.py`):
    #   Fargo        - NOT AN OVAL: the level is the big-stadium shape. Its own two painted
    #                  racing loops (decals.json BM_Dirt_Track, 9 m wide ribbons) are two MIRROR
    #                  circuits, west x 4..27 and east x 38..62, z -18..61, and its DragTriggers
    #                  are two start gates 12.76 m apart at z = -6.2 with a SHARED finish beam at
    #                  z = 18.98 - start and finish are different lines, which is an open course,
    #                  not a lap race. See the Fargo entry.
    #   Nashville    - only the 0.91 m LOW PAD (x 12..22, z -20..-14) can take a lane pair. The
    #                  1.75 m CENTRE MOUND crest is fenced by the bluebox (z 1.7..4.7) on one side
    #                  and the mjtires (z -5.6..-0.9) on the other - 6 m apart, and the first
    #                  floor plan here ran the lane straight through the mjbox at (10.1, -10.8).
    #   Albuquerque  - BOTH straights climb: x = 0/5 over the WEST MOUND (1.22 m) and x = 18/23
    #                  over the CENTRE MOUNDS (1.47 m).
    #   Tacoma       - BOTH straights climb: the big WEST RAMP (1.72 m) and the SOUTH-WEST MOUND
    #                  (1.55 m), with 6.7-8.8 m to the nearest prop.
    "wmt-fargo-2026-racing": {
        # ------------------------------------------------------------------ TWO SEPARATE LANES
        # The user, driving it: "Fargo is not an oval. It has two separate tracks like the larger
        # stadiums." The level agrees - it is the Allegiant / World Finals 25 shape:
        #   * decals.json paints TWO loops (BM_Dirt_Track, 9 m wide): west x 4..27 and east
        #     x 38..62, both z -18..61, and they are mirror images about x = 32.85;
        #   * its DragTriggers are two separate start gates 12.76 m apart at z = -6.2
        #     (startTrigR (26.47, -6.19), startTrigL (39.23, -6.20)), a SHARED finishTrigL/R beam
        #     at z = 18.98 spanning x 17.7..47.7, and three checkpoint doors per lane that sit on
        #     the two loops (cp1 z = 47.6 on the start leg, cp2 z = 32.7 on the far leg,
        #     cp3 x = 48.9 on the north sweeper).
        # So it is authored as mirror lanes: lane 0 = the level's own L lane, lane 1 = its mirror
        # about x = 32.85 (the level's R lane). Open course, one lap, START and FINISH on two
        # different lines. No half-lap rotation: that rule belongs to the closed arenas' ovals.
        #
        # THE JUMPS. Both start legs go over the level's 0.91 m dirt TABLE-TOP, which spans
        # z 1.2..9.8 at x 24..29 (west) and x 36..42 (east) - one on each side of the field, and
        # mirror images of each other - twice per lap: 8 m after the start line and again 9 m
        # before the finish beam. The bigger mounds (the 1.43 / 1.82 m pair at the north end, the
        # 1.37 m west ridge and the 1.20 m east mound) cannot be routed into a mirror pair: the
        # start gates are 12.76 m apart, so each half of the floor is 36.5 m wide and a mirror
        # loop's two legs must be 2R apart - from x = 26.47 / 39.23 an R = 11.2 m sweeper puts
        # the far leg at x = 4.07 / 61.63 (exactly where the level paints them), and reaching the
        # west ridge (x 11..16) or the east mound (x 49..54) would need a 6.5 m radius corner,
        # under the truck's 5.32 m lock.
        "mirror": ("x", 32.85),
        "lane_width": 6.0,
        "pose": (39.23, -6.19, 0.0),
        # south along the start leg over the table-top -> 180 deg sweeper (11.2 m) at the south
        # end -> north up the far leg through the cp2 door -> 180 deg sweeper at the north end
        # through the cp3 door -> south to the level's finish beam at z = 18.98.
        "cmds": [("S", 55.19), ("T", 180.0, 11.2), ("S", 57.0), ("T", 180.0, 11.2),
                 ("S", 26.98)],
        # the level's own finishTrigL/R beam: 30 m wide, centred (32.71, 18.98), crossed southbound
        "finish_line": {"a": [17.71, 18.98], "b": [47.71, 18.98], "headingDeg": 0.0, "width": 30.0},
        "meta": True,
        "grade_report": True,
        "route": "WMTFargo2026R (Fargodome): an 82.5 x 130 m raised plateau (+1.50 m) carrying a "
                 "north-end dirt park (up to 1.82 m) plus three more mounds, painted by the level "
                 "as TWO MIRROR LOOPS about x = 32.85. Lane 0 is the level's own L lane: START on "
                 "its startTrigL gate at (39.23, -6.19) heading south, 52 m down the start leg "
                 "OVER THE 0.91 m TABLE-TOP (x 36..42, z 1.2..9.8: 8 m of ramp, apex 0.91 m, 9.8 m "
                 "of it at or above 0.5 m) and through the cp1 door at z = 47.6, a 180 degree "
                 "11.2 m radius sweeper round the south end, 54 m north up the far leg at "
                 "x = 61.63 through the cp2 door at z = 32.67, a second 11.2 m sweeper at the "
                 "north end through the cp3 door at x = 48.88, then 27 m back down the start leg "
                 "over the table-top again to the FINISH on the level's own finishTrig beam at "
                 "z = 18.98 (the beam is 25 m into the lap the first time it is crossed, so it is "
                 "not the finish then: the layout's progress gate is 90 % of the lane). Lane 1 is "
                 "that same loop MIRRORED about x = 32.85: it starts on the level's startTrigR "
                 "gate at (26.47, -6.19), crosses the west table-top (x 24..29) and the level's "
                 "R checkpoints, and drives the far leg at x = 4.07 - the two loops the level "
                 "paints are x 4..27 and x 38..62. The two lanes are the same length to 1 cm "
                 "(203.45 / 203.44 m), 1 lap, min radius 9.88 / 9.92 m, 5.0 m clear of the "
                 "nearest prop that stands up out of the dirt (both start legs roll over the "
                 "level's two buried pipes at (38.96, 7.0), 0.34 m tall and 0.13 m of them under "
                 "the table-top's lip: minLowPropM). Every number is measured in verify.",
    },
    "wmt-nashville-2026-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,

        # TIGHTENED AND MIRRORED: BOTH STRAIGHTS CLIMB A PAD NOW. The user, round 5: 'Nashville is
        # almost there. The side I start on is good but the oval is too wide and doesn't cross the
        # other ramp. It should be mirrored so you hit the ramp on both sides.' The start side and
        # the direction are UNCHANGED (dir -1, lane 0's grid still (17.0, -17.0) heading west on
        # the 0.91 m low pad's flat top). Three things moved:
        #   * s2 20 -> 8: the FAR straight comes in off the flat dirt onto the level's OTHER
        #     0.91 m pad - the mirrored table-top x 1..6.2, z 4.5..11.5 (the level paints
        #     BM_Paint_Base2_ColorB across it at z 8.6) - so the oval is 25 m across instead of
        #     37 m (lap 193.30 -> 148.3 m) and the far straight is no longer dead flat;
        #   * the lane pair is SHIFTED ALONG THE STRAIGHT (`shift: [4.2, 0]`, a pure +X
        #     translation) instead of 5 m across it. A 5 m shift in z put lane 1 at z -22 (off
        #     the north pad) and z 13 (off the south one): the north pad is only 4.5 m of flat
        #     top in z (z -19.5..-15), so TWO lanes cannot sit side by side on it. Translated
        #     along the straight the pair is COLLINEAR on both straights - lane 1 crosses the
        #     same two pads 4.2 m further along - and 4.2 m apart side by side on the two ends;
        #   * a0/a1 -16/30 -> -9.6/26.0 so the loop is 59.6 m long instead of 70 m AND lane 1's
        #     grid lands on the SOUTH pad's flat top: lane 0's half-lap point is (-0.6, 8) and
        #     +4.2 in x puts lane 1 at (3.6, 8), the middle of the 5.2 m flat top (0.001 m of
        #     footprint relief). The east end is pulled in because lane 1 is 4.2 m further east:
        #     a1 + R + 4.2 = 42.2 m, 3.4 m clear of the level's dumpster row at x 45.8.
        "oval": {"axis": "x", "a0": -9.6, "a1": 26.0, "s1": -17.0, "s2": 8.0, "R": 12.0,
                 "shift": [4.2, 0.0], "dir": -1, "gate_at": [17.0, -17.0], "grid": 0.5},
        "laps": 2,
        "meta": True,
        "grade_report": True,
        "route": "WMTNashville2026R: a 92 x 57.5 m flat floor (x -36.5..55.5, z -32.5..25) with TWO "
                 "0.91 m table-top pads - the LOW PAD (x 11.5..24, z -20..-14, flat top x 12.5..19.5 "
                 "and z -19.5..-15) and the MIRRORED one on the far side of the floor (x -3..7.5, "
                 "z 4.3..11.7, flat top x 1..6.2 z 4.5..11.5, with the level's own paint "
                 "BM_Paint_Base2_ColorB across its ramp face at z 8.6) - plus the 1.75 m CENTRE "
                 "MOUND (x -6..8, z -6..4) inside the loop. THE OVAL IS TIGHTER AND BOTH STRAIGHTS "
                 "CLIMB: the user's round-5 note was 'the oval is too wide and doesn't cross the "
                 "other ramp. It should be mirrored so you hit the ramp on both sides', so s2 moved "
                 "20 -> 8 (onto the south pad) and the loop shrank from 70 x 37 m to 59.6 x 25 m. "
                 "Lane 0: START/FINISH on the LOW PAD's flat top at (17.0, -17.0) heading WEST "
                 "(unchanged from round 4), straight down its west face (x 12.5 -> 11.5), west "
                 "along z -17 to x -9.6, a 12 m radius corner, SOUTH down the west end at x -21.6, a "
                 "12 m corner, EAST along z 8 - UP THE SOUTH PAD (ramp x -3 -> 1, 0.91 m flat top "
                 "x 1..6.2, drop at x 6.5 -> 7.5) - a 12 m corner at the x 38 end, NORTH up x 38, a "
                 "12 m corner and WEST along z -17 - up the low pad's east ramp (x 24 -> 19.5, "
                 "0.00 -> 0.91 m) and over the line: one CLOSED lap of 148.3 m, run 2 times "
                 "(296.6 m), with a 0.91 m pad on BOTH straights in the player's lane. Lane 1 is "
                 "the same loop translated 4.2 m EAST (`shift` is a pure +X translation, so the "
                 "lanes are COLLINEAR on both straights - 4.2 m apart ALONG them - and 4.2 m apart "
                 "side by side on the two end legs), rotated half a lap so it grids at (3.6, 8.0) "
                 "heading EAST - ON THE SOUTH PAD'S FLAT TOP, the mirror of the player's slot, "
                 "28.4 m round the lap. MEASURED: the tyre envelope is 0.006 m flat at (17.0, "
                 "-17.0) and 0.001 m flat at (3.6, 8.0) - grid shift 0 on both lanes; every one of "
                 "the four straight/lane combinations climbs 0.91 m (lane 0: 12 m of pad on the "
                 "gate straight and 8 m on the far one; lane 1: 8 m and 6 m in its own arc length); "
                 "lanes 148.27 / 148.27 m (equal to 0.00 m); corners 12 m (sampled 10.51 / 10.59 m) "
                 "against the 5.32 m truck lock; 3.32 / 3.32 m clear of the nearest solid prop (the "
                 "two 22.45 m light poles at (10.14, -10.82) and (10.14, 3.18), which the far "
                 "straight passes 3.32 m south of); 9.0 / 7.4 m inside the soft boundary's "
                 "resistance band; 14.9 / 13.3 m inside the dirt edge. THE AI TAKES 2-3 RE-SPOTS A RACE "
                 "ON THE PADS' FAR FACES (measured, headless 2-lap runs: 42.93 / 49.07 s with 3 "
                 "and 2 re-spots, minUpY -0.998 / -0.215, and one run DNF at the same spot; a "
                 "real bracket heat: AI home in 42.93 s with 3 re-spots). The cause is the "
                 "pads themselves: the north pad's 0.91 m top ends in a 0.84 m face at x 11.5..12.5 "
                 "and its east ramp's lip at x 19.5 wheelies the AI at 13.8 m/s, so the truck flies "
                 "off the lip and dives off the far face nose-down (traced: pitch 13.8 -> 46 -> 65 "
                 "deg in 0.4 s, landing upY 0.378). Round 4 kept the AI OFF both pads (its lane ran "
                 "z -22 and z 15, 39.55-39.60 s, 0 re-spots, minUpY 0.968) and that is the only "
                 "AI-clean configuration this floor allows with the gate at (17, -17): a 5-10 m "
                 "lane pair cannot avoid the pads, because the level's 22.45 m light poles at "
                 "(10.14, 3.18) and (10.14, -10.82) (3 x 3 m boxes, z 1.7..4.7 and -12.3..-9.3) and "
                 "the 1.75 m centre mound (x -6..8, z -6..4) stand in every flat line between them "
                 "(swept: z -22 flat, then the four features, then z 12.5-14 flat - and a shift that "
                 "puts lane 1 at z -22 puts its far straight at z 3, through the pole). The centre "
                 "mound also blocks the pads' shoulders: the bluebox (z 1.7..4.7) and the mjtires "
                 "(z -5.6..-0.9) sit 6 m apart on it. Every number is measured in verify.",
    },
    "wmt-albuquerque-2026-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,

        # THE GATE MOVED A QUARTER LAP ROUND, ONTO THE MIDDLE OF A LONG STRAIGHT. The user: 'I have the
        # same issue with Albuquerque' (the Sunrise note: 'the start and finish position should be in the
        # middle of the straight not in the middle of the corner'). It stood at (-25.3, 42.5), 4.1 m into
        # the 8.2 m west apron leg between two 10 m arcs - the middle of the rounded end on the map. The
        # loop is UNCHANGED (same a0/a1/s1/s2/R/shift, same 69.9 x 28.2 m rounded rectangle, same 178.71 m
        # lap, same perimeter paint, same 8 level gates crossed); `gate_at` rotates the closed loop so the
        # middle of the z 28.4 straight is waypoint 0, and lane 1 - rotated half a lap - grids in the
        # middle of the OPPOSITE straight at (13.85, 56.6). The lanes are COLLINEAR on the two long
        # straights (`shift` is a pure +X translation and the straights run along X), so the gate across
        # both lanes is one plane, x = 11.75, perpendicular to the direction of travel. Both grid slots
        # are 0.000 m of footprint relief.
        "oval": {"axis": "z", "a0": 38.4, "a1": 46.6, "s1": -25.3, "s2": 44.6, "R": 10.0,
                 "shift": 4.2, "gate_at": [9.65, 28.4], "grid": 0.5},
        "laps": 2,
        "meta": True,
        "grade_report": True,
        "route": "WMTAlbequerque2026R (Tingley Coliseum): a 107.5 x 46 m floor (x -41..66.5, z 19.5..65.5) whose only relief is infield - the WEST MOUND (x -7.5..8, z 48..54, 1.22 m) and the CENTRE MOUNDS (x 15..32, z 31.5..46.5, a 0.68 m plateau and a 1.52 m one) - surrounded by the level's own painted perimeter circuit (decals.json BM_Dirt_Track, 5.5-6.5 m wide: a straight at z 28.0, one at x 46.7, one at z 57.4, one at x -23.2). THE COURSE IS THAT PERIMETER LOOP and it is unchanged this round; the GATE moved a quarter lap round. Lane 0: START/FINISH IN THE MIDDLE OF THE STRAIGHT AT z 28.4 at (9.65, 28.4) heading WEST, along that straight to x -15.3, a 10 m radius corner at the south-west end, SOUTH down the west apron at x -25.3, a 10 m corner, EAST along the z 56.6 straight, a 10 m corner at the north-east end, NORTH up the east apron at x 44.6, a 10 m corner and back to the gate - one CLOSED lap of 178.71 m, run 2 times (357.4 m). Lane 1 is the same loop 4.2 m EAST, rotated half a lap, so it grids at (13.85, 56.6) heading east: THE MIDDLE OF THE OPPOSITE STRAIGHT, 89.36 m round the lap. THE USER'S ROUND-4 NOTE: 'I have the same issue with Albuquerque' - the start was at (-25.3, 42.5) heading south, 4.1 m into the 8.2 m west apron leg between two 10 m arcs, which on the map is the middle of the rounded end (the same complaint as Sunrise's). So the gate walked from the middle of the west END to the middle of the z 28.4 STRAIGHT: same a0/a1/s1/s2/R/shift, same 69.9 x 28.2 m rounded rectangle, same 178.71 m lap. THE LANES ARE COLLINEAR ON THE TWO LONG STRAIGHTS (shift is a pure +X translation, the straights run along X) so the gate across both lanes is one plane, x = 11.75, perpendicular to the direction of travel, that both trucks cross. THE LEVEL'S OWN GATES ALL LAND ON IT: the loop crosses startTrigL (30.73, 28.4), startTrigR (-7.51, 56.6) and all six checkpoint doors of DragTriggersL/R - every one of the 8 is crossed, at the x the level put it. Measured: both grid slots are 0.000 m of footprint relief (dead flat, grid shift 0 m); the lap is dead flat everywhere (h 0.00, maxGrade 0.000, 0 boundary-band waypoints - the loop is 3.0 m outside the band and 8.9 m inside the dirt edge); corners 10 m authored (8.83 / 8.92 m sampled) against the 5.32 m truck lock; 4.49 / 4.49 m clear of the nearest SOLID prop (the level's bm_lightstand2025 stands at (0.39, 61.5), (22.62, 23.45), (-30.23, 29.34) and (53.22, 55.84) and the mjlogoblackbanner row at x 53.67); the two infield mounds are 3.9 and 16 m inside the loop and are NOT crossed, so there is NO RAMP ON EITHER SIDE. AI over the full 357.4 m: 39.14 / 39.18 / 39.17 s, 0 resposts, upY min 0.936, devMean 1.12 m, devMax 2.75 m. KNOWN, the same one as Sunrise: the lanes are the same line on the two long straights, so the AI's line runs through the player's grid slot and a player parked ON the gate is rammed 89 m into the AI's lap; off the slot the AI is clean. Every number is measured in verify."
                 "z 19.5..65.5) whose only relief is infield - the WEST MOUND (x -7.5..8, "
                 "z 48..54, 1.22 m) and the CENTRE MOUNDS (x 15..32, z 31.5..46.5, a 0.68 m "
                 "plateau and a 1.52 m one) - surrounded by the level's own painted perimeter "
                 "circuit (decals.json BM_Dirt_Track, 5.5-6.5 m wide: south straight z 28.0, "
                 "east straight x 46.7, north straight z 57.4, west straight x -23.2). THE COURSE "
                 "IS THAT PERIMETER LOOP: START/FINISH on the flat WEST APRON at (-25.3, 42.5) "
                 "heading south, a 10 m radius corner at the south-west end, EAST along the south "
                 "straight at z 28.4 (the light stand at (22.62, 23.45) is 4.6 m south of it), a "
                 "10 m corner at the south-east end, NORTH up the east straight at x 44.6 (the "
                 "east banner row at x 53.67 is 4.7 m away, the utv at (63.53, 45.44) 17 m), a "
                 "10 m corner at the north-east end, WEST along the north straight at z 56.6 "
                 "(clearing the north light stand at (0.39, 61.5) by 4.49 m), and a 10 m corner at "
                 "the north-west end back to the gate - one CLOSED lap of 179.0 m, run 2 times "
                 "(357.9 m). Lane 1 is the same loop 4.2 m EAST, rotated half a lap, so it grids "
                 "on the OPPOSITE SIDE at (48.8, 42.5) heading north: the grids are 74.1 m apart "
                 "on opposite sides of the floor. THE TWO INFIELD MOUNDS ARE NOT CROSSED: this "
                 "loop goes round the outside of the entire floor, which is what the perimeter "
                 "paint lays out, so there is NO RAMP ON EITHER SIDE - the floor's only ramps are "
                 "the two infield mounds the previous inner oval climbed (0.92 / 1.09 m and "
                 "0.91 / 1.27 m of climb), and they are 3.9 m and 16 m inside this loop. Measured: "
                 "envelope relief 0.06 m at worst, maxGrade 0.000, 10.0 m corners (8.85 / 8.97 m "
                 "sampled) against the 5.32 m truck lock, 4.49 / 4.50 m clear of the nearest "
                 "solid prop (the level's light stands), 0 boundary-band waypoints, both grid "
                 "slots 0.000 m flat (grid shift 0). AI over the full 357.9 m: 38.96 / 39.03 / "
                 "38.97 s, 0 respots, upY min 0.937, 0 boundary-band steps. Every number is "
                 "measured in verify.",
    },
    "wmt-tacoma-2026-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,

        # A LITTLE WIDER, AND ALL FOUR STRAIGHT/LANE COMBINATIONS NOW GO OVER A RAMP. The user,
        # round 5: 'Tacoma is getting closer. The oval needs to be a little bit wider to hit the
        # outer most ramps in the middle of them.' Round 4's loop was s1 -1 / s2 36 (37 m across):
        # lane 0's south straight at z 36 crossed the south-west mound's TOE (apex 0.30 m, a 11 m
        # run with the crest 3.5 m off its middle) and lane 1's north straight at z -6 crossed the
        # east table-top's low northern LEDGE (apex 0.73 m). s1 -1 -> -3 and s2 36 -> 35 make the
        # loop 38 m across (the widest pair the mound z-bands allow) and put:
        #   lane 0 north z -3  -> the WEST RAMP (run x -1..4.5, apex 1.64 m AT THE MIDDLE of its
        #                         run, off -0.2 m) and the EAST TABLE-TOP (x 35.5..47, apex 1.55 m);
        #   lane 0 south z 35  -> the SOUTH-WEST MOUND (x 7..21, apex 1.17 m);
        #   lane 1 north z -8  -> the EAST TABLE-TOP's proper top (x 33.5..47, apex 1.28 m at the
        #                         0.90 m plateau's east crest - the old z -6 gave 0.73 m);
        #   lane 1 south z 30  -> the SOUTH-WEST MOUND's south lobe (x 7..21, apex 1.27 m).
        # The gate walks with the straight (z -1 -> -3), still the WEST RAMP'S EAST TOE: the truck
        # launches over the 1.7 m west ramp straight off the line, 4 m of flat dirt ahead of it.
        # `dir: -1`, `shift: -5` (the AI 5 m north) and `gate_at` are UNCHANGED from round 4.
        "oval": {"axis": "x", "a0": -12.0, "a1": 64.0, "s1": -3.0, "s2": 35.0, "R": 12.0,
                 "shift": -5.0, "dir": -1, "gate_at": [7.0, -3.0], "grid": 0.5},
        "laps": 2,
        "meta": True,
        "grade_report": True,
        "route": "WMTTacoma2026R (Tacoma Dome): a 120.5 x 68.5 m floor (x -32..88.5, z -22.5..46) "
                 "whose relief is three features: the WEST RAMP - a 1.79 m ridge on a DIAGONAL, "
                 "centred near (1, 1) and running from (-2, 8) to (3, 0) - the SOUTH-WEST MOUND "
                 "(x 7..21, z 21..36, two lobes 1.2-1.3 m with a dip at z 28-29) and the EAST "
                 "TABLE-TOP (x 33.5..47, z -13..11, 1.28-1.60 m on a 0.90 m plateau). THE LOOP IS A "
                 "LITTLE WIDER AND EVERY STRAIGHT CROSSES A RAMP PROPERLY. The user: 'the oval needs "
                 "to be a little bit wider to hit the outer most ramps in the middle of them.' s1 "
                 "-1 -> -3 and s2 36 -> 35 make the loop 38 m across (was 37) and the lap 255.07 m "
                 "(was 253.06): `dir: -1` mirrors it so every leg is driven the opposite way, "
                 "`shift` -5 puts the AI's lane 5 m NORTH, and `gate_at` puts lane 0's grid at "
                 "(7.0, -3.0) - the WEST RAMP'S EAST TOE, heading WEST, so the truck launches over "
                 "the west ramp straight off the line. Lane 0: START/FINISH at (7.0, -3.0) heading "
                 "west, over the west ramp (x 4.5 -> -1, 0.05 -> 1.64 -> 0.05 m: a 5.5 m run whose "
                 "crest sits AT THE MIDDLE of it), west along z -3 to x -12, a 12 m radius corner at "
                 "the x -24 end, SOUTH down x -24, a 12 m corner, EAST along z 35 (the south-west "
                 "mound's south lobe: 14 m of ramp, apex 1.17 m), a 12 m corner at the x 76 end, "
                 "NORTH up x 76, a 12 m corner and WEST along z -3 to the gate - 12 m of it over the "
                 "EAST TABLE-TOP (x 47 -> 35.5, 1.55 m apex, 8 m of the run above 0.5 m) with the "
                 "level's three crush cars at (38.79, -1.04), (40.75, -1.14) and (42.91, -1.04) "
                 "parked on its top - one CLOSED lap of 255.07 m, run 2 times (510.1 m). Lane 1 is "
                 "the same loop 5 m NORTH, rotated half a lap, so it grids at (45.0, 30.0) heading "
                 "east on the opposite side, 127.5 m round the lap. THE AI'S FOUR CROSSINGS ARE ALL "
                 "REAL RAMPS NOW: its north straight runs z -8, the east table-top's 1.28 m top "
                 "(the old z -6 gave a 0.73 m ledge) and its south straight z 30, the mound's 1.27 m "
                 "south lobe. THE GRID IS FLAT: 0.194 m of footprint relief at (7.0, -3.0) - the "
                 "truck's front axle sits on the ramp's toe, the crest being 1.6 m up - and 0.000 m "
                 "at (45.0, 30.0), so src/racing.ts keeps BOTH authored slots (grid shift 0 m). "
                 "Measured: lanes 255.06 / 255.05 m (equal to 0.01 m), corners 12 m (sampled 10.48 "
                 "/ 10.57 m) against the 5.32 m truck lock, 3.01 / 2.98 m clear of the nearest solid "
                 "prop, 8.0 m inside the dirt edge and 2.1 m inside the soft boundary's resistance "
                 "band for the whole lap. AI over the full 510.1 m (3 runs): 50.17 / 50.51 / 49.85 "
                 "s, 0 re-spots, minUpY 0.877 / 0.825 / 0.878, 3.2-6.1 m max off-lane - round 4's "
                 "253.06 m loop measured 0.873-0.884, so the wider loop did NOT regress the AI. A "
                 "real bracket heat: bracket live, AI home in 50.17 s with 0 re-spots, player "
                 "finish crossed 2/2 checkpoints, winner player, phase done, 0 console errors, "
                 "audio never unlocked. Every number is measured in verify.",
    },
    # ------------------------------------------------------------------ the 2026-12 batch
    # Four more tracks given an authored course. None of these levels has a startTrig gate, so
    # the grid is AUTHORED too: one course, two lanes side by side (`lane_mode: offset`) 6-7 m
    # apart, which is what a Monster Jam two-lane race actually is and what these fields can
    # hold - a 54 m deep drag strip (atlanta-25) and a floor with a 55 x 46 m track prop in the
    # middle (atlanta-2009) cannot hold two mirror circuits 30 m apart.
    # THE ROUND-6 RE-AUTHOR: AN OUTSIDE OVAL OVER THE TWO OUTSIDE JUMPS, GRIDS ON OPPOSITE
    # SIDES. The user: "Detroit is close for racing but it needs to go over the two jumps on the
    # outside and we need to line up opposite sides of each other."
    #
    # WHAT THE FLOOR IS (measured): a 2.05 m modal floor, grid bounds x -71..77 / z -43.5..42,
    # relief 4.79 m, **zero props** (propCount 0 - this level places no prop at all, so
    # minClearanceM is 999 and there is nothing to hit) and two crush cars at (-24.83, -1.92) /
    # (-22.58, -1.95). The FLAT dirt (h within 0.35 m of the floor) is x -61..62, z -34..34 with
    # chamfered corners - outside it the terrain drops 0.49 m into the bowl, so an "outside" loop
    # is bounded by the flat dirt, not by the grid bounds. Its sculpted features, west to east:
    #   * the CENTRAL PARK, which the round-3 ring already encircled: a 2.74 m complex at
    #     x -10..22 / z -26.5..9.5 (apex (15.5, -15.5); a 1.2 m plateau over x -3..13 / z -9.5..8.5
    #     and a 2.0-2.7 m ridge at z -17..-11), the 1.54 m WEST RIDGE at x -30.5..-19.5 /
    #     z -12.5..9.5 and the 1.84 m EAST MOUND at x 18..27.5 / z -3.5..11.5;
    #   * the SOUTH JUMP: a 1.52 m kicker RIDGE, 4 m wide in x, at x -13.5..-9.5 / z 12..18 (apex
    #     1.52 at (-11.5, 13..17); 0.81-0.93 grade faces), standing on the north edge of a
    #     0.92-1.22 m TABLE at x -21..-5 / z 19..25.5. 15.5 m from the south dirt edge;
    #   * the EAST TABLE-TOP: x 48..59 / z -3..3, apex 1.73 m at (52.5, -0.5), a 6 m flat top at
    #     x 50..56 with 0.85-1.0 grade faces. 18 m from the east dirt edge and 23 m from the
    #     floor centre - the ONLY feature east of the park, and the round-3 ring (x -45.5..38)
    #     passed 10 m WEST of it;
    #   * four 0.64-0.69 m marker piles at (-33, +-14) and (30.5, +-14), 2 x 2.5 m each.
    # THE TWO JUMPS ON THE OUTSIDE are the last two of those: the SOUTH JUMP (the kicker ridge,
    # the southernmost feature on the floor) and the EAST TABLE-TOP (the easternmost, and the
    # only jump outside the ring). The inner ones are the park the ring already laps - the new
    # loop still goes round all three of them, so the park stays the infield.
    #
    # THE LOOP: a closed oval (lane_mode oval, so the two lanes are CONGRUENT copies of one loop
    # and the 1.15x lane-length split of the round-3 offset pair is gone), 108.4 x 46.5 m:
    #   north straight z -30 (x -45..39.4), east leg x 51.4, south straight z 16.5, west leg
    #   x -57, four R 12 corners, `dir: -1` so the loop is driven west-then-south-then-east-then-
    #   north. Both z positions are SET BY MEASUREMENT (the wheel-line scan, +-1.3589 m):
    #   * z 16.5 is the south corridor that actually exists. The 1.52 m kicker ridge runs z 12..18
    #     and the 0.92-1.22 m table starts rising at z 17.75 (0.11) / 18.25 (0.56) / 18.5 (0.90),
    #     while the two 0.69 m marker piles on the same line end at z 15.5. A lane at z 17.5 put
    #     one wheel line 1.03 m up the table's north face (measured roll 1.03 m - the AI
    #     launched off the kicker sideways and ended up on its side); at z 16.5 the worst wheel-
    #     line difference on either lane is 0.19 m.
    #   * the east leg at x 51.4 sits in the MIDDLE of the 1.73 m table-top (flat top x 50..56):
    #     its wheel lines read 1.73 / 1.73. Lane 1 is the same loop translated +4.2 m in X (a
    #     translation, so the two lanes are the same length to the cm), which puts its east leg
    #     at x 55.6 - still on the top, crest 1.72, worst wheel difference 0.17 m - and its south
    #     straight 4.2 m further along the kicker (crest 1.52). A 4.2 m shift in z was measured
    #     and rejected: it needs 8.1 m of flat z north of the park and this floor has 6.6 m
    #     between the park's 0.5 m north wall (z -26.5) and the flat dirt's north edge (z -35).
    # THE GRIDS: lane 0 on the north straight at (-14, -30) heading WEST, lane 1 half a lap round
    # on the OPPOSITE straight at (12.6, 16.5) heading EAST - 53.57 m apart, 172.3 deg at the
    # loop centre, headings 180 deg apart, both slots 0.000 m of tyre-envelope relief. The gate
    # is 11 m west of the north straight's middle (x -2.8) so that lane 1's lap ENDS 24 m past
    # the kicker: with the gate at x 2 lane 1 finished 5 m after landing off it and rolled.
    "mj-detroit-2022-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,
        # ROUND 8 - THE LOOP IS THE USER'S OWN RED LINE. He drew it on the floor's top-down sheet
        # (scratch mj/detroit-draw/detroit-2022-floor-topdown.png) and, asked to resolve the two
        # features the stroke runs over, chose "Keep the oval exactly as drawn - crosses KICKER 5
        # on the south straight and clips the RAMP COMPLEX north tip" (his earlier "no kicker"
        # note is superseded). THE DRAWING IS THE SPEC: read the marked-up JPEG back into world
        # coords (scratch mj/arena-oval/round8/ring2.py - same pixel test and same pixel->world
        # transform as mj/detroit-draw/read_drawing.py, but the ink's largest CONNECTED component
        # and (min_r + max_r)/2 per 2 deg sector, so the centreline is always a point on the ink
        # rather than inside the loop where a sector's ray runs tangent to the stroke), then fit
        # the tool's rounded rectangle to that ring: ring 87.2 x 47.1 m, centroid (-1.3, -0.7),
        # fitted a0 -33.75 / a1 31.56 / s1 -23.0 / s2 21.72 / R 10.5 = MAX DEVIATION 2.35 m,
        # rms 1.03 m. The residue is the stroke's own wobble - the north straight tilts 0.45 m/m
        # (z -21.8 at x -23 to -25.0 at x 28, which no straight straight can follow) and the
        # corners are ~2.5 m wide freehand arcs. R is picked from the minR side, not the fit:
        # R 8.5..12 all fit within 2.22..2.51 m, and 10.5 measures minR 9.18 / 9.31 against the
        # 8.0 m target and the 5.32 m truck lock.
        # LANE 1 IS SHIFTED 4.2 m WEST, not east: the drawn east leg (x a1 + R = 42.06) runs 6.9 m
        # off the 1.73 m table-top's near-vertical face (flat dirt ends x 47.8, the face is x
        # 48..49), so +4.2 m put the AI's right wheel line 0.06 m up its foot (worst wheel-line
        # roll 0.06 vs 0.01) and 2.5 m of clearance; -4.2 m leaves 11.1 m and a flat leg.
        # THE GATE IS THE APPROVED ONE, MOVED ONTO THE DRAWN STRAIGHT: (-14, -23) heading 270.
        # It stays 13 m west of that straight's middle because lane 1 finishes on the SOUTH
        # straight at its own grid slot (src/racing.ts tests each lane's own finish plane), 13.5 m
        # past the ridge it lands off.
        # s1 -23.0 / s2 21.72 are the two drawn straights and BOTH cross their feature for BOTH
        # lanes: the south straight cuts the kicker table's 1.22 m ridge (dirt 0.15 m high from
        # x -20.55 to -6.06, crest (-15.80, 21.72)) and the north straight clips the RAMP
        # COMPLEX's north lobe (dirt 1.22 m high over x 4.24..17.24, crest (12.49, -23.0)).
        "oval": {"axis": "x", "a0": -33.75, "a1": 31.56, "s1": -23.0, "s2": 21.72, "R": 10.5,
                 "shift": [-4.2, 0.0], "dir": -1, "gate_at": [-14.0, -23.0], "grid": 0.5},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "jump_report": True,
        "turn_report": True,
        "route": "MJ_Detroit_2022R (the zip's separate RACING level, not the freestyle one) brings "
                 "NO DragTriggers gates, NO props at all (propCount 0) and a 2.05 m modal floor "
                 "with 4.79 m of relief. THE COURSE IS THE USER'S OWN HAND-DRAWN LOOP: he marked "
                 "it on the floor's top-down sheet and, asked to resolve the two features his "
                 "stroke runs over, said 'Keep the oval exactly as drawn - crosses KICKER 5 on "
                 "the south straight and clips the RAMP COMPLEX north tip'. The drawing was read "
                 "back off the marked-up JPEG (9 px per m: ML 104 / MT 116, x from -71, z from "
                 "-43.5) as an 87.2 x 47.1 m ring round the central cluster, centroid (-1.3, "
                 "-0.7), and the tool's rounded rectangle fitted to it: a0 -33.75, a1 31.56, "
                 "s1 -23.0, s2 21.72, R 10.5 - the authored centreline is within 2.35 m of his "
                 "stroke everywhere (rms 1.03 m; the stroke itself is 2.6-5.0 m thick and its "
                 "north straight tilts 0.45 m/m, which no straight straight can follow). Lane 0: "
                 "START/FINISH on the NORTH straight at (-14, -23) heading WEST, 19.8 m of "
                 "straight to a 10.5 m corner, SOUTH down the WEST leg at x -44.25, a 10.5 m "
                 "corner, EAST along z 21.72 OVER THE KICKER TABLE'S 1.22 m RIDGE (dirt from "
                 "x -20.55 to -6.06, crest at (-15.80, 21.72) - two 1.22 m crests with a 0.92 m "
                 "saddle between them), the SE corner, NORTH up the EAST leg at x 42.06, the NE "
                 "corner, WEST along z -23.0 OVER THE RAMP COMPLEX'S NORTH LOBE (dirt from "
                 "x 17.24 to 4.24, crest at (12.49, -23.0) - the same two-crest 1.22 m / 0.92 m "
                 "profile) and back west to the gate: ONE CLOSED LAP of 243.6 m, run once. BOTH "
                 "RAMPS ARE ON THE STRAIGHTS AND NEITHER IS IN A TURN: no sample of either "
                 "crossing is inside a corner-arc box, and the shortest straight run-in is "
                 "10.25 m (lane 1, the north lobe) against the 3.05 m wheelbase (verify."
                 "laneRampTurns). NOTHING ELSE ON THE FLOOR IS TOUCHED: the line clears the "
                 "1.84 m table-top by 10.7 m, the 1.54 m ridge-top by 11.0 m and the 1.73 m "
                 "east table-top by 6.9 m (lane 0) / 11.1 m (lane 1). Lane 1 is the same loop "
                 "translated 4.2 m WEST (a translation, so the two lanes are the same length to "
                 "the centimetre), rotated half a lap so it GRIDS ON THE OPPOSITE SIDE at "
                 "(7.61, 21.72) heading EAST: the two grids are 49.7 m apart and 171.4 deg apart "
                 "at the loop centre, both in the middle of a straight, both 0.004 m of "
                 "tyre-envelope relief. The shift is WEST rather than east because the drawn "
                 "east leg runs 6.9 m off the 1.73 m table-top's near-vertical face (flat dirt "
                 "ends at x 47.8, the face stands at x 48..49): 4.2 m east put the AI's right "
                 "wheel line up its foot (worst wheel-line roll 0.06 vs 0.01). MEASURED: lanes "
                 "243.64 / 243.64 m (ratio 1.000), min radius 9.18 / 9.31 m against the 5.32 m "
                 "truck lock and the 8.0 m target, cross-slope (lean) 0.006 / 0.003, worst "
                 "wheel-line roll 0.01 m anywhere on the lap, climb grade 0.289 / 0.292 and "
                 "drop 0.378 / 0.447 (the ridge's east face), 0 off-dirt, 999 clearance (no "
                 "prop on this level), the two crush cars 15.8 m away, both grid slots 0.004 m "
                 "of tyre-envelope relief, the whole loop 17.9 m inside the soft boundary's "
                 "limit. Every number is measured in verify, including verify.laneJumps and "
                 "verify.laneRampTurns.",
    },
    "atlanta-2009-racing": {
        "lane_mode": "oval",
        "lane_width": 6.0,
        # THE LOOP IS THE ARENA'S OUTSIDE CIRCUIT. The user: 'Atlanta 2009 racing should just go
        # around the outside of the track the same as the arenas.' It used to be an OPEN offset
        # layout: one centreline, two lanes 6 m apart, 1 lap, a separate start and finish, and
        # lane 1 1.11x longer than lane 0 (166.81 m against 185.65 m) because an offset pair is
        # 2*pi*half shorter on the inside. Now it is the same closed oval the arenas use: ONE
        # gate, lane 1 congruent and rotated half a lap, both lanes 268.47 m of one lap - the
        # same length to the centimetre, so the 1.11x imbalance is gone.
        # WHAT SETS THE LOOP (measured, box_distance to all 31 wall props): the level lines its
        # own rim with tarpeddumpster / banner rows, and THEY are what bounds the circuit - west
        # x -45.3..-41.0 (dumpsters at (-43.5,-15.3), (-43.5,-7.9), (-43.1,-22.7) plus the banner
        # row at x -41.9), south-west (-31.9,-35.3) and (-24.6,-36.9) (boxes reaching z -39.3),
        # east x 73.3..77.6 (dumpsters at (75.8,7.3), (75.4,14.7), (75.8,-0.1)) and the north-east
        # pair (56.9,27.0) and (64.2,25.4) (boxes across x 53..68 at z 22.8..29.4). The widest
        # loop that clears all of them is s1 -36 / s2 62 with the legs at z -30 and 20: 268.5 m,
        # 4.70 / 4.96 m of solid clearance, 0 boundary-band waypoints (the floor is 139 x 91.5 m,
        # so the loop is 15-20 m inside the soft boundary), 14.07 / 14.11 m min radius.
        # R 16, NOT 12: the first authored candidate (s1 -38 / s2 66 / R 12, a 287.4 m lap) put
        # the AI on its side on the west straight - upY min 0.127, minSpeed -7.5 m/s, 13.0 m/s
        # into a 12 m corner - and R 16 widens every corner while pulling the loop 2 m inside the
        # dumpster rows: the same run then measured upY min 0.928, 0 respots, 26.13 s.
        # NO RAMP ON EITHER SIDE and that is the floor: the level's relief is all infield (hmax
        # 3.85 m over the centre - the BM_TrackPaint_ATL09VanStackA/B, BusStack and Stepup
        # features at x -20..35, z -13..15), and the outside line goes ROUND them. The only
        # relief the loop touches is 0.61 / 0.50 m of the van-stack skirt where the north leg
        # crosses x -8..4 at z 20 - a 7 degree lean, not a jump.
        "oval": {"axis": "z", "a0": -14.0, "a1": 4.0, "s1": -36.0, "s2": 62.0, "R": 16.0,
                 "shift": 4.2, "start": 0.5, "grid": 0.5},
        "laps": 1,
        "meta": True,
        "grade_report": True,
        "route": "Atlanta2009racing has no DragTriggers gates; the level's start and finish are "
                 "the startpole (-13.20, 34.37) and the finishpole (14.93, -45.41) at the south "
                 "edge, 2.8-3.0 m tall, both well outside this circuit. Its own racing paint "
                 "(BM_TrackPaint_ATL09RacingLaneA at x -2.7, z 12.6..23.8 and LaneB at x 31.5, "
                 "z -26.7..-15.9, 11.5 m wide) marks the two straights of the level's INFIELD "
                 "course over the bus and van stacks - the course the earlier open offset layout "
                 "followed. THE AUTHORED COURSE IS THE OUTSIDE CIRCUIT ROUND THOSE FEATURES: a "
                 "CLOSED oval with START/FINISH on the flat WEST APRON at (-36.0, -5.0) heading "
                 "south, a 16 m radius corner at the south-west end, EAST along the south "
                 "straight at z -30, a 16 m corner at the south-east end, NORTH up the east "
                 "straight at x 62 (lane 1 at x 66.2), a 16 m corner at the north-east end, WEST "
                 "along the north straight at z 20, and a 16 m corner at the north-west end back "
                 "to the gate - one CLOSED lap of 268.47 m, run once (1 lap, the same lap count "
                 "the open layout ran, but 1.6x the distance: 268.47 m against 166.81 m). Lane 1 "
                 "is the same loop 4.2 m EAST, rotated half a lap, so it grids on the OPPOSITE "
                 "SIDE at (66.2, -5.0) heading north: the grids are 102.2 m apart at 180.0 deg, "
                 "both on 0.000 m of footprint relief (grid shift 0). THE TWO LANES ARE THE SAME "
                 "LENGTH TO THE CENTIMETRE (268.47 / 268.47 m). Measured: 4.70 / 4.96 m clear of "
                 "the nearest solid prop (the level's tarpeddumpsters), 14.07 / 14.11 m min "
                 "radius against the 5.32 m lock, 0 boundary-band waypoints, max grade 0.43 / "
                 "0.46, envelope relief 0.61 / 0.50 m at worst (the van-stack skirt under the "
                 "north leg). The lane does cross parked crush cars (minCrushCarM -0.49 / -0.69) "
                 "- the level scatters 28 of them - which are free bodies a monster truck drives "
                 "over (src/crush.ts), not walls. AI over the full 268.5 m: 26.13 s, 0 respots, "
                 "upY min 0.928, 0 boundary-band steps. Every number is measured in verify.",
    },
    "atlanta-25-freestyle": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (-150.0, -109.0, 90.0),
        "lane_offsets": (-3.0, 3.0),
        "cmds": [("S", 150.0)],
        "finish_line": {"a": [0.0, -106.0], "b": [0.0, -112.0], "headingDeg": 90.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "ATL25FS is a 465 x 54 m quarter-mile drag strip (DragTree, staging areas, a "
                 "quarter-mile display, and DragTriggersL/R with checkpoint1/2/3 and a finishTrig "
                 "beam at x = 0 that spans the whole strip width) - it has NO startTrig, so the "
                 "grid is authored. A two-lane drag sprint is what the level is: start at "
                 "(-150, -109) heading east, 150 m straight down the flat 0.45 m SOUTH SHELF of "
                 "the strip (lane 0 the player at z = -106, lane 1 the AI at z = -112, 6 m "
                 "apart), FINISH at x = 0 - the level's own finishTrigL/R plane - with 130 m of "
                 "run-off east of it. The level's own painted lanes (BM_Dirt_Track at z = -140 / "
                 "-129.5) and its slalom checkpoint doors (checkpoint2L x = -97, checkpoint1L "
                 "x = -81, checkpoint3L x = -36.45, all for an EASTBOUND lane) sit further north "
                 "where three 2.5 m ramps stand in the lane; the AI's lane crosses checkpoint2L "
                 "and checkpoint3L and both lanes cross the finish beam. Grade along the lanes is "
                 "0.000 / 0.044, terrain 0.45 m flat, no corners (the field is 54 m wide).",
    },
    "las-vegas-fs-mania": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (0.0, -107.0, 180.0),
        "lane_offsets": (-3.0, 3.0),
        "cmds": [("S", 18.0), ("T", -90.0, 12.0), ("S", 34.0), ("T", -90.0, 12.0),
                 ("S", 6.0), ("T", -90.0, 12.0), ("S", 22.0)],
        "finish_line": {"a": [24.0, -110.0], "b": [24.0, -104.0], "headingDeg": 270.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "VegasFSMania is a freestyle floor: no DragTriggers gates, 444 props, and a "
                 "9.5 m relief of banks and ramp packs - but its arena floor is a flat 1.17 m "
                 "pad, and the level itself spawns the truck there at (16.5, -135). The race is "
                 "a two-lane loop on that pad with the level's own ramp blocks as the infield: "
                 "start on the west straight at (3, -107) heading north -> 18 m north -> 12 m "
                 "radius sweeper east at the north-west corner -> east along the north straight "
                 "at z = -137, the wide flat band between the two ramp blocks -> 12 m sweeper "
                 "south at the north-east corner -> south down the east straight at x = 58, 10 m "
                 "west of the ramp field -> 12 m sweeper west at the south-east corner -> west "
                 "along the south straight at z = -107 -> FINISH at x = 24, 21 m short of the "
                 "start line. Two lanes 6 m apart, lap 122.2 m, the whole loop inside 2 cm of "
                 "level (grade 0.000), 3.4 m clear of the south sponsor-banner row, 23 m off the "
                 "dirt edge.",
    },
    # ------------------------------------------------------------------ the 2026-12 import batch
    # Two stadiums imported while this round was in flight. Both are AUTHORED from the floor: the
    # shape is whatever the level itself implies, measured.
    "atlanta-2025-racing": {
        # TWO LANES, OPPOSITE ENDS, ONE FINISH BEAM IN THE MIDDLE - an OPEN course, not an oval.
        # The level brings its own DragTriggersL/R: startTrigL (116.53, -117.95), startTrigR
        # (-117.18, -146.96), ONE finishTrigL/R beam at x = 0 spanning 70.9 m of the strip (z
        # -165.5..-94.5) and three checkpoint doors per lane. So the two start gates are 236 m
        # apart at OPPOSITE ENDS of a 407.5 x 54.6 m strip and both lanes finish on the same plane
        # in the middle: the two lanes are ONE HALF TURN apart about (0, -132.5), not mirror
        # images, which is what `point_mirror` is for. Start and finish are different lines, so
        # this is an open one-lap course (like allegiant-2026 / world-finals-25), not an arena
        # oval: a half-lap grid has no meaning when there is no lap.
        "lane_mode": "mirror",
        "point_mirror": (-0.325, -132.455),
        "lane_width": 6.0,
        "pose": (116.53, -117.95, 270.0),
        # west along the level's own 10 m BM_Dirt_Track lane at z -118 through cp3L and cp2L ->
        # 180 deg hairpin at the west end -> back east along z -142 through cp1L to the level's
        # finish beam at x = 0.
        "cmds": [("S", 216.53), ("T", -180.0, 12.0), ("S", 100.0)],
        "start_line": {"a": [116.53, -123.39], "b": [116.53, -112.51], "headingDeg": 270.0,
                       "width": 10.88, "from": ["startTrigL"]},
        "finish_line": {"a": [0.0, -165.47], "b": [0.0, -94.53], "headingDeg": 90.0, "width": 70.93},
        "meta": True,
        "grade_report": True,
        "route": "ATL25Racing (a 407.5 x 54.6 m strip, x -208.7..198.9, z -156.4..-101.9, modal "
                 "floor 0.60 m, relief 2.64 m) HAS the level's own two-lane gates: startTrigL at "
                 "(116.53, -117.95), startTrigR at (-117.18, -146.96) - 236 m apart at OPPOSITE "
                 "ENDS - a SHARED finishTrigL/R beam at x = 0 spanning z -165.5..-94.5, and three "
                 "checkpoint doors per lane. That is a two-lane OPEN course with a common finish "
                 "plane, so it is authored as two lanes related by a HALF TURN about (0, -132.5) "
                 "(`point_mirror`), not as an arena oval: there is no lap for a half-lap grid to "
                 "mean anything on. Lane 0 starts on the level's own startTrigL gate at "
                 "(116.53, -117.95) heading WEST, 216.5 m along z -118 (the level's own 10 m "
                 "BM_Dirt_Track lane) through the cp3L door at x = -36.45 and the cp2L door at "
                 "x = -97.04, a 12 m radius 180 degree hairpin at the west end, then 100 m back "
                 "EAST along z -142 through the cp1L door at x = -81.02 to the FINISH on the "
                 "level's own finishTrig beam at x = 0. Lane 1 is that same lane turned 180 deg "
                 "about (0, -132.5): it starts on startTrigR at (-117.18, -146.96) heading east, "
                 "runs z -147 east 216.5 m through the cp3R and cp2R doors, hairpins at the east "
                 "end and comes back west along z -123 through the cp1R door to the same finish "
                 "plane. THE TWO LANES ARE THE SAME LENGTH TO THE CENTIMETRE (354.23 m each), 1 "
                 "lap. Every number is measured in verify.",
    },
    "glendale-wf-racing": {
        # THE MIRROR LANE (round 6: another agent re-authored this layout while this pass held the
        # tool, and the entry is taught it here so a tool build cannot revert it). The user: "the
        # ai needs to take the mirror image side not go down the same path as me". Lane 0 is the
        # round-5 player line, UNCHANGED; lane 1 is that line REFLECTED about z = -129.30
        # (z' = 2cz - z, NOTHING reversed) - the tool's ordinary `mirror` mode, which is what
        # this entry now uses instead of the round-5 `lane_mode: pair` + `pair_shift (0, 4.2)`
        # translation (that put the AI on the SAME path 4.2 m alongside the player).
        # THE PLANE IS NOT THE FLOOR'S OWN: a 20 000-point RMS scan of h(x,z) - h(x, 2cz - z)
        # puts the floor's symmetry plane at z = -128.30 (RMS 0.163 m) and it is NOT clean - the
        # 1.75 m ridge at x -77..-70 / z -99.5..-93.5 has no twin - so reflecting about it rides
        # the mirror-ridge on the bank's west slope (a 1.00 m cross-slope across the truck's own
        # wheel lines at (90.5, -114.6), the twin of the player's at (90.5, -141.0)) and rolled
        # the AI onto its side on 2 of 3 audit runs (34.09 / 41.97 / 29.31 s, minUpY -0.907 /
        # -0.998, 1 re-spot). 1.00 m off it (z = -129.30) is still an isometry - the lanes stay
        # congruent to the centimetre (329.70 / 329.69 m) - and drops the AI's worst cross-slope
        # from 1.26 to 0.16 m and its prop clearance from 4.11 to 6.04 m. Measured after: AI 3
        # runs 27.97 / 27.94 / 27.93 s, 0 re-spawns, minUpY 0.861-0.863, devMax 2.59 m off its
        # OWN lane, 23.4 m clear of the player's line at the closest (the two trucks never share
        # a line), the AI's hairpin apex at (-68.65, -107.5).
        # THE PROSE FIELDS BELOW ARE THE SHIPPED FILE'S OWN WORDS. This entry reproduces
        # public/assets/tracks/glendale-wf-racing/racing.json BYTE FOR BYTE (sha256 checked
        # against `git show HEAD:...`), so the shipped mirror can be rebuilt by the tool and can
        # never be silently reverted: route / method_note / lane_mode_note / mirror_note are
        # lifted verbatim from that file.
        "mirror": ("z", -129.3),
        "lane_width": 6.0,
        "pose": (106.5, -141.0, 270.0),
        # the round-5 player route, unchanged: down the east bank, the north corridor, a 180 deg
        # 12 m hairpin, then east over both jump fields to the finish before the hill's foot
        "cmds": [("S", 26.0), ("T", -30.0, 22.0), ("S", 34.0), ("T", 30.0, 22.0), ("S", 88.0),
                 ("T", 180.0, 12.0), ("S", 121.0)],
        "start_line": {"a": [106.5, -141.0], "b": [106.5, -117.6], "width": 33.4, "depthM": 1.0,
                       "from": ["authored"]},
        "finish_line": {"a": [62.06, -139.89], "b": [62.06, -118.71], "headingDeg": 90.0,
                        "width": 31.18},
        "laps": 1,
        "meta": True,
        "grade_report": True,
                "generated_by": "tools/build_race_lanes.py route + scratch mj/glendale-mirror/glendale_mirror_gen.py (lane 1 MIRRORED about the measured plane)",
"route": 'GlendaleWFCustom (the RACING zip): a 221.9 x 88.1 m stadium floor with NO '
                 'DragTriggers gates at all and NO start gate of its own, MIRROR-SYMMETRIC about z = '
                 '-128.30: the plane the heightmap scan puts the minimum RMS of h(x,z) - h(x,2cz-z) on'
                 ' (0.04 m of mean relief error at the minimum), measured here rather than assumed. '
                 'Its relief is a 12.90 m bank along the EAST edge (x 72..112, z -158..-104), the two '
                 'jump fields in the middle (the west-middle mounds x -37..-24 and the middle complex '
                 'x 8..49, 2.5-4.5 m), a 2.35 m shelf at x -88 carrying seven trench-box props, and a '
                 '1.75 m ridge at x -77..-70, z -99.5..-93.5 across the south corridor - the ONE part '
                 "of the floor with no mirror twin (the scan's own outliers). THE COURSE IS THE SHAPE "
                 'THE USER ASKED FOR AND BOTH TRUCKS DRIVE IT ON OPPOSITE HALVES OF THE FLOOR: lane 0 '
                 "is the approved player's line, UNCHANGED, and lane 1 is its MIRROR IMAGE (z' = "
                 '2*-129.30 - z, nothing reversed) - not the 4.2 m translation this file used to '
                 'carry, which put the AI on the SAME path 4.2 m alongside the player. Lane 1 is '
                 "reflected about z = -129.30, 1.0 m off the floor's own plane: the exact mirror about"
                 " -128.30 rides the level's mirror-ridge on the bank's west slope (a 1.00 m "
                 "cross-slope across the truck's own wheel lines at (90.5, -114.6), the twin of the "
                 "one the player's lane takes at (90.5, -141.0)) and rolled the AI onto its side in 2 "
                 'of 3 audit runs; 1.0 m of offset puts it on clean dirt (worst cross-slope on the '
                 "AI's lap 0.16 m, down from 1.26 m at the exact mirror, and 6.04 m of solid-prop "
                 'clearance). A reflection about any parallel plane is an isometry, so the two lanes '
                 'stay congruent to the centimetre. LANE 0 (player): START on the hill at (106.5, '
                 "-141.0) heading WEST (h 9.63 m, 10 m up the 12.9 m bank), DOWN THE HILL (the bank's "
                 'west slope, x 106 -> 72, 9.6 -> 0.2 m) drifting north-west to the z -163.9 corridor,'
                 ' WEST along the north corridor to x -58.9, a 180 degree 12 m radius HAIRPIN whose '
                 'westernmost point is (-70.94, -151.93), then EAST back along z -139.9 OVER THE TWO '
                 'JUMPS (the west-middle mound: a 12 m run, apex 1.31 m; the middle complex: a 36 m '
                 "run, apex 2.50 m) and FINISH on the flat at (62.06, -139.89), 10 m before the hill's"
                 ' foot. LANE 1 (AI, the mirror): starts at (106.50, -117.60) - 23.4 m from the '
                 "player's grid, the other side of the bank - descends the mirror slope along z "
                 '-117.60 drifting south-west to the z -94.71 corridor, runs it west to x -58.9, takes'
                 " its OWN 12 m hairpin (westernmost point (-70.94, -106.67), clear of the level's "
                 '1.75 m ridge) and comes back east along z -118.71 over the MIRRORED jump fields (the'
                 ' same 1.31 m and 2.51 m apexes - the jumps are symmetric about the plane) to finish '
                 'at (62.06, -118.71). The two lanes are 21-69 m apart for the whole lap and the same '
                 'length to the centimetre by construction. ONE lap, 329.7 m each.',
        "method_note": "lanes AUTHORED by hand (the route is tools/build_race_lanes.py's glendale-wf-racing "
                 'route, laid again by scratch mj/glendale-mirror/glendale_mirror_gen.py) as a Monster'
                 " Jam two-lane OPEN course: ONE route for the player's lane, laid from its grid pose "
                 "as straight runs and turns of an explicit radius, and LANE 1 IS THAT ROUTE'S MIRROR "
                 "IMAGE - reflected about the plane z = -129.30, which is 1.00 m off the floor's own "
                 "measured symmetry plane (z = -128.30), z' = 2*plane - z with nothing reversed. So "
                 'the two trucks start on OPPOSITE SIDES of the bank and the AI drives its own half of'
                 ' the floor: its own descent, its own corridor, its own hairpin and the mirrored jump'
                 " fields, never the player's line. A reflection is congruent, so the two lanes are "
                 'the same length to the centimetre (an offset pair would make the inside lane '
                 '4*pi*half shorter at every corner, and a plain translation - what this file used to '
                 'carry, lane 1 = lane 0 shifted 4.2 m in z - put both trucks on the SAME path 4.2 m '
                 'apart). The 1.00 m of plane offset is measured, not taste: the exact mirror about '
                 "-128.30 rides the level's mirror-ridge on the bank's west slope (a 1.00 m "
                 "cross-slope at (90.5, -114.6), the twin of the one the player's lane takes at (90.5,"
                 ' -141.0)) and rolled the AI onto its side in 2 of 3 audit runs; this plane keeps the'
                 " worst cross-slope on the AI's lap at 0.16 m. Each lane is an OPEN path from the "
                 'start line to a SEPARATE finish line; the drivable dirt, the grades, the jumps, the '
                 'corner radii and the prop clearance are measured back into verify. '
                 "tools/import_track.py will not replace a layout whose method is 'authored', so a "
                 're-import cannot undo this route.',
        "lane_mode_note": 'mirror: ONE authored route; lane 1 = lane 0 REFLECTED about the plane z = -129.30 '
                 "(1.00 m off the floor's own measured symmetry plane z = -128.30, so the mirrored "
                 "lane misses the level's mirror-ridge), nothing reversed - the AI drives the "
                 'mirror-image side of the floor (own descent, own corridor, own hairpin, mirrored '
                 'jumps) instead of running 4.2 m alongside the player',
        "mirror_note": "MIRROR: lane 1 is lane 0 reflected about the plane z = -129.30, z' = 2*-129.30 - z, "
                 'with NOTHING reversed - the mirrored lane drives its own descent, its own corridor, '
                 'its own hairpin and the mirrored jump fields on the other half of the floor, so the '
                 'two lanes are the same length to the centimetre and the two trucks start on OPPOSITE'
                 " sides of the bank (23.4 m apart). This plane is 1.00 m off the floor's OWN mirror "
                 'symmetry plane, z = -128.30, which the heightmap scan measures: the exact mirror '
                 "about that plane rides the level's mirror-ridge on the bank's west slope (a 1.00 m "
                 "cross-slope across the truck's own wheel lines at (90.5, -114.6), the twin of the "
                 "one the player's lane takes at (90.5, -141.0)) and rolled the AI onto its side on 2 "
                 "of 3 audit runs, while this plane keeps the worst cross-slope on the AI's lap at "
                 '0.16 m. A reflection about any parallel plane is an isometry, so the lanes stay '
                 'congruent.',
    },
    # ------------------------------------------------------------------ the two 2026-12 originals
    # Byte-identical: these two layouts are what shipped, and `build` must reproduce them
    # exactly, so nothing below may be reordered or re-worded.
    "allegiant-2026-racing": {
        "mirror": ("x", 0.0),
        "lane_width": 6.0,
        "pose": (-13.5, 24.06, 180.0),
        # One lap of the west half, authored after the level's own gates: north up the start
        # straight and over the sculpted table-top jump, a 9 m radius sweeper at the north end,
        # back south down the west side, a 9 m radius sweeper at the south end, finish on the
        # start straight at the exit of that sweeper.
        "cmds": [("S", 60.06), ("T", 180.0, 9.0), ("S", 79.0), ("T", 180.0, 9.0), ("S", 9.0)],
        "finish_line": {"a": [-16.5, 34.0], "b": [16.5, 34.0], "headingDeg": 180.0,
                        "width": 33.01},
        "route": "start on the level's own start gate at (-13.5, 24.06) heading north (-Z) -> "
                 "up the start straight and over the sculpted table-top jump (the 1.6 m dirt "
                 "table the level paints as racing surface) -> north sweeper (9 m radius) "
                 "through the level's checkpoint 1 door at z = -18 -> down the west side past "
                 "the pipe and the crush cars, through checkpoint 2 at z = 0 -> south sweeper "
                 "(9 m radius) through checkpoint 3 at x = -18 -> FINISH across the start "
                 "straight at z = 34, the exit of the last sweeper, 10 m short of the start "
                 "line. The level's own finishTrig beam (z = -7.5) is crossed 32 m into the "
                 "lap, so it is a drag timer, not the end of the lap",
    },
    "world-finals-25-racing": {
        # THE ROUND-6 RE-AUTHOR: THE TWO GRIDS IN THE STADIUM CORNERS, ONE EACH SIDE. The user:
        # "The starting spot for the truck for world finals 25 racing does not make sense. It
        # should be in the corner of the stadium on either side." The earlier correction is still
        # in force - the line "goes up the embankment instead of skipping it" - so the west bank
        # climb is unchanged and the route still runs out-and-back over it.
        #
        # WHAT THE FLOOR IS (measured): bounds x -92.5..66 / z -109.5..-32.5, modal floor 0.35,
        # flat dirt (h 0.33) out to x -88..60 / z -105..-35, the 10.19 m WEST EMBANKMENT along
        # the west edge (x -90..-57, crest 9.69 m at x -90..-88, full height z -98..-44; the
        # stadium superellipse is a 81.75 x 41 m, centred (-13.25, -71)), the 3.79 m CENTRAL
        # TABLE-TOP straddling the mirror plane (x -42..19, z -97.5..-45, apex (3, -73.5)) and
        # the 2.21 m EAST RIDGE (x 59..64.5, z -97.5..-44.5). THE FIELD IS SYMMETRIC ABOUT
        # z = -71 (the bank, the central complex, the east ridge and both pairs of marker bumps
        # all straddle it), which is the mirror plane the two lanes have always used.
        # THE CORNERS: the west corners are ON the embankment and its 0.33 m dish; the two EAST
        # corners are dead flat, so the grids go there - lane 0 in the SOUTH-EAST corner at
        # (58, -42) and lane 1 its mirror in the NORTH-EAST corner at (58, -100). Swept at the
        # 0.5 m terrain grid, the flattest pair in those corners is (58, -42)/(58, -100) at
        # 0.002 / 0.007 m of tyre-envelope relief; 1 m further out in x or z it is already
        # 0.09-0.33 m, and the 10.7 m of ground between the slots and the field's east edge is
        # the corner's own rise.
        # THE ROUTE is the round-3 route with the grids moved out to the corners: west along
        # z -42 (the level's own startTrigL is passed 11 m to the north - the grids no longer sit
        # on it), a 14 m + 10 m bank climb up to x -80 (5.9 m above the field: the embankment IS
        # climbed, not skipped), and back east along z -66 over the central table-top to the
        # finish at x 42. The climb radii were A/B'd: 12 m + 12 m gave the AI a 5-in-6 failure
        # rate on the return leg (it lost the lane at the central table-top and drove off at
        # devMax 30-42 m); 14 m + 10 m measured 22.11-22.20 s, 0 re-spots, minUpY 0.758-0.790,
        # devMax 2.48 m on six consecutive heats - steadier than the round-3 layout, which on
        # today's tree fails 2 heats in 6 (77.50 s and 69.11 s, devMax 32.7 / 31.4 m).
        "mirror": ("z", -71.0),
        "lane_width": 7.17,
        "pose": (58.0, -42.0, 270.0),
        "cmds": [("S", 124.0), ("T", -90.0, 14.0), ("T", -90.0, 10.0), ("S", 112.0)],
        "start_line": {"a": [58.0, -42.0], "b": [58.0, -100.0], "width": 68.0, "depthM": 1.0,
                       "from": ["authored"]},
        "finish_line": {"a": [42.0, -76.0], "b": [42.0, -66.0], "headingDeg": 90.0,
                        "width": 22.0},
        "grade_report": True,
        "jump_report": True,
        "route": "WorldFinals25Racing: a 158.5 x 77 m stadium floor (x -92.5..66, z -109.5..-32.5, "
                 "modal floor 0.35 m, stadium superellipse 81.75 x 41 m centred (-13.25, -71)) "
                 "whose relief is the 10.19 m WEST EMBANKMENT (crest 9.69 m at x -90..-88, full "
                 "height z -98..-44), the 3.79 m CENTRAL TABLE-TOP on the mirror plane (x -42..19, "
                 "z -97.5..-45, apex (3, -73.5)) and the 2.21 m EAST RIDGE (x 59..64.5). THE TWO "
                 "GRIDS SIT IN THE STADIUM CORNERS, ONE EACH SIDE: lane 0 in the SOUTH-EAST "
                 "corner at (58, -42) heading WEST - 8 m from the east dirt edge and 7 m from the "
                 "south one, in the corner the stadium bowl rounds off there - and lane 1, the "
                 "mirror about z -71, in the NORTH-EAST corner at (58, -100) heading WEST: 58 m "
                 "apart at the two corners of the east end. Lane 0: 126 m of straight west along "
                 "z -42 through the level's own checkpoint 1 and 3 doors at x 12, a 12 m radius "
                 "corner, a second 12 m corner climbing the WEST EMBANKMENT to (-80, -54) - 6.0 m "
                 "above the field, the level's own raised west bank (3.5-4.5 m inside the crest, "
                 "along-path climb 0.30, the lane heading north across the fall line) - then EAST "
                 "along z -66 through the level's checkpoint 2 door at x -45, over the CENTRAL "
                 "TABLE-TOP (apex 1.84 m at x -4) and FINISH on the back straight at (42, -66). "
                 "Lane 1 is the mirror image about z -71: its straight is at z -100, its bank "
                 "climb at (-80, -88), its return leg at z -76 and its finish at (42, -76); the "
                 "level's finishTrigL/R beam (x = -6, z -85..-55) is crossed on both return legs "
                 "60 m into the lap, so it is a drag timer, not the end of the lap. MEASURED: "
                 "lanes 273.66 / 273.65 m (equal to 1 cm - the mirror makes them congruent), min "
                 "radius 10.71 / 10.71 m against the 5.32 m lock and the 8.0 m target, 0 "
                 "off-dirt, 0 crush cars within 3.4 m (the 11 wrecks all stand west of x -27), "
                 "999 solid-prop clearance (this level's 4 props are all kerb height), both grid "
                 "slots 0.000-0.007 m of tyre-envelope relief, 5.6 m inside the soft boundary's "
                 "limit at the grids. Every number is measured in verify, including "
                 "verify.laneJumps.",
    },
}


def build_lane(track_id: str) -> dict:
    """Lay one lane (the left / player's lane) from its turtle commands."""
    spec = LAYOUTS[track_id]
    pts = resample(turtle_path(spec["pose"], spec["cmds"]), 2.0)
    head = (heading_of(pts[0], pts[1]) + 360.0) % 360.0
    return {"pts": pts, "start": [round(pts[0][0], 2), round(pts[0][1], 2)],
            "heading": round(head, 1), "finish": [round(pts[-1][0], 2), round(pts[-1][1], 2)]}


def gate_crossings(wp: list, gates: dict) -> dict:
    """Which of the level's own gate boxes does this lane pass through, and where."""
    out = {}
    pts = [(float(p[0]), float(p[1])) for p in wp]
    for side, rec in (gates or {}).items():
        items = [("start", (rec.get("start") or {}).get("box"))]
        items += [("cp%d" % (i + 1), c["box"]) for i, c in enumerate(rec.get("cp") or [])]
        for key, box in items:
            if not box:
                continue
            cx, cz, hx, hz = box
            hit = None
            for i in range(1, len(pts)):
                (x0, z0), (x1, z1) = pts[i - 1], pts[i]
                if hx < hz:                      # thin in x: the gate is the plane x = cx
                    if (x0 - cx) * (x1 - cx) <= 0 and abs(x1 - x0) > 1e-9:
                        t = (cx - x0) / (x1 - x0)
                        zz = z0 + (z1 - z0) * t
                        if abs(zz - cz) <= hz:
                            hit = [round(cx, 2), round(zz, 2)]
                            break
                else:                            # thin in z: the gate is the plane z = cz
                    if (z0 - cz) * (z1 - cz) <= 0 and abs(z1 - z0) > 1e-9:
                        t = (cz - z0) / (z1 - z0)
                        xx = x0 + (x1 - x0) * t
                        if abs(xx - cx) <= hx:
                            hit = [round(xx, 2), round(cz, 2)]
                            break
            if hit is None:
                # a lane that starts or ends INSIDE the gate box passes through it (the grid
                # pose sits on the gate plane, and racing.json rounds the coordinates to 2 dp)
                for (xx, zz) in pts:
                    if abs(xx - cx) <= hx and abs(zz - cz) <= hz:
                        hit = [round(xx, 2), round(zz, 2)]
                        break
            out["%s.%s" % (side, key)] = hit
    return out


def _at_frac(pts: list, frac: float):
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    s = cum[-1] * frac
    k = 1
    while k < len(cum) - 1 and cum[k] < s:
        k += 1
    seg = cum[k] - cum[k - 1]
    t = 0.0 if seg <= 1e-9 else (s - cum[k - 1]) / seg
    return (pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t,
            pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t)


def lane_separation(a: list, b: list, n: int = 120) -> dict:
    """Distance between the two lanes at the same fraction of the lap (min / median / max)."""
    ds = []
    for j in range(n + 1):
        p = _at_frac(a, j / n)
        q = _at_frac(b, j / n)
        ds.append(math.hypot(p[0] - q[0], p[1] - q[1]))
    ds.sort()
    return {"min": round(ds[0], 2), "med": round(ds[len(ds) // 2], 2), "max": round(ds[-1], 2)}


def oval_loop(track_id: str) -> dict:
    """Lay the CLOSED two-lane arena oval from its authored rounded-rectangle parameters.

    An arena race is a lap race on a closed circuit: start line and finish line are the SAME
    line across both lanes, and the trucks go round several times. The loop here is the shape a
    track builder draws in an arena - two straights `a0..a1` at the across-positions `s1` and
    `s2` (S metres apart), four corners of radius R, and the two end straights of S - 2R
    between them (R = S/2 is a plain stadium) - laid with `turtle_path` so every corner is a
    true arc of the authored radius.

    Lane 0 is that loop. Lane 1 is the SAME loop translated sideways by `shift` metres, not an
    offset along its normal: an offset pair makes the inner lane 4*pi*half metres shorter (31 m
    on a 5 m pair), which is not a race, while a shift keeps the two lanes congruent - the two
    trucks drive the same distance and stay side by side the whole way round. The grid sits
    `start` (a fraction of a straight) into the first straight, so the START/FINISH gate stands
    on a straight, clear of the ramps and the corners.
    """
    o = LAYOUTS[track_id]["oval"]
    axis = str(o.get("axis", "x"))
    a0, a1 = float(o["a0"]), float(o["a1"])
    s1, s2 = float(o["s1"]), float(o["s2"])
    R = float(o["R"])
    S = s2 - s1
    M = S - 2.0 * R
    if M < -1e-9:
        raise ValueError("%s: corner radius %.2f does not fit between s %.2f and %.2f"
                         % (track_id, R, s1, s2))
    L = a1 - a0
    lead = L * min(max(float(o.get("start", 0.5)), 0.0), 1.0)
    turn = -90.0 if axis == "x" else 90.0
    # WHICH WAY ROUND THE LOOP. `dir: -1` runs the SAME rounded rectangle the OTHER WAY ROUND:
    # the loop is laid normally and then MIRRORED about the middle of its own long side, so every
    # run of the circuit is driven in the opposite direction and the grid slides from one end of
    # its straight to the other (wmt-nashville / wmt-tacoma, where the user asked for the race to
    # run the other way round the floor). It is NOT a phase shift: mirroring reverses the
    # rotational direction, which is what the trucks feel.
    rev = float(o.get("dir", 1.0)) < 0.0
    if axis == "x":
        pose, head = (round(a0 + lead, 3), round(s1, 3), 90.0), 90.0
    else:
        pose, head = (round(s1, 3), round(a0 + lead, 3), 0.0), 0.0
    cmds = [("S", L - lead), ("T", turn, R), ("S", M), ("T", turn, R),
            ("S", L), ("T", turn, R), ("S", M), ("T", turn, R), ("S", lead)]
    loop = resample(turtle_path(pose, cmds), 2.0)
    if rev:
        mid = (a0 + a1) / 2.0
        if axis == "x":
            loop = [(2.0 * mid - x, z) for x, z in loop]
            pose, head = (round(a1 - lead, 3), round(s1, 3), 270.0), 270.0
        else:
            loop = [(x, 2.0 * mid - z) for x, z in loop]
            pose, head = (round(s1, 3), round(a1 - lead, 3), 180.0), 180.0
    # WHERE ALONG THE LOOP THE GATE STANDS. `start` places it a fraction of the way down the
    # straight the turtle pose sits on; `gate_at` names the point outright and the whole closed
    # loop is rotated so that point is waypoint 0 (the START/FINISH gate and lane 0's grid). It is
    # how the gate is put in the MIDDLE OF A LONG STRAIGHT (sunrise, albuquerque) and in the
    # middle of a ramp (nashville, tacoma), where the grid straight is not the one the pose lays.
    ga = o.get("gate_at")
    if ga:
        gx, gz = float(ga[0]), float(ga[1])
        s_at, dist = nearest_arc(loop, gx, gz)
        if dist > 0.75:
            raise ValueError("%s: gate_at (%.2f, %.2f) is %.2f m off the loop"
                             % (track_id, gx, gz, dist))
        loop = resample(rotate_closed(loop, s_at / loop_arc(loop)), 2.0)
        head = round(heading360(loop[0], loop[1]), 1)
        pose = (round(loop[0][0], 3), round(loop[0][1], 3), head)
        lead = 0.0
    sh = o.get("shift", 0.0)
    if isinstance(sh, (int, float)):
        dx, dz = (0.0, float(sh)) if axis == "x" else (float(sh), 0.0)
    else:
        dx, dz = float(sh[0]), float(sh[1])
    # OPPOSITE-SIDES START: lane 1 is the same loop driven from the far side of the oval. `grid`
    # is the fraction of a lap the second truck's grid slot sits round the loop from the
    # start/finish line (0.5 = exactly opposite, which is how a Monster Jam race is started).
    grid = float(o.get("grid", 0.5)) % 1.0
    grid_m = round(loop_arc(loop) * grid, 2)
    start1 = rotate_closed(loop, grid) if grid > 0.0 else loop
    if grid > 0.0:
        start1 = resample(start1, 2.0)
    other = [(x + dx, z + dz) for x, z in start1]
    # the point of lane 1 that IS on the start/finish line: the shared gate spans the two lanes
    # there, not the two grid slots (which are half a lap apart)
    gate1 = [(x + dx, z + dz) for x, z in loop][0]
    # the loop's LAST point is its first: keep it (a closed path's arc length needs it) and say
    # `closed: true` in racing.json, which src/racing.ts honours instead of guessing
    return {"pose": pose, "cmds": cmds, "head": head, "axis": axis, "R": R, "S": S, "L": L,
            "M": M, "lead": lead, "shift": (dx, dz), "lanes": [loop, other], "grid": grid,
            "gridM": grid_m, "gate1": gate1}


def loop_arc(pts: list) -> float:
    return sum(math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
               for i in range(1, len(pts)))


def nearest_arc(pts: list, x: float, z: float) -> tuple:
    """(arc length, distance) of the point of a polyline closest to (x, z)."""
    best_d, best_s = 1e9, 0.0
    acc = 0.0
    for i in range(1, len(pts)):
        ax, az = pts[i - 1]
        bx, bz = pts[i]
        dx, dz = bx - ax, bz - az
        seg = math.hypot(dx, dz)
        t = 0.0 if seg <= 1e-12 else max(0.0, min(1.0, ((x - ax) * dx + (z - az) * dz) / (seg * seg)))
        d = math.hypot(x - (ax + dx * t), z - (az + dz * t))
        if d < best_d:
            best_d, best_s = d, acc + seg * t
        acc += seg
    return best_s, best_d


def straight_flags(pts: list, win: float = 1.0, tol_deg: float = 0.8) -> list:
    """Per-waypoint: is the loop running STRAIGHT here? (heading drift over +-win metres).

    The loop is a rounded rectangle, so this is where its straight runs are - read off the
    geometry rather than recomputed from R / L / M, which is what lets the gate stand in the
    MIDDLE of any of them (`gate_at`) and the ramp report still name the two straights the trucks
    actually drive.
    """
    total = loop_arc(pts)
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))

    def at(s: float):
        s %= total
        k = 1
        while k < len(cum) - 1 and cum[k] < s:
            k += 1
        seg = cum[k] - cum[k - 1]
        t = 0.0 if seg <= 1e-12 else (s - cum[k - 1]) / seg
        return (pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t,
                pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t)

    out = []
    for i in range(len(pts) - 1):                    # pts[-1] IS pts[0]: one lap of indices
        s = cum[i]
        a, c, b = at(s - win), at(s), at(s + win)
        h0 = math.atan2(c[0] - a[0], c[1] - a[1])
        h1 = math.atan2(b[0] - c[0], b[1] - c[1])
        d = abs((math.degrees(h1 - h0) + 180.0) % 360.0 - 180.0)
        out.append(d <= tol_deg)
    return out


def straight_run_at(flags: list, cum: list, total: float, s_from: float, pad: float = 1.0) -> list:
    """The contiguous straight run of the loop that contains arc position `s_from`.

    Returns a list of arc ranges `(lo, hi)` measured from the loop's own start; a run that wraps
    through the start comes back as two ranges. The walk is done over TWO laps of the flag array
    so a run that straddles the loop's start needs no special case.
    """
    n = len(flags)
    if n == 0 or not any(flags):
        return []
    s0 = s_from % total
    i0 = 0
    for i in range(n):
        if cum[i] <= s0 < cum[i + 1]:
            i0 = i
            break
    if not flags[i0]:                                     # not straight there: nearest flat sample
        cand = [k for k in range(n) if flags[k]]
        i0 = min(cand, key=lambda k: min(abs(cum[k] - s0), total - abs(cum[k] - s0)))
    lo = i0
    hi = i0
    while flags[(lo - 1) % n] and (hi - (lo - 1)) < n:
        lo -= 1
    while flags[(hi + 1) % n] and ((hi + 1) - lo) < n:
        hi += 1
    if hi - lo + 1 >= n:
        return [(0.0, total)]
    a = cum[lo % n] + total * (lo // n)                   # unwrapped: may be < 0
    b = cum[(hi + 1) % n] + total * ((hi + 1) // n)
    if a < 0.0:
        return [(a + total, total), (0.0, b)] if b > 0.0 else [(a + total, b + total)]
    if b > total:
        return [(a, total), (0.0, b - total)]
    return [(a, b)]


def oval_straight_runs(R: float, L: float, M: float, lead: float) -> dict:
    """Where the two STRAIGHTS sit in arc length round an oval lane, measured from the grid.

    The loop is laid as (L - lead) | corner | M | corner | L | corner | M | corner | lead, so the
    straight the grid stands on is the FIRST run plus the LAST one (the grid sits part-way down
    it), and the far straight is the single L-long run between them.
    """
    qa = math.pi * R / 2.0
    total = 2.0 * L + 4.0 * qa + 2.0 * M
    b0 = (L - lead) + 2.0 * qa + M
    return {"A": [(0.0, L - lead), (total - lead, total)], "B": [(b0, b0 + L)]}


def build_one(track_id: str) -> dict:
    """Write racing.json for one track from its authored control polygon."""
    spec = LAYOUTS[track_id]
    base = load_json(track_id, "racing.json") or {"id": track_id}
    T = Terrain(track_id)
    # SOLID PROPS ONLY. `verify.minClearanceM` is how far the lane keeps from something the truck
    # CANNOT drive through. Crush cars are not that: src/crush.ts makes them free bodies a monster
    # truck is meant to drive over (the importer puts 24 of them on Fargo), so they get their own
    # number (`minCrushCarM`) and never make a lane look like it is inside a wall.
    solid = prop_boxes(track_id)
    # ... and of those, only the ones that STAND UP out of the dirt: the level plants its
    # MJTrackPropPack furniture half buried (see wall_vs_bump), and a collider a truck rolls
    # over like a kerb is not a wall. The low ones keep their own number in verify.
    solid, bumps = wall_vs_bump(T, solid)
    cars = vehicle_boxes(track_id)
    boxes = solid
    gates = level_gates(track_id)
    oval = spec.get("lane_mode") == "oval"
    ov = oval_loop(track_id) if oval else None

    if oval:
        ptsL, ptsR = ov["lanes"]
        headL = heading360(ptsL[0], ptsL[1])
        laneL = {"pts": ptsL, "heading": round(headL, 1)}
        headR = heading360(ptsR[0], ptsR[1])
    elif spec.get("lane_mode") == "offset":
        # TWO LANES SIDE BY SIDE ON ONE COURSE: `pose`/`cmds` lay the CENTRELINE, and each lane
        # is that line shifted along its own normal by lane_offsets[i] (positive = driver's
        # right). What the field allows: a 54 m deep drag strip (atlanta-25) and a floor with a
        # 55 x 46 m track prop in the middle (atlanta-2009) cannot hold two mirror circuits 30 m
        # apart, but they hold two lanes 7-8 m apart wheel to wheel.
        centre = resample(turtle_path(spec["pose"], spec["cmds"]), 2.0)
        d0, d1 = spec["lane_offsets"]
        ptsL = resample(offset_points(centre, float(d0)), 2.0)
        ptsR = resample(offset_points(centre, float(d1)), 2.0)
        headL = heading360(ptsL[0], ptsL[1])
        laneL = {"pts": ptsL, "heading": round(headL, 1)}
        headR = heading360(ptsR[0], ptsR[1])
    else:
        laneL = build_lane(track_id)
        ptsL = laneL["pts"]
        if spec.get("pair_shift"):
            # TWO CONGRUENT LANES ON ONE ROUTE: lane 1 is lane 0 TRANSLATED by `pair_shift`
            # (dx, dz). Not an offset along the normal (that makes the inner lane 4*pi*shift
            # shorter at every corner) and not a mirror (the mirror image of an out-and-back is
            # driven the other way round, i.e. head-on) - a translation keeps the two lanes the
            # SAME length to the centimetre while keeping them side by side the whole way round,
            # which is what glendale-wf-racing's uphill start and single hairpin need.
            qx, qz = spec["pair_shift"]
            ptsR = resample([(x + float(qx), z + float(qz)) for x, z in ptsL], 2.0)
        elif spec.get("point_mirror"):
            # point symmetry (a 180 deg turn about (cx, cz)): the two lanes of a drag-strip floor
            # whose own start gates sit at OPPOSITE ENDS and whose finish beam is the same plane
            # across the middle (atlanta-2025-racing) are related by a half turn, not by a mirror
            pcx, pcz = spec["point_mirror"]
            ptsR = resample([(2.0 * pcx - x, 2.0 * pcz - z) for x, z in ptsL], 2.0)
        else:
            axis, at = spec["mirror"]
            ptsR = resample(mirror_points(ptsL, axis, at), 2.0)
        headR = heading360(ptsR[0], ptsR[1])

    lanes = []
    # THE MANDATORY OBSTACLES (`lanes[].jumps`): where along this lane the racing line climbs a ramp,
    # in arc-length metres, so the runtime can judge Monster Jam's 5-second "both front tyres inside
    # the white lines" rule against the lane's OWN data. See lane_jump_rules().
    floor_j = modal_floor(T)
    for idx, (pts, head) in enumerate(((ptsL, laneL["heading"]), (ptsR, round(headR, 2)))):
        wp = [[round(x, 2), round(z, 2)] for x, z in pts]
        st = lane_stats(T, boxes, wp)
        lanes.append({
            "index": idx,
            "side": "left" if idx == 0 else "right",
            "waypoints": wp,
            "start": [wp[0][0], wp[0][1], round(head, 1)],
            "gateHeadingDeg": ov["head"] if oval else spec["pose"][2],
            "finish": [wp[-1][0], wp[-1][1]],
            "length": round(st["length"], 2),
            "closed": bool(oval),
            "width": spec["lane_width"],
            "jumps": lane_jump_rules(T, floor_j, wp, spec["lane_width"]),
        })

    sep_start = round(math.hypot(lanes[0]["start"][0] - lanes[1]["start"][0],
                                lanes[0]["start"][1] - lanes[1]["start"][1]), 2)
    if oval:
        # START == FINISH. A closed lap race has ONE gate: the line across both lanes at the
        # start/finish line, which is both the start and the finish. src/raceGuidance.ts draws it
        # as its combined START-FINISH panel (it recognises the two planes as the same line).
        # The two GRID slots are not on it: lane 1 starts half a lap away (`grid`), so the gate's
        # b end is the point of LANE 1 that lies on the line, not lane 1's grid pose.
        g1 = ov["gate1"]
        gate_len = round(math.hypot(lanes[0]["start"][0] - g1[0], lanes[0]["start"][1] - g1[1]), 2)
        gate = {
            "a": [lanes[0]["start"][0], lanes[0]["start"][1]],
            "b": [round(g1[0], 2), round(g1[1], 2)],
            "headingDeg": float(ov["head"]),
            "width": round(gate_len + 10.0, 2),
            "laneWidth": spec["lane_width"],
            "depthM": 1.0,
            "from": ["authored"],
            "note": "authored START/FINISH gate: the oval is a closed circuit, so the start line "
                    "and the finish line are the SAME line across both lanes. The two GRID slots "
                    "are NOT both on it - lane 1 starts half a lap away on the opposite side of "
                    "the oval (see gridOffsetM), which is how a Monster Jam race is started",
        }
        startLine = dict(gate)
        finishLine = dict(gate)
    else:
        fl = spec["finish_line"]
        sl = dict(spec.get("start_line") or base.get("startLine") or {})
        if sl:
            startLine = {
                "a": list(sl.get("a") or [lanes[0]["start"][0], lanes[0]["start"][1]]),
                "b": list(sl.get("b") or [lanes[1]["start"][0], lanes[1]["start"][1]]),
                "headingDeg": float(spec["pose"][2]),
                "width": float(sl.get("width") or 12.0),
                "laneWidth": spec["lane_width"],
                "depthM": float(sl.get("depthM") or 1.0),
                "from": list(sl.get("from") or ["startTrigL", "startTrigR"]),
                "note": ("an AUTHORED start line across both lanes' grid poses: this level brings no "
                         "start gate of its own (no DragTriggers at all)"
                         if list(sl.get("from") or []) == ["authored"]
                         else "the level's own startTrigL/R gate line, unchanged"),
            }
        else:
            # an authored start line: one gate spanning both lanes' grid poses (the level has no
            # start trigger of its own, or - atlanta-25 - only a staging area off the dirt)
            startLine = {
                "a": [lanes[0]["start"][0], lanes[0]["start"][1]],
                "b": [lanes[1]["start"][0], lanes[1]["start"][1]],
                "headingDeg": float(spec["pose"][2]),
                "width": round(sep_start + 10.0, 2),
                "laneWidth": spec["lane_width"],
                "depthM": 1.0,
                "from": ["authored"],
                "note": "authored start line: the two lanes' grid poses, side by side across the "
                        "start straight",
            }
        finishLine = {
            "a": [round(v, 2) for v in fl["a"]],
            "b": [round(v, 2) for v in fl["b"]],
            "headingDeg": float(fl["headingDeg"]),
            "width": float(fl["width"]),
            "laneWidth": spec["lane_width"],
            "depthM": 1.0,
            "note": "authored finish line: a separate line from the start, on the same circuit, "
                    "facing the way the lanes arrive at it",
        }

    spawns = [{"lane": ln["index"], "x": ln["start"][0], "z": ln["start"][1],
               "headingDeg": ln["start"][2],
               "gateHeadingDeg": ov["head"] if oval else spec["pose"][2]} for ln in lanes]

    sep = lane_separation(ptsL, ptsR)
    vL = lane_stats(T, boxes, lanes[0]["waypoints"])
    vR = lane_stats(T, boxes, lanes[1]["waypoints"])
    carL = min([box_distance(b, x, z) for b in cars for x, z in lanes[0]["waypoints"]] or [999.0])
    carR = min([box_distance(b, x, z) for b in cars for x, z in lanes[1]["waypoints"]] or [999.0])
    lowL = min([box_distance(b, x, z) for b in bumps for x, z in lanes[0]["waypoints"]] or [999.0])
    lowR = min([box_distance(b, x, z) for b in bumps for x, z in lanes[1]["waypoints"]] or [999.0])
    if oval:
        # The two lanes are CONGRUENT copies of one loop translated sideways by `shift`, so the
        # distance between them is the same everywhere; measuring it at the same fraction of the
        # lap would compare points half a lap apart (lane 1 is rotated, see gridOffsetM).
        sh = ov["shift"]
        sp = round(math.hypot(sh[0], sh[1]), 2)
        sep = {"min": sp, "med": sp, "max": sp}

    def vblock(v, wp):
        return {"waypoints": len(wp), "lengthM": round(v["length"], 2),
                "terrainMinM": round(v["hmin"], 2), "terrainMaxM": round(v["hmax"], 2),
                "maxGrade": round(v["maxGrade"], 3), "minClearanceM": round(v["minClear"], 2),
                "offDirt": v["offDirt"], "minRadiusM": round(v["minRadius"], 2),
                "levelGates": gate_crossings(wp, gates)}

    def carblock(c):
        return round(c, 2)

    verify = {
        "lane0": vblock(vL, lanes[0]["waypoints"]),
        "lane1": vblock(vR, lanes[1]["waypoints"]),
        "minClearanceNote": "minClearanceM is the lane centreline's distance to the nearest "
                            "SOLID PROP that STANDS UP out of the dirt (a Jolt collider the "
                            "truck cannot drive through: 0.5 m or more above the terrain under "
                            "it, see wall_vs_bump in tools/build_race_lanes.py); 999 means there "
                            "is no such prop in reach (sunrise-2026-racing's only props are its "
                            "island's blue ramp, tires and pipes, all flush with the 1.47 m "
                            "island top - their distances are in minLowPropM); minCrushCarM is "
                            "the same for the crush cars, which are free bodies the truck is "
                            "meant to drive over (src/crush.ts) and which therefore never gate "
                            "a lane, and minLowPropM is the same for the level's own furniture "
                            "that is planted flush with or under the dirt (Fargo's two pipes "
                            "lie 0.13 m under the lip of the 0.91 m table-top) - a kerb the "
                            "truck rolls over, not a wall",
        "minCrushCarM": {"lane0": carblock(carL), "lane1": carblock(carR)},
        "minLowPropM": {"lane0": carblock(lowL), "lane1": carblock(lowR)},
        "laneSeparationM": sep,
        "minRadiusTarget": 8.0,
        "truckLockRadiusM": 5.32,
    }
    if oval:
        # the numbers the oval was designed on: how high each lane climbs on each straight, over
        # how many metres, and how much relief it leaves on the table
        floor = modal_floor(T)
        # THE TWO STRAIGHTS THE REPORT NAMES ARE READ OFF THE LOOP (straight_flags): A is the
        # straight the gate stands on and B the one half a lap round from it. That is the same
        # pair the old R/L/M formula gave when the gate was part-way down the pose's own straight,
        # and it still names the right pair when `gate_at` has put the gate somewhere else.
        total0 = loop_arc(ptsL)
        cum0 = [0.0]
        for i in range(1, len(ptsL)):
            cum0.append(cum0[-1] + math.hypot(ptsL[i][0] - ptsL[i - 1][0],
                                              ptsL[i][1] - ptsL[i - 1][1]))
        flags0 = straight_flags(ptsL)
        runs = {"A": straight_run_at(flags0, cum0, total0, 0.0),
                "B": straight_run_at(flags0, cum0, total0, total0 / 2.0)}
        climb = []
        for ln in lanes:
            wp = ln["waypoints"]
            s = [0.0]
            for i in range(1, len(wp)):
                s.append(s[-1] + math.hypot(wp[i][0] - wp[i - 1][0], wp[i][1] - wp[i - 1][1]))
            # RAMP CLIMB IS MEASURED ON THE LOOP, NOT FROM THE GRID: lane 1's waypoints start half
            # a lap round, so its own arc length is offset by `gridM` from lane 0's.
            off = ov["gridM"] if ln["index"] == 1 else 0.0
            hs = [T.height(p[0], p[1]) - floor for p in wp]
            sides = {}
            for key in ("A", "B"):
                idx = []
                for lo, hi in runs[key]:
                    idx += [i for i in range(len(s))
                            if lo - 1e-6 <= s[i] + off <= hi + 1e-6
                            or lo - 1e-6 <= s[i] + off - loop_arc(ptsL) <= hi + 1e-6]
                idx = sorted(set(idx))
                sides[key] = {"maxAboveFloorM": round(max([hs[i] for i in idx] or [0.0]), 2),
                              "metresAbove0p5M": round(sum(1 for i in idx if hs[i] >= 0.5) * 2.0, 0)}
            climb.append(sides)
        # the two GRID slots: how far apart along the loop, and the angle they subtend at the
        # centre of the oval (0.5 of a lap = 180 deg = opposite sides of the track)
        cx = sum(p[0] for p in ptsL) / max(1, len(ptsL))
        cz = sum(p[1] for p in ptsL) / max(1, len(ptsL))
        a0v = math.atan2(ptsL[0][0] - cx, ptsL[0][1] - cz)
        a1v = math.atan2(ptsR[0][0] - cx, ptsR[0][1] - cz)
        ang = abs((math.degrees(a1v - a0v) + 360.0) % 360.0)
        if ang > 180.0:
            ang = 360.0 - ang
        verify["grid"] = {
            "gridOffsetM": round(ov["gridM"], 2),
            "gridOffsetFrac": round(ov["grid"], 3),
            "lane0Spawn": [lanes[0]["start"][0], lanes[0]["start"][1]],
            "lane1Spawn": [lanes[1]["start"][0], lanes[1]["start"][1]],
            "spawnDistanceM": round(math.hypot(lanes[0]["start"][0] - lanes[1]["start"][0],
                                               lanes[0]["start"][1] - lanes[1]["start"][1]), 2),
            "spawnAngleDeg": round(ang, 1),
            "note": "the two grid slots sit on OPPOSITE SIDES of the oval (half a lap apart), "
                    "which is how a Monster Jam two-truck race is started; both lanes are the "
                    "same length and both run `laps` laps, so the race distance is identical. "
                    "The START==FINISH gate across both lanes stays the one line at the "
                    "start/finish (startLine == finishLine): see startLine.b",
        }
        verify["rampClimb"] = {
            "floorM": round(floor, 2),
            "note": "height of the dirt under each lane on the oval's two straights (m above the "
                    "floor level), measured from the waypoints that are on the straights. Lane "
                    "1 is rotated half a lap (see grid), so its straights are measured with that "
                    "offset applied: A and B are the SAME two straights for both lanes",
            "lane0": {"straightA": climb[0]["A"], "straightB": climb[0]["B"]},
            "lane1": {"straightA": climb[1]["A"], "straightB": climb[1]["B"]},
            "loopClosed": True,
            "laps": int(spec.get("laps", 1)),
            "cornerRadiusM": ov["R"],
            "straightSpanM": ov["S"],
            "laneShiftM": ov["shift"],
        }
    if spec.get("turn_report") and oval:
        # "HIT THE RAMPS ON THE STRAIGHTS, NOT IN THE TURNS" - the user's rule for an arena oval,
        # measured instead of promised. verify.laneJumps says the line drives OVER a ramp; this
        # says WHERE on the lap it does it: the arc position, whether the crossing overlaps a
        # corner arc at all (the four corner boxes of the authored rounded rectangle, measured by
        # geometry rather than by a heading flag), and the metres of straight between the corner
        # arc and the ramp's toe either side. A ramp the loop takes in a turn reports
        # inTurn: true with straightBeforeM ~ 0, which is the failure this exists to catch.
        o = spec["oval"]
        osh = o.get("shift", 0.0)
        if isinstance(osh, (int, float)):
            osh = (0.0, float(osh)) if str(o.get("axis", "x")) == "x" else (float(osh), 0.0)
        turns = {}
        for ln in lanes:
            ddx, ddz = (float(osh[0]), float(osh[1])) if ln["index"] == 1 else (0.0, 0.0)
            turns["lane%d" % ln["index"]] = lane_ramp_turns(
                T, floor, ln["waypoints"], corner_arc_boxes(o, ddx, ddz))
        verify["laneRampTurns"] = {
            "note": "WHERE ALONG THE LAP each lane crosses a ramp (%0.2f m or more of dirt above "
                    "the %0.2f m modal floor), and whether that crossing is on a STRAIGHT or in a "
                    "TURN: `inTurn` is true when ANY sample of the run is inside one of the four "
                    "corner-arc boxes of the authored oval (cornerRadiusM, measured by geometry, "
                    "not by a heading flag), `straightBeforeM` / `straightAfterM` are the metres "
                    "of straight between the crossing and the corner arc either side, and "
                    "`crestRollM` is the cross-slope over the two wheel lines at the apex. "
                    "arcsM lists the four corner arcs as arc-length spans along that lane's own "
                    "lap." % (0.15, floor),
            "thresholdM": 0.15,
            "cornerRadiusM": ov["R"],
            "lane0": {"arcsM": turns["lane0"]["arcsM"], "ramps": turns["lane0"]["runs"]},
            "lane1": {"arcsM": turns["lane1"]["arcsM"], "ramps": turns["lane1"]["runs"]},
        }
    if spec.get("grade_report"):
        # The grade the truck actually pulls on each lane, and how far it leans (see lane_profile).
        # Only the layouts that state they want it get the block, so a track without it keeps the
        # racing.json it already had, byte for byte.
        verify["gradeProfile"] = {
            "lane0": lane_profile(T, lanes[0]["waypoints"]),
            "lane1": lane_profile(T, lanes[1]["waypoints"]),
        }
    if spec.get("jump_report"):
        # WHAT THE LANE ACTUALLY DRIVES OVER, measured on the installed terrain rather than
        # promised in the route text: every contiguous run of the lane centreline whose dirt
        # stands `thr` m or more above the modal floor, with the apex, where it is and how long
        # the run is. This is the proof a layout goes OVER a jump (a racing line that passes
        # beside one reads as no run at all). Opt-in, so a layout that does not ask for it keeps
        # the racing.json it already had, byte for byte.
        verify["laneJumps"] = {
            "note": "dirt under the lane centreline, m above the modal floor (%0.2f m here): every "
                    "contiguous run of the lane at or above %0.2f m, with its apex height, the "
                    "waypoint the apex sits on, the run's own length and the metres of it above "
                    "0.5 m. A line that passes BESIDE a jump shows no run; one that drives over it "
                    "shows the apex it climbed." % (modal_floor(T), 0.30),
            "thresholdM": 0.30,
            "lane0": lane_jumps(T, modal_floor(T), lanes[0]["waypoints"]),
            "lane1": lane_jumps(T, modal_floor(T), lanes[1]["waypoints"]),
        }

    laps = int(spec.get("laps", 1)) if oval else 1
    out = dict(base)
    out.update({
        "id": track_id,
        "lanes": lanes,
        "startLine": startLine,
        "finishLine": finishLine,
        "lapLength": round(lanes[0]["length"], 2),
        "laps": laps,
        "raceDistance": round(lanes[0]["length"] * laps, 2),
        "spawns": spawns,
        "method": "authored",
        "route": spec["route"],
        "verify": verify,
        "laneSeparationM": round(math.hypot(lanes[0]["start"][0] - lanes[1]["start"][0],
                                           lanes[0]["start"][1] - lanes[1]["start"][1]), 2),
        "generatedBy": "tools/build_race_lanes.py",
    })
    if spec.get("generated_by"):
        # a layout whose shipped file credits a second generator alongside this tool
        # (glendale-wf-racing's mirror was authored by scratch mj/glendale-mirror/): keep the
        # file's own credit so a rebuild reproduces those bytes exactly
        out["generatedBy"] = spec["generated_by"]
    out["methodNote"] = (
        "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam two-lane one-lap "
        "sprint: each lane is an OPEN path from its start gate to the finish line, laid from "
        "the grid pose as straight runs and turns of an explicit radius, resampled every 2 m. "
        "The start gates, the mirror plane and the checkpoint doors are the level's own "
        "(DragTriggersL/R); the drivable dirt, the grades and the prop clearance are measured "
        "back into verify. tools/import_track.py will not replace a layout whose method is "
        "'authored', so a re-import cannot undo this route."
    )
    if spec.get("lane_mode") == "oval":
        out["methodNote"] = (
            "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam two-lane ARENA "
            "OVAL: ONE closed loop laid as two straights and four corners of an explicit radius, "
            "with lane 1 the same loop translated sideways by %.1f m so both lanes are the same "
            "length. THE TWO TRUCKS START ON OPPOSITE SIDES OF THE TRACK, the way a Monster Jam "
            "race is started: lane 1's waypoints are the loop ROTATED half a lap (rotate_closed), "
            "so its grid slot is the far side of the oval, and both lanes run `laps` = %d laps "
            "from their own grid to their own finish - the same race distance for both. The "
            "START line and the FINISH line are the SAME gate across both lanes at the "
            "start/finish (`startLine` == `finishLine`, `lanes[].closed` is true, which "
            "src/racing.ts honours): lane 0 crosses it at the end of its %d laps, lane 1 crosses "
            "it at its own start/finish point half a lap round (src/racing.ts tests the shared "
            "plane AND each lane's own finish plane, gated on 90%% of the lane's own length, so a "
            "half-lap head start cannot steal the heat). The two straights are laid ON the "
            "level's own sculpted dirt ramps where the floor allows; the drivable dirt, the ramp "
            "climbs, the grades, the corner radii, the solid-prop clearance and the grid offset "
            "are all measured back into verify. tools/import_track.py will not replace a layout "
            "whose method is 'authored', so a re-import cannot undo this route."
            % (abs(float(spec["oval"]["shift"])) if isinstance(spec["oval"]["shift"], (int, float))
               else math.hypot(*[float(v) for v in spec["oval"]["shift"]]), laps, laps)
        )
    elif spec.get("lane_mode") == "offset":
        out["methodNote"] = (
            "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam two-lane "
            "one-lap sprint: ONE course, laid from its grid pose as straight runs and turns of "
            "an explicit radius, and the two lanes are that centreline shifted sideways along "
            "its own normal by %.1f m either side, so the trucks race wheel to wheel the whole "
            "way round and the inner lane's corners keep an authored radius. Each lane is an "
            "OPEN path from the start line to a SEPARATE finish line; the drivable dirt, the "
            "grades, the corner radii and the prop clearance are measured back into verify. "
            "tools/import_track.py will not replace a layout whose method is 'authored', so a "
            "re-import cannot undo this route." % abs(float(spec["lane_offsets"][0]))
        )
    elif spec.get("pair_shift"):
        out["methodNote"] = (
            "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam two-lane "
            "OPEN course: ONE route, laid from its grid pose as straight runs and turns of an "
            "explicit radius, and lane 1 is that route TRANSLATED by (%.2f, %.2f) m, so the two "
            "trucks start SIDE BY SIDE and the two lanes are the same length to the centimetre "
            "the whole way round (an offset pair would make the inside lane 4*pi*half shorter at "
            "every corner, and a mirror image of an out-and-back course is driven the other way "
            "round). Each lane is an OPEN path from the start line to a SEPARATE finish line; the "
            "drivable dirt, the grades, the jumps, the corner radii and the prop clearance are "
            "measured back into verify. tools/import_track.py will not replace a layout whose "
            "method is 'authored', so a re-import cannot undo this route."
            % (float(spec["pair_shift"][0]), float(spec["pair_shift"][1]))
        )
    if spec.get("meta"):
        out["source"] = (load_json(track_id, "meta.json") or {}).get("sourceLevel") or track_id
        # OPEN or CLOSED? The text has to follow the lane the file actually carries: an open
        # start->finish lane (every layout except the arenas' ovals) is NOT "closed", and saying
        # so was a regression when the oval mode landed - `lanes[].closed` is false on those and
        # src/racing.ts honours it, so no closing segment is invented.
        wp_note = ("OPEN lane, one lap: waypoints[0] is the grid pose on the start line and "
                   "the last point is the finish line. `lanes[].closed` is false and "
                   "src/racing.ts honours it, so no closing segment is invented")
        fin_note = ("the lane's own last waypoint (where it crosses finishLine); the start "
                    "line and the finish line are two different places on the course")
        if spec.get("lane_mode") == "oval":
            wp_note = ("CLOSED lane of one lap: waypoints[0] is that lane's GRID pose and the "
                       "last point is the same place, so the polyline is the whole circuit. "
                       "`lanes[].closed` is true and src/racing.ts unrolls it `laps` times. "
                       "LANE 1's waypoints are the SAME loop rotated half a lap: the two grid "
                       "poses are on OPPOSITE SIDES of the oval (see verify.grid)")
            fin_note = ("the same point as that lane's start (`finish` == `start`): each lane's "
                        "start line IS its finish line, `laps` whole laps of it make that lane's "
                        "race distance, and the shared startLine/finishLine gate across both "
                        "lanes is the one drawn line at lane 0's grid")
        out["convention"] = {
            "frame": "three.js plan: [x, z] with x right and z toward the viewer (BeamNG y = -z)",
            "headingDeg": "the ENGINE's yaw, i.e. three.js Object3D.rotation.y in degrees, which "
                          "is what src/racing.ts headingOf() returns: 0 = +Z, 90 = +X, 180 = -Z, "
                          "270 = -X, forward = (sin h, 0, cos h) because the truck's forward axis "
                          "is its local +Z",
            "start": "[x, z, headingDeg] = the grid pose: headings equal to rotation.y, so "
                     "Euler(0, heading*PI/180, 0) faces the truck down the lane",
            "waypoints": wp_note,
            "finish": fin_note,
            "width": "startLine/finishLine `width` is the drawn span a->b in metres (a crossing "
                     "plane built with half = width/2 therefore spans both lanes); `laneWidth` "
                     "is one lane's width at the line",
        }
        out["gates"] = gates_block(track_id)
        if spec.get("mirror") and not oval:
            axis, at = spec["mirror"]
            out["mirrorAxis"] = {
                "point": [round(float(at), 2), round(float(spec["pose"][1]), 2)] if axis == "x"
                         else [round(float(spec["pose"][0]), 2), round(float(at), 2)],
                "dir": [1.0, 0.0] if axis == "x" else [0.0, 1.0],
            }
            if spec.get("mirror_note"):
                # a layout whose mirror plane needs explaining (glendale-wf: the plane sits 1.00 m
                # off the floor's own measured symmetry plane, and WHY is part of the contract)
                out["mirrorAxis"]["note"] = spec["mirror_note"]
        elif spec.get("pair_shift"):
            out["mirrorAxis"] = {
                "point": [round(float(spec["pose"][0]) + float(spec["pair_shift"][0]), 2),
                          round(float(spec["pose"][1]) + float(spec["pair_shift"][1]), 2)],
                "dir": [0.0, 1.0] if float(spec["pair_shift"][0]) == 0.0 else [1.0, 0.0],
                "note": "TRANSLATION: lane 1 is lane 0 shifted by pair_shift (%.2f, %.2f) m, so the "
                        "two lanes are the same length to the centimetre and stay side by side for "
                        "the whole route (not a mirror image, which would run the course the other "
                        "way round)" % (float(spec["pair_shift"][0]), float(spec["pair_shift"][1])),
            }
        elif spec.get("point_mirror"):
            out["mirrorAxis"] = {
                "point": [round(float(spec["point_mirror"][0]), 2),
                          round(float(spec["point_mirror"][1]), 2)],
                "note": "POINT symmetry: lane 1 is lane 0 rotated 180 deg about this point "
                        "(the two start gates are at opposite ends of the strip and the finish "
                        "beam is one plane across the middle)",
            }
        if spec.get("lane_mode") == "oval":
            out["laneMode"] = ("oval: one closed loop, lane 1 shifted %.1f m sideways and started "
                               "half a lap round (opposite sides of the track), start line == "
                               "finish line" % (abs(float(spec["oval"]["shift"]))
                                                if isinstance(spec["oval"]["shift"], (int, float))
                                                else math.hypot(*[float(v) for v in spec["oval"]["shift"]])))
        elif spec.get("pair_shift"):
            out["laneMode"] = ("pair: ONE authored route, lane 1 = lane 0 translated (%.2f, %.2f) m "
                               "so both lanes are the same length and start side by side"
                               % (float(spec["pair_shift"][0]), float(spec["pair_shift"][1])))
        else:
            out["laneMode"] = "offset: one centreline, two lanes side by side" \
                if spec.get("lane_mode") == "offset" else "mirror"
        if spec.get("lane_mode_note"):
            # a layout whose lane mode needs the full story (glendale-wf: a mirror about a plane
            # 1.00 m off the floor's own symmetry plane, so the AI does not ride the mirror-ridge)
            out["laneMode"] = spec["lane_mode_note"]
        if spec.get("method_note"):
            out["methodNote"] = spec["method_note"]
        # OPTIONAL PER-TRACK AI TUNING. A layout can ask for a gentler (or bolder) AI than the
        # global AiTuning by carrying an `ai` block: src/racing.ts reads `ai.cornerGScale` and
        # multiplies the rating-scaled cornering budget by it. It exists because a lane can be
        # geometrically legal and still be past what the truck can hold: Houston's 11.5 m hairpin
        # with a rim whoop on it put the AI 7 m off-line at the stock 0.66 g, and 0.8x brings it
        # back to 2.8 m with a FASTER lap (it stops scrubbing the slide).
        if spec.get("ai"):
            out["ai"] = dict(spec["ai"])
    path = os.path.join(TRACKS, track_id, "racing.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=1)
        fh.write("\n")
    return out


def build_tracks(tracks, index: bool = True) -> int:
    rc = 0
    built = []
    for t in tracks:
        if t not in LAYOUTS:
            print("!! %s: no authored layout" % t)
            rc = 1
            continue
        doc = build_one(t)
        built.append(t)
        v = doc["verify"]
        print("%s: method=authored lap=%.1f m  lane0 %d wp / lane1 %d wp" %
              (t, doc["lapLength"], len(doc["lanes"][0]["waypoints"]),
               len(doc["lanes"][1]["waypoints"])))
        for k in ("lane0", "lane1"):
            d = v[k]
            print("  %s: len %.1f  h %.2f..%.2f  maxGrade %.3f  minRadius %.2f  minClear %.2f  "
                  "offDirt %d" % (k, d["lengthM"], d["terrainMinM"], d["terrainMaxM"],
                                  d["maxGrade"], d["minRadiusM"], d["minClearanceM"],
                                  d["offDirt"]))
            print("       level gates: %s" % d["levelGates"])
        if v.get("rampClimb"):
            ramp = v["rampClimb"]
            print("  oval: %d laps of %.1f m, corners R %.1f, straights %.1f m apart, shift %s m"
                  % (ramp["laps"], doc["lapLength"], ramp["cornerRadiusM"], ramp["straightSpanM"],
                     ramp["laneShiftM"]))
            for k in ("lane0", "lane1"):
                print("        %s ramp climb: A +%.2f m (%.0f m of ramp)  B +%.2f m (%.0f m of ramp)"
                      % (k, ramp[k]["straightA"]["maxAboveFloorM"],
                         ramp[k]["straightA"]["metresAbove0p5M"],
                         ramp[k]["straightB"]["maxAboveFloorM"],
                         ramp[k]["straightB"]["metresAbove0p5M"]))
        if v.get("laneJumps"):
            for k in ("lane0", "lane1"):
                js = v["laneJumps"][k]
                print("        %s jumps: %s" % (k, "  ".join(
                    "%0.2f m over %0.1f m at (%0.2f,%0.2f)" %
                    (j["apexAboveFloorM"], j["runM"], j["apexAt"][0], j["apexAt"][1])
                    for j in js) or "none"))
        # THE RUNTIME'S OWN LIST (`lanes[].jumps`): the obstacles the 5-second rule is judged on.
        for li, ln in enumerate(doc["lanes"]):
            jl = ln.get("jumps") or []
            print("        lane%d RULES: %d obstacle%s%s" % (
                li, len(jl), "" if len(jl) == 1 else "s",
                "" if not jl else "  " + "  ".join(
                    "s %0.1f..%0.1f apex %0.2f @%.1f (face %0.2f, half %0.2f)" %
                    (j["s0"], j["s1"], j["apexM"], j["s1"] - j["s0"], j["faceM"], j["halfWidthM"])
                    for j in jl)))
        print("  lane separation min/med/max: %.1f / %.1f / %.1f m" %
              (v["laneSeparationM"]["min"], v["laneSeparationM"]["med"],
               v["laneSeparationM"]["max"]))
    if built and index:
        refresh_index(built)
    elif built:
        # --no-index: report the rows a caller has to apply to index.json instead of writing it
        for t in built:
            rdoc = load_json(t, "racing.json") or {}
            print("index row %s: racing=true racingLanes=%d lapLength=%s laps=%s method=%s"
                  % (t, len(rdoc.get("lanes") or []), rdoc.get("lapLength"), rdoc.get("laps"),
                     rdoc.get("method", "authored")))
    return rc


def refresh_index(tracks) -> None:
    """Keep public/assets/tracks/index.json's racing fields in step with racing.json.

    The importer writes those fields (racing / racingLanes / lapLength / laps / method) only for
    layouts it DERIVES, so the authored ones have to mirror their racing.json themselves: the
    picker and `window.__TRACKS` read the index, and a stale lap length there is a lie about the
    course the trucks actually drive. Uses import_track's own read_index / write_index so the
    file's bytes, key order and row order stay exactly as the importer leaves them.
    """
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import import_track as it
    rows = it.read_index()
    changed = 0
    for row in rows:
        tid = row.get("id")
        if tid not in tracks:
            continue
        rdoc = load_json(tid, "racing.json")
        if not rdoc:
            continue
        before = json.dumps(row, sort_keys=True)
        row["racing"] = True
        row["racingLanes"] = len(rdoc.get("lanes") or [])
        row["lapLength"] = rdoc.get("lapLength")
        row["laps"] = rdoc.get("laps")
        row["method"] = rdoc.get("method", "authored")
        if json.dumps(row, sort_keys=True) != before:
            changed += 1
    it.write_index(rows)
    print("index.json: %d row%s refreshed" % (changed, "" if changed == 1 else "s"))


if __name__ == "__main__":
    sys.exit(main())
