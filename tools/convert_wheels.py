"""Convert the Beam-Monsters monster-truck wheel meshes (Collada .dae + .dds) to game-ready GLBs.

Outputs (public/assets/models/tires/):
  firestone.glb  66" Firestone Flotation tire  <- BM_Tires_FirestoneFlotation.dae  (Cut variant)
  beadlock.glb   10-lug AOP beadlock rim       <- BM_Wheel_AOPBeadlocked10Lug.dae (5 parts joined)
  hub.glb        Gen1 Rockwell planetary hub    <- BM_ChassisPack_RockwellHubs.dae (Gen1 variant)

Normalisation (identical for all three, so they assemble when placed at the same transform):
  * axle along +X, radial plane = Y/Z, radial centre on the axle at y=z=0
  * outer tire diameter  = TIRE_DIAMETER (1.6764 m = 66 in)
  * tire width           = TIRE_WIDTH    (1.09 m = 43 in) -- the source mesh is only 0.9897 m
    (38.96 in) wide, so the whole wheel family gets the same axial (X) stretch factor; the rim
    and hub keep their authored axial offsets relative to the tire.
  * X positions are preserved relative to the tire centre (converted to X=0): the BM parts all
    share the wheel-node origin, so the beadlock ring stays outboard of the tire sidewall.

Materials: BM's own PBR maps (_B.color / _N.normal / _R.data / _M.data / _A.data) are resolved by
material name, downscaled to <= 1024 px, and packed: base colour as JPEG, normal map as PNG and
roughness/metallic/AO as one ORM PNG (G = roughness, B = metallic). Everything is opaque.

Usage (headless Blender 4.5):
  blender -b -P tools/convert_wheels.py -- [--only tire,rim,hub] [--tex 1024] [--max-tris 30000]
                                            [--no-orm] [--keep-images]

Prints one `MJREPORT {...}` JSON line per asset (measured from the re-imported .glb), flushed
after each file so a crash later in the run cannot lose earlier results.
"""
import bpy
import sys
import os
import re
import json
import tempfile
import shutil

import numpy as np
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
WHEELS = os.path.join(REPO, "tools", "bm", "chassis", "vehicles", "BMChassisPack",
                      "Main", "Common", "Wheels")
OUTDIR = os.path.join(REPO, "public", "assets", "models", "tires")

# priority order: the material's own texture folder first, then the shared rim/hub/tire sets
TEXDIRS = [
    os.path.join(WHEELS, "Textures"),
    os.path.join(WHEELS, "TireTextures", "Firestone"),
    os.path.join(WHEELS, "PlanetaryTextures"),
    os.path.join(WHEELS, "TireTextures"),
]

# ---- wheel-family dimensions (metres) -------------------------------------
TIRE_DIAMETER = 1.6764          # 66 in, exact
TIRE_WIDTH = 1.09               # 43 in, target
RIM_OUTER_RADIUS = 0.34         # sanity gate only: the source rim is already 0.338 m

# ---- per-asset spec ------------------------------------------------------
ASSETS = [
    dict(
        key="tire",
        out="firestone.glb",
        dae="BM_Tires_FirestoneFlotation.dae",
        keep=["BM_Tire_FirestoneFlotationCut"],   # the 66" Cut variant; Uncut is untextured
        drop=["BM_Tire_FirestoneFlotationUncut"],
        join_as="BM_Tire_FirestoneFlotationCut",
        part_tris={},
        pbr=dict(metallic=0.0, roughness=0.75),   # rubber fallback when --no-orm
    ),
    dict(
        key="rim",
        out="beadlock.glb",
        dae="BM_Wheel_AOPBeadlocked10Lug.dae",
        keep=None,                                # all 5 rim parts
        drop=[],
        join_as="BM_Wheel_AOP10Lug_Rim",
        # the 10 lug bolts are 5 mm tall rivets carrying 29 448 of the 36 982 tris
        part_tris={"BM_Wheel_AOP10LugBeadlockBolts": 4000},
        pbr=dict(metallic=0.85, roughness=0.50),
    ),
    dict(
        key="hub",
        out="hub.glb",
        dae="BM_ChassisPack_RockwellHubs.dae",
        keep=["BM_Wheel_Planetary_Gen1Rockwell"],
        drop=["BM_Wheel_Planetary_Gen2Rockwell", "BM_Wheel_Planetary_Gen3Rockwell"],
        join_as="BM_Wheel_Planetary_Gen1Rockwell",
        part_tris={},
        pbr=dict(metallic=0.90, roughness=0.40),
    ),
]


