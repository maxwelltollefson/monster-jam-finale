#!/usr/bin/env python3
"""Render the SOURCE spline layout of a track top-down, in the colours the level asks for.

For each DecalRoad in props.json: draw its ribbon as a quad strip, coloured
`base_mean * baseColorFactor` (the sRGB value the level's own material produces), sorted by
renderPriority so the top of the stack is what BeamNG would show. This is the ground truth the
in-game screenshot is compared against.
"""
import json, math, os, sys
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import convert_decals as CD

TR = "C:/Users/Leon/monster-jam-finale/public/assets/tracks"
OUT = os.path.join(os.environ.get("TMPDIR", "."), "paint_truth")


def mat_colors(tid, props, dec):
    """material -> (r,g,b,a) in the sRGB space the level's numbers produce."""
    src = props["source"]
    z = CD.zipfile.ZipFile(os.path.join("C:/Users/Leon/Downloads", os.path.basename(src["zip"])))
    level = src["level"]
    names = z.namelist()
    mats_def = {}
    for n in names:
        if n.lower().startswith("levels/%s/art/decals/" % level.lower()) \
                and n.lower().endswith("main.materials.json"):
            try:
                mats_def.update(json.loads(z.read(n).decode("utf-8", "replace")))
            except Exception:
                pass
    used = {str(e.get("decal")) for k in ("decals", "decalsOther") for e in props.get(k, [])}
    lack = [m for m in used if m not in mats_def]
    for n in names:
        if lack and n.lower().startswith("levels/%s/" % level.lower()) and n.lower().endswith(".cs"):
            try:
                tb = CD.cs_materials(z.read(n).decode("utf-8", "replace"))
            except Exception:
                continue
            for m in list(lack):
                if m in tb:
                    mats_def[m] = tb[m]
                    lack.remove(m)
    for m in list(lack):
        sub = CD.MISSING_MAT_SUBSTITUTE.get(m)
        if sub:
            mats_def[m] = {"name": m, "Stages": [{"colorMap": sub["base"],
                                                 "baseColorFactor": list(sub["factor"]),
                                                 "opacityFactor": sub.get("opacityFactor", 1.0)}]}
            lack.remove(m)
    CD.MATERIALS_TABLE = mats_def
    tab = CD.read_materials(z)
    idx = {n.lower(): n for n in names}

    def find(b):
        bl = b.lower()
        for k, n in idx.items():
            if k.startswith("levels/") and k.endswith("/" + bl):
                return n
        stem = os.path.splitext(bl)[0]
        for k, n in idx.items():
            if k.startswith("levels/") and os.path.splitext(os.path.basename(k))[0] == stem:
                return n
        return None

    out = {}
    for m in used:
        t = tab.get(m)
        col = np.array([0.5, 0.5, 0.5], np.float32)
        alpha = 1.0
        if t:
            fac = np.array(t["factor"], np.float32)
            alpha = float(t["opacityFactor"])
            mean = None
            if t["base"]:
                hit = find(os.path.basename(t["base"]))
                if hit:
                    try:
                        raw = z.read(hit)
                        im = CD.decode_dds(raw) if hit.lower().endswith(".dds") else Image.open(CD.io.BytesIO(raw))
                        arr = np.asarray(im.convert("RGBA"), np.float32) / 255.0
                        mean = arr[..., :3].reshape(-1, 3).mean(axis=0)
                        if t["opacity"] or arr[..., 3].std() > 0.01:
                            a = CD.alpha_of(arr) if False else arr[..., 3]
                            alpha *= float(a.mean()) if a.std() > 0.01 else 1.0
                    except Exception as e:
                        print("   ! %s: %s" % (m, e))
            col = (mean * fac if mean is not None else fac)
        out[m] = (float(np.clip(col[0], 0, 1)), float(np.clip(col[1], 0, 1)),
                  float(np.clip(col[2], 0, 1)), float(min(1.0, max(0.0, alpha))))
    return out


