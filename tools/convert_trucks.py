"""Convert Beam-Monsters monster-truck bodies + livery skins into game-ready GLBs.

Source: tools/bm/chassis/vehicles/BMChassisPack/Main/Common/Bodies/<Body>/<Body>.dae
        (Collada, Z-up, metres) plus the pack's .dds PBR maps.

What it does per truck:
  * imports the .dae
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
import json
import os
import re
import struct
import sys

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

TARGET_LEN = 5.18          # metres, longest horizontal axis
TEX_SIZE = 1024            # max image edge after downscale
MAX_TRIS = 60000
MAX_BYTES = 6 * 1000 * 1000
JPEG_QUALITY = 88

# ---------------------------------------------------------------------------
# Truck table.  "skin" paths are relative to BODIES so a livery that ships in a
# different body folder can still be used.
# ---------------------------------------------------------------------------
TRUCKS = [
    {
        "id": "sonuvadigger",
        "name": "Son-uva Digger",
        "driver": "Ryan Anderson",
        "dir": "1951FordPanelVan",
        "dae": "BM_Body_1951FordPanelVan.dae",
        "mainMat": "BM_Body_1951FordPanelVan",
        "skin": "1948WillysPanelVan/BM_Skin_SonUvaDigger2024_b.color.dds",
    },
    {
        "id": "gravedigger",
        "name": "Grave Digger",
        "driver": "Dennis Anderson",
        "dir": "1951FordPanelVan",
        "dae": "BM_Body_1951FordPanelVan.dae",
        "mainMat": "BM_Body_1951FordPanelVan",
        "skin": "1951FordPanelVan/BM_skin_GraveDiggerTheLegend2011_b.color.dds",
    },
    {
        "id": "megalodon",
        "name": "Megalodon",
        "driver": "Alex Blackwell",
        "dir": "2017CustomShark",
        "dae": "BM_Body_2017CustomShark.dae",
        "mainMat": "BM_Body_2017CustomShark",
        "skin": "2017CustomShark/BM_Skin_2017CustomShark_Megalodon.color.dds",
    },
    {
        "id": "dragon",
        "name": "Dragon",
        "driver": "Coty Saucier",
        "dir": "2018CustomDragon",
        "dae": "BM_Body_2018CustomDragon.dae",
        "mainMat": "BM_Body_2018CustomDragon",
        "skin": "2018CustomDragon/BM_Skin_2018CustomDragon_Dragon.color.dds",
    },
    {
        "id": "zombie",
        "name": "Zombie",
        "driver": "Bari Musawwir",
        "dir": "2008CustomZombie",
        "dae": "2008CustomZombie.dae",
        "mainMat": "BM_Body_2008CustomZombie",
        "skin": "2008CustomZombie/BM_Skin_Zombie_b.color.dds",
    },
    {
        "id": "fordf150",
        "name": "Ford F-150",
        "driver": "Blue Thunder",
        "dir": "2008FordF150",
        "dae": "BM_Body_2008FordF150.dae",
        "mainMat": "BM_Body_2008FordF150",
        "skin": None,                       # no liveries shipped with this body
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
        if skin_path and base == truck["mainMat"]:
            colour = skin_path                       # livery overrides the body colour map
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
    dae = os.path.join(bodydir, truck["dae"])
    if not os.path.isfile(dae):
        raise SystemExit("missing dae " + dae)
    skin_path = None
    if truck.get("skin"):
        skin_path = os.path.join(BODIES, truck["skin"])
        if not os.path.isfile(skin_path):
            raise SystemExit("missing skin " + skin_path)

    report = {"id": truck["id"], "materials": [], "notes": []}
    bpy.ops.wm.read_factory_settings(use_empty=True)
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
        export_vertex_color="NONE", use_selection=False, export_extras=False,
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
        "skin": os.path.basename(skin_path) if skin_path else os.path.basename(truck["dae"]),
        "lengthM": round(max(glb["bbox"]["max"][0] - glb["bbox"]["min"][0],
                             glb["bbox"]["max"][2] - glb["bbox"]["min"][2]), 3),
        "tris": glb["tris"],
        "bytes": glb["bytes"],
    }
    with open(os.path.join(OUT_ROOT, truck["id"], "meta.json"), "w", encoding="utf-8") as fh:
        json.dump({"catalog": meta, "report": report}, fh, indent=2)
    print("MJTRUCK " + json.dumps({"catalog": meta, "tris": glb["tris"],
                                   "bytes": glb["bytes"], "bblend": report["blend"],
                                   "bbox": glb["bbox"], "images": glb["images"],
                                   "size_scaled": report["size_scaled"],
                                   "materials": report["materials"],
                                   "notes": report["notes"]}))
    return meta


def build_catalog():
    entries = []
    for truck in TRUCKS:
        mp = os.path.join(OUT_ROOT, truck["id"], "meta.json")
        if not os.path.isfile(mp):
            print("MISSING %s (no meta.json)" % truck["id"])
            continue
        entries.append(json.load(open(mp, encoding="utf-8"))["catalog"])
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
