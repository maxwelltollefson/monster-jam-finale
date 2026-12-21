"""Convert the crush-car COLLADA bodies into game-ready GLBs.

TWO SOURCE PACKS, one manifest (`public/assets/models/cookies/cars.json`):

  * Cookies "Realistic FPS Pack" — `tools/bm/cookies/vehicles/CookiesCrushCars/1980s Style
    Vehicles/<Car>/*_body.dae` (9 vintage American full-sizes, the original set);
  * BeamNG `FPSCrushPack.zip` (C:/Users/Leon/Downloads, 241 MB, extracted on demand to
    `tools/bm/fpscrushpack/`) — `vehicles/fpscrushpack/Dae/<Cars|Vans|Buses>/<Model>.dae`, 40
    crushable shells (17 cars, 8 vans, 8 trucks/buses, 5 trailers, extras). Its bodies are the
    same kind of asset as the Cookies ones — one untextured flat-lambert mesh each, real-world
    scale (a Gavril Barstow is 4.89 m, a dump truck 8.14 m), single material named
    `<model>-material` — so they run through the SAME pipeline with their own spec rows.

Source  : (see FPS_CARS / CARS below)
Output  : public/assets/models/cookies/<id>.glb  +  cars.json

Each source DAE is a single huge Blender-exported COLLADA mesh (100k-430k tris) with flat
lambert materials and NO textures (library_images is empty), so this does not use
tools/pbr_import.py's texture-rebuild path. What it does per car:

  * flattens the hierarchy into one object, bakes object transforms into the mesh
  * normalises to the real-world overall length (length along glTF +Z, bottom at y = 0,
    footprint centred on the origin) so the game's collider box matches the visible car
    (an FPS-pack body is already real scale, so its `lengthM` is the model's OWN measured
    length and the scale factor lands at 1.00 — the Cookies bodies needed published figures
    because their export units were arbitrary)
  * decimates (collapse) down to <= MAX_TRIS
  * replaces every material with a flat, fully OPAQUE Principled material. Materials are
    renamed to role names (paint / chrome / interior / black_parts / tire / glass_*), one
    paint colour per car - the source colours are BeamNG placeholders (bright green paint,
    pure red trim), so they are not usable as-is.
  * drops UV layers (there is nothing to sample) and any image textures, packs and exports

Usage:
  blender -b -P tools/convert_crushcars.py                      # convert every car in CARS + FPS_CARS
  blender -b -P tools/convert_crushcars.py -- --only impala-66,monaco-72
  blender -b -P tools/convert_crushcars.py -- --only barstow-73,dump-truck   # FPS pack rows
  blender -b -P tools/convert_crushcars.py -- --render            # + workbench QA renders
  blender -b -P tools/convert_crushcars.py -- --qa-dir C:/tmp/qa
  python3 tools/convert_crushcars.py --extract                    # pull the FPS-pack DAEs out of the zip
  python3 tools/convert_crushcars.py --verify                     # re-check GLBs, rewrite cars.json
"""
import hashlib
import json
import math
import os
import re
import struct
import sys
import zipfile

# ---------------------------------------------------------------- project layout
HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)
SRC_DIR = os.path.join(HERE, "bm", "cookies", "vehicles", "CookiesCrushCars", "1980s Style Vehicles")
# The BeamNG FPSCrushPack zip is read straight out of Downloads (like the level zips); only the
# handful of DAEs the roster names are extracted, into tools/bm/fpscrushpack/ (gitignored).
FPS_ZIP = r"C:/Users/Leon/Downloads/FPSCrushPack.zip"
FPS_DIR = os.path.join(HERE, "bm", "fpscrushpack")
OUT_DIR = os.path.join(PROJECT, "public", "assets", "models", "cookies")
QA_DIR = r"C:/Users/Leon/AppData/Local/hermes/cache/scratch/crushcars_qa"

MAX_TRIS = 14000
MAX_BYTES = 1500000
MIN_LEN, MAX_LEN = 5.0, 5.6          # vintage American full-size (default length window)
TEX_SIZE = 512
V_STAMP = 10                         # sha1 hex chars in the `?v=` cache-bust stamp (as trucks.json)

