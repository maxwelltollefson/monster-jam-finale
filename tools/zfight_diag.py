#!/usr/bin/env python3
"""Numerical z-fighting diagnostic for the game's GLB assets.

Reads every GLB with a hand-rolled GLB/glTF reader (struct + numpy, no deps) and reports,
per file, every pair of *different* glTF mesh nodes whose triangles are

  * coplanar within --sep metres (default 1 mm), and
  * overlapping in area by more than --min-overlap fraction (default 20 %).

Two classes are distinguished:
  DUPLICATE  identical geometry (same POSITION accessor bytes, or the same triangle soup
             after transform) -> the whole mesh is redundant, delete it.
  OVERLAY    >= 90 % of the smaller mesh's area is covered by the other while both sit on
             (nearly) the same plane -> a decal / trim / bolt / lens layer; push out or drop.
  PARTIAL    between min-overlap and 90 % -> coplanar panels that share a border region.

Usage:
  python3 tools/zfight_diag.py                      # all asset families under public/assets/models
  python3 tools/zfight_diag.py --only body          # only paths containing "body"
  python3 tools/zfight_diag.py --out tools/zfight_report.txt
"""
import argparse
import glob
import hashlib
import json
import os
import struct
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
MODELS = os.path.join(ROOT, "public", "assets", "models")

# --------------------------------------------------------------------------- GLB reader
COMP = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2),
        5125: ("I", 4), 5126: ("f", 4)}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


class Glb:
    def __init__(self, path):
        self.path = path
        with open(path, "rb") as fh:
            data = fh.read()
        magic, version, total = struct.unpack("<4sII", data[:12])
        if magic != b"glTF":
            raise ValueError("not a GLB: " + path)
        self.bytes = len(data)
        off, self.js, self.bin = 12, None, b""
        while off + 8 <= total:
            clen, ctype = struct.unpack("<I4s", data[off:off + 8])
            chunk = data[off + 8:off + 8 + clen]
            if ctype == b"JSON":
                self.js = json.loads(chunk.decode("utf-8"))
            elif ctype[:3] == b"BIN":
                self.bin = chunk
            off += 8 + clen + ((4 - clen % 4) % 4 if clen % 4 else 0)

    # -- accessor -> numpy array -------------------------------------------
    def raw(self, idx):
        a = self.js["accessors"][idx]
        bv = self.js["bufferViews"][a["bufferView"]]
        fmt, size = COMP[a["componentType"]]
        n = NCOMP[a["type"]]
        start = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        stride = bv.get("byteStride") or size * n
        count = a["count"]
        if stride == size * n:
            arr = np.frombuffer(self.bin, dtype=np.dtype("<" + fmt),
                                count=count * n, offset=start)
            return arr.reshape(count, n)
        out = np.empty((count, n), dtype=np.dtype("<" + fmt))
        for i in range(count):
            out[i] = np.frombuffer(self.bin, dtype=np.dtype("<" + fmt),
                                   count=n, offset=start + i * stride)
        return out

    def floats(self, idx):
        a = self.js["accessors"][idx]
        raw = self.raw(idx)
        out = raw.astype(np.float64)
        if a.get("normalized"):
            ct = a["componentType"]
            div = {5121: 255.0, 5123: 65535.0, 5120: 127.0, 5122: 32767.0}.get(ct, 1.0)
            out = out / div
        return out

    def pos_hash(self, prim):
        """Hash of the POSITION accessor's raw bytes (dedupe key)."""
        pi = prim.get("attributes", {}).get("POSITION")
        if pi is None:
            return None
        a = self.js["accessors"][pi]
        bv = self.js["bufferViews"][a["bufferView"]]
        fmt, size = COMP[a["componentType"]]
        n = NCOMP[a["type"]]
        start = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        ln = a["count"] * size * n
        return hashlib.sha1(self.bin[start:start + ln]).hexdigest()


def node_matrices(js):
    """depth-first world matrices for every node -> list of (node_index, matrix)."""
    out = {}
    nodes = js.get("nodes", [])
    ident = np.eye(4)

    def local(n):
        if "matrix" in n:
            return np.array(n["matrix"], dtype=np.float64).reshape(4, 4).T
        m = np.eye(4)
        if "scale" in n:
            m = np.diag(list(n["scale"]) + [1.0]) @ m
        if "rotation" in n:
            x, y, z, w = n["rotation"]
            r = np.array([
                [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0],
                [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0],
                [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0],
                [0, 0, 0, 1]])
            m = r @ m
        if "translation" in n:
            t = np.eye(4)
            t[:3, 3] = n["translation"]
            m = t @ m
        return m

    def walk(i, parent):
        n = nodes[i]
        w = parent @ local(n)
        out[i] = w
        for c in n.get("children", []):
            walk(c, w)

    for scene in js.get("scenes", []):
        for r in scene.get("nodes", []):
            walk(r, ident)
    return out


