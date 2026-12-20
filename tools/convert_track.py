#!/usr/bin/env python3
"""convert_track.py - Allegiant Stadium 2026 track pack -> web GLBs + texture pack.

Sources (read-only, never modified):
  tools/bm/allegiant/levels/Allegiant2026Freestyle/art/assets/MJTrackPropPack/{MiniFlip,Pipe,TrenchBoxA}/*.dae
  tools/bm/allegiant/levels/Allegiant2026Freestyle/art/shapes/clumps/{DirtClumps,GravelClumps}.dae
  tools/bm/allegiant/levels/Allegiant2026Freestyle/art/terrains/Dirt/*            (terrain maps)
  C:/Users/Leon/Downloads/Allegiant2026Fall.zip -> levels/Allegiant2026Racing/art/... (prop textures; the
      extracted Freestyle folder only carries the .dae + main.materials.json, the maps live in the Racing twin)

Outputs:
  public/assets/models/track/{miniflip,pipe,trenchbox,dirtclumps,gravelclumps}.glb   (Y-up, base at y=0,
      footprint centred, opaque materials, <=512px textures, <=15k tris / <=3k tris for clumps, <=2 MB)
  public/assets/models/track/track.json                                              ({models:[...],textures:[...]})
  public/assets/tex/track/*.jpg|png                                                  (terrain maps + MJ logo)

Usage:
  python tools/convert_track.py                      # full pipeline; spawns Blender for the mesh half
  blender -b -P tools/convert_track.py -- --blender  # mesh half only (textures must already be prepped)

BeamNG notes baked in here:
  * every .dae ships a `Colmesh-*` collision hull (and the clump sets an extra `Untitled` bounding box with
    `ColorEffectR*` helper materials) - only the named visual object is converted.
  * `terrains/Dirt/BaseDirt_N.normal.png` is a 2-channel map (X,Y in R,G; B ~ 0.04 is unused). Z is rebuilt
    from the normalised XY. Verified against `BaseDirt_H.data.png`: the gradient correlation (+0.80 in X,
    -0.80 in Y) is only self-consistent as OpenGL/+Y-up, which is what three.js expects, so no flip.
  * clump materials tint the shared `BM_Paint_Base_D` map with `baseColorFactor`; the tint is baked into the
    texture in linear space (glTF would otherwise need a baseColorFactor per material).
"""
import os
import sys
import json
import subprocess
import zipfile

try:
    import bpy  # noqa: F401  (present only inside Blender)
    IN_BLENDER = True
except ImportError:
    IN_BLENDER = False

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
ART_REL = "tools/bm/allegiant/levels/Allegiant2026Freestyle/art"
ART = os.path.join(REPO, *ART_REL.split("/"))
ZIP_PATH = os.environ.get("MJ_ZIP", "C:/Users/Leon/Downloads/Allegiant2026Fall.zip")
ZIP_ROOT = "levels/Allegiant2026Racing/art/"
def _cache_root():
    """Scratch dir for staged/stretched sources (never inside the repo)."""
    cands = [os.environ.get("HERMES_SCRATCH"),
             os.path.join(os.environ.get("LOCALAPPDATA", ""), "hermes", "cache", "scratch"),
             os.environ.get("TMPDIR"),
             os.path.join(os.path.expanduser("~"), ".cache")]
    for c in cands:
        if c and os.path.isdir(c):
            return os.path.join(c, "tracksrc")
    return os.path.join(os.path.expanduser("~"), ".cache", "tracksrc")


CACHE = _cache_root()
SRC_DIR = os.path.join(CACHE, "src")          # staged zip textures
TEX_DIR = os.path.join(CACHE, "tex")          # downscaled maps consumed by Blender
OUT_MODELS = os.path.join(REPO, "public", "assets", "models", "track")
OUT_TEX = os.path.join(REPO, "public", "assets", "tex", "track")
BLENDER = os.environ.get("BLENDER", "C:/Program Files/Blender Foundation/Blender 4.5/blender.exe")

# --------------------------------------------------------------------------- sources

