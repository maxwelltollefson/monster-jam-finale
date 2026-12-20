"""Decode a BeamNG compiled Torque shape (*.cached.dts == ".cdae" v31) to geometry.

Format (documented: https://documentation.beamng.com/modding/file_formats/cdae/ ;
every layout detail below was confirmed against the real files with --probe):

    u32   version           (version & 0xFF == 31; upper 16 bits = exporter version)
    u32   headerSize        size of the msgpack header that follows
    bytes msgpack header    {info, compression, bodysize, objectNames[]}
    bytes body              zstd frame (header["compression"]) holding a *msgpack token
                            stream* (not one map): shape scalars, a fixed run of
                            pack_vector records, the string table, the mesh table,
                            the sequence table and the material list.

pack_vector = int32 count, int32 elementSize, msgpack bin[count * elementSize].

Usage:
    python tools/dts_to_glb.py --probe <file.dts>              structure tree + evidence
    python tools/dts_to_glb.py --mesh  <file.dts> <out.npz>    decoded geometry for Blender

The Blender conversion (materials, livery skin, 5.18 m normalisation, z-fight culling) is
tools/convert_trucks.py, which consumes the --mesh npz.
"""
import json
import os
import struct
import sys

import numpy as np

try:
    import msgpack
except ImportError:                                    # pragma: no cover
    raise SystemExit("pip install msgpack (and zstandard for compressed shapes)")

SM_VERSION = 31
MESH_STANDARD, MESH_SKIN, MESH_DECAL, MESH_SORTED, MESH_NULL = 0, 1, 2, 3, 4
MESH_TYPE_NAMES = {0: "StandardMesh", 1: "SkinMesh", 2: "DecalMesh", 3: "SortedMesh",
                   4: "NullMesh"}

# TSShape::write order of the shape-level packed vectors.
SHAPE_VECTORS = (
    "nodes", "objects",
    "subShapeFirstNode", "subShapeFirstObject",
    "subShapeNumNodes", "subShapeNumObjects",
    "defaultRotations", "defaultTranslations",
    "nodeRotations", "nodeTranslations", "nodeUniformScales",
    "nodeAlignedScales", "nodeArbitraryScaleFactors", "nodeArbitraryScaleRots",
    "groundTranslations", "groundRotations",
    "objectStates", "triggers", "details",
)
# TSShape::Mesh packed vectors, in writer order (confirmed by --probe).
MESH_VECTORS = ("verts", "tverts", "tverts2", "colors", "norms", "encodedNorms",
                "primitives", "indices", "tangents")

# primitive record = 3 x int32: (firstIndex, indexCount, 0x20000000 | materialIndex)
PRIM_MATERIAL_MASK = 0x0FFFFFFF
PRIM_FLAG_MASK = 0xF0000000

# --------------------------------------------------------------------------- #
# UV convention: Torque/BeamNG `tverts` are in DirectX texture space, V = 0 is the TOP of the
# image.  Blender and glTF put V = 0 at the BOTTOM, and tools/convert_trucks.py writes these
# UVs straight into a Blender UV loop (the glTF exporter then emits v_gltf = 1 - v_blender),
# so the decoded V has to be flipped HERE, at the source.
#
# Measured, not assumed (see the UV-overlay probe): overlay the UV triangles of the body
# material on the body's OWN colour atlas (BM_Body_*_b.color.dds - painted panel islands on
# pure black) and count how much UV-covered texel area lands on paint:
#     V flipped : 1948 Willys 99.0 %, 1950 Chevy 95.1 %, 1951 Ford .dae control 98.1 %
#     V verbatim: 1948 Willys 69.3 %, 1950 Chevy 76.7 %
# Verbatim, every panel samples the atlas upside-down - offset/stretched instead of the
# island painted for it (roof picks up the flame skirt, the rear quarter picks up the skin's
# glow blob), which is the "texture scaled wrong" look.  The .dae route does not need this:
# Blender's Collada importer already yields OpenGL-convention UVs (98.1 % painted, unflipped).
# --------------------------------------------------------------------------- #
FLIP_TVERT_V = True


# --------------------------------------------------------------------------- #
# msgpack token stream
# --------------------------------------------------------------------------- #
class Reader:
    """Sequential msgpack token reader over the decoded body."""

    def __init__(self, data):
        self.data = data
        self.pos = 0
        self.seek(0)

    def seek(self, pos):
        # msgpack streams cannot rewind: rebuild the unpacker on the remaining slice
        self.u = msgpack.Unpacker(raw=True, strict_map_key=False, max_buffer_size=1 << 31)
        self.u.feed(self.data[pos:])
        self.pos = pos

    def next(self):
        obj = next(self.u)
        self.pos = self.u.tell()
        return obj

    def done(self):
        return self.pos >= len(self.data)