# ---------------------------------------------------------------- CLI ----
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
only = None
tex_size = 1024
max_tris = 30000
use_orm = True
keep_images = False
for i, a in enumerate(argv):
    if a == "--only" and i + 1 < len(argv):
        only = set(s.strip() for s in argv[i + 1].split(",") if s.strip())
    elif a == "--tex" and i + 1 < len(argv):
        tex_size = int(argv[i + 1])
    elif a == "--max-tris" and i + 1 < len(argv):
        max_tris = int(argv[i + 1])
    elif a == "--no-orm":
        use_orm = False
    elif a == "--keep-images":
        keep_images = True

WORK = tempfile.mkdtemp(prefix="mj_wheels_")
print("WORKDIR " + WORK, flush=True)


def report(d):
    print("MJREPORT " + json.dumps(d), flush=True)


# ------------------------------------------------------------ textures ----
def dds_index():
    """[(fullpath, basename_lower)] for every .dds in the priority dirs."""
    out = []
    for d in TEXDIRS:
        if not os.path.isdir(d):
            continue
        for f in sorted(os.listdir(d)):
            if f.lower().endswith(".dds"):
                out.append((os.path.join(d, f), f.lower(), d))
    return out


DDS = dds_index()
ORM_CACHE = {}
SLOTS = [("_b.color", "base"), ("_n.normal", "normal"), ("_r.data", "rough"),
         ("_m.data", "metal"), ("_a.data", "ao"), ("_o.data", "occ")]


def slot_of(low):
    for tok, slot in SLOTS:
        if tok in low:
            return slot
    return None


def name_candidates(matname):
    """Material -> candidate texture basenames, most specific first."""
    toks = [t for t in re.split(r"[^A-Za-z0-9]+", matname) if t]
    cands = []
    # BM_AOPBeadlockedRim10L_Barrel -> BM_AOPBeadlockedRim10L
    for n in range(len(toks) - 1, 0, -1):
        cands.append("_".join(toks[:n]))
    # single long tokens (HilsAddons_Gen1RockwellSpindle12Lug_* vs BM_Gen1RockwellSpindle12Lug)
    cands += [t for t in toks if len(t) >= 8]
    seen, out = set(), []
    for c in sorted(cands, key=len, reverse=True):
        lc = c.lower()
        if len(lc) < 6:          # "bm" would match every BM_*.dds in the pack
            continue
        if lc not in seen:
            seen.add(lc)
            out.append(lc)
    return out


def resolve_maps(matname):
    """{'base': path, 'normal': path, ...} for a material name, or {} when nothing matches."""
    for cand in name_candidates(matname):
        best = {}
        best_dir = None
        for path, base, d in DDS:
            if cand not in base:
                continue
            slot = slot_of(base)
            if not slot:
                continue
            if best_dir is None or d == best_dir:
                best_dir = d
                best.setdefault(slot, path)
        if best.get("base") or best.get("normal"):
            return best
    return {}


def load_scaled(path, size, non_color):
    """Load an image, cap its longest side at `size`, return (numpy HxWx4 raw, filepath)."""
    img = bpy.data.images.load(path, check_existing=False)
    img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
    w, h = img.size
    m = max(w, h)
    if m > size:
        f = size / float(m)
        img.scale(max(1, int(round(w * f))), max(1, int(round(h * f))))
        w, h = img.size
    buf = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(buf)
    return buf.reshape(h, w, 4), (w, h)


def save_image(arr, w, h, path, fmt, non_color):
    img = bpy.data.images.new(os.path.basename(path), w, h, alpha=False, float_buffer=False)
    img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
    img.pixels.foreach_set(np.ascontiguousarray(arr, dtype=np.float32).ravel())
    img.filepath_raw = path
    img.file_format = fmt
    img.save()
    bpy.data.images.remove(img)
    return path


def export_tex(src, size, tag, non_color, fmt):
    """DDS -> JPEG/PNG at <= size, written into WORK. Returns the new file path."""
    arr, (w, h) = load_scaled(src, size, non_color)
    ext = ".jpg" if fmt == "JPEG" else ".png"
    out = os.path.join(WORK, re.sub(r"[^A-Za-z0-9]+", "_", tag) + ext)
    return save_image(arr, w, h, out, fmt, non_color), (w, h)