# textures that only exist inside the zip (BeamNG stores them under the Racing level twin)
ZIP_FILES = {
    "8Pack25_Red_B.color.jpg": ZIP_ROOT + "assets/MJTrackPropPack/MiniFlip/8Pack25_Red_B.color.jpg",
    "8Pack25_Tire_B.color.png": ZIP_ROOT + "assets/MJTrackPropPack/MiniFlip/8Pack25_Tire_B.color.png",
    "PaintedPipe.png": ZIP_ROOT + "assets/MJTrackPropPack/Pipe/PaintedPipe.png",
    "TrenchBox25Red_BaseColor.jpg": ZIP_ROOT + "assets/MJTrackPropPack/TrenchBoxA/TrenchBox25Red_BaseColor.jpg",
    "BM_Paint_Base_D.jpg": ZIP_ROOT + "decals/BM_Paint_Base/BM_Paint_Base_D.jpg",
    "BM_MonsterJamLogo_B.color.dds": ZIP_ROOT + "decals/BM_Paint_Decals/BM_MonsterJamLogo_B.color.dds",
    "BaseDirt_MonsterJam_B_Brown.jpg": ZIP_ROOT + "terrains/DirtColors/BaseDirt_MonsterJam_B_Brown.jpg",
    "BaseDirt_MonsterJam_B_Black.jpg": ZIP_ROOT + "terrains/DirtColors/BaseDirt_MonsterJam_B_Black.jpg",
}


def src(name):
    """Resolve a source texture: sibling of the .dae (BASEDIRT_DIR) or staged from the zip."""
    local = os.path.join(SRC_DIR, name)
    if os.path.exists(local):
        return local
    raise FileNotFoundError(name)


def stage_sources(verbose=True):
    os.makedirs(SRC_DIR, exist_ok=True)
    os.makedirs(TEX_DIR, exist_ok=True)
    need = [n for n in ZIP_FILES if not os.path.exists(os.path.join(SRC_DIR, n))]
    if not need:
        return
    if not os.path.exists(ZIP_PATH):
        raise SystemExit("convert_track: zip not found: %s (set MJ_ZIP)" % ZIP_PATH)
    with zipfile.ZipFile(ZIP_PATH) as z:
        for n in need:
            try:
                data = z.read(ZIP_FILES[n])
            except KeyError:
                raise SystemExit("convert_track: zip member missing: %s" % ZIP_FILES[n])
            with open(os.path.join(SRC_DIR, n), "wb") as fh:
                fh.write(data)
            if verbose:
                print("  staged %-34s %8.1f kB" % (n, len(data) / 1024.0))


DIRT = os.path.join(ART, "terrains", "Dirt")

# --------------------------------------------------------------------------- prep table

# name: (source path, max px, kind, extra)
#   kind: color (RGB JPEG) | gray (L JPEG) | normal2ch (Z rebuilt) | rgba (PNG kept with alpha)
PREP = {
    "miniflip_red":  (lambda: src("8Pack25_Red_B.color.jpg"), 512, "color", {}),
    "miniflip_tire": (lambda: src("8Pack25_Tire_B.color.png"), 512, "color", {}),
    "pipe_metal":    (lambda: src("PaintedPipe.png"), 512, "color", {}),
    "trench_red":    (lambda: src("TrenchBox25Red_BaseColor.jpg"), 512, "color", {}),
    "dirt_color":    (lambda: os.path.join(DIRT, "BaseDirt_B.color.jpg"), 512, "color", {}),
    "dirt_normal":   (lambda: os.path.join(DIRT, "BaseDirt_N.normal.png"), 512, "normal2ch", {}),
    "dirt_rough":    (lambda: os.path.join(DIRT, "BaseDirt_R.data.png"), 512, "gray", {}),
    # clump baseColorFactor from shapes/clumps/main.materials.json, multiplied into the shared map
    "clump_dirt":    (lambda: src("BM_Paint_Base_D.jpg"), 512, "color",
                      {"tint": (0.34132, 0.30718, 0.25921)}),
    "clump_gravel":  (lambda: src("BM_Paint_Base_D.jpg"), 512, "color",
                      {"tint": (0.69644, 0.67848, 0.65655)}),
}

