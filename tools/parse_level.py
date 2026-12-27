#!/usr/bin/env python3
"""parse_level.py - Allegiant 2026 Freestyle level placements -> props.json / vehicles.json.

Reads the BeamNG level straight out of the .zip (zipfile only, nothing is extracted) and
writes two Y-up / metres / floor-at-y=0 JSON files for the web engine:

  public/assets/track/props.json     MJTrackPropPack TSStatic placements + DecalRoad splines
  public/assets/track/vehicles.json  BeamNGVehicle (crush car) placements + count by jBeam

Source groups (BeamNG/Torque "JSON-lines": one JSON object per line, .level.json style):
  levels/Allegiant2026Freestyle/main/MissionGroup/<Group>/items.level.json
  Track Props      -> the 3 MJTrackPropPack TrenchBoxA / MiniFlip / MJPipe TSStatics
  SpawnedVehicles  -> BeamNGVehicle crush-car layout
  Freestyle Decals, Dirt Decals, Chalk Lines, Paint, Decals/*, WaterDecals -> DecalRoad

Notes on what the level actually contains (verified, not assumed):
  * There are NO `Decal` class objects in this level - every decal is a `DecalRoad`
    (a spline of `nodes`, each node = [x, y, z, width], plus a `material`). So a "decal"
    here is a polyline, not an oriented quad: pos = first node, yawDeg = heading of
    first->last node, scale = first node width, and the full Y-up polyline is kept in
    `nodes` because that is what actually marks the jumps / ramps.
  * Only 3 TSStatic shapes point into MJTrackPropPack (all in `Track Props`); the other
    22 TSStatics in the level are the stadium shell, the track shell, scoreboards and the
    drag-tree light stands. They are listed for reference under `otherTSStatic`.
  * `MonsterTruckAssets/MeasureTruck` is an EMPTY group and all 4 SpawnedVehicles are
    `simple_traffic`, so nothing in this level is tagged as a hero truck (`hero` is
    implemented anyway, see classify_vehicle()).

COORDINATE FRAME
----------------
BeamNG/Torque is Z-up, right-handed: +X = east, +Y = north, +Z = up. three.js is Y-up.
The placement mapping used here is

    three = (x_b, z_b - FLOOR, -y_b)

i.e. swap Y/Z *and* negate the old Y. That is a proper rotation (det = +1), NOT the
naive (x, z, y) swap, which would mirror the whole level. Two independent reasons:
  1. it is exactly what the already-converted prop/terrain GLBs went through
     (tools/convert_track.py: Blender Collada Z-up import -> `export_yup=True`
     = "Blender (x, y, z) -> glTF (x, z, -y)"), so props, terrain and camera agree;
  2. it puts BeamNG +Y (north) at three -Z, so the TrenchBoxA at y=+53.38 lands at
     z=-53.38 (north end = -Z) and the drag-tree trigger at y=-64.46 lands at z=+64.46.
FLOOR is the field elevation, derived from the Track Props themselves (their shared
z = 40.0733185) and subtracted so the dirt plane sits at y = 0.

YAW
---
BeamNG serialises rotationMatrix as the 9 entries of the Torque MatrixF row-major, and a
row is the world-space image of the object's local axis:

    row0 = image of local +X, row1 = image of local +Y, row2 = image of local +Z

(checked against Lighting SpotLight_11 at x=-90: row1 = (0.707, 0, -0.707) = the light's
aim, east and 45 deg down, which is the only reading that makes physical sense; row2 is
then the tilted-up vector, orthogonal to it.)
The MJTrackPropPack meshes run along their model X axis (see the arena.ts note about the
converted miniflip/pipe GLBs), so the forward axis is row0 and

    yawDeg = degrees(atan2(fwd.y, fwd.x))   # fwd = row0, BeamNG XY

which is directly three.js `rotation.y` under the mapping above (positive yaw swings the
+X long axis from +X toward BeamNG +Y = three -Z). Verified: MiniFlip's matrix is the
identity -> 0 deg, TrenchBoxA and MJPipe are the 90 deg matrix -> -90 deg (their long
axes land along BeamNG Y = three Z either way, so the sign is not visible on symmetric
meshes). Both candidate readings of every prop are printed by the summary so the parent
can eyeball it.

Usage:
  python tools/parse_level.py                       # parse zip -> public/assets/track/*.json
  python tools/parse_level.py --zip X.zip --out DIR --floor 40.0733185 --level Allegiant2026Freestyle
  python tools/parse_level.py --quiet               # JSON only, no console table
"""
import argparse
import json
import math
import os
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
DEFAULT_ZIP = os.environ.get("MJ_ZIP", "C:/Users/Leon/Downloads/Allegiant2026Fall.zip")
DEFAULT_LEVEL = "Allegiant2026Freestyle"
DEFAULT_OUT = os.path.join(REPO, "public", "assets", "track")
FALLBACK_FLOOR = 40.0733185          # Track Props z; only used if the props are missing

