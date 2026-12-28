#!/usr/bin/env python3
"""Fidelity audit of the converted paint: what the runtime will draw vs what the level asks for.

For every material a track draws:
  target  = sRGB( base_mean * baseColorFactor )   (the value the level's own numbers produce)
  runtime = srgb_encode( srgb_to_lin( tile_mean ) * tint )   (atlas tile as uploaded, x vertex tint)
and separately the alpha (mask mean * opacityFactor vs the material's own opacity).
A linear-light multiply of the factor (the old bug) is also computed to show it is NOT what we do.

THE ONE EXCEPTION - the synthetic "<material>@ColorX" chalk markings (chalk-color-v4).
DO NOT "FIX" THIS BACK TO THE SWATCH. The four white-chalk venues (royal-farms-arena-2015,
world-finals-18-*, world-finals-20-*, birmingham-2027-*) have PURE WHITE source chalk, so the
@ColorA/@ColorB/@ColorC variants are a deliberate stylisation added by
tools/convert_decals.py; there is no level material whose albedo they should match. Their
recorded donor swatch (decals.json -> chalkColor.swatch.srgb, e.g. ColorA (140,44,33),
ColorB (50,65,96), ColorC (166,132,40)) is the provenance of the HUE, not a reachable target:
this floor's lit paint response ADDS ~0.13-0.15 linear white to every channel, measured with the
atlas tile swapped out entirely (a dark-red albedo still renders (187,135,105) while the dirt
under the 0.76-alpha chalk band is (140,129,109)). A tint that matched the swatch would therefore
be a tint the player cannot see - which is exactly what happened: at gain 1 the yellow drew
(159,148,120) on a dirt of (158,145,118), i.e. it was not there.
So for a material named "<mat>@ColorX" whose bucket the venue records in
decals.json -> chalkColor.renderTarget, the oracle is the RENDERED pixel:
  target  = chalkColor.renderTarget[bucket]  (sRGB /255, the colour the player must see)
  runtime = sRGB( bg + slope * tint )        (chalkColor.renderResponse[bucket], measured in game
                                              by a two-point tint calibration, printed in the
                                              CHALK_RUN_GAINS header of convert_decals.py)
Both are recorded next to the donor swatch, and `lin_bug` shows what the old swatch oracle would
have demanded. A venue with no renderTarget recorded (its markings already read - WF18, WF20,
Birmingham) falls back to the swatch oracle, unchanged.
"""
import json, os, sys
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import convert_decals as CD

TR = "C:/Users/Leon/monster-jam-finale/public/assets/tracks"
IDS = """royal-farms-arena-2015 world-finals-24-freestyle world-finals-24-racing
world-finals-20-freestyle world-finals-20-racing world-finals-18-freestyle world-finals-18-racing
world-finals-18-freestyle-crush us-bank-minneapolis-2026-freestyle us-bank-minneapolis-2026-racing
birmingham-2027-freestyle birmingham-2027-racing hampton-2010 world-finals-25-freestyle
world-finals-25-racing""".split()

worst_all = []
for tid in IDS:
    d = os.path.join(TR, tid)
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
    rows = []
    swatches = (dec.get("chalkColor") or {}).get("swatch") or {}
    for m, mt in dec["materials"].items():
        t = tab.get(m)
        sw = swatches.get(m)
        if not t and not sw:
            continue
        tl = tiles[mt["tile"]]
        px = tl.get("px") or dec["atlas"]["tile"]
        sh = sheet[tl["atlas"]]
        crop = sh[tl["row"] * px + pad:(tl["row"] + 1) * px - pad,
                  tl["col"] * px + pad:(tl["col"] + 1) * px - pad]
        tile_mean = crop[..., :3].reshape(-1, 3).mean(axis=0)
        tint = np.array(mt["tint"], np.float32)
        runtime = CD.lin_to_srgb(CD.srgb_to_lin(tile_mean) * tint)
        if t:
            base_mean = mean_of(t["base"]) if t["base"] else np.ones(3, np.float32)
            if base_mean is None:
                base_mean = np.ones(3, np.float32)
            target = np.clip(base_mean * np.array(t["factor"], np.float32), 0, 1)
            lin_bug = CD.lin_to_srgb(CD.srgb_to_lin(base_mean)
                                     * CD.srgb_to_lin(np.array(t["factor"], np.float32)))
            opf = t["opacityFactor"]
        else:
            # A chalk-colour variant ("<material>@ColorA") - see the header: the source chalk is
            # white, so the swatch is only the hue's provenance. Where the venue records the
            # RENDERED target the oracle is that pixel, predicted through the measured response.
            bucket = str(m).split("@")[-1]
            cc = dec.get("chalkColor") or {}
            rt = cc.get("renderTarget") or (cc.get("ghostFade") or {}).get("renderTarget") or {}
            if bucket in rt and bucket in CD.CHALK_RENDER_RESPONSE:
                resp = CD.CHALK_RENDER_RESPONSE[bucket]
                pred_lin = np.clip(np.array(resp["bg"], np.float32)
                                   + np.array(resp["slope"], np.float32) * tint, 0.0, 1.0)
                target = np.array(rt[bucket], np.float32) / 255.0
                runtime = CD.lin_to_srgb(pred_lin)
                lin_bug = np.array(sw["srgb"], np.float32)     # what the swatch oracle would ask
            else:
                target = np.array(sw["srgb"], np.float32)
                lin_bug = target
            opf = 1.0
        err = float(np.abs(runtime - target).max())
        rows.append((err, m, target, runtime, lin_bug, float(crop[..., 3].mean()), opf))
    rows.sort(reverse=True)
    print("=" * 100)
    print("%s   materials=%d  worst sRGB error=%.3f" % (tid, len(rows), rows[0][0]))
    for err, m, tgt, run, bug, am, opf in rows[:4]:
        print("   %-30s err=%.3f  target=[%.3f %.3f %.3f] runtime=[%.3f %.3f %.3f]"
              % (m, err, *tgt, *run))
        print("       (a LINEAR multiply of the factor would give [%.3f %.3f %.3f]; alpha=%.3f opF=%.3f)"
              % (*bug, am, opf))
    worst_all.append((rows[0][0], tid))
print("\nWORST OVERALL:", sorted(worst_all, reverse=True)[:5])