class Part:
    """One glTF mesh-primitive instance placed in world space."""
    __slots__ = ("name", "node", "material", "tris", "hash", "n_tris", "area")

    def __init__(self):
        self.tris = None
        self.n_tris = 0
        self.area = 0.0


def load_parts(path, sample=None, seed=1234):
    g = Glb(path)
    js = g.js
    mats = js.get("materials", [])
    world = node_matrices(js)
    parts = []
    rng = np.random.default_rng(seed)
    for ni, n in enumerate(js.get("nodes", [])):
        mi = n.get("mesh")
        if mi is None:
            continue
        M = world.get(ni, np.eye(4))
        mesh = js["meshes"][mi]
        for pi, prim in enumerate(mesh.get("primitives", [])):
            p = Part()
            base = n.get("name") or mesh.get("name") or ("mesh%d_%d" % (mi, pi))
            p.node = ni
            p.name = base if len(mesh["primitives"]) == 1 else "%s#%d" % (base, pi)
            mat = prim.get("material")
            p.material = mats[mat].get("name", "mat%d" % mat) if mat is not None else "<none>"
            if "attributes" not in prim or "POSITION" not in prim["attributes"]:
                continue
            pos = g.floats(prim["attributes"]["POSITION"])
            if "indices" in prim:
                idx = g.raw(prim["indices"]).reshape(-1).astype(np.int64)
            else:
                idx = np.arange(len(pos), dtype=np.int64)
            idx = idx[: (len(idx) // 3) * 3].reshape(-1, 3)
            if len(idx) == 0:
                continue
            # world transform
            w = pos @ M[:3, :3].T + M[:3, 3]
            tris = w[idx]
            p.n_tris = len(tris)
            p.hash = (g.pos_hash(prim), tuple(np.round(M.flatten(), 6)))
            if sample and p.n_tris > sample:
                sel = rng.choice(p.n_tris, size=sample, replace=False)
                tris = tris[sel]
            p.tris = tris.astype(np.float64)
            v0 = p.tris[:, 1] - p.tris[:, 0]
            v1 = p.tris[:, 2] - p.tris[:, 0]
            cr = np.cross(v0, v1)
            ln = np.linalg.norm(cr, axis=1)
            p.area = float(ln.sum() * 0.5)
            parts.append(p)
    return g, parts


# --------------------------------------------------------------------------- geometry
def tri_normals(tris):
    cr = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    ln = np.linalg.norm(cr, axis=1)
    safe = np.where(ln > 1e-14, ln, 1.0)
    return cr / safe[:, None], ln


def clip_poly_area(subject, clip):
    """Sutherland-Hodgman: area of convex polygon `subject` clipped by convex `clip` (both
    lists of (x,y) in CCW order)."""
    def area(p):
        s = 0.0
        for i in range(len(p)):
            x1, y1 = p[i]
            x2, y2 = p[(i + 1) % len(p)]
            s += x1 * y2 - x2 * y1
        return s * 0.5

    def inside(p, a, b):
        return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) >= 0

    def inter(p, q, a, b):
        x1, y1 = p
        x2, y2 = q
        x3, y3 = a
        x4, y4 = b
        d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
        if abs(d) < 1e-30:
            return q
        t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))

    out = list(subject)
    for i in range(len(clip)):
        a, b = clip[i], clip[(i + 1) % len(clip)]
        inp, out = out, []
        if not inp:
            break
        s = inp[-1]
        for e in inp:
            if inside(e, a, b):
                if not inside(s, a, b):
                    out.append(inter(s, e, a, b))
                out.append(e)
            elif inside(s, a, b):
                out.append(inter(s, e, a, b))
            s = e
    if len(out) < 3:
        return 0.0
    return abs(area(out))


def ccw2(pts):
    a = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        a += x1 * y2 - x2 * y1
    return pts if a >= 0 else pts[::-1]


