#!/usr/bin/env python3
"""Fidelity audit of the converted paint: what the runtime will draw vs what the level asks for.

For every material a track draws:
  target  = sRGB( base_mean * baseColorFactor )   (the value the level's own numbers produce)
  runtime = srgb_encode( srgb_to_lin( tile_mean ) * tint )   (atlas tile as uploaded, x vertex tint)
and separately the alpha (mask mean * opacityFactor vs the material's own opacity).

THE ONE EXCEPTION - the synthetic "<material>@<bucket>" lane markings (chalk-paint-v5).

The four white-chalk venues (royal-farms-arena-2015, world-finals-18-*, world-finals-20-*,
birmingham-2027-*) have PURE WHITE source chalk and no colour decal material at all, so their
colour lanes are a deliberate construction by tools/convert_decals.py: they draw the REFERENCE
venues' own paint artwork (allegiant2026: paint_base2_colora / paint_base2_colorb /
paint_base_colorc / chalk_real), cropped tile-for-tile out of the donor's shipped atlas, at the
donor's own alpha, at the reference band width and with tint [1,1,1] - the colour is in the
pixels, exactly as it is on the reference venues.

So the oracle for such a material is the REFERENCE LANE, and it is checked four ways:

  1. ART      the venue's atlas crop of the borrowed tile must still equal the donor's artwork
              (max |delta| after the resize into this venue's slot size).
  2. TINT     must be [1, 1, 1]: no recolouring. An earlier pass tinted the venue's own white
              chalk instead and the player rejected it ("the red reads orange, the blue reads
              periwinkle, the yellow is cream and does not read at all").
  3. GEOMETRY the ribbon must be the reference width (5.0 m colour / 0.76 m white) and must draw
              at full vertex alpha - the old failures were 1.4 m ribbons and a 0.006-0.11 fade
              that left royal-farms' white lanes literally invisible.
  4. PIXEL    the reference venues' own RENDERED lane pixels are recorded in decals.json ->
              chalkColor.ghostFade.renderTarget (measured in game, top-down frame 13 m above the
              floor, 764x429, fov 78, 5x5 medians at projected spine samples, same-frame dirt
              control) and restated here as the colour the material is aimed at.

A venue with no chalkColor record is audited exactly as before (no exception applies).
"""
import json, math, os, sys
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import convert_decals as CD

TR = "C:/Users/Leon/monster-jam-finale/public/assets/tracks"
IDS = """royal-farms-arena-2015 world-finals-24-freestyle world-finals-24-racing
world-finals-20-freestyle world-finals-20-racing world-finals-18-freestyle world-finals-18-racing
world-finals-18-freestyle-crush us-bank-minneapolis-2026-freestyle us-bank-minneapolis-2026-racing
birmingham-2027-freestyle birmingham-2027-racing hampton-2010 world-finals-25-freestyle
world-finals-25-racing allegiant2026""".split()


def donor_art(bucket):
    """The borrowed reference tile as it lives in the donor's shipped atlas -> RGBA array."""
    art = CD.CHALK_PAINT_ARTS[bucket]
    d = os.path.join(TR, art["donor"])
    doc = json.load(open(os.path.join(d, "decals.json"), encoding="utf-8"))
    tl = next((t for t in doc["tiles"] if t["name"] == art["tile"]), None)
    if tl is None:
        return None
    im = doc["atlas"]["images"][tl["atlas"]]
    sheet = np.asarray(Image.open(os.path.join(d, "tex", os.path.basename(im["url"])))
                       .convert("RGBA"), np.float32) / 255.0
    px = tl.get("px") or doc["atlas"]["tile"]
    pad = doc["atlas"]["pad"]
    return sheet[tl["row"] * px + pad:(tl["row"] + 1) * px - pad,
                 tl["col"] * px + pad:(tl["col"] + 1) * px - pad]


