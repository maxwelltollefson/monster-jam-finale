"""Convert Beam-Monsters monster-truck bodies + livery skins into game-ready GLBs.

Source: tools/bm/chassis/vehicles/BMChassisPack/Main/Common/Bodies/<Body>/
          <Body>.dae                      (Collada, Z-up, metres)   -- 8 of the 8 bodies,
          <Body>.cached.dts               (BeamNG v31 shape, msgpack+zstd) -- for the
                                                                        bodies that ship
                                                                        no .dae
        plus the pack's .dds PBR maps.

The 1948 Willys Panel Van (Son-uva Digger) and the 1950 Chevy Panel Van (the modern Grave
Digger fleet) are compiled shapes only: no .dae.  tools/dts_to_glb.py decodes them
(msgpack + zstd -> vertices/normals/UVs/triangles/material indices) into a .npz, and this
script builds the Blender meshes straight from that - same normalisation, materials,
decimation, shell culling and export as the .dae route.

    python tools/dts_to_glb.py --mesh <file.cached.dts> <cache>/<truck id>.npz
    blender -b -P tools/convert_trucks.py -- <truck id>

What it does per truck:
  * imports the .dae (or builds the meshes from the decoded .dts)
  * throws away the imported materials and rebuilds one opaque Principled BSDF per
    material slot, textured from the pack's *.materials.json (authoritative
    material->map table) or, failing that, by name matching
  * the livery ("skin") .dds replaces the base colour of the main body material
  * downscales every image to <= 1024 px, exports as JPEG
  * scales the body so its longest horizontal axis is 5.18 m (17 ft), centres it in
    X/Z and drops the bottom to y = 0
  * decimates to <= 60000 tris and writes public/assets/models/trucks/<id>/body.glb

Usage (headless Blender, one truck per process):
  blender -b -P tools/convert_trucks.py -- dragon
Catalog assembly (plain python, no Blender needed):
  python tools/convert_trucks.py --catalog
"""
import glob
import hashlib
import json
import os
import re
import struct
import sys
import tempfile

try:
    import bpy
    from mathutils import Matrix, Vector
    HAVE_BPY = True
except ImportError:                                    # catalog mode runs outside Blender
    HAVE_BPY = False

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BODIES = os.path.join(HERE, "bm", "chassis", "vehicles", "BMChassisPack",
                      "Main", "Common", "Bodies")
OUT_ROOT = os.path.join(ROOT, "public", "assets", "models", "trucks")

# Decoded .cached.dts geometry (tools/dts_to_glb.py --mesh) is cached per truck id here.
DTS_CACHE = os.environ.get("MJ_DTS_CACHE") or os.path.join(tempfile.gettempdir(), "mj_dts_cache")

TARGET_LEN = 5.18          # metres, longest horizontal axis
TEX_SIZE = 1024            # max image edge after downscale
MAX_TRIS = 60000
MAX_BYTES = 6 * 1000 * 1000
JPEG_QUALITY = 88

