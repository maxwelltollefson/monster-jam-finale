"""Import a vehicle model, repair missing/invisible panels, export a GLB.

The material/texture pipeline mirrors `tools/pbr_import.py` on purpose (same
argument order, same texture-slot matching, same sizing rules) so this script
can simply replace it for models that need the repair pass. `pbr_import.py`
itself is left untouched.

What the repair pass does, and why
----------------------------------
`tools/bus_roof_probe.py` established that the school bus is NOT missing roof
geometry: the hull is closed, the roof faces are opaque, correctly wound and
their shading normals agree with the winding. They are, however, UV-mapped onto
a black interior/underbody island of the atlas, so from the outside the whole
top of the bus renders as a black void and reads as an open cab. A surface that
samples pure black is invisible in practice even though it exists.

So the repair is a UV remap, not new geometry:
  * find every upward-facing polygon in the top band whose sampled atlas colour
    is near-black,
  * find the largest uniform school-bus-yellow rectangle in the atlas,
  * planarly project those polygons into that yellow rectangle.
Runs on any model; if nothing samples black it reports a no-op.

It also stops the non-glass material from exporting as `alphaMode: BLEND`. The
FBX import leaves the diffuse texture's alpha wired into the Principled Alpha
socket, so `pbr_import.py` silently ships the entire solid bus body as a
blended surface -- which sorts badly and lets parts disappear in a renderer
that honours blend order.

Usage:
  blender -b -P tools/fix_bus.py -- <input> <output.glb> <targetLen> <texSize> <maxTris> <texDir> [lite]
"""
import bpy
import sys
import os
import json
import re
import numpy as np

argv = sys.argv[sys.argv.index("--") + 1:]
inp, out = argv[0], argv[1]
target_len = float(argv[2]) if len(argv) > 2 else 0.0
tex_size = int(argv[3]) if len(argv) > 3 else 1024
max_tris = int(argv[4]) if len(argv) > 4 else 30000
texdir = argv[5] if len(argv) > 5 else ""
lite = len(argv) > 6 and argv[6] == "lite"   # base + normal only; constant rough/metal

BLACK_LUMA = 0.30        # mean luma below this = "renders as a void"
YELLOW_MIN_LUMA = 0.35
INSET_FRAC = 0.04        # keep the projected UVs away from the rect's edges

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

# ---------------------------------------------------------------------------
# material rebuild -- copied from tools/pbr_import.py
# ---------------------------------------------------------------------------
norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
texfiles = []
if texdir and os.path.isdir(texdir):
    texfiles = [f for f in os.listdir(texdir)
                if os.path.splitext(f)[1].lower() in (".png", ".jpg", ".jpeg", ".tga", ".bmp")]
texmap = {norm(os.path.splitext(f)[0]): f for f in texfiles}


def classify(rest):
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
            if slot not in out or len(rest) < best_len[slot]:
                out[slot] = f
                best_len[slot] = len(rest)
        if out:
            break
    return out


def load_img(fname, srgb=True):
    path = os.path.join(texdir, fname)
    img = bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = "sRGB" if srgb else "Non-Color"
    return img


wired = []
opaque_fixed = []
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
    existing = [n for n in nodes if n.type == "TEX_IMAGE" and n.image and n.image.size[0] > 0]
    if existing:
        wired.append({"mat": mat.name, "maps": ["kept-import"]})
        continue
    for n in list(nodes):
        if n.type == "TEX_IMAGE":
            nodes.remove(n)

    name = mat.name
    low = name.lower()
    maps = {}
    if "glass" in low:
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
        for key, f in texmap.items():
            slot = classify(key)
            if slot and slot not in found:
                found[slot] = f
    d, n, r, m, ao = (found.get("base"), found.get("normal"), found.get("rough"),
                      found.get("metal"), found.get("ao"))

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
        maps["ao"] = ao
    if not maps:
        bsdf.inputs["Base Color"].default_value = (0.35, 0.35, 0.37, 1)
        bsdf.inputs["Roughness"].default_value = 0.6
    wired.append({"mat": name, "maps": maps})