def build_orm(maps, size, tag):
    """Pack roughness/metallic/AO into one RGB PNG (G=roughness, B=metallic, R=AO).

    Cached by source map set: several BM materials share one texture set, and without the
    cache every material would ship its own byte-identical 1024 px ORM copy.
    """
    key = tuple(sorted((k, os.path.basename(maps[k])) for k in ("ao", "rough", "metal") if k in maps))
    if key in ORM_CACHE:
        return ORM_CACHE[key]
    layers = {}
    for slot in ("ao", "rough", "metal"):
        if slot in maps:
            layers[slot], (w, h) = load_scaled(maps[slot], size, True)
    if not layers:
        return None, None
    any_layer = next(iter(layers.values()))
    h, w = any_layer.shape[:2]
    orm = np.ones((h, w, 4), dtype=np.float32)
    for slot, ch in (("ao", 0), ("rough", 1), ("metal", 2)):
        if slot in layers:
            orm[:, :, ch] = layers[slot][:, :, 0]
    out = os.path.join(WORK, re.sub(r"[^A-Za-z0-9]+", "_", tag) + "_orm.jpg")
    ORM_CACHE[key] = (save_image(orm, w, h, out, "JPEG", True), (w, h))
    return ORM_CACHE[key]


def tex_node(nodes, path, non_color):
    node = nodes.new("ShaderNodeTexImage")
    img = bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
    node.image = img
    node.interpolation = "Linear"
    return node


def build_material(mat, spec, wired):
    mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        bsdf = nodes.new("ShaderNodeBsdfPrincipled")
        outp = next((n for n in nodes if n.type == "OUTPUT_MATERIAL"), None) \
            or nodes.new("ShaderNodeOutputMaterial")
        links.new(bsdf.outputs[0], outp.inputs[0])
    for n in list(nodes):
        if n.type in ("TEX_IMAGE", "NORMAL_MAP", "SEPARATE_COLOR", "RGB"):
            nodes.remove(n)

    maps = resolve_maps(mat.name)
    info = {"mat": mat.name, "maps": {}}
    bsdf.inputs["Metallic"].default_value = spec["pbr"]["metallic"]
    bsdf.inputs["Roughness"].default_value = spec["pbr"]["roughness"]
    if "Base Color" in bsdf.inputs:
        bsdf.inputs["Base Color"].default_value = (1, 1, 1, 1)
    if "Alpha" in bsdf.inputs:
        bsdf.inputs["Alpha"].default_value = 1.0
    # keep the exported material inside core glTF: the Collada import leaves IOR at 1.45,
    # which makes the exporter emit KHR_materials_ior / KHR_materials_specular for no gain
    for sock, val in (("IOR", 1.5), ("Specular IOR Level", 0.5)):
        if sock in bsdf.inputs:
            bsdf.inputs[sock].default_value = val

    if "base" in maps:
        p, dim = export_tex(maps["base"], tex_size, os.path.basename(maps["base"]) + "_base", False, "JPEG")
        n = tex_node(nodes, p, False)
        links.new(n.outputs["Color"], bsdf.inputs["Base Color"])
        info["maps"]["base"] = {"src": os.path.basename(maps["base"]), "px": list(dim)}
    if "normal" in maps:
        p, dim = export_tex(maps["normal"], tex_size, os.path.basename(maps["normal"]) + "_nrm", True, "PNG")
        n = tex_node(nodes, p, True)
        nm = nodes.new("ShaderNodeNormalMap")
        nm.inputs["Strength"].default_value = 1.0
        links.new(n.outputs["Color"], nm.inputs["Color"])
        links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
        info["maps"]["normal"] = {"src": os.path.basename(maps["normal"]), "px": list(dim)}

    if use_orm and ("rough" in maps or "metal" in maps):
        p, dim = build_orm(maps, tex_size, os.path.basename(maps.get("rough") or maps.get("metal")))
        if p:
            n = tex_node(nodes, p, True)
            sep = nodes.new("ShaderNodeSeparateColor")
            links.new(n.outputs["Color"], sep.inputs["Color"])
            links.new(sep.outputs[1], bsdf.inputs["Roughness"])
            links.new(sep.outputs[2], bsdf.inputs["Metallic"])
            info["maps"]["orm"] = {"px": list(dim),
                                   "src": {k: os.path.basename(maps[k]) for k in ("ao", "rough", "metal") if k in maps}}
    if not info["maps"]:
        # untextured material: give it something neutral instead of pure white
        bsdf.inputs["Base Color"].default_value = (0.32, 0.32, 0.34, 1)
        info["maps"] = {"NONE": "no texture found"}
    try:
        mat.blend_method = "OPAQUE"
    except Exception:
        pass
    mat.use_backface_culling = False
    wired.append(info)
    return info


