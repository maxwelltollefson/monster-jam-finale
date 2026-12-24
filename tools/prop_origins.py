#!/usr/bin/env python3
"""prop_origins.py — where a converted prop model's PIVOT is, and where the exporter put it.

THE BUG THIS REPAIRS. `tools/import_track.py`'s Blender step used to re-centre every converted
prop on its own bounding box before exporting the GLB:

    me.transform(Matrix.Translation((-(lo.x+hi.x)/2, -(lo.y+hi.y)/2, -lo.z)))

That is not where the level put the model. A BeamNG TSStatic's `position` is the model's own
pivot — the origin its .dae is authored around — and the importer writes it into props.json as
`pos`. Re-centring the mesh moves it away from that pivot by (bbox centre - pivot), which is 0
for a symmetric prop and large for an asymmetric one: the ramp hanging off ONE side of the ATL
container boxes makes them the worst case in the whole set.

Measured on the shipped GLBs (every model that has a .dae in its source zip, node transforms
baked, Colmesh nodes excluded — the same geometry the exporter kept):

    atltrenchboxcolorb / colora  (+0.087, +0.037, -0.832) m  -> 0.84 m off   (5 tracks, the
                                  model that carries the levels' `Trench_Box_Ramp_A/B` backflip
                                  ramps: TrenchBoxColorB + Trench_Box_Ramp_B + DirtTrenchBoxColorB)
    backflipdirt                 ( 0.000, -2.982, +53.000) m -> 53.0 m off   (las-vegas-fs-mania)
    funbox_pod                   ( 0.000,  0.000,  -1.246) m -> 1.25 m off   (sunrise)
    ramp_rampbase_shallow        ( 0.000,  0.000,  +0.961) m -> 0.96 m off   (glendale)
    flattop                      ( 0.000,  0.000,  +0.896) m -> 0.90 m off
    ramp_rampbase_medium         ( 0.000,  0.000,  +0.729) m -> 0.73 m off
    ramp_rampbase_steep          ( 0.000,  0.000,  +0.535) m -> 0.53 m off
    backfliponesided             (+0.311,  0.000,  +0.005) m -> 0.31 m off
    metalramp26 / _blue / _red   (+0.279,  0.000,   0.000) m -> 0.28 m off
    mjpipe                       ( 0.000, +0.250,  -0.001) m -> 0.25 m off
    bm_lightstand2025*           (+0.096, -1.089,  +0.483) m -> 1.09 m down
    *banner                      (-0.005, -0.297,   0.000) m -> 0.30 m down
    trenchboxnew_blue, concreteblocka, ramp_jammer, ramp_curvetoplong, carstopper, shallow_ramp,
    bm_lightstand2025            ( 0.000,  0.000,   0.000) m -> already on their pivot

THE FIX has two halves:

  * the exporter keeps the DAE's own pivot now (import_track.blender_convert_jobs), so no new
    GLB is ever shifted;
  * for the GLBs already shipped, the compensation goes into the DATA: a prop drawn at
    `pos + R*S*(dae + shift)` lands on the level's pivot when `pos` is replaced by
    `pos - R*S*shift`. `fixed_pos()` below is that arithmetic and `tools/fix_prop_origins.py`
    applies it to every track's props.json (reproducible: re-run it, or re-import the level with
    import_track.py, which calls the same functions).

`shift` is MEASURED per model — the difference between the shipped GLB's bounds and the .dae's
own world bounds, both read here from the files themselves — never assumed from a formula, so a
GLB exported by the fixed exporter measures 0 and nothing moves.
"""
from __future__ import annotations

import json
import os
import re
import struct
import xml.etree.ElementTree as ET

NS = "{http://www.collada.org/2005/11/COLLADASchema}"
_COLMESH = re.compile(r"colmesh|collision", re.I)


# --------------------------------------------------------------------------- DAE