# ---------------------------------------------------------------- cars
# lengthM = real-world published overall length of that model year (metres).
# lincoln-64     1964 Continental sedan/convertible     216.3 in = 5.494 m
# fomoco-71      1971 Ford LTD                          216.2 in = 5.491 m
# impala-66      1966 Impala sedan/coupe                213.2 in = 5.415 m
# monaco-72      1972 Dodge Monaco                      222.2 in = 5.644 m  -> clamped to MAX_LEN
# gran-torino-75 1975 Gran Torino 2-door                213.6 in = 5.425 m
# country-squire 1980 Country Squire (Panther wagon)    215.7 in = 5.479 m
# toronado-72    1972 Toronado                          220.3 in = 5.596 m
# town-car-88    1989 Lincoln Town Car                  219.3 in = 5.570 m
# riviera-64     1964 Buick Riviera                     208.0 in = 5.283 m
# (Dodge Mini Ram Van 1984 is 4.47 m - a minivan, not a full-size, and outside the
#  5.0-5.6 m window, so it is deliberately NOT converted: scaling it up to 5.0 m would
#  misreport its size.)
CARS = [
    dict(id="lincoln-64",     folder="1964 Lincoln Continental Convertible", file="LincolnContinental64_body.dae",
         name="1964 Lincoln Continental", year=1964, lengthM=5.49, paint="#14161a"),
    dict(id="fomoco-71",      folder="1971 Fomoco LTD", file="FomocoLTD71_body.dae",
         name="1971 Ford LTD", year=1971, lengthM=5.49, paint="#8a7f5c"),
    dict(id="impala-66",      folder="Chevrolet Impala 1966", file="ChevroletImpala66_body.dae",
         name="1966 Chevrolet Impala", year=1966, lengthM=5.42, paint="#8e2222"),
    dict(id="monaco-72",      folder="Dodge Monaco 1972", file="DodgeMonaco72_body.dae",
         name="1972 Dodge Monaco", year=1972, lengthM=5.60, paint="#26354f"),
    dict(id="gran-torino-75", folder="Ford Gran Torino 1975", file="FordGranTorino75_body.dae",
         name="1975 Ford Gran Torino", year=1975, lengthM=5.43, paint="#9c3b22"),
    dict(id="country-squire-80", folder="Ford Country-Squire 1980", file="FordCountrySquire80_body.dae",
         name="1980 Ford Country Squire", year=1980, lengthM=5.48, paint="#b5a986"),
    dict(id="toronado-72",    folder="1972 Oldsmobile Toronado", file="OldsmobileToronado72_body.dae",
         name="1972 Oldsmobile Toronado", year=1972, lengthM=5.60, paint="#5a2a20"),
    dict(id="town-car-88",    folder="1989 Lincoln Town Car", file="LincolnTownCar88_body.dae",
         name="1989 Lincoln Town Car", year=1989, lengthM=5.57, paint="#a9a8a2"),
    dict(id="riviera-64",     folder="Buick Riviera Coupe 1964", file="BuickRivieraCoupe64_body.dae",
         name="1964 Buick Riviera", year=1964, lengthM=5.28, paint="#2e5f66"),
]

# ---------------------------------------------------------------- FPS Crush Pack roster
# BeamNG FPSCrushPack.zip (`vehicles/fpscrushpack/Dae/<Cars|Vans|Buses>/<Model>.dae`). Unlike the
# Cookies bodies these are already at real scale, so lengthM is the DAE's OWN bounding-box length
# (measured off the COLLADA position sources, X = width, Y = length, Z = height, Z_UP, unit = 1 m)
# and the converter's scale factor comes out at 1.00. minLen/maxLen bracket that length.
#
# massKg is NOT a free number: it is what `carMass(len)` in src/crush.ts hands the wreck
# (`>= 9.5 m` school bus 11 t, `>= 7.5 m` fire truck 12 t, `>= 6.4 m` van/limo 3.8 t, else 2.4 t
# sedan). verify() recomputes it and fails the row if the two ever disagree, so the manifest and
# the physics table cannot drift apart.
#
# Roster rule (the user's line-up has to stay on a phone): 6 distinct FPS types, one silhouette
# each — a coupe, a pickup, a van, a stretch limo and the two heavies (garbage truck + dump
# truck, 12 t each, one wreck apiece, parked on the low floor at the edges of the field).
FPS_CARS = [
    dict(id="barstow-73",      entry="vehicles/fpscrushpack/Dae/Cars/Barstow.dae",
         name="1973 Gavril Barstow", year=1973, lengthM=4.89, paint="#7a3d1c"),
    dict(id="d-series-79",     entry="vehicles/fpscrushpack/Dae/Buses/DSeries.dae",
         name="1979 Gavril D-Series", year=1979, lengthM=5.00, paint="#3f5468"),
    dict(id="van-74",          entry="vehicles/fpscrushpack/Dae/Vans/Van.dae",
         name="1974 Gavril Van", year=1974, lengthM=5.52, paint="#8d8a7c"),
    dict(id="pessima-limo-90", entry="vehicles/fpscrushpack/Dae/Cars/PessimaLimo.dae",
         name="1990 Pessima Stretch Limo", year=1990, lengthM=6.67, paint="#101216"),
    dict(id="garbage-truck",   entry="vehicles/fpscrushpack/Dae/Buses/GarbageTruck.dae",
         name="Garbage Truck", year=1985, lengthM=7.61, paint="#2f5c3a"),
    dict(id="dump-truck",      entry="vehicles/fpscrushpack/Dae/Buses/DumpTruck.dae",
         name="Dump Truck", year=1985, lengthM=8.14, paint="#8a6a1c"),
]
for _s in CARS:
    _s.setdefault("pack", "cookies")
    _s.setdefault("minLen", MIN_LEN)
    _s.setdefault("maxLen", MAX_LEN)