class PackedVector:
    """int32 count, int32 elementSize, msgpack bin[count * elementSize]."""

    __slots__ = ("count", "elem_size", "raw")

    def __init__(self, count, elem_size, raw):
        self.count = count
        self.elem_size = elem_size
        self.raw = raw

    @property
    def ok(self):
        return len(self.raw) == self.count * self.elem_size

    def f32(self, ncomp):
        if self.count == 0:
            return np.zeros((0, ncomp), dtype=np.float32)
        a = np.frombuffer(self.raw, dtype="<f4")
        if a.size != self.count * ncomp:
            raise ValueError("vector of %d x %d floats has %d values"
                             % (self.count, ncomp, a.size))
        return a.reshape(self.count, ncomp).astype(np.float32, copy=False)

    def i32(self):
        if self.count == 0:
            return np.zeros((0,), dtype=np.int32)
        return np.frombuffer(self.raw, dtype="<i4").astype(np.int32, copy=True)

    def summary(self):
        s = "count=%-7d elem=%-4d bytes=%-9d %s" % (self.count, self.elem_size,
                                                   len(self.raw),
                                                   "OK" if self.ok else "SIZE-MISMATCH")
        if self.count and self.ok and self.elem_size in (4, 8, 12, 16):
            f = np.frombuffer(self.raw, dtype="<f4")[:6]
            i = np.frombuffer(self.raw, dtype="<i4")[:6]
            s += "  f32[%s] i32[%s]" % (" ".join("%.4g" % v for v in f),
                                        " ".join("%d" % v for v in i))
        return s


def read_packed(r, name):
    count = int(r.next())
    elem = int(r.next())
    raw = r.next()
    if not isinstance(raw, (bytes, bytearray)):
        raise SystemExit("%s: expected a bin blob after count=%d elem=%d, got %s"
                         % (name, count, elem, type(raw).__name__))
    pv = PackedVector(count, elem, bytes(raw))
    return pv


def read_float_tuple(r, n):
    """center/bounds are written as one msgpack array of n floats (accept scalars too)."""
    tok = r.next()
    if isinstance(tok, (list, tuple)):
        return [float(v) for v in tok]
    out = [float(tok)]
    while len(out) < n:
        out.append(float(r.next()))
    return out


def read_str(tok):
    return tok.decode("utf-8", "replace") if isinstance(tok, (bytes, bytearray)) else str(tok)


# --------------------------------------------------------------------------- #
# file / header
# --------------------------------------------------------------------------- #
def read_header(data):
    version, header_size = struct.unpack("<II", data[:8])
    if (version & 0xFF) != SM_VERSION:
        raise SystemExit("not a v31 shape (version word 0x%08X)" % version)
    hdr = msgpack.unpackb(data[8:8 + header_size], raw=True, strict_map_key=False)
    body = data[8 + header_size:]
    hdr_plain = {}
    for k, v in hdr.items():
        kk = read_str(k)
        if kk == "objectNames":
            continue
        hdr_plain[kk] = read_str(v) if isinstance(v, (bytes, bytearray)) else v
    if hdr.get(b"compression"):
        try:
            import zstandard as zstd
        except ImportError:
            raise SystemExit("this shape's body is a zstd frame: pip install zstandard")
        with zstd.ZstdDecompressor().stream_reader(body) as rdr:
            body = rdr.read()
    return {"version": version, "exporter": version >> 16, "headerSize": header_size,
            "header": hdr_plain,
            "objectNames": [read_str(n) for n in hdr.get(b"objectNames", [])],
            "body": body}


# --------------------------------------------------------------------------- #
# shape decode
# --------------------------------------------------------------------------- #
def parse_meshes(r):
    total = int(r.next())
    meshes = []
    for mi in range(total):
        mtype = int(r.next())
        m = {"index": mi, "type": mtype}
        if mtype == MESH_NULL:
            meshes.append(m)
            continue
        m["numFrames"] = int(r.next())
        m["numMatFrames"] = int(r.next())
        m["parentMesh"] = int(r.next())
        m["bounds"] = read_float_tuple(r, 6)
        m["center"] = read_float_tuple(r, 3)
        m["radius"] = float(r.next())
        for vname in MESH_VECTORS:
            m[vname] = read_packed(r, "mesh%d.%s" % (mi, vname))
        m["vertsPerFrame"] = int(r.next())
        m["meshFlags"] = int(r.next())
        if mtype == MESH_SKIN:
            if m["parentMesh"] < 0:
                m["initialVerts"] = read_packed(r, "skin.initialVerts")
                m["initialNorms"] = read_packed(r, "skin.initialNorms")
            m["initialTransforms"] = read_packed(r, "skin.initialTransforms")
            if m["parentMesh"] < 0:
                for k in ("vertexIndex", "boneIndex", "weight", "nodeIndex"):
                    m[k] = read_packed(r, "skin." + k)
        meshes.append(m)
    return meshes