def basis(n):
    n = n / (np.linalg.norm(n) + 1e-30)
    a = np.array([1.0, 0, 0]) if abs(n[0]) < 0.9 else np.array([0, 1.0, 0])
    u = np.cross(n, a)
    u /= np.linalg.norm(u) + 1e-30
    v = np.cross(n, u)
    return u, v


class Grid:
    """Uniform grid hash over triangle AABBs."""
    def __init__(self, cell):
        self.cell = cell
        self.map = {}

    def keys(self, tris):
        lo = tris.min(axis=1)
        hi = tris.max(axis=1)
        c = self.cell
        i0 = np.floor(lo / c).astype(np.int64)
        i1 = np.floor(hi / c).astype(np.int64)
        out = np.empty(len(tris), dtype=object)
        for i in range(len(tris)):
            rng = [(i0[i, d], i1[i, d]) for d in range(3)]
            ks = []
            for x in range(rng[0][0], rng[0][1] + 1):
                for y in range(rng[1][0], rng[1][1] + 1):
                    for z in range(rng[2][0], rng[2][1] + 1):
                        ks.append((x, y, z))
            out[i] = ks
        return out, i0, i1

    def build(self, tris):
        keys, i0, i1 = self.keys(tris)
        for i, ks in enumerate(keys):
            for k in ks:
                self.map.setdefault(k, []).append(i)
        return i0, i1


def part_bbox(tris):
    return tris.reshape(-1, 3).min(axis=0), tris.reshape(-1, 3).max(axis=0)


def compare(pa, pb, tol, min_ratio, cell=0.02, max_pairs=4_000_000):
    """Return (inter_area, area_a, area_b, mean_sep, best_ratio, n_matches)."""
    la, _ = tri_normals(pa.tris)
    lb, _ = tri_normals(pb.tris)
    ga, gb = Grid(cell), Grid(cell)
    ga.build(pa.tris)
    gb.build(pb.tris)
    keys_a = set(ga.map.keys()) & set(gb.map.keys())
    tested = set()
    inter_total = 0.0
    sep_sum = 0.0
    n_match = 0
    best = 0.0
    budget = max_pairs
    for k in keys_a:
        ia = ga.map[k]
        ib = gb.map[k]
        for i in ia:
            for j in ib:
                if (i, j) in tested:
                    continue
                tested.add((i, j))
                budget -= 1
                if budget <= 0:
                    break
                na, nb = la[i], lb[j]
                if abs(float(na.dot(nb))) < 0.94:
                    continue
                ta, tb = pa.tris[i], pb.tris[j]
                da = (tb - ta[0]) @ na
                db = (ta - tb[0]) @ nb
                sep = max(np.abs(da).max(), np.abs(db).max())
                if sep > tol:
                    continue
                n = na if na.sum() >= 0 else -na
                u, v = basis(n)
                A = ccw2([(float(p.dot(u)), float(p.dot(v))) for p in ta])
                B = ccw2([(float(p.dot(u)), float(p.dot(v))) for p in tb])
                ar = clip_poly_area(A, B)
                if ar <= 1e-9:
                    continue
                area_a = 0.5 * float(np.linalg.norm(np.cross(ta[1] - ta[0], ta[2] - ta[0])))
                area_b = 0.5 * float(np.linalg.norm(np.cross(tb[1] - tb[0], tb[2] - tb[0])))
                mina = min(area_a, area_b)
                if mina <= 1e-12:
                    continue
                r = ar / mina
                if r < 0.05:
                    continue
                inter_total += ar
                sep_sum += sep
                n_match += 1
                best = max(best, r)
            if budget <= 0:
                break
        if budget <= 0:
            break
    mean_sep = (sep_sum / n_match) if n_match else 0.0
    return inter_total, sep_sum, mean_sep, best, n_match