# ------------------------------------------------------------ geometry ----
def scene_meshes():
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def tri_count(o):
    return sum(len(p.vertices) - 2 for p in o.data.polygons)


def bbox_of(objs):
    mn = [1e9] * 3
    mx = [-1e9] * 3
    for o in objs:
        for v in o.data.vertices:
            w = o.matrix_world @ v.co
            for i in range(3):
                mn[i] = min(mn[i], w[i])
                mx[i] = max(mx[i], w[i])
    return mn, mx


def import_dae(name):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.collada_import(filepath=os.path.join(WHEELS, name))
    bpy.context.view_layer.update()


def axle_axis(mn, mx):
    """The two near-equal extents span the radial plane; the odd one out is the axle."""
    size = [mx[i] - mn[i] for i in range(3)]
    best, best_err = 0, 1e9
    for cand in range(3):
        other = [i for i in range(3) if i != cand]
        err = abs(size[other[0]] - size[other[1]])
        if err < best_err:
            best, best_err = cand, err
    return best, size, best_err


def decimate_to(o, target):
    cur = tri_count(o)
    if cur <= target or not o.data.polygons:
        return cur
    bpy.ops.object.select_all(action="DESELECT")
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    md = o.modifiers.new("dec", "DECIMATE")
    md.ratio = max(0.02, target / float(cur))
    bpy.ops.object.modifier_apply(modifier=md.name)
    return tri_count(o)


def join_objects(objs, name):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    o = bpy.context.view_layer.objects.active
    o.name = name
    o.data.name = name
    return o


def measure_family():
    """Measure the BM tire: radial diameter, width and the axial centre to normalise onto X=0."""
    import_dae(ASSETS[0]["dae"])
    keep = [o for o in scene_meshes() if o.name in ASSETS[0]["keep"]]
    mn, mx = bbox_of(keep)
    axle, size, err = axle_axis(mn, mx)
    diam = max(size[i] for i in range(3) if i != axle)
    width = size[axle]
    return dict(axle=axle, diameter=diam, width=width, center=[(mn[i] + mx[i]) / 2 for i in range(3)],
                axis_err=err)


# ----------------------------------------------------------------- main ----
fam = measure_family()
axle = fam["axle"]
if axle != 0:
    report({"error": "source tire axle is not X", "axle_axis": "XYZ"[axle]})
    raise SystemExit(1)

RADIAL_SCALE = TIRE_DIAMETER / fam["diameter"]     # 1.0 for the BM mesh (already 1.6764 m)
AXIAL_SCALE = TIRE_WIDTH / fam["width"]            # 1.1013 for the BM mesh (0.9897 -> 1.09 m)
SHIFT = [-fam["center"][0], 0.0, 0.0]              # BM-space shift that puts the tire centre on X=0
print("FAMILY " + json.dumps({"tire_diameter_src": round(fam["diameter"], 5),
                              "tire_width_src": round(fam["width"], 5),
                              "tire_center_src": [round(v, 5) for v in fam["center"]],
                              "radial_scale": round(RADIAL_SCALE, 6),
                              "axial_scale": round(AXIAL_SCALE, 6),
                              "axial_shift": round(SHIFT[0], 5)}), flush=True)