def parse_sequences(r):
    nseq = int(r.next())
    out = []
    for _ in range(nseq):
        nameIndex = int(r.next())
        flags = int(r.next())
        numKeyframes = int(r.next())
        rest = [r.next() for _ in range(12)]          # duration .. toolBegin
        matters = [r.next() for _ in range(6)]        # 6 TSIntegerSets
        out.append({"nameIndex": nameIndex, "flags": flags,
                    "numKeyframes": numKeyframes, "fields": rest, "matters": matters})
    return out


def parse_materials(r):
    """Material list: name, flags, index, reflectanceMap, bumpMap, detailScale,
    reflectionAmount (6 values after the name - confirmed by --probe)."""
    nmat = int(r.next())
    out = []
    for _ in range(nmat):
        name = read_str(r.next())
        flags = int(r.next())
        index = int(r.next())
        reflectance, bump = r.next(), r.next()
        detailScale, reflectionAmount = r.next(), r.next()
        out.append({"name": name, "flags": flags, "index": index,
                    "reflectanceMap": reflectance, "bumpMap": bump,
                    "detailScale": detailScale, "reflectionAmount": reflectionAmount})
    return out


def parse_shape(path):
    """Decode the whole shape.  Returns a plain dict (arrays stay as PackedVector)."""
    data = open(path, "rb").read()
    hd = read_header(data)
    r = Reader(hd["body"])
    info = {"file": os.path.basename(path), "bytes": len(data),
            "versionWords": "0x%08X" % hd["version"], "exporter": hd["exporter"],
            "headerSize": hd["headerSize"], "header": hd["header"],
            "objectNames": hd["objectNames"], "bodyBytes": len(hd["body"])}
    info["mSmallestVisibleSize"] = r.next()
    info["mSmallestVisibleDL"] = r.next()
    info["radius"] = float(r.next())
    info["tubeRadius"] = float(r.next())
    info["center"] = read_float_tuple(r, 3)
    info["bounds"] = read_float_tuple(r, 6)
    info["vectors"] = {name: read_packed(r, name) for name in SHAPE_VECTORS}
    nnames = int(r.next())
    info["names"] = [read_str(r.next()) for _ in range(nnames)]
    info["meshes"] = parse_meshes(r)
    info["sequences"] = parse_sequences(r)
    info["materials"] = parse_materials(r)
    info["consumed"] = r.pos
    return info


# --------------------------------------------------------------------------- #
# geometry extraction
# --------------------------------------------------------------------------- #
def mesh_geometry(mesh, num_materials):
    """Triangle soup for one TSShape::Mesh.

    Returns dict(pos, nrm, uv, tri, tri_mat) or None when the mesh is empty.
    """
    verts = mesh["verts"]
    n = verts.count
    if n == 0 or mesh["indices"].count == 0 or mesh["primitives"].count == 0:
        return None
    pos = verts.f32(3)
    nrm = mesh["norms"].f32(3) if mesh["norms"].count == n else None
    uv = mesh["tverts"].f32(2) if mesh["tverts"].count == n else None
    if uv is not None and FLIP_TVERT_V:
        # DirectX texture space -> OpenGL/Blender/glTF convention (see FLIP_TVERT_V above).
        uv = np.array(uv, dtype=np.float32, copy=True)
        uv[:, 1] = 1.0 - uv[:, 1]
    idx = mesh["indices"].i32()
    prim = mesh["primitives"].i32()
    if prim.size % 3:
        raise SystemExit("mesh %d: primitive vector is %d int32s (not a multiple of 3)"
                         % (mesh["index"], prim.size))
    prim = prim.reshape(-1, 3)

    tris = []
    tri_mat = []
    for start, count, mat_field in prim:
        mat_index = int(mat_field) & PRIM_MATERIAL_MASK
        if start < 0 or count < 0 or start + count > idx.size:
            raise SystemExit("mesh %d: primitive (start=%d, count=%d) outside indices[%d]"
                             % (mesh["index"], start, count, idx.size))
        if count % 3:
            raise SystemExit("mesh %d: primitive index count %d is not a multiple of 3"
                             % (mesh["index"], count))
        chunk = idx[start:start + count].reshape(-1, 3)
        tris.append(chunk)
        tri_mat.append(np.full(chunk.shape[0], mat_index, dtype=np.int32))
    tri = np.concatenate(tris) if tris else np.zeros((0, 3), dtype=np.int32)
    tri_mat = np.concatenate(tri_mat) if tri_mat else np.zeros((0,), dtype=np.int32)
    if tri.size and (tri.min() < 0 or tri.max() >= n):
        raise SystemExit("mesh %d: index out of range (max %d, %d verts)"
                         % (mesh["index"], int(tri.max()), n))
    if tri_mat.size and (tri_mat.min() < 0 or (num_materials and tri_mat.max() >= num_materials)):
        raise SystemExit("mesh %d: material index out of range (max %d, %d materials)"
                         % (mesh["index"], int(tri_mat.max()), num_materials))
    # Torque/BeamNG store front faces CLOCKWISE (DirectX); glTF/OpenGL is counter-clockwise.
    # Measured on every triangle of every mesh: the cross-product normal of the stored index
    # order is ANTI-parallel to the shape's own vertex normals (mean dot -0.99), so the index
    # order is reversed here - after this the winding, the vertex normals and the painted
    # (BM_Body) outer face all agree.
    if tri.size:
        tri = np.ascontiguousarray(tri[:, ::-1])
    if nrm is None:
        nrm = vertex_normals(pos, tri)
    if uv is None:
        uv = np.zeros((n, 2), dtype=np.float32)
    return {"pos": pos, "nrm": nrm, "uv": uv, "tri": tri, "tri_mat": tri_mat}