PROP_PACK_TAG = "MJTrackPropPack"

# Groups whose DecalRoad splines are the jump/ramp hints the renderer actually wants.
MAIN_DECAL_GROUPS = ("Freestyle Decals", "Dirt Decals")

FRAME_STR = "beamng_xyz_zup -> three_xyz_yup: (x, z, -y)"
YAW_CONVENTION = (
    "Torque rotationMatrix is row-major; row0 = world image of local +X (the long axis of "
    "the MJTrackPropPack meshes). yawDeg = degrees(atan2(row0.y, row0.x)) in BeamNG XY, "
    "which equals three.js rotation.y under the (x, z, -y) mapping "
    "(positive yaw turns +X toward BeamNG +Y = three -Z). Missing/identity matrix -> 0."
)

# Vehicles: what is a wreck (crush car) and what is a hero truck we must not duplicate.
# `cookiescrushcars` is the Cookies crush-car pack the game already ships (COOKIE_POOL in
# src/crush.ts): MJ_Detroit_2022F parks two of them as wrecks, and a jBeam that is not in this set
# is treated as a driveable hero truck and skipped by the arena.
WRECK_JBEAMS = {"simple_traffic", "cookiescrushcars"}
HERO_HINTS = ("monster", "grave_digger", "bigfoot", "max_d", "megalodon", "son_uva",
              "mt_", "meg", "crt_", "monsterjam", "monster_jam")


# --------------------------------------------------------------------------- zip helpers

def read_group(zf, prefix, rel_group, report):
    """Parse one items.level.json as JSON-lines. Returns (objects, bad_lines)."""
    member = group_member(prefix, rel_group)
    try:
        raw = zf.read(member)
    except KeyError:
        report.append(("missing-group", member))
        return [], []
    text = raw.decode("utf-8", errors="replace")
    objs, bad = [], []
    for n, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            o = json.loads(line)
        except Exception as exc:                                   # malformed line: report, never guess
            bad.append((member, n, str(exc)[:80]))
            continue
        if isinstance(o, dict):
            objs.append(o)
        else:
            bad.append((member, n, "not a JSON object"))
    return objs, bad


def group_member(prefix, rel_group):
    """'' is the MissionGroup root group; anything else is a sub-group folder."""
    return prefix + (rel_group + "/" if rel_group else "") + "items.level.json"


def level_groups(zf, prefix):
    """Relative group names that have an items.level.json ('' = the MissionGroup root)."""
    out = set()
    for n in zf.namelist():
        if not n.startswith(prefix) or not n.endswith("/items.level.json"):
            continue
        out.add(n[len(prefix):-len("/items.level.json")])
    return sorted(out)


# --------------------------------------------------------------------------- frame / rotation

def to_three(pos, floor):
    """BeamNG (x, y, z) Z-up -> three (x, z - floor, -y) Y-up, metres, floor at y = 0."""
    x, y, z = float(pos[0]), float(pos[1]), float(pos[2])
    return [x, z - floor, -y]


