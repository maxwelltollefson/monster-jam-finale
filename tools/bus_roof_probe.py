"""Diagnose missing panels (roof, windshield, rear wall) on a vehicle FBX.

Prints one `MJROOF ` + JSON line. Read-only: does not modify or export anything.

Usage:
  blender -b -P tools/bus_roof_probe.py -- <input.fbx|glb>

Per object it reports vertex/triangle counts and world bbox, then for the
largest mesh it does two structural checks in world space:

  * boundary edges -- edges with exactly one adjacent face. A closed shell has
    none; a dropped panel leaves a ring of them, and their upward-facing share
    says whether the hole is on the roof.
  * axis ray sweeps -- from outside the bbox on all six sides, a dense grid of
    rays is fired inward. A side with a panel covers nearly every ray in its
    outer band; an open side lets the rays travel through to the far wall or
    miss entirely, so the in-band hit fraction collapses.
"""
import bpy
import sys
import os
import json
from mathutils import Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
inp = argv[0]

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
    print("MJROOF " + json.dumps({"error": "unsupported " + ext}))
    sys.exit(1)

bpy.context.view_layer.update()
objs = [o for o in bpy.context.scene.objects if o.type == "MESH"]


def tri_count(o):
    return sum(len(p.vertices) - 2 for p in o.data.polygons)


def world_bbox(o):
    xs = []
    for c in o.bound_box:
        xs.append(o.matrix_world @ Vector(c))
    mn = [min(p[i] for p in xs) for i in range(3)]
    mx = [max(p[i] for p in xs) for i in range(3)]
    return mn, mx


# ---- per-object inventory -------------------------------------------------
objects = []
for o in objs:
    mn, mx = world_bbox(o)
    objects.append({
        "name": o.name,
        "verts": len(o.data.vertices),
        "tris": tri_count(o),
        "mats": [m.name for m in o.data.materials if m],
        "bbox_min": [round(v, 3) for v in mn],
        "bbox_max": [round(v, 3) for v in mx],
        "bbox_size": [round(mx[i] - mn[i], 3) for i in range(3)],
    })

# ---- pick the body: the mesh with the most triangles ----------------------
body = max(objs, key=tri_count)
me = body.data
mw = body.matrix_world
mn, mx = world_bbox(body)
size = [mx[i] - mn[i] for i in range(3)]
mid = [(mx[i] + mn[i]) / 2.0 for i in range(3)]

# world-space verts + faces, triangulated index list for the BVH.
# tri_poly maps each BVH triangle back to its source polygon so a ray hit can
# report the face's material and true normal.
wverts = [mw @ v.co for v in me.vertices]
mats = [m.name if m else "<none>" for m in me.materials]
tris = []
tri_poly = []
for p in me.polygons:
    vs = list(p.vertices)
    for k in range(1, len(vs) - 1):
        tris.append((vs[0], vs[k], vs[k + 1]))
        tri_poly.append(p.index)
poly_normal = [((mw.to_3x3() @ p.normal).normalized()) for p in me.polygons]
poly_mat = [p.material_index for p in me.polygons]

# ---- boundary (open) edges ------------------------------------------------
# edge -> number of adjacent faces, plus the face normal of the first one
edge_faces = {}
for p in me.polygons:
    n = p.normal.copy()
    for ek in p.edge_keys:
        edge_faces.setdefault(ek, []).append(n)

open_edges = [ek for ek, ns in edge_faces.items() if len(ns) == 1]
nonmanifold = [ek for ek, ns in edge_faces.items() if len(ns) > 2]

top_band = mn[2] + 0.80 * size[2]
open_top = 0
open_len_top = 0.0
open_len_all = 0.0
for ek in open_edges:
    a = wverts[ek[0]]
    b = wverts[ek[1]]
    L = (b - a).length
    open_len_all += L
    if max(a.z, b.z) >= top_band:
        open_top += 1
        open_len_top += L

# ---- axis ray sweeps ------------------------------------------------------
bvh = BVHTree.FromPolygons(wverts, tris, all_triangles=True)

