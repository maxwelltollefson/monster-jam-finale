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
                 "wmt-albuquerque-2026-racing", "wmt-tacoma-2026-racing")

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


def load_json(track_id: str, name: str):
    p = os.path.join(TRACKS, track_id, name)
    if not os.path.isfile(p):
        return None
    return json.load(open(p, "r", encoding="utf-8"))


# --------------------------------------------------------------------------- footprints


def prop_boxes(track_id: str) -> list:
    """Every prop of the track as a plan box: {id, x, z, sx, sz, yaw, h, kind}."""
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
        if sz:
            sx, sy, szm = float(sz[0]) * scv[0], float(sz[1]) * scv[1], float(sz[2]) * scv[2]
        else:
            sx, sy, szm = 3.0 * scv[0], 1.0 * scv[1], 4.0 * scv[2]
        out.append({"id": str(e.get("id") or e.get("model") or "prop"), "kind": "prop",
                    "x": float(pos[0]), "z": float(pos[2]), "sx": sx, "sz": szm,
                    "yaw": math.radians(yaw), "h": sy, "y": float(pos[1])})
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
    ap.add_argument("cmd", choices=["map", "build", "verify"], nargs="?", default="map")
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
        return build_tracks(tracks)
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
    boxes = prop_boxes(track_id) + vehicle_boxes(track_id)
    print("%s: method=%s lap=%.1f m lanes=%d" % (track_id, rdoc.get("method"),
                                                 rdoc.get("lapLength", 0.0),
                                                 len(rdoc.get("lanes") or [])))
    for ln in rdoc.get("lanes") or []:
        wp = ln["waypoints"]
        st = lane_stats(T, boxes, wp)
        pr = lane_profile(T, wp)
        print("  lane %s: %d wp, len %.1f m, h %.2f..%.2f, max grade %.3f, min radius %.2f m, "
              "min prop clearance %.2f m, off-dirt %d"
              % (ln.get("index"), len(wp), st["length"], st["hmin"], st["hmax"], st["maxGrade"],
                 st["minRadius"], st["minClear"], st["offDirt"]))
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
            "minClear": min_clear, "minRadius": min_radius(wp), "offDirt": off_dirt}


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


def heading_of(a, b) -> float:
    """The engine's yaw (0 = +Z, 90 = +X), i.e. atan2(dx, dz) in degrees."""
    return math.degrees(math.atan2(b[0] - a[0], b[1] - a[1]))


# --------------------------------------------------------------------------- the two layouts
#
# The two routes, as turtle commands from the level's own grid pose. Everything else is the
# level's own data: the start gate position and heading, the mirror plane, the checkpoint doors,
# the drivable dirt and the props all come from the files, so a re-import of the same level
# reproduces the same field.