def yaw_from_matrix(rm):
    """->>> (yawDeg | None, forward_beamng | None, reason). row0 = image of local +X."""
    if rm is None:
        return 0.0, [1.0, 0.0, 0.0], "no rotationMatrix -> identity"
    if not isinstance(rm, (list, tuple)) or len(rm) != 9:
        return None, None, "rotationMatrix malformed (len %s != 9)" % (
            len(rm) if isinstance(rm, (list, tuple)) else type(rm).__name__)
    try:
        m = [float(v) for v in rm]
    except Exception:
        return None, None, "rotationMatrix has non-numeric entries"
    if any(v != v for v in m):                                     # NaN guard
        return None, None, "rotationMatrix contains NaN"
    rows = [m[0:3], m[3:6], m[6:9]]
    for i, r in enumerate(rows):
        n = math.sqrt(sum(c * c for c in r))
        if not (0.98 <= n <= 1.02):
            return None, None, "rotationMatrix row%d norm %.4f (not orthonormal)" % (i, n)
    # det, to catch a mirrored matrix
    d = (rows[0][0] * (rows[1][1] * rows[2][2] - rows[1][2] * rows[2][1])
         - rows[0][1] * (rows[1][0] * rows[2][2] - rows[1][2] * rows[2][0])
         + rows[0][2] * (rows[1][0] * rows[2][1] - rows[1][1] * rows[2][0]))
    if d < 0:
        return None, None, "rotationMatrix determinant %.3f (mirrored)" % d
    fx, fy = rows[0][0], rows[0][1]
    if abs(fx) < 1e-9 and abs(fy) < 1e-9:                          # object standing on its nose
        return None, rows[0], "forward axis is vertical (matrix not a yaw)"
    return math.degrees(math.atan2(fy, fx)), rows[0], ""


def alt_yaws(rm):
    """Both readings + both axes, for the console verification table only."""
    if not isinstance(rm, (list, tuple)) or len(rm) != 9:
        return {}
    m = [float(v) for v in rm]
    return {
        "row0_yaw": math.degrees(math.atan2(m[1], m[0])),
        "row1_yaw": math.degrees(math.atan2(m[4], m[3])),
        "col0_yaw": math.degrees(math.atan2(m[3], m[0])),
        "col1_yaw": math.degrees(math.atan2(m[4], m[1])),
    }


def scale_of(o):
    s = o.get("scale")
    if isinstance(s, (list, tuple)) and len(s) == 3:
        try:
            return [float(v) for v in s]
        except Exception:
            pass
    return [1.0, 1.0, 1.0]


def shape_rel(shape):
    """'/levels/.../art/assets/MJTrackPropPack/MiniFlip/MiniFlip.dae' -> 'MJTrackPropPack/...'."""
    if not shape:
        return ""
    s = shape.replace("\\", "/")
    tag = "assets/"
    i = s.rfind(tag)
    if i >= 0:
        return s[i + len(tag):]
    return s.lstrip("/")


def prop_id(shape):
    stem = os.path.basename(shape.replace("\\", "/"))
    if stem.lower().endswith(".dae"):
        stem = stem[:-4]
    return stem.lower()


def prop_kind(stem, shape):
    s = (stem + " " + shape).lower()
    if "miniflip" in s or "mini_flip" in s or "mini-flip" in s:
        return "miniflip"
    if "trenchbox" in s or "trench_box" in s:
        return "trenchbox"
    if "pipe" in s:
        return "pipe"
    return "other"


def r4(v):
    v = round(float(v), 4)
    return 0.0 if v == 0 else v                          # kill -0.0 in the JSON


def r2(v):
    v = round(float(v), 2)
    return 0.0 if v == 0 else v


def bbox_of(points):
    if not points:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    zs = [p[2] for p in points]
    return {
        "min": [r4(min(xs)), r4(min(ys)), r4(min(zs))],
        "max": [r4(max(xs)), r4(max(ys)), r4(max(zs))],
        "size": [r4(max(xs) - min(xs)), r4(max(ys) - min(ys)), r4(max(zs) - min(zs))],
        "center": [r4((min(xs) + max(xs)) / 2), r4((min(ys) + max(ys)) / 2),
                   r4((min(zs) + max(zs)) / 2)],
    }


# --------------------------------------------------------------------------- level parse