# ---- make solid (non-glass) materials opaque -------------------------------
# The FBX importer wires the diffuse texture's alpha into Principled Alpha and
# flags the material as blended, which the glTF exporter turns into
# `alphaMode: BLEND`. Solid sheet metal should not be a blended surface.
for mat in bpy.data.materials:
    if "glass" in mat.name.lower() or not mat.use_nodes:
        continue
    bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is None:
        continue
    alpha = bsdf.inputs.get("Alpha")
    changed = False
    if alpha is not None and alpha.is_linked:
        for l in list(alpha.links):
            mat.node_tree.links.remove(l)
        changed = True
    if alpha is not None and float(alpha.default_value) < 1.0:
        alpha.default_value = 1.0
        changed = True
    for attr, val in (("blend_method", "OPAQUE"), ("surface_render_method", "DITHERED")):
        if hasattr(mat, attr) and getattr(mat, attr) != val:
            try:
                setattr(mat, attr, val)
                changed = True
            except Exception:
                pass
    if changed:
        opaque_fixed.append(mat.name)

# ---------------------------------------------------------------------------
# downscale textures first so the atlas analysis below runs on a small buffer
# ---------------------------------------------------------------------------
for img in list(bpy.data.images):
    try:
        w, h = img.size
        if w > tex_size:
            img.scale(tex_size, max(1, int(round(tex_size * h / float(w)))))
    except Exception:
        pass

# ---- collapse duplicate image datablocks -----------------------------------
# The FBX importer allocates one image datablock per texture reference even when
# they all point at the same PNG. Left alone the exporter embeds a full copy of
# the atlas for every material, which doubles the file for no benefit. Merge
# datablocks whose pixels are byte-identical and drop the extras.
try:
    import hashlib
    canon, dupes = {}, []
    for img in list(bpy.data.images):
        if img.size[0] == 0 or img.size[1] == 0:
            continue
        try:
            W0, H0 = img.size
            buf0 = np.empty(W0 * H0 * 4, dtype=np.float32)
            img.pixels.foreach_get(buf0)
            key = hashlib.md5(buf0.tobytes()).hexdigest()
        except Exception:
            key = ("path", img.filepath, img.size[0], img.size[1])
        canon.setdefault(key, []).append(img)
    for key, imgs in canon.items():
        keep = imgs[0]
        for other in imgs[1:]:
            for mat in bpy.data.materials:
                if not mat.use_nodes:
                    continue
                for n in mat.node_tree.nodes:
                    if n.type == "TEX_IMAGE" and n.image is other:
                        n.image = keep
            dupes.append(other.name)
            bpy.data.images.remove(other)
    if dupes:
        print("MJDEDUPE removed duplicate image datablocks: " + json.dumps(dupes))
except Exception as ex:
    print("MJDEDUPE skipped: %s: %s" % (type(ex).__name__, ex))

# ---------------------------------------------------------------------------
# repair pass: surfaces that are visible only as a black void
# ---------------------------------------------------------------------------
# Measured from ABOVE through a software z-buffer, so it reflects what a camera
# above the model actually sees. Per-face averaging over "upward-facing faces"
# is not good enough: trim, hatches and vents are legitimately dark, and a
# healthy roof is mostly yellow with a few black details. Only when the visible
# top surface is predominantly black is the roof genuinely untextured -- that is
# the case worth repairing, and then the fix is to project those exact faces
# into a uniform yellow rectangle of the atlas.
ROOF_BLACK_TRIGGER = 0.60     # fraction of the visible top surface sampling black
repair = {"atlas": None, "top_surface_cells": 0, "top_black_fraction": None,
          "trigger": ROOF_BLACK_TRIGGER, "remapped_faces": 0, "yellow_rect": None, "note": ""}

tri_count = lambda o: sum(len(p.vertices) - 2 for p in o.data.polygons)
body = max(meshes, key=tri_count) if meshes else None