# textures copied to public/assets/tex/track/ (terrain maps + Monster Jam logo decal)
PUBLIC_TEX = [
    ("basedirt_diff_1k.jpg",  lambda: os.path.join(DIRT, "BaseDirt_B.color.jpg"), 1024, "color", {}),
    ("basedirt_nor_1k.jpg",   lambda: os.path.join(DIRT, "BaseDirt_N.normal.png"), 1024, "normal2ch", {}),
    ("basedirt_rough_1k.jpg", lambda: os.path.join(DIRT, "BaseDirt_R.data.png"), 1024, "gray", {}),
    ("basedirt_ao_1k.jpg",    lambda: os.path.join(DIRT, "BaseDirt_AO.data.png"), 1024, "gray", {}),
    ("mj_logo_512.png",       lambda: src("BM_MonsterJamLogo_B.color.dds"), 512, "rgba", {}),
    ("mj_dirt_brown_1k.jpg",  lambda: src("BaseDirt_MonsterJam_B_Brown.jpg"), 1024, "color", {}),
    ("mj_dirt_black_1k.jpg",  lambda: src("BaseDirt_MonsterJam_B_Black.jpg"), 1024, "color", {}),
]

# --------------------------------------------------------------------------- asset table

ASSETS = [
    {"id": "miniflip", "file": "miniflip.glb",
     "dae": os.path.join(ART, "assets/MJTrackPropPack/MiniFlip/MiniFlip.dae"),
     "object": "MiniFlip", "max_tris": 15000, "max_bytes": 2 * 1024 * 1024},
    {"id": "pipe", "file": "pipe.glb",
     "dae": os.path.join(ART, "assets/MJTrackPropPack/Pipe/MJPipe.dae"),
     "object": "Pipe", "max_tris": 15000, "max_bytes": 2 * 1024 * 1024},
    {"id": "trenchbox", "file": "trenchbox.glb",
     "dae": os.path.join(ART, "assets/MJTrackPropPack/TrenchBoxA/TrenchBoxA.dae"),
     "object": "STL25FallTrackProps", "max_tris": 15000, "max_bytes": 2 * 1024 * 1024},
    {"id": "dirtclumps", "file": "dirtclumps.glb",
     "dae": os.path.join(ART, "shapes/clumps/DirtClumps.dae"),
     "object": "DirtClumps", "max_tris": 3000, "max_bytes": 2 * 1024 * 1024},
    {"id": "gravelclumps", "file": "gravelclumps.glb",
     "dae": os.path.join(ART, "shapes/clumps/GravelClumps.dae"),
     "object": "GravelClumps", "max_tris": 3000, "max_bytes": 2 * 1024 * 1024},
]

# DAE material name -> our material recipe (tex keys from PREP)
MATERIALS = {
    "8Pack_Ramps_Red": {"base": "miniflip_red", "rough": 0.72, "metal": 0.0},
    "8Pack_Tires":     {"base": "miniflip_tire", "rough": 0.88, "metal": 0.0},
    "MJMetalPipe":     {"base": "pipe_metal", "rough": 0.42, "metal": 0.55},
    "Trench_Box_A":    {"base": "trench_red", "rough": 0.62, "metal": 0.12},
    "Dirt_Topper":     {"base": "dirt_color", "normal": "dirt_normal", "rough_map": "dirt_rough",
                        "rough": 0.92, "metal": 0.0},
    "DirtClumps":      {"base": "clump_dirt", "rough": 0.90, "metal": 0.0},
    "GravelClumps":    {"base": "clump_gravel", "rough": 0.86, "metal": 0.0},
}

# --------------------------------------------------------------------------- texture half


def _srgb_to_linear(a):
    import numpy as np
    return np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4)


def _linear_to_srgb(a):
    import numpy as np
    a = np.clip(a, 0.0, 1.0)
    return np.where(a <= 0.0031308, a * 12.92, 1.055 * (a ** (1 / 2.4)) - 0.055)


def _save_jpeg(im, dst, quality, subsampling):
    """JPEG save with a fallback: Pillow's `optimize` encoder can blow the buffer on 1k+ maps."""
    try:
        im.save(dst, "JPEG", quality=quality, optimize=True, subsampling=subsampling)
    except OSError:
        im.save(dst, "JPEG", quality=quality, subsampling=subsampling)