def render(tid, px=900):
    d = os.path.join(TR, tid)
    props = json.load(open(os.path.join(d, "props.json"), encoding="utf-8"))
    dec = json.load(open(os.path.join(d, "decals.json"), encoding="utf-8"))
    ter = json.load(open(os.path.join(d, "terrain.json"), encoding="utf-8"))
    cols = mat_colors(tid, props, dec)
    # A track converted with the chalk-colour rule draws its lane markings in the palette colour
    # recorded in decals.json (the source level's own chalk is pure white) - draw those ribbons in
    # that colour here too, so this render still shows WHERE the markings are.
    sw = (dec.get("chalkColor") or {}).get("swatch") or {}
    _cc = dec.get("chalkColor") or {}
    rt = _cc.get("renderTarget") or (_cc.get("ghostFade") or {}).get("renderTarget") or {}
    if sw:
        for name, v in sw.items():
            # THE RENDERED TARGET, not the donor swatch: on a white-chalk venue the swatch is the
            # hue's provenance and unreachable on this floor (see the header of
            # tools/audit_paint_fidelity.py and CHALK_RUN_GAINS in tools/convert_decals.py).
            c = rt.get(str(name).split("@")[-1], v["srgb"])
            if max(c) > 1.0:                    # renderTarget is recorded in sRGB /255
                c = [x / 255.0 for x in c]
            cols[name] = (c[0], c[1], c[2], 1.0)
        print("   chalk-color: %d materials recoloured %s"
              % (len(sw), json.dumps(dec["chalkColor"].get("buckets") or {})))
    roads = []
    for k in ("decals", "decalsOther"):
        roads += props.get(k, [])
    xs, zs = [], []
    for r in roads:
        for i in range(0, len(r["nodes"]), 1):
            xs.append(r["nodes"][i][0]); zs.append(r["nodes"][i][2])
    x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
    pad = 0.04 * max(x1 - x0, z1 - z0)
    x0 -= pad; x1 += pad; z0 -= pad; z1 += pad
    span = max(x1 - x0, z1 - z0)
    cx, cz = 0.5 * (x0 + x1), 0.5 * (z0 + z1)
    sx = lambda x: (x - cx) / span * px + px / 2
    sz = lambda z: (z - cz) / span * px + px / 2
    img = Image.new("RGB", (px, px), (58, 50, 42))
    from PIL import ImageDraw
    dr = ImageDraw.Draw(img, "RGBA")
    roads.sort(key=lambda r: (r.get("renderPriority") or 0))
    for r in roads:
        n = r["nodes"]
        if len(n) < 2:
            continue
        w = r.get("widths") or [r["scale"]] * len(n)
        c = cols.get(str(r["decal"]), (0.5, 0.5, 0.5, 1.0))
        fill = (int(c[0] * 255), int(c[1] * 255), int(c[2] * 255), int(c[3] * 200))
        for i in range(len(n) - 1):
            ax, az, bx, bz = n[i][0], n[i][2], n[i + 1][0], n[i + 1][2]
            dx, dz = bx - ax, bz - az
            L = math.hypot(dx, dz) or 1
            nx, nz = -dz / L, dx / L
            wa = 0.5 * w[i] * max(0.35, 1.0); wb = 0.5 * w[min(i + 1, len(w) - 1)]
            poly = [(sx(ax - nx * wa), sz(az - nz * wa)), (sx(bx - nx * wb), sz(bz - nz * wb)),
                    (sx(bx + nx * wb), sz(bz + nz * wb)), (sx(ax + nx * wa), sz(az + nz * wa))]
            dr.polygon(poly, fill=fill)
    os.makedirs(OUT, exist_ok=True)
    p = os.path.join(OUT, tid + ".png")
    img.save(p)
    print(p)
    return cols


if __name__ == "__main__":
    for tid in sys.argv[1:]:
        c = render(tid)
        print("   materials: %d" % len(c))