def vertex_normals(pos, tri):
    nrm = np.zeros_like(pos, dtype=np.float64)
    if tri.size:
        a = pos[tri[:, 0]]
        b = pos[tri[:, 1]]
        c = pos[tri[:, 2]]
        fn = np.cross(b - a, c - a)
        for k in range(3):
            np.add.at(nrm, tri[:, k], fn)
    ln = np.linalg.norm(nrm, axis=1)
    good = ln > 1e-12
    nrm[good] /= ln[good, None]
    return nrm.astype(np.float32)


def object_name_for(info, mesh_index):
    names = info["objectNames"]
    return names[mesh_index] if mesh_index < len(names) else "mesh%03d" % mesh_index


def all_geometry(info):
    out = []
    for m in info["meshes"]:
        if m["type"] == MESH_NULL:
            continue
        g = mesh_geometry(m, len(info["materials"]))
        if g is None:
            continue
        g["name"] = object_name_for(info, m["index"])
        g["mesh_index"] = m["index"]
        g["mesh_type"] = m["type"]
        g["bounds"] = m["bounds"]
        g["radius"] = m["radius"]
        out.append(g)
    return out


# --------------------------------------------------------------------------- #
# outputs
# --------------------------------------------------------------------------- #
def probe(path):
    info = parse_shape(path)
    print("=" * 104)
    print("FILE        %s  (%d bytes)" % (info["file"], info["bytes"]))
    print("version     %s   shape v%d   exporter v%d   headerSize=%d"
          % (info["versionWords"], 31, info["exporter"], info["headerSize"]))
    print("header      %s" % json.dumps(info["header"], default=str)[:300])
    print("objectNames (%d)" % len(info["objectNames"]))
    for i, n in enumerate(info["objectNames"]):
        print("    [%2d] %s" % (i, n))
    print("body        %d bytes after zstd" % info["bodyBytes"])
    print("-" * 104)
    print("SHAPE SCALARS")
    print("  mSmallestVisibleSize=%r  mSmallestVisibleDL=%r  radius=%r  tubeRadius=%r"
          % (info["mSmallestVisibleSize"], info["mSmallestVisibleDL"],
             info["radius"], info["tubeRadius"]))
    print("  center=%s" % [round(v, 4) for v in info["center"]])
    print("  bounds=%s" % [round(v, 4) for v in info["bounds"]])
    print("-" * 104)
    print("SHAPE-LEVEL PACKED VECTORS (int32 count / int32 elemSize / bin[count*elemSize])")
    for name in SHAPE_VECTORS:
        print("  %-28s %s" % (name, info["vectors"][name].summary()))
    print("-" * 104)
    print("STRING TABLE (%d)" % len(info["names"]))
    for i, n in enumerate(info["names"]):
        print("    [%2d] %s" % (i, n))
    print("-" * 104)
    print("MATERIALS (%d)   [name, flags, index]" % len(info["materials"]))
    for m in info["materials"]:
        print("    idx=%-2d flags=0x%-4x %s" % (m["index"], m["flags"], m["name"]))
    print("-" * 104)
    print("MESH TABLE (%d entries)" % len(info["meshes"]))
    tot_tris = 0
    for m in info["meshes"]:
        if m["type"] == MESH_NULL:
            print("  mesh %-3d %s" % (m["index"], MESH_TYPE_NAMES[4]))
            continue
        g = mesh_geometry(m, len(info["materials"]))
        tris = 0 if g is None else len(g["tri"])
        tot_tris += tris
        mats = "" if g is None else ",".join(
            "mat%d x%d" % (int(k), int((g["tri_mat"] == k).sum()))
            for k in np.unique(g["tri_mat"]))
        print("  mesh %-3d %-12s frames=%d matFrames=%d parent=%d vpf=%-6d tris=%-7d  %s"
              % (m["index"], MESH_TYPE_NAMES[m["type"]], m["numFrames"], m["numMatFrames"],
                 m["parentMesh"], m["vertsPerFrame"], tris, mats))
        print("      %s  ->  %s" % (object_name_for(info, m["index"]),
                                    "  ".join(["verts: " + m["verts"].summary(),
                                               "tverts: " + m["tverts"].summary()])))
        print("      %s  ->  %s" % ("", "  ".join(["norms: " + m["norms"].summary(),
                                                 "primitives: " + m["primitives"].summary(),
                                                 "indices: " + m["indices"].summary()])))
        if m["primitives"].count:
            p = m["primitives"].i32().reshape(-1, 3)
            pr = ["(start=%d, count=%d, flag=0x%x, mat=%d)"
                  % (s, c, int(f) & PRIM_FLAG_MASK, int(f) & PRIM_MATERIAL_MASK)
                  for s, c, f in p[:6]]
            print("      primitives: %s" % " ".join(pr))
        print("      bounds %s center %s radius %.3f"
              % ([round(v, 3) for v in m["bounds"]], [round(v, 3) for v in m["center"]],
                 m["radius"]))
    print("  TOTAL TRIANGLES = %d" % tot_tris)
    print("-" * 104)
    print("SEQUENCES (%d)" % len(info["sequences"]))
    for s in info["sequences"]:
        nm = info["names"][s["nameIndex"]] if s["nameIndex"] < len(info["names"]) else "?"
        print("    name=%s flags=%d keys=%d" % (nm, s["flags"], s["numKeyframes"]))
    print("BODY CONSUMED %d / %d bytes" % (info["consumed"], info["bodyBytes"]))
    return info