def write_tex(dst, source, px, kind, extra):
    """Downscale/convert one source map and write it as a web-friendly file."""
    import numpy as np
    from PIL import Image
    im = Image.open(source)
    if kind == "rgba":
        im = im.convert("RGBA")
        im.thumbnail((px, px), Image.LANCZOS)
        im.save(dst, "PNG", optimize=True)
        return im.size
    if kind == "gray":
        im = im.convert("L")
        im.thumbnail((px, px), Image.LANCZOS)
        _save_jpeg(im, dst, 88, 1)
        return im.size
    im = im.convert("RGB")
    im.thumbnail((px, px), Image.LANCZOS)
    a = np.asarray(im).astype(np.float32) / 255.0
    if kind == "normal2ch":
        # B is unused in the BeamNG maps: rebuild Z from the normalised XY (OpenGL/+Y-up as authored)
        x = a[..., 0] * 2.0 - 1.0
        y = a[..., 1] * 2.0 - 1.0
        z = np.sqrt(np.clip(1.0 - x * x - y * y, 0.0, 1.0))
        out = np.stack([x * 0.5 + 0.5, y * 0.5 + 0.5, z * 0.5 + 0.5], axis=-1)
        _save_jpeg(Image.fromarray((out * 255.0).round().astype(np.uint8)), dst, 92, 0)
        return im.size
    tint = extra.get("tint")
    if tint:
        lin = _srgb_to_linear(a) * np.array(tint, dtype=np.float32)
        a = _linear_to_srgb(lin)
    _save_jpeg(Image.fromarray((a * 255.0).round().astype(np.uint8)), dst, 88, 1)
    return im.size


def texture_half():
    """Stage sources, prep the GLB maps, copy the public terrain/logo maps, return their records."""
    stage_sources()
    print("[1/4] prepping GLB textures -> %s" % TEX_DIR)
    for key, (getsrc, px, kind, extra) in PREP.items():
        dst = os.path.join(TEX_DIR, key + (".png" if kind == "rgba" else ".jpg"))
        size = write_tex(dst, getsrc(), px, kind, extra)
        print("      %-14s <- %-32s %sx%s  %7.1f kB" % (
            os.path.basename(dst), os.path.basename(getsrc()), size[0], size[1],
            os.path.getsize(dst) / 1024.0))

    print("[2/4] copying public terrain/decals textures -> %s" % OUT_TEX)
    os.makedirs(OUT_TEX, exist_ok=True)
    records = []
    for name, getsrc, px, kind, extra in PUBLIC_TEX:
        dst = os.path.join(OUT_TEX, name)
        size = write_tex(dst, getsrc(), px, kind, extra)
        records.append({
            "file": "assets/tex/track/" + name,
            "source": os.path.basename(getsrc()),
            "px": [size[0], size[1]],
            "bytes": os.path.getsize(dst),
            "role": {"color": "basecolor", "normal2ch": "normal (OpenGL/+Y-up, Z rebuilt)",
                     "gray": "data (roughness/ao)", "rgba": "decal (alpha)"}[kind],
        })
        print("      %-24s %sx%s  %7.1f kB" % (name, size[0], size[1], os.path.getsize(dst) / 1024.0))
    with open(os.path.join(CACHE, "public_tex.json"), "w") as fh:
        json.dump(records, fh, indent=1)
    return records


# --------------------------------------------------------------------------- blender half


def _gltf_export(out, **kw):
    props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
    kw = {k: v for k, v in kw.items() if k in props}
    bpy.ops.export_scene.gltf(filepath=out, **kw)