# (label, axis, inward sign, u-axis, v-axis)
SWEEPS = [
    ("top", 2, -1, 0, 1),
    ("bottom", 2, +1, 0, 1),
    ("front", 0, +1, 1, 2),   # -X side
    ("rear", 0, -1, 1, 2),    # +X side
    ("left", 1, +1, 0, 2),
    ("right", 1, -1, 0, 2),
]
N = 24
sweeps = {}
for label, axis, sign, u, v in SWEEPS:
    # origin just outside the bbox on the outward side; ray travels inward
    outward = -1 if sign > 0 else +1
    origin_axis = mid[axis] + outward * (size[axis] / 2.0 + abs(size[axis]) * 0.05 + 0.01)
    d = [0.0, 0.0, 0.0]
    d[axis] = 1.0 if sign > 0 else -1.0
    d = Vector(d)
    n_rays = 0
    hits = 0
    in_band = 0
    band_front = 0     # ray sees the face's front side -> visible when rendered
    band_back = 0      # ray sees the face's back -> culled/invisible with front-face-only materials
    band_mat = {}
    band_depth = 0.15 * size[axis]
    near_face = mid[axis] + outward * (size[axis] / 2.0)   # the outer face plane
    for iu in range(N):
        for iv in range(N):
            o3 = [0.0, 0.0, 0.0]
            o3[axis] = origin_axis
            o3[u] = mn[u] + (mx[u] - mn[u]) * (iu + 0.5) / N
            o3[v] = mn[v] + (mx[v] - mn[v]) * (iv + 0.5) / N
            loc, nor, idx, dist = bvh.ray_cast(Vector(o3), d)
            n_rays += 1
            if loc is None:
                continue
            hits += 1
            if abs(loc[axis] - near_face) <= band_depth:
                in_band += 1
                pi = tri_poly[idx]
                # dot(normal, -ray_dir) > 0 means the ray arrives on the front side
                if poly_normal[pi].dot(-d) > 0.0:
                    band_front += 1
                else:
                    band_back += 1
                mn_ = mats[poly_mat[pi]] if poly_mat[pi] < len(mats) else "<oob>"
                band_mat[mn_] = band_mat.get(mn_, 0) + 1
    sweeps[label] = {
        "rays": n_rays,
        "hit_frac": round(hits / float(n_rays), 3),
        "outer_band_frac": round(in_band / float(n_rays), 3),
        "band_front_facing": band_front,
        "band_back_facing": band_back,
        "band_materials": band_mat,
    }

# ---- up-facing area in the top band --------------------------------------
up_area_top = 0.0
down_area_top = 0.0
up_area_all = 0.0
for p in me.polygons:
    c = mw @ p.center
    n = (mw.to_3x3() @ p.normal).normalized()
    a = p.area * (abs(mw.determinant()) ** (2.0 / 3.0))
    if n.z > 0.5:
        up_area_all += a
        if c.z >= top_band:
            up_area_top += a
    elif n.z < -0.5 and c.z >= top_band:
        down_area_top += a

footprint = size[0] * size[1]

# highest actual vertex vs bbox top (they only differ if geometry is degenerate)
hi_z = max(v.z for v in wverts)
hi_z_upface = max([(mw @ p.center).z for p in me.polygons
                   if (mw.to_3x3() @ p.normal).normalized().z > 0.5] or [0.0])

# ---- top-down surface map -------------------------------------------------
# One character per cell, sampled over the same footprint as the `top` sweep:
#   '#' up-facing first hit in the top 40% of the height  -> roof present
#   '~' up-facing first hit lower down                    -> only a low panel
#   '-' down-facing first hit (interior/underside)        -> open, we see through
#   ' ' nothing hit at all                                -> open to the sky
GMAP_NX, GMAP_NY = 14, 34
map_rows = []
for iy in range(GMAP_NY):
    row = []
    for ix in range(GMAP_NX):
        x = mn[0] + size[0] * (ix + 0.5) / GMAP_NX
        y = mn[1] + size[1] * (iy + 0.5) / GMAP_NY
        o = Vector((x, y, mx[2] + size[2] * 0.05 + 0.01))
        loc, nor, idx, dist = bvh.ray_cast(o, Vector((0.0, 0.0, -1.0)))
        if loc is None:
            row.append(" ")
            continue
        pi = tri_poly[idx]
        nz = poly_normal[pi].z
        zn = (loc.z - mn[2]) / max(1e-9, size[2])
        if nz > 0.5 and zn > 0.6:
            row.append("#")
        elif nz > 0.5:
            row.append("~")
        else:
            row.append("-")
    map_rows.append("".join(row))
top_map_coverage = sum(r.count("#") for r in map_rows) / float(GMAP_NX * GMAP_NY)

# ---- UV + texture colour census for the top band --------------------------
# A face can exist and be front-facing yet look absent if its UVs are missing,
# collapsed onto one texel, or point at a dark corner of the atlas.
uv_names = [l.name for l in me.uv_layers]
uv_report = {}

img = None
for m in me.materials:
    if not m or not m.use_nodes:
        continue
    for n in m.node_tree.nodes:
        if n.type == "TEX_IMAGE" and n.image and n.image.size[0] > 0:
            img = n.image
            break
    if img:
        break