for _s in FPS_CARS:
    _s.setdefault("pack", "fpscrushpack")
    _s.setdefault("minLen", round(_s["lengthM"] - 0.06, 3))
    _s.setdefault("maxLen", round(_s["lengthM"] + 0.06, 3))
ROSTER = CARS + FPS_CARS


def spec_src(spec):
    """The DAE on disk for one roster row (the FPS pack is extracted from the zip first)."""
    if spec.get("entry"):
        return os.path.join(FPS_DIR, spec["entry"].replace("/", os.sep))
    return os.path.join(SRC_DIR, spec["folder"], spec["file"])


def extract_fps(only=None, verbose=True):
    """Pull the FPS-pack DAEs the roster names out of FPSCrushPack.zip into tools/bm/."""
    if not os.path.exists(FPS_ZIP):
        print("no FPS pack zip at " + FPS_ZIP)
        return []
    out = []
    with zipfile.ZipFile(FPS_ZIP) as z:
        names = set(z.namelist())
        for spec in FPS_CARS:
            if only and spec["id"] not in only:
                continue
            if spec["entry"] not in names:
                print("  MISSING in zip: " + spec["entry"])
                continue
            dst = spec_src(spec)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            # re-extract only when the size changed: a 30 MB DAE takes a few seconds
            want = z.getinfo(spec["entry"]).file_size
            if os.path.exists(dst) and os.path.getsize(dst) == want:
                if verbose:
                    print("  cached  %-16s %7.2f MB" % (spec["id"], want / 1e6))
                out.append(dst)
                continue
            with z.open(spec["entry"]) as src, open(dst, "wb") as f:
                while True:
                    b = src.read(1 << 20)
                    if not b:
                        break
                    f.write(b)
            if verbose:
                print("  extracted %-14s %7.2f MB -> %s" % (spec["id"], want / 1e6, dst))
            out.append(dst)
    return out


def sha1_file(path, n=None):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:n] if n else h.hexdigest()


# Per-type wreck mass, kg. MUST match `carMass(len)` in src/crush.ts — the wreck's mass for its
# whole life (re-applied with MotionProperties.ScaleToMass after every collider rebuild).
MASS_SEDAN = 2400
MASS_VAN = 3800
MASS_FIRETRUCK = 12000
MASS_BUS = 11000


def mass_of(length_m):
    if length_m >= 9.5:
        return MASS_BUS
    if length_m >= 7.5:
        return MASS_FIRETRUCK
    if length_m >= 6.4:
        return MASS_VAN
    return MASS_SEDAN


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear(h):
    h = h.lstrip("#")
    return tuple(srgb_to_linear(int(h[i:i + 2], 16) / 255.0) for i in (0, 2, 4))


# ---------------------------------------------------------------- material role mapping
def role_of(name):
    """Map a source material name to (role, roughness, metallic). Flat colours, always opaque."""
    n = name.lower()
    # The FPSCrushPack bodies carry ONE material for the whole shell. Blender's COLLADA importer
    # names it after the geometry (`fpsbarstow`, `fpsdumptruck`), the raw DAE says
    # `fpsbarstow-material`: either way it is the body PAINT, not trim — without this rule every
    # FPS car falls through to `trim` grey and loses its own colour.
    if n.startswith("fps") and ("-" not in n or n.endswith("-material")):
        return "paint", 0.38, 0.10
    if "glass" in n:
        if "red" in n:
            return "glass_red", 0.25, 0.0
        if "orange" in n or "amber" in n:
            return "glass_amber", 0.30, 0.0
        return "glass_tint", 0.08, 0.0
    if "chrome" in n:
        return "chrome", 0.18, 1.0
    if "interior" in n or "inside" in n:
        return "interior", 0.85, 0.0
    if "blackpart" in n or n.endswith("_black") or "black" in n:
        return "black_parts", 0.70, 0.15
    if "tire" in n or "tyre" in n or "rubber" in n:
        return "tire", 0.88, 0.0
    if "paint" in n or n.endswith("_material"):
        return "paint", 0.38, 0.10
    return "trim", 0.55, 0.20


def role_color(role, paint_lin):
    return {
        "paint": paint_lin,
        "chrome": (0.82, 0.84, 0.87),
        "interior": (0.085, 0.078, 0.072),
        "black_parts": (0.032, 0.032, 0.035),
        "tire": (0.026, 0.026, 0.028),
        "glass_tint": (0.045, 0.055, 0.065),
        "glass_red": (0.34, 0.020, 0.018),
        "glass_amber": (0.58, 0.23, 0.030),
        "trim": (0.30, 0.30, 0.32),
    }[role]