if body is not None and body.data.uv_layers:
    me = body.data
    mw = body.matrix_world

    # the base-colour atlas: the texel image on the body's solid material
    atlas_img = None
    for m in me.materials:
        if not m or "glass" in m.name.lower() or not m.use_nodes:
            continue
        for n in m.node_tree.nodes:
            if n.type == "TEX_IMAGE" and n.image and n.image.size[0] > 0:
                atlas_img = n.image
                break
        if atlas_img:
            break

    if atlas_img is None:
        repair["note"] = "no base-colour atlas on the solid material; nothing checked"
    else:
        try:
            W, H = atlas_img.size[0], atlas_img.size[1]
            buf = np.empty(W * H * 4, dtype=np.float32)
            atlas_img.pixels.foreach_get(buf)
            atlas = buf.reshape(H, W, 4)          # row 0 = bottom; v=0 is the bottom row
            repair["atlas"] = [W, H]

            uvl = me.uv_layers[0].data
            wco = [mw @ v.co for v in me.vertices]

            # fan-triangulate, keeping world positions and corner UVs
            T0, T1, T2, U0, U1, U2, TP = [], [], [], [], [], [], []
            for p in me.polygons:
                vs = list(p.vertices)
                ls = list(p.loop_indices)
                for k in range(1, len(vs) - 1):
                    T0.append(wco[vs[0]]); T1.append(wco[vs[k]]); T2.append(wco[vs[k + 1]])
                    U0.append(tuple(uvl[ls[0]].uv)); U1.append(tuple(uvl[ls[k]].uv))
                    U2.append(tuple(uvl[ls[k + 1]].uv)); TP.append(p.index)
            P0 = np.array([[q.x, q.y, q.z] for q in T0])
            P1 = np.array([[q.x, q.y, q.z] for q in T1])
            P2 = np.array([[q.x, q.y, q.z] for q in T2])
            UV0 = np.array(U0); UV1 = np.array(U1); UV2 = np.array(U2)
            TP = np.array(TP)

            # z-buffer straight down over the footprint
            GNX, GNY = 48, 96
            xmin, xmax = P0[:, 0].min(), P0[:, 0].max()
            ymin, ymax = P0[:, 1].min(), P0[:, 1].max()
            best_z = np.full((GNY, GNX), -1e9)
            best_poly = np.full((GNY, GNX), -1, dtype=np.int64)
            best_uv = np.zeros((GNY, GNX, 2))
            for iy in range(GNY):
                wy = ymin + (ymax - ymin) * (iy + 0.5) / GNY
                for ix in range(GNX):
                    wx = xmin + (xmax - xmin) * (ix + 0.5) / GNX
                    det = (P1[:, 0] - P0[:, 0]) * (P2[:, 1] - P0[:, 1]) - (P2[:, 0] - P0[:, 0]) * (P1[:, 1] - P0[:, 1])
                    ok = np.abs(det) > 1e-9
                    den = np.where(ok, det, 1.0)
                    w1 = ((wx - P0[:, 0]) * (P2[:, 1] - P0[:, 1]) - (P2[:, 0] - P0[:, 0]) * (wy - P0[:, 1])) / den
                    w2 = ((P1[:, 0] - P0[:, 0]) * (wy - P0[:, 1]) - (wx - P0[:, 0]) * (P1[:, 1] - P0[:, 1])) / den
                    w0 = 1.0 - w1 - w2
                    ins = ok & (w0 >= -1e-6) & (w1 >= -1e-6) & (w2 >= -1e-6)
                    if not ins.any():
                        continue
                    zz = np.where(ins, w0 * P0[:, 2] + w1 * P1[:, 2] + w2 * P2[:, 2], -1e9)
                    k = int(np.argmax(zz))
                    if zz[k] < -1e8:
                        continue
                    best_z[iy, ix] = zz[k]
                    best_poly[iy, ix] = TP[k]
                    best_uv[iy, ix] = w0[k] * UV0[k] + w1[k] * UV1[k] + w2[k] * UV2[k]

            seen = best_poly >= 0
            repair["top_surface_cells"] = int(seen.sum())
            if seen.any():
                xs = np.clip(np.round((best_uv[:, :, 0] % 1.0) * (W - 1)), 0, W - 1).astype(int)
                ys = np.clip(np.round((best_uv[:, :, 1] % 1.0) * (H - 1)), 0, H - 1).astype(int)
                cols = atlas[ys, xs, :3]
                luma = 0.2126 * cols[:, :, 0] + 0.7152 * cols[:, :, 1] + 0.0722 * cols[:, :, 2]
                black_cells = seen & (luma < BLACK_LUMA)
                frac = float(black_cells.sum()) / float(seen.sum())
                repair["top_black_fraction"] = round(frac, 3)

                if frac >= ROOF_BLACK_TRIGGER:
                    black_faces = sorted(set(int(v) for v in best_poly[black_cells]))
                    repair["black_faces"] = len(black_faces)

                    # largest uniform yellow rectangle in the atlas
                    BS = max(4, W // 64)
                    gw, gh = W // BS, H // BS
                    blk = atlas[:gh * BS, :gw * BS, :3].reshape(gh, BS, gw, BS, 3)
                    bmean = blk.mean(axis=(1, 3))
                    bstd = blk.std(axis=(1, 3)).max(axis=2)
                    blum = bmean.mean(axis=2)
                    mask = ((bmean[:, :, 0] > 0.45) &
                            ((bmean[:, :, 0] - bmean[:, :, 2]) > 0.18) &
                            (blum > YELLOW_MIN_LUMA) & (blum < 0.92) & (bstd < 0.03))
                    best, heights = (0, None), [0] * gw
                    for yy in range(gh):
                        for xx in range(gw):
                            heights[xx] = heights[xx] + 1 if mask[yy, xx] else 0
                        stack = []
                        for xx in range(gw + 1):
                            h = heights[xx] if xx < gw else 0
                            start = xx
                            while stack and stack[-1][1] >= h:
                                sx0, sh = stack.pop()
                                if sh * (xx - sx0) > best[0]:
                                    best = (sh * (xx - sx0), (sx0, yy - sh + 1, xx, yy + 1))
                                start = sx0
                            stack.append((start, h))
                    area, rect = best

                    if rect is None:
                        repair["note"] = "no uniform yellow rectangle found in the atlas; left as is"
                    else:
                        x0, y0, x1, y1 = rect
                        ru0, ru1 = x0 * BS / float(W), x1 * BS / float(W)
                        rv0, rv1 = y0 * BS / float(H), y1 * BS / float(H)
                        du, dv = (ru1 - ru0) * INSET_FRAC, (rv1 - rv0) * INSET_FRAC
                        ru0, ru1, rv0, rv1 = ru0 + du, ru1 - du, rv0 + dv, rv1 - dv
                        repair["yellow_rect"] = [round(ru0, 4), round(rv0, 4), round(ru1, 4), round(rv1, 4)]

                        # planar projection over the footprint of the faces being fixed
                        pts = [wco[vi] for pi in black_faces for vi in me.polygons[pi].vertices]
                        bx0 = min(q.x for q in pts); bx1 = max(q.x for q in pts)
                        by0 = min(q.y for q in pts); by1 = max(q.y for q in pts)
                        sxx = max(1e-9, bx1 - bx0); syy = max(1e-9, by1 - by0)

                        for pi in black_faces:
                            pp = me.polygons[pi]
                            for li, vi in zip(pp.loop_indices, pp.vertices):
                                q = wco[vi]
                                uvl[li].uv = (ru0 + ((q.x - bx0) / sxx) * (ru1 - ru0),
                                              rv0 + ((q.y - by0) / syy) * (rv1 - rv0))
                        me.update()
                        repair["remapped_faces"] = len(black_faces)
                else:
                    repair["note"] = "top surface is textured; no repair needed"
        except Exception as ex:
            repair["note"] = "repair skipped: %s: %s" % (type(ex).__name__, ex)

# ---- world bbox + scale ----------------------------------------------------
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
            o.location = [v * s for v in o.location]
    bpy.context.view_layer.update()
    size = [v * s for v in size]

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
    "made_opaque": opaque_fixed,
    "repair": repair,
    "bytes": os.path.getsize(out) if os.path.exists(out) else 0,
}))