def _mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def _node_matrix(node) -> list:
    """COLLADA node transform: scale, then rotate/translate, then the node matrix (if any)."""
    M = [[1 if i == j else 0 for j in range(4)] for i in range(4)]
    for child in node:
        tag = child.tag.split("}")[-1]
        if tag == "matrix" and child.text:
            v = [float(x) for x in child.text.split()]
            if len(v) == 16:
                M = [[v[r * 4 + c] for c in range(4)] for r in range(4)]
    T = [[1 if i == j else 0 for j in range(4)] for i in range(4)]
    for child in node:
        tag = child.tag.split("}")[-1]
        if tag == "translate" and child.text:
            v = [float(x) for x in child.text.split()]
            T[0][3] += v[0]; T[1][3] += v[1]; T[2][3] += v[2]
        elif tag == "scale" and child.text:
            v = [float(x) for x in child.text.split()]
            S = [[v[0], 0, 0, 0], [0, v[1], 0, 0], [0, 0, v[2], 0], [0, 0, 0, 1]]
            T = _mat_mul(S, T)
    return _mat_mul(M, T)


def dae_visual_bounds(raw: bytes):
    """World bounds of a .dae's VISIBLE geometry, node transforms baked, Colmesh dropped.

    BeamNG keeps its collision hulls in the same file as a `Colmesh-*`/`Collision*` node; the
    exporter drops those, so the comparison has to as well. Returns (xmin, xmax, ymin, ymax,
    zmin, zmax) in the .dae's own (Z-up, BeamNG) frame, or None.
    """
    try:
        root = ET.fromstring(raw.decode("utf-8", "replace"))
    except Exception:
        return None
    geos = {}
    for geo in root.iter(NS + "geometry"):
        gid = geo.get("id") or ""
        gname = geo.get("name") or ""
        if _COLMESH.search("%s %s" % (gid, gname)):
            continue
        pts = []
        for src in geo.iter(NS + "source"):
            sid = "%s %s" % (src.get("id") or "", src.get("name") or "")
            if not re.search(r"position", sid, re.I):
                continue
            fa = src.find(NS + "float_array")
            if fa is None or not fa.text:
                continue
            vals = [float(v) for v in fa.text.split()]
            pts += [(vals[i], vals[i + 1], vals[i + 2]) for i in range(0, len(vals) - 2, 3)]
        geos[gid] = pts

    out = []
    ident = [[1 if i == j else 0 for j in range(4)] for i in range(4)]
    for vs in root.iter(NS + "visual_scene"):
        def walk(node, parent):
            M = _mat_mul(parent, _node_matrix(node))
            for inst in node.iter(NS + "instance_geometry"):
                url = (inst.get("url") or "").lstrip("#")
                for (x, y, z) in geos.get(url) or []:
                    out.append((M[0][0] * x + M[0][1] * y + M[0][2] * z + M[0][3],
                                M[1][0] * x + M[1][1] * y + M[1][2] * z + M[1][3],
                                M[2][0] * x + M[2][1] * y + M[2][2] * z + M[2][3]))
            for ch in node.findall(NS + "node"):
                walk(ch, M)
        for tn in vs.findall(NS + "node"):
            walk(tn, ident)
    if not out:
        return None
    xs = [p[0] for p in out]; ys = [p[1] for p in out]; zs = [p[2] for p in out]
    return (min(xs), max(xs), min(ys), max(ys), min(zs), max(zs))


# --------------------------------------------------------------------------- GLB