np = None
if img is not None:
    try:
        import numpy as np
        W, H = img.size[0], img.size[1]
        px = np.empty(W * H * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        px = px.reshape(H, W, 4)
    except Exception as ex:
        np = None
        uv_report["img_error"] = str(ex)

if img is not None:
    uv_report["image"] = {"name": img.name, "w": img.size[0], "h": img.size[1]}


def sample(u, v):
    if np is None:
        return None
    x = int(max(0, min(W - 1, round((u % 1.0) * (W - 1)))))
    y = int(max(0, min(H - 1, round((v % 1.0) * (H - 1)))))
    c = px[y, x]
    return [round(float(c[0]), 3), round(float(c[1]), 3), round(float(c[2]), 3)]


if me.uv_layers:
    uvl = me.uv_layers[0].data
    groups = {
        "top_band_up": [],      # the roof (what should be visible from above)
        "top_band_down": [],    # interior ceiling / headliner
        "elsewhere": [],
    }
    for p in me.polygons:
        n = poly_normal[p.index]
        c = mw @ p.center
        uvs = [uvl[li].uv for li in p.loop_indices]
        if not uvs:
            continue
        us = [u[0] for u in uvs]
        vs = [u[1] for u in uvs]
        cu = sum(us) / len(us)
        cv = sum(vs) / len(vs)
        span = (max(us) - min(us)) + (max(vs) - min(vs))
        key = "elsewhere"
        if c.z >= top_band:
            key = "top_band_up" if n.z > 0.5 else ("top_band_down" if n.z < -0.5 else "elsewhere")
        groups[key].append((p.index, cu, cv, span, p.area))
    for k, rows in groups.items():
        if not rows:
            uv_report[k] = {"polys": 0}
            continue
        cols = [sample(r[1], r[2]) for r in rows]
        cols = [c for c in cols if c]
        luma = [0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] for c in cols]
        uv_report[k] = {
            "polys": len(rows),
            "area": round(sum(r[4] for r in rows), 3),
            "uv_centroid": [round(sum(r[1] for r in rows) / len(rows), 4),
                            round(sum(r[2] for r in rows) / len(rows), 4)],
            "uv_min": [round(min(r[1] for r in rows), 4), round(min(r[2] for r in rows), 4)],
            "uv_max": [round(max(r[1] for r in rows), 4), round(max(r[2] for r in rows), 4)],
            "collapsed_uv_polys": sum(1 for r in rows if r[3] < 1e-5),
            "mean_sampled_luma": round(sum(luma) / len(luma), 4) if luma else None,
            "mean_sampled_rgb": [round(sum(c[i] for c in cols) / len(cols), 3) for i in range(3)] if cols else None,
        }

uv_report["uv_layers"] = uv_names
uv_report["uv_loop_count"] = len(me.uv_layers[0].data) if me.uv_layers else 0

# ---- shading-normal census -------------------------------------------------
# Winding (p.normal) decides back-face culling, but the NORMAL attribute drives
# lighting. A face can be front-facing yet render near-black if its stored
# shading normals point the wrong way -- so compare the two per top-band face.
norm_report = {"has_custom_normals": bool(getattr(me, "has_custom_normals", False))}
try:
    cn = me.corner_normals
    cn_list = [cn[i].vector.copy() for i in range(len(me.loops))]
except Exception:
    cn_list = [l.normal.copy() for l in me.loops]

groups_n = {"top_band_up": [], "top_band_down": [], "elsewhere": []}
for p in me.polygons:
    nw = poly_normal[p.index]
    c = mw @ p.center
    key = "elsewhere"
    if c.z >= top_band:
        key = "top_band_up" if nw.z > 0.5 else ("top_band_down" if nw.z < -0.5 else "elsewhere")
    groups_n[key].append(p.index)

rot3 = mw.to_3x3()
for k, idxs in groups_n.items():
    if not idxs:
        norm_report[k] = {"polys": 0}
        continue
    flipped_loops = 0
    total_loops = 0
    agree = 0
    for pi in idxs:
        p = me.polygons[pi]
        nw = poly_normal[pi]
        for li in p.loop_indices:
            cs = (rot3 @ cn_list[li])
            if cs.length < 1e-9:
                continue
            cs.normalize()
            total_loops += 1
            if cs.dot(nw) < 0.0:
                flipped_loops += 1
                if cs.z < 0.0:
                    pass
            else:
                agree += 1
    norm_report[k] = {
        "polys": len(idxs),
        "loops": total_loops,
        "loops_shading_normal_opposes_winding": flipped_loops,
        "loops_agreeing": agree,
        "frac_flipped": round(flipped_loops / float(total_loops), 3) if total_loops else None,
    }

print("MJROOF " + json.dumps({
    "norm_report": norm_report,
    "uv_report": uv_report,
    "top_map_coverage": round(top_map_coverage, 3),
    "top_map": map_rows,
    "input": inp,
    "objects": objects,
    "body": body.name,
    "up_axis": "Z (blender)",
    "body_bbox_min": [round(v, 3) for v in mn],
    "body_bbox_max": [round(v, 3) for v in mx],
    "body_bbox_size": [round(v, 3) for v in size],
    "top_band_z": round(top_band, 3),
    "highest_vertex_z": round(hi_z, 3),
    "highest_upface_center_z": round(hi_z_upface, 3),
    "footprint_area": round(footprint, 3),
    "up_area_total": round(up_area_all, 3),
    "up_area_in_top_band": round(up_area_top, 3),
    "down_area_in_top_band": round(down_area_top, 3),
    "open_edge_count": len(open_edges),
    "open_edge_len_total": round(open_len_all, 3),
    "open_edge_count_top_band": open_top,
    "open_edge_len_top_band": round(open_len_top, 3),
    "nonmanifold_edges": len(nonmanifold),
    "sweeps": sweeps,
}))