# ---------------------------------------------------------------------------
# Truck table.  "skin" paths are relative to BODIES so a livery that ships in a
# different body folder can still be used.  "dae" is the mesh source when the pack
# ships one; "dts" is the compiled Torque shape used when it does not (decoded by
# tools/dts_to_glb.py into DTS_CACHE/<id>.npz).
#
# Identity audit (see the pack's own <Body>/skin.materials.json, which is the
# authoritative skin -> body table, plus the meshes that are actually present):
#
#   1948WillysPanelVan  ->  Son-uva Digger 2020/2020WR/2022/2024/2025Anaheim/2026
#                            (no .dae - BM_Body_1948WillysPanelVan.cached.dts)
#   1950ChevyPanelVan   ->  Grave Digger 18..45 (the modern fleet), 109 liveries
#                            (no .dae - BM_Body_1950ChevyPanelVan.cached.dts)
#   1951FordPanelVan    ->  Grave Digger The Legend 2011..2017 + Debut
#                            Grave Digger Grandma (GD1, the original) 2012/2017/2025
#                            (the only panel-van .dae shipped)
#   2008CustomZombie    ->  Zombie
#   2017CustomShark     ->  Megalodon
#   2018CustomDragon    ->  Dragon / Dragon Ice
#   2013CustomScooby    ->  Scooby-Doo! (two skins: body + tail)
#   2008FordF150        ->  no livery at all in the pack, so it is NOT in the game any
#                            more: a bare shell in the garage read as a broken truck
#
# Every truck is exported on its OWN body: Son-uva Digger on the 1948 Willys shape and
# Grave Digger on the 1950 Chevy shape, decoded from the compiled .dts, so the livery
# atlases register on the panel they were painted for.  Nothing here is guessed: each
# skin is the one the pack's own skin.materials.json assigns to that truck/body.
# ---------------------------------------------------------------------------
TRUCKS = [
    {
        "id": "sonuvadigger",
        "name": "Son-uva Digger",
        "driver": "Ryan Anderson",
        "dir": "1948WillysPanelVan",
        "dts": "BM_Body_1948WillysPanelVan.cached.dts",
        "mainMat": "BM_Body_1948WillysPanelVan",
        "skin": "1948WillysPanelVan/BM_Skin_SonUvaDigger2024_b.color.dds",
        "note": ("Son-uva Digger on its real body: the 1948 Willys Panel Van. The pack ships "
                 "that body only as a compiled Torque shape (BM_Body_1948WillysPanelVan"
                 ".cached.dts), decoded to a mesh by tools/dts_to_glb.py. Pack default skin = "
                 "SonUvaDigger2024 (1948WillysPanelVan/main.materials.json)."),
    },
    {
        "id": "gravedigger",
        "name": "Grave Digger",
        "driver": "Dennis Anderson",
        "dir": "1950ChevyPanelVan",
        "dts": "BM_Body_1950ChevyPanelVan.cached.dts",
        "mainMat": "BM_Body_1950ChevyPanelVan",
        "skin": "1950ChevyPanelVan/BM_Skin_GraveDigger36_DAnderson2021_b.color.dds",
        "note": ("The modern Grave Digger fleet body: the 1950 Chevy Panel Van, which the pack "
                 "ships only as a compiled Torque shape (BM_Body_1950ChevyPanelVan.cached.dts), "
                 "decoded by tools/dts_to_glb.py. Livery = Grave Digger #36, Dennis Anderson, "
                 "2021 - the newest Dennis Anderson Grave Digger livery in the pack "
                 "(skins GraveDigger18..45 all ship for this body)."),
    },
    {
        "id": "gravediggerlegend",
        "name": "Grave Digger the Legend",
        "driver": "Adam Anderson",
        "dir": "1951FordPanelVan",
        "dae": "BM_Body_1951FordPanelVan.dae",
        "mainMat": "BM_Body_1951FordPanelVan",
        "skin": "1951FordPanelVan/BM_skin_GraveDiggerTheLegend2011_b.color.dds",
        "note": ("Grave Digger the Legend (FELD, 2011-2015, driven by Adam Anderson) - a 1951 Ford "
                 "Panel Van, so this mesh IS the truck's real body."),
    },
    {
        "id": "megalodon",
        "name": "Megalodon",
        "driver": "Multiple drivers",
        "dir": "2017CustomShark",
        "dae": "BM_Body_2017CustomShark.dae",
        "mainMat": "BM_Body_2017CustomShark",
        "skin": "2017CustomShark/BM_Skin_2017CustomShark_Megalodon.color.dds",
        "note": ("FELD-owned custom shark body (pack: 2017CustomShark). Megalodon is a multi-driver "
                 "truck - the pack ships 16 driver-named Megalodon skins (Sanford, Tulachka, "
                 "Crocker, Zimmer, Nock, Blackwell, ...), so no single driver is claimed here."),
    },
    {
        "id": "dragon",
        "name": "Dragon",
        "driver": "Coty Saucier",
        "dir": "2018CustomDragon",
        "dae": "BM_Body_2018CustomDragon.dae",
        "mainMat": "BM_Body_2018CustomDragon",
        "skin": "2018CustomDragon/BM_Skin_Dragon.color.dds",
        "note": ("Pack skin 'Dragon' (2018CustomDragon/skin.materials.json). Dragon Ice and "
                 "DragonFire liveries ship in the same folder."),
    },
    {
        "id": "zombie",
        "name": "Zombie",
        "driver": "Bari Musawwir",
        "dir": "2008CustomZombie",
        "dae": "2008CustomZombie.dae",
        "mainMat": "BM_Body_2008CustomZombie",
        "skin": "2008CustomZombie/BM_Skin_Zombie_b.color.dds",
        "note": "Pack skin 'Zombie' (2008CustomZombie/skin.materials.json).",
    },
    {
        "id": "scoobydoo",
        "name": "Scooby-Doo!",
        "driver": "Multiple drivers",
        "dir": "2013CustomScooby",
        "dae": "2013CustomScooby.dae",
        "mainMat": "BM_Body_2013CustomScooby",
        # This body paints TWO atlases: the dog body and its tail are separate materials with
        # their own skin (2013CustomScooby/skin.materials.json, entry ScoobyDoo).
        "skins": {
            "BM_Body_2013CustomScooby": "2013CustomScooby/BM_Skin_ScoobyDoo_b.color.dds",
            "BM_Body_2013CustomScooby_Tail": "2013CustomScooby/BM_Skin_ScoobyDoo_Tail_b.color.dds",
        },
        "note": ("FELD's custom Scooby-Doo! body (pack: 2013CustomScooby, skin 'ScoobyDoo' - "
                 "2013CustomScooby/skin.materials.json). Scooby-Doo! is a multi-driver truck: "
                 "Nicole Johnson debuted it in 2013, Bailey Shea drove it 2015-2017 and the pack "
                 "ships 2013/2019/2022/2025 presets, none of which name a driver, so no single "
                 "driver is claimed here."),
    },
]

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def norm(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def load_json_tolerant(path):
    """BeamNG's *.materials.json is JSON-with-comments and trailing commas."""
    txt = open(path, encoding="utf-8", errors="replace").read()
    txt = re.sub(r"/\*.*?\*/", "", txt, flags=re.S)
    txt = re.sub(r"//.*", "", txt)
    txt = re.sub(r",(\s*[}\]])", r"\1", txt)
    return json.loads(txt)


SLOTS = (("base", "baseColorMap"), ("normal", "normalMap"),
         ("rough", "roughnessMap"), ("metal", "metallicMap"))


def material_tables(bodydir):
    """material name -> {slot: basename} from every *.materials*.json in the folder."""
    table, factors = {}, {}
    for jf in sorted(glob.glob(os.path.join(bodydir, "*.json"))):
        if "materials" not in os.path.basename(jf).lower():
            continue
        try:
            data = load_json_tolerant(jf)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue
        for key, val in data.items():
            if not isinstance(val, dict):
                continue
            mat = key.split(".")[0]                       # "BM_Body_X.skin_Y.Z" -> "BM_Body_X"
            stage = (val.get("Stages") or [{}])[0] or {}
            ent = table.setdefault(mat, {})
            for slot, field in SLOTS:
                ref = stage.get(field)
                if ref and slot not in ent:
                    ent[slot] = os.path.basename(str(ref).replace("\\", "/"))
            fac = factors.setdefault(mat, {})
            for fld in ("metallicFactor", "roughnessFactor"):
                v = stage.get(fld)
                if isinstance(v, (int, float)) and fld not in fac:
                    fac[fld] = float(v)
    return table, factors


def find_colour_by_name(matname, colour_files, suffix=r"\.color\.dds$"):
    """Last-resort match: material name -> a *_b.color.dds / *.color.dds in the folder."""
    n = norm(matname)
    stems = [n, re.sub(r"on$", "", n), re.sub(r"dot$", "", n)]
    best, best_score = None, 0
    for f in colour_files:
        stem = norm(re.sub(suffix, "", f, flags=re.I))
        for cand in stems:
            if not cand or not stem:
                continue
            score = 0
            if stem == cand:
                score = 1000
            elif stem.startswith(cand) or cand.startswith(stem):
                score = min(len(stem), len(cand))
            elif cand in stem or stem in cand:
                score = min(len(stem), len(cand)) * 0.5
            if score > best_score:
                best, best_score = f, score
    return best if best_score >= 8 else None


# ---------------------------------------------------------------------------
# GLB inspection (used for verification, works without Blender)
# ---------------------------------------------------------------------------
def glb_report(path):
    with open(path, "rb") as fh:
        data = fh.read()
    magic, version, total = struct.unpack("<4sII", data[:12])
    assert magic == b"glTF", "not a GLB"
    off, js, binlen = 12, None, 0
    while off < total:
        clen, ctype = struct.unpack("<I4s", data[off:off + 8])
        chunk = data[off + 8:off + 8 + clen]
        if ctype == b"JSON":
            js = json.loads(chunk.decode("utf-8"))
        elif ctype.startswith(b"BIN"):
            binlen = clen
        off += 8 + clen + ((4 - clen % 4) % 4 if clen % 4 else 0)
    accessors = js.get("accessors", [])
    tris, verts = 0, 0
    mn, mx = [1e30] * 3, [-1e30] * 3
    for mesh in js.get("meshes", []):
        for prim in mesh.get("primitives", []):
            pos = prim.get("attributes", {}).get("POSITION")
            if pos is not None:
                a = accessors[pos]
                verts += a.get("count", 0)
                for i in range(3):
                    if "min" in a:
                        mn[i] = min(mn[i], a["min"][i])
                        mx[i] = max(mx[i], a["max"][i])
            if "indices" in prim:
                tris += accessors[prim["indices"]].get("count", 0) // 3
            elif pos is not None:
                tris += accessors[pos].get("count", 0) // 3
    imgs = []
    for im in js.get("images", []):
        bv = js.get("bufferViews", [])[im["bufferView"]] if "bufferView" in im else {}
        imgs.append({"name": im.get("name"), "mime": im.get("mimeType"),
                     "bytes": bv.get("byteLength", 0)})
    return {
        "tris": tris,
        "verts": verts,
        "materials": [{"name": m.get("name"),
                       "alphaMode": m.get("alphaMode", "OPAQUE"),
                       "doubleSided": m.get("doubleSided", False),
                       "hasBaseTex": "baseColorTexture" in m.get("pbrMetallicRoughness", {}),
                       "hasNormalTex": "normalTexture" in m}
                      for m in js.get("materials", [])],
        "images": imgs,
        "bbox": {"min": [round(v, 4) for v in mn], "max": [round(v, 4) for v in mx]},
        "bytes": len(data),
        "binBytes": binlen,
    }


# ---------------------------------------------------------------------------
# Blender side
# ---------------------------------------------------------------------------
def rebuild_materials(truck, bodydir, skin_path, report):
    table, factors = material_tables(bodydir)
    # material name -> absolute path of the livery atlas painted onto it.  Most trucks ship one
    # skin for the main body material; a custom body can ship several (Scooby-Doo! paints the
    # dog body and its tail from two atlases).
    skins = {}
    for mat, rel in (truck.get("skins") or {}).items():
        skins[mat] = os.path.join(BODIES, rel)
    if skin_path:
        skins.setdefault(truck["mainMat"], skin_path)
    files = {f.lower(): f for f in os.listdir(bodydir)}
    colour_files = [f for f in os.listdir(bodydir)
                    if f.lower().endswith(".color.dds") or re.search(r"_b\.color\.dds$", f, re.I)]
    normal_files = [f for f in os.listdir(bodydir) if f.lower().endswith(".normal.dds")]
    loaded = {}

    def img(fname, srgb):
        path = os.path.join(bodydir, fname)
        if path in loaded:
            return loaded[path]
        im = bpy.data.images.load(path, check_existing=True)
        im.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
        loaded[path] = im
        return im

    for mat in list(bpy.data.materials):
        base = re.sub(r"\.\d+$", "", mat.name)
        low = base.lower()
        slot = {"mat": base}
        mat.use_nodes = True
        nt = mat.node_tree
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        out.location = (320, 0)
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        bsdf.location = (0, 0)
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

        # --- windows / lexan: opaque dark glass, never alpha-blended -------------
        if "lexan" in low or ("glass" in low and "fiberglass" not in low):
            dark = 0.012 if "black" in low else 0.03
            bsdf.inputs["Base Color"].default_value = (dark * 0.6, dark * 0.8, dark, 1.0)
            bsdf.inputs["Roughness"].default_value = 0.08
            bsdf.inputs["Metallic"].default_value = 0.35
            slot["mode"] = "glass"
            report["materials"].append(slot)
            continue

        entry = table.get(base, {})
        colour = None
        if base in skins:
            colour = skins[base]                        # livery overrides the body colour map
            slot["mode"] = "skin"
        else:
            cand = entry.get("base")
            if cand and cand.lower() in files:
                colour = os.path.join(bodydir, files[cand.lower()])
                slot["mode"] = "json"
            else:
                cand = find_colour_by_name(base, colour_files)
                if cand:
                    colour = os.path.join(bodydir, cand)
                    slot["mode"] = "name"

        nrm = entry.get("normal")
        nrm = os.path.join(bodydir, files[nrm.lower()]) if nrm and nrm.lower() in files else None
        if nrm is None:
            cand_n = find_colour_by_name(base, normal_files, suffix=r"\.normal\.dds$")
            if cand_n:
                nrm = os.path.join(bodydir, cand_n)
                slot["normal_mode"] = "name"

        bsdf.inputs["Metallic"].default_value = 0.15
        bsdf.inputs["Roughness"].default_value = 0.45
        if "chassis" in low or "chrome" in low or "bolt" in low:
            bsdf.inputs["Metallic"].default_value = 0.85
            bsdf.inputs["Roughness"].default_value = 0.32
        elif "fiberglass" in low:
            bsdf.inputs["Metallic"].default_value = 0.05
            bsdf.inputs["Roughness"].default_value = 0.3

        if colour:
            tex = nt.nodes.new("ShaderNodeTexImage")
            tex.location = (-420, 120)
            tex.image = img(os.path.basename(colour), True) if os.path.dirname(colour) == bodydir \
                else _load_abs(colour, True, loaded)
            nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
            slot["base"] = os.path.basename(colour)
        else:
            bsdf.inputs["Base Color"].default_value = (0.09, 0.09, 0.10, 1.0)
            slot["base"] = None

        if nrm:
            ntex = nt.nodes.new("ShaderNodeTexImage")
            ntex.location = (-620, -260)
            ntex.image = img(os.path.basename(nrm), False)
            nmap = nt.nodes.new("ShaderNodeNormalMap")
            nmap.location = (-260, -260)
            nt.links.new(ntex.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
            slot["normal"] = os.path.basename(nrm)

        # guarantee opaque: alpha untouched and fully closed
        for sock in ("Alpha",):
            if sock in bsdf.inputs:
                bsdf.inputs[sock].default_value = 1.0
        mat.use_backface_culling = False
        report["materials"].append(slot)


def _load_abs(path, srgb, loaded):
    if path in loaded:
        return loaded[path]
    im = bpy.data.images.load(path, check_existing=True)
    im.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
    loaded[path] = im
    return im


# ---------------------------------------------------------------------------
# z-fight: the Beam-Monsters "two-sided shell"
#
# Every BM body is authored as ONE surface stored TWICE in the same mesh: a painted outer face
# (BM_Body_*, normals out) and an inner liner (BM_Fiberglass, normals in), coincident to
# < 0.2 mm.  Exported double-sided (which is what `use_backface_culling = False` produces) the
# GPU rasterises both in the same pixels at the same depth and the winner flips per pixel — the
# salt-and-pepper z-fighting on the whole body.
#
# Backface culling kills it exactly: from outside only the painted face survives, from inside
# only the liner.  Nothing is deleted, no geometry is moved.  The `mjTwoSidedShell` custom
# property rides the glTF `extras` into material.userData so the runtime can re-assert
# THREE.FrontSide (src/trucks.ts and src/garage.ts force DoubleSide on everything).
# ---------------------------------------------------------------------------
SHELL_AREA_TOL = 0.15             # |areaA - areaB| / max(areaA, areaB): prefilter only
SHELL_COVER = 0.60                # >=60 % of one slot's area must LIE ON the other's surface
SHELL_DOT = -0.5                  # ...and face the other way (a twin, not a copy)
SHELL_GRID = 0.06                 # metres: lookup cell for the coincidence sample
SHELL_SAMPLES = 2500              # triangles sampled per slot pair
SHELL_PUSH = 0.0015               # metres: extra liner setback, only when it cannot be seen


def _mesh_tri_arrays(me):
    """Per-triangle positions, area, unit normal and material slot of a Blender mesh."""
    import numpy as np
    me.calc_loop_triangles()
    lt = me.loop_triangles
    n = len(lt)
    if n == 0:
        return None
    co = np.empty(len(me.vertices) * 3, dtype=np.float64)
    me.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    idx = np.empty(n * 3, dtype=np.int32)
    lt.foreach_get("vertices", idx)
    idx = idx.reshape(-1, 3)
    mi = np.empty(n, dtype=np.int32)
    lt.foreach_get("material_index", mi)
    tri = co[idx]
    cr = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    ln = np.linalg.norm(cr, axis=1)
    return co, tri, ln * 0.5, cr / np.maximum(ln, 1e-15)[:, None], mi, idx


def _base_mat_name(mat):
    return re.sub(r"\.\d+$", "", mat.name) if mat is not None else ""


def _cell_grid(tri, cell):
    """triangle -> the grid cells its AABB touches."""
    import numpy as np
    lo = np.floor(tri.min(axis=1) / cell).astype(np.int64)
    hi = np.floor(tri.max(axis=1) / cell).astype(np.int64)
    g = {}
    for k in range(len(tri)):
        for x in range(lo[k, 0], hi[k, 0] + 1):
            for y in range(lo[k, 1], hi[k, 1] + 1):
                for z in range(lo[k, 2], hi[k, 2] + 1):
                    g.setdefault((x, y, z), []).append(k)
    return g


def _lies_on(tri_a, nrm_a, area_a, tri_b, nrm_b, grid_b):
    """How much of A lies on B's surface, and the mean normal dot of the matching faces.

    Samples the centroid of a strided subset of A's triangles, finds a B triangle in the same
    grid cell whose plane is within SHELL_COVER of the point and whose barycentric span contains
    it.  Returns (covered_fraction, area_weighted_mean_normal_dot).
    """
    import numpy as np
    n = len(tri_a)
    if n == 0 or not grid_b:
        return 0.0, 0.0
    step = max(1, n // SHELL_SAMPLES)
    idx = range(0, n, step)
    sampled = float(area_a[::step].sum())
    if sampled <= 1e-9:
        return 0.0, 0.0
    hit_area = 0.0
    dotsum = 0.0
    for k in idx:
        p = tri_a[k].mean(axis=0)
        cc = tuple(np.floor(p / SHELL_GRID).astype(np.int64))
        for cand in grid_b.get(cc, ()):
            tb = tri_b[cand]
            nb = nrm_b[cand]
            if abs(float(np.dot(p - tb[0], nb))) > SHELL_PUSH + 4e-4:
                continue
            v0 = tb[1] - tb[0]
            v1 = tb[2] - tb[0]
            v2 = p - tb[0]
            d00 = float(v0 @ v0); d01 = float(v0 @ v1); d11 = float(v1 @ v1)
            d20 = float(v2 @ v0); d21 = float(v2 @ v1)
            den = d00 * d11 - d01 * d01
            if abs(den) < 1e-18:
                continue
            v = (d11 * d20 - d01 * d21) / den
            w = (d00 * d21 - d01 * d20) / den
            if v < -0.03 or w < -0.03 or (1.0 - v - w) < -0.03:
                continue
            hit_area += float(area_a[k])
            dotsum += float(nrm_a[k] @ nb) * float(area_a[k])
            break
    return hit_area / sampled, (dotsum / hit_area if hit_area > 0 else 0.0)


def cull_double_shells(objects, report):
    """Backface-cull the outer/inner pair of every two-sided shell, and set the liner back.

    A two-sided shell is two material slots of ONE mesh object that carry the same surface,
    coincident to < 1.5 mm, with opposite normals: >= 60 % of one slot's area lies on the other
    and the faces look the other way.  Both slots get backface culling (glTF doubleSided:false) —
    from outside only the painted face is rasterised, from inside only the liner, so the two can
    never land in the same pixel.
    """
    import numpy as np
    pairs = []                      # (outer name, inner name, area m2)
    inner_slots = []                # (object, slot dict) to set back 1.5 mm
    for o in objects:
        me = o.data
        if len(me.materials) < 2:
            continue
        d = _mesh_tri_arrays(me)
        if d is None:
            continue
        co, tri, area, nrm, mi, _vidx = d
        centre = co.mean(axis=0)
        delta = tri.mean(axis=1) - centre
        dlen = np.linalg.norm(delta, axis=1)
        ok = dlen > 1e-3
        outward = np.zeros(len(tri), dtype=bool)
        outward[ok] = np.einsum("ij,ij->i", nrm[ok], delta[ok] / dlen[ok, None]) > 0.0

        slots = {}
        for k in np.unique(mi):
            k = int(k)
            if k < 0 or k >= len(me.materials):
                continue
            nm = _base_mat_name(me.materials[k])
            if not nm:
                continue
            sel = mi == k
            tot = float(area[sel].sum())
            slots[k] = {"name": nm, "sel": sel, "area": tot,
                        "out_frac": float(area[sel][outward[sel]].sum()) / max(tot, 1e-12)}
        keys = sorted(slots)
        for ii in range(len(keys)):
            for jj in range(ii + 1, len(keys)):
                ka, kb = keys[ii], keys[jj]
                sa, sb = slots[ka], slots[kb]
                big = max(sa["area"], sb["area"])
                if big < 0.05:
                    continue
                if abs(sa["area"] - sb["area"]) / max(big, 1e-12) > SHELL_AREA_TOL:
                    continue
                sel_a, sel_b = sa["sel"], sb["sel"]
                tri_b = tri[sel_b]
                nrm_b = nrm[sel_b]
                grid_b = _cell_grid(tri_b, SHELL_GRID)
                cov_a, dot_a = _lies_on(tri[sel_a], nrm[sel_a], area[sel_a], tri_b, nrm_b, grid_b)
                if cov_a < SHELL_COVER or dot_a > SHELL_DOT:
                    tri_a, nrm_a = tri[sel_a], nrm[sel_a]
                    grid_a = _cell_grid(tri_a, SHELL_GRID)
                    cov_b, dot_b = _lies_on(tri_b, nrm_b, area[sel_b], tri_a, nrm_a, grid_a)
                    if cov_b < SHELL_COVER or dot_b > SHELL_DOT:
                        continue
                    cov_a, dot_a = cov_b, dot_b
                outer, inner = (sa, sb) if sa["out_frac"] >= sb["out_frac"] else (sb, sa)
                pairs.append((outer["name"], inner["name"], outer["area"]))
                inner_slots.append((o, inner))
                report.setdefault("shell_pairs", []).append(
                    {"mesh": o.name, "outer": outer["name"], "inner": inner["name"],
                     "area_m2": round(outer["area"], 3), "covered": round(cov_a, 3),
                     "normal_dot": round(dot_a, 3),
                     "outward": [round(outer["out_frac"], 3), round(inner["out_frac"], 3)]})

    culled = set()
    for outer_name, inner_name, _slot in pairs:
        for nm, role in ((outer_name, "outer"), (inner_name, "inner")):
            for m in bpy.data.materials:
                if _base_mat_name(m) == nm:
                    m.use_backface_culling = True
                    m["mjTwoSidedShell"] = role
                    culled.add(nm)

    # Belt and braces: set the liner back 1.5 mm so the pair is not coplanar AT ALL, in case a
    # future renderer draws it double-sided anyway.  Only possible when the liner owns its own
    # vertices (otherwise moving it would drag the painted face along).
    pushed = []
    for o, slot in inner_slots:
        me = o.data
        d = _mesh_tri_arrays(me)
        if d is None:
            continue
        co, tri, area, nrm, mi, vidx = d
        sel = slot["sel"]
        v_in = np.unique(vidx[sel])
        v_out = np.unique(vidx[~sel])
        if np.intersect1d(v_in, v_out).size:
            report.setdefault("notes", []).append(
                "shell %s shares vertices with the painted face, no setback" % slot["name"])
            continue
        vn = np.zeros_like(co)
        fv = vidx[sel]
        fn = nrm[sel] * area[sel][:, None]
        for c in range(3):
            np.add.at(vn, fv[:, c], fn)
        ln = np.linalg.norm(vn, axis=1)
        good = ln > 1e-12
        vn[good] /= ln[good, None]
        out = co.copy()
        out[v_in] += vn[v_in] * SHELL_PUSH
        me.vertices.foreach_set("co", out.reshape(-1))
        me.update()
        pushed.append("%s/%s" % (o.name, slot["name"]))
    if pushed:
        report["shell_setback"] = pushed
    report["shell_culled"] = sorted(culled)
    return pairs


def build_dts_meshes(truck, report):
    """Build the Blender meshes straight from the decoded .cached.dts (see module docstring).

    The .npz holds, per TSShape object: positions, per-vertex normals, UVs, triangle indices
    and the DTS material index of every triangle (tools/dts_to_glb.py --mesh).  Coordinates
    are the shape's own (Torque Z-up, metres) - identical to what the .dae route imports, so
    the normalisation below and the exporter's Y-up conversion put the body in the same
    orientation as every other truck.

    The decoded UVs are already in Blender/OpenGL convention: dts_to_glb.py flips the shape's
    DirectX V (V = 0 at the top of the image) with FLIP_TVERT_V, because this function writes
    them straight into a Blender UV loop with no further transform.  Do NOT flip again here -
    an un-flipped V puts every panel on the wrong atlas island (see dts_to_glb.FLIP_TVERT_V).
    """
    import numpy as np
    npz = os.path.join(DTS_CACHE, truck["id"] + ".npz")
    if not os.path.isfile(npz):
        raise SystemExit("missing %s\n  run: python tools/dts_to_glb.py --mesh "
                         "tools/bm/.../Bodies/%s/%s %s" % (npz, truck["dir"], truck["dts"], npz))
    z = np.load(npz, allow_pickle=False)
    meta = json.loads(str(z["meta"]))
    report["dts"] = {"file": meta["file"], "objects": len(meta["meshes"]),
                     "tris": meta["tris"], "materials": meta["materials"],
                     "decoder": "tools/dts_to_glb.py"}

    # one Blender material per DTS material, in DTS index order: polygon.material_index
    # therefore IS the DTS material index, and rebuild_materials() matches them by name.
    mats = []
    for nm in meta["materials"]:
        m = bpy.data.materials.new(nm)
        m.use_nodes = True
        mats.append(m)

    scene = bpy.context.scene
    objs = []
    for desc in meta["meshes"]:
        k = desc["key"]
        pos = np.ascontiguousarray(z[k + "_pos"], dtype=np.float32)
        nrm = np.ascontiguousarray(z[k + "_nrm"], dtype=np.float32)
        uv = np.ascontiguousarray(z[k + "_uv"], dtype=np.float32)
        tri = np.ascontiguousarray(z[k + "_tri"], dtype=np.int32)
        tmat = np.ascontiguousarray(z[k + "_mat"], dtype=np.int32)
        me = bpy.data.meshes.new(desc["name"])
        me.from_pydata(pos.tolist(), [], tri.tolist())
        me.update()
        for m in mats:
            me.materials.append(m)
        me.polygons.foreach_set("material_index", tmat)
        me.polygons.foreach_set("use_smooth", np.ones(len(tri), dtype=bool))
        uvl = me.uv_layers.new(name="UVMap")
        # loop order == face order == tri order, so the per-vertex UVs map straight through
        uvl.data.foreach_set("uv", np.ascontiguousarray(uv[tri.reshape(-1)]).reshape(-1))
        try:
            me.normals_split_custom_set_from_vertices(nrm.tolist())
        except Exception as exc:
            report["notes"].append("custom normals failed on %s: %s" % (desc["name"], exc))
        me.update()
        o = bpy.data.objects.new(desc["name"], me)
        scene.collection.objects.link(o)
        if desc["meshType"] != 0:
            report["notes"].append("%s is mesh type %d" % (desc["name"], desc["meshType"]))
        objs.append(o)
    report["meshes"] = len(objs)
    report["tris_raw"] = int(sum(len(z[d["key"] + "_tri"]) for d in meta["meshes"]))
    return objs


def bake_world_transforms(meshes):
    """Bake each object's world matrix into its mesh, then drop hierarchy."""
    worlds = {o.name: o.matrix_world.copy() for o in meshes}
    for o in meshes:
        o.parent = None
    for o in meshes:
        mw = worlds[o.name]
        if o.data.users > 1:
            o.data = o.data.copy()
        o.data.transform(mw)
        o.matrix_world = Matrix.Identity(4)


def bbox_of(meshes):
    mn, mx = [1e30] * 3, [-1e30] * 3
    for o in meshes:
        for corner in o.bound_box:
            for i in range(3):
                mn[i] = min(mn[i], corner[i])
                mx[i] = max(mx[i], corner[i])
    return mn, mx


def tri_count(meshes):
    return sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in meshes)


def convert(truck_id):
    truck = next((t for t in TRUCKS if t["id"] == truck_id), None)
    if truck is None:
        raise SystemExit("unknown truck id %r (have: %s)" %
                         (truck_id, ", ".join(t["id"] for t in TRUCKS)))
    bodydir = os.path.join(BODIES, truck["dir"])
    dts_source = truck.get("dts")
    dae = None if dts_source else os.path.join(bodydir, truck["dae"])
    if dae and not os.path.isfile(dae):
        raise SystemExit("missing dae " + dae)
    if dts_source and not os.path.isfile(os.path.join(bodydir, dts_source)):
        raise SystemExit("missing dts " + os.path.join(bodydir, dts_source))
    skin_path = None
    if truck.get("skin"):
        skin_path = os.path.join(BODIES, truck["skin"])
        if not os.path.isfile(skin_path):
            raise SystemExit("missing skin " + skin_path)
    skin_paths = []
    for mat, rel in (truck.get("skins") or {}).items():
        p = os.path.join(BODIES, rel)
        if not os.path.isfile(p):
            raise SystemExit("missing skin for %s: %s" % (mat, p))
        skin_paths.append(p)
    if skin_path:
        skin_paths.append(skin_path)

    report = {"id": truck["id"], "materials": [], "notes": []}
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if dts_source:
        meshes = build_dts_meshes(truck, report)
    else:
        bpy.ops.wm.collada_import(filepath=dae)
        scene = bpy.context.scene
        for o in list(scene.objects):
            if o.type != "MESH":
                bpy.data.objects.remove(o, do_unlink=True)
        meshes = [o for o in scene.objects if o.type == "MESH"]
    report["meshes"] = len(meshes)
    report["tris_raw"] = tri_count(meshes)

    rebuild_materials(truck, bodydir, skin_path, report)

    # ---- normalise orientation / scale / placement --------------------------
    bake_world_transforms(meshes)
    bpy.context.view_layer.update()
    mn, mx = bbox_of(meshes)
    size = [mx[i] - mn[i] for i in range(3)]
    report["size_raw"] = [round(v, 4) for v in size]
    horizontal = max(size[0], size[1])
    if horizontal < 1e-6:
        raise SystemExit("degenerate body bbox %s" % size)
    s = TARGET_LEN / horizontal
    cx, cy = (mn[0] + mx[0]) / 2.0, (mn[1] + mx[1]) / 2.0
    M = (Matrix.Translation((-cx * s, -cy * s, -mn[2] * s)) @
         Matrix.Scale(s, 4))
    for o in meshes:
        o.data.transform(M)
        o.data.update()
    bpy.context.view_layer.update()
    mn, mx = bbox_of(meshes)
    size = [mx[i] - mn[i] for i in range(3)]
    report["size_scaled"] = [round(v, 4) for v in size]
    report["scale"] = round(s, 6)
    report["tris"] = tri_count(meshes)

    # ---- z-fight: backface-cull the two-sided shell, set the liner back ------
    # The decoded shapes are dense (215 884 tris on the Willys): detect the coincident
    # outer/liner pair on the FULL-RESOLUTION mesh, where the two surfaces are exactly
    # coincident, and decimate afterwards so the cull flag survives the collapse.
    if dts_source:
        cull_double_shells(meshes, report)
        bpy.context.view_layer.update()

    # ---- decimate to budget -------------------------------------------------
    if report["tris"] > MAX_TRIS:
        for _pass in range(3):
            cur = tri_count(meshes)
            if cur <= MAX_TRIS:
                break
            r = MAX_TRIS / float(cur)
            for o in meshes:
                n = sum(len(p.vertices) - 2 for p in o.data.polygons)
                if n < 400:                       # leave tiny parts alone
                    continue
                bpy.context.view_layer.objects.active = o
                o.select_set(True)
                md = o.modifiers.new(name="dec", type="DECIMATE")
                md.ratio = max(0.02, r)
                try:
                    bpy.ops.object.modifier_apply(modifier=md.name)
                except Exception as exc:
                    report["notes"].append("decimate failed on %s: %s" % (o.name, exc))
                    o.modifiers.remove(md)
                o.select_set(False)
        report["tris"] = tri_count(meshes)

    if not dts_source:
        cull_double_shells(meshes, report)
        bpy.context.view_layer.update()

    # ---- images: cap at 1024 px --------------------------------------------
    report["images"] = []
    for im in list(bpy.data.images):
        if im.source not in ("FILE", "SEQUENCE", "TILED") or im.size[0] == 0:
            continue
        w, h = im.size
        if max(w, h) > TEX_SIZE:
            f = TEX_SIZE / float(max(w, h))
            try:
                im.scale(max(1, int(round(w * f))), max(1, int(round(h * f))))
            except Exception as exc:
                report["notes"].append("scale failed %s: %s" % (im.name, exc))
        report["images"].append({"name": im.name, "src": [w, h], "out": list(im.size)})

    # ---- export -------------------------------------------------------------
    out = os.path.join(OUT_ROOT, truck["id"], "body.glb")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    want = dict(
        filepath=out, export_format="GLB", export_apply=True, export_yup=True,
        export_image_format="JPEG", export_image_quality=JPEG_QUALITY,
        export_materials="EXPORT", export_cameras=False, export_lights=False,
        export_animations=False, export_skins=False, export_morph=False,
        export_texcoords=True, export_normals=True, export_tangents=False,
        export_vertex_color="NONE", use_selection=False, export_extras=True,
        export_apply_modifiers=True,
    )
    props = bpy.ops.export_scene.gltf.get_rna_type().properties.keys()
    kwargs = {k: v for k, v in want.items() if k in props}
    bpy.ops.export_scene.gltf(**kwargs)

    glb = glb_report(out)
    report["glb"] = glb
    report["bytes"] = glb["bytes"]
    report["tris"] = glb["tris"]
    report["blend"] = [m["name"] for m in glb["materials"] if m["alphaMode"] != "OPAQUE"]
    report["over_budget"] = {"bytes": glb["bytes"] > MAX_BYTES, "tris": glb["tris"] > MAX_TRIS}

    meta = {
        "id": truck["id"],
        "name": truck["name"],
        "driver": truck["driver"],
        "body": "assets/models/trucks/%s/body.glb" % truck["id"],
        # the livery actually painted into the GLB (None when the pack ships none for this body)
        "skin": os.path.basename(skin_path) if skin_path else
                ([os.path.basename(p) for p in skin_paths] or None),
        # provenance, straight from the source tree: which mesh and which livery folder
        "bodySource": "%s/%s" % (truck["dir"], truck.get("dts") or truck.get("dae")),
        "skinSource": truck.get("skin") if truck.get("skin") else
                      ({m: r for m, r in (truck.get("skins") or {}).items()} or None),
        "skins": truck.get("skins") or None,
        "lengthM": round(max(glb["bbox"]["max"][0] - glb["bbox"]["min"][0],
                             glb["bbox"]["max"][2] - glb["bbox"]["min"][2]), 3),
        "tris": glb["tris"],
        "bytes": glb["bytes"],
    }
    if meta["skins"] is None:
        del meta["skins"]
    if truck.get("note"):
        meta["note"] = truck["note"]
    with open(os.path.join(OUT_ROOT, truck["id"], "meta.json"), "w", encoding="utf-8") as fh:
        json.dump({"catalog": meta, "report": report}, fh, indent=2)
    # Re-stamp the catalog in the same breath as the export: the catalog carries the content
    # hash of every body.glb (`body.glb?v=<sha1>`), which is what makes a re-exported body a
    # brand-new URL instead of a stale cache hit. Exporting without this step would leave the
    # old stamp pointing at new bytes, so it is not left to the caller to remember.
    build_catalog()
    print("MJTRUCK " + json.dumps({"catalog": meta, "tris": glb["tris"],
                                   "bytes": glb["bytes"], "bblend": report["blend"],
                                   "bbox": glb["bbox"], "images": glb["images"],
                                   "size_scaled": report["size_scaled"],
                                   "materials": report["materials"],
                                   "notes": report["notes"]}))
    return meta


def body_rev(path, n=10):
    """Short content hash of an exported body.glb — the cache-bust stamp in its URL.

    The GLBs live at a fixed path, so an installed PWA that cached `body.glb` from an older
    build would keep drawing the old truck: re-exporting changes the bytes but not the URL.
    Every catalog row therefore carries `body?v=<hash>` so a changed asset is a NEW URL.
    """
    h = hashlib.sha1()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:n]


def build_catalog():
    entries = []
    for truck in TRUCKS:
        mp = os.path.join(OUT_ROOT, truck["id"], "meta.json")
        if not os.path.isfile(mp):
            print("MISSING %s (no meta.json)" % truck["id"])
            continue
        cat = json.load(open(mp, encoding="utf-8"))["catalog"]
        glb = os.path.join(OUT_ROOT, truck["id"], "body.glb")
        if os.path.isfile(glb):
            rev = body_rev(glb)
            cat["bodyPath"] = cat["body"]
            cat["hash"] = rev
            cat["body"] = "%s?v=%s" % (cat["body"], rev)
            cat["bytes"] = os.path.getsize(glb)
        entries.append(cat)
    path = os.path.join(OUT_ROOT, "trucks.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(entries, fh, indent=2)
        fh.write("\n")
    print(json.dumps(entries, indent=2))
    return entries


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    if not argv:
        raise SystemExit("usage: blender -b -P tools/convert_trucks.py -- <id>|catalog")
    if argv[0] in ("catalog", "--catalog"):
        build_catalog()
    elif argv[0] == "ids":
        print("\n".join(t["id"] for t in TRUCKS))
    else:
        for tid in argv:
            convert(tid)
