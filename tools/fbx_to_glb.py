"""Headless Blender: import a model (FBX/OBJ/DAE/GLB), normalise it, shrink textures, export GLB.

Usage:
  blender -b -P tools/fbx_to_glb.py -- <input> <output.glb> <targetLengthMeters> [texSize] [maxTris]
Prints a one-line JSON report (tris, materials, bbox, images) to stdout with the marker MJREPORT.
"""
import bpy
import sys
import os
import json
import math

argv = sys.argv[sys.argv.index("--") + 1:]
inp = argv[0]
out = argv[1]
target_len = float(argv[2]) if len(argv) > 2 else 0.0
tex_size = int(argv[3]) if len(argv) > 3 else 1024
max_tris = int(argv[4]) if len(argv) > 4 else 40000
texdir = argv[5] if len(argv) > 5 else ""

bpy.ops.wm.read_factory_settings(use_empty=True)
ext = os.path.splitext(inp)[1].lower()
try:
    if ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=inp)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=inp)
    elif ext == ".dae":
        bpy.ops.wm.collada_import(filepath=inp)
    elif ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=inp)
    else:
        raise RuntimeError("unsupported input " + ext)
except Exception as e:
    print("MJREPORT " + json.dumps({"error": str(e)}))
    sys.exit(1)

scene = bpy.context.scene
meshes = [o for o in scene.objects if o.type == "MESH"]
if not meshes:
    print("MJREPORT " + json.dumps({"error": "no meshes imported"}))
    sys.exit(1)


def tri_count(o):
    try:
        return sum(len(p.vertices) - 2 for p in o.data.polygons)
    except Exception:
        return len(o.data.polygons)


total_tris = sum(tri_count(o) for o in meshes)

# ---- world bbox ----
bpy.context.view_layer.update()
mins = [1e9, 1e9, 1e9]
maxs = [-1e9, -1e9, -1e9]
for o in meshes:
    for corner in o.bound_box:
        w = o.matrix_world @ __import__("mathutils").Vector(corner)
        for i in range(3):
            mins[i] = min(mins[i], w[i])
            maxs[i] = max(maxs[i], w[i])
size = [maxs[i] - mins[i] for i in range(3)]
longest = max(size)

# ---- normalise scale so the longest axis equals target_len ----
scale = 1.0
if target_len > 0 and longest > 1e-6:
    scale = target_len / longest
    for o in meshes:
        o.scale = [s * scale for s in o.scale]
    bpy.context.view_layer.update()
    size = [s * scale for s in size]

# ---- decimate the heavy meshes ----
if total_tris > max_tris:
    ratio = max(0.05, max_tris / float(total_tris))
    for o in meshes:
        if not o.data.polygons:
            continue
        bpy.context.view_layer.objects.active = o
        m = o.modifiers.new(name="dec", type="DECIMATE")
        m.ratio = ratio
        bpy.ops.object.modifier_apply(modifier=m.name)
    total_tris = sum(tri_count(o) for o in meshes)

# ---- relink textures that the FBX referenced from the author's machine ----
import difflib
if texdir and os.path.isdir(texdir):
    files = [f for f in os.listdir(texdir) if os.path.splitext(f)[1].lower() in (".png", ".jpg", ".jpeg", ".tga", ".bmp")]
    norm = lambda x: "".join(ch.lower() for ch in x if ch.isalnum())
    lookup = {norm(f): f for f in files}
    for img in list(bpy.data.images):
        try:
            fp = bpy.path.abspath(img.filepath)
            if img.filepath and os.path.exists(fp):
                continue
            key = norm(os.path.basename(img.filepath or img.name))
            key = os.path.splitext(key)[0]
            if key in lookup:
                best = lookup[key]
            else:
                cands = difflib.get_close_matches(key, list(lookup.keys()), n=1, cutoff=0.55)
                best = lookup[cands[0]] if cands else None
            if best:
                img.filepath = os.path.join(texdir, best)
                img.reload()
        except Exception as e:
            print("MJRELINKERR", img.name, e)

# ---- shrink + pack images ----
img_info = []
for img in list(bpy.data.images):
    try:
        w, h = img.size
        if w > tex_size:
            nh = max(1, int(round(tex_size * h / float(w))))
            img.scale(tex_size, nh)
        img.pack()
        img_info.append({"name": img.name, "w": img.size[0], "h": img.size[1]})
    except Exception as e:
        img_info.append({"name": img.name, "error": str(e)})

# ---- export ----
os.makedirs(os.path.dirname(out), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=out,
    export_format="GLB",
    export_apply=True,
    export_yup=True,
    export_image_format="AUTO",
    export_materials="EXPORT",
    export_cameras=False,
    export_lights=False,
)

print("MJREPORT " + json.dumps({
    "tris": total_tris,
    "meshObjects": len(meshes),
    "materials": len(bpy.data.materials),
    "size": [round(s, 3) for s in size],
    "scaleApplied": round(scale, 4),
    "images": img_info,
    "bytes": os.path.getsize(out) if os.path.exists(out) else 0,
}))