os.makedirs(OUTDIR, exist_ok=True)
results = []
for spec in ASSETS:
    if only and spec["key"] not in only:
        continue
    import_dae(spec["dae"])
    allm = scene_meshes()
    if spec["keep"] is not None:
        objs = [o for o in allm if o.name in spec["keep"]]
    else:
        objs = [o for o in allm if o.name not in spec["drop"]]
    if not objs:
        report({"error": "no mesh matched", "asset": spec["key"], "found": [o.name for o in allm]})
        continue
    for o in list(bpy.context.scene.objects):
        if o not in objs:
            bpy.data.objects.remove(o, do_unlink=True)
    bpy.context.view_layer.update()

    parts_in = {o.name: tri_count(o) for o in objs}

    # --- materials: only those the kept parts actually use ---
    wired = []
    used = []
    for o in objs:
        for m in o.data.materials:
            if m is not None and m not in used:
                used.append(m)
    for mat in used:
        build_material(mat, spec, wired)

    # --- decimate the parts that blow the budget ---
    for name, budget in spec["part_tris"].items():
        for o in objs:
            if o.name == name:
                decimate_to(o, budget)

    obj = objs[0] if len(objs) == 1 else join_objects(objs, spec["join_as"])
    if len(objs) == 1:
        obj.name = spec["join_as"]
        obj.data.name = spec["join_as"]
    tris = tri_count(obj)
    if tris > max_tris:
        tris = decimate_to(obj, max_tris)

    # --- normalise: radial centre -> axle, shift onto the wheel-node origin, scale ---
    obj.data.transform(obj.matrix_world)
    obj.matrix_world = Matrix.Identity(4)
    mn, mx = bbox_of([obj])
    ax, size, err = axle_axis(mn, mx)
    if ax != 0:
        # rotate so the axle becomes X (no-op for the BM meshes, kept for safety)
        if ax == 1:
            rot = Matrix.Rotation(-1.5707963267948966, 4, "Z")
        else:
            rot = Matrix.Rotation(1.5707963267948966, 4, "Y")
        obj.data.transform(rot)
    mn, mx = bbox_of([obj])
    cy = (mn[1] + mx[1]) / 2.0
    cz = (mn[2] + mx[2]) / 2.0
    mat4 = (Matrix.Diagonal((AXIAL_SCALE, RADIAL_SCALE, RADIAL_SCALE, 1.0))
            @ Matrix.Translation((0.0, -cy, -cz))    # radial centre onto the axle
            @ Matrix.Translation(SHIFT))             # BM wheel-node origin onto X=0
    obj.data.transform(mat4)
    obj.data.update()
    obj.matrix_world = Matrix.Identity(4)
    bpy.context.view_layer.update()

    mn, mx = bbox_of([obj])
    size = [mx[i] - mn[i] for i in range(3)]
    if abs(size[1] - size[2]) > 0.004:
        report({"error": "axle is not along X after normalisation", "asset": spec["key"],
                "size": [round(v, 4) for v in size]})

    out_path = os.path.join(OUTDIR, spec["out"])
    bpy.ops.export_scene.gltf(
        filepath=out_path, export_format="GLB", export_apply=True, export_yup=True,
        export_image_format="AUTO", export_materials="EXPORT",
        export_cameras=False, export_lights=False, use_selection=False,
    )
    nbytes = os.path.getsize(out_path)
    results.append({"asset": spec["key"], "file": spec["out"], "path": out_path, "bytes": nbytes,
                    "tris": tris, "parts_in": parts_in,
                    "pre_bbox": {"min": [round(v, 4) for v in mn], "max": [round(v, 4) for v in mx]},
                    "materials": wired})
    print("EXPORTED " + json.dumps({"file": spec["out"], "tris": tris, "bytes": nbytes,
                                    "parts_in": parts_in}), flush=True)

# ------------------------------------------------- verify (re-import) ----
for r in results:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=r["path"])
    bpy.context.view_layer.update()
    objs = scene_meshes()
    mn, mx = bbox_of(objs)
    size = [mx[i] - mn[i] for i in range(3)]
    tris = sum(tri_count(o) for o in objs)
    imgs = []
    for im in bpy.data.images:
        if im.size[0]:
            imgs.append({"name": im.name, "px": [im.size[0], im.size[1]],
                         "cs": im.colorspace_settings.name})
    mats = []
    for m in bpy.data.materials:
        b = next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None) if m.use_nodes else None
        mats.append({"name": m.name,
                     "blend": getattr(m, "blend_method", "?"),
                     "base_tex": bool(b and b.inputs["Base Color"].is_linked),
                     "normal_tex": bool(b and b.inputs["Normal"].is_linked),
                     "rough_tex": bool(b and b.inputs["Roughness"].is_linked),
                     "metal_tex": bool(b and b.inputs["Metallic"].is_linked),
                     "alpha": (round(b.inputs["Alpha"].default_value, 3) if b and "Alpha" in b.inputs else None)})
    ax, sz, err = axle_axis(mn, mx)
    radial = [size[1], size[2]]
    rep = {
        "file": r["file"], "bytes": r["bytes"], "tris": tris, "meshes": len(objs),
        "bbox": {"x": [round(mn[0], 4), round(mx[0], 4)],
                 "y": [round(mn[1], 4), round(mx[1], 4)],
                 "z": [round(mn[2], 4), round(mx[2], 4)]},
        "size": {"x": round(size[0], 4), "y": round(size[1], 4), "z": round(size[2], 4)},
        "axle": "XYZ"[ax],
        "axle_is_X": ax == 0,
        "radial_span": round(max(radial), 4),
        "radial_radius": round(max(radial) / 2.0, 4),
        "axial_span": round(size[0], 4),
        "images": imgs,
        "materials": mats,
        "parts_in": r["parts_in"],
    }
    report(rep)

if not keep_images:
    shutil.rmtree(WORK, ignore_errors=True)
else:
    print("kept images in " + WORK, flush=True)