def fade_peak(r):
    """The strongest vertex alpha the renderer's start/end fade gives this road."""
    n = r["n"]
    pts = [(n[i], n[i + 2]) for i in range(0, len(n), 3)]
    L = sum(math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
    f = r.get("f") or [0.0, 0.0]
    peak = 1.0
    for k in range(2):
        fk = float(f[k]) if len(f) > k and f[k] else 0.0
        if fk > 0.0:
            peak *= min(1.0, 0.5 * L / fk) if L > 0 else 0.0
    return peak, L


worst_all, recipe_rows = [], []
for tid in IDS:
    d = os.path.join(TR, tid)
    if not os.path.isfile(os.path.join(d, "decals.json")):
        continue
    dec = json.load(open(os.path.join(d, "decals.json"), encoding="utf-8"))
    props = json.load(open(os.path.join(d, "props.json"), encoding="utf-8"))
    src = props["source"]
    z = CD.zipfile.ZipFile(os.path.join("C:/Users/Leon/Downloads", os.path.basename(src["zip"])))
    names = z.namelist()
    idx = {n.lower(): n for n in names}
    level = src["level"]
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
                    mats_def[m] = tb[m]; lack.remove(m)
    for m in list(lack):
        sub = CD.MISSING_MAT_SUBSTITUTE.get(m)
        if sub:
            mats_def[m] = {"name": m, "Stages": [{"colorMap": sub["base"],
                                                 "baseColorFactor": list(sub["factor"]),
                                                 "opacityFactor": sub.get("opacityFactor", 1.0)}]}
            lack.remove(m)
    CD.MATERIALS_TABLE = mats_def
    tab = CD.read_materials(z)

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

    def mean_of(mapname):
        hit = find(os.path.basename(mapname))
        if not hit:
            return None
        raw = z.read(hit)
        im = CD.decode_dds(raw) if hit.lower().endswith(".dds") else Image.open(CD.io.BytesIO(raw))
        a = np.asarray(im.convert("RGBA"), np.float32) / 255.0
        return a[..., :3].reshape(-1, 3).mean(axis=0)

    tiles = dec["tiles"]
    sheet = [np.asarray(Image.open(os.path.join(d, "tex", os.path.basename(im["url"]))).convert("RGBA"),
                        np.float32) / 255.0 for im in dec["atlas"]["images"]]
    pad = dec["atlas"]["pad"]
    cc = dec.get("chalkColor") or {}
    paint = cc.get("paint") or {}
    rt = (cc.get("ghostFade") or {}).get("renderTarget") or {}
    rows = []
    for m, mt in dec["materials"].items():
        bucket = str(m).split("@")[-1] if "@" in str(m) else None
        tl = tiles[mt["tile"]]
        px = tl.get("px") or dec["atlas"]["tile"]
        sh = sheet[tl["atlas"]]
        crop = sh[tl["row"] * px + pad:(tl["row"] + 1) * px - pad,
                  tl["col"] * px + pad:(tl["col"] + 1) * px - pad]
        tile_mean = crop[..., :3].reshape(-1, 3).mean(axis=0)
        tint = np.array(mt["tint"], np.float32)
        runtime = CD.lin_to_srgb(CD.srgb_to_lin(tile_mean) * tint)
        t = tab.get(m)
        if bucket and bucket in CD.CHALK_PAINT_ARTS and t is None:
            da = donor_art(bucket)                                  # 1. ART
            art_err = None
            if da is not None:
                ref = CD.resize(da[..., :3], crop.shape[0])
                al = CD.resize(np.dstack([da[..., 3]] * 3), crop.shape[0])[..., 0]
                # the white lane's single-ribbon gain: decals.json records it per bucket
                # (chalkColor.paint.<bucket>.alphaGain); files written before that field existed
                # fall back to the converter's own documented constant.
                gain = float((paint.get(bucket) or {}).get("alphaGain")
                             or (CD.CHALK_WHITE_ALPHA_GAIN if bucket == "white" else 1.0))
                al = np.clip(al * gain, 0.0, 1.0)
                art_err = float(max(np.abs(ref - crop[..., :3]).max(),
                                    np.abs(al - crop[..., 3]).max()))
            tint_err = float(np.abs(tint - 1.0).max())              # 2. TINT
            roads = [r for r in dec["roads"] if r["m"] == m]        # 3. GEOMETRY
            w_ref = CD.CHALK_WHITE_WIDTH if bucket == "white" else CD.CHALK_PAINT_WIDTH
            w_dev = max((abs(float(np.mean(r["w"])) - w_ref) for r in roads), default=0.0)
            peaks = [fade_peak(r)[0] for r in roads]
            peak_min = min(peaks) if peaks else 0.0
            target = np.array(rt.get(bucket, (paint.get(bucket) or {}).get("artRgb", [0, 0, 0])),
                              np.float32) / 255.0                     # 4. PIXEL
            rows.append((max(tint_err, (art_err or 0.0), w_dev, max(0.0, 1.0 - peak_min)),
                         m, target, runtime, tint, float(crop[..., 3].mean())))
            recipe_rows.append((tid, m, bucket, art_err, w_dev, peak_min, len(roads),
                                [int(round(float(x) * 255)) for x in runtime], rt.get(bucket)))
            continue
        if not t:
            continue
        base_mean = mean_of(t["base"]) if t["base"] else np.ones(3, np.float32)
        if base_mean is None:
            base_mean = np.ones(3, np.float32)
        target = np.clip(base_mean * np.array(t["factor"], np.float32), 0, 1)
        err = float(np.abs(runtime - target).max())
        rows.append((err, m, target, runtime, tint, float(crop[..., 3].mean())))
    if not rows:
        continue
    rows.sort(reverse=True, key=lambda r: r[0])
    print("=" * 100)
    print("%s   materials=%d  worst error=%.3f   (chalkColor rule: %s)"
          % (tid, len(rows), rows[0][0], cc.get("rule", "-")))
    for r in rows[:3]:
        print("   %-30s err=%.3f  target=[%.3f %.3f %.3f] runtime=[%.3f %.3f %.3f]  alpha=%.3f"
              % (r[1], r[0], *r[2], *r[3], r[5]))
    worst_all.append((rows[0][0], tid))

print("\n" + "=" * 118)
print("REFERENCE-PAINT MATERIALS (the four white-chalk venues): art / tint / width / ink / pixel")
print("%-30s %-26s %-6s %8s %7s %8s %6s  %-16s %s"
      % ("venue", "material", "bucket", "artErr", "wDev", "peakMin", "roads", "runtime",
         "referencePixel"))
for tid, m, bucket, art_err, w_dev, peak_min, n, run, tgt in recipe_rows:
    print("%-30s %-26s %-6s %8s %7.3f %8.3f %6d  %-16s %s"
          % (tid, m, bucket, ("%.4f" % art_err) if art_err is not None else "-", w_dev, peak_min,
             n, run, tgt))
print("\nWORST OVERALL:", sorted(worst_all, reverse=True)[:5])