LAYOUTS = {
    # ------------------------------------------------------------------ the 2026 arena batch
    # Sunrise 2026 Racing: the arena floor is a 97 x 35.5 m pad with ONE sculpted island (x -11..14,
    # z -105.5..-86.5, up to 1.98 m) in the middle and 8 m of flat apron either side of it. The
    # level paints its own racing surface around that island (BM_Dirt_Track ribbons 6 m wide,
    # x -26..33 / z -111..-82.3), so the course is a stadium oval that laps the island on the flat
    # apron: dead-flat lanes (along-path grade 0.000), 9.1 m minimum radius, 160 m lap.
    "sunrise-2026-racing": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (0.0, -109.6, 90.0),
        "lane_offsets": (-3.0, 3.0),
        # east along the start straight (z = -109.6) -> 13.6 m radius sweeper round the east end
        # -> west along the back straight (z = -82.4) -> 13.6 m sweeper round the west end ->
        # east again to the FINISH 18 m short of the start line.
        "cmds": [("S", 28.0), ("T", -180.0, 13.6), ("S", 56.0), ("T", -180.0, 13.6), ("S", 10.0)],
        "finish_line": {"a": [-18.0, -112.6], "b": [-18.0, -106.6], "headingDeg": 90.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "Sunrise2026 (the zip's RACING layout - info.json: 'Sunrise, FL - Racing - 2026 "
                 "Custom') has NO DragTriggers group at all, so nothing can be derived: its own "
                 "racing surface is the two BM_Dirt_Track / BM_Dirt_Smooth ribbon bands that lap "
                 "the sculpted island. The course is authored as that loop: a 56 m start straight "
                 "at z = -109.6 heading east (lane 0 at z = -106.6, lane 1 at z = -112.6, 6 m "
                 "apart), a 13.6 m radius sweeper round the east end (apex x = 41.6), the back "
                 "straight west at z = -82.4, a 13.6 m sweeper round the west end (apex x = -41.6) "
                 "and the FINISH at x = -18, 18 m short of the start line. The island (the 8-pack "
                 "blue ramp, tires, pipes and one crush car) stays in the infield. Both lanes are "
                 "flat to the centimetre (along-path grade 0.000, cross-slope 0.198 at one waypoint "
                 "on the island's skirt), min radius 9.12 m against the truck's 5.32 m lock, and "
                 "the lanes sit 0.9 m inside the imported heightmap edge - the same rim the level's "
                 "own paint runs to (ribbons reach z -112.2 / -80.5).",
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
    "wmt-fargo-2026-racing": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (61.5, -13.0, 0.0),
        "lane_offsets": (-3.0, 3.0),
        "cmds": [("S", 78.0)],
        "finish_line": {"a": [58.5, 65.0], "b": [64.5, 65.0], "headingDeg": 0.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "WMTFargo2026R is a prop-dense indoor arena: the imported floor is a raised "
                 "plateau (up to 3.52 m) carrying 136 prop placements and 24 spawned vehicles, and "
                 "its derived Dijkstra lanes kinked down to 1.12 m radius. Authored instead as the "
                 "longest clean two-lane sprint on the plateau: north along z from (61.5, -13) to "
                 "(61.5, 65), lanes at x = 58.5 and x = 64.5, 78 m, dead flat along the path "
                 "(climb 0.000, cross-slope 0.000), 3.1 m clear of the nearest obstacle, 9.5 m "
                 "inside the heightmap edge. AI lap measured in game: 6.35 s, 0 respots, upY 0.99.",
    },
    "wmt-nashville-2026-racing": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (-20.5, -28.0, 0.0),
        "lane_offsets": (-3.0, 3.0),
        "cmds": [("S", 48.0)],
        "finish_line": {"a": [-23.5, 20.0], "b": [-17.5, 20.0], "headingDeg": 0.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "WMTNashville2026R: the derived loop could not be driven - the AI oscillated "
                 "s 11 -> 41 -> 12 -> 39 m, rolled over at t 22 s (upY 0.0), respotted, and never "
                 "finished a 68.5 m lap in 40 s. Its lanes kinked to 0.64 m radius. Authored as a "
                 "sprint on the wide flat apron WEST of the ramp complex: north along z from "
                 "(-20.5, -28) to (-20.5, 20), lanes at x = -23.5 and x = -17.5, 48 m, dead flat "
                 "(climb 0.000, cross-slope 0.000), 5.9-7.8 m clear of every prop. The finish line "
                 "is 4.5 m inside the heightmap edge: a longer sprint put it 1.5 m from the rim, "
                 "where the AI reached z 22.2 of 23.5, stopped, reversed and never crossed.",
    },
    "wmt-albuquerque-2026-racing": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (9.5, 55.5, 90.0),
        "lane_offsets": (-3.0, 3.0),
        "cmds": [("S", 40.0)],
        "finish_line": {"a": [49.5, 52.5], "b": [49.5, 58.5], "headingDeg": 90.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "WMTAlbequerque2026R (Tingley Coliseum): 102 x 39.7 m of floor with the ramp "
                 "complex filling the middle. Authored as the longest clean sprint: east along x "
                 "from (9.5, 55.5) to (49.5, 55.5), lanes at z = 52.5 and z = 58.5, 40 m, flat "
                 "(climb 0.000, cross-slope 0.001), 3.9-4.2 m clear, 7 m inside the heightmap edge.",
    },
    "wmt-tacoma-2026-racing": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (68.0, -18.0, 0.0),
        "lane_offsets": (-3.0, 3.0),
        "cmds": [("S", 58.0)],
        "finish_line": {"a": [65.0, 40.0], "b": [71.0, 40.0], "headingDeg": 0.0, "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "WMTTacoma2026R (Tacoma Dome): 116 x 64 m of floor, 92 obstacle boxes and a "
                 "derived lane pair whose two lanes were 102.6 m and 30.8 m long (not a pair at "
                 "all) with 0.77 m radius kinks. Authored as the long clean sprint on the east "
                 "apron the level leaves open: north along z from (68, -18) to (68, 40), lanes "
                 "at x = 65 and x = 71, 58 m, flat to 5 cm, 3.7-4.8 m clear, 4.5 m inside the edge.",
    },
    # ------------------------------------------------------------------ the 2026-12 batch
    # Four more tracks given an authored course. None of these levels has a startTrig gate, so
    # the grid is AUTHORED too: one course, two lanes side by side (`lane_mode: offset`) 6-7 m
    # apart, which is what a Monster Jam two-lane race actually is and what these fields can
    # hold - a 54 m deep drag strip (atlanta-25) and a floor with a 55 x 46 m track prop in the
    # middle (atlanta-2009) cannot hold two mirror circuits 30 m apart.
    "mj-detroit-2022-racing": {
        "lane_mode": "offset",
        "lane_width": 6.5,
        "pose": (-42.0, 18.0, 180.0),
        "lane_offsets": (-3.5, 3.5),
        # Counter-clockwise round the freestyle floor's jump complex: north up the west
        # straight, three 12 m radius sweepers (NW, NE, SE), finish on the south straight.
        "cmds": [("S", 38.0), ("T", -90.0, 12.0), ("S", 60.0), ("T", -90.0, 12.0),
                 ("S", 40.0), ("T", -90.0, 12.0), ("S", 42.0)],
        "finish_line": {"a": [-12.0, 28.5], "b": [-12.0, 35.5], "headingDeg": 270.0, "width": 17.0},
        "meta": True,
        "grade_report": True,
        "route": "MJ_Detroit_2022R (the zip's separate RACING level, not the freestyle one) has "
                 "no DragTriggers gates of its own, so the whole course is authored on its flat "
                 "2.05 m dirt plateau. Start on the west straight at (-38.5, 18) heading north "
                 "-> north 38 m to the north-west corner -> 12 m radius sweeper east -> east "
                 "along the north straight at z = -32, 6-8 m clear of the 4.8 m jump mound the "
                 "level sculpted at x 8..20 / z -25..-14 -> 12 m sweeper south at the north-east "
                 "corner -> south down the east straight at x = 38, 11 m west of the isolated "
                 "kicker at x 49..58 -> 12 m sweeper west at the south-east corner -> west along "
                 "the south straight at z = +34 -> FINISH at x = -12, 30 m short of the start "
                 "line. Two lanes 7 m apart the whole way round (the player inside, 8.5 m lane "
                 "corner radius, the AI 15.5 m), lap 219.9 m. The plateau is dead flat: the "
                 "along-path grade never leaves +-0.01 and the lanes never rise 3 cm.",
    },
    "atlanta-2009-racing": {
        "lane_mode": "offset",
        "lane_width": 6.0,
        "pose": (44.0, 34.4, 270.0),
        "lane_offsets": (-3.0, 3.0),
        # Around the atlanta09track prop: west along the south straight, a 19 m radius sweeper
        # up the west corridor, a CHAMFERED north-west corner (two 45 deg / 10 m arcs and a
        # 17 m diagonal) threading the gap between the prop and the NW dumpsters, then east
        # along the north straight to the finish.
        "cmds": [("S", 58.0), ("T", -90.0, 19.0), ("S", 24.4), ("T", -45.0, 10.0),
                 ("S", 17.0), ("T", -45.0, 10.0), ("S", 31.4)],
        "finish_line": {"a": [20.42, -28.02], "b": [20.42, -34.02], "headingDeg": 90.0,
                        "width": 16.0},
        "meta": True,
        "grade_report": True,
        "route": "Atlanta2009racing has no DragTriggers gates; its own racing lanes are the "
                 "TrackPaint ribbons BM_TrackPaint_ATL09RacingLaneA/B, which run north-south 34 m "
                 "apart (x = -2.7 and x = 31.5) OVER the 54.9 x 46.5 m atlanta09track prop - and "
                 "the whole field under it is flat 0.15 m dirt, so the course is authored on the "
                 "flat apron around that prop. Start on the south straight at (44, 31.4) heading "
                 "west -> 58 m west along z = 34.4 (the level's own startpole at (-13.2, 34.4) "
                 "stands in the 6 m gap between the lanes) -> 19 m radius sweeper at the "
                 "south-west corner up into the west corridor at x = -33 (the prop's west face is "
                 "x = -13.5, the level's dumpster row is x = -41..-45) -> north 24 m -> the "
                 "north-west corner is a CHAMFER, two 45 degree sweeps of 10 m radius joined by a "
                 "17 m diagonal, thread the 15 m gap between the prop's north-west corner and the "
                 "NW dumpster/banner stack -> east along the north straight at z = -31 -> FINISH "
                 "at x = +20.4 on the north straight, with 20 m of north straight left as "
                 "run-off. Two lanes 6 m apart, lap 166.8 m, corner radii 19/16 m on the sweeper "
                 "and 7/13 m on the chamfer, max grade 0.09, prop clearance 2.9 m.",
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
        "mirror": ("z", -71.0),
        "lane_width": 7.17,
        "pose": (30.16, -54.93, 270.0),
        # Off the line due west, an S-bend (9 m then 8 m radius) down into the wide flat south
        # band, a long west straight along z = -38 to the foot of the west embankment, then the
        # race CLIMBS THE EMBANKMENT: an 18 m sweeper up the bank to the top of the turn at
        # x = -80 (6.3 m above the field), a 10 m sweeper back east off it, then the back
        # straight over the central table-top jump to the finish.
        #
        # The west bank is the level's own raised bank (relief 10.2 m at the crest, painted as
        # dirt racing surface by the level author, and the reason the level puts checkpoint 2 at
        # x = -45 on the way IN to it). It is a 0.10 grade at its foot and 0.40-0.44 at the top,
        # so the two sweepers keep the lane off the fall line: the arc's heading is already
        # turning north before the grade reaches 0.4, which is what keeps the along-path grade
        # at 0.27 (climb) / 0.31 (descent) - see verify.gradeProfile.
        "cmds": [("S", 1.5), ("T", 90.0, 9.0), ("T", -90.0, 8.0), ("S", 73.66), ("T", -90.0, 18.0),
                 ("T", -90.0, 10.0), ("S", 112.0)],
        "finish_line": {"a": [42.0, -76.07], "b": [42.0, -65.93], "headingDeg": 90.0,
                        "width": 22.0},
        "grade_report": True,
        "route": "start on the level's own start gate at (30.16, -54.93) heading west (-X) -> "
                 "S-bend off the line (9 m then 8 m radius) down into the wide flat south band, "
                 "through the level's checkpoint 1 door at x = 12 -> long west straight along "
                 "z = -38 to the foot of the west embankment at x = -62 -> 18 m sweeper UP the "
                 "embankment (the level's own 10.2 m west bank; 5.9 m of climb, along-path "
                 "grade 0.27) to the top of the turn at x = -80, 6.3 m above the field -> 10 m "
                 "sweeper back east off the bank (descent grade 0.31) through the level's "
                 "checkpoint 2 door at x = -45 (z = -66) -> across the top of the field over "
                 "the central table-top jump (the 2.2 m dirt table at x = -6..10: gentle climb, "
                 "flat top, drop-off) -> FINISH on the back straight at x = 42, 20 m past the "
                 "landing (21 m of run-off to the arena boundary). The level's own finishTrig "
                 "beam (x = -6) is crossed 60 m into the "
                 "lap, so it is a drag timer, not the end of the lap",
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


def build_one(track_id: str) -> dict:
    """Write racing.json for one track from its authored control polygon."""
    spec = LAYOUTS[track_id]
    base = load_json(track_id, "racing.json") or {"id": track_id}
    T = Terrain(track_id)
    boxes = prop_boxes(track_id) + vehicle_boxes(track_id)
    gates = level_gates(track_id)

    if spec.get("lane_mode") == "offset":
        # TWO LANES SIDE BY SIDE ON ONE COURSE: `pose`/`cmds` lay the CENTRELINE, and each lane
        # is that line shifted along its own normal by lane_offsets[i] (positive = driver's
        # right). What the field allows: a 54 m deep drag strip (atlanta-25) and a floor with a
        # 55 x 46 m track prop in the middle (atlanta-2009) cannot hold two mirror circuits 30 m
        # apart, but they hold two lanes 7-8 m apart wheel to wheel.
        centre = resample(turtle_path(spec["pose"], spec["cmds"]), 2.0)
        d0, d1 = spec["lane_offsets"]
        ptsL = resample(offset_points(centre, float(d0)), 2.0)
        ptsR = resample(offset_points(centre, float(d1)), 2.0)
        headL = (heading_of(ptsL[0], ptsL[1]) + 360.0) % 360.0
        laneL = {"pts": ptsL, "heading": round(headL, 1)}
        headR = (heading_of(ptsR[0], ptsR[1]) + 360.0) % 360.0
    else:
        laneL = build_lane(track_id)
        axis, at = spec["mirror"]
        ptsL = laneL["pts"]
        ptsR = resample(mirror_points(ptsL, axis, at), 2.0)
        headR = (heading_of(ptsR[0], ptsR[1]) + 360.0) % 360.0

    lanes = []
    for idx, (pts, head) in enumerate(((ptsL, laneL["heading"]), (ptsR, round(headR, 2)))):
        wp = [[round(x, 2), round(z, 2)] for x, z in pts]
        st = lane_stats(T, boxes, wp)
        lanes.append({
            "index": idx,
            "side": "left" if idx == 0 else "right",
            "waypoints": wp,
            "start": [wp[0][0], wp[0][1], round(head, 1)],
            "gateHeadingDeg": spec["pose"][2],
            "finish": [wp[-1][0], wp[-1][1]],
            "length": round(st["length"], 2),
            "closed": False,
            "width": spec["lane_width"],
        })

    fl = spec["finish_line"]
    sl = dict(base.get("startLine") or {})
    sep_start = round(math.hypot(lanes[0]["start"][0] - lanes[1]["start"][0],
                                lanes[0]["start"][1] - lanes[1]["start"][1]), 2)
    if sl:
        startLine = {
            "a": list(sl.get("a") or [lanes[0]["start"][0], lanes[0]["start"][1]]),
            "b": list(sl.get("b") or [lanes[1]["start"][0], lanes[1]["start"][1]]),
            "headingDeg": float(spec["pose"][2]),
            "width": float(sl.get("width") or 12.0),
            "laneWidth": spec["lane_width"],
            "depthM": float(sl.get("depthM") or 1.0),
            "from": list(sl.get("from") or ["startTrigL", "startTrigR"]),
            "note": "the level's own startTrigL/R gate line, unchanged",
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
               "headingDeg": ln["start"][2], "gateHeadingDeg": spec["pose"][2]} for ln in lanes]

    sep = lane_separation(ptsL, ptsR)
    vL = lane_stats(T, boxes, lanes[0]["waypoints"])
    vR = lane_stats(T, boxes, lanes[1]["waypoints"])

    def vblock(v, wp):
        return {"waypoints": len(wp), "lengthM": round(v["length"], 2),
                "terrainMinM": round(v["hmin"], 2), "terrainMaxM": round(v["hmax"], 2),
                "maxGrade": round(v["maxGrade"], 3), "minClearanceM": round(v["minClear"], 2),
                "offDirt": v["offDirt"], "minRadiusM": round(v["minRadius"], 2),
                "levelGates": gate_crossings(wp, gates)}

    verify = {
        "lane0": vblock(vL, lanes[0]["waypoints"]),
        "lane1": vblock(vR, lanes[1]["waypoints"]),
        "laneSeparationM": sep,
        "minRadiusTarget": 8.0,
        "truckLockRadiusM": 5.32,
    }
    if spec.get("grade_report"):
        # The grade the truck actually pulls on each lane, and how far it leans (see lane_profile).
        # Only the layouts that state they want it get the block, so a track without it keeps the
        # racing.json it already had, byte for byte.
        verify["gradeProfile"] = {
            "lane0": lane_profile(T, lanes[0]["waypoints"]),
            "lane1": lane_profile(T, lanes[1]["waypoints"]),
        }

    out = dict(base)
    out.update({
        "id": track_id,
        "lanes": lanes,
        "startLine": startLine,
        "finishLine": finishLine,
        "lapLength": round(lanes[0]["length"], 2),
        "laps": 1,
        "raceDistance": round(lanes[0]["length"], 2),
        "spawns": spawns,
        "method": "authored",
        "route": spec["route"],
        "verify": verify,
        "laneSeparationM": round(math.hypot(lanes[0]["start"][0] - lanes[1]["start"][0],
                                           lanes[0]["start"][1] - lanes[1]["start"][1]), 2),
        "generatedBy": "tools/build_race_lanes.py",
    })
    out["methodNote"] = (
        "lanes AUTHORED by hand (tools/build_race_lanes.py) as a Monster Jam two-lane one-lap "
        "sprint: each lane is an OPEN path from its start gate to the finish line, laid from "
        "the grid pose as straight runs and turns of an explicit radius, resampled every 2 m. "
        "The start gates, the mirror plane and the checkpoint doors are the level's own "
        "(DragTriggersL/R); the drivable dirt, the grades and the prop clearance are measured "
        "back into verify. tools/import_track.py will not replace a layout whose method is "
        "'authored', so a re-import cannot undo this route."
    )
    if spec.get("lane_mode") == "offset":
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
    if spec.get("meta"):
        out["source"] = (load_json(track_id, "meta.json") or {}).get("sourceLevel") or track_id
        out["convention"] = {
            "frame": "three.js plan: [x, z] with x right and z toward the viewer (BeamNG y = -z)",
            "headingDeg": "the ENGINE's yaw, i.e. three.js Object3D.rotation.y in degrees, which "
                          "is what src/racing.ts headingOf() returns: 0 = +Z, 90 = +X, 180 = -Z, "
                          "270 = -X, forward = (sin h, 0, cos h) because the truck's forward axis "
                          "is its local +Z",
            "start": "[x, z, headingDeg] = the grid pose: headings equal to rotation.y, so "
                     "Euler(0, heading*PI/180, 0) faces the truck down the lane",
            "waypoints": "OPEN lane, one lap: waypoints[0] is the grid pose on the start line and "
                         "the last point is the finish line. `lanes[].closed` is false and "
                         "src/racing.ts honours it, so no closing segment is invented",
            "finish": "the lane's own last waypoint (where it crosses finishLine); the start "
                      "line and the finish line are two different places on the course",
            "width": "startLine/finishLine `width` is the drawn span a->b in metres (a crossing "
                     "plane built with half = width/2 therefore spans both lanes); `laneWidth` "
                     "is one lane's width at the line",
        }
        out["gates"] = gates_block(track_id)
        out["laneMode"] = "offset: one centreline, two lanes side by side" \
            if spec.get("lane_mode") == "offset" else "mirror"
    path = os.path.join(TRACKS, track_id, "racing.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=1)
        fh.write("\n")
    return out


def build_tracks(tracks) -> int:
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
        print("  lane separation min/med/max: %.1f / %.1f / %.1f m" %
              (v["laneSeparationM"]["min"], v["laneSeparationM"]["med"],
               v["laneSeparationM"]["max"]))
    if built:
        refresh_index(built)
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
