#!/usr/bin/env python3
"""Classify coincident triangle twins between the material slots of a multi-primitive node.

For every glTF node carrying >1 primitive, match triangles of primitive i against j by vertex
proximity and report, per (material_i, material_j) pair:

  OPPOSITE  the twin has the reversed winding  -> a two-sided shell authored as two coincident
            faces (outer painted / inner fibreglass).  Killed by backface culling, NOT by deleting.
  SAME      the twin has the same winding       -> a true duplicate face.  Delete one.
"""
import glob
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from zfight_diag import Glb  # noqa: E402


def prim_tris(g, prim):
    pos = g.floats(prim["attributes"]["POSITION"])
    idx = g.raw(prim["indices"]).reshape(-1, 3).astype(np.int64) if "indices" in prim \
        else np.arange(len(pos)).reshape(-1, 3)
    t = pos[idx]
    cr = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    ln = np.linalg.norm(cr, axis=1)
    return t, cr / np.where(ln > 1e-14, ln, 1.0)[:, None], ln * 0.5


def twin_stats(ta, na, aa, tb, nb, ab, tol=8e-4, q=2e-3):
    """Match A tris to B tris by centroid + vertex proximity."""
    ca = ta.mean(axis=1)
    cb = tb.mean(axis=1)
    key = np.round(cb / q).astype(np.int64)
    grid = {}
    for i, k in enumerate(map(tuple, key)):
        grid.setdefault(k, []).append(i)
    same = opp = 0
    area_same = area_opp = 0.0
    used = set()
    for i in range(len(ta)):
        k = tuple(np.round(ca[i] / q).astype(np.int64))
        best = -1
        bestd = tol
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    for j in grid.get((k[0] + dx, k[1] + dy, k[2] + dz), ()):
                        d = float(np.abs(tb[j] - ta[i]).max())
                        if d < bestd:
                            bestd, best = d, j
        if best < 0:
            continue
        used.add(best)
        if float(na[i] @ nb[best]) < 0:
            opp += 1
            area_opp += aa[i]
        else:
            same += 1
            area_same += aa[i]
    return same, opp, area_same, area_opp, float(aa.sum()), float(ab.sum())


def run(paths, only=None):
    for path in paths:
        g = Glb(path)
        js = g.js
        mats = js.get("materials", [])
        rel = os.path.relpath(path, os.path.dirname(os.path.dirname(
            os.path.dirname(os.path.abspath(__file__))))).replace("\\", "/")
        if only and only not in rel:
            continue
        print("\n### %s" % rel)
        any_row = False
        tot_same = tot_opp = 0
        for n in js.get("nodes", []):
            mi = n.get("mesh")
            if mi is None:
                continue
            prims = js["meshes"][mi].get("primitives", [])
            if len(prims) < 2:
                continue
            dat = []
            for p in prims:
                t, nrm, a = prim_tris(g, p)
                mm = p.get("material")
                dat.append((mats[mm]["name"] if mm is not None else "?", t, nrm, a))
            for i in range(len(dat)):
                for j in range(i + 1, len(dat)):
                    ni_, ta, na, aa = dat[i]
                    nj_, tb, nb, ab = dat[j]
                    same, opp, a_same, a_opp, sa, sb = twin_stats(ta, na, aa, tb, nb, ab)
                    if same + opp == 0:
                        continue
                    any_row = True
                    tot_same += same
                    tot_opp += opp
                    cls = []
                    if opp:
                        cls.append("OPPOSITE %d tris / %.4f m2 (%.1f%% of %s)"
                                   % (opp, a_opp, 100 * a_opp / max(sa, 1e-9), ni_))
                    if same:
                        cls.append("SAME %d tris / %.4f m2 (%.1f%% of %s)"
                                   % (same, a_same, 100 * a_same / max(sa, 1e-9), ni_))
                    print("  %-46s %-30s | %-30s | %s"
                          % ((n.get("name") or "?")[:46], ni_[:30], nj_[:30], "  ".join(cls)))
        if not any_row:
            print("  (no coincident twins between material slots of any node)")
        else:
            print("  TOTAL same-winding duplicate tris: %d   opposite-winding shell twins: %d"
                  % (tot_same, tot_opp))


if __name__ == "__main__":
    base = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        "public", "assets", "models")
    files = []
    only = None
    args = sys.argv[1:]
    if args and args[0] == "--only":
        only = args[1]
        args = args[2:]
    for pat in ("trucks/*/body.glb", "tires/*.glb", "cookies/*.glb", "track/*.glb"):
        files += sorted(glob.glob(os.path.join(base, pat)))
    run(files, only)