def _rebuild_materials(obj, material_mats):
    """Replace every slot's node tree with our texture recipe. Returns the wired recipe names."""
    wired = []
    me = obj.data
    for i, slot in enumerate(obj.material_slots):
        mat = slot.material
        if mat is None:
            continue
        mat.use_nodes = True
        nt = mat.node_tree
        for n in list(nt.nodes):
            nt.nodes.remove(n)
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        nt.links.new(bsdf.outputs[0], out.inputs[0])
        mat.blend_method = "OPAQUE"
        if hasattr(mat, "surface_render_method"):
            mat.surface_render_method = "DITHERED"   # 4.2+: opaque path
        mat.use_backface_culling = False

        rec = MATERIALS.get(mat.name)
        if rec is None:                            # helper/unknown slot -> flat grey
            bsdf.inputs["Base Color"].default_value = (0.35, 0.35, 0.37, 1.0)
            bsdf.inputs["Roughness"].default_value = 0.65
            bsdf.inputs["Metallic"].default_value = 0.0
            wired.append({"mat": mat.name, "recipe": "fallback-grey"})
            continue

        def tex(key, srgb):
            path = os.path.join(TEX_DIR, key + (".png" if key.endswith("_png") else ".jpg"))
            img = bpy.data.images.load(path, check_existing=True)
            img.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
            node = nt.nodes.new("ShaderNodeTexImage")
            node.image = img
            node.interpolation = "Linear"
            return node

        tb = tex(rec["base"], True)
        nt.links.new(tb.outputs["Color"], bsdf.inputs["Base Color"])
        used = [rec["base"]]
        if rec.get("normal"):
            tn = tex(rec["normal"], False)
            nm = nt.nodes.new("ShaderNodeNormalMap")
            nm.inputs["Strength"].default_value = 1.0
            nt.links.new(tn.outputs["Color"], nm.inputs["Color"])
            nt.links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
            used.append(rec["normal"])
        if rec.get("rough_map"):
            tr = tex(rec["rough_map"], False)
            nt.links.new(tr.outputs["Color"], bsdf.inputs["Roughness"])
            used.append(rec["rough_map"])
        else:
            bsdf.inputs["Roughness"].default_value = rec.get("rough", 0.6)
        bsdf.inputs["Metallic"].default_value = rec.get("metal", 0.0)
        wired.append({"mat": mat.name, "recipe": rec["base"], "maps": used})
    return wired


def _bbox(me):
    xs = [v.co for v in me.vertices]
    mn = [min(v[i] for v in xs) for i in range(3)]
    mx = [max(v[i] for v in xs) for i in range(3)]
    return mn, mx


def _tris(me):
    return sum(len(p.vertices) - 2 for p in me.polygons)