def parse_level(zip_path, level, floor_override=None):
    if not os.path.exists(zip_path):
        raise SystemExit("parse_level: zip not found: %s (set MJ_ZIP)" % zip_path)
    prefix = "levels/%s/main/MissionGroup/" % level
    report, bad = [], []
    with zipfile.ZipFile(zip_path) as zf:
        groups = level_groups(zf, prefix)
        if not groups:
            raise SystemExit("parse_level: no MissionGroup items.level.json for level %r in %s"
                             % (level, zip_path))
        items = {}                                                  # group -> [objs]
        counts = {}
        for g in groups:
            objs, b = read_group(zf, prefix, g, report)
            items[g] = objs
            counts[g] = {}
            for o in objs:
                c = o.get("class", "?")
                counts[g][c] = counts[g].get(c, 0) + 1
            bad.extend(b)

    # ---- floor elevation: the z the Track Props share (they sit on the dirt) -----------
    prop_objs = [(g, o) for g, objs in items.items() for o in objs
                 if o.get("class") == "TSStatic" and PROP_PACK_TAG in str(o.get("shapeName", ""))]
    floor = floor_override
    floor_src = "cli --floor"
    if floor is None:
        zs = []
        for _, o in prop_objs:
            p = o.get("position") or []
            if len(p) == 3:
                zs.append(float(p[2]))
        if zs:
            buckets = {}
            for z in zs:
                buckets.setdefault(round(z, 6), []).append(z)
            k = max(buckets, key=lambda v: (len(buckets[v]), -v))
            floor = buckets[k][0]
            floor_src = "modal z of the %d MJTrackPropPack TSStatic(s)" % len(zs)
            if len(buckets) > 1:
                floor_src += " (values %s)" % sorted(buckets)
        else:
            floor = FALLBACK_FLOOR
            floor_src = "fallback constant (no MJTrackPropPack TSStatic found)"

    # ---- props --------------------------------------------------------------------------
    props = []
    for g, o in prop_objs:
        shape = str(o.get("shapeName", ""))
        stem = prop_id(shape)
        kind = prop_kind(stem, shape)
        yaw, fwd, why = yaw_from_matrix(o.get("rotationMatrix"))
        s_raw = scale_of(o)                                        # BeamNG order (x, y, z)
        s_three = [s_raw[0], s_raw[2], s_raw[1]]                   # -> (x, z, y)
        non_uniform = not (abs(s_raw[0] - s_raw[1]) < 1e-6 and abs(s_raw[1] - s_raw[2]) < 1e-6)
        entry = {
            "id": stem,
            "kind": kind,
            "model": kind if kind != "other" else stem,            # matches the converted GLBs
            "pos": [r4(v) for v in to_three(o.get("position"), floor)],
            "yawDeg": None if yaw is None else r2(yaw),
            "scale": r4(s_raw[0]),                                 # scalar: horizontal (BeamNG X) scale
            "shape": shape_rel(shape),
            "group": g,
            "forward": None if fwd is None else [r4(v) for v in fwd],
            "renderEnabled": bool(o.get("isRenderEnabled", True)),
        }
        alt = alt_yaws(o.get("rotationMatrix"))
        if alt:
            entry["yawAltDeg"] = {k: r2(v) for k, v in alt.items()}
        if non_uniform:
            entry["scaleRaw"] = [r4(v) for v in s_raw]             # BeamNG order, lossless
            entry["scaleVec"] = [r4(v) for v in s_three]           # three order (x, y, z)
            entry["scaleNote"] = "non-uniform: 'scale' is the horizontal X factor, use scaleVec"
        if why:
            entry["yawNote"] = why
        if o.get("decalType"):
            entry["decalType"] = o["decalType"]
        if o.get("hidden"):
            entry["hidden"] = True
        props.append(entry)
    props.sort(key=lambda e: (e["kind"], e["id"]))

    # ---- every other TSStatic, for reference (not props) --------------------------------
    other_ts = []
    for g, objs in items.items():
        for o in objs:
            if o.get("class") != "TSStatic":
                continue
            shape = str(o.get("shapeName", ""))
            if PROP_PACK_TAG in shape:
                continue
            yaw, _, _ = yaw_from_matrix(o.get("rotationMatrix"))
            s_raw = scale_of(o)
            other_ts.append({
                "group": g,
                "name": o.get("name") or prop_id(shape),
                "shape": shape_rel(shape),
                "pos": [r4(v) for v in to_three(o.get("position"), floor)],
                "yawDeg": None if yaw is None else r2(yaw),
                "scaleVec": [r4(s_raw[0]), r4(s_raw[2]), r4(s_raw[1])],
                "hidden": bool(o.get("hidden", False)),
            })
    other_ts.sort(key=lambda e: (e["group"], e["name"]))

    # ---- decals (DecalRoad splines) -----------------------------------------------------
    def decal_entries(group_names):
        out = []
        for g in group_names:
            for o in items.get(g, []):
                if o.get("class") != "DecalRoad":
                    continue
                nodes = o.get("nodes") or []
                pts, widths = [], []
                for nd in nodes:
                    if isinstance(nd, (list, tuple)) and len(nd) >= 3:
                        pts.append(to_three(nd, floor))
                        widths.append(float(nd[3]) if len(nd) > 3 else None)
                pos = to_three(o.get("position"), floor) if o.get("position") else (
                    pts[0] if pts else [0.0, 0.0, 0.0])
                yaw, degenerate = 0.0, True
                if len(pts) >= 2:
                    dx = pts[-1][0] - pts[0][0]                        # three X
                    dz = pts[-1][2] - pts[0][2]                        # three Z
                    if abs(dx) > 1e-6 or abs(dz) > 1e-6:
                        yaw = math.degrees(math.atan2(-dz, dx))        # three.js rotation.y
                        degenerate = False
                length = 0.0
                for a, b in zip(pts, pts[1:]):
                    length += math.dist(a, b)
                w = [x for x in widths if x is not None]
                e = {
                    "group": g,
                    # BeamNG writes this property in EITHER case: World Finals 18 Freestyle Crush's
                    # 3 103 DecalRoads say "Material" (capital M), every other level says "material".
                    # A plain o.get("material") read "" for all of them and the level's whole paint
                    # layer was dropped as "materials this level does not define ()" (then crashed
                    # the atlas sizing on max() of an empty list).
                    "decal": next((o[k] for k in o if k.lower() == "material" and o[k]), "") or "",
                    "pos": [r4(v) for v in pos],
                    "yawDeg": r2(yaw),
                    "scale": r4(w[0]) if w else 1.0,
                    "nodes": [[r4(v) for v in p] for p in pts],
                    "lengthM": r2(length),
                    "renderPriority": o.get("renderPriority"),
                    "id": o.get("persistentId", ""),
                }
                if degenerate:
                    e["yawNote"] = "single-node or zero-length spline -> yaw 0"
                if w and len(set(round(x, 4) for x in w)) > 1:
                    e["widths"] = [r4(x) for x in w]
                if o.get("textureLength") is not None:
                    e["textureLength"] = o["textureLength"]
                if o.get("startEndFade") is not None:
                    e["startEndFade"] = o["startEndFade"]
                out.append(e)
        return out

    decal_groups_all = sorted(g for g, objs in items.items()
                              if any(o.get("class") == "DecalRoad" for o in objs))
    decals = decal_entries([g for g in MAIN_DECAL_GROUPS if g in items])
    decals_other = decal_entries([g for g in decal_groups_all if g not in MAIN_DECAL_GROUPS])

    decal_group_counts = {}
    for g in decal_groups_all:
        n = sum(1 for o in items[g] if o.get("class") == "DecalRoad")
        decal_group_counts[g] = n

    # ---- vehicles -----------------------------------------------------------------------
    # `SpawnedVehicles` is where a level keeps the layout it wants driven and wrecked. A level
    # that ships NO such group keeps its vehicles wherever the author parked them
    # (MJ_Detroit_2022F puts its two CookiesCrushCars in `Daes`, beside the prop stash), so only
    # then are the other groups read. A level WITH SpawnedVehicles is read exactly as before:
    # Atlanta 2009 also parks 29 spare cars in `busstack` / `racingcars` that are not wrecks.
    if items.get("SpawnedVehicles"):
        veh_groups = [("SpawnedVehicles", items["SpawnedVehicles"])]
    else:
        veh_groups = [(g, items[g]) for g in sorted(items)
                      if any(x.get("class") == "BeamNGVehicle" for x in items[g])]
    vehicles, veh_points = [], []
    for grp, objs in veh_groups:
        for o in objs:
            if o.get("class") != "BeamNGVehicle":
                continue
            jbeam = o.get("jBeam") or ""
            yaw, fwd, why = yaw_from_matrix(o.get("rotationMatrix"))
            pos3 = to_three(o.get("position"), floor)
            col = o.get("color") or []
            rgb = [round(min(1.0, max(0.0, float(c))), 4) for c in col[:3]] if len(col) >= 3 else None
            srgb = None
            if rgb:
                srgb = [round(min(1.0, max(0.0, (c * 12.92) if c <= 0.0031308
                                                else 1.055 * (c ** (1 / 2.4)) - 0.055)), 4)
                        for c in rgb]
            hero, hero_why = classify_vehicle(jbeam, o.get("name") or "")
            e = {
                "pos": [r4(v) for v in pos3],
                "yawDeg": None if yaw is None else r2(yaw),
                "model": jbeam,
                "color": rgb,
                "idx": len(vehicles),
                "name": o.get("name") or "",
                "hero": hero,
                "variant": vehicle_variant(o.get("partConfig") or ""),
                "palette": [[round(min(1.0, max(0.0, float(c))), 4) for c in p[:3]]
                            for p in (o.get("colorPalette0"), o.get("colorPalette1"))
                            if isinstance(p, (list, tuple)) and len(p) >= 3],
            }
            if grp != "SpawnedVehicles":       # only written when the group is not the usual one
                e["group"] = grp
            if srgb:
                e["colorSrgb"] = srgb
            if len(col) >= 4:
                e["colorRaw"] = [r4(c) for c in col[:4]]              # BeamNG keeps a 4th "paint amount"
            if fwd is not None:
                e["forward"] = [r4(v) for v in fwd]
            if why:
                e["yawNote"] = why
            if hero:
                e["heroReason"] = hero_why
            vehicles.append(e)
            veh_points.append(pos3)

    by_model = {}
    for v in vehicles:
        by_model[v["model"]] = by_model.get(v["model"], 0) + 1

    prop_points = [p["pos"] for p in props]
    all_points = prop_points + veh_points + [d["pos"] for d in decals]

    props_doc = {
        "frame": FRAME_STR,
        "floorElevation": round(floor, 7),
        "floorSource": floor_src,
        "yawConvention": YAW_CONVENTION,
        "source": {"zip": os.path.basename(zip_path), "level": level,
                   "groupPrefix": prefix},
        "propCount": len(props),
        "decalCount": len(decals),
        "props": props,
        "decals": decals,
        "decalsOther": decals_other,
        "decalGroupCounts": decal_group_counts,
        "otherTSStatic": other_ts,
        "bbox": {"props": bbox_of(prop_points),
                 "decals": bbox_of([d["pos"] for d in decals]),
                 "propsAndDecals": bbox_of(prop_points + [d["pos"] for d in decals])},
        "countsByGroup": counts,
    }

    vehicles_doc = {
        "frame": FRAME_STR,
        "floorElevation": round(floor, 7),
        "floorSource": floor_src,
        "yawConvention": YAW_CONVENTION,
        "source": {"zip": os.path.basename(zip_path), "level": level,
                   "groupPrefix": prefix},
        "count": len(vehicles),
        "byModel": by_model,
        "heroCount": sum(1 for v in vehicles if v["hero"]),
        "vehicles": vehicles,
        "bbox": bbox_of(veh_points),
        "bboxPropsAndVehicles": bbox_of(prop_points + veh_points),
        "bboxProps": bbox_of(prop_points),
        "notes": [
            "'pos' is the authored BeamNG origin with the %.4f m floor elevation subtracted, "
            "so y is height above the dirt plane and NOT necessarily 0 (cars sit up to ~1.1 m "
            "above it on the banks). The converted crush-car GLBs have their base at y = 0, so "
            "use y = 0 (or sample the terrain) if the base is already at ground level." % floor,
            "'color' is the authored BeamNG paint (linear RGB, 0..1 clamped); 'colorSrgb' is "
            "the sRGB-encoded equivalent for direct use as a three.js material color.",
            "'hero' marks non-wreck vehicles; skip those when instancing crush cars. Nothing "
            "in this level is tagged hero (all 4 are simple_traffic, MonsterTruckAssets is empty).",
            "'idx' is the 0-based order in SpawnedVehicles/items.level.json.",
        ],
    }
    return props_doc, vehicles_doc, report, bad, counts


