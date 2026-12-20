"""Headless Blender importer that rebuilds PBR materials from a loose texture folder.

Textures are matched to materials by name: a material called `wheels_and_parts` picks up
`*wheels_and_parts*_d*` (base colour), `*_n*` (normal), `*_r*` (roughness), `*_m*` (metal),
`*ambient_occlusion*` (AO).

Usage:
  blender -b -P tools/pbr_import.py -- <input> <output.glb> <targetLen> <texSize> <maxTris> <texDir>
"""
import bpy
import sys
import os
import json
import re

argv = sys.argv[sys.argv.index("--") + 1:]
inp, out = argv[0], argv[1]
target_len = float(argv[2]) if len(argv) > 2 else 0.0
tex_size = int(argv[3]) if len(argv) > 3 else 1024
max_tris = int(argv[4]) if len(argv) > 4 else 30000
texdir = argv[5] if len(argv) > 5 else ""
lite = len(argv) > 6 and argv[6] == "lite"   # base + normal only; constant rough/metal

bpy.ops.wm.read_factory_settings(use_empty=True)
ext = os.path.splitext(inp)[1].lower()
if ext == ".fbx":
    bpy.ops.import_scene.fbx(filepath=inp)
elif ext == ".obj":
    bpy.ops.wm.obj_import(filepath=inp)
elif ext == ".dae":
    bpy.ops.wm.collada_import(filepath=inp)
elif ext in (".glb", ".gltf"):
    bpy.ops.import_scene.gltf(filepath=inp)
elif ext == ".blend":
    bpy.ops.wm.open_mainfile(filepath=inp)
else:
    print("MJREPORT " + json.dumps({"error": "unsupported " + ext}))
    sys.exit(1)

scene = bpy.context.scene
meshes = [o for o in scene.objects if o.type == "MESH"]

norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
texfiles = []
if texdir and os.path.isdir(texdir):
    texfiles = [f for f in os.listdir(texdir)
                if os.path.splitext(f)[1].lower() in (".png", ".jpg", ".jpeg", ".tga", ".bmp")]
texmap = {norm(os.path.splitext(f)[0]): f for f in texfiles}


def classify(rest):
    """Classify the tail of a texture name (after the material name) into a PBR slot."""
    r = rest
    if "emission" in r or "emissive" in r:
        return None
    if "ambientocclusion" in r or r.startswith("ao"):
        return "ao"
    if "basecolor" in r or "diffuse" in r or "albedo" in r or "color" in r or r.startswith("d"):
        return "base"
    if "normal" in r or "bump" in r or r.startswith("n"):
        return "normal"
    if "rough" in r or r.startswith("r"):
        return "rough"
    if "metal" in r or r.startswith("m"):
        return "metal"
    return None


def find_maps(matname):
    cands = [norm(matname)]
    if cands[0].endswith("s"):
        cands.append(cands[0][:-1])
    # last resort: the longest token of the material name (e.g. "Cones_Mat" -> "cones")
    toks = [t for t in re.split(r"[^a-z0-9]+", matname.lower()) if len(t) > 3]
    for t in sorted(toks, key=len, reverse=True):
        cands.append(norm(t))
    out = {}
    best_len = {}
    for mn in cands:
        for key, f in texmap.items():
            idx = key.find(mn)
            if idx < 0:
                continue
            rest = key[idx + len(mn):]
            slot = classify(rest)
            if not slot:
                continue
            # most specific match wins: the shorter the leftover, the tighter the name binding
            if slot not in out or len(rest) < best_len[slot]:
                out[slot] = f
                best_len[slot] = len(rest)
        if out:
            break
    return out


def pick(matname, kinds):
    return None


def load_img(fname, srgb=True):
    path = os.path.join(texdir, fname)
    img = bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
    return img