_CT = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4)}
_NC = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def glb_bounds(path: str):
    """World bounds of a GLB's mesh vertices with the glTF node transforms baked in."""
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:4] != b"glTF":
        return None
    off, js, bin_ = 12, None, b""
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<II", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == 0x4E4F534A:
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == 0x004E4942:
            bin_ = chunk
        off += 8 + clen
    if js is None:
        return None

    def read(idx):
        acc = js["accessors"][idx]
        bv = js["bufferViews"][acc["bufferView"]]
        fmt, size = _CT[acc["componentType"]]
        n = _NC[acc["type"]]
        stride = bv.get("byteStride") or size * n
        base = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        return [struct.unpack_from("<" + fmt * n, bin_, base + i * stride)
                for i in range(acc["count"])]

    nodes = js.get("nodes", [])
    meshes = js.get("meshes", [])

    def node_mat(n):
        if "matrix" in n:
            m = n["matrix"]
            return [[m[c * 4 + r] for c in range(4)] for r in range(4)]
        t = n.get("translation", [0, 0, 0])
        q = n.get("rotation", [0, 0, 0, 1])
        s = n.get("scale", [1, 1, 1])
        x, y, z, w = q
        R = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
             [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
             [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
        M = [[R[r][c] * s[c] for c in range(3)] + [t[r]] for r in range(3)]
        M.append([0, 0, 0, 1])
        return M

    lo = [1e30, 1e30, 1e30]
    hi = [-1e30, -1e30, -1e30]
    seen = [0]

    def walk(ni, parent):
        n = nodes[ni]
        M = _mat_mul(parent, node_mat(n))
        if "mesh" in n:
            for prim in meshes[n["mesh"]].get("primitives", []):
                acc = prim.get("attributes", {}).get("POSITION")
                if acc is None:
                    continue
                for (px, py, pz) in read(acc):
                    v = (M[0][0] * px + M[0][1] * py + M[0][2] * pz + M[0][3],
                         M[1][0] * px + M[1][1] * py + M[1][2] * pz + M[1][3],
                         M[2][0] * px + M[2][1] * py + M[2][2] * pz + M[2][3])
                    for k in range(3):
                        if v[k] < lo[k]:
                            lo[k] = v[k]
                        if v[k] > hi[k]:
                            hi[k] = v[k]
                    seen[0] += 1
        for c in n.get("children", []):
            walk(c, M)

    ident = [[1 if i == j else 0 for j in range(4)] for i in range(4)]
    for sc in js.get("scenes", []):
        for ni in sc.get("nodes", []):
            walk(ni, ident)
    if not seen[0]:
        return None
    return (lo[0], hi[0], lo[1], hi[1], lo[2], hi[2])


# --------------------------------------------------------------------------- the shift


def model_origin_shift(glb_path: str, dae_bounds) -> tuple | None:
    """The translation the re-centring exporter baked into `glb_path`, in glTF/three coords.

    .dae (Z-up, BeamNG) -> three.js is (x, z, -y), so the .dae's bounds in three coords are
    x[dae.x], y[dae.z], z[-dae.y]. The exporter moved the box to the origin in x/z and put its
    base on y = 0, so the shift is the difference of the two boxes' centres (x, z) and of their
    lowest point (y).
    """
    gb = glb_bounds(glb_path) if isinstance(glb_path, str) else None
    if gb is None or dae_bounds is None:
        return None
    d0, d1, d2, d3, d4, d5 = dae_bounds
    dae_three = (d0, d1, d4, d5, -d3, -d2)      # xmin, xmax, ymin, ymax, zmin, zmax
    sx = ((gb[0] + gb[1]) / 2.0) - ((dae_three[0] + dae_three[1]) / 2.0)
    sy = gb[2] - dae_three[2]
    sz = ((gb[4] + gb[5]) / 2.0) - ((dae_three[4] + dae_three[5]) / 2.0)
    return (sx, sy, sz)


def _rot_apply(rot3, v):
    if not rot3:
        return v
    x, y, z = v
    return (rot3[0] * x + rot3[1] * y + rot3[2] * z,
            rot3[3] * x + rot3[4] * y + rot3[5] * z,
            rot3[6] * x + rot3[7] * y + rot3[8] * z)


def fixed_pos(pos, rot3, scale, scale_vec, shift):
    """`pos` with the exporter's baked shift removed: pos - R*S*shift.

    The arena places a prop as `position = pos`, `quaternion = rot3`, `scale = scaleVec|scale`,
    so its world geometry is `pos + R*S*local`. The level wants `pos + R*S*(local - shift)` —
    i.e. the same mesh drawn at the pivot the .dae was authored around — so the placement
    origin has to lose `R*S*shift`.
    """
    if shift is None:
        return list(pos)
    sx, sy, sz = scale_vec if (scale_vec and len(scale_vec) == 3) else (scale, scale, scale)
    d = _rot_apply(rot3, (shift[0] * sx, shift[1] * sy, shift[2] * sz))
    return [pos[0] - d[0], pos[1] - d[1], pos[2] - d[2]]


def dae_member_for(zf, shape: str) -> str | None:
    """The .dae member inside an open zip that `shape` (a level shapeName) points at."""
    base = os.path.basename((shape or "").replace("\\", "/")).lower()
    if not base:
        return None
    for n in zf.namelist():
        if n.lower().endswith(base):
            return n
    return None