# --------------------------------------------------------------------------- driver
def analyse_file(path, tol, min_overlap, sample, verbose=False):
    g, parts = load_parts(path, sample=sample)
    js = g.js
    rows = []
    dups = []
    # --- duplicate detection: same POSITION bytes (or same tri-count+norms+bbox)
    seen = {}
    for p in parts:
        key = p.hash[0] if p.hash else None
        if key is None:
            continue
        seen.setdefault(key, []).append(p)
    for key, group in seen.items():
        if len(group) > 1:
            names = [x.name for x in group]
            dups.append((names[0], names[1:], "identical POSITION bytes"))
    # --- bounding boxes
    bb = [part_bbox(p.tris) for p in parts]
    pairs = []
    for i in range(len(parts)):
        for j in range(i + 1, len(parts)):
            a0, a1 = bb[i]
            b0, b1 = bb[j]
            if np.any(a1 < b0 - 1e-4) or np.any(b1 < a0 - 1e-4):
                continue
            vol = np.prod(np.maximum(0.0, np.minimum(a1, b1) - np.maximum(a0, b0)))
            pairs.append((i, j, float(vol)))
    pairs.sort(key=lambda t: -t[2])
    for i, j, vol in pairs:
        pa, pb = parts[i], parts[j]
        inter, sep_sum, mean_sep, best, n_match = compare(pa, pb, tol, min_overlap)
        if n_match == 0:
            continue
        denom = min(pa.area, pb.area)
        if denom <= 0:
            continue
        pct = 100.0 * inter / denom
        if pct < min_overlap * 100:
            continue
        same_hash = pa.hash and pb.hash and pa.hash[0] == pb.hash[0]
        if same_hash and pa.hash[1] == pb.hash[1]:
            cls = "DUPLICATE"
        elif pct >= 90.0:
            cls = "OVERLAY"
        elif pct >= 60.0:
            cls = "OVERLAY?"
        else:
            cls = "PARTIAL"
        rows.append(dict(a=pa.name, b=pb.name, mat_a=pa.material, mat_b=pb.material,
                         pct=pct, sep_mm=mean_sep * 1000.0, cls=cls,
                         tris_a=pa.n_tris, tris_b=pb.n_tris, best=best * 100.0))
    rows.sort(key=lambda r: -r["pct"])
    return g, parts, dups, rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--out", default=os.path.join(HERE, "zfight_report.txt"))
    ap.add_argument("--sep", type=float, default=1.0, help="coplanar tolerance, mm")
    ap.add_argument("--min-overlap", type=float, default=0.20)
    ap.add_argument("--sample", type=int, default=6000)
    ap.add_argument("--cell", type=float, default=0.02)
    args = ap.parse_args()

    files = []
    for pat in ("trucks/*/body.glb", "tires/*.glb", "cookies/*.glb", "track/*.glb"):
        files += sorted(glob.glob(os.path.join(MODELS, pat)))
    if args.only:
        files = [f for f in files if args.only in f.replace("\\", "/")]
    lines = []
    lines.append("z-fight diagnostic  (coplanar tol %.2f mm, min area overlap %.0f%%, sample %d tris/prim)"
                 % (args.sep, args.min_overlap * 100, args.sample))
    lines.append("=" * 150)
    total_issues = 0
    for path in files:
        rel = os.path.relpath(path, ROOT).replace("\\", "/")
        try:
            g, parts, dups, rows = analyse_file(path, args.sep / 1000.0, args.min_overlap,
                                                args.sample)
        except Exception as exc:
            lines.append("!! %s : %s" % (rel, exc))
            continue
        ntris = sum(p.n_tris for p in parts)
        lines.append("")
        lines.append("### %s   (%d bytes, %d prims, %d tris, %d materials)"
                     % (rel, os.path.getsize(path), len(parts), ntris,
                        len(g.js.get("materials", []))))
        if dups:
            lines.append("  DUPLICATE GEOMETRY (identical POSITION buffer):")
            for first, others, why in dups:
                lines.append("    keep %-52s drop %s  [%s]" % (first, ", ".join(others), why))
        if not rows:
            lines.append("  no coplanar overlapping pairs >= %.0f%%" % (args.min_overlap * 100))
        else:
            lines.append("  %-9s %-46s %-46s %8s %10s %7s"
                         % ("CLASS", "mesh A", "mesh B", "overlap%", "sep mm", "best%"))
            for r in rows:
                lines.append("  %-9s %-46s %-46s %7.1f%% %9.3f %6.1f%%"
                             % (r["cls"], r["a"][:46], r["b"][:46], r["pct"], r["sep_mm"],
                                r["best"]))
            total_issues += len(rows)
    lines.append("")
    lines.append("TOTAL suspicious mesh pairs: %d across %d files" % (total_issues, len(files)))
    txt = "\n".join(lines)
    with open(args.out, "w", encoding="utf-8") as fh:
        fh.write(txt + "\n")
    print(txt)
    print("\nwrote " + args.out)


if __name__ == "__main__":
    main()