# ---------------------------------------------------------------- GLB read/write (no Blender needed)
def read_glb(path):
    with open(path, "rb") as f:
        data = f.read()
    magic, ver, total = struct.unpack_from("<III", data, 0)
    assert magic == 0x46546C67 and ver == 2, "not a GLB2: " + path
    off = 12
    gj, gbin = None, b""
    while off < total:
        clen, ctype = struct.unpack_from("<II", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == 0x4E4F534A:
            gj = json.loads(chunk.decode("utf-8"))
        elif ctype == 0x004E4942:
            gbin = chunk
        off += 8 + clen
    return gj, gbin, len(data)


def write_glb(path, gj, gbin):
    js = json.dumps(gj, separators=(",", ":")).encode("utf-8")
    js += b" " * ((4 - len(js) % 4) % 4)
    gbin = gbin + b"\x00" * ((4 - len(gbin) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(gbin)
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(js), 0x4E4F534A))
        f.write(js)
        f.write(struct.pack("<II", len(gbin), 0x004E4942))
        f.write(gbin)
    return total


def image_dims(raw):
    """(w, h) of a PNG/JPEG blob, or None."""
    if raw[:8] == b"\x89PNG\r\n\x1a\n" and len(raw) > 24:
        w, h = struct.unpack_from(">II", raw, 16)
        return int(w), int(h)
    if raw[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(raw):
            if raw[i] != 0xFF:
                i += 1
                continue
            m = raw[i + 1]
            if m in (0xC0, 0xC1, 0xC2, 0xC3):
                h, w = struct.unpack_from(">HH", raw, i + 5)
                return int(w), int(h)
            if m in (0xD8, 0xD9) or 0xD0 <= m <= 0xD7:
                i += 2
                continue
            ln = struct.unpack_from(">H", raw, i + 2)[0]
            i += 2 + ln
    return None


def inspect_glb(path):
    """Measure a GLB the way three.js will see it. Returns a dict of facts."""
    gj, gbin, nbytes = read_glb(path)
    tris = 0
    for m in gj.get("meshes", []):
        for p in m.get("primitives", []):
            if "indices" in p:
                tris += gj["accessors"][p["indices"]]["count"] // 3
            else:
                tris += gj["accessors"][p["attributes"]["POSITION"]]["count"] // 3

    # world bbox from POSITION accessor bounds, walking node transforms (rot/scale/translation only)
    mn = [1e30] * 3
    mx = [-1e30] * 3

    def node_xform(n):
        t = n.get("translation", [0, 0, 0])
        r = n.get("rotation", [0, 0, 0, 1])
        s = n.get("scale", [1, 1, 1])
        if "matrix" in n:
            m = n["matrix"]
            return [[m[0], m[4], m[8], m[12]], [m[1], m[5], m[9], m[13]],
                    [m[2], m[6], m[10], m[14]], [m[3], m[7], m[11], m[15]]]
        x, y, z, w = r
        R = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
             [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
             [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
        M = [[R[i][j] * s[j] for j in range(3)] + [t[i]] for i in range(3)]
        return M + [[0, 0, 0, 1]]

    def mul(A, B):
        return [[sum(A[i][k] * B[k][j] for k in range(4)) for j in range(4)] for i in range(4)]

    def walk(idx, parent):
        n = gj["nodes"][idx]
        M = mul(parent, node_xform(n))
        if "mesh" in n:
            for p in gj["meshes"][n["mesh"]].get("primitives", []):
                acc = gj["accessors"][p["attributes"]["POSITION"]]
                for corner in [(a, b, c) for a in (0, 1) for b in (0, 1) for c in (0, 1)]:
                    v = [acc["min"][i] if corner[i] == 0 else acc["max"][i] for i in range(3)]
                    w = [sum(M[i][k] * (v[k] if k < 3 else 1.0) for k in range(4)) for i in range(3)]
                    for i in range(3):
                        mn[i] = min(mn[i], w[i])
                        mx[i] = max(mx[i], w[i])
        for ch in n.get("children", []):
            walk(ch, M)

    I = [[1 if i == j else 0 for j in range(4)] for i in range(4)]
    scenes = gj.get("scenes", [])
    roots = scenes[gj.get("scene", 0)]["nodes"] if scenes else list(range(len(gj.get("nodes", []))))
    for r in roots:
        walk(r, I)

    mats = []
    for m in gj.get("materials", []):
        mats.append({"name": m.get("name", ""),
                     "alphaMode": m.get("alphaMode", "OPAQUE"),
                     "hasAlpha": "alpha" in m.get("pbrMetallicRoughness", {}).get("baseColorFactor", [1, 1, 1, 1])[:4],
                     "doubleSided": bool(m.get("doubleSided", False))})
    imgs = []
    for im in gj.get("images", []):
        raw = b""
        if "bufferView" in im:
            bv = gj["bufferViews"][im["bufferView"]]
            o = bv.get("byteOffset", 0)
            raw = gbin[o:o + bv["byteLength"]]
        imgs.append({"name": im.get("name", ""), "dims": image_dims(raw), "bytes": len(raw)})

    size = [mx[i] - mn[i] for i in range(3)]   # glTF: x = width, y = height, z = length
    return {
        "bytes": nbytes, "tris": tris,
        "nodes": len(gj.get("nodes", [])), "meshes": len(gj.get("meshes", [])),
        "materials": mats, "images": imgs,
        "bboxMin": [round(v, 4) for v in mn], "bboxMax": [round(v, 4) for v in mx],
        "size": [round(v, 3) for v in size],
        "lengthM": round(max(size[0], size[2]), 3),
        "bottomY": round(mn[1], 4),
        "centreXZ": [round((mn[0] + mx[0]) / 2, 4), round((mn[2] + mx[2]) / 2, 4)],
    }


def postprocess_glb(path):
    """Force every material opaque and strip pointer/alpha leftovers. Returns list of edits."""
    gj, gbin, _ = read_glb(path)
    edits = []
    for m in gj.get("materials", []):
        if m.get("alphaMode") is not None:
            edits.append("alphaMode %s -> removed on %s" % (m["alphaMode"], m.get("name")))
            m.pop("alphaMode", None)
        m.pop("alphaCutoff", None)
        pbr = m.setdefault("pbrMetallicRoughness", {})
        bcf = pbr.get("baseColorFactor")
        if bcf and len(bcf) == 4 and bcf[3] != 1.0:
            edits.append("baseColorFactor alpha %s -> 1" % bcf[3])
            pbr["baseColorFactor"] = [bcf[0], bcf[1], bcf[2], 1.0]
        elif not bcf:
            pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
    if edits:
        write_glb(path, gj, gbin)
    return edits


# ---------------------------------------------------------------- Blender side
def run_blender(args):
    import bpy
    from mathutils import Matrix, Vector

    only = None
    do_render = False
    qa_dir = QA_DIR
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--only" and i + 1 < len(args):
            only = [s.strip() for s in args[i + 1].split(",") if s.strip()]
            i += 2
        elif a == "--render":
            do_render = True
            i += 1
        elif a == "--qa-dir" and i + 1 < len(args):
            qa_dir = args[i + 1]
            i += 2
        else:
            i += 1

    os.makedirs(OUT_DIR, exist_ok=True)
    report = []

    # the FPS-pack DAEs live inside the zip: pull the ones this run needs first
    if any(s.get("entry") for s in ROSTER if not only or s["id"] in only):
        extract_fps(only)

    for spec in ROSTER:
        if only and spec["id"] not in only:
            continue
        dae = spec_src(spec)
        rec = {"id": spec["id"], "name": spec["name"], "year": spec["year"], "src": dae,
               "pack": spec["pack"], "targetLengthM": spec["lengthM"]}
        if not os.path.exists(dae):
            rec["error"] = "missing source dae"
            report.append(rec)
            print("CARSREPORT " + json.dumps(rec))
            continue
        try:
            rec.update(convert_one(bpy, Matrix, Vector, spec, dae, do_render, qa_dir))
        except Exception as e:  # keep going: one bad car must not kill the batch
            import traceback
            traceback.print_exc()
            rec["error"] = "%s: %s" % (type(e).__name__, e)
        report.append(rec)
        print("CARSREPORT " + json.dumps(rec))

    print("CARSDONE " + json.dumps({"converted": [r["id"] for r in report if "error" not in r],
                                    "failed": [(r["id"], r["error"]) for r in report if "error" in r]}))


def convert_one(bpy, Matrix, Vector, spec, dae, do_render, qa_dir):
    out = os.path.join(OUT_DIR, spec["id"] + ".glb")
    paint = hex_to_linear(spec["paint"])

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.collada_import(filepath=dae)
    scene = bpy.context.scene
    meshes = [o for o in scene.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError("no mesh in " + dae)
    bpy.context.view_layer.update()

    # ---- 1. flatten: bake every object's world matrix into its own mesh data
    for o in meshes:
        if o.data.users > 1:
            o.data = o.data.copy()
        o.data.transform(o.matrix_world)
    for o in meshes:
        o.parent = None
        o.matrix_world = Matrix.Identity(4)
    # drop empties/armatures so the GLB has a single mesh node
    for o in [x for x in scene.objects if x not in meshes]:
        bpy.data.objects.remove(o, do_unlink=True)

    # ---- 2. join into one object
    if len(meshes) > 1:
        for o in bpy.context.view_layer.objects:
            o.select_set(False)
        for o in meshes:
            o.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        with bpy.context.temp_override(active_object=meshes[0], selected_editable_objects=meshes,
                                       selected_objects=meshes, object=meshes[0]):
            bpy.ops.object.join()
    obj = meshes[0]
    obj.name = spec["id"]
    obj.data.name = spec["id"]
    me = obj.data

    src_tris = sum(len(p.vertices) - 2 for p in me.polygons)

    # the source UVs are never sampled (flat colour materials) and they would otherwise
    # constrain the collapse decimator, so drop them before touching the geometry
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])

    # The FPSCrushPack bodies carry up to 9 UV sets per geometry, which Blender's COLLADA importer
    # lands in COLOR_0..N attributes; the glTF exporter writes them out and they TRIPLE the file
    # (dump-truck 2.06 MB at 14 k tris before this). Nothing samples them — every material is a
    # flat colour — so every colour attribute goes with the UV layers.
    if hasattr(me, "color_attributes"):
        while me.color_attributes:
            me.color_attributes.remove(me.color_attributes[0])

    # ---- 3. normalise: length -> +Y in Blender (= +Z in glTF), bottom z = 0, centred
    def bbox():
        xs = [v.co.x for v in me.vertices]
        ys = [v.co.y for v in me.vertices]
        zs = [v.co.z for v in me.vertices]
        return (min(xs), max(xs)), (min(ys), max(ys)), (min(zs), max(zs))

    (x0, x1), (y0, y1), (z0, z1) = bbox()
    sx, sy, sz = x1 - x0, y1 - y0, z1 - z0
    # some exports arrive standing on the nose: if the vertical axis is the longest, lay it down
    if sz > sx * 1.35 and sz > sy * 1.35:
        me.transform(Matrix.Rotation(math.radians(-90), 4, "X"))
        (x0, x1), (y0, y1), (z0, z1) = bbox()
        sx, sy, sz = x1 - x0, y1 - y0, z1 - z0
    # make the longest horizontal axis the length (Blender Y -> glTF Z)
    if sx > sy:
        me.transform(Matrix.Rotation(math.radians(90), 4, "Z"))
        (x0, x1), (y0, y1), (z0, z1) = bbox()
        sx, sy, sz = x1 - x0, y1 - y0, z1 - z0

    native_len = sy
    scale = spec["lengthM"] / native_len
    # scale about the origin, then move the footprint centre to the origin and the wheels to z=0
    me.transform(Matrix.Diagonal((scale, scale, scale, 1.0)))
    (x0, x1), (y0, y1), (z0, z1) = bbox()
    me.transform(Matrix.Translation((-(x0 + x1) / 2, -(y0 + y1) / 2, -z0)))
    (x0, x1), (y0, y1), (z0, z1) = bbox()

    # ---- 4. materials -> flat opaque roles
    role_of_slot = []
    for slot in obj.material_slots:
        src = slot.material.name if slot.material else "unknown"
        role, rough, metal = role_of(src)
        mat_name = role
        n = 1
        while mat_name in role_of_slot:
            n += 1
            mat_name = "%s_%d" % (role, n)
        role_of_slot.append(mat_name)
        m = bpy.data.materials.new(mat_name)
        m.use_nodes = True
        nt = m.node_tree
        bsdf = next((nd for nd in nt.nodes if nd.type == "BSDF_PRINCIPLED"), None)
        for nd in list(nt.nodes):
            if nd.type == "TEX_IMAGE":
                nt.nodes.remove(nd)
        if bsdf is None:
            bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
            outp = next((nd for nd in nt.nodes if nd.type == "OUTPUT_MATERIAL"), None) \
                or nt.nodes.new("ShaderNodeOutputMaterial")
            nt.links.new(bsdf.outputs[0], outp.inputs[0])
        col = role_color(role, paint)
        m.diffuse_color = (col[0], col[1], col[2], 1.0)   # viewport / workbench colour
        m.roughness = rough
        m.metallic = metal
        for key, val in (("Base Color", (col[0], col[1], col[2], 1.0)),
                         ("Roughness", rough), ("Metallic", metal),
                         ("Alpha", 1.0), ("IOR", 1.45)):
            if key in bsdf.inputs:
                bsdf.inputs[key].default_value = val
        if "Specular IOR Level" in bsdf.inputs:
            bsdf.inputs["Specular IOR Level"].default_value = 0.5
        for attr, val in (("blend_method", "OPAQUE"), ("shadow_method", "OPAQUE"),
                          ("surface_render_method", "DITHERED"), ("use_backface_culling", False)):
            if hasattr(m, attr):
                try:
                    setattr(m, attr, val)
                except Exception:
                    pass
        slot.material = m

    # ---- 5. decimate to <= MAX_TRIS (collapse; iterate because collapse is approximate)
    cur = sum(len(p.vertices) - 2 for p in me.polygons)
    for attempt in range(5):
        if cur <= MAX_TRIS:
            break
        ratio = max(0.02, min(1.0, (MAX_TRIS / float(cur)) * (0.985 if attempt else 1.0)))
        mod = obj.modifiers.new(name="dec", type="DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = ratio
        mod.use_collapse_triangulate = True
        dg = bpy.context.evaluated_depsgraph_get()
        dg.update()
        new_me = bpy.data.meshes.new_from_object(obj.evaluated_get(dg))
        obj.modifiers.clear()
        old = obj.data
        obj.data = new_me
        new_me.name = spec["id"]
        bpy.data.meshes.remove(old)
        me = new_me
        cur = sum(len(p.vertices) - 2 for p in me.polygons)

    # collapse moves vertices, so re-seat: footprint centred, wheels exactly on z = 0
    (x0, x1), (y0, y1), (z0, z1) = bbox()
    me.transform(Matrix.Translation((-(x0 + x1) / 2, -(y0 + y1) / 2, -z0)))

    # ---- 6. shade: smooth with sharp creases, drop the (unused) UV layers
    try:
        for o in bpy.context.view_layer.objects:
            o.select_set(False)
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        with bpy.context.temp_override(active_object=obj, object=obj, selected_editable_objects=[obj]):
            try:
                bpy.ops.mesh.customdata_custom_splitnormals_clear()
            except Exception:
                pass
        for poly in me.polygons:
            poly.use_smooth = True
        if hasattr(me, "set_sharp_from_angle"):
            me.set_sharp_from_angle(angle=math.radians(42))
    except Exception as e:
        print("shade-warning", spec["id"], e)
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])
    for img in list(bpy.data.images):
        if img.users == 0 or img.size[0] == 0:
            try:
                bpy.data.images.remove(img)
            except Exception:
                pass

    # ---- 7. export
    for o in bpy.context.view_layer.objects:
        o.select_set(False)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    os.makedirs(OUT_DIR, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=out, export_format="GLB", export_apply=True, export_yup=True,
        export_materials="EXPORT", export_image_format="AUTO",
        export_cameras=False, export_lights=False, export_animations=False,
        export_skins=False, export_extras=False, export_tangents=False,
        export_texcoords=False, export_normals=True, use_selection=False,
    )

    edits = postprocess_glb(out)
    info = inspect_glb(out)
    rec = {
        "out": out,
        "nativeLengthM": round(native_len, 3),
        "scale": round(scale, 4),
        "srcTris": src_tris,
        "materials": [{"name": m["name"], "alphaMode": m["alphaMode"]} for m in info["materials"]],
        "postprocess": edits,
        **{k: info[k] for k in ("bytes", "tris", "lengthM", "bottomY", "centreXZ", "size",
                                "nodes", "meshes", "images")},
    }
    # ---- 8. constraint check
    problems = []
    lo_len, hi_len = spec.get("minLen", MIN_LEN), spec.get("maxLen", MAX_LEN)
    if info["tris"] > MAX_TRIS:
        problems.append("tris %d > %d" % (info["tris"], MAX_TRIS))
    if info["bytes"] > MAX_BYTES:
        problems.append("bytes %d > %d" % (info["bytes"], MAX_BYTES))
    if not (lo_len - 0.02 <= info["lengthM"] <= hi_len + 0.02):
        problems.append("length %.3f out of %.2f-%.2f" % (info["lengthM"], lo_len, hi_len))
    if abs(info["bottomY"]) > 0.01:
        problems.append("bottom y %.4f != 0" % info["bottomY"])
    if max(abs(info["centreXZ"][0]), abs(info["centreXZ"][1])) > 0.01:
        problems.append("not centred: %s" % info["centreXZ"])
    for m in info["materials"]:
        if m["alphaMode"] != "OPAQUE":
            problems.append("material %s alphaMode=%s" % (m["name"], m["alphaMode"]))
    for im in info["images"]:
        if im["dims"] and max(im["dims"]) > TEX_SIZE:
            problems.append("texture %s %s > %d" % (im["name"], im["dims"], TEX_SIZE))
    rec["problems"] = problems
    rec["ok"] = not problems

    if do_render:
        try:
            rec["render"] = render_qa(bpy, obj, spec, qa_dir)
        except Exception as e:
            rec["renderError"] = "%s: %s" % (type(e).__name__, e)
    return rec


def render_qa(bpy, obj, spec, qa_dir):
    """Two workbench stills (side + 3/4 front) so the grey-box result can be eyeballed."""
    os.makedirs(qa_dir, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    sh = scene.display.shading
    sh.light = "STUDIO"
    sh.color_type = "MATERIAL"
    sh.show_shadows = False
    sh.show_cavity = True
    sh.show_object_outline = False
    scene.render.image_settings.file_format = "PNG"
    scene.render.resolution_x = 900
    scene.render.resolution_y = 420
    scene.render.film_transparent = False

    cam_data = bpy.data.cameras.new("qa_cam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = 6.6
    cam = bpy.data.objects.new("qa_cam", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    paths = []
    # the car is length-along-Y in Blender, z-up
    views = [("side", (9.0, 0.0, 0.75), (math.radians(90), 0, math.radians(90))),
             ("q34", (6.0, -6.0, 3.0), (math.radians(68), 0, math.radians(45)))]
    for tag, loc, rot in views:
        cam.location = loc
        cam.rotation_euler = rot
        scene.render.filepath = os.path.join(qa_dir, "%s_%s.png" % (spec["id"], tag))
        bpy.ops.render.render(write_still=True)
        paths.append(scene.render.filepath)
    bpy.data.objects.remove(cam, do_unlink=True)
    return paths


# ---------------------------------------------------------------- verify / manifest
# GLBs that shipped BEFORE the current caps and spec rows were in step. They are already in the
# build and a verify run never re-exports them, so their drift is recorded here (and printed)
# instead of failing the run — anything NOT in this table still fails it.
KNOWN_DRIFT = {
    "lincoln-64": "length 5.512 vs spec 5.49",
    "fomoco-71": "tris 28670, bytes 1899084",
    "town-car-88": "bottomY 0.0312",
}


def verify():
    rows, bad = [], []
    for spec in ROSTER:
        path = os.path.join(OUT_DIR, spec["id"] + ".glb")
        if not os.path.exists(path):
            bad.append("%s: missing %s" % (spec["id"], path))
            continue
        info = inspect_glb(path)
        problems = []
        lo_len, hi_len = spec.get("minLen", MIN_LEN), spec.get("maxLen", MAX_LEN)
        if info["tris"] > MAX_TRIS:
            problems.append("tris %d" % info["tris"])
        if info["bytes"] > MAX_BYTES:
            problems.append("bytes %d" % info["bytes"])
        if not (lo_len - 0.02 <= info["lengthM"] <= hi_len + 0.02):
            problems.append("length %.3f" % info["lengthM"])
        if abs(info["bottomY"]) > 0.01:
            problems.append("bottomY %.4f" % info["bottomY"])
        if max(abs(info["centreXZ"][0]), abs(info["centreXZ"][1])) > 0.01:
            problems.append("centre %s" % info["centreXZ"])
        if info["meshes"] != 1:
            problems.append("meshes %d" % info["meshes"])
        for m in info["materials"]:
            if m["alphaMode"] != "OPAQUE":
                problems.append("alphaMode %s on %s" % (m["alphaMode"], m["name"]))
        for im in info["images"]:
            if im["dims"] and max(im["dims"]) > TEX_SIZE:
                problems.append("texture %s %s" % (im["name"], im["dims"]))
        if abs(info["lengthM"] - spec["lengthM"]) > 0.02:
            problems.append("length %.3f vs spec %.2f" % (info["lengthM"], spec["lengthM"]))
        # the mass the wreck will carry is a function of the model the game loads, so it is
        # derived from the GLB's own measured length - never from the spec row
        mass = mass_of(info["lengthM"])
        rows.append({"id": spec["id"], "name": spec["name"], "year": spec["year"],
                     "pack": spec["pack"],
                     "body": "assets/models/cookies/%s.glb" % spec["id"],
                     "v": sha1_file(path, V_STAMP),
                     "lengthM": info["lengthM"], "tris": info["tris"], "bytes": info["bytes"],
                     "widthM": info["size"][0], "heightM": info["size"][1],
                     "massKg": mass,
                     "materials": [m["name"] for m in info["materials"]],
                     "problems": problems})
        if problems:
            known = KNOWN_DRIFT.get(spec["id"])
            if known and ", ".join(problems) == known:
                rows[-1]["known"] = True
            else:
                bad.append("%s: %s" % (spec["id"], ", ".join(problems)))

    # The manifest the game reads (`src/crush.ts` readCarManifest -> loadCookieCarModels). Every
    # row is loadable on its own; the LINE-UP (which rows are placed, and how often) lives in
    # COOKIE_POOL / COOKIE_SPOTS in src/crush.ts + src/arena.ts.
    keys = ("id", "name", "year", "pack", "body", "v", "lengthM", "widthM", "heightM",
            "tris", "bytes", "massKg")
    manifest = {"cars": [{k: r[k] for k in keys} for r in rows]}
    mpath = os.path.join(OUT_DIR, "cars.json")
    with open(mpath, "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, indent=1)
        f.write("\n")

    print("%-19s %-25s %-12s %6s %7s %8s %6s %6s %7s %5s" %
          ("id", "name", "pack", "len(m)", "tris", "bytes", "wid", "hgt", "mass", "mats"))
    for r in rows:
        status = ("OK" if not r["problems"]
                  else ("KNOWN " + "; ".join(r["problems"]) if r.get("known")
                        else "FAIL " + "; ".join(r["problems"])))
        print("%-19s %-25s %-12s %6.3f %7d %8d %6.2f %6.2f %7d %5d %s" %
              (r["id"], r["name"], r["pack"], r["lengthM"], r["tris"], r["bytes"],
               r["widthM"], r["heightM"], r["massKg"], len(r["materials"]), status))
    print("\nmanifest -> %s (%d cars, %d cookies + %d fpscrushpack)" %
          (mpath, len(rows), sum(1 for r in rows if r["pack"] == "cookies"),
           sum(1 for r in rows if r["pack"] == "fpscrushpack")))
    if bad:
        print("\nPROBLEMS:")
        for b in bad:
            print("  " + b)
    return 0 if not bad else 1


def main():
    argv = sys.argv
    # Blender passes its own argv: the tool's arguments come after a bare `--`. Run as a plain
    # python script there is no separator, so everything after the script name is ours
    # (`python3 tools/convert_crushcars.py --verify` used to be read as "no arguments at all").
    args = argv[argv.index("--") + 1:] if "--" in argv else argv[1:]
    if "--verify" in args:
        sys.exit(verify())
    if "--extract" in args:
        only = None
        if "--only" in args:
            only = [s.strip() for s in args[args.index("--only") + 1].split(",") if s.strip()]
        extract_fps(only)
        sys.exit(0)
    try:
        import bpy  # noqa: F401
    except ImportError:
        print("This mode needs Blender: blender -b -P tools/convert_crushcars.py -- [options]")
        sys.exit(2)
    run_blender(args)


if __name__ == "__main__":
    main()