def blender_half():
    from mathutils import Matrix, Vector
    global bpy
    import bpy  # noqa: F811
    os.makedirs(OUT_MODELS, exist_ok=True)

    print("[3/4] converting meshes with Blender %s" % bpy.app.version_string)
    reports = []
    for a in ASSETS:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        scene = bpy.context.scene
        if not os.path.exists(a["dae"]):
            raise SystemExit("convert_track: missing dae %s" % a["dae"])
        bpy.ops.wm.collada_import(filepath=a["dae"])
        bpy.context.view_layer.update()

        meshes = [o for o in scene.objects if o.type == "MESH"]
        keep = next((o for o in meshes if o.name == a["object"]), None)
        if keep is None:  # fall back to the heaviest mesh that carries a known material
            cand = [o for o in meshes if any(m and m.name in MATERIALS for m in o.data.materials)]
            keep = max(cand, key=lambda o: _tris(o.data)) if cand else None
        if keep is None:
            raise SystemExit("convert_track: no visual mesh in %s" % a["dae"])
        dropped = sorted(o.name for o in meshes if o is not keep)

        # bake the world transform into the mesh, then drop everything else (Colmesh hulls, empties).
        # the matrix must be captured before unparenting: clearing the parent would reset matrix_world.
        world = keep.matrix_world.copy()
        keep.parent = None
        keep.matrix_world = Matrix.Identity(4)
        keep.data.transform(world)
        for o in list(scene.objects):
            if o is not keep:
                bpy.data.objects.remove(o, do_unlink=True)

        meshes_before = _tris(keep.data)
        # every effect in these DAEs binds texcoord *_mesh-map-0 (input_set 0) only: drop the extra UV
        # sets and the stray vertex-colour layers so the GLB does not ship 8 unused TEXCOORD channels
        me = keep.data
        while len(me.uv_layers) > 1:
            me.uv_layers.remove(me.uv_layers[-1])
        if me.uv_layers:
            me.uv_layers[0].active_render = True
        for attr in list(me.color_attributes):
            me.color_attributes.remove(attr)
        wired = _rebuild_materials(keep, MATERIALS)

        # centre the footprint on X/Y and sit the base on Z=0 (-> y=0 after the Y-up export)
        mn, mx = _bbox(keep.data)
        keep.data.transform(Matrix.Translation((-(mn[0] + mx[0]) / 2.0, -(mn[1] + mx[1]) / 2.0, -mn[2])))
        keep.data.update()

        # decimate to the tri budget (loop until it actually fits)
        for _ in range(4):
            tris = _tris(keep.data)
            if tris <= a["max_tris"]:
                break
            md = keep.modifiers.new(name="dec", type="DECIMATE")
            md.decimate_type = "COLLAPSE"
            md.ratio = max(0.02, (a["max_tris"] / float(tris)) * 0.985)
            md.use_collapse_triangulate = True
            bpy.context.view_layer.objects.active = keep
            keep.select_set(True)
            bpy.ops.object.modifier_apply(modifier=md.name)
        mn, mx = _bbox(keep.data)
        size_bl = [mx[i] - mn[i] for i in range(3)]

        out = os.path.join(OUT_MODELS, a["file"])
        _gltf_export(
            out,
            export_format="GLB", export_apply=True, export_yup=True,
            export_texcoords=True, export_normals=True, export_tangents=False,
            export_materials="EXPORT", export_image_format="AUTO", export_image_quality=88,
            export_cameras=False, export_lights=False, export_extras=False,
            export_animations=False, export_skins=False, export_morph=False,
        )
        rec = {
            "id": a["id"],
            "file": a["file"],
            # glTF is Y-up: Blender (x, y, z) -> glTF (x, z, -y)
            "sizeM": [round(size_bl[0], 3), round(size_bl[2], 3), round(size_bl[1], 3)],
            "tris": _tris(keep.data),
            "bytes": os.path.getsize(out),
            "source": os.path.basename(a["dae"]),
            "object": keep.name,
            "dropped": dropped,
            "trisBefore": meshes_before,
            "materials": wired,
        }
        print("      %-20s tris %5d (from %5d)  sizeM %s  %7.1f kB" % (
            a["file"], rec["tris"], meshes_before, rec["sizeM"], rec["bytes"] / 1024.0))
        reports.append(rec)

    with open(os.path.join(CACHE, "glb_report.json"), "w") as fh:
        json.dump(reports, fh, indent=1)
    return reports


# --------------------------------------------------------------------------- driver


def merge_manifest(tex_records):
    with open(os.path.join(CACHE, "glb_report.json")) as fh:
        geom = json.load(fh)
    models = []
    for g in geom:
        models.append({
            "id": g["id"], "file": g["file"], "sizeM": g["sizeM"],
            "tris": g["tris"], "bytes": g["bytes"],
            "source": g["source"], "materials": [m.get("mat") for m in g["materials"]],
            "url": "assets/models/track/" + g["file"],
        })
    manifest = {"models": models, "textures": tex_records}
    path = os.path.join(OUT_MODELS, "track.json")
    with open(path, "w") as fh:
        json.dump(manifest, fh, indent=1)
    return manifest, path


def full_pipeline():
    os.makedirs(CACHE, exist_ok=True)
    tex_records = texture_half()
    print("[3/4] launching Blender for the mesh half")
    if not os.path.exists(BLENDER):
        raise SystemExit("convert_track: blender not found: %s (set BLENDER)" % BLENDER)
    cmd = [BLENDER, "-b", "--factory-startup", "-P", os.path.abspath(__file__), "--", "--blender"]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for line in p.stdout.splitlines():
        if line.startswith("      ") or line.startswith("[") or "MJERR" in line or "Error" in line:
            print(line)
    if p.returncode != 0 or not os.path.exists(os.path.join(CACHE, "glb_report.json")):
        print(p.stdout[-4000:])
        raise SystemExit("convert_track: blender step failed (rc=%s)" % p.returncode)
    print("[4/4] writing manifest")
    manifest, path = merge_manifest(tex_records)
    print(json.dumps(manifest, indent=1))
    print("\nwrote %s" % path)


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if IN_BLENDER or "--blender" in argv:
        blender_half()
    else:
        full_pipeline()