def export_npz(path, out):
    """Write every mesh to a .npz that tools/convert_trucks.py loads inside Blender."""
    info = parse_shape(path)
    geos = all_geometry(info)
    arrs = {}
    meta = {"file": info["file"], "objectNames": info["objectNames"],
            "materials": [m["name"] for m in info["materials"]],
            "materialFlags": [m["flags"] for m in info["materials"]],
            "bounds": info["bounds"], "center": info["center"],
            "radius": info["radius"], "meshes": []}
    total = 0
    for i, g in enumerate(geos):
        k = "m%03d" % i
        arrs[k + "_pos"] = g["pos"]
        arrs[k + "_nrm"] = g["nrm"]
        arrs[k + "_uv"] = g["uv"]
        arrs[k + "_tri"] = g["tri"]
        arrs[k + "_mat"] = g["tri_mat"]
        meta["meshes"].append({"key": k, "name": g["name"], "meshIndex": g["mesh_index"],
                               "meshType": g["mesh_type"], "verts": int(len(g["pos"])),
                               "tris": int(len(g["tri"])),
                               "materials": sorted(int(v) for v in np.unique(g["tri_mat"])),
                               "bounds": g["bounds"], "radius": g["radius"]})
        total += len(g["tri"])
    meta["tris"] = int(total)
    arrs["meta"] = np.array(json.dumps(meta))
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    np.savez_compressed(out, **arrs)
    print("wrote %s: %d objects, %d verts, %d tris, materials %s"
          % (out, len(geos), sum(len(g["pos"]) for g in geos), total,
             ", ".join(meta["materials"])))
    return meta


def main(argv):
    if len(argv) < 2:
        raise SystemExit(__doc__)
    if argv[0] == "--probe":
        probe(argv[1])
    elif argv[0] == "--mesh":
        export_npz(argv[1], argv[2])
    else:
        raise SystemExit("unknown mode %r\n%s" % (argv[0], __doc__))


if __name__ == "__main__":
    main(sys.argv[1:])