wired = []
for mat in bpy.data.materials:
    if not mat.use_nodes:
        mat.use_nodes = True
    nt = mat.node_tree
    nodes, links = nt.nodes, nt.links
    bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        bsdf = nodes.new("ShaderNodeBsdfPrincipled")
        outp = next((n for n in nodes if n.type == "OUTPUT_MATERIAL"), None) or nodes.new("ShaderNodeOutputMaterial")
        links.new(bsdf.outputs[0], outp.inputs[0])
    # if the import already resolved a real image, keep that wiring untouched
    existing = [n for n in nodes if n.type == "TEX_IMAGE" and n.image and n.image.size[0] > 0]
    if existing:
        wired.append({"mat": mat.name, "maps": ["kept-import"]})
        continue
    # otherwise wipe stale image nodes so the rebuild is deterministic
    for n in list(nodes):
        if n.type == "TEX_IMAGE":
            nodes.remove(n)

    name = mat.name
    low = name.lower()
    maps = {}
    if "glass" in low:
        # tinted, glossy glass: no texture needed
        bsdf.inputs["Base Color"].default_value = (0.02, 0.03, 0.04, 1)
        bsdf.inputs["Roughness"].default_value = 0.06
        bsdf.inputs["Metallic"].default_value = 0.0
        if "Transmission Weight" in bsdf.inputs:
            bsdf.inputs["Transmission Weight"].default_value = 0.25
        if "Alpha" in bsdf.inputs:
            bsdf.inputs["Alpha"].default_value = 0.55
        mat.blend_method = "BLEND"
        wired.append({"mat": name, "maps": ["manual-glass"]})
        continue

    found = find_maps(name)
    if not found and len(texmap) <= 3:
        # fall back to whatever single set of maps the folder holds (one-file-per-type packs)
        for key, f in texmap.items():
            slot = classify(key)
            if slot and slot not in found:
                found[slot] = f
    d, n, r, m, ao = found.get("base"), found.get("normal"), found.get("rough"), found.get("metal"), found.get("ao")

    def tex(fname, srgb):
        node = nodes.new("ShaderNodeTexImage")
        node.image = load_img(fname, srgb)
        return node

    if d:
        t = tex(d, True)
        links.new(t.outputs["Color"], bsdf.inputs["Base Color"])
        maps["base"] = d
    if n:
        t = tex(n, False)
        nm = nodes.new("ShaderNodeNormalMap")
        links.new(t.outputs["Color"], nm.inputs["Color"])
        links.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
        maps["normal"] = n
    if r and not lite:
        t = tex(r, False)
        links.new(t.outputs["Color"], bsdf.inputs["Roughness"])
        maps["rough"] = r
    elif r:
        bsdf.inputs["Roughness"].default_value = 0.55
    if m and not lite:
        t = tex(m, False)
        links.new(t.outputs["Color"], bsdf.inputs["Metallic"])
        maps["metal"] = m
    elif m:
        bsdf.inputs["Metallic"].default_value = 0.2
    if ao:
        maps["ao"] = ao  # kept for reference; GLTF has no AO slot without the gltf settings node
    if not maps:
        bsdf.inputs["Base Color"].default_value = (0.35, 0.35, 0.37, 1)
        bsdf.inputs["Roughness"].default_value = 0.6
    wired.append({"mat": name, "maps": maps})

# ---- world bbox + scale ----
bpy.context.view_layer.update()
from mathutils import Vector
mins = [1e9] * 3
maxs = [-1e9] * 3
for o in meshes:
    for c in o.bound_box:
        w = o.matrix_world @ Vector(c)
        for i in range(3):
            mins[i] = min(mins[i], w[i])
            maxs[i] = max(maxs[i], w[i])
size = [maxs[i] - mins[i] for i in range(3)]
if target_len > 0 and max(size) > 1e-6:
    s = target_len / max(size)
    # scale only the root objects: scaling children too would compound through the hierarchy
    for o in bpy.context.scene.objects:
        if o.parent is None:
            o.scale = [v * s for v in o.scale]
            o.location = [v * s for v in o.location]   # position must scale too, or parts drift
    bpy.context.view_layer.update()
    size = [v * s for v in size]

tri_count = lambda o: sum(len(p.vertices) - 2 for p in o.data.polygons)
total_tris = sum(tri_count(o) for o in meshes)
if total_tris > max_tris:
    for o in meshes:
        if not o.data.polygons:
            continue
        bpy.context.view_layer.objects.active = o
        md = o.modifiers.new(name="dec", type="DECIMATE")
        md.ratio = max(0.05, max_tris / float(total_tris))
        bpy.ops.object.modifier_apply(modifier=md.name)
    total_tris = sum(tri_count(o) for o in meshes)

for img in list(bpy.data.images):
    try:
        w, h = img.size
        if w > tex_size:
            img.scale(tex_size, max(1, int(round(tex_size * h / float(w)))))
        img.pack()
    except Exception:
        pass

os.makedirs(os.path.dirname(out), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=out, export_format="GLB", export_apply=True, export_yup=True,
    export_image_format="AUTO", export_materials="EXPORT",
    export_cameras=False, export_lights=False,
)

print("MJREPORT " + json.dumps({
    "tris": total_tris,
    "meshes": len(meshes),
    "size": [round(v, 3) for v in size],
    "materials": wired,
    "bytes": os.path.getsize(out) if os.path.exists(out) else 0,
}))