def classify_vehicle(jbeam, name):
    """(hero, reason). Wrecks are `simple_traffic`; anything else is flagged hero."""
    j = (jbeam or "").lower()
    if j in WRECK_JBEAMS:
        return False, ""
    for h in HERO_HINTS:
        if h in j or h in (name or "").lower():
            return True, "jBeam/name matches hero-truck hint %r" % h
    return True, ("jBeam %r is not a known wreck model (%s) -> assuming a hero/driveable truck"
                  % (jbeam, ", ".join(sorted(WRECK_JBEAMS))))


def vehicle_variant(part_config):
    """Pull the selected body partPath out of the BeamNG partConfig blob.

    Anchored on `["partPath"]="/simple_traffic_model/` so the candidate lists in
    `suitablePartNames` cannot be picked up by mistake (only the selected body has that
    partPath key; verified: one hit per vehicle in this level).
    """
    key = '["partPath"]="/simple_traffic_model/simple_traffic_'
    i = part_config.find(key)
    if i < 0:
        return ""
    j = i + len(key)
    out = []
    while j < len(part_config) and (part_config[j].isalnum() or part_config[j] == "_"):
        out.append(part_config[j])
        j += 1
    return "".join(out)


# --------------------------------------------------------------------------- reporting

def print_summary(props_doc, vehicles_doc, counts, bad, report, floor, floor_src, quiet=False):
    w = sys.stdout.write
    if quiet:
        return
    w("\n== groups parsed (level %s)\n" % props_doc["source"]["level"])
    for g in sorted(counts):
        detail = ", ".join("%s x%d" % (k, v) for k, v in sorted(counts[g].items()))
        w("  %-28s %s\n" % (g or "(MissionGroup root)", detail or "(empty)"))
    if report:
        w("\n== problems\n")
        for kind, what in report:
            w("  %s: %s\n" % (kind, what))
    for member, line, err in bad:
        w("  malformed line %s:%d -> %s\n" % (member, line, err))
    if not bad:
        w("\n== no malformed JSON lines (all groups parsed clean)\n")

    w("\n== floor elevation: %.7f  (%s)\n" % (floor, floor_src))
    w("== frame: %s\n" % props_doc["frame"])

    w("\n== props (MJTrackPropPack TSStatic) - %d\n" % props_doc["propCount"])
    w("  %-12s %-9s %-22s %-9s %-8s %s\n" % ("id", "kind", "pos (three x,y,z)", "yawDeg",
                                             "scale", "shape"))
    for p in props_doc["props"]:
        w("  %-12s %-9s %s %-9s %-8s %s\n" % (
            p["id"], p["kind"],
            "(%8.2f,%7.3f,%8.2f)" % tuple(p["pos"]),
            "n/a" if p["yawDeg"] is None else "%8.2f" % p["yawDeg"],
            "%.3f" % p["scale"], p["shape"]))
        if p.get("scaleVec"):
            w("        non-uniform scale: raw %s -> three %s\n" % (p["scaleRaw"], p["scaleVec"]))
        if p.get("yawNote"):
            w("        yaw: %s\n" % p["yawNote"])
        if not p["renderEnabled"]:
            w("        note: isRenderEnabled=false in the level\n")

    w("\n== decal groups\n")
    for g, n in sorted(props_doc["decalGroupCounts"].items()):
        tag = "decals" if g in MAIN_DECAL_GROUPS else "decalsOther"
        w("  %-28s %4d roads  -> %s\n" % (g, n, tag))
    for label, arr in (("decals", props_doc["decals"]), ("decalsOther", props_doc["decalsOther"])):
        if not arr:
            continue
        mats = {}
        for d in arr:
            mats[d["decal"]] = mats.get(d["decal"], 0) + 1
        bb = bbox_of([d["pos"] for d in arr])
        w("  %-11s %4d entries, materials %s\n" % (label, len(arr), dict(sorted(mats.items()))))
        w("        bbox min %s max %s size %s\n" % (bb["min"], bb["max"], bb["size"]))
    if not props_doc["decals"]:
        w("  (no DecalRoad entries in %s)\n" % ", ".join(MAIN_DECAL_GROUPS))

    v = vehicles_doc
    w("\n== vehicles: %d  byModel %s  hero %d\n" % (v["count"], v["byModel"], v["heroCount"]))
    if v["count"]:
        w("  %-3s %-14s %-8s %-24s %-22s %s\n" % ("idx", "model", "variant", "pos (three x,y,z)",
                                                 "yawDeg", "color / hero"))
        for e in v["vehicles"]:
            w("  %-3d %-14s %-8s (%7.2f,%6.2f,%8.2f) %-22s %s%s\n" % (
                e["idx"], e["model"], e.get("variant") or "-", *e["pos"],
                "n/a" if e["yawDeg"] is None else "%8.2f" % e["yawDeg"],
                e["color"], "  HERO" if e["hero"] else ""))
        bb = v["bbox"]
        w("  bbox  min %s\n        max %s\n        size %s  center %s\n" % (
            bb["min"], bb["max"], bb["size"], bb["center"]))
        w("  footprint extent: %.1f m along three X, %.1f m along three Z\n" % (
            bb["size"][0], bb["size"][2]))
    else:
        w("  (SpawnedVehicles has no BeamNGVehicle - nothing written for the layout)\n")

    w("\n== footprint check (props + main decals + vehicles)\n")
    allp = [p["pos"] for p in props_doc["props"]] + [d["pos"] for d in props_doc["decals"]] + \
           [e["pos"] for e in v["vehicles"]]
    bb = bbox_of(allp)
    if bb:
        w("  min %s\n  max %s\n  size %s  (X width, Y height, Z length)\n" % (
            bb["min"], bb["max"], bb["size"]))
    w("\n== yaw sanity: every reading of every prop matrix (row0 = the convention used)\n")
    for p in props_doc["props"]:
        alt = p.get("yawAltDeg") or {}
        w("  %-12s used(row0 +X)=%-8s row1(+Y)=%-8s col0=%-8s col1=%-8s forward=%s\n" % (
            p["id"],
            "n/a" if p["yawDeg"] is None else "%.2f" % p["yawDeg"],
            "-" if "row1_yaw" not in alt else "%.2f" % alt["row1_yaw"],
            "-" if "col0_yaw" not in alt else "%.2f" % alt["col0_yaw"],
            "-" if "col1_yaw" not in alt else "%.2f" % alt["col1_yaw"],
            p.get("forward")))
    w("\n  (row1/col0/col1 are the alternatives kept in each prop's yawAltDeg; the meshes run\n"
      "   along model X, so row0 is the forward axis. Pipe/TrenchBox are 90 deg-symmetric, so\n"
      "   their +/-90 only matters visually if the mesh has a distinct front.)\n")
    w("\n")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Parse the Allegiant 2026 Freestyle level placements "
                                             "from the zip into props.json / vehicles.json.")
    ap.add_argument("--zip", default=DEFAULT_ZIP, help="source .zip (default: %(default)s)")
    ap.add_argument("--level", default=DEFAULT_LEVEL, help="level name (default: %(default)s)")
    ap.add_argument("--out", default=DEFAULT_OUT, help="output dir (default: %(default)s)")
    ap.add_argument("--floor", type=float, default=None,
                    help="floor elevation in BeamNG Z (default: derived from the Track Props)")
    ap.add_argument("--quiet", action="store_true", help="write the JSON, print no tables")
    a = ap.parse_args(argv)

    props_doc, vehicles_doc, report, bad, counts = parse_level(a.zip, a.level, a.floor)

    os.makedirs(a.out, exist_ok=True)
    p_path = os.path.join(a.out, "props.json")
    v_path = os.path.join(a.out, "vehicles.json")
    with open(p_path, "w", encoding="utf-8") as fh:
        json.dump(props_doc, fh, indent=1)
        fh.write("\n")
    with open(v_path, "w", encoding="utf-8") as fh:
        json.dump(vehicles_doc, fh, indent=1)
        fh.write("\n")

    print_summary(props_doc, vehicles_doc, counts, bad, report,
                  float(props_doc["floorElevation"]), props_doc["floorSource"], a.quiet)
    sys.stdout.write("wrote %s (%d kB)\n" % (p_path, os.path.getsize(p_path) // 1024))
    sys.stdout.write("wrote %s (%d kB)\n" % (v_path, os.path.getsize(v_path) // 1024))
    return 0


if __name__ == "__main__":
    sys.exit(main())
